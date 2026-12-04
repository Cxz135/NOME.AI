"""Disposable full application stack for browser and integration checks.

Defaults to the real configured LLM (e.g., deepseek-flash). Pass --offline (or
--scripted) for deterministic offline provider fixtures.
"""
import argparse, json, os, secrets, shutil, signal, socket, subprocess, sys, time, urllib.request, uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _resolve_node() -> str:
    nvm_root = Path.home() / '.nvm/versions/node'
    if nvm_root.is_dir():
        for pattern in ('v24.*', 'v22.*', 'v20.*'):
            candidates = sorted(nvm_root.glob(f'{pattern}/bin/node'), reverse=True)
            if candidates:
                return str(candidates[0])
    return shutil.which('node') or 'node'


NODE = _resolve_node()
IMAGE = 'neo4j:5.26-community@sha256:577eb43120e8688e62e753e962c47d30044ecaa95147ee5386c29f226b878008'


def run(args, **kw):
    p = subprocess.run(args, text=True, capture_output=True, **kw)
    if p.returncode:
        raise RuntimeError('Command failed: ' + p.stderr[:1500])
    return p.stdout.strip()


def port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def ready(url, process):
    for _ in range(120):
        if process.poll() is not None:
            raise RuntimeError('Service exited; inspect task log')
        try:
            with urllib.request.urlopen(url, timeout=1) as r:
                if r.status == 200:
                    return
        except Exception:
            pass
        time.sleep(.25)
    raise RuntimeError('Service readiness timed out')


