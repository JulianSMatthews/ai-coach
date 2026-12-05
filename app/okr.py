# ==============================================================================
# app/okr.py
# ------------------------------------------------------------------------------
# PURPOSE:
#   Persist OKRs at pillar completion:
#      - Ensure/create quarter in okr_cycles
#      - Upsert pillar-level objective in okr_objectives (linked to user, session, pillar result)
#      - Upsert child KRs in okr_key_results (+ optional entries in okr_kr_entries)
#      - Recompute objective.overall_score from KR scores (weighted)
#
# INTEGRATION:
#   • Call sync_okrs_for_completed_pillar(...) at the end of a pillar assessment.
#
# CREATED: 2025-10-24
# AUTHOR:  HealthSense Development Team
# ==============================================================================

from __future__ import annotations
from typing import Dict, Optional, List, Any
from dataclasses import dataclass
from datetime import datetime, timezone, timedelta
from calendar import monthrange
import concurrent.futures
import os
import json
import time

# --- Needed for new state context helper ---
from sqlalchemy.sql import text as _sql_text
from app.db import SessionLocal
from app.debug_utils import debug_log
from app.models import UserConceptState, Concept, PillarResult, JobAudit, UserPreference, AssessSession
from .prompts import build_prompt, run_llm_prompt, log_llm_prompt
from . import psych

PILLAR_PREF_KEYS = {
    "training": "training_focus",
}

# --- KR key slug helper (cap to VARCHAR(32)) ---------------------------------
import re, hashlib

def _slug32(text: str, max_len: int = 32) -> str:
    """Lowercase slug [a-z0-9_-], collapse repeats, and hard-cap length.
    If truncated, append _ + 6-char md5 to keep total <= max_len.
    """
    base = re.sub(r"[^a-z0-9_-]+", "_", (text or "").strip().lower())
    base = re.sub(r"_+", "_", base).strip("_")
    if len(base) <= max_len:
        return base
    h = hashlib.md5(base.encode("utf-8")).hexdigest()[:6]
    keep = max_len - 1 - 6
    return f"{base[:keep]}_{h}"

def _normalize_concept_key(text: str | None) -> str:
    if not text:
        return ""
    import re
    slug = re.sub(r"[^a-z0-9]+", "_", text.strip().lower())
    return slug.strip("_")

# --- OpenAI client (optional) -------------------------------------------------
try:
    from openai import OpenAI  # openai>=1.0
    _client = OpenAI()
except Exception:
    _client = None

# Assessment model selector for OKR generation.
# Defaults to gpt-5.1 when ASS_MODEL is not set.
DEFAULT_OKR_MODEL   = os.getenv("ASS_MODEL") or "gpt-5.1"
DEFAULT_OKR_QUARTER = os.getenv("OKR_QUARTER_LABEL", "This Quarter")


def _resolve_okr_temperature(model_name: str | None, default_temp: float) -> float:
    """
    Keep existing deterministic temps for standard models, but force 1.0 for
    gpt-5-mini variants that only accept the default temperature.
    """
    mdl = (model_name or "").strip().lower()
    if mdl.startswith("gpt-5-mini"):
        return 1.0
    return float(default_temp)


def _kr_not_needed_threshold() -> float:
    """
    Score threshold at/above which a concept is treated as "KR not needed".
    Defaults to 90 to align with existing low/medium/high score banding.
    """
    raw = (os.getenv("OKR_KR_NOT_NEEDED_SCORE") or "90").strip()
    try:
        val = float(raw)
    except Exception:
        val = 90.0
    return max(0.0, min(100.0, val))


# Pure-LLM OKR mode (no scaffolding, no clamps, no fallback)
OKR_RAW_FROM_LLM = os.getenv("OKR_RAW_FROM_LLM", "0") == "1"
# Explicit override for raw mode (takes precedence if set)
OKR_FORCE_RAW = os.getenv("OKR_FORCE_RAW", "0") == "1"

def _baseline_debug(reason: str, detail: dict | None = None) -> None:
    debug_log(reason, detail or {}, tag="okr")


def _okr_audit(job: str, *, status: str = "ok", payload: dict | None = None, error: str | None = None) -> None:
    body = payload or {}
    debug_log(f"{job} status={status}", {"payload": body, "error": error}, tag="okr")
    try:
        with SessionLocal() as s:
            s.add(JobAudit(job_name=job, status=status, payload=body, error=error))
            s.commit()
    except Exception:
        pass


def _log_structured_okr_prompt(
    *,
    user_id: int | None,
    prompt_text: str,
    response_text: str | None,
    model_name: str | None,
    duration_ms: int | None = None,
    context_meta: dict[str, Any] | None = None,
    prompt_blocks: dict[str, str] | None = None,
    block_order: list[str] | None = None,
    prompt_variant: str | None = None,
) -> None:
    in_worker = (os.getenv("PROMPT_WORKER_PROCESS") or "").strip().lower() in {"1", "true", "yes"}
    meta = dict(context_meta or {})
    meta.setdefault("execution_source", "worker" if in_worker else "api")
    meta.setdefault("worker_process", in_worker)
    try:
        log_llm_prompt(
            user_id=user_id,
            touchpoint="assessment_okr_structured",
            prompt_text=prompt_text,
            model=model_name,
            duration_ms=duration_ms,
            response_preview=response_text or None,
            context_meta=meta or None,
            prompt_variant=prompt_variant or "assessment_okr_structured",
            task_label="structured_okr_generation",
            meter_usage=False,
            prompt_blocks=prompt_blocks,
            block_order=block_order,
        )
    except Exception as e:
        print(f"[okr] WARN: structured OKR llm_prompt log failed: {e}")


STRUCTURED_OKR_SYSTEM = (
    "You produce STRICT JSON for a quarterly OKR derived from a single health pillar. "
    "Return an object with keys: objective (string), krs (array of 2-3 items). "
    "Each KR item MUST include: kr_key (snake_case, <=32 chars), description (short label), unit (full unit label), "
    "baseline_num (number or null), target_num (number or null), metric_label (string or null), score (number or null). "
    "OPTIONAL: concept_key (string identifying the underlying concept, e.g. 'nutrition.fruit_veg'). "
    "JSON only — no prose."
)

# Raw system prompt: removes all constraints and scaffolding language
STRUCTURED_OKR_SYSTEM_RAW = (
    "You produce STRICT JSON for a quarterly OKR derived from a single health pillar. "
    "Return an object with keys: objective (string), krs (array of 2-5 items). "
    "Each KR item MUST include: kr_key (snake_case, <=32 chars), description (short label), unit (free text), "
    "baseline_num (number or null), target_num (number or null), metric_label (string or null), score (number or null). "
    "OPTIONAL: concept_key (string such as 'nutrition.fruit_veg'). "
    "Do not include any prose, markdown or comments outside the JSON."
)

# Practical coaching variant: push the model toward concrete, weekly habits using per-concept guidance
PRACTICAL_OKR_SYSTEM = (
    "You are a pragmatic health coach helping people translate HealthSense Scores into weekly habits. "
    "Return STRICT JSON with keys: objective (string), krs (array of 1–3 items). "
    "Each KR MUST be an observable behavior the user can perform weekly/daily, expressed in real-world units: "
    "sessions/week, days/week, nights/week, portions/day, or litres/day. "
    "Use the provided behavior_context (labels, units, direction) to decide what to increase, maintain, or reduce. "
    "Skip any KR that would simply 'maintain' the current habit; only include behaviors that need to change versus the reported answers."
    "Forbidden terms in KR text: 'score', 'adherence', 'priority action(s)'. "
    "Prefer small, realistic progressions and specific habits (e.g., add a veg portion at lunch, 10‑min mobility after training, 2L water/day). "
    "Return JSON only. Within text fields, write plain-English habit descriptions."
)
_FORBIDDEN_TERMS = ("score", "adherence", "priority action")

def _sanitize_kr_phrasing(pillar_slug: str, data: dict) -> None:
    """
    If any KR description contains forbidden boilerplate terms, nudge it toward a habit phrasing.
    This is text-only; it does not alter numeric targets/units.
    """
    guide = _GUIDE.get(pillar_slug, {})
    for i, kr in enumerate(list(data.get("krs", []))):
        desc = (kr.get("description") or "").strip()
        if not desc:
            continue
        low = desc.lower()
        if any(t in low for t in _FORBIDDEN_TERMS) or "priority actions" in low:
            # Try to map to a known label/unit if available
            unit = kr.get("unit") or ""
            label = None
            # best effort: use metric_label, else pick first guide label
            label = (kr.get("metric_label") or "").strip() or None
            if not label and guide:
                try:
                    first_key = next(iter(guide))
                    label = guide[first_key].get("label") or first_key.replace("_"," ")
                    unit = unit or guide[first_key].get("unit") or unit
                except Exception:
                    pass
            label = label or "target habit"
            # rewrite phrasing into a habit statement while keeping units
            unit_suffix = f" ({unit})" if unit else ""
            data["krs"][i]["description"] = f"Commit to the target habit each week: {label}{unit_suffix}"

def _infer_unit_from_text(desc: str) -> str | None:
    if not desc:
        return None
    text = desc.lower()
    hints = {
        "hours/night": "hours/night",
        "hours per night": "hours/night",
        "nights/week": "nights/week",
        "nights per week": "nights/week",
        "sessions/week": "sessions/week",
        "sessions per week": "sessions/week",
        "days/week": "days/week",
        "days per week": "days/week",
        "per week": "per week",
        "portions/day": "portions/day",
        "portions per day": "portions/day",
        "l/day": "L/day",
        "litres per day": "L/day",
        "%": "%",
        "percent": "%",
    }
    for hint, unit in hints.items():
        if hint in text:
            return unit
    return None

_NUMBER_WORDS = {
    "zero": 0,
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
    "eleven": 11,
    "twelve": 12,
    "thirteen": 13,
    "fourteen": 14,
    "fifteen": 15,
    "sixteen": 16,
    "seventeen": 17,
    "eighteen": 18,
    "nineteen": 19,
    "twenty": 20,
    "thirty": 30,
    "forty": 40,
    "fifty": 50,
    "sixty": 60,
    "seventy": 70,
    "eighty": 80,
    "ninety": 90,
}


def _infer_numbers_from_text(desc: str) -> list[float]:
    if not desc:
        return []
    matches = re.findall(r"\d+(?:\.\d+)?", desc)
    numbers = [float(m) for m in matches]
    if numbers:
        return numbers
    words = re.findall(r"[a-z]+", desc.lower())
    for w in words:
        if w in _NUMBER_WORDS:
            numbers.append(float(_NUMBER_WORDS[w]))
    return numbers

