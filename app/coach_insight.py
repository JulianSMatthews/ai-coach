from __future__ import annotations

import hashlib
import json
import math
from datetime import date, datetime, timedelta, timezone
from typing import Any

from sqlalchemy import and_, desc, or_, select

from .db import SessionLocal
from .models import ContentLibraryItem, UserPreference
from .okr import _normalize_concept_key
from .pillar_tracker import tracker_today
from .pillar_progress import get_pillar_progress
from .pillar_config import pillar_label

_PILLAR_ORDER = ("reflection", "purpose", "resilience", "recovery", "nutrition", "training")
_INTRO_SOURCE_TYPES = ("app_intro", "assessment_intro")
_INSIGHT_CACHE_KEY = "coach_home_insight_cache"
_INSIGHT_REVIEW_VERSION = 13
_INSIGHT_FOCUS_LIMIT = 3
_WORKING_ON_PREF_PREFIX = "insight_working_on:"
_SNAPSHOT_VERSION = 1


def _safe_int(value: Any) -> int | None:
    try:
        if value is None:
            return None
        return int(round(float(value)))
    except Exception:
        return None


def _pillar_rank(pillar_key: str) -> int:
    token = str(pillar_key or "").strip().lower()
    try:
        return _PILLAR_ORDER.index(token)
    except Exception:
        return len(_PILLAR_ORDER) + 1


def _select_weakest_pillar(summary: dict[str, Any]) -> dict[str, Any]:
    pillars = list(summary.get("pillars") or [])
    if not pillars:
        fallback = _PILLAR_ORDER[0] if _PILLAR_ORDER else "reflection"
        return {"pillar_key": fallback, "label": pillar_label(fallback), "score": None}

    def _sort_key(row: dict[str, Any]) -> tuple[int, int, str]:
        score = _safe_int(row.get("score"))
        return (
            score if score is not None else 999,
            _pillar_rank(str(row.get("pillar_key") or "")),
            str(row.get("label") or ""),
        )

    return sorted(pillars, key=_sort_key)[0]


def _concept_candidate(
    pillar_row: dict[str, Any],
    concept_row: dict[str, Any],
    *,
    anchor: date,
) -> dict[str, Any]:
    """Rank tracker scores while respecting achieved recorded check-ins."""
    score = _safe_int(concept_row.get("score"))
    checkin_on_track = concept_row.get("checkin_on_track")
    if not isinstance(checkin_on_track, bool):
        checkin_on_track = None
    not_applicable = score is None and int(concept_row.get("not_applicable_days_count") or 0) > 0
    status = (
        "on_track" if score is not None and (score >= 80 or checkin_on_track is True) else
        "off_track" if score is not None else
        "not_applicable" if not_applicable else "unlogged"
    )
    evidence_dates = [
        str(day["date"])
        for day in concept_row.get("days") or []
        if isinstance(day, dict) and day.get("date")
        and (day.get("value_label") is not None or day.get("not_applicable"))
    ]
    return {
        "pillar_key": str(pillar_row.get("pillar_key") or "").strip().lower(),
        "pillar_label": str(pillar_row.get("label") or "").strip(),
        "pillar_score": _safe_int(pillar_row.get("score")),
        "concept_key": str(concept_row.get("concept_key") or "").strip().lower(),
        "concept_label": str(concept_row.get("label") or "").strip(),
        "is_historical": bool(concept_row.get("is_historical")),
        "current_score": score,
        "checkin_on_track": checkin_on_track,
        "on_track_basis": "check_ins" if score is not None and checkin_on_track is True else "score" if score is not None and score >= 80 else "unknown",
        "not_applicable": not_applicable,
        "has_record": bool(evidence_dates),
        "status": status,
        "signal": "needs_support" if status == "off_track" else status,
        "anchor_date": anchor.isoformat(),
        "evidence_dates": evidence_dates,
        "evidence_days": [dict(day) for day in concept_row.get("days") or [] if isinstance(day, dict)],
        "evidence_end_date": max(evidence_dates) if evidence_dates else None,
        "answered_days_count": int(concept_row.get("answered_days_count") or 0),
        "scored_days_count": int(concept_row.get("scored_days_count") or 0),
        "elapsed_days": int(concept_row.get("elapsed_days") or 0),
        "target_label": str(concept_row.get("target_label") or "").strip() or None,
        "evidence_signature": hashlib.sha256(json.dumps({
            "pillar_key": str(pillar_row.get("pillar_key") or "").strip().lower(),
            "through": anchor.isoformat(),
            "concept": {key: value for key, value in concept_row.items()
                        if key not in {"contribution_points", "weight_percent"}},
        }, sort_keys=True, separators=(",", ":"), default=str).encode()).hexdigest(),
    }


