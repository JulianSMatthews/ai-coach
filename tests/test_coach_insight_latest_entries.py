"""Insight assistance uses real tracker scores for the week through its cutoff."""
import unittest
import copy
from dataclasses import replace
from datetime import date, timedelta
from unittest.mock import patch

from sqlalchemy import JSON, create_engine, select
from sqlalchemy.orm import sessionmaker

from app import coach_insight as insight
from app import pillar_progress as progress
from app import pillar_tracker as tracker
from app.models import DailyPillarTrackerEntry


class WeeklyInsightEntriesTests(unittest.TestCase):
    def setUp(self):
        self.today = date(2026, 11, 18)
        self.active = ["reflection"]
        self.target_override = {}
        self.engine = create_engine("sqlite://")
        self.addCleanup(self.engine.dispose)
        column = DailyPillarTrackerEntry.__table__.c.meta
        self.enterContext(patch.object(column, "type", column.type.with_variant(JSON(), "sqlite")))
        DailyPillarTrackerEntry.__table__.create(self.engine)
        self.sessions = sessionmaker(bind=self.engine)
        for module in (insight, tracker):
            self.enterContext(patch.object(module, "tracker_today", side_effect=lambda: self.today))
        self.enterContext(patch.object(tracker, "ensure_pillar_tracker_schema"))
        self.enterContext(patch.object(progress, "active_pillar_keys", side_effect=lambda _user: self.active))
        self.enterContext(patch.object(tracker, "_load_week_entries", side_effect=self.load_entries))
        self.enterContext(patch.object(tracker, "tracker_concepts_for_pillar", side_effect=lambda pillar, **_kwargs: tracker.PILLAR_TRACKER_CONFIG[pillar]))
        self.enterContext(patch.object(tracker, "_resolve_pillar_targets_for_user", side_effect=self.targets))
        self.enterContext(patch.object(insight, "_load_library_rows", side_effect=AssertionError("Selection must not read library advice")))
        self.enterContext(patch.object(insight, "_read_working_on_preferences", return_value=[]))
        self.enterContext(patch.object(progress, "run_llm_prompt", side_effect=AssertionError("Selection must precede AI generation")))

    def targets(self, _user, pillar, concepts):
        return {item.concept_key: replace(tracker._default_resolved_target(pillar, item),
                                         **self.target_override.get(item.concept_key, {})) for item in concepts}

    def load_entries(self, user_id, pillar, anchor):
        week_start = tracker.start_of_week(anchor)
        with self.sessions() as session:
            rows = session.execute(select(DailyPillarTrackerEntry).where(
                DailyPillarTrackerEntry.user_id == user_id,
                DailyPillarTrackerEntry.pillar_key == pillar,
                DailyPillarTrackerEntry.score_date >= week_start,
                DailyPillarTrackerEntry.score_date < week_start + timedelta(days=7),
            )).scalars().all()
        result = {}
        for row in rows:
            result.setdefault(row.score_date, {})[row.concept_key] = row
        return result

    def save(self, concept, day, value, *, user_id=1, pillar="reflection", version=2, value_label=None):
        meta = {"question_set_version": version}
        if version == 3:
            meta["answer_text"] = "Private written contribution"
        with self.sessions() as session:
            session.add(DailyPillarTrackerEntry(
                user_id=user_id, pillar_key=pillar, concept_key=concept,
                score_date=day, value_num=value, value_label=value_label, meta=meta,
            ))
            session.commit()

    def test_monday_achieved_reflection_answers_are_not_support_needs_when_tuesday_is_missing(self):
        self.today = date(2026, 11, 17)
        monday = tracker.start_of_week(self.today)
        for key in ("emotional_awareness", "mindfulness_presence"):
            self.save(key, monday, 2)
        weekly = progress.get_pillar_progress(1)
        for concept in weekly["pillars"][0]["concepts"][:2]:
            self.assertEqual(concept["score"], 67)
            self.assertTrue(concept["checkin_on_track"])
            self.assertEqual(concept["scored_days_count"], 1)
            self.assertEqual(concept["elapsed_days"], 2)
            self.assertEqual(concept["days"][0]["daily_status"], "success")
            self.assertTrue(concept["days"][0]["target_reached"])
            self.assertIsNone(concept["days"][1]["score"])
        result = insight.get_coach_insight(1)
        self.assertEqual(result["review"]["on_track_count"], 2)
        self.assertEqual(result["review"]["off_track_count"], 0)
        self.assertEqual(result["available_concepts"], [])

    def test_each_reflection_likert_option_keeps_its_score_but_achieved_options_need_no_support(self):
        monday = tracker.start_of_week(self.today)
        for key in ("emotional_awareness", "mindfulness_presence"):
            for value, expected_score, achieved in ((0, 0, False), (1, 33, False), (2, 67, True), (3, 100, True)):
                with self.subTest(concept=key, option=value):
                    with self.sessions() as session:
                        session.query(DailyPillarTrackerEntry).delete()
                        session.commit()
                    self.save(key, monday, value)
                    weekly = progress.get_pillar_progress(1)
                    concept = next(row for row in weekly["pillars"][0]["concepts"] if row["concept_key"] == key)
                    self.assertEqual(concept["score"], expected_score)
                    self.assertEqual(concept["checkin_on_track"], achieved)
                    selected = insight.get_coach_insight(1)["available_concepts"]
                    self.assertEqual([row["concept_key"] for row in selected], [] if achieved else [key])

    def test_legacy_monday_yes_keeps_original_evidence_and_is_on_track(self):
        monday = tracker.start_of_week(self.today)
        for key in ("emotional_awareness", "mindfulness_presence"):
            self.save(key, monday, 3, version=1, value_label="Yes")
        weekly = progress.get_pillar_progress(1)
        for concept in weekly["pillars"][0]["concepts"]:
            if concept["concept_key"] not in {"emotional_awareness", "mindfulness_presence"}:
                continue
            self.assertEqual(concept["score"], 100)
            self.assertTrue(concept["checkin_on_track"])
            day = concept["days"][0]
            self.assertEqual(day["recorded_value"], 3)
            self.assertEqual(day["recorded_value_label"], "Yes")
            self.assertEqual(day["question_set_version"], "1")
        self.assertEqual(insight.get_coach_insight(1)["available_concepts"], [])

    def test_earlier_miss_then_achieved_answer_still_remains_a_support_candidate(self):
        monday = tracker.start_of_week(self.today)
        self.save("mindfulness_presence", monday, 0)
        self.save("mindfulness_presence", monday + timedelta(days=1), 2)
        concept = next(row for row in progress.get_pillar_progress(1)["pillars"][0]["concepts"] if row["concept_key"] == "mindfulness_presence")
        self.assertEqual(concept["score"], 34)
        self.assertFalse(concept["checkin_on_track"])
        self.assertEqual(insight.get_coach_insight(1)["available_concepts"][0]["concept_key"], "mindfulness_presence")

    def test_not_applicable_and_missing_days_do_not_erase_achieved_recorded_answers(self):
        self.active = ["resilience"]
        monday = tracker.start_of_week(self.today)
        self.save("emotional_regulation", monday, 1, pillar="resilience")
        self.save("emotional_regulation", monday + timedelta(days=1), 1, pillar="resilience")
        self.save("adaptability", monday, 2 / 3, pillar="resilience")
        self.save("adaptability", monday + timedelta(days=1), -1, pillar="resilience")
        concept = next(row for row in progress.get_pillar_progress(1)["pillars"][0]["concepts"] if row["concept_key"] == "adaptability")
        self.assertEqual(concept["score"], 67)
        self.assertTrue(concept["checkin_on_track"])
        self.assertEqual(concept["not_applicable_days_count"], 1)
        self.assertEqual(concept["scored_days_count"], 1)
        self.assertEqual(insight.get_coach_insight(1)["available_concepts"], [])

    def test_daily_target_achievement_takes_precedence_over_generic_success_threshold(self):
        self.target_override["emotional_awareness"] = {"target_period": "day", "target_value": 3}
        self.save("emotional_awareness", tracker.start_of_week(self.today), 2)
        concept = next(row for row in progress.get_pillar_progress(1)["pillars"][0]["concepts"] if row["concept_key"] == "emotional_awareness")
        self.assertEqual(concept["score"], 67)
        self.assertFalse(concept["checkin_on_track"])
        day = concept["days"][0]
        self.assertTrue(day["target_reached"])
        self.assertFalse(day["target_met"])
        self.assertEqual(day["daily_status"], "warning")
        self.assertEqual(insight.get_coach_insight(1)["available_concepts"][0]["concept_key"], "emotional_awareness")

    def test_latest_success_still_needs_help_when_week_to_date_score_is_low(self):
        monday = tracker.start_of_week(self.today)
        self.save("emotional_awareness", monday, 0)
        self.save("emotional_awareness", monday + timedelta(days=1), 3)
        result = insight.get_coach_insight(1)
        self.assertEqual(result["review"]["off_track_count"], 1)
        item = result["available_concepts"][0]
        self.assertEqual(item["concept_key"], "emotional_awareness")
        self.assertEqual(item["score"], 50)
        self.assertEqual(item["anchor_date"], (self.today - timedelta(days=1)).isoformat())
        self.assertNotIn("reason", item)
        self.assertNotIn("latest_value", item)
        self.assertNotIn("guidance", item)
        self.assertNotIn("reflection", item)
        self.assertEqual(result["review"]["evidence_start_date"], monday.isoformat())
        self.assertEqual(result["review"]["evidence_end_date"], (monday + timedelta(days=1)).isoformat())

    def test_latest_miss_does_not_need_help_when_week_to_date_score_is_on_track(self):
        self.today = date(2026, 11, 20)
        monday = tracker.start_of_week(self.today)
        for index, value in enumerate([3, 3, 3, 3, 0]):
            self.save("emotional_awareness", monday + timedelta(days=index), value)
        result = insight.get_coach_insight(1)
        self.assertEqual(result["review"]["on_track_count"], 1)
        self.assertEqual(result["review"]["off_track_count"], 0)
        self.assertEqual(result["available_concepts"], [])

    def test_monday_reviews_previous_week_until_a_new_checkin_is_recorded(self):
        self.today = date(2026, 11, 23)
        for concept in tracker.PILLAR_TRACKER_CONFIG["reflection"]:
            self.save(concept.concept_key, self.today - timedelta(days=1), 0)
        result = insight.get_coach_insight(1)
        self.assertEqual(result["insight_date"], "2026-11-22")
        self.assertEqual(result["review"]["week_start_date"], "2026-11-16")
        self.assertEqual(result["review"]["through_date"], "2026-11-22")
        self.assertEqual(result["review"]["unlogged_count"], 0)
        self.assertEqual(result["review"]["off_track_count"], 3)
        self.assertEqual(result["review"]["evidence_start_date"], "2026-11-22")
        self.assertTrue(all(item["anchor_date"] == "2026-11-22" for item in result["available_concepts"]))

        # One new answer is sufficient; unfinished concepts remain unlogged.
        self.save("emotional_awareness", self.today, 0)
        current = insight.get_coach_insight(1)
        self.assertEqual(current["insight_date"], "2026-11-23")
        self.assertEqual(current["review"]["week_start_date"], "2026-11-23")
        self.assertEqual(current["review"]["through_date"], "2026-11-23")
        self.assertEqual(current["review"]["unlogged_count"], 2)
        self.assertEqual([item["concept_key"] for item in current["available_concepts"]], ["emotional_awareness"])

    def test_fallback_ignores_blank_other_member_inactive_pillar_and_future_answers(self):
        self.today = date(2026, 11, 23)
        self.save("emotional_awareness", self.today - timedelta(days=1), 0)
        self.save("emotional_awareness", self.today, None)
        self.save("emotional_awareness", self.today, 3, user_id=2)
        self.save("values_alignment", self.today, 0, pillar="purpose")
        self.save("mindfulness_presence", self.today + timedelta(days=1), 0)
        result = insight.get_coach_insight(1)
        self.assertEqual(result["review"]["through_date"], "2026-11-22")
        self.assertEqual([item["concept_key"] for item in result["available_concepts"]], ["emotional_awareness"])

    def test_not_applicable_answer_today_prevents_fallback(self):
        self.today = date(2026, 11, 23)
        self.active = ["resilience"]
        self.save("adaptability", self.today - timedelta(days=1), 0, pillar="resilience")
        self.save("emotional_regulation", self.today, None, pillar="resilience")
        self.save("adaptability", self.today, -1, pillar="resilience")
        result = insight.get_coach_insight(1)
        self.assertEqual(result["review"]["through_date"], "2026-11-23")
        self.assertEqual(result["review"]["not_applicable_count"], 1)
        self.assertEqual(result["available_concepts"], [])

    def test_explicit_anchor_does_not_fall_back_without_answers_on_that_day(self):
        self.today = date(2026, 11, 23)
        self.save("emotional_awareness", self.today - timedelta(days=1), 0)
        result = insight.get_coach_insight(1, anchor=self.today)
        self.assertEqual(result["review"]["week_start_date"], "2026-11-23")
        self.assertEqual(result["review"]["through_date"], "2026-11-23")
        self.assertEqual(result["review"]["unlogged_count"], 3)
        self.assertEqual(result["available_concepts"], [])

    def test_private_written_answer_today_prevents_fallback_without_exposing_text(self):
        self.today = date(2026, 11, 23)
        self.active = ["purpose"]
        self.save("values_alignment", self.today - timedelta(days=1), 0, pillar="purpose")
        self.save("contribution_connection", self.today, 1, pillar="purpose", version=3)
        result = insight.get_coach_insight(1)
        self.assertEqual(result["review"]["through_date"], "2026-11-23")
        self.assertEqual(result["review"]["not_applicable_count"], 1)
        self.assertEqual(result["available_concepts"], [])
        self.assertNotIn("Private written contribution", str(result))

    def test_cached_fallback_switches_to_today_after_checkin_and_matches_admin_review(self):
        self.today = date(2026, 11, 23)
        self.save("emotional_awareness", self.today - timedelta(days=1), 0)
        prefs = {}
        with patch.object(insight, "_get_json_pref", side_effect=lambda user, key: copy.deepcopy(prefs.get((user, key)))), \
                patch.object(insight, "_set_json_pref", side_effect=lambda user, key, payload: prefs.update({(user, key): copy.deepcopy(payload)})):
            yesterday = insight.get_or_generate_cached_coach_insight(1)
            self.assertEqual(yesterday["review"]["through_date"], "2026-11-22")
            self.assertEqual(insight.get_or_generate_cached_coach_insight(1), yesterday)
            report = insight.get_insight_selection_report(1)
            self.assertEqual(report["review"], yesterday["review"])
            self.assertTrue(report["cache"]["matches_current_selection"])

            self.save("mindfulness_presence", self.today, 0)
            current = insight.get_or_generate_cached_coach_insight(1)
            self.assertEqual(current["review"]["through_date"], "2026-11-23")
            self.assertEqual([item["concept_key"] for item in current["available_concepts"]], ["mindfulness_presence"])
            self.assertEqual(insight.get_or_generate_cached_coach_insight(1), current)

    def test_other_members_inactive_pillars_blank_and_future_entries_do_not_affect_review(self):
        self.save("emotional_awareness", self.today, 3)
        self.save("mindfulness_presence", self.today, None)
        self.save("emotional_awareness", self.today + timedelta(days=1), 0)
        self.save("mindfulness_presence", self.today, 0, user_id=2)
        self.save("values_alignment", self.today, 0, pillar="purpose")
        result = insight.get_coach_insight(1, anchor=self.today + timedelta(days=20))
        self.assertEqual(result["review"]["on_track_count"], 1)
        self.assertEqual(result["review"]["unlogged_count"], 2)
        self.assertEqual(result["review"]["reviewed_count"], 3)
        self.assertEqual(result["review"]["off_track_count"], 0)
        self.assertEqual(result["review"]["through_date"], self.today.isoformat())

    def test_historical_anchor_reviews_its_week_only_through_that_day(self):
        monday = date(2026, 11, 9)
        self.save("emotional_awareness", monday, 0)
        self.save("emotional_awareness", monday + timedelta(days=1), 3)
        self.save("emotional_awareness", self.today, 3)
        historical = insight.get_coach_insight(1, anchor=monday)
        self.assertEqual(historical["review"]["week_start_date"], monday.isoformat())
        self.assertEqual(historical["review"]["through_date"], monday.isoformat())
        self.assertEqual(historical["available_concepts"][0]["score"], 0)
        current = insight.get_coach_insight(1)
        self.assertEqual(current["review"]["on_track_count"], 1)
        self.assertEqual(current["available_concepts"], [])

    def test_neutral_answers_are_excluded_without_erasing_scored_answers_from_the_week(self):
        self.active = ["resilience"]
        monday = tracker.start_of_week(self.today)
        self.save("emotional_regulation", monday, 1, pillar="resilience")
        self.save("emotional_regulation", self.today, 1, pillar="resilience")
        self.save("adaptability", monday, 0, pillar="resilience")
        self.save("adaptability", self.today, -1, pillar="resilience")
        result = insight.get_coach_insight(1)
        self.assertEqual(result["review"]["off_track_count"], 1)
        self.assertEqual(result["available_concepts"][0]["concept_key"], "adaptability")
        self.assertEqual(result["available_concepts"][0]["score"], 0)
        self.assertEqual(result["review"]["not_applicable_count"], 0)

    def test_all_neutral_and_private_written_answers_do_not_receive_assistance(self):
        self.active = ["resilience", "purpose"]
        self.save("emotional_regulation", self.today, 1, pillar="resilience")
        self.save("adaptability", self.today, -1, pillar="resilience")
        self.save("contribution_connection", self.today, 1, pillar="purpose", version=3)
        result = insight.get_coach_insight(1)
        self.assertEqual(result["review"]["off_track_count"], 0)
        self.assertEqual(result["review"]["not_applicable_count"], 2)
        self.assertEqual(result["available_concepts"], [])
        self.assertNotIn("Private written contribution", str(result))

    def test_weekly_target_uses_the_same_pace_score_as_pillar_progress(self):
        self.active = ["purpose"]
        self.target_override["contribution_connection"] = {
            "source": "okr", "target_value": 5, "target_period": "week",
            "target_unit": "days/week", "target_label": "5 days per week",
        }
        monday = tracker.start_of_week(self.today)
        for index, value in enumerate([1, 0, 1]):
            self.save("contribution_connection", monday + timedelta(days=index), value, pillar="purpose")
        result = insight.get_coach_insight(1)
        item = result["available_concepts"][0]
        self.assertEqual(item["concept_key"], "contribution_connection")
        self.assertEqual(item["score"], 72)
        self.assertEqual(item["target_label"], "5 days per week")
        weekly = progress.get_pillar_progress(1)
        concept = next(row for row in weekly["pillars"][0]["concepts"] if row["concept_key"] == item["concept_key"])
        self.assertEqual(item["score"], concept["score"])

    def test_low_scored_earlier_question_visible_in_progress_is_not_missing_from_insight(self):
        monday = tracker.start_of_week(self.today)
        self.save("self_awareness", monday, 0, version=1)
        self.save("emotional_awareness", self.today, 3, version=2)
        weekly = progress.get_pillar_progress(1)
        earlier = next(row for row in weekly["pillars"][0]["concepts"] if row["concept_key"] == "self_awareness")
        self.assertTrue(earlier["is_historical"])
        self.assertEqual(earlier["score"], 0)
        result = insight.get_coach_insight(1)
        selected = result["available_concepts"][0]
        self.assertEqual(selected["concept_key"], "self_awareness")
        self.assertEqual(selected["score"], earlier["score"])
        self.assertTrue(selected["is_historical"])
        self.assertEqual(selected["scored_days_count"], 1)
        self.assertEqual(selected["evidence_end_date"], monday.isoformat())


if __name__ == "__main__":
    unittest.main()
