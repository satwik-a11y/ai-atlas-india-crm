'use strict';

/**
 * src/db/startup.js
 * Application Startup Database Hydration & Lifecycle Recovery.
 *
 * Implements strict startup ordering:
 * 1. Checks whether Cloudflare R2 persistence is configured.
 * 2. If R2 is configured:
 *    - Validates whether a healthy local SQLite database exists.
 *    - If local database is missing, empty, or corrupt, attempts recovery from R2 snapshot.
 *    - If recovery succeeds, loads hydrated database into Node.js WASM cache.
 *    - If recovery fails and NO valid local database exists: FAILS CLOSED with a fatal error,
 *      refusing to start the server with a blank database.
 * 3. If R2 is NOT configured (local development mode):
 *    - Loads existing local database.
 *    - If missing, initializes schema and Phase 4 migrations.
 */

const fs = require('fs');
const path = require('path');
const { getR2Client } = require('./r2');
const { getSnapshotManager } = require('./snapshot');
const { getDb, reloadDb, getDatabasePath } = require('./db');
const { verifyIntegrity } = require('./coordinator');
const { migratePhase4 } = require('./migrate_phase4');

let _isInitialized = false;

async function initApplicationDatabase(options = {}) {
  const dbPath = getDatabasePath(options.dbPath);
  const r2 = options.r2Client || getR2Client();
  const snapshotManager = options.snapshotManager || getSnapshotManager(r2);

  if (r2.isConfigured()) {
    let localIsValid = false;
    if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0) {
      const integrity = await verifyIntegrity(dbPath);
      if (integrity.ok) {
        localIsValid = true;
      } else {
        console.warn(`[Startup] Local database exists but failed integrity check (${integrity.message}). Attempting recovery from R2.`);
      }
    }

    if (!localIsValid) {
      try {
        const restoreRes = await snapshotManager.restoreFromSnapshot({
          targetPath: dbPath,
          force: true
        });
        _isInitialized = true;
        return {
          mode: 'r2',
          hydrated: true,
          restoredKey: restoreRes.restoredKey,
          checksum: restoreRes.checksum,
          dbPath
        };
      } catch (restoreErr) {
        throw new Error(`[Startup Fatal] Cloudflare R2 is configured but database hydration failed: ${restoreErr.message}. Refusing to start with an empty or corrupt database.`);
      }
    }

    // Local DB is valid; warm up in-memory cache
    await getDb(dbPath);
    _isInitialized = true;
    return {
      mode: 'r2',
      hydrated: false,
      reusedLocal: true,
      dbPath
    };
  }

  // Local development / zero-cost container mode (R2 not configured)
  if (!fs.existsSync(dbPath) || fs.statSync(dbPath).size === 0) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    // Check for deployment seed database candidates
    const defaultSeedCandidates = [
      options.seedPath,
      process.env.ATLAS_SEED_DB_PATH,
      path.resolve(__dirname, '../../seeds/seed.db'),
      path.resolve(__dirname, '../../data/seed.db'),
      path.resolve(path.dirname(dbPath), 'seed.db')
    ].filter(Boolean);

    let seedFound = null;
    for (const cand of defaultSeedCandidates) {
      if (fs.existsSync(cand) && fs.statSync(cand).size > 0) {
        seedFound = cand;
        break;
      }
    }

    if (seedFound) {
      console.log(`[Startup] Initializing application database from seed: ${seedFound}`);
      fs.copyFileSync(seedFound, dbPath);
      const integrity = await verifyIntegrity(dbPath);
      if (!integrity.ok) {
        console.warn(`[Startup Warning] Seed database copy failed integrity check (${integrity.message}). Falling back to clean schema initialization.`);
        fs.unlinkSync(dbPath);
        const db = await getDb(dbPath);
        const schemaSql = fs.readFileSync(path.resolve(__dirname, 'schema.sql'), 'utf8');
        db.exec(schemaSql);
        await migratePhase4(db);
        _isInitialized = true;
        return { mode: 'local', seeded: false, schemaInitialized: true, dbPath };
      }
      await getDb(dbPath);
      _isInitialized = true;
      return { mode: 'local', seeded: true, seedSource: seedFound, dbPath };
    }

    const db = await getDb(dbPath);
    const schemaSql = fs.readFileSync(path.resolve(__dirname, 'schema.sql'), 'utf8');
    db.exec(schemaSql);
    await migratePhase4(db);
    _isInitialized = true;
    return { mode: 'local', seeded: false, schemaInitialized: true, dbPath };
  } else {
    // Warm up existing database without overwriting
    await getDb(dbPath);
  }

  _isInitialized = true;
  return {
    mode: 'local',
    hydrated: false,
    dbPath
  };
}

function isApplicationDatabaseInitialized() {
  return _isInitialized;
}

module.exports = {
  initApplicationDatabase,
  isApplicationDatabaseInitialized
};