def _normalize_phrase(text: str | None) -> str:
    if not text:
        return ""
    text = text.replace("&", " and ")
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def _guess_concept_from_description(pillar_slug: str, desc: str) -> str | None:
    if not desc:
        return None
    raw = desc.lower()
    # Recovery KRs often include both duration and frequency numbers.
    # Map common phrasing to concept first so baseline comes from assessment state.
    if pillar_slug == "recovery":
        if any(phrase in raw for phrase in ("go to bed", "bedtime", "same time")):
            return "bedtime_consistency"
        if (
            ("screen" in raw and "bed" in raw)
            or "before bed" in raw
            or "pre-bed" in raw
            or "pre bed" in raw
            or "wind-down" in raw
            or "wind down" in raw
        ):
            return "sleep_quality"
        if "sleep" in raw and ("hour" in raw or "hours" in raw):
            return "sleep_duration"
    if pillar_slug == "training":
        if any(phrase in raw for phrase in ("mobility", "flexibility", "stretch", "yoga")):
            return "flexibility_mobility"
        if any(
            phrase in raw
            for phrase in (
                "strength",
                "weights",
                "resistance",
                "resistance band",
                "resistance bands",
                "bodyweight",
                "progressive overload",
            )
        ):
            return "strength_training"
        if any(phrase in raw for phrase in ("cardio", "running", "cycling", "swimming")):
            return "cardio_frequency"
    if pillar_slug == "reflection":
        if any(phrase in raw for phrase in ("emotion", "feeling", "feelings")):
            return "emotional_awareness"
        if any(phrase in raw for phrase in ("present", "presence", "focused", "mindful", "mindfulness")):
            return "mindfulness_presence"
        if any(phrase in raw for phrase in ("pattern", "learn", "lesson", "insight")):
            return "pattern_recognition"
        if any(phrase in raw for phrase in ("self-awareness", "self awareness", "reflect", "thought", "decision")):
            return "self_awareness"
    if pillar_slug == "purpose":
        if any(phrase in raw for phrase in ("meaning", "meaningful", "worthwhile", "fulfilment", "fulfillment")):
            return "meaning_fulfilment"
        if any(phrase in raw for phrase in ("direction", "vision", "closer", "matters most")):
            return "direction_vision"
        if any(phrase in raw for phrase in ("value", "values", "aligned", "alignment")):
            return "values_alignment"
        if any(phrase in raw for phrase in ("contribution", "contribute", "connection", "connect")):
            return "contribution_connection"
    if pillar_slug == "resilience":
        if any(phrase in raw for phrase in ("adaptability", "adapt to", "unexpected situation", "setback")):
            return "adaptability"
        if any(phrase in raw for phrase in ("support and connection", "support connection", "connected and supported", "feel supported")):
            return "support_connection"
        if any(
            phrase in raw
            for phrase in (
                "connect",
                "connection",
                "social",
                "call",
                "meet",
                "check-in",
                "check in",
                "self-care",
                "self care",
            )
        ):
            return "positive_connection"
        if any(
            phrase in raw
            for phrase in (
                "reach out",
                "ask for help",
                "open up",
                "openness",
                "share",
                "support",
            )
        ):
            return "support_openness"
        if any(
            phrase in raw
            for phrase in (
                "stress",
                "reset",
                "recovery",
                "deep breathing",
                "deep-breathing",
            )
        ):
            return "stress_recovery"
        if any(
            phrase in raw
            for phrase in (
                "emotion",
                "regulation",
                "grounding",
                "journal",
                "naming feelings",
            )
        ):
            return "emotional_regulation"
        if any(phrase in raw for phrase in ("optimism", "perspective", "reframe", "gratitude")):
            return "optimism_perspective"
    text = _normalize_phrase(desc)
    for key, meta in (_GUIDE.get(pillar_slug, {}) or {}).items():
        label = _normalize_phrase(meta.get("label"))
        if label and label in text:
            return key
        slug = _normalize_phrase(key.replace("_", " "))
        if slug and slug in text:
            return key
    return None


def _safe_float(value: Any) -> float | None:
    try:
        if value is None:
            return None
        return float(value)
    except Exception:
        return None


def _preferred_direction(meta: dict | None, concept_scores: dict[str, float] | None, concept_key: str | None) -> str:
    default = (meta or {}).get("low", "increase")
    if not concept_key:
        return default
    try:
        score = (concept_scores or {}).get(concept_key)
        if score is None:
            return default
        sc = float(score)
        if sc >= 90:
            return (meta or {}).get("high", "maintain")
        if sc < 70:
            return default
        if default == "reduce":
            return "reduce"
        return "increase"
    except Exception:
        return default


def _pick_target_from_numbers(nums: list[float], baseline: float | None, direction: str) -> float | None:
    if not nums:
        return None
    if baseline is None:
        return nums[-1]
    if direction == "reduce":
        lower = [n for n in nums if n < baseline]
        if lower:
            return max(lower)
        return None
    elif direction == "increase":
        higher = [n for n in nums if n > baseline]
        if higher:
            return min(higher)
        return None
    elif direction == "maintain":
        equal = [n for n in nums if abs(n - baseline) < 1e-6]
        if equal:
            return equal[0]
        return None
    # Unknown direction: fallback to closest number.
    return min(nums, key=lambda n: abs(n - baseline))


def _extract_unit_numbers(text: str, unit: str | None) -> list[float]:
    if not text or not unit:
        return []
    raw = text.lower()
    u = str(unit).strip().lower()
    if not u:
        return []

    if u == "%":
        try:
            return [float(m) for m in re.findall(r"(\d+(?:\.\d+)?)\s*%", raw)]
        except Exception:
            return []

    # Capture "3 ... sessions/week" forms while avoiding later numbers
    # in the same clause (e.g. "... 20 minutes").
    try:
        pattern = rf"(\d+(?:\.\d+)?)(?:(?!\d).){{0,48}}{re.escape(u)}"
        nums = [float(m) for m in re.findall(pattern, raw)]
        if nums:
            return nums
    except Exception:
        pass

    # Fallback: direct adjacency.
    try:
        pattern_direct = re.escape(u)
        matches = re.findall(r"(\d+(?:\.\d+)?)\s*" + pattern_direct, raw)
        return [float(m) for m in matches]
    except Exception:
        return []

def _extract_duration_numbers(text: str) -> list[float]:
    if not text:
        return []
    raw = text.lower()
    try:
        matches = re.findall(
            r"(\d+(?:\.\d+)?)\s*(?:\+)?\s*(?:min|mins|minute|minutes|hr|hrs|hour|hours)",
            raw,
        )
        return [float(m) for m in matches]
    except Exception:
        return []


def _ensure_kr_actionable(pillar_slug: str, kr: dict, concept_scores: dict[str, float] | None = None) -> dict:
    """
    Repair noisy model output so each KR is usable:
    - guarantee non-empty description
    - infer concept_key when possible
    - avoid maintenance-only KRs where baseline == target
    """
    out = dict(kr or {})
    concept_scores = concept_scores or {}
    desc = (out.get("description") or "").strip()
    ckey = _normalize_concept_key((out.get("concept_key") or "").split(".")[-1]) or _guess_concept_from_description(pillar_slug, desc)
    if ckey and not out.get("concept_key"):
        out["concept_key"] = ckey

    guide = _GUIDE.get(pillar_slug, {})
    meta = guide.get(ckey or "")
    if not desc:
        label = (meta or {}).get("label") or (ckey or "weekly health habit").replace("_", " ")
        out["description"] = f"Improve {label} with one realistic habit step each week."

    base = _safe_float(out.get("baseline_num"))
    target = _safe_float(out.get("target_num"))
    direction = (meta or {}).get("low", "increase")
    target_opposite = (
        base is not None
        and target is not None
        and (
            (direction == "increase" and target < base)
            or (direction == "reduce" and target > base)
        )
    )
    if target_opposite:
        target = None
        out["target_num"] = None
    if base is not None and (target is None or abs(base - target) < 1e-6):
        delta = 1.0
        proposed = max(0.0, base - delta) if direction == "reduce" else base + delta
        if abs(proposed - base) < 1e-6:
            proposed = base - 0.5 if direction == "reduce" else base + 0.5
        out["target_num"] = proposed
    return out


def _format_kr_number(value: Any) -> str:
    num = _safe_float(value)
    if num is None:
        return ""
    if abs(num - round(num)) < 1e-9:
        return str(int(round(num)))
    return f"{num:.2f}".rstrip("0").rstrip(".")


def _compose_kr_description_from_values(pillar_slug: str, kr: dict) -> str:
    """
    Compose a deterministic KR description from normalized baseline/target/unit.
    This keeps one source of truth in DB while avoiding display-time rewrites.
    """
    guide = _GUIDE.get(pillar_slug, {}) or {}
    concept_key = _normalize_concept_key((kr.get("concept_key") or "").split(".")[-1]) or _guess_concept_from_description(
        pillar_slug, kr.get("description", "")
    )
    meta = guide.get(concept_key or "")

    subject = (
        (meta or {}).get("label")
        or str(kr.get("metric_label") or "").strip()
        or str(kr.get("description") or "").strip()
        or "key habit"
    )
    unit = str(kr.get("unit") or "").strip()
    baseline = _safe_float(kr.get("baseline_num"))
    target = _safe_float(kr.get("target_num"))

    suffix = ""
    if unit:
        suffix = "%" if unit in {"%", "percent"} else f" {unit}"

    if baseline is not None and target is not None:
        b_txt = _format_kr_number(baseline)
        t_txt = _format_kr_number(target)
        if target > baseline:
            return f"Increase {subject} from {b_txt}{suffix} to {t_txt}{suffix}."
        if target < baseline:
            return f"Reduce {subject} from {b_txt}{suffix} to {t_txt}{suffix}."
        return f"Maintain {subject} at {t_txt}{suffix}."
    if target is not None:
        t_txt = _format_kr_number(target)
        return f"Target {subject} at {t_txt}{suffix}."
    if baseline is not None:
        b_txt = _format_kr_number(baseline)
        return f"Current {subject}: {b_txt}{suffix}."
    return str(kr.get("description") or "").strip() or f"Improve {subject}."


def _kr_candidate_priority(kr: dict) -> tuple:
    """
    Rank KR candidates for de-duplication (higher tuple wins).
    Preference order:
    1) has concept key
    2) has both baseline and target
    3) larger baseline->target delta
    4) has non-empty description
    """
    ckey = _normalize_concept_key((kr.get("concept_key") or "").split(".")[-1])
    base = _safe_float(kr.get("baseline_num"))
    target = _safe_float(kr.get("target_num"))
    has_both = int(base is not None and target is not None)
    delta = abs((target or 0.0) - (base or 0.0)) if has_both else -1.0
    desc = (kr.get("description") or "").strip()
    return (
        int(bool(ckey)),
        has_both,
        delta,
        int(bool(desc)),
    )


def _dedupe_krs_by_concept(pillar_slug: str, krs: list[dict]) -> list[dict]:
    """
    Keep at most one KR per concept to avoid duplicates (e.g., two strength KRs).
    Unknown-concept KRs are retained as-is.
    """
    out: list[dict] = []
    index_by_concept: dict[str, int] = {}
    for kr in krs:
        if not isinstance(kr, dict):
            out.append(kr)
            continue
        ckey = _normalize_concept_key((kr.get("concept_key") or "").split(".")[-1])
        if not ckey:
            guessed = _normalize_concept_key(_guess_concept_from_description(pillar_slug, kr.get("description", "")))
            if guessed:
                ckey = guessed
                kr["concept_key"] = ckey
        if not ckey:
            out.append(kr)
            continue
        existing_idx = index_by_concept.get(ckey)
        if existing_idx is None:
            index_by_concept[ckey] = len(out)
            out.append(kr)
            continue
        current = out[existing_idx]
        if not isinstance(current, dict):
            out[existing_idx] = kr
            continue
        if _kr_candidate_priority(kr) > _kr_candidate_priority(current):
            out[existing_idx] = kr
    return out


