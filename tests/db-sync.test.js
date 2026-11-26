'use strict';
/**
 * tests/db-sync.test.js
 * Automated verification for Node.js / Python database cache synchronization.
 *
 * Verifies:
 * A. Node.js initially loads a database.
 * B. An external Python process modifies the database.
 * C. Node.js invalidates/reloads its cached instance.
 * D. Node.js reads the updated provider status and claims.
 * E. A subsequent Node.js write does not erase Python's changes.
 * F. Failed Python execution does not falsely report research success.
 * G. Existing publishing gates remain unchanged.
 *
 * Uses an isolated temporary test database (never touches data/atlas.db).
 */

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { spawnSync } = require('child_process');
const { getDb, resetDb, reloadDb } = require('../src/db/db');
const { migratePhase4 } = require('../src/db/migrate_phase4');
const { handleReviewRequest, checkPublishEligibility } = require('../src/review/server');

const TEST_DB_PATH = path.resolve(__dirname, '../data/test_db_sync.db');
const ATLAS_DB_PATH = path.resolve(__dirname, '../data/atlas.db');

function createMockReqRes(method, pathStr, bodyObj = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = pathStr;
  req.headers = { 'content-type': 'application/x-www-form-urlencoded' };

  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });

  const res = {
    statusCode: 200,
    headers: {},
    writeHead(code, h = {}) {
      this.statusCode = code;
      this.headers = h;
    },
    end(body = '') {
      this.body = body;
      resolvePromise(this);
    }
  };

  process.nextTick(() => {
    if (bodyObj) {
      const payload = new URLSearchParams(bodyObj).toString();
      req.emit('data', Buffer.from(payload));
    }
    req.emit('end');
  });

  return { req, res, promise };
}

function getPythonPath() {
  const candidates = [
    'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Python', 'pythoncore-3.14-64', 'python.exe') : null,
    process.env.PYTHON_PATH,
    'python3',
    'python'
  ].filter(Boolean);
  return candidates.find(c => {
    try { return fs.existsSync(c); } catch (_) { return false; }
  }) || 'python';
}

