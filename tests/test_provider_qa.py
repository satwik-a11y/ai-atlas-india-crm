"""
tests/test_provider_qa.py
Comprehensive test suite for Gemini-Powered Question Discovery, Provider-Specific Matching,
Grounded Research, Dual Status Enforcement, and Expert Email Notification.
"""

import os
import tempfile
import sqlite3
import json
import unittest
from datetime import datetime, timezone
from unittest.mock import patch, MagicMock

from engine.provider_qa import (
    ProviderQAEngine,
    VYOHM_DISCLOSURE_LABEL,
    get_db_connection
)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS providers (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  name                 TEXT NOT NULL UNIQUE,
  slug                 TEXT NOT NULL UNIQUE,
  official_website     TEXT,
  category             TEXT,
  description          TEXT,
  pricing_model        TEXT,
  free_tier            INTEGER DEFAULT 0,
  pricing_inr_starting INTEGER,
  pricing_details_json TEXT,
  features_json        TEXT,
  whatsapp_api         INTEGER DEFAULT 0,
  tally_integration    INTEGER DEFAULT 0,
  real_ai_features     INTEGER DEFAULT 0,
  india_pricing_inr    INTEGER,
  vyohm_owned          INTEGER DEFAULT 0,
  discovered_at        TEXT DEFAULT (datetime('now')),
  last_researched_at   TEXT
);

CREATE TABLE IF NOT EXISTS collected_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  source       TEXT NOT NULL,
  source_id    TEXT,
  author       TEXT,
  title        TEXT,
  body_text    TEXT NOT NULL,
  url          TEXT,
  collected_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS provider_questions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  question_text    TEXT NOT NULL,
  cleaned_question TEXT,
  original_source  TEXT NOT NULL,
  source_url       TEXT,
  source_platform  TEXT,
  discovered_at    TEXT DEFAULT (datetime('now')),
  frequency_score  REAL DEFAULT 1.0,
  relevance_topic  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_question_associations (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id      INTEGER NOT NULL REFERENCES providers(id),
  question_id      INTEGER NOT NULL REFERENCES provider_questions(id),
  relevance_score  REAL DEFAULT 1.0,
  research_status  TEXT NOT NULL DEFAULT 'pending',
  associated_at    TEXT DEFAULT (datetime('now')),
  UNIQUE(provider_id, question_id)
);

CREATE TABLE IF NOT EXISTS provider_answers (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id             INTEGER NOT NULL REFERENCES providers(id),
  question_id             INTEGER NOT NULL REFERENCES provider_questions(id),
  answer_text             TEXT NOT NULL,
  answer_version          INTEGER DEFAULT 1,
  supporting_claims_json  TEXT,
  supporting_sources_json TEXT,
  research_date           TEXT NOT NULL,
  generation_status       TEXT NOT NULL DEFAULT 'AI_GENERATED',
  verification_status     TEXT NOT NULL DEFAULT 'PENDING',
  expert_correction       TEXT,
  expert_id               TEXT,
  expert_reviewed_at      TEXT,
  created_at              TEXT DEFAULT (datetime('now')),
  updated_at              TEXT DEFAULT (datetime('now')),
  UNIQUE(provider_id, question_id)
);

