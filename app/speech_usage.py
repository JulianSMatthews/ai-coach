"""Bounded, idempotent metering of browser Speech SDK turns, without transcripts."""
from __future__ import annotations

import math
import re
import hashlib

from sqlalchemy import text

from .db import SessionLocal
from .models import UsageEvent
from .usage import ensure_usage_schema, log_usage_event


def record_browser_speech_usage(user_id: int, payload: dict) -> bool:
    request_id = payload.get("request_id")
    feature = payload.get("feature")
    seconds = payload.get("audio_seconds")
    region = payload.get("region")
    if not isinstance(request_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{16,100}", request_id):
        raise ValueError("A valid speech request ID is required.")
    if feature not in {"insight_dictation", "recovery_checkin"}:
        raise ValueError("Choose a supported speech feature.")
    if region is not None and (not isinstance(region, str) or not re.fullmatch(r"[a-z0-9]{2,40}", region)):
        raise ValueError("Choose a valid speech region.")
    if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not math.isfinite(seconds) or not 0 < seconds <= 600:
        raise ValueError("Speech duration must be between zero and 600 seconds.")
    ensure_usage_schema()
    event_id = f"browser-stt-{int(user_id)}-{hashlib.sha256(request_id.encode('utf-8')).hexdigest()}"
    with SessionLocal() as session:
        # Serialize duplicate completion requests across API processes on Postgres.
        if session.get_bind().dialect.name == "postgresql":
            session.execute(text("SELECT pg_advisory_xact_lock(hashtext(:key))"), {"key": event_id})
        if session.query(UsageEvent.id).filter(UsageEvent.request_id == event_id, UsageEvent.product == "stt").first():
            return False
        log_usage_event(
            user_id=int(user_id), provider="azure", product="stt", model="speech-to-text",
            units=float(seconds), unit_type="audio_seconds", request_id=event_id,
            duration_ms=round(seconds * 1000), tag=feature,
            meta={"feature": feature, "usage_source": "estimate", "measurement": "browser_elapsed",
                  **({"region": region} if region else {})},
            session=session, commit=False, ensure=False,
        )
        session.commit()
    return True
