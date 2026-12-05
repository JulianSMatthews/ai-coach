"""Pure, auditable estimates for recorded AI usage; never call a provider here.

Standard USD list prices checked against the linked official model pages on
2026-12-05. They are a dated fallback, not invoice reconciliation. Configured
GBP model rates take precedence. The default USD/GBP conversion is explicitly
an estimate and can be replaced with USAGE_USD_TO_GBP or USD_TO_GBP.
"""
from __future__ import annotations

import json
import math
import os
import re
from typing import Any

PRICE_CHECKED_AT = "2026-12-05"
OPENAI_MODEL_PRICES_USD = {
    "gpt-5.1": {"input": 1.25, "cached": 0.125, "output": 10.0},
    "gpt-5-mini": {"input": 0.25, "cached": 0.025, "output": 2.0},
    "gpt-5.2": {"input": 1.75, "cached": 0.175, "output": 14.0},
    "gpt-5.2-pro": {"input": 21.0, "output": 168.0},
    "gpt-4.1-mini": {"input": 0.40, "cached": 0.10, "output": 1.60},
    "gpt-4o-mini": {"input": 0.15, "cached": 0.075, "output": 0.60},
    "gpt-4o-mini-tts": {"input": 0.60, "audio_output": 12.0},
}
PRICE_SOURCES = {
    model: f"https://developers.openai.com/api/docs/models/{model}"
    for model in OPENAI_MODEL_PRICES_USD
}
AZURE_PRICE_SOURCE = "https://prices.azure.com/api/retail/prices?$filter=armRegionName%20eq%20%27uksouth%27%20and%20productName%20eq%20%27Azure%20Speech%27%20and%20skuName%20eq%20%27S1%27"
# Public PAYG consumption meters returned by Microsoft's API on PRICE_CHECKED_AT.
# Reference estimates: agreements, tier, region and free allowances can differ.
AZURE_UKSOUTH_STT_USD_PER_HOUR = 1.0
AZURE_UKSOUTH_NEURAL_TTS_USD_PER_1M_CHARS = 15.0
OPENAI_LEGACY_VOICES = {
    "alloy", "ash", "ballad", "cedar", "coral", "echo", "fable", "marin",
    "nova", "onyx", "sage", "shimmer", "verse",
}


def number(value: Any, *, positive: bool = False) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(result) or result < 0 or (positive and result == 0):
        return None
    return result


def metadata(value: Any) -> dict:
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else {}
        except (ValueError, TypeError):
            pass
    return {}


def model_key(value: Any) -> str:
    key = str(value or "").strip().lower()
    key = re.sub(r"-\d{4}-\d{2}-\d{2}$", "", key)
    if key.endswith("-chat-latest") and key[:-12] in OPENAI_MODEL_PRICES_USD:
        key = key[:-12]
    return key


def usd_to_gbp() -> tuple[float, str]:
    for name in ("USAGE_USD_TO_GBP", "USD_TO_GBP"):
        rate = number(os.getenv(name), positive=True)
        if rate is not None:
            return rate, "fx_env"
    return 0.8, "fx_estimate_0.80"


def text_rates(model: str | None, settings: dict | None = None, *, allow_official: bool = True) -> dict:
    """GBP per million tokens, preserving arbitrary explicit model prices."""
    settings = settings or {}
    key = model_key(model)
    configured = settings.get("llm_model_rates") or metadata(settings.get("meta")).get("llm_model_rates") or {}
    match = next((rates for name, rates in configured.items()
                  if model_key(name) == key and isinstance(rates, dict)), {}) if isinstance(configured, dict) else {}
    fx, fx_source = usd_to_gbp()
    verified = OPENAI_MODEL_PRICES_USD.get(key, {}) if allow_official else {}
    rates: dict[str, Any] = {"model": key, "source": "unpriced", "sources": {}}
    sources = set()
    for direction, aliases, generic in (
        ("input", ("input", "rate_in", "in"), "INPUT"),
        ("output", ("output", "rate_out", "out"), "OUTPUT"),
        ("cached", ("cached", "input_cached", "cached_input"), "CACHED_INPUT"),
    ):
        rate = next((number(match.get(alias), positive=True) for alias in aliases
                     if number(match.get(alias), positive=True) is not None), None)
        source = "model_db"
        if rate is None:
            rate = number(settings.get(f"llm_gbp_per_1m_{generic.lower()}_tokens"), positive=True)
            source = "generic_db_estimate"
        if rate is None:
            rate = number(os.getenv(f"USAGE_LLM_GBP_PER_1M_{generic}_TOKENS"), positive=True)
            source = "generic_env_estimate"
        if rate is None and number(verified.get(direction), positive=True) is not None:
            rate = verified[direction] * fx
            source = f"official_fallback_{PRICE_CHECKED_AT}+{fx_source}"
        rates[direction] = rate
        if rate is not None:
            sources.add(source)
            rates["sources"][direction] = source
    if sources:
        rates["source"] = "+".join(sorted(sources))
    return rates


