"""Provider usage is metered independently of prompt-content logging."""
import io
import ast
import json
import time
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import Mock, patch

from app import ai_usage
from app import prompts
from app import llm
from app import urine_tests


def response(**overrides):
    fields = {
        "id": "chatcmpl-usage-test",
        "content": "PRIVATE RESPONSE TEXT",
        "usage_metadata": {
            "input_tokens": 1000,
            "output_tokens": 250,
            "input_token_details": {"cache_read": 600},
            "output_token_details": {"reasoning": 80},
        },
        "response_metadata": {"model_name": "gpt-5.1-2025-11-13"},
    }
    fields.update(overrides)
    return SimpleNamespace(**fields)


class LLMUsageMeterTests(unittest.TestCase):
    def setUp(self):
        self.log = self.enterContext(patch.object(ai_usage, "log_usage_event"))

    def events(self):
        return [call.kwargs for call in self.log.call_args_list]

    def test_provider_totals_and_cache_reasoning_details_are_not_estimated_or_double_counted(self):
        request = ai_usage.record_llm_response(
            response(), user_id=42, model="gpt-5.1", touchpoint="insight_conversation",
            prompt_text="PRIVATE PROMPT", duration_ms=15,
        )
        incoming, outgoing = self.events()
        self.assertEqual(request, "chatcmpl-usage-test")
        self.assertEqual([incoming["units"], outgoing["units"]], [1000, 250])
        self.assertEqual([incoming["unit_type"], outgoing["unit_type"]], ["tokens_in", "tokens_out"])
        for event in (incoming, outgoing):
            self.assertEqual(event["request_id"], request)
            self.assertEqual(event["user_id"], 42)
            self.assertEqual(event["model"], "gpt-5.1-2025-11-13")
            self.assertEqual(event["meta"]["usage_source"], "provider")
            self.assertEqual(event["meta"]["touchpoint"], "insight_conversation")
            self.assertIsNone(event["cost_estimate"], "The pricing engine resolves or labels unknown cost")
            self.assertNotIn("PRIVATE", json.dumps(event))
        self.assertEqual(incoming["meta"]["cached_input_tokens"], 600)
        self.assertEqual(outgoing["meta"]["reasoning_output_tokens"], 80)
        self.assertEqual(outgoing["units"], 250, "Reasoning tokens are already included in provider output totals")

    def test_legacy_openai_usage_metadata_and_sdk_usage_are_supported(self):
        usage = {"prompt_tokens": 140, "completion_tokens": 70,
                 "prompt_tokens_details": {"cached_tokens": 40},
                 "completion_tokens_details": {"reasoning_tokens": 20}}
        for item in (
            response(usage_metadata=None, response_metadata={"token_usage": usage}),
            response(usage_metadata=None, response_metadata={}, usage=SimpleNamespace(model_dump=lambda: usage)),
        ):
            with self.subTest(item=item):
                self.log.reset_mock()
                ai_usage.record_llm_response(item, model="gpt-5.1", touchpoint="assessment")
                incoming, outgoing = self.events()
                self.assertEqual([incoming["units"], outgoing["units"]], [140, 70])
                self.assertEqual(incoming["meta"]["cached_input_tokens"], 40)
                self.assertEqual(outgoing["meta"]["reasoning_output_tokens"], 20)

    def test_metadata_absence_is_explicitly_estimated_from_full_response_and_no_text_is_persisted(self):
        item = response(id=None, usage_metadata=None, response_metadata={}, content="response " * 80)
        identifier = ai_usage.record_llm_response(item, model="unknown-model", prompt_text="input " * 40,
                                                  response_text="truncated preview")
        incoming, outgoing = self.events()
        self.assertTrue(identifier.startswith("llm-"))
        self.assertEqual(incoming["units"], ai_usage.estimate_tokens("input " * 40))
        self.assertEqual(outgoing["units"], ai_usage.estimate_tokens(item.content))
        self.assertEqual(outgoing["meta"]["usage_source"], "estimate")
        self.assertNotIn(item.content, json.dumps(outgoing))

    def test_provider_zero_counts_are_preserved_and_invalid_details_are_bounded(self):
        ai_usage.record_llm_response(response(usage_metadata={
            "input_tokens": 0, "output_tokens": 0,
            "input_token_details": {"cache_read": 100},
            "output_token_details": {"reasoning": 100},
        }), prompt_text="This must not replace provider zero counts")
        incoming, outgoing = self.events()
        self.assertEqual([incoming["units"], outgoing["units"]], [0, 0])
        self.assertEqual(incoming["meta"]["usage_source"], "provider")
        self.assertEqual(incoming["meta"]["cached_input_tokens"], 0)
        self.assertEqual(outgoing["meta"]["reasoning_output_tokens"], 0)

    def test_metering_failure_is_best_effort_and_log_never_contains_provider_error_or_text(self):
        self.log.side_effect = RuntimeError("PRIVATE CREDENTIAL OR TEXT")
        with self.assertLogs("app.ai_usage", "WARNING") as logs:
            result = ai_usage.record_llm_response(response(), prompt_text="PRIVATE PROMPT")
        self.assertEqual(result, "chatcmpl-usage-test")
        self.assertIn("RuntimeError", logs.output[0])
        self.assertNotIn("PRIVATE", " ".join(logs.output))


