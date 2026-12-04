"""Small-corpus exact vectors: immutable artifacts, atomic activation, no ANN service."""
from dataclasses import dataclass
import json
import math
from pathlib import Path
import sqlite3
from .embedding import validate_vectors
from .validation import ContentError,canonical,digest,text_hash

DOCUMENT_RULE='node-name-definition-expression-source-text.v1'
QUERY_RULE='verbatim-no-gold.v1'


def documents(data):
    sources={s.id:s.text for s in data.sources}
    rows=[]
    for n in data.nodes:
        parts=[n.name,n.definition,n.expression or '']
        if n.zh_name:
            parts.append(n.zh_name)
        if n.conditions:
            parts.append(n.conditions)
        parts.extend(sources[s] for s in n.source_ids)
        rows.append({'id':n.id,'text':'\n'.join(parts)})
    return rows


def cosine(a,b):
    # Normalize each vector before multiplication to avoid squared-norm overflow.
    na,nb=math.hypot(*a),math.hypot(*b)
    return max(-1.0,min(1.0,math.fsum((x/na)*(y/nb) for x,y in zip(a,b))))


class VectorIndexStore:
    def __init__(self,path):
        self.path=Path(path);self.path.parent.mkdir(parents=True,exist_ok=True)
        with self.connect() as db:
            db.executescript('''CREATE TABLE IF NOT EXISTS indexes (
                id TEXT PRIMARY KEY, logical_key TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS active_indexes(namespace TEXT PRIMARY KEY,id TEXT NOT NULL);
            ''')

    def connect(self):
        from contextlib import contextmanager
        @contextmanager
        def connection():
            db=sqlite3.connect(self.path,timeout=5)
            try:
                with db:yield db
            finally:db.close()
        return connection()

    @staticmethod
    def identity(data,profile):
        return {'release':data.release.model_dump(),'profile':profile.wire(),'document_rule':DOCUMENT_RULE,
                'similarity':'normalized-exact-cosine-v1','documents':[
                    {'id':d['id'],'text_hash':text_hash(d['text'])} for d in documents(data)]}

    async def build(self,data,gateway):
        identity=self.identity(data,gateway.profile);key=digest(identity)
        with self.connect() as db:old=db.execute('SELECT id FROM indexes WHERE logical_key=?',(key,)).fetchone()
        if old:
            self.load(old[0],data,gateway.profile);return old[0]
        docs=documents(data)
        vectors=await gateway.embed([d['text'] for d in docs])
        validate_vectors(vectors,len(docs),gateway.profile.dimensions)
        body={**identity,'vectors':dict(zip((d['id'] for d in docs),vectors))}
        index_id=digest(body)
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            old=db.execute('SELECT id FROM indexes WHERE logical_key=?',(key,)).fetchone()
            if old and old[0]!=index_id:raise ContentError('Same index identity yielded different vectors')
            db.execute('INSERT OR IGNORE INTO indexes VALUES(?,?,?)',(index_id,key,canonical(body)))
        return index_id

    def load(self,index_id,data,profile):
        with self.connect() as db:row=db.execute('SELECT body FROM indexes WHERE id=?',(index_id,)).fetchone()
        if row is None:raise ContentError('Vector index unavailable')
        body=json.loads(row[0])
        self._validate(index_id, body, data, profile)
        return body

    def _validate(self, index_id, body, data, profile):
        if digest(body)!=index_id:raise ContentError('Vector index corrupted')
        expected=self.identity(data,profile)
        if {k:v for k,v in body.items() if k!='vectors'}!=expected:raise ContentError('Vector index identity mismatch')
        if set(body['vectors'])!={d['id'] for d in expected['documents']}:raise ContentError('Vector index coverage mismatch')
        validate_vectors(list(body['vectors'].values()),len(expected['documents']),profile.dimensions)

    def install_frozen(self, index_id, body, data, profile):
        """Install an already-built, content-addressed artifact without embedding."""
        self._validate(index_id, body, data, profile)
        key = digest(self.identity(data, profile))
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            prior = db.execute('SELECT id FROM indexes WHERE logical_key=?', (key,)).fetchone()
            if prior and prior[0] != index_id:
                raise ContentError('Frozen index conflicts with this local index identity')
            db.execute('INSERT OR IGNORE INTO indexes VALUES(?,?,?)', (index_id, key, canonical(body)))
        return self.load(index_id, data, profile)

    def activate(self,index_id,data,profile,*,expected=None):
        self.load(index_id,data,profile)
        namespace=digest({'release':data.release.model_dump(),'profile':profile.wire()})
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT id FROM active_indexes WHERE namespace=?',(namespace,)).fetchone()
            if (row[0] if row else None)!=expected:raise ContentError('Active vector index changed')
            db.execute('INSERT INTO active_indexes VALUES(?,?) ON CONFLICT(namespace) DO UPDATE SET id=excluded.id',
                       (namespace,index_id))

    def active(self,data,profile):
        namespace=digest({'release':data.release.model_dump(),'profile':profile.wire()})
        with self.connect() as db:row=db.execute('SELECT id FROM active_indexes WHERE namespace=?',(namespace,)).fetchone()
        if row is None:raise ContentError('No active vector index')
        self.load(row[0],data,profile);return row[0]
