"""Full-stack live verification against the configured LLM (default: deepseek-flash).

Starts isolated PostgreSQL 17, Neo4j 5.26, Python tutor_app.server:app, and TS
Student-Backend, drives real student journeys over HTTP, prints diagnostics and
latency/token summaries, and cleans up all processes and containers on exit.

Run from backend/:
    .venv/bin/python -m scripts.verify_live_deepseek
"""
from __future__ import annotations

import json
import os
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.request
import uuid
from pathlib import Path

import httpx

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


def run_cmd(args, **kw):
    p = subprocess.run(args, text=True, capture_output=True, **kw)
    if p.returncode:
        raise RuntimeError(f'Command failed ({args}): {p.stderr[:1500]}')
    return p.stdout.strip()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def wait_ready(url: str, process: subprocess.Popen, label: str, log_path: Path):
    for _ in range(160):
        if process.poll() is not None:
            log_tail = log_path.read_text(errors='replace')[-2000:] if log_path.exists() else ''
            raise RuntimeError(f'{label} exited early (code={process.returncode}):\n{log_tail}')
        try:
            with urllib.request.urlopen(url, timeout=1) as r:
                if r.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.25)
    raise RuntimeError(f'{label} readiness timed out at {url}')


def api_post(client: httpx.Client, base: str, path: str, body: dict):
    r = client.post(base + path, json=body, timeout=30.0)
    data = r.json()
    if r.status_code != 200 or data.get('code') != 0:
        raise RuntimeError(f'POST {path} -> {r.status_code}: {json.dumps(data, ensure_ascii=False)[:600]}')
    return data['data']


def api_get(client: httpx.Client, base: str, path: str):
    r = client.get(base + path, timeout=30.0)
    data = r.json()
    if r.status_code != 200 or data.get('code') != 0:
        raise RuntimeError(f'GET {path} -> {r.status_code}: {json.dumps(data, ensure_ascii=False)[:600]}')
    return data['data']


def api_patch(client: httpx.Client, base: str, path: str, body: dict):
    r = client.patch(base + path, json=body, timeout=30.0)
    data = r.json()
    if r.status_code != 200 or data.get('code') != 0:
        raise RuntimeError(f'PATCH {path} -> {r.status_code}: {json.dumps(data, ensure_ascii=False)[:600]}')
    return data['data']


def api_delete(client: httpx.Client, base: str, path: str):
    r = client.delete(base + path, timeout=30.0)
    data = r.json()
    if r.status_code != 200 or data.get('code') != 0:
        raise RuntimeError(f'DELETE {path} -> {r.status_code}: {json.dumps(data, ensure_ascii=False)[:600]}')
    return data['data']


def wait_tutor_op(client: httpx.Client, base: str, op_id: str, timeout_s: float = 95.0):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        res = api_post(client, base, f'/api/tutor/operations/{op_id}/reconcile', {})
        if res['status'] not in ('running', 'unknown'):
            return res
        time.sleep(0.5)
    raise TimeoutError(f'Tutor operation {op_id} timed out')


def wait_chat_turn(client: httpx.Client, base: str, conv_id: str, turn_id: str, timeout_s: float = 95.0):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        conv = api_post(client, base, f'/api/tutor/conversations/{conv_id}/turns/{turn_id}/reconcile', {})
        turn = next(t for t in conv['turns'] if t['id'] == turn_id)
        if turn['status'] not in ('running', 'unknown'):
            return conv, turn
        time.sleep(0.5)
    raise TimeoutError(f'Chat turn {turn_id} timed out')


def send_chat_and_resolve(client: httpx.Client, base: str, conv_id: str, message: str, follow_up_reply: str):
    conv = api_post(client, base, f'/api/tutor/conversations/{conv_id}/turns', {
        'commandId': str(uuid.uuid4()),
        'message': message,
    })
    turn = conv['turns'][-1]
    conv, turn = wait_chat_turn(client, base, conv_id, turn['id'])
    if turn['status'] == 'waiting':
        print(f"    [waiting -> replying] Tutor asked: {turn['waiting']['question']}")
        conv = api_post(client, base, f'/api/tutor/conversations/{conv_id}/turns', {
            'commandId': str(uuid.uuid4()),
            'message': follow_up_reply,
            'replyTo': {
                'id': turn['id'],
                'interruptId': turn['waiting']['interruptId'],
                'version': turn['waiting']['version'],
                'action': 'answer',
            },
        })
        turn = conv['turns'][-1]
        conv, turn = wait_chat_turn(client, base, conv_id, turn['id'])
    return conv, turn


