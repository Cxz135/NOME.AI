"""Transport ledger and configurable guardrail tests (offline MockTransport)."""
import sqlite3
import tempfile
import unittest
from pathlib import Path
import httpx
from tutor_app.storage import TutorStorage, BudgetTransport


class BudgetTests(unittest.IsolatedAsyncioTestCase):
    async def test_default_transport_has_no_twelve_call_cap_and_logs_calls(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []

            async def ok_provider(request):
                calls.append(request)
                return httpx.Response(200, json={'choices': [{'message': {'content': 'ok'}}]})

            store = TutorStorage(tmp)
            async with httpx.AsyncClient(
                transport=BudgetTransport(store, httpx.MockTransport(ok_provider))
            ) as client:
                for i in range(15):
                    resp = await client.post(
                        'https://fixture.invalid',
                        json={'max_tokens': 2048, 'messages': [{'role': 'user', 'content': f'msg {i}'}]},
                    )
                    self.assertEqual(resp.status_code, 200)
            self.assertEqual(len(calls), 15)
            with store.connect() as db:
                self.assertEqual(db.execute('SELECT count(*) FROM calls').fetchone()[0], 15)
                self.assertEqual(db.execute("SELECT count(*) FROM calls WHERE created_at = ''").fetchone()[0], 0)
                self.assertEqual(db.execute('SELECT count(*) FROM calls WHERE result IS NULL').fetchone()[0], 0)

    async def test_optional_max_calls_and_daily_limit_enforce_across_restarts(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []

            async def unavailable(request):
                calls.append(request)
                raise httpx.ConnectError('offline', request=request)

            for _ in range(4):
                store = TutorStorage(tmp)
                async with httpx.AsyncClient(
                    transport=BudgetTransport(store, httpx.MockTransport(unavailable), max_calls=3)
                ) as client:
                    with self.assertRaises(httpx.RequestError):
                        await client.post(
                            'https://fixture.invalid',
                            json={'max_tokens': 1024, 'messages': [{'role': 'user', 'content': 'demo'}]},
                        )
            self.assertEqual(len(calls), 3)

            # Daily limit also blocks once today's recorded calls reach the configured cap.
            store = TutorStorage(tmp)
            async with httpx.AsyncClient(
                transport=BudgetTransport(store, httpx.MockTransport(unavailable), daily_call_limit=3)
            ) as client:
                with self.assertRaises(httpx.RequestError):
                    await client.post(
                        'https://fixture.invalid',
                        json={'max_tokens': 1024, 'messages': [{'role': 'user', 'content': 'demo'}]},
                    )
            self.assertEqual(len(calls), 3)

    async def test_per_request_output_and_byte_limits_before_http(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = TutorStorage(tmp)
            calls = []

            async def provider(request):
                calls.append(request)
                return httpx.Response(200, json={})

            async with httpx.AsyncClient(
                transport=BudgetTransport(
                    store,
                    httpx.MockTransport(provider),
                    max_output_tokens=4096,
                    max_request_bytes=131072,
                )
            ) as client:
                for body in ({'max_tokens': 4097}, {'max_tokens': 1024, 'text': '中' * 50000}):
                    with self.assertRaises(httpx.RequestError):
                        await client.post('https://fixture.invalid', json=body)
            self.assertEqual(calls, [])
            with store.connect() as db:
                self.assertEqual(db.execute('SELECT count(*) FROM calls').fetchone()[0], 0)

    async def test_legacy_sqlite_table_migrates_created_at(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / 'application.sqlite'
            with sqlite3.connect(db_path) as db:
                db.execute('CREATE TABLE jobs(id TEXT PRIMARY KEY, hash TEXT NOT NULL, request TEXT NOT NULL, result TEXT)')
                db.execute('CREATE TABLE calls(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, request TEXT NOT NULL, result TEXT)')
                db.execute("INSERT INTO calls VALUES('old-1', 10, '{}', '{}')")
            store = TutorStorage(tmp)
            with store.connect() as db:
                row = db.execute("SELECT id, created_at FROM calls WHERE id='old-1'").fetchone()
                self.assertEqual(row['id'], 'old-1')
                self.assertEqual(row['created_at'], '')
