"""Insight conversation uses only trusted member steps and explicit generation."""
import ast
import json
import unittest
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, Mock, patch
from xml.etree import ElementTree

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


class InsightConversationStepsTests(unittest.TestCase):
    def setUp(self):
        self.preferences = self.enterContext(patch.object(conversation, "_read_working_on_preferences", return_value=[]))
        self.candidates = []
        self.progress = {"week": {"start": "2026-11-16", "through": "2026-11-18"}}
        self.review = self.enterContext(patch.object(conversation, "_review_concepts", return_value=(self.candidates, self.progress)))
        self.cached = {}
        self.cache = self.enterContext(patch.object(conversation, "_cached_guidance", side_effect=lambda user, pillar, concept, **_kwargs: self.cached.get((user, pillar, concept), (None, {}))))
        self.context = self.enterContext(patch.object(conversation, "_generation_concept_snapshot", side_effect=lambda user, pillar, concept, step, wrapper: wrapper.get("concept_snapshot")))
        self.llm = self.enterContext(patch.object(conversation, "run_llm_prompt", side_effect=AssertionError("Discovery must not generate advice")))
        self.provider = self.enterContext(patch.object(conversation.requests, "post", side_effect=AssertionError("Discovery must not generate speech")))
        self.write = self.enterContext(patch("app.coach_insight._set_json_pref", side_effect=AssertionError("Discovery must be read-only")))
        self.bookmark = self.enterContext(patch("app.coach_insight._write_working_on_preference", side_effect=AssertionError("Discovery must be read-only")))
        self.coaching_write = self.enterContext(patch("app.pillar_progress._write_cache", side_effect=AssertionError("Discovery must be read-only")))

    def add_cached(self, concept="values_alignment", *, user=42, score=20, through="2026-11-18"):
        raw = {"concept_key": concept, "label": concept.replace("_", " ").title(), "score": score,
               "scored_days_count": 1, "answered_days_count": 1, "elapsed_days": 3,
               "days": [{"date": "2026-11-18", "value_label": "A little", "score": score}],
               "target_label": "A small daily action"}
        candidate = conversation._concept_candidate({"pillar_key": "purpose", "label": "Purpose"}, raw, anchor=date(2026, 11, 18))
        self.candidates.append(candidate)
        step = {**guidance(concept), "concept_label": raw["label"], "through": through}
        context = {"pillar_key": "purpose", "pillar_label": "Purpose", "concept": dict(raw),
                   "week": {"start": "2026-11-16", "through": through}}
        wrapper = {"concept_snapshot": context}
        self.cached[(user, "purpose", concept)] = (step, wrapper)
        return candidate, step, wrapper

    def test_discovers_server_cached_manual_steps_after_a_browser_session_is_lost_without_generation(self):
        _, step, _ = self.add_cached()
        result = conversation.get_insight_conversation_steps(42)
        self.assertEqual(result, {"steps": [{**reference(), "label": "Values Alignment"}]})
        self.review.assert_called_once_with(42)
        self.cache.assert_called_once_with(42, "purpose", "values_alignment", week_start="2026-11-16", through="2026-11-18")
        self.assertNotIn(step["action"], json.dumps(result))
        self.assertNotIn("score", json.dumps(result))
        self.llm.assert_not_called()
        self.provider.assert_not_called()
        self.write.assert_not_called()
        self.bookmark.assert_not_called()
        self.coaching_write.assert_not_called()

    def test_only_current_untagged_attention_concepts_are_discovered(self):
        old = preference(guidance("archived_step", "An exact older saved step."))
        old["snapshot"]["label"] = "Original saved concept"
        self.preferences.return_value = [old]
        tagged, _, _ = self.add_cached("archived_step", score=0)
        tagged["is_working_on"] = True
        self.add_cached("higher_step", score=100)
        self.add_cached("unlogged_step", score=None)
        self.add_cached("lowest_step", score=3)
        self.add_cached("another_step", score=50)
        result = conversation.get_insight_conversation_steps(42)["steps"]
        self.assertEqual([step["concept_key"] for step in result], ["lowest_step", "another_step"])
        self.assertEqual([call.args for call in self.cache.call_args_list], [
            (42, "purpose", "lowest_step"), (42, "purpose", "another_step"),
        ])
        self.preferences.assert_not_called()
        self.llm.assert_not_called()

    def test_archived_tagged_steps_do_not_supply_context_when_current_focus_is_empty(self):
        saved = preference(guidance("retired_step"))
        self.preferences.return_value = [saved]
        self.progress["week"] = {"start": "2026-11-23", "through": "2026-11-25"}
        self.assertEqual(conversation.get_insight_conversation_steps(42), {"steps": []})
        self.preferences.assert_not_called()
        self.cache.assert_not_called()
        self.context.assert_not_called()
        self.llm.assert_not_called()
        self.write.assert_not_called()

    def test_changed_answers_targets_period_or_unverified_cache_are_excluded_without_ai(self):
        for invalid in ("changed_answers", "changed_target", "previous_day", "unverified", "malformed_reference"):
            with self.subTest(invalid=invalid):
                self.candidates.clear()
                self.cached.clear()
                candidate, step, wrapper = self.add_cached(invalid, through="2026-11-17" if invalid == "previous_day" else "2026-11-18")
                if invalid in {"changed_answers", "changed_target"}:
                    changed = dict(wrapper["concept_snapshot"]["concept"])
                    if invalid == "changed_answers":
                        changed["days"] = [{"date": "2026-11-18", "value_label": "Earlier answer", "score": 20}]
                    else:
                        changed["target_label"] = "A different target"
                    candidate["evidence_signature"] = conversation._concept_candidate({"pillar_key": "purpose"}, changed, anchor=date(2026, 11, 18))["evidence_signature"]
                elif invalid == "unverified":
                    wrapper["concept_snapshot"] = None
                elif invalid == "malformed_reference":
                    step["generated_at"] = "not a timestamp"
                self.add_cached("valid_step")
                self.assertEqual([step["concept_key"] for step in conversation.get_insight_conversation_steps(42)["steps"]], ["valid_step"])
        self.llm.assert_not_called()
        self.write.assert_not_called()

    def test_discovery_is_member_scoped_and_never_returns_other_members_cached_or_saved_steps(self):
        own = preference(guidance("own_saved_step"))
        other = preference(guidance("other_saved_step"))
        self.preferences.side_effect = lambda user: [own] if user == 42 else [other]
        self.add_cached("only_member_42", user=42)
        self.assertEqual([step["concept_key"] for step in conversation.get_insight_conversation_steps(42)["steps"]], ["only_member_42"])
        self.assertEqual(conversation.get_insight_conversation_steps(43), {"steps": []})
        self.preferences.assert_not_called()
        self.assertEqual([call.args[0] for call in self.cache.call_args_list], [42, 43])

    def test_results_match_the_three_lowest_suggestions_and_do_not_upgrade_legacy_flags(self):
        saved = preference(guidance("saved_step"))
        self.preferences.return_value = [saved, saved, {"pillar_key": "purpose", "concept_key": "legacy", "working_on": True}]
        for index in reversed(range(15)):
            self.add_cached(f"concept_{index}", score=index)
        result = conversation.get_insight_conversation_steps(42)["steps"]
        self.assertEqual([step["concept_key"] for step in result], [f"concept_{index}" for index in range(3)])
        self.assertTrue(all(set(step) == {"pillar_key", "concept_key", "guidance_generated_at", "label"} for step in result))
        self.assertEqual(len({(step["pillar_key"], step["concept_key"]) for step in result}), 3)
        self.bookmark.assert_not_called()
        self.write.assert_not_called()

    def test_uncached_focus_suggestions_are_not_replaced_with_lower_ranked_cached_steps(self):
        for index in range(8):
            self.add_cached(f"concept_{index}", score=index)
        del self.cached[(42, "purpose", "concept_0")]
        self.cached[(42, "purpose", "concept_1")][0]["generated_at"] = "not a timestamp"
        result = conversation.get_insight_conversation_steps(42)["steps"]
        self.assertEqual([step["concept_key"] for step in result], ["concept_2"])
        self.assertEqual([call.args[2] for call in self.cache.call_args_list], [f"concept_{index}" for index in range(3)])
        self.llm.assert_not_called()
        self.coaching_write.assert_not_called()

    def test_genuinely_empty_context_stays_empty_without_creating_advice_or_preference_rows(self):
        self.assertEqual(conversation.get_insight_conversation_steps(42), {"steps": []})
        self.llm.assert_not_called()
        self.provider.assert_not_called()
        self.write.assert_not_called()
        self.bookmark.assert_not_called()
        self.coaching_write.assert_not_called()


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
        self.assertIn("Summarise the small-step suggestions for all 1 concepts needing attention", prompt)
        self.assertIn("Do not reflect on Tagged items", prompt)
        self.assertIn("Do not ask a question", prompt)
        self.assertNotIn("End with one short, easy question", prompt)
        self.assertEqual(self.llm.call_args.kwargs["user_id"], 42)

    def test_initial_summary_covers_every_attention_concept_and_its_verified_suggestion_in_order(self):
        self.preferences.return_value = []
        steps = [guidance(f"concept_{index}", f"Exact suggested action {index}.") for index in range(6)]
        for index, step in enumerate(steps):
            step["concept_label"] = f"Attention concept {index}"
        by_concept = {step["concept_key"]: step for step in steps}
        self.cache.side_effect = lambda user, pillar, concept, **_kwargs: (by_concept[concept], {"trusted_context": True})
        conversation.generate_insight_conversation(42, [reference(step["concept_key"]) for step in steps])
        prompt = self.llm.call_args.args[0]
        data = json.loads(prompt.split("\nCONVERSATION DATA:\n")[1])
        self.assertEqual(data["verified_small_steps"], [
            {"concept": step["concept_label"], "small_step": step["action"]} for step in steps
        ])
        self.assertIn("all 6 concepts needing attention, in the supplied order", prompt)
        self.assertIn("Name each concept and briefly describe its suggested action, without omitting any concept", prompt)
        self.assertNotIn("combined introduction", prompt)
        self.assertNotIn("End with one short, easy question", prompt)
        self.assertEqual(self.llm.call_args.kwargs["context_meta"], {"step_count": 6, "follow_up": False})

    def test_combines_saved_and_cached_steps_using_only_exact_trusted_references(self):
        second = guidance("meaningful_action", "Make room for a brief meaningful conversation today.")
        self.cache.return_value = (second, {"trusted_context": True})
        conversation.generate_insight_conversation(42, [reference(), reference("meaningful_action")])
        self.cache.assert_called_once_with(42, "purpose", "meaningful_action", guidance_generated_at=reference()["guidance_generated_at"])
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
        self.assertIn("End with one short, easy question", prompt)
        self.assertNotIn("Summarise the small-step suggestions", prompt)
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
        self.enterContext(patch.dict("os.environ", {
            "OPENAI_API_KEY": "SERVER SECRET", "AZURE_SPEECH_KEY": "AZURE SECRET",
            "AZURE_SPEECH_REGION": "uksouth", "AZURE_SPEECH_ENDPOINT": "",
            "AZURE_TTS_KEY": "", "AZURE_TTS_REGION": "",
        }))
        self.provider = self.enterContext(patch.object(conversation.requests, "post"))
        self.response = MagicMock()
        self.response.status_code = 200
        self.response.headers = {"Content-Type": "audio/mpeg"}
        self.response.iter_content.return_value = [b"MP3 AUDIO"]
        self.provider.return_value.__enter__.return_value = self.response
        self.usage = self.enterContext(patch.object(conversation, "log_usage_event"))
        self.llm = self.enterContext(patch.object(conversation, "run_llm_prompt"))

    def test_config_exposes_only_curated_british_voices_without_separate_accents_or_generation(self):
        config = conversation.get_insight_voice_config()
        self.assertEqual([voice["id"] for voice in config["voices"]], [
            "en-GB-SoniaNeural", "en-GB-LibbyNeural", "en-GB-RyanNeural", "en-GB-ThomasNeural",
        ])
        self.assertTrue(all("British English" in voice["label"] for voice in config["voices"]))
        self.assertEqual(config["default_voice"], "en-GB-SoniaNeural")
        self.assertEqual(set(config), {"voices", "default_voice", "conversation_available", "speech_available"})
        self.assertTrue(config["conversation_available"])
        self.assertTrue(config["speech_available"])
        self.assertNotIn("SECRET", json.dumps(config))
        self.provider.assert_not_called()
        self.llm.assert_not_called()

    def test_conversation_and_speech_availability_use_their_own_provider_credentials(self):
        with patch.dict("os.environ", {"OPENAI_API_KEY": ""}):
            config = conversation.get_insight_voice_config()
            self.assertFalse(config["conversation_available"])
            self.assertTrue(config["speech_available"])
            self.assertEqual(conversation.generate_insight_speech(42, "Hello", "en-GB-SoniaNeural"), b"MP3 AUDIO")
        with patch.dict("os.environ", {"AZURE_SPEECH_KEY": ""}):
            config = conversation.get_insight_voice_config()
            self.assertTrue(config["conversation_available"])
            self.assertFalse(config["speech_available"])
        self.llm.assert_not_called()

    def test_tts_reads_selected_text_in_selected_british_voice_and_meters_azure_characters(self):
        for voice in ("en-GB-SoniaNeural", "en-GB-LibbyNeural", "en-GB-RyanNeural", "en-GB-ThomasNeural"):
            with self.subTest(voice=voice):
                self.assertEqual(conversation.generate_insight_speech(42, " Your small steps. ", voice), b"MP3 AUDIO")
                self.assertEqual(self.provider.call_args.args, ("https://uksouth.tts.speech.microsoft.com/cognitiveservices/v1",))
                options = self.provider.call_args.kwargs
                self.assertEqual(options["timeout"], 45)
                self.assertTrue(options["stream"])
                self.assertFalse(options["allow_redirects"])
                self.assertEqual(options["headers"], {
                    "Ocp-Apim-Subscription-Key": "AZURE SECRET", "Content-Type": "application/ssml+xml",
                    "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3", "User-Agent": "CoachSense",
                })
                root = ElementTree.fromstring(options["data"])
                self.assertEqual(root.attrib["{http://www.w3.org/XML/1998/namespace}lang"], "en-GB")
                selected = root.find("{http://www.w3.org/2001/10/synthesis}voice")
                self.assertEqual(selected.attrib, {"name": voice})
                self.assertEqual(selected.text, "Your small steps.")
                usage = self.usage.call_args.kwargs
                self.assertEqual((usage["user_id"], usage["provider"], usage["product"], usage["model"]), (42, "azure", "tts", voice))
                self.assertEqual((usage["units"], usage["unit_type"]), (len("Your small steps."), "tts_chars"))
                self.assertEqual(usage["meta"], {"voice": voice, "locale": "en-GB", "feature": "insight_conversation_speech", "usage_source": "estimate"})
                self.assertTrue(usage["request_id"].startswith("insight-tts-"))
        self.llm.assert_not_called()

    def test_spoken_text_is_escaped_so_markup_cannot_change_the_selected_voice(self):
        text = "Your <voice name='en-US-JennyNeural'>step</voice> & rest."
        conversation.generate_insight_speech(42, text, "en-GB-RyanNeural")
        root = ElementTree.fromstring(self.provider.call_args.kwargs["data"])
        self.assertEqual(len(list(root.iter())), 2)
        voice = list(root)[0]
        self.assertEqual(voice.attrib, {"name": "en-GB-RyanNeural"})
        self.assertEqual(voice.text, text)
        self.assertEqual(self.usage.call_args.kwargs["units"], len(text))

    def test_speech_credentials_aliases_and_supported_endpoint_shapes(self):
        cases = [
            ({"AZURE_SPEECH_KEY": "", "AZURE_SPEECH_REGION": "", "AZURE_TTS_KEY": "ALIAS SECRET", "AZURE_TTS_REGION": "westeurope"}, "https://westeurope.tts.speech.microsoft.com/cognitiveservices/v1", "ALIAS SECRET"),
            ({"AZURE_SPEECH_ENDPOINT": "https://uksouth.api.cognitive.microsoft.com/"}, "https://uksouth.tts.speech.microsoft.com/cognitiveservices/v1", "AZURE SECRET"),
            ({"AZURE_SPEECH_ENDPOINT": "https://uksouth.tts.speech.microsoft.com/cognitiveservices/v1"}, "https://uksouth.tts.speech.microsoft.com/cognitiveservices/v1", "AZURE SECRET"),
            ({"AZURE_SPEECH_ENDPOINT": "https://example.cognitiveservices.azure.com/", "AZURE_SPEECH_REGION": ""}, "https://example.cognitiveservices.azure.com/tts/cognitiveservices/v1", "AZURE SECRET"),
        ]
        for settings, endpoint, key in cases:
            with self.subTest(settings=settings), patch.dict("os.environ", settings):
                self.assertTrue(conversation.get_insight_voice_config()["speech_available"])
                conversation.generate_insight_speech(42, "Hello", "en-GB-SoniaNeural")
                self.assertEqual(self.provider.call_args.args, (endpoint,))
                self.assertEqual(self.provider.call_args.kwargs["headers"]["Ocp-Apim-Subscription-Key"], key)

    def test_invalid_voice_and_text_never_reach_provider(self):
        for text, voice in (("Hello", "marin"), ("Hello", "en-US-JennyNeural"), ("Hello", {}),
                            ("", "en-GB-SoniaNeural"), ("x" * 4001, "en-GB-SoniaNeural"), (None, "en-GB-SoniaNeural")):
            with self.subTest(voice=voice), self.assertRaises(ValueError):
                conversation.generate_insight_speech(42, text, voice)
        self.provider.assert_not_called()
        self.usage.assert_not_called()

    def test_unconfigured_or_invalid_speech_connection_never_uses_another_provider(self):
        for settings in ({"AZURE_SPEECH_KEY": ""}, {"AZURE_SPEECH_REGION": ""},
                         {"AZURE_SPEECH_ENDPOINT": "http://uksouth.tts.speech.microsoft.com/"},
                         {"AZURE_SPEECH_ENDPOINT": "https://example.test/"},
                         {"AZURE_SPEECH_ENDPOINT": "https://uksouth.tts.speech.microsoft.com/?secret=private"}):
            with self.subTest(settings=settings), patch.dict("os.environ", settings):
                self.assertFalse(conversation.get_insight_voice_config()["speech_available"])
                with self.assertRaises(conversation.InsightConversationUnavailable):
                    conversation.generate_insight_speech(42, "Hello", "en-GB-SoniaNeural")
        self.provider.assert_not_called()
        self.usage.assert_not_called()
        self.llm.assert_not_called()

    def test_timeout_and_failed_response_are_generic_and_do_not_meter_unsuccessful_speech(self):
        for failure in (conversation.requests.Timeout("PRIVATE TIMEOUT DETAILS"), RuntimeError("PRIVATE PROVIDER SECRET")):
            self.provider.side_effect = failure
            with self.subTest(error=type(failure).__name__), self.assertRaises(conversation.InsightConversationUnavailable) as error:
                conversation.generate_insight_speech(42, "PRIVATE SPOKEN TEXT", "en-GB-SoniaNeural")
            self.assertNotIn("PRIVATE", str(error.exception))
        self.usage.assert_not_called()
        self.llm.assert_not_called()

    def test_non_audio_empty_and_oversized_responses_do_not_become_playable_audio(self):
        cases = [(200, "application/json", [b'{}']), (302, "audio/mpeg", [b"MP3"]),
                 (200, "audio/mpeg", []), (200, "audio/mpeg", [b"x" * 8_000_001])]
        for status, content_type, chunks in cases:
            self.response.status_code = status
            self.response.headers = {"Content-Type": content_type}
            self.response.iter_content.return_value = chunks
            with self.subTest(status=status, content_type=content_type), self.assertRaises(conversation.InsightConversationUnavailable):
                conversation.generate_insight_speech(42, "Hello", "en-GB-SoniaNeural")
        self.usage.assert_not_called()

    def test_speech_failure_logging_never_contains_provider_secrets_or_spoken_text(self):
        response = Mock(status_code=503)
        self.response.raise_for_status.side_effect = conversation.requests.HTTPError("PRIVATE PROVIDER KEY", response=response)
        with self.assertLogs("app.insight_conversation", level="WARNING") as output:
            with self.assertRaises(conversation.InsightConversationUnavailable):
                conversation.generate_insight_speech(42, "PRIVATE SPOKEN TEXT", "en-GB-SoniaNeural")
        self.assertEqual(len(output.output), 1)
        self.assertIn("operation=speech error_type=HTTPError status=503", output.output[0])
        self.assertNotIn("PRIVATE", output.output[0])
        self.usage.assert_not_called()


