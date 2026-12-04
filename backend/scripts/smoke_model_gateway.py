"""Four bounded, explicit DeepSeek calls using a repository question.

Run from backend: .venv/bin/python -m scripts.smoke_model_gateway
Stores public-question responses only, never headers, credentials or reasoning.
"""
import asyncio
import hashlib
import json
from pathlib import Path
from typing import Literal

import httpx
from pydantic import BaseModel, ConfigDict

from agent_runtime.model_gateway import EntryPolicy, ModelGateway, ModelProfile, ToolDefinition, GatewayError
from app.config import AppConfig
from tool.knowledge_graph import KnowledgeGraph

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "backend/tests/runtime/fixtures/model_gateway"


class Direction(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    direction: Literal["left", "right", "up", "none"]


class NodeInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    node_id: Literal["determine-electric-force-direction"]


async def main():
    config = AppConfig()
    cfg = config.providers["deepseek"]
    bank = json.loads((ROOT / "Student-Backend/prisma/question-bank-electric-fields-foundation.v1.json").read_text())
    question = next(q for s in bank["exerciseSets"] for q in s["questions"] if q["id"] == "drill-ef-direction-02")
    captures = []

    async def capture(response):
        await response.aread()
        if response.status_code == 200:
            raw = response.json()
            for choice in raw.get("choices", []):
                choice.get("message", {}).pop("reasoning_content", None)
            captures.append(raw)

    policies = (
        EntryPolicy("smoke_text", "v1", "primary", max_output_tokens=160),
        EntryPolicy("smoke_json", "v1", "primary", mode="json", output_model=Direction, max_output_tokens=100),
        EntryPolicy("smoke_tools", "v1", "primary", mode="tools", allowed_tools=("read_knowledge",), max_output_tokens=220),
    )
    report = {"question_id": question["id"], "configured_model": cfg.default_model, "results": []}
    async with httpx.AsyncClient(headers={"Authorization": f"Bearer {cfg.api_key}"},
                                 event_hooks={"response": [capture]}, follow_redirects=False) as client:
        gateway = ModelGateway({"deepseek": cfg},
            {"primary": ModelProfile("deepseek", cfg.default_model, frozenset({"text", "json", "tools"}))},
            policies, (ToolDefinition("read_knowledge", "Read the given curriculum node before explaining.", NodeInput),),
            clients={"deepseek": client})

        async def call(entry, messages):
            result = await gateway.complete(entry, messages)
            report["results"].append({"entry": entry, "model": result.model, "finish_reason": result.finish_reason,
                "usage": result.usage, "latency_ms": round(result.latency_ms, 1), "schema_hash": result.schema_hash})
            return result

        try:
            msg = [{"role": "user", "content": question["content"] + " Explain briefly."}]
            await call("smoke_text", msg)
            result = await call("smoke_json", msg)
            assert result.structured == {"direction": "left"}
            msg = [{"role": "user", "content": question["content"] +
                    " First call read_knowledge for determine-electric-force-direction; do not answer from memory."}]
            result = await call("smoke_tools", msg)
            assert len(result.tool_calls) == 1, "Expected one read-only call"
            call_data = result.tool_calls[0]
            node = KnowledgeGraph(ROOT / "backend/data/as_physics_graph.json").get_node(call_data["arguments"]["node_id"])
            assert node is not None
            msg += [result.assistant_message(), {"role": "tool", "tool_call_id": call_data["call_id"],
                    "content": json.dumps(node, ensure_ascii=False)}]
            final = await call("smoke_tools", msg)
            assert final.finish_reason == "stop" and final.content.strip()
            report["status"] = "passed"
        except GatewayError as exc:
            report.update(status="failed", error_code=exc.code, metadata=exc.metadata)
        except AssertionError as exc:
            report.update(status="failed", error_code=str(exc))
    FIXTURES.mkdir(parents=True, exist_ok=True)
    for i, raw in enumerate(captures, 1):
        (FIXTURES / f"deepseek-live-{i}.json").write_text(json.dumps(raw, ensure_ascii=False, indent=2) + "\n")
    (FIXTURES / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
