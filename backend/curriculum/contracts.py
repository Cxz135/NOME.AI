from typing import Literal
from pydantic import Field, model_serializer, model_validator
from learning_evidence.contracts import Wire, Id, Hash
from agent_runtime.content_contracts import ContentRelease


class Source(Wire):
    id: Id
    revision: Id
    text: str = Field(min_length=1,max_length=6000)
    text_hash: Hash
    kind: Literal['authored_fact_note','teaching_design']
    author: str = Field(min_length=1)
    locator: str = Field(min_length=1)
    verification_urls: list[str]


class Node(Wire):
    id: Id
    name: str = Field(min_length=1)
    type: str = Field(min_length=1)
    definition: str = Field(min_length=1)
    source_ids: list[Id] = Field(min_length=1)
    expression: str | None = None
    zh_name: str | None = None
    conditions: str | None = None

    @model_serializer(mode='wrap')
    def _serialize_optional(self, handler):
        data = handler(self)
        if data.get('zh_name') is None:
            data.pop('zh_name', None)
        if data.get('conditions') is None:
            data.pop('conditions', None)
        return data


class Relation(Wire):
    id: Id
    source: Id
    target: Id
    type: str = Field(min_length=1)
    basis: Literal['teaching_design','source_statement']
    source_ids: list[Id] = Field(min_length=1)
    note: str | None = None

    @model_serializer(mode='wrap')
    def _serialize_optional(self, handler):
        data = handler(self)
        if data.get('note') is None:
            data.pop('note', None)
        return data


class Review(Wire):
    kind: Literal['source','node','relation']
    item_id: Id
    item_hash: Hash
    decision: Literal['approved','rejected']
    reviewer: str = Field(min_length=1)
    reviewer_kind: Literal['assistant_technical_review','human_content_review']
    rationale: str = Field(min_length=1)


class Bundle(Wire):
    package_id: Id
    release_version: Id
    channel: Literal['demo']
    ontology_hash: Hash
    scope_note: str = Field(min_length=1)
    sources: list[Source] = Field(min_length=1,max_length=500)
    nodes: list[Node] = Field(min_length=1,max_length=1000)
    relations: list[Relation] = Field(max_length=5000)
    reviews: list[Review]


class GraphSnapshot(Wire):
    release: ContentRelease
    nodes: list[Node]
    relations: list[Relation]
    sources: list[Source]


MAX_PREREQUISITE_PATHS = 32


class PrerequisitePath(Wire):
    node_ids: list[Id] = Field(min_length=2, max_length=3)
    edge_ids: list[Id] = Field(min_length=1, max_length=2)

    @model_validator(mode='after')
    def validate_path(self):
        if len(self.node_ids) != len(self.edge_ids) + 1 or len(set(self.node_ids)) != len(self.node_ids):
            raise ValueError('A prerequisite path must contain distinct, consecutive nodes')
        return self


class PrerequisitePaths(Wire):
    release: ContentRelease
    backend: Literal['json', 'neo4j']
    degraded: bool
    paths: list[PrerequisitePath] = Field(max_length=MAX_PREREQUISITE_PATHS)
    nodes: list[Node]
    relations: list[Relation]
    sources: list[Source]


class RetrievalTrace(Wire):
    request_id: str
    query_hash: Hash
    query_rule: str
    index_id: Hash
    policy_hash: Hash
    policy_version: str
    requested_method: Literal['lexical','dense','hybrid','hybrid_graph']
    cache_hit: bool
    latency_ms: float
    primary_nodes: list[str]
    expanded_nodes: list[str]


class EvidenceResult(Wire):
    release: ContentRelease
    status: Literal['ok','insufficient_evidence','unavailable']
    backend: Literal['json','neo4j','unavailable']
    degraded: bool
    reason: str
    nodes: list[Node]
    relations: list[Relation]
    sources: list[Source]
    truncated: bool = False
    retrieval_method: Literal['exact','lexical','graph','dense','hybrid','hybrid_graph']
    retrieval_trace: RetrievalTrace | None = None
