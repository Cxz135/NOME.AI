"""Immutable waiting views and fingerprints; no second scheduler or storage."""
from dataclasses import dataclass, fields
import hashlib
from .contracts import EventIndex, encode


def scope_fingerprint(scope):
    material={'identity':scope.identity.model_dump(),
        'resources':sorted(scope.resources),'commands':scope.command_ids}
    if scope.content_release is not None:
        material['content_release']=scope.content_release.model_dump()
    if scope.context_version is not None:
        material['context_version']=scope.context_version
    return hashlib.sha256(encode(material).encode()).hexdigest()


def policy_fingerprint(policy):
    data={f.name:getattr(policy,f.name) for f in fields(policy)}
    if not policy.require_terminal_tool:
        # Preserve the binding of journals written before this opt-in policy.
        data.pop('require_terminal_tool')
    if not policy.learner_memory_on_demand:
        data.pop('learner_memory_on_demand')
    if policy.output_model is not None:
        data['output_model']=policy.output_model.model_json_schema()
    return hashlib.sha256(encode(data).encode()).hexdigest()


def event_index(session):
    index=EventIndex()
    for event in session.events:
        index.accept(event)
    return index


def decision_for_call(session, call_id):
    for record in event_index(session).turns.interrupts.values():
        if record['asked']['call_id']==call_id:
            return record
    return None


@dataclass(frozen=True)
class WaitingResult:
    turn_id: str
    interrupt_id: str
    version: int
    kind: str
    expires_at: float
    remaining_seconds: float
    model_requests: int
    tool_calls: int
    _request_json: str
    status: str = 'waiting'

    @property
    def request(self):
        from .contracts import decode
        return decode(self._request_json)


def waiting_result(session):
    index=event_index(session)
    state=index.turns.turns[index.turns.active]
    asked=index.turns.interrupts[state['waiting']]['asked']
    # Approval UI gets the exact declaration, not model-authored approval text.
    request={**asked['request']}
    if request['kind']=='approval':
        request['call']=index.declared[asked['call_id']]
    return WaitingResult(asked['turn_id'],asked['interrupt_id'],asked['version'],request['kind'],
        asked['expires_at'],asked['remaining_seconds'],state['requests'],state['tools'],encode(request))
