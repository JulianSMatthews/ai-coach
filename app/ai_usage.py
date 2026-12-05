"""Meter successful AI responses without storing prompts or response content."""
from __future__ import annotations

import logging
import math
import os
from collections.abc import Mapping
from typing import Any
from uuid import uuid4

from .usage import estimate_tokens, log_usage_event

_logger = logging.getLogger(__name__)


def _mapping(value: Any) -> dict:
    if isinstance(value, Mapping):
        return dict(value)
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        result = dump()
        if isinstance(result, dict):
            return result
    return {}


def _count(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value < 0:
        return None
    return int(value)


def _content_text(response: Any) -> str:
    content = getattr(response, "content", None)
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(block.get("text", "") for block in content
                        if isinstance(block, dict) and isinstance(block.get("text"), str))
    choices = getattr(response, "choices", None)
    if isinstance(choices, list) and choices:
        text = getattr(getattr(choices[0], "message", None), "content", None)
        if isinstance(text, str):
            return text
    return ""


def record_llm_response(
    response: Any,
    *,
    user_id: int | None = None,
    model: str | None = None,
    touchpoint: str = "unknown",
    prompt_text: str = "",
    response_text: str | None = None,
    duration_ms: int | None = None,
    request_id: str | None = None,
    tag: str | None = None,
    session: Any = None,
    commit: bool = True,
) -> str:
    """Record one successful request using provider counts where available.

    Output totals already include reasoning tokens; the separate detail is for
    inspection only. Provider-side retries and failed responses without usage
    metadata require invoice reconciliation and are not fabricated here.
    """
    provider_id = getattr(response, "id", None)
    identifier = request_id or (provider_id if isinstance(provider_id, str) and provider_id else None) or f"llm-{uuid4()}"
    identifier = str(identifier)[:120]
    try:
        metadata = _mapping(getattr(response, "response_metadata", None))
        usage = _mapping(getattr(response, "usage_metadata", None))
        raw_usage = _mapping(metadata.get("token_usage")) or _mapping(getattr(response, "usage", None))
        input_tokens = _count(usage.get("input_tokens"))
        output_tokens = _count(usage.get("output_tokens"))
        if input_tokens is None:
            input_tokens = _count(raw_usage.get("prompt_tokens", raw_usage.get("input_tokens")))
        if output_tokens is None:
            output_tokens = _count(raw_usage.get("completion_tokens", raw_usage.get("output_tokens")))
        input_source = "provider" if input_tokens is not None else "estimate"
        output_source = "provider" if output_tokens is not None else "estimate"
        if input_tokens is None:
            input_tokens = estimate_tokens(prompt_text if isinstance(prompt_text, str) else "")
        if output_tokens is None:
            full_response_text = _content_text(response)
            output_tokens = estimate_tokens(full_response_text or (response_text if isinstance(response_text, str) else ""))
        input_details = _mapping(usage.get("input_token_details"))
        output_details = _mapping(usage.get("output_token_details"))
        cached = _count(input_details.get("cache_read"))
        if cached is None:
            cached = _count(_mapping(raw_usage.get("prompt_tokens_details", raw_usage.get("input_tokens_details"))).get("cached_tokens"))
        reasoning = _count(output_details.get("reasoning"))
        if reasoning is None:
            reasoning = _count(_mapping(raw_usage.get("completion_tokens_details", raw_usage.get("output_tokens_details"))).get("reasoning_tokens"))
        reported_model = metadata.get("model_name") or getattr(response, "model", None)
        resolved_model = reported_model if isinstance(reported_model, str) and reported_model else model
        provider = (os.getenv("LLM_PROVIDER") or "openai").strip() or "openai"
        feature = str(touchpoint or "unknown")[:120]
        for unit_type, units, source, detail in (
            ("tokens_in", input_tokens, input_source, {"cached_input_tokens": min(cached or 0, input_tokens)}),
            ("tokens_out", output_tokens, output_source, {"reasoning_output_tokens": min(reasoning or 0, output_tokens)}),
        ):
            log_usage_event(
                user_id=user_id, provider=provider, product="llm", model=resolved_model,
                units=float(units), unit_type=unit_type, cost_estimate=None,
                request_id=identifier, duration_ms=duration_ms, tag=tag or feature[:64],
                meta={"touchpoint": feature, "usage_source": source, **detail},
                session=session, commit=commit,
            )
    except Exception as error:
        # Usage failures must not leak prompts, provider errors, or credentials.
        _logger.warning("AI usage recording failed: error_type=%s", type(error).__name__)
    return identifier
