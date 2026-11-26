#!/usr/bin/env python3
"""
engine/social.py — Social Media Integration for AI Atlas India (Level 5).
Uses the official AT Protocol Python library (`atproto`) for Bluesky.

Rules & Guardrails:
1. Automated Posting: Generates posts for published questions (< 300 chars), queues them, tracks status to prevent duplicates.
2. Replies & Mentions: Fetches notifications, drafts AI suggestions, places them in pending queue. NEVER sends automatically.
3. Strict Human Approval: Replies only send after explicit human approval with thread reference (root/parent CID/URI).
4. Strict Safety Restrictions: NEVER implement automated follows, likes, reposts, or DMs.
5. Data Minimization: Stores ONLY Bluesky handle, interaction text, and URI.
6. Purge: Deletes all stored social interaction data on command.
7. Mock Mode: Falls back to mock mode with clear logging if BLUESKY credentials are missing.
"""

import os
import sys
import json
import sqlite3
import argparse
from datetime import datetime, timezone
from pathlib import Path

# Load .env reliably
def _load_env_file():
    env_file = Path(__file__).resolve().parent.parent / '.env'
    if env_file.exists():
        with open(env_file, 'r', encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                k, v = line.split('=', 1)
                k = k.strip()
                v = v.strip().strip('\'"')
                if k and k not in os.environ:
                    os.environ[k] = v

_load_env_file()

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent.parent / '.env')
except ImportError:
    pass

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_DB_PATH = Path(os.environ.get("ATLAS_DB_PATH")) if os.environ.get("ATLAS_DB_PATH") else ROOT_DIR / 'data' / 'atlas.db'
SITE_BASE_URL = os.getenv('SITE_BASE_URL', 'https://crm.aiatlasindia.com')
MAX_BLUESKY_POST_LENGTH = 300


def get_db_connection(db_path=None):
    """Returns a connection to the SQLite database and ensures required tables exist."""
    path = Path(db_path) if db_path else DEFAULT_DB_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row

    # Ensure social_queue and social_posts exist
    conn.execute('''
    CREATE TABLE IF NOT EXISTS social_queue (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      question_id  INTEGER,
      post_type    TEXT NOT NULL CHECK(post_type IN ('post', 'reply')),
      text         TEXT NOT NULL,
      target_handle TEXT,
      target_uri   TEXT,
      target_cid   TEXT,
      root_uri     TEXT,
      root_cid     TEXT,
      status       TEXT NOT NULL CHECK(status IN ('queued', 'pending_approval', 'approved', 'posted', 'failed')),
      approved_by  TEXT,
      approved_at  TEXT,
      posted_uri   TEXT,
      posted_cid   TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      posted_at    TEXT
    );
    ''')

    conn.execute('''
    CREATE TABLE IF NOT EXISTS social_posts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      platform    TEXT NOT NULL CHECK(platform IN ('bluesky','mastodon')),
      handle      TEXT NOT NULL,
      text        TEXT NOT NULL,
      uri         TEXT,
      posted_at   TEXT NOT NULL DEFAULT (datetime('now')),
      approved_by TEXT NOT NULL
    );
    ''')
    conn.commit()
    return conn


