PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS providers (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  slug                 TEXT NOT NULL UNIQUE,
  name                 TEXT NOT NULL,
  official_website     TEXT,
  category             TEXT,
  description          TEXT,
  status               TEXT NOT NULL DEFAULT 'discovered' CHECK(status IN ('discovered','researched','published','archived','test')),
  research_stage       TEXT NOT NULL DEFAULT 'not_started' CHECK(research_stage IN ('not_started', 'in_progress', 'completed', 'insufficient_evidence', 'failed')),
  research_completeness REAL NOT NULL DEFAULT 0.0,
  tier                 TEXT CHECK(tier IN ('free','starter','growth','enterprise')),
  india_pricing_inr    INTEGER,
  pricing_model        TEXT,
  free_tier            INTEGER NOT NULL DEFAULT 0,
  pricing_inr_starting INTEGER,
  pricing_details_json TEXT,
  features_json        TEXT,
  gst_inclusive        INTEGER NOT NULL DEFAULT 0,
  whatsapp_api         INTEGER NOT NULL DEFAULT 0,
  tally_integration    INTEGER NOT NULL DEFAULT 0,
  indian_lang_support  INTEGER NOT NULL DEFAULT 0,
  real_ai_features     INTEGER NOT NULL DEFAULT 0,
  vyohm_owned          INTEGER NOT NULL DEFAULT 0,
  source_url           TEXT,
  source_checked_at    TEXT,
  discovered_at        TEXT NOT NULL DEFAULT (datetime('now')),
  last_researched_at   TEXT,
  created_at           TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS questions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  slug              TEXT NOT NULL UNIQUE,
  title             TEXT NOT NULL,
  meta_description  TEXT,
  body_md           TEXT,
  status            TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','review_pending','approved','rejected','published')),
  expert_handle     TEXT,
  expert_consent_at TEXT,
  published_at      TEXT,
  answer_count      INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS answers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER NOT NULL REFERENCES questions(id),
  provider_id INTEGER REFERENCES providers(id),
  body_md     TEXT NOT NULL,
  sources     TEXT NOT NULL DEFAULT '[]',
  status      TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','review_pending','approved','rejected','published')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sources (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  answer_id  INTEGER NOT NULL REFERENCES answers(id),
  url        TEXT NOT NULL,
  check_date TEXT NOT NULL,
  claim_text TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS social_posts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  platform    TEXT NOT NULL CHECK(platform IN ('bluesky','mastodon')),
  handle      TEXT NOT NULL,
  text        TEXT NOT NULL,
  uri         TEXT,
  posted_at   TEXT NOT NULL DEFAULT (datetime('now')),
  approved_by TEXT NOT NULL
);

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

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id   INTEGER NOT NULL,
  action      TEXT NOT NULL,
  diff_json   TEXT,
  actor       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS collected_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  source       TEXT NOT NULL CHECK(source IN ('hackernews', 'youtube', 'stackexchange', 'bluesky', 'trends')),
  source_id    TEXT NOT NULL UNIQUE,
  author       TEXT,
  title        TEXT,
  body_text    TEXT NOT NULL,
  url          TEXT NOT NULL,
  published_at TEXT,
  collected_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS review_tokens (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id   INTEGER REFERENCES questions(id),
  comparison_id INTEGER REFERENCES provider_comparisons(id),
  provider_id   INTEGER REFERENCES providers(id),
  token         TEXT NOT NULL UNIQUE,
  expert_email  TEXT NOT NULL,
  expert_handle TEXT,
  expires_at    TEXT NOT NULL,
  used_at       TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS provider_questions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  question_text       TEXT NOT NULL,
  cleaned_question    TEXT NOT NULL,
  original_source     TEXT NOT NULL,
  source_url          TEXT NOT NULL,
  source_platform     TEXT NOT NULL,
  source_authenticity TEXT NOT NULL DEFAULT 'UNVERIFIED',
  discovered_at       TEXT NOT NULL DEFAULT (datetime('now')),
  frequency_score     REAL NOT NULL DEFAULT 1.0,
  relevance_topic     TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS provider_question_associations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id     INTEGER NOT NULL REFERENCES providers(id),
  question_id     INTEGER NOT NULL REFERENCES provider_questions(id),
  relevance_score REAL NOT NULL DEFAULT 80.0,
  research_status TEXT NOT NULL DEFAULT 'pending' CHECK(research_status IN ('pending', 'researched', 'failed')),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(provider_id, question_id)
);

