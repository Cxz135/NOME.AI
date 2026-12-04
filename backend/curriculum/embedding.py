"""Single-attempt embedding gateway with a durable, cross-process budget ledger."""
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import sqlite3
import time
from uuid import uuid4
import httpx
from .validation import ContentError,canonical,digest,text_hash


class EmbeddingUnavailable(RuntimeError):pass
class EmbeddingBudgetExceeded(RuntimeError):pass


@dataclass(frozen=True)
class EmbeddingProfile:
    endpoint_hash:str
    provider:str='qwen'
    model:str='text-embedding-v3'
    dimensions:int=1024
    protocol:str='compatible-float-shared-task-v1'

    def wire(self):return self.__dict__.copy()


@dataclass(frozen=True)
class EmbeddingBudget:
    requests:int=8
    texts:int=40
    utf8_bytes:int=65536
    max_text_bytes:int=2048
    batch_size:int=10


FULL_CORPUS_EMBEDDING_BUDGET = EmbeddingBudget(
    requests=60,
    texts=600,
    utf8_bytes=2 * 1024 * 1024,
    max_text_bytes=4096,
    batch_size=10,
)


def validate_vectors(vectors,count,dimensions):
    if not isinstance(vectors,list) or len(vectors)!=count:raise ContentError('Embedding count mismatch')
    for vector in vectors:
        if not isinstance(vector,list) or len(vector)!=dimensions:raise ContentError('Embedding dimension mismatch')
        if any(type(v) not in (int,float) or not math.isfinite(v) for v in vector):
            raise ContentError('Embedding contains a non-finite/non-numeric value')
        norm=math.hypot(*vector)
        if not math.isfinite(norm) or norm==0:raise ContentError('Invalid embedding norm')
    return vectors


class EmbeddingLedger:
    def __init__(self,path,budget=EmbeddingBudget()):
        self.path=Path(path);self.path.parent.mkdir(parents=True,exist_ok=True);self.budget=budget
        if any(type(v) is not int or v<1 for v in budget.__dict__.values()):raise ValueError('Invalid budget')
        with self.connect() as db:
            db.executescript('''
            CREATE TABLE IF NOT EXISTS configuration(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,profile TEXT NOT NULL,inputs TEXT NOT NULL,
                text_count INTEGER NOT NULL,byte_count INTEGER NOT NULL,status TEXT NOT NULL,receipt TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS vectors(key TEXT PRIMARY KEY,body TEXT NOT NULL,hash TEXT NOT NULL,request_id TEXT NOT NULL);
            ''')
            db.execute('INSERT OR IGNORE INTO configuration VALUES(1,?)',(canonical(budget.__dict__),))
            if db.execute('SELECT body FROM configuration WHERE id=1').fetchone()[0]!=canonical(budget.__dict__):
                raise EmbeddingBudgetExceeded('Existing budget cannot be silently changed')

    def connect(self):
        # SQLite connection context alone does not close it. Callers use closing below.
        from contextlib import contextmanager
        @contextmanager
        def connection():
            db=sqlite3.connect(self.path,timeout=5);db.row_factory=sqlite3.Row
            try:
                db.execute('PRAGMA synchronous=FULL')
                with db:yield db
            finally:db.close()
        return connection()

    @staticmethod
    def key(profile,text):return digest({'profile':profile.wire(),'text_hash':text_hash(text)})

    def cached(self,profile,text):
        with self.connect() as db:row=db.execute('SELECT * FROM vectors WHERE key=?',(self.key(profile,text),)).fetchone()
        if row is None:return None
        value=json.loads(row['body'])
        if digest(value)!=row['hash']:raise ContentError('Cached embedding corrupted')
        validate_vectors([value],1,profile.dimensions)
        return value

    def reserve(self,profile,texts):
        if (not texts or len(texts)>self.budget.batch_size or any(not isinstance(t,str) or not t.strip()
                or len(t.encode())>self.budget.max_text_bytes for t in texts)):
            raise EmbeddingBudgetExceeded('Invalid embedding input or batch size')
        count=len(texts);size=sum(len(t.encode()) for t in texts);rid=str(uuid4())
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            totals=db.execute('SELECT count(*),coalesce(sum(text_count),0),coalesce(sum(byte_count),0) FROM requests').fetchone()
            if any(a+b>limit for a,b,limit in zip(totals,(1,count,size),
                    (self.budget.requests,self.budget.texts,self.budget.utf8_bytes))):
                raise EmbeddingBudgetExceeded('Embedding run budget exhausted')
            receipt={'request_id':rid,'created_at':datetime.now(timezone.utc).isoformat(),'text_hashes':[text_hash(t) for t in texts]}
            db.execute('INSERT INTO requests VALUES(?,?,?,?,?,?,?)',
                (rid,canonical(profile.wire()),canonical(texts),count,size,'reserved',canonical(receipt)))
        return rid

    def finish(self,rid,profile,texts,*,vectors=None,metadata=None):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT * FROM requests WHERE id=?',(rid,)).fetchone()
            if row is None or row['status']!='reserved':raise ContentError('Request already terminal or unknown')
            if row['profile']!=canonical(profile.wire()) or row['inputs']!=canonical(texts):
                raise ContentError('Request result does not match its reserved inputs')
            receipt={**json.loads(row['receipt']),**(metadata or {})}
            if vectors is not None:
                validate_vectors(vectors,len(texts),profile.dimensions)
                for text,vector in zip(texts,vectors):
                    key=self.key(profile,text);body=canonical(vector)
                    old=db.execute('SELECT body FROM vectors WHERE key=?',(key,)).fetchone()
                    if old and old['body']!=body:raise ContentError('Embedding changed for the same immutable cache key')
                    db.execute('INSERT OR IGNORE INTO vectors VALUES(?,?,?,?)',(key,body,digest(vector),rid))
            db.execute('UPDATE requests SET status=?,receipt=? WHERE id=?',
                ('completed' if vectors is not None else 'failed',canonical(receipt),rid))

    def report(self):
        with self.connect() as db:
            return [{'profile':json.loads(r['profile']),'inputs':json.loads(r['inputs']),
                'text_count':r['text_count'],'utf8_bytes':r['byte_count'],'status':r['status'],
                **json.loads(r['receipt'])} for r in db.execute('SELECT * FROM requests ORDER BY rowid')]

    def export(self):
        with self.connect() as db:
            return {'budget':self.budget.__dict__,'requests':self.report(),
                'cache':{r['key']:{'vector':json.loads(r['body']),'hash':r['hash'],'request_id':r['request_id']}
                         for r in db.execute('SELECT * FROM vectors ORDER BY key')}}


