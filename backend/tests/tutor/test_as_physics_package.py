import asyncio
import json
from pathlib import Path
import tempfile
import unittest

from curriculum.embedding import EmbeddingProfile
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository, _lucene_query
from curriculum.validation import digest, reference, snapshot, validate_bundle
from curriculum.vector_index import VectorIndexStore

BACKEND_ROOT = Path(__file__).resolve().parents[2]
PKG_PATH = BACKEND_ROOT / 'curriculum_packages' / 'as-physics' / '2.0.0.json'
VEC_PATH = BACKEND_ROOT / 'curriculum_packages' / 'as-physics' / '2.0.0.vectors.json'
DEMO_110_PATH = BACKEND_ROOT / 'curriculum_packages' / 'electric-fields-demo' / '1.1.0.json'


class AsPhysicsPackageTests(unittest.TestCase):
    def test_legacy_demo_manifest_hash_unchanged(self) -> None:
        bundle = validate_bundle(DEMO_110_PATH.read_text(encoding='utf-8'))
        self.assertEqual(
            reference(bundle).manifest_hash,
            '525bcbb24787c1dbeaad6ddcb347979778c5eb7499e9d8f51d36b6c3b1da5a03',
        )

    def test_full_as_physics_package_validates_with_bilingual_and_curated_relations(self) -> None:
        bundle = validate_bundle(PKG_PATH.read_text(encoding='utf-8'))
        self.assertEqual(bundle.package_id, 'as-physics')
        self.assertEqual(bundle.release_version, '2.0.0')
        self.assertEqual(len(bundle.nodes), 268)
        self.assertTrue(all(n.zh_name for n in bundle.nodes))

        by_type = {}
        for r in bundle.relations:
            by_type.setdefault(r.type, []).append(r)
        self.assertGreaterEqual(len(by_type['CONTRASTED_WITH']), 25)
        self.assertTrue(all(r.note for r in by_type['CONTRASTED_WITH']))
        self.assertGreaterEqual(len(by_type['EQUIVALENT_ROUTE']), 6)
        self.assertTrue(all(r.note for r in by_type['EQUIVALENT_ROUTE']))
        self.assertGreaterEqual(len(by_type['TESTED_TOGETHER']), 30)

    def test_frozen_vector_artifact_validates_against_package(self) -> None:
        bundle = validate_bundle(PKG_PATH.read_text(encoding='utf-8'))
        snap = snapshot(bundle)
        raw = json.loads(VEC_PATH.read_text(encoding='utf-8'))
        profile = EmbeddingProfile(
            endpoint_hash=raw['body']['profile']['endpoint_hash'],
            provider=raw['body']['profile']['provider'],
            model=raw['body']['profile']['model'],
            dimensions=raw['body']['profile']['dimensions'],
            protocol=raw['body']['profile']['protocol'],
        )
        with tempfile.TemporaryDirectory() as tmp:
            store = VectorIndexStore(Path(tmp) / 'vec.sqlite')
            loaded = store.install_frozen(raw['index_id'], raw['body'], snap, profile)
            self.assertEqual(len(loaded['vectors']), 268)

    def test_json_repository_new_queries_and_lucene_escaping(self) -> None:
        self.assertNotIn('^', _lucene_query('v^2 = u^2 + 2as').replace(r'\^', ''))
        self.assertTrue(_lucene_query('横波 与 纵波 (F = qE)'))

        async def _check():
            with tempfile.TemporaryDirectory() as tmp:
                catalog = ReleaseCatalog(Path(tmp) / 'releases.sqlite')
                ref = catalog.publish(PKG_PATH.read_text(encoding='utf-8'))
                repo = JsonRepository(catalog)
                snap = await repo.load(ref)
                allowed = {n.id for n in snap.nodes}

                # Fulltext fallback
                hits = await repo.fulltext_search(ref, '横波 偏振', allowed, limit=5)
                hit_ids = [nid for nid, _ in hits]
                self.assertIn('transverse-wave', hit_ids)

                # Multi-relation subgraph
                nodes, edges = await repo.subgraph_neighbors(
                    ref, ['transverse-wave'], ['CONTRASTED_WITH'], allowed, direction='both', hops=1,
                )
                self.assertIn('longitudinal-wave', {n.id for n in nodes})
                self.assertTrue(all(e.type == 'CONTRASTED_WITH' and e.note for e in edges))

                # BigIdea cross-chapter peers
                peers = await repo.bigidea_peers(ref, 'kirchhoffs-second-law', allowed)
                peer_ids = {peer.id for _, peer, _, _ in peers}
                self.assertIn('conservation-of-momentum', peer_ids)
                self.assertIn('principle-of-conservation-of-energy', peer_ids)

                # Downstream impact
                impact = await repo.downstream_impact(ref, allowed)
                self.assertEqual(len(impact), 268)
                self.assertGreater(impact['electric-field'], 0)

        asyncio.run(_check())


if __name__ == '__main__':
    unittest.main()
