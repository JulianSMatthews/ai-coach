import unittest
from unittest.mock import patch
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.dialects.postgresql import JSONB
from app import speech_usage
from app.models import UsageEvent


@compiles(JSONB, 'sqlite')
def compile_jsonb_for_test(_type, _compiler, **_kw):
    return 'JSON'


class BrowserSpeechUsageTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine('sqlite://', poolclass=StaticPool, connect_args={'check_same_thread': False})
        UsageEvent.__table__.create(self.engine)
        self.sessions = sessionmaker(bind=self.engine)
        self.enterContext(patch.object(speech_usage, 'SessionLocal', self.sessions))
        self.enterContext(patch.object(speech_usage, 'ensure_usage_schema'))
        self.enterContext(patch('app.usage.get_usage_settings', return_value={}))
        self.addCleanup(self.engine.dispose)

    def test_turns_are_idempotent_per_member_and_store_no_transcript(self):
        body = {'request_id': 'speech-turn-123456789', 'feature': 'insight_dictation', 'audio_seconds': 3.25}
        self.assertTrue(speech_usage.record_browser_speech_usage(42, body))
        self.assertFalse(speech_usage.record_browser_speech_usage(42, body))
        self.assertTrue(speech_usage.record_browser_speech_usage(43, body))
        with self.sessions() as session:
            rows = session.query(UsageEvent).all()
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[0].unit_type, 'audio_seconds')
            self.assertEqual(rows[0].units, 3.25)
            expected = {'feature': 'insight_dictation', 'usage_source': 'estimate', 'measurement': 'browser_elapsed'}
            self.assertEqual({key: rows[0].meta[key] for key in expected}, expected)
            self.assertNotIn('transcript', rows[0].meta)

    def test_invalid_durations_and_features_never_create_events(self):
        valid = {'request_id': 'speech-turn-123456789', 'feature': 'recovery_checkin', 'audio_seconds': 2}
        for field, value in [('audio_seconds', 0), ('audio_seconds', -1), ('audio_seconds', True),
                             ('audio_seconds', float('nan')), ('audio_seconds', float('inf')),
                             ('audio_seconds', 601), ('feature', 'admin_override'), ('request_id', '../bad')]:
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                speech_usage.record_browser_speech_usage(42, {**valid, field: value})
        with self.sessions() as session:
            self.assertEqual(session.query(UsageEvent).count(), 0)
