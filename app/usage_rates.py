from __future__ import annotations

from datetime import datetime, timezone
import html
import os
import re
from typing import Any

import requests
from .ai_pricing import OPENAI_MODEL_PRICES_USD, PRICE_CHECKED_AT, model_key, usd_to_gbp

DEFAULT_OPENAI_PRICING: dict[str, dict[str, float | None]] = {
    model: {direction: rates.get(direction) for direction in ("input", "cached", "output")}
    for model, rates in OPENAI_MODEL_PRICES_USD.items() if "output" in rates
}
DEFAULT_OPENAI_PRICING["gpt-5.1-chat-latest"] = dict(DEFAULT_OPENAI_PRICING["gpt-5.1"])

DEFAULT_OPENAI_FALLBACK_MODEL = "gpt-5.1"

DEFAULT_OPENAI_ALIASES = {
    "gpt-5.2 pro": "gpt-5.2-pro",
    "gpt-5.2-chat-latest": "gpt-5.2",
    "gpt-5.1-chat-latest": "gpt-5.1",
    "gpt-5 mini": "gpt-5-mini",
}


def _pricing_debug() -> bool:
    return os.getenv("PRICE_FETCH_DEBUG", "0") == "1"


def _usd_to_gbp() -> tuple[float, str]:
    return usd_to_gbp()


def _convert_usd_to_gbp(value_usd: float) -> float:
    fx, _ = _usd_to_gbp()
    return value_usd * fx


def _fetch_text(url: str, headers: dict | None = None, auth: tuple[str, str] | None = None) -> str | None:
    try:
        resp = requests.get(url, headers=headers, auth=auth, timeout=20)
        if not resp.ok:
            return None
        return resp.text or ""
    except Exception:
        return None


def _strip_html(text: str) -> str:
    raw = html.unescape(text or "")
    raw = raw.replace("\xa0", " ")
    # Normalize common Unicode punctuation to improve regex matching.
    for ch in ("\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2212"):
        raw = raw.replace(ch, "-")
    raw = raw.replace("\u2019", "'").replace("\u2018", "'")
    for ch in ("\u200b", "\u200c", "\u200d", "\ufeff"):
        raw = raw.replace(ch, "")
    return re.sub(r"<[^>]+>", "\n", raw)


def _normalize_openai_model_name(model: str) -> str:
    key = (model or "").strip().lower()
    key = re.sub(r"\s+", "-", key)
    return DEFAULT_OPENAI_ALIASES.get(key, key)


def _default_openai_pricing(model: str | None) -> dict[str, float | None] | None:
    if not model:
        return None
    return DEFAULT_OPENAI_PRICING.get(model)


def _fallback_openai_model(model: str | None) -> str | None:
    model = model_key(model)
    if model and model in DEFAULT_OPENAI_PRICING:
        return model
    # An unknown model must not inherit an unrelated cheaper model's price.
    if not model and DEFAULT_OPENAI_FALLBACK_MODEL in DEFAULT_OPENAI_PRICING:
        return DEFAULT_OPENAI_FALLBACK_MODEL
    return None


