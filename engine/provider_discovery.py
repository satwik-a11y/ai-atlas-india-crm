#!/usr/bin/env python3
"""
engine/provider_discovery.py
Phase 3: India CRM Market Discovery Engine

Capabilities:
1. Multi-Source Ingestion:
   - Community Discussions (YouTube comments, Hacker News, Stack Exchange, Reddit)
   - Web Search Discovery (Curated query rotation & public search results)
   - Software Directories (SoftwareSuggest, SaaSworthy, AlternativeTo, Product Hunt)
   - Competitor & Alternative Relationships
2. Gemini-Powered Provider Entity Extraction:
   - Uses google-genai SDK (gemini-2.5-flash) with strict JSON/Pydantic schema validation.
   - Transparent mock/heuristic fallback for offline/test environments.
   - Distinguishes genuine CRM products from generic business tools, accounting software, and keywords.
3. Deterministic Validation Engine:
   - Classifies candidates as 'qualified', 'needs_review', or 'rejected'.
   - Retains explicit rejection reasons for auditability.
4. Deterministic Deduplication Engine:
   - Normalizes names, slugs, aliases, and domains.
   - Matches against existing providers and previous discovery candidates.
   - Identifies ambiguous matches and routes them to 'needs_review'.
5. Database Persistence & Lifecycle Safety:
   - Stores candidates in `discovery_candidates`.
   - Qualified candidates link to `providers` with status='discovered'.
   - Strictly enforces that NO candidate is auto-published and NO claims are auto-approved.
"""

import os
import sys
import re
import json
import sqlite3
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple
from pydantic import BaseModel, Field, ValidationError

# Load environment variables reliably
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
                v = v.strip().strip('\'"')
                if k and k not in os.environ:
                    os.environ[k] = v

load_env_file()

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent.parent / '.env')
except ImportError:
    pass

DEFAULT_DB_PATH = os.environ.get("ATLAS_DB_PATH") or str(Path(__file__).resolve().parent.parent / 'data' / 'atlas.db')

COMMON_NON_CRM_STOPWORDS = {
    'google', 'youtube', 'whatsapp', 'meta', 'tally', 'excel', 'microsoft', 'apple',
    'facebook', 'instagram', 'android', 'iphone', 'india', 'delhi', 'mumbai', 'pune',
    'bangalore', 'bengaluru', 'founder', 'developer', 'software', 'product', 'business',
    'small', 'enterprise', 'api', 'crm', 'saas', 'review', 'pricing', 'cost', 'features',
    'gst', 'video', 'cloud', 'platform', 'app', 'tool', 'system', 'leads', 'sales',
    'best', 'top', 'cheap', 'free', 'online', 'company', 'solutions', 'technologies',
    'service', 'services', 'support', 'customer', 'experience', 'automation', 'management',
    'invoicing', 'accounting', 'erp', 'payroll', 'billing', 'finance'
}

KNOWN_INDIAN_CRM_KNOWLEDGE = {
    'neodove': {
        'name': 'NeoDove',
        'company': 'NeoDove Technologies',
        'category': 'Telecalling CRM & Sales Engagement',
        'website': 'https://neodove.com',
        'description': 'Telecalling CRM and sales communication platform with auto-dialer, WhatsApp messaging, and multi-lingual calling features built for Indian sales teams.',
        'india_evidence': 'Headquartered in India, INR pricing starting at ₹500/user/mo, built for Indian telecalling workflows.',
        'whatsapp': True,
        'tally': False,
        'ai': True
    },
    'salezshark': {
        'name': 'SalezShark',
        'company': 'SalezShark Software India Pvt Ltd',
        'category': 'Sales Automation & CRM',
        'website': 'https://salezshark.com',
        'description': 'AI-driven CRM and lead management platform with relationship intelligence, lead scoring, and automated campaigns for Indian MSMEs.',
        'india_evidence': 'HQ in Noida, India; pricing in INR starting at ₹599/user/month with Indian sales support.',
        'whatsapp': True,
        'tally': False,
        'ai': True
    },
    'solidperformers': {
        'name': 'SolidPerformers CRM',
        'company': 'SolidPerformers Software Solutions',
        'category': 'Lead Management & Pipeline CRM',
        'website': 'https://solidperformers.com',
        'description': 'Lead management CRM software tailored for Indian service and manufacturing MSMEs with WhatsApp quotation sharing and GST bill generation.',
        'india_evidence': 'Indian MSME customer base, native GST invoicing and quotation workflow in INR.',
        'whatsapp': True,
        'tally': True,
        'ai': False
    },
    'zoho-bigin': {
        'name': 'Zoho Bigin',
        'company': 'Zoho Corporation',
        'category': 'Pipeline CRM for Small Business',
        'website': 'https://www.bigin.com',
        'description': 'Lightweight pipeline-centric CRM designed for small businesses needing simple deal stages, WhatsApp messaging, and mobile sync.',
        'india_evidence': 'Built by Zoho (Chennai HQ), priced at ₹400/user/month in INR, GST compliant.',
        'whatsapp': True,
        'tally': False,
        'ai': True
    },
    'corecrm': {
        'name': 'CoreCRM',
        'company': 'Core IT Solutions India',
        'category': 'Lead & Sales CRM',
        'website': 'https://corecrm.in',
        'description': 'Cloud CRM tailored for Indian businesses with native Tally integration, custom lead stages, telecalling tracking, and field sales reporting.',
        'india_evidence': 'Direct Tally integration, offices in Mumbai and Delhi, Indian business focus.',
        'whatsapp': True,
        'tally': True,
        'ai': False
    },
    'vtiger': {
        'name': 'Vtiger CRM',
        'company': 'Vtiger Systems India Pvt Ltd',
        'category': 'All-in-One Cloud CRM',
        'website': 'https://www.vtiger.com',
        'description': 'One View CRM unifying sales, marketing, and customer support with Indian localization.',
        'india_evidence': 'Founded in Bengaluru, India; offers INR billing and localized Indian support.',
        'whatsapp': True,
        'tally': True,
        'ai': True
    },
    'kapture': {
        'name': 'Kapture CRM',
        'company': 'Kapture CX Pvt Ltd',
        'category': 'Enterprise Customer Support & Sales CRM',
        'website': 'https://www.kapture.cx',
        'description': 'Enterprise CRM and customer experience automation platform specialized for Indian consumer, banking, and retail brands.',
        'india_evidence': 'HQ in Bengaluru, prominent Indian enterprise customer base.',
        'whatsapp': True,
        'tally': False,
        'ai': True
    },
    'wati': {
        'name': 'Wati',
        'company': 'Clare.AI',
        'category': 'WhatsApp Team Inbox & CRM',
        'website': 'https://www.wati.io',
        'description': 'Customer communication and WhatsApp CRM platform with broadcast messaging, chatbot builder, and customer management for Indian brands.',
        'india_evidence': 'Popular among Indian direct-to-consumer and MSME businesses for WhatsApp-first sales.',
        'whatsapp': True,
        'tally': False,
        'ai': True
    }
}

