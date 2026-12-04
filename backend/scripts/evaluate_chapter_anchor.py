"""Frozen E2B evaluation. Default replay reads no credentials and uses no network."""
import argparse
import asyncio
from dataclasses import asdict
import json
from pathlib import Path

from curriculum.embedding import EmbeddingGateway, EmbeddingLedger, EmbeddingProfile, validate_vectors
from curriculum.semantic_anchor import AnchorPolicy, E2B_BUDGET, rank_anchors
from curriculum.validation import ContentError, canonical, digest, snapshot, validate_bundle
from curriculum.vector_index import VectorIndexStore, documents
from scripts.evaluate_semantic import frozen


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / 'tests/semantic/fixtures/e2b'
RUNTIME = ROOT / '.runtime/e2b-semantic'
LEDGER = RUNTIME / 'ledger.sqlite'
INDEXES = RUNTIME / 'indexes.sqlite'
REQUIRED_ANCHORS = ('h01', 'h02', 'h03')


def load_json(name):
    return json.loads((FIXTURES / name).read_text(encoding='utf-8'))


def inputs():
    dataset, lock = load_json('queries.json'), load_json('queries.lock.json')
    if (digest(dataset) != lock['dataset_hash'] or dataset['release'] != lock['release']
            or dataset['version'] != lock['schema']):
        raise ContentError('E2B evaluation fixture changed')
    corpus = ROOT / 'curriculum_packages/electric-fields-demo/1.1.0.json'
    data = snapshot(validate_bundle(corpus.read_text(encoding='utf-8')))
    query_rows = dataset['queries']
    tune = [row for row in query_rows if row['split'] == 'tune']
    holdout = [row for row in query_rows if row['split'] == 'holdout']
    if (data.release.model_dump() != dataset['release'] or len(data.nodes) != 10
            or len(query_rows) != lock['frozen_queries'] or (len(tune), len(holdout)) != (6, 10)):
        raise ContentError('E2B corpus version or evaluation split changed')
    if len({row['id'] for row in query_rows}) != 16 or len({row['text'] for row in query_rows}) != 16:
        raise ContentError('Duplicate E2B evaluation identities')
    if {row['group'] for row in tune} & {row['group'] for row in holdout}:
        raise ContentError('E2B question-family split leakage')
    released_nodes = {node.id for node in data.nodes}
    for row in query_rows:
        if (not row['text'].strip() or len(row['text'].encode()) > E2B_BUDGET.max_text_bytes
                or not set(row['allowed_anchors']) <= released_nodes
                or row['intent'] not in {'concept', 'diagnosis', 'clarify', 'insufficient_evidence'}
                or bool(row['allowed_anchors']) != (row['intent'] in {'diagnosis', 'concept'})):
            raise ContentError('Invalid E2B gold label')
    return data, lock, tune, holdout


def assess(data, queries, policy, *, vectors=None, query_vectors=None):
    allowed = {node.id for node in data.nodes}
    rows = []
    for q in queries:
        result = rank_anchors(data, q['text'], allowed, vectors=vectors,
                              query_vector=query_vectors[q['id']] if query_vectors else None,
                              policy=policy)
        gold = set(q['allowed_anchors'])
        top = result.ranked[0][0] if result.ranked else None
        selected = result.candidates[0][0] if result.status == 'ok' else None
        rows.append({
            'id': q['id'], 'intent': q['intent'], 'expected_anchors': q['allowed_anchors'],
            'status': result.status, 'top1': top, 'selected': selected,
            'candidates': [list(item) for item in result.candidates],
            'ranks': [list(item) for item in result.ranked],
            'top1_correct': top in gold if gold else None,
            'accepted_correct': selected in gold if gold else None,
            'unsupported_non_abstention': selected is not None if not gold else None,
        })
    return rows


def metrics(rows):
    supported = [row for row in rows if row['accepted_correct'] is not None]
    unsupported = [row for row in rows if row['unsupported_non_abstention'] is not None]
    return {
        'queries': len(rows),
        'supported': len(supported), 'unsupported_or_ambiguous': len(unsupported),
        'top1_correct': sum(row['top1_correct'] for row in supported),
        'accepted_correct': sum(row['accepted_correct'] for row in supported),
        'accepted_wrong': sum(row['selected'] is not None and not row['accepted_correct'] for row in supported),
        'unsupported_non_abstentions': sum(row['unsupported_non_abstention'] for row in unsupported),
        'abstentions': sum(row['status'] != 'ok' for row in rows),
    }


