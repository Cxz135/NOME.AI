"""Local demo publication catalog. Frozen JSON is the content authority.

Each operation uses its own SQLite transaction. Neo4j is never an editor or a
second release authority. Active pointer changes are compare-and-swap operations.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
from .validation import ContentError, canonical, reference, snapshot, validate_bundle

SCHEMA = '''
CREATE TABLE IF NOT EXISTS releases (
 package TEXT NOT NULL, version TEXT NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL,
 withdrawn INTEGER NOT NULL DEFAULT 0, admitted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(package,version));
CREATE TABLE IF NOT EXISTS active_releases (package TEXT PRIMARY KEY, version TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS withdrawn_sources (
 package TEXT NOT NULL, source_id TEXT NOT NULL, revision TEXT NOT NULL, text_hash TEXT NOT NULL,
 PRIMARY KEY(package,source_id,revision,text_hash));
CREATE TABLE IF NOT EXISTS release_events (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
'''


class ReleaseCatalog:
    def __init__(self,path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True,exist_ok=True)
        with self._conn() as db:db.executescript(SCHEMA)

    @contextmanager
    def _conn(self):
        db = sqlite3.connect(self.path,timeout=5)
        db.row_factory=sqlite3.Row
        try:
            with db:yield db
        finally:db.close()

    @staticmethod
    def _event(db,action,body):
        db.execute('INSERT INTO release_events(action,body,created_at) VALUES(?,?,?)',
            (action,canonical(body),datetime.now(timezone.utc).isoformat()))

    def publish(self,raw):
        bundle = validate_bundle(raw)
        ref = reference(bundle)
        with self._conn() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT hash FROM releases WHERE package=? AND version=?',
                             (ref.package_id,ref.release_version)).fetchone()
            if row:
                if row['hash']!=ref.manifest_hash:raise ContentError('Release version reused with different bytes')
                return ref
            # A source revision is immutable across all releases of this package.
            prior = db.execute('SELECT body FROM releases WHERE package=?',(ref.package_id,)).fetchall()
            seen = {(s['id'],s['revision']):s for row in prior for s in json.loads(row['body'])['sources']}
            for s in bundle.sources:
                if (s.id,s.revision) in seen and seen[s.id,s.revision]!=s.model_dump():
                    raise ContentError('Source revision reused')
            db.execute('INSERT INTO releases(package,version,hash,body) VALUES(?,?,?,?)',
                (ref.package_id,ref.release_version,ref.manifest_hash,canonical(bundle.model_dump())))
            self._event(db,'publish_demo',ref.model_dump())
        return ref

    def _resolve(self,db,ref,require_admitted=False):
        row = db.execute('SELECT * FROM releases WHERE package=? AND version=?',
                         (ref.package_id,ref.release_version)).fetchone()
        if row is None or row['hash']!=ref.manifest_hash or row['withdrawn']:
            raise ContentError('Release missing, withdrawn, or mismatched')
        if require_admitted and not row['admitted']:
            raise ContentError('Release has not passed activation verification')
        bundle = validate_bundle(row['body'])
        if reference(bundle)!=ref:raise ContentError('Published bytes corrupted')
        for s in bundle.sources:
            if db.execute('SELECT 1 FROM withdrawn_sources WHERE package=? AND source_id=? AND revision=? AND text_hash=?',
                          (ref.package_id,s.id,s.revision,s.text_hash)).fetchone():
                raise ContentError('Release contains a withdrawn source')
        return bundle

    def resolve(self,ref,*,require_admitted=False):
        with self._conn() as db:
            db.execute('BEGIN')
            return self._resolve(db,ref,require_admitted)

    def active(self,package_id):
        from agent_runtime.content_contracts import ContentRelease
        with self._conn() as db:
            db.execute('BEGIN')
            row=db.execute('SELECT * FROM active_releases WHERE package=?',(package_id,)).fetchone()
            if row is None:raise ContentError('No active release')
            ref=ContentRelease(package_id=package_id,release_version=row['version'],manifest_hash=row['hash'])
            self._resolve(db,ref)
            return ref

    async def activate(self,ref,*,expected,replicas):
        # No active-pointer mutation until BOTH real adapters prove complete parity.
        wanted=snapshot(self.resolve(ref))
        if {r.name for r in replicas}!={'json','neo4j'} or len(replicas)!=2:
            raise ContentError('Activation requires JSON and Neo4j verification')
        for replica in replicas:
            if await replica.load(ref)!=wanted:raise ContentError('Replica does not match frozen package')
        with self._conn() as db:
            db.execute('BEGIN IMMEDIATE')
            self._resolve(db,ref)
            row=db.execute('SELECT version,hash FROM active_releases WHERE package=?',(ref.package_id,)).fetchone()
            actual=(row['version'],row['hash']) if row else None
            expected_key=(expected.release_version,expected.manifest_hash) if expected else None
            if expected is not None and expected.package_id!=ref.package_id:
                raise ContentError('Foreign expected release')
            if actual!=expected_key:raise ContentError('Active release changed')
            db.execute('INSERT INTO active_releases(package,version,hash) VALUES(?,?,?) '
                       'ON CONFLICT(package) DO UPDATE SET version=excluded.version,hash=excluded.hash',
                       (ref.package_id,ref.release_version,ref.manifest_hash))
            db.execute('UPDATE releases SET admitted=1 WHERE package=? AND version=?',(ref.package_id,ref.release_version))
            self._event(db,'activate',{'release':ref.model_dump(),'previous':expected.model_dump() if expected else None})

    def withdraw(self,ref,reason):
        if not reason.strip():raise ContentError('Withdrawal reason required')
        with self._conn() as db:
            db.execute('BEGIN IMMEDIATE');self._resolve(db,ref)
            db.execute('UPDATE releases SET withdrawn=1 WHERE package=? AND version=?',(ref.package_id,ref.release_version))
            self._event(db,'withdraw',{'release':ref.model_dump(),'reason':reason})

    def withdraw_source(self,ref,source_id,reason):
        if not reason.strip():raise ContentError('Withdrawal reason required')
        with self._conn() as db:
            db.execute('BEGIN IMMEDIATE')
            bundle=self._resolve(db,ref)
            source=next((s for s in bundle.sources if s.id==source_id),None)
            if source is None:raise ContentError('Unknown source')
            db.execute('INSERT OR IGNORE INTO withdrawn_sources VALUES(?,?,?,?)',
                       (ref.package_id,source.id,source.revision,source.text_hash))
            self._event(db,'withdraw_source',{'release':ref.model_dump(),'source':source_id,'reason':reason})
