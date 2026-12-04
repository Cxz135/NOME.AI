"""JSON baseline and actual Neo4j relationship/index storage behind the same contract."""
from collections import defaultdict
from dataclasses import dataclass
import json
import re
import unicodedata

from .contracts import GraphSnapshot, MAX_PREREQUISITE_PATHS, Node, PrerequisitePath, Relation, Source
from .validation import ContentError, RepositoryUnavailable, canonical, snapshot
from .vector_index import cosine


PREREQUISITE_PATH_QUERY = """
MATCH (edition:NomeRelease {key: $release})
MATCH (target:NomeNode {key: $target_key, release: $release})
OPTIONAL MATCH path =
    ((pre:NomeNode WHERE pre.release = $release AND pre.id IN $allowed)
     -[:NOME_REL {release: $release, kind: 'PREREQUISITE_OF'}]->
     (dependent:NomeNode WHERE dependent.release = $release AND dependent.id IN $allowed)){1,2}
    (target)
RETURN edition.hash AS hash, edition.ready AS ready, target AS anchor, path
LIMIT $limit
"""

FULLTEXT_INDEX_NAME = 'nome_node_fulltext'
VECTOR_INDEX_NAME = 'nome_node_vector'
VECTOR_DIMENSIONS = 1024

_LUCENE_SPECIAL = re.compile(r'([+\-&|!(){}\[\]^"~*?:\\/])')


def _lucene_query(text: str) -> str:
    """Safely convert natural-language or physics-formula text into a Lucene query."""
    cleaned = unicodedata.normalize('NFKC', text or '').strip()
    if not cleaned:
        return ''
    escaped = _LUCENE_SPECIAL.sub(r'\\\1', cleaned)
    terms = [t for t in escaped.split() if t and t.upper() not in {'AND', 'OR', 'NOT'}]
    return ' '.join(terms[:32])


def _mechanical_tokens(text: str) -> set[str]:
    norm = unicodedata.normalize('NFKC', text or '').lower()
    parts = re.findall(r'[a-z0-9]+|[\u3400-\u9fff]+', norm)
    result: set[str] = set()
    for part in parts:
        if '\u3400' <= part[0] <= '\u9fff':
            result.update(part[i:i + 2] for i in range(max(1, len(part) - 1)))
            if len(part) == 1:
                result.add(part)
        else:
            result.add(part)
    return result


def _node_search_text(node: Node, sources_by_id: dict[str, Source]) -> str:
    parts = [
        node.id.replace('-', ' '),
        node.name,
        node.zh_name or '',
        node.definition,
        node.expression or '',
        node.conditions or '',
    ]
    for sid in node.source_ids:
        src = sources_by_id.get(sid)
        if src:
            parts.append(src.text)
    return '\n'.join(p for p in parts if p)


@dataclass(frozen=True)
class PrerequisiteMatches:
    anchor: Node
    paths: list[PrerequisitePath]
    nodes: list[Node]
    relations: list[Relation]


def _ordered_paths(paths):
    return sorted(paths, key=lambda path: (len(path.edge_ids), path.node_ids, path.edge_ids))


def match_prerequisites(data, target_node_id, allowed):
    """Reference traversal over the admitted snapshot, independent of Cypher."""
    by_id = {node.id: node for node in data.nodes}
    if target_node_id not in by_id or target_node_id not in allowed:
        raise ContentError('Prerequisite target outside the released scope')
    incoming = defaultdict(list)
    for edge in data.relations:
        if edge.type == 'PREREQUISITE_OF' and {edge.source, edge.target} <= allowed:
            incoming[edge.target].append(edge)

    paths, nodes, edges = [], set(), {}
    for last in incoming[target_node_id]:
        paths.append(PrerequisitePath(node_ids=[last.source, last.target], edge_ids=[last.id]))
        nodes.update((last.source, last.target))
        edges[last.id] = last
        for first in incoming[last.source]:
            paths.append(PrerequisitePath(node_ids=[first.source, last.source, last.target],
                                          edge_ids=[first.id, last.id]))
            nodes.add(first.source)
            edges[first.id] = first
        if len(paths) > MAX_PREREQUISITE_PATHS:
            raise ContentError('Prerequisite path limit exceeded')
    return PrerequisiteMatches(anchor=by_id[target_node_id], paths=_ordered_paths(paths),
                               nodes=[by_id[node_id] for node_id in sorted(nodes)],
                               relations=[edges[edge_id] for edge_id in sorted(edges)])