def dump_recent_jsonl(runtime_dir: Path):
    for p in sorted(runtime_dir.glob('*.jsonl')):
        print(f'--- JSONL: {p.name} ---')
        for line in p.read_text().splitlines()[-12:]:
            print(' ', line[:400])


def main():
    key = uuid.uuid4().hex[:12]
    names: list[str] = []
    processes: list[subprocess.Popen] = []
    files = []
    directory = ROOT / 'backend/.runtime/verify-live' / key
    directory.mkdir(parents=True, exist_ok=True)
    env = {**os.environ}
    token = secrets.token_hex(24)
    password = secrets.token_hex(24)
    pyport, tsport = free_port(), free_port()
    runtime = directory / 'runtime'

    try:
        pg = 'nome-live-pg-' + key
        run_cmd([
            'docker', 'run', '--detach', '--rm', '--pull', 'never', '--name', pg,
            '--label', 'nome.purpose=live-verify',
            '-e', 'POSTGRES_DB=nome_m8_test', '-e', 'POSTGRES_USER=nome_m8_test',
            '-e', 'POSTGRES_PASSWORD=local-test-only',
            '-p', '127.0.0.1::5432', 'postgres:17',
        ])
        names.append(pg)
        address = run_cmd(['docker', 'port', pg, '5432'])
        db = f'postgresql://nome_m8_test:local-test-only@{address}/nome_m8_test'
        for _ in range(80):
            if subprocess.run(
                ['docker', 'exec', pg, 'pg_isready', '-U', 'nome_m8_test'],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            ).returncode == 0:
                break
            time.sleep(0.25)

        neo = 'nome-live-neo-' + key
        run_cmd([
            'docker', 'run', '--detach', '--rm', '--pull', 'never', '--name', neo,
            '--label', 'nome.purpose=live-verify',
            '--memory', '1g', '-e', 'NEO4J_AUTH=neo4j/' + password,
            '-e', 'NEO4J_server_memory_heap_initial__size=256m',
            '-e', 'NEO4J_server_memory_heap_max__size=512m',
            '-e', 'NEO4J_server_memory_pagecache_size=128m',
            '-p', '127.0.0.1::7687', IMAGE,
        ])
        names.append(neo)
        uri = 'bolt://' + run_cmd(['docker', 'port', neo, '7687'])
        from neo4j import GraphDatabase
        with GraphDatabase.driver(uri, auth=('neo4j', password), connection_timeout=1, max_transaction_retry_time=0) as driver:
            for _ in range(120):
                try:
                    driver.verify_connectivity()
                    break
                except Exception:
                    time.sleep(0.25)
            else:
                raise RuntimeError('Neo4j unavailable')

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
            CORS_ORIGINS='http://127.0.0.1:5173',
            NODE_ENV='development', NOME_TEST_TUTOR_URL=f'http://127.0.0.1:{tsport}',
            TUTOR_SEMANTIC_ANCHOR='off',
        )
        run_cmd([NODE, 'node_modules/prisma/build/index.js', 'migrate', 'deploy'], cwd=ROOT / 'Student-Backend', env=env)

        def start(args, cwd, label):
            log_path = directory / f'{label}.log'
            f = log_path.open('w')
            files.append(f)
            p = subprocess.Popen(args, cwd=cwd, env=env, stdout=f, stderr=f)
            processes.append(p)
            return p, log_path

        py_proc, py_log = start(
            [sys.executable, '-m', 'uvicorn', 'tutor_app.server:app', '--host', '127.0.0.1', '--port', str(pyport), '--no-access-log'],
            ROOT / 'backend', 'python',
        )
        wait_ready(f'http://127.0.0.1:{pyport}/health', py_proc, 'python', py_log)

        ts_proc, ts_log = start(
            [NODE, '--import', 'tsx', 'scripts/serve-tutor-test.mts'],
            ROOT / 'Student-Backend', 'student',
        )
        base = f'http://127.0.0.1:{tsport}'
        wait_ready(f'{base}/health', ts_proc, 'student', ts_log)
        print(f'Stack ready (runtime={runtime})\n')

        results = {}
        with httpx.Client(trust_env=False) as client:
            # --- Scenario 1: Question QA ---
            print('=== Scenario 1: 题内答疑 (Question QA) ===')
            ep = api_post(client, base, '/api/tutor/episodes', {
                'commandId': str(uuid.uuid4()),
                'questionId': 'drill-ef-direction-02',
            })
            api_post(client, base, f"/api/tutor/episodes/{ep['episodeId']}/commands", {
                'commandId': str(uuid.uuid4()),
                'expectedSeq': ep['seq'],
                'contentVersion': ep['contentVersion'],
                'type': 'attempt',
                'selectedIndex': 1,
            })
            ep = api_get(client, base, f"/api/tutor/episodes/{ep['episodeId']}")
            api_post(client, base, f"/api/tutor/episodes/{ep['episodeId']}/commands", {
                'commandId': str(uuid.uuid4()),
                'expectedSeq': ep['seq'],
                'contentVersion': ep['contentVersion'],
                'type': 'help',
                'level': 1,
            })
            ep = api_get(client, base, f"/api/tutor/episodes/{ep['episodeId']}")
            op = api_post(client, base, f"/api/tutor/episodes/{ep['episodeId']}/operations", {
                'commandId': str(uuid.uuid4()),
                'expectedSeq': ep['seq'],
                'contentVersion': ep['contentVersion'],
                'entry': 'qa',
                'message': '我还是有点晕，为什么负电荷受力方向和电场方向相反？',
            })
            op_res = wait_tutor_op(client, base, op['id'])
            if op_res['status'] == 'waiting':
                print('  [waiting] Tutor asked:', op_res['result']['artifact']['content'])
                ep = api_get(client, base, f"/api/tutor/episodes/{ep['episodeId']}")
                intr = op_res['result']['interrupt']
                op2 = api_post(client, base, f"/api/tutor/episodes/{ep['episodeId']}/operations", {
                    'commandId': str(uuid.uuid4()),
                    'expectedSeq': ep['seq'],
                    'contentVersion': ep['contentVersion'],
                    'entry': 'qa',
                    'message': '我以为所有电荷都顺着电场方向受力',
                    'parentOperationId': op['id'],
                    'reply': {
                        'interrupt_id': intr['interrupt_id'],
                        'version': intr['version'],
                        'reply_id': str(uuid.uuid4()),
                        'action': 'answer',
                        'text': '我以为所有电荷都顺着电场方向受力',
                    },
                })
                op_res = wait_tutor_op(client, base, op2['id'])
            print('  status:', op_res['status'], 'modelRequests:', op_res.get('result', {}).get('modelRequests'))
            if op_res['status'] == 'completed':
                print('  answer:', op_res['result']['artifact']['content'][:260])
            else:
                print('  FAIL detail:', op_res)
            results['scenario_1_question_qa'] = op_res['status']
            # Settle Q1 & verify post-settlement solution reveal (never leaked while open)
            ep = api_get(client, base, f"/api/tutor/episodes/{ep['episodeId']}")
            assert 'solution' not in ep, 'solution leaked before settlement!'
            api_post(client, base, f"/api/tutor/episodes/{ep['episodeId']}/commands", {
                'commandId': str(uuid.uuid4()), 'expectedSeq': ep['seq'],
                'contentVersion': ep['contentVersion'], 'type': 'attempt', 'selectedIndex': 0,
            })
            ep = api_get(client, base, f"/api/tutor/episodes/{ep['episodeId']}")
            api_post(client, base, f"/api/tutor/episodes/{ep['episodeId']}/commands", {
                'commandId': str(uuid.uuid4()), 'expectedSeq': ep['seq'],
                'contentVersion': ep['contentVersion'], 'type': 'settle',
            })
            ep_settled = api_get(client, base, f"/api/tutor/episodes/{ep['episodeId']}")
            sol = ep_settled.get('solution') or {}
            assert sol.get('correctLabel') == 'A' and sol.get('explanation'), f'Missing settled solution: {sol}'
            print('  settled solution:', sol['correctLabel'], '|', sol['explanation'][:120])

            # --- Scenario 2: Practice set submit + Attached Tutor Chat review ---
            print('\n=== Scenario 2: 整套练习交卷 + 附卷复盘 (Practice Review) ===')
            prac = api_post(client, base, '/api/tutor/practices', {
                'commandId': str(uuid.uuid4()),
                'setId': 'electric-force-practice-v1',
            })
            for q_idx, choice in ((0, 0), (1, 2)):  # Q1 right, Q2 wrong (correct=3)
                eid = prac['questions'][q_idx]['episodeId']
                ev = api_get(client, base, f'/api/tutor/episodes/{eid}')
                api_post(client, base, f'/api/tutor/episodes/{eid}/commands', {
                    'commandId': str(uuid.uuid4()), 'expectedSeq': ev['seq'],
                    'contentVersion': ev['contentVersion'], 'type': 'attempt', 'selectedIndex': choice,
                })
                ev = api_get(client, base, f'/api/tutor/episodes/{eid}')
                api_post(client, base, f'/api/tutor/episodes/{eid}/commands', {
                    'commandId': str(uuid.uuid4()), 'expectedSeq': ev['seq'],
                    'contentVersion': ev['contentVersion'], 'type': 'settle',
                })
            prac = api_get(client, base, f"/api/tutor/practices/{prac['practiceId']}")
            prac = api_post(client, base, f"/api/tutor/practices/{prac['practiceId']}/submit", {
                'commandId': str(uuid.uuid4()),
                'manifestVersion': prac['manifestVersion'],
            })
            conv = api_post(client, base, '/api/tutor/conversations', {
                'commandId': str(uuid.uuid4()),
                'attachment': {
                    'practiceId': prac['practiceId'],
                    'submissionVersion': prac['submission']['submissionVersion'],
                },
            })
            _, turn2 = send_chat_and_resolve(
                client, base, conv['conversationId'],
                '请帮我复盘第 2 题，为什么电子束会朝观察者方向偏转？',
                '电子带负电，电场指向纸面里。',
            )
            print('  status:', turn2['status'])
            if turn2['status'] == 'completed':
                ans = turn2['answer']
                print('  practiceRefs:', ans.get('practiceRefs'))
                print('  courseSources:', [s['id'] for s in ans.get('courseSources', [])])
                print('  content:', ans['content'][:300])
            else:
                print('  FAIL detail:', turn2)
            results['scenario_2_practice_review'] = turn2['status']

            # --- Scenario 3: Teaching Preference Memory Draft + Cross-Session Recall ---
            print('\n=== Scenario 3: 跨会话教学偏好记忆 (Memory Draft + Recall) ===')
            conv3 = api_post(client, base, '/api/tutor/conversations', {'commandId': str(uuid.uuid4())})
            _, turn3 = send_chat_and_resolve(
                client, base, conv3['conversationId'],
                '以后讲解物理题时，请先让我画图，再给公式。',
                '对，这是我长期的学习偏好。',
            )
            print('  turn3 status:', turn3['status'])
            draft3 = (turn3.get('answer') or {}).get('memoryDraft')
            print('  memoryDraft:', draft3)
            saved_pref = False
            if turn3['status'] == 'completed' and draft3:
                api_post(client, base, f"/api/tutor/conversations/{conv3['conversationId']}/turns/{turn3['id']}/memory", {})
                saved_pref = True
                print('  confirmed preference!')
            conv3b = api_post(client, base, '/api/tutor/conversations', {'commandId': str(uuid.uuid4())})
            _, turn3b = send_chat_and_resolve(
                client, base, conv3b['conversationId'],
                '请按我的偏好解释一下，怎么判断电荷在电场中的受力方向？',
                '我先画了一个向右的电场箭头和一个向左的受力箭头。',
            )
            print('  recall status:', turn3b['status'])
            if turn3b['status'] == 'completed':
                ans3b = turn3b['answer']
                print('  memoryRefs:', ans3b.get('memoryRefs'))
                print('  content:', ans3b['content'][:300])
            else:
                print('  FAIL detail:', turn3b)
            results['scenario_3_memory'] = {
                'draft_status': turn3['status'],
                'draft_kind': (draft3 or {}).get('kind'),
                'saved_pref': saved_pref,
                'recall_status': turn3b['status'],
                'recall_used_memory': bool((turn3b.get('answer') or {}).get('memoryRefs')),
            }

            # --- Scenario 4: Concern + Graph Learning Path ---
            print('\n=== Scenario 4: 疑点确认 + 图谱学习路径 (Learning Path) ===')
            conv4 = api_post(client, base, '/api/tutor/conversations', {'commandId': str(uuid.uuid4())})
            _, turn4a = send_chat_and_resolve(
                client, base, conv4['conversationId'],
                '我在判断电场力方向时，总是把电子的速度方向当成受力方向了。',
                '是的，请帮我标记为待验证。',
            )
            draft4 = (turn4a.get('answer') or {}).get('memoryDraft')
            print('  concern turn status:', turn4a['status'], 'draft:', draft4)
            confirmed_concern = False
            if turn4a['status'] == 'completed' and draft4:
                api_post(client, base, f"/api/tutor/conversations/{conv4['conversationId']}/turns/{turn4a['id']}/memory", {})
                confirmed_concern = True
                print('  confirmed concern!')
            # Wait briefly for outbox sync
            time.sleep(1.0)
            _, turn4b = send_chat_and_resolve(
                client, base, conv4['conversationId'],
                '判断电场力方向这一块，我下一步应该先练什么？为什么？',
                '我想先补最核心的前置。',
            )
            print('  path turn status:', turn4b['status'])
            if turn4b['status'] == 'completed':
                ans4b = turn4b['answer']
                lp = ans4b.get('learningPath')
                print('  learningPath action:', (lp or {}).get('recommendation'))
                print('  content:', ans4b['content'][:300])
            else:
                print('  FAIL detail:', turn4b)
            results['scenario_4_learning_path'] = {
                'concern_status': turn4a['status'],
                'concern_draft': (draft4 or {}).get('kind'),
                'confirmed_concern': confirmed_concern,
                'path_status': turn4b['status'],
                'has_learning_path': bool((turn4b.get('answer') or {}).get('learningPath')),
            }

            # --- Scenario 5 (Module 2): Unlocked 300+ Bank, Diagram Question QA, Dynamic Set ---
            print('\n=== Scenario 5: 开放全题库 + 非电场带图题答疑 + 动态整套练习 ===')
            lib = api_get(client, base, '/api/learning/library')
            all_qs = [q for s in lib for q in s['questions']]
            eligible_qs = [q for q in all_qs if q.get('eligible')]
            image_qs = [q for q in eligible_qs if q.get('image')]
            pracs_dir = api_get(client, base, '/api/tutor/practices')
            avail_sets = pracs_dir.get('availableSets', [])
            print(f'  Library: {len(eligible_qs)} eligible questions ({len(image_qs)} with diagrams), {len(avail_sets)} practice sets')

            # Start a newly unlocked non-electric-fields question WITH a real PNG diagram
            # Also verify Module 4 3-tier tone setting (pragmatic=20) flows into live deepseek-flash
            api_patch(client, base, '/api/student/settings', {'tone': 20})
            ep_open = api_post(client, base, '/api/tutor/episodes', {
                'commandId': str(uuid.uuid4()),
                'questionId': 'q-9702-11-2010-mj-04',
            })
            op_open = api_post(client, base, f"/api/tutor/episodes/{ep_open['episodeId']}/operations", {
                'commandId': str(uuid.uuid4()),
                'expectedSeq': ep_open['seq'],
                'contentVersion': ep_open['contentVersion'],
                'entry': 'qa',
                'message': '请简要提示一下这道题该从哪个物理概念入手分析？',
            })
            op_open_res = wait_tutor_op(client, base, op_open['id'])
            api_patch(client, base, '/api/student/settings', {'tone': 50})
            print('  Unlocked diagram question QA status:', op_open_res['status'])
            if op_open_res['status'] == 'completed':
                print('  answer:', op_open_res['result']['artifact']['content'][:220])
            ep_open = api_get(client, base, f"/api/tutor/episodes/{ep_open['episodeId']}")
            api_post(client, base, f"/api/tutor/episodes/{ep_open['episodeId']}/commands", {
                'commandId': str(uuid.uuid4()), 'expectedSeq': ep_open['seq'],
                'contentVersion': ep_open['contentVersion'], 'type': 'attempt', 'selectedIndex': 0,
            })
            ep_open = api_get(client, base, f"/api/tutor/episodes/{ep_open['episodeId']}")
            api_post(client, base, f"/api/tutor/episodes/{ep_open['episodeId']}/commands", {
                'commandId': str(uuid.uuid4()), 'expectedSeq': ep_open['seq'],
                'contentVersion': ep_open['contentVersion'], 'type': 'settle',
            })

            # Start & submit a newly unlocked non-electric-fields chapter set (Deformation of Solids, 2 Qs)
            dyn_prac = api_post(client, base, '/api/tutor/practices', {
                'commandId': str(uuid.uuid4()),
                'setId': 'bank-9702-12-ch06',
            })
            for q_item in dyn_prac['questions']:
                eid = q_item['episodeId']
                ev = api_get(client, base, f'/api/tutor/episodes/{eid}')
                api_post(client, base, f'/api/tutor/episodes/{eid}/commands', {
                    'commandId': str(uuid.uuid4()), 'expectedSeq': ev['seq'],
                    'contentVersion': ev['contentVersion'], 'type': 'attempt', 'selectedIndex': 0,
                })
                ev = api_get(client, base, f'/api/tutor/episodes/{eid}')
                api_post(client, base, f'/api/tutor/episodes/{eid}/commands', {
                    'commandId': str(uuid.uuid4()), 'expectedSeq': ev['seq'],
                    'contentVersion': ev['contentVersion'], 'type': 'settle',
                })
            dyn_prac = api_get(client, base, f"/api/tutor/practices/{dyn_prac['practiceId']}")
            dyn_prac = api_post(client, base, f"/api/tutor/practices/{dyn_prac['practiceId']}/submit", {
                'commandId': str(uuid.uuid4()),
                'manifestVersion': dyn_prac['manifestVersion'],
            })
            # Verify overview synchronizes across non-electric-fields nodes too
            time.sleep(1.5)
            ov = api_get(client, base, '/api/learning/overview')
            print('  Dynamic set status:', dyn_prac['status'], 'Overview learning status:', ov['learning']['status'], 'nodes:', len(ov['learning']['states']))
            # Verify conversation rename + delete lifecycle (Module 3)
            temp_conv = api_post(client, base, '/api/tutor/conversations', {'commandId': str(uuid.uuid4())})
            renamed_conv = api_patch(client, base, f"/api/tutor/conversations/{temp_conv['conversationId']}", {
                'title': '模块3-重命名验证',
            })
            assert renamed_conv['title'] == '模块3-重命名验证'
            deleted_conv = api_delete(client, base, f"/api/tutor/conversations/{temp_conv['conversationId']}")
            assert deleted_conv.get('deleted') is True
            print('  conversation rename + delete verified!')

            results['scenario_5_open_bank'] = {
                'eligible_questions': len(eligible_qs),
                'diagram_questions': len(image_qs),
                'available_sets': len(avail_sets),
                'open_diagram_qa_status': op_open_res['status'],
                'dynamic_set_status': dyn_prac['status'],
                'overview_status': ov['learning']['status'],
                'overview_nodes_count': len(ov['learning']['states']),
                'conversation_crud_ok': True,
                'settled_solution_ok': True,
            }

            # --- Scenario 6 (Module 5B): 4 Memory-Coupled Graph Retrieval Strategies ---
            print('\n=== Scenario 6: 全科知识图谱 4 大记忆耦合召回策略实盘验收 ===')
            # 6A. Strategy 1: Hybrid BM25 + Vector HNSW + RRF + Out-of-Scope Gate
            hs_formula = api_get(client, base, '/api/tutor/graph/search?q=F%20%3D%20qE&limit=4')
            hs_wave = api_get(client, base, '/api/tutor/graph/search?q=%E4%B8%BA%E4%BB%80%E4%B9%88%E6%A8%AA%E7%9D%80%E6%8A%96%E7%9A%84%E6%B3%A2%E8%83%BD%E5%81%8F%E6%8C%AF&limit=4')
            hs_oos = api_get(client, base, '/api/tutor/graph/search?q=%E4%BB%8A%E5%A4%A9%E5%8C%97%E4%BA%AC%E5%A4%A9%E6%B0%94%E6%80%8E%E4%B9%88%E6%A0%B7&limit=4')
            formula_ids = [c['node']['id'] for c in hs_formula.get('candidates', [])]
            wave_ids = [c['node']['id'] for c in hs_wave.get('candidates', [])]
            print(f'  [Strategy 1] F=qE ({hs_formula["strategy"]}, {hs_formula["backend"]}) -> {formula_ids}')
            print(f'  [Strategy 1] 横着抖的波偏振 ({hs_wave["strategy"]}) -> {wave_ids}')
            print(f'  [Strategy 1] OOS 今天北京天气 -> status={hs_oos["status"]}, count={len(hs_oos.get("candidates", []))}')
            assert hs_formula['backend'] == 'neo4j' and hs_formula['strategy'] == 'hybrid'
            assert 'e-f-q' in formula_ids[:2] or 'electric-force-on-charge' in formula_ids[:2], formula_ids
            assert wave_ids and wave_ids[0] in ('polarisation', 'transverse-wave'), wave_ids
            assert hs_oos['status'] == 'insufficient_evidence', hs_oos

            # 6B. Strategy 2: Memory x Graph Cross-Chapter Positive Transfer (Ch05 Energy -> Ch10 Kirchhoff 2nd Law)
            # First complete a real Ch05 Energy Conservation question independently & correctly
            ep_ch05 = api_post(client, base, '/api/tutor/episodes', {
                'commandId': str(uuid.uuid4()),
                'questionId': 'q-9702-11-2011-mj-14',
            })
            api_post(client, base, f"/api/tutor/episodes/{ep_ch05['episodeId']}/commands", {
                'commandId': str(uuid.uuid4()), 'expectedSeq': ep_ch05['seq'],
                'contentVersion': ep_ch05['contentVersion'], 'type': 'attempt', 'selectedIndex': 2,
            })
            ep_ch05 = api_get(client, base, f"/api/tutor/episodes/{ep_ch05['episodeId']}")
            api_post(client, base, f"/api/tutor/episodes/{ep_ch05['episodeId']}/commands", {
                'commandId': str(uuid.uuid4()), 'expectedSeq': ep_ch05['seq'],
                'contentVersion': ep_ch05['contentVersion'], 'type': 'settle',
            })
            # Wait for M8->M9 outbox sync
            for _ in range(30):
                st_ch05 = api_get(client, base, f"/api/tutor/episodes/{ep_ch05['episodeId']}/state")
                if st_ch05.get('synchronized'):
                    break
                time.sleep(0.25)
            assert st_ch05.get('synchronized'), 'Ch05 conservation fact did not sync'
            pctx = api_get(client, base, '/api/tutor/graph/nodes/kirchhoffs-second-law?intent=explain')
            transfers = pctx.get('positive_transfer_anchors', [])
            co_tested = pctx.get('co_tested', [])
            pctx_wave = api_get(client, base, '/api/tutor/graph/nodes/transverse-wave?intent=compare')
            wave_contrasts = pctx_wave.get('contrasts', [])
            pctx_suvat = api_get(client, base, '/api/tutor/graph/nodes/suvat-equations?intent=solve')
            suvat_routes = pctx_suvat.get('equivalent_routes', [])
            print(f'  [Strategy 2] kirchhoffs-second-law positive_transfer_anchors={[(a["peer_node_id"], a["peer_topic_id"]) for a in transfers]}')
            print(f'  [Strategy 2] transverse-wave contrasts={[(c["node_id"], (c.get("note") or "")[:36]) for c in wave_contrasts]}')
            print(f'  [Strategy 2] suvat-equations routes={[(r["node_id"], (r.get("note") or "")[:36]) for r in suvat_routes]}')
            assert any(a['peer_node_id'] == 'principle-of-conservation-of-energy' for a in transfers), transfers
            assert any(t['node_id'] == 'principle-of-conservation-of-energy' for t in co_tested), co_tested
            assert any(c['node_id'] == 'longitudinal-wave' and '区分轴' in (c.get('note') or '') for c in wave_contrasts), wave_contrasts
            assert any(r['node_id'] == 'principle-of-conservation-of-energy' for r in suvat_routes), suvat_routes

            # Now test REAL deepseek-flash Chat using Strategy 1 + Strategy 2!
            conv6 = api_post(client, base, '/api/tutor/conversations', {'commandId': str(uuid.uuid4())})
            _, turn6 = send_chat_and_resolve(
                client, base, conv6['conversationId'],
                '我总是搞不懂基尔霍夫第二定律到底在说啥，能不能结合我在其他章节已经掌握的物理概念帮我类比理解一下？顺便它和基尔霍夫第一定律怎么区分？',
                '请结合我之前已经掌握的能量守恒定律来类比解释一下。',
            )
            print('  [Strategy 1+2 Live Chat] status:', turn6['status'])
            if turn6['status'] == 'completed':
                ans6 = turn6['answer']
                print('  courseSources:', [s['id'] for s in ans6.get('courseSources', [])])
                print('  content:', ans6['content'][:360])
            else:
                print('  FAIL detail:', turn6)

            # 6C. Strategy 3: 2-Level Full-Subject Map API (11 Chapters + 6 BigIdeas + Subgraph Filters)
            cmap = api_get(client, base, '/api/tutor/chapter-map')
            ch10_sub = api_get(client, base, '/api/tutor/chapter-map?topicId=topic-ch10')
            cons_sub = api_get(client, base, '/api/tutor/chapter-map?bigIdeaId=bigidea-conservation')
            print(
                f'  [Strategy 3] Map release={cmap["release"]["package_id"]}@{cmap["release"]["release_version"]}, '
                f'nodes={len(cmap["nodes"])}, chapters={len(cmap.get("chapters", []))}, big_ideas={len(cmap.get("big_ideas", []))}, '
                f'ch10_sub={len(ch10_sub["nodes"])}, cons_sub={len(cons_sub["nodes"])}'
            )
            assert cmap['release']['package_id'] == 'as-physics' and cmap['release']['release_version'] == '2.0.0'
            assert len(cmap['nodes']) == 268 and len(cmap.get('chapters', [])) == 11 and len(cmap.get('big_ideas', [])) == 6
            assert 10 < len(ch10_sub['nodes']) < 60
            assert len(cons_sub['nodes']) > 20

            # 6D. Strategy 4: Graph-Guided Next Question Retrieval
            nxt = api_get(client, base, f"/api/tutor/episodes/{ep_ch05['episodeId']}/next")
            print('  [Strategy 4] Next question plan:', nxt)
            assert nxt.get('questionId') and nxt.get('strategy') and nxt.get('reason'), nxt

            results['scenario_6_graph_rag'] = {
                'hybrid_formula_ok': True,
                'hybrid_wave_ok': True,
                'oos_rejected': True,
                'cross_chapter_positive_transfer_ok': True,
                'live_chat_status': turn6['status'],
                'two_level_map_ok': True,
                'next_question_strategy': nxt.get('strategy'),
            }

        # --- Inspect SQLite Calls Ledger ---
        print('\n=== Scenario 5: Calls Ledger Summary ===')
        with sqlite3.connect(runtime / 'application.sqlite') as sdb:
            sdb.row_factory = sqlite3.Row
            rows = sdb.execute('SELECT id, bytes, result, created_at FROM calls ORDER BY created_at').fetchall()
            latencies, prompt_toks, comp_toks, models = [], 0, 0, set()
            statuses = {}
            for row in rows:
                res = json.loads(row['result']) if row['result'] else {}
                st = res.get('http_status', res.get('error', 'unknown'))
                statuses[st] = statuses.get(st, 0) + 1
                if 'latency_ms' in res:
                    latencies.append(res['latency_ms'])
                body = res.get('body') or {}
                if body.get('model'):
                    models.add(body['model'])
                u = body.get('usage') or {}
                prompt_toks += u.get('prompt_tokens', 0)
                comp_toks += u.get('completion_tokens', 0)
            avg_ms = round(sum(latencies) / len(latencies), 1) if latencies else 0
            print(f'  Total live LLM calls: {len(rows)}')
            print(f'  Models used: {sorted(models)}')
            print(f'  HTTP statuses: {statuses}')
            print(f'  Avg latency: {avg_ms} ms (max: {max(latencies) if latencies else 0} ms)')
            print(f'  Tokens: prompt={prompt_toks}, completion={comp_toks}, total={prompt_toks + comp_toks}')

        if any(
            v != 'completed' if isinstance(v, str) else any(val in ('failed', 'budget_exhausted', 'interrupted') for val in v.values())
            for v in results.values()
        ):
            print('\n=== Diagnostics for non-completed turns ===')
            dump_recent_jsonl(runtime)

        print('\n=== Final Summary ===')
        print(json.dumps(results, ensure_ascii=False, indent=2))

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
            try:
                run_cmd(['docker', 'stop', '--time', '3', name])
            except Exception as e:
                print('Cleanup warning:', e)
        print('Cleaned up isolated containers.')


if __name__ == '__main__':
    main()
