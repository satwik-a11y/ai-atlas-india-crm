'use strict';

/**
 * tests/r2-persistence.test.js
 * Comprehensive test suite for Phase 6.2: SQLite Consistency & Cloudflare R2 Persistence.
 *
 * Verifies:
 * 1. Database path consistency across Node.js and Python.
 * 2. Node.js writes and WASM disk persistence.
 * 3. Python writes and subprocess isolation.
 * 4. Node.js WASM reload after Python write operations.
 * 5. Snapshot creation with versioned keys and metadata.
 * 6. SHA-256 checksum verification.
 * 7. Snapshot upload failure handling and transaction safety.
 * 8. Recovery and hydration from a valid snapshot.
 * 9. Recovery from a corrupted snapshot (fallback to last-known-good).
 * 10. Recovery from missing manifest.
 * 11. Last-known-good preservation and retention policy enforcement.
 * 12. Snapshot concurrency protection (mutex lock).
 * 13. SQLite structural integrity verification (PRAGMA integrity_check).
 * 14. Durability failure tracking and audit log recording.
 * 15. Strict isolation: data/atlas.db is untouched.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { getDb, resetDb, reloadDb, getDatabasePath } = require('../src/db/db');
const { migratePhase4 } = require('../src/db/migrate_phase4');
const { verifyIntegrity, withWriteLock, runCoordinatedSubprocess } = require('../src/db/coordinator');
const { createMockR2Client } = require('../src/db/r2');
const { SnapshotManager } = require('../src/db/snapshot');
const { confirmDurability, getDurabilityStatus } = require('../src/db/durability');

const TEST_DB_PATH = path.resolve(__dirname, '../data/test_r2_persistence.db');
const ATLAS_DB_PATH = path.resolve(__dirname, '../data/atlas.db');

function getPythonExec() {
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

describe('Phase 6.2: SQLite Consistency & Cloudflare R2 Persistence', () => {
  let db;
  let atlasMtimeBefore = null;
  let mockR2;
  let snapshotManager;

  beforeAll(async () => {
    if (fs.existsSync(ATLAS_DB_PATH)) {
      atlasMtimeBefore = fs.statSync(ATLAS_DB_PATH).mtimeMs;
    }

    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }

    process.env.ATLAS_DB_PATH = TEST_DB_PATH;
    resetDb();
    db = await getDb(TEST_DB_PATH);
    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
    db.exec(schemaSql);
    await migratePhase4(db);

    mockR2 = createMockR2Client();
    snapshotManager = new SnapshotManager(mockR2);
  });

  afterAll(() => {
    resetDb();
    delete process.env.ATLAS_DB_PATH;

    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }

    const testRestores = fs.readdirSync(path.dirname(TEST_DB_PATH)).filter(f => f.includes('test_r2_persistence'));
    testRestores.forEach(f => {
      try { fs.unlinkSync(path.join(path.dirname(TEST_DB_PATH), f)); } catch (_) {}
    });

    if (atlasMtimeBefore !== null && fs.existsSync(ATLAS_DB_PATH)) {
      const atlasMtimeAfter = fs.statSync(ATLAS_DB_PATH).mtimeMs;
      expect(atlasMtimeAfter).toBe(atlasMtimeBefore);
    }
  });

  // ── 1. Database Path Consistency ──────────────────────────────────────────
  describe('1. Database Path Consistency across Node.js & Python', () => {
    test('getDatabasePath returns resolved absolute path matching ATLAS_DB_PATH', () => {
      const resolved = getDatabasePath();
      expect(resolved).toBe(TEST_DB_PATH);
      expect(process.env.ATLAS_DB_PATH).toBe(TEST_DB_PATH);
    });

    test('Python script resolves identical database path from ATLAS_DB_PATH env var', () => {
      const pyExec = getPythonExec();
      const inlineCode = `
import os, sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
from engine.research import DEFAULT_DB_PATH as py_research_db
from engine.provider_discovery import DEFAULT_DB_PATH as py_discovery_db
print(f"RESEARCH_DB:{py_research_db}")
print(f"DISCOVERY_DB:{py_discovery_db}")
`;
      const res = spawnSync(pyExec, ['-c', inlineCode], {
        env: { ...process.env, ATLAS_DB_PATH: TEST_DB_PATH },
        encoding: 'utf8'
      });

      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`RESEARCH_DB:${TEST_DB_PATH}`);
      expect(res.stdout).toContain(`DISCOVERY_DB:${TEST_DB_PATH}`);
    });
  });

  // ── 2. Node.js Writes & WASM Persistence ──────────────────────────────────
  describe('2. Node.js Writes & WASM Disk Persistence', () => {
    test('Node prepared statement writes persist to disk', async () => {
      db.prepare(`
        INSERT INTO providers (id, slug, name, category, status, research_stage)
        VALUES (801, 'persistence-crm', 'Persistence CRM', 'CRM', 'discovered', 'not_started')
      `).run();

      expect(fs.existsSync(TEST_DB_PATH)).toBe(true);

      // Verify file on disk actually contains the written string
      const fileBuffer = fs.readFileSync(TEST_DB_PATH);
      expect(fileBuffer.includes(Buffer.from('persistence-crm'))).toBe(true);
    });
  });

  // ── 3. Python Direct Writes & Subprocess Coordination ─────────────────────
  describe('3. Python Writes & Subprocess Coordination', () => {
    test('Python directly writes to database and commits', () => {
      const pyExec = getPythonExec();
      const inlineCode = `
import sqlite3, os
db_path = os.environ.get('ATLAS_DB_PATH')
conn = sqlite3.connect(db_path)
cur = conn.cursor()
cur.execute("INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, research_status, expert_status, research_date) VALUES (888, 801, 'Python direct claim', 'pricing', 'https://test.in', 'supported', 'pending', '2026-11-25')")
conn.commit()
conn.close()
`;
      const res = spawnSync(pyExec, ['-c', inlineCode], {
        env: { ...process.env, ATLAS_DB_PATH: TEST_DB_PATH },
        encoding: 'utf8'
      });
      expect(res.status).toBe(0);
    });

    test('reloadDb() reloads fresh disk state into Node WASM memory', async () => {
      // Before reload, cached in-memory instance might not know about python write
      await reloadDb(TEST_DB_PATH);
      const freshDb = await getDb(TEST_DB_PATH);
      const claim = freshDb.prepare('SELECT * FROM provider_claims WHERE id = 888').get();

      expect(claim).toBeDefined();
      expect(claim.claim_text).toBe('Python direct claim');
      expect(claim.provider_id).toBe(801);
    });

    test('runCoordinatedSubprocess flushes Node, runs python, verifies integrity, and reloads', async () => {
      // 1. Write from Node
      const currentDb = await getDb(TEST_DB_PATH);
      currentDb.prepare(`
        UPDATE providers SET name = 'Coordinated CRM' WHERE id = 801
      `).run();

      const pyExec = getPythonExec();
      const inlineCode = `
import sqlite3, os
conn = sqlite3.connect(os.environ.get('ATLAS_DB_PATH'))
cur = conn.cursor()
cur.execute("SELECT name FROM providers WHERE id = 801")
row = cur.fetchone()
assert row[0] == 'Coordinated CRM', f"Expected 'Coordinated CRM', got {row[0]}"
cur.execute("UPDATE providers SET status = 'researched' WHERE id = 801")
conn.commit()
conn.close()
`;
      const proc = await runCoordinatedSubprocess(pyExec, ['-c', inlineCode]);
      expect(proc.status).toBe(0);

      // Verify Node WASM has the updated status without manual reload
      const reloadedDb = await getDb(TEST_DB_PATH);
      const updated = reloadedDb.prepare('SELECT status FROM providers WHERE id = 801').get();
      expect(updated.status).toBe('researched');
    });
  });

  // ── 4. SQLite Structural Integrity Check ──────────────────────────────────
  describe('4. SQLite Structural Integrity Verification', () => {
    test('verifyIntegrity returns ok: true for valid database file', async () => {
      const res = await verifyIntegrity(TEST_DB_PATH);
      expect(res.ok).toBe(true);
      expect(res.message).toBe('ok');
    });

    test('verifyIntegrity returns ok: false for corrupted database file', async () => {
      const corruptPath = `${TEST_DB_PATH}.corrupt.tmp`;
      const corruptData = Buffer.from('NOT A REAL SQLITE FILE');
      fs.writeFileSync(corruptPath, corruptData);

      const res = await verifyIntegrity(corruptPath);
      expect(res.ok).toBe(false);
      expect(res.message).toContain('Integrity check error');

      try { fs.unlinkSync(corruptPath); } catch (_) {}
    });
  });

  // ── 5. Snapshot Creation & SHA-256 Checksums ──────────────────────────────
  describe('5. Snapshot Creation & Manifest Verification', () => {
    let snapshotResult1;

    test('createSnapshot generates versioned key, computes SHA-256, and uploads manifest', async () => {
      snapshotResult1 = await snapshotManager.createSnapshot({ dbPath: TEST_DB_PATH });

      expect(snapshotResult1.success).toBe(true);
      expect(snapshotResult1.key).toMatch(/^snapshots\/atlas-.*\.db$/);
      expect(snapshotResult1.checksum).toHaveLength(64);
      expect(snapshotResult1.byteSize).toBeGreaterThan(0);
      expect(snapshotResult1.providerCount).toBeGreaterThanOrEqual(1);

      // Verify object exists in mock R2
      const head = await mockR2.headObject(snapshotResult1.key);
      expect(head.exists).toBe(true);
      expect(head.size).toBe(snapshotResult1.byteSize);

      // Verify manifest exists and points to snapshotResult1
      const manifest = await snapshotManager.getManifest();
      expect(manifest).toBeDefined();
      expect(manifest.version).toBe(1);
      expect(manifest.last_snapshot_key).toBe(snapshotResult1.key);
      expect(manifest.checksum).toBe(snapshotResult1.checksum);
      expect(manifest.byte_size).toBe(snapshotResult1.byteSize);
      expect(manifest.last_known_good).toBeNull(); // First snapshot has no predecessor
      expect(manifest.history).toHaveLength(1);
    });

    test('Second snapshot updates manifest and designates first snapshot as last-known-good', async () => {
      // Modify database
      const currentDb = await getDb(TEST_DB_PATH);
      currentDb.prepare(`
        INSERT INTO providers (id, slug, name, category, status)
        VALUES (802, 'second-crm', 'Second CRM', 'CRM', 'discovered')
      `).run();

      const snapshotResult2 = await snapshotManager.createSnapshot({ dbPath: TEST_DB_PATH });
      expect(snapshotResult2.success).toBe(true);
      expect(snapshotResult2.key).not.toBe(snapshotResult1.key);

      const manifest = await snapshotManager.getManifest();
      expect(manifest.last_snapshot_key).toBe(snapshotResult2.key);
      expect(manifest.checksum).toBe(snapshotResult2.checksum);

      // Previous snapshot is preserved as last_known_good
      expect(manifest.last_known_good).toBeDefined();
      expect(manifest.last_known_good.key).toBe(snapshotResult1.key);
      expect(manifest.last_known_good.checksum).toBe(snapshotResult1.checksum);
      expect(manifest.history).toHaveLength(2);
    });
  });

  // ── 6. Snapshot Recovery & Fallback Mechanisms ────────────────────────────
  describe('6. Snapshot Recovery & Fallback Mechanisms', () => {
    test('restoreFromSnapshot hydrates exact database state from latest snapshot', async () => {
      const restoreTarget = `${TEST_DB_PATH}.restored.tmp`;

      const result = await snapshotManager.restoreFromSnapshot({
        targetPath: restoreTarget
      });

      expect(result.success).toBe(true);
      expect(result.fallbackUsed).toBe(false);

      // Verify restored file has matching content
      const restoredBuffer = fs.readFileSync(restoreTarget);
      expect(restoredBuffer.includes(Buffer.from('second-crm'))).toBe(true);

      const integrity = await verifyIntegrity(restoreTarget);
      expect(integrity.ok).toBe(true);

      try { fs.unlinkSync(restoreTarget); } catch (_) {}
    });

    test('restoreFromSnapshot detects corrupted primary snapshot and rolls back to last-known-good', async () => {
      const manifest = await snapshotManager.getManifest();
      const primaryKey = manifest.last_snapshot_key;
      const lkgKey = manifest.last_known_good.key;

      // Corrupt primary snapshot in storage
      const item = mockR2._mockStore.get(primaryKey);
      const corruptedBytes = Buffer.from(item.buffer);
      corruptedBytes[100] = corruptedBytes[100] ^ 0xFF; // Bit flip
      mockR2._mockStore.set(primaryKey, {
        ...item,
        buffer: corruptedBytes
      });

      const restoreTarget = `${TEST_DB_PATH}.fallback.tmp`;
      const result = await snapshotManager.restoreFromSnapshot({
        targetPath: restoreTarget
      });

      expect(result.success).toBe(true);
      expect(result.fallbackUsed).toBe(true);
      expect(result.restoredKey).toBe(lkgKey);

      // Check content corresponds to last-known-good state (contains 801, not 802)
      const restoredBuffer = fs.readFileSync(restoreTarget);
      expect(restoredBuffer.includes(Buffer.from('persistence-crm'))).toBe(true);

      try { fs.unlinkSync(restoreTarget); } catch (_) {}
    });

    test('restoreFromSnapshot succeeds even if manifest.json is missing (fallback discovery)', async () => {
      // Delete manifest from storage
      await mockR2.deleteObject('snapshots/manifest.json');

      const restoreTarget = `${TEST_DB_PATH}.no-manifest.tmp`;
      const result = await snapshotManager.restoreFromSnapshot({
        targetPath: restoreTarget
      });

      expect(result.success).toBe(true);
      expect(fs.existsSync(restoreTarget)).toBe(true);

      try { fs.unlinkSync(restoreTarget); } catch (_) {}
    });
  });

  // ── 7. Retention Policy Enforcement ───────────────────────────────────────
  describe('7. Snapshot Retention Policy', () => {
    test('Retention policy prunes old snapshots while preserving active and last-known-good', async () => {
      // Generate 5 quick snapshots with retentionCount = 3
      const currentDb = await getDb(TEST_DB_PATH);
      for (let i = 0; i < 5; i++) {
        currentDb.prepare(`UPDATE providers SET name = 'Retention CRM ${i}' WHERE id = 801`).run();
        await snapshotManager.createSnapshot({ dbPath: TEST_DB_PATH, retentionCount: 3 });
      }

      const manifest = await snapshotManager.getManifest();
      const allObjects = await mockR2.listObjects();
      const dbSnapshots = allObjects.filter(o => o.key.endsWith('.db'));

      // Total retained should not exceed 3 (or 4 if last-known-good is older)
      expect(dbSnapshots.length).toBeLessThanOrEqual(4);

      // Crucial: Active snapshot key and last-known-good key MUST be present
      const activeExists = await mockR2.headObject(manifest.last_snapshot_key);
      expect(activeExists.exists).toBe(true);

      if (manifest.last_known_good?.key) {
        const lkgExists = await mockR2.headObject(manifest.last_known_good.key);
        expect(lkgExists.exists).toBe(true);
      }
    });
  });

  // ── 8. Concurrency Protection ─────────────────────────────────────────────
  describe('8. Snapshot Concurrency Protection', () => {
    test('Simultaneous snapshot calls are rejected by lock', async () => {
      let threwError = false;
      try {
        await Promise.all([
          snapshotManager.createSnapshot({ dbPath: TEST_DB_PATH }),
          snapshotManager.createSnapshot({ dbPath: TEST_DB_PATH })
        ]);
      } catch (err) {
        threwError = true;
        expect(err.message).toContain('already in progress');
      }
      expect(threwError).toBe(true);
    });
  });

  // ── 9. Write Durability Failure Tracking ──────────────────────────────────
  describe('9. Write Durability & Failure Handling', () => {
    test('confirmDurability in local mode reports local persistence', async () => {
      // Without R2 configured
      const unconfiguredManager = new SnapshotManager({ isConfigured: () => false });
      const status = await confirmDurability({ snapshotManager: unconfiguredManager });

      expect(status.mode).toBe('local');
      expect(status.durable).toBe(true);
      expect(status.message).toContain('local SQLite database');
    });

    test('confirmDurability in R2 mode confirms remote upload', async () => {
      const status = await confirmDurability({ snapshotManager });

      expect(status.mode).toBe('r2');
      expect(status.durable).toBe(true);
      expect(status.snapshotKey).toBeDefined();
      expect(status.checksum).toBeDefined();
    });

    test('confirmDurability captures failure, tracks unsynced writes, and logs to audit_log', async () => {
      const failingR2 = {
        isConfigured: () => true,
        prefix: 'snapshots/',
        putObject: async () => { throw new Error('Simulated R2 network timeout'); }
      };
      const failingManager = new SnapshotManager(failingR2);

      const status = await confirmDurability({
        snapshotManager: failingManager,
        dbPath: TEST_DB_PATH
      });

      expect(status.mode).toBe('r2');
      expect(status.durable).toBe(false);
      expect(status.error).toContain('Simulated R2 network timeout');

      const durabilityHealth = getDurabilityStatus();
      expect(durabilityHealth.hasUnsyncedWrites).toBe(true);
      expect(durabilityHealth.lastSyncError).toContain('Simulated R2 network timeout');

      // Verify audit_log entry was inserted
      const currentDb = await getDb(TEST_DB_PATH);
      const auditLog = currentDb.prepare(`
        SELECT * FROM audit_log
        WHERE entity_type = 'database' AND action = 'persistence_sync_failed'
        ORDER BY id DESC LIMIT 1
      `).get();

      expect(auditLog).toBeDefined();
      expect(auditLog.diff_json).toContain('Simulated R2 network timeout');
    });
  });
});
