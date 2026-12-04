"""Read-only adapter for the existing graph; no new curriculum authority."""
from pydantic import Field
from .contracts import Contract
from .model_gateway import ToolDefinition
from .tool_runtime import Tool, ToolFailure
from tool.knowledge_graph import KnowledgeGraph


class NodeInput(Contract):
    node_id: str = Field(min_length=1)


class NodeOutput(Contract):
    id: str
    name: str
    type: str
    definition: str | None = None
    expression: str | None = None


def knowledge_tool(graph: KnowledgeGraph) -> Tool:
    async def execute(args, scope):
        node = graph.get_node(args.node_id)
        if node is None:
            raise ToolFailure()
        return dict(node)

    return Tool(ToolDefinition("read_knowledge", "Read an authorized curriculum node.", NodeInput),
        "v1", NodeOutput, lambda scope, args: args.node_id in scope.resources,
        execute=execute, parallel_safe=True,
        present_ui=lambda value: {"kind": "knowledge_node", "node": value})
