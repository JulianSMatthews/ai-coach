"""Member-owned Insight focus survives reloads without triggering coaching."""
import ast
import copy
import hashlib
import json
import unittest
from datetime import date
from pathlib import Path
from typing import Any
from unittest.mock import Mock, patch

from fastapi import Body, FastAPI, Header, HTTPException, Request
from fastapi.testclient import TestClient
from sqlalchemy import JSON, create_engine
from sqlalchemy.orm import sessionmaker

from app import coach_insight as insight
from app import pillar_progress as coaching
from app.models import UserPreference


class InsightWorkingOnPersistenceTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        column = UserPreference.__table__.c.meta
        self.enterContext(patch.object(column, "type", column.type.with_variant(JSON(), "sqlite")))
        UserPreference.__table__.create(engine)
        self.sessions = sessionmaker(bind=engine)
        self.enterContext(patch.object(insight, "SessionLocal", self.sessions))
        self.enterContext(patch.object(insight, "tracker_today", return_value=date(2026, 11, 18)))
        self.payload = {
            "week": {"start": "2026-11-16", "through": "2026-11-18"},
            "pillars": [{"pillar_key": "purpose", "label": "Purpose", "score": 0, "concepts": [{
                "concept_key": "values_alignment", "label": "Values", "score": 0,
                "is_historical": False, "scored_days_count": 1, "answered_days_count": 1, "elapsed_days": 3,
                "days": [{"date": "2026-11-18", "value_label": "Not at all", "score": 0}],
            }]}],
        }
        self.enterContext(patch.object(insight, "get_pillar_progress", side_effect=lambda *_args, **_kwargs: copy.deepcopy(self.payload)))
        self.ai = self.enterContext(patch.object(coaching, "run_llm_prompt", side_effect=AssertionError("Saving must never generate AI advice")))

    def cache_step(self, *, user=1, action="Choose a small action that reflects one of your values today.", generated_at="2026-11-18T10:00:00.123456Z"):
        pillar = self.payload["pillars"][0]
        concept = pillar["concepts"][0]
        context = {"week": copy.deepcopy(self.payload["week"]), "pillar_key": pillar["pillar_key"],
                   "pillar_label": pillar["label"], "concept": {
                       key: copy.deepcopy(value) for key, value in concept.items()
                       if key not in {"contribution_points", "weight_percent"}}}
        result = {"pillar_key": pillar["pillar_key"], "concept_key": concept["concept_key"],
                  "concept_label": concept["label"], "week_start": context["week"]["start"],
                  "through": context["week"]["through"], "generated_at": generated_at,
                  "source": "ai", "cached": False, "action": action}
        wrapper = {"prompt_version": coaching._PROMPT_VERSION, "signature": hashlib.sha256(
            json.dumps({"version": coaching._PROMPT_VERSION, "context": context}, sort_keys=True).encode()).hexdigest(),
            "concept_snapshot": context, "result": result}
        insight._set_json_pref(user, coaching._cache_key(pillar["pillar_key"], concept["concept_key"]), wrapper)
        return result

    def saved_rows(self, user=1):
        return insight._read_working_on_preferences(user)

    def test_exact_generated_step_and_concept_snapshot_survive_checkins_cache_week_and_retirement(self):
        step = self.cache_step()
        saved = insight.set_concept_working_on(1, "purpose", "values_alignment", True, step["generated_at"])["working_on_concepts"][0]
        self.assertEqual(saved["saved_guidance"], step)
        self.assertEqual(saved["score"], 0)
        self.assertEqual(saved["source_week_start"], "2026-11-16")
        self.assertEqual(saved["source_through"], "2026-11-18")
        self.assertTrue(saved["saved_at"])
        concept = self.payload["pillars"][0]["concepts"][0]
        concept.update({"score": 100, "label": "New question label", "is_historical": True})
        self.cache_step(action="A different step generated later.", generated_at="2026-11-18T11:00:00Z")
        self.assertEqual(insight.get_coach_insight(1)["working_on_concepts"], [saved])
        self.payload["week"] = {"start": "2026-11-23", "through": "2026-11-25"}
        self.payload["pillars"] = []
        with patch.object(insight, "tracker_today", return_value=date(2026, 11, 25)):
            rolled = insight.get_coach_insight(1)
            self.assertEqual(rolled["working_on_concepts"], [saved])
            self.assertEqual(rolled["review"]["reviewed_count"], 0)
            self.assertEqual(rolled["review"]["working_on_count"], 1)
            self.assertEqual(insight.set_concept_working_on(1, "purpose", "values_alignment", True)["working_on_concepts"], [saved])
            self.assertEqual(insight.set_concept_working_on(1, "purpose", "values_alignment", False)["working_on_concepts"], [])
        self.ai.assert_not_called()

    def test_save_uses_generation_time_facts_if_checkin_changes_before_bookmark(self):
        step = self.cache_step()
        self.payload["pillars"][0]["concepts"][0].update({"label": "Edited values", "score": 100, "scored_days_count": 2})
        saved = insight.set_concept_working_on(1, "purpose", "values_alignment", True, step["generated_at"])["working_on_concepts"][0]
        self.assertEqual((saved["label"], saved["score"], saved["scored_days_count"]), ("Values", 0, 1))
        self.assertEqual(saved["saved_guidance"], step)

    def test_old_client_without_reference_does_not_attach_stale_cached_advice(self):
        self.cache_step()
        self.payload["pillars"][0]["concepts"][0].update({"label": "Edited values", "score": 100})
        saved = insight.set_concept_working_on(1, "purpose", "values_alignment", True)["working_on_concepts"][0]
        self.assertEqual((saved["label"], saved["score"]), ("Edited values", 100))
        self.assertIsNone(saved["saved_guidance"])

    def test_saved_step_is_member_scoped_and_reads_are_read_only(self):
        step = self.cache_step(user=1)
        insight.set_concept_working_on(1, "purpose", "values_alignment", True, step["generated_at"])
        with patch.object(insight, "_set_json_pref", side_effect=AssertionError("Reading must not write preferences")), \
                patch.object(insight, "_write_working_on_preference", side_effect=AssertionError("Reading must not save")):
            self.assertEqual(insight.get_coach_insight(1)["working_on_concepts"][0]["saved_guidance"], step)
            self.assertEqual(insight.get_coach_insight(2)["working_on_concepts"], [])
        with self.assertRaisesRegex(ValueError, "small step has changed"):
            insight.set_concept_working_on(2, "purpose", "values_alignment", True, step["generated_at"])
        self.assertEqual(self.saved_rows(2), [])
        self.ai.assert_not_called()

    def test_repeated_save_is_idempotent_until_explicit_remove_and_resave(self):
        first = self.cache_step()
        original = insight.set_concept_working_on(1, "purpose", "values_alignment", True, first["generated_at"])["working_on_concepts"][0]
        second = self.cache_step(action="Try another small action today.", generated_at="2026-11-18T12:00:00Z")
        repeated = insight.set_concept_working_on(1, "purpose", "values_alignment", True, second["generated_at"])
        self.assertEqual(repeated["working_on_concepts"], [original])
        insight.set_concept_working_on(1, "purpose", "values_alignment", False)
        self.assertEqual(insight.get_coach_insight(1)["working_on_concepts"], [])
        updated = insight.set_concept_working_on(1, "purpose", "values_alignment", True, second["generated_at"])["working_on_concepts"][0]
        self.assertEqual(updated["saved_guidance"], second)

    def test_missing_stale_empty_or_non_ai_cached_step_cannot_be_bookmarked_by_reference(self):
        for change in ("missing", "stale", "empty", "non_ai", "extra_fields", "wrong_concept", "wrong_signature"):
            with self.subTest(change=change):
                step = self.cache_step()
                key = coaching._cache_key("purpose", "values_alignment")
                wrapper = insight._get_json_pref(1, key)
                reference = step["generated_at"]
                if change == "missing":
                    wrapper = {}
                elif change == "stale":
                    reference = "2026-11-18T09:00:00Z"
                elif change == "empty":
                    wrapper["result"]["action"] = " "
                elif change == "non_ai":
                    wrapper["result"]["source"] = "fallback"
                elif change == "extra_fields":
                    wrapper["result"]["reflection"] = "Unused text"
                elif change == "wrong_concept":
                    wrapper["result"]["concept_key"] = "other_question"
                else:
                    wrapper["signature"] = "wrong"
                insight._set_json_pref(1, key, wrapper)
                with self.assertRaisesRegex(ValueError, "small step has changed"):
                    insight.set_concept_working_on(1, "purpose", "values_alignment", True, reference)
                self.assertEqual(self.saved_rows(), [])
        self.ai.assert_not_called()

    def test_old_cache_without_snapshot_can_only_save_when_current_evidence_matches(self):
        step = self.cache_step()
        key = coaching._cache_key("purpose", "values_alignment")
        wrapper = insight._get_json_pref(1, key)
        del wrapper["concept_snapshot"]
        insight._set_json_pref(1, key, wrapper)
        self.payload["pillars"][0]["concepts"][0]["score"] = 100
        with self.assertRaisesRegex(ValueError, "small step has changed"):
            insight.set_concept_working_on(1, "purpose", "values_alignment", True, step["generated_at"])
        self.payload["pillars"][0]["concepts"][0]["score"] = 0
        saved = insight.set_concept_working_on(1, "purpose", "values_alignment", True, step["generated_at"])
        self.assertEqual(saved["working_on_concepts"][0]["saved_guidance"], step)

    def test_legacy_flag_and_old_client_concept_only_snapshot_can_be_upgraded_without_ai(self):
        insight._write_working_on_preference(1, "purpose", "values_alignment", True)
        step = self.cache_step()
        with patch.object(insight, "_write_working_on_preference", side_effect=AssertionError("No migration on read")):
            legacy = insight.get_coach_insight(1)["working_on_concepts"][0]
        self.assertEqual(legacy["saved_guidance"], step)
        self.assertNotIn("snapshot", self.saved_rows()[0])
        upgraded = insight.set_concept_working_on(1, "purpose", "values_alignment", True, step["generated_at"])
        self.assertEqual(upgraded["working_on_concepts"][0]["saved_guidance"], step)
        self.assertEqual(self.saved_rows()[0]["snapshot_version"], insight._SNAPSHOT_VERSION)
        insight.set_concept_working_on(1, "purpose", "values_alignment", False)
        insight._set_json_pref(1, coaching._cache_key("purpose", "values_alignment"), {})
        concept_only = insight.set_concept_working_on(1, "purpose", "values_alignment", True)["working_on_concepts"][0]
        self.assertIsNone(concept_only["saved_guidance"])
        self.assertEqual(insight.set_concept_working_on(1, "purpose", "values_alignment", True)["working_on_concepts"], [concept_only])
        step = self.cache_step()
        upgraded = insight.set_concept_working_on(1, "purpose", "values_alignment", True, step["generated_at"])
        self.assertEqual(upgraded["working_on_concepts"][0]["saved_guidance"], step)
        self.ai.assert_not_called()

    def test_evidence_signature_changes_with_question_targets_and_answers_but_not_other_concept_weights(self):
        concept = self.payload["pillars"][0]["concepts"][0]
        signature = insight.get_coach_insight(1)["available_concepts"][0]["evidence_signature"]
        self.assertEqual(len(signature), 64)
        concept.update({"contribution_points": 50, "weight_percent": 25})
        self.assertEqual(insight.get_coach_insight(1)["available_concepts"][0]["evidence_signature"], signature)
        for key, value in (("helper", "Edited question wording?"), ("target_value", 3),
                           ("scoring_target", {"success_value": 1}), ("score", 20)):
            concept[key] = value
            updated = insight.get_coach_insight(1)["available_concepts"][0]["evidence_signature"]
            self.assertNotEqual(updated, signature)
            signature = updated
        concept["days"][0]["value_label"] = "A little"
        self.assertNotEqual(insight.get_coach_insight(1)["available_concepts"][0]["evidence_signature"], signature)

    def test_saved_focus_is_per_member_persistent_and_reversible(self):
        first = insight.set_concept_working_on(1, "purpose", "values_alignment", True)
        self.assertEqual(first["available_concepts"], [])
        self.assertEqual(first["working_on_concepts"][0]["concept_key"], "values_alignment")
        # The flag is read from durable preferences on a fresh request, not a
        # module-level list or client state; another member is unaffected.
        self.assertEqual(insight.get_coach_insight(1), first)
        other = insight.get_coach_insight(2)
        self.assertEqual(other["working_on_concepts"], [])
        self.assertEqual(other["available_concepts"][0]["concept_key"], "values_alignment")
        with self.sessions() as session:
            row = session.query(UserPreference).filter_by(user_id=1, key=insight._working_on_pref_key("purpose", "values_alignment")).one()
            self.assertIn('"concept_key": "values_alignment"', row.value)
        undone = insight.set_concept_working_on(1, "purpose", "values_alignment", False)
        self.assertEqual(undone["working_on_concepts"], [])
        self.assertEqual(undone["available_concepts"][0]["score"], 0)

    def test_concurrent_snapshots_of_different_concept_toggles_do_not_overwrite_each_other(self):
        # Each write addresses one unique row. Even clients that started with
        # the same empty snapshot cannot replace another concept's saved flag.
        insight._write_working_on_preference(1, "purpose", "values_alignment", True)
        insight._write_working_on_preference(1, "reflection", "emotional_awareness", True)
        self.assertEqual(insight._working_on_concept_keys(1), {"purpose:values_alignment", "reflection:emotional_awareness"})
        insight._write_working_on_preference(1, "purpose", "values_alignment", False)
        self.assertEqual(insight._working_on_concept_keys(1), {"reflection:emotional_awareness"})
        insight._write_working_on_preference(1, "reflection", "emotional_awareness", True)
        with self.sessions() as session:
            self.assertEqual(session.query(UserPreference).filter_by(user_id=1).count(), 2)


