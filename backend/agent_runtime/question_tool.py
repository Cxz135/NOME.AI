"""A control tool: the answer is supplied by a typed human reply, never a handler."""
from pydantic import Field
from .contracts import Contract
from .model_gateway import ToolDefinition
from .tool_runtime import Tool


class QuestionInput(Contract):
    question: str = Field(min_length=1, max_length=2000)


class QuestionAnswer(Contract):
    answer: str = Field(min_length=1)


def question_tool():
    return Tool(ToolDefinition('ask_student', 'Ask one clarification question and wait for the student.',
                              QuestionInput), 'v1', QuestionAnswer, lambda scope, args: True,
                interaction='question')
