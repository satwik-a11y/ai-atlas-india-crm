"""
tests/test_provider_research.py
Unit and integration tests for Phase 4: Deep Provider Research & Evidence Verification Engine.

Tests cover:
1. Research report generation for each of the 8 categories.
2. Granular claim extraction with all verifiable evidence fields populated.
3. Pricing and GST handling (INR preserved, no invented conversions, GST classified).
4. Indian integration classification (official WhatsApp vs unofficial, Tally native vs export).
5. AI capability classification (never mislabel basic automation as AI).
6. Contradiction and gap detection.
7. Provider lifecycle state transitions (discovered -> researched, never auto-published).
8. Expert status preservation (expert_status remains 'pending').
9. Database persistence into provider_research_reports and provider_claims.
10. Mock and heuristic fallback execution modes.
"""

import os
import tempfile
import sqlite3
import json
import unittest
from unittest.mock import patch

from engine.research import (
    GeminiResearchEngine,
    get_db_connection,
    KNOWN_INDIAN_CRM_PROFILES
)


class TestDeepProviderResearch(unittest.TestCase):
    def setUp(self):
        # Create an isolated temporary SQLite database using exact project schema
        self.temp_db_fd, self.temp_db_path = tempfile.mkstemp(suffix=".db")
        os.close(self.temp_db_fd)
        conn = sqlite3.connect(self.temp_db_path)

        schema_path = os.path.join(os.path.dirname(__file__), "..", "src", "db", "schema.sql")
        with open(schema_path, "r", encoding="utf-8") as f:
            conn.executescript(f.read())

        # Seed test providers
        conn.execute("""
            INSERT INTO providers (slug, name, official_website, category, status, research_stage)
            VALUES ('telecrm', 'TeleCRM', 'https://telecrm.in', 'WhatsApp CRM & Telecalling', 'discovered', 'not_started')
        """)
        conn.execute("""
            INSERT INTO providers (slug, name, official_website, category, status, research_stage)
            VALUES ('kylas', 'Kylas', 'https://kylas.io', 'Sales CRM for SMBs', 'discovered', 'not_started')
        """)
        conn.execute("""
            INSERT INTO providers (slug, name, official_website, category, status, research_stage)
            VALUES ('zoho-crm', 'Zoho CRM', 'https://www.zoho.com/crm/', 'Comprehensive CRM', 'discovered', 'not_started')
        """)
        conn.commit()
        conn.close()

        # Engine configured to target the test database
        self.engine = GeminiResearchEngine(db_path=self.temp_db_path)

    def tearDown(self):
        if os.path.exists(self.temp_db_path):
            try:
                os.remove(self.temp_db_path)
            except OSError:
                pass

    def test_research_report_generation_8_categories(self):
        """1. Verify report generates all 8 required categories and 15 sections."""
        res = self.engine.research_provider("telecrm", dry_run=True)
        self.assertIn("report", res)
        self.assertIn("research_report", res)
        rep = res["research_report"]

        # Check all 15 sections exist
        self.assertIn("executive_summary", rep)
        self.assertIn("company_overview", rep)
        self.assertIn("pricing_plans", rep)
        self.assertIn("crm_features", rep)
        self.assertIn("whatsapp_integration", rep)
        self.assertIn("tally_integration", rep)
        self.assertIn("ai_capabilities", rep)
        self.assertIn("security_compliance", rep)
        self.assertIn("customer_feedback", rep)
        self.assertIn("limitations_risks", rep)
        self.assertIn("competitor_comparison", rep)
        self.assertIn("evidence_references", rep)
        self.assertIn("missing_information", rep)
        self.assertIn("contradictory_information", rep)
        self.assertIn("research_completeness", rep)

        # Completeness should be >= 0.8
        self.assertGreaterEqual(rep["research_completeness"], 0.8)

    def test_granular_claim_extraction_evidence_fields(self):
        """2. Verify claim extraction populates every verifiable evidence field."""
        res = self.engine.research_provider("telecrm", dry_run=True)
        claims = res["claims"]
        self.assertGreater(len(claims), 0)

        required_fields = [
            "claim_text", "claim_category", "source_url", "source_title",
            "source_type", "evidence_text", "publication_date", "date_accessed",
            "research_method", "inference_mode", "confidence_score",
            "research_status", "expert_status"
        ]

        for claim in claims:
            for f in required_fields:
                self.assertIn(f, claim, f"Claim missing required field: {f}")
                self.assertIsNotNone(claim[f], f"Claim field {f} must not be None")
            # Evidence text must not be empty
            self.assertTrue(len(claim["evidence_text"].strip()) > 0)
            # URL must start with http
            self.assertTrue(claim["source_url"].startswith("http"))

    def test_pricing_and_gst_handling(self):
        """3. Verify INR pricing and GST classification."""
        res = self.engine.research_provider("telecrm", dry_run=True)
        pricing = res["research_report"]["pricing_plans"]

        self.assertEqual(pricing["currency"], "INR")
        self.assertEqual(pricing["starting_price_inr"], 849)
        self.assertIn("GST", pricing["gst_info"])
        self.assertEqual(pricing["free_plan_available"], False)
        self.assertTrue(len(pricing["pricing_limitations"]) > 0)

    def test_indian_business_integrations(self):
        """4. Verify classification of WhatsApp API (Meta vs unofficial) and Tally (native vs export)."""
        res = self.engine.research_provider("telecrm", dry_run=True)
        whatsapp = res["research_report"]["whatsapp_integration"]
        tally = res["research_report"]["tally_integration"]

        self.assertIn(whatsapp["type"], [
            "native_business_api", "third_party_gateway", "browser_automation", "none"
        ])
        self.assertIn(tally["type"], [
            "native", "connector", "export_only", "none"
        ])
        # TeleCRM WhatsApp is native_business_api, Tally is export_only
        self.assertEqual(whatsapp["type"], "native_business_api")
        self.assertEqual(tally["type"], "export_only")

    def test_ai_capabilities_classification(self):
        """5. Verify AI capabilities are explicitly assessed and not mislabeled."""
        res = self.engine.research_provider("telecrm", dry_run=True)
        ai_caps = res["research_report"]["ai_capabilities"]

        allowed_values = ["native", "add_on", "third_party", "not_found"]
        for key in ["lead_scoring", "chatbots", "sales_assistants", "call_analysis"]:
            self.assertIn(key, ai_caps)
            self.assertIn(ai_caps[key], allowed_values)

    def test_contradiction_and_gap_detection(self):
        """6. Verify contradiction and missing information sections."""
        res = self.engine.research_provider("kylas", dry_run=True)
        rep = res["research_report"]

        self.assertIsInstance(rep["missing_information"], list)
        self.assertIsInstance(rep["contradictory_information"], list)

    def test_lifecycle_state_transition(self):
        """7. Verify discovered -> researched transition, and status NEVER becomes published."""
        # Initial status is discovered
        conn = sqlite3.connect(self.temp_db_path)
        row = conn.execute("SELECT status, research_stage FROM providers WHERE slug = 'telecrm'").fetchone()
        self.assertEqual(row[0], "discovered")
        self.assertEqual(row[1], "not_started")
        conn.close()

        # Run research without dry-run
        self.engine.research_provider("telecrm", dry_run=False)

        # Check DB state
        conn = sqlite3.connect(self.temp_db_path)
        row = conn.execute("SELECT status, research_stage, research_completeness FROM providers WHERE slug = 'telecrm'").fetchone()
        conn.close()

        self.assertEqual(row[0], "researched")  # Transitioned to researched
        self.assertEqual(row[1], "completed")   # Stage is completed
        self.assertGreater(row[2], 0.5)         # Completeness recorded
        self.assertNotEqual(row[0], "published") # STRICT: never auto-published!

    def test_expert_status_pending_preservation(self):
        """8. Verify all saved claims strictly preserve expert_status = 'pending'."""
        self.engine.research_provider("kylas", dry_run=False)

        conn = sqlite3.connect(self.temp_db_path)
        claims = conn.execute("SELECT expert_status FROM provider_claims WHERE provider_id = 2").fetchall()
        conn.close()

        self.assertGreater(len(claims), 0)
        for c in claims:
            self.assertEqual(c[0], "pending")

    def test_database_persistence_reports_and_claims(self):
        """9. Verify reports are saved to provider_research_reports and claims to provider_claims."""
        res = self.engine.research_provider("telecrm", dry_run=False)
        self.assertEqual(res["provider_id"], 1)
        self.assertGreater(len(res["claims"]), 0)

        conn = sqlite3.connect(self.temp_db_path)
        report = conn.execute("SELECT provider_id, research_completeness, model_used, inference_mode FROM provider_research_reports WHERE provider_id = 1").fetchone()
        self.assertIsNotNone(report)
        self.assertEqual(report[0], 1)
        self.assertGreaterEqual(report[1], 0.8)

        claims_count = conn.execute("SELECT COUNT(*) FROM provider_claims WHERE provider_id = 1").fetchone()[0]
        self.assertGreaterEqual(claims_count, 3)
        conn.close()

    def test_mock_and_heuristic_fallback_modes(self):
        """10. Verify graceful fallback when Gemini API is unavailable."""
        with patch.object(self.engine, '_call_gemini_for_deep_research', return_value=None):
            res = self.engine.research_provider("telecrm", dry_run=True)
            self.assertIn("research_report", res)
            self.assertIn(res["research_report"]["inference_mode"], ["heuristic_fallback", "mock"])

    def test_configured_api_key_not_blocked_by_hardcoded_exclusion(self):
        """11. Verify a non-empty, non-mock API key is eligible for live execution."""
        with patch.dict(os.environ, {"GEMINI_API_KEY": "AIzaSyTestValidApiKey12345"}, clear=False):
            with patch("google.genai.Client", return_value=unittest.mock.MagicMock()):
                engine = GeminiResearchEngine(db_path=self.temp_db_path)
                self.assertTrue(engine.is_live, "Configured key should set is_live to True")
                self.assertFalse(engine.is_mock, "Configured key should set is_mock to False")
                self.assertIsNotNone(engine.client, "Gemini client should be initialized")

    def test_missing_api_key_prevents_live_execution(self):
        """12. Verify missing or empty API key prevents live execution and sets mock mode."""
        with patch.dict(os.environ, {"GEMINI_API_KEY": ""}, clear=False):
            engine = GeminiResearchEngine(db_path=self.temp_db_path)
            self.assertFalse(engine.is_live, "Empty key must prevent live execution")
            self.assertTrue(engine.is_mock, "Empty key must enable mock mode")
            self.assertIsNone(engine.client, "Gemini client must not be initialized")

    def test_mock_prefixed_api_key_prevents_live_execution(self):
        """13. Verify mock-prefixed API key prevents live execution."""
        with patch.dict(os.environ, {"GEMINI_API_KEY": "mock_dev_key_xyz"}, clear=False):
            engine = GeminiResearchEngine(db_path=self.temp_db_path)
            self.assertFalse(engine.is_live, "Mock-prefixed key must prevent live execution")
            self.assertTrue(engine.is_mock, "Mock-prefixed key must enable mock mode")
            self.assertIsNone(engine.client, "Gemini client must not be initialized")

    def test_gemini_model_configuration_respected(self):
        """14. Verify custom configured GEMINI_MODEL is respected."""
        with patch.dict(os.environ, {"GEMINI_MODEL": "gemini-3.8-flash"}, clear=False):
            engine = GeminiResearchEngine(db_path=self.temp_db_path)
            self.assertEqual(engine.model_name, "gemini-3.8-flash")

        with patch.dict(os.environ, {"GEMINI_MODEL": "gemini-custom-experimental"}, clear=False):
            engine = GeminiResearchEngine(db_path=self.temp_db_path)
            self.assertEqual(engine.model_name, "gemini-custom-experimental")

    def test_production_database_not_modified(self):
        """15. Verify test operations only operate on isolated test database, preserving atlas.db."""
        atlas_path = os.path.join(os.path.dirname(__file__), "..", "data", "atlas.db")
        if os.path.exists(atlas_path):
            mtime_before = os.path.getmtime(atlas_path)
            # Run research on temporary DB
            self.engine.research_provider("kylas", dry_run=False)
            mtime_after = os.path.getmtime(atlas_path)
            self.assertEqual(mtime_before, mtime_after, "Production database data/atlas.db must not be touched")


if __name__ == "__main__":
    unittest.main()