def _build_default_kr_for_concept(
    *,
    pillar_slug: str,
    concept_key: str,
    concept_scores: dict[str, float] | None,
    state_answers: dict[str, float] | None,
) -> dict:
    """
    Deterministic concept KR used when the model omits a concept that should
    still get a KR under score-band policy.
    """
    concept_scores = concept_scores or {}
    state_answers = state_answers or {}
    meta = (_GUIDE.get(pillar_slug, {}) or {}).get(concept_key, {})
    baseline = _safe_float(state_answers.get(concept_key))
    if baseline is None:
        baseline = _safe_float(concept_scores.get(concept_key))
    if baseline is None:
        baseline = 0.0
    direction = _preferred_direction(meta, concept_scores, concept_key)
    if direction == "reduce":
        target = max(0.0, baseline - 1.0)
    elif direction == "maintain":
        target = baseline
    else:
        target = baseline + 1.0
    if abs(target - baseline) < 1e-9:
        target = baseline + (1.0 if direction != "reduce" else -1.0)
        if target < 0:
            target = 0.0

    kr = {
        "kr_key": f"{concept_key}_step",
        "concept_key": concept_key,
        "metric_label": meta.get("label") or concept_key.replace("_", " "),
        "unit": meta.get("unit") or None,
        "baseline_num": baseline,
        "target_num": target,
        "actual_num": baseline,
        "score": _safe_float(concept_scores.get(concept_key)),
    }
    kr["description"] = _compose_kr_description_from_values(pillar_slug, kr)
    return kr

def _enrich_kr_defaults(pillar_slug: str, kr: dict, concept_scores: dict[str, float], state_answers: dict[str, float]) -> dict:
    guide = _GUIDE.get(pillar_slug, {})
    concept_key = _normalize_concept_key((kr.get("concept_key") or "").split(".")[-1]) or _guess_concept_from_description(pillar_slug, kr.get("description", ""))
    meta = guide.get(concept_key)
    score_val = _safe_float(kr.get("score"))
    if score_val is None and concept_key and concept_key in concept_scores:
        score_val = _safe_float(concept_scores.get(concept_key))
        if score_val is not None:
            _baseline_debug("score_from_concept_score", {"concept": concept_key, "value": score_val})
    if score_val is not None:
        kr["score"] = score_val

    if meta:
        if not kr.get("metric_label"):
            kr["metric_label"] = meta.get("label")
        # Force concept-canonical unit so we don't misread duration numbers
        # (e.g. "10 minutes") as weekly KR targets.
        if meta.get("unit"):
            kr["unit"] = meta.get("unit")
    if kr.get("unit") is None:
        inferred_unit = _infer_unit_from_text(kr.get("description", ""))
        if inferred_unit:
            kr["unit"] = inferred_unit
    if kr.get("metric_label") is None and kr.get("unit"):
        kr["metric_label"] = kr["unit"]

    text = kr.get("description", "") or ""
    numbers = _infer_numbers_from_text(text)
    unit = kr.get("unit") or ""
    unit_nums = _extract_unit_numbers(text, unit)
    duration_nums = _extract_duration_numbers(text)
    non_duration_numbers = [
        n for n in numbers if all(abs(n - d) > 1e-6 for d in duration_nums)
    ]
    if kr.get("baseline_num") is None:
        # Highest priority: numeric answer we captured from the assessment dialogue
        state_val = state_answers.get(concept_key) if concept_key else None
        if state_val is not None:
            kr["baseline_num"] = state_val
            kr["_baseline_source"] = "state"
            _baseline_debug("baseline_from_state", {"concept": concept_key, "value": state_val})
        # Next: concept score map (normalized 0-100) — only if present and numeric
        elif concept_key and concept_key in concept_scores and concept_scores[concept_key] is not None:
            try:
                kr["baseline_num"] = float(concept_scores[concept_key])
                kr["_baseline_source"] = "concept_score"
                _baseline_debug("baseline_from_concept_score", {"concept": concept_key, "value": kr["baseline_num"]})
            except Exception as exc:
                _baseline_debug("concept_score_cast_failed", {"concept": concept_key, "value": concept_scores.get(concept_key), "err": str(exc)})
                pass
        # Next: use numbers aligned to KR unit (e.g. days/week), if present.
        elif unit_nums:
            kr["baseline_num"] = unit_nums[0]
            kr["_baseline_source"] = "text_unit"
            _baseline_debug("baseline_from_text_unit", {"concept": concept_key, "value": kr["baseline_num"], "text": text, "unit": unit})
        # Next: if description has multiple non-duration numbers, take the first as baseline
        elif len(non_duration_numbers) > 1:
            kr["baseline_num"] = non_duration_numbers[0]
            kr["_baseline_source"] = "text_first_non_duration"
            _baseline_debug("baseline_from_text_first_non_duration", {"concept": concept_key, "value": kr["baseline_num"], "text": text})
        # Next: any single non-duration number found
        elif non_duration_numbers:
            kr["baseline_num"] = non_duration_numbers[0]
            kr["_baseline_source"] = "text_any_non_duration"
            _baseline_debug("baseline_from_text_any_non_duration", {"concept": concept_key, "value": kr["baseline_num"], "text": text})
        else:
            kr["baseline_num"] = 0
            kr["_baseline_source"] = "default_zero"
            _baseline_debug("baseline_not_found_default_zero", {"concept": concept_key, "description": text})

    direction = _preferred_direction(meta, concept_scores, concept_key)
    baseline_val = _safe_float(kr.get("baseline_num"))
    target_val = _safe_float(kr.get("target_num"))

    if baseline_val is not None and target_val is not None:
        if direction == "increase" and target_val < baseline_val:
            kr["target_num"] = None
            target_val = None
        elif direction == "reduce" and target_val > baseline_val:
            kr["target_num"] = None
            target_val = None

    # If model emitted a target that doesn't match any number tied to the KR unit,
    # replace it with a unit-aligned number from the description.
    if target_val is not None and unit_nums:
        if all(abs(target_val - n) > 1e-6 for n in unit_nums):
            picked = _pick_target_from_numbers(unit_nums, baseline_val, direction)
            if picked is not None:
                kr["target_num"] = picked
                target_val = picked

    if target_val is None:
        picked = _pick_target_from_numbers(unit_nums, baseline_val, direction)
        # Only fall back to any-number parsing when we found no unit-aligned
        # candidates at all. This prevents duration values (e.g. "10 minutes")
        # from being used as the weekly target for unit-based KRs.
        if picked is None and not unit_nums:
            picked = _pick_target_from_numbers(non_duration_numbers, baseline_val, direction)
        if picked is not None:
            kr["target_num"] = picked
            target_val = picked

    if kr.get("target_num") is None and kr.get("baseline_num") is not None:
        delta = 1
        base = float(kr["baseline_num"])
        if direction == "reduce":
            kr["target_num"] = max(0, base - delta)
        elif direction == "maintain":
            kr["target_num"] = base
        else:
            kr["target_num"] = base + delta

    if kr.get("actual_num") is None:
        if concept_key and concept_key in state_answers:
            kr["actual_num"] = state_answers[concept_key]
        else:
            kr["actual_num"] = kr.get("baseline_num")

    if not kr.get("concept_key") and concept_key:
        kr["concept_key"] = concept_key

    return kr

# Minimal guidance per pillar → concept (label, default unit, preferred direction when score is high/low)
_GUIDE: dict[str, dict[str, dict[str, str]]] = {
    "nutrition": {
        "fruit_veg":      {"label": "fruit & vegetable portions", "unit": "portions/day", "low": "increase", "high": "maintain"},
        "hydration":      {"label": "daily hydration",            "unit": "L/day",        "low": "increase", "high": "maintain"},
        "omega_3":        {"label": "omega 3 adherence",          "unit": "days/week",    "low": "increase", "high": "maintain"},
        "processed_food": {"label": "ultra-processed food intake", "unit": "portions/day", "low": "reduce",   "high": "reduce"},
        "protein_intake": {"label": "protein intake",             "unit": "portions/day", "low": "increase", "high": "maintain"},
        "vitamin_d":      {"label": "vitamin D adherence",        "unit": "days/week",    "low": "increase", "high": "maintain"},
    },
    "training": {
        "cardio_frequency":     {"label": "cardio sessions",           "unit": "sessions/week", "low": "increase", "high": "maintain"},
        "creatine":             {"label": "creatine adherence",        "unit": "days/week",     "low": "increase", "high": "maintain"},
        "strength_training":    {"label": "strength sessions",         "unit": "sessions/week", "low": "increase", "high": "maintain"},
        "flexibility_mobility": {"label": "mobility/flexibility work", "unit": "sessions/week", "low": "increase", "high": "maintain"},
    },
    "reflection": {
        "self_awareness":       {"label": "self-awareness reflection", "unit": "days/week", "low": "increase", "high": "maintain"},
        "emotional_awareness":  {"label": "self and emotional awareness", "unit": "days/week", "low": "increase", "high": "maintain"},
        "mindfulness_presence": {"label": "presence and engagement", "unit": "days/week", "low": "increase", "high": "maintain"},
        "pattern_recognition":  {"label": "learning and growth", "unit": "days/week", "low": "increase", "high": "maintain"},
    },
    "purpose": {
        "meaning_fulfilment":      {"label": "meaning and fulfilment", "unit": "days/week", "low": "increase", "high": "maintain"},
        "direction_vision":        {"label": "direction toward what matters", "unit": "days/week", "low": "increase", "high": "maintain"},
        "values_alignment":        {"label": "values-aligned actions", "unit": "days/week", "low": "increase", "high": "maintain"},
        "contribution_connection": {"label": "contribution and connection", "unit": "days/week", "low": "increase", "high": "maintain"},
    },
    "resilience": {
        "emotional_regulation": {"label": "emotional regulation practice", "unit": "days/week", "low": "increase", "high": "maintain"},
        "adaptability":         {"label": "adaptability", "unit": "days/week", "low": "increase", "high": "maintain"},
        "support_connection":   {"label": "support and connection", "unit": "days/week", "low": "increase", "high": "maintain"},
        "optimism_perspective": {"label": "optimism/perspective drills",   "unit": "days/week", "low": "increase", "high": "maintain"},
        "stress_recovery":      {"label": "stress-recovery techniques",    "unit": "days/week", "low": "increase", "high": "maintain"},
        "positive_connection":  {"label": "enjoyment/restoration actions", "unit": "days/week", "low": "increase", "high": "maintain"},
        "support_openness":     {"label": "support/openness actions",      "unit": "days/week", "low": "increase", "high": "maintain"},
    },
    "recovery": {
        "bedtime_consistency": {"label": "consistent bedtimes", "unit": "nights/week", "low": "increase", "high": "maintain"},
        "sleep_duration":      {"label": "nights with 7+ hours sleep", "unit": "nights/week", "low": "increase", "high": "maintain"},
        "sleep_quality":       {"label": "nights waking refreshed", "unit": "nights/week", "low": "increase", "high": "maintain"},
        "heat_exposure":       {"label": "heat exposure sessions", "unit": "sessions/week", "low": "increase", "high": "maintain"},
        "cold_exposure":       {"label": "cold exposure sessions", "unit": "sessions/week", "low": "increase", "high": "maintain"},
        "magnesium":           {"label": "magnesium adherence", "unit": "days/week", "low": "increase", "high": "maintain"},
    },
}

