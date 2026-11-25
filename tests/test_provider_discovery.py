#!/usr/bin/env python3
"""
tests/test_provider_discovery.py
Unit and integration tests for Phase 3: India CRM Market Discovery Engine (Python).
"""

import os
import sys
import unittest
import sqlite3
import tempfile
import json
from pathlib import Path

# Add project root to sys.path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from engine.provider_discovery import (
    IndiaCRMDiscoveryEngine,
    ExtractedCandidate,
    normalize_domain,
    normalize_name_for_dedup,
    COMMON_NON_CRM_STOPWORDS
)

SCHEMA_PATH = Path(__file__).resolve().parent.parent / 'src' / 'db' / 'schema.sql'

class TestProviderDiscovery(unittest.TestCase):
    def setUp(self):
        # Create an isolated temporary SQLite database for testing
        self.temp_db = tempfile.NamedTemporaryFile(suffix='.db', delete=False)
        self.temp_db_path = self.temp_db.name
        self.temp_db.close()

        # Initialize schema in temp DB
        conn = sqlite3.connect(self.temp_db_path)
        with open(SCHEMA_PATH, 'r', encoding='utf-8') as f:
            conn.executescript(f.read())

        # Seed minimal providers
        conn.execute("""
            INSERT INTO providers (slug, name, official_website, category, status)
            VALUES ('telecrm', 'TeleCRM', 'https://telecrm.in', 'WhatsApp & Telecalling CRM', 'published')
        """)
        conn.execute("""
            INSERT INTO providers (slug, name, official_website, category, status)
            VALUES ('zoho-crm', 'Zoho CRM', 'https://www.zoho.com/crm/', 'Enterprise CRM', 'researched')
        """)
        conn.commit()
        conn.close()

        self.engine = IndiaCRMDiscoveryEngine(db_path=self.temp_db_path)

    def tearDown(self):
        if os.path.exists(self.temp_db_path):
            try:
                os.remove(self.temp_db_path)
            except OSError:
                pass

    # ── 1. Gemini / Heuristic Entity Extraction Tests ────────────────────────

    def test_extract_candidates_from_community_text(self):
        sample_text = "We are an Indian sales team evaluating NeoDove and SalezShark for telecalling and WhatsApp integration."
        candidates = self.engine.extract_candidates_with_gemini(sample_text, source_context="test_forum")

        names = [c.name for c in candidates]
        self.assertTrue(any("NeoDove" in n for n in names))
        self.assertTrue(any("SalezShark" in n for n in names))

        neodove = next(c for c in candidates if "NeoDove" in c.name)
        self.assertTrue(neodove.is_crm)
        self.assertTrue(neodove.whatsapp_integration)
        self.assertEqual(neodove.country_or_market, "India")

    def test_structured_candidate_pydantic_validation(self):
        # Valid candidate
        cand = ExtractedCandidate(
            name="SolidPerformers CRM",
            company_name="SolidPerformers",
            official_website="https://solidperformers.com",
            product_category="Lead Management CRM",
            short_description="Lead management platform for Indian MSMEs.",
            country_or_market="India",
            india_relevance_evidence="INR pricing and GST invoicing",
            is_crm=True,
            confidence_score=0.9,
            discovery_reason="Explicit mention in Indian CRM directory"
        )
        self.assertEqual(cand.name, "SolidPerformers CRM")
        self.assertTrue(cand.is_crm)

    # ── 2. Validation Engine Tests ───────────────────────────────────────────

    def test_validate_valid_crm_candidate(self):
        cand = ExtractedCandidate(
            name="NeoDove",
            official_website="https://neodove.com",
            product_category="Telecalling CRM",
            short_description="Telecalling platform with WhatsApp for Indian sales teams.",
            country_or_market="India",
            india_relevance_evidence="India HQ and INR pricing",
            is_crm=True,
            confidence_score=0.9,
            discovery_reason="Established Indian CRM"
        )
        status, reason = self.engine.validate_candidate(cand)
        self.assertEqual(status, "qualified")
        self.assertIsNone(reason)

    def test_validate_rejects_unrelated_software(self):
        cand = ExtractedCandidate(
            name="Generic Pure Tax Tool",
            official_website="https://taxsoftware.com",
            product_category="pure tax software",
            short_description="Accounting only and pure tax software.",
            country_or_market="India",
            is_crm=False,
            confidence_score=0.8,
            discovery_reason="Mentioned in business thread"
        )
        status, reason = self.engine.validate_candidate(cand)
        self.assertEqual(status, "rejected")
        self.assertIn("non-CRM", reason)

    def test_validate_rejects_common_stopwords_and_generic_keywords(self):
        cand = ExtractedCandidate(
            name="Software",
            official_website="https://software.com",
            product_category="Software",
            short_description="Generic software platform.",
            country_or_market="India",
            is_crm=True,
            confidence_score=0.6,
            discovery_reason="Generic word"
        )
        status, reason = self.engine.validate_candidate(cand)
        self.assertEqual(status, "rejected")
        self.assertEqual(reason, "Generic descriptor / regex false positive")

    def test_validate_rejects_false_positive_descriptors(self):
        false_positives = ["Support CRM", "Driven CRM", "Telecalling CRM", "Affordable CRM", "India\nKapture CRM"]
        for fp_name in false_positives:
            cand = ExtractedCandidate(
                name=fp_name,
                official_website="https://example.com",
                product_category="Sales & CRM Software",
                short_description="Generic description",
                country_or_market="India",
                is_crm=True,
                confidence_score=0.75,
                discovery_reason="Regex match"
            )
            status, reason = self.engine.validate_candidate(cand)
            self.assertEqual(status, "rejected", f"Expected '{fp_name}' to be rejected, got '{status}'")
            self.assertEqual(reason, "Generic descriptor / regex false positive")

    def test_validate_missing_website_routes_to_needs_review(self):
        cand = ExtractedCandidate(
            name="Unverified Local CRM",
            official_website=None,
            product_category="Sales CRM",
            short_description="Mentioned in forum without URL.",
            country_or_market="India",
            india_relevance_evidence="Used in Mumbai",
            is_crm=True,
            confidence_score=0.8,
            discovery_reason="Local vendor mention"
        )
        status, reason = self.engine.validate_candidate(cand)
        self.assertEqual(status, "needs_review")
        self.assertIn("unconfirmed or missing", reason)

    # ── 3. Deduplication Engine Tests ────────────────────────────────────────

    def test_deduplication_exact_domain_match(self):
        conn = sqlite3.connect(self.temp_db_path)
        cand = ExtractedCandidate(
            name="TeleCRM WhatsApp Calling",
            official_website="https://telecrm.in/features",
            product_category="CRM",
            short_description="TeleCRM calling platform",
            country_or_market="India",
            is_crm=True,
            confidence_score=0.9,
            discovery_reason="Found on directory"
        )
        res = self.engine.deduplicate_candidate(cand, conn)
        conn.close()

        self.assertTrue(res["is_duplicate"])
        self.assertEqual(res["duplicate_type"], "exact_domain")
        self.assertEqual(res["provider_name"], "TeleCRM")

    def test_deduplication_normalized_name_match(self):
        conn = sqlite3.connect(self.temp_db_path)
        cand = ExtractedCandidate(
            name="Zoho CRM Software India",
            official_website="https://another-domain.com",
            product_category="CRM",
            short_description="Zoho enterprise tools",
            country_or_market="India",
            is_crm=True,
            confidence_score=0.9,
            discovery_reason="Found on forum"
        )
        res = self.engine.deduplicate_candidate(cand, conn)
        conn.close()

        self.assertTrue(res["is_duplicate"])
        self.assertEqual(res["provider_name"], "Zoho CRM")

    def test_deduplication_ambiguous_company_match(self):
        conn = sqlite3.connect(self.temp_db_path)
        cand = ExtractedCandidate(
            name="Zoho Projects",
            company_name="Zoho",
            official_website="https://www.zoho.com/projects/",
            product_category="Project Management",
            short_description="Project planning software by Zoho",
            country_or_market="India",
            is_crm=True,
            confidence_score=0.8,
            discovery_reason="Found on forum"
        )
        res = self.engine.deduplicate_candidate(cand, conn)
        conn.close()

        self.assertFalse(res["is_duplicate"])
        self.assertTrue(res.get("is_ambiguous"))
        self.assertEqual(res["duplicate_type"], "shared_company")

    # ── 4. End-to-End Ingestion & Database Integrity Tests ───────────────────

    def test_ingest_candidate_creates_records_and_audit_log(self):
        cand = ExtractedCandidate(
            name="CoreCRM",
            official_website="https://corecrm.in",
            product_category="Lead & Sales CRM",
            short_description="CRM software with Tally integration for Indian businesses.",
            country_or_market="India",
            india_relevance_evidence="Offices in Delhi and Mumbai, Tally support",
            tally_integration=True,
            is_crm=True,
            confidence_score=0.9,
            discovery_reason="Discovered from SoftwareSuggest directory"
        )
        res = self.engine.ingest_candidate(
            candidate=cand,
            source_type="directory",
            source_url="https://softwaresuggest.com/corecrm",
            source_title="CoreCRM on SoftwareSuggest"
        )

        self.assertEqual(res["action"], "candidate_created")
        self.assertEqual(res["validation_status"], "qualified")
        cand_id = res["candidate_id"]

        # Check DB
        conn = sqlite3.connect(self.temp_db_path)
        cur = conn.cursor()
        cur.execute("SELECT name, validation_status, provider_id FROM discovery_candidates WHERE id = ?", (cand_id,))
        row = cur.fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row[0], "CoreCRM")
        self.assertEqual(row[1], "qualified")

        # Verify linked provider was created with status = 'discovered' (NEVER published)
        prov_id = row[2]
        self.assertIsNotNone(prov_id)
        cur.execute("SELECT name, status FROM providers WHERE id = ?", (prov_id,))
        p_row = cur.fetchone()
        self.assertIsNotNone(p_row)
        self.assertEqual(p_row[0], "CoreCRM")
        self.assertEqual(p_row[1], "discovered")  # Strictly 'discovered'

        # Verify audit log was created
        cur.execute("SELECT action FROM audit_log WHERE entity_type = 'discovery_candidate' AND entity_id = ?", (cand_id,))
        audit_row = cur.fetchone()
        self.assertIsNotNone(audit_row)
        self.assertEqual(audit_row[0], "candidate_ingested")
        conn.close()

if __name__ == '__main__':
    unittest.main()
