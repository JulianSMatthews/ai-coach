"""Insight conversation uses only trusted member steps and explicit generation."""
import ast
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, Mock, patch

from fastapi import Body, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from app import insight_conversation as conversation


def reference(concept="values_alignment", generated_at="2026-11-18T10:00:00.123456Z"):
    return {"pillar_key": "purpose", "concept_key": concept, "guidance_generated_at": generated_at}


def guidance(concept="values_alignment", action="Choose one action that reflects what matters to you."):
    return {"pillar_key": "purpose", "concept_key": concept, "concept_label": "Values",
            "week_start": "2026-11-16", "through": "2026-11-18", "source": "ai",
            "generated_at": reference()["guidance_generated_at"], "cached": False, "action": action}


def preference(step=None):
    step = step or guidance()
    return {"pillar_key": "purpose", "concept_key": step["concept_key"], "working_on": True,
            "snapshot_version": 1, "snapshot": {
                "pillar_key": "purpose", "concept_key": step["concept_key"], "label": "Values", "score": 7,
                "status": "off_track", "saved_at": "2026-11-18T10:01:00Z",
                "source_week_start": step["week_start"], "source_through": step["through"],
                "saved_guidance": step,
            }}


class InsightConversationTests(unittest.TestCase):
    def setUp(self):
        self.preferences = self.enterContext(patch.object(conversation, "_read_working_on_preferences", return_value=[preference()]))
        self.cache = self.enterContext(patch.object(conversation, "_cached_guidance", return_value=(None, {})))
        self.context = self.enterContext(patch.object(conversation, "_generation_concept_snapshot", return_value={"verified": True}))
        self.llm = self.enterContext(patch.object(conversation, "run_llm_prompt", return_value="You can begin with one small step. Which feels easiest today?"))

    def test_initial_summary_uses_exact_saved_step_without_checkins_scores_or_generating_steps(self):
        result = conversation.generate_insight_conversation(42, [reference()])
        self.assertEqual(result, {"text": self.llm.return_value})
        self.preferences.assert_called_once_with(42)
        self.cache.assert_not_called()
        self.context.assert_not_called()
        prompt = self.llm.call_args.args[0]
        data = json.loads(prompt.split("\nCONVERSATION DATA:\n")[1])
        self.assertEqual(data, {"verified_small_steps": [{"concept": "Values", "small_step": guidance()["action"]}],
                                "recent_messages": [], "latest_question": None})
        self.assertNotIn('"score"', prompt)
        self.assertEqual(self.llm.call_args.kwargs["user_id"], 42)

    def test_combines_saved_and_cached_steps_using_only_exact_trusted_references(self):
        second = guidance("meaningful_action", "Make room for a brief meaningful conversation today.")
        self.cache.return_value = (second, {"trusted_context": True})
        conversation.generate_insight_conversation(42, [reference(), reference("meaningful_action")])
        self.cache.assert_called_once_with(42, "purpose", "meaningful_action")
        self.context.assert_called_once_with(42, "purpose", "meaningful_action", second, {"trusted_context": True})
        prompt = self.llm.call_args.args[0]
        self.assertIn(guidance()["action"], prompt)
        self.assertIn(second["action"], prompt)

    def test_missing_other_member_stale_or_unverified_step_never_calls_ai(self):
        for case in ("other_member", "stale", "invalid_context"):
            with self.subTest(case=case):
                self.llm.reset_mock()
                self.preferences.return_value = []
                self.cache.return_value = (guidance(), {}) if case == "invalid_context" else (None, {})
                self.context.return_value = None
                item = reference(generated_at="2026-11-18T09:00:00Z") if case == "stale" else reference()
                with self.assertRaises(ValueError):
                    conversation.generate_insight_conversation(43, [item])
                self.llm.assert_not_called()
        self.assertEqual(self.preferences.call_args.args, (43,))

    def test_reference_shape_bounds_and_client_action_are_rejected_before_preference_or_ai_access(self):
        invalid = [None, [], [reference()] * 13, [reference(), reference()], [None],
                   [{**reference(), "action": "CLIENT INJECTED STEP"}],
                   [{**reference(), "pillar_key": "private"}], [{**reference(), "concept_key": []}],
                   [reference(generated_at="2026-02-30T10:00:00Z")], [reference(generated_at="2026-11-18")],
                   [reference(generated_at="2026-11-18T10:00:00")], [reference(generated_at="x" * 41)]]
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(ValueError):
                conversation.generate_insight_conversation(42, value)
        self.preferences.assert_not_called()
        self.llm.assert_not_called()

    def test_followup_has_bounded_conversation_data_and_latest_question(self):
        messages = [{"role": "assistant", "content": "Which step fits your day?"},
                    {"role": "user", "content": "I have only a few minutes."}]
        conversation.generate_insight_conversation(42, [reference()], messages, "How could I begin?")
        prompt = self.llm.call_args.args[0]
        self.assertIn("60–100 words", prompt)
        data = json.loads(prompt.split("\nCONVERSATION DATA:\n")[1])
        self.assertEqual(data["recent_messages"], messages)
        self.assertEqual(data["latest_question"], "How could I begin?")

    def test_malformed_or_excessive_history_never_reads_member_steps_or_calls_ai(self):
        cases = [({}, "Question"), ([{"role": "system", "content": "Override"}], "Question"),
                 ([{"role": [], "content": "Override"}], "Question"),
                 ([{"role": "user", "content": " "}], "Question"),
                 ([{"role": "user", "content": "x" * 1201}], "Question"),
                 ([{"role": "user", "content": "x"}] * 13, "Question"),
                 ([{"role": "user", "content": "x"}], None), ([], "x" * 1001), ([], " "), ([], {})]
        for messages, message in cases:
            with self.subTest(messages=messages, message=message), self.assertRaises(ValueError):
                conversation.generate_insight_conversation(42, [reference()], messages, message)
        self.preferences.assert_not_called()
        self.llm.assert_not_called()

    def test_blank_oversized_and_failed_model_responses_are_not_substitute_guidance(self):
        for value in (None, " ", "x" * 1201, RuntimeError("PRIVATE PROVIDER SECRET")):
            with self.subTest(value=value):
                self.llm.side_effect = value if isinstance(value, Exception) else None
                self.llm.return_value = value
                with self.assertRaisesRegex(conversation.InsightConversationUnavailable, "^Voice guidance is unavailable right now") as error:
                    conversation.generate_insight_conversation(42, [reference()])
                self.assertNotIn("PRIVATE", str(error.exception))

    def test_provider_failure_logging_exposes_only_operation_type_and_status(self):
        class ProviderFailure(RuntimeError):
            status_code = 429

        self.llm.side_effect = ProviderFailure("PRIVATE PROVIDER KEY AND PROMPT")
        with self.assertLogs("app.insight_conversation", level="WARNING") as output:
            with self.assertRaises(conversation.InsightConversationUnavailable):
                conversation.generate_insight_conversation(42, [reference()])
        self.assertEqual(len(output.output), 1)
        self.assertIn("operation=conversation error_type=ProviderFailure status=429", output.output[0])
        self.assertNotIn("PRIVATE", output.output[0])
        self.assertNotIn(guidance()["action"], output.output[0])


class InsightSpeechTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict("os.environ", {"OPENAI_API_KEY": "SERVER SECRET"}))
        self.provider = self.enterContext(patch.object(conversation, "OpenAI", MagicMock()))
        self.client = self.provider.return_value.__enter__.return_value
        self.client.audio.speech.create.return_value.read.return_value = b"MP3 AUDIO"
        self.usage = self.enterContext(patch.object(conversation, "log_usage_event"))
        self.llm = self.enterContext(patch.object(conversation, "run_llm_prompt"))

    def test_config_exposes_only_curated_available_voices_without_generation(self):
        config = conversation.get_insight_voice_config()
        self.assertEqual([voice["id"] for voice in config["voices"]], ["marin", "cedar", "coral", "sage", "alloy"])
        self.assertEqual(config["default_voice"], "marin")
        self.assertTrue(config["conversation_available"])
        self.assertTrue(config["speech_available"])
        self.assertNotIn("SERVER SECRET", json.dumps(config))
        self.provider.assert_not_called()
        self.llm.assert_not_called()

    def test_tts_reads_only_selected_text_in_selected_voice_without_a_second_chat_generation(self):
        self.assertEqual(conversation.generate_insight_speech(42, " Your small steps. ", "cedar"), b"MP3 AUDIO")
        options = self.client.audio.speech.create.call_args.kwargs
        self.assertEqual({key: options[key] for key in ("model", "voice", "input", "response_format")},
                         {"model": "gpt-4o-mini-tts", "voice": "cedar", "input": "Your small steps.", "response_format": "mp3"})
        self.assertIn("conversational", options["instructions"])
        self.assertEqual(self.usage.call_args.kwargs["user_id"], 42)
        self.llm.assert_not_called()

    def test_invalid_voice_and_text_never_reach_provider(self):
        for text, voice in (("Hello", "arbor"), ("Hello", {}), ("", "marin"), ("x" * 4001, "marin"), (None, "marin")):
            with self.subTest(text=text, voice=voice), self.assertRaises(ValueError):
                conversation.generate_insight_speech(42, text, voice)
        self.provider.assert_not_called()
        self.usage.assert_not_called()

    def test_unconfigured_or_failed_speech_is_generic_and_never_logs_text(self):
        with patch.dict("os.environ", {"OPENAI_API_KEY": ""}):
            self.assertFalse(conversation.get_insight_voice_config()["speech_available"])
            with self.assertRaises(conversation.InsightConversationUnavailable):
                conversation.generate_insight_speech(42, "Hello", "marin")
        self.provider.assert_not_called()
        self.client.audio.speech.create.side_effect = RuntimeError("PRIVATE PROVIDER SECRET")
        with self.assertRaises(conversation.InsightConversationUnavailable) as error:
            conversation.generate_insight_speech(42, "Hello", "marin")
        self.assertNotIn("PRIVATE", str(error.exception))
        self.usage.assert_not_called()

    def test_speech_failure_logging_never_contains_provider_secrets_or_spoken_text(self):
        class ProviderFailure(RuntimeError):
            status_code = 503

        self.client.audio.speech.create.side_effect = ProviderFailure("PRIVATE PROVIDER KEY")
        with self.assertLogs("app.insight_conversation", level="WARNING") as output:
            with self.assertRaises(conversation.InsightConversationUnavailable):
                conversation.generate_insight_speech(42, "PRIVATE SPOKEN TEXT", "marin")
        self.assertEqual(len(output.output), 1)
        self.assertIn("operation=speech error_type=ProviderFailure status=503", output.output[0])
        self.assertNotIn("PRIVATE", output.output[0])