describe('Critical Database Cache Synchronization Tests (A-G)', () => {
  let atlasMtimeBefore = null;

  beforeAll(async () => {
    if (fs.existsSync(ATLAS_DB_PATH)) {
      atlasMtimeBefore = fs.statSync(ATLAS_DB_PATH).mtimeMs;
    }

    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }

    process.env.ATLAS_DB_PATH = TEST_DB_PATH;
    process.env.LEGACY_TEST_AUTH_BYPASS = 'true';
    resetDb();

    // Initialize test DB and run schema/migration
    const db = await getDb(TEST_DB_PATH);
    migratePhase4(db);

    // Insert a test provider in 'discovered' state
    db.prepare(`
      INSERT INTO providers (slug, name, category, status, research_stage, created_at)
      VALUES ('sync-test-crm', 'Sync Test CRM', 'CRM', 'discovered', 'not_started', datetime('now'))
    `).run();
  });

  afterAll(() => {
    resetDb();
    delete process.env.LEGACY_TEST_AUTH_BYPASS;
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }
    delete process.env.ATLAS_DB_PATH;

    // Verify data/atlas.db was untouched
    if (atlasMtimeBefore !== null && fs.existsSync(ATLAS_DB_PATH)) {
      const atlasMtimeAfter = fs.statSync(ATLAS_DB_PATH).mtimeMs;
      expect(atlasMtimeAfter).toBe(atlasMtimeBefore);
    }
  });

  test('A. Node.js initially loads the database with discovered status', async () => {
    const db = await getDb(TEST_DB_PATH);
    const prov = db.prepare('SELECT slug, status, research_stage FROM providers WHERE slug = ?').get('sync-test-crm');
    expect(prov).toBeDefined();
    expect(prov.slug).toBe('sync-test-crm');
    expect(prov.status).toBe('discovered');
    expect(prov.research_stage).toBe('not_started');

    const claims = db.prepare('SELECT COUNT(*) as count FROM provider_claims WHERE provider_id = (SELECT id FROM providers WHERE slug = ?)').get('sync-test-crm');
    expect(claims.count).toBe(0);
  });

  test('B. An external Python process modifies the SQLite database on disk', () => {
    const pyExec = getPythonPath();
    const pyScript = `
import sqlite3, sys
db_path = sys.argv[1]
conn = sqlite3.connect(db_path)
cur = conn.cursor()
cur.execute("UPDATE providers SET status = 'researched', research_stage = 'completed', last_researched_at = datetime('now') WHERE slug = 'sync-test-crm'")
cur.execute("SELECT id FROM providers WHERE slug = 'sync-test-crm'")
p_id = cur.fetchone()[0]
cur.execute("""
    INSERT INTO provider_claims (provider_id, claim_category, claim_text, source_url, research_date, confidence_score, expert_status, research_status)
    VALUES (?, 'pricing', 'Starting INR 499 per user per month', 'https://example.com/pricing', datetime('now'), 0.95, 'pending', 'supported')
""", (p_id,))
conn.commit()
conn.close()
`;
    const res = spawnSync(pyExec, ['-c', pyScript, TEST_DB_PATH], { encoding: 'utf8' });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
  });

  test('C. Node.js invalidates/reloads its cached instance safely', async () => {
    // Before reload, holding a reference to the old instance will have detached persistence
    const oldDb = await getDb(TEST_DB_PATH);
    resetDb();

    // Verify oldDb is detached
    expect(oldDb._isDetached).toBe(true);
    expect(oldDb._filePath).toBeNull();

    // Reload fresh instance
    const freshDb = await getDb(TEST_DB_PATH);
    expect(freshDb).not.toBe(oldDb);
    expect(freshDb._isDetached).toBe(false);
  });

  test('D. Node.js reads the updated provider status and claims written by Python', async () => {
    const db = await getDb(TEST_DB_PATH);
    const prov = db.prepare('SELECT slug, status, research_stage FROM providers WHERE slug = ?').get('sync-test-crm');
    expect(prov.status).toBe('researched');
    expect(prov.research_stage).toBe('completed');

    const claims = db.prepare(`
      SELECT claim_text, expert_status, confidence_score 
      FROM provider_claims 
      WHERE provider_id = (SELECT id FROM providers WHERE slug = 'sync-test-crm')
    `).all();
    expect(claims.length).toBe(1);
    expect(claims[0].claim_text).toBe('Starting INR 499 per user per month');
    expect(claims[0].expert_status).toBe('pending');
  });

  test('E. A subsequent Node.js write does not erase Python changes from disk', async () => {
    const db = await getDb(TEST_DB_PATH);

    // Node performs a write
    db.prepare(`
      UPDATE providers SET description = 'Updated by Node.js after Python research' WHERE slug = 'sync-test-crm'
    `).run();

    // Now inspect disk directly using external Python sqlite3 process to verify Python's changes persist
    const pyExec = getPythonPath();
    const pyCheckScript = `
import sqlite3, json, sys
db_path = sys.argv[1]
conn = sqlite3.connect(db_path)
cur = conn.cursor()
cur.execute("SELECT status, research_stage, description FROM providers WHERE slug = 'sync-test-crm'")
row = cur.fetchone()
cur.execute("SELECT COUNT(*) FROM provider_claims WHERE provider_id = (SELECT id FROM providers WHERE slug = 'sync-test-crm')")
claim_count = cur.fetchone()[0]
conn.close()

result = {
    'status': row[0],
    'research_stage': row[1],
    'description': row[2],
    'claim_count': claim_count
}
print(json.dumps(result))
`;
    const res = spawnSync(pyExec, ['-c', pyCheckScript, TEST_DB_PATH], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout.trim());
    expect(parsed.status).toBe('researched');
    expect(parsed.research_stage).toBe('completed');
    expect(parsed.description).toBe('Updated by Node.js after Python research');
    expect(parsed.claim_count).toBe(1);
  });

  test('F. Failed Python execution does not falsely report research success', async () => {
    const { req, res, promise } = createMockReqRes('POST', '/admin/research-provider', {
      slug: 'non-existent-fake-provider'
    });

    const handled = await handleReviewRequest(req, res);
    await promise;

    expect(handled).toBe(true);
    expect(res.statusCode).toBe(500);
    expect(res.body).toContain('Research Failed');
    expect(res.body).toContain('Provider not found');
  });

  test('G. Existing publishing gates remain unchanged and enforce rules', async () => {
    const db = await getDb(TEST_DB_PATH);
    const getLifecycleProvider = () => db.prepare(`
      SELECT p.*,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id) as total_claims,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.expert_status = 'pending') as pending_claims,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.expert_status = 'approved') as approved_claims,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.expert_status = 'rejected') as rejected_claims
      FROM providers p WHERE p.slug = 'sync-test-crm'
    `).get();

    let prov = getLifecycleProvider();

    // Currently provider has 1 pending claim -> publishing must be BLOCKED
    const check1 = checkPublishEligibility(prov);
    expect(check1.eligible).toBe(false);
    expect(check1.reason).toContain('pending expert review');

    // Approve the claim
    db.prepare(`
      UPDATE provider_claims SET expert_status = 'approved' WHERE provider_id = ?
    `).run(prov.id);

    // Now provider satisfies all conditions -> publishing must be ELIGIBLE
    prov = getLifecycleProvider();
    const check2 = checkPublishEligibility(prov);
    expect(check2.eligible).toBe(true);
    expect(check2.reason).toContain('All checks passed');

    // If claim is rejected -> publishing must be BLOCKED
    db.prepare(`
      UPDATE provider_claims SET expert_status = 'rejected' WHERE provider_id = ?
    `).run(prov.id);
    prov = getLifecycleProvider();
    const check3 = checkPublishEligibility(prov);
    expect(check3.eligible).toBe(false);
    expect(check3.reason).toContain('rejected');
  });
});
