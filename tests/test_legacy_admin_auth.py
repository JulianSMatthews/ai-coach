"""Exercise the real legacy router guard without API startup or database writes."""
import ast
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import APIRouter, Depends, FastAPI, Form, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.testclient import TestClient


class LegacyAdminAuthTests(unittest.TestCase):
    def setUp(self):
        tree = ast.parse((Path(__file__).parents[1] / "app/admin_routes.py").read_text())
        names = {"_require_legacy_admin", "list_education_programmes", "release_education_programme"}
        nodes = [node for node in tree.body if
                 isinstance(node, ast.ImportFrom) and node.module == "__future__" or
                 isinstance(node, ast.FunctionDef) and node.name in names or
                 isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "admin" for target in node.targets)]
        self.schema = Mock(side_effect=AssertionError("Denied requests must not reach a handler"))
        namespace = {"__name__": "app.admin_routes", "__package__": "app",
                     "APIRouter": APIRouter, "Depends": Depends, "HTTPException": HTTPException,
                     "Request": Request, "User": object, "Form": Form,
                     "HTMLResponse": HTMLResponse, "RedirectResponse": RedirectResponse,
                     "ensure_education_plan_schema": self.schema}
        exec(compile(ast.Module(body=nodes, type_ignores=[]), "app/admin_routes.py", "exec"), namespace)
        self.require = Mock(side_effect=self.auth)
        self.modules = self.enterContext(patch.dict(sys.modules, {"app.api": types.SimpleNamespace(
            _require_admin=self.require, _is_global_admin=lambda user: user.role == "global_admin")}))
        app = FastAPI()
        app.include_router(namespace["admin"])
        self.handler = Mock(return_value={"ok": True})
        # Prove the same router dependency protects newly added legacy routes.
        def probe():
            return self.handler()
        namespace["admin"].add_api_route("/probe", probe, methods=["GET", "POST"])
        app = FastAPI()
        app.include_router(namespace["admin"])
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    @staticmethod
    def auth(*, x_admin_token, x_admin_user_id):
        if x_admin_token != "server-only-test-token":
            raise HTTPException(401, "Invalid admin token")
        if x_admin_user_id == "global":
            return types.SimpleNamespace(role="global_admin")
        if x_admin_user_id == "club":
            return types.SimpleNamespace(role="club_admin")
        raise HTTPException(403, "User lacks admin privileges")

    def test_direct_legacy_get_and_post_require_server_admin_headers(self):
        for method, path, data in [("GET", "/admin/education-programmes", None),
                                   ("POST", "/admin/education-programmes/release", {"id": "1"})]:
            for headers in ({}, {"X-Admin-Token": "server-only-test-token"}, {"X-Admin-User-Id": "global"}):
                with self.subTest(method=method, headers=headers):
                    response = self.client.request(method, path, data=data, headers=headers)
                    self.assertEqual(response.status_code, 401, response.text)
        self.schema.assert_not_called()
        self.require.assert_not_called()

    def test_forged_and_member_credentials_are_denied_before_handler(self):
        for headers, expected in [({"X-Admin-Token": "forged", "X-Admin-User-Id": "global"}, 401),
                                  ({"X-Admin-Token": "server-only-test-token", "X-Admin-User-Id": "member"}, 403)]:
            self.assertEqual(self.client.get("/admin/education-programmes", headers=headers).status_code, expected)
            self.assertEqual(self.client.post("/admin/education-programmes/release", data={"id": "1"}, headers=headers).status_code, expected)
        self.schema.assert_not_called()

    def test_club_admin_cannot_reach_global_catalogue_read_or_mutation(self):
        headers = {"X-Admin-Token": "server-only-test-token", "X-Admin-User-Id": "club"}
        for method, path, data in [("GET", "/admin/education-programmes", None),
                                   ("POST", "/admin/education-programmes/release", {"id": "1"})]:
            result = self.client.request(method, path, headers=headers, data=data)
            self.assertEqual(result.status_code, 403)
            self.assertEqual(result.json()["detail"], "Global admin access required")
        self.schema.assert_not_called()

    def test_global_admin_reaches_routes_through_shared_guard(self):
        headers = {"X-Admin-Token": "server-only-test-token", "X-Admin-User-Id": "global"}
        for method in ("GET", "POST"):
            self.assertEqual(self.client.request(method, "/admin/probe", headers=headers).status_code, 200)
        self.assertEqual(self.handler.call_count, 2)
        self.require.assert_called_with(x_admin_token="server-only-test-token", x_admin_user_id="global")


if __name__ == "__main__":
    unittest.main()
