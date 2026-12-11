from __future__ import annotations

import os
import json
import math
import time
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo
from typing import Any

from sqlalchemy import desc, select, text as sa_text

from .db import SessionLocal, engine
from .models import AssessmentRun, DailyPillarTrackerEntry, EducationConceptInsight, PillarCueQuote, PillarQuoteCue, PillarResult, OKRObjective, OKRKeyResult, OKRKrEntry, User, UserPreference
from .okr import _GUIDE, _guess_concept_from_description, _normalize_concept_key
from .pillar_config import active_pillar_keys, pillar_label
from .prompts import run_llm_prompt
_TRACKER_SCHEMA_READY = False
_TRACKER_TIMEZONE = (os.getenv("PILLAR_TRACKER_TIMEZONE") or "Europe/London").strip() or "Europe/London"
_FASTING_MODE_PREF_KEY = "weekly_objectives_fasting_mode"
_FASTING_GOAL_DAYS_PREF_KEY = "weekly_objectives_fasting_goal_days"
_ALCOHOL_TRACKING_PREF_KEY = "weekly_objectives_alcohol_tracking"
_ALCOHOL_GOAL_UNITS_PREF_KEY = "weekly_objectives_alcohol_goal_units"
_HEAT_EXPOSURE_MINUTES_PREF_KEY = "weekly_objectives_heat_exposure_minutes"
_HEAT_EXPOSURE_SESSIONS_PREF_KEY = "weekly_objectives_heat_exposure_sessions"
_COLD_EXPOSURE_MINUTES_PREF_KEY = "weekly_objectives_cold_exposure_minutes"
_COLD_EXPOSURE_SESSIONS_PREF_KEY = "weekly_objectives_cold_exposure_sessions"
_OMEGA_3_DAYS_PREF_KEY = "weekly_objectives_omega_3_days"
_VITAMIN_D_DAYS_PREF_KEY = "weekly_objectives_vitamin_d_days"
_CREATINE_DAYS_PREF_KEY = "weekly_objectives_creatine_days"
_MAGNESIUM_DAYS_PREF_KEY = "weekly_objectives_magnesium_days"
_LATEST_TRACKER_FOCUS_PREF_KEY = "coach_home_latest_tracker_focus"
_APP_SETUP_COMPLETED_PREF_KEY = "app_setup_completed"
_HOME_PILLAR_QUOTE_FALLBACKS: dict[str, str] = {
    "reflection": "Notice one honest signal today and let it guide your next choice.",
    "purpose": "Purpose becomes clearer when today reflects what matters, not just what needs doing.",
    "resilience": "Pause early, respond deliberately, and protect your calm under pressure.",
    "recovery": "Give your body enough space to reset before asking for more.",
    "nutrition": "Make the next meal simple, steady, and supportive of your energy.",
    "training": "Move with intent today; consistency is the part that compounds.",
}
_HOME_PILLAR_QUOTE_FALLBACK_VALUES = {
    " ".join(value.strip().split())
    for value in _HOME_PILLAR_QUOTE_FALLBACKS.values()
    if str(value or "").strip()
}
_HOME_PILLAR_QUOTE_GUIDANCE: dict[str, str] = {
    "reflection": "For Reflection, make it about self-understanding, emotional signals, and what the pattern may reveal.",
    "purpose": "For Purpose, make it reflective and insight-led rather than about choosing an action.",
    "resilience": "For Resilience, make it about emotional capacity, pressure, recovery from stress, or how the user relates to challenge.",
    "recovery": "For Recovery, make it about the user's capacity to restore, reset, and protect energy, not sleep performance.",
    "nutrition": "For Nutrition, make it about how food choices may be affecting energy, steadiness, or self-care, not diet compliance.",
    "training": "For Training, make it about body confidence, capability, and rhythm, not workout completion or progression.",
}
_QUOTE_LED_PILLARS = {"reflection", "purpose", "resilience", "recovery", "nutrition", "training"}
_EDUCATION_INSIGHT_PILLARS: set[str] = set()
_QUOTE_LED_CUE_BANK: dict[str, tuple[dict[str, str], ...]] = {
    "reflection": (
        {
            "quote": "The unexamined life is not worth living.",
            "author": "Socrates",
            "reflection": "Reflection begins when you pause long enough to understand what your choices, feelings and patterns are trying to show you.",
        },
        {
            "quote": "Knowing yourself is the beginning of all wisdom.",
            "author": "Aristotle",
            "reflection": "Self-awareness turns experience into learning, helping you notice what supports you and what quietly pulls you away from yourself.",
        },
        {
            "quote": "Turn your wounds into wisdom.",
            "author": "Rumi",
            "reflection": "Reflection helps difficult moments become information, not identity, so the past can guide you without defining you.",
        },
    ),
    "purpose": (
        {
            "quote": "He who has a why to live can bear almost any how.",
            "author": "Friedrich Nietzsche",
            "reflection": "Purpose is not about life being easy; it is about staying connected to meaning when the path becomes demanding.",
        },
        {
            "quote": "Act as if what you do makes a difference. It does.",
            "author": "William James",
            "reflection": "Purpose is often built through repeated small choices that remind you your presence, effort and direction matter.",
        },
        {
            "quote": "Be yourself; everyone else is already taken.",
            "author": "Oscar Wilde",
            "reflection": "Purpose becomes clearer when you stop borrowing other people's paths and pay attention to what feels true for you.",
        },
    ),
    "resilience": (
        {
            "quote": "What stands in the way becomes the way.",
            "author": "Marcus Aurelius",
            "reflection": "Resilience grows when challenge becomes something to work with, not a sign that you are on the wrong path.",
        },
        {
            "quote": "No man is free who is not master of himself.",
            "author": "Epictetus",
            "reflection": "Resilience is strengthened by the space between feeling pressure and choosing how you want to respond.",
        },
        {
            "quote": "Our greatest glory is not in never falling, but in rising every time we fall.",
            "author": "Confucius",
            "reflection": "Resilience is less about avoiding difficulty and more about returning to yourself after difficult moments.",
        },
    ),
    "recovery": (
        {
            "quote": "Rest is not idleness.",
            "author": "John Lubbock",
            "reflection": "Recovery is part of growth, not time away from it; your body needs space to restore before it can respond well.",
        },
        {
            "quote": "There is more to life than increasing its speed.",
            "author": "Mahatma Gandhi",
            "reflection": "Recovery begins when you stop treating pace as proof of progress and let steadiness support your energy.",
        },
        {
            "quote": "Take rest; a field that has rested gives a bountiful crop.",
            "author": "Ovid",
            "reflection": "Recovery creates the conditions for future effort, letting restoration become part of the work rather than an interruption.",
        },
    ),
    "nutrition": (
        {
            "quote": "Moderation is the silken string running through the pearl chain of all virtues.",
            "author": "Joseph Hall",
            "reflection": "Nutrition works best when it supports steadiness and care, without turning every choice into pressure.",
        },
        {
            "quote": "To eat is a necessity, but to eat intelligently is an art.",
            "author": "Francois de La Rochefoucauld",
            "reflection": "Nutrition becomes more useful when awareness guides the pattern, not perfection, rules or judgement.",
        },
        {
            "quote": "First we make our habits, then our habits make us.",
            "author": "John Dryden",
            "reflection": "Nutrition improves through repeated small patterns that make steady energy easier than constant correction.",
        },
    ),
    "training": (
        {
            "quote": "Well done is better than well said.",
            "author": "Benjamin Franklin",
            "reflection": "Training confidence grows through repeated effort, where small completed sessions matter more than perfect intentions.",
        },
        {
            "quote": "Energy and persistence conquer all things.",
            "author": "Benjamin Franklin",
            "reflection": "Training is built by showing up with patience, letting consistent movement compound into capability.",
        },
        {
            "quote": "The journey of a thousand miles begins with one step.",
            "author": "Lao Tzu",
            "reflection": "Training becomes sustainable when the next step feels possible, repeatable and connected to the body you are building.",
        },
    ),
}
_HEAT_EXPOSURE_MINUTE_OPTIONS = {10, 15, 20, 25, 30}
_COLD_EXPOSURE_MINUTE_OPTIONS = {1, 2, 3, 5, 10}
_SUPPLEMENT_TRACKER_CONFIG: tuple[dict[str, str], ...] = (
    {
        "pillar_key": "nutrition",
        "concept_key": "omega_3",
        "label": "Omega 3",
        "helper": "Taken today?",
        "pref_key": _OMEGA_3_DAYS_PREF_KEY,
        "target_label": "omega 3",
    },
    {
        "pillar_key": "nutrition",
        "concept_key": "vitamin_d",
        "label": "Vitamin D",
        "helper": "Taken today?",
        "pref_key": _VITAMIN_D_DAYS_PREF_KEY,
        "target_label": "vitamin D",
    },
    {
        "pillar_key": "training",
        "concept_key": "creatine",
        "label": "Creatine",
        "helper": "Taken today?",
        "pref_key": _CREATINE_DAYS_PREF_KEY,
        "target_label": "creatine",
    },
    {
        "pillar_key": "recovery",
        "concept_key": "magnesium",
        "label": "Magnesium",
        "helper": "Taken today?",
        "pref_key": _MAGNESIUM_DAYS_PREF_KEY,
        "target_label": "magnesium",
    },
)
_SUPPLEMENT_TRACKER_BY_CONCEPT = {
    str(item["concept_key"]): item for item in _SUPPLEMENT_TRACKER_CONFIG
}
try:
    _TRACKER_YESTERDAY_GRACE_HOUR = int((os.getenv("PILLAR_TRACKER_YESTERDAY_GRACE_HOUR") or "12").strip() or "12")
except Exception:
    _TRACKER_YESTERDAY_GRACE_HOUR = 12


@dataclass(frozen=True)
class PillarTrackerOption:
    value: float
    label: str


@dataclass(frozen=True)
class PillarTrackerConceptDefinition:
    concept_key: str
    label: str
    helper: str
    options: tuple[PillarTrackerOption, ...]
    target_value: float
    target_direction: str
    score_mode: str
    score_floor: float = 0.0
    score_ceiling: float = 1.0
    not_applicable_value: float | None = None


@dataclass(frozen=True)
class PillarTrackerResolvedTarget:
    source: str
    target_value: float | None
    target_direction: str
    target_unit: str | None
    target_period: str | None
    target_label: str | None
    metric_label: str | None
    success_value: float
    success_direction: str
    start_date: date | None = None


_SUBJECTIVE_OPTIONS = (
    PillarTrackerOption(0, "Not at all"),
    PillarTrackerOption(1, "A little"),
    PillarTrackerOption(2, "Mostly"),
    PillarTrackerOption(3, "Completely"),
)

# Resilience and recovery were originally binary, so their historical "Yes"
# values are stored as 1. Keep 1 as the ceiling when adding intermediate
# choices so old entries retain their original score and meaning.
_SUBJECTIVE_OPTIONS_BINARY_COMPATIBLE = (
    PillarTrackerOption(0, "Not at all"),
    PillarTrackerOption(1 / 3, "A little"),
    PillarTrackerOption(2 / 3, "Mostly"),
    PillarTrackerOption(1, "Completely"),
)

