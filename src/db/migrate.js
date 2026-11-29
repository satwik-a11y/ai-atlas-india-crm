'use strict';
/**
 * src/db/migrate.js
 * Safe SQLite database migration script for dynamic research tables.
 * Preserves all existing database records, backlog items, expert inputs, answers, and questions.
 */

const { getDb } = require('./db');

async function migrate() {
  const db = await getDb();

  // 1. Safe column additions to providers table
  const providerColumns = db.prepare("PRAGMA table_info(providers)").all().map(c => c.name);
  const newCols = [
    { name: 'status', type: "TEXT NOT NULL DEFAULT 'discovered' CHECK(status IN ('discovered','researched','published','archived','test'))" },
    { name: 'official_website', type: 'TEXT' },
    { name: 'category', type: 'TEXT' },
    { name: 'description', type: 'TEXT' },
    { name: 'pricing_model', type: 'TEXT' },
    { name: 'free_tier', type: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'pricing_inr_starting', type: 'INTEGER' },
    { name: 'pricing_details_json', type: 'TEXT' },
    { name: 'features_json', type: 'TEXT' },
    { name: 'discovered_at', type: 'TEXT' },
    { name: 'last_researched_at', type: 'TEXT' }
  ];

  for (const col of newCols) {
    if (!providerColumns.includes(col.name)) {
      try {
        db.prepare(`ALTER TABLE providers ADD COLUMN ${col.name} ${col.type}`).run();
        console.log(`  + Added column 'providers.${col.name}'`);
      } catch (err) {
        // SQLite may ignore duplicate adds
      }
    }
  }

  // Set default status for existing legitimate vs test providers
  try {
    // Legitimate seeded & reviewed providers
    db.prepare(`
      UPDATE providers 
      SET status = 'published' 
      WHERE slug IN ('zoho-crm', 'leadsquared', 'salesforce-india', 'wotbot-ai', 'shotbot-ai', 'telecrm', 'kylas')
        AND (status IS NULL OR status = 'discovered')
    `).run();

    // Freshsales is researched / pending verification
    db.prepare(`
      UPDATE providers 
      SET status = 'researched' 
      WHERE slug = 'freshsales'
        AND (status IS NULL OR status = 'discovered')
    `).run();

    // Any lingering test providers from previous test runs marked as test
    db.prepare(`
      UPDATE providers 
      SET status = 'test' 
      WHERE slug IN ('test-crm', 'rejected-claim-prov', 'pending-claim-prov')
    `).run();
  } catch (err) {
    console.warn("  ! Provider status initialization note:", err.message);
  }

  // 2. Create provider_claims table
  db.prepare(`
    CREATE TABLE IF NOT EXISTS provider_claims (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_id       INTEGER NOT NULL REFERENCES providers(id),
      claim_text        TEXT NOT NULL,
      claim_category    TEXT NOT NULL,
      source_url        TEXT NOT NULL,
      source_title      TEXT,
      evidence_text     TEXT,
      research_date     TEXT NOT NULL,
      research_status   TEXT NOT NULL DEFAULT 'pending' CHECK(research_status IN ('pending', 'supported', 'contradicted', 'not_found', 'needs_manual_check')),
      expert_status     TEXT NOT NULL DEFAULT 'pending' CHECK(expert_status IN ('pending', 'approved', 'corrected', 'rejected')),
      expert_correction TEXT,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run();

  // 3. Create provider_comparisons table
  db.prepare(`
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
    )
  `).run();

  // 4. Safe migration for review_tokens to support optional question_id and comparison_id
  const reviewTokenSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='review_tokens'").get()?.sql || '';
  if (reviewTokenSql.includes('question_id  INTEGER NOT NULL') || reviewTokenSql.includes('question_id INTEGER NOT NULL')) {
    try {
      db.prepare(`
        CREATE TABLE review_tokens_new (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          question_id   INTEGER REFERENCES questions(id),
          comparison_id INTEGER REFERENCES provider_comparisons(id),
          token         TEXT NOT NULL UNIQUE,
          expert_email  TEXT NOT NULL,
          expert_handle TEXT,
          expires_at    TEXT NOT NULL,
          used_at       TEXT,
          created_at    TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `).run();
      db.prepare(`
        INSERT INTO review_tokens_new (id, question_id, token, expert_email, expert_handle, expires_at, used_at, created_at)
        SELECT id, question_id, token, expert_email, expert_handle, expires_at, used_at, created_at FROM review_tokens;
      `).run();
      db.prepare("DROP TABLE review_tokens;").run();
      db.prepare("ALTER TABLE review_tokens_new RENAME TO review_tokens;").run();
      db.prepare("CREATE INDEX IF NOT EXISTS idx_tokens_token ON review_tokens(token);").run();
      db.prepare("CREATE INDEX IF NOT EXISTS idx_tokens_comparison ON review_tokens(comparison_id);").run();
      console.log("  + Migrated review_tokens to support comparison_id and optional question_id");
    } catch (e) {
      console.error("  ! Review tokens migration notice:", e.message);
    }
  } else {
    const tokenCols = db.prepare("PRAGMA table_info(review_tokens)").all().map(c => c.name);
    if (!tokenCols.includes('comparison_id')) {
      try {
        db.prepare("ALTER TABLE review_tokens ADD COLUMN comparison_id INTEGER REFERENCES provider_comparisons(id)").run();
        console.log("  + Added column 'review_tokens.comparison_id'");
      } catch (_) {}
    }
    if (!tokenCols.includes('provider_id')) {
      try {
        db.prepare("ALTER TABLE review_tokens ADD COLUMN provider_id INTEGER REFERENCES providers(id)").run();
        console.log("  + Added column 'review_tokens.provider_id'");
      } catch (_) {}
    }
  }

  // 5. Create provider_questions, provider_question_associations, and provider_answers tables
  db.prepare(`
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
    )
  `).run();

  const pqCols = db.prepare("PRAGMA table_info(provider_questions)").all().map(c => c.name);
  if (!pqCols.includes('source_authenticity')) {
    try {
      db.prepare("ALTER TABLE provider_questions ADD COLUMN source_authenticity TEXT NOT NULL DEFAULT 'UNVERIFIED'").run();
      console.log("  + Added column 'provider_questions.source_authenticity'");
    } catch (_) {}
  }

  db.prepare(`
    CREATE TABLE IF NOT EXISTS provider_question_associations (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_id     INTEGER NOT NULL REFERENCES providers(id),
      question_id     INTEGER NOT NULL REFERENCES provider_questions(id),
      relevance_score REAL NOT NULL DEFAULT 80.0,
      research_status TEXT NOT NULL DEFAULT 'pending' CHECK(research_status IN ('pending', 'researched', 'failed')),
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(provider_id, question_id)
    )
  `).run();

  db.prepare(`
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
    )
  `).run();

  // 6. Indexes
  try {
    db.prepare("CREATE INDEX IF NOT EXISTS idx_provider_claims_provider ON provider_claims(provider_id)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_provider_claims_status ON provider_claims(research_status, expert_status)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_comparisons_status ON provider_comparisons(status)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_tokens_comparison ON review_tokens(comparison_id)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_tokens_provider ON review_tokens(provider_id)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_provider_qa_assoc ON provider_question_associations(provider_id, question_id)").run();
    db.prepare("CREATE INDEX IF NOT EXISTS idx_provider_answers_prov ON provider_answers(provider_id, verification_status)").run();
  } catch (_) {}

  console.log("✅ Database migration completed successfully.");
}

if (require.main === module) {
  migrate().catch(err => {
    console.error("Migration failed:", err);
    process.exit(1);
  });
}

module.exports = { migrate };
