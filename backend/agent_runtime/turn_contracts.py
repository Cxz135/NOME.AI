"""Durable turn accounting, separate from provider-visible conversation messages."""
from typing import Literal
from pydantic import Field, JsonValue, model_validator
from .contracts_base import Contract
from .interrupt_contracts import INTERRUPT_PAYLOADS
from .context_contracts import ContextBinding, ContextAudit


class TurnStart(Contract):
    turn_id: str = Field(min_length=1)
    input_hash: str = Field(min_length=1)
    entry_id: str = Field(min_length=1)
    policy_version: str = Field(min_length=1)
    max_model_calls: int = Field(gt=0)
    max_tool_calls: int = Field(ge=0)
    timeout_seconds: float = Field(gt=0)
    context: ContextBinding | None = None


class ModelRequest(Contract):
    turn_id: str
    request_id: str = Field(min_length=1)
    step: int = Field(gt=0)
    context: ContextAudit | None = None


class ModelOutcome(Contract):
    turn_id: str
    request_id: str
    admitted_tools: int = Field(ge=0)
    metadata: dict[str, JsonValue]


class TurnEnd(Contract):
    turn_id: str
    status: Literal['completed', 'failed', 'budget_exhausted', 'cancelled', 'interrupted']
    code: str
    final_seq: int | None = Field(default=None, ge=0)

    @model_validator(mode='after')
    def final_answer_matches_status(self):
        if (self.status == 'completed') != (self.final_seq is not None):
            raise ValueError('Only completed turns have a final answer')
        return self


TURN_PAYLOADS = {**INTERRUPT_PAYLOADS, 'turn/start': TurnStart, 'model/request': ModelRequest,
                 'model/result': ModelOutcome, 'turn/end': TurnEnd}


class TurnIndex:
    def __init__(self):
        self.turns = {}
        self.active = None
        self.request_ids = set()
        self.interrupts = {}
        self.reply_ids = set()

    def accept(self, event):
        d = event.data
        tid = d['turn_id']
        if event.type == 'turn/start':
            if self.active is not None or tid in self.turns:
                raise ValueError('Duplicate or overlapping turn')
            self.turns[tid] = {'start': d, 'requests': 0, 'tools': 0, 'pending': None, 'end': None,
                               'waiting': None, 'remaining': d['timeout_seconds']}
            self.active = tid
            return
        if self.active != tid:
            raise ValueError('Event outside active turn')
        state = self.turns[tid]
        if event.type == 'interrupt/asked':
            if (state['pending'] or state['waiting'] or d['interrupt_id'] in self.interrupts
                    or d['remaining_seconds'] > state['remaining']):
                raise ValueError('Invalid wait transition')
            self.interrupts[d['interrupt_id']] = {'asked': d, 'decision': None}
            state['waiting'] = d['interrupt_id']
            state['remaining'] = d['remaining_seconds']
            return
        if event.type == 'interrupt/decided':
            record = self.interrupts.get(d['interrupt_id'])
            if (not record or state['waiting'] != d['interrupt_id']
                    or d['version'] != record['asked']['version'] or d['reply_id'] in self.reply_ids):
                raise ValueError('Stale, duplicate or unknown decision')
            asked = record['asked']
            valid = {'answer', 'cancel', 'expire'} if asked['request']['kind'] == 'question' else {'approve', 'deny', 'cancel', 'expire'}
            if d['action'] not in valid or d['decided_at'] < asked['created_at']:
                raise ValueError('Decision does not match request')
            expired = d['decided_at'] >= asked['expires_at']
            if (d['action'] == 'expire' and not expired) or (d['action'] in {'answer', 'approve'} and expired):
                raise ValueError('Invalid decision expiry')
            record['decision'] = d
            self.reply_ids.add(d['reply_id'])
            state['waiting'] = None
            return
        if state['waiting'] is not None:
            raise ValueError('Waiting turn requires a typed decision')
        if event.type == 'model/request':
            if (state['pending'] is not None or d['request_id'] in self.request_ids
                    or d['step'] != state['requests'] + 1
                    or d['step'] > state['start']['max_model_calls']):
                raise ValueError('Invalid model request transition')
            self.request_ids.add(d['request_id'])
            state['requests'] += 1
            state['pending'] = d['request_id']
        elif event.type == 'model/result':
            if (state['pending'] != d['request_id']
                    or state['tools'] + d['admitted_tools'] > state['start']['max_tool_calls']):
                raise ValueError('Invalid model result transition')
            state['pending'] = None
            state['tools'] += d['admitted_tools']
        elif event.type == 'turn/end':
            if d['status'] == 'completed' and (state['pending'] or d['final_seq'] is None):
                raise ValueError('Incomplete turn cannot succeed')
            state['end'] = d
            self.active = None
