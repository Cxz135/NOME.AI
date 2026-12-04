"""Drive the model gateway and journal with current released question content."""
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import httpx

from curriculum.releases import ReleaseCatalog
from curriculum.validation import digest
from tutor_app.contracts import TutorRequest
from tutor_app.service import ADMISSION, FIXED_QUESTIONS, ROOT, TutorService, session_id
from tutor_app.storage import TutorStorage


QUESTION = 'q-9702-12-2010-mj-27'
FIXED = FIXED_QUESTIONS[QUESTION]
ADMITTED = next(record for record in ADMISSION['questions'] if record['questionId'] == QUESTION)
REVIEWED = ADMITTED['core']
BANK = json.loads((ROOT.parent/'Student-Backend/prisma'/ADMITTED['sourceFile']).read_text())
ORIGINAL = next(q for group in BANK['exerciseSets'] for q in group['questions'] if q['id'] == QUESTION)
SNAPSHOT = {**REVIEWED, 'image': ORIGINAL['image'], 'difficulty': FIXED['difficulty'], 'hints': FIXED['hints']}
HINT = FIXED['hints'][0]


class QuestionQATests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        self.store=TutorStorage(self.root)
        self.requests=[]
        self.graph_validations=[]
        catalog=ReleaseCatalog(self.root/'release.sqlite')
        self.release = catalog.publish((ROOT/'curriculum_packages/electric-fields-demo/1.0.0.json').read_text())

        def resolve(scope):
            self.graph_validations.append(scope)
            # Constructor loads the reviewed package for its legacy tools. A fixed
            # QA turn may not resolve it or offer those tools to the model.
            return catalog.resolve(scope.content_release)

        self.retrieval=SimpleNamespace(validate_scope=resolve)
        self.provider=SimpleNamespace(default_model='offline',chat_url='https://fixture.invalid/chat')
        self.client=httpx.AsyncClient(transport=httpx.MockTransport(self.provider_response))
        self.addAsyncCleanup(self.client.aclose)
        self.service=self.create_service()

    def create_service(self):
        return TutorService(self.store,self.retrieval,object(),self.provider,self.client,content_release=self.release)

    async def provider_response(self,request):
        body=json.loads(request.content)
        self.requests.append(body)
        messages=body['messages']
        wants_followup=any(m['role']=='user' and m['content']=='请追问' for m in messages)
        if wants_followup and not any(m['role']=='tool' for m in messages):
            name,args='ask_student',{'question':'请说说你画的第一个箭头。'}
        else:
            name,args='submit_question_answer',{'answer':'先区分场强箭头和电子速度箭头。'}
        return httpx.Response(200,json={
            'id':f'reply-{len(self.requests)}','model':'offline','choices':[{
                'index':0,'finish_reason':'tool_calls','message':{
                    'role':'assistant','content':'','tool_calls':[{
                        'id':f'call-{len(self.requests)}','type':'function','function':{
                            'name':name,'arguments':json.dumps(args,ensure_ascii=False),
                        },
                    }],
                },
            }],'usage':{'prompt_tokens':1,'completion_tokens':1,'total_tokens':2},
        })

    @staticmethod
    def request(operation_id,*,turn_id=None,facts=(),message='电子束的速度方向有什么用？',reply=None):
        return TutorRequest.model_validate({
            'operationId':operation_id,'turnId':turn_id or operation_id,'studentId':'student-private-id',
            'episodeId':'episode-private-id','contentVersion':FIXED['questionHash'],'entry':'qa',
            'expectedSeq':len(facts),'question':SNAPSHOT,'facts':list(facts),'message':message,
            **({'reply':reply} if reply else {}),
        })

    @staticmethod
    def fact(seq,payload,*,version=2):
        return {
            'schemaVersion':version,'eventId':f'episode:episode-private-id:{seq}',
            'eventType':'learning.episode_fact','source':'student_backend',
            'studentId':'student-private-id','practiceId':'practice-private-id',
            'episodeId':'episode-private-id','questionId':QUESTION,'contentVersion':FIXED['questionHash'],
            'commandId':f'command-{seq}','seq':seq,'occurredAt':'2026-11-23T01:00:00Z',
            'coverage':'episode_commands_only','payload':payload,
        }

    async def execute(self,request):
        await self.service.submit(request)
        task=self.service.tasks.get(request.operationId)
        if task is not None:
            await task
        return await self.service.status(request.studentId,request.operationId)

    async def test_only_current_state_and_already_released_hint_reach_model(self):
        self.assertEqual(digest(SNAPSHOT),FIXED['questionHash'])
        help_fact=self.fact(1,{'type':'help.released','level':1,'contentHash':digest(HINT),
            'delivery':'release_committed_receipt_unknown'})
        attempt=self.fact(2,{'type':'attempt.recorded','selectedIndex':2,'verdict':'incorrect',
            'ordinal':1,'assistance':'help_available','priorHelpSeqs':[1]})

        original=self.request('original',message='先解释“场强”这两个字')
        previous=await self.execute(original)
        self.assertEqual(previous['status'],'completed')
        current=self.request('current',facts=[help_fact,attempt])
        recent=await self.execute(current)

        self.assertEqual(recent['status'],'completed')
        self.assertEqual(recent['artifact']['sourceIds'],[])
        self.assertEqual(recent['artifact']['releaseHash'],FIXED['questionHash'])
        self.assertNotEqual(recent['artifact']['sessionId'],previous['artifact']['sessionId'])
        self.assertEqual(len(self.requests),2)
        self.assertEqual(len(self.graph_validations),1)
        sent=self.requests[-1]
        self.assertEqual({t['function']['name'] for t in sent['tools']},{'ask_student','submit_question_answer'})
        self.assertEqual([m['role'] for m in sent['messages']],['system','user'])
        self.assertEqual(sent['messages'][1]['content'],current.message)
        data=json.loads(sent['messages'][0]['content'].split('\n',1)[1])
        self.assertEqual(data,{
            'question':REVIEWED['content'],'options':REVIEWED['options'],
            'diagramDescription':REVIEWED['imageDescription'],'attemptCount':1,
            'lastAttempt':{'selectedIndex':2,'verdict':'incorrect','assistance':'help_available'},
            'releasedHints':[HINT['content']],
        })

    async def test_waiting_turn_survives_restart_without_a_new_session(self):
        initial=self.request('wait',message='请追问')
        waiting=await self.execute(initial)
        self.assertEqual(waiting['status'],'waiting')
        a=waiting['artifact']
        fact=self.fact(1,{'type':'tutor_help.released','artifactId':a['artifactId'],
            'contentHash':digest(a),'kind':'question','sessionId':a['sessionId'],
            'turnId':a['turnId'],'eventSeq':a['eventSeq'],'delivery':'release_committed_receipt_unknown'},version=3)
        self.service=self.create_service()
        response=self.request('reply',turn_id=initial.turnId,facts=[fact],
            message='我画了指向纸内的箭头。',
            reply={'interrupt_id':waiting['interrupt']['interrupt_id'],'version':1,
                'reply_id':'reply-once','action':'answer','text':'我画了指向纸内的箭头。'})
        done=await self.execute(response)
        self.assertEqual(done['status'],'completed')
        self.assertEqual(done['artifact']['sessionId'],a['sessionId'])
        self.assertEqual(done['artifact']['sessionId'],session_id(initial))
        self.assertEqual(done['modelRequests'],2)
        self.assertEqual(len(self.requests),2)
        self.assertEqual(await self.execute(response),done)
        self.assertEqual(len(self.requests),2)

    async def test_fixed_snapshot_rejects_unreviewed_bytes_and_legacy_hint_entry(self):
        request=self.request('denied')
        raw=request.model_dump(exclude_none=True)
        for entry in ('hint','interpret'):
            with self.subTest(entry=entry), self.assertRaisesRegex(ValueError,'only admit question QA'):
                await self.service.submit(TutorRequest.model_validate({**raw,'entry':entry}))
        changed={**raw['question'],'hints':[]}
        with self.assertRaisesRegex(ValueError,'Unreviewed or changed question'):
            await self.service.submit(TutorRequest.model_validate({**raw,'question':changed,
                'contentVersion':digest(changed)}))
        self.assertEqual(self.requests,[])
