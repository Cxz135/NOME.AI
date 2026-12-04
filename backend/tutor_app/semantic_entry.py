"""Opt-in wiring for the bounded 1.1.0 free-Chat anchor experiment."""
import json
import os

import httpx

from curriculum.embedding import EmbeddingGateway, EmbeddingLedger, EmbeddingProfile
from curriculum.semantic_anchor import AnchorPolicy, AnchorRetrieval, E2B_BUDGET
from curriculum.validation import ContentError, digest, snapshot
from curriculum.vector_index import VectorIndexStore

from .service import ROOT


ARTIFACTS = ROOT / 'tests/semantic/fixtures/e2b'
RUNTIME = ROOT / '.runtime/e2b-semantic'


def _accepted(policy, evidence_path):
    if policy['opt_in_approved'] is not True or not evidence_path.is_file():
        return False
    evidence = json.loads(evidence_path.read_text())
    for key in ('release', 'index_id', 'dataset_hash', 'anchor_policy'):
        if evidence.get(key) != policy[key]:
            raise ContentError('Chapter semantic acceptance binding mismatch')
    return all(evidence.get('checks', {}).get(check) is True for check in (
        'concept_top1', 'personalized_plan', 'insufficient_course_evidence', 'stale_anchor_rejected',
    ))


async def configure_anchor(retrieval, ref, config):
    mode = os.environ.get('TUTOR_SEMANTIC_ANCHOR', '').strip()
    if mode not in {'', 'off', 'on', 'trial'}:
        raise ContentError('Invalid Tutor semantic anchor mode')
    if mode in {'', 'off'} or ref.release_version != '1.1.0':
        return None, None
    if mode == 'trial' and os.environ.get('NOME_TEST_E2B') != '1':
        raise ContentError('Trial policy requires the isolated E2B harness')

    policy_path, index_path = ARTIFACTS / 'policy.json', ARTIFACTS / 'index.json'
    if not policy_path.is_file() or not index_path.is_file():
        return (AnchorRetrieval(retrieval), None) if mode == 'trial' else (None, None)
    raw = json.loads(policy_path.read_text())
    policy = AnchorPolicy(**raw['anchor_policy'])
    artifact = json.loads(index_path.read_text())
    if raw['release'] != ref.model_dump() or artifact['index_id'] != raw['index_id']:
        raise ContentError('Chapter semantic artifact release mismatch')
    if mode == 'on' and not _accepted(raw, ARTIFACTS / 'runtime-acceptance.json'):
        return None, None
    provider = config.providers.get('qwen')
    if provider is None:
        return AnchorRetrieval(retrieval, policy=policy), None

    profile = EmbeddingProfile(endpoint_hash=digest(provider.embeddings_url),
                               model=getattr(config, 'qwen_embedding_model', 'text-embedding-v3'))
    data = snapshot(retrieval.catalog.resolve(ref, require_admitted=True))
    indexes = VectorIndexStore(RUNTIME / 'indexes.sqlite')
    indexes.install_frozen(artifact['index_id'], artifact['body'], data, profile)
    ledger_path = RUNTIME / 'ledger.sqlite'
    if not ledger_path.is_file():
        # An exported fixture alone cannot replenish the approved request budget.
        return AnchorRetrieval(retrieval, policy=policy), None
    ledger = EmbeddingLedger(ledger_path, budget=E2B_BUDGET)
    captured = json.loads((ARTIFACTS / 'receipts.json').read_text())
    known = {row['request_id'] for row in ledger.report()}
    if not {row['request_id'] for row in captured['requests']} <= known:
        raise ContentError('Chapter semantic ledger does not contain the frozen reservations')
    client = httpx.AsyncClient(timeout=5, follow_redirects=False)
    try:
        gateway = EmbeddingGateway(provider, ledger, profile=profile, client=client)
        return AnchorRetrieval(retrieval, gateway=gateway, indexes=indexes,
                               index_id=artifact['index_id'], policy=policy), client
    except BaseException:
        await client.aclose()
        raise