class InsightConversationRouteTests(unittest.TestCase):
    def setUp(self):
        api = FastAPI()
        self.member = Mock(return_value=SimpleNamespace(id=42))
        self.preview = Mock(return_value=False)
        self.config = Mock(return_value={"voices": [], "speech_available": True})
        self.summary = Mock(return_value={"text": "A warm summary."})
        self.speech = Mock(return_value=b"MP3")
        self.steps = Mock(return_value={"steps": [{**reference(), "label": "Values"}]})
        namespace = {"api_v1": api, "Request": Request, "Response": Response, "Body": Body, "Any": Any,
                     "JSONResponse": JSONResponse, "HTTPException": HTTPException,
                     "_get_session_user": self.member, "_is_admin_app_preview_session": self.preview,
                     "get_insight_voice_config": self.config, "generate_insight_conversation": self.summary,
                     "get_insight_conversation_steps": self.steps,
                     "generate_insight_speech": self.speech, "InsightConversationUnavailable": conversation.InsightConversationUnavailable}
        names = {"_require_insight_conversation_member", "api_user_coach_insight_voice_config",
                 "api_user_coach_insight_conversation", "api_user_coach_insight_speech", "api_user_coach_insight_conversation_steps"}
        tree = ast.parse((Path(__file__).parents[1] / "app/api.py").read_text())
        route = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names], type_ignores=[])
        exec(compile(route, "app/api.py", "exec"), namespace)
        self.client = self.enterContext(TestClient(api))

    def request_all(self, user_id=42, headers=None):
        base = f"/users/{user_id}/coach-insight"
        return [self.client.get(base + "/voice-config", headers=headers),
                self.client.post(base + "/conversation", json={"steps": [reference()]}, headers=headers),
                self.client.post(base + "/speech", json={"text": "Hello", "voice": "en-GB-SoniaNeural"}, headers=headers),
                self.client.get(base + "/conversation-steps", headers=headers)]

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
        self.steps.assert_not_called()

    def test_readonly_preview_cannot_generate_or_access_voice_configuration(self):
        self.preview.return_value = True
        for response in self.request_all():
            self.assertEqual(response.status_code, 403)
            self.assertIn("no-store", response.headers["cache-control"])
        self.config.assert_not_called()
        self.summary.assert_not_called()
        self.speech.assert_not_called()
        self.steps.assert_not_called()

    def test_same_member_routes_forward_only_bounded_contract_and_return_private_audio(self):
        config, summary, speech, steps = self.request_all()
        self.assertEqual([response.status_code for response in (config, summary, speech, steps)], [200, 200, 200, 200])
        self.assertEqual(summary.json(), {"text": "A warm summary."})
        self.summary.assert_called_once_with(42, [reference()], None, None)
        self.speech.assert_called_once_with(42, "Hello", "en-GB-SoniaNeural")
        self.assertEqual(speech.headers["content-type"], "audio/mpeg")
        self.assertEqual(speech.content, b"MP3")
        self.assertEqual(steps.json(), {"steps": [{**reference(), "label": "Values"}]})
        self.steps.assert_called_once_with(42)
        for response in (config, summary, speech, steps):
            self.assertIn("no-store", response.headers["cache-control"])

    def test_client_authored_steps_and_extra_speech_fields_are_rejected(self):
        response = self.client.post("/users/42/coach-insight/conversation", json={"steps": [reference()], "action": "UNTRUSTED"})
        self.assertEqual(response.status_code, 400)
        self.summary.assert_not_called()
        response = self.client.post("/users/42/coach-insight/speech", json={"text": "Hello", "voice": "marin", "provider_key": "CLIENT"})
        self.assertEqual(response.status_code, 400)
        self.speech.assert_not_called()

    def test_speech_route_rejects_redundant_accent_and_client_instructions(self):
        for extra in ({"accent": "en-US"}, {"accent": "en-GB"}, {"instructions": "CLIENT INSTRUCTIONS"}):
            with self.subTest(extra=extra):
                response = self.client.post("/users/42/coach-insight/speech", json={"text": "Hello", "voice": "en-GB-SoniaNeural", **extra})
                self.assertEqual(response.status_code, 400)
                self.assertIn("no-store", response.headers["cache-control"])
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
        for response in self.request_all()[1:3]:
            self.assertEqual(response.status_code, 503)
            self.assertNotIn("PRIVATE", response.text)
            self.assertIn("no-store", response.headers["cache-control"])

    def test_discovery_failure_is_private_and_contains_no_database_or_member_details(self):
        self.steps.side_effect = RuntimeError("PRIVATE DATABASE CREDENTIAL")
        response = self.client.get("/users/42/coach-insight/conversation-steps")
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("PRIVATE", response.text)
        self.assertIn("no-store", response.headers["cache-control"])
        self.summary.assert_not_called()
        self.speech.assert_not_called()


if __name__ == "__main__":
    unittest.main()
