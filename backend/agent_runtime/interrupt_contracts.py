"""Typed human decisions. Natural-language answers never become approvals."""
from typing import Annotated, Literal
from pydantic import Field, model_validator
from .contracts_base import Contract


class QuestionRequest(Contract):
    kind: Literal['question'] = 'question'
    question: str = Field(min_length=1, max_length=2000)


class ApprovalRequest(Contract):
    kind: Literal['approval'] = 'approval'
    command_id: str = Field(min_length=1)
    fingerprint: str = Field(min_length=1)


class InterruptAsked(Contract):
    turn_id: str
    interrupt_id: str = Field(min_length=1)
    version: int = Field(ge=1)
    call_id: str
    tool_version: str
    scope_hash: str
    policy_hash: str
    created_at: float
    expires_at: float
    remaining_seconds: float = Field(ge=0)
    request: Annotated[QuestionRequest | ApprovalRequest, Field(discriminator='kind')]

    @model_validator(mode='after')
    def validate_window(self):
        if self.version != 1 or self.expires_at <= self.created_at:
            raise ValueError('Invalid waiting version or lifetime')
        return self


class InterruptReply(Contract):
    interrupt_id: str = Field(min_length=1)
    version: int = Field(ge=1)
    reply_id: str = Field(min_length=1)
    action: Literal['answer', 'approve', 'deny', 'cancel', 'expire']
    text: str | None = None

    @model_validator(mode='after')
    def typed_content(self):
        if self.action == 'answer':
            if not isinstance(self.text, str) or not self.text.strip():
                raise ValueError('Answer text required')
        elif self.text is not None:
            raise ValueError('Only answers have text')
        return self


class InterruptDecision(InterruptReply):
    turn_id: str
    decided_at: float


INTERRUPT_PAYLOADS = {'interrupt/asked': InterruptAsked, 'interrupt/decided': InterruptDecision}
