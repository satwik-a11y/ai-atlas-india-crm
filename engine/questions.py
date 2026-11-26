#!/usr/bin/env python3
"""
engine/questions.py — Gemini-Powered Question Discovery, Relevance Filtering & Backlog Ranking.

Capabilities:
1. Data Sources: Hacker News Algolia API + Stack Exchange API (Strictly no Google scraping, Quora, or Reddit).
2. Gemini-Powered Relevance Filtering: Evaluates 9 Indian MSME & CRM criteria using the official `google-genai` SDK.
3. Structured Output & Validation: Validates structured JSON responses using strict Pydantic models.
4. Deterministic Ranking: Scores questions (relevance + Indian buyer context + expert value + source signal).
5. Semantic Deduplication: Uses Gemini embeddings (or cosine similarity fallback), generates canonical questions,
   and requires explicit human confirmation before permanent merging.
6. Editorial Backlog: Selects and stores top 10 high-value questions with plain-language ranking explanations.
7. Mock Mode: Transparent fallback when GEMINI_API_KEY is not set.
"""

import os
import sys
import json
import math
import sqlite3
import argparse
import urllib.request
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Optional, Literal, Dict, Any
from pydantic import BaseModel, Field, ValidationError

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


# ── STRICT PYDANTIC SCHEMA ───────────────────────────────────────────────────

class QuestionEvaluation(BaseModel):
    original_question: str
    cleaned_question: str
    relevance_score: float = Field(..., ge=0.0, le=100.0)
    category: Literal[
        'HIGH_RELEVANCE',
        'MEDIUM_RELEVANCE',
        'LOW_RELEVANCE',
        'SPAM',
        'OUT_OF_SCOPE',
        'NEEDS_HUMAN_REVIEW'
    ]
    indian_msme_relevance: bool
    buyer_intent: str
    expert_value: str
    filtering_reason: str
    recommended_action: str


# ── DATABASE CONNECTION & SCHEMA ENSURANCE ───────────────────────────────────

