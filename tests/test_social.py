import unittest
from unittest.mock import MagicMock, patch
import sqlite3
import tempfile
import os
from pathlib import Path
import sys

# Ensure repository root is on sys.path
ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))

from engine.social import BlueskySocialEngine, get_db_connection, MAX_BLUESKY_POST_LENGTH


class TestBlueskySocialEngine(unittest.TestCase):
    def setUp(self):
        # Create a temporary SQLite database for each test
        self.temp_db = tempfile.NamedTemporaryFile(suffix='.db', delete=False)
        self.temp_db.close()
        self.db_path = Path(self.temp_db.name)

        # Initialize schema and seed a sample question
        conn = get_db_connection(self.db_path)
        conn.execute('''
            CREATE TABLE IF NOT EXISTS questions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                slug TEXT UNIQUE NOT NULL,
                title TEXT NOT NULL,
                category TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                published_at TEXT
            );
        ''')
        conn.execute('''
            CREATE TABLE IF NOT EXISTS audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                entity_type TEXT NOT NULL,
                entity_id INTEGER NOT NULL,
                action TEXT NOT NULL,
                diff_json TEXT,
                actor TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
        ''')
        conn.execute('''
            INSERT INTO questions (id, slug, title, category, status)
            VALUES (1, 'best-crm-for-indian-msme', 'Which CRM is best for Indian MSMEs?', 'CRM', 'published')
        ''')
        conn.commit()
        conn.close()

    def tearDown(self):
        if self.db_path.exists():
            try:
                os.unlink(self.db_path)
            except OSError:
                pass

    def test_post_generation_and_character_limit(self):
        """Test post generation produces valid text < 300 chars with URL."""
        mock_client = MagicMock()
        engine = BlueskySocialEngine(db_path=self.db_path, client=mock_client)

        res = engine.generate_post_for_published_question(1)
        self.assertTrue(res['ok'])
        self.assertIn("https://crm.aiatlasindia.com/questions/best-crm-for-indian-msme.html", res['text'])
        self.assertLessEqual(len(res['text']), MAX_BLUESKY_POST_LENGTH)

        # Verify queued in database
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT status, post_type FROM social_queue WHERE question_id = 1")
        row = cur.fetchone()
        conn.close()
        self.assertIsNotNone(row)
        self.assertEqual(row['status'], 'queued')
        self.assertEqual(row['post_type'], 'post')

    def test_duplicate_prevention(self):
        """Test that queueing a post for the same question twice is prevented."""
        mock_client = MagicMock()
        engine = BlueskySocialEngine(db_path=self.db_path, client=mock_client)

        first = engine.generate_post_for_published_question(1)
        self.assertTrue(first['ok'])

        # Second attempt should be prevented
        second = engine.generate_post_for_published_question(1)
        self.assertFalse(second['ok'])
        self.assertEqual(second['reason'], 'duplicate_prevented')

    def test_mock_mode_when_credentials_missing(self):
        """Test mock mode fallback when BLUESKY credentials are not provided."""
        with patch.dict(os.environ, {}, clear=True):
            engine = BlueskySocialEngine(db_path=self.db_path)
            self.assertTrue(engine.is_mock)

            engine.generate_post_for_published_question(1)
            results = engine.publish_queued_posts()
            self.assertEqual(len(results), 1)
            self.assertEqual(results[0]['mode'], 'mock')
            self.assertEqual(results[0]['status'], 'posted')
            self.assertIn('at://did:plc:mock/', results[0]['uri'])

    def test_successful_and_failed_publication(self):
        """Test sending post via client: success updates to posted, failure marks failed."""
        mock_client = MagicMock()
        mock_response = MagicMock()
        mock_response.uri = 'at://did:plc:123/app.bsky.feed.post/3k1'
        mock_response.cid = 'bafyreibskycid3k1'
        mock_client.send_post.return_value = mock_response

        engine = BlueskySocialEngine(db_path=self.db_path, client=mock_client)
        engine.generate_post_for_published_question(1)

        # Successful publish
        res = engine.publish_queued_posts()
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]['status'], 'posted')
        self.assertEqual(res[0]['uri'], 'at://did:plc:123/app.bsky.feed.post/3k1')

        # Test failure case
        conn = get_db_connection(self.db_path)
        conn.execute("INSERT INTO social_queue (question_id, post_type, text, status) VALUES (2, 'post', 'Failing test', 'queued')")
        conn.commit()
        conn.close()

        mock_client.send_post.side_effect = Exception("AT Protocol Network Error")
        fail_res = engine.publish_queued_posts()
        self.assertEqual(len(fail_res), 1)
        self.assertEqual(fail_res[0]['status'], 'failed')

    def test_fetching_replies_and_mentions_and_drafting_responses(self):
        """Test fetching mentions, drafting AI suggested responses, and data minimization."""
        mock_client = MagicMock()
        engine = BlueskySocialEngine(db_path=self.db_path, client=mock_client)

        sample_notifications = [
            {
                "author_handle": "founder_raj.bsky.social",
                "text": "Does LeadSquared support GST invoicing directly?",
                "uri": "at://did:plc:raj456/app.bsky.feed.post/notif01",
                "cid": "bafyreirajnotif01",
                "root_uri": "at://did:plc:raj456/app.bsky.feed.post/root00",
                "root_cid": "bafyreiroot00cid"
            }
        ]

        added = engine.fetch_replies_and_mentions(mock_notifications=sample_notifications)
        self.assertEqual(len(added), 1)
        self.assertEqual(added[0]['handle'], "founder_raj.bsky.social")
        self.assertIn("@founder_raj.bsky.social", added[0]['suggested_reply'])

        # Verify data minimization & pending_approval status in DB
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT status, target_handle, target_uri, root_uri, text FROM social_queue WHERE target_handle = 'founder_raj.bsky.social'")
        row = cur.fetchone()
        conn.close()

        self.assertIsNotNone(row)
        self.assertEqual(row['status'], 'pending_approval')
        self.assertEqual(row['target_handle'], 'founder_raj.bsky.social')
        self.assertEqual(row['target_uri'], 'at://did:plc:raj456/app.bsky.feed.post/notif01')
        self.assertEqual(row['root_uri'], 'at://did:plc:raj456/app.bsky.feed.post/root00')

    def test_approval_required_before_sending_replies(self):
        """Test that replies are NEVER sent without explicit human approval."""
        mock_client = MagicMock()
        engine = BlueskySocialEngine(db_path=self.db_path, client=mock_client)

        sample_notifications = [
            {
                "author_handle": "founder_raj.bsky.social",
                "text": "Question about Zoho?",
                "uri": "at://did:plc:raj456/app.bsky.feed.post/notif02",
                "cid": "bafyreirajnotif02",
                "root_uri": "at://did:plc:raj456/app.bsky.feed.post/notif02",
                "root_cid": "bafyreirajnotif02"
            }
        ]
        added = engine.fetch_replies_and_mentions(mock_notifications=sample_notifications)
        reply_id = added[0]['id']

        # Attempt to send without approval -> 0 sent
        unapproved_sent = engine.send_approved_replies()
        self.assertEqual(len(unapproved_sent), 0)
        mock_client.send_post.assert_not_called()

        # Explicitly approve
        approval_res = engine.approve_reply(reply_id, approver_handle="@vyohm_editor")
        self.assertTrue(approval_res['ok'])
        self.assertEqual(approval_res['status'], 'approved')

        # Now send
        mock_response = MagicMock()
        mock_response.uri = 'at://did:plc:123/app.bsky.feed.post/replysent'
        mock_response.cid = 'bafyreireplysentcid'
        mock_client.send_post.return_value = mock_response

        approved_sent = engine.send_approved_replies()
        self.assertEqual(len(approved_sent), 1)
        self.assertEqual(approved_sent[0]['status'], 'posted')
        mock_client.send_post.assert_called_once()

    def test_reply_threading_parameters(self):
        """Test that sending reply constructs ReplyRef with parent and root references."""
        mock_client = MagicMock()
        engine = BlueskySocialEngine(db_path=self.db_path, client=mock_client)

        conn = get_db_connection(self.db_path)
        conn.execute('''
            INSERT INTO social_queue (
                post_type, text, target_handle, target_uri, target_cid, root_uri, root_cid, status, approved_by, approved_at
            ) VALUES (
                'reply', '@test reply text', 'test.bsky.social',
                'at://did:plc:test/app.bsky.feed.post/p1', 'cid_p1',
                'at://did:plc:test/app.bsky.feed.post/root1', 'cid_root1',
                'approved', 'human_reviewer', datetime('now')
            )
        ''')
        conn.commit()
        conn.close()

        mock_response = MagicMock()
        mock_response.uri = 'at://did:plc:me/app.bsky.feed.post/r1'
        mock_response.cid = 'cid_r1'
        mock_client.send_post.return_value = mock_response

        engine.send_approved_replies()
        self.assertTrue(mock_client.send_post.called)
        _, kwargs = mock_client.send_post.call_args
        self.assertIn('reply_to', kwargs)
        reply_ref = kwargs['reply_to']
        self.assertEqual(reply_ref.parent.uri, 'at://did:plc:test/app.bsky.feed.post/p1')
        self.assertEqual(reply_ref.root.uri, 'at://did:plc:test/app.bsky.feed.post/root1')

    def test_strict_safety_restrictions(self):
        """Test that automated follows, likes, reposts, and DMs raise NotImplementedError."""
        engine = BlueskySocialEngine(db_path=self.db_path)

        with self.assertRaises(NotImplementedError):
            engine.auto_follow("someone.bsky.social")

        with self.assertRaises(NotImplementedError):
            engine.auto_like("at://uri")

        with self.assertRaises(NotImplementedError):
            engine.auto_repost("at://uri")

        with self.assertRaises(NotImplementedError):
            engine.auto_dm("someone.bsky.social", "hello")

    def test_purge_all_social_data(self):
        """Test purge command completely clears social_queue and social_posts and records audit log."""
        engine = BlueskySocialEngine(db_path=self.db_path)
        engine.generate_post_for_published_question(1)
        engine.publish_queued_posts()

        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM social_posts")
        self.assertGreater(cur.fetchone()[0], 0)
        conn.close()

        purge_res = engine.purge_all_social_data()
        self.assertTrue(purge_res['ok'])

        # Verify completely empty
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM social_queue")
        self.assertEqual(cur.fetchone()[0], 0)
        cur.execute("SELECT COUNT(*) FROM social_posts")
        self.assertEqual(cur.fetchone()[0], 0)

        # Verify audit log
        cur.execute("SELECT action, actor FROM audit_log WHERE entity_type = 'social_engine'")
        audit = cur.fetchone()
        conn.close()
        self.assertIsNotNone(audit)
        self.assertEqual(audit['action'], 'purge_social_data')


if __name__ == '__main__':
    unittest.main()
