"""M1 wire format. JSON bytes own event data; callers only receive copies."""
from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Literal

from pydantic import Field, JsonValue, TypeAdapter, field_validator

from .contracts_base import Contract
from .turn_contracts import TURN_PAYLOADS, TurnIndex


class SessionHeader(Contract):
    format_version: Literal[1] = 1
    session_id: str = Field(min_length=1)
    actor_id: str = Field(min_length=1)
    episode_id: str = Field(min_length=1)
    question_id: str = Field(min_length=1)
    content_version: str = Field(min_length=1)

    @field_validator("format_version", mode="before")
    @classmethod
    def exact_version(cls, value):
        if type(value) is not int or value != 1:
            raise ValueError("Unsupported journal format version")
        return value


class ChatSessionHeader(Contract):
    format_version: Literal[2] = 2
    session_id: str = Field(min_length=1)
    actor_id: str = Field(min_length=1)
    conversation_id: str = Field(min_length=1)

    @field_validator("format_version", mode="before")
    @classmethod
    def exact_version(cls, value):
        if type(value) is not int or value != 2:
            raise ValueError("Unsupported journal format version")
        return value


JournalHeader = SessionHeader | ChatSessionHeader
JOURNAL_HEADER = TypeAdapter(JournalHeader)


class Message(Contract):
    content: str


class ToolDeclaration(Contract):
    call_id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    arguments: dict[str, JsonValue]


class AssistantMessage(Message):
    tool_calls: list[ToolDeclaration] = Field(default_factory=list)


class Dispatch(Contract):
    entry_id: str = Field(min_length=1)
    policy_version: str = Field(min_length=1)
    tool_version: str = Field(min_length=1)
    command_id: str | None = None
    fingerprint: str | None = None


class ToolCall(Contract):
    call_id: str = Field(min_length=1)
    dispatch: Dispatch | None = None


class ToolResult(Contract):
    call_id: str = Field(min_length=1)
    outcome: Literal["success", "error", "TOOL_OUTCOME_UNKNOWN", "TOOL_NOT_STARTED"]
    content: str


PAYLOADS = {
    **TURN_PAYLOADS,
    "system/message": Message,
    "user/message": Message,
    "assistant/message": AssistantMessage,
    "tool/call": ToolCall,
    "tool/result": ToolResult,
}


def encode(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False)


def decode(raw: bytes | str) -> object:
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError(f"Duplicate JSON key: {key}")
            result[key] = value
        return result

    def invalid(value):
        raise ValueError(f"Non-finite JSON number: {value}")

    return json.loads(raw, object_pairs_hook=pairs, parse_constant=invalid)


@dataclass(frozen=True)
class SessionEvent:
    seq: int
    type: str
    _data_json: str

    @property
    def data(self) -> dict:
        return json.loads(self._data_json)

    @classmethod
    def build(cls, seq: int, kind: str, data: dict) -> SessionEvent:
        if type(seq) is not int or seq < 0 or kind not in PAYLOADS:
            raise ValueError("Invalid event sequence or type")
        # Serialization also rejects non-JSON values and detaches mutable input.
        payload = PAYLOADS[kind].model_validate(data)
        return cls(seq, kind, encode(payload.model_dump()))

    @classmethod
    def from_record(cls, record: object) -> SessionEvent:
        if not isinstance(record, dict) or set(record) != {"seq", "type", "data"}:
            raise ValueError("Invalid event envelope")
        return cls.build(record["seq"], record["type"], record["data"])

    def line(self) -> bytes:
        return (encode({"seq": self.seq, "type": self.type, "data": self.data}) + "\n").encode()


class EventIndex:
    """Incremental protocol validation shared by append and disk replay."""

    def __init__(self):
        self.turns = TurnIndex()
        self._last_answer_seq = None
        self.declared: dict[str, dict] = {}
        self.pending: dict[str, None] = {}
        self.started: set[str] = set()
        self.results: dict[str, SessionEvent] = {}

    def accept(self, event: SessionEvent) -> None:
        data = event.data
        if event.type in TURN_PAYLOADS:
            if event.type.startswith("interrupt/"):
                if event.type == "interrupt/asked" and set(self.pending) != {data["call_id"]}:
                    raise ValueError("An interrupt requires exactly one pending call")
                if event.type == "interrupt/asked" and data["call_id"] in self.started:
                    raise ValueError("Cannot pause an already dispatched tool")
            elif self.pending:
                raise ValueError("Resolve tools before a turn/model transition")
            if event.type == "model/request" and data.get("context") is not None:
                if data["context"]["source_through_seq"] != event.seq - 1:
                    raise ValueError("Context must reference the immediately preceding durable prefix")
            if event.type == "turn/end" and data["status"] == "completed":
                if data["final_seq"] != self._last_answer_seq:
                    raise ValueError("Final answer must reference this turn assistant message")
            self.turns.accept(event)
            if event.type == "turn/start":
                self._last_answer_seq = None
            return
        if event.type.endswith("/message"):
            if self.pending:
                raise ValueError("Unresolved tool calls must be settled before a new message")
            calls = data.get("tool_calls", [])
            ids = [c["call_id"] for c in calls]
            if len(set(ids)) != len(ids) or any(i in self.declared for i in ids):
                raise ValueError("Tool call IDs must be unique in a session")
            if event.type == "assistant/message":
                self._last_answer_seq = event.seq if not calls else None
            for call in calls:
                self.declared[call["call_id"]] = call
                self.pending[call["call_id"]] = None
            return
        if self.turns.active is not None and self.turns.turns[self.turns.active]["waiting"] is not None:
            raise ValueError("Waiting call requires a durable decision")
        cid = data["call_id"]
        if cid not in self.pending:
            raise ValueError("Unknown or already completed tool call")
        if event.type == "tool/call":
            if cid in self.started:
                raise ValueError("Tool already dispatched")
            self.started.add(cid)
            return
        outcome = data["outcome"]
        started = cid in self.started
        if (outcome in {"success", "error", "TOOL_OUTCOME_UNKNOWN"} and not started
                or outcome == "TOOL_NOT_STARTED" and started):
            raise ValueError("Tool outcome contradicts dispatch history")
        self.results[cid] = event
        del self.pending[cid]
