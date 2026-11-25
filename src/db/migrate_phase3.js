'use strict';
/**
 * src/db/migrate_phase3.js
 * Migration for Phase 3: India CRM Market Discovery Engine.
 * Safely creates discovery_candidates table and indexes if not existing.
 */

const fs = require('fs');
const path = require('path');
const { getDb } = require('./db');

async function migratePhase3(customDb) {
  const db = customDb || (await getDb());

  db.exec(`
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
  `);

  // Check if inference_mode column exists; if not, add it safely
  const cols = db.prepare("PRAGMA table_info(discovery_candidates)").all();
  const hasInferenceMode = cols.some(c => c.name === 'inference_mode');
  if (!hasInferenceMode) {
    db.exec(`
      ALTER TABLE discovery_candidates
      ADD COLUMN inference_mode TEXT NOT NULL DEFAULT 'heuristic_fallback' CHECK(inference_mode IN ('gemini', 'heuristic_fallback', 'mock'));
    `);
    console.log('✅ Added inference_mode column to discovery_candidates table.');
  }

  console.log('✅ Phase 3 migration completed: discovery_candidates table and indexes verified.');
}

if (require.main === module) {
  migratePhase3()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}

module.exports = { migratePhase3 };