class JsonRepository:
    name='json'
    def __init__(self,catalog):self.catalog=catalog
    async def load(self,ref):return snapshot(self.catalog.resolve(ref))
    async def neighbors(self,ref,node_id,allowed):
        data=await self.load(ref)
        return [r for r in data.relations if node_id in (r.source,r.target) and {r.source,r.target}<=allowed]

    async def prerequisite_paths(self, ref, target_node_id, allowed):
        data = await self.load(ref)
        return match_prerequisites(data, target_node_id, allowed)

    async def fulltext_search(self, ref, query: str, allowed, *, limit: int = 10) -> list[tuple[str, float]]:
        data = await self.load(ref)
        terms = _mechanical_tokens(query)
        if not terms:
            return []
        sources_by_id = {s.id: s for s in data.sources}
        ranked: list[tuple[float, str]] = []
        for node in data.nodes:
            if node.id not in allowed:
                continue
            head = _mechanical_tokens(' '.join(filter(None, [node.name, node.zh_name, node.definition, node.expression, node.conditions])))
            support = _mechanical_tokens(' '.join(sources_by_id[s].text for s in node.source_ids if s in sources_by_id))
            score = float(3 * len(terms & head) + len(terms & support))
            if score > 0:
                ranked.append((score, node.id))
        ranked.sort(key=lambda item: (-item[0], item[1]))
        return [(nid, score) for score, nid in ranked[:limit]]

    async def vector_search(self, ref, query_vector: list[float], allowed, *, limit: int = 10,
                            vectors: dict[str, list[float]] | None = None) -> list[tuple[str, float]]:
        if not vectors:
            return []
        data = await self.load(ref)
        ranked: list[tuple[float, str]] = []
        for node in data.nodes:
            if node.id not in allowed or node.id not in vectors:
                continue
            score = cosine(query_vector, vectors[node.id])
            ranked.append((score, node.id))
        ranked.sort(key=lambda item: (-item[0], item[1]))
        return [(nid, score) for score, nid in ranked[:limit]]

    async def subgraph_neighbors(self, ref, seed_ids, relation_types, allowed, *,
                                 direction: str = 'both', hops: int = 1, limit: int = 32) -> tuple[list[Node], list[Relation]]:
        data = await self.load(ref)
        by_id = {n.id: n for n in data.nodes}
        rel_set = set(relation_types)
        visited = {sid for sid in seed_ids if sid in by_id and sid in allowed}
        frontier = sorted(visited)
        edges: dict[str, Relation] = {}
        for _ in range(max(1, min(hops, 2))):
            next_frontier: list[str] = []
            for current in frontier:
                for rel in data.relations:
                    if rel.type not in rel_set or not {rel.source, rel.target} <= allowed:
                        continue
                    if direction == 'out' and rel.source != current:
                        continue
                    if direction == 'in' and rel.target != current:
                        continue
                    if current not in (rel.source, rel.target):
                        continue
                    other = rel.target if rel.source == current else rel.source
                    if other not in visited:
                        if len(visited) >= limit:
                            continue
                        visited.add(other)
                        next_frontier.append(other)
                    edges[rel.id] = rel
            frontier = next_frontier
        return [by_id[nid] for nid in sorted(visited)], [edges[eid] for eid in sorted(edges)]

    async def bigidea_peers(self, ref, node_id: str, allowed) -> list[tuple[Node, Node, Relation, Relation]]:
        data = await self.load(ref)
        by_id = {n.id: n for n in data.nodes}
        if node_id not in by_id or node_id not in allowed:
            return []
        seed_edges = [r for r in data.relations if r.type == 'EXEMPLIFIES' and r.source == node_id and r.target in allowed]
        by_idea = defaultdict(list)
        for r in data.relations:
            if r.type == 'EXEMPLIFIES' and r.source != node_id and {r.source, r.target} <= allowed:
                by_idea[r.target].append(r)
        matches: list[tuple[Node, Node, Relation, Relation]] = []
        for e1 in sorted(seed_edges, key=lambda r: r.id):
            idea = by_id[e1.target]
            for e2 in sorted(by_idea[e1.target], key=lambda r: (r.source, r.id)):
                matches.append((idea, by_id[e2.source], e1, e2))
        return matches

    async def downstream_impact(self, ref, allowed) -> dict[str, int]:
        data = await self.load(ref)
        adj = defaultdict(list)
        for r in data.relations:
            if r.type == 'PREREQUISITE_OF' and {r.source, r.target} <= allowed:
                adj[r.source].append(r.target)
        impact: dict[str, int] = {}
        for node in data.nodes:
            if node.id not in allowed:
                continue
            seen: set[str] = set()
            frontier = [node.id]
            for _ in range(3):
                nxt: list[str] = []
                for cur in frontier:
                    for child in adj[cur]:
                        if child not in seen and child != node.id:
                            seen.add(child)
                            nxt.append(child)
                frontier = nxt
            impact[node.id] = len(seen)
        return impact