def _review_concepts(user_id: int, anchor: date | None = None) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    today = tracker_today()
    through = min(anchor or today, today)
    progress = get_pillar_progress(int(user_id), anchor=through, _coaching_context=True)
    if anchor is None and not any(
        isinstance(day, dict) and day.get("date") == today.isoformat()
        and (day.get("value_label") is not None or day.get("not_applicable"))
        for pillar in progress.get("pillars") or [] if isinstance(pillar, dict)
        for concept in pillar.get("concepts") or [] if isinstance(concept, dict)
        for day in concept.get("days") or []
    ):
        # Keep yesterday's review available until the member records a new
        # answer, including across the Monday boundary into a new tracker week.
        through = today - timedelta(days=1)
        progress = get_pillar_progress(int(user_id), anchor=through, _coaching_context=True)
    candidates = [
        _concept_candidate(pillar, concept, anchor=through)
        for pillar in progress.get("pillars") or []
        if isinstance(pillar, dict)
        for concept in pillar.get("concepts") or []
        if isinstance(concept, dict)
        and (not concept.get("is_historical") or _safe_int(concept.get("score")) is not None)
    ]
    working_on = _working_on_concept_keys(int(user_id))
    for candidate in candidates:
        candidate["is_working_on"] = _concept_identity(candidate) in working_on
    return candidates, progress


def _concept_identity(row: dict[str, Any]) -> str:
    return f"{row.get('pillar_key')}:{row.get('concept_key')}"


def _concept_rank(row: dict[str, Any]) -> tuple:
    return (
        row.get("current_score") if row.get("current_score") is not None else 999,
        _pillar_rank(str(row.get("pillar_key") or "")),
        str(row.get("pillar_key") or ""),
        str(row.get("concept_label") or ""),
        str(row.get("concept_key") or ""),
    )


