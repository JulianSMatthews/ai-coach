"""Daily cue rotation must not be frozen by a previously saved quotation."""
import unittest
from datetime import date, timedelta
from unittest.mock import patch

from sqlalchemy import JSON, create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import pillar_tracker as tracker
from app.models import PillarCueQuote, PillarQuoteCue


class DailyPillarQuoteTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://", poolclass=StaticPool)
        self.addCleanup(self.engine.dispose)
        for model in (PillarCueQuote, PillarQuoteCue):
            column = model.__table__.c.meta
            self.enterContext(patch.object(column, "type", column.type.with_variant(JSON(), "sqlite")))
            model.__table__.create(self.engine)
        self.sessions = sessionmaker(bind=self.engine, autoflush=False)
        self.enterContext(patch.object(tracker, "SessionLocal", self.sessions))
        self.ai = self.enterContext(patch.object(tracker, "run_llm_prompt", side_effect=AssertionError("Cue reads must not call AI")))
        self.persist = self.enterContext(patch.object(tracker, "_save_latest_daily_pillar_quote", side_effect=AssertionError("Cue reads must not save content")))
        self.statements = []
        event.listen(self.engine, "before_cursor_execute", lambda _conn, _cursor, statement, *_args: self.statements.append(statement))
        self.yesterday = date(2026, 11, 30)
        self.today = self.yesterday + timedelta(days=1)

    def seed_bank(self):
        with self.sessions() as session:
            for pillar in tracker._QUOTE_LED_PILLARS:
                for index in range(3):
                    session.add(PillarQuoteCue(
                        pillar_key=pillar, cycle_index=index, is_active=True,
                        quote=f"{pillar} quotation {index}",
                        reflection=f"{pillar} reflection {index}.", author=f"Author {index}",
                    ))
            session.commit()

    def save(self, pillar, day, quote, *, source="home_pillar_quote_bank", user_id=42):
        with self.sessions() as session:
            session.add(PillarCueQuote(
                user_id=user_id, pillar_key=pillar, quote_date=day,
                quote=quote, source_cache_key=source,
            ))
            session.commit()

    def quote(self, pillar, day):
        return tracker._daily_pillar_quote(42, pillar, pillar.title(), 80, day, skip_generation=True)

    def assert_read_only(self):
        self.ai.assert_not_called()
        self.persist.assert_not_called()
        self.assertTrue(self.statements)
        self.assertTrue(all(statement.lstrip().upper().startswith("SELECT") for statement in self.statements))

    def assert_daily_rotation(self):
        for pillar in tracker._QUOTE_LED_PILLARS:
            with self.subTest(pillar=pillar):
                quotes = [self.quote(pillar, self.yesterday + timedelta(days=offset)) for offset in range(3)]
                self.assertEqual(len(set(quotes)), 3)
                self.assertEqual(self.quote(pillar, self.today), quotes[1])
                self.assertTrue(all(len(quote.splitlines()) == 3 for quote in quotes))

    def test_saved_bank_quote_does_not_freeze_rotation_across_month_boundary(self):
        self.seed_bank()
        for pillar in tracker._QUOTE_LED_PILLARS:
            self.save(pillar, self.yesterday, self.quote(pillar, self.yesterday))
        self.statements.clear()
        self.assert_daily_rotation()
        self.assert_read_only()

    def test_builtin_cues_rotate_when_bank_is_empty_despite_saved_old_quote(self):
        for pillar in tracker._QUOTE_LED_PILLARS:
            self.save(pillar, self.yesterday, self.quote(pillar, self.yesterday))
        self.statements.clear()
        self.assert_daily_rotation()
        self.assert_read_only()

    def test_same_day_bank_cache_is_preserved_for_each_pillar(self):
        self.seed_bank()
        for pillar in tracker._QUOTE_LED_PILLARS:
            self.save(pillar, self.today, f'"Saved {pillar} quotation"\nSaved reflection.\nSaved author')
        self.statements.clear()
        for pillar in tracker._QUOTE_LED_PILLARS:
            with self.subTest(pillar=pillar):
                self.assertEqual(self.quote(pillar, self.today), f'"Saved {pillar} quotation"\nSaved reflection.\nSaved author')
        self.assertFalse(any("pillar_quote_cues" in statement for statement in self.statements))
        self.assert_read_only()

    def test_other_source_on_requested_day_does_not_reuse_an_older_bank_quote(self):
        self.seed_bank()
        for pillar in tracker._QUOTE_LED_PILLARS:
            self.save(pillar, self.yesterday, '"Old quote"\nOld reflection.\nOld author')
            self.save(pillar, self.today, "An old AI insight", source="home_pillar_daily_quote")
        self.statements.clear()
        for pillar in tracker._QUOTE_LED_PILLARS:
            with self.subTest(pillar=pillar):
                text = self.quote(pillar, self.today)
                self.assertIn(f"{pillar} quotation", text)
                self.assertNotIn("Old quote", text)
                self.assertNotIn("An old AI insight", text)
        self.assert_read_only()

    def test_future_and_other_user_caches_do_not_override_requested_day(self):
        self.seed_bank()
        self.save("purpose", self.today, "Another user's quote", user_id=99)
        self.save("purpose", self.today + timedelta(days=1), "Tomorrow's quote")
        self.statements.clear()
        self.assertIn("purpose quotation", self.quote("purpose", self.today))
        self.assert_read_only()


if __name__ == "__main__":
    unittest.main()