def fetch_openai_pricing(model_name: str | None = None) -> dict[str, Any]:
    """
    Best-effort fetch for OpenAI pricing from the public pricing page.
    Returns input/output USD per 1M tokens if found.
    """
    url = "https://developers.openai.com/api/docs/pricing"
    debug = _pricing_debug()
    model = _normalize_openai_model_name(model_name or "")
    raw = _fetch_text(url)
    if not raw:
        if debug:
            print("[openai-pricing] fetch failed")
        fallback_model = _fallback_openai_model(model)
        fallback = _default_openai_pricing(fallback_model) if fallback_model else None
        if fallback and fallback_model:
            if debug:
                print(f"[openai-pricing] using default table for {fallback_model}")
            return {
                "ok": True,
                "model": model or None,
                "fallback_model": fallback_model if model and model != fallback_model else None,
                "input_per_1m_usd": fallback["input"],
                "output_per_1m_usd": fallback["output"],
                "cached_per_1m_usd": fallback["cached"],
                "source": f"official_fallback_{PRICE_CHECKED_AT}",
                "price_checked_at": PRICE_CHECKED_AT,
            }
        if not model:
            return {"ok": True, "prices": DEFAULT_OPENAI_PRICING, "model": None, "source": f"official_fallback_{PRICE_CHECKED_AT}"}
        return {"ok": False, "error": "openai_pricing_fetch_failed"}
    text = _strip_html(raw)
    # Parse table rows like: gpt-4o-mini  | $0.15  | $0.075  | $0.60
    row_re = re.compile(r"^(gpt-[\w\.-]+)\s*\|\s*\$([0-9.]+)\s*\|\s*\$([0-9.]+)\s*\|\s*\$([0-9.]+)", re.M)
    rows = row_re.findall(text)
    if debug:
        print(f"[openai-pricing] rows={len(rows)}")
        for name, inp, cached, out in rows[:5]:
            print(f"[openai-pricing] sample {name} in={inp} cached={cached} out={out}")
        if not rows:
            sample_lines = [line for line in text.splitlines() if "gpt-" in line][:5]
            for line in sample_lines:
                print(f"[openai-pricing] line {line}")
    price_map = {name: {"input": float(inp), "cached": float(cached), "output": float(out)} for name, inp, cached, out in rows}
    if debug and model:
        print(f"[openai-pricing] requested={model}")
    match = price_map.get(model) if model else None
    if not match and model:
        # Try to fallback to base name (drop version suffixes)
        base = re.sub(r"-\d{4}-\d{2}-\d{2}$", "", model)
        if debug and base != model:
            print(f"[openai-pricing] fallback_base={base}")
        match = price_map.get(base)
    if not match and model:
        candidate_model = base if "base" in locals() else model
        fallback_model = _fallback_openai_model(candidate_model)
        fallback = _default_openai_pricing(fallback_model) if fallback_model else None
        if fallback and fallback_model:
            if debug:
                print(f"[openai-pricing] using default table for {fallback_model}")
            return {
                "ok": True,
                "model": model,
                "fallback_model": fallback_model if model != fallback_model else None,
                "input_per_1m_usd": fallback["input"],
                "output_per_1m_usd": fallback["output"],
                "cached_per_1m_usd": fallback["cached"],
                "source": f"official_fallback_{PRICE_CHECKED_AT}",
                "price_checked_at": PRICE_CHECKED_AT,
            }
    if not match and not model:
        return {
            "ok": True,
            "prices": price_map or DEFAULT_OPENAI_PRICING,
            "model": None,
            "source": url if price_map else f"official_fallback_{PRICE_CHECKED_AT}",
        }
    if not match:
        return {"ok": False, "error": "model_not_found", "model": model, "prices": price_map}
    return {
        "ok": True,
        "model": model or None,
        "input_per_1m_usd": match["input"],
        "output_per_1m_usd": match["output"],
        "cached_per_1m_usd": match["cached"],
        "source": url,
    }


def fetch_openai_tts_rate() -> dict[str, Any]:
    """
    Best-effort fetch for OpenAI TTS estimated $/minute from pricing page.
    """
    url = "https://platform.openai.com/pricing"
    debug = _pricing_debug()
    raw = _fetch_text(url)
    if not raw:
        if debug:
            print("[openai-tts] fetch failed")
        return {"ok": False, "error": "openai_pricing_fetch_failed"}
    text = _strip_html(raw)
    # Find line like: gpt-4o-mini-tts  | $0.60  | -  | $0.015 / minute
    m = re.search(r"gpt-4o-mini-tts\s*\|\s*\$[0-9.]+\s*\|\s*-\s*\|\s*\$([0-9.]+)\s*/\s*minute", text)
    if not m:
        if debug:
            print("[openai-tts] rate pattern not found")
            sample_lines = [line for line in text.splitlines() if "tts" in line][:5]
            for line in sample_lines:
                print(f"[openai-tts] line {line}")
        return {"ok": False, "error": "tts_rate_not_found"}
    return {
        "ok": True,
        "model": "gpt-4o-mini-tts",
        "per_min_usd": float(m.group(1)),
        "source": url,
    }