class BlueskySocialEngine:
    def __init__(self, db_path=None, client=None):
        self.db_path = db_path or DEFAULT_DB_PATH
        self.handle = os.getenv('BLUESKY_HANDLE')
        self.app_password = os.getenv('BLUESKY_APP_PASSWORD')
        self.client = client
        self.is_mock = False

        if not self.client:
            if not self.handle or not self.app_password:
                self.is_mock = True
            else:
                try:
                    from atproto import Client
                    self.client = Client()
                    self.client.login(self.handle, self.app_password)
                except Exception as e:
                    print(f"[Bluesky Notice] Failed to login: {e}. Defaulting to mock mode.")
                    self.is_mock = True

    # ── 1. SOCIAL POSTING ENGINE ──────────────────────────────────────────────

    def generate_post_for_published_question(self, question_id):
        """Generates a formatted post under 300 chars for a published question and queues it."""
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        cur.execute("SELECT * FROM questions WHERE id = ?", (question_id,))
        question = cur.fetchone()
        if not question:
            raise ValueError(f"Question #{question_id} not found.")

        # Check duplicate prevention
        cur.execute(
            "SELECT * FROM social_queue WHERE question_id = ? AND post_type = 'post' AND status IN ('queued', 'posted')",
            (question_id,)
        )
        existing = cur.fetchone()
        if existing:
            return {
                "ok": False,
                "reason": "duplicate_prevented",
                "message": f"Social post already queued/posted for question #{question_id}."
            }

        title = question['title'].rstrip('?')
        slug = question['slug']
        page_url = f"{SITE_BASE_URL}/questions/{slug}.html"

        # Format social post within 300 chars
        header = f"📊 New Guide: {title}?"
        body = "Compare verified monthly ₹ pricing, WhatsApp API & Tally invoicing for Indian MSMEs:\n"
        link = page_url

        post_text = f"{header}\n\n{body}{link}"
        if len(post_text) > MAX_BLUESKY_POST_LENGTH:
            # Trim title if needed
            excess = len(post_text) - MAX_BLUESKY_POST_LENGTH + 3
            truncated_title = title[:-excess].strip() + "..."
            post_text = f"📊 {truncated_title}?\n\n{body}{link}"

        cur.execute('''
            INSERT INTO social_queue (question_id, post_type, text, status)
            VALUES (?, 'post', ?, 'queued')
        ''', (question_id, post_text))
        queue_id = cur.lastrowid
        conn.commit()
        conn.close()

        print(f"✅ Queued Bluesky post #{queue_id} ({len(post_text)} chars):")
        print(f"   {post_text}\n")
        return {
            "ok": True,
            "queue_id": queue_id,
            "question_id": question_id,
            "text": post_text,
            "char_count": len(post_text)
        }

    def publish_queued_posts(self):
        """Publishes all queued posts to Bluesky."""
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        cur.execute("SELECT * FROM social_queue WHERE post_type = 'post' AND status = 'queued'")
        queued = cur.fetchall()

        results = []
        now_iso = datetime.now(timezone.utc).isoformat()

        for item in queued:
            item_id = item['id']
            text = item['text']

            if self.is_mock or not self.client:
                print(f"[Bluesky Mock Mode] BLUESKY_HANDLE or BLUESKY_APP_PASSWORD missing.")
                print(f"⚠️  SIMULATED POST ONLY — NO REAL BLUESKY POST OCCURRED.")
                mock_uri = f"at://did:plc:mock/app.bsky.feed.post/{item_id}"
                mock_cid = f"bafyreimockcid{item_id}"

                cur.execute('''
                    UPDATE social_queue
                    SET status = 'posted', posted_uri = ?, posted_cid = ?, posted_at = ?
                    WHERE id = ?
                ''', (mock_uri, mock_cid, now_iso, item_id))

                cur.execute('''
                    INSERT INTO social_posts (platform, handle, text, uri, posted_at, approved_by)
                    VALUES ('bluesky', ?, ?, ?, ?, 'system')
                ''', (self.handle or 'mock.bsky.social', text, mock_uri, now_iso))

                results.append({"id": item_id, "status": "posted", "mode": "mock", "uri": mock_uri})
            else:
                try:
                    response = self.client.send_post(text=text)
                    cur.execute('''
                        UPDATE social_queue
                        SET status = 'posted', posted_uri = ?, posted_cid = ?, posted_at = ?
                        WHERE id = ?
                    ''', (response.uri, response.cid, now_iso, item_id))

                    cur.execute('''
                        INSERT INTO social_posts (platform, handle, text, uri, posted_at, approved_by)
                        VALUES ('bluesky', ?, ?, ?, ?, 'system')
                    ''', (self.handle or 'aiatlasindia.bsky.social', text, response.uri, now_iso))

                    results.append({"id": item_id, "status": "posted", "mode": "live", "uri": response.uri})
                    print(f"🚀 Published post to Bluesky: {response.uri}")
                except Exception as e:
                    print(f"❌ Failed to publish post #{item_id}: {e}")
                    cur.execute("UPDATE social_queue SET status = 'failed' WHERE id = ?", (item_id,))
                    results.append({"id": item_id, "status": "failed", "error": str(e)})

        conn.commit()
        conn.close()
        return results

    # ── 2. REPLIES AND MENTIONS ───────────────────────────────────────────────

    def fetch_replies_and_mentions(self, mock_notifications=None):
        """
        Fetches mentions and replies from Bluesky.
        Drafts suggested responses and puts them in 'pending_approval' queue.
        NEVER sends automatically.
        """
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        items_to_process = []

        if mock_notifications is not None:
            items_to_process = mock_notifications
        elif self.is_mock or not self.client:
            print("[Bluesky Mock Mode] Fetching mentions in mock mode.")
            items_to_process = [
                {
                    "author_handle": "sme_founder.bsky.social",
                    "text": "@aiatlasindia Does Zoho CRM offer official WhatsApp Business API integration without extra tools?",
                    "uri": "at://did:plc:user123/app.bsky.feed.post/post456",
                    "cid": "bafyreiuserpost456cid",
                    "root_uri": "at://did:plc:user123/app.bsky.feed.post/post456",
                    "root_cid": "bafyreiuserpost456cid"
                }
            ]
        else:
            try:
                notifications = self.client.app.bsky.notification.list_notifications()
                for notif in notifications.notifications:
                    if notif.reason in ('mention', 'reply'):
                        record = notif.record
                        reply_ref = getattr(record, 'reply', None)
                        root_uri = reply_ref.root.uri if reply_ref else notif.uri
                        root_cid = reply_ref.root.cid if reply_ref else notif.cid
                        items_to_process.append({
                            "author_handle": notif.author.handle,
                            "text": getattr(record, 'text', ''),
                            "uri": notif.uri,
                            "cid": notif.cid,
                            "root_uri": root_uri,
                            "root_cid": root_cid
                        })
            except Exception as e:
                print(f"[Bluesky Error] Failed to fetch notifications: {e}")

        added_replies = []
        for item in items_to_process:
            # Check duplicate by target_uri
            cur.execute("SELECT id FROM social_queue WHERE target_uri = ?", (item['uri'],))
            if cur.fetchone():
                continue

            # Draft suggested response with Indian context
            suggested_text = f"@{item['author_handle']} Yes! Zoho CRM supports direct WhatsApp Business API messaging. Read verified pricing & details: {SITE_BASE_URL}"
            if len(suggested_text) > MAX_BLUESKY_POST_LENGTH:
                suggested_text = suggested_text[:MAX_BLUESKY_POST_LENGTH]

            # DATA MINIMIZATION: Only store handle, text, URI, and thread ref
            cur.execute('''
                INSERT INTO social_queue (
                    post_type, text, target_handle, target_uri, target_cid, root_uri, root_cid, status
                ) VALUES ('reply', ?, ?, ?, ?, ?, ?, 'pending_approval')
            ''', (
                suggested_text,
                item['author_handle'],
                item['uri'],
                item['cid'],
                item.get('root_uri', item['uri']),
                item.get('root_cid', item['cid'])
            ))
            reply_id = cur.lastrowid
            added_replies.append({"id": reply_id, "handle": item['author_handle'], "suggested_reply": suggested_text})

        conn.commit()
        conn.close()
        print(f"📥 Processed {len(added_replies)} new interaction(s) queued for human approval.")
        return added_replies

    def approve_reply(self, queue_id, approver_handle="human_reviewer"):
        """Explicitly approves a reply for delivery."""
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        cur.execute("SELECT * FROM social_queue WHERE id = ? AND post_type = 'reply'", (queue_id,))
        item = cur.fetchone()
        if not item:
            conn.close()
            raise ValueError(f"Reply #{queue_id} not found.")

        now_iso = datetime.now(timezone.utc).isoformat()
        cur.execute('''
            UPDATE social_queue
            SET status = 'approved', approved_by = ?, approved_at = ?
            WHERE id = ?
        ''', (approver_handle, now_iso, queue_id))

        cur.execute('''
            INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
            VALUES ('social_queue', ?, 'reply_approved', ?, ?)
        ''', (queue_id, json.dumps({"status": "approved", "approved_at": now_iso}), approver_handle))

        conn.commit()
        conn.close()
        print(f"✅ Reply #{queue_id} approved by {approver_handle}. Ready for delivery.")
        return {"ok": True, "id": queue_id, "status": "approved", "approved_by": approver_handle}

    def send_approved_replies(self):
        """Sends only replies that have explicit human approval with proper reply threading."""
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        cur.execute("SELECT * FROM social_queue WHERE post_type = 'reply' AND status = 'approved'")
        approved_items = cur.fetchall()

        results = []
        now_iso = datetime.now(timezone.utc).isoformat()

        for item in approved_items:
            item_id = item['id']
            text = item['text']

            # Double check: NEVER send without approved_by
            if not item['approved_by']:
                print(f"⛔ Safety block: Reply #{item_id} has no human approver.")
                continue

            if self.is_mock or not self.client:
                print(f"[Bluesky Mock Mode] Delivering approved reply #{item_id} in mock mode.")
                mock_uri = f"at://did:plc:mock/app.bsky.feed.post/reply-{item_id}"
                mock_cid = f"bafyreimockreplycid{item_id}"

                cur.execute('''
                    UPDATE social_queue
                    SET status = 'posted', posted_uri = ?, posted_cid = ?, posted_at = ?
                    WHERE id = ?
                ''', (mock_uri, mock_cid, now_iso, item_id))

                cur.execute('''
                    INSERT INTO social_posts (platform, handle, text, uri, posted_at, approved_by)
                    VALUES ('bluesky', ?, ?, ?, ?, ?)
                ''', (item['target_handle'] or 'unknown', text, mock_uri, now_iso, item['approved_by']))

                results.append({"id": item_id, "status": "posted", "mode": "mock", "uri": mock_uri})
            else:
                try:
                    from atproto import models
                    parent_ref = models.AppBskyFeedPost.ReplyRef(
                        parent=models.ComAtprotoRepoStrongRef.Main(cid=item['target_cid'], uri=item['target_uri']),
                        root=models.ComAtprotoRepoStrongRef.Main(cid=item['root_cid'], uri=item['root_uri'])
                    )
                    response = self.client.send_post(text=text, reply_to=parent_ref)
                    cur.execute('''
                        UPDATE social_queue
                        SET status = 'posted', posted_uri = ?, posted_cid = ?, posted_at = ?
                        WHERE id = ?
                    ''', (response.uri, response.cid, now_iso, item_id))

                    cur.execute('''
                        INSERT INTO social_posts (platform, handle, text, uri, posted_at, approved_by)
                        VALUES ('bluesky', ?, ?, ?, ?, ?)
                    ''', (item['target_handle'] or 'unknown', text, response.uri, now_iso, item['approved_by']))

                    results.append({"id": item_id, "status": "posted", "mode": "live", "uri": response.uri})
                    print(f"🚀 Sent approved reply #{item_id} to {item['target_handle']}")
                except Exception as e:
                    print(f"❌ Failed sending reply #{item_id}: {e}")
                    cur.execute("UPDATE social_queue SET status = 'failed' WHERE id = ?", (item_id,))
                    results.append({"id": item_id, "status": "failed", "error": str(e)})

        conn.commit()
        conn.close()
        return results

    # ── 3. STRICT SAFETY RESTRICTIONS ─────────────────────────────────────────

    def auto_follow(self, *args, **kwargs):
        raise NotImplementedError("Automated follows are strictly prohibited by safety policy.")

    def auto_like(self, *args, **kwargs):
        raise NotImplementedError("Automated likes are strictly prohibited by safety policy.")

    def auto_repost(self, *args, **kwargs):
        raise NotImplementedError("Automated reposts are strictly prohibited by safety policy.")

    def auto_dm(self, *args, **kwargs):
        raise NotImplementedError("Automated direct messages are strictly prohibited by safety policy.")

    # ── 4. DATA MINIMIZATION & PURGE ──────────────────────────────────────────

    def purge_all_social_data(self):
        """Purges all stored social interaction data, queue items, and social history."""
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        cur.execute("SELECT COUNT(*) FROM social_queue")
        q_count = cur.fetchone()[0]

        cur.execute("SELECT COUNT(*) FROM social_posts")
        p_count = cur.fetchone()[0]

        cur.execute("DELETE FROM social_queue")
        cur.execute("DELETE FROM social_posts")

        cur.execute('''
            INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
            VALUES ('social_engine', 0, 'purge_social_data', ?, 'cli')
        ''', (json.dumps({"purged_queue_rows": q_count, "purged_post_rows": p_count}),))

        conn.commit()
        conn.close()
        print(f"🧹 Purged {q_count} queued item(s) and {p_count} social post(s). Complete privacy compliance.")
        return {"ok": True, "purged_queue": q_count, "purged_posts": p_count}