def _behavior_context_block(pillar_slug: str, concept_scores: dict[str, float]) -> str:
    """
    Build a compact guidance block the LLM can use to pick practical KRs.
    For each concept: label, unit, and suggested direction (increase/maintain/reduce) derived from score bands.
    """
    guide = _GUIDE.get(pillar_slug, {})
    if not guide:
        return "behavior_context: []"
    lines = ["behavior_context: Each item below lists the key behaviors within this pillar. Use these to generate practical, habit-based Key Results."]
    for key, meta in guide.items():
        score = concept_scores.get(key)
        # simple bands: <70 low, 70-89 medium, >=90 high
        if score is None:
            direction = "increase" if meta.get("low") else "maintain"
            band = "unknown"
        else:
            if score < 70:
                direction, band = meta.get("low", "increase"), "low"
            elif score >= 90:
                direction, band = meta.get("high", "maintain"), "high"
            else:
                # medium band: small progression or maintain based on direction preference
                direction, band = ("increase" if meta.get("low") == "increase" else "maintain", "medium")
        label = meta.get("label", key)
        unit  = meta.get("unit", "")
        lines.append(
            f"- {key}: label='{label}', unit='{unit}', score={score}, band='{band}', direction='{direction}', "
            f"tip='Suggest realistic habits to {direction} this area (e.g., small weekly/daily actions using the given unit).'"
        )
    return "\n".join(lines)

def _fallback_structured_okr(pillar_slug: str, pillar_score: float | None):
    # Deterministic minimal structure if LLM unavailable.
    delta = 10 if (pillar_score or 0) < 50 else 5
    obj = {
        "nutrition":  "Improve daily nutrition habits",
        "training":   "Improve training consistency and quality",
        "reflection": "Build a consistent reflection practice",
        "purpose":    "Strengthen daily purpose and values-aligned action",
        "resilience": "Strengthen stress recovery and emotional regulation",
        "recovery":   "Upgrade sleep and day-to-day recovery routines",
    }.get(pillar_slug, "Improve key behaviours for this pillar")
    fallback_by_pillar = {
        "nutrition": [
            {"kr_key": "fruit_veg_step", "description": "Increase fruit and vegetable portions with one extra serving daily.", "concept_key": "fruit_veg"},
            {"kr_key": "hydration_step", "description": "Improve hydration consistency across the day.", "concept_key": "hydration"},
            {"kr_key": "processed_food_step", "description": "Reduce ultra-processed food frequency with one whole-food swap per day.", "concept_key": "processed_food"},
        ],
        "training": [
            {"kr_key": "cardio_step", "description": "Add one additional cardio session per week.", "concept_key": "cardio_frequency"},
            {"kr_key": "strength_step", "description": "Add one additional strength session per week.", "concept_key": "strength_training"},
            {"kr_key": "mobility_step", "description": "Add one mobility session per week.", "concept_key": "flexibility_mobility"},
        ],
        "reflection": [
            {"kr_key": "awareness_step", "description": "Reflect on your thoughts, actions, or decisions on more days each week.", "concept_key": "self_awareness"},
            {"kr_key": "emotion_step", "description": "Pause to notice your emotional state on more days each week.", "concept_key": "emotional_awareness"},
            {"kr_key": "presence_step", "description": "Create one present and focused block on more days each week.", "concept_key": "mindfulness_presence"},
        ],
        "purpose": [
            {"kr_key": "meaning_step", "description": "Do one thing that makes the day feel meaningful or worthwhile.", "concept_key": "meaning_fulfilment"},
            {"kr_key": "direction_step", "description": "Choose one action that moves you closer to what matters most.", "concept_key": "direction_vision"},
            {"kr_key": "values_step", "description": "Choose one values-aligned action each day.", "concept_key": "values_alignment"},
        ],
        "resilience": [
            {"kr_key": "stress_step", "description": "Practice one short stress-recovery technique daily.", "concept_key": "stress_recovery"},
            {"kr_key": "emotion_step", "description": "Use one emotional regulation strategy on challenging days.", "concept_key": "emotional_regulation"},
            {"kr_key": "connection_step", "description": "Schedule one enjoyable or restorative action each week.", "concept_key": "positive_connection"},
        ],
        "recovery": [
            {"kr_key": "sleep_duration_step", "description": "Increase average nightly sleep duration with an earlier wind-down.", "concept_key": "sleep_duration"},
            {"kr_key": "bedtime_step", "description": "Keep a consistent bedtime on more nights each week.", "concept_key": "bedtime_consistency"},
            {"kr_key": "quality_step", "description": "Improve sleep quality with one recovery habit before bed.", "concept_key": "sleep_quality"},
        ],
    }
    return {
        "objective": obj,
        "krs": fallback_by_pillar.get(pillar_slug)
        or [
            {
                "kr_key": "habit_step",
                "description": "Take one practical habit step each week in this pillar.",
                "concept_key": None,
                "metric_label": "habit step",
                "unit": "per week",
                "baseline_num": None,
                "target_num": None,
                "score": None,
            }
        ],
    }

def _coerce_int_or_none(value: Any) -> int | None:
    try:
        if value is None:
            return None
        return int(value)
    except Exception:
        return None


def _row_has_state_signal(row: dict[str, Any]) -> bool:
    if row.get("value_num") is not None:
        return True
    if str(row.get("answer") or "").strip():
        return True
    if str(row.get("question") or "").strip():
        return True
    return False


