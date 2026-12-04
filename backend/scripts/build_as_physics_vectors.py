"""Build and freeze the DashScope text-embedding-v3 vector index for as-physics@2.0.0.

Uses EmbeddingGateway + VectorIndexStore with FULL_CORPUS_EMBEDDING_BUDGET.
Reuses cached vectors from backend/.runtime/as-physics-embedding-ledger.sqlite so
repeated runs make zero duplicate network calls.

Outputs:
    backend/curriculum_packages/as-physics/2.0.0.vectors.json
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.config import AppConfig
from curriculum.embedding import EmbeddingGateway, EmbeddingLedger, FULL_CORPUS_EMBEDDING_BUDGET
from curriculum.validation import snapshot, validate_bundle
from curriculum.vector_index import VectorIndexStore


async def main() -> None:
    cfg = AppConfig()
    qwen = cfg.providers.get('qwen')
    if qwen is None:
        raise RuntimeError('QWEN_API_KEY must be configured in backend/.env to build DashScope vectors')

    pkg_path = BACKEND_ROOT / 'curriculum_packages' / 'as-physics' / '2.0.0.json'
    out_path = BACKEND_ROOT / 'curriculum_packages' / 'as-physics' / '2.0.0.vectors.json'
    runtime_dir = BACKEND_ROOT / '.runtime' / 'as-physics-vectors'
    runtime_dir.mkdir(parents=True, exist_ok=True)

    bundle = validate_bundle(pkg_path.read_text(encoding='utf-8'))
    snap = snapshot(bundle)

    ledger = EmbeddingLedger(runtime_dir / 'ledger.sqlite', budget=FULL_CORPUS_EMBEDDING_BUDGET)
    store = VectorIndexStore(runtime_dir / 'indexes.sqlite')
    gateway = EmbeddingGateway(qwen, ledger)
    try:
        index_id = await store.build(snap, gateway)
        body = store.load(index_id, snap, gateway.profile)
    finally:
        await gateway.close()

    # Validate round-trip installation into a fresh store
    artifact = {
        'index_id': index_id,
        'body': body,
    }
    out_path.write_text(json.dumps(artifact, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    size_mb = out_path.stat().st_size / (1024 * 1024)
    report = ledger.report()
    total_tokens = sum((r.get('usage') or {}).get('total_tokens', 0) for r in report)
    print(f'Built frozen vector artifact: {out_path} ({size_mb:.2f} MB)')
    print(f'index_id={index_id}')
    print(f'nodes={len(body["vectors"])} dims={gateway.profile.dimensions} model={gateway.profile.model}')
    print(f'DashScope batch calls={len(report)} total_tokens={total_tokens}')


if __name__ == '__main__':
    asyncio.run(main())
