"""Trusted actor + node allowlist -> fresh M9 read model. No writes or fallback."""
from learner_state.contracts import LearnerState
from .knowledge_tool import NodeInput
from .model_gateway import ToolDefinition
from .tool_runtime import Tool


def learner_state_tool(store):
    async def execute(args, scope):
        state = await store.read(scope.identity.actor_id,args.node_id)
        return state.model_dump()

    return Tool(ToolDefinition('read_learner_state',
        'Read evidence-backed observations and next teaching action for an authorized node.',NodeInput),
        'v1',LearnerState,lambda scope,args:args.node_id in scope.resources,
        execute=execute,parallel_safe=True,
        present_ui=lambda value:{'kind':'learner_state','state':value})