def main(live=True, semantic_anchor=False, keep_alive=False):
    key = uuid.uuid4().hex[:12]
    names = []
    processes = []
    files = []
    stop_requested = False

    def _handle_stop(signum, frame):
        nonlocal stop_requested
        stop_requested = True
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, _handle_stop)
    profile = 'live' if live else 'e2b-test' if semantic_anchor else 'm11a-test'
    directory = ROOT / 'backend/.runtime' / profile
    directory.mkdir(parents=True, exist_ok=True)
    env = {**os.environ}
    token = secrets.token_hex(24)
    password = secrets.token_hex(24)
    pyport, tsport, frontport = port(), port(), port()
    try:
        pg = 'nome-m11-pg-' + key
        run([
            'docker', 'run', '--detach', '--rm', '--pull', 'never', '--name', pg,
            '--label', 'nome.purpose=m11-isolated-test',
            '-e', 'POSTGRES_DB=nome_m8_test', '-e', 'POSTGRES_USER=nome_m8_test',
            '-e', 'POSTGRES_PASSWORD=local-test-only',
            '-p', '127.0.0.1::5432', 'postgres:17',
        ])
        names.append(pg)
        address = run(['docker', 'port', pg, '5432'])
        db = 'postgresql://nome_m8_test:local-test-only@' + address + '/nome_m8_test'
        for _ in range(80):
            if subprocess.run(
                ['docker', 'exec', pg, 'pg_isready', '-U', 'nome_m8_test'],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            ).returncode == 0:
                break
            time.sleep(.25)
        neo = 'nome-m11-neo-' + key
        run([
            'docker', 'run', '--detach', '--rm', '--pull', 'never', '--name', neo,
            '--label', 'nome.purpose=m11-isolated-test',
            '--memory', '1g', '-e', 'NEO4J_AUTH=neo4j/' + password,
            '-e', 'NEO4J_server_memory_heap_initial__size=256m',
            '-e', 'NEO4J_server_memory_heap_max__size=512m',
            '-e', 'NEO4J_server_memory_pagecache_size=128m',
            '-p', '127.0.0.1::7687', IMAGE,
        ])
        names.append(neo)
        uri = 'bolt://' + run(['docker', 'port', neo, '7687'])
        from neo4j import GraphDatabase
        with GraphDatabase.driver(uri, auth=('neo4j', password), connection_timeout=1, max_transaction_retry_time=0) as driver:
            for _ in range(120):
                try:
                    driver.verify_connectivity()
                    break
                except Exception:
                    time.sleep(.25)
            else:
                raise RuntimeError('Neo4j unavailable')
        runtime = directory / key
        env.update(
            DATABASE_URL=db, NOME_TEST_DATABASE_URL=db,
            LEARNING_FACT_TOKEN=token, NOME_TEST_FACT_TOKEN=token,
            TUTOR_NEO4J_URI=uri, TUTOR_NEO4J_PASSWORD=password,
            TUTOR_RUNTIME_DIR=str(runtime),
            STUDENT_ID='tutor-demo-student', PORT=str(tsport),
            AGENT_BASE_URL=f'http://127.0.0.1:{pyport}',
            AGENT_URL=f'http://127.0.0.1:{pyport}',
            NOME_TEST_AGENT_URL=f'http://127.0.0.1:{pyport}',
            TUTOR_ENABLED='true', LEARNING_FACTS_ENABLED='true', LOG_LEVEL='warn',
            VITE_API_BASE_URL=f'http://127.0.0.1:{tsport}',
            CORS_ORIGINS=f'http://127.0.0.1:{frontport}',
            NODE_ENV='development', NOME_TEST_TUTOR_URL=f'http://127.0.0.1:{tsport}',
        )
        if semantic_anchor:
            env.update(TUTOR_SEMANTIC_ANCHOR='trial', NOME_TEST_E2B='1')
        elif not live:
            env.update(TUTOR_SEMANTIC_ANCHOR='off')
        run([NODE, 'node_modules/prisma/build/index.js', 'migrate', 'deploy'], cwd=ROOT / 'Student-Backend', env=env)

        def start(args, cwd, label):
            f = (directory / (label + '.log')).open('w')
            files.append(f)
            p = subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=f, stderr=f)
            processes.append(p)
            return p

        def start_python():
            args = [
                sys.executable, '-m', 'uvicorn',
                'tutor_app.server:app' if live else 'http_fixture:app',
                '--host', '127.0.0.1', '--port', str(pyport), '--no-access-log',
            ]
            if not live:
                args += ['--app-dir', 'tests/tutor']
            p = start(args, ROOT / 'backend', 'python')
            ready(env['AGENT_BASE_URL'] + '/health', p)
            return p

        python = start_python()
        student = start([NODE, '--import', 'tsx', 'scripts/serve-tutor-test.mts'], ROOT / 'Student-Backend', 'student')
        ready(env['NOME_TEST_TUTOR_URL'] + '/health', student)
        front = start(
            [NODE, 'node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', str(frontport), '--strictPort'],
            ROOT / 'Student_Frontend', 'frontend',
        )
        ready(f'http://127.0.0.1:{frontport}/student/', front)
        saved = {
            k: env[k] for k in (
                'NOME_TEST_DATABASE_URL', 'NOME_TEST_FACT_TOKEN',
                'NOME_TEST_AGENT_URL', 'NOME_TEST_TUTOR_URL', 'TUTOR_RUNTIME_DIR',
            )
        }
        if semantic_anchor:
            saved['NOME_TEST_E2B'] = '1'
        saved['browser_url'] = f'http://127.0.0.1:{frontport}/student/'
        saved['mode'] = 'live' if live else 'scripted'
        config = directory / 'connection.json'
        config.write_text(json.dumps(saved))
        config.chmod(0o600)
        print(json.dumps({
            'ready': True, 'mode': saved['mode'],
            'browser_url': saved['browser_url'], 'connection_file': str(config),
        }), flush=True)
        print('Commands: restart (Python process), quit', flush=True)
        try:
            for line in sys.stdin:
                if line.strip() == 'restart':
                    python.terminate()
                    python.wait(timeout=10)
                    python = start_python()
                    print('Python process restarted.', flush=True)
                elif line.strip() == 'quit':
                    break
            if keep_alive and not stop_requested:
                while not stop_requested:
                    time.sleep(1.0)
        except KeyboardInterrupt:
            pass
    finally:
        for p in reversed(processes):
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait()
        for f in files:
            f.close()
        for name in reversed(names):
            run(['docker', 'stop', '--time', '3', name])
        print('Tutor task services and containers removed.', flush=True)


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    mode = p.add_mutually_exclusive_group()
    mode.add_argument('--live', action='store_true', help='Use real configured LLM (default)')
    mode.add_argument('--offline', '--scripted', dest='offline', action='store_true', help='Use deterministic offline fixtures')
    mode.add_argument('--semantic-anchor', action='store_true', help='Use offline E2B semantic anchor fixtures')
    p.add_argument('--keep-alive', action='store_true', help='Stay running when stdin closes until SIGTERM/SIGINT')
    args = p.parse_args()
    use_live = not args.offline and not args.semantic_anchor
    main(live=use_live, semantic_anchor=args.semantic_anchor, keep_alive=args.keep_alive)
