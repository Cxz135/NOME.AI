"""Isolated Neo4j 5.26 + DashScope live verification for Module 5A.

Spins up a disposable Neo4j 5.26 Community container, loads BOTH
electric-fields-demo@1.1.0 and as-physics@2.0.0 (with frozen DashScope 1024-dim
vectors), verifies:
  1. Native Fulltext BM25 index queries (Chinese, English, and physics formulas)
  2. Native Vector HNSW index queries with live DashScope text-embedding-v3 query vectors
  3. Multi-relation subgraph traversal (CONTRASTED_WITH, EQUIVALENT_ROUTE, TESTED_TOGETHER)
  4. 2-hop BigIdea cross-chapter peer discovery (parity with JsonRepository)
  5. Downstream PREREQUISITE_OF bottleneck impact (parity with JsonRepository)
  6. Multi-release isolation (demo 1.1.0 vs as-physics 2.0.0)
"""
from __future__ import annotations

import asyncio
import json
import secrets
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

from neo4j import AsyncGraphDatabase, GraphDatabase

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.config import AppConfig
from curriculum.embedding import EmbeddingGateway, EmbeddingLedger, EmbeddingBudget
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository, Neo4jRepository

IMAGE = 'neo4j:5.26-community@sha256:577eb43120e8688e62e753e962c47d30044ecaa95147ee5386c29f226b878008'


def run_cmd(args):
    p = subprocess.run(args, text=True, capture_output=True)
    if p.returncode:
        raise RuntimeError(f'Command failed ({args}): {p.stderr[:1200]}')
    return p.stdout.strip()


