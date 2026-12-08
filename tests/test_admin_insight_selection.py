"""Insight diagnostics are source-backed, read-only and restricted to the admin's club."""
import ast
import copy
import unittest
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

from fastapi import Depends, FastAPI, Header, HTTPException, status
from fastapi.testclient import TestClient
from sqlalchemy import select

from app import coach_insight as insight
from app.models import ADMIN_ROLE_CLUB, ADMIN_ROLE_GLOBAL, User


class InsightSelectionReportTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(insight, "tracker_today", return_value=date(2026, 11, 18)))
        concepts = [{
            "concept_key": f"concept_{index}", "label": f"Concept {index}", "score": index * 10,
            "answered_days_count": 1, "scored_days_count": 1, "elapsed_days": 3,
            "days": [{"date": "2026-11-18", "value_label": "Recorded", "score": index * 10}],
        } for index in range(9)]
        concepts += [
            {"concept_key": "earlier", "label": "Earlier Question", "score": 5, "is_historical": True,
             "answered_days_count": 1, "scored_days_count": 1, "elapsed_days": 3,
             "days": [{"date": "2026-11-16", "value_label": "Not at all", "score": 5}]},
            {"concept_key": "missing", "label": "Missing", "score": None, "elapsed_days": 3, "days": []},
            {"concept_key": "neutral", "label": "Neutral", "score": None, "elapsed_days": 3,
             "not_applicable_days_count": 1, "days": [{"date": "2026-11-18", "not_applicable": True}]},
        ]
        payload = {"week": {"start": "2026-11-16", "through": "2026-11-18"},
                   "pillars": [{"pillar_key": "purpose", "label": "Purpose", "score": 40, "concepts": list(reversed(concepts))}]}
        self.enterContext(patch.object(insight, "get_pillar_progress", side_effect=lambda *_args, **_kwargs: copy.deepcopy(payload)))
        self.enterContext(patch.object(insight, "_read_working_on_preferences", return_value=[
            {"pillar_key": "purpose", "concept_key": "concept_0", "working_on": True},
        ]))
        self.read_pref = self.enterContext(patch.object(insight, "_get_json_pref", return_value=None))
        for name in ("_set_json_pref", "_write_working_on_preference", "cache_coach_insight", "_load_library_rows"):
            self.enterContext(patch.object(insight, name, side_effect=AssertionError("Report must not generate or write")))
        self.enterContext(patch("app.pillar_progress.run_llm_prompt", side_effect=AssertionError("Report must not generate AI")))

    def test_report_explains_the_exact_full_pool_and_same_selected_three_without_side_effects(self):
        report = insight.get_insight_selection_report(1)
        actual = insight.get_coach_insight(1)
        self.assertEqual(report["selected_concepts"], actual["available_concepts"])
        self.assertEqual([item["score"] for item in report["selected_concepts"]], [5, 10, 20])
        self.assertEqual(report["review"]["focus_count"], 3)
        self.assertEqual(report["review"]["off_track_count"], 9)
        self.assertIn("three lowest", report["selection_rule"])
        rows = {item["concept_key"]: item for item in report["candidates"]}
        self.assertEqual(len(rows), 12)
        self.assertEqual(rows["concept_0"]["selection_reason"], "Working on")
        self.assertEqual(rows["concept_0"]["score_rank"], 1)
        self.assertIsNone(rows["concept_0"]["suggestion_rank"])
        self.assertEqual(rows["earlier"]["selection_reason"], "Selected")
        self.assertTrue(rows["earlier"]["is_historical"])
        self.assertEqual(rows["earlier"]["evidence_end_date"], "2026-11-16")
        self.assertEqual(rows["earlier"]["scored_days_count"], 1)
        self.assertEqual(rows["concept_3"]["selection_reason"], "Outside lowest three")
        self.assertEqual(rows["concept_8"]["selection_reason"], "On track")
        self.assertEqual(rows["missing"]["selection_reason"], "Not scored")
        self.assertEqual(rows["neutral"]["selection_reason"], "Not applicable")
        self.assertEqual(report["cache"]["status"], "missing")
        self.assertIn("training", [item["pillar_key"] for item in report["not_selected_pillars"]])

    def test_report_identifies_current_and_stale_saved_selections_without_replacing_them(self):
        candidates, progress = insight._review_concepts(1)
        context_hash, plan_date = insight._review_cache_signature(candidates, progress)
        cached = {"review_version": insight._INSIGHT_REVIEW_VERSION, "context_hash": context_hash,
                  "plan_date": plan_date, "result": insight._build_insight_result(1, candidates)}
        self.read_pref.return_value = cached
        self.assertEqual(insight.get_insight_selection_report(1)["cache"]["status"], "current")
        cached["result"]["available_concepts"].pop()
        self.assertEqual(insight.get_insight_selection_report(1)["cache"]["status"], "stale")
        self.assertEqual(len(cached["result"]["available_concepts"]), 2)

    def test_report_explains_achieved_low_scores_and_preserves_recorded_answer_evidence(self):
        day = {"date": "2026-11-16", "label": "Mon", "value_label": "Mostly", "recorded_value_label": "Yes",
               "recorded_value": 2, "score": 67, "target_met": True, "target_reached": True,
               "daily_status": "success", "daily_positive": True, "question_set_version": "1"}
        payload = {"week": {"start": "2026-11-16", "through": "2026-11-18"}, "pillars": [{
            "pillar_key": "reflection", "label": "Reflection", "score": 67,
            "concepts": [{"concept_key": "mindfulness_presence", "label": "Presence", "score": 67,
                          "checkin_on_track": True, "scored_days_count": 1, "answered_days_count": 1,
                          "elapsed_days": 3, "days": [day, {"date": "2026-11-17", "value_label": None, "score": None}]}],
        }]}
        with patch.object(insight, "get_pillar_progress", return_value=payload):
            report = insight.get_insight_selection_report(1)
        self.assertEqual(report["selected_concepts"], [])
        row = report["candidates"][0]
        self.assertEqual(row["score"], 67)
        self.assertTrue(row["checkin_on_track"])
        self.assertEqual(row["on_track_basis"], "check_ins")
        self.assertEqual(row["selection_reason"], "Recorded check-ins on track")
        self.assertFalse(row["eligible_for_suggestion"])
        self.assertIsNone(row["suggestion_rank"])
        self.assertEqual(row["days"][0]["recorded_value_label"], "Yes")
        self.assertEqual(row["days"][0]["value_label"], "Mostly")
        self.assertEqual(row["days"][0]["recorded_value"], 2)
        self.assertEqual(row["days"][0]["question_set_version"], "1")
        self.assertIsNone(row["days"][1]["score"])