def _dedupe_state_context_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Keep one row per concept_code and prefer rows with real Q/A/value data.
    This guards prompt size and avoids duplicate concept repeats in state_context.
    """
    by_code: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for row in rows:
        code = _normalize_concept_key(row.get("concept_code") or row.get("concept"))
        if not code:
            continue
        candidate = dict(row)
        candidate["concept_code"] = code
        if not str(candidate.get("concept") or "").strip():
            candidate["concept"] = code
        current = by_code.get(code)
        if current is None:
            by_code[code] = candidate
            order.append(code)
            continue
        if _row_has_state_signal(candidate) or not _row_has_state_signal(current):
            by_code[code] = candidate

    out: list[dict[str, Any]] = []
    for code in order:
        row = by_code[code]
        if not _row_has_state_signal(row):
            continue
        out.append(row)
    return out


def _resolve_state_context_run_id(
    session: "Session", *, user_id: int, run_id: int | None, pillar_slug: str
) -> int | None:
    """
    Resolve a safe run scope for state_context.
    Priority:
    1) explicit run_id
    2) latest PillarResult.run_id for this user/pillar
    3) latest UserConceptState.run_id for this user/pillar
    """
    requested = _coerce_int_or_none(run_id)
    if requested is not None:
        return requested

    try:
        row = (
            session.query(PillarResult.run_id)
            .filter(
                PillarResult.user_id == user_id,
                PillarResult.pillar_key == pillar_slug,
                PillarResult.run_id.isnot(None),
            )
            .order_by(PillarResult.id.desc())
            .first()
        )
        inferred = _coerce_int_or_none(row[0] if row else None)
        if inferred is not None:
            return inferred
    except Exception:
        pass

    try:
        row = (
            session.query(UserConceptState.run_id)
            .join(Concept, UserConceptState.concept_id == Concept.id)
            .filter(
                UserConceptState.user_id == user_id,
                Concept.pillar_key == pillar_slug,
                UserConceptState.run_id.isnot(None),
            )
            .order_by(UserConceptState.id.desc())
            .first()
        )
        return _coerce_int_or_none(row[0] if row else None)
    except Exception:
        return None


def _build_state_context_from_models(session: "Session", *, user_id: int, run_id: int | None, pillar_slug: str) -> list[dict]:
    """
    Pull rows from user_concept_state for one user+run+pillar and return one
    normalized row per concept.
    Returns: list of {concept, question, answer, unit, min_val, max_val}
    """
    rows_out: list[dict[str, Any]] = []
    effective_run_id = _resolve_state_context_run_id(
        session, user_id=user_id, run_id=run_id, pillar_slug=pillar_slug
    )
    if effective_run_id is None:
        _baseline_debug(
            "state_context_missing_run_scope",
            {"user_id": user_id, "pillar": pillar_slug, "requested_run_id": run_id},
        )
        return []
    try:
        q = (
            session.query(UserConceptState, Concept)
            .join(Concept, UserConceptState.concept_id == Concept.id)
            .filter(UserConceptState.user_id == user_id)
            .filter(Concept.pillar_key == pillar_slug)
            .filter(UserConceptState.run_id == effective_run_id)
            .order_by(UserConceptState.id.asc())
        )
        for st, c in q.all():
            notes = getattr(st, "notes", {}) or {}
            parsed_val = None
            parsed_unit = ""
            if isinstance(notes, dict):
                pv = notes.get("parsed_value")
                if isinstance(pv, dict):
                    parsed_val = pv.get("value")
                    parsed_unit = pv.get("unit") or ""
            rows_out.append(
                {
                    "concept": c.code or c.name,
                    "concept_code": _normalize_concept_key(c.code) or _normalize_concept_key(c.name),
                    "question": st.question or "",
                    "answer": st.answer or "",
                    "unit": parsed_unit or "",
                    "min_val": c.zero_score,
                    "max_val": c.max_score,
                    "value_num": parsed_val,
                }
            )
        return _dedupe_state_context_rows(rows_out)
    except Exception:
        # Fallback raw SQL (tolerant to small naming differences)
        params = {"uid": user_id, "rid": effective_run_id, "pillar": pillar_slug}
        sql = """
            SELECT c.pillar_key,
                   COALESCE(c.code, c.name)           AS concept_key,
                   COALESCE(ucs.question, '')         AS question_text,
                   COALESCE(ucs.answer, '')           AS answer_text,
                   COALESCE(c.zero_score, NULL)       AS min_val,
                   COALESCE(c.max_score,  NULL)       AS max_val,
                   ucs.notes                          AS notes_json
            FROM user_concept_state ucs
            JOIN concepts c ON ucs.concept_id = c.id
            WHERE ucs.user_id = :uid
              AND ucs.run_id = :rid
              AND c.pillar_key = :pillar
            ORDER BY ucs.id ASC
        """
        try:
            rs = session.execute(_sql_text(sql), params)
            for r in rs:
                concept_key = r["concept_key"] or (r["question_text"] or "")
                norm_code = _normalize_concept_key(concept_key)
                notes_obj = r["notes_json"]
                parsed_val = None
                parsed_unit = ""
                if isinstance(notes_obj, dict):
                    pv = notes_obj.get("parsed_value")
                elif isinstance(notes_obj, str) and notes_obj.strip():
                    try:
                        notes_dict = json.loads(notes_obj)
                        pv = notes_dict.get("parsed_value") if isinstance(notes_dict, dict) else None
                    except Exception:
                        pv = None
                else:
                    pv = None
                if isinstance(pv, dict):
                    parsed_val = pv.get("value")
                    parsed_unit = pv.get("unit") or ""

                rows_out.append(
                    {
                        "concept": concept_key,
                        "concept_code": norm_code,
                        "question": r["question_text"] or "",
                        "answer": r["answer_text"] or "",
                        "unit": parsed_unit or "",
                        "min_val": r["min_val"],
                        "max_val": r["max_val"],
                        "value_num": parsed_val,
                    }
                )
        except Exception:
            pass
        return _dedupe_state_context_rows(rows_out)


def _answers_from_state_context(rows: list[dict]) -> dict[str, float]:
    def _normalize_state_answer(concept: str, value: float, unit: str, answer: str) -> float:
        """
        Keep concept-level state answers aligned to canonical KR units.
        Hydration KRs are stored in L/day, so convert common alternatives.
        """
        c = _normalize_concept_key(concept)
        u = (unit or "").strip().lower()
        a = (answer or "").strip().lower()
        if c == "hydration":
            if "ml" in u or "ml" in a:
                return value / 1000.0
            if "glass" in u or "glasses" in a or "glass" in a:
                return value * 0.25
        return value

    out: dict[str, float] = {}
    for row in rows:
        concept = _normalize_concept_key(row.get("concept_code") or row.get("concept"))
        if not concept:
            _baseline_debug("missing_concept_code", row)
            continue
        row_unit = str(row.get("unit") or "")
        row_answer = str(row.get("answer") or "")
        val = row.get("value_num")
        if val is not None:
            try:
                parsed = float(val)
                out[concept] = _normalize_state_answer(concept, parsed, row_unit, row_answer)
                continue
            except Exception as exc:
                _baseline_debug("value_num_cast_failed", {"concept": concept, "value": val, "err": str(exc)})
        ans = row.get("answer") or ""
        try:
            nums = _infer_numbers_from_text(ans)
            if nums:
                parsed = nums[-1]
                out[concept] = _normalize_state_answer(concept, parsed, row_unit, row_answer)
            else:
                _baseline_debug("no_numeric_in_answer", {"concept": concept, "answer": ans})
        except Exception as exc:
            _baseline_debug("infer_numbers_error", {"concept": concept, "answer": ans, "err": str(exc)})
            continue
    return out

def make_structured_okr_llm(
    pillar_slug: str,
    pillar_score: float | None,
    concept_scores: Dict[str, float] | None = None,
    *,
    model: Optional[str] = None,
    temperature: float = 0.2,
    qa_context: Optional[List[Dict[str, str]]] = None,
    state_context: Optional[List[Dict[str, str]]] = None,
    pillar_preference: Optional[str] = None,
    psych_profile: Optional[dict] = None,
    audit_context: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Returns a dict:
      { "objective": str, "krs": [ {kr_key, description, metric_label, unit, baseline_num, target_num, score}, ... ] }
    In RAW mode (OKR_RAW_FROM_LLM=1), there is NO fallback or numeric scaffolding — errors will raise.
    """
    concept_scores = concept_scores or {}
    mdl = model or DEFAULT_OKR_MODEL
    req_temp = _resolve_okr_temperature(mdl, temperature)
    kr_not_needed_threshold = _kr_not_needed_threshold()
    audit_payload = {
        "pillar": pillar_slug,
        "model": mdl,
        "temperature_requested": temperature,
        "temperature_effective": req_temp,
        "kr_not_needed_threshold": kr_not_needed_threshold,
        "mode": "structured_json",
        **(audit_context or {}),
    }
    _okr_audit("okr_llm_call", payload=audit_payload)
    if not _client:
        if OKR_RAW_FROM_LLM:
            raise RuntimeError("LLM client unavailable and OKR_RAW_FROM_LLM=1 (no fallback).")
        _okr_audit("okr_llm_fallback", status="warn", payload={**audit_payload, "reason": "client_unavailable"})
        return _fallback_structured_okr(pillar_slug, pillar_score)

    # Build behavior context (kept) + Q&A from user_con_pt_state (with bounds)
    context_block = _behavior_context_block(pillar_slug, concept_scores)
    
    # Prefer precise state context (includes bounds)
    st_rows = state_context or []
    if st_rows:
        st_lines = ["state_context:  # from user_concept_state; includes bounds from Concept.zero_score/max_score"]
        for row in st_rows[:30]:  # cap length defensively
            concept  = (row.get("concept") or "").strip()
            q_text   = (row.get("question") or "").strip().replace("\n", " ")
            a_text   = (row.get("answer") or "").strip().replace("\n", " ")
            unit     = (row.get("unit") or "").strip()
            min_v    = row.get("min_val")
            max_v    = row.get("max_val")
            bounds   = []
            if min_v is not None: bounds.append(f"zero_score={min_v}")
            if max_v is not None: bounds.append(f"max_score={max_v}")
            if min_v is not None and max_v is not None and min_v > max_v:
                bounds.append("direction=lower_is_better")
            bounds_s = ", ".join(bounds)
            unit_s   = f", unit={unit}" if unit else ""
            meta_s   = f" ({bounds_s}{unit_s})" if (bounds_s or unit_s) else ""
            st_lines.append(f"- concept: {concept}\n  question: \"{q_text}\"\n  answer: \"{a_text}\"\n  meta: \"{meta_s}\"")
        state_block = "\n".join(st_lines)
    else:
        state_block = "state_context: []"
    state_answers = _answers_from_state_context(st_rows)

    psych_block = ""
    if psych_profile:
        import json as _json
        pp = {
            "section_averages": psych_profile.get("section_averages"),
            "flags": psych_profile.get("flags"),
            "parameters": psych_profile.get("parameters"),
        }
        psych_block = f"psych_profile: {_json.dumps(pp, ensure_ascii=False)}\n"

    # (Optional) keep the simpler qa_context for transparency, if present
    qa_rows = qa_context or []
    if qa_rows and not st_rows:
        qa_lines = ["qa_context:"]
        for row in qa_rows[:20]:
            concept = (row.get("concept") or "").strip()
            question = (row.get("question") or "").strip().replace("\n", " ")
            answer = (row.get("answer") or "").strip().replace("\n", " ")
            qa_lines.append(f"- concept: {concept}\n  question: \"{question}\"\n  answer: \"{answer}\"")
        qa_block = "\n".join(qa_lines)
    else:
        qa_block = "qa_context: []"

    focus_line = ""
    if pillar_preference:
        focus_line = f"user_focus: \"{pillar_preference.strip()}\""
    user_rules_text = (
        "- Base the Objective and ALL Key Results on the user's answers in state_context (prefer) or qa_context if state_context is empty.\n"
        "- Where bounds are given (min/max or unit), set realistic targets within bounds; do NOT exceed max. Respect units.\n"
        "- Write ONE objective focused on the main gaps implied by the answers.\n"
        "- Return 2–4 Key Results that are weekly/daily habits with concrete units (sessions/week, portions/day, L/day, nights/week, days/week).\n"
        "- Forbidden in KR text: 'score', 'adherence', 'priority action(s)'. Use behaviors and units instead.\n"
        "- Prefer small, realistic progressions derived from the stated answers (e.g., from '1 session/week' move to '3 sessions/week').\n"
        f"- Score-band omission rule: if concept score is >= {kr_not_needed_threshold:.0f}, treat it as high and do NOT include a KR for that concept.\n"
        "- If concept score is 70–89, include only when there is a clear, practical improvement opportunity.\n"
        "- If concept score is <70, prioritize including a KR unless data is missing.\n"
        "- DO NOT include a Key Result if the user is already at the recommended level or no improvement is needed; fewer KRs are preferred over maintenance targets.\n"
        "- Do NOT propose improvements for concepts already scoring ~100; focus on concepts materially below the top score.\n"
        "- Keep KR description as the behavior statement only; put numbers in baseline_num/target_num fields.\n"
        "- Reuse the units mentioned in the user's answers (state_context meta); do not switch to different units like percentages if the question used days/week or portions/day.\n"
        "Return JSON only. Do not include markdown or code fences."
    )

    # Default structured OKR prompt if no template exists yet.
    default_task_text = STRUCTURED_OKR_SYSTEM_RAW if OKR_FORCE_RAW else PRACTICAL_OKR_SYSTEM
    user_msg = (
        f"pillar: {pillar_slug}\n"
        f"{context_block}\n"
        f"{state_block}\n"
        f"{qa_block}\n"
        f"{focus_line}\n"
        f"{psych_block}"
        "Rules:\n"
        f"{user_rules_text}"
    )
    system_msg = default_task_text
    prompt_blocks_for_log: dict[str, str] | None = None
    block_order_for_log: list[str] | None = None
    prompt_variant_for_log = "assessment_okr_structured"

    # Template-driven assembly for assessment_okr_structured instructions.
    template_user_id = None
    try:
        uid_raw = (audit_context or {}).get("user_id") if isinstance(audit_context, dict) else None
        template_user_id = int(uid_raw) if uid_raw is not None else None
    except Exception:
        template_user_id = None

    if template_user_id:
        try:
            assembly = build_prompt(
                "assessment_okr_structured",
                user_id=template_user_id,
                coach_name="Coach",
                user_name="User",
                locale="UK",
                pillar_slug=pillar_slug,
                behavior_context=context_block,
                state_context=state_block,
                qa_context=qa_block,
                focus_line=focus_line,
                psych_block=psych_block,
                default_task=default_task_text,
                default_rules=user_rules_text,
            )
            prompt_blocks_for_log = {**assembly.blocks, **(assembly.meta or {})}
            block_order_for_log = assembly.block_order
            prompt_variant_for_log = assembly.variant or prompt_variant_for_log

            system_parts: list[str] = []
            for key in ("system", "locale", "task"):
                val = (assembly.blocks or {}).get(key)
                if isinstance(val, str) and val.strip():
                    system_parts.append(val.strip())
            if system_parts:
                system_msg = "\n".join(system_parts)

            user_parts: list[str] = []
            ordered_keys = [k for k in (assembly.block_order or []) if k not in {"system", "locale", "task"}]
            for key in ordered_keys:
                val = (assembly.blocks or {}).get(key)
                if isinstance(val, str) and val.strip():
                    user_parts.append(val.strip())
            if not user_parts:
                fallback_user = (assembly.blocks or {}).get("okr")
                if isinstance(fallback_user, str) and fallback_user.strip():
                    user_parts.append(fallback_user.strip())
            if user_parts:
                user_msg = "\n".join(user_parts)
        except Exception as e:
            _baseline_debug(
                "okr_structured_prompt_template_fallback",
                {"pillar": pillar_slug, "user_id": template_user_id, "err": repr(e)},
            )

    import json as _json
    messages = [
        {"role": "system", "content": system_msg},
        {"role": "user", "content": user_msg},
    ]
    prompt_text = _json.dumps(messages, ensure_ascii=False)
    raw = ""
    llm_started_at = time.perf_counter()
    llm_duration_ms: int | None = None
    usage_request_id: str | None = None
    try:
        resp = _client.chat.completions.create(
            model=mdl,
            temperature=req_temp,
            response_format={"type": "json_object"},
            messages=messages,
        )
        llm_duration_ms = int((time.perf_counter() - llm_started_at) * 1000)
        from .ai_usage import record_llm_response

        usage_request_id = record_llm_response(
            resp, user_id=(audit_context or {}).get("user_id") if isinstance(audit_context, dict) else None,
            model=mdl, touchpoint="assessment_okr_structured", prompt_text=prompt_text,
            duration_ms=llm_duration_ms,
        )
        raw = (resp.choices[0].message.content or "").strip()
        # Guard: strip common markdown fences if present
        if raw.startswith("```"):
            raw = raw.strip().lstrip("`").rstrip("`")
            if raw.lower().startswith("json"):
                raw = raw[4:].lstrip()
        import json, re
        try:
            data = json.loads(raw)
        except Exception as e_primary:
            # Rescue: extract the first top-level JSON object for models that wrap output
            m = re.search(r"\{(?:[^{}]|(?R))*\}", raw, re.S)
            if m:
                data = json.loads(m.group(0))
            else:
                raise e_primary
        # Minimal schema checks
        if not isinstance(data, dict): raise ValueError("not an object")
        if "objective" not in data or "krs" not in data: raise ValueError("missing keys")
        if not isinstance(data["krs"], list) or len(data["krs"]) == 0: raise ValueError("empty krs")
        # Normalize KR fields (accept string or object)
        normalized_krs = []
        for i, kr in enumerate(data["krs"]):
            if isinstance(kr, str):
                desc = kr.strip()
                normalized_krs.append({
                    "kr_key": f"KR{i+1}",
                    "description": desc,
                    "metric_label": None,
                    "unit": None,
                    "baseline_num": None,
                    "target_num": None,
                    "score": None,
                    "concept_key": None,
                })
            elif isinstance(kr, dict):
                desc_raw = (
                    kr.get("description")
                    or kr.get("text")
                    or kr.get("label")
                    or kr.get("name")
                )
                desc_val = str(desc_raw).strip() if desc_raw is not None else ""
                normalized_krs.append({
                    "kr_key": (kr.get("kr_key") or f"KR{i+1}"),
                    "description": desc_val,
                    "metric_label": kr.get("metric_label"),
                    "unit": kr.get("unit"),
                    "baseline_num": kr.get("baseline_num"),
                    "target_num": kr.get("target_num"),
                    "score": kr.get("score"),
                    "concept_key": kr.get("concept_key"),
                })
            else:
                # Fallback for unexpected types: coerce to string description
                normalized_krs.append({
                    "kr_key": f"KR{i+1}",
                    "description": str(kr),
                    "metric_label": None,
                    "unit": None,
                    "baseline_num": None,
                    "target_num": None,
                    "score": None,
                    "concept_key": None,
                })
        missing_baseline = [
            (kr.get("kr_key") or f"KR{i+1}")
            for i, kr in enumerate(normalized_krs)
            if _safe_float(kr.get("baseline_num")) is None
        ]
        missing_target = [
            (kr.get("kr_key") or f"KR{i+1}")
            for i, kr in enumerate(normalized_krs)
            if _safe_float(kr.get("target_num")) is None
        ]
        missing_both = sorted(set(missing_baseline).intersection(set(missing_target)))
        missing_meta = {
            **(audit_payload or {}),
            **({"ai_usage_request_id": usage_request_id} if usage_request_id else {}),
            "structured_kr_count_raw": len(normalized_krs),
            "missing_baseline_count_raw": len(missing_baseline),
            "missing_target_count_raw": len(missing_target),
            "missing_both_count_raw": len(missing_both),
            "missing_baseline_kr_keys_raw": missing_baseline,
            "missing_target_kr_keys_raw": missing_target,
            "missing_both_kr_keys_raw": missing_both,
        }
        if missing_baseline or missing_target:
            _baseline_debug(
                "okr_llm_missing_fields_pre_repair",
                {
                    "pillar": pillar_slug,
                    "missing_baseline_count_raw": len(missing_baseline),
                    "missing_target_count_raw": len(missing_target),
                    "missing_both_count_raw": len(missing_both),
                    "missing_baseline_kr_keys_raw": missing_baseline,
                    "missing_target_kr_keys_raw": missing_target,
                },
            )
        _log_structured_okr_prompt(
            user_id=(audit_context or {}).get("user_id") if isinstance(audit_context, dict) else None,
            prompt_text=prompt_text,
            response_text=raw,
            model_name=mdl,
            duration_ms=llm_duration_ms,
            context_meta=missing_meta,
            prompt_blocks=prompt_blocks_for_log,
            block_order=block_order_for_log,
            prompt_variant=prompt_variant_for_log,
        )

        data["krs"] = [
            _ensure_kr_actionable(
                pillar_slug,
                _enrich_kr_defaults(pillar_slug, kr, concept_scores or {}, state_answers),
                concept_scores or {},
            )
            for kr in normalized_krs
        ]
        _sanitize_kr_phrasing(pillar_slug, data)
        # Store EXACTLY what we sent to the LLM (no footer, no mutation)
        data["prompt_text"] = prompt_text
        _okr_audit(
            "okr_llm_success",
            payload={
                **audit_payload,
                "kr_count": len(data.get("krs", []) or []),
                "has_objective": bool((data.get("objective") or "").strip()),
            },
        )
        return data
    except Exception as e:
        if llm_duration_ms is None:
            llm_duration_ms = int((time.perf_counter() - llm_started_at) * 1000)
        _log_structured_okr_prompt(
            user_id=(audit_context or {}).get("user_id") if isinstance(audit_context, dict) else None,
            prompt_text=prompt_text,
            response_text=raw,
            model_name=mdl,
            duration_ms=llm_duration_ms,
            context_meta={
                **(audit_payload or {}),
                "structured_parse_or_call_error": repr(e),
                **({"ai_usage_request_id": usage_request_id} if usage_request_id else {}),
            },
            prompt_blocks=prompt_blocks_for_log,
            block_order=block_order_for_log,
            prompt_variant=prompt_variant_for_log,
        )
        _okr_audit("okr_llm_error", status="error", payload=audit_payload, error=repr(e))
        # Debug: show why we are falling back (parse/model errors)
        try:
            _preview = (raw[:240] if isinstance(raw, str) else str(raw)[:240]).replace("\n", " ")
        except Exception:
            _preview = "<unavailable>"
        print(f"[OKR][LLM] parse_or_call_error pillar={pillar_slug} err={e} raw_preview=\"{_preview}\"")
        if OKR_RAW_FROM_LLM:
            # No fallback in raw mode — surface the error
            raise
        _okr_audit("okr_llm_fallback", status="warn", payload={**audit_payload, "reason": "parse_or_call_error"})
        data = _fallback_structured_okr(pillar_slug, pillar_score)
        # Store EXACTLY what we intended to send (even though we fell back)
        data["prompt_text"] = prompt_text
        data["krs"] = [
            _ensure_kr_actionable(
                pillar_slug,
                _enrich_kr_defaults(pillar_slug, kr, concept_scores or {}, state_answers),
                concept_scores or {},
            )
            for kr in data.get("krs", [])
        ]
        _sanitize_kr_phrasing(pillar_slug, data)
        return data



