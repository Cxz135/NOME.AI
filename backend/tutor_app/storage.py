"""Durable application receipts, call ledger, and configurable transport guardrails."""
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
import sqlite3
import json
import time
from uuid import uuid4
import httpx
from curriculum.validation import canonical, digest


class TutorStorage:
    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / 'application.sqlite'
        with self.connect() as db:
            db.executescript('''
              CREATE TABLE IF NOT EXISTS jobs(
                id TEXT PRIMARY KEY,
                hash TEXT NOT NULL,
                request TEXT NOT NULL,
                result TEXT
              );
              CREATE TABLE IF NOT EXISTS calls(
                id TEXT PRIMARY KEY,
                bytes INTEGER NOT NULL,
                request TEXT NOT NULL,
                result TEXT,
                created_at TEXT NOT NULL DEFAULT ''
              );
            ''')
            cols = {row['name'] for row in db.execute('PRAGMA table_info(calls)').fetchall()}
            if 'created_at' not in cols:
                db.execute("ALTER TABLE calls ADD COLUMN created_at TEXT NOT NULL DEFAULT ''")

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        try:
            db.execute('PRAGMA synchronous=FULL')
            with db:
                yield db
        finally:
            db.close()

    def create(self, request):
        raw = request.model_dump(mode='json', exclude_none=True)
        key = request.operationId
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            old = db.execute('SELECT * FROM jobs WHERE id=?', (key,)).fetchone()
            if old:
                if old['hash'] != digest(raw):
                    raise ValueError('Operation identity conflict')
                return False
            db.execute('INSERT INTO jobs VALUES(?,?,?,NULL)', (key, digest(raw), canonical(raw)))
            return True

    def get(self, key):
        with self.connect() as db:
            row = db.execute('SELECT * FROM jobs WHERE id=?', (key,)).fetchone()
        if not row:
            raise KeyError(key)
        return json.loads(row['request']), json.loads(row['result']) if row['result'] else None

    def finish(self, key, result):
        with self.connect() as db:
            db.execute('UPDATE jobs SET result=? WHERE id=? AND result IS NULL', (canonical(result), key))
        return self.get(key)[1]


class BudgetTransport(httpx.AsyncBaseTransport):
    """Wraps the real HTTP transport for call auditing and configurable safety limits.

    Headers and secrets are never persisted. By default there is no fixed lifetime
    call cap; per-request limits and optional daily/total caps can be configured.
    """

    def __init__(
        self,
        store,
        inner=None,
        *,
        max_output_tokens: int = 4096,
        max_request_bytes: int = 262144,
        max_calls: int | None = None,
        max_total_bytes: int | None = None,
        daily_call_limit: int | None = None,
        connect_retries: int = 2,
    ):
        self.store = store
        self.inner = inner or httpx.AsyncHTTPTransport(retries=connect_retries)
        self.max_output_tokens = max_output_tokens
        self.max_request_bytes = max_request_bytes
        self.max_calls = max_calls
        self.max_total_bytes = max_total_bytes
        self.daily_call_limit = daily_call_limit

    async def handle_async_request(self, request):
        body = json.loads(request.content)
        rid = str(uuid4())
        began = time.monotonic()
        now = datetime.now(timezone.utc)
        now_iso = now.strftime('%Y-%m-%dT%H:%M:%SZ')
        day_start = now.strftime('%Y-%m-%dT00:00:00Z')

        if body.get('max_tokens', 0) > self.max_output_tokens:
            raise httpx.RequestError('Output token limit exceeded', request=request)
        if len(request.content) > self.max_request_bytes:
            raise httpx.RequestError('Request size limit exceeded', request=request)

        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if self.max_calls is not None or self.max_total_bytes is not None:
                count, size = db.execute('SELECT count(*), coalesce(sum(bytes), 0) FROM calls').fetchone()
                if (self.max_calls is not None and count >= self.max_calls) or (
                    self.max_total_bytes is not None and size + len(request.content) > self.max_total_bytes
                ):
                    raise httpx.RequestError('Configured call budget exhausted', request=request)
            if self.daily_call_limit is not None:
                today_count = db.execute(
                    'SELECT count(*) FROM calls WHERE created_at >= ?',
                    (day_start,),
                ).fetchone()[0]
                if today_count >= self.daily_call_limit:
                    raise httpx.RequestError('Daily call limit exceeded', request=request)
            db.execute(
                'INSERT INTO calls(id, bytes, request, result, created_at) VALUES(?,?,?,NULL,?)',
                (rid, len(request.content), canonical(body), now_iso),
            )
        try:
            response = await self.inner.handle_async_request(request)
            await response.aread()
            try:
                raw = response.json()
                for choice in raw.get('choices', []):
                    choice.get('message', {}).pop('reasoning_content', None)
            except ValueError:
                raw = {'error': 'non_json'}
            result = {
                'http_status': response.status_code,
                'latency_ms': round((time.monotonic() - began) * 1000, 3),
                'body': raw,
            }
        except BaseException as exc:
            with self.store.connect() as db:
                db.execute(
                    'UPDATE calls SET result=? WHERE id=?',
                    (canonical({'error': type(exc).__name__}), rid),
                )
            raise
        with self.store.connect() as db:
            db.execute('UPDATE calls SET result=? WHERE id=?', (canonical(result), rid))
        return response

    async def aclose(self):
        await self.inner.aclose()


ModelCallTransport = BudgetTransport
