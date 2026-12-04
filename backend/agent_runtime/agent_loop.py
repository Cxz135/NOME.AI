"""Sole scheduler: durable human waits; crashes never auto-resubmit work."""
import asyncio
from dataclasses import dataclass
import hashlib
import time
from uuid import uuid4

from .contracts import EventIndex, encode
from .model_gateway import GatewayError, ModelGateway
from .context import ContextBuilder, ContextError
from .session import Session
from .tool_runtime import Scope, ToolRuntime
from .interrupt_contracts import InterruptReply
from .interrupts import WaitingResult, waiting_result, scope_fingerprint, policy_fingerprint


@dataclass(frozen=True)
class TurnResult:
    turn_id: str
    status: str
    code: str
    content: str | None
    model_requests: int
    tool_calls: int


def turn_index(session):
    index = EventIndex()
    for event in session.events:
        index.accept(event)
    return index.turns


class AgentLoop:
    def __init__(self, gateway: ModelGateway, tools: ToolRuntime, *, clock=time.time, monotonic=time.monotonic,
                 learner_states=None, curriculum=None):
        self.clock, self.monotonic = clock, monotonic
        self.gateway, self.tools = gateway, tools
        self.context = ContextBuilder(gateway, skills=tools.skills,curriculum=curriculum)
        self.learner_states = learner_states
        if {t.name: t.wire() for t in gateway.definitions} != {t.name: t.wire() for t in tools.definitions}:
            raise ValueError('Gateway and executor must share tool schemas')

    @staticmethod
    def _result(session, tid):
        state = turn_index(session).turns[tid]
        end = state['end']
        if end is None:
            raise ValueError('Turn has no durable terminal result')
        content = None
        if end['final_seq'] is not None:
            event = session.events[end['final_seq']]
            if event.type != 'assistant/message' or event.data.get('tool_calls'):
                raise ValueError('Invalid final answer reference')
            content = event.data['content']
        return TurnResult(tid, end['status'], end['code'], content, state['requests'], state['tools'])

    def _finish(self, session, tid, status, code, final_seq=None):
        session.append('turn/end', {'turn_id': tid, 'status': status, 'code': code, 'final_seq': final_seq})
        session.flush()
        return self._result(session, tid)

    def recover(self, session: Session) -> TurnResult | WaitingResult | None:
        """Preserve live waits; terminate crashed execution. Never invoke a model/tool."""
        with session.turn_execution():
            index = turn_index(session)
            if index.active is not None and index.turns[index.active]["waiting"] is not None:
                return self._inspect_wait(session)
            session.recover()
            if index.active is None:
                return None
            return self._finish(session, index.active, 'interrupted', 'process_interrupted')

    async def run(self, session: Session, scope: Scope, *, turn_id: str, entry_id: str,
                  user_content: str, system_prompt: str = '') -> TurnResult | WaitingResult:
        policy = self.gateway.policy(entry_id)
        if policy != self.tools.policy(entry_id) or scope.identity != session.header:
            raise ValueError('Policy/scope mismatch')
        if not isinstance(turn_id, str) or not turn_id.strip() or not user_content.strip():
            raise ValueError('Turn identity and input required')
        # Snapshot trusted caller state before any await.
        scope = scope.snapshot()
        digest = hashlib.sha256(encode({'entry': entry_id, 'version': policy.version,
            'user': user_content, 'system': system_prompt, 'resources': sorted(scope.resources),
            'commands': scope.command_ids,
            **({'content_release':scope.content_release.model_dump()} if scope.content_release else {}),
            **({'context_version':scope.context_version} if scope.context_version is not None else {})}).encode()).hexdigest()
        with session.turn_execution():
            index = turn_index(session)
            existing = index.turns.get(turn_id)
            if existing:
                if existing['start']['input_hash'] != digest:
                    raise ValueError('Turn id reused with different input/scope')
                if existing['waiting'] is not None:
                    return self._inspect_wait(session)
                if existing['end'] is None:
                    session.recover()
                    return self._finish(session, turn_id, 'interrupted', 'process_interrupted')
                session.flush()
                return self._result(session, turn_id)
            if index.active is not None:
                raise ValueError('Recover interrupted turn before starting a new one')
            self.context.validate_skills(session,entry_id)
            # Also rejects legacy unresolved tool calls before writing a turn.
            session.append('turn/start', {'turn_id': turn_id, 'input_hash': digest,
                'entry_id': entry_id, 'policy_version': policy.version,
                'max_model_calls': policy.max_model_calls, 'max_tool_calls': policy.max_tool_calls,
                'timeout_seconds': float(policy.turn_timeout_seconds),
                'context': self.context.binding(scope,entry_id).model_dump()})
            if system_prompt:
                session.append('system/message', {'content': system_prompt})
            session.append('user/message', {'content': user_content})
            session.flush()
            return await self._segment(session, scope, turn_id, policy)

    async def _segment(self, session, scope, tid, policy, *, dispatch_pending=False):
        remaining = turn_index(session).turns[tid]['remaining']
        deadline = self.monotonic() + remaining
        try:
            async with asyncio.timeout(remaining):
                if dispatch_pending:
                    result = await self._dispatch(session, scope, tid, policy, deadline)
                    if result is not None:
                        return result
                return await self._drive(session, scope, tid, policy, deadline)
        except asyncio.CancelledError:
            session.recover()
            self._finish(session, tid, 'cancelled', 'caller_cancelled')
            raise
        except TimeoutError:
            session.recover()
            return self._finish(session, tid, 'budget_exhausted', 'turn_timeout')
        # Storage/programming errors remain uncommitted; explicit recovery required.

    def _inspect_wait(self, session):
        view = waiting_result(session)
        if self.clock() < view.expires_at:
            return view
        reply = InterruptReply(interrupt_id=view.interrupt_id, version=view.version,
                               reply_id=str(uuid4()), action='expire')
        self._save_decision(session, view.turn_id, reply)
        return self._end_wait(session, view.turn_id, 'expired')

    def _save_decision(self, session, tid, reply):
        session.append('interrupt/decided', {**reply.model_dump(), 'turn_id':tid,
                                            'decided_at':float(self.clock())})
        session.flush()  # No continuation or side effect before this barrier.

    def _end_wait(self, session, tid, reason):
        index = EventIndex()
        for event in session.events:
            index.accept(event)
        for cid in index.pending:
            session.append('tool/result', {'call_id':cid,'outcome':'TOOL_NOT_STARTED',
                                           'content':encode({'error':reason})})
        session.flush()
        return self._finish(session, tid, 'cancelled', reason)

    async def resume(self, session: Session, scope: Scope, reply: InterruptReply):
        """Explicit typed input, not natural-language intent recognition."""
        reply = InterruptReply.model_validate(reply.model_dump())
        if reply.action == 'expire':
            raise ValueError('Expiry is a server decision')
        if scope.identity != session.header:
            raise ValueError('Reply belongs to another student/episode/content version')
        scope = scope.snapshot()
        with session.turn_execution():
            index = turn_index(session)
            record = index.interrupts.get(reply.interrupt_id)
            if record is None or record['asked']['version'] != reply.version:
                raise ValueError('Unknown or stale interrupt version')
            asked = record['asked']; tid = asked['turn_id']; state = index.turns[tid]
            policy = self.gateway.policy(state['start']['entry_id'])
            if reply.action not in {"cancel", "deny"} and (policy != self.tools.policy(policy.entry_id)
                    or asked['policy_hash'] != policy_fingerprint(policy)
                    or asked['scope_hash'] != scope_fingerprint(scope)):
                raise ValueError('Policy or trusted scope changed while waiting')
            if reply.action not in {'cancel','deny'} and (policy.allowed_skills or self.context.curriculum is not None):
                if state['start'].get('context') != self.context.binding(scope,policy.entry_id).model_dump():
                    raise ValueError('Skill release/context changed while waiting (including curriculum/retrieval policy)')
            if record['decision'] is not None:
                saved = {k:record['decision'][k] for k in reply.model_dump()}
                if saved != reply.model_dump():
                    raise ValueError('Interrupt already decided with a different reply')
                if state['waiting'] is not None:
                    return self._inspect_wait(session)
                if state['end'] is not None:
                    session.flush()
                    return self._result(session, tid)
                # Receipt committed but continuation did not finish: never replay it.
                session.recover()
                return self._finish(session, tid, 'interrupted', 'process_interrupted')
            if reply.reply_id in index.reply_ids:
                raise ValueError('Reply id already used')
            if self.clock() >= asked['expires_at']:
                return self._inspect_wait(session)
            self._save_decision(session, tid, reply)
            if reply.action in {'deny','cancel'}:
                return self._end_wait(session, tid, 'approval_denied' if reply.action=='deny' else 'user_cancelled')
            return await self._segment(session, scope, tid, policy, dispatch_pending=True)

    async def _dispatch(self, session, scope, tid, policy, deadline):
        if self.monotonic() >= deadline:
            raise TimeoutError()
        if policy.allowed_skills or self.context.curriculum is not None:
            try:
                if turn_index(session).turns[tid]['start'].get('context') != self.context.binding(scope,policy.entry_id).model_dump():
                    raise ContextError('context_binding_mismatch')
            except ContextError as exc:
                session.recover()
                return self._finish(session,tid,'failed',exc.code)
        request = self.tools.interaction_request(session, scope, policy)
        if request is not None:
            now = float(self.clock())
            ttl = policy.question_ttl_seconds if request['request']['kind']=='question' else policy.approval_ttl_seconds
            session.append('interrupt/asked', {'turn_id':tid,'interrupt_id':str(uuid4()),'version':1,
                **request, 'created_at':now,'expires_at':now+ttl,
                'remaining_seconds':max(0.0, deadline-self.monotonic()),
                'scope_hash':scope_fingerprint(scope),'policy_hash':policy_fingerprint(policy)})
            session.flush()
            return waiting_result(session)
        results = await self.tools.execute_pending(session, scope, entry_id=policy.entry_id,
                                                   policy_version=policy.version)
        if any(e.data['outcome']=='TOOL_OUTCOME_UNKNOWN' for e in results):
            return self._finish(session, tid, 'failed', 'tool_outcome_unknown')
        for event in results:
            content = self.tools.terminal_content(session, event)
            if content is not None:
                answer = session.append('assistant/message', {'content':content, 'tool_calls':[]})
                return self._finish(session, tid, 'completed', 'terminal_tool', answer.seq)
        return None

    async def _drive(self, session, scope, tid, policy, deadline):
        while True:
            if self.monotonic() >= deadline:
                raise TimeoutError()
            state = turn_index(session).turns[tid]
            if state['requests'] >= policy.max_model_calls:
                return self._finish(session, tid, 'budget_exhausted', 'model_request_limit')
            try:
                memory_views = None
                if 'read_learner_state' in policy.allowed_tools:
                    if self.learner_states is None:
                        raise ContextError('learner_state_store_required')
                    try:
                        if policy.learner_memory_on_demand:
                            from learner_state.context import memory_nodes_read
                            # Keep generic questions free of profile lookups. After
                            # an explicit read, check only the snapshots it returned.
                            nodes = memory_nodes_read(session.events, tid) & scope.resources
                            memory_views = await self.learner_states.read_many(scope.identity.actor_id, nodes) if nodes else []
                        else:
                            memory_views = await self.learner_states.read_many(scope.identity.actor_id,scope.resources)
                    except Exception as exc:
                        raise ContextError('learner_state_unavailable') from exc
                projection = self.context.build(session,scope,entry_id=policy.entry_id,turn_id=tid,
                                                memory_views=memory_views)
            except ContextError as exc:
                status = 'budget_exhausted' if exc.code=='context_overflow' else 'failed'
                return self._finish(session,tid,status,exc.code)
            if self.monotonic() >= deadline:
                raise TimeoutError()
            request_id = str(uuid4())
            session.append('model/request', {'turn_id': tid, 'request_id': request_id,
                'step': state['requests'] + 1, 'context':projection.audit})
            session.flush()
            try:
                result = await self.gateway.complete(policy.entry_id, projection.request,
                                                     request_id=request_id)
            except GatewayError as exc:
                session.append('model/result', {'turn_id': tid, 'request_id': request_id,
                    'admitted_tools': 0, 'metadata': {'error': exc.code, **exc.metadata}})
                return self._finish(session, tid, 'failed', exc.code)
            calls = result.tool_calls
            # Context pruning must never prune the session-wide call identity ledger.
            index = EventIndex()
            for event in session.events:
                index.accept(event)
            if any(call['call_id'] in index.declared for call in calls):
                session.append('model/result', {'turn_id':tid,'request_id':request_id,
                    'admitted_tools':0,'metadata':{'error':'duplicate_tool_call_id',
                    'response_id':result.response_id,'usage':result.usage}})
                return self._finish(session,tid,'failed','duplicate_tool_call_id')
            over_limit = len(calls) > policy.max_tool_calls - state['tools']
            session.append('model/result', {'turn_id': tid, 'request_id': request_id,
                'admitted_tools': 0 if over_limit else len(calls), 'metadata': {
                    'provider': result.provider, 'model': result.model, 'response_id': result.response_id,
                    'finish_reason': result.finish_reason, 'usage': result.usage,
                    'latency_ms': result.latency_ms, 'schema_hash': result.schema_hash}})
            if not calls and policy.require_terminal_tool:
                return self._finish(session, tid, 'failed', 'terminal_tool_required')
            answer = session.append('assistant/message', {'content': result.content, 'tool_calls': calls})
            session.flush()
            if not calls:
                return self._finish(session, tid, 'completed', 'final_answer', answer.seq)
            if over_limit:
                for call in calls:
                    session.append('tool/result', {'call_id': call['call_id'], 'outcome': 'TOOL_NOT_STARTED',
                        'content': encode({'error': 'tool_batch_exceeds_budget'})})
                session.flush()
                return self._finish(session, tid, 'budget_exhausted', 'tool_call_limit')
            result = await self._dispatch(session, scope, tid, policy, deadline)
            if result is not None:
                return result
