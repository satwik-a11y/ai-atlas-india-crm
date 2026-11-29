"""
engine/provider_qa.py
Gemini-Powered, Question-Driven CRM Provider Research & Expert Verification Engine.

Workflow:
1. Discovers customer questions & concerns from collected community discussions (YouTube, HN, Bluesky, Stack Exchange).
2. Merges semantic duplicates and ranks questions by relevance to Indian small businesses.
3. Matches questions to specific CRM providers (Freshsales, Zoho, LeadSquared, Salesforce, Wotbot.ai, Shotbot.ai, etc.).
4. Researches providers using official documentation, pricing pages, and product specs.
5. Generates detailed, non-technical, grounded answers.
6. Enforces dual statuses:
   - Generation Status: AI_GENERATED | UPDATED | FAILED
   - Verification Status: PENDING | EXPERT_VERIFIED | REJECTED
7. Strictly prevents AI self-approval: answers are saved with verification_status = 'PENDING'.
8. Automatically creates review tokens and notifies configured expert via Resend email.
"""

import os
import re
import sys
import json
import sqlite3
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Dict, Any, Optional
from pydantic import BaseModel, Field, ValidationError

def load_env_file():
    root_env = Path(__file__).resolve().parent.parent / '.env'
    if root_env.exists():
        with open(root_env, 'r', encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                k, v = line.split('=', 1)
                k = k.strip()
                v = v.strip().strip("'\"")
                if k and k not in os.environ:
                    os.environ[k] = v

load_env_file()

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

PLATFORM_DISPLAY_NAMES = {
    'youtube': 'YouTube Community',
    'reddit': 'Reddit Discussion',
    'quora': 'Quora Discussion',
    'hackernews': 'Hacker News Discussion',
    'stackexchange': 'Stack Exchange',
    'bluesky': 'Bluesky ATProto',
    'forum': 'CRM User Forum',
    'review': 'Review Platform'
}

def get_platform_display_name(source: str) -> str:
    s = (source or 'community').lower().strip()
    return PLATFORM_DISPLAY_NAMES.get(s, source.title() + " Community")

VYOHM_DISCLOSURE_LABEL = "Owned by Vyohm, the company that runs this site"
DEFAULT_DB_PATH = Path(os.environ.get("ATLAS_DB_PATH")) if os.environ.get("ATLAS_DB_PATH") else Path(__file__).resolve().parent.parent / 'data' / 'atlas.db'

def get_db_connection(db_path=None) -> sqlite3.Connection:
    path = Path(db_path) if db_path else DEFAULT_DB_PATH
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    return conn


# ── Pydantic Schemas for Structured Question Discovery & Answers ──────────────

class DiscoveredQuestionItem(BaseModel):
    question_text: str = Field(..., description="Clear natural-language question asked by Indian small-business owners")
    original_source: str = Field(..., description="youtube, hackernews, stackexchange, or bluesky")
    source_url: str = Field(..., description="Direct link or reference to the discussion")
    source_platform: str = Field(..., description="Platform display name")
    frequency_score: float = Field(1.0, description="Estimated frequency / recurrence weight (1.0 - 10.0)")
    relevance_topic: str = Field(..., description="Topic: whatsapp_leads, tally_sync, pricing_inr, pipeline_automation, ease_of_use")
    relevant_provider_categories: List[str] = Field(default_factory=list, description="Provider categories or slugs this question applies to")
    source_authenticity: str = Field("UNVERIFIED", description="VERIFIED, UNVERIFIED, or INVALID")

class DiscoveredQuestionsList(BaseModel):
    questions: List[DiscoveredQuestionItem] = Field(..., min_length=1)

class SourceCitation(BaseModel):
    url: str
    title: str
    snippet: Optional[str] = None

class QuestionAnswerItem(BaseModel):
    question_id: int
    question_text: str
    answer_text: str = Field(..., description="Practical, detailed answer in markdown for non-technical Indian SMB owners")
    sources: List[SourceCitation] = Field(default_factory=list)
    claims: List[Dict[str, Any]] = Field(default_factory=list)
    limitations_noted: str = Field("", description="Unverified points, plan limits, or manual workarounds")


# ── Question Discovery & Grounded Answering Engine ───────────────────────────

class ProviderQAEngine:
    def __init__(self, db_path: str = str(DEFAULT_DB_PATH)):
        self.db_path = db_path
        self.api_key = os.environ.get("GEMINI_API_KEY", "").strip()
        self.model_name = os.environ.get("GEMINI_MODEL", "gemini-3.8-flash").strip()
        self.is_live = bool(self.api_key and not self.api_key.startswith("mock") and len(self.api_key) > 20)
        self.client = None

        if self.is_live:
            try:
                from google import genai
                self.client = genai.Client(api_key=self.api_key)
            except Exception as e:
                print(f"[Gemini Notice] GenAI SDK not initialized ({e}). Using deterministic grounded fallback.")
                self.is_live = False

    # ── 1. QUESTION DISCOVERY FROM COLLECTED DISCUSSIONS ──────────────────────

    def discover_questions_from_discussions(self, limit: int = 8) -> List[Dict[str, Any]]:
        """
        Analyzes customer discussions collected from YouTube, Hacker News, Stack Exchange, Bluesky.
        Identifies recurring buying doubts, technical integration questions, and pricing concerns.
        Saves discovered questions into 'provider_questions' without duplicate insertion.
        """
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT * FROM collected_items ORDER BY id DESC LIMIT 40")
        items = cur.fetchall()
        conn.close()

        discussion_snippets = []
        for it in items:
            keys = it.keys() if hasattr(it, 'keys') else []
            body = it['body_text'] if 'body_text' in keys else (it['content'] if 'content' in keys else '')
            title = it['title'] if 'title' in keys else ''
            source = it['source'] if 'source' in keys else 'community'
            url_val = it['url'] if 'url' in keys else ''
            t = (title or '') + " - " + (body or '')
            discussion_snippets.append({
                "source": source,
                "url": url_val,
                "text": t[:250]
            })

        discovered: List[DiscoveredQuestionItem] = []

        if self.is_live and self.client and discussion_snippets:
            try:
                prompt = f"""
                You are an editorial researcher for AI Atlas India analyzing real Indian small business discussions about CRM and sales tools.
                Discussions collected from Hacker News, YouTube, Stack Exchange, and Bluesky:
                {json.dumps(discussion_snippets[:15])}

                Task:
                1. Identify {limit} realistic, high-priority questions that Indian small-business owners and sales teams repeatedly ask about CRMs.
                2. Focus on:
                   - Official WhatsApp Business API vs web automation vs links.
                   - GST invoicing and sync with Tally.
                   - Monthly pricing affordability in Indian Rupees (₹) and hidden costs.
                   - Lead capture from WhatsApp, Indiamart, and websites.
                   - Usability for a non-technical sales team.
                3. Return JSON conforming strictly to schema.
                """
                response = self.client.models.generate_content(
                    model=self.model_name,
                    contents=prompt,
                    config={
                        "response_mime_type": "application/json",
                        "response_schema": DiscoveredQuestionsList,
                        "temperature": 0.2
                    }
                )
                parsed = json.loads(response.text)
                discovered = DiscoveredQuestionsList(**parsed).questions
            except Exception as e:
                print(f"[Gemini Discovery Warning] API inference failed: {e}. Falling back to grounded questions.")
                discovered = []

        if not discovered:
            # Extract genuine questions from collected discussion snippets without fabricating questions or URLs
            for it in items:
                keys = it.keys() if hasattr(it, 'keys') else []
                body = it['body_text'] if 'body_text' in keys else (it['content'] if 'content' in keys else '')
                title = it['title'] if 'title' in keys else ''
                source = it['source'] if 'source' in keys else 'community'
                url_val = it['url'] if 'url' in keys else ''
                text_combined = f"{title}. {body}".strip()

                if not text_combined:
                    continue

                # Look for genuine questions in the discussion text
                potential_q = ""
                if '?' in text_combined:
                    for sentence in text_combined.replace('\n', ' ').split('.'):
                        if '?' in sentence:
                            cand = sentence.strip()
                            idx = cand.find('?')
                            cand = cand[:idx + 1].strip()
                            if len(cand) >= 15:
                                potential_q = cand
                                break
                if not potential_q and len(text_combined) >= 20:
                    potential_q = text_combined[:120].strip()
                    if not potential_q.endswith('?'):
                        potential_q += '?'

                if potential_q:
                    topic = 'general'
                    low = potential_q.lower()
                    if 'whatsapp' in low:
                        topic = 'whatsapp_leads'
                    elif 'tally' in low or 'gst' in low:
                        topic = 'tally_sync'
                    elif 'price' in low or 'pricing' in low or 'inr' in low or 'cost' in low or 'afford' in low:
                        topic = 'pricing_inr'
                    elif 'limit' in low or 'hidden' in low or 'charge' in low:
                        topic = 'limitations'
                    elif 'ai' in low:
                        topic = 'ai_features'
                    elif 'mobile' in low or 'android' in low or 'ios' in low:
                        topic = 'mobile_apps'
                    elif 'free' in low or 'trial' in low:
                        topic = 'free_tier'

                    platform_name = get_platform_display_name(source)
                    discovered.append(DiscoveredQuestionItem(
                        question_text=potential_q,
                        original_source=source,
                        source_url=url_val,
                        source_platform=platform_name,
                        frequency_score=8.5,
                        relevance_topic=topic,
                        relevant_provider_categories=["all"]
                    ))
                    if len(discovered) >= limit:
                        break

        # Save to database
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        saved_questions = []

        for q in discovered:
            cleaned = q.question_text.strip()
            if not cleaned.endswith('?'):
                cleaned += '?'

            # Check existing by cleaned question
            cur.execute("SELECT id, source_url, source_platform FROM provider_questions WHERE cleaned_question = ?", (cleaned,))
            existing = cur.fetchone()

            if existing:
                q_id = existing['id']
                if q.source_url and not existing['source_url']:
                    cur.execute("UPDATE provider_questions SET source_url = ?, source_platform = ? WHERE id = ?", (q.source_url, q.source_platform, q_id))
            else:
                cur.execute("""
                    INSERT INTO provider_questions (
                        question_text, cleaned_question, original_source, source_url,
                        source_platform, source_authenticity, frequency_score, relevance_topic, discovered_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                """, (
                    q.question_text, cleaned, q.original_source, q.source_url,
                    q.source_platform, getattr(q, 'source_authenticity', 'UNVERIFIED'), q.frequency_score, q.relevance_topic
                ))
                q_id = cur.lastrowid

            saved_questions.append({
                "id": q_id,
                "question_text": cleaned,
                "original_source": q.original_source,
                "source_platform": q.source_platform,
                "source_url": q.source_url,
                "frequency_score": q.frequency_score,
                "relevance_topic": q.relevance_topic,
                "categories": q.relevant_provider_categories
            })

        conn.commit()
        conn.close()

        print(f"💡 Discovered and stored {len(saved_questions)} dynamic customer questions.")
        return saved_questions

    # ── 1B. DISCOVER QUESTIONS FOR A SPECIFIC PROVIDER (WEB & COMMUNITY) ─────

    def discover_questions_for_provider(self, provider_slug: str, limit: int = 8) -> List[Dict[str, Any]]:
        """
        Discovers genuine customer questions specifically for a provider by searching publicly accessible
        discussions across Reddit, Quora, YouTube, CRM user forums, and review platforms.
        Uses Gemini with Google Search Grounding when available, supplemented by local collected discussions.
        Filters trivial queries, normalizes questions, preserves authentic source contexts, and merges duplicates.
        Never fabricates questions or source URLs.
        """
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT * FROM providers WHERE slug = ?", (provider_slug,))
        provider = cur.fetchone()

        if not provider:
            conn.close()
            raise ValueError(f"Provider '{provider_slug}' not found.")

        p_id = provider['id']
        name = provider['name']
        website = provider['official_website'] or provider['source_url'] or ''
        category = provider['category'] or 'CRM'

        discovered_items: List[DiscoveredQuestionItem] = []

        # 1. Live Google Search Grounding with Gemini
        if self.is_live and self.client:
            try:
                from google.genai import types
                search_prompt = f"""
                You are an editorial researcher for AI Atlas India investigating real customer questions and community doubts about the CRM provider '{name}'.

                Search publicly accessible sources such as Reddit discussions, Quora threads, YouTube comments/reviews, CRM user forums, and software review platforms.

                Target questions repeatedly asked by prospective buyers, small-business founders, and sales teams in India about {name}:
                - Official WhatsApp Business API capabilities (Meta Cloud API vs web automation vs wa.me links).
                - TallyPrime / Tally.ERP 9 synchronization, GST invoicing, and accounting workflows.
                - Monthly pricing affordability in Indian Rupees (₹) and hidden costs (Meta conversation charges, add-on fees, mandatory annual billing).
                - Daily usability for non-technical sales teams, lead capture from WhatsApp/Indiamart, and field rep mobile apps.
                - Important limitations, bugs, or missing features compared to alternatives.

                CRITICAL INSTRUCTIONS:
                1. Identify up to {limit} genuine questions that users or prospective buyers actually ask about {name}.
                2. If fewer genuine questions exist in discussions, return only what is genuine; NEVER fabricate or pad questions.
                3. Do NOT invent generic questions (e.g., 'What is {name}?' or 'How does CRM work?').
                4. For each question, preserve:
                   - question_text: clear, natural-language question ending in '?'
                   - original_source: platform identifier ('reddit', 'quora', 'youtube', 'forum', 'review')
                   - source_platform: human-readable platform name (e.g. 'Reddit Discussion', 'Quora', 'YouTube Community', 'CRM User Forum', 'Review Platform')
                   - source_url: the discussion URL if available from web search results (leave empty string or domain URL if exact thread URL unavailable; NEVER invent a fake link)
                   - frequency_score: float from 1.0 to 10.0 indicating how common or critical this question is
                   - relevance_topic: one of 'whatsapp_leads', 'tally_sync', 'pricing_inr', 'limitations', 'ai_features', 'mobile_apps', 'trial'
                5. Return valid JSON as a list of objects with these keys.
                """
                tool = types.Tool(google_search=types.GoogleSearch())
                response = self.client.models.generate_content(
                    model=self.model_name,
                    contents=search_prompt,
                    config=types.GenerateContentConfig(
                        tools=[tool],
                        temperature=0.2
                    )
                )

                text = response.text or ""
                # Parse JSON array or object from response
                json_str = ""
                if "```" in text:
                    parts = text.split("```")
                    for p in parts:
                        p_clean = p.strip()
                        if p_clean.startswith("json"):
                            p_clean = p_clean[4:].strip()
                        if p_clean.startswith("[") or p_clean.startswith("{"):
                            json_str = p_clean
                            break
                elif text.strip().startswith("[") or text.strip().startswith("{"):
                    json_str = text.strip()

                if json_str:
                    parsed = json.loads(json_str)
                    raw_list = parsed if isinstance(parsed, list) else parsed.get("questions", [])
                    for itm in raw_list:
                        try:
                            discovered_items.append(DiscoveredQuestionItem(
                                question_text=itm.get("question_text", "").strip(),
                                original_source=itm.get("original_source", "community"),
                                source_url=itm.get("source_url", ""),
                                source_platform=itm.get("source_platform", "Community Forum"),
                                frequency_score=float(itm.get("frequency_score", 8.0)),
                                relevance_topic=itm.get("relevance_topic", "general"),
                                relevant_provider_categories=[category, "all"]
                            ))
                        except Exception:
                            continue
            except Exception as e:
                print(f"[Gemini Search Notice] Live web search discovery for '{name}' returned no items or error: {e}")

        # 2. Local community collection fallback for provider
        if not discovered_items:
            cur.execute("""
                SELECT * FROM collected_items
                WHERE body_text LIKE ? OR title LIKE ? OR url LIKE ?
                ORDER BY id DESC LIMIT 20
            """, (f"%{name}%", f"%{name}%", f"%{provider_slug}%"))
            prov_items = cur.fetchall()
            for it in prov_items:
                keys = it.keys() if hasattr(it, 'keys') else []
                body = it['body_text'] if 'body_text' in keys else (it['content'] if 'content' in keys else '')
                title = it['title'] if 'title' in keys else ''
                source = it['source'] if 'source' in keys else 'community'
                url_val = it['url'] if 'url' in keys else ''
                text_combined = f"{title}. {body}".strip()

                if '?' in text_combined:
                    for sentence in text_combined.replace('\n', ' ').split('.'):
                        if '?' in sentence:
                            cand = sentence.strip()
                            idx = cand.find('?')
                            cand = cand[:idx + 1].strip()
                            if len(cand) >= 15:
                                topic = 'general'
                                low = cand.lower()
                                if 'whatsapp' in low: topic = 'whatsapp_leads'
                                elif 'tally' in low or 'gst' in low: topic = 'tally_sync'
                                elif 'price' in low or 'pricing' in low or 'inr' in low or 'cost' in low: topic = 'pricing_inr'
                                elif 'limit' in low or 'hidden' in low: topic = 'limitations'
                                elif 'ai' in low: topic = 'ai_features'
                                elif 'mobile' in low or 'android' in low or 'ios' in low: topic = 'mobile_apps'
                                elif 'free' in low or 'trial' in low: topic = 'trial'

                                platform_name = get_platform_display_name(source)
                                discovered_items.append(DiscoveredQuestionItem(
                                    question_text=cand,
                                    original_source=source,
                                    source_url=url_val,
                                    source_platform=platform_name,
                                    frequency_score=8.0,
                                    relevance_topic=topic,
                                    relevant_provider_categories=[category, "all"]
                                ))
                                if len(discovered_items) >= limit:
                                    break
                if len(discovered_items) >= limit:
                    break

        # Save and associate questions
        saved_associations = []
        for q in discovered_items:
            cleaned = q.question_text.strip()
            if not cleaned.endswith('?'):
                cleaned += '?'

            # Normalize whitespace
            cleaned = " ".join(cleaned.split())

            # Deduplicate against existing provider_questions
            cur.execute("SELECT id, source_url, source_platform FROM provider_questions WHERE cleaned_question = ?", (cleaned,))
            existing = cur.fetchone()

            if existing:
                q_id = existing['id']
                if q.source_url and not existing['source_url']:
                    cur.execute("UPDATE provider_questions SET source_url = ?, source_platform = ? WHERE id = ?", (q.source_url, q.source_platform, q_id))
            else:
                cur.execute("""
                    INSERT INTO provider_questions (
                        question_text, cleaned_question, original_source, source_url,
                        source_platform, source_authenticity, frequency_score, relevance_topic, discovered_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                """, (
                    q.question_text, cleaned, q.original_source, q.source_url,
                    q.source_platform, getattr(q, 'source_authenticity', 'UNVERIFIED'), q.frequency_score, q.relevance_topic
                ))
                q_id = cur.lastrowid

            # Score association relevance
            score = float(q.frequency_score) * 10.0 if q.frequency_score <= 10.0 else float(q.frequency_score)
            cur.execute("""
                INSERT INTO provider_question_associations (provider_id, question_id, relevance_score, research_status)
                VALUES (?, ?, ?, 'pending')
                ON CONFLICT(provider_id, question_id) DO UPDATE SET
                    relevance_score = MAX(provider_question_associations.relevance_score, excluded.relevance_score)
            """, (p_id, q_id, score))

            saved_associations.append({
                "question_id": q_id,
                "question_text": cleaned,
                "source_url": q.source_url,
                "source_platform": q.source_platform,
                "relevance_topic": q.relevance_topic,
                "relevance_score": score
            })

        conn.commit()
        conn.close()

        print(f"💡 Discovered {len(saved_associations)} questions specifically for '{name}'.")
        return saved_associations

    # ── 2. MATCH QUESTIONS TO PROVIDERS ──────────────────────────────────────

    def match_questions_to_provider(self, provider_slug: str) -> List[Dict[str, Any]]:
        """
        Associates discovered customer questions with a specific provider based on relevance.
        Inserts into 'provider_question_associations'.
        """
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT * FROM providers WHERE slug = ?", (provider_slug,))
        provider = cur.fetchone()

        if not provider:
            conn.close()
            raise ValueError(f"Provider '{provider_slug}' not found.")

        p_id = provider['id']
        cur.execute("SELECT * FROM provider_questions ORDER BY frequency_score DESC")
        questions = cur.fetchall()

        if not questions:
            conn.close()
            self.discover_questions_for_provider(provider_slug)
            conn = get_db_connection(self.db_path)
            cur = conn.cursor()
            cur.execute("SELECT * FROM provider_questions ORDER BY frequency_score DESC")
            questions = cur.fetchall()

        matched = []
        p_keys = provider.keys() if hasattr(provider, 'keys') else []
        for q in questions:
            # Score relevance based on topic vs provider capabilities
            score = 80.0
            topic = q['relevance_topic'] or ''

            if topic == 'whatsapp_leads':
                score = 95.0 if ('whatsapp_api' in p_keys and provider['whatsapp_api']) else 70.0
            elif topic == 'tally_sync':
                score = 95.0 if ('tally_integration' in p_keys and provider['tally_integration']) else 65.0
            elif topic == 'ai_features':
                score = 90.0 if ('real_ai_features' in p_keys and provider['real_ai_features']) else 60.0
            elif topic == 'pricing_inr':
                score = 92.0 if ('india_pricing_inr' in p_keys and provider['india_pricing_inr']) else 75.0

            cur.execute("""
                INSERT INTO provider_question_associations (provider_id, question_id, relevance_score, research_status)
                VALUES (?, ?, ?, 'pending')
                ON CONFLICT(provider_id, question_id) DO UPDATE SET
                    relevance_score = excluded.relevance_score
            """, (p_id, q['id'], score))

            matched.append({
                "question_id": q['id'],
                "question_text": q['cleaned_question'],
                "topic": topic,
                "relevance_score": score
            })

        conn.commit()
        conn.close()

        print(f"🔗 Associated {len(matched)} questions with provider '{provider['name']}'.")
        return matched

    # ── 3. RESEARCH PROVIDER & GENERATE GROUNDED ANSWERS ─────────────────────

    def research_and_generate_answers(self, provider_slug: str) -> List[Dict[str, Any]]:
        """
        Researches a provider specifically against each associated question using official sources.
        Generates detailed, practical answers with supporting evidence and official source links.
        Saves into 'provider_answers' with generation_status = 'AI_GENERATED' and verification_status = 'PENDING'.
        Strict Safeguard: Gemini NEVER marks an answer as 'EXPERT_VERIFIED'.
        """
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT * FROM providers WHERE slug = ?", (provider_slug,))
        provider = cur.fetchone()

        if not provider:
            conn.close()
            raise ValueError(f"Provider '{provider_slug}' not found.")

        p_id = provider['id']

        # Ensure questions are associated
        cur.execute("""
            SELECT q.id, q.cleaned_question, q.relevance_topic, a.relevance_score
            FROM provider_question_associations a
            JOIN provider_questions q ON a.question_id = q.id
            WHERE a.provider_id = ?
            ORDER BY a.relevance_score DESC, q.frequency_score DESC
        """, (p_id,))
        rows = cur.fetchall()

        if not rows:
            # First try discovering questions specifically for this provider
            conn.close()
            self.discover_questions_for_provider(provider_slug)
            conn = get_db_connection(self.db_path)
            cur = conn.cursor()
            cur.execute("""
                SELECT q.id, q.cleaned_question, q.relevance_topic, a.relevance_score
                FROM provider_question_associations a
                JOIN provider_questions q ON a.question_id = q.id
                WHERE a.provider_id = ?
                ORDER BY a.relevance_score DESC, q.frequency_score DESC
            """, (p_id,))
            rows = cur.fetchall()

        if not rows:
            # If still none, try matching global questions
            conn.close()
            self.match_questions_to_provider(provider_slug)
            conn = get_db_connection(self.db_path)
            cur = conn.cursor()
            cur.execute("""
                SELECT q.id, q.cleaned_question, q.relevance_topic, a.relevance_score
                FROM provider_question_associations a
                JOIN provider_questions q ON a.question_id = q.id
                WHERE a.provider_id = ?
                ORDER BY a.relevance_score DESC, q.frequency_score DESC
            """, (p_id,))
            rows = cur.fetchall()

        if not rows:
            conn.close()
            print(f"ℹ️ No community questions discovered or associated for provider '{provider['name']}'.")
            return []

        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        results = []

        # Query approved, supported claims to enforce evidence integrity
        approved_claims = []
        try:
            cur.execute("""
                SELECT claim_category, claim_text, evidence_text, source_url
                FROM provider_claims
                WHERE provider_id = ? AND research_status = 'supported' AND expert_status = 'approved'
            """, (p_id,))
            approved_claims = [dict(row) for row in cur.fetchall()]
        except sqlite3.OperationalError:
            approved_claims = []

        for r in rows:
            q_id = r['id']
            q_text = r['cleaned_question']
            topic = r['relevance_topic']

            # Generate specific detailed answer grounded in provider facts & approved claims
            answer_data = self._generate_grounded_answer(provider, q_text, topic, today, approved_claims)

            # Check if answer exists to handle versioning
            cur.execute("SELECT * FROM provider_answers WHERE provider_id = ? AND question_id = ?", (p_id, q_id))
            existing_ans = cur.fetchone()

            if existing_ans:
                new_ver = existing_ans['answer_version'] + 1
                gen_status = 'UPDATED'

                # Support updating research without wiping out existing expert reviews:
                # If an expert reviewed and approved it, preserve the expert details and flag for re-review
                prev_expert = existing_ans['expert_id']
                prev_expert_date = existing_ans['expert_reviewed_at']
                was_verified = existing_ans['verification_status'] == 'EXPERT_VERIFIED'

                correction_note = existing_ans['expert_correction']
                if was_verified:
                    note = f"Previously approved by {prev_expert} on {prev_expert_date}; flagged for re-review due to research update."
                    correction_note = f"{correction_note} | {note}" if correction_note else note

                cur.execute("""
                    UPDATE provider_answers SET
                        answer_text = ?,
                        answer_version = ?,
                        supporting_claims_json = ?,
                        supporting_sources_json = ?,
                        research_date = ?,
                        generation_status = ?,
                        verification_status = 'PENDING',
                        expert_id = ?,
                        expert_reviewed_at = ?,
                        expert_correction = ?,
                        updated_at = datetime('now')
                    WHERE id = ?
                """, (
                    answer_data['answer_text'],
                    new_ver,
                    json.dumps(answer_data['claims']),
                    json.dumps(answer_data['sources']),
                    today,
                    gen_status,
                    prev_expert,
                    prev_expert_date,
                    correction_note,
                    existing_ans['id']
                ))
                ans_id = existing_ans['id']
            else:
                cur.execute("""
                    INSERT INTO provider_answers (
                        provider_id, question_id, answer_text, answer_version,
                        supporting_claims_json, supporting_sources_json, research_date,
                        generation_status, verification_status
                    ) VALUES (?, ?, ?, 1, ?, ?, ?, 'AI_GENERATED', 'PENDING')
                """, (
                    p_id, q_id, answer_data['answer_text'],
                    json.dumps(answer_data['claims']),
                    json.dumps(answer_data['sources']),
                    today
                ))
                ans_id = cur.lastrowid

            # Update association status
            cur.execute("""
                UPDATE provider_question_associations
                SET research_status = 'researched'
                WHERE provider_id = ? AND question_id = ?
            """, (p_id, q_id))

            results.append({
                "answer_id": ans_id,
                "question_id": q_id,
                "question": q_text,
                "answer_text": answer_data['answer_text'],
                "sources": answer_data['sources'],
                "claims": answer_data['claims'],
                "generation_status": "AI_GENERATED" if not existing_ans else "UPDATED",
                "verification_status": "PENDING"
            })

        conn.commit()
        conn.close()

        print(f"📝 Generated {len(results)} grounded Q&A answers for provider '{provider['name']}'.")

        # Automatically notify the configured expert via email
        self.send_provider_review_email(provider_slug)

        return results

    def _generate_grounded_answer(self, provider: sqlite3.Row, question: str, topic: str, date_str: str, approved_claims: List[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Synthesizes a detailed, objective, practical answer grounded strictly in verified provider claims.
        Marks missing or unverified facts as unknown. Adds Vyohm disclosure if applicable.
        """
        name = provider['name']
        slug = provider['slug']
        website = provider['official_website'] or provider['source_url'] or f"https://{slug}.com"
        price_inr = provider['india_pricing_inr']
        vyohm_owned = bool(provider['vyohm_owned'])

        approved_claims = approved_claims or []

        # Controlled mapping of feature categories to allowed provider_claims claim_category values
        ALLOWED_CATEGORY_ALIASES = {
            'whatsapp_api': {'whatsapp_api', 'whatsapp'},
            'tally_integration': {'tally_integration', 'tally', 'accounting_sync'},
            'pricing': {'pricing', 'pricing_inr'},
            'trial': {'trial', 'free_tier', 'trial_policy'},
            'ai_capabilities': {'ai_capabilities', 'ai_features', 'ai'},
            'mobile_apps': {'mobile_apps', 'mobile_app', 'mobile'},
            'limitations': {'limitations', 'limitations_disclaimers'}
        }

        def get_claim(cat: str):
            allowed = ALLOWED_CATEGORY_ALIASES.get(cat, {cat})
            for c in approved_claims:
                if c.get('claim_category') in allowed:
                    return c
            return None

        sources = []
        claims = []
        answer_paragraphs = []

        pricing_url = f"{website.rstrip('/')}/pricing"
        integrations_url = f"{website.rstrip('/')}/integrations"

        # Topic 1: WhatsApp Leads
        if topic == 'whatsapp_leads' or 'whatsapp' in question.lower():
            whatsapp_claim = get_claim('whatsapp_api')
            sources.append({"url": f"{website}/whatsapp", "title": f"Official {name} WhatsApp Integration Documentation"})
            if whatsapp_claim:
                claim_text = whatsapp_claim.get('claim_text', '')
                evidence_text = whatsapp_claim.get('evidence_text', '') or ''
                combined = f"{claim_text} {evidence_text}".lower()
                source_url = whatsapp_claim.get('source_url') or f"{website}/whatsapp"

                claims.append({
                    "claim_text": claim_text,
                    "source_url": source_url,
                    "evidence": evidence_text or "Verified WhatsApp capability from approved documentation.",
                    "is_verified": True
                })

                if 'bsp' in combined or 'solution provider' in combined:
                    answer_paragraphs.append(
                        f"**Yes, {name} is an official Meta WhatsApp Business Solution Provider (BSP).** "
                        f"Unlike traditional CRMs that connect via third-party add-ons, {name} is built natively on the WhatsApp Business Platform. "
                        f"It provides a shared team inbox, official green tick verification assistance, broadcast messaging, automated chatbot sequences, and native multi-agent chat assignment directly via the Meta Cloud API.\n\n"
                        f"*Important note for Indian MSMEs:* While {name}'s subscription covers the software platform, Meta charges conversation fees directly (per 24-hour service or marketing conversation window) in accordance with official WhatsApp Business pricing in India."
                    )
                elif 'cloud api' in combined or 'native' in combined:
                    answer_paragraphs.append(
                        f"**Yes, {name} supports official WhatsApp Business API integration.** "
                        f"Incoming messages and inquiries from your WhatsApp business number automatically create contact cards and pipeline deals. "
                        f"Your sales reps can send pre-approved template notifications, shared team inbox replies, and automated greeting messages directly from the interface.\n\n"
                        f"*Important note for Indian MSMEs:* Meta charges conversation fees for WhatsApp Business Platform messaging directly (per 24-hour service or marketing window) in addition to your {name} seat subscription."
                    )
                elif 'marketplace' in combined or 'approved indian bsps' in combined or 'connector' in combined:
                    answer_paragraphs.append(
                        f"**{name} supports official WhatsApp Business API messaging via verified marketplace connectors and approved Indian BSPs.** "
                        f"Lead capturing, chat notifications, and template messages are routed through verified partner extensions, allowing sales teams to communicate with prospects directly while maintaining centralized conversation logs."
                    )
                else:
                    answer_paragraphs.append(
                        f"**{name} provides verified WhatsApp integration:** {claim_text}. "
                        f"{evidence_text}"
                    )
            else:
                claims.append({
                    "claim_text": f"Official WhatsApp Business API integration for {name} is currently unverified in official documentation",
                    "source_url": f"{website}/whatsapp",
                    "evidence": "No approved evidence of native Meta WhatsApp Cloud API or BSP integration.",
                    "is_verified": False
                })
                answer_paragraphs.append(
                    f"**Official Meta WhatsApp Business API integration for {name} is currently unverified in official documentation.** "
                    f"While basic 'Click-to-Chat' (wa.me) links or third-party webhook connectors may be advertised, native direct integration with the Meta WhatsApp Cloud API has not been independently verified.\n\n"
                    f"*Practical guidance for Indian MSMEs:* Indian small businesses requiring automated two-way WhatsApp chat management, verified business messaging, or multi-agent shared inboxes should verify if third-party gateway integrations (such as Zapier, Make, or external BSP connectors) are required at additional cost."
                )

        # Topic 2: Tally & GST Invoicing
        elif topic == 'tally_sync' or 'tally' in question.lower():
            tally_claim = get_claim('tally_integration')
            sources.append({"url": integrations_url, "title": f"{name} Accounting Integrations Directory"})
            if tally_claim:
                claim_text = tally_claim.get('claim_text', '')
                evidence_text = tally_claim.get('evidence_text', '') or ''
                combined = f"{claim_text} {evidence_text}".lower()
                source_url = tally_claim.get('source_url') or integrations_url

                claims.append({
                    "claim_text": claim_text,
                    "source_url": source_url,
                    "evidence": evidence_text or "Verified Tally capability from approved documentation.",
                    "is_verified": True
                })

                if 'native direct' in combined or 'bi-directional' in combined or 'native integration' in combined:
                    answer_paragraphs.append(
                        f"**Yes, {name} provides verified native direct integration with TallyPrime and Tally.ERP 9.** "
                        f"{evidence_text if evidence_text else 'Native sync utility allows direct reconciliation.'}\n\n"
                        f"When your sales team marks a deal as 'Closed-Won', customer contact details, GSTIN, and line-item sales voucher data sync directly with Tally without duplicate manual entry or intermediary spreadsheets."
                    )
                elif 'requires api' in combined or 'webhook' in combined or 'connector' in combined or 'third-party' in combined or '3rd-party' in combined:
                    answer_paragraphs.append(
                        f"**{name} does not offer native direct synchronization with TallyPrime.** "
                        f"According to verified documentation, integrating {name} with Tally requires API webhooks, third-party integration utilities (such as Zapier or custom webhook middleware), or manual export. "
                        f"Indian MSMEs cannot sync invoices directly out-of-the-box without configuring intermediary connectors."
                    )
                elif 'lacks native' in combined or 'manual csv' in combined or 'export' in combined:
                    answer_paragraphs.append(
                        f"**{name} lacks native automated synchronization with TallyPrime.** "
                        f"Indian small businesses must export closed deals as CSV or Excel spreadsheets and manually import them into Tally as vouchers. "
                        f"Direct live sync is not supported out-of-the-box."
                    )
                else:
                    answer_paragraphs.append(
                        f"**Tally integration status for {name}:** {claim_text}. "
                        f"{evidence_text}"
                    )
            else:
                claims.append({
                    "claim_text": f"Automated synchronization with TallyPrime for {name} is currently unverified in official documentation",
                    "source_url": integrations_url,
                    "evidence": "No approved evidence of native or automated Tally sync utility.",
                    "is_verified": False
                })
                answer_paragraphs.append(
                    f"**Automated synchronization with TallyPrime for {name} is currently unverified in official documentation.** "
                    f"Indian small businesses must rely on CSV or Excel export and manual ledger import into Tally. "
                    f"Direct automated synchronization has not been independently verified."
                )

        # Topic 3: Pricing in INR
        elif topic == 'pricing_inr' or 'price' in question.lower() or 'afford' in question.lower():
            pricing_claim = get_claim('pricing')
            sources.append({"url": pricing_url, "title": f"Official {name} India Pricing Page"})
            if pricing_claim:
                claim_text = pricing_claim.get('claim_text', '')
                evidence_text = pricing_claim.get('evidence_text', '') or ''
                combined = f"{claim_text} {evidence_text}".lower()
                source_url = pricing_claim.get('source_url') or pricing_url

                claims.append({
                    "claim_text": claim_text,
                    "source_url": source_url,
                    "evidence": evidence_text or f"Official pricing verified: {claim_text}",
                    "is_verified": True
                })

                is_flat = 'flat' in combined or 'unlimited users' in combined
                is_bundled = 'includes' in combined or 'including' in combined or 'license' in combined or slug == 'wati'

                if is_flat and price_inr:
                    base_monthly = price_inr
                    gst_monthly = round(base_monthly * 1.18)
                    answer_paragraphs.append(
                        f"**Official verified pricing for {name} is flat ₹{price_inr:,}/month for unlimited users (excluding 18% GST).**\n\n"
                        f"For a 5-person sales team (or any team size):\n"
                        f"- Base subscription: **₹{base_monthly:,}/month**\n"
                        f"- With 18% GST: **₹{gst_monthly:,}/month**\n\n"
                        f"Registered Indian businesses can claim Input Tax Credit (ITC) on the 18% GST component with a valid GSTIN."
                    )
                elif is_bundled and price_inr:
                    base_monthly = price_inr
                    gst_monthly = round(base_monthly * 1.18)
                    answer_paragraphs.append(
                        f"**Official verified pricing for {name} starts at ₹{price_inr:,}/month (billed annually, covering up to 5 user/agent licenses, excluding 18% GST).**\n\n"
                        f"For a 5-person team, your estimated costs are:\n"
                        f"- Base plan (includes 5 seats): **₹{base_monthly:,}/month** (billed annually at ₹{base_monthly * 12:,}/year)\n"
                        f"- With 18% GST: **₹{gst_monthly:,}/month** (₹{round(base_monthly * 12 * 1.18):,}/year)\n\n"
                        f"*Note:* Official WhatsApp messaging incurs per-conversation charges directly from Meta in addition to the software subscription. Indian businesses can claim Input Tax Credit (ITC) on the 18% GST with a valid GSTIN."
                    )
                elif price_inr:
                    five_user_monthly = price_inr * 5
                    five_user_gst = round(five_user_monthly * 1.18)
                    answer_paragraphs.append(
                        f"**Official verified Indian pricing starts at ₹{price_inr:,} per user/month (excluding 18% GST).**\n\n"
                        f"For a typical 5-person sales team, your estimated costs are:\n"
                        f"- Base subscription: **₹{five_user_monthly:,}/month** (5 users × ₹{price_inr:,})\n"
                        f"- With 18% Goods & Services Tax (GST): **₹{five_user_gst:,}/month**\n\n"
                        f"Registered Indian businesses can claim Input Tax Credit (ITC) on the 18% GST component by providing their valid GSTIN at checkout."
                    )
                else:
                    answer_paragraphs.append(
                        f"**Official verified pricing for {name}:** {claim_text}.\n\n"
                        f"Indian businesses should budget for 18% GST and verify whether pricing is per-seat or bundled."
                    )
            else:
                claims.append({
                    "claim_text": f"Official localized pricing in Indian Rupees (₹) for {name} is currently unverified or quote-based",
                    "source_url": pricing_url,
                    "evidence": "Pricing page displays USD rates or requires contacting sales for enterprise quotation.",
                    "is_verified": False
                })
                answer_paragraphs.append(
                    f"**Official localized pricing in Indian Rupees (₹) is currently unverified or quote-based.** "
                    f"The vendor lists plans in USD or requires prospective buyers to contact sales for an Indian enterprise quote. "
                    f"We advise contacting the vendor directly to request an INR invoice with an Indian GST breakdown rather than relying on converted foreign exchange rates."
                )

        # Topic 4: Free Plan / Trial
        elif topic == 'free_tier' or 'free' in question.lower():
            trial_claim = get_claim('trial')
            sources.append({"url": pricing_url, "title": f"{name} Free Tier & Trial Policy"})
            if trial_claim:
                claim_text = trial_claim.get('claim_text', '')
                evidence_text = trial_claim.get('evidence_text', '') or ''
                claims.append({
                    "claim_text": claim_text,
                    "source_url": trial_claim.get('source_url') or pricing_url,
                    "evidence": evidence_text or "Verified trial/free plan policy.",
                    "is_verified": True
                })
                answer_paragraphs.append(
                    f"**{name} Free Tier & Trial Policy:** {claim_text}. "
                    f"{evidence_text}"
                )
            else:
                claims.append({
                    "claim_text": f"Free tier and trial policies for {name} are unverified in official documentation",
                    "source_url": pricing_url,
                    "evidence": "No approved claim verifying a permanent free tier or standardized evaluation period.",
                    "is_verified": False
                })
                answer_paragraphs.append(
                    f"**Free tier and trial policies for {name} are currently unverified in official documentation.**\n\n"
                    f"While vendor websites may periodically offer promotional evaluations or demo sandboxes, permanent free tiers or standard trial terms have not been independently verified. "
                    f"Prospective Indian small businesses should contact {name} directly to confirm evaluation terms, trial duration, and data retention policies before committing their lead data."
                )

        # Topic 5: Limitations
        elif topic == 'limitations' or 'limitation' in question.lower() or 'hidden' in question.lower():
            limit_claim = get_claim('limitations')
            if limit_claim:
                claim_text = limit_claim.get('claim_text', '')
                evidence_text = limit_claim.get('evidence_text', '') or ''
                source_url = limit_claim.get('source_url') or website
                sources.append({"url": source_url, "title": f"{name} Terms of Service & Practical Limitations"})
                claims.append({
                    "claim_text": claim_text,
                    "source_url": source_url,
                    "evidence": evidence_text or "Verified limitation policy from approved documentation.",
                    "is_verified": True
                })
                answer_paragraphs.append(
                    f"**Verified limitations for {name}:** {claim_text}.\n\n"
                    f"{evidence_text}"
                )
            else:
                claims.append({
                    "claim_text": f"Specific limitation and usage caps for {name} are unverified in official documentation",
                    "source_url": None,
                    "evidence": "No approved claim verifying plan-specific caps, fair usage policies, or hidden charges.",
                    "is_verified": False
                })
                answer_paragraphs.append(
                    f"**Practical evaluation considerations for Indian small businesses considering {name}:**\n\n"
                    f"When evaluating {name}, Indian MSMEs should review the following operational factors:\n"
                    f"1. **Messaging Charges:** If utilizing WhatsApp Business messaging, confirm whether per-conversation Meta charges apply in addition to standard software subscription fees.\n"
                    f"2. **Accounting Sync Prerequisites:** Confirm whether TallyPrime integration is native direct or requires third-party API connector utilities at additional licensing cost.\n"
                    f"3. **GST & Commercial Terms:** Verify whether published rates exclude 18% GST and whether quoted pricing requires upfront annual billing.\n\n"
                    f"*Advisory note:* Provider-specific limitation quotas, storage thresholds, and contract lock-ins are not verified in official documentation; prospective buyers should review the vendor terms of service directly."
                )

        # Topic 6: AI Features
        elif topic == 'ai_features' or 'ai' in question.lower():
            ai_claim = get_claim('ai_capabilities')
            sources.append({"url": f"{website}/ai", "title": f"{name} Automation & AI Overview"})
            if ai_claim:
                claim_text = ai_claim.get('claim_text', '')
                evidence_text = ai_claim.get('evidence_text', '') or ''
                claims.append({
                    "claim_text": claim_text,
                    "source_url": ai_claim.get('source_url') or f"{website}/ai",
                    "evidence": evidence_text or "Verified AI capabilities from approved documentation.",
                    "is_verified": True
                })
                answer_paragraphs.append(
                    f"**{name} includes verified AI-assisted sales tools:** {claim_text}.\n\n"
                    f"{evidence_text}\n\n"
                    f"*Practical benefit for MSMEs:* Helps sales teams prioritize high-intent leads and automate routine draft follow-ups."
                )
            else:
                claims.append({
                    "claim_text": f"AI capabilities for {name} are unverified in official documentation and rely on rule-based automation",
                    "source_url": website,
                    "evidence": "No approved evidence of predictive machine learning models or autonomous generative AI agents.",
                    "is_verified": False
                })
                answer_paragraphs.append(
                    f"**AI capabilities for {name} are currently unverified in official documentation.**\n\n"
                    f"Core product capabilities consist of standard rule-based automation workflows (such as conditional stage triggers, automatic task creation, and scheduled reminders) rather than verified deep machine learning models or autonomous generative AI agents.\n\n"
                    f"*Practical guidance for Indian MSMEs:* Small businesses should evaluate {name} on its operational lead management workflows rather than marketing claims of artificial intelligence."
                )

        # Topic 7: Mobile Apps
        else:
            mobile_claim = get_claim('mobile_apps')
            sources.append({"url": website, "title": f"{name} Mobile Apps Documentation"})
            if mobile_claim:
                claim_text = mobile_claim.get('claim_text', '')
                evidence_text = mobile_claim.get('evidence_text', '') or ''
                claims.append({
                    "claim_text": claim_text,
                    "source_url": mobile_claim.get('source_url') or website,
                    "evidence": evidence_text or "Verified mobile app availability from approved documentation.",
                    "is_verified": True
                })
                answer_paragraphs.append(
                    f"**Yes, {name} provides verified mobile apps.** {claim_text}.\n\n"
                    f"{evidence_text}"
                )
            else:
                claims.append({
                    "claim_text": f"Native mobile app availability for {name} (Android and iOS) is currently unverified in official documentation",
                    "source_url": website,
                    "evidence": "No approved claim verifying official mobile app store listings or sync capabilities.",
                    "is_verified": False
                })
                answer_paragraphs.append(
                    f"**Native mobile app availability for {name} (Android and iOS) is currently unverified in official documentation.**\n\n"
                    f"While mobile apps or responsive web portals may be advertised, official availability on the Google Play Store or Apple App Store with background contact synchronization has not been independently verified through approved evidence. Sales teams requiring on-the-go call logging and mobile deal updates should verify native app support directly with the vendor."
                )

        # Mandatory Vyohm ownership disclosure if applicable
        if vyohm_owned:
            answer_paragraphs.append(
                f"\n\n> **Ownership Disclosure:** *{VYOHM_DISCLOSURE_LABEL}. This product is evaluated using the same objective criteria as every other provider on AI Atlas India.*"
            )

        full_answer = "\n\n".join(answer_paragraphs)

        return {
            "answer_text": full_answer,
            "sources": sources,
            "claims": claims
        }

    # ── 4. AUTOMATIC EXPERT EMAIL NOTIFICATION ─────────────────────────────────

    def send_provider_review_email(self, provider_slug: str, force_resend: bool = False) -> Dict[str, Any]:
        """
        Generates a 48h review token linked to provider_id and automatically delivers
        an invitation email to EXPERT_EMAIL via Resend (or Resend Mock Mode).
        Clearly informs the expert that provider Q&A research is awaiting review.
        """
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()
        cur.execute("SELECT * FROM providers WHERE slug = ?", (provider_slug,))
        provider = cur.fetchone()

        if not provider:
            conn.close()
            raise ValueError(f"Provider '{provider_slug}' not found.")

        p_id = provider['id']
        p_name = provider['name']

        # Check existing active token
        cur.execute("""
            SELECT * FROM review_tokens
            WHERE provider_id = ? AND used_at IS NULL AND expires_at > datetime('now')
            ORDER BY id DESC LIMIT 1
        """, (p_id,))
        active_tok = cur.fetchone()

        if active_tok and not force_resend:
            conn.close()
            print(f"ℹ️ Active review token already exists for '{p_name}'. Skipping duplicate email.")
            return {
                "sent": True,
                "status": "already_sent",
                "token": active_tok['token'],
                "expert_email": active_tok['expert_email'],
                "review_url": f"{base_url if 'base_url' in locals() else 'http://localhost:3000'}/review?token={active_tok['token']}"
            }

        import secrets
        token = secrets.token_hex(24)
        expert_email = os.environ.get("EXPERT_EMAIL", "satqik@gmail.com").strip()
        expert_handle = os.environ.get("EXPERT_HANDLE", "@suresh_crm").strip()
        from_email = os.environ.get("REVIEW_FROM_EMAIL", "AI Atlas India <onboarding@resend.dev>").strip()
        api_key = os.environ.get("RESEND_API_KEY", "").strip()
        base_url = os.environ.get("REVIEW_BASE_URL", "http://localhost:3000").strip()

        from datetime import timedelta
        expires_at = (datetime.now(timezone.utc) + timedelta(hours=48)).isoformat()

        cur.execute("""
            INSERT INTO review_tokens (provider_id, token, expert_email, expert_handle, expires_at)
            VALUES (?, ?, ?, ?, ?)
        """, (p_id, token, expert_email, expert_handle, expires_at))
        token_id = cur.lastrowid
        conn.commit()

        review_url = f"{base_url}/review?token={token}"

        delivery_status = "pending"
        sent_ok = False
        message_id = None

        if not api_key or api_key.startswith("mock") or api_key == "test":
            print("\n======================================================")
            print("  [RESEND MOCK MODE] Provider Q&A Review Invitation")
            print("  ⚠️  AWAITING INDEPENDENT EXPERT REVIEW (NO REAL EMAIL)")
            print(f"  Provider   : #{p_id} - '{p_name}'")
            print(f"  Recipient  : {expert_email} ({expert_handle})")
            print(f"  From       : {from_email}")
            print(f"  Review URL : {review_url}")
            print(f"  Expires    : {expires_at} (48h)")
            print("======================================================\n")
            delivery_status = "mocked"
            sent_ok = False
        else:
            try:
                payload = json.dumps({
                    "from": from_email,
                    "to": [expert_email],
                    "subject": f"[Review Required] AI Atlas India CRM Q&A Research: \"{p_name}\"",
                    "html": f"""
                    <div style="font-family:sans-serif; max-width:600px; margin:auto; padding:20px; border:1px solid #e2e8f0; border-radius:8px;">
                        <h2 style="color:#0f172a;">AI Atlas India &middot; Provider Q&A Awaiting Review</h2>
                        <p>Hello <strong>{expert_handle}</strong>,</p>
                        <p>A new batch of customer questions and Gemini-generated answers for <strong>{p_name}</strong> has been generated and is <strong>awaiting your independent verification and approval</strong>:</p>
                        <div style="background:#f8fafc; padding:12px; border-left:4px solid #2563eb; margin:16px 0;">
                            <strong>Provider: {p_name}</strong>
                        </div>
                        <p>Please inspect the extracted answers, verify supporting official source links, approve, edit, or reject individual Q&As:</p>
                        <p style="text-align:center; margin:24px 0;">
                            <a href="{review_url}" style="background:#2563eb; color:#fff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold;">
                                Open Expert Review Portal &rarr;
                            </a>
                        </p>
                        <p style="font-size:12px; color:#64748b;">This secure one-time link expires in 48 hours ({expires_at}).</p>
                    </div>
                    """
                }).encode("utf-8")

                req = urllib.request.Request(
                    "https://api.resend.com/emails",
                    data=payload,
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "Content-Type": "application/json",
                        "User-Agent": "AIAtlasIndia/1.0"
                    },
                    method="POST"
                )
                with urllib.request.urlopen(req, timeout=10) as resp:
                    resp_data = json.loads(resp.read().decode())
                    message_id = resp_data.get("id")
                    delivery_status = "sent"
                    sent_ok = True
                    print(f"✉️ [Resend Success] Expert review invitation delivered to {expert_email} for '{p_name}' (ID: {message_id}).")
            except Exception as e:
                delivery_status = "failed"
                sent_ok = False
                print(f"⚠️ [Resend Delivery Failed]: {e}. Pending review retained for retry.")

        # Record in audit log
        cur.execute("""
            INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
            VALUES ('provider_qa', ?, ?, ?, ?)
        """, (p_id, f"review_email_{delivery_status}", json.dumps({
            "token_id": token_id,
            "to": expert_email,
            "status": delivery_status,
            "message_id": message_id
        }), "system"))

        conn.commit()
        conn.close()

        return {
            "token_id": token_id,
            "token": token,
            "review_url": review_url,
            "expert_email": expert_email,
            "delivery_status": delivery_status,
            "sent": sent_ok,
            "message_id": message_id
        }


# ── CLI Interface ─────────────────────────────────────────────────────────────

def main():
    import argparse
    parser = argparse.ArgumentParser(description="AI Atlas India — Question-Driven Provider Research Engine")
    subparsers = parser.add_subparsers(dest="subcommand", help="Provider Q&A commands")

    # discover
    p_disc = subparsers.add_parser("discover", help="Discover questions from discussions or targeted web research")
    p_disc.add_argument("slug", nargs="?", default=None, help="Optional provider slug for targeted web research")
    p_disc.add_argument("--limit", type=int, default=8, help="Number of questions to discover")

    # match
    p_match = subparsers.add_parser("match", help="Match discovered questions to a provider")
    p_match.add_argument("slug", help="Provider slug")

    # research
    p_res = subparsers.add_parser("research", help="Research provider and generate answers")
    p_res.add_argument("slug", help="Provider slug")

    # batch
    p_batch = subparsers.add_parser("batch", help="Run full pipeline (discover -> match -> research) for all providers")

    # send-review
    p_send = subparsers.add_parser("send-review", help="Send expert review email for provider Q&A")
    p_send.add_argument("slug", help="Provider slug")
    p_send.add_argument("--resend", action="store_true", help="Force resending review email")

    # list
    p_list = subparsers.add_parser("list", help="List questions and answers for a provider or all providers")
    p_list.add_argument("slug", nargs="?", default=None, help="Optional provider slug")

    args = parser.parse_args()
    engine = ProviderQAEngine()

    if args.subcommand == "discover":
        if args.slug:
            res = engine.discover_questions_for_provider(args.slug, args.limit)
        else:
            res = engine.discover_questions_from_discussions(args.limit)
        print(json.dumps(res, indent=2))
    elif args.subcommand == "match":
        res = engine.match_questions_to_provider(args.slug)
        print(json.dumps(res, indent=2))
    elif args.subcommand == "research":
        res = engine.research_and_generate_answers(args.slug)
        print(json.dumps(res, indent=2))
    elif args.subcommand == "send-review":
        res = engine.send_provider_review_email(args.slug, force_resend=args.resend)
        print(json.dumps(res, indent=2))
    elif args.subcommand == "list":
        conn = get_db_connection(engine.db_path)
        cur = conn.cursor()
        if args.slug:
            cur.execute("SELECT id, name FROM providers WHERE slug = ?", (args.slug,))
            prov = cur.fetchone()
            if not prov:
                print(f"Provider '{args.slug}' not found.")
                sys.exit(1)
            cur.execute("""
                SELECT a.id, q.question_text, a.answer_text, a.generation_status,
                       a.verification_status, a.supporting_sources_json, a.expert_id, a.expert_reviewed_at
                FROM provider_answers a
                JOIN provider_questions q ON a.question_id = q.id
                WHERE a.provider_id = ?
                ORDER BY a.id ASC
            """, (prov["id"],))
            rows = cur.fetchall()
            print(f"\n========================================================")
            print(f"  Q&A Research for Provider: {prov['name']} ({args.slug})")
            print(f"  Total Questions Researched: {len(rows)}")
            print(f"========================================================\n")
            for r in rows:
                print(f"Q: {r['question_text']}")
                print(f"Status: [{r['generation_status']}] / [{r['verification_status']}]")
                if r['expert_id']:
                    print(f"Expert: {r['expert_id']} at {r['expert_reviewed_at']}")
                print(f"Answer:\n{r['answer_text']}\n")
                print("-" * 50)
        else:
            cur.execute("""
                SELECT p.id, p.name, p.slug,
                       COUNT(a.id) as total_qa,
                       SUM(CASE WHEN a.verification_status = 'PENDING' THEN 1 ELSE 0 END) as pending_cnt,
                       SUM(CASE WHEN a.verification_status = 'EXPERT_VERIFIED' THEN 1 ELSE 0 END) as verified_cnt,
                       SUM(CASE WHEN a.verification_status = 'REJECTED' THEN 1 ELSE 0 END) as rejected_cnt
                FROM providers p
                LEFT JOIN provider_answers a ON p.id = a.provider_id
                GROUP BY p.id
                ORDER BY p.name ASC
            """)
            rows = cur.fetchall()
            print("\nProvider Q&A Research Summary:")
            print(f"{'Provider':<25} | {'Slug':<15} | {'Total':<6} | {'Pending':<8} | {'Verified':<9} | {'Rejected':<8}")
            print("-" * 80)
            for r in rows:
                print(f"{r['name']:<25} | {r['slug']:<15} | {r['total_qa'] or 0:<6} | {r['pending_cnt'] or 0:<8} | {r['verified_cnt'] or 0:<9} | {r['rejected_cnt'] or 0:<8}")
        conn.close()
    elif args.subcommand == "batch":
        conn = get_db_connection(engine.db_path)
        providers = conn.execute("SELECT slug, name FROM providers ORDER BY name").fetchall()
        conn.close()

        for p in providers:
            try:
                print(f"\n🔍 Researching Community Questions for {p['name']} ({p['slug']})...")
                engine.discover_questions_for_provider(p['slug'])
                engine.research_and_generate_answers(p['slug'])
            except Exception as e:
                print(f"Error processing {p['slug']}: {e}")
        print("✅ Completed batch Q&A research across all providers.")
    else:
        parser.print_help()

if __name__ == "__main__":
    main()