def _value(row: Any, key: str, default=None):
    return row.get(key, default) if isinstance(row, dict) else getattr(row, key, default)


def price_event(row: Any, settings: dict | None = None) -> tuple[float | None, str, bool, list[str]]:
    """Price one event. Stored GBP costs win; cached tokens are a subset of input."""
    settings = settings or {}
    meta = metadata(_value(row, "meta"))
    units = number(_value(row, "units"))
    product = str(_value(row, "product", "") or "").lower()
    provider = str(_value(row, "provider", "") or "").lower()
    model = model_key(_value(row, "model"))
    unit = str(_value(row, "unit_type", "") or "")
    estimated_usage = meta.get("usage_source") != "provider"
    stored = number(_value(row, "cost_estimate"))
    if (product == "avatar" and stored == 0 and (units or 0) > 0
            and meta.get("rate_source") in {None, "default", "unknown", "unpriced"}
            and not meta.get("free_usage") and meta.get("cost_source") != "provider"):
        # Older avatar writers stored zero when no rate was configured. That is
        # missing pricing, not evidence of a genuinely free provider request.
        stored = None
    if stored is not None and str(_value(row, "currency", "GBP") or "GBP").upper() == "GBP":
        return stored, str(meta.get("rate_source") or "stored_gbp"), estimated_usage or bool(meta.get("pricing_estimated")), list(meta.get("pricing_warnings") or [])
    if units is None:
        return None, "unpriced", True, ["invalid_usage_units"]
    if units == 0:
        return 0.0, "zero_usage", estimated_usage, []
    warnings: list[str] = []
    fx, fx_source = usd_to_gbp()
    if product == "llm" and unit in {"tokens_in", "tokens_out"}:
        # GBP model settings apply to explicitly configured providers too. Public
        # OpenAI fallback prices must never be applied to another provider.
        pricing_settings = settings
        rates = text_rates(model, pricing_settings, allow_official=provider == "openai")
        direction = "input" if unit == "tokens_in" else "output"
        rate = rates[direction]
        if rate is None:
            return None, "unpriced", estimated_usage, [f"missing_price:{provider}:{product}:{model}:{unit}"]
        cached = min(units, number(meta.get("cached_input_tokens")) or 0.0) if unit == "tokens_in" else 0.0
        if meta.get("input_tokens_exclude_cached"):
            cached = 0.0
        cached_rate = rates["cached"]
        used_sources = {rates["sources"].get(direction, "unpriced")}
        if cached and cached_rate is not None:
            used_sources.add(rates["sources"].get("cached", "unpriced"))
        source = "+".join(sorted(used_sources))
        if "generic" in source:
            warnings.append(f"generic_model_rate_used:{provider}:{model}")
        if cached and cached_rate is None:
            cached_rate = rate
            warnings.append(f"cached_input_rate_unknown:{provider}:{model}")
        cost = ((units - cached) * rate + cached * (cached_rate or rate)) / 1_000_000.0
        return cost, source, estimated_usage, warnings
    if product == "tts":
        resolved_model = "gpt-4o-mini-tts" if model in OPENAI_LEGACY_VOICES else model
        if provider == "openai" and resolved_model == "gpt-4o-mini-tts" and unit in {"tokens_in", "text_tokens_in", "tokens_out", "audio_tokens_out"}:
            direction = "input" if unit in {"tokens_in", "text_tokens_in"} else "audio_output"
            rate = OPENAI_MODEL_PRICES_USD[resolved_model][direction]
            return units / 1_000_000.0 * rate * fx, f"official_fallback_{PRICE_CHECKED_AT}+{fx_source}", estimated_usage, []
        if unit in {"tts_chars", "characters"}:
            # Character counts cannot reconstruct audio token billing. Keep the
            # previous application's £12 heuristic visible as an estimate only.
            by_provider = metadata(settings.get("meta")).get("tts_provider_rates") or {}
            rate = number(by_provider.get(provider), positive=True) if isinstance(by_provider, dict) else None
            source = "provider_db_estimate"
            if rate is None:
                rate = number(settings.get("tts_gbp_per_1m_chars"), positive=True)
                source = "generic_db_estimate"
            if rate is None:
                rate = number(os.getenv(f"USAGE_{provider.upper()}_TTS_GBP_PER_1M_CHARS"), positive=True)
                source = "provider_env_estimate"
            if rate is None:
                rate = number(os.getenv("USAGE_TTS_GBP_PER_1M_CHARS") or os.getenv("USAGE_TTS_COST_PER_1M_CHARS"), positive=True)
                source = "generic_env_estimate"
            if rate is None and provider == "openai" and resolved_model == "gpt-4o-mini-tts":
                rate, source = 12.0, "legacy_character_estimate_2026-12-05"
            if rate is None and provider == "azure" and model.endswith("neural") and "hd" not in model and ":" not in model:
                rate = AZURE_UKSOUTH_NEURAL_TTS_USD_PER_1M_CHARS * fx
                source = f"azure_uksouth_reference_{PRICE_CHECKED_AT}+{fx_source}"
                warnings.append("azure_uksouth_payg_reference_verify_region_tier_and_allowances")
            if rate is not None:
                warnings.append("speech_character_cost_is_estimated")
                if source.startswith("generic"):
                    warnings.append("shared_tts_rate_may_differ_by_provider")
                return units / 1_000_000.0 * rate, source, True, warnings
    if product == "stt" and provider == "azure" and unit in {"audio_seconds", "stt_seconds", "seconds"}:
        rate = number(settings.get("stt_gbp_per_hour"), positive=True) or number(metadata(settings.get("meta")).get("stt_gbp_per_hour"), positive=True)
        source = "db_estimate"
        if rate is None:
            rate = number(os.getenv("USAGE_AZURE_STT_GBP_PER_HOUR"), positive=True)
            source = "env_estimate"
        if rate is None and model in {"speech-to-text", "speech_to_text", "standard", "azure-speech"}:
            rate = AZURE_UKSOUTH_STT_USD_PER_HOUR * fx
            source = f"azure_uksouth_reference_{PRICE_CHECKED_AT}+{fx_source}"
            warnings.append("azure_uksouth_payg_reference_verify_region_tier_and_allowances")
        if rate is not None:
            return units / 3600.0 * rate, source, estimated_usage, warnings
    if product == "avatar" and unit == "avatar_seconds":
        rate = number(settings.get("avatar_gbp_per_minute"), positive=True)
        if rate is not None:
            return units / 60.0 * rate, "db_estimate", estimated_usage, []
    return None, "unpriced", estimated_usage, [f"missing_price:{provider}:{product}:{model}:{unit}"]


