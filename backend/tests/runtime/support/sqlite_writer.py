"""Isolated test business adapter. Never used for production learning facts."""
import sqlite3
from agent_runtime.contracts import decode, encode
from agent_runtime.tool_runtime import CommandConflict


class SQLiteWriter:
    def __init__(self, path):
        self.path = path
        with self.connect() as db:
            db.execute('CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL)')
            db.execute('CREATE TABLE IF NOT EXISTS effects (id INTEGER PRIMARY KEY, node_id TEXT NOT NULL)')

    def connect(self):
        return sqlite3.connect(self.path)

    @staticmethod
    def stored(db, command_id, fingerprint):
        row = db.execute('SELECT fingerprint, result FROM commands WHERE id=?', (command_id,)).fetchone()
        if row is None:
            return None
        if row[0] != fingerprint:
            raise CommandConflict()
        return decode(row[1])

    async def lookup(self, command_id, fingerprint):
        with self.connect() as db:
            return self.stored(db, command_id, fingerprint)

    async def execute_once(self, command_id, fingerprint, arguments, scope):
        # Result and effect share ONE transaction, including the dedup check.
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            cached = self.stored(db, command_id, fingerprint)
            if cached is not None:
                return cached
            row = db.execute('INSERT INTO effects(node_id) VALUES (?)', (arguments.node_id,))
            value = {'receipt': row.lastrowid, 'node_id': arguments.node_id}
            db.execute('INSERT INTO commands VALUES (?,?,?)', (command_id, fingerprint, encode(value)))
            return value

    def count(self):
        with self.connect() as db:
            return db.execute('SELECT count(*) FROM effects').fetchone()[0]
