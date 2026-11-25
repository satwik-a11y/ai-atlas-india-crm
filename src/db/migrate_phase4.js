'use strict';
/**
 * src/db/migrate_phase4.js
 * Migration for Phase 4: Deep Provider Research & Evidence Verification Engine.
 * Safely creates provider_research_reports table and adds evidence/research columns
 * to providers and provider_claims with backward compatibility.
 */

const { getDb } = require('./db');

async function migratePhase4(customDb) {
  const db = customDb || (await getDb());

  // 1. Create provider_research_reports table
  db.exec(`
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
  `);

  // 2. Safe additions to providers table
  const providerCols = db.prepare("PRAGMA table_info(providers)").all();
  const providerColNames = new Set(providerCols.map(c => c.name));

  if (!providerColNames.has('research_stage')) {
    db.exec(`
      ALTER TABLE providers
      ADD COLUMN research_stage TEXT NOT NULL DEFAULT 'not_started' CHECK(research_stage IN ('not_started', 'in_progress', 'completed', 'insufficient_evidence', 'failed'));
    `);
    console.log('✅ Added research_stage column to providers table.');
  }

  if (!providerColNames.has('research_completeness')) {
    db.exec(`
      ALTER TABLE providers
      ADD COLUMN research_completeness REAL NOT NULL DEFAULT 0.0;
    `);
    console.log('✅ Added research_completeness column to providers table.');
  }

  // 3. Safe additions to provider_claims table
  const claimCols = db.prepare("PRAGMA table_info(provider_claims)").all();
  const claimColNames = new Set(claimCols.map(c => c.name));

  if (!claimColNames.has('source_type')) {
    db.exec(`
      ALTER TABLE provider_claims
      ADD COLUMN source_type TEXT NOT NULL DEFAULT 'official';
    `);
    console.log('✅ Added source_type column to provider_claims table.');
  }

  if (!claimColNames.has('publication_date')) {
    db.exec(`
      ALTER TABLE provider_claims
      ADD COLUMN publication_date TEXT;
    `);
    console.log('✅ Added publication_date column to provider_claims table.');
  }

  if (!claimColNames.has('date_accessed')) {
    db.exec(`
      ALTER TABLE provider_claims
      ADD COLUMN date_accessed TEXT;
    `);
    console.log('✅ Added date_accessed column to provider_claims table.');
  }

  if (!claimColNames.has('research_method')) {
    db.exec(`
      ALTER TABLE provider_claims
      ADD COLUMN research_method TEXT NOT NULL DEFAULT 'gemini_grounded';
    `);
    console.log('✅ Added research_method column to provider_claims table.');
  }

  if (!claimColNames.has('inference_mode')) {
    db.exec(`
      ALTER TABLE provider_claims
      ADD COLUMN inference_mode TEXT NOT NULL DEFAULT 'gemini' CHECK(inference_mode IN ('gemini', 'heuristic_fallback', 'mock'));
    `);
    console.log('✅ Added inference_mode column to provider_claims table.');
  }

  if (!claimColNames.has('confidence_score')) {
    db.exec(`
      ALTER TABLE provider_claims
      ADD COLUMN confidence_score REAL NOT NULL DEFAULT 0.85;
    `);
    console.log('✅ Added confidence_score column to provider_claims table.');
  }

  // Populate research_stage for existing researched / published providers
  db.exec(`
    UPDATE providers 
    SET research_stage = 'completed', research_completeness = 0.95
    WHERE status IN ('researched', 'published') AND research_stage = 'not_started';
  `);

  console.log('✅ Phase 4 migration completed: provider_research_reports and evidence columns verified.');
}

if (require.main === module) {
  migratePhase4()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}

module.exports = { migratePhase4 };
