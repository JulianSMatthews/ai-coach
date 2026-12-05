"""Run production route functions without the monolithic API startup."""
import ast
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any
import unittest
from unittest.mock import Mock, patch
from zoneinfo import ZoneInfo
from fastapi import APIRouter, Body, Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient


class AICostRouteTests(unittest.TestCase):
    def setUp(self):
        self.admin = SimpleNamespace(id=1, club_id=7, global_admin=False)
        self.auth = Mock(side_effect=lambda: self.admin)
        def require_admin():
            return self.auth()
        self.member_access = Mock()
        self.preview = Mock(return_value=False)
        self.summary = Mock(return_value={'currency': 'GBP', 'totals': {'events': 0, 'requests': 0,
                            'cost_est_gbp': 0, 'unpriced_events': 0, 'estimated_events': 0},
                            'by_model': [], 'daily': [], 'warnings': []})
        self.meter = Mock(return_value=True)
        self.enterContext(patch('app.usage.get_ai_usage_summary', self.summary))
        self.enterContext(patch('app.speech_usage.record_browser_speech_usage', self.meter))
        app, admin_router, member_router = FastAPI(), APIRouter(prefix='/admin'), APIRouter()
        names = {'admin_ai_usage_costs', 'api_user_voice_usage'}
        tree = ast.parse((Path(__file__).parents[1] / 'app/api.py').read_text())
        module = ast.Module(body=[n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in names], type_ignores=[])
        namespace = {'__name__': 'app.api', '__package__': 'app', 'admin': admin_router, 'api_v1': member_router,
                     'Request': Request, 'Body': Body, 'Any': Any, 'Depends': Depends, 'User': object,
                     'HTTPException': HTTPException, 'JSONResponse': JSONResponse, 'datetime': datetime,
                     'UK_TZ': ZoneInfo('Europe/London'), '_require_admin': require_admin,
                     '_resolve_admin_time_window': lambda **kw: (datetime(2026, 11, 28), datetime(2026, 12, 6), {}),
                     '_resolve_user_access': self.member_access, '_is_readonly_admin_preview_request': self.preview,
                     '_is_global_admin': lambda u: u.global_admin}
        exec(compile(module, 'app/api.py', 'exec'), namespace)
        app.include_router(admin_router); app.include_router(member_router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def test_costs_require_admin_and_club_scope_is_passed_to_database(self):
        response = self.client.get('/admin/usage/ai-costs?days=7')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers['cache-control'], 'private, no-store')
        self.assertEqual(self.summary.call_args.kwargs['club_id'], 7)
        self.auth.side_effect = HTTPException(status_code=403, detail='No admin access')
        self.assertEqual(self.client.get('/admin/usage/ai-costs').status_code, 403)
        self.assertEqual(self.summary.call_count, 1)

    def test_global_administrators_include_platform_requests_without_a_member(self):
        self.admin.global_admin = True
        self.assertEqual(self.client.get('/admin/usage/ai-costs').status_code, 200)
        self.assertIsNone(self.summary.call_args.kwargs['club_id'])

    def test_voice_metering_requires_member_access_and_rejects_admin_preview(self):
        body = {'request_id': 'speech-turn-123456789', 'feature': 'insight_dictation', 'audio_seconds': 3}
        self.assertEqual(self.client.post('/users/42/voice-usage', json=body).status_code, 200)
        self.meter.assert_called_once_with(42, body)
        self.member_access.side_effect = HTTPException(status_code=403, detail='Wrong member')
        self.assertEqual(self.client.post('/users/43/voice-usage', json=body).status_code, 403)
        self.member_access.side_effect = None
        self.preview.return_value = True
        self.assertEqual(self.client.post('/users/42/voice-usage', json=body).status_code, 403)
        self.assertEqual(self.meter.call_count, 1)
