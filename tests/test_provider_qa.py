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
  status               TEXT DEFAULT 'published',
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
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  question_text       TEXT NOT NULL,
  cleaned_question    TEXT,
  original_source     TEXT NOT NULL,
  source_url          TEXT,
  source_platform     TEXT,
  source_authenticity TEXT DEFAULT 'UNVERIFIED',
  discovered_at       TEXT DEFAULT (datetime('now')),
  frequency_score     REAL DEFAULT 1.0,
  relevance_topic     TEXT NOT NULL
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

CREATE TABLE IF NOT EXISTS provider_claims (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id      INTEGER NOT NULL REFERENCES providers(id),
  claim_category   TEXT NOT NULL,
  claim_text       TEXT NOT NULL,
  evidence_text    TEXT,
  source_url       TEXT,
  source_title     TEXT,
  research_status  TEXT NOT NULL DEFAULT 'supported',
  expert_status    TEXT NOT NULL DEFAULT 'approved',
  created_at       TEXT DEFAULT (datetime('now'))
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


    def test_unrelated_approved_claim_does_not_verify_different_feature(self):
        """An approved claim for 'pricing' mentioning WhatsApp in text does NOT verify 'whatsapp_api'."""
        cur = self.conn.cursor()
        cur.execute("SELECT * FROM providers WHERE slug = 'freshsales'")
        provider = cur.fetchone()

        unrelated_claims = [{
            "claim_category": "pricing",
            "claim_text": "Starting base plan is ₹999/month; optional WhatsApp add-on incurs extra monthly fee",
            "evidence_text": "Verified pricing tier documentation.",
            "source_url": "https://freshsales.com/pricing"
        }]

        ans = self.engine._generate_grounded_answer(
            provider,
            "Can I capture and manage WhatsApp leads directly in this CRM?",
            "whatsapp_leads",
            "2026-11-29",
            unrelated_claims
        )

        # Must NOT be marked as verified
        self.assertEqual(len(ans["claims"]), 1)
        self.assertFalse(ans["claims"][0]["is_verified"])
        self.assertIn("currently unverified in official documentation", ans["answer_text"])

    def test_unverified_mobile_apps(self):
        """When no approved claim for mobile_apps exists, it produces an unverified answer."""
        cur = self.conn.cursor()
        cur.execute("SELECT * FROM providers WHERE slug = 'freshsales'")
        provider = cur.fetchone()

        ans = self.engine._generate_grounded_answer(
            provider,
            "Does this CRM provide mobile apps for sales reps on Android and iOS?",
            "mobile_apps",
            "2026-11-29",
            []
        )

        self.assertEqual(len(ans["claims"]), 1)
        self.assertFalse(ans["claims"][0]["is_verified"])
        self.assertIn("currently unverified in official documentation", ans["answer_text"])

    def test_unsupported_limitation_claims(self):
        """Unsupported limitation questions do not produce synthetic is_verified=True claims or cite pricing_url."""
        cur = self.conn.cursor()
        cur.execute("SELECT * FROM providers WHERE slug = 'freshsales'")
        provider = cur.fetchone()

        ans = self.engine._generate_grounded_answer(
            provider,
            "What are the main limitations or hidden charges for small businesses?",
            "limitations",
            "2026-11-29",
            []
        )

        for c in ans["claims"]:
            self.assertFalse(c["is_verified"])
            self.assertIsNone(c["source_url"])
        self.assertNotIn("pricing", [s.get("url", "") for s in ans["sources"]])
        self.assertIn("Practical evaluation considerations", ans["answer_text"])
        self.assertIn("Advisory note", ans["answer_text"])

    def test_correct_approved_claims_generate_supported_answers(self):
        """Correct approved claim for whatsapp_api generates supported, verified answer."""
        cur = self.conn.cursor()
        cur.execute("SELECT * FROM providers WHERE slug = 'freshsales'")
        provider = cur.fetchone()

        supported_claims = [{
            "claim_category": "whatsapp_api",
            "claim_text": "Freshsales supports native WhatsApp Business API integration via Meta Cloud API",
            "evidence_text": "Verified native Meta Cloud API integration in vendor documentation.",
            "source_url": "https://freshsales.com/whatsapp"
        }]

        ans = self.engine._generate_grounded_answer(
            provider,
            "Can I capture and manage WhatsApp leads directly in this CRM?",
            "whatsapp_leads",
            "2026-11-29",
            supported_claims
        )

        self.assertEqual(len(ans["claims"]), 1)
        self.assertTrue(ans["claims"][0]["is_verified"])
        self.assertIn("Yes, Freshsales supports official WhatsApp Business API integration", ans["answer_text"])

    def test_missing_claims_produce_explicitly_unverified_answer(self):
        """Missing claims produce an explicitly unverified answer with is_verified=False."""
        cur = self.conn.cursor()
        cur.execute("SELECT * FROM providers WHERE slug = 'freshsales'")
        provider = cur.fetchone()

        ans = self.engine._generate_grounded_answer(
            provider,
            "How does the AI lead scoring and pipeline automation work?",
            "ai_features",
            "2026-11-29",
            []
        )

        self.assertEqual(len(ans["claims"]), 1)
        self.assertFalse(ans["claims"][0]["is_verified"])
        self.assertIn("AI capabilities for Freshsales are currently unverified in official documentation", ans["answer_text"])

    def test_discover_questions_for_provider_from_community(self):
        """Discovers provider-specific questions from discussions and preserves real sources."""
        res = self.engine.discover_questions_for_provider("freshsales", limit=5)
        self.assertGreaterEqual(len(res), 1)

        # Check question was associated
        cur = self.conn.cursor()
        cur.execute("""
            SELECT q.question_text, q.source_url, q.source_platform, a.relevance_score
            FROM provider_question_associations a
            JOIN provider_questions q ON a.question_id = q.id
            JOIN providers p ON a.provider_id = p.id
            WHERE p.slug = 'freshsales'
        """)
        rows = cur.fetchall()
        self.assertGreaterEqual(len(rows), 1)
        # Check source URL preserved from the seeded discussion
        self.assertTrue(any("youtube.com/watch?v=111" in r["source_url"] for r in rows))
        self.assertTrue(any("YouTube" in r["source_platform"] for r in rows))

    def test_discover_questions_deduplication(self):
        """Repeated discovery of the same question merges cleanly without duplicate rows."""
        self.engine.discover_questions_for_provider("freshsales", limit=5)
        self.engine.discover_questions_for_provider("freshsales", limit=5)

        cur = self.conn.cursor()
        cur.execute("SELECT COUNT(id) as cnt, cleaned_question FROM provider_questions GROUP BY cleaned_question HAVING cnt > 1")
        dups = cur.fetchall()
        self.assertEqual(len(dups), 0)

    def test_empty_discussions_does_not_fabricate_questions(self):
        """When research finds zero discussions, no questions or fake URLs are fabricated."""
        # Insert a provider with no discussions
        self.conn.execute("""
            INSERT INTO providers (name, slug, official_website, category, description, status)
            VALUES ('Empty CRM', 'empty-crm', 'https://emptycrm.com', 'CRM', 'Empty provider', 'draft')
        """)
        self.conn.commit()

        # Temporarily clear collected items
        self.conn.execute("DELETE FROM collected_items")
        self.conn.commit()

        res = self.engine.discover_questions_for_provider("empty-crm", limit=5)
        self.assertEqual(len(res), 0)

        # Research must handle zero questions gracefully without fabricating
        answers = self.engine.research_and_generate_answers("empty-crm")
        self.assertEqual(len(answers), 0)

    def test_expert_review_preservation_on_update(self):
        """Updating research on an approved answer preserves expert audit history and flags for re-review."""
        self.engine.discover_questions_from_discussions(limit=3)
        self.engine.match_questions_to_provider("freshsales")
        self.engine.research_and_generate_answers("freshsales")

        # Simulate expert review approval
        cur = self.conn.cursor()
        cur.execute("""
            UPDATE provider_answers
            SET verification_status = 'EXPERT_VERIFIED',
                expert_id = 'expert_sakshi',
                expert_reviewed_at = '2026-11-25 10:00:00'
            WHERE provider_id = (SELECT id FROM providers WHERE slug = 'freshsales')
        """)
        self.conn.commit()

        # Re-run research
        self.engine.research_and_generate_answers("freshsales")

        cur.execute("""
            SELECT answer_version, generation_status, verification_status, expert_id, expert_reviewed_at, expert_correction
            FROM provider_answers
            WHERE provider_id = (SELECT id FROM providers WHERE slug = 'freshsales')
        """)
        row = cur.fetchone()
        self.assertEqual(row["generation_status"], "UPDATED")
        self.assertEqual(row["verification_status"], "PENDING")  # Must NEVER self-approve
        self.assertEqual(row["expert_id"], "expert_sakshi")     # Must NOT wipe expert identity
        self.assertIn("flagged for re-review", row["expert_correction"])

    def test_mock_gemini_search_conversion(self):
        """Simulates structured response from Gemini search grounding converted to structured questions."""
        from unittest.mock import MagicMock
        mock_client = MagicMock()
        mock_resp = MagicMock()
        mock_resp.text = json.dumps([
            {
                "question_text": "Does Freshsales charge extra for WhatsApp marketing template messages?",
                "original_source": "reddit",
                "source_url": "https://reddit.com/r/CRM/comments/whatsapp_costs",
                "source_platform": "Reddit Discussion",
                "frequency_score": 9.2,
                "relevance_topic": "whatsapp_leads"
            }
        ])
        mock_client.models.generate_content.return_value = mock_resp

        self.engine.is_live = True
        self.engine.client = mock_client

        res = self.engine.discover_questions_for_provider("freshsales", limit=5)
        self.assertGreaterEqual(len(res), 1)
        found = any(r["source_url"] == "https://reddit.com/r/CRM/comments/whatsapp_costs" for r in res)
        self.assertTrue(found)

    def test_source_authenticity_status_preservation(self):
        """Source authenticity status (VERIFIED/INVALID/UNVERIFIED) is stored and preserved in provider_questions."""
        cur = self.conn.cursor()
        cur.execute("""
            INSERT INTO provider_questions (
                question_text, cleaned_question, original_source, source_url,
                source_platform, source_authenticity, relevance_topic
            ) VALUES (
                'How does CRM automate Tally?', 'How does CRM automate Tally?', 'youtube',
                'https://youtube.com/watch?v=0dH-peuXhuY&lc=Ugx_uvSIKDozw5ylO1N4AaABAg',
                'YouTube Community', 'VERIFIED', 'tally_sync'
            )
        """)
        q_id = cur.lastrowid
        self.conn.commit()

        cur.execute("SELECT source_authenticity FROM provider_questions WHERE id = ?", (q_id,))
        row = cur.fetchone()
        self.assertEqual(row["source_authenticity"], "VERIFIED")

    def test_invalid_sources_marked_appropriately_and_retained(self):
        """Invalid sources retain their question content while being marked INVALID."""
        cur = self.conn.cursor()
        cur.execute("""
            INSERT INTO provider_questions (
                question_text, cleaned_question, original_source, source_url,
                source_platform, source_authenticity, relevance_topic
            ) VALUES (
                'Can I manage WhatsApp leads?', 'Can I manage WhatsApp leads?', 'youtube',
                'https://youtube.com/watch?v=crm-whatsapp-india',
                'YouTube Comments', 'INVALID', 'whatsapp_leads'
            )
        """)
        q_id = cur.lastrowid
        self.conn.commit()

        cur.execute("SELECT question_text, source_authenticity FROM provider_questions WHERE id = ?", (q_id,))
        row = cur.fetchone()
        self.assertEqual(row["source_authenticity"], "INVALID")
        self.assertEqual(row["question_text"], "Can I manage WhatsApp leads?")

    def test_expert_review_unaltered_by_source_authenticity(self):
        """Expert verification statuses on answers remain intact regardless of source authenticity."""
        self.engine.discover_questions_from_discussions(limit=2)
        self.engine.match_questions_to_provider("freshsales")
        self.engine.research_and_generate_answers("freshsales")

        cur = self.conn.cursor()
        cur.execute("""
            UPDATE provider_answers
            SET verification_status = 'EXPERT_VERIFIED',
                expert_id = 'expert_auditor',
                expert_reviewed_at = '2026-11-26 12:00:00'
            WHERE provider_id = (SELECT id FROM providers WHERE slug = 'freshsales')
        """)
        # Mark questions as INVALID
        cur.execute("UPDATE provider_questions SET source_authenticity = 'INVALID'")
        self.conn.commit()

        cur.execute("""
            SELECT a.verification_status, a.expert_id, a.expert_reviewed_at, q.source_authenticity
            FROM provider_answers a
            JOIN provider_questions q ON a.question_id = q.id
            WHERE a.provider_id = (SELECT id FROM providers WHERE slug = 'freshsales')
        """)
        rows = cur.fetchall()
        for r in rows:
            self.assertEqual(r["verification_status"], "EXPERT_VERIFIED")
            self.assertEqual(r["expert_id"], "expert_auditor")
            self.assertEqual(r["source_authenticity"], "INVALID")


if __name__ == "__main__":
    unittest.main()
