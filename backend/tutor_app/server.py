"""Authenticated router, usable in the existing app and isolated integration runs."""
from contextlib import asynccontextmanager
import hmac
import json
import os
from pathlib import Path
from typing import Literal
import asyncpg
import httpx
from fastapi import APIRouter,FastAPI,Request,Depends,Header,HTTPException
from neo4j import AsyncGraphDatabase
from pydantic import Field
from app.config import AppConfig
from curriculum.embedding import EmbeddingBudget, EmbeddingGateway, EmbeddingLedger, EmbeddingProfile
from curriculum.graph_rag import HybridGraphRetriever, IntentKind, QuestionCandidate
from curriculum.releases import ReleaseCatalog
from curriculum.repositories import JsonRepository,Neo4jRepository
from curriculum.retrieval import CurriculumRetrieval
from curriculum.validation import ContentError, RepositoryUnavailable, digest
from agent_runtime.contracts import ChatSessionHeader
from agent_runtime.tool_runtime import Scope
from learning_evidence.inbox import SCHEMA_SQL as INBOX_SQL,accept
from learning_evidence.contracts import Wire,Id,LearningFactRequest
from learner_state.store import SCHEMA_SQL as MEMORY_SQL,LearnerStateStore
from learner_state.contracts import HypothesisCommand, MemoryCommand
from .contracts import TutorRequest
from .chat import ChatService
from .chat_contracts import ChatRequest, LearningPathInputs
from .learning_path import LearningPathService
from .semantic_entry import configure_anchor
from .storage import TutorStorage,BudgetTransport
from .service import ADMISSION, TutorService, ROOT


RUNTIME_QUERY_EMBEDDING_BUDGET = EmbeddingBudget(
    requests=5000,
    texts=10000,
    utf8_bytes=20 * 1024 * 1024,
    max_text_bytes=4096,
)


def _load_frozen_vectors(package_dir: Path, version: str, manifest_hash: str) -> dict[str, list[float]] | None:
    vec_path = package_dir / f'{version}.vectors.json'
    if not vec_path.is_file():
        return None
    artifact = json.loads(vec_path.read_text(encoding='utf-8'))
    body = artifact.get('body') or {}
    art_hash = (body.get('release') or artifact.get('release') or {}).get('manifest_hash')
    if art_hash != manifest_hash:
        return None
    vectors = body.get('vectors')
    return vectors if isinstance(vectors, dict) else None


async def _ensure_package_active(catalog, neo, ref, *, vectors=None):
    replicas = (JsonRepository(catalog), neo)
    try:
        active = catalog.active(ref.package_id)
    except ContentError as exc:
        if str(exc) != 'No active release':
            raise
        active = None
    await neo.build(catalog, ref, vectors=vectors)
    if active != ref:
        await catalog.activate(ref, expected=active, replicas=replicas)
    return ref


