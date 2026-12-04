"""One repeatable-read snapshot; append-only hypothesis revisions with CAS commands."""
from datetime import datetime, timezone
from learning_evidence.contracts import fact_adapter
from .contracts import Hypothesis, HypothesisCommand, MemoryCommand, MemoryReceipt, TeachingPreferences
from .projector import LearnerStateProjector, digest, utc

SCHEMA_SQL = '''
CREATE INDEX IF NOT EXISTS learning_fact_student_v2 ON learning_fact_inbox_v2(student_id);
CREATE INDEX IF NOT EXISTS learning_fact_student_node_v2
    ON learning_fact_inbox_v2(student_id, (event->>'knowledgeNodeId'));
CREATE TABLE IF NOT EXISTS teaching_hypothesis_heads_v1 (
    student_id TEXT NOT NULL, inference_id TEXT NOT NULL, node_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(student_id,inference_id)
);
CREATE TABLE IF NOT EXISTS teaching_hypothesis_revisions_v1 (
    student_id TEXT NOT NULL, inference_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
    body JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY(student_id,inference_id,revision),
    FOREIGN KEY(student_id,inference_id) REFERENCES teaching_hypothesis_heads_v1(student_id,inference_id)
);
CREATE TABLE IF NOT EXISTS teaching_hypothesis_commands_v1 (
    student_id TEXT NOT NULL, command_id TEXT NOT NULL, request_hash TEXT NOT NULL,
    result JSONB NOT NULL, PRIMARY KEY(student_id,command_id)
);
CREATE TABLE IF NOT EXISTS learner_chat_memory_v1 (
    student_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    slot TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0),
    changed BOOLEAN NOT NULL,
    request_hash TEXT NOT NULL,
    saved_at TIMESTAMPTZ NOT NULL,
    result JSONB NOT NULL,
    PRIMARY KEY(student_id,command_id),
    UNIQUE(student_id,conversation_id,message_id)
);
CREATE INDEX IF NOT EXISTS learner_chat_memory_active_v1
    ON learner_chat_memory_v1(student_id,slot,revision DESC) WHERE changed;
'''


class RevisionConflict(ValueError):
    pass


class InvalidHypothesis(ValueError):
    pass


