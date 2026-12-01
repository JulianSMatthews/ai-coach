"""Recorded binary Reflection answers keep their meaning across question changes."""
import unittest
from dataclasses import replace
from datetime import date, timedelta
from types import SimpleNamespace
from unittest.mock import patch

from app import coach_insight as insight
from app import pillar_progress as progress
from app import pillar_tracker as tracker


class ReflectionRecordedAnswerTests(unittest.TestCase):
    def setUp(self):
        self.today = date(2026, 12, 1)
        self.monday = self.today - timedelta(days=1)
        self.rows = {}
        self.target_overrides = {}
        for module in (tracker, insight):
            self.enterContext(patch.object(module, "tracker_today", return_value=self.today))
        self.enterContext(patch.object(tracker, "ensure_pillar_tracker_schema"))
        self.enterContext(patch.object(progress, "active_pillar_keys", return_value=["reflection"]))
        self.enterContext(patch.object(tracker, "tracker_concepts_for_pillar", return_value=tracker.PILLAR_TRACKER_CONFIG["reflection"]))
        self.enterContext(patch.object(tracker, "_load_week_entries", side_effect=lambda *_args: self.rows))
        self.enterContext(patch.object(tracker, "_resolve_pillar_targets_for_user", side_effect=self.targets))
        self.enterContext(patch.object(insight, "_read_working_on_preferences", return_value=[]))
        self.ai = self.enterContext(patch.object(progress, "run_llm_prompt", side_effect=AssertionError("Scoring must not generate AI")))

    def targets(self, _user, pillar, concepts):
        return {item.concept_key: replace(tracker._default_resolved_target(pillar, item), **self.target_overrides) for item in concepts}

    def answer(self, value, label, *, version=2):
        result = {
            key: SimpleNamespace(value_num=value, value_label=label, score=100 if value else 0,
                                 target_met=bool(value), meta={"question_set_version": version})
            for key in ("emotional_awareness", "mindfulness_presence")
        }
        result["pattern_recognition"] = SimpleNamespace(value_num=1, value_label="Yes", score=100,
                                                         target_met=True, meta={"question_set_version": version})
        if version == 1:
            result["self_awareness"] = SimpleNamespace(value_num=1, value_label="Yes", score=100,
                                                        target_met=True, meta={"question_set_version": 1})
        return result

    def concepts(self):
        return {item["concept_key"]: item for item in progress.get_pillar_progress(1)["pillars"][0]["concepts"]}

    def test_only_monday_yes_is_on_track_and_not_an_insight_for_both_question_versions(self):
        for version in (1, 2):
            with self.subTest(version=version):
                self.rows = {self.monday: self.answer(1, "Yes", version=version)}
                concepts = self.concepts()
                for key in ("emotional_awareness", "mindfulness_presence"):
                    self.assertEqual(concepts[key]["score"], 100)
                    self.assertEqual(concepts[key]["status"], "green")
                    self.assertEqual(concepts[key]["days"][0]["value_label"], "Yes")
                    self.assertEqual(concepts[key]["scored_days_count"], 1)
                    self.assertIsNone(concepts[key]["days"][1]["score"])
                self.assertEqual(insight.get_coach_insight(1)["available_concepts"], [])
        self.ai.assert_not_called()

    def test_recorded_no_remains_zero_and_keeps_its_original_label(self):
        self.rows = {self.monday: self.answer(0, "No")}
        concepts = self.concepts()
        for key in ("emotional_awareness", "mindfulness_presence"):
            self.assertEqual(concepts[key]["score"], 0)
            self.assertEqual(concepts[key]["days"][0]["value_label"], "No")
        self.assertEqual({item["concept_key"] for item in insight.get_coach_insight(1)["available_concepts"]},
                         {"emotional_awareness", "mindfulness_presence"})

    def test_actual_current_a_little_is_not_promoted_to_yes(self):
        self.rows = {self.monday: self.answer(1, "A little")}
        concepts = self.concepts()
        for key in ("emotional_awareness", "mindfulness_presence"):
            self.assertEqual(concepts[key]["score"], 33)
            self.assertEqual(concepts[key]["days"][0]["value_label"], "A little")

    def test_actual_current_subjective_scale_is_preserved(self):
        for value, label, score in ((0, "Not at all", 0), (2, "Mostly", 67), (3, "Completely", 100)):
            with self.subTest(label=label):
                self.rows = {self.monday: self.answer(value, label)}
                for key in ("emotional_awareness", "mindfulness_presence"):
                    self.assertEqual(self.concepts()[key]["score"], score)
                    self.assertEqual(self.concepts()[key]["days"][0]["value_label"], label)

    def test_mixed_binary_and_current_answers_are_scored_using_their_recorded_meanings(self):
        self.rows = {self.monday: self.answer(1, "Yes"), self.today: self.answer(1, "A little")}
        for key in ("emotional_awareness", "mindfulness_presence"):
            concept = self.concepts()[key]
            self.assertEqual([day["score"] for day in concept["days"]], [100, 33])
            self.assertEqual([day["value_label"] for day in concept["days"]], ["Yes", "A little"])
            self.assertEqual(concept["score"], 66)

    def test_mismatched_binary_label_and_value_are_not_promoted(self):
        self.rows = {self.monday: self.answer(0, "Yes")}
        for key in ("emotional_awareness", "mindfulness_presence"):
            self.assertEqual(self.concepts()[key]["score"], 0)

    def test_unlabelled_one_is_not_guessed_to_be_an_old_yes(self):
        self.rows = {self.monday: self.answer(1, None)}
        for key in ("emotional_awareness", "mindfulness_presence"):
            self.assertEqual(self.concepts()[key]["score"], 33)
            self.assertEqual(self.concepts()[key]["days"][0]["value_label"], "A little")

    def test_yes_already_stored_at_the_scale_ceiling_keeps_its_label_and_score(self):
        self.rows = {self.monday: self.answer(3, "Yes")}
        for key in ("emotional_awareness", "mindfulness_presence"):
            self.assertEqual(self.concepts()[key]["score"], 100)
            self.assertEqual(self.concepts()[key]["days"][0]["value_label"], "Yes")

    def test_yes_does_not_become_fractional_weekly_pace_for_a_likert_concept(self):
        self.rows = {self.monday: self.answer(1, "Yes")}
        self.target_overrides = {"source": "okr", "target_value": 4, "target_period": "week", "target_unit": "days/week"}
        for key in ("emotional_awareness", "mindfulness_presence"):
            concept = self.concepts()[key]
            self.assertEqual(concept["score"], 100)
            self.assertIsNone(concept["days"][1]["score"])
        self.assertEqual(insight.get_coach_insight(1)["available_concepts"], [])

    def test_binary_yes_counts_as_one_recorded_unit_for_existing_weekly_actuals(self):
        self.rows = {self.monday: self.answer(1, "Yes")}
        definitions = tracker.PILLAR_TRACKER_CONFIG["reflection"]
        self.target_overrides = {"source": "okr", "target_value": 7, "target_period": "week", "target_unit": "days/week"}
        targets = self.targets(1, "reflection", definitions)
        week_days = tracker._week_days(self.monday)
        evaluations = tracker._build_concept_week_evaluations(self.rows, definitions, targets, week_days)
        for key in ("emotional_awareness", "mindfulness_presence"):
            actual = tracker._concept_okr_actual_achieved(evaluations[key], targets[key], self.today, week_days)
            self.assertEqual(actual["actual_value"], 1)
            self.assertEqual(actual["logged_days"], 1)
            self.assertTrue(actual["on_track"])
            self.assertEqual(evaluations[key][self.monday]["score"], 100)

    def test_detail_uses_the_same_value_label_and_score_without_rewriting_answers(self):
        self.rows = {self.monday: self.answer(1, "Yes")}
        with patch.object(tracker, "_resolve_tracker_detail_context", return_value=(self.monday, [self.monday, self.today])), \
             patch.object(tracker, "_editable_tracker_dates_for_pillar", return_value=[self.monday, self.today]), \
             patch.object(tracker, "_latest_assessment_scores_for_user", return_value={}), \
             patch.object(tracker, "_daily_pillar_quote", return_value="Test quote"), \
             patch.object(tracker, "_daily_pillar_quote_is_generated", return_value=True):
            detail = tracker.get_pillar_tracker_detail(1, "reflection", anchor=self.monday)
        concepts = {item["concept_key"]: item for item in detail["concepts"]}
        for key in ("emotional_awareness", "mindfulness_presence"):
            self.assertEqual(concepts[key]["value"], 3)
            self.assertEqual(concepts[key]["value_label"], "Yes")
            self.assertEqual(concepts[key]["score"], 100)
            self.assertTrue(concepts[key]["target_met"])
            self.assertEqual(concepts[key]["daily_status"], "success")
            self.assertEqual([item["value"] for item in concepts[key]["options"]], [0, 1, 2, 3])
            self.assertEqual(self.rows[self.monday][key].value_num, 1)
            self.assertEqual(self.rows[self.monday][key].value_label, "Yes")
        self.ai.assert_not_called()

    def test_previous_week_and_future_entries_cannot_reduce_monday_yes(self):
        self.rows = {
            self.monday - timedelta(days=1): self.answer(0, "No"),
            self.monday: self.answer(1, "Yes"),
            self.today + timedelta(days=1): self.answer(0, "No"),
        }
        for key in ("emotional_awareness", "mindfulness_presence"):
            self.assertEqual(self.concepts()[key]["score"], 100)
            self.assertEqual(self.concepts()[key]["scored_days_count"], 1)


if __name__ == "__main__":
    unittest.main()
