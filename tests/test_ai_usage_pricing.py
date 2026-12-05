"""Cost/accounting regressions, with no provider calls or production database."""
import os
import unittest
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock, patch

from sqlalchemy import JSON, Column, DateTime, Float, Integer, String, create_engine
from sqlalchemy.orm import declarative_base, sessionmaker

from app import ai_pricing, usage, usage_rates


def event(**changes):
    values = dict(id=1, provider="openai", product="llm", model="gpt-5.1",
                  unit_type="tokens_in", units=1000000, cost_estimate=None,
                  currency="GBP", request_id="request-1", tag="insight",
                  created_at=datetime(2026, 12, 4, 10), meta={"usage_source": "provider"})
    values.update(changes)
    return SimpleNamespace(**values)


class AIPricingTests(unittest.TestCase):
    def setUp(self):
        self.env = self.enterContext(patch.dict(os.environ, {}, clear=True))

    def test_known_models_have_dated_nonzero_fallbacks_and_snapshot_aliases(self):
        for model in ("gpt-5.1", "gpt-5-mini", "gpt-5.2", "gpt-5.1-2025-11-13"):
            with self.subTest(model=model):
                price, source, _, _ = ai_pricing.price_event(event(model=model))
                self.assertGreater(price, 0)
                self.assertIn("2026-12-05", source)
                self.assertIn("fx_estimate", source)
        self.assertAlmostEqual(ai_pricing.price_event(event())[0], 1.0)

    def test_arbitrary_configured_model_and_cached_rates_are_preserved(self):
        settings = {"llm_model_rates": {"my-new-model": {"input": 3.0, "output": 9.0, "cached": 0.3}}}
        self.assertEqual(usage._primary_llm_model_rates(settings["llm_model_rates"]), settings["llm_model_rates"])
        self.assertEqual(usage.resolve_llm_rates(model="my-new-model", settings=settings)[:2], (3.0, 9.0))
        price = ai_pricing.price_event(event(model="my-new-model", meta={"cached_input_tokens": 500000}), settings)[0]
        self.assertAlmostEqual(price, 1.65)

    def test_invalid_rates_cannot_hide_known_model_prices_as_free(self):
        settings = {"llm_model_rates": {"gpt-5.1": {"input": 0, "output": float("nan")}},
                    "llm_gbp_per_1m_input_tokens": -1}
        self.assertEqual(usage._primary_llm_model_rates(settings["llm_model_rates"]), {})
        self.assertAlmostEqual(ai_pricing.price_event(event(), settings)[0], 1.0)

    def test_unknown_model_is_unpriced_and_never_uses_another_models_price(self):
        summary = ai_pricing.summarize_events([event(model="unpriced-next-model")])
        self.assertIsNone(summary["totals"]["cost_est_gbp"])
        self.assertEqual(summary["totals"]["unpriced_events"], 1)
        self.assertIn("cost_total_excludes_unpriced_events", summary["warnings"])
        with patch.object(usage_rates, "_fetch_text", return_value=None):
            self.assertFalse(usage_rates.fetch_openai_pricing("unpriced-next-model")["ok"])
            known = usage_rates.fetch_openai_pricing("gpt-5.1-2025-11-13")
            self.assertTrue(known["ok"])
            self.assertEqual(known["input_per_1m_usd"], 1.25)

    def test_another_provider_cannot_inherit_openai_list_prices(self):
        self.assertIsNone(ai_pricing.price_event(event(provider="other-provider"))[0])
        configured = {"llm_model_rates": {"gpt-5.1": {"input": 7.0, "output": 14.0}}}
        self.assertEqual(ai_pricing.price_event(event(provider="other-provider"), configured)[0], 7.0)

    def test_cached_input_is_discounted_once_and_reasoning_not_added_again(self):
        rows = [event(meta={"usage_source": "provider", "cached_input_tokens": 800000}),
                event(id=2, unit_type="tokens_out", units=1000000,
                      meta={"usage_source": "provider", "reasoning_output_tokens": 400000})]
        summary = ai_pricing.summarize_events(rows)
        self.assertAlmostEqual(summary["totals"]["cost_est_gbp"], 8.28)
        self.assertEqual(summary["totals"]["events"], 2)
        self.assertEqual(summary["totals"]["requests"], 1)
        self.assertEqual(summary["totals"]["estimated_events"], 2, "Provider counts still use estimated GBP/list pricing")

    def test_mixed_stored_missing_and_unknown_costs_are_handled_per_event(self):
        rows = [event(cost_estimate=2.345678, meta={"cached_input_tokens": 900000}),
                event(id=2, request_id="new-request"),
                event(id=3, request_id="unknown-request", model="unknown-model")]
        result = ai_pricing.summarize_events(rows)
        self.assertAlmostEqual(result["totals"]["cost_est_gbp"], 3.345678)
        self.assertEqual(result["totals"]["unpriced_events"], 1)
        self.assertAlmostEqual(result["daily"][0]["cost_est_gbp"], 3.345678)
        self.assertAlmostEqual(ai_pricing.price_event(event(cost_estimate=0.0))[0], 0.0)

    def test_legacy_and_current_speech_character_units_both_count_as_estimates(self):
        rows = [event(product="tts", model="gpt-4o-mini-tts", unit_type="characters", units=1000),
                event(id=2, product="tts", model="marin", unit_type="tts_chars", units=2000, request_id=None)]
        summary = ai_pricing.summarize_events(rows)
        self.assertAlmostEqual(summary["totals"]["cost_est_gbp"], 0.036)
        self.assertEqual(summary["totals"]["estimated_events"], 2)
        self.assertIn("speech_character_cost_is_estimated", summary["warnings"])

    def test_actual_speech_text_and_audio_tokens_use_distinct_rates(self):
        rows = [event(product="tts", model="gpt-4o-mini-tts", units=1000000),
                event(id=2, product="tts", model="gpt-4o-mini-tts", unit_type="audio_tokens_out", units=1000000)]
        result = ai_pricing.summarize_events(rows)
        self.assertAlmostEqual(result["totals"]["cost_est_gbp"], 10.08)
        self.assertEqual(result["totals"]["requests"], 1)

    def test_stt_uses_configured_rate_or_dated_uksouth_reference(self):
        row = event(provider="azure", product="stt", model="speech-to-text", unit_type="audio_seconds", units=3600)
        self.assertAlmostEqual(ai_pricing.price_event(row)[0], 0.8)
        self.assertIn("azure_uksouth", ai_pricing.price_event(row)[1])
        self.assertEqual(ai_pricing.price_event(row, {"stt_gbp_per_hour": 1.2})[0], 1.2)
        with patch.dict(os.environ, {"USAGE_AZURE_STT_GBP_PER_HOUR": "2"}):
            self.assertEqual(ai_pricing.price_event(row)[0], 2.0)

    def test_empty_window_is_zero_and_missing_request_ids_are_explicit(self):
        self.assertEqual(ai_pricing.summarize_events([])["totals"]["cost_est_gbp"], 0)
        result = ai_pricing.summarize_events([event(request_id=None), event(id=2, request_id=None)])
        self.assertEqual(result["totals"]["requests"], 2)
        self.assertIn("legacy_events_without_request_ids_counted_individually", result["warnings"])

    def test_usage_grouping_is_by_provider_product_model_and_feature(self):
        result = ai_pricing.summarize_events([
            event(meta={"feature": "preview"}), event(id=2, meta={"feature": "insights"}),
            event(id=3, provider="azure", product="stt", model="speech-to-text", unit_type="audio_seconds", units=5)])
        self.assertEqual(len(result["by_model"]), 3)
        self.assertEqual({row["feature"] for row in result["by_model"]}, {"preview", "insights", "insight"})

    def test_missing_avatar_price_is_not_treated_as_a_free_stored_request(self):
        row = event(provider="azure", product="avatar", model="realtime_summary",
                    unit_type="avatar_seconds", units=30, cost_estimate=0,
                    meta={"rate_source": "default", "rate_gbp_per_minute": 0})
        self.assertIsNone(ai_pricing.price_event(row)[0])
        self.assertEqual(ai_pricing.price_event(row, {"avatar_gbp_per_minute": 1.0})[0], 0.5)
        row.meta = {"rate_source": "db", "free_usage": True}
        self.assertEqual(ai_pricing.price_event(row)[0], 0)

    def test_new_cost_snapshot_survives_later_rate_and_fx_changes(self):
        session = Mock()
        settings = {"llm_model_rates": {"gpt-5.1": {"input": 2.0, "output": 7.0}}}
        with patch.object(usage, "get_usage_settings", return_value=settings):
            usage._log_usage_event_with_session(
                session, user_id=42, provider="openai", product="llm", model="gpt-5.1",
                units=1000000, unit_type="tokens_in", request_id="provider-request",
                meta={"usage_source": "provider", "cached_input_tokens": 0})
        recorded = session.add.call_args.args[0]
        self.assertEqual(recorded.cost_estimate, 2.0)
        self.assertEqual(recorded.meta["rate_source"], "model_db")
        self.assertIn("pricing_snapshot_at", recorded.meta)
        with patch.dict(os.environ, {"USAGE_USD_TO_GBP": "0.1"}):
            new_settings = {"llm_model_rates": {"gpt-5.1": {"input": 50.0}}}
            self.assertEqual(ai_pricing.price_event(recorded, new_settings)[0], 2.0)

    def test_new_unknown_cost_snapshot_remains_null_and_existing_amount_is_unchanged(self):
        session = Mock()
        with patch.object(usage, "get_usage_settings", return_value={}):
            usage._log_usage_event_with_session(
                session, user_id=42, provider="openai", product="llm", model="unknown-next-model",
                units=100, unit_type="tokens_in", request_id="unknown-provider-request")
        recorded = session.add.call_args.args[0]
        self.assertIsNone(recorded.cost_estimate)
        self.assertEqual(recorded.meta["rate_source"], "unpriced")
        self.assertTrue(recorded.meta["pricing_warnings"])
        with patch.object(usage, "get_usage_settings", side_effect=AssertionError("Stored estimates must not be recalculated")):
            usage._log_usage_event_with_session(
                session, user_id=42, provider="openai", product="llm", model="gpt-5.1",
                units=100, unit_type="tokens_in", request_id="old-request", cost_estimate=1.25)
        self.assertEqual(session.add.call_args.args[0].cost_estimate, 1.25)