async def configure_curriculum(catalog, neo, version=None, *, package_id=None):
    env_pkg = os.environ.get('TUTOR_CURRICULUM_PACKAGE', '').strip()
    env_ver = os.environ.get('TUTOR_CURRICULUM_VERSION', '').strip()
    resolved_pkg = package_id or env_pkg
    if not resolved_pkg:
        if (version or env_ver) in {'1.0.0', '1.1.0'}:
            resolved_pkg = 'electric-fields-demo'
        else:
            resolved_pkg = 'as-physics'

    await neo.initialize()
    demo_folder = ROOT / 'curriculum_packages/electric-fields-demo'
    latest_demo = ADMISSION['release']['release_version']

    if resolved_pkg == 'as-physics':
        target_ver = version or env_ver or '2.0.0'
        pkg_folder = ROOT / 'curriculum_packages/as-physics'
        pkg_path = pkg_folder / f'{target_ver}.json'
        if not pkg_path.is_file():
            raise ContentError(f'Unknown as-physics curriculum version: {target_ver}')
        # Keep electric-fields-demo@1.1.0 admitted alongside as-physics for legacy episodes.
        legacy = catalog.publish((demo_folder / f'{latest_demo}.json').read_text(encoding='utf-8'))
        await _ensure_package_active(catalog, neo, legacy)
        wanted = catalog.publish(pkg_path.read_text(encoding='utf-8'))
        vectors = _load_frozen_vectors(pkg_folder, target_ver, wanted.manifest_hash)
        await _ensure_package_active(catalog, neo, wanted, vectors=vectors)
        return wanted, legacy, vectors

    if resolved_pkg != 'electric-fields-demo':
        raise ContentError(f'Unknown tutor curriculum package: {resolved_pkg}')

    resolved_ver = version or env_ver or latest_demo
    if resolved_ver not in {'1.0.0', latest_demo}:
        raise ContentError('Unknown tutor curriculum version')
    legacy = catalog.publish((demo_folder / '1.0.0.json').read_text(encoding='utf-8'))
    wanted = catalog.publish((demo_folder / f'{resolved_ver}.json').read_text(encoding='utf-8'))
    if resolved_ver == latest_demo and wanted.model_dump() != ADMISSION['release']:
        raise ContentError('Active course does not match the admission manifest')
    replicas = (JsonRepository(catalog), neo)
    # Admit both versions using the normal parity check, then select the requested release.
    try:
        active = catalog.active(wanted.package_id)
    except ContentError as exc:
        if str(exc) != 'No active release':
            raise
        active = None
    if active is None:
        await neo.build(catalog, legacy)
        await catalog.activate(legacy, expected=None, replicas=replicas)
        active = legacy
    else:
        catalog.resolve(legacy, require_admitted=True)
        await neo.build(catalog, legacy)
    if wanted != legacy:
        await neo.build(catalog, wanted)
    if active != wanted:
        if active.release_version not in {'1.0.0', latest_demo}:
            raise ContentError('Unexpected active tutor release')
        await catalog.activate(wanted, expected=active, replicas=replicas)
    return wanted, legacy, None