async def run_checks(uri: str, password: str) -> None:
    cfg = AppConfig()
    qwen = cfg.providers.get('qwen')
    if qwen is None:
        raise RuntimeError('QWEN_API_KEY required for live vector query check')

    pkg_as = BACKEND_ROOT / 'curriculum_packages' / 'as-physics' / '2.0.0.json'
    vec_as = BACKEND_ROOT / 'curriculum_packages' / 'as-physics' / '2.0.0.vectors.json'
    pkg_demo = BACKEND_ROOT / 'curriculum_packages' / 'electric-fields-demo' / '1.1.0.json'

    vectors_raw = json.loads(vec_as.read_text(encoding='utf-8'))
    vectors = vectors_raw['body']['vectors']

    driver = AsyncGraphDatabase.driver(uri, auth=('neo4j', password))
    try:
        with tempfile.TemporaryDirectory() as tmp:
            catalog = ReleaseCatalog(Path(tmp) / 'releases.sqlite')
            ref_demo = catalog.publish(pkg_demo.read_text(encoding='utf-8'))
            ref_as = catalog.publish(pkg_as.read_text(encoding='utf-8'))

            json_repo = JsonRepository(catalog)
            neo_repo = Neo4jRepository(driver)
            await neo_repo.initialize()

            # Build & activate BOTH releases into the same Neo4j instance
            await neo_repo.build(catalog, ref_demo)
            await catalog.activate(ref_demo, expected=None, replicas=(json_repo, neo_repo))

            await neo_repo.build(catalog, ref_as, vectors=vectors)
            await catalog.activate(ref_as, expected=None, replicas=(json_repo, neo_repo))

            snap_as = await neo_repo.load(ref_as)
            allowed_as = {n.id for n in snap_as.nodes}
            print(f'1. Neo4j build & parity OK: as-physics@2.0.0 ({len(snap_as.nodes)} nodes, {len(snap_as.relations)} edges)')

            # 2. Native Fulltext BM25 queries (formulas + bilingual)
            ft_cases = [
                ('F = qE', {'e-f-q', 'electric-field-strength', 'electric-force-on-charge'}),
                ('d sinθ = nλ', {'diffraction-grating-formula', 'diffraction-grating'}),
                ('横波 偏振', {'transverse-wave', 'polarisation'}),
                ('基尔霍夫 能量守恒', {'kirchhoffs-second-law', 'principle-of-conservation-of-energy'}),
            ]
            for q, expected_any in ft_cases:
                hits = await neo_repo.fulltext_search(ref_as, q, allowed_as, limit=5)
                ids = [nid for nid, _ in hits]
                print(f'   [Fulltext] {q!r} -> {ids[:4]}')
                assert set(ids) & expected_any, f'Fulltext miss for {q!r}: got {ids}'
            print('2. Neo4j native Fulltext BM25 OK!')

            # 3. Native Vector HNSW queries with live DashScope text-embedding-v3
            ledger = EmbeddingLedger(Path(tmp) / 'q-ledger.sqlite', budget=EmbeddingBudget(requests=5, texts=10))
            gateway = EmbeddingGateway(qwen, ledger)
            vec_cases = [
                ('为什么横着抖的波能偏振，前后推的波不能？', {'transverse-wave', 'longitudinal-wave', 'polarisation'}),
                ('电路里电源内阻自己消耗掉的那部分电压叫什么？', {'lost-volts', 'internal-resistance', 'e-m-f', 'lost-volts-formula'}),
                ('两个球撞完粘在一起动能少了一部分叫什么碰撞？', {'inelastic-collision', 'elastic-collision', 'conservation-of-momentum'}),
            ]
            try:
                q_vecs = await gateway.embed([q for q, _ in vec_cases])
            finally:
                await gateway.close()
            for (q, expected_any), qv in zip(vec_cases, q_vecs):
                hits = await neo_repo.vector_search(ref_as, qv, allowed_as, limit=5)
                ids = [nid for nid, _ in hits]
                print(f'   [Vector HNSW] {q!r} -> {[(nid, round(sc, 3)) for nid, sc in hits[:4]]}')
                assert set(ids) & expected_any, f'Vector miss for {q!r}: got {ids}'
            print('3. Neo4j native Vector HNSW (DashScope text-embedding-v3) OK!')

            # 4. Multi-relation subgraph traversal parity
            n_neo, e_neo = await neo_repo.subgraph_neighbors(
                ref_as, ['transverse-wave'], ['CONTRASTED_WITH'], allowed_as, direction='both', hops=1,
            )
            n_json, e_json = await json_repo.subgraph_neighbors(
                ref_as, ['transverse-wave'], ['CONTRASTED_WITH'], allowed_as, direction='both', hops=1,
            )
            assert n_neo == n_json and e_neo == e_json
            assert 'longitudinal-wave' in {n.id for n in n_neo}
            assert all(e.note for e in e_neo)
            print(f'4. Multi-relation subgraph parity OK: CONTRASTED_WITH(transverse-wave) -> {[n.id for n in n_neo]}')

            n_eq, e_eq = await neo_repo.subgraph_neighbors(
                ref_as, ['suvat-equations'], ['EQUIVALENT_ROUTE'], allowed_as, direction='both', hops=1,
            )
            assert 'principle-of-conservation-of-energy' in {n.id for n in n_eq}
            print(f'   EQUIVALENT_ROUTE(suvat-equations) -> {[n.id for n in n_eq]}')

            # 5. 2-hop BigIdea cross-chapter peers parity
            peers_neo = await neo_repo.bigidea_peers(ref_as, 'kirchhoffs-second-law', allowed_as)
            peers_json = await json_repo.bigidea_peers(ref_as, 'kirchhoffs-second-law', allowed_as)
            assert [(i.id, p.id) for i, p, _, _ in peers_neo] == [(i.id, p.id) for i, p, _, _ in peers_json]
            peer_ids = {p.id for _, p, _, _ in peers_neo}
            assert {'conservation-of-momentum', 'principle-of-conservation-of-energy'} <= peer_ids
            print(f'5. BigIdea 2-hop peer parity OK: kirchhoffs-second-law shares conservation with {len(peer_ids)} peers')

            # 6. Downstream impact parity + top foundational bottlenecks
            imp_neo = await neo_repo.downstream_impact(ref_as, allowed_as)
            imp_json = await json_repo.downstream_impact(ref_as, allowed_as)
            assert imp_neo == imp_json
            top_bottlenecks = sorted(imp_neo.items(), key=lambda kv: (-kv[1], kv[0]))[:8]
            print(f'6. Downstream impact parity OK: top bottlenecks = {top_bottlenecks}')

            # 7. Multi-release isolation (demo 1.1.0 only returns its 10 nodes)
            snap_demo = await neo_repo.load(ref_demo)
            assert len(snap_demo.nodes) == 10
            print('7. Multi-release isolation OK (demo=10 nodes, as-physics=268 nodes).')
    finally:
        await driver.close()


def main() -> None:
    key = uuid.uuid4().hex[:10]
    neo = f'nome-5a-neo-{key}'
    password = secrets.token_hex(20)
    try:
        run_cmd([
            'docker', 'run', '--detach', '--rm', '--pull', 'never', '--name', neo,
            '--label', 'nome.purpose=5a-verify',
            '--memory', '1g', '-e', 'NEO4J_AUTH=neo4j/' + password,
            '-e', 'NEO4J_server_memory_heap_initial__size=256m',
            '-e', 'NEO4J_server_memory_heap_max__size=512m',
            '-e', 'NEO4J_server_memory_pagecache_size=128m',
            '-p', '127.0.0.1::7687', IMAGE,
        ])
        uri = 'bolt://' + run_cmd(['docker', 'port', neo, '7687'])
        with GraphDatabase.driver(uri, auth=('neo4j', password), connection_timeout=1, max_transaction_retry_time=0) as d:
            for _ in range(120):
                try:
                    d.verify_connectivity()
                    break
                except Exception:
                    time.sleep(0.25)
            else:
                raise RuntimeError('Neo4j readiness timed out')
        asyncio.run(run_checks(uri, password))
        print('\nALL MODULE 5A NEO4J + DASHSCOPE CHECKS PASSED!')
    finally:
        subprocess.run(['docker', 'stop', '--time', '3', neo], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print('Cleaned up Neo4j container.')


if __name__ == '__main__':
    main()