# ------------------------------------------------------------------------------
# PERSISTENCE LAYER (uses SQLAlchemy models from app.models)
# ------------------------------------------------------------------------------

from sqlalchemy.orm import Session
from sqlalchemy import and_, func

# Import your ORM classes (must exist in app.models)
from app.models import (
    OKRCycle, OKRObjective, OKRKeyResult, OKRKrEntry, OKRKrHabitStep, PillarResult,
    # AssessSession, User  # referenced by ForeignKeys in models.py
)

DEFAULT_PILLAR_WEIGHTS = {"nutrition": 0.30, "training": 0.40, "resilience": 0.30}

def _quarter_for(dt: datetime) -> str:
    return f"Q{((dt.month - 1) // 3) + 1}"

def _quarter_bounds(year: int, quarter: str):
    q = int(quarter[1])
    start_month = (q - 1) * 3 + 1
    end_month   = start_month + 2
    start = datetime(year, start_month, 1, 0, 0, 0, tzinfo=timezone.utc)
    last_day = monthrange(year, end_month)[1]
    end = datetime(year, end_month, last_day, 23, 59, 59, tzinfo=timezone.utc)
    return start, end

def _next_sunday_after(dt: datetime) -> datetime:
    """Return midnight (UTC) on the current/next Sunday (if already Sunday, use today)."""
    base_date = dt.date()
    delta = (6 - base_date.weekday()) % 7  # Monday=0, Sunday=6
    sunday = base_date + timedelta(days=delta)
    return datetime(sunday.year, sunday.month, sunday.day, 0, 0, 0, tzinfo=timezone.utc)


def ensure_cycle(session: Session, anchor: Optional[datetime] = None) -> OKRCycle:
    """
    Ensure an OKR cycle exists. Anchor to the current/next Sunday (same-day if Sunday) and run for roughly 90 days (13 weeks).
    """
    anchor   = anchor or datetime.now(timezone.utc)
    start    = _next_sunday_after(anchor)
    end      = start + timedelta(days=89)  # ~13 weeks
    year     = start.year
    quarter  = _quarter_for(start)

    cycle = (
        session.query(OKRCycle)
        .filter(OKRCycle.year == year, OKRCycle.quarter == quarter)
        .first()
    )
    if cycle:
        return cycle

    cycle = OKRCycle(
        year=year,
        quarter=quarter,
        title=f"FY{year} {quarter}",
        starts_on=start,
        ends_on=end,
        pillar_weights=DEFAULT_PILLAR_WEIGHTS,
    )
    session.add(cycle)
    session.flush()  # obtain cycle.id
    return cycle

def upsert_objective_from_pillar(
    session: Session,
    *,
    user_id: int,
    assess_session_id: int,
    pillar_result_id: int,
    pillar_key: str,
    pillar_score: float | None,
    advice_text: str | None = None,
    llm_prompt: Optional[str] = None,
) -> OKRObjective:
    """
    Create or update the OKR Objective for this user/pillar in the current quarter,
    linking back to the assessment session and specific pillar result.
    """
    # Anchor cycle to the assessment session creation time if available
    anchor_dt = None
    if assess_session_id:
        sess = session.query(AssessSession).filter(AssessSession.id == assess_session_id).one_or_none()
        anchor_dt = getattr(sess, "created_at", None)
    cycle = ensure_cycle(session, anchor_dt or datetime.now(timezone.utc))

    # 1) Try exact lineage idempotency
    obj = (
        session.query(OKRObjective)
        .filter(
            and_(
                OKRObjective.cycle_id == cycle.id,
                OKRObjective.owner_user_id == user_id,
                OKRObjective.pillar_key == pillar_key,
                OKRObjective.source_pillar_id == pillar_result_id,
            )
        )
        .first()
    )

    # 2) Fall back to "same user/pillar in this quarter"
    if obj is None:
        obj = (
            session.query(OKRObjective)
            .filter(
                and_(
                    OKRObjective.cycle_id == cycle.id,
                    OKRObjective.owner_user_id == user_id,
                    OKRObjective.pillar_key == pillar_key,
                )
            )
            .order_by(OKRObjective.id.desc())
            .first()
        )

    if obj is None:
        obj = OKRObjective(
            cycle_id=cycle.id,
            pillar_key=pillar_key,
            objective=advice_text or f"Improve {pillar_key}",
            owner_user_id=user_id,
            source_assess_session_id=assess_session_id,
            source_pillar_id=pillar_result_id,
            overall_score=pillar_score,
            weight=1.0,
            llm_prompt=llm_prompt,
        )
        session.add(obj)
        session.flush()
    else:
        if advice_text:
            obj.objective = advice_text
        obj.overall_score = pillar_score
        # Always point lineage to the latest assessment that refreshed this objective.
        obj.source_assess_session_id = assess_session_id
        obj.source_pillar_id = pillar_result_id
        if llm_prompt is not None:
            obj.llm_prompt = llm_prompt
        session.flush()

    # Remove any older objectives for the same quarter/user/pillar so only the latest set remains
    session.query(OKRObjective)\
        .filter(
            OKRObjective.cycle_id == cycle.id,
            OKRObjective.owner_user_id == user_id,
            OKRObjective.pillar_key == pillar_key,
            OKRObjective.id != obj.id,
        )\
        .delete(synchronize_session=False)
    session.flush()

    return obj