async def initialize(app,config=None,*,client=None):
    config=config or AppConfig()
    if not config.learning_fact_token:raise RuntimeError('Service token required')
    pool=await asyncpg.create_pool(config.database_url,min_size=1,max_size=5)
    driver=AsyncGraphDatabase.driver(os.environ['TUTOR_NEO4J_URI'],
        auth=('neo4j',os.environ['TUTOR_NEO4J_PASSWORD']),max_transaction_retry_time=0)
    anchor_client = None
    hybrid_client = None
    try:
        async with pool.acquire() as conn:await conn.execute(INBOX_SQL+MEMORY_SQL)
        store=TutorStorage(Path(os.environ.get('TUTOR_RUNTIME_DIR',str(ROOT/'.runtime/m11a'))))
        catalog=ReleaseCatalog(store.root/'releases.sqlite')
        neo = Neo4jRepository(driver)
        ref, legacy, frozen_vectors = await configure_curriculum(catalog, neo)
        provider_name = getattr(config, 'llm_provider', '') or next(iter(config.providers))
        if provider_name not in config.providers:
            raise RuntimeError(f'Configured LLM provider {provider_name!r} is not available')
        provider = config.providers[provider_name]
        max_output_tokens = getattr(config, 'llm_max_tokens', 2048)
        daily_call_limit = getattr(config, 'llm_daily_call_limit', None)
        connect_retries = getattr(config, 'llm_connect_retries', 2)
        owned = client is None
        client = client or httpx.AsyncClient(
            transport=BudgetTransport(
                store,
                max_output_tokens=max(4096, max_output_tokens),
                daily_call_limit=daily_call_limit,
                connect_retries=connect_retries,
            ),
            headers={'Authorization': 'Bearer ' + provider.api_key},
            follow_redirects=False,
        )
        retrieval = CurriculumRetrieval(catalog, neo)
        anchors, anchor_client = await configure_anchor(retrieval, ref, config)

        query_gateway = None
        qwen_provider = config.providers.get('qwen') if hasattr(config, 'providers') else None
        if frozen_vectors is not None and qwen_provider is not None and getattr(qwen_provider, 'api_key', ''):
            emb_model = getattr(config, 'qwen_embedding_model', 'text-embedding-v3')
            emb_profile = EmbeddingProfile(endpoint_hash=digest(qwen_provider.embeddings_url), model=emb_model)
            emb_ledger = EmbeddingLedger(store.root / 'hybrid_embeddings.sqlite', budget=RUNTIME_QUERY_EMBEDDING_BUDGET)
            hybrid_client = httpx.AsyncClient(
                timeout=15,
                follow_redirects=False,
                trust_env=False,
                transport=httpx.AsyncHTTPTransport(retries=2),
            )
            query_gateway = EmbeddingGateway(qwen_provider, emb_ledger, profile=emb_profile, client=hybrid_client)

        hybrid_retriever = HybridGraphRetriever(
            retrieval,
            vectors_by_release={ref.manifest_hash: frozen_vectors} if frozen_vectors is not None else None,
            embedding_gateway=query_gateway,
        )

        service = TutorService(
            store, retrieval, LearnerStateStore(pool), provider, client,
            provider_name=provider_name, max_output_tokens=max_output_tokens,
            content_release=ref, legacy_release=legacy,
        )
        paths = LearningPathService(retrieval, service.states, hybrid_retriever=hybrid_retriever)
        chat = ChatService(
            store, retrieval, provider, client,
            provider_name=provider_name, max_output_tokens=max_output_tokens,
            learner_states=service.states,
            learning_paths=paths, memory_nodes=service.memory_nodes,
            content_release=ref, legacy_release=legacy, anchor_retrieval=anchors,
            hybrid_retriever=hybrid_retriever if ref.package_id == 'as-physics' else None,
        )
        app.state.tutor=service;app.state.tutor_token=config.learning_fact_token;app.state.tutor_pool=pool
        app.state.chat=chat
        app.state.learning_paths = paths
        app.state.hybrid_retriever = hybrid_retriever
        async def close():
            tasks=[*service.tasks.values(),*chat.tasks.values()]
            for task in tasks:task.cancel()
            await __import__('asyncio').gather(*tasks,return_exceptions=True)
            if owned:await client.aclose()
            if anchor_client is not None:await anchor_client.aclose()
            if hybrid_client is not None:await hybrid_client.aclose()
            await driver.close();await pool.close()
        return close
    except BaseException:
        if anchor_client is not None:await anchor_client.aclose()
        if hybrid_client is not None:await hybrid_client.aclose()
        await driver.close();await pool.close();raise


async def authorized(request:Request,authorization:str|None=Header(default=None)):
    token=getattr(request.app.state,'tutor_token','')
    if not token:raise HTTPException(503,'Tutor not configured')
    if not hmac.compare_digest((authorization or '').encode(),('Bearer '+token).encode()):raise HTTPException(401,'Unauthorized')
    return request.app.state.tutor


router=APIRouter(prefix='/api/internal/tutor',dependencies=[Depends(authorized)])


@router.post('/operations')
async def submit(body:TutorRequest,service=Depends(authorized)):
    try:return await service.submit(body)
    except ValueError:raise HTTPException(409,'Invalid binding or operation conflict') from None


@router.get('/operations/{operation_id}')
async def status(operation_id:str,studentId:str,service=Depends(authorized)):
    try:return await service.status(studentId,operation_id)
    except KeyError:raise HTTPException(404,'Not found') from None
    except RuntimeError:raise HTTPException(409,'Session busy') from None


@router.post('/operations/{operation_id}/cancel')
async def cancel(operation_id:str,studentId:str,service=Depends(authorized)):
    try:return await service.cancel(studentId,operation_id)
    except KeyError:raise HTTPException(404,'Not found') from None


@router.post('/chat/operations')
async def submit_chat(body:ChatRequest,request:Request):
    try:return await request.app.state.chat.submit(body)
    except ValueError:raise HTTPException(409,'Invalid chat operation') from None


@router.get('/chat/operations/{operation_id}')
async def chat_operation_status(operation_id:str,studentId:str,request:Request):
    try:return await request.app.state.chat.status(studentId,operation_id)
    except KeyError:raise HTTPException(404,'Not found') from None
    except RuntimeError:raise HTTPException(409,'Conversation busy') from None