def _rank_off_track_concepts(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(
        [row for row in candidates if row.get("status") == "off_track" and not row.get("is_working_on")],
        key=_concept_rank,
    )


def _lowest_scoring_concepts(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Select the three lowest current scores not already being worked on."""
    return _rank_off_track_concepts(candidates)[:_INSIGHT_FOCUS_LIMIT]


def _select_focus_concept(user_id: int, anchor: date) -> tuple[dict[str, Any] | None, dict[str, Any]]:
    _, selected, summary = _select_focus_concepts(user_id, anchor)
    return selected, summary


def _select_focus_concepts(
    user_id: int,
    anchor: date,
    *,
    preferred_concept_key: str | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None, dict[str, Any]]:
    candidates, summary = _review_concepts(user_id, anchor)
    ranked_rows = _lowest_scoring_concepts(candidates)
    preferred = _normalize_concept_key(preferred_concept_key) or None
    selected = next((row for row in ranked_rows if row.get("concept_key") == preferred), None)
    if selected is None:
        selected = ranked_rows[0] if ranked_rows else None
    return ranked_rows, selected, summary


def _load_library_rows(pillar_key: str) -> list[ContentLibraryItem]:
    with SessionLocal() as s:
        return (
            s.execute(
                select(ContentLibraryItem)
                .where(
                    ContentLibraryItem.status == "published",
                    ContentLibraryItem.pillar_key == str(pillar_key or "").strip().lower(),
                    or_(
                        ContentLibraryItem.source_type.is_(None),
                        and_(
                            ContentLibraryItem.source_type != _INTRO_SOURCE_TYPES[0],
                            ContentLibraryItem.source_type != _INTRO_SOURCE_TYPES[1],
                        ),
                    ),
                )
                .order_by(
                    desc(ContentLibraryItem.published_at),
                    desc(ContentLibraryItem.updated_at),
                    desc(ContentLibraryItem.created_at),
                )
            )
            .scalars()
            .all()
        )


def _library_avatar_payload(row: ContentLibraryItem) -> dict[str, Any] | None:
    tags = row.tags if isinstance(getattr(row, "tags", None), dict) else {}
    if not isinstance(tags, dict):
        return None
    raw_url = str(tags.get("library_avatar_url") or "").strip()
    raw_title = str(tags.get("library_avatar_title") or "").strip()
    raw_script = str(tags.get("library_avatar_script") or "").strip()
    raw_poster = str(tags.get("library_avatar_poster_url") or "").strip()
    raw_character = str(tags.get("library_avatar_character") or "").strip()
    raw_style = str(tags.get("library_avatar_style") or "").strip()
    raw_voice = str(tags.get("library_avatar_voice") or "").strip()
    raw_status = str(tags.get("library_avatar_status") or "").strip()
    raw_job_id = str(tags.get("library_avatar_job_id") or "").strip()
    raw_error = str(tags.get("library_avatar_error") or "").strip()
    raw_generated_at = str(tags.get("library_avatar_generated_at") or "").strip()
    raw_source = str(tags.get("library_avatar_source") or "").strip()
    raw_summary_url = str(tags.get("library_avatar_summary_url") or "").strip()
    if not any(
        [
            raw_url,
            raw_title,
            raw_script,
            raw_poster,
            raw_status,
            raw_job_id,
            raw_error,
            raw_generated_at,
            raw_source,
            raw_summary_url,
        ]
    ):
        return None
    return {
        "url": raw_url or None,
        "title": raw_title or str(getattr(row, "title", "") or "").strip() or None,
        "script": raw_script or str(getattr(row, "body", "") or "").strip() or None,
        "poster_url": raw_poster or None,
        "character": raw_character or None,
        "style": raw_style or None,
        "voice": raw_voice or None,
        "status": raw_status or None,
        "job_id": raw_job_id or None,
        "error": raw_error or None,
        "generated_at": raw_generated_at or None,
        "source": raw_source or None,
        "summary_url": raw_summary_url or None,
    }


def _normalized_library_concept(row: ContentLibraryItem) -> str | None:
    token = _normalize_concept_key(getattr(row, "concept_code", None))
    return token or None


def _select_library_item(
    rows: list[ContentLibraryItem],
    *,
    concept_key: str | None,
) -> tuple[ContentLibraryItem | None, str | None]:
    def _row_priority(row: ContentLibraryItem) -> tuple[int]:
        avatar = _library_avatar_payload(row)
        has_avatar = bool(str((avatar or {}).get("url") or "").strip())
        has_audio = bool(str(getattr(row, "podcast_url", "") or "").strip())
        has_body = bool(str(getattr(row, "body", "") or "").strip())
        if has_avatar:
            return (0,)
        if has_audio:
            return (1,)
        if has_body:
            return (2,)
        return (3,)

    normalized_concept = _normalize_concept_key(concept_key) or None
    if normalized_concept:
        exact_rows = sorted(
            [row for row in rows if _normalized_library_concept(row) == normalized_concept],
            key=_row_priority,
        )
        if exact_rows:
            return exact_rows[0], "concept"
        return None, None
    pillar_rows = sorted(
        [row for row in rows if not _normalized_library_concept(row)],
        key=_row_priority,
    )
    if pillar_rows:
        return pillar_rows[0], "pillar"
    ranked_rows = sorted(rows, key=_row_priority)
    if ranked_rows:
        return ranked_rows[0], "pillar"
    return None, None


def _content_payload(row: ContentLibraryItem | None) -> dict[str, Any] | None:
    if row is None:
        return None
    return {
        "id": int(getattr(row, "id", 0) or 0),
        "pillar_key": str(getattr(row, "pillar_key", "") or "").strip() or None,
        "concept_code": _normalized_library_concept(row),
        "title": str(getattr(row, "title", "") or "").strip() or None,
        "body": str(getattr(row, "body", "") or "").strip() or None,
        "podcast_url": str(getattr(row, "podcast_url", "") or "").strip() or None,
        "podcast_voice": str(getattr(row, "podcast_voice", "") or "").strip() or None,
        "avatar": _library_avatar_payload(row),
        "created_at": getattr(row, "created_at", None),
    }


def _build_insight_result(
    user_id: int,
    candidates: list[dict[str, Any]],
    *,
    anchor: date | None = None,
    concept_key: str | None = None,
) -> dict[str, Any]:
    # Selection completes before the client requests the same on-demand AI
    # coaching used by an individual concept. This endpoint supplies no advice.
    off_track = _lowest_scoring_concepts(candidates)
    counts = {
        status: sum(1 for item in candidates if item.get("status") == status)
        for status in ("off_track", "on_track", "unlogged", "not_applicable")
    }
    status = "insufficient_data"
    if counts["off_track"]:
        status = "off_track"
    elif counts["on_track"] and not counts["unlogged"]:
        status = "on_track"
    through = min(anchor or tracker_today(), tracker_today())
    week_start = through - timedelta(days=through.weekday())
    evidence_dates = [day for item in candidates for day in item.get("evidence_dates") or []]
    preferred = _normalize_concept_key(concept_key) or None
    selected = next((item for item in off_track if item.get("concept_key") == preferred), None)
    if selected is None:
        selected = off_track[0] if off_track else None
    available = [_concept_payload(item, selected=item is selected) for item in off_track]
    working_on = _working_on_payloads(int(user_id), candidates)
    selected_payload = next((item for item in available if item["is_selected"]), {})
    return {
        "user_id": int(user_id),
        "insight_date": through.isoformat(),
        "pillar_key": selected_payload.get("pillar_key"),
        "pillar_label": selected_payload.get("pillar_label"),
        "concept_key": selected_payload.get("concept_key"),
        "concept_label": selected_payload.get("label"),
        "review": {
            "status": status,
            "week_start_date": week_start.isoformat(),
            "through_date": through.isoformat(),
            "reviewed_count": len(candidates),
            "off_track_count": counts["off_track"],
            "focus_count": len(available),
            "working_on_count": len(working_on),
            "on_track_count": counts["on_track"],
            "unlogged_count": counts["unlogged"],
            "not_applicable_count": counts["not_applicable"],
            "evidence_start_date": min(evidence_dates) if evidence_dates else None,
            "evidence_end_date": max(evidence_dates) if evidence_dates else None,
        },
        "available_concepts": available,
        "working_on_concepts": working_on,
    }


def _concept_payload(item: dict[str, Any], *, selected: bool = False) -> dict[str, Any]:
    pillar_key = str(item.get("pillar_key") or "")
    return {
        "pillar_key": pillar_key,
        "pillar_label": item.get("pillar_label") or pillar_label(pillar_key),
        "concept_key": item.get("concept_key"),
        "label": str(item.get("concept_label") or item.get("concept_key") or "This concept").strip(),
        "is_selected": selected,
        "is_working_on": bool(item.get("is_working_on")),
        "is_historical": bool(item.get("is_historical")),
        "status": item.get("status"),
        "signal": item.get("signal"),
        "anchor_date": item.get("anchor_date"),
        "score": item.get("current_score"),
        "checkin_on_track": item.get("checkin_on_track"),
        "on_track_basis": item.get("on_track_basis", "unknown"),
        "target_label": item.get("target_label"),
        "answered_days_count": item.get("answered_days_count", 0),
        "scored_days_count": item.get("scored_days_count", 0),
        "elapsed_days": item.get("elapsed_days", 0),
        "evidence_end_date": item.get("evidence_end_date"),
        "evidence_signature": item.get("evidence_signature"),
    }


def get_coach_insight(
    user_id: int,
    *,
    anchor: date | None = None,
    concept_key: str | None = None,
) -> dict[str, Any]:
    candidates, progress = _review_concepts(int(user_id), anchor)
    return _build_insight_result(int(user_id), candidates, anchor=date.fromisoformat(progress["week"]["through"]), concept_key=concept_key)


def _get_json_pref(user_id: int, key: str) -> dict[str, Any] | None:
    with SessionLocal() as s:
        pref = (
            s.query(UserPreference)
            .filter(UserPreference.user_id == int(user_id), UserPreference.key == str(key))
            .one_or_none()
        )
        if not pref or not pref.value:
            return None
        try:
            data = json.loads(pref.value)
            return data if isinstance(data, dict) else None
        except Exception:
            return None


def _set_json_pref(user_id: int, key: str, payload: dict[str, Any]) -> None:
    with SessionLocal() as s:
        pref = (
            s.query(UserPreference)
            .filter(UserPreference.user_id == int(user_id), UserPreference.key == str(key))
            .one_or_none()
        )
        raw = json.dumps(payload, default=str)
        if pref:
            pref.value = raw
        else:
            s.add(UserPreference(user_id=int(user_id), key=str(key), value=raw))
        s.commit()


def _working_on_concept_keys(user_id: int) -> set[str]:
    return {
        _concept_identity(payload)
        for payload in _read_working_on_preferences(int(user_id))
        if payload.get("working_on") is True and payload.get("pillar_key") and payload.get("concept_key")
    }


def _read_working_on_preferences(user_id: int) -> list[dict[str, Any]]:
    with SessionLocal() as session:
        rows = session.query(UserPreference).filter(
            UserPreference.user_id == int(user_id),
            UserPreference.key.startswith(_WORKING_ON_PREF_PREFIX, autoescape=True),
        ).all()
        result = []
        for row in rows:
            try:
                payload = json.loads(row.value or "{}")
            except (ValueError, TypeError):
                continue
            if isinstance(payload, dict):
                result.append(payload)
        return result


def _working_on_pref_key(pillar_key: str, concept_key: str) -> str:
    identity = f"{pillar_key}:{concept_key}"
    return _WORKING_ON_PREF_PREFIX + hashlib.sha256(identity.encode()).hexdigest()[:24]


def _valid_saved_guidance(result: Any, pillar_key: str, concept_key: str) -> bool:
    from .pillar_progress import _valid_action

    expected = {"pillar_key", "concept_key", "concept_label", "week_start", "through",
                "source", "generated_at", "cached", "action"}
    if not isinstance(result, dict) or set(result) != expected:
        return False
    if (result.get("pillar_key") != pillar_key or result.get("concept_key") != concept_key
            or result.get("source") != "ai" or not _valid_action(result.get("action"))
            or not isinstance(result.get("cached"), bool)
            or not isinstance(result.get("generated_at"), str) or not result["generated_at"].strip()
            or not isinstance(result.get("concept_label"), str) or not result["concept_label"].strip()):
        return False
    try:
        start = date.fromisoformat(result.get("week_start"))
        through = date.fromisoformat(result.get("through"))
    except (TypeError, ValueError):
        return False
    return start <= through


def _saved_snapshot(preference: dict[str, Any]) -> dict[str, Any] | None:
    """Accept only complete snapshots written by the bookmark operation."""
    snapshot = preference.get("snapshot")
    if preference.get("working_on") is not True or preference.get("snapshot_version") != _SNAPSHOT_VERSION or not isinstance(snapshot, dict):
        return None
    pillar_key, concept_key = preference.get("pillar_key"), preference.get("concept_key")
    if (snapshot.get("pillar_key") != pillar_key or snapshot.get("concept_key") != concept_key
            or not isinstance(snapshot.get("label"), str) or not snapshot["label"].strip()
            or snapshot.get("status") not in {"off_track", "on_track", "unlogged", "not_applicable"}
            or not isinstance(snapshot.get("saved_at"), str) or not snapshot["saved_at"].strip()):
        return None
    score = snapshot.get("score")
    if score is not None and (isinstance(score, bool) or not isinstance(score, (int, float)) or not math.isfinite(score) or not 0 <= score <= 100):
        return None
    guidance = snapshot.get("saved_guidance")
    if guidance is not None and not _valid_saved_guidance(guidance, pillar_key, concept_key):
        return None
    if guidance is not None and (snapshot.get("source_week_start") != guidance["week_start"]
                                 or snapshot.get("source_through") != guidance["through"]):
        return None
    return {**snapshot, "is_selected": False, "is_working_on": True}


def _cached_guidance(
    user_id: int, pillar_key: str, concept_key: str, *, guidance_generated_at: str | None = None,
    week_start: str | None = None, through: str | None = None,
) -> tuple[dict[str, Any] | None, dict[str, Any]]:
    from .pillar_progress import _cache_key, _coaching_cache_records, _PROMPT_VERSION

    cached = _get_json_pref(int(user_id), _cache_key(pillar_key, concept_key)) or {}
    for record in _coaching_cache_records(cached):
        result = record.get("result")
        if record.get("prompt_version") != _PROMPT_VERSION or not _valid_saved_guidance(result, pillar_key, concept_key):
            continue
        if guidance_generated_at is not None and result["generated_at"] != guidance_generated_at:
            continue
        if week_start is not None and result["week_start"] != week_start:
            continue
        if through is not None and result["through"] != through:
            continue
        return dict(result), record
    return None, cached


def _generation_concept_snapshot(
    user_id: int, pillar_key: str, concept_key: str, guidance: dict[str, Any], cached: dict[str, Any],
) -> dict[str, Any] | None:
    """Recover the facts used for the step without asking the model to run."""
    from .pillar_progress import _PROMPT_VERSION

    context = cached.get("concept_snapshot")
    if not isinstance(context, dict):
        # Old caches did not retain their generation context. It is safe to use
        # current facts only when the exact coaching evidence hash still matches.
        progress = get_pillar_progress(int(user_id), _coaching_context=True)
        pillar = next((item for item in progress.get("pillars", []) if item.get("pillar_key") == pillar_key), None)
        concept = next((item for item in (pillar or {}).get("concepts", []) if item.get("concept_key") == concept_key), None)
        if concept is None:
            return None
        context = {"week": progress["week"], "pillar_key": pillar_key, "pillar_label": pillar["label"],
                   "concept": {key: value for key, value in concept.items() if key not in {"contribution_points", "weight_percent"}}}
    signature = hashlib.sha256(json.dumps({"version": _PROMPT_VERSION, "context": context}, sort_keys=True).encode()).hexdigest()
    if signature != cached.get("signature"):
        return None
    if (context.get("pillar_key") != pillar_key or not isinstance(context.get("concept"), dict)
            or context["concept"].get("concept_key") != concept_key
            or (context.get("week") or {}).get("start") != guidance["week_start"]
            or (context.get("week") or {}).get("through") != guidance["through"]):
        return None
    return context


def _bookmark_snapshot(
    user_id: int, candidate: dict[str, Any], progress: dict[str, Any], guidance_generated_at: str | None,
) -> dict[str, Any]:
    pillar_key, concept_key = candidate["pillar_key"], candidate["concept_key"]
    if guidance_generated_at is not None and (not isinstance(guidance_generated_at, str) or not guidance_generated_at.strip()):
        raise ValueError("Choose a generated small step before saving this concept.")
    period = progress.get("week") or {}
    guidance, cached = _cached_guidance(
        int(user_id), pillar_key, concept_key,
        **({"guidance_generated_at": guidance_generated_at} if guidance_generated_at is not None else
           {"week_start": period.get("start"), "through": period.get("through")}),
    )
    if guidance_generated_at is not None and (guidance is None or guidance.get("generated_at") != guidance_generated_at):
        raise ValueError("This small step has changed. Refresh insights and select the card again before saving.")
    context = _generation_concept_snapshot(int(user_id), pillar_key, concept_key, guidance, cached) if guidance else None
    if guidance_generated_at is not None and context is None:
        raise ValueError("This small step has changed. Refresh insights and select the card again before saving.")
    if context is not None:
        generation_candidate = _concept_candidate({"pillar_key": pillar_key, "label": context.get("pillar_label")},
                                                  context["concept"], anchor=date.fromisoformat(guidance["through"]))
        if guidance_generated_at is not None or generation_candidate["evidence_signature"] == candidate["evidence_signature"]:
            candidate = generation_candidate
        else:
            guidance = None
    else:
        # Older clients may save a concept before requesting a step. Preserve
        # their choice without starting AI or attaching unrelated cached advice.
        guidance = None
    snapshot = _concept_payload(candidate)
    snapshot.update({
        "is_selected": False, "is_working_on": True,
        "saved_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "source_week_start": guidance["week_start"] if guidance else (progress.get("week") or {}).get("start"),
        "source_through": guidance["through"] if guidance else (progress.get("week") or {}).get("through"),
        "saved_guidance": guidance,
    })
    return snapshot


def _working_on_payloads(user_id: int, candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Saved cards retain their original facts even outside the live pool."""
    current = {_concept_identity(item): item for item in candidates}
    result = []
    for preference in _read_working_on_preferences(int(user_id)):
        if preference.get("working_on") is not True:
            continue
        snapshot = _saved_snapshot(preference)
        if snapshot is not None:
            result.append(snapshot)
            continue
        candidate = current.get(_concept_identity(preference))
        if candidate is not None:
            # Reading old flags is deliberately read-only; an explicit save can
            # upgrade them to a permanent snapshot once a step is available.
            payload = _concept_payload(candidate)
            guidance, cached = _cached_guidance(int(user_id), candidate["pillar_key"], candidate["concept_key"])
            if guidance and isinstance(cached.get("concept_snapshot"), dict):
                context = _generation_concept_snapshot(int(user_id), candidate["pillar_key"], candidate["concept_key"], guidance, cached)
                if context is not None:
                    payload = _concept_payload(_concept_candidate(
                        {"pillar_key": candidate["pillar_key"], "label": context.get("pillar_label")},
                        context["concept"], anchor=date.fromisoformat(guidance["through"])))
                    payload["saved_guidance"] = guidance
            payload["is_working_on"] = True
            result.append(payload)
    return sorted(result, key=lambda item: (item.get("saved_at") or "", _pillar_rank(item["pillar_key"]), item["label"], item["concept_key"]), reverse=True)


def _write_working_on_preference(
    user_id: int, pillar_key: str, concept_key: str, working_on: bool, *, snapshot: dict[str, Any] | None = None,
) -> None:
    """Atomically preserve the first saved step until it is explicitly removed."""
    from sqlalchemy.dialects.postgresql import insert as postgres_insert
    from sqlalchemy.dialects.sqlite import insert as sqlite_insert

    key = _working_on_pref_key(pillar_key, concept_key)
    payload = {"pillar_key": pillar_key, "concept_key": concept_key, "working_on": working_on}
    if working_on and snapshot is not None:
        payload.update({"snapshot_version": _SNAPSHOT_VERSION, "snapshot": snapshot})
    updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
    with SessionLocal() as session:
        insert = sqlite_insert if session.get_bind().dialect.name == "sqlite" else postgres_insert
        placeholder = json.dumps({"pillar_key": pillar_key, "concept_key": concept_key, "working_on": False}, sort_keys=True)
        session.execute(insert(UserPreference).values(user_id=int(user_id), key=key, value=placeholder, updated_at=updated_at)
                        .on_conflict_do_nothing(index_elements=[UserPreference.user_id, UserPreference.key]))
        row = session.execute(select(UserPreference).where(UserPreference.user_id == int(user_id), UserPreference.key == key).with_for_update()).scalar_one()
        try:
            existing = json.loads(row.value or "{}")
        except (TypeError, ValueError):
            existing = {}
        existing_snapshot = _saved_snapshot(existing) if isinstance(existing, dict) else None
        preserve_existing = (working_on and existing_snapshot is not None
                             and (existing_snapshot.get("saved_guidance") is not None
                                  or snapshot is None or snapshot.get("saved_guidance") is None))
        if not preserve_existing:
            row.value = json.dumps(payload, sort_keys=True)
            row.updated_at = updated_at
        session.commit()


def set_concept_working_on(
    user_id: int, pillar_key: str, concept_key: str, working_on: bool, guidance_generated_at: str | None = None,
) -> dict[str, Any]:
    """Save a member's focus without generating advice or changing their scores."""
    if not isinstance(working_on, bool):
        raise ValueError("working_on must be true or false.")
    pillar_key = str(pillar_key or "").strip().lower()
    concept_key = str(concept_key or "").strip().lower()
    candidates, progress = _review_concepts(int(user_id))
    identity = f"{pillar_key}:{concept_key}"
    selected = next((item for item in candidates if _concept_identity(item) == identity), None)
    existing = next((item for item in _read_working_on_preferences(int(user_id)) if _concept_identity(item) == identity and item.get("working_on") is True), None)
    if selected is None and existing is None:
        raise ValueError("Choose a current concept from one of your selected pillars.")
    snapshot = None
    existing_snapshot = _saved_snapshot(existing or {})
    if working_on and (existing_snapshot is None or (existing_snapshot.get("saved_guidance") is None and guidance_generated_at is not None)):
        if selected is None:
            raise ValueError("Choose a current concept before saving a small step.")
        snapshot = _bookmark_snapshot(int(user_id), selected, progress, guidance_generated_at)
    _write_working_on_preference(int(user_id), pillar_key, concept_key, working_on, snapshot=snapshot)
    keys = _working_on_concept_keys(int(user_id))
    for candidate in candidates:
        candidate["is_working_on"] = _concept_identity(candidate) in keys
    return _build_insight_result(int(user_id), candidates, anchor=date.fromisoformat(progress["week"]["through"]))


def _review_cache_signature(candidates: list[dict[str, Any]], summary: dict[str, Any]) -> tuple[str, str]:
    plan_date = tracker_today().isoformat()
    payload = json.dumps(
        {"review_version": _INSIGHT_REVIEW_VERSION, "plan_date": plan_date, "concepts": candidates, "summary": summary},
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return (
        hashlib.sha256(payload.encode("utf-8")).hexdigest(),
        plan_date,
    )


def _insight_cache_signature(user_id: int) -> tuple[str, str]:
    candidates, summary = _review_concepts(int(user_id))
    return _review_cache_signature(candidates, summary)


def cache_coach_insight(
    user_id: int,
    result: dict[str, Any],
    *,
    context_hash: str | None = None,
    plan_date: str | None = None,
) -> None:
    if not isinstance(result, dict) or not result:
        return
    resolved_hash = str(context_hash or "").strip()
    resolved_plan_date = str(plan_date or "").strip() or None
    if not resolved_hash or not resolved_plan_date:
        resolved_hash, resolved_plan_date = _insight_cache_signature(int(user_id))
    if not resolved_hash or not resolved_plan_date:
        return
    _set_json_pref(
        int(user_id),
        _INSIGHT_CACHE_KEY,
        {
            "review_version": _INSIGHT_REVIEW_VERSION,
            "context_hash": resolved_hash,
            "plan_date": resolved_plan_date,
            "generated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
            "result": result,
        },
    )


def _cached_selection_matches(
    result: dict[str, Any], candidates: list[dict[str, Any]], user_id: int, *, through: date,
) -> bool:
    """A valid context hash must never preserve an older or truncated ranking."""
    ranked = _lowest_scoring_concepts(candidates)
    expected = [_concept_payload(item, selected=index == 0) for index, item in enumerate(ranked)]
    working_on = _working_on_payloads(int(user_id), candidates)
    review = result.get("review") or {}
    if not isinstance(review, dict):
        return False
    selected = expected[0] if expected else {}
    counts = {
        status: sum(item.get("status") == status for item in candidates)
        for status in ("off_track", "on_track", "unlogged", "not_applicable")
    }
    return (
        result.get("user_id") == int(user_id)
        and result.get("insight_date") == through.isoformat()
        and review.get("through_date") == through.isoformat()
        and review.get("week_start_date") == (through - timedelta(days=through.weekday())).isoformat()
        and result.get("available_concepts") == expected
        and result.get("working_on_concepts") == working_on
        and review.get("focus_count") == len(expected)
        and review.get("working_on_count") == len(working_on)
        and review.get("reviewed_count") == len(candidates)
        and all(review.get(f"{status}_count") == count for status, count in counts.items())
        and all(result.get(field) == selected.get(field) for field in ("pillar_key", "pillar_label", "concept_key"))
        and result.get("concept_label") == selected.get("label")
    )


def get_or_generate_cached_coach_insight(
    user_id: int,
    *,
    anchor: date | None = None,
    concept_key: str | None = None,
    force: bool = False,
) -> dict[str, Any]:
    if anchor is not None or str(concept_key or "").strip():
        return get_coach_insight(user_id, anchor=anchor, concept_key=concept_key)
    candidates, summary = _review_concepts(int(user_id))
    through = date.fromisoformat(summary["week"]["through"])
    context_hash, plan_date = _review_cache_signature(candidates, summary)
    if not force and context_hash and plan_date:
        cached = _get_json_pref(int(user_id), _INSIGHT_CACHE_KEY) or {}
        if (
            cached.get("review_version") == _INSIGHT_REVIEW_VERSION
            and str(cached.get("context_hash") or "").strip() == context_hash
            and str(cached.get("plan_date") or "").strip() == plan_date
            and isinstance(cached.get("result"), dict)
            and _cached_selection_matches(cached["result"], candidates, int(user_id), through=through)
        ):
            return dict(cached.get("result") or {})
    result = _build_insight_result(int(user_id), candidates, anchor=through, concept_key=concept_key)
    cache_coach_insight(
        int(user_id),
        result,
        context_hash=context_hash,
        plan_date=plan_date,
    )
    return result


def get_insight_selection_report(user_id: int) -> dict[str, Any]:
    """Read the exact current selection pool without AI, cache writes or activity."""
    candidates, progress = _review_concepts(int(user_id))
    through = date.fromisoformat(progress["week"]["through"])
    selection = _build_insight_result(int(user_id), candidates, anchor=through)
    selected_keys = {_concept_identity(item) for item in selection["available_concepts"]}
    scored = sorted((item for item in candidates if item.get("current_score") is not None), key=_concept_rank)
    score_ranks = {_concept_identity(item): index + 1 for index, item in enumerate(scored)}
    suggestion_ranks = {_concept_identity(item): index + 1 for index, item in enumerate(_rank_off_track_concepts(candidates))}
    rows = []
    for item in sorted(candidates, key=_concept_rank):
        identity = _concept_identity(item)
        eligible = item.get("status") == "off_track" and not item.get("is_working_on")
        reason = (
            "Working on" if item.get("is_working_on") else
            "Selected" if identity in selected_keys else
            "Outside lowest three" if eligible else
            "Recorded check-ins on track" if item.get("status") == "on_track" and item.get("current_score") is not None and item["current_score"] < 80 and item.get("checkin_on_track") is True else
            "On track" if item.get("status") == "on_track" else
            "Not applicable" if item.get("status") == "not_applicable" else "Not scored"
        )
        rows.append({**_concept_payload(item, selected=identity in selected_keys),
                     "score_rank": score_ranks.get(identity), "suggestion_rank": suggestion_ranks.get(identity),
                     "days": item.get("evidence_days") or [],
                     "eligible_for_suggestion": eligible, "selection_reason": reason})
    cached = _get_json_pref(int(user_id), _INSIGHT_CACHE_KEY) or {}
    context_hash, plan_date = _review_cache_signature(candidates, progress)
    cached_result = cached.get("result")
    cache_matches = bool(
        cached.get("review_version") == _INSIGHT_REVIEW_VERSION
        and cached.get("context_hash") == context_hash and cached.get("plan_date") == plan_date
        and isinstance(cached_result, dict) and _cached_selection_matches(cached_result, candidates, int(user_id), through=through)
    )
    active_pillars = {str(item.get("pillar_key") or "") for item in progress.get("pillars") or []}
    return {
        "user_id": int(user_id),
        "generated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "week": {"start": selection["review"]["week_start_date"], "through": selection["review"]["through_date"]},
        "selection_rule": "The three lowest scored concepts below 80 across selected pillars, excluding concepts marked Working on and those whose recorded scored check-ins are all on track. Scored earlier questions are included; missing and not-applicable answers are excluded.",
        "review": selection["review"],
        "selected_concepts": selection["available_concepts"],
        "working_on_concepts": selection["working_on_concepts"],
        "candidates": rows,
        "not_selected_pillars": [{"pillar_key": key, "label": pillar_label(key)} for key in _PILLAR_ORDER if key not in active_pillars],
        "cache": {"status": "current" if cache_matches else "stale" if cached else "missing",
                  "matches_current_selection": cache_matches, "generated_at": cached.get("generated_at")},
    }