CREATE TABLE IF NOT EXISTS review_tokens (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  token         TEXT NOT NULL UNIQUE,
  provider_id   INTEGER REFERENCES providers(id),
  expert_email  TEXT NOT NULL,
  expert_handle TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  used_at       TEXT,
  created_at    TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id   INTEGER,
  action      TEXT NOT NULL,
  diff_json   TEXT,
  actor       TEXT,
  created_at  TEXT DEFAULT (datetime('now'))
);
"""


class TestProviderQAEngine(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp_dir.name, "test_atlas.db")
        self.conn = sqlite3.connect(self.db_path)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA_SQL)

        # Seed sample collected discussions
        self.conn.execute("""
            INSERT INTO collected_items (source, source_id, body_text, url)
            VALUES ('youtube', 'yt_1', 'Does Freshsales support native WhatsApp Business API without Zapier in India?', 'https://youtube.com/watch?v=111')
        """)
        self.conn.execute("""
            INSERT INTO collected_items (source, source_id, body_text, url)
            VALUES ('hackernews', 'hn_1', 'Can Wotbot.ai automatically sync leads with Tally ERP 9 for small GST registered businesses?', 'https://news.ycombinator.com/item?id=222')
        """)
        self.conn.execute("""
            INSERT INTO collected_items (source, source_id, body_text, url)
            VALUES ('stackexchange', 'se_1', 'What is the actual pricing in INR for Zoho CRM Standard plan after 18% GST?', 'https://stackoverflow.com/questions/333')
        """)

        # Seed sample providers
        self.conn.execute("""
            INSERT INTO providers (name, slug, official_website, category, description, pricing_inr_starting, whatsapp_api, tally_integration, real_ai_features, india_pricing_inr, vyohm_owned, features_json)
            VALUES ('Freshsales', 'freshsales', 'https://www.freshworks.com/freshsales-crm/', 'Traditional CRM', 'Freshworks sales CRM for SMBs', 1199, 1, 0, 1, 1199, 0, '{"whatsapp": "Native", "tally": "Third-party connector"}')
        """)
        self.conn.execute("""
            INSERT INTO providers (name, slug, official_website, category, description, pricing_inr_starting, whatsapp_api, tally_integration, real_ai_features, india_pricing_inr, vyohm_owned, features_json)
            VALUES ('Wotbot.ai', 'wotbot-ai', 'https://wotbot.ai', 'WhatsApp CRM', 'Vyohm-developed WhatsApp AI chatbot and CRM', 799, 1, 1, 1, 799, 1, '{"whatsapp": "Native Cloud API", "tally": "Direct automated sync"}')
        """)
        self.conn.commit()

        self.engine = ProviderQAEngine(db_path=self.db_path)

    def tearDown(self):
        try:
            self.conn.close()
        except Exception:
            pass
        try:
            self.tmp_dir.cleanup()
        except Exception:
            pass

    def test_discover_questions_from_discussions(self):
        """Discovers real questions from collected discussions and deduplicates."""
        res = self.engine.discover_questions_from_discussions(limit=5)
        self.assertGreaterEqual(len(res), 1)

        # Verify questions stored in database
        cur = self.conn.cursor()
        cur.execute("SELECT * FROM provider_questions")
        questions = cur.fetchall()
        self.assertGreaterEqual(len(questions), 1)

        q_texts = [q["question_text"] for q in questions]
        has_relevant = any("WhatsApp" in t or "Tally" in t or "pricing" in t or "INR" in t for t in q_texts)
        self.assertTrue(has_relevant)

    def test_match_questions_to_provider(self):
        """Associates discovered questions with specific provider."""
        self.engine.discover_questions_from_discussions(limit=5)
        res = self.engine.match_questions_to_provider("freshsales")

        self.assertGreaterEqual(len(res), 1)

        cur = self.conn.cursor()
        cur.execute("""
            SELECT q.question_text
            FROM provider_question_associations a
            JOIN provider_questions q ON a.question_id = q.id
            JOIN providers p ON a.provider_id = p.id
            WHERE p.slug = 'freshsales'
        """)
        matched = cur.fetchall()
        self.assertGreaterEqual(len(matched), 1)

    def test_grounded_answer_generation_and_dual_status(self):
        """Researches questions and enforces PENDING status (Gemini never self-approves)."""
        self.engine.discover_questions_from_discussions(limit=5)
        self.engine.match_questions_to_provider("freshsales")

        res = self.engine.research_and_generate_answers("freshsales")
        self.assertGreaterEqual(len(res), 1)

        cur = self.conn.cursor()
        cur.execute("""
            SELECT a.answer_text, a.generation_status, a.verification_status, a.supporting_sources_json
            FROM provider_answers a
            JOIN providers p ON a.provider_id = p.id
            WHERE p.slug = 'freshsales'
        """)
        answers = cur.fetchall()
        self.assertGreaterEqual(len(answers), 1)

        for ans in answers:
            # 1. Verification status must ALWAYS be PENDING initially
            self.assertEqual(ans["verification_status"], "PENDING")
            # 2. Generation status must be AI_GENERATED
            self.assertEqual(ans["generation_status"], "AI_GENERATED")
            # 3. Answer must contain substantive grounded content
            self.assertGreater(len(ans["answer_text"]), 40)
            # 4. Sources JSON should be valid
            sources = json.loads(ans["supporting_sources_json"] or "[]")
            self.assertIsInstance(sources, list)

    def test_vyohm_ownership_disclosure_on_wotbot(self):
        """Mandatory Vyohm ownership disclosure is included on Wotbot.ai."""
        self.engine.discover_questions_from_discussions(limit=5)
        self.engine.match_questions_to_provider("wotbot-ai")
        self.engine.research_and_generate_answers("wotbot-ai")

        cur = self.conn.cursor()
        cur.execute("""
            SELECT a.answer_text
            FROM provider_answers a
            JOIN providers p ON a.provider_id = p.id
            WHERE p.slug = 'wotbot-ai'
        """)
        answers = cur.fetchall()
        self.assertGreaterEqual(len(answers), 1)

        # Check disclosure exists in answers
        has_disclosure = any(VYOHM_DISCLOSURE_LABEL in ans["answer_text"] or "Vyohm" in ans["answer_text"] for ans in answers)
        self.assertTrue(has_disclosure)

    def test_answer_regeneration_resets_verification_status(self):
        """Regenerating an answer sets generation_status to UPDATED and resets verification_status to PENDING."""
        self.engine.discover_questions_from_discussions(limit=5)
        self.engine.match_questions_to_provider("freshsales")
        self.engine.research_and_generate_answers("freshsales")

        # Manually simulate expert approval
        cur = self.conn.cursor()
        cur.execute("""
            UPDATE provider_answers
            SET verification_status = 'EXPERT_VERIFIED', expert_id = 'test_expert'
        """)
        self.conn.commit()

        # Re-run research to regenerate answers
        self.engine.research_and_generate_answers("freshsales")

        cur.execute("""
            SELECT generation_status, verification_status, answer_version
            FROM provider_answers a
            JOIN providers p ON a.provider_id = p.id
            WHERE p.slug = 'freshsales'
        """)
        row = cur.fetchone()
        self.assertEqual(row["generation_status"], "UPDATED")
        self.assertEqual(row["verification_status"], "PENDING")
        self.assertGreaterEqual(row["answer_version"], 2)

    def test_send_provider_review_email(self):
        """Creates 48h token and records mock or sent email notification."""
        self.engine.discover_questions_from_discussions(limit=5)
        self.engine.match_questions_to_provider("freshsales")
        self.engine.research_and_generate_answers("freshsales")

        res = self.engine.send_provider_review_email("freshsales")
        self.assertIn("token", res)
        self.assertIn("review_url", res)
        self.assertEqual(res["expert_email"], "satqik@gmail.com")

        # Verify token created in review_tokens table
        cur = self.conn.cursor()
        cur.execute("SELECT * FROM review_tokens WHERE token = ?", (res["token"],))
        tok_row = cur.fetchone()
        self.assertIsNotNone(tok_row)
        self.assertIsNone(tok_row["used_at"])


if __name__ == "__main__":
    unittest.main()