_BINARY_OPTIONS = (PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes"))
_HOW_WELL_OPTIONS = tuple(
    PillarTrackerOption(value, label)
    for value, label in ((0, "Not well"), (1 / 3, "Somewhat well"), (2 / 3, "Well"), (1, "Very well"))
)


PILLAR_TRACKER_CONFIG: dict[str, tuple[PillarTrackerConceptDefinition, ...]] = {
    "nutrition": (
        PillarTrackerConceptDefinition(
            concept_key="protein_intake",
            label="Protein",
            helper="portions today",
            options=tuple(PillarTrackerOption(float(v), label) for v, label in ((0, "0"), (1, "1"), (2, "2"), (3, "3"), (4, "4+"))),
            target_value=3,
            target_direction="gte",
            score_mode="scale",
            score_ceiling=4,
        ),
        PillarTrackerConceptDefinition(
            concept_key="fruit_veg",
            label="Fruit & Veg",
            helper="portions today",
            options=tuple(PillarTrackerOption(float(v), label) for v, label in ((0, "0"), (1, "1"), (2, "2"), (3, "3"), (4, "4"), (5, "5+"))),
            target_value=5,
            target_direction="gte",
            score_mode="scale",
            score_ceiling=5,
        ),
        PillarTrackerConceptDefinition(
            concept_key="hydration",
            label="Hydration",
            helper="litres today",
            options=tuple(
                PillarTrackerOption(float(v), label)
                for v, label in ((0, "0"), (0.5, "0.5L"), (1, "1L"), (1.5, "1.5L"), (2, "2L"), (2.5, "2.5L"), (3, "3L+"))
            ),
            target_value=2,
            target_direction="gte",
            score_mode="scale",
            score_ceiling=3,
        ),
        PillarTrackerConceptDefinition(
            concept_key="processed_food",
            label="Ultra-processed Food",
            helper="portions today",
            options=tuple(PillarTrackerOption(float(v), label) for v, label in ((0, "0"), (1, "1"), (2, "2"), (3, "3+"))),
            target_value=1,
            target_direction="lte",
            score_mode="reverse_scale",
            score_ceiling=3,
        ),
    ),
    "training": (
        PillarTrackerConceptDefinition(
            concept_key="cardio_frequency",
            label="Cardio",
            helper="20+ mins today",
            options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
            target_value=1,
            target_direction="gte",
            score_mode="binary",
        ),
        PillarTrackerConceptDefinition(
            concept_key="strength_training",
            label="Strength",
            helper="session today",
            options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
            target_value=1,
            target_direction="gte",
            score_mode="binary",
        ),
        PillarTrackerConceptDefinition(
            concept_key="flexibility_mobility",
            label="Mobility",
            helper="10+ mins today",
            options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
            target_value=1,
            target_direction="gte",
            score_mode="binary",
        ),
    ),
    "reflection": (
        PillarTrackerConceptDefinition(
            concept_key="emotional_awareness",
            label="Self & Emotional Awareness",
            helper="How aware were you of your thoughts, feelings and behaviours today?",
            options=_SUBJECTIVE_OPTIONS,
            target_value=2,
            target_direction="gte",
            score_mode="likert",
            score_ceiling=3,
        ),
        PillarTrackerConceptDefinition(
            concept_key="mindfulness_presence",
            label="Presence",
            helper="How present and engaged did you feel throughout today?",
            options=_SUBJECTIVE_OPTIONS,
            target_value=2,
            target_direction="gte",
            score_mode="likert",
            score_ceiling=3,
        ),
        PillarTrackerConceptDefinition(
            concept_key="pattern_recognition",
            label="Learning & Growth",
            helper="Did you notice a pattern or learn something about yourself today?",
            options=_BINARY_OPTIONS,
            target_value=1,
            target_direction="gte",
            score_mode="binary",
        ),
    ),
    "purpose": (
        PillarTrackerConceptDefinition(
            concept_key="meaning_fulfilment",
            label="Meaning & Direction",
            helper="How connected did you feel to what matters most to you today?",
            options=_SUBJECTIVE_OPTIONS,
            target_value=2,
            target_direction="gte",
            score_mode="likert",
            score_ceiling=3,
        ),
        PillarTrackerConceptDefinition(
            concept_key="values_alignment",
            label="Values",
            helper="How closely did you live according to your values today?",
            options=_SUBJECTIVE_OPTIONS,
            target_value=2,
            target_direction="gte",
            score_mode="likert",
            score_ceiling=3,
        ),
        PillarTrackerConceptDefinition(
            concept_key="contribution_connection",
            label="Contribution",
            helper="Did you positively contribute to someone else's day today?",
            options=_BINARY_OPTIONS,
            target_value=1,
            target_direction="gte",
            score_mode="binary",
        ),
    ),
    "resilience": (
        PillarTrackerConceptDefinition(
            concept_key="emotional_regulation",
            label="Emotional Regulation",
            helper="How well did you maintain or regain your emotional balance today?",
            options=_HOW_WELL_OPTIONS,
            target_value=2 / 3,
            target_direction="gte",
            score_mode="likert",
            score_ceiling=1,
        ),
        PillarTrackerConceptDefinition(
            concept_key="positive_connection",
            label="Enjoyment & Restoration",
            helper="Did you make time for something enjoyable or restorative today?",
            options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
            target_value=1,
            target_direction="gte",
            score_mode="binary",
        ),
        PillarTrackerConceptDefinition(
            concept_key="adaptability",
            label="Adaptability",
            helper="How well did you adapt to challenges or unexpected situations today?",
            options=(*_HOW_WELL_OPTIONS, PillarTrackerOption(-1, "No challenges or unexpected situations today")),
            target_value=2 / 3,
            target_direction="gte",
            score_mode="likert",
            score_ceiling=1,
            not_applicable_value=-1,
        ),
        PillarTrackerConceptDefinition(
            concept_key="support_connection",
            label="Support & Connection",
            helper="How connected and supported did you feel today?",
            options=_SUBJECTIVE_OPTIONS_BINARY_COMPATIBLE,
            target_value=2 / 3,
            target_direction="gte",
            score_mode="likert",
            score_ceiling=1,
        ),
    ),
    "recovery": (
        PillarTrackerConceptDefinition(
            concept_key="sleep_duration",
            label="7h+ Sleep",
            helper="last night",
            options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
            target_value=1,
            target_direction="gte",
            score_mode="binary",
        ),
        PillarTrackerConceptDefinition(
            concept_key="sleep_quality",
            label="Rested",
            helper="How rested and refreshed did you feel when you woke up?",
            options=_SUBJECTIVE_OPTIONS_BINARY_COMPATIBLE,
            target_value=2 / 3,
            target_direction="gte",
            score_mode="likert",
            score_ceiling=1,
        ),
        PillarTrackerConceptDefinition(
            concept_key="bedtime_consistency",
            label="Bedtime",
            helper="consistent last night",
            options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
            target_value=1,
            target_direction="gte",
            score_mode="binary",
        ),
    ),
}


# Existing answers retain their original questions and four-question scoring.
_LEGACY_REFLECTION_TRACKER_CONFIG = (
    PillarTrackerConceptDefinition(
        concept_key="self_awareness",
        label="Self-Awareness",
        helper="Did you take time to reflect on your thoughts, actions or decisions today?",
        options=_BINARY_OPTIONS,
        target_value=1,
        target_direction="gte",
        score_mode="binary",
    ),
    replace(
        PILLAR_TRACKER_CONFIG["reflection"][0],
        label="Emotional Awareness",
        helper="How emotionally aware did you feel today?",
    ),
    replace(
        PILLAR_TRACKER_CONFIG["reflection"][1],
        helper="How present and focused were you for most of today?",
    ),
    replace(PILLAR_TRACKER_CONFIG["reflection"][2], label="Learning & Patterns"),
)
_LEGACY_RESILIENCE_TRACKER_CONFIG = (
    replace(
        PILLAR_TRACKER_CONFIG["resilience"][0],
        label="Calm & Control",
        helper="How calm and in control did you feel for most of today?",
        options=_SUBJECTIVE_OPTIONS_BINARY_COMPATIBLE,
    ),
    replace(PILLAR_TRACKER_CONFIG["resilience"][1], label="Enjoyment / Restoration"),
    PillarTrackerConceptDefinition(
        concept_key="stress_recovery", label="Stress Recovery",
        helper="Did you use a reset or recovery strategy today?",
        options=_BINARY_OPTIONS, target_value=1, target_direction="gte", score_mode="binary",
    ),
    PillarTrackerConceptDefinition(
        concept_key="optimism_perspective", label="Perspective",
        helper="How positive and balanced was your perspective today?",
        options=_SUBJECTIVE_OPTIONS_BINARY_COMPATIBLE, target_value=2 / 3,
        target_direction="gte", score_mode="likert", score_ceiling=1,
    ),
    PillarTrackerConceptDefinition(
        concept_key="support_openness", label="Support",
        helper="Did you open up, ask for support, or let someone help today?",
        options=_BINARY_OPTIONS, target_value=1, target_direction="gte", score_mode="binary",
    ),
)
_LEGACY_PURPOSE_TRACKER_CONFIG = (
    replace(
        PILLAR_TRACKER_CONFIG["purpose"][0],
        label="Meaning",
        helper="How meaningful and worthwhile did today feel?",
    ),
    PillarTrackerConceptDefinition(
        concept_key="direction_vision", label="Direction",
        helper="Did your actions move you closer to what matters most?",
        options=_BINARY_OPTIONS, target_value=1, target_direction="gte", score_mode="binary",
    ),
    replace(
        PILLAR_TRACKER_CONFIG["purpose"][1],
        helper="How closely did you act in line with your values today?",
    ),
    replace(
        PILLAR_TRACKER_CONFIG["purpose"][2],
        helper="Did you positively contribute to or connect with someone today?",
    ),
)
_LEGACY_TRACKER_CONFIGS = {
    "reflection": _LEGACY_REFLECTION_TRACKER_CONFIG,
    "resilience": _LEGACY_RESILIENCE_TRACKER_CONFIG,
    "purpose": _LEGACY_PURPOSE_TRACKER_CONFIG,
}
_QUESTION_SET_VERSION = 2


def _versioned_pillar_for_concepts(required_concepts: tuple[PillarTrackerConceptDefinition, ...]) -> str | None:
    keys = frozenset(item.concept_key for item in required_concepts)
    for pillar_key, legacy in _LEGACY_TRACKER_CONFIGS.items():
        current_keys = frozenset(item.concept_key for item in PILLAR_TRACKER_CONFIG[pillar_key])
        legacy_keys = frozenset(item.concept_key for item in legacy)
        if keys in (current_keys, legacy_keys, current_keys | legacy_keys):
            return pillar_key
    return None


def _recorded_day_concepts(
    day_rows: dict[str, DailyPillarTrackerEntry],
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
) -> tuple[PillarTrackerConceptDefinition, ...]:
    pillar_key = _versioned_pillar_for_concepts(required_concepts)
    if not day_rows or pillar_key is None:
        return required_concepts
    shared_keys = {item.concept_key for item in PILLAR_TRACKER_CONFIG[pillar_key]} & {
        item.concept_key for item in _LEGACY_TRACKER_CONFIGS[pillar_key]
    }
    for concept_key in sorted(shared_keys):
        meta = getattr(day_rows.get(concept_key), "meta", None)
        if isinstance(meta, dict) and str(meta.get("question_set_version")) == str(_QUESTION_SET_VERSION):
            return PILLAR_TRACKER_CONFIG[pillar_key]
        if pillar_key == "purpose" and isinstance(meta, dict) and str(meta.get("question_set_version")) == "3":
            # Previously saved written answers used this same three-question shape.
            return PILLAR_TRACKER_CONFIG[pillar_key]
    return _LEGACY_TRACKER_CONFIGS[pillar_key]


def _is_historical_written_contribution(row: DailyPillarTrackerEntry | None) -> bool:
    meta = getattr(row, "meta", None)
    return isinstance(meta, dict) and str(meta.get("question_set_version")) == "3" and "answer_text" in meta


def _week_evaluation_concepts(
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
    entries_by_day: dict[date, dict[str, DailyPillarTrackerEntry]],
) -> tuple[PillarTrackerConceptDefinition, ...]:
    if _versioned_pillar_for_concepts(required_concepts) is None:
        return required_concepts
    definitions = {item.concept_key: item for item in required_concepts}
    for rows in entries_by_day.values():
        if rows:
            for item in _recorded_day_concepts(rows, required_concepts):
                definitions.setdefault(item.concept_key, item)
    return tuple(definitions.values())


def ensure_pillar_tracker_schema() -> None:
    global _TRACKER_SCHEMA_READY
    if _TRACKER_SCHEMA_READY:
        return
    try:
        DailyPillarTrackerEntry.__table__.create(bind=engine, checkfirst=True)
        PillarCueQuote.__table__.create(bind=engine, checkfirst=True)
        PillarQuoteCue.__table__.create(bind=engine, checkfirst=True)
        with engine.connect() as conn:
            conn.execute(sa_text("ALTER TABLE pillar_cue_quotes ADD COLUMN IF NOT EXISTS quote_date date;"))
            conn.execute(sa_text("ALTER TABLE pillar_cue_quotes ADD COLUMN IF NOT EXISTS pillar_key varchar(64);"))
            conn.execute(sa_text("ALTER TABLE pillar_cue_quotes ADD COLUMN IF NOT EXISTS quote text;"))
            conn.execute(sa_text("ALTER TABLE pillar_cue_quotes ADD COLUMN IF NOT EXISTS source_cache_key varchar(255);"))
            conn.execute(sa_text("ALTER TABLE pillar_cue_quotes ADD COLUMN IF NOT EXISTS meta json;"))
            conn.execute(sa_text("ALTER TABLE pillar_cue_quotes ADD COLUMN IF NOT EXISTS generated_at timestamp DEFAULT now();"))
            conn.execute(sa_text("ALTER TABLE pillar_cue_quotes ADD COLUMN IF NOT EXISTS created_at timestamp DEFAULT now();"))
            conn.execute(sa_text("ALTER TABLE pillar_cue_quotes ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now();"))
            conn.execute(sa_text("CREATE INDEX IF NOT EXISTS ix_pillar_cue_quotes_user_day ON pillar_cue_quotes(user_id, quote_date);"))
            conn.execute(sa_text("CREATE INDEX IF NOT EXISTS ix_pillar_cue_quotes_user_pillar_day ON pillar_cue_quotes(user_id, pillar_key, quote_date);"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS pillar_key varchar(64);"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS quote text;"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS author varchar(160);"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS reflection text;"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS cycle_index integer;"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true;"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS source varchar(64);"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS meta json;"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS created_at timestamp DEFAULT now();"))
            conn.execute(sa_text("ALTER TABLE pillar_quote_cues ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now();"))
            conn.execute(sa_text("CREATE UNIQUE INDEX IF NOT EXISTS uq_pillar_quote_cues_pillar_cycle ON pillar_quote_cues(pillar_key, cycle_index);"))
            conn.execute(sa_text("CREATE INDEX IF NOT EXISTS ix_pillar_quote_cues_pillar_active_cycle ON pillar_quote_cues(pillar_key, is_active, cycle_index);"))
            conn.commit()
        _TRACKER_SCHEMA_READY = True
    except Exception:
        _TRACKER_SCHEMA_READY = False
        raise


def tracker_today() -> date:
    return tracker_now().date()


def tracker_now() -> datetime:
    try:
        tz = ZoneInfo(_TRACKER_TIMEZONE)
    except Exception:
        tz = ZoneInfo("UTC")
    return datetime.now(tz)


def parse_tracker_anchor(raw: str | None) -> date | None:
    token = str(raw or "").strip()
    if not token:
        return None
    try:
        return date.fromisoformat(token)
    except Exception:
        return None


def _to_tracker_local_date(value: Any) -> date | None:
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    if not isinstance(value, datetime):
        return None
    try:
        tz = ZoneInfo(_TRACKER_TIMEZONE)
    except Exception:
        tz = ZoneInfo("UTC")
    current = value
    if current.tzinfo is None:
        current = current.replace(tzinfo=ZoneInfo("UTC"))
    return current.astimezone(tz).date()


def _pillar_allows_yesterday_catchup(pillar_key: str) -> bool:
    key = str(pillar_key or "").strip().lower()
    return key in PILLAR_TRACKER_CONFIG


def _pillar_yesterday_catchup_is_time_limited(pillar_key: str) -> bool:
    return False


def _yesterday_catchup_allowed(now: datetime | None = None) -> bool:
    current = now or tracker_now()
    return int(current.hour) < max(0, min(23, _TRACKER_YESTERDAY_GRACE_HOUR))


def _editable_tracker_dates_for_pillar(pillar_key: str, current_day: date | None = None) -> list[date]:
    today = current_day or tracker_today()
    dates = [today]
    if _pillar_allows_yesterday_catchup(pillar_key) and (
        not _pillar_yesterday_catchup_is_time_limited(pillar_key) or _yesterday_catchup_allowed()
    ):
        dates.insert(0, today - timedelta(days=1))
    return dates


def _last_week_anchor(current_day: date) -> date:
    return start_of_week(current_day - timedelta(days=7))


def _is_last_week_anchor(target_day: date, current_day: date) -> bool:
    return target_day == _last_week_anchor(current_day)


def _week_has_completed_tracker_days(user_id: int, pillar_key: str, anchor: date) -> bool:
    required_concepts = tracker_concepts_for_pillar(pillar_key, user_id=int(user_id))
    entries_by_day = _load_week_entries(user_id, pillar_key, anchor)
    return bool(_completed_days(entries_by_day, required_concepts))


def _viewable_tracker_dates_for_pillar(user_id: int, pillar_key: str, current_day: date | None = None) -> list[date]:
    today = current_day or tracker_today()
    dates: list[date] = []
    last_week = _last_week_anchor(today)
    if _week_has_completed_tracker_days(user_id, pillar_key, last_week):
        dates.append(last_week)
    dates.extend(_editable_tracker_dates_for_pillar(pillar_key, current_day=today))
    return dates


def _format_tracker_day_label(target_day: date, current_day: date) -> str:
    if target_day == current_day:
        return "Today"
    if target_day == current_day - timedelta(days=1):
        return "Yesterday"
    return f"{target_day.strftime('%a')} {target_day.day} {target_day.strftime('%b')}"


def _contextualize_helper_text(
    helper: str, pillar_key: str, target_day: date, current_day: date, *, exact_day: bool = False
) -> str:
    text = str(helper or "").strip()
    if not text:
        return text
    if target_day == current_day:
        return text
    if not exact_day:
        if target_day == current_day - timedelta(days=1) and _pillar_allows_yesterday_catchup(pillar_key):
            return (
                text.replace(" today?", " yesterday?")
                .replace(" Today?", " Yesterday?")
                .replace(" today", " yesterday")
                .replace(" Today", " Yesterday")
            )
        return text
    day_label = "yesterday" if target_day == current_day - timedelta(days=1) else "that day"
    return (
        text.replace("today", day_label)
        .replace("Today", day_label.capitalize())
        .replace("last night", "the night before")
        .replace("Last night", "The night before")
    )


def start_of_week(anchor: date) -> date:
    return anchor - timedelta(days=anchor.weekday())


def _week_days(anchor: date) -> list[date]:
    start = start_of_week(anchor)
    return [start + timedelta(days=offset) for offset in range(7)]


def _pillar_label(pillar_key: str) -> str:
    key = str(pillar_key or "").strip().lower()
    return pillar_label(key)


def _user_pref_value(session, user_id: int, key: str) -> str | None:
    row = (
        session.query(UserPreference)
        .filter(UserPreference.user_id == int(user_id), UserPreference.key == str(key))
        .one_or_none()
    )
    return str(getattr(row, "value", "") or "").strip() or None


def _user_pref_json(session, user_id: int, key: str) -> dict[str, Any] | None:
    raw = _user_pref_value(session, int(user_id), key)
    if not raw:
        return None
    try:
        payload = json.loads(raw)
        return payload if isinstance(payload, dict) else None
    except Exception:
        return None


def _set_user_pref_json(session, user_id: int, key: str, payload: dict[str, Any]) -> None:
    row = (
        session.query(UserPreference)
        .filter(UserPreference.user_id == int(user_id), UserPreference.key == str(key))
        .one_or_none()
    )
    raw = json.dumps(payload, default=str)
    if row is None:
        session.add(UserPreference(user_id=int(user_id), key=str(key), value=raw))
        return
    row.value = raw
    session.add(row)


def _wellbeing_tracking_settings(user_id: int) -> tuple[str, str]:
    with SessionLocal() as s:
        fasting_mode = (_user_pref_value(s, int(user_id), _FASTING_MODE_PREF_KEY) or "off").strip().lower()
        alcohol_tracking = (_user_pref_value(s, int(user_id), _ALCOHOL_TRACKING_PREF_KEY) or "off").strip().lower()
    if fasting_mode not in {"off", "12:12", "14:10", "16:8", "18:6"}:
        fasting_mode = "off"
    if alcohol_tracking not in {"on", "off"}:
        alcohol_tracking = "off"
    return fasting_mode, alcohol_tracking


def _wellbeing_weekly_targets(user_id: int) -> tuple[str, str, int, int]:
    with SessionLocal() as s:
        fasting_mode = (_user_pref_value(s, int(user_id), _FASTING_MODE_PREF_KEY) or "off").strip().lower()
        alcohol_tracking = (_user_pref_value(s, int(user_id), _ALCOHOL_TRACKING_PREF_KEY) or "off").strip().lower()
        fasting_goal_days_raw = _user_pref_value(s, int(user_id), _FASTING_GOAL_DAYS_PREF_KEY) or "0"
        alcohol_goal_units_raw = _user_pref_value(s, int(user_id), _ALCOHOL_GOAL_UNITS_PREF_KEY) or "0"
    if fasting_mode not in {"off", "12:12", "14:10", "16:8", "18:6"}:
        fasting_mode = "off"
    if alcohol_tracking not in {"on", "off"}:
        alcohol_tracking = "off"
    try:
        fasting_goal_days = int(float(str(fasting_goal_days_raw).strip() or "0"))
    except Exception:
        fasting_goal_days = 0
    try:
        alcohol_goal_units = int(float(str(alcohol_goal_units_raw).strip() or "0"))
    except Exception:
        alcohol_goal_units = 0
    fasting_goal_days = max(0, min(7, fasting_goal_days))
    alcohol_goal_units = max(0, min(50, alcohol_goal_units))
    if fasting_mode != "off" and fasting_goal_days <= 0:
        fasting_goal_days = 7
    if alcohol_tracking != "on":
        alcohol_goal_units = 0
    return fasting_mode, alcohol_tracking, fasting_goal_days, alcohol_goal_units


def _parse_int_choice(raw: str | None, *, allowed: set[int], default: int) -> int:
    try:
        value = int(float(str(raw or "").strip() or str(default)))
    except Exception:
        value = int(default)
    return value if value in allowed else int(default)


def _supplement_tracking_settings(user_id: int) -> dict[str, int]:
    with SessionLocal() as s:
        return {
            str(item["concept_key"]): _parse_int_choice(
                _user_pref_value(s, int(user_id), item["pref_key"]),
                allowed=set(range(0, 8)),
                default=0,
            )
            for item in _SUPPLEMENT_TRACKER_CONFIG
        }


def _optional_nutrition_tracker_concepts(user_id: int) -> tuple[PillarTrackerConceptDefinition, ...]:
    fasting_mode, alcohol_tracking = _wellbeing_tracking_settings(int(user_id))
    concepts: list[PillarTrackerConceptDefinition] = []
    if alcohol_tracking == "on":
        concepts.append(
            PillarTrackerConceptDefinition(
                concept_key="alcohol_units",
                label="Alcohol",
                helper="units today",
                options=tuple(
                    PillarTrackerOption(float(v), label)
                    for v, label in ((0, "0"), (1, "1"), (2, "2"), (3, "3"), (4, "4"), (5, "5"), (6, "6+"))
                ),
                target_value=0,
                target_direction="lte",
                score_mode="reverse_scale",
                score_ceiling=6,
            )
        )
    if fasting_mode != "off":
        concepts.append(
            PillarTrackerConceptDefinition(
                concept_key="fasting_adherence",
                label="Fasting",
                helper=f"Follow your {fasting_mode} plan today?",
                options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
                target_value=1,
                target_direction="gte",
                score_mode="binary",
            )
        )
    return tuple(concepts)


def _optional_supplement_tracker_concepts(user_id: int, pillar_key: str) -> tuple[PillarTrackerConceptDefinition, ...]:
    key = str(pillar_key or "").strip().lower()
    settings = _supplement_tracking_settings(int(user_id))
    concepts: list[PillarTrackerConceptDefinition] = []
    for item in _SUPPLEMENT_TRACKER_CONFIG:
        if str(item["pillar_key"]) != key:
            continue
        if int(settings.get(str(item["concept_key"]), 0) or 0) <= 0:
            continue
        concepts.append(
            PillarTrackerConceptDefinition(
                concept_key=str(item["concept_key"]),
                label=str(item["label"]),
                helper=str(item["helper"]),
                options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
                target_value=1,
                target_direction="gte",
                score_mode="binary",
            )
        )
    return tuple(concepts)


def _recovery_exposure_settings(user_id: int) -> dict[str, dict[str, int]]:
    with SessionLocal() as s:
        heat_minutes_raw = _user_pref_value(s, int(user_id), _HEAT_EXPOSURE_MINUTES_PREF_KEY)
        heat_sessions_raw = _user_pref_value(s, int(user_id), _HEAT_EXPOSURE_SESSIONS_PREF_KEY)
        cold_minutes_raw = _user_pref_value(s, int(user_id), _COLD_EXPOSURE_MINUTES_PREF_KEY)
        cold_sessions_raw = _user_pref_value(s, int(user_id), _COLD_EXPOSURE_SESSIONS_PREF_KEY)
    return {
        "heat_exposure": {
            "minutes": _parse_int_choice(heat_minutes_raw, allowed=_HEAT_EXPOSURE_MINUTE_OPTIONS, default=20),
            "sessions": _parse_int_choice(heat_sessions_raw, allowed=set(range(0, 8)), default=0),
        },
        "cold_exposure": {
            "minutes": _parse_int_choice(cold_minutes_raw, allowed=_COLD_EXPOSURE_MINUTE_OPTIONS, default=3),
            "sessions": _parse_int_choice(cold_sessions_raw, allowed=set(range(0, 8)), default=0),
        },
    }


def _optional_recovery_tracker_concepts(user_id: int) -> tuple[PillarTrackerConceptDefinition, ...]:
    settings = _recovery_exposure_settings(int(user_id))
    concepts: list[PillarTrackerConceptDefinition] = []
    heat = settings["heat_exposure"]
    if heat["sessions"] > 0:
        concepts.append(
            PillarTrackerConceptDefinition(
                concept_key="heat_exposure",
                label="Heat Exposure",
                helper=f"{heat['minutes']}+ mins today",
                options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
                target_value=1,
                target_direction="gte",
                score_mode="binary",
            )
        )
    cold = settings["cold_exposure"]
    if cold["sessions"] > 0:
        concepts.append(
            PillarTrackerConceptDefinition(
                concept_key="cold_exposure",
                label="Cold Exposure",
                helper=f"{cold['minutes']}+ mins today",
                options=(PillarTrackerOption(0, "No"), PillarTrackerOption(1, "Yes")),
                target_value=1,
                target_direction="gte",
                score_mode="binary",
            )
        )
    return tuple(concepts)


def _saved_tracker_focus_sort_key(item: dict[str, Any]) -> tuple[int, float, str]:
    target_met = item.get("target_met")
    score = _safe_float(item.get("score"))
    return (
        0 if target_met is False else 1,
        score if score is not None else 999.0,
        str(item.get("concept_key") or ""),
    )


def _record_latest_tracker_focus(
    session,
    *,
    user_id: int,
    pillar_key: str,
    score_date: date,
    session_day: date,
    normalized_rows: dict[str, dict[str, Any]],
) -> None:
    ranked = sorted(
        [
            {
                "concept_key": concept_key,
                "score": payload.get("score"),
                "target_met": payload.get("target_met"),
            }
            for concept_key, payload in normalized_rows.items()
            if payload.get("score") is not None or payload.get("target_met") is not None
        ],
        key=_saved_tracker_focus_sort_key,
    )
    selected = ranked[0] if ranked else {}
    _set_user_pref_json(
        session,
        int(user_id),
        _LATEST_TRACKER_FOCUS_PREF_KEY,
        {
            "pillar_key": str(pillar_key or "").strip().lower() or None,
            "score_date": score_date.isoformat(),
            "concept_key": str(selected.get("concept_key") or "").strip().lower() or None,
            "session_day": session_day.isoformat(),
            "saved_at": datetime.utcnow().replace(microsecond=0).isoformat(),
        },
    )


def get_recent_tracker_save_focus(user_id: int, *, current_day: date | None = None) -> dict[str, Any] | None:
    today = current_day or tracker_today()
    with SessionLocal() as s:
        payload = _user_pref_json(s, int(user_id), _LATEST_TRACKER_FOCUS_PREF_KEY) or {}
    if not payload:
        return None
    session_day = parse_tracker_anchor(str(payload.get("session_day") or "").strip())
    if session_day != today:
        return None
    pillar_key = str(payload.get("pillar_key") or "").strip().lower()
    if pillar_key not in PILLAR_TRACKER_CONFIG:
        return None
    score_date = parse_tracker_anchor(str(payload.get("score_date") or "").strip())
    if score_date is None:
        return None
    concept_key = _normalize_concept_key(payload.get("concept_key")) or None
    return {
        "pillar_key": pillar_key,
        "score_date": score_date,
        "concept_key": concept_key,
        "session_day": session_day,
        "saved_at": str(payload.get("saved_at") or "").strip() or None,
    }


def tracker_concepts_for_pillar(pillar_key: str, user_id: int | None = None) -> tuple[PillarTrackerConceptDefinition, ...]:
    key = str(pillar_key or "").strip().lower()
    concepts = PILLAR_TRACKER_CONFIG.get(key)
    if not concepts:
        raise ValueError(f"Unknown pillar: {pillar_key}")
    if key == "nutrition" and user_id is not None:
        return (
            concepts
            + _optional_nutrition_tracker_concepts(int(user_id))
            + _optional_supplement_tracker_concepts(int(user_id), key)
        )
    if key == "training" and user_id is not None:
        return concepts + _optional_supplement_tracker_concepts(int(user_id), key)
    if key == "recovery" and user_id is not None:
        return (
            concepts
            + _optional_recovery_tracker_concepts(int(user_id))
            + _optional_supplement_tracker_concepts(int(user_id), key)
        )
    return concepts


def _to_value_label(defn: PillarTrackerConceptDefinition, value: float | None) -> str | None:
    if value is None:
        return None
    for option in defn.options:
        if float(option.value) == float(value):
            return option.label
    if defn.score_mode == "binary":
        return "Yes" if float(value) >= 1 else "No"
    return str(value)


def _safe_float(value: Any) -> float | None:
    try:
        if value is None:
            return None
        return float(value)
    except Exception:
        return None


def _normalize_option_value(defn: PillarTrackerConceptDefinition, value: Any) -> float | None:
    normalized = _safe_float(value)
    if normalized is None:
        return None
    allowed_values = {float(option.value) for option in defn.options}
    if normalized in allowed_values:
        return normalized
    if defn.score_mode == "binary":
        return 1.0 if normalized >= 1.0 else 0.0
    return normalized


def _recorded_binary_reflection_label(defn: PillarTrackerConceptDefinition, row: DailyPillarTrackerEntry) -> str | None:
    """Recognise original binary answers without reinterpreting current scale values."""
    if (
        defn.concept_key not in {"emotional_awareness", "mindfulness_presence"}
        or defn.score_mode != "likert"
        or defn.score_floor != 0
        or defn.score_ceiling != 3
    ):
        return None
    label = str(getattr(row, "value_label", "") or "").strip().casefold()
    value = _safe_float(getattr(row, "value_num", None))
    # Stored Yes=1 overlaps today's A little=1. Only the recorded label proves
    # it was a positive binary answer; unlabelled/current scale answers stay put.
    if label == "yes" and value in {1.0, defn.score_ceiling}:
        return "Yes"
    if label == "no" and value == 0:
        return "No"
    return None


def _recorded_option_value(defn: PillarTrackerConceptDefinition, row: DailyPillarTrackerEntry) -> float | None:
    label = _recorded_binary_reflection_label(defn, row)
    if label == "Yes":
        return defn.score_ceiling
    if label == "No":
        return defn.score_floor
    return _normalize_option_value(defn, getattr(row, "value_num", None))


def _recorded_value_label(defn: PillarTrackerConceptDefinition, row: DailyPillarTrackerEntry, value: float) -> str | None:
    return (
        _recorded_binary_reflection_label(defn, row)
        or _to_value_label(defn, value)
        or str(getattr(row, "value_label", "") or "").strip()
        or None
    )


def _is_not_applicable(defn: PillarTrackerConceptDefinition, value: float | None) -> bool:
    return defn.not_applicable_value is not None and value == defn.not_applicable_value


def _score_value(defn: PillarTrackerConceptDefinition, value: float) -> int | None:
    if _is_not_applicable(defn, value):
        return None
    if defn.score_mode == "binary":
        return 100 if value >= 1 else 0
    if defn.score_mode == "likert":
        ceiling = max(defn.score_ceiling, defn.score_floor + 1)
        pct = (value - defn.score_floor) / (ceiling - defn.score_floor)
        return int(round(max(0.0, min(1.0, pct)) * 100))
    if defn.score_mode == "reverse_scale":
        ceiling = max(1.0, defn.score_ceiling)
        pct = 1.0 - (max(0.0, min(ceiling, value)) / ceiling)
        return int(round(max(0.0, min(1.0, pct)) * 100))
    ceiling = max(1.0, defn.score_ceiling)
    pct = max(0.0, min(ceiling, value)) / ceiling
    return int(round(max(0.0, min(1.0, pct)) * 100))


def _value_meets_threshold(direction: str, threshold: float, value: float) -> bool:
    if direction == "lte":
        return value <= threshold
    return value >= threshold


def _target_period_from_unit(unit: str | None) -> str | None:
    token = str(unit or "").strip().lower()
    if token.endswith("/week") or token.endswith("per week") or token.endswith("week"):
        return "week"
    if token.endswith("/day") or token.endswith("per day") or token.endswith("day"):
        return "day"
    return None


def _format_target_number(value: float | None) -> str | None:
    if value is None:
        return None
    rounded = round(float(value), 2)
    if abs(rounded - round(rounded)) < 1e-9:
        return str(int(round(rounded)))
    return f"{rounded:.2f}".rstrip("0").rstrip(".")


def _format_target_label(value: float | None, unit: str | None) -> str | None:
    number = _format_target_number(value)
    if not number:
        return None
    unit_text = str(unit or "").strip()
    if unit_text:
        return f"Target {number} {unit_text}"
    return f"Target {number}"


def _format_progress_label(prefix: str, value: float | None, unit: str | None) -> str | None:
    number = _format_target_number(value)
    if not number:
        return None
    unit_text = str(unit or "").strip()
    if unit_text:
        return f"{prefix} {number} {unit_text}"
    return f"{prefix} {number}"


def _format_week_progress_label(value: float | None, unit: str | None) -> str | None:
    number = _format_target_number(value)
    if not number:
        return None
    unit_text = str(unit or "").strip().lower()
    if unit_text.endswith("/week"):
        noun = unit_text[: -len("/week")].strip()
        if noun:
            return f"Recorded {number} {noun} so far this week"
    if unit_text.endswith("per week"):
        noun = unit_text[: -len("per week")].strip()
        if noun:
            return f"Recorded {number} {noun} so far this week"
    if unit_text:
        return f"Recorded {number} {unit_text} so far this week"
    return f"Recorded {number} so far this week"


def _user_tracker_start_date(user_id: int, user: User | None = None) -> date | None:
    row = user
    if row is None:
        with SessionLocal() as s:
            row = s.get(User, int(user_id))
    if row is None:
        return None
    anchor_raw = getattr(row, "first_assessment_completed", None) or getattr(row, "created_on", None)
    return _to_tracker_local_date(anchor_raw)


def _later_date(left: date | None, right: date | None) -> date | None:
    if left is None:
        return right
    if right is None:
        return left
    return max(left, right)


def _effective_okr_window_start(resolved_target: PillarTrackerResolvedTarget, week_days: list[date], anchor: date) -> date:
    effective_start = week_days[0]
    if resolved_target.start_date is not None and resolved_target.start_date > effective_start:
        effective_start = min(anchor, resolved_target.start_date)
    return effective_start


def _concept_okr_actual_achieved(
    evaluations_for_concept: dict[date, dict[str, Any]],
    resolved_target: PillarTrackerResolvedTarget,
    anchor: date,
    week_days: list[date],
) -> dict[str, Any]:
    effective_start = _effective_okr_window_start(resolved_target, week_days, anchor)
    logged_values = [
        _safe_float((evaluations_for_concept.get(day) or {}).get("okr_value", (evaluations_for_concept.get(day) or {}).get("value")))
        for day in week_days
        if effective_start <= day <= anchor
        and not (evaluations_for_concept.get(day) or {}).get("not_applicable")
    ]
    logged_days = len([value for value in logged_values if value is not None])
    return _okr_actual_achieved_from_logged_values(
        logged_values,
        resolved_target,
        elapsed_days=logged_days,
    )


def _okr_actual_achieved_from_logged_values(
    logged_values: list[float | None],
    resolved_target: PillarTrackerResolvedTarget,
    *,
    elapsed_days: int | None = None,
) -> dict[str, Any]:
    target_value = _safe_float(resolved_target.target_value)
    if target_value is None or resolved_target.target_period not in {"day", "week"}:
        return {
            "on_track": None,
            "actual_value": None,
            "detail_label": None,
            "logged_days": 0,
        }
    logged_values = [value for value in logged_values if value is not None]
    if not logged_values:
        return {
            "on_track": None,
            "actual_value": None,
            "detail_label": None,
            "logged_days": 0,
        }
    average_value_per_logged_day = sum(logged_values) / float(len(logged_values))
    if resolved_target.target_period == "week":
        actual_value = sum(logged_values)
        expected_value = target_value
        if elapsed_days is not None and elapsed_days > 0:
            expected_value = (target_value * min(max(int(elapsed_days), 0), 7)) / 7.0
        detail_label = _format_week_progress_label(actual_value, resolved_target.target_unit)
    else:
        actual_value = average_value_per_logged_day
        expected_value = target_value
        detail_label = _format_progress_label("Actual", actual_value, resolved_target.target_unit)
    return {
        "on_track": _value_meets_threshold(resolved_target.target_direction, expected_value, actual_value),
        "actual_value": actual_value,
        "detail_label": detail_label,
        "logged_days": len(logged_values),
    }


def _resolve_pillar_targets_for_user_with_session(
    s,
    user_id: int,
    pillar_key: str,
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
) -> tuple[dict[str, PillarTrackerResolvedTarget], dict[str, OKRKeyResult]]:
    key = str(pillar_key or "").strip().lower()
    resolved = {
        item.concept_key: _default_resolved_target_for_user(int(user_id), key, item)
        for item in required_concepts
    }
    user = s.get(User, int(user_id))
    user_start_date = _user_tracker_start_date(user_id, user=user)
    objective = (
        s.execute(
            select(OKRObjective)
            .where(
                OKRObjective.owner_user_id == int(user_id),
                OKRObjective.pillar_key == key,
            )
            .order_by(desc(OKRObjective.created_at), desc(OKRObjective.id))
        )
        .scalars()
        .first()
    )
    if objective is None:
        return resolved, {}
    objective_start_date = _to_tracker_local_date(getattr(objective, "created_at", None))
    rows = (
        s.execute(
            select(OKRKeyResult)
            .where(OKRKeyResult.objective_id == int(objective.id))
            .order_by(desc(OKRKeyResult.updated_at), desc(OKRKeyResult.id))
        )
        .scalars()
        .all()
    )
    best_by_concept: dict[str, OKRKeyResult] = {}
    for row in rows:
        concept_key = _extract_kr_concept_key(key, row)
        if not concept_key or concept_key not in resolved:
            continue
        current = best_by_concept.get(concept_key)
        if current is None or _kr_priority(row) > _kr_priority(current):
            best_by_concept[concept_key] = row
    for concept_key, kr in best_by_concept.items():
        current = resolved[concept_key]
        target_value = _safe_float(getattr(kr, "target_num", None))
        unit = str(getattr(kr, "unit", "") or "").strip() or current.target_unit
        target_period, start_date = _tracker_target_start_date(
            current=current,
            user_start_date=user_start_date,
            objective_start_date=objective_start_date,
            kr=kr,
            unit=unit,
        )
        resolved[concept_key] = PillarTrackerResolvedTarget(
            source="okr" if target_value is not None else current.source,
            target_value=target_value if target_value is not None else current.target_value,
            target_direction=current.target_direction,
            target_unit=unit,
            target_period=target_period,
            target_label=_format_target_label(target_value, unit) if target_value is not None else current.target_label,
            metric_label=str(getattr(kr, "metric_label", "") or "").strip() or current.metric_label,
            success_value=current.success_value,
            success_direction=current.success_direction,
            start_date=start_date,
        )
    return resolved, best_by_concept


def _sync_pillar_tracker_actuals_to_okrs(
    s,
    *,
    user_id: int,
    pillar_key: str,
    anchor_date: date,
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
) -> None:
    key = str(pillar_key or "").strip().lower()
    resolved_targets, best_by_concept = _resolve_pillar_targets_for_user_with_session(
        s,
        user_id=user_id,
        pillar_key=key,
        required_concepts=required_concepts,
    )
    if not best_by_concept:
        return
    concept_defs = {item.concept_key: item for item in required_concepts}
    week_days = _week_days(anchor_date)
    tracker_rows = (
        s.execute(
            select(DailyPillarTrackerEntry)
            .where(
                DailyPillarTrackerEntry.user_id == int(user_id),
                DailyPillarTrackerEntry.pillar_key == key,
            )
            .order_by(DailyPillarTrackerEntry.score_date.asc(), DailyPillarTrackerEntry.id.asc())
        )
        .scalars()
        .all()
    )
    rows_by_concept: dict[str, list[DailyPillarTrackerEntry]] = {}
    rows_by_day: dict[date, dict[str, DailyPillarTrackerEntry]] = {}
    for row in tracker_rows:
        rows_by_day.setdefault(row.score_date, {})[row.concept_key] = row
    for row in tracker_rows:
        concept_key = str(getattr(row, "concept_key", "") or "").strip().lower()
        day_concepts = _recorded_day_concepts(rows_by_day.get(row.score_date, {}), required_concepts)
        if concept_key in best_by_concept and any(item.concept_key == concept_key for item in day_concepts):
            rows_by_concept.setdefault(concept_key, []).append(row)
    sync_time = datetime.utcnow().replace(microsecond=0)
    sync_note = f"daily_tracker_sync:{anchor_date.isoformat()}"
    for concept_key, kr in best_by_concept.items():
        resolved_target = resolved_targets.get(concept_key)
        concept_def = concept_defs.get(concept_key)
        if resolved_target is None or concept_def is None:
            continue
        effective_start = _effective_okr_window_start(resolved_target, week_days, anchor_date)
        logged_values: list[float | None] = []
        for row in rows_by_concept.get(concept_key, []):
            if _is_historical_written_contribution(row):
                continue
            row_date = getattr(row, "score_date", None)
            if not isinstance(row_date, date):
                continue
            if row_date > anchor_date:
                continue
            if row_date < effective_start:
                continue
            value = _normalize_option_value(concept_def, getattr(row, "value_num", None))
            if _is_not_applicable(concept_def, value):
                continue
            logged_values.append(value)
        logged_days = len([value for value in logged_values if value is not None])
        actual_progress = _okr_actual_achieved_from_logged_values(
            logged_values,
            resolved_target,
            elapsed_days=logged_days,
        )
        actual_value = _safe_float(actual_progress.get("actual_value"))
        kr.actual_num = actual_value
        kr.updated_at = sync_time
        existing_entry = (
            s.execute(
                select(OKRKrEntry)
                .where(
                    OKRKrEntry.key_result_id == int(kr.id),
                    OKRKrEntry.source == "pillar_tracker",
                    OKRKrEntry.note == sync_note,
                )
                .order_by(desc(OKRKrEntry.occurred_at), desc(OKRKrEntry.id))
            )
            .scalars()
            .first()
        )
        if existing_entry is None:
            existing_entry = OKRKrEntry(
                key_result_id=int(kr.id),
                occurred_at=sync_time,
                source="pillar_tracker",
                note=sync_note,
            )
            s.add(existing_entry)
        existing_entry.actual_num = actual_value
        existing_entry.occurred_at = sync_time
        s.add(kr)


def _score_against_daily_target(
    defn: PillarTrackerConceptDefinition,
    value: float,
    *,
    target_value: float | None,
    target_direction: str,
) -> int | None:
    if _is_not_applicable(defn, value):
        return None
    target = _safe_float(target_value)
    if target is None or target <= 0:
        return _score_value(defn, value)
    if target_direction == "lte":
        if value <= target:
            return 100
        ceiling = max(target + 1.0, float(defn.score_ceiling or 0) or (target + 1.0))
        span = max(1.0, ceiling - target)
        pct = 1.0 - min(max(value - target, 0.0), span) / span
        return int(round(max(0.0, min(1.0, pct)) * 100))
    pct = max(0.0, min(1.0, value / target))
    return int(round(pct * 100))


def _kr_notes_dict(notes: str | None) -> dict[str, Any]:
    if not notes:
        return {}
    try:
        data = json.loads(notes)
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def _guide_meta(pillar_key: str, concept_key: str) -> dict[str, str]:
    return ((_GUIDE.get(str(pillar_key or "").strip().lower(), {}) or {}).get(str(concept_key or "").strip().lower(), {}) or {})


def _extract_kr_concept_key(pillar_key: str, kr: OKRKeyResult) -> str | None:
    notes_dict = _kr_notes_dict(getattr(kr, "notes", None))
    concept_key = notes_dict.get("concept_key")
    if concept_key:
        concept_key = str(concept_key).split(".")[-1]
    if not concept_key:
        concept_key = _guess_concept_from_description(pillar_key, getattr(kr, "description", "") or "")
    normalized = _normalize_concept_key(concept_key) if concept_key else ""
    return normalized or None


def _kr_priority(kr: OKRKeyResult) -> tuple[int, int, int]:
    status_token = str(getattr(kr, "status", "") or "").strip().lower()
    target_present = 1 if _safe_float(getattr(kr, "target_num", None)) is not None else 0
    active = 1 if status_token in {"", "active"} else 0
    return (active, target_present, int(getattr(kr, "id", 0) or 0))


def _tracker_target_start_date(
    *,
    current: PillarTrackerResolvedTarget,
    user_start_date: date | None,
    objective_start_date: date | None,
    kr: OKRKeyResult,
    unit: str | None,
) -> tuple[str | None, date | None]:
    target_period = _target_period_from_unit(unit) or current.target_period
    if target_period == "week":
        # Tracker views should always reflect the whole recorded week to date for
        # the currently active weekly target, not only rows after the objective/KR
        # was created midweek.
        return target_period, user_start_date or current.start_date
    return target_period, _later_date(user_start_date, objective_start_date) or current.start_date


def _weekly_expected_value(
    resolved_target: PillarTrackerResolvedTarget,
    *,
    elapsed_days: int,
) -> float:
    target_value = _safe_float(resolved_target.target_value) or 0.0
    unit = str(resolved_target.target_unit or "").strip().lower()
    if unit in {"sessions/week", "days/week", "nights/week"}:
        return float(_week_target_expected(target_value, elapsed_days))
    return (target_value * min(max(int(elapsed_days), 0), 7)) / 7.0


def _weekly_score_against_target(
    *,
    actual_value: float,
    expected_value: float,
    resolved_target: PillarTrackerResolvedTarget,
) -> int:
    direction = str(resolved_target.target_direction or "gte").strip().lower()
    target_value = _safe_float(resolved_target.target_value) or 0.0
    if direction == "lte":
        if expected_value <= 0:
            return 100 if actual_value <= 0 else 0
        if actual_value <= expected_value:
            return 100
        ceiling = max(target_value, expected_value, 1.0)
        span = max(1.0, ceiling - expected_value)
        pct = 1.0 - min(max(actual_value - expected_value, 0.0), span) / span
        return int(round(max(0.0, min(1.0, pct)) * 100))
    if expected_value <= 0:
        return 100
    pct = max(0.0, min(1.0, actual_value / expected_value))
    return int(round(pct * 100))


def _default_resolved_target(pillar_key: str, defn: PillarTrackerConceptDefinition) -> PillarTrackerResolvedTarget:
    guide = _guide_meta(pillar_key, defn.concept_key)
    unit = guide.get("unit")
    period = _target_period_from_unit(unit)
    default_target = defn.target_value if period != "week" else None
    return PillarTrackerResolvedTarget(
        source="default",
        target_value=default_target,
        target_direction=defn.target_direction,
        target_unit=unit,
        target_period=period,
        target_label=_format_target_label(default_target, unit),
        metric_label=guide.get("label"),
        success_value=defn.target_value,
        success_direction=defn.target_direction,
        start_date=None,
    )


def _default_resolved_target_for_user(
    user_id: int,
    pillar_key: str,
    defn: PillarTrackerConceptDefinition,
) -> PillarTrackerResolvedTarget:
    key = str(pillar_key or "").strip().lower()
    if key == "nutrition" and defn.concept_key == "alcohol_units":
        _fasting_mode, _alcohol_tracking, _fasting_goal_days, alcohol_goal_units = _wellbeing_weekly_targets(int(user_id))
        return PillarTrackerResolvedTarget(
            source="default",
            target_value=float(alcohol_goal_units),
            target_direction="lte",
            target_unit="units/week",
            target_period="week",
            target_label=(
                "Keep alcohol at 0 units this week"
                if alcohol_goal_units <= 0
                else f"Keep alcohol within {alcohol_goal_units} units this week"
            ),
            metric_label="alcohol units",
            success_value=0.0,
            success_direction="lte",
            start_date=None,
        )
    if key == "nutrition" and defn.concept_key == "fasting_adherence":
        fasting_mode, _alcohol_tracking, fasting_goal_days, _alcohol_goal_units = _wellbeing_weekly_targets(int(user_id))
        label = "Follow your fasting plan this week"
        if fasting_mode and fasting_mode != "off":
            label = f"Hit {fasting_goal_days} {fasting_mode} fasting days this week"
        return PillarTrackerResolvedTarget(
            source="default",
            target_value=float(fasting_goal_days),
            target_direction="gte",
            target_unit="days/week",
            target_period="week",
            target_label=label,
            metric_label="fasting adherence",
            success_value=1.0,
            success_direction="gte",
            start_date=None,
        )
    if key == "recovery" and defn.concept_key in {"heat_exposure", "cold_exposure"}:
        settings = _recovery_exposure_settings(int(user_id))
        exposure = settings.get(defn.concept_key, {})
        sessions = int(exposure.get("sessions") or 0)
        minutes = int(exposure.get("minutes") or 0)
        label = "heat exposure" if defn.concept_key == "heat_exposure" else "cold exposure"
        return PillarTrackerResolvedTarget(
            source="default",
            target_value=float(sessions),
            target_direction="gte",
            target_unit="sessions/week",
            target_period="week",
            target_label=f"Hit {sessions} {label} sessions of {minutes}+ mins this week",
            metric_label=f"{label} sessions",
            success_value=1.0,
            success_direction="gte",
            start_date=None,
        )
    supplement = _SUPPLEMENT_TRACKER_BY_CONCEPT.get(str(defn.concept_key or "").strip().lower())
    if supplement and key == str(supplement.get("pillar_key") or "").strip().lower():
        settings = _supplement_tracking_settings(int(user_id))
        days = int(settings.get(defn.concept_key, 0) or 0)
        label = str(supplement.get("target_label") or defn.label).strip()
        return PillarTrackerResolvedTarget(
            source="default",
            target_value=float(days),
            target_direction="gte",
            target_unit="days/week",
            target_period="week",
            target_label=f"Take {label} {days} days this week",
            metric_label=f"{label} adherence",
            success_value=1.0,
            success_direction="gte",
            start_date=None,
        )
    return _default_resolved_target(key, defn)


def _resolve_pillar_targets_for_user(
    user_id: int,
    pillar_key: str,
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
) -> dict[str, PillarTrackerResolvedTarget]:
    key = str(pillar_key or "").strip().lower()
    resolved = {
        item.concept_key: _default_resolved_target_for_user(int(user_id), key, item)
        for item in required_concepts
    }
    with SessionLocal() as s:
        user = s.get(User, int(user_id))
        user_start_date = _user_tracker_start_date(user_id, user=user)
        objective = (
            s.execute(
                select(OKRObjective)
                .where(
                    OKRObjective.owner_user_id == int(user_id),
                    OKRObjective.pillar_key == key,
                )
                .order_by(desc(OKRObjective.created_at), desc(OKRObjective.id))
            )
            .scalars()
            .first()
        )
        if objective is None:
            return resolved
        objective_start_date = _to_tracker_local_date(getattr(objective, "created_at", None))
        rows = (
            s.execute(
                select(OKRKeyResult)
                .where(OKRKeyResult.objective_id == int(objective.id))
                .order_by(desc(OKRKeyResult.updated_at), desc(OKRKeyResult.id))
            )
            .scalars()
            .all()
        )
    best_by_concept: dict[str, OKRKeyResult] = {}
    for row in rows:
        concept_key = _extract_kr_concept_key(key, row)
        if not concept_key or concept_key not in resolved:
            continue
        current = best_by_concept.get(concept_key)
        if current is None or _kr_priority(row) > _kr_priority(current):
            best_by_concept[concept_key] = row
    for concept_key, kr in best_by_concept.items():
        current = resolved[concept_key]
        target_value = _safe_float(getattr(kr, "target_num", None))
        unit = str(getattr(kr, "unit", "") or "").strip() or current.target_unit
        target_period, start_date = _tracker_target_start_date(
            current=current,
            user_start_date=user_start_date,
            objective_start_date=objective_start_date,
            kr=kr,
            unit=unit,
        )
        resolved[concept_key] = PillarTrackerResolvedTarget(
            source="okr" if target_value is not None else current.source,
            target_value=target_value if target_value is not None else current.target_value,
            target_direction=current.target_direction,
            target_unit=unit,
            target_period=target_period,
            target_label=_format_target_label(target_value, unit) if target_value is not None else current.target_label,
            metric_label=str(getattr(kr, "metric_label", "") or "").strip() or current.metric_label,
            success_value=current.success_value,
            success_direction=current.success_direction,
            start_date=start_date,
        )
    return resolved


def _target_met_for_value(
    defn: PillarTrackerConceptDefinition,
    value: float,
    resolved_target: PillarTrackerResolvedTarget,
) -> bool | None:
    if _is_not_applicable(defn, value):
        return None
    if resolved_target.target_period == "day" and resolved_target.target_value is not None:
        return _value_meets_threshold(resolved_target.target_direction, resolved_target.target_value, value)
    return _value_meets_threshold(resolved_target.success_direction, resolved_target.success_value, value)


def _score_for_value(
    defn: PillarTrackerConceptDefinition,
    value: float,
    resolved_target: PillarTrackerResolvedTarget,
) -> int | None:
    if _is_not_applicable(defn, value):
        return None
    if resolved_target.target_period == "day" and resolved_target.target_value is not None:
        return _score_against_daily_target(
            defn,
            value,
            target_value=resolved_target.target_value,
            target_direction=resolved_target.target_direction,
        )
    return _score_value(defn, value)


def _daily_display_status_for_value(
    defn: PillarTrackerConceptDefinition,
    value: float,
    resolved_target: PillarTrackerResolvedTarget,
) -> str | None:
    if _is_not_applicable(defn, value):
        return None
    if defn.score_mode == "binary":
        return "success" if value >= 1 else "danger"
    score = _score_for_value(defn, value, resolved_target)
    if _target_met_for_value(defn, value, resolved_target):
        return "success"
    if score > 0:
        return "warning"
    return "danger"


def _week_target_expected(target_value: float, day_number: int) -> int:
    if target_value <= 0:
        return 0
    return max(0, int(math.ceil((float(target_value) * float(day_number)) / 7.0 - 1e-9)))


def _build_concept_week_evaluations(
    entries_by_day: dict[date, dict[str, DailyPillarTrackerEntry]],
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
    resolved_targets: dict[str, PillarTrackerResolvedTarget],
    week_days: list[date],
) -> dict[str, dict[date, dict[str, Any]]]:
    evaluations: dict[str, dict[date, dict[str, Any]]] = {}
    evaluation_concepts = _week_evaluation_concepts(required_concepts, entries_by_day)
    for concept_def in evaluation_concepts:
        concept_key = concept_def.concept_key
        resolved_target = resolved_targets.get(concept_key) or _default_resolved_target("", concept_def)
        effective_start = _effective_okr_window_start(resolved_target, week_days, week_days[-1])
        # A newer target must not hide answers already recorded in a past week.
        if week_days[-1] < tracker_today():
            recorded_days = [
                day for day in week_days
                if getattr((entries_by_day.get(day) or {}).get(concept_key), "value_num", None) is not None
            ]
            if recorded_days:
                effective_start = min(effective_start, min(recorded_days))
        concept_rows: dict[date, dict[str, Any]] = {}
        cumulative_value = 0.0
        answered_days = 0
        for day in week_days:
            day_rows = entries_by_day.get(day) or {}
            day_concepts = _recorded_day_concepts(day_rows, required_concepts)
            day_definition = next((item for item in day_concepts if item.concept_key == concept_key), None)
            row = day_rows.get(concept_key) if day_definition is not None else None
            historical_written = _is_historical_written_contribution(row)
            if historical_written:
                row = None
            active_definition = day_definition or concept_def
            value = None
            okr_value = None
            value_label = None
            target_reached = None
            daily_status = None
            daily_positive = None
            if row is not None and getattr(row, "value_num", None) is not None:
                # Binary Yes=1 stays one recorded unit for the existing OKR
                # calculation even when its current scale equivalent is 3/3.
                okr_value = _normalize_option_value(active_definition, getattr(row, "value_num", None))
                value = _recorded_option_value(active_definition, row)
            not_applicable = historical_written or _is_not_applicable(active_definition, value)
            if value is not None:
                value_label = _recorded_value_label(active_definition, row, value)
            if value is not None and not not_applicable:
                target_reached = _value_meets_threshold(
                    resolved_target.success_direction,
                    resolved_target.success_value,
                    value,
                )
                daily_status = _daily_display_status_for_value(active_definition, value, resolved_target)
                daily_positive = daily_status == "success"
                if day >= effective_start:
                    answered_days += 1
                    cumulative_value += float(value)
            # Subjective Likert inputs keep their displayed score on the raw 0-100
            # mapping instead of being converted into weekly progress when an OKR
            # target exists.
            if not_applicable:
                score = None
                target_met = None
            elif (
                concept_def.score_mode != "likert"
                and resolved_target.target_period == "week"
                and resolved_target.target_value is not None
            ):
                if value is not None and day >= effective_start:
                    expected = _weekly_expected_value(resolved_target, elapsed_days=answered_days)
                    score = _weekly_score_against_target(
                        actual_value=cumulative_value,
                        expected_value=expected,
                        resolved_target=resolved_target,
                    )
                    target_met = _value_meets_threshold(resolved_target.target_direction, expected, cumulative_value)
                    if daily_status is None:
                        daily_status = "success" if score >= 100 else "warning" if score >= 50 else "danger"
                else:
                    score = None
                    target_met = None
            elif value is not None:
                score = _score_for_value(active_definition, value, resolved_target)
                target_met = _target_met_for_value(active_definition, value, resolved_target)
            else:
                score = None
                target_met = None
            concept_rows[day] = {
                "row": row,
                "value": value,
                "okr_value": okr_value,
                "value_label": value_label,
                "not_applicable": not_applicable,
                "score": score,
                "target_met": target_met,
                "target_reached": target_reached,
                "daily_status": daily_status,
                "daily_positive": daily_positive,
                "okr_on_track": target_met if resolved_target.source == "okr" else None,
            }
        evaluations[concept_key] = concept_rows
    return evaluations


def _latest_assessment_scores_for_user(user_id: int) -> dict[str, int]:
    with SessionLocal() as s:
        latest_run = (
            s.execute(
                select(AssessmentRun)
                .where(AssessmentRun.user_id == int(user_id), AssessmentRun.finished_at.isnot(None))
                .order_by(desc(AssessmentRun.id))
            )
            .scalars()
            .first()
        )
        if latest_run is None:
            return {}
        rows = (
            s.execute(
                select(PillarResult).where(PillarResult.run_id == int(latest_run.id)).order_by(PillarResult.id.asc())
            )
            .scalars()
            .all()
        )
    scores: dict[str, int] = {}
    for row in rows:
        key = str(getattr(row, "pillar_key", "") or "").strip().lower()
        if not key:
            continue
        score = int(round(float(getattr(row, "overall", 0) or 0)))
        scores[key] = score
    return scores


def _load_week_entries(user_id: int, pillar_key: str, anchor: date) -> dict[date, dict[str, DailyPillarTrackerEntry]]:
    week_days = _week_days(anchor)
    week_start = week_days[0]
    week_end = week_days[-1]
    with SessionLocal() as s:
        rows = (
            s.execute(
                select(DailyPillarTrackerEntry)
                .where(
                    DailyPillarTrackerEntry.user_id == int(user_id),
                    DailyPillarTrackerEntry.pillar_key == str(pillar_key).strip().lower(),
                    DailyPillarTrackerEntry.score_date >= week_start,
                    DailyPillarTrackerEntry.score_date <= week_end,
                )
                .order_by(DailyPillarTrackerEntry.score_date.asc(), DailyPillarTrackerEntry.id.asc())
            )
            .scalars()
            .all()
        )
    grouped: dict[date, dict[str, DailyPillarTrackerEntry]] = {}
    for row in rows:
        day_map = grouped.setdefault(row.score_date, {})
        day_map[str(row.concept_key or "").strip().lower()] = row
    return grouped


def _resolve_tracker_detail_context(
    user_id: int,
    pillar_key: str,
    requested_anchor: date | None,
    current_day: date,
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
    entries_cache: dict[date, dict[date, dict[str, DailyPillarTrackerEntry]]],
    *,
    checkin_date: date | None = None,
) -> tuple[date, list[date]]:
    def cached_week_entries(anchor: date) -> dict[date, dict[str, DailyPillarTrackerEntry]]:
        week_start = start_of_week(anchor)
        if week_start not in entries_cache:
            entries_cache[week_start] = _load_week_entries(user_id, pillar_key, anchor)
        return entries_cache[week_start]

    editable_dates = _editable_tracker_dates_for_pillar(pillar_key, current_day=current_day)
    last_week_anchor = _last_week_anchor(current_day)
    last_week_entries = cached_week_entries(last_week_anchor)
    last_week_completed_days = _completed_days(last_week_entries, required_concepts)
    viewable_dates = ([last_week_anchor] if last_week_completed_days else []) + editable_dates
    if checkin_date is not None:
        # Keep history metadata, without resolving an unrelated anchor or default day.
        return checkin_date, viewable_dates
    if (
        requested_anchor is not None
        and start_of_week(requested_anchor) < start_of_week(current_day)
        and requested_anchor not in editable_dates
    ):
        # Historical navigation must stay in the requested week, including gaps.
        historical_entries = cached_week_entries(requested_anchor)
        historical_completed = _completed_days(historical_entries, required_concepts)
        historical_anchor = max(historical_completed) if historical_completed else _week_days(requested_anchor)[-1]
        return historical_anchor, viewable_dates
    if requested_anchor in viewable_dates:
        return requested_anchor, viewable_dates
    if not viewable_dates:
        return current_day, viewable_dates
    default_anchor = current_day
    if len(editable_dates) > 1:
        yesterday = editable_dates[0]
        yesterday_rows = cached_week_entries(yesterday).get(yesterday, {})
        if not _day_complete(yesterday_rows, required_concepts):
            default_anchor = yesterday
    return default_anchor, viewable_dates


def _day_complete(day_rows: dict[str, DailyPillarTrackerEntry], required_concepts: tuple[PillarTrackerConceptDefinition, ...]) -> bool:
    day_concepts = _recorded_day_concepts(day_rows, required_concepts)
    required_keys = {item.concept_key for item in day_concepts}
    return required_keys.issubset(set(day_rows.keys()))


def _day_score(
    day_rows: dict[str, DailyPillarTrackerEntry],
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
    evaluations_by_concept: dict[str, dict[date, dict[str, Any]]],
    day: date,
) -> int | None:
    scores: list[int] = []
    for item in _recorded_day_concepts(day_rows, required_concepts):
        score = (
            evaluations_by_concept.get(item.concept_key, {})
            .get(day, {})
            .get("score")
        )
        if score is None:
            continue
        scores.append(int(score))
    if not scores:
        return None
    return int(round(sum(scores) / max(1, len(scores))))


def _completed_days(entries_by_day: dict[date, dict[str, DailyPillarTrackerEntry]], required_concepts: tuple[PillarTrackerConceptDefinition, ...]) -> list[date]:
    return [day for day, rows in entries_by_day.items() if _day_complete(rows, required_concepts)]


def _completion_streak_days(
    entries_by_day: dict[date, dict[str, DailyPillarTrackerEntry]],
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
    anchor: date,
) -> int:
    streak = 0
    for offset in range(0, 7):
        day = anchor - timedelta(days=offset)
        if day < start_of_week(anchor):
            break
        if _day_complete(entries_by_day.get(day, {}), required_concepts):
            streak += 1
            continue
        break
    return streak


def _concept_target_streak_days(evaluations_for_concept: dict[date, dict[str, Any]], anchor: date) -> int:
    streak = 0
    for offset in range(0, 7):
        day = anchor - timedelta(days=offset)
        if day < start_of_week(anchor):
            break
        if (evaluations_for_concept.get(day) or {}).get("not_applicable"):
            continue
        if not bool((evaluations_for_concept.get(day) or {}).get("target_met")):
            break
        streak += 1
    return streak


def _concept_positive_streak_days(evaluations_for_concept: dict[date, dict[str, Any]], anchor: date) -> int:
    streak = 0
    for offset in range(0, 7):
        day = anchor - timedelta(days=offset)
        if day < start_of_week(anchor):
            break
        if (evaluations_for_concept.get(day) or {}).get("not_applicable"):
            continue
        if not bool((evaluations_for_concept.get(day) or {}).get("daily_positive")):
            break
        streak += 1
    return streak


def _concept_okr_status(
    defn: PillarTrackerConceptDefinition,
    evaluations_for_concept: dict[date, dict[str, Any]],
    resolved_target: PillarTrackerResolvedTarget,
    anchor: date,
    week_days: list[date],
) -> dict[str, Any]:
    if resolved_target.source != "okr":
        return {
            "okr_on_track": None,
            "okr_status_label": None,
            "okr_status_detail": None,
        }
    progress = _concept_okr_actual_achieved(
        evaluations_for_concept,
        resolved_target,
        anchor,
        week_days,
    )
    if progress.get("on_track") is None:
        return {
            "okr_on_track": None,
            "okr_status_label": None,
            "okr_status_detail": None,
        }
    return {
        "okr_on_track": bool(progress.get("on_track")),
        "okr_status_label": "On track" if progress.get("on_track") else "Behind pace",
        "okr_status_detail": progress.get("detail_label"),
    }
    return {
        "okr_on_track": None,
        "okr_status_label": None,
        "okr_status_detail": None,
    }


def _week_score(
    entries_by_day: dict[date, dict[str, DailyPillarTrackerEntry]],
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
    evaluations_by_concept: dict[str, dict[date, dict[str, Any]]],
    week_days: list[date],
) -> int | None:
    scores = [
        _day_score(entries_by_day.get(day, {}), required_concepts, evaluations_by_concept, day)
        for day in week_days
    ]
    completed_scores = [score for score in scores if score is not None]
    if not completed_scores:
        return None
    return int(round(sum(completed_scores) / max(1, len(completed_scores))))


def _fallback_daily_pillar_quote(pillar_key: str, label: str) -> str:
    key = str(pillar_key or "").strip().lower()
    fallback = _HOME_PILLAR_QUOTE_FALLBACKS.get(key)
    if fallback:
        return fallback
    resolved_label = str(label or "wellbeing").strip() or "wellbeing"
    return f"Take one small step today that supports your {resolved_label.lower()}."


def _normalise_daily_pillar_quote(value: str | None, *, preserve_lines: bool = False) -> str:
    quote = str(value or "").strip()
    if not quote:
        return ""
    if preserve_lines:
        lines = [" ".join(line.strip().split()) for line in quote.splitlines()]
        quote = "\n".join(line for line in lines if line)
        words = quote.split()
        if len(words) > 72:
            quote = " ".join(words[:72]).rstrip(" ,.;:") + "."
        return quote
    quote = quote.strip("\"'“”‘’")
    quote = " ".join(quote.split())
    words = quote.split()
    if len(words) > 34:
        quote = " ".join(words[:34]).rstrip(" ,.;:") + "."
    return quote


def _is_fallback_daily_pillar_quote(value: str | None) -> bool:
    quote = _normalise_daily_pillar_quote(value)
    return bool(quote and quote in _HOME_PILLAR_QUOTE_FALLBACK_VALUES)


def _stored_generated_daily_pillar_quote(value: str | None) -> str:
    quote = _normalise_daily_pillar_quote(value, preserve_lines=True)
    return quote if quote and not _is_fallback_daily_pillar_quote(quote) else ""


def _stable_daily_index(*, user_id: int, pillar_key: str, anchor: date, count: int) -> int:
    if count <= 1:
        return 0
    key_weight = sum(ord(char) for char in str(pillar_key or ""))
    return (int(user_id) + anchor.toordinal() + key_weight) % count


def _quote_led_daily_pillar_quote(user_id: int, pillar_key: str, anchor: date) -> str:
    key = str(pillar_key or "").strip().lower()
    with SessionLocal() as session:
        rows = (
            session.execute(
                select(PillarQuoteCue)
                .where(PillarQuoteCue.pillar_key == key, PillarQuoteCue.is_active == True)  # noqa: E712
                .order_by(PillarQuoteCue.cycle_index.asc(), PillarQuoteCue.id.asc())
            )
            .scalars()
            .all()
        )
    if rows:
        row = rows[_stable_daily_index(user_id=int(user_id), pillar_key=key, anchor=anchor, count=len(rows))]
        quote = str(getattr(row, "quote", "") or "").strip()
        reflection = str(getattr(row, "reflection", "") or "").strip()
        author = str(getattr(row, "author", "") or "").strip()
    else:
        items = _QUOTE_LED_CUE_BANK.get(key) or ()
        if not items:
            return ""
        item = items[_stable_daily_index(user_id=int(user_id), pillar_key=key, anchor=anchor, count=len(items))]
        quote = str(item.get("quote") or "").strip()
        reflection = str(item.get("reflection") or "").strip()
        author = str(item.get("author") or "").strip()
    if not quote or not reflection or not author:
        return ""
    return _normalise_daily_pillar_quote(f'"{quote}"\n{reflection}\n{author}', preserve_lines=True)


def _education_insight_daily_pillar_quote(
    session,
    *,
    user_id: int,
    pillar_key: str,
    anchor: date,
    concept_context: dict[str, Any] | None,
) -> str:
    key = str(pillar_key or "").strip().lower()
    if key not in _EDUCATION_INSIGHT_PILLARS:
        return ""
    lowest = (concept_context or {}).get("lowest") if isinstance(concept_context, dict) else None
    lowest_key = str((lowest or {}).get("key") or "").strip().lower() if isinstance(lowest, dict) else ""
    statement = select(EducationConceptInsight).where(
        EducationConceptInsight.pillar_key == key,
        EducationConceptInsight.is_active == True,  # noqa: E712
    )
    if lowest_key:
        concept_rows = (
            session.execute(
                statement.where(EducationConceptInsight.concept_key == lowest_key).order_by(
                    EducationConceptInsight.insight_index.asc(),
                    EducationConceptInsight.id.asc(),
                )
            )
            .scalars()
            .all()
        )
    else:
        concept_rows = []
    rows = concept_rows or (
        session.execute(
            statement.order_by(
                EducationConceptInsight.concept_key.asc(),
                EducationConceptInsight.insight_index.asc(),
                EducationConceptInsight.id.asc(),
            )
        )
        .scalars()
        .all()
    )
    messages = [
        _normalise_daily_pillar_quote(getattr(row, "message", None))
        for row in rows
        if _normalise_daily_pillar_quote(getattr(row, "message", None))
    ]
    if not messages:
        return ""
    return messages[_stable_daily_index(user_id=int(user_id), pillar_key=f"{key}:{lowest_key}", anchor=anchor, count=len(messages))]


def _save_latest_daily_pillar_quote(
    session,
    *,
    user_id: int,
    pillar_key: str,
    anchor: date,
    quote: str,
    source_cache_key: str,
) -> None:
    stored_quote = _stored_generated_daily_pillar_quote(quote)
    if not stored_quote:
        return
    normalized_pillar_key = str(pillar_key or "").strip().lower()
    row = (
        session.query(PillarCueQuote)
        .filter(
            PillarCueQuote.user_id == int(user_id),
            PillarCueQuote.quote_date == anchor,
            PillarCueQuote.pillar_key == normalized_pillar_key,
        )
        .first()
    )
    generated_at = datetime.utcnow().replace(microsecond=0)
    meta = {
        "pillar_key": normalized_pillar_key,
        "quote_date": anchor.isoformat(),
        "source_cache_key": source_cache_key,
        "generated_at": generated_at.isoformat(),
    }
    if row:
        row.quote = stored_quote
        row.source_cache_key = source_cache_key
        row.meta = meta
        row.generated_at = generated_at
    else:
        session.add(
            PillarCueQuote(
                user_id=int(user_id),
                quote_date=anchor,
                pillar_key=normalized_pillar_key,
                quote=stored_quote,
                source_cache_key=source_cache_key,
                meta=meta,
                generated_at=generated_at,
            )
        )


def _latest_generated_daily_pillar_quote(
    session,
    user_id: int,
    pillar_key: str,
    anchor: date,
    *,
    source_cache_keys: set[str] | None = None,
    allow_previous_dates: bool = True,
) -> str:
    normalized_pillar_key = str(pillar_key or "").strip().lower()
    allowed_sources = {str(value or "").strip() for value in (source_cache_keys or set()) if str(value or "").strip()}

    def row_matches_source(row: PillarCueQuote | None) -> bool:
        if not allowed_sources:
            return True
        return str(getattr(row, "source_cache_key", "") or "").strip() in allowed_sources

    exact_row = (
        session.query(PillarCueQuote)
        .filter(
            PillarCueQuote.user_id == int(user_id),
            PillarCueQuote.quote_date == anchor,
            PillarCueQuote.pillar_key == normalized_pillar_key,
        )
        .first()
    )
    quote = _stored_generated_daily_pillar_quote(getattr(exact_row, "quote", None)) if row_matches_source(exact_row) else ""
    if quote or not allow_previous_dates:
        return quote
    latest_query = session.query(PillarCueQuote).filter(
        PillarCueQuote.user_id == int(user_id),
        PillarCueQuote.pillar_key == normalized_pillar_key,
        PillarCueQuote.quote_date <= anchor,
    )
    if allowed_sources:
        latest_query = latest_query.filter(PillarCueQuote.source_cache_key.in_(allowed_sources))
    latest_row = latest_query.order_by(
        PillarCueQuote.quote_date.desc(),
        PillarCueQuote.generated_at.desc(),
        PillarCueQuote.id.desc(),
    ).first()
    quote = _stored_generated_daily_pillar_quote(getattr(latest_row, "quote", None)) if row_matches_source(latest_row) else ""
    if quote:
        return quote
    return ""


def get_pillar_insight_history(
    user_id: int,
    pillar_key: str,
    *,
    before: date | None = None,
    limit: int = 10,
) -> dict[str, Any]:
    """Read saved daily insights without generating or carrying quotes forward."""
    key = str(pillar_key or "").strip().lower()
    if key not in PILLAR_TRACKER_CONFIG:
        raise ValueError("Unknown pillar")
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 30:
        raise ValueError("limit must be between 1 and 30")
    if before is not None and (not isinstance(before, date) or isinstance(before, datetime)):
        raise ValueError("before must be a date")

    ensure_pillar_tracker_schema()
    today = tracker_today()
    insights: list[dict[str, Any]] = []
    scan_before = before
    batch_size = max(30, limit + 1)
    with SessionLocal() as session:
        while len(insights) <= limit:
            statement = select(
                PillarCueQuote.id,
                PillarCueQuote.quote_date,
                PillarCueQuote.quote,
                PillarCueQuote.generated_at,
            ).where(
                PillarCueQuote.user_id == int(user_id),
                PillarCueQuote.pillar_key == key,
                PillarCueQuote.quote_date <= today,
            )
            if scan_before is not None:
                statement = statement.where(PillarCueQuote.quote_date < scan_before)
            rows = session.execute(
                statement.order_by(PillarCueQuote.quote_date.desc(), PillarCueQuote.id.desc()).limit(batch_size)
            ).all()
            for row in rows:
                quote = _stored_generated_daily_pillar_quote(row.quote)
                if not quote:
                    continue
                insights.append({
                    "id": int(row.id),
                    "quote_date": row.quote_date.isoformat(),
                    "quote": quote,
                    "generated_at": row.generated_at.isoformat() if row.generated_at else None,
                })
                if len(insights) > limit:
                    break
            if len(insights) > limit or len(rows) < batch_size:
                break
            scan_before = rows[-1].quote_date

    has_more = len(insights) > limit
    insights = insights[:limit]
    return {
        "user_id": int(user_id),
        "pillar_key": key,
        "insights": insights,
        "has_more": has_more,
        "next_before": insights[-1]["quote_date"] if has_more else None,
    }


def _concept_score_context(
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
    evaluations_by_concept: dict[str, dict[date, dict[str, Any]]],
) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    for concept_def in required_concepts:
        scores = [
            float(day_eval.get("score"))
            for day_eval in (evaluations_by_concept.get(concept_def.concept_key) or {}).values()
            if day_eval.get("score") is not None
        ]
        if not scores:
            continue
        rows.append(
            {
                "key": concept_def.concept_key,
                "label": concept_def.label,
                "score": round(sum(scores) / max(1, len(scores))),
            }
        )
    if not rows:
        return {}
    strongest = max(rows, key=lambda item: (item["score"], item["label"]))
    lowest = min(rows, key=lambda item: (item["score"], item["label"]))
    return {
        "strongest": strongest,
        "lowest": lowest,
        "signature": ",".join(f"{item['key']}:{item['score']}" for item in sorted(rows, key=lambda item: item["key"])),
    }


def _daily_pillar_quote(
    user_id: int,
    pillar_key: str,
    label: str,
    score: int,
    anchor: date,
    concept_context: dict[str, Any] | None = None,
    skip_generation: bool = False,
) -> str:
    key = str(pillar_key or "").strip().lower()
    resolved_label = str(label or _pillar_label(key)).strip() or key.title()
    generated_for_persistence = ""
    try:
        with SessionLocal() as session:
            if skip_generation:
                cache_sources = {"home_pillar_quote_bank"} if key in _QUOTE_LED_PILLARS else None
                latest_cached = _latest_generated_daily_pillar_quote(
                    session,
                    int(user_id),
                    key,
                    anchor,
                    source_cache_keys=cache_sources,
                    # An older saved cue must not pin the daily bank rotation.
                    allow_previous_dates=key not in _QUOTE_LED_PILLARS,
                )
                if latest_cached:
                    return latest_cached
                if key in _QUOTE_LED_PILLARS:
                    # Selecting an existing cue needs neither AI nor a cache write.
                    return _quote_led_daily_pillar_quote(int(user_id), key, anchor)
                return ""

            strongest = (concept_context or {}).get("strongest") if isinstance(concept_context, dict) else None
            lowest = (concept_context or {}).get("lowest") if isinstance(concept_context, dict) else None
            if key in _QUOTE_LED_PILLARS:
                generated = _quote_led_daily_pillar_quote(int(user_id), key, anchor)
                if generated:
                    generated_for_persistence = generated
                    _save_latest_daily_pillar_quote(
                        session,
                        user_id=int(user_id),
                        pillar_key=key,
                        anchor=anchor,
                        quote=generated,
                        source_cache_key="home_pillar_quote_bank",
                    )
                    session.commit()
                    return generated
            if key in _EDUCATION_INSIGHT_PILLARS:
                generated = _education_insight_daily_pillar_quote(
                    session,
                    user_id=int(user_id),
                    pillar_key=key,
                    anchor=anchor,
                    concept_context=concept_context,
                )
                if generated:
                    generated_for_persistence = generated
                    _save_latest_daily_pillar_quote(
                        session,
                        user_id=int(user_id),
                        pillar_key=key,
                        anchor=anchor,
                        quote=generated,
                        source_cache_key="education_concept_insight",
                    )
                    session.commit()
                    return generated
            concept_lines = ""
            if isinstance(strongest, dict) and isinstance(lowest, dict):
                strongest_label = str(strongest.get("label") or "").strip()
                lowest_label = str(lowest.get("label") or "").strip()
                if strongest_label and lowest_label:
                    concept_lines = (
                        f"Strongest concept this week: {strongest_label}\n"
                        f"Lowest concept this week: {lowest_label}\n"
                    )
            pillar_guidance = _HOME_PILLAR_QUOTE_GUIDANCE.get(
                key,
                "Make it reflective and insight-led, focused on what the pattern may suggest.",
            )

            prompt = (
                "Write one short insight-led coaching message for a mobile pillar cue card.\n"
                f"Pillar: {resolved_label}\n"
                f"Score: {int(round(float(score or 0)))} out of 100\n"
                f"{concept_lines}"
                f"{pillar_guidance}\n"
                "Use the strongest and lowest concepts as quiet context, not as a performance review.\n"
                "Requirements: one sentence, 22 to 32 words, insight-led, British English, no quotation marks, no emoji.\n"
                "Vary the opening language across pillars; do not start every message with Notice.\n"
                "Do not mention scores, targets, tracking, progress, streaks, completion, or instructions to take action."
            )
            generated = _normalise_daily_pillar_quote(
                run_llm_prompt(
                    prompt,
                    user_id=int(user_id),
                    touchpoint="home_pillar_daily_quote",
                    prompt_variant="home_pillar_daily_quote",
                    task_label="home_pillar_daily_quote",
                    log=True,
                )
            )
            if generated:
                generated_for_persistence = generated
                _save_latest_daily_pillar_quote(
                    session,
                    user_id=int(user_id),
                    pillar_key=key,
                    anchor=anchor,
                    quote=generated,
                    source_cache_key="home_pillar_daily_quote",
                )
                session.commit()
                return generated
            return _fallback_daily_pillar_quote(key, resolved_label)
    except Exception as exc:
        print(f"[pillar_tracker] daily quote failed user_id={user_id} pillar={key}: {exc}")
        if generated_for_persistence:
            raise
        return _fallback_daily_pillar_quote(key, resolved_label)


def _daily_pillar_quote_is_generated(value: str | None) -> bool:
    quote = _normalise_daily_pillar_quote(value)
    return bool(quote and not _is_fallback_daily_pillar_quote(quote))


def _summary_pillar_payload(
    *,
    user_id: int,
    pillar_key: str,
    entries_by_day: dict[date, dict[str, DailyPillarTrackerEntry]],
    required_concepts: tuple[PillarTrackerConceptDefinition, ...],
    evaluations_by_concept: dict[str, dict[date, dict[str, Any]]],
    week_days: list[date],
    anchor: date,
    current_day: date,
    baseline_score: int | None,
    skip_quote_generation: bool = False,
) -> dict[str, Any]:
    tracker_score = _week_score(entries_by_day, required_concepts, evaluations_by_concept, week_days)
    completed_days = _completed_days(entries_by_day, required_concepts)
    editable_dates = _editable_tracker_dates_for_pillar(pillar_key, current_day=current_day)
    last_week_anchor = _last_week_anchor(current_day)
    # History is a calendar browser: an empty last week must not hide older records.
    checkin_dates = [last_week_anchor, *editable_dates]
    resolved_score = tracker_score
    resolved_source = "tracker" if tracker_score is not None else "none"
    label = _pillar_label(pillar_key)
    concept_context = _concept_score_context(required_concepts, evaluations_by_concept)
    daily_quote = _daily_pillar_quote(
        int(user_id),
        pillar_key,
        label,
        int(round(float(resolved_score or 0))),
        anchor,
        concept_context=concept_context,
        skip_generation=skip_quote_generation,
    )
    daily_quote_generated = _daily_pillar_quote_is_generated(daily_quote)
    return {
        "pillar_key": pillar_key,
        "label": label,
        "score": resolved_score,
        "tracker_score": tracker_score,
        "baseline_score": baseline_score,
        "source": resolved_source,
        "daily_quote": daily_quote,
        "daily_quote_generated": daily_quote_generated,
        "daily_quote_pending": not daily_quote_generated,
        "completed_days_count": len(completed_days),
        "streak_days": _completion_streak_days(entries_by_day, required_concepts, anchor),
        "today_complete": _day_complete(entries_by_day.get(current_day, {}), required_concepts),
        "checkin_options": [
            {
                "date": item.isoformat(),
                "label": "Last week" if _is_last_week_anchor(item, current_day) else _format_tracker_day_label(item, current_day),
                "complete": (
                    True
                    if _is_last_week_anchor(item, current_day)
                    else _day_complete(entries_by_day.get(item, {}), required_concepts)
                ),
                "is_today": item == current_day,
                "is_yesterday": item == current_day - timedelta(days=1),
                "is_last_week": _is_last_week_anchor(item, current_day),
            }
            for item in checkin_dates
        ],
    }


def _app_setup_completed_for_user(user_id: int) -> bool:
    with SessionLocal() as s:
        pref_value = (
            s.execute(
                select(UserPreference.value)
                .where(
                    UserPreference.user_id == int(user_id),
                    UserPreference.key == _APP_SETUP_COMPLETED_PREF_KEY,
                )
                .order_by(UserPreference.updated_at.desc(), UserPreference.id.desc())
                .limit(1)
            )
            .scalars()
            .first()
        )
        if pref_value is not None:
            token = str(pref_value or "").strip().lower()
            return token in {"1", "true", "yes", "on", "complete", "completed"}
        existing_tracker_entry = (
            s.execute(
                select(DailyPillarTrackerEntry.id)
                .where(DailyPillarTrackerEntry.user_id == int(user_id))
                .limit(1)
            )
            .scalars()
            .first()
        )
        return existing_tracker_entry is not None


def get_pillar_tracker_summary(user_id: int, anchor: date | None = None, *, skip_quote_generation: bool = True) -> dict[str, Any]:
    ensure_pillar_tracker_schema()
    current_day = tracker_today()
    resolved_anchor = anchor or current_day
    baseline_scores = _latest_assessment_scores_for_user(user_id)
    week_days = _week_days(resolved_anchor)
    pillars = []
    for pillar_key in active_pillar_keys(user_id):
        if pillar_key not in PILLAR_TRACKER_CONFIG:
            continue
        required_concepts = tracker_concepts_for_pillar(pillar_key, user_id=int(user_id))
        entries_by_day = _load_week_entries(user_id, pillar_key, resolved_anchor)
        evaluation_concepts = _week_evaluation_concepts(required_concepts, entries_by_day)
        resolved_targets = _resolve_pillar_targets_for_user(user_id, pillar_key, evaluation_concepts)
        evaluations_by_concept = _build_concept_week_evaluations(entries_by_day, required_concepts, resolved_targets, week_days)
        pillars.append(
            _summary_pillar_payload(
                user_id=int(user_id),
                pillar_key=pillar_key,
                entries_by_day=entries_by_day,
                required_concepts=required_concepts,
                evaluations_by_concept=evaluations_by_concept,
                week_days=week_days,
                anchor=resolved_anchor,
                current_day=current_day,
                baseline_score=baseline_scores.get(pillar_key),
                skip_quote_generation=skip_quote_generation,
            )
        )
        # Only the home score display falls back on Monday. Explicit history,
        # completion state, streaks, quotes and the current-week context stay intact.
        if anchor is None and current_day.weekday() == 0 and not pillars[-1]["today_complete"]:
            previous_anchor = current_day - timedelta(days=1)
            previous_days = _week_days(previous_anchor)
            previous_entries = _load_week_entries(user_id, pillar_key, previous_anchor)
            previous_concepts = _week_evaluation_concepts(required_concepts, previous_entries)
            previous_targets = resolved_targets
            if any(item.concept_key not in resolved_targets for item in previous_concepts):
                previous_targets = _resolve_pillar_targets_for_user(user_id, pillar_key, previous_concepts)
            previous_evaluations = _build_concept_week_evaluations(
                previous_entries, required_concepts, previous_targets, previous_days
            )
            previous_score = _week_score(
                previous_entries, required_concepts, previous_evaluations, previous_days
            )
            pillars[-1].update(
                score=previous_score,
                tracker_score=previous_score,
                source="tracker" if previous_score is not None else "none",
            )
    total_pillars = len(pillars)
    today_completed_pillars_count = sum(1 for pillar in pillars if pillar.get("today_complete") is True)
    pillar_scores = [
        int(round(float(pillar.get("tracker_score"))))
        for pillar in pillars
        if pillar.get("tracker_score") is not None
    ]
    overall_score = int(round(sum(pillar_scores) / max(1, len(pillar_scores)))) if pillar_scores else None
    return {
        "app_setup_completed": _app_setup_completed_for_user(int(user_id)),
        "week": {
            "anchor_date": resolved_anchor.isoformat(),
            "start": week_days[0].isoformat(),
            "end": week_days[-1].isoformat(),
        },
        "today": current_day.isoformat(),
        "today_complete": bool(total_pillars and today_completed_pillars_count >= total_pillars),
        "today_completed_pillars_count": today_completed_pillars_count,
        "total_pillars": total_pillars,
        "overall_score": overall_score,
        "pillars": pillars,
    }


def get_pillar_tracker_detail(
    user_id: int,
    pillar_key: str,
    anchor: date | None = None,
    *,
    checkin_date: date | None = None,
    skip_quote_generation: bool = True,
) -> dict[str, Any]:
    started_at = time.perf_counter()
    stage_started_at = started_at
    timings_ms: dict[str, int] = {}

    def mark_stage(name: str) -> None:
        nonlocal stage_started_at
        now = time.perf_counter()
        timings_ms[name] = int(round((now - stage_started_at) * 1000))
        stage_started_at = now

    ensure_pillar_tracker_schema()
    mark_stage("schema")
    key = str(pillar_key or "").strip().lower()
    current_day = tracker_today()
    if checkin_date is not None and checkin_date > current_day:
        raise ValueError("You can only check in for today or a past day.")
    required_concepts = tracker_concepts_for_pillar(key, user_id=int(user_id))
    mark_stage("concepts")
    entries_cache: dict[date, dict[date, dict[str, DailyPillarTrackerEntry]]] = {}
    resolved_anchor, viewable_dates = _resolve_tracker_detail_context(
        user_id,
        key,
        anchor,
        current_day,
        required_concepts,
        entries_cache,
        checkin_date=checkin_date,
    )
    entries_by_day = entries_cache.get(start_of_week(resolved_anchor))
    if entries_by_day is None:
        entries_by_day = _load_week_entries(user_id, key, resolved_anchor)
        entries_cache[start_of_week(resolved_anchor)] = entries_by_day
    mark_stage("entries")
    editable_dates = _editable_tracker_dates_for_pillar(key, current_day=current_day)
    historical_request = (
        anchor is not None
        and anchor not in editable_dates
        and start_of_week(anchor) < start_of_week(current_day)
    )
    is_editable = checkin_date is not None or (resolved_anchor in editable_dates and not historical_request)
    if key in _LEGACY_TRACKER_CONFIGS and checkin_date is not None:
        # Resume the selected day's original question set, including partial check-ins.
        required_concepts = _recorded_day_concepts(entries_by_day.get(resolved_anchor, {}), required_concepts)
    elif key in _LEGACY_TRACKER_CONFIGS and not is_editable:
        historical_rows = entries_by_day.get(resolved_anchor) or next(iter(entries_by_day.values()), {})
        required_concepts = _recorded_day_concepts(historical_rows, required_concepts)
        required_concepts = _week_evaluation_concepts(required_concepts, entries_by_day)
    baseline_scores = _latest_assessment_scores_for_user(user_id)
    mark_stage("assessment")
    week_days = _week_days(resolved_anchor)
    evaluation_concepts = _week_evaluation_concepts(required_concepts, entries_by_day)
    resolved_targets = _resolve_pillar_targets_for_user(user_id, key, evaluation_concepts)
    mark_stage("targets")
    evaluations_by_concept = _build_concept_week_evaluations(entries_by_day, required_concepts, resolved_targets, week_days)
    tracker_score = _week_score(entries_by_day, required_concepts, evaluations_by_concept, week_days)
    completed_days = _completed_days(entries_by_day, required_concepts)
    is_current_week = start_of_week(resolved_anchor) == start_of_week(current_day)
    current_summary = _summary_pillar_payload(
        user_id=int(user_id),
        pillar_key=key,
        entries_by_day=entries_by_day,
        required_concepts=required_concepts,
        evaluations_by_concept=evaluations_by_concept,
        week_days=week_days,
        anchor=resolved_anchor,
        current_day=current_day,
        baseline_score=baseline_scores.get(key),
        skip_quote_generation=skip_quote_generation,
    )
    mark_stage("summary")
    concepts_payload = []
    for concept_def in required_concepts:
        resolved_target = (
            resolved_targets.get(concept_def.concept_key)
            or _default_resolved_target_for_user(int(user_id), key, concept_def)
        )
        evaluations_for_concept = evaluations_by_concept.get(concept_def.concept_key, {})
        today_eval = evaluations_for_concept.get(resolved_anchor, {})
        current_row = today_eval.get("row")
        okr_status = _concept_okr_status(concept_def, evaluations_for_concept, resolved_target, resolved_anchor, week_days)
        concepts_payload.append(
            {
                "concept_key": concept_def.concept_key,
                "label": concept_def.label,
                "helper": _contextualize_helper_text(
                    concept_def.helper, key, resolved_anchor, current_day, exact_day=checkin_date is not None
                ),
                "not_applicable": bool(today_eval.get("not_applicable")),
                "target_label": resolved_target.target_label,
                "target_source": resolved_target.source,
                "target_period": resolved_target.target_period,
                "target_unit": resolved_target.target_unit,
                "target_value": resolved_target.target_value,
                "options": [{"value": option.value, "label": option.label} for option in concept_def.options],
                "value": (
                    today_eval.get("value")
                    if current_row and current_row.value_num is not None
                    else None
                ),
                "value_label": (
                    today_eval.get("value_label")
                    if current_row and current_row.value_num is not None
                    else None
                ),
                "score": int(today_eval.get("score")) if today_eval.get("score") is not None else None,
                "target_met": bool(today_eval.get("target_met")) if today_eval.get("target_met") is not None else None,
                "target_reached": (
                    bool(today_eval.get("target_reached"))
                    if today_eval.get("target_reached") is not None
                    else None
                ),
                "daily_status": today_eval.get("daily_status"),
                "daily_positive": (
                    bool(today_eval.get("daily_positive"))
                    if today_eval.get("daily_positive") is not None
                    else None
                ),
                "okr_on_track": okr_status.get("okr_on_track"),
                "okr_status_label": okr_status.get("okr_status_label"),
                "okr_status_detail": okr_status.get("okr_status_detail"),
                "streak_days": _concept_positive_streak_days(evaluations_for_concept, resolved_anchor),
                "week": [
                    {
                        "date": day.isoformat(),
                        "label": day.strftime("%a")[:3],
                        "is_today": day == current_day,
                        "is_active": day == resolved_anchor,
                        "value_label": evaluations_for_concept.get(day, {}).get("value_label"),
                        "not_applicable": bool(evaluations_for_concept.get(day, {}).get("not_applicable")),
                        "score": (
                            int(evaluations_for_concept.get(day, {}).get("score"))
                            if evaluations_for_concept.get(day, {}).get("score") is not None
                            else None
                        ),
                        "target_reached": (
                            bool(evaluations_for_concept.get(day, {}).get("target_reached"))
                            if evaluations_for_concept.get(day, {}).get("target_reached") is not None
                            else None
                        ),
                        "target_met": (
                            bool(evaluations_for_concept.get(day, {}).get("target_met"))
                            if evaluations_for_concept.get(day, {}).get("target_met") is not None
                            else None
                        ),
                        "daily_status": evaluations_for_concept.get(day, {}).get("daily_status"),
                        "daily_positive": (
                            bool(evaluations_for_concept.get(day, {}).get("daily_positive"))
                            if evaluations_for_concept.get(day, {}).get("daily_positive") is not None
                            else None
                        ),
                        "okr_on_track": (
                            bool(evaluations_for_concept.get(day, {}).get("okr_on_track"))
                            if evaluations_for_concept.get(day, {}).get("okr_on_track") is not None
                            else None
                        ),
                    }
                    for day in week_days
                ],
            }
        )
    result = {
        "pillar": {
            "pillar_key": key,
            "label": _pillar_label(key),
            "score": current_summary.get("score"),
            "tracker_score": tracker_score,
            "baseline_score": baseline_scores.get(key),
            "source": current_summary.get("source"),
            "daily_quote": current_summary.get("daily_quote"),
            "daily_quote_generated": current_summary.get("daily_quote_generated"),
            "daily_quote_pending": current_summary.get("daily_quote_pending"),
            "completed_days_count": len(completed_days),
            "streak_days": current_summary.get("streak_days"),
            "week_start": week_days[0].isoformat(),
            "week_end": week_days[-1].isoformat(),
            "today": current_day.isoformat(),
            "active_date": resolved_anchor.isoformat(),
            "active_label": (
                "Last week"
                if checkin_date is None and _is_last_week_anchor(resolved_anchor, current_day)
                else _format_tracker_day_label(resolved_anchor, current_day)
            ),
            "current_date": current_day.isoformat(),
            "yesterday_catchup_available": len(editable_dates) > 1,
            "is_editable": is_editable,
            "is_current_week": is_current_week,
        },
        "days": [
            {
                "date": day.isoformat(),
                "label": day.strftime("%a")[:3],
                "is_today": day == current_day,
                "complete": _day_complete(entries_by_day.get(day, {}), required_concepts),
                "score": _day_score(entries_by_day.get(day, {}), required_concepts, evaluations_by_concept, day),
            }
            for day in week_days
        ],
        "concepts": concepts_payload,
        "editable_dates": [
            {
                "date": item.isoformat(),
                "label": "Last week" if _is_last_week_anchor(item, current_day) else _format_tracker_day_label(item, current_day),
                "is_active": item == resolved_anchor,
                "editable": item in editable_dates,
            }
            for item in viewable_dates
        ],
    }
    mark_stage("payload")
    total_ms = int(round((time.perf_counter() - started_at) * 1000))
    if total_ms >= 500:
        print(
            f"[pillar_tracker] slow detail user_id={int(user_id)} pillar={key} "
            f"total_ms={total_ms} stages_ms={json.dumps(timings_ms, sort_keys=True)}"
        )
    return result


def save_pillar_tracker_day(
    user_id: int,
    pillar_key: str,
    *,
    score_date: date | None = None,
    entries: list[dict[str, Any]] | None = None,
    skip_quote_generation: bool = True,
) -> dict[str, Any]:
    ensure_pillar_tracker_schema()
    current_day = tracker_today()
    resolved_date = score_date or current_day
    key = str(pillar_key or "").strip().lower()
    if resolved_date > current_day:
        raise ValueError("You can only check in for today or a past day.")
    required_concepts = tracker_concepts_for_pillar(key, user_id=int(user_id))
    entries = entries or []
    question_set_version = _QUESTION_SET_VERSION
    legacy_concepts = _LEGACY_TRACKER_CONFIGS.get(key, ())
    if (
        legacy_concepts
        and len(entries) == len(legacy_concepts)
        and {str((item or {}).get("concept_key") or "").strip().lower() for item in entries}
        == {item.concept_key for item in legacy_concepts}
    ):
        # A check-in opened before deployment can still submit its original set.
        required_concepts = legacy_concepts
        question_set_version = 1
    resolved_targets = _resolve_pillar_targets_for_user(user_id, key, required_concepts)
    if len(entries) != len(required_concepts):
        raise ValueError("A complete pillar tracker requires all concept values for the day.")
    config_by_key = {item.concept_key: item for item in required_concepts}
    normalized_rows: dict[str, dict[str, Any]] = {}
    for raw in entries:
        concept_key = str((raw or {}).get("concept_key") or "").strip().lower()
        if concept_key not in config_by_key:
            raise ValueError(f"Unknown concept for pillar {key}: {concept_key}")
        if concept_key in normalized_rows:
            raise ValueError(f"Duplicate concept value submitted: {concept_key}")
        value = _normalize_option_value(config_by_key[concept_key], (raw or {}).get("value"))
        if value is None:
            raise ValueError(f"Invalid value for {concept_key}")
        concept_def = config_by_key[concept_key]
        allowed_values = {float(option.value) for option in concept_def.options}
        if value not in allowed_values:
            raise ValueError(f"Unsupported option for {concept_key}")
        normalized_rows[concept_key] = {
            "value_num": value,
            "value_label": _to_value_label(concept_def, value),
            "score": _score_for_value(
                concept_def,
                value,
                resolved_targets.get(concept_key) or _default_resolved_target_for_user(int(user_id), key, concept_def),
            ),
            "target_met": _target_met_for_value(
                concept_def,
                value,
                resolved_targets.get(concept_key) or _default_resolved_target_for_user(int(user_id), key, concept_def),
            ),
        }
    if set(normalized_rows.keys()) != set(config_by_key.keys()):
        raise ValueError("Each pillar tracker save must include every concept.")
    with SessionLocal() as s:
        existing_rows = (
            s.execute(
                select(DailyPillarTrackerEntry).where(
                    DailyPillarTrackerEntry.user_id == int(user_id),
                    DailyPillarTrackerEntry.pillar_key == key,
                    DailyPillarTrackerEntry.score_date == resolved_date,
                )
            )
            .scalars()
            .all()
        )
        existing_by_concept = {
            str(getattr(row, "concept_key", "") or "").strip().lower(): row for row in existing_rows
        }
        for concept_key, payload in normalized_rows.items():
            row = existing_by_concept.get(concept_key)
            if row is None:
                row = DailyPillarTrackerEntry(
                    user_id=int(user_id),
                    score_date=resolved_date,
                    pillar_key=key,
                    concept_key=concept_key,
                )
                s.add(row)
            row.value_num = payload["value_num"]
            row.value_label = payload["value_label"]
            row.score = payload["score"]
            row.target_met = payload["target_met"]
            row.source = "self_report"
            resolved_target = resolved_targets.get(concept_key)
            row.meta = {
                **(row.meta if isinstance(row.meta, dict) else {}),
                "saved_at": datetime.utcnow().replace(microsecond=0).isoformat(),
                "target_source": getattr(resolved_target, "source", None),
                "target_value": getattr(resolved_target, "target_value", None),
                "target_unit": getattr(resolved_target, "target_unit", None),
                "target_period": getattr(resolved_target, "target_period", None),
            }
            if key in _LEGACY_TRACKER_CONFIGS:
                row.meta["question_set_version"] = question_set_version
        _record_latest_tracker_focus(
            s,
            user_id=int(user_id),
            pillar_key=key,
            score_date=resolved_date,
            session_day=current_day,
            normalized_rows=normalized_rows,
        )
        _sync_pillar_tracker_actuals_to_okrs(
            s,
            user_id=int(user_id),
            pillar_key=key,
            anchor_date=resolved_date,
            required_concepts=required_concepts,
        )
        s.commit()
    return get_pillar_tracker_detail(
        user_id, key, resolved_date, checkin_date=resolved_date, skip_quote_generation=skip_quote_generation
    )