def calibrate(data, rows, vectors, qvectors):
    if len(rows) != 6 or any(row['split'] != 'tune' for row in rows):
        raise ContentError('Only the frozen tuning split may set an E2B policy')
    grid = [AnchorPolicy(dense_threshold=threshold, ambiguity_margin=margin)
            for threshold in (0.36, 0.42, 0.48, 0.52, 0.58, 0.64, 0.70)
            for margin in (0.0, 0.02, 0.04)]

    def objective(policy):
        scores = metrics(assess(data, rows, policy, vectors=vectors, query_vectors=qvectors))
        recall = scores['accepted_correct'] / scores['supported']
        abstention = 1 - scores['unsupported_non_abstentions'] / scores['unsupported_or_ambiguous']
        # Stable tie-breaks prefer more correct anchors, then fewer wrong
        # positive anchors and the original 0.52 / 0.02 neighborhood.
        return (recall + abstention, scores['accepted_correct'], -scores['accepted_wrong'],
                -abs(policy.dense_threshold - 0.52), -abs(policy.ambiguity_margin - 0.02))

    return max(grid, key=objective)


def evaluate(data, lock, rows, artifact, qvectors, policy):
    methods = {
        'lexical': assess(data, rows, AnchorPolicy()),
        'dense_0_52': assess(data, rows, AnchorPolicy(), vectors=artifact['body']['vectors'], query_vectors=qvectors),
        'dense_calibrated': assess(data, rows, policy, vectors=artifact['body']['vectors'], query_vectors=qvectors),
    }
    compare = {name: {'rows': results, 'metrics': metrics(results)} for name, results in methods.items()}
    chosen = {row['id']: row for row in methods['dense_calibrated']}
    return {
        'dataset_hash': lock['dataset_hash'], 'index_id': artifact['index_id'], 'anchor_policy': asdict(policy),
        'release': data.release.model_dump(), 'methods': compare,
        'required_anchors': {case: chosen[case]['accepted_correct'] for case in REQUIRED_ANCHORS},
        'scope': ('Retrieval-only comparison over a constructed, released electric-fields fixture. '
                  'Unsupported or ambiguous questions can retrieve nearby topics. Evaluate the teaching '
                  'response and graph action separately using the Chat runtime.'),
    }


def _capture_receipts(ledger, texts):
    public = set(texts)
    result = []
    for row in ledger.report():
        if set(row['inputs']) <= public:
            result.append({key: value for key, value in row.items() if key != 'inputs'})
    return {'budget': asdict(E2B_BUDGET), 'requests': result}


