"""Policy-bound execution. No model calls, retries, or business-state projection."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field, replace
import hashlib
from typing import Awaitable, Callable, Protocol

from pydantic import BaseModel

from .contracts import EventIndex, JournalHeader, SessionEvent, decode, encode
from .model_gateway import EntryPolicy, ToolDefinition
from .session import Session
from .interrupts import decision_for_call, scope_fingerprint, policy_fingerprint
from .content_contracts import ContentRelease


class ToolFailure(Exception):
    """Explicit rejection: adapter guarantees no effect was committed."""


class CommandConflict(ToolFailure):
    pass


class Writer(Protocol):
    """Business storage owns atomic deduplication + effect + canonical result.

    lookup returns a committed result or None (not proven committed). execute_once
    MUST atomically bind id to fingerprint and reject conflicting reuse. Neither
    method may implement an automatic retry of an external side effect.
    """
    async def lookup(self, command_id: str, fingerprint: str) -> dict | None: ...
    async def execute_once(self, command_id: str, fingerprint: str,
                           arguments: BaseModel, scope: Scope) -> dict: ...


@dataclass(frozen=True)
class Scope:
    """Created by trusted host, never deserialized from model arguments.

    command_ids maps tool name to a stable BUSINESS operation id, not a call id.
    Host must reuse it across retries/restarts and persist its allocation.
    """
    identity: JournalHeader
    resources: frozenset[str] = frozenset()
    command_ids: dict[str, str] = field(default_factory=dict)
    content_release: ContentRelease | None = None
    context_version: str | None = None

    def snapshot(self):
        return replace(self, resources=frozenset(self.resources), command_ids=dict(self.command_ids))


@dataclass(frozen=True)
class Tool:
    definition: ToolDefinition
    version: str
    output_model: type[BaseModel]
    authorize: Callable[[Scope, BaseModel], bool]
    execute: Callable[[BaseModel, Scope], Awaitable[dict]] | None = None
    writer: Writer | None = None
    parallel_safe: bool = False
    timeout_seconds: float = 5.0
    present_ui: Callable[[dict], dict] | None = None
    interaction: str | None = None
    authorize_entry: Callable[[EntryPolicy, BaseModel], bool] | None = None
    terminal: bool = False
    validate_result: Callable[[Session, Scope, dict], None] | None = None

    @property
    def is_write(self):
        return self.writer is not None


def command_fingerprint(tool: Tool, scope: Scope, arguments: BaseModel) -> str:
    identity = scope.identity.model_dump(exclude={"session_id", "format_version"})
    material={"identity": identity, "tool": tool.definition.name,
        "version": tool.version, "arguments": arguments.model_dump()}
    if scope.content_release is not None:material['content_release']=scope.content_release.model_dump()
    return hashlib.sha256(encode(material).encode()).hexdigest()


class ToolRuntime:
    def __init__(self, tools: tuple[Tool, ...], policies: tuple[EntryPolicy, ...], *, max_parallel=4, skills=None):
        self.skills = skills
        if skills is not None:
            tools = (*tools, skills.tool())
        for policy in policies:
            if policy.allowed_skills:
                if skills is None or 'load_skill' not in policy.allowed_tools or policy.mode != 'tools':
                    raise ValueError('Skill policy requires a registry and load_skill')
                skills.catalog(policy)
        self._tools = {t.definition.name: t for t in tools}
        self._policies = {p.entry_id: p for p in policies}
        if len(self._tools) != len(tools) or len(self._policies) != len(policies):
            raise ValueError("Duplicate tool or entry")
        if type(max_parallel) is not int or max_parallel < 1:
            raise ValueError("Invalid concurrency limit")
        self._max_parallel = max_parallel
        for t in tools:
            if (not t.version or not t.definition.name or not 0 < t.timeout_seconds <= 300
                    or sum((t.execute is not None, t.writer is not None, t.interaction == "question")) != 1
                    or t.interaction not in {None, "question"}
                    or (t.terminal and (t.is_write or t.interaction or t.parallel_safe))
                    or ((t.is_write or t.interaction) and t.parallel_safe)):
                raise ValueError("Invalid tool registration")
            for schema in (t.definition.input_model, t.output_model):
                if schema.model_config.get("extra") != "forbid" or not schema.model_config.get("strict"):
                    raise ValueError("Tool schemas must be strict and forbid extra fields")
        for p in policies:
            if any(n not in p.allowed_tools or not self._tools.get(n) or not self._tools[n].is_write for n in p.approval_tools):
                raise ValueError("Approval requires an allowed write tool")
            if any(n not in self._tools for n in p.allowed_tools):
                raise ValueError("Missing registered tool")

    def policy(self, entry_id: str) -> EntryPolicy:
        return self._policies[entry_id]

    @property
    def definitions(self) -> tuple[ToolDefinition, ...]:
        """Pass these same definitions to ModelGateway; no second schema registry."""
        return tuple(t.definition for t in self._tools.values())

    async def execute_pending(self, session: Session, scope: Scope, *, entry_id: str,
                              policy_version: str) -> tuple[SessionEvent, ...]:
        policy = self._policies.get(entry_id)
        if policy is None or policy.version != policy_version or scope.identity != session.header:
            raise ValueError("Untrusted scope or stale entry policy")
        # The lease belongs to the Session, so separate runtimes cannot dispatch it twice.
        with session.execution():
            scope = scope.snapshot()
            index = EventIndex()
            for event in session.events:
                index.accept(event)
            if any(cid in index.started for cid in index.pending):
                raise ValueError("Recover interrupted calls before dispatch")
            calls = [index.declared[cid] for cid in index.pending]
            ids = {c["call_id"] for c in calls}
            if len(calls) > 1 and any(self.is_terminal(c['name']) for c in calls):
                return tuple(self._result(session, c, 'TOOL_NOT_STARTED',
                    error='terminal_requires_single_call') for c in calls)
            semaphore = asyncio.Semaphore(self._max_parallel)

            async def run(call):
                async with semaphore:
                    await self._one(session, scope, policy, call)

            batch = []
            async def drain():
                async with asyncio.TaskGroup() as group:
                    for call in batch:
                        group.create_task(run(call))
                batch.clear()

            for call in calls:
                tool = self._tools.get(call["name"])
                if tool and tool.parallel_safe:
                    batch.append(call)
                else:
                    await drain()
                    await run(call)
            await drain()
            return tuple(e for e in session.results_in_declaration_order() if e.data["call_id"] in ids)

    def is_terminal(self, name):
        tool = self._tools.get(name)
        return bool(tool and tool.terminal)

    def terminal_content(self, session, result):
        """Only a durable, successful canonical result can finish a turn."""
        if result.type != 'tool/result' or result.data['outcome'] != 'success':
            return None
        index = EventIndex()
        for event in session.events:
            index.accept(event)
        if not self.is_terminal(index.declared[result.data['call_id']]['name']):
            return None
        return self.present(session, result)['llm_content']

    @staticmethod
    def _result(session, call, outcome, *, value=None, error=None, detail=None):
        # content is the canonical JSON, not a second independent result copy.
        if error is None:
            payload = {"value": value}
        else:
            payload = {"error": error, **({} if detail is None else {"detail": detail})}
        content = encode(payload)
        event = session.append("tool/result", {"call_id": call["call_id"],
            "outcome": outcome, "content": content})
        session.flush()  # Persist BEFORE any UI rendering.
        return event

    def _prepare(self, scope, policy, call):
        tool = self._tools.get(call["name"])
        reject = None
        args = None
        if tool is None or policy.mode != "tools" or call["name"] not in policy.allowed_tools:
            reject = "tool_not_allowed"
        else:
            try:
                args = tool.definition.input_model.model_validate(call["arguments"], strict=True)
            except ValueError:
                reject = "invalid_arguments"
            if reject is None:
                try:
                    if tool.authorize(scope, args) is not True:
                        reject = "forbidden"
                    elif tool.authorize_entry is not None and tool.authorize_entry(policy, args) is not True:
                        reject = 'forbidden'
                except Exception:
                    reject = "authorization_failed"
        command_id = scope.command_ids.get(call["name"])
        if reject is None and tool.is_write and (not isinstance(command_id, str) or not command_id):
            reject = "command_required"
        return tool, args, command_id, reject

    def interaction_request(self, session, scope, policy):
        """Prepare only; no dispatch. Mixed pause batches fail before any body runs."""
        index = EventIndex()
        for event in session.events:
            index.accept(event)
        calls = [index.declared[cid] for cid in index.pending]
        candidates = [c for c in calls if self._tools.get(c['name']) and
                      (self._tools[c['name']].interaction or c['name'] in policy.approval_tools)
                      and decision_for_call(session, c['call_id']) is None]
        if not candidates:
            return None
        if len(calls) != 1:
            for call in calls:
                self._result(session, call, 'TOOL_NOT_STARTED', error='interaction_requires_single_call')
            return None
        call = calls[0]
        tool, args, command_id, reject = self._prepare(scope, policy, call)
        if reject:
            self._result(session, call, 'TOOL_NOT_STARTED', error=reject)
            return None
        request = ({'kind':'question', 'question':args.question} if tool.interaction else
                   {'kind':'approval', 'command_id':command_id,
                    'fingerprint':command_fingerprint(tool, scope, args)})
        return {'call_id':call['call_id'], 'tool_version':tool.version, 'request':request}

    async def _one(self, session, scope, policy, call):
        tool, args, command_id, reject = self._prepare(scope, policy, call)
        record = decision_for_call(session, call['call_id'])
        if reject is None and (tool.interaction or call['name'] in policy.approval_tools or record):
            asked = record['asked'] if record else None
            decision = record['decision'] if record else None
            expected = 'answer' if tool.interaction else 'approve'
            if (not decision or decision['action'] != expected
                    or asked['tool_version'] != tool.version
                    or asked['scope_hash'] != scope_fingerprint(scope)
                    or asked['policy_hash'] != policy_fingerprint(policy)):
                reject = 'interaction_not_authorized'
            elif tool.is_write and (asked['request'].get('command_id') != command_id
                    or asked['request'].get('fingerprint') != command_fingerprint(tool, scope, args)):
                reject = 'approval_scope_mismatch'
        if reject:
            self._result(session, call, "TOOL_NOT_STARTED", error=reject)
            return
        fingerprint = command_fingerprint(tool, scope, args) if tool.is_write else None
        previous = [e.data["dispatch"] for e in session.events if e.type == "tool/call"
                    and e.data.get("dispatch") and e.data["dispatch"].get("command_id") == command_id] if tool.is_write else []
        if any(p["fingerprint"] != fingerprint for p in previous):
            self._result(session, call, "TOOL_NOT_STARTED", error="command_conflict")
            return
        session.append("tool/call", {"call_id": call["call_id"], "dispatch": {
            "entry_id": policy.entry_id, "policy_version": policy.version,
            "tool_version": tool.version, "command_id": command_id if tool.is_write else None,
            "fingerprint": fingerprint}})
        session.flush()  # Failure escapes; body is never entered.
        outcome, value, error, detail = "success", None, None, None
        try:
            async with asyncio.timeout(tool.timeout_seconds):
                if tool.interaction:
                    value = {"answer": record["decision"]["text"]}
                elif tool.is_write:
                    value = await tool.writer.lookup(command_id, fingerprint)
                    if value is None and previous:
                        outcome, error = "TOOL_OUTCOME_UNKNOWN", "command_unresolved"
                    elif value is None:
                        value = await tool.writer.execute_once(command_id, fingerprint, args, scope)
                else:
                    value = await tool.execute(args, scope)
                if error is None:
                    value = tool.output_model.model_validate(value, strict=True).model_dump(exclude_unset=True)
                    encode(value)
                    if tool.validate_result:
                        try:
                            tool.validate_result(session, scope, value)
                        except ValueError as exc:
                            outcome, error, detail = "error", "execution_or_output_error", str(exc)[:240]
        except asyncio.CancelledError:
            self._result(session, call, "TOOL_OUTCOME_UNKNOWN", error="cancelled")
            raise
        except CommandConflict:
            outcome, error = "error", "command_conflict"
        except ToolFailure:
            outcome, error = "error", "rejected"
        except Exception as exc:
            outcome = "TOOL_OUTCOME_UNKNOWN" if tool.is_write else "error"
            error = "timeout" if isinstance(exc, TimeoutError) else "execution_or_output_error"
        self._result(session, call, outcome, value=value, error=error, detail=detail)

    def present(self, session: Session, result: SessionEvent) -> dict:
        """Replayable presentation; no tool execution, including on renderer failure."""
        if (result.type != "tool/result" or result.seq >= session.durable_count
                or session.events[result.seq] != result):
            raise ValueError("Presentation requires a durable result from this session")
        data = result.data
        view = {"outcome": data["outcome"], "llm_content": data["content"], "ui_meta": None}
        if data["outcome"] != "success":
            return view
        cid = data["call_id"]
        index = EventIndex()
        dispatch = None
        for event in session.events:
            index.accept(event)
            if event.type == "tool/call" and event.data["call_id"] == cid:
                dispatch = event.data.get("dispatch")
        tool = self._tools.get(index.declared[cid]["name"])
        if tool and dispatch and dispatch["tool_version"] == tool.version and tool.present_ui:
            try:
                ui = tool.present_ui(decode(data["content"])["value"])
                if not isinstance(ui, dict):
                    raise ValueError("UI must be an object")
                view["ui_meta"] = decode(encode(ui))
            except Exception:
                view["presentation_error"] = "ui_render_failed"
        return view
