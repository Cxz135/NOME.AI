"""Durable consumer inbox. TS business storage remains the authority.

Outbox delivery may be duplicated or out of order; this inbox neither regrades
nor projects incomplete sequences into mastery. Conflicting identities fail.
"""
import json
from .contracts import LearningFactV2

SCHEMA_SQL = '''
CREATE TABLE IF NOT EXISTS learning_episode_bindings_v2 (
    episode_id TEXT PRIMARY KEY,
    identity JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS learning_fact_inbox_v2 (
    event_id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq>0),
    command_id TEXT NOT NULL,
    event JSONB NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (episode_id,seq),
    UNIQUE (episode_id,command_id)
);
'''


class FactConflict(ValueError):
    pass


async def accept(pool, event:LearningFactV2):
    # Snapshot immutable wire bytes before awaiting database work.
    body=event.model_dump(mode='json',exclude_none=True)
    raw=json.dumps(body,ensure_ascii=False,separators=(',',':'),allow_nan=False)
    async with pool.acquire() as conn:
        async with conn.transaction():
            identity={k:body[k] for k in ('studentId','practiceId','episodeId','questionId','contentVersion','coverage')}
            for key in ('questionFamilyId','knowledgeNodeId'):
                if key in body: identity[key]=body[key]
            binding=json.dumps(identity,ensure_ascii=False,separators=(',',':'))
            await conn.execute('''INSERT INTO learning_episode_bindings_v2(episode_id,identity)
                VALUES ($1,$2::jsonb) ON CONFLICT DO NOTHING''',event.episodeId,binding)
            if await conn.fetchval('''SELECT identity=$2::jsonb FROM learning_episode_bindings_v2
                                     WHERE episode_id=$1''',event.episodeId,binding) is not True:
                raise FactConflict('Conflicting episode identity')
            inserted=await conn.fetchval('''
                INSERT INTO learning_fact_inbox_v2(event_id,student_id,episode_id,seq,command_id,event)
                VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT DO NOTHING RETURNING event_id
            ''',event.eventId,event.studentId,event.episodeId,event.seq,event.commandId,raw)
            same=await conn.fetchval('''SELECT event=$2::jsonb FROM learning_fact_inbox_v2 WHERE event_id=$1''',event.eventId,raw)
            if same is not True:
                raise FactConflict('Conflicting learning fact')
    return {'accepted':True,'eventId':event.eventId,'duplicate':inserted is None}
