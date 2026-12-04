from typing import Literal
from pydantic import Field
from .contracts_base import Contract
from .knowledge_tool import NodeInput
from .model_gateway import ToolDefinition
from .tool_runtime import Tool, ToolFailure
from curriculum.contracts import EvidenceResult
from curriculum.validation import ContentError, RepositoryUnavailable


class SearchInput(Contract):
    query:str=Field(min_length=1,max_length=500)
    limit:int=Field(default=5,ge=1,le=12)


class ExpandInput(NodeInput):
    relation_types:list[str]=Field(min_length=1,max_length=8)
    direction:Literal['in','out','both']='both'
    hops:int=Field(default=1,ge=1,le=2)


def curriculum_tools(retrieval):
    def make(name,description,schema,operation):
        async def execute(args,scope):
            try:return (await operation(args,scope)).model_dump()
            except RepositoryUnavailable:
                return EvidenceResult(release=scope.content_release,status='unavailable',backend='unavailable',
                    degraded=False,reason='repository_unavailable',nodes=[],relations=[],sources=[],
                    retrieval_method={'read_curriculum':'exact','search_curriculum':'lexical','expand_curriculum':'graph'}[name]).model_dump()
            except ContentError as exc:raise ToolFailure() from exc
        return Tool(ToolDefinition(name,description,schema),'v1',EvidenceResult,
            lambda scope,args:scope.content_release is not None and
                (not hasattr(args,'node_id') or args.node_id in scope.resources),
            execute=execute,parallel_safe=True,present_ui=lambda value:{'kind':'curriculum_evidence','evidence':value})
    return (
        make('read_curriculum','Read an authorized node and its reviewed demo evidence.',NodeInput,
             lambda args,scope:retrieval.read(scope,args.node_id)),
        make('search_curriculum','Search evidence with the host-selected policy, release and node scope.',SearchInput,
             lambda args,scope:retrieval.search(scope,args.query,args.limit)),
        make('expand_curriculum','Traverse explicit relation types; neighbors are not learner weaknesses.',ExpandInput,
             lambda args,scope:retrieval.expand(scope,args.node_id,args.relation_types,direction=args.direction,hops=args.hops)))