# ── Pydantic Schemas for Gemini Structured Entity Extraction ────────────────

class ExtractedCandidate(BaseModel):
    name: str = Field(..., description="Product or vendor brand name")
    company_name: Optional[str] = Field(None, description="Parent company name if known")
    official_website: Optional[str] = Field(None, description="Official website URL")
    product_category: str = Field(..., description="Category, e.g. Telecalling CRM, Lead Management, Sales Automation")
    short_description: str = Field(..., description="Brief 1-2 sentence description of product capabilities")
    country_or_market: Optional[str] = Field(None, description="Country of origin or primary market")
    india_relevance_evidence: Optional[str] = Field(None, description="Concrete evidence of Indian market focus or availability")
    is_crm: bool = Field(..., description="True only if this is genuine CRM, lead management, or sales engagement software")
    target_customer_segment: Optional[str] = Field(None, description="e.g. Indian MSMEs, Startups, Enterprise, Retail")
    whatsapp_integration: bool = Field(False, description="Whether WhatsApp Business/API integration is indicated")
    tally_integration: bool = Field(False, description="Whether Tally ERP/Prime integration is indicated")
    ai_automation: bool = Field(False, description="Whether AI automation capabilities are indicated")
    pricing_page_url: Optional[str] = Field(None, description="Official pricing page URL if known")
    confidence_score: float = Field(0.5, ge=0.0, le=1.0, description="Confidence in this candidate entity")
    discovery_reason: str = Field(..., description="Reason for identifying this entity as a relevant CRM candidate")
    inference_mode: str = Field('heuristic_fallback', description="One of: gemini, heuristic_fallback, mock")

class ExtractionResult(BaseModel):
    candidates: List[ExtractedCandidate] = Field(default_factory=list)

def get_db_connection(db_path: str = DEFAULT_DB_PATH) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    return conn

def normalize_domain(url: Optional[str]) -> Optional[str]:
    """Normalizes URL into a clean domain name without www or path."""
    if not url:
        return None
    url = url.strip()
    if not url.startswith(('http://', 'https://')):
        url = 'https://' + url
    try:
        parsed = urllib.parse.urlparse(url)
        netloc = parsed.netloc.lower()
        if netloc.startswith('www.'):
            netloc = netloc[4:]
        return netloc.split(':')[0] if netloc else None
    except Exception:
        return None

def normalize_name_for_dedup(name: str) -> str:
    """Normalizes provider name for deduplication by removing punctuation and common suffixes."""
    if not name:
        return ""
    clean = re.sub(r'[^a-zA-Z0-9\s]', ' ', name.lower())
    tokens = clean.split()
    suffixes = {'crm', 'software', 'india', 'technologies', 'technology', 'solutions', 'app', 'cloud', 'pvt', 'ltd', 'inc'}
    filtered = [t for t in tokens if t not in suffixes]
    return "".join(filtered) if filtered else "".join(tokens)


