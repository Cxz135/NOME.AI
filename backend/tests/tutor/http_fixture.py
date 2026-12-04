"""Offline provider script, real HTTP/PG/Neo4j/application runtime. No model quality claim."""
import json,os,asyncio
os.environ.setdefault('TUTOR_CURRICULUM_PACKAGE', 'electric-fields-demo')
from chat_provider_fixture import chat_reply
from e2b_fixture import chapter_anchor_chat_reply
from contextlib import asynccontextmanager
from types import SimpleNamespace
import httpx
from fastapi import FastAPI
from tutor_app.server import router,initialize,fact,authorized
from fastapi import Depends
from agent_runtime.skills import SkillRegistry
from tutor_app.service import ROOT

async def respond(request):
    body=json.loads(request.content);messages=body['messages']
    def call(name,args,suffix=''):return {'id':'call-'+str(len(messages))+'-'+name+suffix,'type':'function','function':{'name':name,'arguments':json.dumps(args)}}
    calls=[];content='';finish='tool_calls'
    text=json.dumps(messages,ensure_ascii=False)
    previous=[c['function']['name'] for m in messages for c in m.get('tool_calls',[])]
    offered={tool['function']['name'] for tool in body.get('tools',[])}
    anchor_fixture = await chapter_anchor_chat_reply(messages, call, offered)
    if anchor_fixture is not None:
        calls, content, finish = anchor_fixture
    elif offered & {'submit_chat_answer', 'submit_memory_chat_answer', 'submit_chapter_chat_answer',
                    'submit_semantic_chat_answer'}:
        chapter = 'submit_chapter_chat_answer' in offered
        semantic = 'submit_semantic_chat_answer' in offered
        calls,content,finish=await chat_reply(messages,call,
            memory_enabled=semantic or chapter or 'submit_memory_chat_answer' in offered,
            paths_enabled='read_learning_path' in offered and not semantic,
            chapter_enabled=chapter, semantic_enabled=semantic)
    elif 'submit_question_answer' in offered:
        if 'slow-fixture' in text:
            await asyncio.sleep(30);content='not published';finish='stop'
        elif 'budget-fixture' in text:
            # Each declaration matches its schema. The real runtime rejects
            # batching terminal answers, so these retries consume the budget.
            calls=[call('submit_question_answer',{'answer':'本次答复未发布。'},suffix)
                   for suffix in ('-a','-b')]
        elif 'ask-first' in text and 'ask_student' not in previous:
            calls=[call('ask_student',{'question':'你画出的场强箭头指向哪里？'})]
        else:
            calls=[call('submit_question_answer',{'answer':'先区分两个箭头：电场方向按正试探电荷受力定义，实际受力还取决于题中电荷的符号。'})]
    elif body.get('response_format'):
        facts=json.loads(next(m['content'].split('\n',1)[1] for m in messages if m['role']=='system' and '\n[' in m['content']))
        content=json.dumps({'hasHypothesis':True,'explanation':'这次可能还没有稳定地区分电场方向和负电荷受力方向，需用新题验证。',
            'sourceEventIds':[f['eventId'] for f in facts]},ensure_ascii=False);finish='stop'
    elif 'slow-fixture' in text:
        await asyncio.sleep(30);content='not published';finish='stop'
    elif 'budget-fixture' in text:
        calls=[call('read_curriculum',{'node_id':'charge'})]
    elif 'ask-first' in text and 'ask_student' not in previous:
        calls=[call('ask_student',{'question':'题中的电荷是正电荷还是负电荷？'})]
    elif 'read_curriculum' not in previous:
        registry=SkillRegistry(ROOT/'runtime_skills',('progressive_hint/manifest.json',))
        from agent_runtime.model_gateway import EntryPolicy
        p=EntryPolicy('fixture','v1','f',mode='tools',allowed_tools=('load_skill',),allowed_skills=('progressive-hint',))
        item=registry.catalog(p)[0]
        calls=[call('read_curriculum',{'node_id':'determine-electric-force-direction'}),
               call('read_learner_state',{'node_id':'determine-electric-force-direction'}),
               call('load_skill',{**{k:item[k] for k in ('skill_id','version','content_hash')},'resource':'body'})]
    elif 'propose_teaching' not in previous:
        calls=[call('propose_teaching',{'kind':'hint','paragraphs':['电场方向约定为正试探电荷的受力方向。先判断题中电荷的符号，再判断它与这个约定的关系。'],
            'sourceIds':['electric-force-note'],'nextStep':'现在再选一次，并说说你考虑了哪个条件。'})]
    else:content='计划已提交。';finish='stop'
    message={'role':'assistant','content':content}
    if calls:message['tool_calls']=calls
    return httpx.Response(200,json={'id':'scripted-'+str(len(messages)),'model':body['model'],
        'choices':[{'index':0,'message':message,'finish_reason':finish}],
        'usage':{'prompt_tokens':1,'completion_tokens':1,'total_tokens':2}})

# Exercise the normal app factory and lifecycle, replacing only the HTTP provider.
from app.main import create_app
cfg=SimpleNamespace(database_url=os.environ['DATABASE_URL'],learning_fact_token=os.environ['LEARNING_FACT_TOKEN'],
    providers={'deepseek':SimpleNamespace(default_model='scripted',chat_url='https://fixture.invalid/chat',api_key='unused')})
if os.environ.get('NOME_TEST_E2B') == '1':
    from app.config import AppConfig
    approved_config = AppConfig()
    cfg.providers['qwen'] = approved_config.providers['qwen']
    cfg.qwen_embedding_model = approved_config.qwen_embedding_model
app=create_app(config=cfg,client=httpx.AsyncClient(transport=httpx.MockTransport(respond)))