class ConfirmMemoryRequest(Wire):
    studentId: Id
    command: MemoryCommand


@router.post('/chat/memory')
async def confirm_chat_memory(body: ConfirmMemoryRequest, service=Depends(authorized)):
    node_id = getattr(body.command.draft, 'node_id', None)
    if node_id and node_id not in service.memory_nodes:
        raise HTTPException(422, 'Node outside demo scope')
    try:
        return (await service.states.confirm_memory(body.studentId, body.command)).model_dump()
    except ValueError:
        raise HTTPException(409, 'Memory revision or source conflict') from None


class StateRequest(Wire):
    studentId:Id
    nodeId:Id
    throughEventId:str = Field(min_length=1,max_length=200)


@router.post('/state')
async def state(body:StateRequest,request:Request,service=Depends(authorized)):
    async with request.app.state.tutor_pool.acquire() as conn:
        received=await conn.fetchval('SELECT 1 FROM learning_fact_inbox_v2 WHERE student_id=$1 AND event_id=$2',body.studentId,body.throughEventId)
    view=await service.states.read(body.studentId,body.nodeId)
    covered=any(body.throughEventId in o.source_event_ids for o in view.observations)
    return {'synchronized':bool(received and covered),'state':view.model_dump()}


class OverviewRequest(Wire):
    studentId:Id
    nodeIds:list[Id] = Field(min_length=1,max_length=200)
    throughEventIds:list[str] = Field(max_length=5000)


@router.post('/overview')
async def overview(body:OverviewRequest,service=Depends(authorized)):
    views=await service.states.read_many(body.studentId,body.nodeIds)
    covered={ref for v in views for o in v.observations for ref in o.source_event_ids}
    synchronized=set(body.throughEventIds)<=covered
    # The consumer cannot accidentally present a partially synchronized state as current.
    return {'synchronized':synchronized,'states':[v.model_dump() for v in views] if synchronized else []}


class LearningPathRequest(LearningPathInputs):
    studentId: Id
    nodeId: Id


@router.post('/learning-path')
async def learning_path(body: LearningPathRequest, request: Request):
    chat = request.app.state.chat
    if body.nodeId not in chat.nodes:
        raise HTTPException(404, 'Learning path unavailable for this node')
    identity = ChatSessionHeader(session_id='read-learning-path', actor_id=body.studentId,
                                 conversation_id='read-learning-path')
    scope = Scope(identity, chat.nodes, content_release=chat.content_scope.content_release)
    try:
        plan = await request.app.state.learning_paths.read(
            scope, body.nodeId, through_event_ids=body.through_event_ids,
            settled_by_node=body.settled_by_node,
            available_question_ids=body.available_question_ids,
            available_by_node=body.available_by_node,
        )
    except (ContentError, RepositoryUnavailable):
        raise HTTPException(503, 'Learning path unavailable') from None
    return plan.model_dump()


class ChapterMapRequest(LearningPathInputs):
    studentId: Id
    topicId: Id | None = None
    bigIdeaId: Id | None = None


@router.post('/chapter-map')
async def chapter_map(body: ChapterMapRequest, request: Request):
    chat = request.app.state.chat
    identity = ChatSessionHeader(session_id='read-chapter-map', actor_id=body.studentId,
                                 conversation_id='read-chapter-map')
    scope = Scope(identity, chat.nodes, content_release=chat.content_scope.content_release)
    try:
        view = await request.app.state.learning_paths.chapter(
            scope, through_event_ids=body.through_event_ids, settled_by_node=body.settled_by_node,
            available_question_ids=body.available_question_ids,
            available_by_node=body.available_by_node,
            topic_id=body.topicId,
            big_idea_id=body.bigIdeaId,
        )
    except ContentError as exc:
        if 'Unknown' in str(exc):
            raise HTTPException(404, str(exc)) from None
        raise HTTPException(503, 'Chapter map unavailable') from None
    return view.model_dump()


class NextQuestionPlanRequest(Wire):
    studentId: Id
    currentNodeId: Id | None = None
    latestVerdict: Literal['correct', 'incorrect', 'unknown'] = 'unknown'
    candidates: list[QuestionCandidate] = Field(max_length=500)