CREATE TABLE IF NOT EXISTS provider_answers (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id             INTEGER NOT NULL REFERENCES providers(id),
  question_id             INTEGER NOT NULL REFERENCES provider_questions(id),
  answer_text             TEXT NOT NULL,
  answer_version          INTEGER NOT NULL DEFAULT 1,
  supporting_claims_json  TEXT NOT NULL DEFAULT '[]',
  supporting_sources_json TEXT NOT NULL DEFAULT '[]',
  research_date           TEXT NOT NULL,
  generation_status       TEXT NOT NULL DEFAULT 'AI_GENERATED' CHECK(generation_status IN ('AI_GENERATED', 'UPDATED', 'FAILED')),
  verification_status     TEXT NOT NULL DEFAULT 'PENDING' CHECK(verification_status IN ('PENDING', 'EXPERT_VERIFIED', 'REJECTED')),
  expert_correction       TEXT,
  expert_id               TEXT,
  expert_reviewed_at      TEXT,
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at              TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(provider_id, question_id)
);

CREATE INDEX IF NOT EXISTS idx_provider_qa_assoc ON provider_question_associations(provider_id, question_id);
CREATE INDEX IF NOT EXISTS idx_provider_answers_prov ON provider_answers(provider_id, verification_status);
CREATE INDEX IF NOT EXISTS idx_tokens_provider ON review_tokens(provider_id);

CREATE TABLE IF NOT EXISTS provider_claims (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id       INTEGER NOT NULL REFERENCES providers(id),
  claim_text        TEXT NOT NULL,
  claim_category    TEXT NOT NULL,
  source_url        TEXT NOT NULL,
  source_title      TEXT,
  evidence_text     TEXT,
  source_type       TEXT NOT NULL DEFAULT 'official',
  publication_date  TEXT,
  date_accessed     TEXT,
  research_method   TEXT NOT NULL DEFAULT 'gemini_grounded',
  inference_mode    TEXT NOT NULL DEFAULT 'gemini' CHECK(inference_mode IN ('gemini', 'heuristic_fallback', 'mock')),
  confidence_score  REAL NOT NULL DEFAULT 0.85,
  research_date     TEXT NOT NULL,
  research_status   TEXT NOT NULL DEFAULT 'pending' CHECK(research_status IN ('pending', 'supported', 'contradicted', 'not_found', 'needs_manual_check', 'insufficient_evidence', 'outdated', 'needs_manual_review')),
  expert_status     TEXT NOT NULL DEFAULT 'pending' CHECK(expert_status IN ('pending', 'approved', 'corrected', 'rejected')),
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
  status               TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'review_pending', 'approved', 'rejected', 'published')),
  expert_id            TEXT,
  expert_reviewed_at   TEXT,
  review_email_sent_at TEXT,
  review_email_status  TEXT DEFAULT 'not_sent' CHECK(review_email_status IN ('not_sent', 'sent', 'failed', 'mocked')),
  created_at           TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_collected_source ON collected_items(source);
CREATE INDEX IF NOT EXISTS idx_tokens_token ON review_tokens(token);
CREATE INDEX IF NOT EXISTS idx_tokens_comparison ON review_tokens(comparison_id);
CREATE INDEX IF NOT EXISTS idx_social_queue_status ON social_queue(status);
CREATE INDEX IF NOT EXISTS idx_provider_claims_provider ON provider_claims(provider_id);
CREATE INDEX IF NOT EXISTS idx_provider_claims_status ON provider_claims(research_status, expert_status);
CREATE INDEX IF NOT EXISTS idx_comparisons_status ON provider_comparisons(status);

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

CREATE INDEX IF NOT EXISTS idx_backlog_status ON editorial_backlog(review_status);
CREATE INDEX IF NOT EXISTS idx_backlog_category ON editorial_backlog(category);

