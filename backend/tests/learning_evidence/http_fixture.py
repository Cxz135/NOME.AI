"""Test-only HTTP process using the real authenticated router and PostgreSQL inbox.

No model client, legacy profile projection or production app lifespan is started.
"""
from contextlib import asynccontextmanager
import os
from urllib.parse import urlparse
import asyncpg
from fastapi import FastAPI
from learning_evidence.inbox import SCHEMA_SQL, accept
from learning_evidence.routes import router, get_store, get_token

url=os.environ['NOME_TEST_DATABASE_URL']
parsed=urlparse(url)
if (parsed.hostname not in {'localhost','127.0.0.1'} or parsed.path!='/nome_m8_test'
        or parsed.username!='nome_m8_test' or parsed.query):
    raise RuntimeError('Refusing a non-isolated test database')


class Store:
    async def append_learning_fact_v2(self,event):
        return await accept(pool,event)


@asynccontextmanager
async def lifespan(app):
    global pool
    pool=await asyncpg.create_pool(url,min_size=1,max_size=5)
    async with pool.acquire() as conn:
        await conn.execute(SCHEMA_SQL)
    yield
    await pool.close()


app=FastAPI(lifespan=lifespan)
app.include_router(router,prefix='/api')
app.dependency_overrides[get_store]=lambda:Store()
app.dependency_overrides[get_token]=lambda:os.environ['NOME_TEST_FACT_TOKEN']


@app.get('/health')
async def health():
    return {'status':'ok'}