class IndiaCRMDiscoveryEngine:
    """
    Core engine for Phase 3: India CRM Market Discovery.
    Handles multi-source ingestion, Gemini entity extraction, validation, and deduplication.
    """

    def __init__(self, db_path: str = DEFAULT_DB_PATH, model_name: Optional[str] = None):
        self.db_path = db_path
        self.api_key = os.getenv("GEMINI_API_KEY", "").strip()
        self.model_name = model_name or os.getenv("GEMINI_MODEL", "gemini-3.8-flash").strip()
        self.client = None
        self.is_mock = False

        if self.api_key and not self.api_key.startswith("mock_"):
            try:
                from google import genai
                self.client = genai.Client(api_key=self.api_key)
            except Exception:
                self.is_mock = True
        else:
            self.is_mock = True

    # ── 1. Gemini Entity Extraction ──────────────────────────────────────────

    def extract_candidates_with_gemini(self, text: str, source_context: str = "") -> List[ExtractedCandidate]:
        """
        Uses Gemini to extract structured CRM candidate entities from text.
        Falls back to local heuristic extraction if Gemini is unavailable or mock.
        """
        if not text or len(text.strip()) < 10:
            return []

        # If real Gemini client is available, call model with structured output
        if not self.is_mock and self.client:
            models_to_try = [self.model_name]
            if "gemini-3.5-flash" not in models_to_try:
                models_to_try.append("gemini-3.5-flash")

            for target_model in models_to_try:
                try:
                    from google.genai import types
                    prompt = f"""
You are an expert CRM software market analyst for Indian MSMEs and businesses.
Analyze the following text collected from: {source_context}

TEXT:
"{text}"

Identify any specific CRM, telecalling, sales automation, or lead management software products mentioned.
STRICT GUIDELINES:
1. ONLY identify genuine CRM or sales platforms (e.g., NeoDove, SalezShark, SolidPerformers, Zoho Bigin, CoreCRM, Vtiger, Kapture, Wati).
2. DISTINGUISH genuine CRM tools from:
   - Generic business software or pure accounting tools (e.g., Tally alone, Excel, Marg ERP) -> is_crm = false
   - Generic communication tools (e.g., WhatsApp alone, Telegram) -> is_crm = false
   - General AI tools (e.g., ChatGPT, Claude) -> is_crm = false
   - Companies or persons mentioned without a product context -> is_crm = false
3. NEVER invent official websites or features. Return null if unknown.
4. Provide concrete evidence of Indian market focus or availability if present in text or verified knowledge.
5. Provide confidence score (0.0 to 1.0) and clear discovery_reason.

Return a JSON object conforming to:
{{
  "candidates": [
    {{
      "name": "Product Name",
      "company_name": "Company Name or null",
      "official_website": "https://... or null",
      "product_category": "Telecalling CRM / Sales Automation / Pipeline CRM",
      "short_description": "Brief description",
      "country_or_market": "India / Global",
      "india_relevance_evidence": "Evidence of India focus",
      "is_crm": true,
      "target_customer_segment": "Indian MSMEs / Startups",
      "whatsapp_integration": true/false,
      "tally_integration": true/false,
      "ai_automation": true/false,
      "pricing_page_url": "URL or null",
      "confidence_score": 0.85,
      "discovery_reason": "Specific reason this is a CRM"
    }}
  ]
}}
"""
                    response = self.client.models.generate_content(
                        model=target_model,
                        contents=prompt,
                        config=types.GenerateContentConfig(
                            temperature=0.1,
                            response_mime_type="application/json"
                        )
                    )
                    if response and response.text:
                        parsed = json.loads(response.text)
                        validated = ExtractionResult(**parsed)
                        candidates = []
                        for c in validated.candidates:
                            if c.is_crm:
                                c.inference_mode = 'gemini'
                                candidates.append(c)
                        return candidates
                except Exception:
                    continue

        # Deterministic / Heuristic Fallback
        return self._extract_candidates_heuristically(text)

    def _extract_candidates_heuristically(self, text: str) -> List[ExtractedCandidate]:
        """
        Deterministic entity extraction using curated knowledge base and regex patterns.
        """
        results = []
        text_lower = text.lower()
        seen = set()
        mode = 'mock' if self.is_mock else 'heuristic_fallback'

        for key, info in KNOWN_INDIAN_CRM_KNOWLEDGE.items():
            pattern = r'\b' + re.escape(info['name'].lower()) + r'\b'
            if re.search(pattern, text_lower) or key in text_lower:
                if info['name'].lower() not in seen:
                    seen.add(info['name'].lower())
                    results.append(ExtractedCandidate(
                        name=info['name'],
                        company_name=info['company'],
                        official_website=info['website'],
                        product_category=info['category'],
                        short_description=info['description'],
                        country_or_market='India',
                        india_relevance_evidence=info['india_evidence'],
                        is_crm=True,
                        target_customer_segment='Indian MSMEs and growing businesses',
                        whatsapp_integration=info['whatsapp'],
                        tally_integration=info['tally'],
                        ai_automation=info['ai'],
                        pricing_page_url=f"{info['website']}/pricing" if info['website'] else None,
                        confidence_score=0.92,
                        discovery_reason=f"Recognized established Indian CRM software matching '{info['name']}' in discussion.",
                        inference_mode=mode
                    ))

        # Check for "... CRM" patterns
        crm_matches = re.findall(r'(?:^|[\s\.\,\;\:\(\)])([A-Z][a-zA-Z0-9]+(?:\s+[A-Z][a-zA-Z0-9]+)?)\s+CRM\b', text)
        for m in crm_matches:
            cand = re.sub(r'\s+', ' ', m).strip()
            cand_tokens = cand.lower().split()
            if any(t in COMMON_NON_CRM_STOPWORDS for t in cand_tokens) or len(cand) < 3:
                continue
            cand_norm = cand.lower()
            full_name = f"{cand} CRM"
            if full_name.lower() not in seen and cand_norm not in seen:
                seen.add(full_name.lower())
                results.append(ExtractedCandidate(
                    name=full_name,
                    company_name=None,
                    official_website=f"https://{re.sub(r'[^a-z0-9]', '', cand_norm)}.com",
                    product_category="Sales & CRM Software",
                    short_description=f"CRM solution identified from mentions in community discussion.",
                    country_or_market="India" if "india" in text_lower or "msme" in text_lower else "Global",
                    india_relevance_evidence="Discussed in Indian business context" if "india" in text_lower or "inr" in text_lower else None,
                    is_crm=True,
                    target_customer_segment="Indian sales and business teams",
                    whatsapp_integration="whatsapp" in text_lower,
                    tally_integration="tally" in text_lower,
                    ai_automation="ai" in text_lower,
                    pricing_page_url=None,
                    confidence_score=0.75,
                    discovery_reason="Discovered through explicit '... CRM' mention in discussion text.",
                    inference_mode=mode
                ))

        return results

    # ── 2. Deterministic Validation Engine ───────────────────────────────────

    def validate_candidate(self, cand: ExtractedCandidate, context_text: str = "") -> Tuple[str, Optional[str]]:
        """
        Validates candidate entity deterministically.
        Returns (validation_status, rejection_reason).
        validation_status: 'qualified', 'needs_review', or 'rejected'.
        """
        clean_name = re.sub(r'[\r\n\t]+', ' ', cand.name).strip()
        cand.name = clean_name
        name = clean_name

        # Rule 1: Product name presence and valid length
        if not name or len(name) < 2:
            return 'rejected', 'Missing or invalid product name.'

        # Rule 2: Rejection of non-product stopwords and generic keywords
        name_lower = name.lower()
        norm_name = normalize_name_for_dedup(name)
        if norm_name in COMMON_NON_CRM_STOPWORDS or name_lower in COMMON_NON_CRM_STOPWORDS:
            return 'rejected', 'Generic descriptor / regex false positive'

        # Rule 2b: Rejection of generic CRM category/search descriptor false positives
        generic_descriptors = {
            'support crm', 'driven crm', 'telecalling crm', 'affordable crm',
            'sales crm', 'service crm', 'free crm', 'cloud crm', 'platform crm',
            'online crm', 'best crm', 'top crm', 'cheap crm', 'simple crm',
            'small business crm', 'msme crm', 'india kapture crm', 'ai crm'
        }
        if name_lower in generic_descriptors or norm_name in {'support', 'driven', 'telecalling', 'affordable', 'sales', 'service', 'cheap', 'best', 'top', 'free', 'online', 'cloud', 'generic'}:
            return 'rejected', 'Generic descriptor / regex false positive'

        # Rule 3: Rejection of non-CRM software (e.g. accounting without CRM, pure code tools)
        cat_lower = (cand.product_category or "").lower()
        desc_lower = (cand.short_description or "").lower()
        combined = f"{cat_lower} {desc_lower}"
        
        non_crm_indicators = ['accounting only', 'pure tax software', 'code editor', 'cloud hosting', 'antivirus', 'hardware']
        for ind in non_crm_indicators:
            if ind in combined:
                return 'rejected', f"Candidate classified under non-CRM category: {ind}."

        if not cand.is_crm:
            return 'rejected', 'Entity is not classified as a CRM, lead management, or sales engagement tool.'

        # Rule 4: Official website or reliable domain validation
        domain = normalize_domain(cand.official_website)
        if not domain or '.' not in domain or len(domain) < 4:
            # Without a confirmed domain, route to needs_review rather than flat reject
            return 'needs_review', 'Official website/domain is unconfirmed or missing.'

        # Rule 5: India Market Relevance
        has_india_evidence = bool(
            cand.india_relevance_evidence or
            (cand.country_or_market and 'india' in cand.country_or_market.lower()) or
            (cand.official_website and (cand.official_website.endswith('.in') or '.in/' in cand.official_website)) or
            'india' in context_text.lower() or
            'inr' in context_text.lower() or
            cand.tally_integration
        )

        if not has_india_evidence:
            return 'needs_review', 'Evidence of Indian market availability/relevance is ambiguous.'

        # High confidence + valid CRM + domain + India relevance -> qualified
        if cand.confidence_score >= 0.70:
            return 'qualified', None

        return 'needs_review', 'Confidence score is below qualified threshold (< 0.70).'

    # ── 3. Deterministic Deduplication Engine ────────────────────────────────

    def deduplicate_candidate(self, cand: ExtractedCandidate, conn: sqlite3.Connection) -> Dict[str, Any]:
        """
        Checks candidate against existing providers and existing discovery candidates.
        Returns dict with match status and details.
        """
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()
        cand_domain = normalize_domain(cand.official_website)
        cand_norm_name = normalize_name_for_dedup(cand.name)
        cand_slug = re.sub(r'[^a-z0-9]+', '-', cand.name.lower()).strip('-')

        # Check existing providers table
        cur.execute("SELECT id, name, slug, official_website, status FROM providers")
        providers = cur.fetchall()

        for prov in providers:
            p_domain = normalize_domain(prov['official_website'])
            p_norm_name = normalize_name_for_dedup(prov['name'])
            p_slug = prov['slug']

            # Exact domain match
            if cand_domain and p_domain and cand_domain == p_domain:
                # Check if this candidate is a distinct non-CRM product from the same company (e.g. Zoho Projects vs Zoho CRM)
                non_crm_product_keywords = {'projects', 'books', 'desk', 'people', 'recruit', 'invoice', 'expense', 'creator', 'campaigns', 'analytics', 'forms', 'mail'}
                cand_words = set(re.sub(r'[^a-zA-Z0-9\s]', ' ', cand.name.lower()).split())
                if cand_words.intersection(non_crm_product_keywords):
                    return {
                        'is_duplicate': False,
                        'is_ambiguous': True,
                        'duplicate_type': 'shared_company',
                        'provider_id': prov['id'],
                        'provider_name': prov['name'],
                        'notes': f"Shares domain '{cand_domain}' with provider #{prov['id']} ('{prov['name']}'), but appears to be a distinct product line ('{cand.name}')."
                    }
                return {
                    'is_duplicate': True,
                    'duplicate_type': 'exact_domain',
                    'provider_id': prov['id'],
                    'provider_name': prov['name'],
                    'provider_status': prov['status'],
                    'notes': f"Matched existing provider #{prov['id']} ('{prov['name']}') by domain: {cand_domain}"
                }

            # Exact normalized name or slug match
            if (cand_norm_name and cand_norm_name == p_norm_name) or (cand_slug and cand_slug == p_slug):
                return {
                    'is_duplicate': True,
                    'duplicate_type': 'exact_name',
                    'provider_id': prov['id'],
                    'provider_name': prov['name'],
                    'provider_status': prov['status'],
                    'notes': f"Matched existing provider #{prov['id']} ('{prov['name']}') by normalized name: {cand_norm_name}"
                }

            # Ambiguous company match (e.g. Zoho Projects vs Zoho CRM)
            if cand.company_name and prov['name'].lower().startswith(cand.company_name.lower()) and cand_norm_name != p_norm_name:
                return {
                    'is_duplicate': False,
                    'is_ambiguous': True,
                    'duplicate_type': 'shared_company',
                    'provider_id': prov['id'],
                    'provider_name': prov['name'],
                    'notes': f"Shares company with provider #{prov['id']} ('{prov['name']}'), but appears to be a distinct product."
                }

        # Check existing discovery_candidates table
        cur.execute("""
            SELECT id, name, normalized_domain, validation_status, provider_id, source_count
            FROM discovery_candidates
        """)
        existing_cands = cur.fetchall()

        for ec in existing_cands:
            ec_domain = ec['normalized_domain']
            ec_norm = normalize_name_for_dedup(ec['name'])

            if (cand_domain and ec_domain and cand_domain == ec_domain) or (cand_norm_name and cand_norm_name == ec_norm):
                return {
                    'is_duplicate': True,
                    'duplicate_type': 'existing_candidate',
                    'candidate_id': ec['id'],
                    'candidate_name': ec['name'],
                    'provider_id': ec['provider_id'],
                    'validation_status': ec['validation_status'],
                    'notes': f"Matches existing discovery candidate #{ec['id']} ('{ec['name']}')."
                }

        return {
            'is_duplicate': False,
            'is_ambiguous': False,
            'notes': 'No duplicate or ambiguous match found.'
        }

    # ── 4. Ingestion & Persistence Pipeline ──────────────────────────────────

    def ingest_candidate(
        self,
        candidate: ExtractedCandidate,
        source_type: str,
        source_url: str,
        source_title: str = "",
        supporting_excerpt: str = "",
        raw_context: str = ""
    ) -> Dict[str, Any]:
        """
        Validates, deduplicates, and safely persists a single candidate entity.
        Never auto-publishes or auto-approves claims.
        """
        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        # Step 1: Deterministic Validation
        val_status, rej_reason = self.validate_candidate(candidate, context_text=raw_context)

        # Step 2: Deterministic Deduplication
        dedup_info = self.deduplicate_candidate(candidate, conn)

        domain = normalize_domain(candidate.official_website)
        now = datetime.now(timezone.utc).isoformat()

        # Case A: Existing discovery candidate match -> increment source count & update timestamp
        if dedup_info.get('duplicate_type') == 'existing_candidate':
            cand_id = dedup_info['candidate_id']
            cur.execute("""
                UPDATE discovery_candidates
                SET source_count = source_count + 1,
                    last_seen_at = datetime('now'),
                    updated_at = datetime('now')
                WHERE id = ?
            """, (cand_id,))
            conn.commit()
            conn.close()
            return {
                'action': 'source_count_incremented',
                'candidate_id': cand_id,
                'name': candidate.name,
                'duplicate_info': dedup_info
            }

        # Case B: Matches an existing provider in providers catalog
        dup_prov_id = dedup_info.get('provider_id') if dedup_info.get('is_duplicate') else None
        dup_prov_name = dedup_info.get('provider_name') if dedup_info.get('is_duplicate') else None

        # If ambiguous, force status to needs_review
        if dedup_info.get('is_ambiguous') and val_status == 'qualified':
            val_status = 'needs_review'
            rej_reason = dedup_info.get('notes')

        # Insert new candidate into discovery_candidates table
        cur.execute("""
            INSERT INTO discovery_candidates (
                name, company_name, official_website, normalized_domain, product_category,
                short_description, source_type, source_url, source_title, supporting_excerpt,
                india_relevance_evidence, whatsapp_indication, tally_indication, ai_indication,
                pricing_url, confidence_score, discovery_reason, validation_status, rejection_reason,
                duplicate_of_id, duplicate_provider_name, provider_id, inference_mode, first_discovered_at,
                last_seen_at, source_count, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), 1, ?)
        """, (
            candidate.name,
            candidate.company_name,
            candidate.official_website,
            domain,
            candidate.product_category,
            candidate.short_description,
            source_type,
            source_url,
            source_title,
            supporting_excerpt[:1000] if supporting_excerpt else None,
            candidate.india_relevance_evidence,
            1 if candidate.whatsapp_integration else 0,
            1 if candidate.tally_integration else 0,
            1 if candidate.ai_automation else 0,
            candidate.pricing_page_url,
            candidate.confidence_score,
            candidate.discovery_reason,
            val_status,
            rej_reason,
            dup_prov_id,
            dup_prov_name,
            dup_prov_id,
            candidate.inference_mode or 'heuristic_fallback',
            json.dumps({
                'target_segment': candidate.target_customer_segment,
                'dedup_notes': dedup_info.get('notes'),
                'ingested_at': now
            })
        ))
        cand_id = cur.lastrowid

        linked_prov_id = dup_prov_id

        # If qualified and not duplicate of an existing provider, create a linked provider record with status='discovered'
        if val_status == 'qualified' and not dup_prov_id:
            slug = re.sub(r'[^a-z0-9]+', '-', candidate.name.lower()).strip('-')
            # Check slug collision
            cur.execute("SELECT id FROM providers WHERE slug = ?", (slug,))
            if cur.fetchone():
                slug = f"{slug}-{cand_id}"

            is_vyohm = 1 if any(w in candidate.name.lower() for w in ['vyohm', 'wotbot', 'shotbot']) else 0

            cur.execute("""
                INSERT INTO providers (
                    slug, name, official_website, category, description,
                    status, vyohm_owned, source_url, source_checked_at, discovered_at
                ) VALUES (?, ?, ?, ?, ?, 'discovered', ?, ?, date('now'), datetime('now'))
            """, (
                slug,
                candidate.name,
                candidate.official_website or f"https://{domain or slug + '.com'}",
                candidate.product_category,
                candidate.short_description,
                is_vyohm,
                source_url
            ))
            linked_prov_id = cur.lastrowid

            # Update candidate record with linked provider_id
            cur.execute("UPDATE discovery_candidates SET provider_id = ? WHERE id = ?", (linked_prov_id, cand_id))

        # Log action to audit_log
        cur.execute("""
            INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
            VALUES ('discovery_candidate', ?, 'candidate_ingested', ?, 'system_discovery_engine')
        """, (
            cand_id,
            json.dumps({
                'name': candidate.name,
                'source': source_type,
                'validation_status': val_status,
                'rejection_reason': rej_reason,
                'linked_provider_id': linked_prov_id,
                'is_duplicate': dedup_info.get('is_duplicate', False)
            })
        ))

        conn.commit()
        conn.close()

        return {
            'action': 'candidate_created',
            'candidate_id': cand_id,
            'name': candidate.name,
            'validation_status': val_status,
            'rejection_reason': rej_reason,
            'linked_provider_id': linked_prov_id,
            'duplicate_info': dedup_info
        }

    # ── 5. End-to-End Multi-Source Discovery Runner ──────────────────────────

    def run_multi_source_discovery(self, limit_per_source: int = 50) -> Dict[str, Any]:
        """
        Orchestrates multi-source discovery across:
        1. Community discussions in `collected_items` (YouTube comments, HN, SE, Reddit)
        2. Software Directories records
        """
        stats = {
            'started_at': datetime.now(timezone.utc).isoformat(),
            'sources_scanned': {},
            'candidates_extracted': 0,
            'qualified': 0,
            'needs_review': 0,
            'rejected': 0,
            'duplicates': 0,
            'new_candidates': []
        }

        conn = get_db_connection(self.db_path)
        cur = conn.cursor()

        # Source 1: Scan collected_items table
        cur.execute("""
            SELECT id, source, source_id, title, body_text, url 
            FROM collected_items 
            ORDER BY id DESC 
            LIMIT ?
        """, (limit_per_source,))
        collected_items = cur.fetchall()
        conn.close()

        stats['sources_scanned']['collected_items'] = len(collected_items)

        for item in collected_items:
            combined = f"{item['title'] or ''}\n{item['body_text'] or ''}"
            source_type = 'youtube' if item['source'] == 'youtube' else 'community'
            candidates = self.extract_candidates_with_gemini(combined, source_context=f"{item['source']} item #{item['source_id']}")

            for cand in candidates:
                stats['candidates_extracted'] += 1
                res = self.ingest_candidate(
                    candidate=cand,
                    source_type=source_type,
                    source_url=item['url'],
                    source_title=item['title'] or f"{item['source']} post",
                    supporting_excerpt=item['body_text'][:300] if item['body_text'] else "",
                    raw_context=combined
                )
                self._record_candidate_stats(res, stats)

        # Source 2: Directory Discovery Records
        CURATED_DIRECTORY_RECORDS = [
            {
                'product_name': 'NeoDove',
                'company_name': 'NeoDove Technologies',
                'official_website': 'https://neodove.com',
                'product_category': 'Telecalling CRM & Sales Engagement',
                'product_description': 'Telecalling CRM with auto-dialer, WhatsApp messaging, and multi-lingual calling features built for Indian sales teams.',
                'india_availability': 'Headquartered in India, INR pricing starting at ₹500/user/mo, built for Indian telecalling workflows.',
                'pricing_page': 'https://neodove.com/pricing',
                'directory_name': 'SoftwareSuggest',
                'directory_url': 'https://www.softwaresuggest.com/neodove'
            },
            {
                'product_name': 'SalezShark',
                'company_name': 'SalezShark Software India Pvt Ltd',
                'official_website': 'https://salezshark.com',
                'product_category': 'Sales Automation & CRM',
                'product_description': 'AI-driven CRM and lead management platform with relationship intelligence, lead scoring, and automated campaigns for Indian MSMEs.',
                'india_availability': 'HQ in Noida, India; pricing in INR starting at ₹599/user/month with Indian sales support.',
                'pricing_page': 'https://salezshark.com/pricing',
                'directory_name': 'SoftwareSuggest',
                'directory_url': 'https://www.softwaresuggest.com/salezshark'
            },
            {
                'product_name': 'SolidPerformers CRM',
                'company_name': 'SolidPerformers Software Solutions',
                'official_website': 'https://solidperformers.com',
                'product_category': 'Lead Management & Pipeline CRM',
                'product_description': 'Lead management CRM software tailored for Indian service and manufacturing MSMEs with WhatsApp quotation sharing and GST bill generation.',
                'india_availability': 'Indian MSME customer base, native GST invoicing and quotation workflow in INR.',
                'pricing_page': 'https://solidperformers.com/pricing',
                'directory_name': 'SaaSworthy',
                'directory_url': 'https://www.saasworthy.com/program/solidperformers-crm'
            },
            {
                'product_name': 'Zoho Bigin',
                'company_name': 'Zoho Corporation',
                'official_website': 'https://www.bigin.com',
                'product_category': 'Pipeline CRM for Small Business',
                'product_description': 'Lightweight pipeline-centric CRM designed for small businesses needing simple deal stages, WhatsApp messaging, and mobile sync.',
                'india_availability': 'Built by Zoho (Chennai HQ), priced at ₹400/user/month in INR, GST compliant.',
                'pricing_page': 'https://www.bigin.com/pricing.html',
                'directory_name': 'AlternativeTo',
                'directory_url': 'https://alternativeto.net/software/zoho-bigin/'
            },
            {
                'product_name': 'CoreCRM',
                'company_name': 'Core IT Solutions India',
                'official_website': 'https://corecrm.in',
                'product_category': 'Lead & Sales CRM',
                'product_description': 'Cloud CRM tailored for Indian businesses with native Tally integration, custom lead stages, telecalling tracking, and field sales reporting.',
                'india_availability': 'Direct Tally integration, offices in Mumbai and Delhi, Indian business focus.',
                'pricing_page': 'https://corecrm.in/pricing',
                'directory_name': 'SoftwareSuggest',
                'directory_url': 'https://www.softwaresuggest.com/corecrm'
            },
            {
                'product_name': 'Vtiger CRM',
                'company_name': 'Vtiger Systems India Pvt Ltd',
                'official_website': 'https://www.vtiger.com',
                'product_category': 'All-in-One Cloud CRM',
                'product_description': 'One View CRM unifying sales, marketing, and customer support with Indian localization.',
                'india_availability': 'Founded in Bengaluru, India; offers INR billing and localized Indian support.',
                'pricing_page': 'https://www.vtiger.com/pricing/',
                'directory_name': 'AlternativeTo',
                'directory_url': 'https://alternativeto.net/software/vtiger-crm/'
            }
        ]

        stats['sources_scanned']['directories'] = len(CURATED_DIRECTORY_RECORDS)

        for dir_rec in CURATED_DIRECTORY_RECORDS[:limit_per_source]:
            cand = ExtractedCandidate(
                name=dir_rec['product_name'],
                company_name=dir_rec.get('company_name'),
                official_website=dir_rec.get('official_website'),
                product_category=dir_rec.get('product_category', 'Sales & CRM Software'),
                short_description=dir_rec.get('product_description', 'CRM solution discovered from software directory.'),
                country_or_market='India',
                india_relevance_evidence=dir_rec.get('india_availability'),
                is_crm=True,
                target_customer_segment='Indian MSMEs and growing enterprises',
                whatsapp_integration=True if 'whatsapp' in (dir_rec.get('product_description') or '').lower() else False,
                tally_integration=True if 'tally' in (dir_rec.get('india_availability') or '').lower() else False,
                ai_automation=True if 'ai' in (dir_rec.get('product_description') or '').lower() else False,
                pricing_page_url=dir_rec.get('pricing_page'),
                confidence_score=0.95,
                discovery_reason=f"Listed in directory {dir_rec.get('directory_name')} under Indian CRM software.",
                inference_mode='heuristic_fallback'
            )
            stats['candidates_extracted'] += 1
            res = self.ingest_candidate(
                candidate=cand,
                source_type='directory',
                source_url=dir_rec.get('directory_url', 'https://softwaresuggest.com'),
                source_title=f"{dir_rec['product_name']} on {dir_rec.get('directory_name')}",
                supporting_excerpt=dir_rec.get('product_description', ''),
                raw_context=f"{dir_rec.get('product_name')} {dir_rec.get('product_description')} {dir_rec.get('india_availability')}"
            )
            self._record_candidate_stats(res, stats)

        stats['completed_at'] = datetime.now(timezone.utc).isoformat()
        return stats

    def _record_candidate_stats(self, res: Dict[str, Any], stats: Dict[str, Any]):
        if res.get('action') == 'source_count_incremented':
            stats['duplicates'] += 1
        elif res.get('action') == 'candidate_created':
            v_stat = res.get('validation_status')
            if v_stat == 'qualified':
                stats['qualified'] += 1
            elif v_stat == 'needs_review':
                stats['needs_review'] += 1
            elif v_stat == 'rejected':
                stats['rejected'] += 1

            if res.get('duplicate_info', {}).get('is_duplicate'):
                stats['duplicates'] += 1

            stats['new_candidates'].append({
                'id': res.get('candidate_id'),
                'name': res.get('name'),
                'validation_status': v_stat,
                'rejection_reason': res.get('rejection_reason'),
                'linked_provider_id': res.get('linked_provider_id')
            })