@router.post('/next-question-plan')
async def next_question_plan(body: NextQuestionPlanRequest, request: Request):
    chat = request.app.state.chat
    service = request.app.state.tutor
    identity = ChatSessionHeader(session_id='next-question-plan', actor_id=body.studentId,
                                 conversation_id='next-question-plan')
    scope = Scope(identity, chat.nodes, content_release=chat.content_scope.content_release)
    try:
        plan = await request.app.state.hybrid_retriever.recommend_next_question(
            scope,
            current_node_id=body.currentNodeId,
            latest_verdict=body.latestVerdict,
            candidates=body.candidates,
            learner_states=service.states,
        )
    except (ContentError, RepositoryUnavailable):
        raise HTTPException(503, 'Next question recommendation unavailable') from None
    return plan.model_dump()


class GraphSearchRequest(Wire):
    studentId: Id
    query: str = Field(min_length=1, max_length=500)
    limit: int = Field(default=6, ge=1, le=12)


@router.post('/graph-search')
async def graph_search(body: GraphSearchRequest, request: Request):
    chat = request.app.state.chat
    identity = ChatSessionHeader(session_id='graph-search', actor_id=body.studentId,
                                 conversation_id='graph-search')
    scope = Scope(identity, chat.nodes, content_release=chat.content_scope.content_release)
    try:
        result = await request.app.state.hybrid_retriever.hybrid_search(scope, body.query, limit=body.limit)
    except (ContentError, RepositoryUnavailable):
        raise HTTPException(503, 'Graph search unavailable') from None
    return result.model_dump()


class PedagogicalContextRequest(Wire):
    studentId: Id
    nodeId: Id
    intent: IntentKind = 'auto'


@router.post('/pedagogical-context')
async def pedagogical_context_endpoint(body: PedagogicalContextRequest, request: Request):
    chat = request.app.state.chat
    service = request.app.state.tutor
    if body.nodeId not in chat.nodes:
        raise HTTPException(404, 'Node unavailable in active curriculum')
    identity = ChatSessionHeader(session_id='pedagogical-context', actor_id=body.studentId,
                                 conversation_id='pedagogical-context')
    scope = Scope(identity, chat.nodes, content_release=chat.content_scope.content_release)
    try:
        result = await request.app.state.hybrid_retriever.pedagogical_context(
            scope, body.nodeId, intent=body.intent, learner_states=service.states,
        )
    except (ContentError, RepositoryUnavailable):
        raise HTTPException(503, 'Pedagogical context unavailable') from None
    return result.model_dump()


class ReviseRequest(Wire):
    studentId:Id
    command:HypothesisCommand


@router.post('/hypotheses/dispute')
async def dispute(body:ReviseRequest,service=Depends(authorized)):
    if body.command.status!='disputed':raise HTTPException(422,'Only user dispute allowed')
    try:return (await service.states.revise(body.studentId,body.command)).model_dump()
    except ValueError:raise HTTPException(409,'Revision or source conflict') from None


async def fact(body:LearningFactRequest,request:Request):
    result=await accept(request.app.state.tutor_pool,body.event)
    return {'code':0,'message':'ok','data':result}


def create_app(*,config=None,client=None):
    """Production and isolated checks share routing/lifecycle; only the provider is injectable."""
    @asynccontextmanager
    async def lifespan(app):
        close=await initialize(app,config,client=client)
        try:yield
        finally:await close()
    app=FastAPI(lifespan=lifespan)
    app.include_router(router)
    app.post('/api/agent/learning-facts/v2',dependencies=[Depends(authorized)])(fact)
    app.post('/api/agent/learning-facts/v3',dependencies=[Depends(authorized)])(fact)
    @app.api_route('/api/agent/{path:path}',methods=['GET','POST','PUT','PATCH','DELETE'])
    async def retired(path:str):
        raise HTTPException(410,'Legacy learning entry retired')
    @app.get('/health')
    async def health():return {'status':'ok','learningMode':'kernel','legacyProfileWorker':False}
    return app


app=create_app()
