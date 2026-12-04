"""Disposable Neo4j integration runner. No application env, volume or model API."""
import asyncio
import os
from pathlib import Path
import secrets
import subprocess
import sys
import uuid
import argparse

ROOT=Path(__file__).resolve().parents[1]
# Pin the actual pulled manifest, not a moving latest tag.
IMAGE='neo4j:5.26-community@sha256:577eb43120e8688e62e753e962c47d30044ecaa95147ee5386c29f226b878008'


def run(args):
    result=subprocess.run(args,check=True,text=True,capture_output=True)
    return result.stdout.strip()


async def main(live_semantic_probe=False):
    from neo4j import AsyncGraphDatabase
    name='nome-m10-test-'+uuid.uuid4().hex
    password=secrets.token_hex(20)
    started=False
    try:
        run(['docker','run','--detach','--rm','--pull','never','--name',name,
             '--label','nome.purpose=m10-isolated-test','--memory','1g',
             '-e','NEO4J_AUTH=neo4j/'+password,'-e','NEO4J_server_memory_heap_initial__size=256m',
             '-e','NEO4J_server_memory_heap_max__size=512m','-e','NEO4J_server_memory_pagecache_size=128m',
             '-p','127.0.0.1::7687',IMAGE])
        started=True
        address=run(['docker','port',name,'7687'])
        host,port=address.rsplit(':',1)
        if host!='127.0.0.1' or not port.isdigit():raise RuntimeError('Unexpected test port')
        uri='bolt://'+address
        driver=AsyncGraphDatabase.driver(uri,auth=('neo4j',password),connection_timeout=1,max_transaction_retry_time=0)
        async with driver:
            for _ in range(90):
                try:
                    await driver.verify_connectivity();break
                except Exception:await asyncio.sleep(.5)
            else:raise RuntimeError('Disposable Neo4j did not become ready')
            async with driver.session() as session:
                row=await (await session.run('CALL dbms.components() YIELD versions RETURN versions[0] AS version')).single()
                print('M10A: actual Neo4j server',row['version'],flush=True)
        env={**os.environ,'NOME_TEST_NEO4J_URI':uri,'NOME_TEST_NEO4J_PASSWORD':password,'NOME_TEST_NEO4J_ISOLATED':name}
        result=subprocess.run([sys.executable,'-m','unittest','discover','-s','tests/curriculum','-v'],cwd=ROOT,env=env)
        if result.returncode==0 and live_semantic_probe:
            result=subprocess.run([sys.executable,'-m','scripts.semantic_runtime_probe'],cwd=ROOT,env=env)
        return result.returncode
    finally:
        if started:
            subprocess.run(['docker','stop','--time','5',name],check=True,capture_output=True)
            print('M10A: disposable Neo4j removed.',flush=True)


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--live-semantic-probe',action='store_true');args=parser.parse_args()
    sys.exit(asyncio.run(main(args.live_semantic_probe)))