class PromptMeteringTests(unittest.TestCase):
    def setUp(self):
        self.log = self.enterContext(patch.object(ai_usage, "log_usage_event"))
        self.sync = self.enterContext(patch.object(prompts, "_log_llm_prompt_sync"))
        self.enterContext(patch.object(prompts, "_should_async_log", return_value=False))
        self.client = Mock()
        self.client.invoke.return_value = response()
        self.enterContext(patch.object(prompts.shared_llm, "get_llm_client", return_value=self.client))
        self.enterContext(patch.object(prompts.shared_llm, "resolve_model_name_for_touchpoint", return_value="gpt-5.1"))
        self.enterContext(patch.dict("os.environ", {"LOG_LLM_PROMPTS": "false", "MAX_DAILY_LLM_TOKENS": ""}))

    def test_disabling_prompt_logs_still_records_exact_usage_once(self):
        result = prompts.run_llm_prompt("PRIVATE PROMPT", user_id=42, touchpoint="insight_conversation")
        self.assertEqual(result, "PRIVATE RESPONSE TEXT")
        self.assertEqual(self.log.call_count, 2)
        self.sync.assert_not_called()

    def test_enabled_prompt_content_logging_does_not_add_estimated_usage_rows(self):
        prompts.run_llm_prompt("PRIVATE PROMPT", user_id=42, touchpoint="assessment_scores", log=True)
        self.assertEqual(self.log.call_count, 2)
        self.sync.assert_called_once()
        self.assertEqual(self.sync.call_args.args[6]["ai_usage_request_id"], "chatcmpl-usage-test")

    def test_legacy_explicit_logger_meters_response_before_prompt_storage_failure(self):
        self.sync.side_effect = RuntimeError("Prompt log unavailable")
        with self.assertRaises(RuntimeError):
            prompts.log_llm_prompt(42, "assessment_scores", "PRIVATE PROMPT", usage_response=response())
        self.assertEqual(self.log.call_count, 2)
        self.assertEqual(self.log.call_args_list[0].kwargs["units"], 1000)

    def test_failed_invoke_does_not_fabricate_billed_tokens_or_leak_provider_error(self):
        self.client.invoke.side_effect = RuntimeError("PRIVATE PROVIDER CREDENTIAL")
        output = io.StringIO()
        with redirect_stdout(output):
            result = prompts.run_llm_prompt("PRIVATE PROMPT", touchpoint="assessment_scores")
        self.assertEqual(result, "")
        self.log.assert_not_called()
        self.assertNotIn("PRIVATE", output.getvalue())


