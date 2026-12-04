"""Teaching tone style directives shared across Tutor Chat and Question QA."""
from __future__ import annotations

from typing import Literal

TonePreset = Literal['pragmatic', 'default', 'warm']

_TONE_DIRECTIVES: dict[TonePreset, str] = {
    'pragmatic': '语气风格：务实直接——聚焦物理概念与关键推导，表达精炼克制，少寒暄客套。',
    'default': '',
    'warm': '语气风格：热情鼓励——语气温和积极、富有感染力，多肯定学生的思考尝试，减轻畏难感，同时保持物理表述准确。',
}


def tone_instruction(tone: str | None) -> str:
    """Return a concise Chinese style directive for non-default tone presets."""
    if tone in _TONE_DIRECTIVES:
        return _TONE_DIRECTIVES[tone]  # type: ignore[index]
    return ''