CREATE TABLE IF NOT EXISTS expert_inputs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  backlog_id       INTEGER REFERENCES editorial_backlog(id),
  question_id      INTEGER REFERENCES questions(id),
  expert_handle    TEXT NOT NULL,
  expert_email     TEXT,
  input_text       TEXT NOT NULL,
  approved_for_use INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS editorial_drafts (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  backlog_id         INTEGER REFERENCES editorial_backlog(id),
  slug               TEXT NOT NULL UNIQUE,
  title              TEXT NOT NULL,
  meta_description   TEXT NOT NULL,
  alt_text           TEXT,
  json_ld            TEXT,
  body               TEXT NOT NULL,
  added_value        TEXT NOT NULL,
  claims_json        TEXT NOT NULL,
  unresolved_json    TEXT NOT NULL DEFAULT '[]',
  expert_input_json  TEXT NOT NULL DEFAULT '[]',
  sources_json       TEXT NOT NULL DEFAULT '[]',
  status             TEXT NOT NULL CHECK(status IN ('draft', 'awaiting_expert_input', 'needs_fact_check', 'rejected', 'ready_for_review')),
  fact_check_passed  INTEGER NOT NULL DEFAULT 0,
  fact_check_errors  TEXT,
  inference_mode     TEXT NOT NULL CHECK(inference_mode IN ('gemini', 'mock')),
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_expert_inputs_backlog ON expert_inputs(backlog_id);
CREATE INDEX IF NOT EXISTS idx_drafts_status ON editorial_drafts(status);

CREATE TABLE IF NOT EXISTS social_publications (
  id                         INTEGER PRIMARY KEY AUTOINCREMENT,
  article_type               TEXT NOT NULL CHECK(article_type IN ('question', 'comparison', 'provider_qa', 'provider', 'article')),
  article_id                 INTEGER NOT NULL,
  article_title              TEXT NOT NULL,
  article_url                TEXT NOT NULL,
  expert_handle              TEXT,
  expert_approval_ref        TEXT,
  expert_verification_status TEXT NOT NULL DEFAULT 'EXPERT_VERIFIED',
  generated_post_text        TEXT,
  generation_timestamp       TEXT,
  status                     TEXT NOT NULL CHECK(status IN ('Waiting for expert approval', 'Generating draft', 'Ready for review', 'Published', 'Failed', 'waiting_for_approval', 'generating_draft', 'ready_for_review', 'published', 'failed')) DEFAULT 'Ready for review',
  bluesky_post_uri           TEXT,
  bluesky_cid                TEXT,
  published_at               TEXT,
  error_details              TEXT,
  created_at                 TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at                 TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(article_type, article_id)
);

CREATE INDEX IF NOT EXISTS idx_social_pub_status ON social_publications(status);
CREATE INDEX IF NOT EXISTS idx_social_pub_article ON social_publications(article_type, article_id);

-- ============================================================================
-- Phase 3: India CRM Market Discovery Engine Candidates
-- ============================================================================
CREATE TABLE IF NOT EXISTS discovery_candidates (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  name                     TEXT NOT NULL,
  company_name             TEXT,
  official_website         TEXT,
  normalized_domain        TEXT,
  product_category         TEXT,
  short_description        TEXT,
  source_type              TEXT NOT NULL CHECK(source_type IN ('web_search', 'directory', 'youtube', 'community', 'competitor_alternatives')),
  source_url               TEXT NOT NULL,
  source_title             TEXT,
  supporting_excerpt       TEXT,
  india_relevance_evidence TEXT,
  whatsapp_indication      INTEGER NOT NULL DEFAULT 0,
  tally_indication         INTEGER NOT NULL DEFAULT 0,
  ai_indication            INTEGER NOT NULL DEFAULT 0,
  pricing_url              TEXT,
  confidence_score         REAL NOT NULL DEFAULT 0.5,
  discovery_reason         TEXT,
  validation_status        TEXT NOT NULL DEFAULT 'needs_review' CHECK(validation_status IN ('qualified', 'needs_review', 'rejected')),
  rejection_reason         TEXT,
  duplicate_of_id          INTEGER REFERENCES providers(id),
  duplicate_provider_name  TEXT,
  provider_id              INTEGER REFERENCES providers(id),
  inference_mode           TEXT NOT NULL DEFAULT 'heuristic_fallback' CHECK(inference_mode IN ('gemini', 'heuristic_fallback', 'mock')),
  first_discovered_at      TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at             TEXT NOT NULL DEFAULT (datetime('now')),
  source_count             INTEGER NOT NULL DEFAULT 1,
  metadata_json            TEXT NOT NULL DEFAULT '{}',
  created_at               TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_disc_cand_validation ON discovery_candidates(validation_status);
CREATE INDEX IF NOT EXISTS idx_disc_cand_source ON discovery_candidates(source_type);
CREATE INDEX IF NOT EXISTS idx_disc_cand_domain ON discovery_candidates(normalized_domain);
CREATE INDEX IF NOT EXISTS idx_disc_cand_prov ON discovery_candidates(provider_id);

-- ============================================================================
-- Phase 4: Deep Provider Research Reports
-- ============================================================================
CREATE TABLE IF NOT EXISTS provider_research_reports (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id              INTEGER NOT NULL REFERENCES providers(id),
  executive_summary        TEXT,
  company_overview         TEXT,
  pricing_plans_json       TEXT NOT NULL DEFAULT '[]',
  crm_features_json        TEXT NOT NULL DEFAULT '{}',
  whatsapp_integration     TEXT,
  tally_integration        TEXT,
  ai_capabilities          TEXT,
  security_compliance      TEXT,
  customer_feedback        TEXT,
  limitations_risks        TEXT,
  competitor_comparison    TEXT,
  evidence_references_json TEXT NOT NULL DEFAULT '[]',
  missing_information      TEXT,
  contradictory_info       TEXT,
  report_json              TEXT NOT NULL DEFAULT '{}',
  research_completeness    REAL NOT NULL DEFAULT 0.0,
  model_used               TEXT NOT NULL DEFAULT 'gemini-3.8-flash',
  inference_mode           TEXT NOT NULL DEFAULT 'gemini' CHECK(inference_mode IN ('gemini', 'heuristic_fallback', 'mock')),
  last_researched_at       TEXT NOT NULL DEFAULT (datetime('now')),
  created_at               TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at               TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(provider_id)
);

CREATE INDEX IF NOT EXISTS idx_research_reports_provider ON provider_research_reports(provider_id);



