"""Member-owned Insight focus survives reloads without triggering coaching."""
import ast
import copy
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
        self.save.assert_called_once_with(1, "purpose", "values_alignment", True)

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
