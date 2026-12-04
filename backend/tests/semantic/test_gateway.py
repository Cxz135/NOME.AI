"""Constructed malformed responses exercise the REAL HTTP parsing/SQLite boundary.
These vectors test mechanics only; quality is evaluated separately with live data.
"""
import asyncio
import copy
import json
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
import httpx
from curriculum.embedding import EmbeddingGateway,EmbeddingLedger,EmbeddingBudget,EmbeddingBudgetExceeded,EmbeddingUnavailable
from curriculum.validation import ContentError,validate_bundle,snapshot
from curriculum.vector_index import VectorIndexStore,documents

ROOT=Path(__file__).resolve().parents[3]


class GatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.ledger=EmbeddingLedger(Path(self.tmp.name)/'ledger.sqlite')
        self.provider=SimpleNamespace(embeddings_url='https://example.invalid/embeddings',api_key='test-only')
        self.requests=[]

    def gateway(self,mutate=None,*,status=200):
        async def handler(request):
            body=json.loads(request.content);self.requests.append(body)
            raw={'model':'text-embedding-v3','data':[
                {'index':i,'embedding':[1.0]+[0.0]*1023} for i in range(len(body['input']))],
                'usage':{'prompt_tokens':len(body['input']),'total_tokens':len(body['input'])}}
            if mutate:mutate(raw)
            return httpx.Response(status,content=json.dumps(raw),headers={'Content-Type':'application/json'})
        client=httpx.AsyncClient(transport=httpx.MockTransport(handler));self.addAsyncCleanup(client.aclose)
        return EmbeddingGateway(self.provider,self.ledger,client=client)

    async def test_response_order_cache_dedup_and_restart(self):
        gateway=self.gateway(lambda r:r['data'].reverse())
        result=await gateway.embed(['first','second','first'])
        self.assertEqual(len(result),3);self.assertEqual(len(self.requests),1)
        self.assertEqual(self.requests[0]['input'],['first','second'])
        reopened=EmbeddingLedger(self.ledger.path)
        self.assertEqual(len(await EmbeddingGateway(self.provider,reopened,client=gateway.client).embed(['first'])),1)
        self.assertEqual(len(self.requests),1)
        self.assertEqual(reopened.report()[0]['status'],'completed')

    async def test_duplicate_missing_boolean_and_out_of_range_indices(self):
        mutations=[lambda r:r['data'].__setitem__(1,copy.deepcopy(r['data'][0])),
            lambda r:r['data'].pop(),lambda r:r['data'][0].update(index=True),lambda r:r['data'][0].update(index=7)]
        for i,mutate in enumerate(mutations):
            with self.assertRaises(ContentError):await self.gateway(mutate).embed([f'x{i}',f'y{i}'])
        self.assertEqual(len(self.requests),4)
        self.assertTrue(all(r['status']=='failed' for r in self.ledger.report()))

    async def test_dimensions_nan_infinity_bool_and_zero_vectors(self):
        for i,vector in enumerate([[1.0], [float('nan')]+[0.0]*1023,[float('inf')]+[0.0]*1023,
                                   [True]+[0.0]*1023,[0.0]*1024]):
            with self.assertRaises(ContentError):
                await self.gateway(lambda r:r['data'][0].update(embedding=vector)).embed([f'case{i}'])

    async def test_usage_and_model_mismatch(self):
        for i,mutate in enumerate([lambda r:r.update(usage={'total_tokens':-1}),
                                  lambda r:r.update(model='other-model')]):
            with self.assertRaises(ContentError):await self.gateway(mutate).embed([f'u{i}'])

    async def test_http_failure_does_not_retry_or_cache(self):
        gateway=self.gateway(status=503)
        with self.assertRaises(EmbeddingUnavailable):await gateway.embed(['offline'])
        self.assertEqual(len(self.requests),1);self.assertIsNone(self.ledger.cached(gateway.profile,'offline'))

    async def test_protocol_failure_is_recorded_without_retry(self):
        calls=[]
        async def broken(request):
            calls.append(request)
            raise httpx.RemoteProtocolError('incomplete response')
        client=httpx.AsyncClient(transport=httpx.MockTransport(broken));self.addAsyncCleanup(client.aclose)
        gateway=EmbeddingGateway(self.provider,self.ledger,client=client)
        with self.assertRaises(EmbeddingUnavailable):await gateway.embed(['protocol failure'])
        self.assertEqual(len(calls),1)
        self.assertEqual(self.ledger.report()[0]['status'],'failed')

    async def test_result_must_match_durable_reservation(self):
        gateway=self.gateway();rid=self.ledger.reserve(gateway.profile,['reserved input'])
        with self.assertRaises(ContentError):
            self.ledger.finish(rid,gateway.profile,['different input'],vectors=[[1.0]+[0.0]*1023])
        self.assertEqual(self.ledger.report()[0]['status'],'reserved')
        self.assertIsNone(self.ledger.cached(gateway.profile,'different input'))

    async def test_budget_survives_restart_and_reserved_unknown_counts(self):
        gateway=self.gateway()
        for i in range(8):self.ledger.reserve(gateway.profile,[f'reserved-{i}'])
        with self.assertRaises(EmbeddingBudgetExceeded):await gateway.embed(['ninth'])
        with self.assertRaises(EmbeddingBudgetExceeded):EmbeddingLedger(self.ledger.path,EmbeddingBudget(requests=9))
        self.assertEqual(len(self.requests),0)

    async def test_input_byte_limit_and_concurrent_reservations(self):
        gateway=self.gateway()
        with self.assertRaises(EmbeddingBudgetExceeded):await gateway.embed(['中'*1000])
        async def reserve(i):return await asyncio.to_thread(self.ledger.reserve,gateway.profile,[f'c{i}'])
        results=await asyncio.gather(*(reserve(i) for i in range(10)),return_exceptions=True)
        self.assertEqual(sum(isinstance(x,EmbeddingBudgetExceeded) for x in results),2)

    async def test_index_atomic_activation_rebuild_and_corruption(self):
        data=snapshot(validate_bundle((ROOT/'backend/curriculum_packages/electric-fields-demo/1.0.0.json').read_text()))
        indexes=VectorIndexStore(Path(self.tmp.name)/'index.sqlite');gateway=self.gateway()
        iid=await indexes.build(data,gateway)
        with self.assertRaises(ContentError):indexes.active(data,gateway.profile)
        indexes.activate(iid,data,gateway.profile)
        self.assertEqual(await indexes.build(data,gateway),iid);self.assertEqual(len(self.requests),1)
        with self.assertRaises(ContentError):indexes.activate(iid,data,gateway.profile)
        bad=data.model_copy(update={'release':data.release.model_copy(update={'release_version':'2'})})
        with self.assertRaises(ContentError):indexes.load(iid,bad,gateway.profile)
        with sqlite3.connect(indexes.path) as db:db.execute('UPDATE indexes SET body=?',('{}',))
        with self.assertRaises(ContentError):indexes.load(iid,data,gateway.profile)

    async def test_failed_build_never_creates_an_index(self):
        data=snapshot(validate_bundle((ROOT/'backend/curriculum_packages/electric-fields-demo/1.0.0.json').read_text()))
        indexes=VectorIndexStore(Path(self.tmp.name)/'index.sqlite')
        with self.assertRaises(EmbeddingUnavailable):await indexes.build(data,self.gateway(status=503))
        with sqlite3.connect(indexes.path) as db:self.assertEqual(db.execute('SELECT count(*) FROM indexes').fetchone()[0],0)

    async def test_cache_corruption_is_integrity_error(self):
        gateway=self.gateway();await gateway.embed(['cached'])
        with sqlite3.connect(self.ledger.path) as db:db.execute('UPDATE vectors SET body=?',('[0]',))
        with self.assertRaises(ContentError):await gateway.embed(['cached'])
