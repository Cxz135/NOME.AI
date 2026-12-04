"""One policy-bound model request, no retries, tool execution or agent loop."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import hashlib
import time
from typing import Literal
from uuid import uuid4

import httpx
from pydantic import BaseModel

from .contracts import EventIndex, SessionEvent, ToolDeclaration, decode, encode


@dataclass(frozen=True)
class ModelProfile:
    provider: str
    model: str
    capabilities: frozenset[str] = frozenset({"text"})
    thinking: Literal["default", "disabled"] = "default"


@dataclass(frozen=True)
class ToolDefinition:
    name: str
    description: str
    input_model: type[BaseModel]

    def wire(self) -> dict:
        return {"type": "function", "function": {
            "name": self.name, "description": self.description,
            "parameters": self.input_model.model_json_schema(),
        }}


@dataclass(frozen=True)
class EntryPolicy:
    entry_id: str
    version: str
    profile_id: str
    mode: Literal["text", "json", "tools"] = "text"
    allowed_tools: tuple[str, ...] = ()
    output_model: type[BaseModel] | None = None
    max_output_tokens: int = 512
    timeout_seconds: float = 30.0
    temperature: float = 0.2
    max_model_calls: int = 4
    max_tool_calls: int = 6
    turn_timeout_seconds: float = 60.0
    approval_tools: tuple[str, ...] = ()
    question_ttl_seconds: float = 86400.0
    approval_ttl_seconds: float = 600.0
    context_max_bytes: int = 65536
    allowed_skills: tuple[str, ...] = ()
    require_terminal_tool: bool = False
    learner_memory_on_demand: bool = False


@dataclass(frozen=True)
class PreparedRequest:
    entry_id: str
    policy_version: str
    provider: str
    model: str
    schema_hash: str
    _messages_json: str
    body: bytes

    @property
    def messages(self):
        return decode(self._messages_json)

    @property
    def size_bytes(self):
        return len(self.body)


@dataclass(frozen=True)
class ModelResult:
    request_id: str
    entry_id: str
    policy_version: str
    provider: str
    model: str
    response_id: str
    finish_reason: str
    latency_ms: float
    schema_hash: str
    content: str
    _calls_json: str
    _usage_json: str
    _structured_json: str | None = None

    @property
    def tool_calls(self) -> list[dict]:
        return decode(self._calls_json)

    @property
    def usage(self) -> dict:
        return decode(self._usage_json)

    @property
    def structured(self) -> dict | None:
        return None if self._structured_json is None else decode(self._structured_json)

    def assistant_message(self) -> dict:
        message = {"role": "assistant", "content": self.content}
        if self.tool_calls:
            message["tool_calls"] = [
                {"id": c["call_id"], "type": "function", "function": {
                    "name": c["name"], "arguments": encode(c["arguments"]),
                }} for c in self.tool_calls
            ]
        return message


class GatewayError(RuntimeError):
    """Safe error metadata; never include API keys, prompts or raw error bodies."""

    def __init__(self, code: str, request_id: str, *, metadata: dict | None = None):
        super().__init__(f"{code} (request_id={request_id})")
        self.code = code
        self.request_id = request_id
        self.metadata = metadata or {}


def messages_with_sources(events: tuple[SessionEvent, ...]) -> list[tuple[int, dict]]:
    """Protocol projection only. No context selection, compaction or Skill logic."""
    index = EventIndex()
    messages = []
    group = []
    results = {}
    for seq, event in enumerate(events):
        if event.seq != seq:
            raise ValueError("Non-contiguous event history")
        index.accept(event)
        data = event.data
        if event.type.endswith("/message"):
            role = event.type.split("/")[0]
            message = {"role": role, "content": data["content"]}
            if data.get("tool_calls"):
                group = [c["call_id"] for c in data["tool_calls"]]
                message["tool_calls"] = [{"id": c["call_id"], "type": "function",
                    "function": {"name": c["name"], "arguments": encode(c["arguments"])}}
                    for c in data["tool_calls"]]
            messages.append((event.seq, message))
        elif event.type == "tool/result":
            results[data["call_id"]] = (event.seq, {"role": "tool", "tool_call_id": data["call_id"],
                "content": encode({"outcome": data["outcome"], "content": data["content"]})})
            if not index.pending:
                messages.extend(results.pop(cid) for cid in group)
                group = []
    if index.pending:
        raise ValueError("Pending tool calls must be settled before requesting a model")
    return messages


def messages_from_events(events: tuple[SessionEvent, ...]) -> list[dict]:
    return [message for _, message in messages_with_sources(events)]


class ModelGateway:
    """Registries are server-owned. Client injection is for real HTTP boundary tests.

    ProviderConfig from app.config remains the sole source of credentials/URLs.
    The gateway owns only clients it creates; injected clients belong to caller.
    """

    def __init__(self, providers: dict, profiles: dict[str, ModelProfile],
                 policies: tuple[EntryPolicy, ...], tools: tuple[ToolDefinition, ...] = (),
                 *, clients: dict[str, httpx.AsyncClient] | None = None):
        self._providers = dict(providers)
        self._profiles = dict(profiles)
        self._policies = {p.entry_id: p for p in policies}
        self._tools = {t.name: t for t in tools}
        if len(self._policies) != len(policies) or len(self._tools) != len(tools):
            raise ValueError("Duplicate policy or tool name")
        if any(p.provider not in providers or not p.model or p.thinking not in {"default", "disabled"}
               for p in profiles.values()):
            raise ValueError("Invalid model profile")
        if clients is not None and any(p.provider not in clients for p in profiles.values()):
            raise ValueError("Missing provider client")
        for policy in policies:
            if (not isinstance(policy.allowed_skills, tuple)
                    or any(not isinstance(s, str) or not s for s in policy.allowed_skills)
                    or len(set(policy.allowed_skills)) != len(policy.allowed_skills)
                    or (policy.allowed_skills and (policy.mode != 'tools' or 'load_skill' not in policy.allowed_tools))):
                raise ValueError('Skills require unique IDs and the allowed load_skill tool')
            profile = self._profiles.get(policy.profile_id)
            if profile is None or profile.provider not in providers:
                raise ValueError("Policy references unknown model profile/provider")
            if (not policy.entry_id or not policy.version or not profile.model
                    or policy.mode not in {"text", "json", "tools"}
                    or type(policy.max_output_tokens) is not int or policy.max_output_tokens <= 0
                    or type(policy.context_max_bytes) is not int or policy.context_max_bytes < 1
                    or type(policy.max_model_calls) is not int or policy.max_model_calls < 1
                    or type(policy.max_tool_calls) is not int or policy.max_tool_calls < 0
                    or not 0 < policy.turn_timeout_seconds <= 3600
                    or not 0 < policy.timeout_seconds <= 300 or not 0 <= policy.temperature <= 2):
                raise ValueError("Invalid entry policy")
            if (not 0 < policy.question_ttl_seconds <= 604800
                    or not 0 < policy.approval_ttl_seconds <= 86400
                    or len(set(policy.approval_tools)) != len(policy.approval_tools)
                    or any(n not in policy.allowed_tools for n in policy.approval_tools)):
                raise ValueError("Invalid interaction policy")
            if policy.mode not in profile.capabilities:
                raise ValueError("Model profile lacks required capability")
            if ((policy.mode == "json") != (policy.output_model is not None)
                    or (policy.mode == "tools") != bool(policy.allowed_tools)):
                raise ValueError("Mode/output contract mismatch")
            if len(set(policy.allowed_tools)) != len(policy.allowed_tools):
                raise ValueError("Duplicate allowed tool")
            if any(name not in self._tools for name in policy.allowed_tools):
                raise ValueError("Missing tool definition")
        self._owned = clients is None
        self._clients = dict(clients) if clients is not None else {
            name: httpx.AsyncClient(headers={"Authorization": f"Bearer {cfg.api_key}"},
                                    follow_redirects=False)
            for name, cfg in providers.items()
        }

    def policy(self, entry_id: str) -> EntryPolicy:
        return self._policies[entry_id]

    @property
    def definitions(self) -> tuple[ToolDefinition, ...]:
        return tuple(self._tools.values())

    async def close(self):
        if self._owned:
            for client in self._clients.values():
                await client.aclose()

    @staticmethod
    def _history(messages: list[dict]) -> list[dict]:
        messages = decode(encode(messages))  # Detach caller-owned mutable payloads.
        if not isinstance(messages, list) or not messages:
            raise ValueError("Messages required")
        pending, seen = set(), set()
        for msg in messages:
            if not isinstance(msg, dict):
                raise ValueError("Invalid message")
            role = msg.get("role")
            if role not in {"system", "user", "assistant", "tool"}:
                raise ValueError("Unsupported role")
            if not isinstance(msg.get("content"), str):
                raise ValueError("Content must be text")
            allowed = {"role", "content"}
            if role == "tool":
                allowed.add("tool_call_id")
                cid = msg.get("tool_call_id")
                if cid not in pending:
                    raise ValueError("Unpaired tool result")
                pending.remove(cid)
            else:
                if pending:
                    raise ValueError("Missing tool results")
                if role == "assistant":
                    allowed.add("tool_calls")
                    for call in msg.get("tool_calls", []):
                        cid = call["id"]
                        if not isinstance(cid, str) or not cid or cid in seen or call["type"] != "function":
                            raise ValueError("Invalid/duplicate call ID")
                        if not isinstance(decode(call["function"]["arguments"]), dict):
                            raise ValueError("Arguments must be object JSON")
                        ToolDeclaration(call_id=cid, name=call["function"]["name"],
                                        arguments=decode(call["function"]["arguments"]))
                        seen.add(cid); pending.add(cid)
            if set(msg) - allowed:
                raise ValueError("Unsupported message fields")
        if pending:
            raise ValueError("Missing tool results")
        return messages

    def prepare(self, entry_id: str, messages: list[dict]) -> PreparedRequest:
        """Pure request construction. The exact same bytes are measured and sent."""
        policy = self._policies[entry_id]
        profile = self._profiles[policy.profile_id]
        history = self._history(messages)
        messages_json = encode(history)
        schema = (policy.output_model.model_json_schema() if policy.output_model else
                  [self._tools[n].wire() for n in policy.allowed_tools])
        schema_hash = hashlib.sha256(encode(schema).encode()).hexdigest()
        body = {"model": profile.model, "messages": history, "stream": False,
                "temperature": policy.temperature, "max_tokens": policy.max_output_tokens}
        if profile.thinking == "disabled":
            if profile.provider == "deepseek":
                body["thinking"] = {"type": "disabled"}
            elif profile.provider == "qwen":
                body["enable_thinking"] = False
        if policy.mode == "json":
            history.insert(0, {"role": "system", "content":
                "Return one JSON object conforming to this schema: " + encode(schema)})
            body["response_format"] = {"type": "json_object"}
        if policy.mode == "tools":
            body["tools"] = schema
            body["tool_choice"] = "required" if policy.require_terminal_tool else "auto"
        return PreparedRequest(entry_id, policy.version, profile.provider, profile.model,
                               schema_hash, messages_json, encode(body).encode('utf-8'))

    async def complete(self, entry_id: str, messages: list[dict] | PreparedRequest, *, request_id: str | None = None) -> ModelResult:
        rid = request_id or str(uuid4())
        if not isinstance(rid, str) or not rid.strip():
            raise ValueError("request_id must be a non-empty string")
        policy = self._policies.get(entry_id)
        if policy is None:
            raise GatewayError("unknown_entry", rid)
        profile = self._profiles[policy.profile_id]
        try:
            prepared = self.prepare(entry_id, messages.messages if isinstance(messages, PreparedRequest) else messages)
            if isinstance(messages, PreparedRequest) and messages != prepared:
                raise ValueError('Stale or modified prepared request')
        except (ValueError, TypeError, KeyError):
            raise GatewayError("invalid_request", rid) from None
        if prepared.size_bytes > policy.context_max_bytes:
            raise GatewayError('context_overflow', rid, metadata={
                'request_bytes':prepared.size_bytes, 'limit_bytes':policy.context_max_bytes})
        history = prepared.messages
        schema_hash = prepared.schema_hash
        started = time.monotonic()
        meta = {"provider": profile.provider, "model": profile.model,
                "entry_id": entry_id, "policy_version": policy.version, "schema_hash": schema_hash}
        try:
            async with asyncio.timeout(policy.timeout_seconds):
                response = await self._clients[profile.provider].post(
                    self._providers[profile.provider].chat_url, content=prepared.body,
                    headers={"Content-Type": "application/json"},
                    timeout=httpx.Timeout(policy.timeout_seconds))
        except (httpx.TimeoutException, TimeoutError):
            raise GatewayError("timeout", rid, metadata=meta) from None
        except httpx.RequestError:
            raise GatewayError("network_error", rid, metadata=meta) from None
        elapsed = (time.monotonic() - started) * 1000
        meta["latency_ms"] = elapsed
        if not 200 <= response.status_code < 300:
            code = ({401: "authentication", 403: "authorization", 429: "rate_limited"}
                    .get(response.status_code, "provider_error"))
            raise GatewayError(code, rid, metadata={**meta, "http_status": response.status_code})
        try:
            raw = decode(response.content)
            choices = raw["choices"]
            if not isinstance(choices, list) or len(choices) != 1:
                raise ValueError("Expected exactly one choice")
            choice = choices[0]
            finish = choice["finish_reason"]
            msg = choice["message"]
            if msg.get("role") != "assistant":
                raise ValueError("Expected assistant")
            response_id, model = raw["id"], raw["model"]
            if not all(isinstance(v, str) and v for v in (response_id, model, finish)):
                raise ValueError("Missing response identity")
            usage = raw.get("usage")
            usage = {} if usage is None else usage
            if not isinstance(usage, dict):
                raise ValueError("Invalid usage")
            usage = {k: usage[k] for k in ("prompt_tokens", "completion_tokens", "total_tokens",
                     "prompt_cache_hit_tokens", "prompt_cache_miss_tokens") if k in usage}
            if any(type(v) is not int or v < 0 for v in usage.values()):
                raise ValueError("Invalid token count")
            meta.update(response_id=response_id, finish_reason=finish, usage=usage)
            if finish not in {"stop", "tool_calls"}:
                raise GatewayError("truncated" if finish == "length" else "non_success_finish", rid, metadata=meta)
            if msg.get("refusal"):
                raise GatewayError("refusal", rid, metadata=meta)
            if msg.get("reasoning_content"):
                raise GatewayError("unsupported_reasoning_mode", rid, metadata=meta)
            content = msg.get("content")
            if content is None:
                content = ""
            if not isinstance(content, str):
                raise ValueError("Unsupported content")
            calls = []
            previous_ids = {c["id"] for m in history for c in m.get("tool_calls", [])}
            wire_calls = msg.get("tool_calls")
            wire_calls = [] if wire_calls is None else wire_calls
            if not isinstance(wire_calls, list) or bool(wire_calls) != (finish == "tool_calls"):
                raise ValueError("Finish/tool mismatch")
            for call in wire_calls:
                if call["type"] != "function":
                    raise ValueError("Unsupported tool type")
                function = call["function"]
                if function["name"] not in policy.allowed_tools:
                    raise GatewayError("tool_not_allowed", rid, metadata=meta)
                args = decode(function["arguments"])
                declaration = ToolDeclaration(call_id=call["id"], name=function["name"], arguments=args)
                self._tools[declaration.name].input_model.model_validate(args, strict=True)
                if declaration.call_id in previous_ids or any(c["call_id"] == declaration.call_id for c in calls):
                    raise ValueError("Duplicate tool ID")
                calls.append(declaration.model_dump())
            if not calls and not content.strip():
                raise GatewayError("empty_output", rid, metadata=meta)
            structured = None
            if policy.output_model:
                try:
                    value = decode(content)
                    if not isinstance(value, dict):
                        raise ValueError("Object required")
                    value = policy.output_model.model_validate(value, strict=True)
                    structured = encode(value.model_dump(mode="json"))
                except (ValueError, TypeError):
                    raise GatewayError("invalid_structured_output", rid, metadata=meta) from None
            return ModelResult(rid, entry_id, policy.version, profile.provider, model, response_id,
                finish, elapsed, schema_hash, content, encode(calls), encode(usage), structured)
        except GatewayError:
            raise
        except (ValueError, KeyError, TypeError, IndexError, AttributeError):
            raise GatewayError("invalid_response", rid, metadata=meta) from None