class Neo4jRepository:
    name='neo4j'
    def __init__(self,driver,*,database='neo4j'):
        self.driver,self.database=driver,database

    async def initialize(self):
        async with self.driver.session(database=self.database) as session:
            for label in ('NomeRelease','NomeNode','NomeSource'):
                # Label is a fixed program enum, never caller input.
                result=await session.run(f'CREATE CONSTRAINT IF NOT EXISTS FOR (n:{label}) REQUIRE n.key IS UNIQUE')
                await result.consume()
            for stmt in (
                'CREATE INDEX nome_node_release_type IF NOT EXISTS FOR (n:NomeNode) ON (n.release, n.type)',
                'CREATE INDEX nome_rel_release_kind IF NOT EXISTS FOR ()-[r:NOME_REL]-() ON (r.release, r.kind)',
                f'CREATE FULLTEXT INDEX {FULLTEXT_INDEX_NAME} IF NOT EXISTS FOR (n:NomeNode) ON EACH [n.search_text, n.name, n.zh_name]',
                (
                    f'CREATE VECTOR INDEX {VECTOR_INDEX_NAME} IF NOT EXISTS '
                    f'FOR (n:NomeNode) ON (n.embedding) '
                    f"OPTIONS {{indexConfig: {{`vector.dimensions`: {VECTOR_DIMENSIONS}, `vector.similarity_function`: 'cosine'}}}}"
                ),
            ):
                result = await session.run(stmt)
                await result.consume()
            await (await session.run('CALL db.awaitIndexes(30)')).consume()

    @staticmethod
    def key(ref):return canonical([ref.package_id,ref.release_version])

    @classmethod
    def prerequisite_parameters(cls, ref, target_node_id, allowed):
        release = cls.key(ref)
        return dict(release=release, target_key=canonical([release, target_node_id]),
                    allowed=sorted(allowed), limit=MAX_PREREQUISITE_PATHS + 1)

    async def build(self,catalog,ref,*,vectors: dict[str, list[float]] | None = None):
        expected=snapshot(catalog.resolve(ref));key=self.key(ref)
        sources_by_id = {s.id: s for s in expected.sources}
        async def write(tx):
            # This write lock serializes builders for the same release, even if empty.
            row=await (await tx.run('MERGE (r:NomeRelease {key:$key}) '
                'ON CREATE SET r.hash=$hash,r.ready=false '
                'SET r.lock=coalesce(r.lock,0)+1 RETURN r.hash AS hash,r.ready AS ready',
                key=key,hash=ref.manifest_hash)).single()
            if row['hash']!=ref.manifest_hash:raise ContentError('Neo4j release hash mismatch')
            if row['ready']:return
            # A transaction abort leaves no visible partial import. No active data reset.
            nodes=[{
                'key': canonical([key, n.id]),
                'id': n.id,
                'type': n.type,
                'name': n.name,
                'zh_name': n.zh_name or '',
                'search_text': _node_search_text(n, sources_by_id),
                'body': canonical(n.model_dump()),
                'embedding': [float(x) for x in vectors[n.id]] if vectors and n.id in vectors else None,
            } for n in expected.nodes]
            sources=[{'key':canonical([key,s.id]),'id':s.id,'body':canonical(s.model_dump())} for s in expected.sources]
            await (await tx.run(
                'UNWIND $nodes AS n '
                'CREATE (node:NomeNode {key:n.key,release:$key,id:n.id,type:n.type,name:n.name,zh_name:n.zh_name,search_text:n.search_text,body:n.body}) '
                'FOREACH (_ IN CASE WHEN n.embedding IS NOT NULL THEN [1] ELSE [] END | SET node.embedding = n.embedding)',
                nodes=nodes,key=key)).consume()
            await (await tx.run('UNWIND $sources AS s CREATE (:NomeSource {key:s.key,release:$key,id:s.id,body:s.body})',
                               sources=sources,key=key)).consume()
            edges=[{'id':r.id,'source':r.source,'target':r.target,'kind':r.type,'body':canonical(r.model_dump())}
                   for r in expected.relations]
            await (await tx.run('UNWIND $edges AS e MATCH (a:NomeNode {release:$key,id:e.source}), '
                '(b:NomeNode {release:$key,id:e.target}) CREATE (a)-[:NOME_REL {id:e.id,kind:e.kind,body:e.body,release:$key}]->(b)',
                edges=edges,key=key)).consume()
            await (await tx.run('MATCH (r:NomeRelease {key:$key}) SET r.ready=true',key=key)).consume()
        async with self.driver.session(database=self.database) as session:
            # Explicit transaction: no hidden managed-transaction replay of a build.
            async with await session.begin_transaction() as tx:
                await write(tx)
        if vectors is not None:
            await self.attach_vectors(ref, vectors)
        if await self.load(ref)!=expected:raise ContentError('Neo4j verification failed')

    async def attach_vectors(self, ref, vectors: dict[str, list[float]]) -> int:
        """Attach validated 1024-dim float vectors to an already-built release for native Vector Index search."""
        from neo4j.exceptions import ServiceUnavailable, SessionExpired
        key = self.key(ref)
        rows = [
            {'key': canonical([key, nid]), 'embedding': [float(x) for x in vec]}
            for nid, vec in sorted(vectors.items())
            if len(vec) == VECTOR_DIMENSIONS
        ]
        if not rows:
            return 0
        try:
            async with self.driver.session(database=self.database) as session:
                async with await session.begin_transaction() as tx:
                    rel = await (await tx.run('MATCH (r:NomeRelease {key:$key}) RETURN r.hash AS hash, r.ready AS ready', key=key)).single()
                    if rel is None or rel['hash'] != ref.manifest_hash or not rel['ready']:
                        raise ContentError('Neo4j release missing, incomplete, or mismatched')
                    res = await (await tx.run(
                        'UNWIND $rows AS row '
                        'MATCH (n:NomeNode {key: row.key, release: $key}) '
                        'SET n.embedding = row.embedding '
                        'RETURN count(n) AS updated',
                        rows=rows, key=key,
                    )).single()
                    return int(res['updated']) if res else 0
        except (ServiceUnavailable, SessionExpired, OSError) as exc:
            raise RepositoryUnavailable('Neo4j unavailable') from exc

    async def load(self,ref):
        from neo4j.exceptions import ServiceUnavailable,SessionExpired
        key=self.key(ref)
        try:
            async with self.driver.session(database=self.database,default_access_mode='READ') as session:
                async with await session.begin_transaction() as tx:
                    row=await (await tx.run('MATCH (r:NomeRelease {key:$key}) RETURN r.hash AS hash,r.ready AS ready',key=key)).single()
                    if row is None or row['hash']!=ref.manifest_hash or not row['ready']:
                        raise ContentError('Neo4j release missing, incomplete, or mismatched')
                    nodes=await (await tx.run('MATCH (n:NomeNode {release:$key}) RETURN n.body AS body ORDER BY n.id',key=key)).data()
                    sources=await (await tx.run('MATCH (s:NomeSource {release:$key}) RETURN s.body AS body ORDER BY s.id',key=key)).data()
                    edges=await (await tx.run('MATCH (a:NomeNode)-[e:NOME_REL {release:$key}]->(b:NomeNode) '
                        'RETURN e.body AS body,a.id AS source,b.id AS target,e.kind AS kind ORDER BY e.id',key=key)).data()
                    for e in edges:
                        body=json.loads(e['body'])
                        if (body['source'],body['target'],body['type'])!=(e['source'],e['target'],e['kind']):
                            raise ContentError('Neo4j edge topology differs from payload')
                    return GraphSnapshot(release=ref,nodes=[Node.model_validate_json(n['body']) for n in nodes],
                        relations=[Relation.model_validate_json(e['body']) for e in edges],
                        sources=[Source.model_validate_json(s['body']) for s in sources])
        except (ServiceUnavailable,SessionExpired,OSError) as exc:
            raise RepositoryUnavailable('Neo4j unavailable') from exc

    async def neighbors(self,ref,node_id,allowed):
        from neo4j.exceptions import ServiceUnavailable,SessionExpired
        try:
            async with self.driver.session(database=self.database,default_access_mode='READ') as session:
                result=await session.run('MATCH (a:NomeNode {release:$key,id:$node})-[e:NOME_REL]-(b:NomeNode) '
                    'WHERE e.release=$key AND b.release=$key AND a.id IN $allowed AND b.id IN $allowed '
                    'RETURN e.body AS body ORDER BY e.id',key=self.key(ref),node=node_id,allowed=sorted(allowed))
                return [Relation.model_validate_json(row['body']) async for row in result]
        except (ServiceUnavailable,SessionExpired,OSError) as exc:
            raise RepositoryUnavailable('Neo4j unavailable') from exc

    async def fulltext_search(self, ref, query: str, allowed, *, limit: int = 10) -> list[tuple[str, float]]:
        from neo4j.exceptions import ServiceUnavailable, SessionExpired
        lucene = _lucene_query(query)
        if not lucene or not allowed:
            return []
        try:
            async with self.driver.session(database=self.database, default_access_mode='READ') as session:
                result = await session.run(
                    f'CALL db.index.fulltext.queryNodes($index, $q) YIELD node, score '
                    'WHERE node.release = $release AND node.id IN $allowed '
                    'RETURN node.id AS id, score '
                    'ORDER BY score DESC, id ASC LIMIT $limit',
                    index=FULLTEXT_INDEX_NAME, q=lucene, release=self.key(ref),
                    allowed=sorted(allowed), limit=limit,
                )
                return [(row['id'], float(row['score'])) async for row in result]
        except (ServiceUnavailable, SessionExpired, OSError) as exc:
            raise RepositoryUnavailable('Neo4j unavailable') from exc

    async def vector_search(self, ref, query_vector: list[float], allowed, *, limit: int = 10,
                            vectors: dict[str, list[float]] | None = None) -> list[tuple[str, float]]:
        from neo4j.exceptions import ServiceUnavailable, SessionExpired
        if not query_vector or len(query_vector) != VECTOR_DIMENSIONS or not allowed:
            return []
        probe_k = min(1000, max(limit * 6, len(allowed)))
        try:
            async with self.driver.session(database=self.database, default_access_mode='READ') as session:
                result = await session.run(
                    'CALL db.index.vector.queryNodes($index, $k, $embedding) YIELD node, score '
                    'WHERE node.release = $release AND node.id IN $allowed '
                    'RETURN node.id AS id, score '
                    'ORDER BY score DESC, id ASC LIMIT $limit',
                    index=VECTOR_INDEX_NAME, k=probe_k, embedding=[float(x) for x in query_vector],
                    release=self.key(ref), allowed=sorted(allowed), limit=limit,
                )
                # Neo4j Lucene cosine index returns (1 + cos(u, v)) / 2 in [0, 1];
                # map back to mathematical cosine similarity [-1, 1] for JsonRepository parity.
                return [(row['id'], 2.0 * float(row['score']) - 1.0) async for row in result]
        except (ServiceUnavailable, SessionExpired, OSError) as exc:
            raise RepositoryUnavailable('Neo4j unavailable') from exc

    async def subgraph_neighbors(self, ref, seed_ids, relation_types, allowed, *,
                                 direction: str = 'both', hops: int = 1, limit: int = 32) -> tuple[list[Node], list[Relation]]:
        from neo4j.exceptions import ServiceUnavailable, SessionExpired
        seeds = sorted({sid for sid in seed_ids if sid in allowed})
        kinds = sorted(set(relation_types))
        if not seeds or not kinds:
            return [], []
        rel_pattern = {
            'out': '-[e:NOME_REL]->',
            'in': '<-[e:NOME_REL]-',
            'both': '-[e:NOME_REL]-',
        }.get(direction)
        if rel_pattern is None or hops not in (1, 2):
            raise ContentError('Invalid subgraph traversal parameters')
        key = self.key(ref)
        try:
            async with self.driver.session(database=self.database, default_access_mode='READ') as session:
                nodes_by_id: dict[str, Node] = {}
                edges_by_id: dict[str, Relation] = {}
                seed_res = await session.run(
                    'MATCH (n:NomeNode {release:$key}) WHERE n.id IN $seeds RETURN n.body AS body',
                    key=key, seeds=seeds,
                )
                async for row in seed_res:
                    node = Node.model_validate_json(row['body'])
                    nodes_by_id[node.id] = node
                frontier = list(nodes_by_id.keys())
                for _ in range(hops):
                    if not frontier or len(nodes_by_id) >= limit:
                        break
                    res = await session.run(
                        f'MATCH (a:NomeNode {{release:$key}}){rel_pattern}(b:NomeNode {{release:$key}}) '
                        'WHERE a.id IN $frontier AND b.id IN $allowed AND e.release = $key AND e.kind IN $kinds '
                        'RETURN b.body AS nb, e.body AS eb ORDER BY e.id',
                        key=key, frontier=frontier, allowed=sorted(allowed), kinds=kinds,
                    )
                    next_frontier: list[str] = []
                    async for row in res:
                        rel = Relation.model_validate_json(row['eb'])
                        nb = Node.model_validate_json(row['nb'])
                        if nb.id not in nodes_by_id:
                            if len(nodes_by_id) >= limit:
                                continue
                            nodes_by_id[nb.id] = nb
                            next_frontier.append(nb.id)
                        edges_by_id[rel.id] = rel
                    frontier = next_frontier
                return (
                    [nodes_by_id[k] for k in sorted(nodes_by_id)],
                    [edges_by_id[k] for k in sorted(edges_by_id)],
                )
        except (ServiceUnavailable, SessionExpired, OSError) as exc:
            raise RepositoryUnavailable('Neo4j unavailable') from exc

    async def bigidea_peers(self, ref, node_id: str, allowed) -> list[tuple[Node, Node, Relation, Relation]]:
        from neo4j.exceptions import ServiceUnavailable, SessionExpired
        if node_id not in allowed:
            return []
        key = self.key(ref)
        try:
            async with self.driver.session(database=self.database, default_access_mode='READ') as session:
                result = await session.run(
                    "MATCH (seed:NomeNode {release:$key, id:$node})"
                    "-[e1:NOME_REL {release:$key, kind:'EXEMPLIFIES'}]->(idea:NomeNode {release:$key})"
                    "<-[e2:NOME_REL {release:$key, kind:'EXEMPLIFIES'}]-(peer:NomeNode {release:$key}) "
                    'WHERE peer.id <> seed.id AND idea.id IN $allowed AND peer.id IN $allowed '
                    'RETURN idea.body AS idea_body, peer.body AS peer_body, e1.body AS e1_body, e2.body AS e2_body '
                    'ORDER BY idea.id ASC, peer.id ASC',
                    key=key, node=node_id, allowed=sorted(allowed),
                )
                return [
                    (
                        Node.model_validate_json(row['idea_body']),
                        Node.model_validate_json(row['peer_body']),
                        Relation.model_validate_json(row['e1_body']),
                        Relation.model_validate_json(row['e2_body']),
                    )
                    async for row in result
                ]
        except (ServiceUnavailable, SessionExpired, OSError) as exc:
            raise RepositoryUnavailable('Neo4j unavailable') from exc

    async def downstream_impact(self, ref, allowed) -> dict[str, int]:
        from neo4j.exceptions import ServiceUnavailable, SessionExpired
        if not allowed:
            return {}
        key = self.key(ref)
        try:
            async with self.driver.session(database=self.database, default_access_mode='READ') as session:
                result = await session.run(
                    'MATCH (n:NomeNode {release:$key}) WHERE n.id IN $allowed '
                    'OPTIONAL MATCH p = (n)-[:NOME_REL*1..3]->(d:NomeNode {release:$key}) '
                    "WHERE d.id IN $allowed AND d.id <> n.id AND ALL(r IN relationships(p) WHERE r.release = $key AND r.kind = 'PREREQUISITE_OF') "
                    'RETURN n.id AS id, count(DISTINCT d) AS impact',
                    key=key, allowed=sorted(allowed),
                )
                return {row['id']: int(row['impact']) async for row in result}
        except (ServiceUnavailable, SessionExpired, OSError) as exc:
            raise RepositoryUnavailable('Neo4j unavailable') from exc

    async def prerequisite_paths(self, ref, target_node_id, allowed):
        from neo4j.exceptions import ServiceUnavailable, SessionExpired

        params = self.prerequisite_parameters(ref, target_node_id, allowed)
        try:
            async with self.driver.session(database=self.database, default_access_mode='READ') as session:
                result = await session.run(PREREQUISITE_PATH_QUERY, **params)
                rows = [row async for row in result]
        except (ServiceUnavailable, SessionExpired, OSError) as exc:
            raise RepositoryUnavailable('Neo4j unavailable') from exc
        if not rows:
            raise ContentError('Neo4j release or prerequisite target missing')
        if len(rows) > MAX_PREREQUISITE_PATHS:
            raise ContentError('Prerequisite path limit exceeded')
        if any(row['hash'] != ref.manifest_hash or row['ready'] is not True for row in rows):
            raise ContentError('Neo4j release missing, incomplete, or mismatched')

        release = params['release']

        def checked_node(raw):
            node = Node.model_validate_json(raw['body'])
            if (raw['id'] != node.id or raw['release'] != release or node.id not in allowed
                    or raw['key'] != canonical([release, node.id])):
                raise ContentError('Neo4j prerequisite node binding mismatch')
            return node

        paths, nodes, relations = [], {}, {}
        try:
            anchor = checked_node(rows[0]['anchor'])
            if anchor.id != target_node_id:
                raise ContentError('Neo4j prerequisite target binding mismatch')
            for row in rows:
                path = row['path']
                if path is None:
                    continue
                ordered_nodes = [checked_node(raw) for raw in path.nodes]
                ordered_relations = [Relation.model_validate_json(raw['body']) for raw in path.relationships]
                for rel, raw, left, right in zip(ordered_relations, path.relationships,
                                                  ordered_nodes, ordered_nodes[1:]):
                    if (raw['release'] != release or raw['kind'] != 'PREREQUISITE_OF'
                            or (rel.id, rel.type, rel.source, rel.target)
                            != (raw['id'], raw['kind'], left.id, right.id)):
                        raise ContentError('Neo4j prerequisite relation binding mismatch')
                paths.append(PrerequisitePath(node_ids=[n.id for n in ordered_nodes],
                                              edge_ids=[r.id for r in ordered_relations]))
                nodes.update((node.id, node) for node in ordered_nodes)
                relations.update((rel.id, rel) for rel in ordered_relations)
        except (TypeError, ValueError) as exc:
            raise ContentError('Neo4j prerequisite path is invalid') from exc
        return PrerequisiteMatches(anchor=anchor, paths=_ordered_paths(paths),
                                   nodes=[nodes[i] for i in sorted(nodes)],
                                   relations=[relations[i] for i in sorted(relations)])