Base = declarative_base()


class TestUser(Base):
    __tablename__ = "test_users"
    id = Column(Integer, primary_key=True)
    club_id = Column(Integer)


class TestEvent(Base):
    __tablename__ = "test_usage"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer)
    provider = Column(String)
    product = Column(String)
    model = Column(String)
    unit_type = Column(String)
    units = Column(Float)
    cost_estimate = Column(Float)
    currency = Column(String)
    request_id = Column(String)
    created_at = Column(DateTime)
    tag = Column(String)
    meta = Column(JSON)


class AISummaryDatabaseTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {}, clear=True))
        self.engine = create_engine("sqlite:///:memory:")
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)
        self.sessions = sessionmaker(bind=self.engine)
        self.enterContext(patch.multiple(usage, SessionLocal=self.sessions, UsageEvent=TestEvent,
                                       User=TestUser, ensure_usage_schema=lambda: None))
        self.enterContext(patch.object(usage, "get_usage_settings", return_value={}))
        self.enterContext(patch.object(usage, "_avatar_rate_gbp_per_minute", return_value=(0.0, "unknown")))
        self.enterContext(patch.object(usage, "_tts_chars_per_min", return_value=900.0))
        self.enterContext(patch.object(usage, "_tts_rate_gbp_per_1m_chars", return_value=(12.0, "legacy")))
        self.start = datetime(2026, 12, 4)
        self.end = self.start + timedelta(days=1)
        with self.sessions() as session:
            session.add_all([TestUser(id=10, club_id=1), TestUser(id=20, club_id=2)])
            session.add_all([
                TestEvent(**{**vars(event(id=1, user_id=10)), "cost_estimate": 2.0}),
                TestEvent(**vars(event(id=2, user_id=10, unit_type="tokens_out", units=1000000))),
                TestEvent(**vars(event(id=3, user_id=20, request_id="other-user"))),
                TestEvent(**vars(event(id=4, user_id=10, created_at=self.end, request_id="outside-window"))),
                TestEvent(**vars(event(id=5, user_id=10, product="tts", model="gpt-4o-mini-tts", unit_type="characters", units=1000, request_id="preview"))),
            ])
            session.commit()

    def test_ai_summary_respects_club_member_and_exclusive_end_boundary(self):
        result = usage.get_ai_usage_summary(start_utc=self.start, end_utc=self.end, club_id=1)
        self.assertEqual(result["totals"]["events"], 3)
        self.assertEqual(result["totals"]["requests"], 2)
        self.assertAlmostEqual(result["totals"]["cost_est_gbp"], 10.012)
        denied = usage.get_ai_usage_summary(start_utc=self.start, end_utc=self.end, club_id=1, user_id=20)
        self.assertEqual(denied["totals"]["events"], 0)

    def test_existing_llm_summary_prices_missing_rows_without_repricing_stored_rows(self):
        result = usage.get_llm_usage_summary(start_utc=self.start, end_utc=self.end, user_id=10)
        self.assertAlmostEqual(result["cost_est_gbp"], 10.0)
        self.assertEqual(result["tokens_in"], 1000000)
        self.assertEqual(result["tokens_out"], 1000000)
        self.assertEqual(result["requests"], 1)

    def test_existing_tts_summary_includes_legacy_insight_characters(self):
        result = usage.get_tts_usage_summary(start_utc=self.start, end_utc=self.end, user_id=10)
        self.assertEqual(result["chars"], 1000)
        self.assertAlmostEqual(result["cost_est_gbp"], 0.012)
        self.assertEqual(result["estimated_events"], 1)


if __name__ == "__main__":
    unittest.main()