class InsightWorkingOnRouteTests(unittest.TestCase):
    def setUp(self):
        api = FastAPI()
        self.access = Mock()
        self.preview = Mock(return_value=False)
        self.save = Mock(return_value={"user_id": 1, "working_on_concepts": []})
        namespace = {
            "api_v1": api, "Request": Request, "Body": Body, "Header": Header, "Any": Any,
            "HTTPException": HTTPException, "_resolve_user_access": self.access,
            "_is_readonly_admin_preview_request": self.preview,
            "set_concept_working_on": self.save,
        }
        tree = ast.parse((Path(__file__).parents[1] / "app" / "api.py").read_text())
        route = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef)
                                and node.name == "api_user_coach_insight_working_on"], type_ignores=[])
        exec(compile(route, "app/api.py", "exec"), namespace)
        self.client = self.enterContext(TestClient(api))

    def test_member_update_forwards_only_the_concept_and_boolean_state(self):
        response = self.client.post("/users/1/coach-insight/working-on", json={
            "pillar_key": "purpose", "concept_key": "values_alignment", "working_on": True,
        })
        self.assertEqual(response.status_code, 200)
        self.access.assert_called_once()
        self.save.assert_called_once_with(1, "purpose", "values_alignment", True, None)

    def test_member_update_can_reference_a_generated_step_without_accepting_client_action(self):
        response = self.client.post("/users/1/coach-insight/working-on", json={
            "pillar_key": "purpose", "concept_key": "values_alignment", "working_on": True,
            "guidance_generated_at": "2026-11-18T10:00:00.123Z", "action": "Untrusted client advice",
        })
        self.assertEqual(response.status_code, 200)
        self.save.assert_called_once_with(1, "purpose", "values_alignment", True, "2026-11-18T10:00:00.123Z")

    def test_access_failure_does_not_save_another_members_focus(self):
        self.access.side_effect = HTTPException(status_code=403, detail="Forbidden")
        response = self.client.post("/users/2/coach-insight/working-on", json={"working_on": True})
        self.assertEqual(response.status_code, 403)
        self.save.assert_not_called()

    def test_read_only_preview_cannot_change_focus(self):
        self.preview.return_value = True
        response = self.client.post("/users/1/coach-insight/working-on", json={"working_on": True})
        self.assertEqual(response.status_code, 403)
        self.save.assert_not_called()

    def test_invalid_concept_or_state_is_a_client_error(self):
        self.save.side_effect = ValueError("Choose a current concept.")
        response = self.client.post("/users/1/coach-insight/working-on", json={"working_on": "true"})
        self.assertEqual(response.status_code, 400)


if __name__ == "__main__":
    unittest.main()