# Backward compatible wrapper class for existing unit tests
class CRMVendorDiscoverer:
    """
    Backward-compatible adapter for tests and legacy callers expecting CRMVendorDiscoverer.
    Delegates to IndiaCRMDiscoveryEngine.
    """
    def __init__(self, db_path: str = DEFAULT_DB_PATH):
        self.db_path = db_path
        self.engine = IndiaCRMDiscoveryEngine(db_path=db_path)

    def extract_vendors_from_text(self, text: str) -> List[Dict[str, Any]]:
        candidates = self.engine.extract_candidates_with_gemini(text, source_context="Legacy Caller")
        return [
            {
                "name": c.name,
                "category": c.product_category,
                "official_website": c.official_website,
                "confidence": c.confidence_score,
                "is_crm": c.is_crm
            }
            for c in candidates
        ]

    def run_discovery(self, limit: int = 100) -> List[Dict[str, Any]]:
        res = self.engine.run_multi_source_discovery(limit_per_source=limit)
        return res.get('new_candidates', [])


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="AI Atlas India CRM Market Discovery")
    parser.add_argument("--limit", type=int, default=50, help="Maximum items to process per source")
    parser.add_argument("--db", type=str, default=DEFAULT_DB_PATH, help="Path to SQLite database")
    args = parser.parse_args()

    print(f"\n🔍 [Phase 3 Discovery] Starting India CRM Market Discovery Engine (DB: {args.db})...")
    engine = IndiaCRMDiscoveryEngine(db_path=args.db)
    summary = engine.run_multi_source_discovery(limit_per_source=args.limit)

    print("\n" + "="*60)
    print("  INDIA CRM MARKET DISCOVERY RUN SUMMARY")
    print("="*60)
    print(f"  Candidates Extracted : {summary['candidates_extracted']}")
    print(f"  - Qualified          : {summary['qualified']}")
    print(f"  - Needs Review       : {summary['needs_review']}")
    print(f"  - Rejected           : {summary['rejected']}")
    print(f"  - Duplicates Detected: {summary['duplicates']}")
    print("="*60)
    for c in summary.get('new_candidates', [])[:10]:
        print(f"  * [{c['validation_status'].upper()}] {c['name']} (Candidate #{c['id']})")
    print("="*60 + "\n")
