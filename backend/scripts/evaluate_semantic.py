"""--live is an explicit bounded run; default replay NEVER loads API credentials."""
import argparse
import asyncio
import json
from pathlib import Path

from curriculum.embedding import EmbeddingGateway,EmbeddingLedger,EmbeddingProfile,validate_vectors
from curriculum.evaluation import calibrate,report
from curriculum.validation import ContentError,canonical,digest,validate_bundle,snapshot
from curriculum.vector_index import VectorIndexStore,documents

ROOT=Path(__file__).resolve().parents[1]
FIXTURES=ROOT/'tests/semantic/fixtures'
LIVE=FIXTURES/'live'
RUNTIME=ROOT/'.runtime/m10b'


def frozen(path,body):
    path.parent.mkdir(parents=True,exist_ok=True)
    raw=canonical(body)+'\n'
    if path.exists():
        if canonical(json.loads(path.read_text()))!=canonical(body):raise ContentError(f'Frozen artifact differs: {path.name}')
        return
    with path.open('x') as out:out.write(raw);out.flush()


def inputs():
    dataset=json.loads((FIXTURES/'eval-v1.json').read_text());lock=json.loads((FIXTURES/'eval-v1.lock.json').read_text())
    if digest(dataset)!=lock['dataset_hash']:raise ContentError('Evaluation fixture changed')
    data=snapshot(validate_bundle((ROOT/'curriculum_packages/electric-fields-demo/1.0.0.json').read_text()))
    if data.release.model_dump()!=dataset['release']:raise ContentError('Evaluation content version changed')
    if len(dataset['queries'])!=24 or sum(q['split']=='dev' for q in dataset['queries'])!=8:raise ContentError('Invalid evaluation split')
    dev_groups={q['group'] for q in dataset['queries'] if q['split']=='dev'}
    if any(q['group'] in dev_groups for q in dataset['queries'] if q['split']=='holdout'):raise ContentError('Group split leakage')
    return dataset,lock,data


async def live():
    from app.config import AppConfig
    dataset,lock,data=inputs()
    config=AppConfig()
    if config.qwen_embedding_model!='text-embedding-v3' or 'qwen' not in config.providers:
        raise ContentError('Approved embedding configuration unavailable')
    ledger=EmbeddingLedger(RUNTIME/'ledger.sqlite')
    # If ledger was lost, existing exports are NOT permission to start a new budget.
    if (LIVE/'receipts.json').exists() and not ledger.report():
        raise ContentError('Live ledger missing; refuse to reset the approved budget')
    gateway=EmbeddingGateway(config.providers['qwen'],ledger)
    indexes=VectorIndexStore(RUNTIME/'indexes.sqlite')
    try:
        # Capability probe is the first real document, so its vector is reused.
        await gateway.embed([documents(data)[0]['text']])
        iid=await indexes.build(data,gateway)
        try:active=indexes.active(data,gateway.profile)
        except ContentError:active=None
        if active is None:indexes.activate(iid,data,gateway.profile)
        elif active!=iid:raise ContentError('Unexpected active index')
        index=indexes.load(iid,data,gateway.profile)
        frozen(LIVE/'index.json',{'index_id':iid,'body':index})
        dev=[q for q in dataset['queries'] if q['split']=='dev']
        dev_vectors=await gateway.embed([q['text'] for q in dev])
        qvectors=dict(zip((q['id'] for q in dev),dev_vectors))
        policies=calibrate(data,dev,index['vectors'],qvectors,dataset['policy'])
        # This is frozen BEFORE sending/reading holdout query embeddings.
        frozen(LIVE/'policies.json',{'dataset_hash':lock['dataset_hash'],'index_id':iid,'policies':policies})
        holdout=[q for q in dataset['queries'] if q['split']=='holdout']
        qvectors.update(zip((q['id'] for q in holdout),await gateway.embed([q['text'] for q in holdout])))
        result={'dataset_hash':lock['dataset_hash'],'index_id':iid,**report(data,dataset['queries'],index['vectors'],qvectors,policies)}
        frozen(LIVE/'report.json',result)
        print(json.dumps({'requests':len(ledger.report()),'texts':sum(r['text_count'] for r in ledger.report()),
            'recommended_mode':result['recommended_mode'],
            'metrics':{m:v['metrics'] for m,v in result['methods'].items()}},ensure_ascii=False,indent=2))
    finally:
        LIVE.mkdir(parents=True,exist_ok=True)
        # Receipt export grows as authorized requests finish; individual request rows are durable.
        (LIVE/'receipts.json').write_text(canonical(ledger.export())+'\n')
        await gateway.close()


def replay():
    dataset,lock,data=inputs()
    artifact=json.loads((LIVE/'index.json').read_text());index=artifact['body']
    if digest(index)!=artifact['index_id']:raise ContentError('Index artifact corrupted')
    profiles=EmbeddingProfile(**index['profile'])
    if {k:v for k,v in index.items() if k!='vectors'}!=VectorIndexStore.identity(data,profiles):
        raise ContentError('Replay index identity mismatch')
    validate_vectors(list(index['vectors'].values()),len(data.nodes),profiles.dimensions)
    receipts=json.loads((LIVE/'receipts.json').read_text());qvectors={}
    for q in dataset['queries']:
        record=receipts['cache'][EmbeddingLedger.key(profiles,q['text'])]
        if digest(record['vector'])!=record['hash']:raise ContentError('Captured query vector corrupted')
        validate_vectors([record['vector']],1,profiles.dimensions);qvectors[q['id']]=record['vector']
    frozen_policies=json.loads((LIVE/'policies.json').read_text())
    if frozen_policies['dataset_hash']!=lock['dataset_hash'] or frozen_policies['index_id']!=artifact['index_id']:
        raise ContentError('Policy artifact mismatch')
    computed={'dataset_hash':lock['dataset_hash'],'index_id':artifact['index_id'],
        **report(data,dataset['queries'],index['vectors'],qvectors,frozen_policies['policies'])}
    if canonical(computed)!=canonical(json.loads((LIVE/'report.json').read_text())):raise ContentError('Replay differs from captured report')
    print('M10B: captured real embeddings reproduce every holdout row and metric; no network requests.')


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--live',action='store_true');args=parser.parse_args()
    if args.live:asyncio.run(live())
    else:replay()
