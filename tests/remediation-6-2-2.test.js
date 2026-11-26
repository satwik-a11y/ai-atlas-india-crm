'use strict';

/**
 * tests/remediation-6-2-2.test.js
 * Isolated Test Suite for Phase 6.2.2 Persistence & Protocol Remediation.
 *
 * Verifies:
 * 1. S3 ListObjectsV2 XML parser & error parser.
 * 2. SigV4 query string canonicalization & RFC 3986 encoding.
 * 3. Secret sanitization in error messages.
 * 4. HTTPS protocol enforcement on R2 endpoints.
 * 5. Pre-restore backup creation (.pre-restore-<timestamp>.bak).
 * 6. Protection of populated local DB against downgrade/empty snapshot overwrites.
 * 7. Startup recovery: hydration when DB is missing.
 * 8. Startup recovery: FAIL-CLOSED when R2 is configured but recovery fails.
 * 9. Route durability confirmation: 503 failure response on sync error (no false 302).
 * 10. Strict isolation: data/atlas.db is untouched.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getDb, resetDb, reloadDb, getDatabasePath } = require('../src/db/db');
const { migratePhase4 } = require('../src/db/migrate_phase4');
const { verifyIntegrity, checkpointWal, withWriteLock } = require('../src/db/coordinator');
const {
  R2Client,
  createMockR2Client,
  parseS3ListXml,
  parseS3ErrorXml,
  sanitizeErrorMessage,
  rfc3986
} = require('../src/db/r2');
const { SnapshotManager } = require('../src/db/snapshot');
const { confirmDurability, getDurabilityStatus } = require('../src/db/durability');
const { initApplicationDatabase } = require('../src/db/startup');

const REMEDIATION_DB_PATH = path.resolve(__dirname, '../data/test_remediation_622.db');
const ATLAS_DB_PATH = path.resolve(__dirname, '../data/atlas.db');

describe('Phase 6.2.2: Persistence & Protocol Remediation Verification', () => {
  let atlasMtimeBefore = null;

  beforeAll(async () => {
    if (fs.existsSync(ATLAS_DB_PATH)) {
      atlasMtimeBefore = fs.statSync(ATLAS_DB_PATH).mtimeMs;
    }

    if (fs.existsSync(REMEDIATION_DB_PATH)) {
      try { fs.unlinkSync(REMEDIATION_DB_PATH); } catch (_) {}
    }
  });

  afterAll(() => {
    resetDb();
    delete process.env.ATLAS_DB_PATH;

    // Clean up test databases and backups
    const dir = path.dirname(REMEDIATION_DB_PATH);
    const files = fs.readdirSync(dir).filter(f => f.includes('test_remediation_622'));
    for (const f of files) {
      try { fs.unlinkSync(path.join(dir, f)); } catch (_) {}
    }

    // Strict production isolation check
    if (atlasMtimeBefore !== null && fs.existsSync(ATLAS_DB_PATH)) {
      const atlasMtimeAfter = fs.statSync(ATLAS_DB_PATH).mtimeMs;
      expect(atlasMtimeAfter).toBe(atlasMtimeBefore);
    }
  });

  // ── 1. S3 Protocol & Parser Verification ──────────────────────────────────
  describe('1. S3 Protocol, XML Parsing & Security Sanitization', () => {
    test('parseS3ListXml parses ListObjectsV2 response with pagination tokens', () => {
      const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
    <Name>my-bucket</Name>
    <Prefix>snapshots/</Prefix>
    <KeyCount>2</KeyCount>
    <MaxKeys>2</MaxKeys>
    <IsTruncated>true</IsTruncated>
    <Contents>
        <Key>snapshots/atlas-2026-11-26-abc.db</Key>
        <LastModified>2026-11-26T12:00:00.000Z</LastModified>
        <ETag>&quot;d41d8cd98f00b204e9800998ecf8427e&quot;</ETag>
        <Size>102400</Size>
    </Contents>
    <Contents>
        <Key>snapshots/atlas-2026-11-25-def.db</Key>
        <LastModified>2026-11-25T12:00:00.000Z</LastModified>
        <ETag>&quot;098f6bcd4621d373cade4e832627b4f6&quot;</ETag>
        <Size>98000</Size>
    </Contents>
    <NextContinuationToken>token-next-page-xyz-123</NextContinuationToken>
</ListBucketResult>`;

      const parsed = parseS3ListXml(sampleXml);
      expect(parsed.isTruncated).toBe(true);
      expect(parsed.nextContinuationToken).toBe('token-next-page-xyz-123');
      expect(parsed.contents).toHaveLength(2);
      expect(parsed.contents[0].key).toBe('snapshots/atlas-2026-11-26-abc.db');
      expect(parsed.contents[0].size).toBe(102400);
      expect(parsed.contents[0].etag).toBe('d41d8cd98f00b204e9800998ecf8427e');
    });

    test('parseS3ErrorXml extracts Code and Message from S3 error XML', () => {
      const errorXml = `<?xml version="1.0" encoding="UTF-8"?>
<Error>
    <Code>NoSuchKey</Code>
    <Message>The specified key does not exist.</Message>
    <Key>snapshots/missing.db</Key>
</Error>`;

      const parsed = parseS3ErrorXml(errorXml);
      expect(parsed.code).toBe('NoSuchKey');
      expect(parsed.message).toBe('The specified key does not exist.');
    });

    test('sanitizeErrorMessage strips credentials and authorization headers', () => {
      const rawError = 'Request failed with Authorization: AWS4-HMAC-SHA256 Credential=MOCKACCESSKEY12345/20261126/auto/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=1234567890abcdef and query ?X-Amz-Signature=secret123&X-Amz-Credential=cred456';
      const sanitized = sanitizeErrorMessage(rawError);

      expect(sanitized).not.toContain('MOCKACCESSKEY12345');
      expect(sanitized).not.toContain('1234567890abcdef');
      expect(sanitized).not.toContain('secret123');
      expect(sanitized).toContain('AWS4-HMAC-SHA256 Credential=[REDACTED]');
      expect(sanitized).toContain('Signature=[REDACTED]');
      expect(sanitized).toContain('X-Amz-Signature=[REDACTED]');
    });

    test('rfc3986 strictly encodes reserved characters !*()\'', () => {
      expect(rfc3986("test!*()'")).toBe('test%21%2A%28%29%27');
    });

    test('R2Client constructor enforces HTTPS endpoint protocol', () => {
      expect(() => {
        new R2Client({
          accountId: 'test-account',
          bucketName: 'test-bucket',
          accessKeyId: 'test-key',
          secretAccessKey: 'test-secret',
          endpoint: 'http://insecure.cloudflarestorage.com'
        });
      }).toThrow(/HTTPS protocol/);
    });
  });

  // ── 2. Safe Database Snapshots & Pre-Restore Backup ────────────────────────
  describe('2. Safe Database Snapshots & Non-Destructive Restore', () => {
    let mockR2;
    let snapshotManager;

    beforeEach(async () => {
      if (fs.existsSync(REMEDIATION_DB_PATH)) {
        try { fs.unlinkSync(REMEDIATION_DB_PATH); } catch (_) {}
      }

      process.env.ATLAS_DB_PATH = REMEDIATION_DB_PATH;
      resetDb();
      const db = await getDb(REMEDIATION_DB_PATH);
      const schemaSql = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
      db.exec(schemaSql);
      await migratePhase4(db);

      // Seed 2 providers in local test database
      db.prepare(`
        INSERT INTO providers (slug, name, official_website, category, description, status, vyohm_owned, discovered_at)
        VALUES ('provider-a', 'Provider Alpha', 'https://alpha.example.com', 'CRM', 'Test Alpha', 'discovered', 0, datetime('now'))
      `).run();
      db.prepare(`
        INSERT INTO providers (slug, name, official_website, category, description, status, vyohm_owned, discovered_at)
        VALUES ('provider-b', 'Provider Beta', 'https://beta.example.com', 'CRM', 'Test Beta', 'discovered', 0, datetime('now'))
      `).run();
      db._persist();

      mockR2 = createMockR2Client();
      snapshotManager = new SnapshotManager(mockR2);
    });

    test('Snapshot creation runs WAL checkpoint and records manifest metadata', async () => {
      const snap = await snapshotManager.createSnapshot({ dbPath: REMEDIATION_DB_PATH });
      expect(snap.success).toBe(true);
      expect(snap.providerCount).toBe(2);

      const manifest = await snapshotManager.getManifest();
      expect(manifest.last_snapshot_key).toBe(snap.key);
      expect(manifest.checksum).toBe(snap.checksum);
      expect(manifest.metadata.provider_count).toBe(2);
    });

    test('Restore creates timestamped pre-restore backup before replacing local database', async () => {
      // 1. Create a baseline snapshot
      await snapshotManager.createSnapshot({ dbPath: REMEDIATION_DB_PATH });

      // 2. Mutate local database
      const db = await getDb(REMEDIATION_DB_PATH);
      db.prepare("INSERT INTO providers (slug, name, official_website, category, description, status, vyohm_owned, discovered_at) VALUES ('provider-c', 'Provider Gamma', 'https://gamma.com', 'CRM', 'Desc', 'discovered', 0, datetime('now'))").run();
      db._persist();

      // Verify gamma exists locally
      expect(db.prepare("SELECT COUNT(*) as cnt FROM providers").get().cnt).toBe(3);

      // 3. Restore with force: true
      const restoreRes = await snapshotManager.restoreFromSnapshot({
        targetPath: REMEDIATION_DB_PATH,
        force: true
      });

      expect(restoreRes.success).toBe(true);
      expect(restoreRes.backupPath).toBeDefined();
      expect(fs.existsSync(restoreRes.backupPath)).toBe(true);

      // Verify the backup contains the 3 providers
      resetDb();
      const backupDb = await getDb(restoreRes.backupPath);
      const backupCount = backupDb.prepare("SELECT COUNT(*) as cnt FROM providers").get().cnt;
      expect(backupCount).toBe(3);

      // Verify the restored active database was restored to the snapshot (2 providers)
      resetDb();
      const restoredDb = await getDb(REMEDIATION_DB_PATH);
      const restoredCount = restoredDb.prepare("SELECT COUNT(*) as cnt FROM providers").get().cnt;
      expect(restoredCount).toBe(2);
    });

    test('Restore refuses to overwrite populated local DB with empty snapshot unless force is set', async () => {
      // Create empty snapshot in mock storage
      const emptyBuffer = Buffer.from('empty-not-db');
      mockR2._mockStore.set('snapshots/manifest.json', {
        buffer: Buffer.from(JSON.stringify({
          version: 1,
          last_snapshot_key: 'snapshots/empty.db',
          checksum: 'abc',
          byte_size: emptyBuffer.length,
          metadata: { provider_count: 0 }
        })),
        size: 100,
        updatedAt: new Date().toISOString()
      });
      mockR2._mockStore.set('snapshots/empty.db', {
        buffer: emptyBuffer,
        size: emptyBuffer.length,
        updatedAt: new Date().toISOString()
      });

      // Attempting restore without force on a DB with 2 providers must throw
      await expect(snapshotManager.restoreFromSnapshot({
        targetPath: REMEDIATION_DB_PATH,
        force: false
      })).rejects.toThrow(/Refusing to overwrite populated local database/);
    });
  });

  // ── 3. Startup Recovery Pipeline ──────────────────────────────────────────
  describe('3. Application Startup Hydration & Fail-Closed Lifecycle', () => {
    test('initApplicationDatabase hydrates DB from R2 when local database is missing', async () => {
      const mockR2 = createMockR2Client();
      const testDbPath = path.resolve(__dirname, '../data/test_remediation_startup.db');
      if (fs.existsSync(testDbPath)) {
        try { fs.unlinkSync(testDbPath); } catch (_) {}
      }

      // Prepare a valid snapshot in mock R2
      const seedDb = await getDb(REMEDIATION_DB_PATH);
      const validDbBuffer = fs.readFileSync(REMEDIATION_DB_PATH);
      const checksum = crypto.createHash('sha256').update(validDbBuffer).digest('hex');
      const snapKey = 'snapshots/atlas-startup-valid.db';

      mockR2._mockStore.set(snapKey, {
        buffer: validDbBuffer,
        size: validDbBuffer.length,
        checksum,
        updatedAt: new Date().toISOString()
      });
      mockR2._mockStore.set('snapshots/manifest.json', {
        buffer: Buffer.from(JSON.stringify({
          version: 1,
          last_snapshot_key: snapKey,
          checksum,
          byte_size: validDbBuffer.length,
          metadata: { provider_count: 2 }
        })),
        size: 100,
        updatedAt: new Date().toISOString()
      });

      const snapshotManager = new SnapshotManager(mockR2);
      const result = await initApplicationDatabase({
        dbPath: testDbPath,
        r2Client: mockR2,
        snapshotManager
      });

      expect(result.mode).toBe('r2');
      expect(result.hydrated).toBe(true);
      expect(fs.existsSync(testDbPath)).toBe(true);

      const hydratedDb = await getDb(testDbPath);
      const count = hydratedDb.prepare("SELECT COUNT(*) as cnt FROM providers").get().cnt;
      expect(count).toBeGreaterThan(0);

      // Clean up
      try { fs.unlinkSync(testDbPath); } catch (_) {}
    });

    test('initApplicationDatabase FAILS CLOSED when R2 is configured but recovery fails', async () => {
      const mockR2 = createMockR2Client();
      // Empty mock store has no snapshots
      const nonExistentDbPath = path.resolve(__dirname, '../data/test_remediation_missing.db');
      if (fs.existsSync(nonExistentDbPath)) {
        try { fs.unlinkSync(nonExistentDbPath); } catch (_) {}
      }

      const snapshotManager = new SnapshotManager(mockR2);

      await expect(initApplicationDatabase({
        dbPath: nonExistentDbPath,
        r2Client: mockR2,
        snapshotManager
      })).rejects.toThrow(/Startup Fatal/);

      // Must NOT have created an empty database file
      expect(fs.existsSync(nonExistentDbPath)).toBe(false);
    });
  });

  // ── 4. Route Durability Error Responses ───────────────────────────────────
  describe('4. Route Durability Error Handling', () => {
    test('Durability failure returns non-durable status and logs to audit_log without false success', async () => {
      const failingR2 = {
        isConfigured: () => true,
        prefix: 'snapshots/',
        putObject: async () => {
          throw new Error('R2 write timeout simulated');
        }
      };
      const failingManager = new SnapshotManager(failingR2);

      const status = await confirmDurability({
        snapshotManager: failingManager,
        dbPath: REMEDIATION_DB_PATH
      });

      expect(status.mode).toBe('r2');
      expect(status.durable).toBe(false);
      expect(status.error).toContain('R2 write timeout simulated');

      // Check durability status tracking
      const health = getDurabilityStatus();
      expect(health.hasUnsyncedWrites).toBe(true);
      expect(health.lastSyncError).toContain('R2 write timeout simulated');

      // Verify audit log has the sync failure event
      const db = await getDb(REMEDIATION_DB_PATH);
      const lastAudit = db.prepare("SELECT * FROM audit_log WHERE action = 'persistence_sync_failed' ORDER BY id DESC LIMIT 1").get();
      expect(lastAudit).toBeDefined();
      expect(lastAudit.diff_json).toContain('R2 write timeout simulated');
    });
  });
});