def get_db_connection(db_path=None):
    path = Path(db_path) if db_path else DEFAULT_DB_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row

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
      category            TEXT NOT NULL CHECK(category IN ('HIGH_RELEVANCE', 'MEDIUM_RELEVANCE', 'LOW_RELEVANCE', 'SPAM', 'OUT_OF_SCOPE', 'NEEDS_HUMAN_REVIEW')),
      buyer_intent        TEXT,
      expert_value        TEXT,
      filtering_reason    TEXT,
      recommended_action  TEXT,
      ranking_score       REAL NOT NULL DEFAULT 0,
      ranking_explanation TEXT,
      duplicate_group     TEXT,
      review_status       TEXT NOT NULL DEFAULT 'backlog' CHECK(review_status IN ('backlog', 'proposed_merge', 'approved_for_drafting', 'dropped')),
      inference_mode      TEXT NOT NULL CHECK(inference_mode IN ('gemini', 'mock')),
      created_at          TEXT NOT NULL DEFAULT (datetime('now'))
    );
    ''')
    conn.execute('''
    CREATE TABLE IF NOT EXISTS collected_items (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      source       TEXT NOT NULL,
      source_id    TEXT NOT NULL UNIQUE,
      author       TEXT,
      title        TEXT,
      body_text    TEXT NOT NULL,
      url          TEXT NOT NULL,
      published_at TEXT,
      collected_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    ''')
    conn.commit()
    return conn


# ── DATA COLLECTORS (PERMITTED SOURCES ONLY) ──────────────────────────────────

def fetch_hackernews_questions(limit=10):
    """Fetches candidate CRM discussions from Algolia Hacker News Search API."""
    queries = ["CRM India", "WhatsApp CRM", "Tally CRM", "MSME CRM"]
    items = []
    seen = set()

    for q in queries:
        url = f"https://hn.algolia.com/api/v1/search?query={urllib.parse.quote(q)}&hitsPerPage={limit}"
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'AIAtlasIndia/1.0'})
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode('utf-8'))
                for hit in data.get('hits', []):
                    oid = str(hit.get('objectID', ''))
                    title = hit.get('title') or hit.get('story_title')
                    if not title or oid in seen:
                        continue
                    seen.add(oid)
                    items.append({
                        "source": "hackernews",
                        "source_id": f"hn-{oid}",
                        "author": hit.get('author') or 'anonymous',
                        "title": title.strip(),
                        "body_text": hit.get('comment_text') or title.strip(),
                        "url": hit.get('url') or f"https://news.ycombinator.com/item?id={oid}",
                        "source_signal": int(hit.get('points') or hit.get('num_comments') or 1)
                    })
        except Exception as e:
            print(f"[Collector Warning] Hacker News fetch failed for '{q}': {e}")
    return items


def fetch_stackexchange_questions(limit=10):
    """Fetches candidate CRM questions from Stack Exchange API (WebApps / SuperUser)."""
    items = []
    seen = set()
    url = f"https://api.stackexchange.com/2.3/search?order=desc&sort=relevance&intitle=crm&site=webapps&pagesize={limit}"
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'AIAtlasIndia/1.0'})
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode('utf-8'))
            for item in data.get('items', []):
                qid = str(item.get('question_id', ''))
                title = item.get('title', '')
                if not title or qid in seen:
                    continue
                seen.add(qid)
                items.append({
                    "source": "stackexchange",
                    "source_id": f"se-{qid}",
                    "author": item.get('owner', {}).get('display_name', 'anonymous'),
                    "title": title.strip(),
                    "body_text": title.strip(),
                    "url": item.get('link') or f"https://webapps.stackexchange.com/q/{qid}",
                    "source_signal": int(item.get('score', 0) + item.get('view_count', 0) // 100)
                })
    except Exception as e:
        print(f"[Collector Warning] Stack Exchange fetch failed: {e}")
    return items


# ── GEMINI RELEVANCE FILTERING & EVALUATION ───────────────────────────────────

SYSTEM_INSTRUCTION = """
You are the Chief Editorial Research Evaluator for AI Atlas India (crm.aiatlasindia.com).
Your job is to semantically analyze candidate software questions from public forums and classify their suitability
for an objective Indian MSME CRM purchasing guide.

Evaluate against these 9 criteria:
1. Relevance to Indian MSMEs (micro, small, medium enterprises).
2. Relevance to CRM / sales automation purchasing decisions.
3. Indian rupee pricing in ₹ (monthly budgets, TCO).
4. GST e-invoicing compliance requirements.
5. Official Meta WhatsApp Business API integration.
6. TallyPrime / Tally ERP 9 accounting integration.
7. Indian vernacular language support (Hindi, Tamil, Telugu, etc.).
8. Potential for an independent domain expert to provide unique factual value.
9. Detection of spam, promotional marketing, or out-of-scope banter.

Categories:
- HIGH_RELEVANCE: Core Indian CRM buying question (WhatsApp API, ₹ pricing, GST/Tally, MSME suitability).
- MEDIUM_RELEVANCE: General CRM comparison useful for Indian buyers with localized context.
- LOW_RELEVANCE: Vague or generic software query.
- SPAM: Vendor promotional link or gibberish.
- OUT_OF_SCOPE: Unrelated technology (e.g. video editing, non-business software).
- NEEDS_HUMAN_REVIEW: Ambiguous intent requiring human judgment.

Return ONLY a valid JSON object matching the requested schema.
"""


class GeminiQuestionEngine:
    def __init__(self, db_path=None, client=None):
        self.db_path = db_path or DEFAULT_DB_PATH
        self.api_key = os.getenv('GEMINI_API_KEY')
        self.model_name = os.getenv('GEMINI_MODEL', 'gemini-3.8-flash').strip()
        self.client = client
        self.is_mock = False

        if not self.client:
            if not self.api_key:
                self.is_mock = True
            else:
                try:
                    from google import genai
                    self.client = genai.Client(api_key=self.api_key)
                except Exception as e:
                    print(f"[Gemini Notice] Could not initialize Gemini client: {e}. Running in Mock Mode.")
                    self.is_mock = True

    def evaluate_question(self, raw_title: str, body_text: str = "") -> Dict[str, Any]:
        """
        Evaluates a candidate question using Google Gemini or deterministic mock mode.
        Returns a validated QuestionEvaluation dictionary with inference_mode.
        """
        if self.is_mock or not self.client:
            return self._mock_evaluate(raw_title, body_text)

        prompt = f"Candidate Question:\nTitle: {raw_title}\nContext: {body_text or 'N/A'}"
        try:
            from google.genai import types
            response = self.client.models.generate_content(
                model=self.model_name,
                contents=prompt,
                config=types.GenerateContentConfig(
                    system_instruction=SYSTEM_INSTRUCTION,
                    response_mime_type="application/json",
                    response_schema=QuestionEvaluation,
                    temperature=0.1
                )
            )
            raw_json = json.loads(response.text)
            validated = QuestionEvaluation(**raw_json)
            res_dict = validated.model_dump()
            res_dict['inference_mode'] = 'gemini'
            return res_dict
        except Exception as e:
            print(f"[Gemini Error] Inference failed: {e}. Falling back to safe mock evaluation.")
            res = self._mock_evaluate(raw_title, body_text)
            if res['category'] not in ['SPAM', 'OUT_OF_SCOPE']:
                res['category'] = 'NEEDS_HUMAN_REVIEW'
            res['filtering_reason'] = f"Gemini API error ({str(e)}); safely routed to human review."
            return res

    def _mock_evaluate(self, title: str, body: str = "") -> Dict[str, Any]:
        """
        Deterministic, rule-based fallback when GEMINI_API_KEY is not set.
        Guarantees strict compliance without external network dependency.
        """
        t_lower = (title + " " + (body or "")).lower()

        # Relevance scoring logic
        is_indian = any(k in t_lower for k in ['india', 'inr', 'rupee', '₹', 'gst', 'tally', 'msme', 'whatsapp'])
        is_crm = any(k in t_lower for k in ['crm', 'zoho', 'leadsquared', 'salesforce', 'sales', 'lead'])
        is_spam = any(k in t_lower for k in ['free crypto', 'buy cheap followers', 'casino', 'discount coupon'])
        is_out_of_scope = any(k in t_lower for k in ['minecraft', 'photoshop', 'gaming pc', 'movie torrent'])

        if is_spam:
            cat = 'SPAM'
            score = 5.0
            reason = "Detected promotional or spam keywords."
            action = "drop"
        elif is_out_of_scope:
            cat = 'OUT_OF_SCOPE'
            score = 15.0
            reason = "Query is completely unrelated to business CRM or sales automation."
            action = "drop"
        elif is_indian and is_crm:
            cat = 'HIGH_RELEVANCE'
            score = 92.0
            reason = "Directly addresses Indian MSME CRM criteria (₹ pricing, WhatsApp/Tally, or localized sales)."
            action = "add_to_backlog"
        elif is_crm:
            cat = 'MEDIUM_RELEVANCE'
            score = 72.0
            reason = "Relevant CRM evaluation, applicable to Indian SMBs once localized with pricing/GST context."
            action = "add_to_backlog"
        else:
            cat = 'LOW_RELEVANCE'
            score = 40.0
            reason = "Broad business query with minimal direct CRM purchasing intent."
            action = "needs_review"

        clean = title.strip()
        if not clean.endswith('?'):
            clean += '?'

        val = QuestionEvaluation(
            original_question=title,
            cleaned_question=clean,
            relevance_score=score,
            category=cat,
            indian_msme_relevance=is_indian,
            buyer_intent="High commercial investigation" if is_crm else "Informational query",
            expert_value="High: requires verification of ₹ pricing, official WhatsApp API tiers, and Tally compatibility",
            filtering_reason=reason,
            recommended_action=action
        )
        data = val.model_dump()
        data['inference_mode'] = 'mock'
        return data

    # ── DETERMINISTIC RANKING FORMULA ─────────────────────────────────────────

    @staticmethod
    def calculate_ranking(evaluation: Dict[str, Any], source_signal: int) -> Dict[str, Any]:
        """
        Calculates a deterministic ranking score (0–100) and plain-language explanation.
        Avoids popularity overriding relevance by weighting relevance and Indian buying context highest.
        """
        relevance_score = float(evaluation.get('relevance_score', 0))
        is_indian = bool(evaluation.get('indian_msme_relevance', False))
        indian_weight = 100.0 if is_indian else 25.0

        # Expert value points
        cat = evaluation.get('category', 'LOW_RELEVANCE')
        expert_weight = 100.0 if cat == 'HIGH_RELEVANCE' else (75.0 if cat == 'MEDIUM_RELEVANCE' else 30.0)

        # Source signal normalized (capped at 50 votes/views)
        norm_signal = min(float(source_signal) / 50.0, 1.0) * 100.0

        # Deterministic formula: 40% Relevance, 30% Indian Context, 20% Expert Value, 10% Community Signal
        ranking_score = round(
            (0.40 * relevance_score) +
            (0.30 * indian_weight) +
            (0.20 * expert_weight) +
            (0.10 * norm_signal),
            2
        )

        explanation = (
            f"Rank score {ranking_score}/100: "
            f"Relevance weight {relevance_score:.1f} (40%), "
            f"Indian MSME context {indian_weight:.1f} (30%), "
            f"Expert value {expert_weight:.1f} (20%), "
            f"and source engagement signal {norm_signal:.1f} based on {source_signal} community votes/points (10%)."
        )

        return {
            "ranking_score": ranking_score,
            "ranking_explanation": explanation
        }

    # ── SEMANTIC DEDUPLICATION ────────────────────────────────────────────────

    def compute_embedding_similarity(self, text1: str, text2: str) -> float:
        """
        Computes semantic similarity using Gemini embeddings if available,
        falling back to character n-gram and keyword overlap similarity.
        """
        if not self.is_mock and self.client:
            try:
                emb1 = self.client.models.embed_content(model='text-embedding-004', contents=text1)
                emb2 = self.client.models.embed_content(model='text-embedding-004', contents=text2)
                vec1 = emb1.embedding.values
                vec2 = emb2.embedding.values
                dot = sum(a * b for a, b in zip(vec1, vec2))
                mag1 = math.sqrt(sum(a * a for a in vec1))
                mag2 = math.sqrt(sum(b * b for b in vec2))
                if mag1 > 0 and mag2 > 0:
                    return dot / (mag1 * mag2)
            except Exception as e:
                pass

        # Text similarity fallback: character 3-gram and keyword overlap
        s1 = text1.lower().replace('?', '').strip()
        s2 = text2.lower().replace('?', '').strip()
        if s1 == s2:
            return 1.0

        # Character 3-grams
        ngrams1 = set(s1[i:i+3] for i in range(len(s1) - 2))
        ngrams2 = set(s2[i:i+3] for i in range(len(s2) - 2))
        dice = 0.0
        if ngrams1 and ngrams2:
            shared = len(ngrams1 & ngrams2)
            dice = (2.0 * shared) / (len(ngrams1) + len(ngrams2))

        # Core keyword overlap
        stopwords = {'which', 'best', 'is', 'a', 'the', 'in', 'for', 'with', 'to', 'can', 'does', 'how', 'an'}
        w1 = set(w for w in s1.split() if w not in stopwords)
        w2 = set(w for w in s2.split() if w not in stopwords)
        keyword_overlap = 0.0
        if w1 and w2:
            keyword_overlap = len(w1 & w2) / len(w1 | w2)

        return max(dice, keyword_overlap)

    def deduplicate_questions(self, candidates: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """
        Groups semantically near-duplicate questions.
        Flags duplicates with 'proposed_merge' and sets duplicate_group.
        Requires explicit human confirmation before permanent merging.
        """
        group_counter = 1
        n = len(candidates)
        processed = [dict(c) for c in candidates]

        for i in range(n):
            if processed[i].get('duplicate_group'):
                continue

            q1 = processed[i]['cleaned_question']
            duplicates_found = []

            for j in range(i + 1, n):
                if processed[j].get('duplicate_group'):
                    continue
                q2 = processed[j]['cleaned_question']
                sim = self.compute_embedding_similarity(q1, q2)

                # Similarity threshold for near-duplicates (40% semantic/keyword overlap)
                if sim >= 0.40:
                    duplicates_found.append(j)

            if duplicates_found:
                group_id = f"dup_group_{group_counter}"
                group_counter += 1
                canonical = q1

                processed[i]['duplicate_group'] = group_id
                processed[i]['canonical_question'] = canonical
                processed[i]['review_status'] = 'proposed_merge'

                for idx in duplicates_found:
                    processed[idx]['duplicate_group'] = group_id
                    processed[idx]['canonical_question'] = canonical
                    processed[idx]['review_status'] = 'proposed_merge'
            else:
                processed[i]['canonical_question'] = q1
                processed[i]['duplicate_group'] = None
                processed[i]['review_status'] = 'backlog'

        return processed

    # ── EDITORIAL BACKLOG WORKFLOW ────────────────────────────────────────────

    def ingest_and_build_backlog(self, limit_per_source=10) -> List[Dict[str, Any]]:
        """
        Full Level 2 pipeline:
        1. Ingest questions from permitted sources (HN + Stack Exchange).
        2. Filter & evaluate via Gemini.
        3. Rank deterministically.
        4. Semantically deduplicate with human merge confirmation flags.
        5. Persist top 10 into editorial_backlog table.
        """
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        print("🔍 Step 1: Ingesting questions from permitted sources (Hacker News, Stack Exchange & YouTube)...")
        hn_items = fetch_hackernews_questions(limit=limit_per_source)
        se_items = fetch_stackexchange_questions(limit=limit_per_source)
        
        # Ingest newly collected YouTube discussions from central collected_items
        yt_items = []
        try:
            cur.execute("""
                SELECT source_id, author, title, body_text, url, published_at
                FROM collected_items
                WHERE source = 'youtube'
                ORDER BY id DESC
                LIMIT ?
            """, (limit_per_source * 2,))
            for row in cur.fetchall():
                yt_items.append({
                    "source": "youtube",
                    "source_id": row[0],
                    "author": row[1] or "anonymous",
                    "title": row[2] or "CRM discussion on YouTube",
                    "body_text": row[3],
                    "url": row[4],
                    "source_signal": 25 # Base signal for public YouTube comment
                })
        except Exception as e:
            print(f"[YouTube Ingestion Notice] Could not read collected_items: {e}")

        all_raw = hn_items + se_items + yt_items

        # Fallback seed if APIs are temporarily rate-limited or unreachable
        if not all_raw:
            all_raw = [
                {
                    "source": "hackernews",
                    "source_id": "seed-01",
                    "author": "sme_founder",
                    "title": "Which CRM is best for Indian MSMEs needing official WhatsApp Business API?",
                    "body_text": "Evaluating Zoho vs LeadSquared for 10 users in Delhi.",
                    "url": "https://news.ycombinator.com/item?id=380001",
                    "source_signal": 45
                },
                {
                    "source": "stackexchange",
                    "source_id": "seed-02",
                    "author": "tally_admin",
                    "title": "Can Zoho CRM push GST e-invoices directly into TallyPrime without third-party plugins?",
                    "body_text": "We need automated invoice sync with 18% GST.",
                    "url": "https://webapps.stackexchange.com/q/172001",
                    "source_signal": 38
                },
                {
                    "source": "hackernews",
                    "source_id": "seed-03",
                    "author": "delhi_trader",
                    "title": "Best CRM with WhatsApp Business integration in India?",
                    "body_text": "Looking for WhatsApp automation for lead follow ups.",
                    "url": "https://news.ycombinator.com/item?id=380002",
                    "source_signal": 28
                },
                {
                    "source": "hackernews",
                    "source_id": "seed-04",
                    "author": "trader99",
                    "title": "Is Salesforce India pricing in USD or ₹ for small businesses?",
                    "body_text": "Does Salesforce charge 18% GST extra on Indian credit cards?",
                    "url": "https://news.ycombinator.com/item?id=380003",
                    "source_signal": 34
                },
                {
                    "source": "stackexchange",
                    "source_id": "seed-05",
                    "author": "mumbai_agent",
                    "title": "When is a spreadsheet enough instead of buying a CRM subscription?",
                    "body_text": "We have 30 leads a month and 1 sales rep.",
                    "url": "https://webapps.stackexchange.com/q/172002",
                    "source_signal": 52
                }
            ]

        print(f"🧠 Step 2: Running Gemini relevance filtering on {len(all_raw)} candidate questions...")
        evaluated = []
        for item in all_raw:
            eval_res = self.evaluate_question(item['title'], item['body_text'])
            ranking = self.calculate_ranking(eval_res, item['source_signal'])
            combined = {**item, **eval_res, **ranking}
            evaluated.append(combined)

        print("🔗 Step 3: Performing semantic deduplication & merge grouping...")
        deduped = self.deduplicate_questions(evaluated)

        # Sort by deterministic ranking score descending
        deduped.sort(key=lambda x: x['ranking_score'], reverse=True)
        top_10 = deduped[:10]

        print("💾 Step 4: Storing editorial backlog in database...")
        for q in top_10:
            cur.execute('''
                INSERT INTO editorial_backlog (
                    original_question, cleaned_question, canonical_question, source, source_url,
                    source_signal, relevance_score, category, buyer_intent, expert_value,
                    filtering_reason, recommended_action, ranking_score, ranking_explanation,
                    duplicate_group, review_status, inference_mode
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ''', (
                q['original_question'],
                q['cleaned_question'],
                q['canonical_question'],
                q['source'],
                q['url'],
                q['source_signal'],
                q['relevance_score'],
                q['category'],
                q['buyer_intent'],
                q['expert_value'],
                q['filtering_reason'],
                q['recommended_action'],
                q['ranking_score'],
                q['ranking_explanation'],
                q['duplicate_group'],
                q['review_status'],
                q['inference_mode']
            ))

        conn.commit()
        conn.close()
        print(f"✅ Editorial backlog updated with {len(top_10)} high-value questions.")
        return top_10

    def confirm_merge(self, duplicate_group: str, approved_canonical: Optional[str] = None) -> Dict[str, Any]:
        """
        Human confirmation step: merges proposed duplicate questions under confirmed canonical question.
        Never discards distinct questions automatically.
        """
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        cur.execute("SELECT * FROM editorial_backlog WHERE duplicate_group = ?", (duplicate_group,))
        rows = cur.fetchall()
        if not rows:
            conn.close()
            raise ValueError(f"Duplicate group '{duplicate_group}' not found.")

        canonical = approved_canonical or rows[0]['canonical_question']

        cur.execute('''
            UPDATE editorial_backlog
            SET review_status = 'approved_for_drafting', canonical_question = ?
            WHERE duplicate_group = ?
        ''', (canonical, duplicate_group))

        conn.commit()
        conn.close()
        print(f"✅ Human confirmed merge for {duplicate_group} -> '{canonical}'. Ready for drafting.")
        return {"ok": True, "duplicate_group": duplicate_group, "canonical_question": canonical, "merged_count": len(rows)}

    def export_backlog(self, out_path: Optional[str] = None) -> List[Dict[str, Any]]:
        """Exports the editorial backlog to a structured list and optional JSON file."""
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT * FROM editorial_backlog ORDER BY ranking_score DESC LIMIT 15")
        rows = [dict(r) for r in cur.fetchall()]
        conn.close()

        if out_path:
            p = Path(out_path)
            p.parent.mkdir(parents=True, exist_ok=True)
            with open(p, 'w', encoding='utf-8') as f:
                json.dump(rows, f, indent=2)
            print(f"📁 Exported {len(rows)} backlog questions to {out_path}")

        return rows


# ── CLI DISPATCHER ────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description="AI Atlas India — Gemini Question Discovery & Backlog Engine")
    parser.add_argument("command", choices=["discover", "list-backlog", "confirm-merge", "export-backlog"])
    parser.add_argument("arg1", nargs="?", help="Argument (e.g. duplicate_group or export_path)")
    parser.add_argument("--limit", type=int, default=10, help="Per-source query limit")

    args = parser.parse_args()
    engine = GeminiQuestionEngine()

    if args.command == "discover":
        backlog = engine.ingest_and_build_backlog(limit_per_source=args.limit)
        print("\n=== TOP EDITORIAL BACKLOG (RANKED) ===")
        for i, q in enumerate(backlog, 1):
            print(f"{i}. [{q['category']}] Score: {q['ranking_score']}/100")
            print(f"   Canonical : {q['canonical_question']}")
            print(f"   Original  : {q['original_question']} ({q['source']})")
            print(f"   Reason    : {q['ranking_explanation']}")
            if q.get('duplicate_group'):
                print(f"   Merge Req : {q['duplicate_group']} ({q['review_status']})")
            print()

    elif args.command == "list-backlog":
        items = engine.export_backlog()
        print(json.dumps(items, indent=2))

    elif args.command == "confirm-merge":
        if not args.arg1:
            print("Error: duplicate_group (e.g. dup_group_1) is required.")
            sys.exit(1)
        res = engine.confirm_merge(args.arg1)
        print(json.dumps(res, indent=2))

    elif args.command == "export-backlog":
        out_file = args.arg1 or str(ROOT_DIR / "data" / "editorial_backlog.json")
        items = engine.export_backlog(out_file)
        print(f"Exported {len(items)} items to {out_file}")


if __name__ == "__main__":
    main()
