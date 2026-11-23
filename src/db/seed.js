'use strict';
/**
 * src/db/seed.js
 * Database initialization module.
 *
 * NOTE: Hardcoded static provider facts have been removed.
 * Provider discovery, feature extraction, and pricing research are now dynamically
 * performed by the Gemini research engine (engine/research.py) and stored
 * as evidence-backed claims in provider_claims.
 */
const { getDb } = require('./db');
const { migrate } = require('./migrate');

async function seed() {
  // Ensure schema migrations are applied
  await migrate();
  const db = await getDb();

  const providerCount = db.prepare('SELECT COUNT(*) as count FROM providers').get()?.count || 0;
  console.log(`✅ Database ready. Current providers in database: ${providerCount}.`);
  console.log(`ℹ️  Dynamic research mode active: providers and claims are populated via 'node src/cli.js research'.`);
}

if (require.main === module) {
  seed().catch(err => { console.error(err); process.exit(1); });
}

module.exports = { seed };