def summarize_events(events: list[Any], settings: dict | None = None) -> dict:
    """Build a known-cost subtotal; missing prices stay explicit, never £0."""
    groups: dict[tuple, dict] = {}
    days: dict[str, dict] = {}
    warnings = set()

    def bucket():
        return {"events": 0, "_requests": set(), "_cost": 0.0, "_priced": 0,
                "unpriced_events": 0, "estimated_events": 0, "_sources": set()}

    totals = bucket()
    for index, event in enumerate(events):
        meta = metadata(_value(event, "meta"))
        provider = str(_value(event, "provider", "") or "unknown")
        product = str(_value(event, "product", "") or "unknown")
        model = _value(event, "model") or "unknown"
        feature = str(meta.get("feature") or meta.get("touchpoint") or _value(event, "tag") or "unattributed")
        key = provider, product, model, feature
        group = groups.setdefault(key, {**dict(zip(("provider", "product", "model", "feature"), key)), "units_by_type": {}, **bucket()})
        created = _value(event, "created_at")
        day = created.date().isoformat() if hasattr(created, "date") else str(created or "unknown")[:10]
        daily = days.setdefault(day, {"date": day, **bucket()})
        request_id = _value(event, "request_id")
        request = (provider, product, str(request_id)) if request_id else ("event", _value(event, "id", index), index)
        if not request_id:
            warnings.add("legacy_events_without_request_ids_counted_individually")
        cost, source, estimated, issues = price_event(event, settings)
        estimated = estimated or any(marker in source for marker in ("estimate", "fallback", "reference", "generic"))
        warnings.update(issues)
        if "fx_estimate" in source:
            warnings.add("gbp_conversion_uses_estimated_usd_exchange_rate")
        if "official_fallback" in source:
            warnings.add(f"fallback_list_prices_checked_{PRICE_CHECKED_AT}")
        for target in (totals, group, daily):
            target["events"] += 1
            target["_requests"].add(request)
            target["estimated_events"] += int(estimated)
            target["_sources"].add(source)
            if cost is None:
                target["unpriced_events"] += 1
            else:
                target["_priced"] += 1
                target["_cost"] += cost
        unit = str(_value(event, "unit_type", "") or "unknown")
        group["units_by_type"][unit] = group["units_by_type"].get(unit, 0.0) + (number(_value(event, "units")) or 0.0)

    def finish(target: dict):
        target["requests"] = len(target.pop("_requests"))
        count = target.pop("_priced")
        value = target.pop("_cost")
        target["cost_est_gbp"] = round(value, 8) if count or not target["events"] else None
        target["rate_source"] = ", ".join(sorted(target.pop("_sources"))) or "none"
        return target

    if totals["unpriced_events"]:
        warnings.add("cost_total_excludes_unpriced_events")
    return {"currency": "GBP", "totals": finish(totals),
            "by_model": [finish(group) for _, group in sorted(groups.items())],
            "daily": [finish(day) for _, day in sorted(days.items())],
            "warnings": sorted(warnings)}
