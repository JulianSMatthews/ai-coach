"""Selecting a missed tracker day preserves its date and historical answers."""
import unittest
from datetime import date, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from app import pillar_tracker as tracker


class PillarTrackerCatchupTests(unittest.TestCase):
    def setUp(self):
        self.today = date(2026, 11, 20)
        self.enterContext(patch.object(tracker, "tracker_today", return_value=self.today))
        self.enterContext(patch.object(tracker, "ensure_pillar_tracker_schema"))
        self.enterContext(patch.object(tracker, "_latest_assessment_scores_for_user", return_value={}))
        self.enterContext(patch.object(tracker, "_daily_pillar_quote", return_value="Test quote"))
        self.enterContext(patch.object(tracker, "_daily_pillar_quote_is_generated", return_value=True))
        self.enterContext(patch.object(tracker, "_resolve_pillar_targets_for_user", side_effect=self.targets))

    @staticmethod
    def targets(_user, pillar, concepts):
        return {concept.concept_key: tracker._default_resolved_target(pillar, concept)
                for concept in concepts}

    def detail(self, day, *, entries=None, pillar="reflection", **kwargs):
        def load(_user, _pillar, anchor):
            return {value: rows for value, rows in (entries or {}).items()
                    if tracker.start_of_week(value) == tracker.start_of_week(anchor)}
        with patch.object(tracker, "_load_week_entries", side_effect=load):
            return tracker.get_pillar_tracker_detail(1, pillar, checkin_date=day, **kwargs)

    def test_exact_missed_day_is_editable_in_current_previous_and_empty_older_weeks(self):
        for selected in (date(2026, 11, 17), date(2026, 11, 9), date(2026, 10, 28)):
            with self.subTest(date=selected):
                result = self.detail(selected, anchor=self.today)
                self.assertEqual(result["pillar"]["active_date"], selected.isoformat())
                self.assertEqual(result["pillar"]["active_label"],
                                 tracker._format_tracker_day_label(selected, self.today))
                self.assertTrue(result["pillar"]["is_editable"])
                self.assertEqual(result["pillar"]["week_start"], tracker.start_of_week(selected).isoformat())
                self.assertTrue(all(concept["value"] is None for concept in result["concepts"]))
                self.assertTrue(all("today" not in concept["helper"].lower()
                                    for concept in result["concepts"]))
                self.assertTrue(any("that day" in concept["helper"] for concept in result["concepts"]))

    def test_explicit_day_does_not_use_last_week_overview_label(self):
        selected = tracker._last_week_anchor(self.today)
        self.assertEqual(self.detail(selected)["pillar"]["active_label"], "Mon 9 Nov")

    def test_legacy_partial_day_keeps_original_questions_and_recorded_answer(self):
        selected = self.today - timedelta(days=10)
        legacy = tracker._LEGACY_RESILIENCE_TRACKER_CONFIG
        first = legacy[0]
        row = SimpleNamespace(concept_key=first.concept_key, value_num=first.options[-1].value,
                              score_date=selected, meta=None)
        result = self.detail(selected, pillar="resilience", entries={selected: {first.concept_key: row}})
        self.assertEqual({concept["concept_key"] for concept in result["concepts"]},
                         {concept.concept_key for concept in legacy})
        answer = next(concept for concept in result["concepts"] if concept["concept_key"] == first.concept_key)
        self.assertEqual(answer["value"], first.options[-1].value)
        self.assertFalse(next(day["complete"] for day in result["days"] if day["date"] == selected.isoformat()))

    def test_past_sleep_question_refers_to_the_night_before_selected_day(self):
        selected = self.today - timedelta(days=7)
        concepts = tracker.PILLAR_TRACKER_CONFIG["recovery"]
        with patch.object(tracker, "tracker_concepts_for_pillar", return_value=concepts):
            result = self.detail(selected, pillar="recovery")
        self.assertTrue(any("the night before" in concept["helper"] for concept in result["concepts"]))
        self.assertTrue(all("last night" not in concept["helper"] for concept in result["concepts"]))

    def test_future_selected_day_is_rejected_before_loading_entries(self):
        with patch.object(tracker, "_load_week_entries") as load:
            with self.assertRaisesRegex(ValueError, "today or a past day"):
                tracker.get_pillar_tracker_detail(1, "reflection", checkin_date=self.today + timedelta(days=1))
        load.assert_not_called()

    def test_catchup_save_writes_selected_date_and_preserves_partial_legacy_metadata(self):
        selected = self.today - timedelta(days=10)
        concepts = tracker._LEGACY_RESILIENCE_TRACKER_CONFIG
        existing = SimpleNamespace(concept_key=concepts[0].concept_key,
                                   score_date=selected, meta={"existing": "preserved"})
        session = MagicMock()
        session.execute.return_value.scalars.return_value.all.return_value = [existing]
        sessions = MagicMock()
        sessions.return_value.__enter__.return_value = session
        entries = [{"concept_key": concept.concept_key, "value": concept.options[-1].value}
                   for concept in concepts]
        with patch.object(tracker, "SessionLocal", sessions), \
             patch.object(tracker, "_record_latest_tracker_focus") as focus, \
             patch.object(tracker, "_sync_pillar_tracker_actuals_to_okrs") as sync, \
             patch.object(tracker, "get_pillar_tracker_detail", return_value={"saved": True}) as detail:
            result = tracker.save_pillar_tracker_day(1, "resilience", score_date=selected, entries=entries)
        self.assertEqual(result, {"saved": True})
        added = [call.args[0] for call in session.add.call_args_list]
        self.assertEqual(len(added), len(concepts) - 1)
        self.assertTrue(all(row.score_date == selected for row in added))
        self.assertEqual(existing.meta["existing"], "preserved")
        self.assertEqual(existing.meta["question_set_version"], 1)
        self.assertEqual(focus.call_args.kwargs["score_date"], selected)
        self.assertEqual(sync.call_args.kwargs["anchor_date"], selected)
        detail.assert_called_once_with(1, "resilience", selected, checkin_date=selected, skip_quote_generation=True)
        session.commit.assert_called_once()
        session.delete.assert_not_called()

    def test_future_save_is_rejected_before_writes(self):
        with patch.object(tracker, "SessionLocal") as sessions:
            with self.assertRaisesRegex(ValueError, "today or a past day"):
                tracker.save_pillar_tracker_day(1, "reflection", score_date=self.today + timedelta(days=1), entries=[])
        sessions.assert_not_called()


if __name__ == "__main__":
    unittest.main()
