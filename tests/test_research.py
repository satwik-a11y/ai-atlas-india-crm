"""
tests/test_research.py
Comprehensive test suite for Gemini-Powered CRM Research with Email-Based Expert Verification.

Verifies:
1. Dynamic provider discovery (from HN, Stack Exchange, Gemini).
2. Deep research on INR pricing, WhatsApp API, and Tally integration.
3. Official source URLs included for every claim.
4. Unsupported/unconfirmed claims marked as needs_manual_check/unknown (never invented).
5. Storage of claims in database with expert_status = 'pending' (Gemini never self-approves).
6. Comparison draft creation and persistence.
7. Automatic 48h review token creation linked to comparison.
8. Email notification dispatch to EXPERT_EMAIL (satqik@gmail.com).
9. Duplicate email prevention and retry mechanism.
10. Mandatory Vyohm ownership disclosures on Wotbot.ai and Shotbot.ai.
"""

import os
import tempfile
import sqlite3
import json
import unittest
from datetime import datetime, timezone
from unittest.mock import patch, MagicMock

from engine.research import (
    GeminiResearchEngine,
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
  discovered_at        TEXT DEFAULT (datetime('now')),
  last_researched_at   TEXT
);

CREATE TABLE IF NOT EXISTS provider_claims (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id       INTEGER NOT NULL REFERENCES providers(id),
  claim_text        TEXT NOT NULL,
  claim_category    TEXT NOT NULL,
  source_url        TEXT NOT NULL,
  source_title      TEXT,
  evidence_text     TEXT,
  research_date     TEXT NOT NULL,
  research_status   TEXT NOT NULL DEFAULT 'pending',
  expert_status     TEXT NOT NULL DEFAULT 'pending',
  expert_correction TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS provider_comparisons (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  title                TEXT NOT NULL,
  slug                 TEXT NOT NULL UNIQUE,
  business_requirement TEXT NOT NULL,
  comparison_data      TEXT NOT NULL,
  research_date        TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'draft',
  expert_id            TEXT,
  expert_reviewed_at   TEXT,
  review_email_sent_at TEXT,
  review_email_status  TEXT DEFAULT 'not_sent',
  created_at           TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS review_tokens (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id   INTEGER,
  comparison_id INTEGER REFERENCES provider_comparisons(id),
  token         TEXT NOT NULL UNIQUE,
  expert_email  TEXT NOT NULL,
  expert_handle TEXT,
  expires_at    TEXT NOT NULL,
  used_at       TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id   INTEGER NOT NULL,
  action      TEXT NOT NULL,
  diff_json   TEXT,
  actor       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
"""

class TestGeminiCRMResearch(unittest.TestCase):
    def setUp(self):
        self.temp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
        self.db_path = self.temp_db.name
        self.temp_db.close()

        schema_path = os.path.join(os.path.dirname(__file__), "..", "src", "db", "schema.sql")
        with open(schema_path, "r", encoding="utf-8") as f:
            schema_content = f.read()

        conn = sqlite3.connect(self.db_path)
        conn.executescript(schema_content)
        conn.commit()
        conn.close()

        self.engine = GeminiResearchEngine(db_path=self.db_path)

    def tearDown(self):
        if os.path.exists(self.db_path):
            try:
                os.remove(self.db_path)
            except OSError:
                pass

    def test_01_dynamic_provider_discovery_not_hardcoded(self):
        """1. Discovers providers dynamically from community queries & Gemini."""
        discovered = self.engine.discover_providers(query="Indian CRM WhatsApp Tally", limit=3)
        self.assertGreaterEqual(len(discovered), 2)
        names = [p['name'].lower() for p in discovered]
        # Verify discovered tools are real candidate tools
        self.assertTrue(any("telecrm" in n or "kylas" in n or "zoho" in n for n in names))
        
        # Verify providers saved to database with discovered_at
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT count(*) as count FROM providers")
        count = cur.fetchone()['count']
        conn.close()
        self.assertGreater(count, 0)

    def test_02_researches_pricing_and_features(self):
        """2. Researches INR pricing, GST, WhatsApp API, and Tally integration."""
        res = self.engine.research_provider("telecrm")
        report = res['report']
        self.assertIn("TeleCRM", report['name'])
        self.assertIsNotNone(report['starting_price_inr'])
        self.assertEqual(report['currency'], "INR")
        self.assertIn("GST", report['gst_info'])
        self.assertIn(report['whatsapp_integration_type'], ["native_business_api", "third_party", "link_only", "unknown"])
        self.assertIn(report['tally_integration'], ["native", "connector", "export_only", "none", "unknown"])

    def test_03_research_includes_official_source_urls(self):
        """3. All factual claims have official source URLs and evidence."""
        res = self.engine.research_provider("telecrm")
        claims = res['report']['claims']
        self.assertGreater(len(claims), 0)
        for claim in claims:
            self.assertTrue(claim['source_url'].startswith("http://") or claim['source_url'].startswith("https://"))
            self.assertTrue(len(claim['source_title']) > 0)
            self.assertTrue(len(claim['evidence_text']) > 0)

    def test_04_missing_pricing_marked_unknown(self):
        """4. Missing or enterprise-only pricing is marked unknown / quote-based, never invented."""
        res = self.engine.research_provider("unverified-enterprise-tool")
        report = res['report']
        self.assertIsNone(report['starting_price_inr'])
        self.assertIn(report['pricing_model'], ["quote_based", "unknown"])

    def test_05_unsupported_claims_flagged(self):
        """5. Unsupported or unverified claims flagged as needs_manual_check."""
        res = self.engine.research_provider("unverified-enterprise-tool")
        claims = res['report']['claims']
        self.assertGreater(len(claims), 0)
        self.assertTrue(any(c['research_status'] in ['needs_manual_check', 'not_found'] for c in claims))

    def test_06_claims_stored_in_db_with_expert_status_pending(self):
        """6. Claims stored in DB; expert_status is strictly 'pending' (Gemini never self-approves)."""
        res = self.engine.research_provider("telecrm")
        provider_id = res['provider_id']

        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT * FROM provider_claims WHERE provider_id = ?", (provider_id,))
        claims = cur.fetchall()
        conn.close()

        self.assertGreater(len(claims), 0)
        for cl in claims:
            self.assertEqual(cl['expert_status'], 'pending')
            self.assertIn(cl['research_status'], ['supported', 'needs_manual_check', 'pending', 'contradicted'])

    def test_07_comparison_draft_creation(self):
        """7. Creates comparison draft and stores in provider_comparisons."""
        comp = self.engine.generate_comparison_draft(
            ["telecrm", "kylas"],
            "WhatsApp sales and Tally invoicing for Indian MSMEs"
        )
        self.assertIn("comparison_id", comp)
        self.assertEqual(comp['status'], "review_pending")

        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT * FROM provider_comparisons WHERE id = ?", (comp['comparison_id'],))
        row = cur.fetchone()
        conn.close()

        self.assertIsNotNone(row)
        self.assertEqual(row['status'], 'review_pending')

    def test_08_expert_review_token_and_email_notification(self):
        """8. Automatic 48h review token created and delivered to EXPERT_EMAIL."""
        with patch.dict(os.environ, {"EXPERT_EMAIL": "satqik@gmail.com", "RESEND_API_KEY": ""}):
            comp = self.engine.generate_comparison_draft(
                ["telecrm", "kylas"],
                "Sales team automation with WhatsApp"
            )
            email_info = comp['email_notification']
            self.assertIn(email_info['delivery_status'], ['sent', 'mocked'])
            self.assertEqual(email_info['expert_email'], "satqik@gmail.com")
            self.assertIn("/review?token=", email_info['review_url'])

            # Verify token in DB
            conn = get_db_connection(self.db_path)
            cur = conn.cursor()
            cur.execute("SELECT * FROM review_tokens WHERE comparison_id = ?", (comp['comparison_id'],))
            tok = cur.fetchone()
            conn.close()

            self.assertIsNotNone(tok)
            self.assertEqual(tok['expert_email'], "satqik@gmail.com")
            self.assertIsNone(tok['used_at'])

    def test_09_duplicate_email_avoidance_and_retry(self):
        """9. Prevents duplicate review emails unless forced."""
        with patch.dict(os.environ, {"EXPERT_EMAIL": "satqik@gmail.com", "RESEND_API_KEY": ""}):
            comp = self.engine.generate_comparison_draft(["telecrm", "kylas"], "Budget CRM")
            comp_id = comp['comparison_id']

            # Manually mark sent
            conn = get_db_connection(self.db_path)
            conn.execute("UPDATE provider_comparisons SET review_email_status = 'sent' WHERE id = ?", (comp_id,))
            conn.commit()
            conn.close()

            # Second call without force_resend should skip
            res2 = self.engine.send_comparison_review_email(comp_id, "Budget CRM", {}, force_resend=False)
            self.assertEqual(res2['status'], "already_sent")

            # Force resend should send or mock
            res3 = self.engine.send_comparison_review_email(comp_id, "Budget CRM", {}, force_resend=True)
            self.assertIn(res3['delivery_status'], ['sent', 'mocked'])

    def test_10_vyohm_ownership_disclosure_preserved(self):
        """10. Wotbot.ai and Shotbot.ai carry mandatory Vyohm ownership disclosure."""
        res_wot = self.engine.research_provider("wotbot")
        self.assertTrue(res_wot['report']['vyohm_owned'])
        self.assertEqual(res_wot['report']['vyohm_disclosure'], VYOHM_DISCLOSURE_LABEL)

        res_shot = self.engine.research_provider("shotbot")
        self.assertTrue(res_shot['report']['vyohm_owned'])
        self.assertEqual(res_shot['report']['vyohm_disclosure'], VYOHM_DISCLOSURE_LABEL)

        # Standard tool has no vyohm disclosure
        res_tele = self.engine.research_provider("telecrm")
        self.assertFalse(res_tele['report']['vyohm_owned'])
        self.assertIsNone(res_tele['report']['vyohm_disclosure'])


if __name__ == "__main__":
    unittest.main()