def fetch_azure_tts_rate(region: str) -> dict[str, Any]:
    """
    Fetch Azure Speech TTS Neural price per 1M chars (USD) via Retail Prices API.
    """
    region = (region or "").strip().lower()
    if not region:
        return {"ok": False, "error": "missing_region"}
    debug = _pricing_debug()
    # Azure serviceName labels are not stable; filter broadly by Speech and refine locally.
    url = (
        "https://prices.azure.com/api/retail/prices?"
        f"$filter=armRegionName%20eq%20'{region}'%20and%20contains(productName,'Speech')"
    )
    best = None
    next_url = url
    page = 0
    while next_url:
        data = None
        try:
            resp = requests.get(next_url, timeout=20)
            if not resp.ok:
                break
            data = resp.json()
        except Exception:
            break
        items = data.get("Items") or []
        page += 1
        if debug:
            print(f"[azure-tts] page={page} url={next_url}")
            print(f"[azure-tts] items={len(items)}")
            for sample in items[:5]:
                print(
                    "[azure-tts] sample",
                    sample.get("productName"),
                    sample.get("meterName"),
                    sample.get("unitOfMeasure"),
                    sample.get("retailPrice"),
                )
        filtered_text = 0
        filtered_unit = 0
        filtered_price = 0
        kept = 0
        for item in items:
            name = f"{item.get('productName','')} {item.get('meterName','')}".lower()
            unit = (item.get("unitOfMeasure") or "").lower()
            if "text to speech" not in name:
                filtered_text += 1
                continue
            if "1m" not in unit and "1 m" not in unit:
                filtered_unit += 1
                continue
            score = 0
            if "neural" in name:
                score += 2
            if "standard" in name:
                score += 1
            price = item.get("retailPrice")
            if price is None:
                filtered_price += 1
                continue
            candidate = {
                "price": float(price),
                "currency": item.get("currencyCode") or "USD",
                "name": name,
                "unit": unit,
                "score": score,
                "source": next_url,
            }
            if not best or candidate["score"] > best["score"]:
                best = candidate
            kept += 1
        if debug:
            print(
                "[azure-tts] filters",
                f"text={filtered_text}",
                f"unit={filtered_unit}",
                f"price={filtered_price}",
                f"kept={kept}",
            )
        next_url = data.get("NextPageLink")
    if not best:
        return {"ok": False, "error": "azure_tts_rate_not_found"}
    return {"ok": True, **best}


def fetch_azure_avatar_rate(region: str) -> dict[str, Any]:
    """
    Fetch Azure Speech standard avatar batch price per minute (USD) via Retail Prices API.
    This matches the batch avatar mode used in HealthSense.
    """
    region = (region or "").strip().lower()
    if not region:
        return {"ok": False, "error": "missing_region"}
    debug = _pricing_debug()
    url = (
        "https://prices.azure.com/api/retail/prices?"
        f"$filter=armRegionName%20eq%20'{region}'%20and%20contains(productName,'Speech')"
    )
    best = None
    next_url = url
    page = 0
    while next_url:
        data = None
        try:
            resp = requests.get(next_url, timeout=20)
            if not resp.ok:
                break
            data = resp.json()
        except Exception:
            break
        items = data.get("Items") or []
        page += 1
        if debug:
            print(f"[azure-avatar] page={page} url={next_url}")
            print(f"[azure-avatar] items={len(items)}")
        for item in items:
            product_name = str(item.get("productName") or "")
            meter_name = str(item.get("meterName") or "")
            unit = str(item.get("unitOfMeasure") or "")
            name = f"{product_name} {meter_name}".lower()
            if "avatar" not in name:
                continue
            if "batch" not in name:
                continue
            if "1 minute" not in unit.lower():
                continue
            price = item.get("retailPrice")
            if price is None:
                continue
            score = 0
            if "standard avatar batch speech" in name:
                score += 5
            if "standard" in name:
                score += 2
            if "custom" in name:
                score -= 3
            if "hd" in name:
                score -= 1
            candidate = {
                "price": float(price),
                "currency": item.get("currencyCode") or "USD",
                "name": name,
                "product_name": product_name,
                "meter_name": meter_name,
                "unit": unit,
                "score": score,
                "source": next_url,
            }
            if not best or candidate["score"] > best["score"]:
                best = candidate
        next_url = data.get("NextPageLink")
    if not best:
        return {"ok": False, "error": "azure_avatar_rate_not_found"}
    return {"ok": True, **best}


def fetch_twilio_whatsapp_base_fee() -> dict[str, Any]:
    """
    Best-effort fetch of Twilio's base WhatsApp fee from the public pricing page.
    """
    url = "https://www.twilio.com/en-us/whatsapp/pricing"
    debug = _pricing_debug()
    raw = _fetch_text(url)
    if not raw:
        if debug:
            print("[twilio-pricing] fetch failed")
        return {"ok": False, "error": "twilio_pricing_fetch_failed"}
    text = _strip_html(raw)
    # Look for "$0.005" per message fee.
    m = re.search(
        r"Twilio(?:'|’)?s\s+per[-\s]?message\s+fee\s+for\s+WhatsApp\s+is\s+\$([0-9.]+)",
        text,
        re.IGNORECASE,
    )
    if not m:
        if debug:
            print("[twilio-pricing] primary pattern not found")
            sample_lines = [line for line in text.splitlines() if "whatsapp" in line.lower()][:5]
            for line in sample_lines:
                print(f"[twilio-pricing] line {line}")
        m = re.search(r"Twilio\s+per\s+message\s+fee[^$]{0,80}\$([0-9.]+)", text, re.IGNORECASE)
    if not m:
        m = re.search(r"Twilio\s*Fee[^$]{0,40}\$([0-9.]+)", text, re.IGNORECASE)
    if not m:
        m = re.search(r"\$([0-9.]+)\s*/message\s*Twilio\s*Fee", text, re.IGNORECASE)
    if not m:
        if debug:
            print("[twilio-pricing] fallback pattern not found")
        return {"ok": False, "error": "twilio_whatsapp_fee_not_found"}
    return {
        "ok": True,
        "per_message_usd": float(m.group(1)),
        "source": url,
    }


