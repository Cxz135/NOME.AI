"""Structural admission and explicit review receipts, never semantic patch tables."""
import hashlib
import json
from pathlib import Path
from .contracts import Bundle, GraphSnapshot
from agent_runtime.content_contracts import ContentRelease

ONTOLOGY = Path(__file__).resolve().parents[1]/'data/ontology.json'


class ContentError(ValueError):
    pass


class RepositoryUnavailable(RuntimeError):
    pass


def canonical(value):
    return json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def text_hash(text):
    return hashlib.sha256(text.encode()).hexdigest()


def reference(bundle):
    return ContentRelease(package_id=bundle.package_id,release_version=bundle.release_version,
                          manifest_hash=digest(bundle.model_dump()))


def relation_id(source,kind,target):
    return 'rel-'+digest([source,kind,target])[:32]


def validate_relation(relation, nodes, ontology):
    rules = {r['type']:r for r in ontology['relation_types']}
    if relation.type not in rules or relation.source not in nodes or relation.target not in nodes:
        raise ContentError('Unknown relation type or endpoint')
    rule = rules[relation.type]
    if (nodes[relation.source].type not in rule['source_types']
            or nodes[relation.target].type not in rule['target_types']):
        raise ContentError('Relation endpoint type mismatch')
    if relation.source==relation.target:
        raise ContentError('Self relation rejected')
    if relation.id != relation_id(relation.source,relation.type,relation.target):
        raise ContentError('Relation identity mismatch')


def validate_bundle(raw):
    bundle = Bundle.model_validate_json(raw) if isinstance(raw,(str,bytes)) else Bundle.model_validate(raw)
    ontology = json.loads(ONTOLOGY.read_text())
    if bundle.ontology_hash!=digest(ontology):
        raise ContentError('Ontology version mismatch')
    nodes = {n.id:n for n in bundle.nodes}; sources = {s.id:s for s in bundle.sources}
    if len(nodes)!=len(bundle.nodes) or len(sources)!=len(bundle.sources):
        raise ContentError('Duplicate node/source identity')
    seen_relations = set()
    for source in bundle.sources:
        if text_hash(source.text)!=source.text_hash:
            raise ContentError('Source text hash mismatch')
    for node in bundle.nodes:
        if node.type not in ontology['node_type_values']:
            raise ContentError('Unknown node type')
    for relation in bundle.relations:
        validate_relation(relation,nodes,ontology)
        if relation.id in seen_relations:
            raise ContentError('Duplicate relation')
        seen_relations.add(relation.id)
    for item in [*bundle.nodes,*bundle.relations]:
        if len(set(item.source_ids))!=len(item.source_ids) or not set(item.source_ids)<=sources.keys():
            raise ContentError('Unknown or duplicate source reference')
    for relation in bundle.relations:
        if relation.basis=='teaching_design' and not any(sources[s].kind=='teaching_design' for s in relation.source_ids):
            raise ContentError('Teaching relation needs explicit design provenance')
    # A directed prerequisite cycle cannot provide a usable ordering.
    outgoing = {n:[] for n in nodes}
    for r in bundle.relations:
        if r.type=='PREREQUISITE_OF':outgoing[r.source].append(r.target)
    visiting,done = set(),set()
    def visit(n):
        if n in visiting:raise ContentError('Prerequisite cycle')
        if n in done:return
        visiting.add(n)
        for target in outgoing[n]:visit(target)
        visiting.remove(n);done.add(n)
    for n in nodes:visit(n)
    expected = {(kind,item.id):digest(item.model_dump()) for kind,items in
                [('source',bundle.sources),('node',bundle.nodes),('relation',bundle.relations)] for item in items}
    reviews = {(r.kind,r.item_id):r for r in bundle.reviews}
    if len(reviews)!=len(bundle.reviews) or set(reviews)!=set(expected):
        raise ContentError('Every item requires one explicit review')
    if any(r.decision!='approved' or r.item_hash!=expected[key] for key,r in reviews.items()):
        raise ContentError('Unapproved or stale review')
    return bundle


def snapshot(bundle):
    return GraphSnapshot(release=reference(bundle),nodes=sorted(bundle.nodes,key=lambda n:n.id),
        relations=sorted(bundle.relations,key=lambda r:r.id),sources=sorted(bundle.sources,key=lambda s:s.id))