def upsert_kr(
    session: Session,
    *,
    objective_id: int,
    kr_key: Optional[str],
    description: str,
    metric_label: Optional[str] = None,
    unit: Optional[str] = None,
    baseline_num: Optional[float] = None,
    target_num: Optional[float] = None,
    actual_num: Optional[float] = None,
    score: Optional[float] = None,
    weight: float = 1.0,
    status: str = "active",
    notes: Optional[str] = None,
    add_progress_entry: bool = False,
    progress_note: Optional[str] = None,
    progress_source: Optional[str] = "system",
) -> OKRKeyResult:
    """
    Create or update a KR under an objective.
      Match order:
        1) (objective_id, kr_key) if kr_key provided
        2) (objective_id, description) as a fallback
    """
    kr_key_slug = _slug32(kr_key) if kr_key else None
    kr = None
    if kr_key:
        kr = (
            session.query(OKRKeyResult)
            .filter(
                and_(
                    OKRKeyResult.objective_id == objective_id,
                    OKRKeyResult.kr_key == kr_key_slug,
                )
            )
            .first()
        )
    if kr is None:
        kr = (
            session.query(OKRKeyResult)
            .filter(
                and_(
                    OKRKeyResult.objective_id == objective_id,
                    OKRKeyResult.description == description,
                )
            )
            .first()
        )

    if kr is None:
        kr = OKRKeyResult(
            objective_id=objective_id,
            kr_key=kr_key_slug,
            description=description,
            metric_label=metric_label,
            unit=unit,
            baseline_num=baseline_num,
            target_num=target_num,
            actual_num=actual_num,
            score=score,
            weight=weight,
            status=status,
            notes=notes,
        )
        session.add(kr)
        session.flush()
    else:
        kr.description  = description or kr.description
        kr.metric_label = metric_label
        kr.unit         = unit
        if baseline_num is not None: kr.baseline_num = baseline_num
        if target_num   is not None: kr.target_num   = target_num
        if actual_num   is not None: kr.actual_num   = actual_num
        if score        is not None: kr.score        = score
        if weight       is not None: kr.weight       = weight
        kr.status = status or kr.status
        kr.notes  = notes
        session.flush()

    # Optional progress entry
    if add_progress_entry and (actual_num is not None or progress_note):
        entry = OKRKrEntry(
            key_result_id=kr.id,
            actual_num=actual_num,
            note=progress_note,
            source=progress_source,
        )
        session.add(entry)
        session.flush()

    return kr

def recompute_objective_score_from_krs(session: Session, objective_id: int) -> Optional[float]:
    """Weighted average of KR scores for the objective (None if no scored KRs)."""
    rows = (
        session.query(OKRKeyResult.score, OKRKeyResult.weight)
        .filter(OKRKeyResult.objective_id == objective_id)
        .all()
    )
    if not rows:
        return None
    num, den = 0.0, 0.0
    for s, w in rows:
        if s is None or w is None or w == 0:
            continue
        num += float(s) * float(w)
        den += float(w)
    return round(num / den, 2) if den > 0 else None


def _week1_habit_step_text(kr: OKRKeyResult) -> str:
    desc = (getattr(kr, "description", None) or "").strip().rstrip(".")
    if not desc:
        return "Do one simple step toward this KR on two days this week."
    return f"Do one simple step toward this KR on two days this week: {desc}."


def _extract_json_obj(raw_text: str) -> dict | None:
    raw = (raw_text or "").strip()
    if not raw:
        return None
    if raw.startswith("```"):
        raw = raw.strip().lstrip("`").rstrip("`")
        if raw.lower().startswith("json"):
            raw = raw[4:].lstrip()
    try:
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else None
    except Exception:
        pass
    start = raw.find("{")
    end = raw.rfind("}")
    if start == -1 or end <= start:
        return None
    try:
        obj = json.loads(raw[start : end + 1])
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


def _parse_initial_habit_steps(raw_text: str, allowed_kr_ids: set[int]) -> dict[int, str]:
    data = _extract_json_obj(raw_text)
    if not data:
        return {}
    rows = data.get("habit_steps")
    if not isinstance(rows, list):
        return {}
    out: dict[int, str] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        raw_kr_id = row.get("kr_id")
        raw_step = row.get("step_text")
        try:
            kr_id = int(raw_kr_id)
        except Exception:
            continue
        if kr_id not in allowed_kr_ids:
            continue
        step_text = " ".join(str(raw_step or "").split()).strip()
        if not step_text:
            continue
        out[kr_id] = step_text
    return out


def _generate_initial_habit_steps(
    *,
    user_id: int,
    krs: list[OKRKeyResult],
    week_no: int,
) -> dict[int, str]:
    if not user_id or not krs:
        return {}
    payload: list[dict[str, Any]] = []
    allowed_kr_ids: set[int] = set()
    for kr in krs:
        if not getattr(kr, "id", None):
            continue
        kr_id = int(kr.id)
        allowed_kr_ids.add(kr_id)
        objective = getattr(kr, "objective", None)
        payload.append(
            {
                "id": kr_id,
                "pillar": (getattr(objective, "pillar_key", None) or "").strip().lower(),
                "description": (getattr(kr, "description", None) or "").strip(),
                "unit": getattr(kr, "unit", None),
                "baseline_num": getattr(kr, "baseline_num", None),
                "target_num": getattr(kr, "target_num", None),
            }
        )
    if not payload:
        return {}
    timeout_raw = (os.getenv("INITIAL_HABIT_STEPS_LLM_TIMEOUT_SECONDS") or "").strip()
    try:
        timeout_seconds = float(timeout_raw) if timeout_raw else 40.0
    except Exception:
        timeout_seconds = 40.0
    timeout_seconds = max(1.0, timeout_seconds)
    try:
        prompt_assembly = build_prompt(
            "initial_habit_steps_generator",
            user_id=user_id,
            coach_name="Coach",
            user_name="User",
            locale="UK",
            week_no=week_no,
            krs=payload,
        )
        invoke_started = time.perf_counter()

        def _invoke_prompt() -> str:
            return run_llm_prompt(
                prompt_assembly.text,
                user_id=user_id,
                touchpoint="initial_habit_steps_generator",
                prompt_variant=prompt_assembly.variant,
                task_label=prompt_assembly.task_label,
                prompt_blocks={**prompt_assembly.blocks, **(prompt_assembly.meta or {})},
                block_order=prompt_assembly.block_order,
                log=True,
            )

        executor = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="habit-steps-llm")
        future = executor.submit(_invoke_prompt)
        try:
            raw = future.result(timeout=timeout_seconds)
        except concurrent.futures.TimeoutError:
            elapsed_ms = int((time.perf_counter() - invoke_started) * 1000)
            print(
                f"[okr] WARN: initial habit-step generation timed out "
                f"user_id={user_id} timeout_s={timeout_seconds} elapsed_ms={elapsed_ms}"
            )
            return {}
        finally:
            executor.shutdown(wait=False, cancel_futures=True)
    except Exception as e:
        print(f"[okr] WARN: initial habit-step generation failed user_id={user_id} err={e}")
        return {}
    parsed = _parse_initial_habit_steps(str(raw or ""), allowed_kr_ids)
    if not parsed:
        print(f"[okr] WARN: initial habit-step generation returned no valid rows user_id={user_id}")
    return parsed


def seed_week1_habit_steps_for_assessment(
    session: Session,
    *,
    user_id: int,
    assess_session_id: int | None = None,
    run_id: int | None = None,
    week_no: int = 1,
) -> int:
    """
    Ensure week-1 habit steps exist for Nutrition KRs generated in an assessment.
    Non-destructive: if a KR already has any non-archived step for the target week, keep it.
    """
    if not user_id:
        return 0

    objective_ids: list[int] = []
    if assess_session_id:
        objective_ids = [
            int(row[0])
            for row in (
                session.query(OKRObjective.id)
                .filter(
                    OKRObjective.owner_user_id == user_id,
                    OKRObjective.source_assess_session_id == assess_session_id,
                )
                .all()
            )
            if row and row[0] is not None
        ]
    # Fallback: some legacy objectives may not have updated source_assess_session_id.
    if not objective_ids and run_id:
        objective_ids = [
            int(row[0])
            for row in (
                session.query(OKRObjective.id)
                .join(PillarResult, OKRObjective.source_pillar_id == PillarResult.id)
                .filter(
                    OKRObjective.owner_user_id == user_id,
                    PillarResult.run_id == run_id,
                )
                .all()
            )
            if row and row[0] is not None
        ]
    if not objective_ids:
        return 0

    nutrition_objective_ids = [
        int(row[0])
        for row in (
            session.query(OKRObjective.id)
            .filter(
                OKRObjective.id.in_(objective_ids),
                func.lower(OKRObjective.pillar_key) == "nutrition",
            )
            .all()
        )
        if row and row[0] is not None
    ]
    if not nutrition_objective_ids:
        return 0

    krs = (
        session.query(OKRKeyResult)
        .filter(
            OKRKeyResult.objective_id.in_(nutrition_objective_ids),
            OKRKeyResult.status == "active",
        )
        .all()
    )
    if not krs:
        return 0

    generated_steps = _generate_initial_habit_steps(user_id=user_id, krs=krs, week_no=week_no)
    seeded = 0
    for kr in krs:
        existing = (
            session.query(OKRKrHabitStep.id)
            .filter(
                OKRKrHabitStep.user_id == user_id,
                OKRKrHabitStep.kr_id == kr.id,
                OKRKrHabitStep.week_no == week_no,
                OKRKrHabitStep.status != "archived",
            )
            .first()
        )
        if existing:
            continue
        kr_id = int(getattr(kr, "id", 0) or 0)
        generated_step = generated_steps.get(kr_id)
        session.add(
            OKRKrHabitStep(
                user_id=user_id,
                kr_id=kr.id,
                weekly_focus_id=None,
                week_no=week_no,
                sort_order=0,
                step_text=generated_step or _week1_habit_step_text(kr),
                status="proposed",
                source="assessment_initial_habit_prompt" if generated_step else "assessment_auto",
            )
        )
        seeded += 1

    if seeded:
        session.flush()
    return seeded


# ──────────────────────────────────────────────────────────────────────────────
# Hotfix: non-transactional sync entrypoint used by generate_and_update_okrs_for_pillar
# Caller (assessor flow) controls commit/rollback; we only add()/flush().
# ──────────────────────────────────────────────────────────────────────────────
from typing import Optional, List, Dict, Any
from sqlalchemy.orm import Session