def _default_llm_model_from_env() -> tuple[str, str]:
    model_env = (os.getenv("LLM_MODEL") or "").strip()
    openai_env = (os.getenv("OPENAI_MODEL") or "").strip()
    if model_env:
        return _normalize_openai_model_name(model_env), "LLM_MODEL"
    if openai_env:
        return _normalize_openai_model_name(openai_env), "OPENAI_MODEL"
    return "gpt-5.1", "default"


def _normalize_model_candidates(model_names: list[str] | None) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in model_names or []:
        if raw is None:
            continue
        for part in str(raw).split(","):
            model = _normalize_openai_model_name(part)
            if not model or model in seen:
                continue
            seen.add(model)
            out.append(model)
    return out


def fetch_provider_rates(model_names: list[str] | None = None) -> dict[str, Any]:
    fx, fx_source = _usd_to_gbp()
    fetched_at = datetime.now(timezone.utc).isoformat()
    results: dict[str, Any] = {
        "fetched_at": fetched_at,
        "fx_usd_to_gbp": fx,
        "fx_source": fx_source,
        "sources": {},
        "warnings": [],
    }

    # TTS
    tts_provider = "openai"
    if os.getenv("USE_AZURE_SPEECH", "0") == "1":
        tts_provider = "azure"
    if tts_provider == "azure":
        region = os.getenv("AZURE_SPEECH_REGION") or os.getenv("AZURE_TTS_REGION") or "uksouth"
        azure = fetch_azure_tts_rate(region)
        if azure.get("ok"):
            usd = float(azure["price"])
            gbp = _convert_usd_to_gbp(usd)
            results["tts_gbp_per_1m_chars"] = gbp
            results["sources"]["tts"] = {"provider": "azure", "detail": azure}
        else:
            results["warnings"].append("azure_tts_rate_unavailable")
    else:
        tts = fetch_openai_tts_rate()
        if tts.get("ok"):
            per_min_usd = float(tts["per_min_usd"])
            chars_per_min = float(os.getenv("USAGE_TTS_CHARS_PER_MIN") or 900)
            usd_per_1m = (per_min_usd / chars_per_min) * 1_000_000.0
            results["tts_gbp_per_1m_chars"] = _convert_usd_to_gbp(usd_per_1m)
            results["tts_chars_per_min"] = chars_per_min
            results["sources"]["tts"] = {"provider": "openai", "detail": tts}
        else:
            results["warnings"].append("openai_tts_rate_unavailable")

    # Avatar
    avatar_chars_raw = (
        os.getenv("USAGE_AVATAR_CHARS_PER_MIN")
        or os.getenv("AZURE_AVATAR_CHARS_PER_MIN")
        or os.getenv("USAGE_TTS_CHARS_PER_MIN")
        or "900"
    ).strip()
    avatar_rate = None
    avatar_detail = None
    avatar_chars = None
    avatar_region = (
        os.getenv("AZURE_AVATAR_REGION")
        or os.getenv("AZURE_SPEECH_REGION")
        or os.getenv("AZURE_TTS_REGION")
        or ""
    ).strip()
    azure_avatar = fetch_azure_avatar_rate(avatar_region)
    if azure_avatar.get("ok"):
        avatar_rate = _convert_usd_to_gbp(float(azure_avatar["price"]))
        avatar_detail = azure_avatar
    else:
        results["warnings"].append("avatar_rate_unavailable")
    try:
        if avatar_chars_raw:
            avatar_chars = float(avatar_chars_raw)
    except Exception:
        avatar_chars = None
        results["warnings"].append("avatar_chars_per_min_invalid")
    if avatar_rate is not None:
        results["avatar_gbp_per_minute"] = avatar_rate
        if avatar_chars is not None:
            results["avatar_chars_per_min"] = avatar_chars
        results["sources"]["avatar"] = {
            "provider": "azure",
            "detail": avatar_detail or {},
        }

    # Include actual requested/configured models; do not silently omit overrides.
    baseline_models = ["gpt-5-mini", "gpt-5.1"]
    primary_model_env, model_source = _default_llm_model_from_env()
    discovered_models = _normalize_model_candidates(model_names)
    requested_models = list(discovered_models)
    if primary_model_env not in requested_models:
        requested_models.append(primary_model_env)
    for model_name in baseline_models:
        if model_name not in requested_models:
            requested_models.append(model_name)
    primary_model = primary_model_env if primary_model_env in requested_models else requested_models[0]

    model_rates: dict[str, dict[str, float]] = {}
    model_details: dict[str, dict[str, Any]] = {}
    primary_detail: dict[str, Any] | None = None
    for model_name in requested_models:
        openai = fetch_openai_pricing(model_name)
        detail = {"requested_model": model_name, **openai}
        if openai.get("ok"):
            input_usd = openai.get("input_per_1m_usd")
            output_usd = openai.get("output_per_1m_usd")
            pricing_model = openai.get("fallback_model") or openai.get("model") or model_name
            detail["pricing_model"] = pricing_model
            if input_usd is not None or output_usd is not None:
                model_entry = dict(model_rates.get(pricing_model) or {})
                if input_usd is not None:
                    model_entry["input"] = _convert_usd_to_gbp(float(input_usd))
                if output_usd is not None:
                    model_entry["output"] = _convert_usd_to_gbp(float(output_usd))
                cached_usd = openai.get("cached_per_1m_usd")
                if cached_usd is not None:
                    model_entry["cached"] = _convert_usd_to_gbp(float(cached_usd))
                if model_entry:
                    model_rates[pricing_model] = model_entry
                # Keep requested-model alias so runtime model names can match directly.
                if pricing_model != model_name and model_entry:
                    model_rates[model_name] = dict(model_entry)
            else:
                results["warnings"].append(f"openai_llm_rate_missing:{model_name}")
        else:
            results["warnings"].append(f"openai_llm_rate_unavailable:{model_name}")
        model_details[model_name] = detail
        if model_name == primary_model:
            primary_detail = detail

    if model_rates:
        results["llm_model_rates"] = model_rates
        resolved_primary_model = primary_model
        resolved_pricing_model = None
        if primary_detail and primary_detail.get("ok"):
            resolved_pricing_model = str(
                primary_detail.get("pricing_model")
                or primary_detail.get("fallback_model")
                or primary_detail.get("model")
                or resolved_primary_model
            ).strip() or resolved_primary_model
        if not resolved_pricing_model:
            resolved_pricing_model = next(iter(model_rates.keys()))
        primary_rates = model_rates.get(resolved_pricing_model) or model_rates.get(resolved_primary_model) or {}
        if primary_rates.get("input") is not None:
            results["llm_gbp_per_1m_input_tokens"] = float(primary_rates["input"])
        else:
            results["warnings"].append("openai_llm_input_rate_unavailable")
        if primary_rates.get("output") is not None:
            results["llm_gbp_per_1m_output_tokens"] = float(primary_rates["output"])
        else:
            results["warnings"].append("openai_llm_output_rate_unavailable")
        if not primary_detail:
            primary_detail = model_details.get(resolved_primary_model) or model_details.get(resolved_pricing_model)
        results["llm_model"] = resolved_primary_model
        results["llm_model_source"] = model_source
        results["llm_pricing_model"] = resolved_pricing_model
        results["sources"]["llm"] = {
            "provider": "openai",
            "detail": primary_detail or {},
            "model": resolved_primary_model,
            "model_source": model_source,
            "pricing_model": resolved_pricing_model,
            "requested_models": requested_models,
            "models": model_details,
        }
    else:
        results["warnings"].append("openai_llm_rate_unavailable")

    # WhatsApp base fee (Twilio)
    twilio = fetch_twilio_whatsapp_base_fee()
    if twilio.get("ok"):
        gbp = _convert_usd_to_gbp(float(twilio["per_message_usd"]))
        results["wa_gbp_per_message"] = gbp
        results["wa_gbp_per_media_message"] = gbp
        results["wa_gbp_per_template_message"] = gbp
        results["sources"]["whatsapp"] = {"provider": "twilio", "detail": twilio}
    else:
        results["warnings"].append("twilio_whatsapp_rate_unavailable")

    return results