async def live():
    from app.config import AppConfig

    data, lock, tune, holdout = inputs()
    config = AppConfig()
    if config.qwen_embedding_model != 'text-embedding-v3' or 'qwen' not in config.providers:
        raise ContentError('Approved E2B Qwen deployment unavailable')
    marker = FIXTURES / 'capture-started.json'
    if (marker.exists() or (FIXTURES / 'index.json').exists()) and not LEDGER.is_file():
        raise ContentError('E2B ledger was lost; cannot reset the approved budget')
    ledger = EmbeddingLedger(LEDGER, E2B_BUDGET)
    if (FIXTURES / 'receipts.json').exists():
        old_ids = {row['request_id'] for row in load_json('receipts.json')['requests']}
        if not old_ids <= {row['request_id'] for row in ledger.report()}:
            raise ContentError('E2B ledger does not contain its previous reservations')
    gateway = EmbeddingGateway(config.providers['qwen'], ledger)
    indexes = VectorIndexStore(INDEXES)
    try:
        # Written outside the disposable runtime directory before any network call.
        frozen(marker, {'dataset_hash': lock['dataset_hash'], 'profile': gateway.profile.wire(),
                        'budget': asdict(E2B_BUDGET)})
        index_id = await indexes.build(data, gateway)
        artifact = {'index_id': index_id, 'body': indexes.load(index_id, data, gateway.profile)}
        frozen(FIXTURES / 'index.json', artifact)
        qvectors = dict(zip((q['id'] for q in tune), await gateway.embed([q['text'] for q in tune])))
        policy = calibrate(data, tune, artifact['body']['vectors'], qvectors)
        policy_record = {'dataset_hash': lock['dataset_hash'], 'index_id': index_id,
                         'release': data.release.model_dump(), 'anchor_policy': asdict(policy)}
        # Freeze policy selection before the holdout is queried or read.
        frozen(FIXTURES / 'policy-calibrated.json', policy_record)
        qvectors.update(zip((q['id'] for q in holdout), await gateway.embed([q['text'] for q in holdout])))
        result = evaluate(data, lock, holdout, artifact, qvectors, policy)
        frozen(FIXTURES / 'query-vectors.json', {'index_id': index_id, 'dataset_hash': lock['dataset_hash'],
                                               'vectors': qvectors, 'vectors_hash': digest(qvectors)})
        frozen(FIXTURES / 'report.json', result)
        frozen(FIXTURES / 'policy.json', {
            **policy_record, 'opt_in_approved': all(result['required_anchors'].values()),
        })
        texts = [d['text'] for d in documents(data)] + [q['text'] for q in tune + holdout]
        frozen(FIXTURES / 'receipts.json', _capture_receipts(ledger, texts))
        try:
            active = indexes.active(data, gateway.profile)
        except ContentError as exc:
            if str(exc) != 'No active vector index':
                raise
            indexes.activate(index_id, data, gateway.profile)
        else:
            if active != index_id:
                raise ContentError('Unexpected active E2B index')
        print(json.dumps({'index_id': index_id, 'anchor_policy': asdict(policy),
                          'required_anchors': result['required_anchors'],
                          'metrics': {k: v['metrics'] for k, v in result['methods'].items()},
                          'requests': len(ledger.report())}, ensure_ascii=False, indent=2))
    finally:
        await gateway.close()


def replay():
    data, lock, tune, holdout = inputs()
    artifact = load_json('index.json')
    index = artifact['body']
    if digest(index) != artifact['index_id']:
        raise ContentError('E2B replay index hash mismatch')
    profile = EmbeddingProfile(**index['profile'])
    if ({key: value for key, value in index.items() if key != 'vectors'} != VectorIndexStore.identity(data, profile)
            or set(index['vectors']) != {n.id for n in data.nodes}):
        raise ContentError('E2B replay index identity mismatch')
    validate_vectors(list(index['vectors'].values()), len(data.nodes), profile.dimensions)
    cache = load_json('query-vectors.json')
    policy_record = load_json('policy-calibrated.json')
    if any(rec['dataset_hash'] != lock['dataset_hash'] or rec['index_id'] != artifact['index_id']
           for rec in (cache, policy_record)):
        raise ContentError('E2B replay artifacts disagree on release or evaluation identity')
    qvectors = cache['vectors']
    if (policy_record['release'] != data.release.model_dump() or cache['vectors_hash'] != digest(qvectors)
            or set(qvectors) != {q['id'] for q in tune + holdout}):
        raise ContentError('E2B frozen query inputs changed')
    validate_vectors(list(qvectors.values()), len(tune + holdout), profile.dimensions)
    policy = calibrate(data, tune, index['vectors'], qvectors)
    if asdict(policy) != policy_record['anchor_policy']:
        raise ContentError('E2B frozen policy differs from the tuning result')
    result = evaluate(data, lock, holdout, artifact, qvectors, policy)
    if canonical(result) != canonical(load_json('report.json')):
        raise ContentError('E2B replay differs from the frozen evaluation')
    if load_json('policy.json') != {**policy_record, 'opt_in_approved': all(result['required_anchors'].values())}:
        raise ContentError('E2B recorded rollout policy differs from measured anchor results')
    print('E2B: frozen index, tuning policy and all holdout rows reproduced without network.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--live', action='store_true', help='run the explicitly authorized Qwen capture')
    modes.add_argument('--validate', action='store_true', help='verify the frozen inputs before capture')
    args = parser.parse_args()
    if args.live:
        asyncio.run(live())
    elif args.validate:
        _, lock, tune, holdout = inputs()
        print('E2B fixture:', lock['dataset_hash'], f'{len(tune)} tuning / {len(holdout)} holdout')
    else:
        replay()
