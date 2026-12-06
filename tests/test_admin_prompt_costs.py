"""Legacy prompt logs and provider request IDs coexist in cost detail queries."""
import ast
import json
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from app.models import LLMPromptLog, UsageEvent
from app.usage import estimate_tokens, resolve_llm_rates


class AdminPromptCostTests(unittest.TestCase):
    def test_tagged_cost_detail_handles_null_legacy_metadata_and_links_provider_token_totals(self):
        now = datetime(2026, 12, 6, 12)
        def prompt(identifier, context_meta):
            return SimpleNamespace(id=identifier, context_meta=context_meta, user_id=42,
                assembled_prompt="Generic prompt", prompt_text="Generic prompt", response_preview="",
                created_at=now, task_label="Assessment", prompt_variant="assessment", touchpoint="assessment",
                model="gpt-5.1")
        legacy, current = prompt(7, None), prompt(8, {"ai_usage_request_id": "chatcmpl-modern"})
        def event(identifier, request_id, unit_type, units):
            return SimpleNamespace(id=identifier, request_id=request_id, unit_type=unit_type, units=units,
                user_id=42, model="gpt-5.1", product="llm", provider="openai", created_at=now,
                cost_estimate=None, currency="GBP", meta={"usage_source": "provider"})
        events = [event(1, "7", "tokens_in", 100),
                  event(2, "chatcmpl-modern", "tokens_in", 1000),
                  event(3, "chatcmpl-modern", "tokens_out", 100)]
        query = MagicMock()
        query.filter.return_value = query
        query.order_by.return_value = query
        query.limit.return_value = query
        # Events, numeric legacy ID lookup, then the UUID metadata lookup.
        query.all.side_effect = [events, [legacy], [current]]
        session = MagicMock()
        session.query.return_value = query
        factory = MagicMock()
        factory.return_value.__enter__.return_value = session
        tree = ast.parse((Path(__file__).parents[1] / "app/api.py").read_text())
        extracted = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef)
                                    and node.name in {"_build_prompt_cost_rows", "_meta_to_dict"}], type_ignores=[])
        namespace = {"__name__": "app.api", "__package__": "app", "datetime": datetime, "json": json,
                     "UsageEvent": UsageEvent, "LLMPromptLog": LLMPromptLog, "SessionLocal": factory,
                     "_extract_prompt_user_id": lambda row: row.user_id,
                     "_coerce_prompt_text": lambda value: str(value or ""),
                     "estimate_tokens": estimate_tokens, "resolve_llm_rates": resolve_llm_rates}
        exec(compile(extracted, "app/api.py", "exec"), namespace)
        settings = {"llm_model_rates": {"gpt-5.1": {"input": 1.0, "cached": 0.1, "output": 8.0}}}
        rows, totals = namespace["_build_prompt_cost_rows"](
            start_utc=datetime(2026, 12, 1), end_utc=datetime(2026, 12, 7), user_id=42,
            tag="assessment", limit_val=50, default_rate_in=1.0, default_rate_out=8.0,
            default_rate_source="model_db", llm_settings=settings,
        )
        self.assertEqual({row["prompt_id"] for row in rows}, {7, 8})
        modern = next(row for row in rows if row["prompt_id"] == 8)
        self.assertEqual(modern["tokens_in"], 1000)
        self.assertEqual(modern["tokens_out"], 100)
        self.assertAlmostEqual(modern["cost_est_gbp"], 0.0018)
        self.assertEqual(totals["tokens_in"], 1100)
        self.assertEqual(totals["tokens_out"], 100)
        self.assertAlmostEqual(totals["cost_est_gbp"], 0.0019)
        self.assertTrue(all(row["pricing_complete"] for row in rows))


if __name__ == "__main__":
    unittest.main()