class DirectCallMeteringTests(unittest.TestCase):
    def setUp(self):
        self.log = self.enterContext(patch.object(ai_usage, "log_usage_event"))
        self.client = Mock()
        self.client.invoke.return_value = response()
        self.enterContext(patch.object(llm, "get_llm_client", return_value=self.client))

    def test_scheduled_nudge_records_the_member_and_feature_without_prompt_logging(self):
        self.assertEqual(llm.compose_prompt("daily_micro_nudge", {"private": "context"}, user_id=42),
                         "PRIVATE RESPONSE TEXT")
        self.assertEqual(self.log.call_count, 2)
        for call in self.log.call_args_list:
            self.assertEqual(call.kwargs["user_id"], 42)
            self.assertEqual(call.kwargs["meta"]["touchpoint"], "scheduled_daily_micro_nudge")
            self.assertNotIn("private", json.dumps(call.kwargs).lower())

    def test_successful_vision_response_is_metered_even_when_json_is_unusable(self):
        self.enterContext(patch.object(urine_tests, "_analysis_enabled", return_value=True))
        self.client.invoke.return_value = response(content="invalid structured result")
        result = urine_tests.analyse_urine_test_photo("data:image/png;base64,PRIVATEIMAGE", user_id=42)
        self.assertEqual(result["interpretation_status"], "needs_review")
        self.assertEqual(self.log.call_count, 2)
        for call in self.log.call_args_list:
            self.assertEqual(call.kwargs["user_id"], 42)
            self.assertEqual(call.kwargs["meta"]["touchpoint"], "urine_test_analysis")
            self.assertEqual(call.kwargs["meta"]["usage_source"], "provider")
            self.assertNotIn("PRIVATE", json.dumps(call.kwargs))


class EducationUsageLinkageTests(unittest.TestCase):
    def test_education_result_keeps_usage_id_through_summary_and_prompt_logging(self):
        names = {"_invoke_education_llm_prompt", "_log_education_llm_generation",
                 "_generate_education_programme_summary_with_llm"}
        source = ast.parse((Path(__file__).parents[1] / "app/admin_routes.py").read_text())
        functions = ast.Module(body=[node for node in source.body
                                    if isinstance(node, ast.FunctionDef) and node.name in names], type_ignores=[])
        namespace = {
            "__name__": "app.admin_routes", "__package__": "app", "time": time,
            "_coerce_llm_content": lambda value: value or "",
            "_build_education_summary_rationalisation_prompt": lambda **kwargs: "PRIVATE PROMPT",
            "_normalise_education_summary_llm_output": lambda value: value,
            "_education_summary_word_count": lambda value: len(value.split()),
            "EDUCATION_PROGRAMME_LLM_TOUCHPOINT": "education_programme_generation",
            "log_llm_prompt": prompts.log_llm_prompt,
        }
        exec(compile(functions, "app/admin_routes.py", "exec"), namespace)
        client = Mock()
        client.invoke.return_value = response()
        with patch.object(llm, "get_llm_client", return_value=client), \
             patch.object(llm, "resolve_model_name_for_touchpoint", return_value="gpt-5.1"), \
             patch.object(ai_usage, "log_usage_event") as usage, \
             patch.object(prompts, "_log_llm_prompt_sync") as prompt_log, \
             patch.object(prompts, "_should_async_log", return_value=False):
            result = namespace["_generate_education_programme_summary_with_llm"](
                programme_context={}, target_words=5, tolerance=2, model_override=None,
            )
            self.assertEqual(result["ai_usage_request_id"], "chatcmpl-usage-test")
            namespace["_log_education_llm_generation"](
                touchpoint="education_programme_generation", prompt=result["prompt"],
                model=result["model"], duration_ms=result["duration_ms"],
                response_preview=result["content"], context_meta={"programme_id": 1},
                prompt_variant="admin", task_label="Summary", prompt_blocks={}, block_order=[],
                usage_request_id=result["ai_usage_request_id"],
            )
            self.assertEqual(usage.call_count, 2, "Prompt content logging must not duplicate metering")
            self.assertEqual(prompt_log.call_args.args[6]["ai_usage_request_id"], "chatcmpl-usage-test")


if __name__ == "__main__":
    unittest.main()