class LearnerStateStore:
    preference_slot = 'preference:diagram_first'

    def __init__(self, pool, *, projector=None, clock=None):
        self.pool = pool
        self.projector = projector or LearnerStateProjector()
        self.clock = clock or (lambda:datetime.now(timezone.utc))

    async def _facts(self, conn, student_id, nodes):
        # Select relevant episode identities, then validate/replay their complete
        # streams. Unmapped events remain visible and mixed-node data still fails.
        rows = await conn.fetch('''WITH target_episodes AS (
            SELECT DISTINCT episode_id FROM learning_fact_inbox_v2
            WHERE student_id=$1 AND (event->>'knowledgeNodeId'=ANY($2::text[])
                                     OR event->>'knowledgeNodeId' IS NULL)
        )
        SELECT fact.event FROM target_episodes target
        JOIN learning_fact_inbox_v2 fact ON fact.episode_id=target.episode_id
        WHERE fact.student_id=$1 ORDER BY fact.event_id''', student_id, nodes)
        return [fact_adapter.validate_json(r['event']) for r in rows]

    async def _hypotheses(self, conn, student_id):
        rows = await conn.fetch('''SELECT r.body FROM teaching_hypothesis_heads_v1 h
            JOIN teaching_hypothesis_revisions_v1 r USING(student_id,inference_id,revision)
            WHERE h.student_id=$1 ORDER BY h.inference_id''',student_id)
        return [Hypothesis.model_validate_json(r['body']) for r in rows]

    @staticmethod
    def _node_slot(node_id):
        return f'probe:{node_id}'

    async def _memory(self, conn, student_id, slots, as_of):
        rows = await conn.fetch('''SELECT DISTINCT ON (slot) slot, result
            FROM learner_chat_memory_v1
            WHERE student_id=$1 AND slot=ANY($2::text[]) AND changed AND saved_at<=$3
            ORDER BY slot,revision DESC''', student_id, slots, as_of)
        return {r['slot']: MemoryReceipt.model_validate_json(r['result']) for r in rows}

    async def read_preferences(self, student_id):
        async with self.pool.acquire() as conn:
            saved = (await self._memory(conn, student_id, [self.preference_slot], self.clock())).get(self.preference_slot)
        return TeachingPreferences(diagram_first=bool(saved and saved.draft.kind == 'diagram_first'))

    async def observed_node_ids(self, student_id):
        """Return distinct knowledgeNodeIds with recorded facts for this student."""
        async with self.pool.acquire() as conn:
            rows = await conn.fetch(
                '''SELECT DISTINCT event->>'knowledgeNodeId' AS node_id
                   FROM learning_fact_inbox_v2
                   WHERE student_id=$1 AND event->>'knowledgeNodeId' IS NOT NULL
                   ORDER BY 1''',
                student_id,
            )
            return [row['node_id'] for row in rows if row['node_id']]

    async def read_many(self, student_id, node_ids, *, as_of=None):
        nodes = sorted(set(node_ids))
        async with self.pool.acquire() as conn:
            async with conn.transaction(isolation='repeatable_read', readonly=True):
                facts = await self._facts(conn, student_id, nodes)
                hypotheses = await self._hypotheses(conn, student_id)
                now = as_of if as_of is not None else self.clock()
                saved = await self._memory(conn, student_id,
                    [self.preference_slot, *(self._node_slot(node) for node in nodes)], now)
                return [self.projector.build(student_id,node,facts,
                    [h for h in hypotheses if h.node_id==node], as_of=now,
                    preference=saved.get(self.preference_slot), concern=saved.get(self._node_slot(node))) for node in nodes]

    async def read(self, student_id, node_id, *, as_of=None):
        return (await self.read_many(student_id,[node_id],as_of=as_of))[0]

    async def is_current(self, view):
        return (await self.read(view.student_id,view.node_id)).view_version == view.view_version

    @staticmethod
    async def _lock_student(conn, student_id):
        await conn.execute('SELECT pg_advisory_xact_lock(hashtextextended($1,0))','nome-m9:'+student_id)

    async def confirm_memory(self, student_id, command: MemoryCommand) -> MemoryReceipt:
        """Commit one proposal the student explicitly accepted in Chat."""
        cmd = MemoryCommand.model_validate_json(command.model_dump_json())
        fingerprint = digest(cmd.model_dump(exclude={'command_id'}, exclude_none=True))
        draft = cmd.draft
        async with self.pool.acquire() as conn:
            async with conn.transaction():
                await self._lock_student(conn, student_id)
                prior = await conn.fetchrow('''SELECT request_hash,result FROM learner_chat_memory_v1
                    WHERE student_id=$1 AND command_id=$2''', student_id, cmd.command_id)
                if prior is None:
                    prior = await conn.fetchrow('''SELECT request_hash,result FROM learner_chat_memory_v1
                        WHERE student_id=$1 AND conversation_id=$2 AND message_id=$3''',
                        student_id, cmd.source.conversation_id, cmd.source.message_id)
                if prior:
                    if prior['request_hash'] != fingerprint:
                        raise RevisionConflict('Chat command or source reused with different memory')
                    return MemoryReceipt.model_validate_json(prior['result'])
                now = self.clock()
                slot = self.preference_slot if draft.node_id is None else self._node_slot(draft.node_id)
                current = (await self._memory(conn, student_id, [slot], now)).get(slot)
                if draft.node_id is None:
                    changed = current is None or current.draft.kind != draft.kind
                else:
                    if not any(item.nodeId == draft.node_id for item in self.projector.mastery_items):
                        raise InvalidHypothesis('No reviewed assessment is available for this concept')
                    changed = True
                    if current:
                        facts = await self._facts(conn, student_id, [draft.node_id])
                        view = self.projector.build(student_id, draft.node_id, facts, as_of=now, concern=current)
                        changed = 'reported_concern' not in view.mastery.reason_codes
                    if draft.kind == 'correct_hypothesis':
                        await self._apply_correction(conn, student_id, cmd)
                revision = (current.revision if current else 0) + int(changed)
                result = MemoryReceipt(**cmd.model_dump(), saved_at=utc(now), revision=revision, changed=changed)
                await conn.execute('''INSERT INTO learner_chat_memory_v1
                    (student_id,command_id,conversation_id,message_id,slot,revision,changed,request_hash,saved_at,result)
                    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)''', student_id, cmd.command_id,
                    cmd.source.conversation_id, cmd.source.message_id, slot, revision, changed, fingerprint,
                    now, result.model_dump_json())
                return result

    async def _apply_correction(self, conn, student_id, command):
        draft = command.draft
        raw = await conn.fetchval('''SELECT r.body FROM teaching_hypothesis_heads_v1 h
            JOIN teaching_hypothesis_revisions_v1 r USING(student_id,inference_id,revision)
            WHERE h.student_id=$1 AND h.node_id=$2 AND h.inference_id=$3''',
            student_id, draft.node_id, draft.inference_id)
        if raw is None:
            raise InvalidHypothesis('Hypothesis is unavailable for this student and concept')
        target = Hypothesis.model_validate_json(raw)
        await self._revise(conn, student_id, HypothesisCommand(
            command_id='chat:' + digest(command.model_dump()),
            inference_id=target.inference_id, node_id=target.node_id, expected_revision=draft.expected_revision,
            status='disputed', explanation=draft.quote, source_event_ids=target.source_event_ids))

    async def revise(self, student_id, command:HypothesisCommand):
        # Freeze before the first await. This API is for a trusted host, not an LLM tool.
        cmd = HypothesisCommand.model_validate_json(command.model_dump_json())
        async with self.pool.acquire() as conn:
            async with conn.transaction():
                await self._lock_student(conn, student_id)
                return await self._revise(conn, student_id, cmd)

    async def _revise(self, conn, student_id, cmd):
        fingerprint = digest(cmd.model_dump())
        prior = await conn.fetchrow('''SELECT request_hash,result FROM teaching_hypothesis_commands_v1
            WHERE student_id=$1 AND command_id=$2''',student_id,cmd.command_id)
        if prior:
            if prior['request_hash'] != fingerprint:
                raise RevisionConflict('Command reused with different request')
            return Hypothesis.model_validate_json(prior['result'])
        head = await conn.fetchrow('''SELECT node_id,revision FROM teaching_hypothesis_heads_v1
            WHERE student_id=$1 AND inference_id=$2 FOR UPDATE''',student_id,cmd.inference_id)
        revision = head['revision'] if head else 0
        if cmd.expected_revision != revision or (head and head['node_id'] != cmd.node_id):
            raise RevisionConflict('Hypothesis revision or node changed')
        previous = None
        if head:
            previous = Hypothesis.model_validate_json(await conn.fetchval('''SELECT body FROM teaching_hypothesis_revisions_v1
                WHERE student_id=$1 AND inference_id=$2 AND revision=$3''',student_id,cmd.inference_id,revision))
        transitions = {
            None:{'candidate'}, 'candidate':{'candidate','confirmed','disputed','rejected','superseded'},
            'confirmed':{'disputed','rejected','superseded'},
            'disputed':{'candidate','rejected','superseded'}, 'rejected':set(), 'superseded':set()}
        if cmd.status not in transitions[previous.status if previous else None]:
            raise InvalidHypothesis('Invalid hypothesis transition')
        if len(set(cmd.source_event_ids)) != len(cmd.source_event_ids):
            raise InvalidHypothesis('Duplicate sources')
        facts = await self._facts(conn, student_id, [cmd.node_id])
        view = self.projector.build(student_id,cmd.node_id,facts,as_of=self.clock())
        valid = {ref for o in view.observations for ref in o.source_event_ids}
        if not set(cmd.source_event_ids) <= valid:
            raise InvalidHypothesis('Sources must belong to valid settled episodes of this student and node')
        if previous and cmd.status != 'candidate' and cmd.source_event_ids != previous.source_event_ids:
            raise InvalidHypothesis('A decision must retain its original sources')
        result = Hypothesis(inference_id=cmd.inference_id,node_id=cmd.node_id,revision=revision+1,
            status=cmd.status,explanation=cmd.explanation,source_event_ids=cmd.source_event_ids)
        await conn.execute('''INSERT INTO teaching_hypothesis_heads_v1(student_id,inference_id,node_id,revision)
            VALUES($1,$2,$3,$4) ON CONFLICT(student_id,inference_id) DO UPDATE SET revision=EXCLUDED.revision''',
            student_id,cmd.inference_id,cmd.node_id,result.revision)
        await conn.execute('''INSERT INTO teaching_hypothesis_revisions_v1(student_id,inference_id,revision,body)
            VALUES($1,$2,$3,$4::jsonb)''',student_id,cmd.inference_id,result.revision,result.model_dump_json())
        await conn.execute('''INSERT INTO teaching_hypothesis_commands_v1(student_id,command_id,request_hash,result)
            VALUES($1,$2,$3,$4::jsonb)''',student_id,cmd.command_id,fingerprint,result.model_dump_json())
        return result
