'use strict';

/**
 * tests/seed-deployment.test.js
 * Jest test suite verifying database seed preparation and fresh container startup hydration.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { initApplicationDatabase } = require('../src/db/startup');
const { getDb, resetDb } = require('../src/db/db');
const { build } = require('../src/build');

describe('Phase 6.5 — Seed Database Preparation & Startup Hydration', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-seed-jest-'));
  const testDbPath = path.join(tmpDir, 'test-atlas.db');
  const testOutDir = path.join(tmpDir, 'dist');
  const seedPath = path.resolve(__dirname, '../seeds/seed.db');

  afterAll(() => {
    resetDb();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  it('1. Verified seed database exists and is healthy', () => {
    expect(fs.existsSync(seedPath)).toBe(true);
    const stat = fs.statSync(seedPath);
    expect(stat.size).toBeGreaterThan(100000);
  });

  it('2. Fresh container boot initializes database from seed', async () => {
    expect(fs.existsSync(testDbPath)).toBe(false);

    // Simulate startup without R2 credentials
    const res = await initApplicationDatabase({
      dbPath: testDbPath,
      seedPath: seedPath,
      r2Client: { isConfigured: () => false }
    });

    expect(res.mode).toBe('local');
    expect(res.seeded).toBe(true);
    expect(res.dbPath).toBe(testDbPath);
    expect(fs.existsSync(testDbPath)).toBe(true);

    // Verify seeded data via getDb
    const db = await getDb(testDbPath);
    const published = db.prepare("SELECT name, slug FROM providers WHERE status = 'published' ORDER BY name").all();
    expect(published.length).toBe(7);

    const expectedSlugs = ['corecrm', 'kylas', 'leadsquared', 'salesforce-india', 'telecrm', 'wati', 'zoho-crm'];
    const actualSlugs = published.map(p => p.slug).sort();
    expect(actualSlugs).toEqual(expectedSlugs);

    // Verify claims and comparisons exist
    const claimsCount = db.prepare("SELECT COUNT(*) as cnt FROM provider_claims").get().cnt;
    expect(claimsCount).toBeGreaterThanOrEqual(50);

    const compCount = db.prepare("SELECT COUNT(*) as cnt FROM provider_comparisons").get().cnt;
    expect(compCount).toBeGreaterThanOrEqual(1);
  });

  it('3. Subsequent startups do not overwrite existing working database', async () => {
    expect(fs.existsSync(testDbPath)).toBe(true);
    const db = await getDb(testDbPath);

    // Insert a marker row
    db.prepare(`
      INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
      VALUES ('test', 9999, 'marker_check', '{"preserved":true}', 'test_runner')
    `).run();

    // Call initApplicationDatabase again
    const res2 = await initApplicationDatabase({
      dbPath: testDbPath,
      seedPath: seedPath,
      r2Client: { isConfigured: () => false }
    });

    expect(res2.mode).toBe('local');
    expect(res2.seeded).toBeUndefined(); // Was not freshly seeded

    // Check that marker row was preserved
    const dbAfter = await getDb(testDbPath);
    const marker = dbAfter.prepare("SELECT * FROM audit_log WHERE entity_id = 9999").get();
    expect(marker).toBeTruthy();
    expect(marker.action).toBe('marker_check');
  });

  it('4. Build generates public site with published providers from seeded database', async () => {
    // Run build against testDbPath and testOutDir
    await build({
      outDir: testOutDir
    });

    const indexHtmlPath = path.join(testOutDir, 'index.html');
    expect(fs.existsSync(indexHtmlPath)).toBe(true);
    const indexContent = fs.readFileSync(indexHtmlPath, 'utf8');

    // Confirm all 7 published providers are displayed
    expect(indexContent).toContain('CoreCRM');
    expect(indexContent).toContain('Kylas');
    expect(indexContent).toContain('LeadSquared');
    expect(indexContent).toContain('Salesforce Starter Suite');
    expect(indexContent).toContain('TeleCRM');
    expect(indexContent).toContain('Wati');
    expect(indexContent).toContain('Zoho CRM');

    // Confirm unpublished providers are NOT in the published providers table
    expect(indexContent).not.toContain('Unresearched Gate Test CRM');

    // Confirm provider detail pages were generated
    expect(fs.existsSync(path.join(testOutDir, 'providers', 'corecrm.html'))).toBe(true);
    expect(fs.existsSync(path.join(testOutDir, 'providers', 'kylas.html'))).toBe(true);
    expect(fs.existsSync(path.join(testOutDir, 'providers', 'leadsquared.html'))).toBe(true);
    expect(fs.existsSync(path.join(testOutDir, 'providers', 'salesforce-india.html'))).toBe(true);
    expect(fs.existsSync(path.join(testOutDir, 'providers', 'telecrm.html'))).toBe(true);
    expect(fs.existsSync(path.join(testOutDir, 'providers', 'wati.html'))).toBe(true);
    expect(fs.existsSync(path.join(testOutDir, 'providers', 'zoho-crm.html'))).toBe(true);
  });

  it('5. Python process opens and reads the same seeded database', () => {
    const pythonScript = `
import os
import sqlite3

db_path = os.environ.get('ATLAS_DB_PATH')
conn = sqlite3.connect(db_path)
cursor = conn.cursor()
cursor.execute("SELECT slug FROM providers WHERE status='published' ORDER BY slug;")
slugs = [r[0] for r in cursor.fetchall()]
print(','.join(slugs))
`;

    // Try finding a python executable
    const candidates = [
      'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Python', 'pythoncore-3.14-64', 'python.exe') : null,
      'python',
      'python3'
    ].filter(Boolean);

    let pyExec = null;
    for (const cand of candidates) {
      try {
        const testRun = spawnSync(cand, ['--version'], { encoding: 'utf8' });
        if (testRun.status === 0) {
          pyExec = cand;
          break;
        }
      } catch (_) {}
    }

    if (!pyExec) {
      console.warn('Python executable not found in path; skipping Python check.');
      return;
    }

    const res = spawnSync(pyExec, ['-c', pythonScript], {
      env: { ...process.env, ATLAS_DB_PATH: testDbPath },
      encoding: 'utf8'
    });

    expect(res.status).toBe(0);
    const output = res.stdout.trim();
    expect(output).toBe('corecrm,kylas,leadsquared,salesforce-india,telecrm,wati,zoho-crm');
  });
});
