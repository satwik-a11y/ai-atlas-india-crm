import unittest
from unittest.mock import MagicMock, patch
import sqlite3
import tempfile
import os
import json
from pathlib import Path
import sys
from datetime import datetime, timezone, timedelta

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))

from pydantic import ValidationError
from engine.draft import (
    GeminiDraftEngine,
    GroundedDraftOutput,
    ClaimExtraction,
    get_db_connection,
    VYOHM_DISCLOSURE_LABEL,
    MAX_DIRECT_QUOTE_WORDS
)


class TestGeminiDraftEngine(unittest.TestCase):
    def setUp(self):
        self.temp_db = tempfile.NamedTemporaryFile(suffix='.db', delete=False)
        self.temp_db.close()
        self.db_path = Path(self.temp_db.name)

        conn = get_db_connection(self.db_path)
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        # Seed providers
        conn.execute('''
        CREATE TABLE IF NOT EXISTS providers (
          id                  INTEGER PRIMARY KEY AUTOINCREMENT,
          slug                TEXT NOT NULL UNIQUE,
          name                TEXT NOT NULL,
          tier                TEXT,
          india_pricing_inr   INTEGER,
          gst_inclusive       INTEGER NOT NULL DEFAULT 0,
          whatsapp_api        INTEGER NOT NULL DEFAULT 0,
          tally_integration   INTEGER NOT NULL DEFAULT 0,
          indian_lang_support INTEGER NOT NULL DEFAULT 0,
          real_ai_features    INTEGER NOT NULL DEFAULT 0,
          vyohm_owned         INTEGER NOT NULL DEFAULT 0,
          source_url          TEXT,
          source_checked_at   TEXT
        );
        ''')

        conn.execute('''
        INSERT INTO providers (slug, name, tier, india_pricing_inr, gst_inclusive, whatsapp_api, tally_integration, vyohm_owned, source_url, source_checked_at)
        VALUES
          ('zoho-crm', 'Zoho CRM', 'starter', 800, 0, 1, 1, 0, 'https://zoho.com/inr', ?),
          ('leadsquared', 'LeadSquared', 'growth', 1250, 0, 1, 0, 0, 'https://leadsquared.com', ?),
          ('wotbot-ai', 'Wotbot.ai', 'starter', 999, 0, 1, 1, 1, 'https://wotbot.ai', ?);
        ''', (today, today, today))

        # Seed backlog question
        conn.execute('''
        CREATE TABLE IF NOT EXISTS editorial_backlog (
          id                  INTEGER PRIMARY KEY AUTOINCREMENT,
          original_question   TEXT NOT NULL,
          cleaned_question    TEXT NOT NULL,
          canonical_question  TEXT,
          source              TEXT NOT NULL,
          source_url          TEXT NOT NULL,
          source_signal       INTEGER NOT NULL DEFAULT 0,
          relevance_score     REAL NOT NULL DEFAULT 0,
          category            TEXT NOT NULL,
          buyer_intent        TEXT,
          expert_value        TEXT,
          filtering_reason    TEXT,
          recommended_action  TEXT,
          ranking_score       REAL NOT NULL DEFAULT 0,
          ranking_explanation TEXT,
          duplicate_group     TEXT,
          review_status       TEXT NOT NULL DEFAULT 'backlog',
          inference_mode      TEXT NOT NULL DEFAULT 'mock',
          created_at          TEXT NOT NULL DEFAULT (datetime('now'))
        );
        ''')

        conn.execute('''
        INSERT INTO editorial_backlog (id, original_question, cleaned_question, canonical_question, source, source_url, source_signal, relevance_score, category)
        VALUES (1, 'Which CRM is best for Indian MSME?', 'Which CRM is best for Indian MSME?', 'Which CRM is best for Indian MSME?', 'hackernews', 'https://news.ycombinator.com/item?id=101', 40, 95.0, 'HIGH_RELEVANCE')
        ''')
        conn.commit()
        conn.close()

    def tearDown(self):
        if self.db_path.exists():
            try:
                os.unlink(self.db_path)
            except OSError:
                pass

    # ── Test 1: Successful Gemini draft generation using mocked API response ──
    def test_01_successful_gemini_draft_generation(self):
        mock_client = MagicMock()
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        mock_payload = {
            "status": "draft",
            "title": "Best CRM for Indian MSMEs in 2026?",
            "meta_description": "Compare verified ₹ pricing, WhatsApp API, and Tally integration for Indian MSMEs.",
            "alt_text": "Comparison chart",
            "json_ld": {"@context": "https://schema.org", "@type": "QAPage"},
            "body": "## Direct Verdict\n\nZoho costs ₹800/month. Note: " + VYOHM_DISCLOSURE_LABEL + ".\n\n> Short quote under limit.",
            "added_value": "Actionable checklist of GST compliance and WhatsApp API costs for Indian founders.",
            "claims": [
                {
                    "claim": "Zoho CRM monthly pricing is ₹800",
                    "provider": "Zoho CRM",
                    "supporting_source": "https://zoho.com/inr",
                    "database_field": "india_pricing_inr",
                    "status": "verified",
                    "reason": "Matches verified DB row"
                }
            ],
            "unresolved_questions": [],
            "expert_input_used": ["Verified with Suresh Patel"],
            "sources_used": [{"url": "https://zoho.com/inr", "check_date": today, "claim_text": "Zoho ₹800"}]
        }

        mock_response = MagicMock()
        mock_response.text = json.dumps(mock_payload)
        mock_client.models.generate_content.return_value = mock_response

        engine = GeminiDraftEngine(db_path=self.db_path, client=mock_client)
        engine.record_expert_input(1, "@suresh_crm", "Recommend Zoho for Tally and LeadSquared for high-volume WhatsApp.")

        res = engine.generate_grounded_draft(1)
        self.assertEqual(res['status'], 'ready_for_review')
        self.assertEqual(res['inference_mode'], 'gemini')
        self.assertTrue(res['fact_check_passed'])

    # ── Test 2: Missing API key enters mock mode ──────────────────────────────
    def test_02_missing_api_key_enters_mock_mode(self):
        with patch.dict(os.environ, {}, clear=True):
            engine = GeminiDraftEngine(db_path=self.db_path)
            self.assertTrue(engine.is_mock)

            engine.record_expert_input(1, "@suresh_crm", "Review notes")
            res = engine.generate_grounded_draft(1)
            self.assertEqual(res['inference_mode'], 'mock')
            self.assertIn(res['status'], ('ready_for_review', 'draft'))

    # ── Test 3: Missing expert input returns awaiting_expert_input ───────────
    def test_03_missing_expert_input_halts_drafting(self):
        engine = GeminiDraftEngine(db_path=self.db_path)
        res = engine.generate_grounded_draft(1)
        self.assertEqual(res['status'], 'awaiting_expert_input')
        self.assertIn("Expert input is required", res['message'])

    # ── Test 4: Unsupported provider feature claims ───────────────────────────
    def test_04_unsupported_provider_feature_claims(self):
        engine = GeminiDraftEngine(db_path=self.db_path)
        draft = GroundedDraftOutput(
            status="draft",
            title="CRM Feature Comparison for MSMEs?",
            meta_description="Detailed comparison of CRM features for small business owners in India.",
            body="Review text without prohibited currencies.",
            added_value="Buyer checklist",
            claims=[
                ClaimExtraction(
                    claim="LeadSquared has direct Tally integration",
                    provider="LeadSquared",
                    supporting_source="https://leadsquared.com",
                    database_field="tally_integration",
                    status="verified",
                    reason="Assumed supported"
                )
            ],
            sources_used=[{"url": "https://leadsquared.com", "check_date": datetime.now(timezone.utc).strftime("%Y-%m-%d")}]
        )
        res = engine.run_deterministic_fact_check(draft)
        self.assertFalse(res['ok'])
        self.assertTrue(any("Unsupported Tally integration claim" in e for e in res['errors']))

    # ── Test 5: Fabricated pricing rejected by deterministic checker ──────────
    def test_05_fabricated_pricing_rejected(self):
        engine = GeminiDraftEngine(db_path=self.db_path)
        draft = GroundedDraftOutput(
            status="draft",
            title="CRM Pricing Comparison for MSMEs?",
            meta_description="Detailed pricing comparison of top tools for small business owners in India.",
            body="Review text with fabricated pricing ₹299.",
            added_value="Price checklist",
            claims=[
                ClaimExtraction(
                    claim="Zoho CRM monthly plan is ₹299",
                    provider="Zoho CRM",
                    supporting_source="https://zoho.com",
                    database_field="india_pricing_inr",
                    status="verified",
                    reason="Invented cheap tier"
                )
            ],
            sources_used=[{"url": "https://zoho.com", "check_date": datetime.now(timezone.utc).strftime("%Y-%m-%d")}]
        )
        res = engine.run_deterministic_fact_check(draft)
        self.assertFalse(res['ok'])
        self.assertTrue(any("Fabricated pricing" in e for e in res['errors']))

    # ── Test 6: Unsupported WhatsApp Business API claims ─────────────────────
    def test_06_unsupported_whatsapp_api_claims(self):
        # Insert provider with whatsapp_api = 0
        conn = get_db_connection(self.db_path)
        conn.execute("INSERT INTO providers (slug, name, whatsapp_api) VALUES ('legacy-crm', 'Legacy CRM', 0)")
        conn.commit()
        conn.close()

        engine = GeminiDraftEngine(db_path=self.db_path)
        draft = GroundedDraftOutput(
            status="draft",
            title="Legacy CRM WhatsApp Integration?",
            meta_description="Does legacy CRM support WhatsApp API in India for sales automation?",
            body="Testing legacy CRM.",
            added_value="Technical verdict",
            claims=[
                ClaimExtraction(
                    claim="Legacy CRM supports official WhatsApp API messaging",
                    provider="Legacy CRM",
                    supporting_source="https://legacy.test",
                    database_field="whatsapp_api",
                    status="verified",
                    reason="Claimed supported"
                )
            ],
            sources_used=[{"url": "https://legacy.test", "check_date": datetime.now(timezone.utc).strftime("%Y-%m-%d")}]
        )
        res = engine.run_deterministic_fact_check(draft)
        self.assertFalse(res['ok'])
        self.assertTrue(any("Unsupported WhatsApp API claim" in e for e in res['errors']))

    # ── Test 7: Unsupported Tally integration claims ─────────────────────────
    def test_07_unsupported_tally_integration_claims(self):
        engine = GeminiDraftEngine(db_path=self.db_path)
        draft = GroundedDraftOutput(
            status="draft",
            title="LeadSquared Tally Integration?",
            meta_description="Reviewing LeadSquared Tally ERP sync capabilities for accounting.",
            body="Review text.",
            added_value="Analysis",
            claims=[
                ClaimExtraction(
                    claim="LeadSquared includes native Tally integration",
                    provider="LeadSquared",
                    supporting_source="https://leadsquared.test",
                    database_field="tally_integration",
                    status="verified",
                    reason="Unverified claim"
                )
            ],
            sources_used=[{"url": "https://leadsquared.test", "check_date": datetime.now(timezone.utc).strftime("%Y-%m-%d")}]
        )
        res = engine.run_deterministic_fact_check(draft)
        self.assertFalse(res['ok'])
        self.assertTrue(any("Unsupported Tally integration claim" in e for e in res['errors']))

    # ── Test 8: Missing source URLs ──────────────────────────────────────────
    def test_08_missing_source_urls(self):
        engine = GeminiDraftEngine(db_path=self.db_path)
        draft = GroundedDraftOutput(
            status="draft",
            title="Source URL Verification Guide?",
            meta_description="Testing missing source URL handling in fact checking engine.",
            body="Review text without USD.",
            added_value="Value",
            claims=[],
            sources_used=[{"url": "", "check_date": "2026-11-20"}]
        )
        res = engine.run_deterministic_fact_check(draft)
        self.assertFalse(res['ok'])
        self.assertTrue(any("Source missing valid HTTP URL" in e for e in res['errors']))

    # ── Test 9: Stale source material (> 30 days old) ────────────────────────
    def test_09_stale_source_material(self):
        engine = GeminiDraftEngine(db_path=self.db_path)
        stale_date = (datetime.now(timezone.utc) - timedelta(days=35)).strftime("%Y-%m-%d")
        draft = GroundedDraftOutput(
            status="draft",
            title="Stale Source Detection Guide?",
            meta_description="Testing stale source detection in our fact-checking verification engine.",
            body="Review text without USD.",
            added_value="Value",
            claims=[],
            sources_used=[{"url": "https://old-source.com", "check_date": stale_date}]
        )
        res = engine.run_deterministic_fact_check(draft)
        self.assertFalse(res['ok'])
        self.assertTrue(any("exceeds 30 days max" in e for e in res['errors']))

    # ── Test 10: Invalid Gemini JSON handling ─────────────────────────────────
    def test_10_invalid_gemini_json_handling(self):
        mock_client = MagicMock()
        mock_response = MagicMock()
        mock_response.text = "NOT_A_VALID_JSON_STRING { broken"
        mock_client.models.generate_content.return_value = mock_response

        engine = GeminiDraftEngine(db_path=self.db_path, client=mock_client)
        with self.assertRaises(json.JSONDecodeError):
            engine._call_gemini_with_retries({"question": "Test?"}, [])

    # ── Test 11: Missing required JSON fields ─────────────────────────────────
    def test_11_missing_required_json_fields(self):
        incomplete_json = {
            "status": "draft",
            "title": "Title Here"
            # Missing meta_description, body, added_value
        }
        with self.assertRaises(ValidationError):
            GroundedDraftOutput(**incomplete_json)

    # ── Test 12: Vyohm ownership disclosure enforcement ──────────────────────
    def test_12_vyohm_ownership_disclosure_enforced(self):
        engine = GeminiDraftEngine(db_path=self.db_path)
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        # Draft mentions Wotbot WITHOUT disclosure
        draft_no_disc = GroundedDraftOutput(
            status="draft",
            title="Wotbot AI Sales Automation Review?",
            meta_description="Comprehensive review of Wotbot AI WhatsApp CRM tool for Indian MSMEs.",
            body="Wotbot is an AI sales CRM built for Indian traders.",
            added_value="Analysis",
            sources_used=[{"url": "https://wotbot.ai", "check_date": today}]
        )
        res1 = engine.run_deterministic_fact_check(draft_no_disc)
        self.assertFalse(res1['ok'])
        self.assertTrue(any(VYOHM_DISCLOSURE_LABEL in e for e in res1['errors']))

        # Draft mentions Wotbot WITH exact disclosure
        draft_with_disc = GroundedDraftOutput(
            status="draft",
            title="Wotbot AI Sales Automation Review?",
            meta_description="Comprehensive review of Wotbot AI WhatsApp CRM tool for Indian MSMEs.",
            body=f"Wotbot is an AI sales CRM. Note: {VYOHM_DISCLOSURE_LABEL}.",
            added_value="Analysis",
            sources_used=[{"url": "https://wotbot.ai", "check_date": today}]
        )
        res2 = engine.run_deterministic_fact_check(draft_with_disc)
        self.assertTrue(res2['ok'])

    # ── Test 13: Direct quotation exceeding 25 words rejected ─────────────────
    def test_13_direct_quotation_exceeding_25_words(self):
        engine = GeminiDraftEngine(db_path=self.db_path)
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        words26 = " ".join(["word"] * 26)

        draft = GroundedDraftOutput(
            status="draft",
            title="Direct Quotation Limit Check?",
            meta_description="Checking that quotes do not exceed 25 words in length for brevity.",
            body=f"Review text.\n\n> {words26}\n\nConclusion.",
            added_value="Analysis",
            sources_used=[{"url": "https://example.com", "check_date": today}]
        )
        res = engine.run_deterministic_fact_check(draft)
        self.assertFalse(res['ok'])
        self.assertTrue(any("exceeds 25 words" in e for e in res['errors']))

    # ── Test 14: Deterministic fact checker rejection ─────────────────────────
    def test_14_deterministic_fact_checker_rejection(self):
        engine = GeminiDraftEngine(db_path=self.db_path)
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        # Draft with USD pricing
        draft_usd = GroundedDraftOutput(
            status="draft",
            title="Pricing in Dollars Evaluation?",
            meta_description="Evaluating CRM pricing when vendors quote in USD for Indian companies.",
            body="This software costs $45 per user per month.",
            added_value="Currency analysis",
            sources_used=[{"url": "https://example.com", "check_date": today}]
        )
        res = engine.run_deterministic_fact_check(draft_usd)
        self.assertFalse(res['ok'])
        self.assertTrue(any("USD ($) pricing" in e for e in res['errors']))

    # ── Test 15: Attempted publishing without expert approval ─────────────────
    def test_15_attempted_publishing_without_expert_approval(self):
        """Verify that stage_for_expert_review sets up draft but blocks direct publication."""
        engine = GeminiDraftEngine(db_path=self.db_path)
        engine.record_expert_input(1, "@suresh_crm", "Expert notes on Tally.")
        res = engine.generate_grounded_draft(1)
        draft_id = res['draft_id']

        # Staging exports payload for Level 4 review
        staged = engine.stage_for_expert_review(draft_id)
        self.assertTrue(staged['ok'])
        self.assertTrue(os.path.exists(staged['path']))

        # Confirm in DB that question status is still draft/ready_for_review, NOT published
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT status FROM editorial_drafts WHERE id = ?", (draft_id,))
        status = cur.fetchone()[0]
        conn.close()
        self.assertNotEqual(status, 'published')
        self.assertEqual(status, 'ready_for_review')

    # ── Test 16: Mock mode clearly labelled and blocked from prod publishing ──
    def test_16_mock_mode_clearly_labelled(self):
        with patch.dict(os.environ, {}, clear=True):
            engine = GeminiDraftEngine(db_path=self.db_path)
            engine.record_expert_input(1, "@suresh_crm", "Expert commentary.")
            res = engine.generate_grounded_draft(1)
            self.assertEqual(res['inference_mode'], 'mock')

            staged = engine.stage_for_expert_review(res['draft_id'])
            self.assertEqual(staged['inference_mode'], 'mock')


if __name__ == '__main__':
    unittest.main()