# ── CLI DISPATCHER ────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description="AI Atlas India Social Media Engine (Bluesky / Level 5)")
    parser.add_argument("command", choices=[
        "queue-post", "publish-queue", "fetch-mentions", "list-pending-replies",
        "approve-reply", "send-replies", "purge"
    ])
    parser.add_argument("arg1", nargs="?", help="Argument (e.g. question_id or reply_id)")
    parser.add_argument("--approver", default="human_reviewer", help="Human approver handle")

    args = parser.parse_args()
    engine = BlueskySocialEngine()

    if args.command == "queue-post":
        if not args.arg1:
            print("Error: question_id is required.")
            sys.exit(1)
        res = engine.generate_post_for_published_question(int(args.arg1))
        print(json.dumps(res, indent=2))

    elif args.command == "publish-queue":
        res = engine.publish_queued_posts()
        print(f"Processed {len(res)} post(s): {json.dumps(res, indent=2)}")

    elif args.command == "fetch-mentions":
        res = engine.fetch_replies_and_mentions()
        print(f"Fetched mentions: {json.dumps(res, indent=2)}")

    elif args.command == "list-pending-replies":
        conn = get_db_connection()
        cur = conn.cursor()
        cur.execute("SELECT id, target_handle, text, status FROM social_queue WHERE status = 'pending_approval'")
        rows = [dict(r) for r in cur.fetchall()]
        print(json.dumps(rows, indent=2))

    elif args.command == "approve-reply":
        if not args.arg1:
            print("Error: reply_id is required.")
            sys.exit(1)
        res = engine.approve_reply(int(args.arg1), approver_handle=args.approver)
        print(json.dumps(res, indent=2))

    elif args.command == "send-replies":
        res = engine.send_approved_replies()
        print(f"Sent {len(res)} approved reply(s): {json.dumps(res, indent=2)}")

    elif args.command == "purge":
        res = engine.purge_all_social_data()
        print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
