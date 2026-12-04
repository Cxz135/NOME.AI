"""Deterministic, source-bound context projection. Never rewrites the journal."""
from dataclasses import dataclass
import hashlib

from .context_contracts import ContextAudit, ContextBinding
from .contracts import EventIndex, decode, encode
from .interrupts import policy_fingerprint, scope_fingerprint
from .model_gateway import ModelGateway, PreparedRequest, messages_with_sources
from .skills import SkillError


class ContextError(ValueError):
    def __init__(self, code, **metadata):
        super().__init__(code)
        self.code, self.metadata = code, metadata


def digest(raw: bytes):
    return hashlib.sha256(raw).hexdigest()


@dataclass(frozen=True)
class Excerpt:
    turn_id: str
    _payload_json: str

    @property
    def payload(self):
        return decode(self._payload_json)

    def message(self):
        # Quoted historical data, never promoted to system authority or tool role.
        return {'role':'user', 'content':'Quoted historical excerpt (incomplete):\n' + self._payload_json}


@dataclass(frozen=True)
class ContextProjection:
    request: PreparedRequest
    _audit_json: str

    @property
    def audit(self):
        return decode(self._audit_json)


class ContextBuilder:
    """Whole turns are atomic selection units; current turn is never abbreviated."""
    VERSION = 'context-v1'
    EXCERPT_CHARS = 160
    EXCERPT_MESSAGES = 4
    MAX_EXCERPTS = 2

    def __init__(self, gateway: ModelGateway, *, skills=None, curriculum=None):
        self.gateway = gateway
        self.skills = skills
        self.curriculum = curriculum

    def binding(self, scope, entry_id):
        policy = self.gateway.policy(entry_id)
        # Include actual model/schema/request settings as well as entry semantics.
        base = self.gateway.prepare(entry_id, [{'role':'user','content':''}])
        material = {'policy':policy_fingerprint(policy),
            'provider':base.provider, 'request_template':decode(base.body), 'builder':self.VERSION}
        if self.curriculum is not None and hasattr(self.curriculum,'fingerprint'):
            material['retrieval_policy']=self.curriculum.fingerprint()
        if policy.allowed_skills:
            if self.skills is None:
                raise ContextError('skill_registry_required')
            try:
                material['skills'] = self.skills.fingerprint(policy)
            except SkillError as exc:
                raise ContextError(str(exc)) from exc
        policy_hash = digest(encode(material).encode())
        return ContextBinding(scope_hash=scope_fingerprint(scope), policy_hash=policy_hash)

    def _snapshot(self, session, scope):
        if scope.identity != session.header:
            raise ContextError('context_identity_mismatch')
        events = session.events
        if not events or session.durable_count != len(events):
            raise ContextError('context_requires_durable_source')
        index = EventIndex()
        spans = {}
        active = None
        for seq, event in enumerate(events):
            if event.seq != seq:
                raise ContextError('context_invalid_sequence')
            index.accept(event)
            if event.type == 'turn/start':
                active = event.data['turn_id']
                spans[active] = [event.seq, event.seq]
            if active is not None:
                spans[active][1] = event.seq
            if event.type == 'turn/end':
                active = None
        return events, index, spans

    def validate_skills(self, session, entry_id):
        """Reject republishing a seen version under different bytes in this journal."""
        policy = self.gateway.policy(entry_id)
        if not policy.allowed_skills:
            return []
        if self.skills is None:
            raise ContextError('skill_registry_required')
        try:
            catalog = [{k:item[k] for k in ('skill_id','version','content_hash')}
                       for item in self.skills.catalog(policy)]
        except SkillError as exc:
            raise ContextError(str(exc)) from exc
        current = {(s['skill_id'],s['version']):s['content_hash'] for s in catalog}
        for event in session.events:
            if event.type != 'model/request' or not event.data.get('context'):
                continue
            for prior in event.data['context'].get('skill_catalog',[]):
                key = (prior['skill_id'],prior['version'])
                if key in current and current[key] != prior['content_hash']:
                    raise ContextError('skill_version_reused')
        return catalog

    def _eligible(self, state, binding, entry_id):
        start = state['start']
        return (start['entry_id'] == entry_id
                and start['policy_version'] == self.gateway.policy(entry_id).version
                and start.get('context') == binding.model_dump())

    def _excerpt(self, session, events, span, projected, tid, binding, entry_id):
        lo, hi = span
        visible = [(seq,m) for seq,m in projected if lo <= seq <= hi and m['role'] != 'system']
        records = []
        for seq, message in visible[-self.EXCERPT_MESSAGES:]:
            record = {'source_seq':seq, 'event_hash':digest(events[seq].line()), 'role':message['role']}
            if message['role'] == 'tool':
                data = events[seq].data
                record.update(call_id=data['call_id'], outcome=data['outcome'], content_omitted=True,
                              original_content_bytes=len(data['content'].encode('utf-8')))
            else:
                text = message['content']
                record.update(text_excerpt=text[:self.EXCERPT_CHARS], text_truncated=len(text)>self.EXCERPT_CHARS)
                if message.get('tool_calls'):
                    record['tool_declarations_omitted'] = True
            records.append(record)
        source = encode(session.header.model_dump()).encode() + b''.join(e.line() for e in events[lo:hi+1])
        payload = {'kind':'historical_excerpt', 'version':self.VERSION, 'turn_id':tid,
            'identity':session.header.model_dump(), 'entry_id':entry_id,
            'policy_version':self.gateway.policy(entry_id).version, 'binding':binding.model_dump(),
            'source_range':[lo,hi], 'source_hash':digest(source),
            'incomplete':True, 'omitted_messages':max(0,len(visible)-self.EXCERPT_MESSAGES), 'records':records}
        return Excerpt(tid, encode(payload))

    def excerpt(self, session, scope, *, entry_id, turn_id):
        events, index, spans = self._snapshot(session, scope)
        binding = self.binding(scope, entry_id)
        state = index.turns.turns.get(turn_id)
        if (state is None or not self._eligible(state,binding,entry_id)
                or not state['end'] or state['end']['status'] != 'completed'):
            raise ContextError('excerpt_source_mismatch')
        return self._excerpt(session,events,spans[turn_id],messages_with_sources(events),turn_id,binding,entry_id)

    def validate_excerpt(self, excerpt, session, scope, *, entry_id):
        if excerpt != self.excerpt(session,scope,entry_id=entry_id,turn_id=excerpt.turn_id):
            raise ContextError('excerpt_source_mismatch')

    def build(self, session, scope, *, entry_id, turn_id, memory_views=None):
        curriculum_tools={'read_curriculum','search_curriculum','expand_curriculum'}
        if curriculum_tools.intersection(self.gateway.policy(entry_id).allowed_tools):
            if self.curriculum is None or scope.content_release is None:
                raise ContextError('curriculum_binding_required')
            try:self.curriculum.validate_scope(scope)
            except ValueError as exc:raise ContextError('curriculum_release_invalid') from exc
        events, index, spans = self._snapshot(session,scope)
        catalog = self.validate_skills(session,entry_id)
        state = index.turns.turns.get(turn_id)
        if (state is None or index.turns.active != turn_id or state['waiting'] is not None
                or state['pending'] is not None or index.pending):
            raise ContextError('context_not_ready')
        binding = self.binding(scope,entry_id)
        if not self._eligible(state,binding,entry_id):
            raise ContextError('context_binding_mismatch')
        projected = messages_with_sources(events)
        stale_turns, invalidated, memory_sources, memory_message = set(), [], [], None
        if memory_views is not None:
            from learner_state.context import project_memory
            try:
                projected, stale_turns, invalidated, memory_sources, memory_message = project_memory(
                    events,projected,spans,turn_id,scope,memory_views,
                    on_demand=self.gateway.policy(entry_id).learner_memory_on_demand)
            except ValueError as exc:
                raise ContextError('memory_projection_invalid') from exc
        groups = {tid:[m for seq,m in projected if lo <= seq <= hi] for tid,(lo,hi) in spans.items()}
        current = groups[turn_id]
        systems = [m for m in current if m['role']=='system']
        if len(systems)>1:
            raise ContextError('multiple_current_system_messages')
        loaded = []
        if self.skills is not None and self.gateway.policy(entry_id).allowed_skills:
            try:
                loaded = self.skills.project(events,index,self.gateway.policy(entry_id),binding)
                instructions = self.skills.instructions(self.gateway.policy(entry_id),loaded)
            except (ValueError, KeyError) as exc:
                raise ContextError('skill_projection_invalid') from exc
            # One authoritative block per resource; tool messages contain receipts only.
            base_system = systems[0]['content'] + '\n\n' if systems else ''
            systems = [{'role':'system','content':base_system + instructions}]
        required = [m for m in current if m['role']!='system']
        if memory_message is not None:
            required = [memory_message] + required
        limit = self.gateway.policy(entry_id).context_max_bytes
        minimal = self.gateway.prepare(entry_id, systems + required)
        if minimal.size_bytes > limit:
            raise ContextError('context_overflow', request_bytes=minimal.size_bytes, limit_bytes=limit)
        history = [tid for tid,old in index.turns.turns.items() if tid!=turn_id
                   and tid not in stale_turns
                   and old['end'] and old['end']['status']=='completed'
                   and self._eligible(old,binding,entry_id)]
        kept = list(history)
        excerpts = []

        def prepare(selected, summaries):
            historical = [m for tid in selected for m in groups[tid] if m['role']!='system']
            return self.gateway.prepare(entry_id, systems + [s.message() for s in summaries] + historical + required)

        request = prepare(kept,excerpts)
        dropped = []
        while request.size_bytes > limit:
            dropped.append(kept.pop(0))
            request = prepare(kept,excerpts)
        # Only after whole-turn pruning, try bounded quotations of recent omissions.
        for tid in reversed(dropped[-self.MAX_EXCERPTS:]):
            candidate = self._excerpt(session,events,spans[tid],projected,tid,binding,entry_id)
            attempt = prepare(kept,[candidate]+excerpts)
            if attempt.size_bytes <= limit:
                excerpts.insert(0,candidate)
                request = attempt
        source_hash = digest(encode(session.header.model_dump()).encode()+b''.join(e.line() for e in events))
        request_hash = digest(request.body)
        excerpt_ids = [s.turn_id for s in excerpts]
        audit = ContextAudit(context_id=digest(encode({'source':source_hash,'request':request_hash,
            'binding':binding.model_dump(),'builder':self.VERSION}).encode()),
            source_through_seq=len(events)-1,source_hash=source_hash,request_hash=request_hash,
            request_bytes=request.size_bytes,retained_turn_ids=kept+[turn_id],excerpt_turn_ids=excerpt_ids,
            omitted_turn_ids=[tid for tid in index.turns.turns if tid not in kept+[turn_id]+excerpt_ids],
            skill_sources=[source for source,_ in loaded],skill_catalog=catalog,
            memory_sources=memory_sources,invalidated_memory_seqs=invalidated,
            content_release=scope.content_release)
        return ContextProjection(request,encode(audit.model_dump()))

    def validate(self, projection, session, scope, *, entry_id, turn_id, memory_views=None):
        try:
            fresh = self.build(session,scope,entry_id=entry_id,turn_id=turn_id,memory_views=memory_views)
        except ValueError:
            raise ContextError('context_stale') from None
        if fresh != projection:
            raise ContextError('context_stale')
