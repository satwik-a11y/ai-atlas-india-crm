#!/usr/bin/env node
'use strict';

/**
 * scripts/seed-r2.js
 * Secure Cloudflare R2 Database Seeding & Verification Utility.
 *
 * Prepares and seeds the initial production SQLite database to Cloudflare R2
 * without committing it to Git or exposing it publicly.
 *
 * Usage:
 *   node scripts/seed-r2.js --dry-run   # Simulates and verifies local database integrity and target snapshot key
 *   node scripts/seed-r2.js             # Uploads verified initial snapshot and manifest to R2 (requires R2 credentials)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getDatabasePath } = require('../src/db/db');
const { verifyIntegrity } = require('../src/db/coordinator');
const { R2Client } = require('../src/db/r2');
const { SnapshotManager } = require('../src/db/snapshot');

async function main() {
  const isDryRun = process.argv.includes('--dry-run');

  console.log('\n======================================================');
  console.log('  AI Atlas India — Cloudflare R2 Database Seeder');
  console.log('======================================================\n');

  const dbPath = getDatabasePath();
  if (!fs.existsSync(dbPath)) {
    console.error(`❌ Database file not found at: ${dbPath}`);
    process.exit(1);
  }

  const stat = fs.statSync(dbPath);
  console.log(`Database File : ${dbPath}`);
  console.log(`File Size     : ${(stat.size / 1024).toFixed(2)} KB (${stat.size} bytes)`);

  // 1. Verify SQLite integrity
  process.stdout.write('Checking SQLite structural integrity... ');
  const integrity = await verifyIntegrity(dbPath);
  if (!integrity.ok) {
    console.log('FAILED ❌');
    console.error(`Database failed integrity check: ${integrity.message}`);
    process.exit(1);
  }
  console.log('PASSED ✅');

  // 2. Compute SHA-256 checksum
  const buffer = fs.readFileSync(dbPath);
  const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
  console.log(`SHA-256 Hash  : ${checksum}`);

  // 3. Inspect high-level contents
  let provCount = 0;
  let claimCount = 0;
  try {
    const initSqlJs = require('sql.js');
    const wasmBinary = fs.readFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'));
    const SQL = await initSqlJs({ wasmBinary });
    const tempDb = new SQL.Database(buffer);
    const provRes = tempDb.exec("SELECT COUNT(*) as count, SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) as pub FROM providers");
    const claimRes = tempDb.exec("SELECT COUNT(*) as count, SUM(CASE WHEN expert_status = 'approved' THEN 1 ELSE 0 END) as app FROM provider_claims");
    tempDb.close();

    provCount = provRes[0]?.values[0]?.[0] || 0;
    const pubCount = provRes[0]?.values[0]?.[1] || 0;
    claimCount = claimRes[0]?.values[0]?.[0] || 0;
    const appCount = claimRes[0]?.values[0]?.[1] || 0;

    console.log(`Providers     : ${provCount} total (${pubCount} published)`);
    console.log(`Claims        : ${claimCount} total (${appCount} approved)`);
  } catch (_) {}

  const r2 = new R2Client();
  const targetKey = `${r2.prefix}atlas-seed-${checksum.slice(0, 12)}.db`;
  console.log(`Target R2 Key : ${targetKey}`);

  if (isDryRun) {
    console.log('\n[DRY-RUN COMPLETE]');
    console.log('Database verified successfully. No network requests or uploads were made.');
    console.log('To perform the live upload once R2 credentials are set, run without --dry-run.\n');
    return;
  }

  if (!r2.isConfigured()) {
    console.error('\n❌ R2 credentials not configured.');
    console.error('Please set R2_ACCOUNT_ID, R2_BUCKET_NAME, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY.\n');
    process.exit(1);
  }

  console.log('\nUploading initial seed snapshot to Cloudflare R2...');
  const manager = new SnapshotManager(r2);
  const result = await manager.createSnapshot({ dbPath });

  console.log('✅ Initial snapshot successfully uploaded and verified!');
  console.log(`Key      : ${result.key}`);
  console.log(`Checksum : ${result.checksum}`);
  console.log(`Timestamp: ${result.createdAt}\n`);
}

main().catch(err => {
  console.error('\n❌ Seeding failed:', err.message);
  process.exit(1);
});