def sync_okrs_for_completed_pillar(
    session: Session,
    *,
    user_id: int,
    assess_session_id: int,
    pillar_result_id: int,
    pillar_key: str,
    pillar_score: Optional[float],
    advice_text: Optional[str],
    kr_specs: Optional[List[Dict[str, Any]]] = None,
    write_progress_entries: bool = False,
    llm_prompt: Optional[str] = None,
):
    """
    Ensure cycle, upsert objective (linked to user/session/pillar), upsert KRs (+ optional entries),
    recompute objective.overall_score from KR scores if present. No session.begin()/commit() here.
    """
    # 1) upsert objective
    obj = upsert_objective_from_pillar(
        session,
        user_id=user_id,
        assess_session_id=assess_session_id,
        pillar_result_id=pillar_result_id,
        pillar_key=pillar_key,
        pillar_score=pillar_score,
        advice_text=advice_text,
        llm_prompt=llm_prompt,
    )
    session.flush()

    # 2) upsert KRs
    if kr_specs:
        session.query(OKRKeyResult).filter(OKRKeyResult.objective_id == obj.id).delete(synchronize_session=False)
        session.flush()
        for spec in kr_specs:
            upsert_kr(
                session,
                objective_id=obj.id,
                kr_key=spec.get("kr_key"),
                description=spec["description"],
                metric_label=spec.get("metric_label"),
                unit=spec.get("unit"),
                baseline_num=spec.get("baseline_num"),
                target_num=spec.get("target_num"),
                actual_num=spec.get("actual_num"),
                score=spec.get("score"),
                weight=spec.get("weight", 1.0),
                status=spec.get("status", "active"),
                notes=spec.get("notes"),
                add_progress_entry=write_progress_entries or spec.get("add_progress_entry", False),
                progress_note=spec.get("progress_note"),
                progress_source=spec.get("progress_source", "assessment"),
            )
        session.flush()

    # 3) objective roll-up from KR scores (weighted)
    rollup = recompute_objective_score_from_krs(session, obj.id)
    if rollup is not None:
        obj.overall_score = rollup
        session.flush()

    return obj



def generate_and_update_okrs_for_pillar(
    session: Session,
    *,
    user_id: int,
    run_id: int | None = None,
    assess_session_id: int,
    pillar_result_id: int,
    pillar_key: str,
    pillar_score: float | None,
    concept_scores: Dict[str, float] | None = None,
    write_progress_entries: bool = True,
    quarter_label: Optional[str] = None,   # still used for the pretty text block below
) -> Dict[str, Any]:
    """
    1) Get structured OKR (objective + KRs) from LLM (strict JSON) with deterministic fallback.
    2) Persist cycle, objective, KRs (and optional KR entries).
    3) Also produce a pretty text block for UI.
    Returns: {"objective": OKRObjective, "okr_text": str, "okr_struct": dict}
    """
    # Ensure pillar_score is populated (fallback to DB if missing)
    if pillar_score is None:
        try:
            from app.models import PillarResult  # import here to avoid circulars at module load
            pr = session.get(PillarResult, pillar_result_id)
            if pr is not None:
                pillar_score = (
                    getattr(pr, "overall", None)
                    or getattr(pr, "score", None)
                    or getattr(pr, "pillar_score", None)
                )
        except Exception:
            pass

    # 1) Ask LLM for structured OKR
    run_id_for_pillar = _coerce_int_or_none(run_id)
    try:
        pr = session.get(PillarResult, pillar_result_id) if pillar_result_id else None
        pr_run_id = _coerce_int_or_none(getattr(pr, "run_id", None)) if pr is not None else None
        if pr_run_id is not None:
            run_id_for_pillar = pr_run_id
    except Exception:
        pass
    state_ctx = _build_state_context_from_models(session, user_id=user_id, run_id=run_id_for_pillar, pillar_slug=pillar_key)
    pref_value = None
    pref_key = PILLAR_PREF_KEYS.get(pillar_key)
    if pref_key:
        pref_row = (
            session.query(UserPreference.value)
            .filter(UserPreference.user_id == user_id, UserPreference.key == pref_key)
            .scalar()
        )
        if pref_row:
            pref_value = pref_row
    psych_profile = None
    try:
        prof = psych.latest_profile(user_id)
        if prof:
            psych_profile = {
                "section_averages": getattr(prof, "section_averages", None),
                "flags": getattr(prof, "flags", None),
                "parameters": getattr(prof, "parameters", None),
            }
    except Exception:
        psych_profile = None
    okr_struct = make_structured_okr_llm(
        pillar_slug=pillar_key,
        pillar_score=pillar_score,
        concept_scores=concept_scores or {},
        qa_context=None,                 # not required when state_context is present
        state_context=state_ctx,
        pillar_preference=pref_value,
        psych_profile=psych_profile,
        audit_context={
            "user_id": user_id,
            "run_id": run_id_for_pillar,
            "assess_session_id": assess_session_id,
            "pillar_result_id": pillar_result_id,
        },
    )
    state_answers = _answers_from_state_context(state_ctx or [])

    def _capitalise(text: Any) -> str:
        if text is None:
            return ""
        s = str(text).strip()
        if not s:
            return s
        return s[0].upper() + s[1:]

    okr_struct["objective"] = _capitalise(okr_struct.get("objective"))
    kr_not_needed_threshold = _kr_not_needed_threshold()
    normalised_krs: list = []
    for kr in okr_struct.get("krs", []) or []:
        if isinstance(kr, dict):
            norm = dict(kr)
            norm["description"] = _capitalise(norm.get("description"))
            normalised_krs.append(norm)
        else:
            normalised_krs.append(_capitalise(kr))
    processed_krs: list = []
    for kr in normalised_krs:
        if isinstance(kr, dict):
            kr = _ensure_kr_actionable(pillar_key, kr, concept_scores or {})
        base = kr.get("baseline_num")
        target = kr.get("target_num")
        ckey = _normalize_concept_key((kr.get("concept_key") or "").split(".")[-1])
        if not ckey and isinstance(kr, dict):
            guessed = _guess_concept_from_description(pillar_key, kr.get("description", ""))
            ckey = _normalize_concept_key(guessed)
            if ckey:
                kr["concept_key"] = ckey
        concept_score = None
        try:
            if ckey and ckey in (concept_scores or {}):
                concept_score = float(concept_scores.get(ckey))
        except Exception:
            concept_score = None
        # Deterministic omission: high-scoring concepts do not need a KR.
        if concept_score is not None and concept_score >= kr_not_needed_threshold:
            _baseline_debug(
                "skip_kr_high_score_threshold",
                {
                    "pillar": pillar_key,
                    "concept": ckey,
                    "score": concept_score,
                    "threshold": kr_not_needed_threshold,
                    "kr_key": kr.get("kr_key") if isinstance(kr, dict) else None,
                },
            )
            continue
        # Skip maintenance KRs (no delta) or concepts already at/near 100
        try:
            if base is not None and target is not None and abs(float(base) - float(target)) < 1e-6:
                continue
        except Exception:
            pass
        try:
            if ckey and ckey in (concept_scores or {}):
                sc = concept_scores.get(ckey)
                # For very high-score concepts, skip true maintenance only.
                if sc is not None and float(sc) >= 99 and base is not None and target is not None and abs(float(base) - float(target)) < 1e-6:
                    continue
        except Exception:
            pass
        if isinstance(kr, dict):
            kr["description"] = _compose_kr_description_from_values(pillar_key, kr)
        processed_krs.append(kr)
    # Remove duplicate concept KRs (most visible issue in training pillar).
    processed_krs = _dedupe_krs_by_concept(pillar_key, [kr for kr in processed_krs if isinstance(kr, dict)])

    # Deterministic coverage for compact pillars where each concept is expected
    # unless score-band threshold marks it as "KR not needed".
    if pillar_key in {"nutrition", "training"}:
        present_concepts: set[str] = set()
        for kr in processed_krs:
            ckey = _normalize_concept_key((kr.get("concept_key") or "").split(".")[-1])
            if ckey:
                present_concepts.add(ckey)
        for concept_key in (_GUIDE.get(pillar_key, {}) or {}).keys():
            try:
                score_val = _safe_float((concept_scores or {}).get(concept_key))
                if score_val is not None and score_val >= kr_not_needed_threshold:
                    continue
            except Exception:
                pass
            if concept_key in present_concepts:
                continue
            added = _build_default_kr_for_concept(
                pillar_slug=pillar_key,
                concept_key=concept_key,
                concept_scores=concept_scores or {},
                state_answers=state_answers,
            )
            processed_krs.append(added)
            present_concepts.add(concept_key)
            _baseline_debug(
                "add_missing_concept_kr",
                {
                    "pillar": pillar_key,
                    "concept": concept_key,
                    "threshold": kr_not_needed_threshold,
                    "score": _safe_float((concept_scores or {}).get(concept_key)),
                },
            )
    # Guardrail: never persist an empty KR set.
    if not processed_krs:
        recovered: list = []
        for kr in normalised_krs:
            if not isinstance(kr, dict):
                continue
            fixed = _ensure_kr_actionable(pillar_key, kr, concept_scores or {})
            fixed["description"] = _compose_kr_description_from_values(pillar_key, fixed)
            if (fixed.get("description") or "").strip():
                recovered.append(fixed)
        if recovered:
            # Keep at least one actionable KR to avoid empty objective sets.
            processed_krs = recovered[:1]
    okr_struct["krs"] = processed_krs

    # Build a nice display block (keeps your current UX)
    def _kr_desc(kr):
        if isinstance(kr, dict):
            return kr.get("description") or ""
        return str(kr)

    def _kr_notes_blob(kr: dict) -> str | None:
        payload: dict[str, Any] = {}
        ck = (kr.get("concept_key") or "").strip()
        if ck:
            payload["concept_key"] = ck
        src = (kr.get("_baseline_source") or "").strip()
        if src:
            payload["baseline_source"] = src
        return json.dumps(payload) if payload else None
    pretty_text = (
        f"🧭 {quarter_label or DEFAULT_OKR_QUARTER} Objective: {okr_struct['objective']}\n"
        "Key Results:\n" + "\n".join(
            f"{i+1}) {_kr_desc(kr)}" for i, kr in enumerate(okr_struct["krs"])
        )
    )

    # 2) Persist the objective with text (store the pretty text in advice_text)
    obj = sync_okrs_for_completed_pillar(
        session,
        user_id=user_id,
        assess_session_id=assess_session_id,
        pillar_result_id=pillar_result_id,
        pillar_key=pillar_key,
        pillar_score=pillar_score,
        advice_text=okr_struct["objective"],   # objective text only (cleaner for DB)
        kr_specs=[
            {
                "kr_key": kr.get("kr_key"),
                "description": kr.get("description"),
                "metric_label": kr.get("metric_label"),
                "unit": kr.get("unit"),
                "baseline_num": kr.get("baseline_num"),
                "target_num": kr.get("target_num"),
                "actual_num": kr.get("actual_num"),
                "score": kr.get("score"),
                "weight": 1.0,
                "status": "active",
                "notes": _kr_notes_blob(kr),
                "add_progress_entry": write_progress_entries,
                "progress_note": "Initialized from assessment",
                "progress_source": "assessment",
            }
            for kr in okr_struct["krs"]
        ],
        write_progress_entries=write_progress_entries,
        llm_prompt=okr_struct.get("prompt_text"),
    )

    return {"objective": obj, "okr_text": pretty_text, "okr_struct": okr_struct}