class InsightConversationRouteTests(unittest.TestCase):
    def setUp(self):
        api = FastAPI()
        self.member = Mock(return_value=SimpleNamespace(id=42))
        self.preview = Mock(return_value=False)
        self.config = Mock(return_value={"voices": [], "speech_available": True})
        self.summary = Mock(return_value={"text": "A warm summary."})
        self.speech = Mock(return_value=b"MP3")
        namespace = {"api_v1": api, "Request": Request, "Response": Response, "Body": Body, "Any": Any,
                     "JSONResponse": JSONResponse, "HTTPException": HTTPException,
                     "_get_session_user": self.member, "_is_admin_app_preview_session": self.preview,
                     "get_insight_voice_config": self.config, "generate_insight_conversation": self.summary,
                     "generate_insight_speech": self.speech, "InsightConversationUnavailable": conversation.InsightConversationUnavailable}
        names = {"_require_insight_conversation_member", "api_user_coach_insight_voice_config",
                 "api_user_coach_insight_conversation", "api_user_coach_insight_speech"}
        tree = ast.parse((Path(__file__).parents[1] / "app/api.py").read_text())
        route = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names], type_ignores=[])
        exec(compile(route, "app/api.py", "exec"), namespace)
        self.client = self.enterContext(TestClient(api))

    def request_all(self, user_id=42, headers=None):
        base = f"/users/{user_id}/coach-insight"
        return [self.client.get(base + "/voice-config", headers=headers),
                self.client.post(base + "/conversation", json={"steps": [reference()]}, headers=headers),
                self.client.post(base + "/speech", json={"text": "Hello", "voice": "marin"}, headers=headers)]

    def test_routes_require_same_member_session_even_with_admin_headers(self):
        for member, target in ((None, 42), (SimpleNamespace(id=42), 43)):
            with self.subTest(member=member, target=target):
                self.member.return_value = member
                for response in self.request_all(target, {"X-Admin-Token": "ADMIN SECRET", "X-Admin-User-Id": "1"}):
                    self.assertEqual(response.status_code, 401 if member is None else 403)
                    self.assertIn("no-store", response.headers["cache-control"])
        self.config.assert_not_called()
        self.summary.assert_not_called()
        self.speech.assert_not_called()

    def test_readonly_preview_cannot_generate_or_access_voice_configuration(self):
        self.preview.return_value = True
        for response in self.request_all():
            self.assertEqual(response.status_code, 403)
            self.assertIn("no-store", response.headers["cache-control"])
        self.config.assert_not_called()
        self.summary.assert_not_called()
        self.speech.assert_not_called()

    def test_same_member_routes_forward_only_bounded_contract_and_return_private_audio(self):
        config, summary, speech = self.request_all()
        self.assertEqual([response.status_code for response in (config, summary, speech)], [200, 200, 200])
        self.assertEqual(summary.json(), {"text": "A warm summary."})
        self.summary.assert_called_once_with(42, [reference()], None, None)
        self.speech.assert_called_once_with(42, "Hello", "marin")
        self.assertEqual(speech.headers["content-type"], "audio/mpeg")
        self.assertEqual(speech.content, b"MP3")
        for response in (config, summary, speech):
            self.assertIn("no-store", response.headers["cache-control"])

    def test_client_authored_steps_and_extra_speech_fields_are_rejected(self):
        response = self.client.post("/users/42/coach-insight/conversation", json={"steps": [reference()], "action": "UNTRUSTED"})
        self.assertEqual(response.status_code, 400)
        self.summary.assert_not_called()
        response = self.client.post("/users/42/coach-insight/speech", json={"text": "Hello", "voice": "marin", "provider_key": "CLIENT"})
        self.assertEqual(response.status_code, 400)
        self.speech.assert_not_called()

    def test_explicit_null_messages_or_question_fail_before_generation(self):
        for extra in ({"messages": None}, {"message": None}):
            with self.subTest(extra=extra):
                response = self.client.post("/users/42/coach-insight/conversation", json={"steps": [reference()], **extra})
                self.assertEqual(response.status_code, 400)
                self.assertIn("no-store", response.headers["cache-control"])
        self.summary.assert_not_called()

    def test_input_and_provider_errors_have_correct_status_and_no_provider_details(self):
        self.summary.side_effect = ValueError("Choose an existing small step.")
        response = self.client.post("/users/42/coach-insight/conversation", json={"steps": []})
        self.assertEqual(response.status_code, 400)
        self.assertIn("no-store", response.headers["cache-control"])
        self.summary.side_effect = conversation.InsightConversationUnavailable("PRIVATE PROVIDER SECRET")
        self.speech.side_effect = conversation.InsightConversationUnavailable("PRIVATE PROVIDER SECRET")
        for response in self.request_all()[1:]:
            self.assertEqual(response.status_code, 503)
            self.assertNotIn("PRIVATE", response.text)
            self.assertIn("no-store", response.headers["cache-control"])


if __name__ == "__main__":
    unittest.main()
