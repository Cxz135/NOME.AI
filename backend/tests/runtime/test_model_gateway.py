"""Replay real DeepSeek envelopes; mutate them for explicit fault injection."""
import asyncio
import copy
from dataclasses import replace
import json
from pathlib import Path
from types import SimpleNamespace
import unittest

import httpx

from agent_runtime.contracts import SessionEvent
from agent_runtime.model_gateway import (EntryPolicy, GatewayError, ModelGateway,
    ModelProfile, ToolDefinition, messages_from_events)
from agent_runtime.model_policies import nome_policies
from scripts.smoke_model_gateway import Direction, NodeInput

FIXTURES = Path(__file__).parent / "fixtures/model_gateway"


def fixture(number):
    return json.loads((FIXTURES / f"deepseek-live-{number}.json").read_text())


class GatewayTests(unittest.IsolatedAsyncioTestCase):
    def setup_gateway(self, raw=None, *, handler=None, policy=None):
        self.requests = []
        async def transport(request):
            self.requests.append(json.loads(request.content))
            if handler:
                return await handler(request)
            return httpx.Response(200, json=raw or fixture(1))
        client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
        self.addAsyncCleanup(client.aclose)
        policy = policy or EntryPolicy("test", "v1", "primary")
        gateway = ModelGateway(
            {"deepseek": SimpleNamespace(chat_url="https://example.invalid/chat/completions")},
            {"primary": ModelProfile("deepseek", "configured-alias", frozenset({"text", "json", "tools"}))},
            (policy,), (ToolDefinition("read_knowledge", "Read node", NodeInput),),
            clients={"deepseek": client})
        return gateway

    async def call(self, gateway, messages=None):
        return await gateway.complete("test", messages or [{"role": "user", "content": "Why not right?"}], request_id="request-test")

    async def test_live_text_envelope_and_request_limits(self):
        g = self.setup_gateway()
        result = await self.call(g)
        self.assertEqual(result.model, "deepseek-flash")
        self.assertEqual(result.request_id, "request-test")
        self.assertEqual(result.usage["total_tokens"], 85)
        result.usage["total_tokens"] = 999
        self.assertEqual(result.usage["total_tokens"], 85)
        request = self.requests[0]
        self.assertEqual(request["model"], "configured-alias")
        self.assertFalse(request["stream"])
        self.assertNotIn("tools", request)
        self.assertEqual(request["max_tokens"], 512)

    async def test_live_json_envelope_local_schema(self):
        g = self.setup_gateway(fixture(2), policy=EntryPolicy("test", "v1", "primary", mode="json", output_model=Direction))
        result = await self.call(g)
        self.assertEqual(result.structured, {"direction": "left"})
        self.assertEqual(self.requests[0]["response_format"], {"type": "json_object"})
        self.assertIn("JSON", self.requests[0]["messages"][0]["content"])

    async def test_live_tool_envelope_and_roundtrip_history(self):
        policy = EntryPolicy("test", "v1", "primary", mode="tools", allowed_tools=("read_knowledge",))
        result = await self.call(self.setup_gateway(fixture(3), policy=policy))
        self.assertEqual(result.tool_calls[0]["arguments"], {"node_id": "determine-electric-force-direction"})
        g = self.setup_gateway(fixture(4), policy=policy)
        final = await self.call(g, [{"role": "user", "content": "Look up this node"},
            result.assistant_message(), {"role": "tool", "tool_call_id": result.tool_calls[0]["call_id"], "content": "source"}])
        self.assertEqual(final.finish_reason, "stop")
        self.assertEqual(len(self.requests[0]["tools"]), 1)
        self.assertNotIn("strict", self.requests[0]["tools"][0]["function"])

    async def test_truncation_preserves_usage_and_never_repairs(self):
        raw = fixture(2); raw["choices"][0]["finish_reason"] = "length"
        g = self.setup_gateway(raw, policy=EntryPolicy("test", "v1", "primary", mode="json", output_model=Direction))
        with self.assertRaises(GatewayError) as ctx: await self.call(g)
        self.assertEqual(ctx.exception.code, "truncated")
        self.assertEqual(ctx.exception.metadata["usage"]["total_tokens"], 112)
        self.assertEqual(len(self.requests), 1)

    async def test_invalid_structured_outputs(self):
        for content in ['```json\n{"direction":"left"}\n```', '{"direction":"diagonal"}',
                        '{"direction":"left","extra":1}', '{"direction":"left","direction":"right"}']:
            with self.subTest(content=content):
                raw = fixture(2); raw["choices"][0]["message"]["content"] = content
                g = self.setup_gateway(raw, policy=EntryPolicy("test", "v1", "primary", mode="json", output_model=Direction))
                with self.assertRaises(GatewayError) as ctx: await self.call(g)
                self.assertEqual(ctx.exception.code, "invalid_structured_output")
                self.assertEqual(len(self.requests), 1)

    async def test_empty_output_and_refusal(self):
        for content, refusal, code in [("  ", None, "empty_output"), ("", "cannot", "refusal")]:
            raw = fixture(1); raw["choices"][0]["message"].update(content=content, refusal=refusal)
            with self.subTest(code=code), self.assertRaises(GatewayError) as ctx:
                await self.call(self.setup_gateway(raw))
            self.assertEqual(ctx.exception.code, code)

    async def test_tool_allowlist_cannot_be_overridden_by_model(self):
        raw = fixture(3); raw["choices"][0]["message"]["tool_calls"][0]["function"]["name"] = "publish_diagnosis"
        with self.assertRaises(GatewayError) as ctx: await self.call(self.setup_gateway(raw))
        self.assertEqual(ctx.exception.code, "tool_not_allowed")

    async def test_bad_arguments_and_duplicate_tool_ids(self):
        for case in ("bad_json", "wrong_enum", "duplicate", "wrong_finish"):
            raw = fixture(3); call = raw["choices"][0]["message"]["tool_calls"][0]
            if case == "bad_json": call["function"]["arguments"] = "{bad}"
            if case == "wrong_enum": call["function"]["arguments"] = '{"node_id":"not-in-schema"}'
            if case == "duplicate": raw["choices"][0]["message"]["tool_calls"].append(copy.deepcopy(call))
            if case == "wrong_finish": raw["choices"][0]["finish_reason"] = "stop"
            g = self.setup_gateway(raw, policy=EntryPolicy("test", "v1", "primary", mode="tools", allowed_tools=("read_knowledge",)))
            with self.subTest(case=case), self.assertRaises(GatewayError) as ctx: await self.call(g)
            self.assertEqual(ctx.exception.code, "invalid_response")

    async def test_http_errors_are_sanitized_and_not_retried(self):
        for status, code in [(401,"authentication"),(403,"authorization"),(429,"rate_limited"),(503,"provider_error")]:
            async def handler(request): return httpx.Response(status, text="secret-token student-private-text")
            g = self.setup_gateway(handler=handler)
            with self.subTest(status=status), self.assertRaises(GatewayError) as ctx: await self.call(g)
            self.assertEqual(ctx.exception.code, code)
            self.assertNotIn("secret", str(ctx.exception))
            self.assertEqual(len(self.requests), 1)

    async def test_timeout_network_and_cancellation(self):
        for error, expected in [(httpx.ReadTimeout("secret"), "timeout"), (httpx.ConnectError("secret"), "network_error")]:
            async def handler(request): raise error
            with self.subTest(expected=expected), self.assertRaises(GatewayError) as ctx:
                await self.call(self.setup_gateway(handler=handler))
            self.assertEqual(ctx.exception.code, expected)
        async def cancelled(request): raise asyncio.CancelledError()
        with self.assertRaises(asyncio.CancelledError): await self.call(self.setup_gateway(handler=cancelled))

    async def test_whole_request_deadline(self):
        async def slow(request):
            await asyncio.sleep(1)
            return httpx.Response(200, json=fixture(1))
        g = self.setup_gateway(handler=slow, policy=EntryPolicy("test", "v1", "primary", timeout_seconds=0.01))
        with self.assertRaises(GatewayError) as ctx: await self.call(g)
        self.assertEqual(ctx.exception.code, "timeout")

    async def test_invalid_history_and_entry_never_dispatch(self):
        g = self.setup_gateway()
        for messages in [[{"role":"tool","tool_call_id":"unknown","content":"x"}],
                         [{"role":"user","content":"x","tools":["write"]}],
                         [{"role":"assistant","content":"", "tool_calls":fixture(3)["choices"][0]["message"]["tool_calls"]}]]:
            with self.assertRaises(GatewayError) as ctx: await self.call(g, messages)
            self.assertEqual(ctx.exception.code, "invalid_request")
        with self.assertRaises(GatewayError): await g.complete("missing", [{"role":"user","content":"x"}])
        self.assertEqual(self.requests, [])

    async def test_malformed_envelope_unknown_usage_and_reasoning(self):
        for case in ("choices", "usage", "role", "reasoning", "usage_list", "calls_object"):
            raw = fixture(1)
            if case == "choices": raw["choices"] = []
            if case == "usage": raw["usage"]["prompt_tokens"] = -1
            if case == "usage_list": raw["usage"] = []
            if case == "calls_object": raw["choices"][0]["message"]["tool_calls"] = {}
            if case == "role": raw["choices"][0]["message"]["role"] = "tool"
            if case == "reasoning": raw["choices"][0]["message"]["reasoning_content"] = "unsupported mode"
            with self.subTest(case=case), self.assertRaises(GatewayError): await self.call(self.setup_gateway(raw))
        raw = fixture(1); del raw["usage"]
        result = await self.call(self.setup_gateway(raw))
        self.assertEqual(result.usage, {})

    async def test_policy_definitions_fail_early(self):
        base = EntryPolicy("test", "v1", "primary")
        for policy in (replace(base, profile_id="missing"), replace(base, mode="json"),
                       replace(base, max_output_tokens=0), replace(base, mode="tools", allowed_tools=("missing",))):
            with self.subTest(policy=policy), self.assertRaises(ValueError): self.setup_gateway(policy=policy)
        policies = nome_policies("primary")
        self.assertNotIn("publish_diagnosis", policies[0].allowed_tools)
        self.assertIsNotNone(policies[2].output_model)

    async def test_session_projection_ignores_dispatch_and_orders_results(self):
        data = [
            ("user/message", {"content":"x"}),
            ("assistant/message", {"content":"", "tool_calls":[
                {"call_id":"a","name":"read","arguments":{}},
                {"call_id":"b","name":"read","arguments":{}}]}),
            ("tool/call", {"call_id":"a"}), ("tool/call", {"call_id":"b"}),
            ("tool/result", {"call_id":"b","outcome":"success","content":"B"}),
            ("tool/result", {"call_id":"a","outcome":"TOOL_OUTCOME_UNKNOWN","content":"A"}),
        ]
        events = tuple(SessionEvent.build(i, k, v) for i, (k, v) in enumerate(data))
        messages = messages_from_events(events)
        self.assertEqual([m.get("tool_call_id") for m in messages[2:]], ["a", "b"])
        self.assertIn("TOOL_OUTCOME_UNKNOWN", messages[2]["content"])
        with self.assertRaises(ValueError): messages_from_events(events[:3])

    async def test_thinking_disabled_emits_provider_specific_field(self):
        for provider, expected_key, expected_val in (
            ("deepseek", "thinking", {"type": "disabled"}),
            ("qwen", "enable_thinking", False),
        ):
            requests = []
            async def transport(request):
                requests.append(json.loads(request.content))
                return httpx.Response(200, json=fixture(1))
            client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
            self.addAsyncCleanup(client.aclose)
            policy = EntryPolicy("test", "v1", "primary")
            gateway = ModelGateway(
                {provider: SimpleNamespace(chat_url="https://example.invalid/chat/completions")},
                {"primary": ModelProfile(provider, "deepseek-flash", frozenset({"text"}), thinking="disabled")},
                (policy,),
                clients={provider: client},
            )
            await gateway.complete("test", [{"role": "user", "content": "hi"}], request_id="req-thinking")
            self.assertEqual(requests[0][expected_key], expected_val)
        # Default thinking mode omits vendor thinking flags.
        g = self.setup_gateway()
        await self.call(g)
        self.assertNotIn("thinking", self.requests[0])
        self.assertNotIn("enable_thinking", self.requests[0])

    async def test_require_terminal_tool_sets_tool_choice_required(self):
        policy = EntryPolicy("test", "v1", "primary", mode="tools",
                             allowed_tools=("read_knowledge",), require_terminal_tool=True)
        g = self.setup_gateway(fixture(3), policy=policy)
        await self.call(g)
        self.assertEqual(self.requests[0]["tool_choice"], "required")


if __name__ == "__main__": unittest.main()