class AdminInsightSelectionRouteTests(unittest.TestCase):
    def setUp(self):
        api = FastAPI()
        self.admin_user = SimpleNamespace(id=99, club_id=7, admin_role=ADMIN_ROLE_CLUB)
        self.target = SimpleNamespace(id=1, club_id=7)
        self.session = MagicMock()
        self.session.execute.return_value.scalar_one_or_none.side_effect = lambda: self.admin_user
        self.session.get.side_effect = lambda *_args: self.target
        sessions = MagicMock()
        sessions.return_value.__enter__.return_value = self.session
        self.report = Mock(return_value={"user_id": 1, "candidates": []})
        namespace = {
            "admin": api, "User": User, "Depends": Depends, "Header": Header,
            "HTTPException": HTTPException, "status": status, "SessionLocal": sessions,
            "select": select,
            "os": SimpleNamespace(getenv=lambda key: "test-admin-token" if key == "ADMIN_API_TOKEN" else None),
            "_user_admin_role": lambda user: user.admin_role,
            "ADMIN_ROLE_CLUB": ADMIN_ROLE_CLUB, "ADMIN_ROLE_GLOBAL": ADMIN_ROLE_GLOBAL,
            "get_insight_selection_report": self.report,
        }
        tree = ast.parse((Path(__file__).parents[1] / "app" / "api.py").read_text())
        nodes = [node for node in tree.body if isinstance(node, ast.FunctionDef)
                 and node.name in {"_require_admin", "_ensure_club_scope", "admin_user_insight_selection"}]
        exec(compile(ast.Module(body=nodes, type_ignores=[]), "app/api.py", "exec"), namespace)
        self.client = self.enterContext(TestClient(api))
        self.headers = {"X-Admin-Token": "test-admin-token", "X-Admin-User-Id": "99"}

    def test_club_admin_can_read_report_without_committing_or_generating(self):
        response = self.client.get("/users/1/insight-selection", headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.report.assert_called_once_with(1)
        self.session.commit.assert_not_called()

    def test_missing_or_invalid_admin_token_does_not_read_selection(self):
        for headers in ({}, {**self.headers, "X-Admin-Token": "wrong"}):
            self.assertEqual(self.client.get("/users/1/insight-selection", headers=headers).status_code, 401)
        self.report.assert_not_called()

    def test_member_without_admin_privileges_gets_403(self):
        self.admin_user.admin_role = "member"
        self.assertEqual(self.client.get("/users/1/insight-selection", headers=self.headers).status_code, 403)
        self.report.assert_not_called()

    def test_cross_club_report_is_rejected_before_selection_is_read(self):
        self.target.club_id = 8
        self.assertEqual(self.client.get("/users/1/insight-selection", headers=self.headers).status_code, 403)
        self.report.assert_not_called()

    def test_missing_target_user_is_404(self):
        self.target = None
        self.assertEqual(self.client.get("/users/1/insight-selection", headers=self.headers).status_code, 404)
        self.report.assert_not_called()


if __name__ == "__main__":
    unittest.main()