class EmbeddingGateway:
    def __init__(self,provider,ledger,*,profile=None,client=None):
        self.provider,self.ledger=provider,ledger
        self.profile=profile or EmbeddingProfile(endpoint_hash=digest(provider.embeddings_url))
        if self.profile.endpoint_hash!=digest(provider.embeddings_url):raise ContentError('Provider endpoint mismatch')
        if self.profile.dimensions!=1024 or self.profile.model!='text-embedding-v3':
            raise ContentError('This entry permits only approved v3 / 1024 dimensions')
        self.client=client or httpx.AsyncClient(
            timeout=25, follow_redirects=False, trust_env=False,
            transport=httpx.AsyncHTTPTransport(retries=2),
        )
        self.owns_client=client is None

    async def close(self):
        if self.owns_client:await self.client.aclose()

    async def embed(self,texts):
        # Freeze caller input; successful cache hits do not consume new request budget.
        texts=list(texts)
        if any(not isinstance(t,str) or not t.strip() or len(t.encode())>self.ledger.budget.max_text_bytes for t in texts):
            raise EmbeddingBudgetExceeded('Invalid input')
        missing=list(dict.fromkeys(t for t in texts if self.ledger.cached(self.profile,t) is None))
        for start in range(0,len(missing),self.ledger.budget.batch_size):
            chunk=missing[start:start+self.ledger.budget.batch_size]
            rid=self.ledger.reserve(self.profile,chunk);began=time.monotonic()
            try:
                response=await self.client.post(self.provider.embeddings_url,
                    headers={'Authorization':'Bearer '+self.provider.api_key,'X-Client-Request-Id':rid},
                    json={'model':self.profile.model,'input':chunk,'dimensions':self.profile.dimensions,'encoding_format':'float'})
            except httpx.TransportError as exc:
                self.ledger.finish(rid,self.profile,chunk,metadata={'error':type(exc).__name__})
                raise EmbeddingUnavailable('Embedding transport unavailable') from None
            metadata={'http_status':response.status_code,'latency_ms':round((time.monotonic()-began)*1000,3)}
            if response.status_code!=200:
                self.ledger.finish(rid,self.profile,chunk,metadata={**metadata,'error':'http_error'})
                raise EmbeddingUnavailable(f'Embedding HTTP {response.status_code}')
            try:
                raw=response.json();items=raw['data']
                if not isinstance(items,list) or len(items)!=len(chunk):raise ContentError('Embedding response count mismatch')
                indices=[i['index'] for i in items]
                if any(type(i) is not int for i in indices) or sorted(indices)!=list(range(len(chunk))):
                    raise ContentError('Embedding indices are missing, duplicate, or invalid')
                vectors=validate_vectors([i['embedding'] for i in sorted(items,key=lambda i:i['index'])],len(chunk),self.profile.dimensions)
                usage=raw.get('usage',{})
                if not isinstance(usage,dict) or any(type(v) is not int or v<0 for v in usage.values()):
                    raise ContentError('Invalid embedding usage')
                reported_model=raw.get('model',self.profile.model)
                if reported_model!=self.profile.model:raise ContentError('Embedding response model mismatch')
                metadata.update(usage=usage,model=reported_model,response_id=raw.get('id'),response_hash=digest(raw))
                self.ledger.finish(rid,self.profile,chunk,vectors=vectors,metadata=metadata)
            except (ValueError,KeyError,TypeError) as exc:
                self.ledger.finish(rid,self.profile,chunk,metadata={**metadata,'error':'invalid_response'})
                raise ContentError('Invalid embedding response') from exc
        return [self.ledger.cached(self.profile,t) for t in texts]
