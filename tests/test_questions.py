import unittest
from unittest.mock import MagicMock, patch
import sqlite3
import tempfile
import os
from pathlib import Path
import sys

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))

from pydantic import ValidationError
from engine.questions import (
    GeminiQuestionEngine,
    QuestionEvaluation,
    get_db_connection
)


class TestGeminiQuestionEngine(unittest.TestCase):
    def setUp(self):
        self.temp_db = tempfile.NamedTemporaryFile(suffix='.db', delete=False)
        self.temp_db.close()
        self.db_path = Path(self.temp_db.name)
        get_db_connection(self.db_path).close()

    def tearDown(self):
        if self.db_path.exists():
            try:
                os.unlink(self.db_path)
            except OSError:
                pass

    def test_pydantic_schema_validation(self):
        """Test that QuestionEvaluation enforces strict structure and rejects malformed fields."""
        valid_data = {
            "original_question": "Does Zoho CRM support WhatsApp API?",
            "cleaned_question": "Does Zoho CRM support WhatsApp API?",
            "relevance_score": 95.0,
            "category": "HIGH_RELEVANCE",
            "indian_msme_relevance": True,
            "buyer_intent": "High commercial intent",
            "expert_value": "Requires verification of Meta API integration",
            "filtering_reason": "Directly targets Indian MSME WhatsApp requirement",
            "recommended_action": "add_to_backlog"
        }
        eval_obj = QuestionEvaluation(**valid_data)
        self.assertEqual(eval_obj.category, "HIGH_RELEVANCE")
        self.assertEqual(eval_obj.relevance_score, 95.0)

        # Incomplete / invalid data should raise ValidationError
        invalid_data = {**valid_data, "category": "INVALID_CATEGORY_NAME"}
        with self.assertRaises(ValidationError):
            QuestionEvaluation(**invalid_data)

        # Relevance score out of range should raise ValidationError
        out_of_range_data = {**valid_data, "relevance_score": 150.0}
        with self.assertRaises(ValidationError):
            QuestionEvaluation(**out_of_range_data)

    def test_mock_mode_evaluation_when_api_key_missing(self):
        """Test transparent fallback to mock mode with inference_mode='mock'."""
        with patch.dict(os.environ, {}, clear=True):
            engine = GeminiQuestionEngine(db_path=self.db_path)
            self.assertTrue(engine.is_mock)

            res = engine.evaluate_question("Best CRM for Indian small business with Tally integration?")
            self.assertEqual(res['inference_mode'], 'mock')
            self.assertEqual(res['category'], 'HIGH_RELEVANCE')
            self.assertTrue(res['indian_msme_relevance'])
            self.assertGreaterEqual(res['relevance_score'], 80.0)

    def test_spam_and_out_of_scope_filtering(self):
        """Test that spam and out-of-scope discussions are classified accurately."""
        engine = GeminiQuestionEngine(db_path=self.db_path)

        spam_res = engine.evaluate_question("Buy cheap followers and casino discount coupon")
        self.assertEqual(spam_res['category'], 'SPAM')
        self.assertEqual(spam_res['recommended_action'], 'drop')

        out_res = engine.evaluate_question("Best shader pack for Minecraft gaming PC")
        self.assertEqual(out_res['category'], 'OUT_OF_SCOPE')
        self.assertEqual(out_res['recommended_action'], 'drop')

    def test_deterministic_ranking_formula(self):
        """Test deterministic ranking prevents raw popularity from overriding relevance."""
        engine = GeminiQuestionEngine(db_path=self.db_path)

        # Question A: High relevance, moderate signal (10 votes)
        eval_high = {
            "relevance_score": 95.0,
            "indian_msme_relevance": True,
            "category": "HIGH_RELEVANCE"
        }
        rank_a = engine.calculate_ranking(eval_high, source_signal=10)

        # Question B: Low relevance, massive popularity (1000 votes)
        eval_low = {
            "relevance_score": 40.0,
            "indian_msme_relevance": False,
            "category": "LOW_RELEVANCE"
        }
        rank_b = engine.calculate_ranking(eval_low, source_signal=1000)

        # High relevance question MUST outrank popular low relevance query
        self.assertGreater(rank_a['ranking_score'], rank_b['ranking_score'])
        self.assertIn("Rank score", rank_a['ranking_explanation'])
        self.assertIn("10 community votes/points", rank_a['ranking_explanation'])

    def test_semantic_deduplication_and_human_merge(self):
        """Test that semantic near-duplicates are flagged for merge without auto-discarding."""
        engine = GeminiQuestionEngine(db_path=self.db_path)

        candidates = [
            {
                "cleaned_question": "Which CRM supports WhatsApp Business API?",
                "source": "hackernews",
                "source_id": "hn-1",
                "url": "https://hn.com/1",
                "source_signal": 20,
                "relevance_score": 90.0
            },
            {
                "cleaned_question": "Best CRM with WhatsApp Business integration in India?",
                "source": "stackexchange",
                "source_id": "se-1",
                "url": "https://se.com/1",
                "source_signal": 15,
                "relevance_score": 92.0
            },
            {
                "cleaned_question": "Can Zoho CRM export GST invoices to TallyPrime?",
                "source": "hackernews",
                "source_id": "hn-2",
                "url": "https://hn.com/2",
                "source_signal": 30,
                "relevance_score": 94.0
            }
        ]

        deduped = engine.deduplicate_questions(candidates)
        # WhatsApp questions should share a duplicate_group and be marked 'proposed_merge'
        self.assertIsNotNone(deduped[0]['duplicate_group'])
        self.assertEqual(deduped[0]['duplicate_group'], deduped[1]['duplicate_group'])
        self.assertEqual(deduped[0]['review_status'], 'proposed_merge')
        self.assertEqual(deduped[1]['review_status'], 'proposed_merge')

        # Distinct question must not be merged
        self.assertIsNone(deduped[2]['duplicate_group'])
        self.assertEqual(deduped[2]['review_status'], 'backlog')

    def test_backlog_ingestion_and_human_confirmation(self):
        """Test full backlog pipeline and human confirmation of proposed merge."""
        engine = GeminiQuestionEngine(db_path=self.db_path)

        backlog = engine.ingest_and_build_backlog(limit_per_source=3)
        self.assertGreaterEqual(len(backlog), 1)
        self.assertLessEqual(len(backlog), 10)

        # Verify persisted in database
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM editorial_backlog")
        count = cur.fetchone()[0]
        self.assertGreater(count, 0)

        # Check if any duplicate group exists to test confirm_merge
        cur.execute("SELECT duplicate_group FROM editorial_backlog WHERE duplicate_group IS NOT NULL LIMIT 1")
        row = cur.fetchone()
        if row:
            group_id = row['duplicate_group']
            merge_res = engine.confirm_merge(group_id, approved_canonical="Best CRM with WhatsApp API for India?")
            self.assertTrue(merge_res['ok'])

            cur.execute("SELECT review_status, canonical_question FROM editorial_backlog WHERE duplicate_group = ?", (group_id,))
            updated_rows = cur.fetchall()
            for r in updated_rows:
                self.assertEqual(r['review_status'], 'approved_for_drafting')
                self.assertEqual(r['canonical_question'], "Best CRM with WhatsApp API for India?")

        conn.close()


if __name__ == '__main__':
    unittest.main()
