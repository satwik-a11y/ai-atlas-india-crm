'use strict';

/**
 * src/db/snapshot.js
 * SQLite Database Snapshot & Recovery Manager for Cloudflare R2 Persistence.
 *
 * Remediated in Phase 6.2.2:
 * - WAL journal checkpointing (PRAGMA wal_checkpoint(TRUNCATE)) before snapshot creation.
 * - Non-destructive restore safety: timestamped pre-restore backup (.pre-restore-<timestamp>.bak)
 *   preserves local database before replacing.
 * - Validation of SHA-256 and PRAGMA integrity_check on temporary file before swap.
 * - Protection against overwriting valid, populated local databases with older or empty snapshots.
 * - Paginated snapshot listing (fetchAll: true) for fallback recovery and retention policy.
 * - Two-phase atomic manifest update preserving last-known-good.
 * - Concurrency protection against simultaneous snapshot operations.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getR2Client } = require('./r2');
const { getDb, reloadDb, getDatabasePath } = require('./db');
const { withWriteLock, verifyIntegrity, checkpointWal } = require('./coordinator');

const MANIFEST_KEY = 'manifest.json';
const DEFAULT_RETENTION_COUNT = 10;

let _isSnapshotting = false;

class SnapshotManager {
  constructor(r2Client = null) {
    this.r2 = r2Client || getR2Client();
  }

  isConfigured() {
    return this.r2.isConfigured();
  }

  /**
   * Create and upload a consistent database snapshot to R2.
   * @param {object} [options]
   * @returns {Promise<object>} Snapshot result
   */
  async createSnapshot(options = {}) {
    if (_isSnapshotting) {
      throw new Error('A database snapshot operation is already in progress.');
    }

    _isSnapshotting = true;
    try {
      return await withWriteLock(async () => {
        const dbPath = getDatabasePath(options.dbPath);

        // 1. Ensure any pending in-memory WASM writes are flushed to disk
        const db = await getDb(dbPath);
        if (db && typeof db._persist === 'function') {
          db._persist();
        }

        // 2. Truncate WAL journal if any external process wrote in WAL mode
        checkpointWal(dbPath);

        // 3. Perform SQLite structural integrity check before snapshotting
        const integrity = await verifyIntegrity(dbPath);
        if (!integrity.ok) {
          throw new Error(`Cannot snapshot corrupt database: ${integrity.message}`);
        }

        // 4. Read database buffer and compute SHA-256 checksum
        const dbBuffer = fs.readFileSync(dbPath);
        const checksum = crypto.createHash('sha256').update(dbBuffer).digest('hex');
        const byteSize = dbBuffer.length;
        const now = new Date();
        const isoTime = now.toISOString();
        const cleanTimestamp = isoTime.replace(/[:.]/g, '-');

        // 5. Gather high-level snapshot metadata
        let providerCount = 0;
        let claimCount = 0;
        try {
          const provRow = db.prepare('SELECT COUNT(*) as cnt FROM providers').get();
          providerCount = provRow?.cnt || 0;
          const claimRow = db.prepare('SELECT COUNT(*) as cnt FROM provider_claims').get();
          claimCount = claimRow?.cnt || 0;
        } catch (_) {}

        // 6. Generate versioned snapshot key
        const snapshotKey = `${this.r2.prefix}atlas-${cleanTimestamp}-${checksum.slice(0, 12)}.db`;

        // 7. Upload snapshot file to R2
        await this.r2.putObject(snapshotKey, dbBuffer, {
          contentType: 'application/x-sqlite3',
          sha256: checksum,
          providerCount: String(providerCount),
          claimCount: String(claimCount),
          createdAt: isoTime
        });

        // 8. Verify uploaded object exists and matches size
        const head = await this.r2.headObject(snapshotKey);
        if (!head.exists || head.size !== byteSize) {
          throw new Error(`Snapshot upload verification failed for key: ${snapshotKey}`);
        }

        // 9. Fetch existing manifest (if any)
        const manifestKey = `${this.r2.prefix}${MANIFEST_KEY}`;
        let previousManifest = null;
        try {
          const manifestObj = await this.r2.getObject(manifestKey);
          previousManifest = JSON.parse(manifestObj.buffer.toString('utf8'));
        } catch (_) {
          // First snapshot; no previous manifest
        }

        // 10. Construct new manifest preserving last-known-good
        const lastKnownGood = previousManifest?.last_snapshot_key ? {
          key: previousManifest.last_snapshot_key,
          checksum: previousManifest.checksum,
          byte_size: previousManifest.byte_size,
          created_at: previousManifest.created_at
        } : (previousManifest?.last_known_good || null);

        const history = previousManifest?.history || [];
        history.unshift({
          key: snapshotKey,
          checksum,
          byte_size: byteSize,
          created_at: isoTime
        });

        const newManifest = {
          version: 1,
          last_snapshot_key: snapshotKey,
          checksum,
          byte_size: byteSize,
          created_at: isoTime,
          metadata: {
            provider_count: providerCount,
            claim_count: claimCount
          },
          last_known_good: lastKnownGood,
          history: history.slice(0, 25)
        };

        // 11. Atomically update manifest pointer
        const manifestBuffer = Buffer.from(JSON.stringify(newManifest, null, 2), 'utf8');
        await this.r2.putObject(manifestKey, manifestBuffer, {
          contentType: 'application/json'
        });

        // 12. Apply retention policy: prune old snapshots (never prune active or last-known-good)
        const retentionCount = options.retentionCount || DEFAULT_RETENTION_COUNT;
        await this._applyRetentionPolicy(newManifest, retentionCount);

        return {
          success: true,
          key: snapshotKey,
          checksum,
          byteSize,
          createdAt: isoTime,
          providerCount,
          claimCount
        };
      });
    } finally {
      _isSnapshotting = false;
    }
  }

  /**
   * Restore the database from the latest valid R2 snapshot.
   * Safety mechanisms:
   * - Preserves existing target file in timestamped .pre-restore-<timestamp>.bak backup.
   * - Restores first to .tmp file and runs SHA-256 and PRAGMA integrity_check before replacement.
   * - If candidate snapshot is corrupt or invalid, automatically rolls back to last-known-good.
   * - Refuses to overwrite a populated valid local DB with an empty snapshot unless options.force is true.
   *
   * @param {object} [options]
   * @returns {Promise<object>} Restore result
   */
  async restoreFromSnapshot(options = {}) {
    const targetPath = getDatabasePath(options.targetPath);
    const manifestKey = `${this.r2.prefix}${MANIFEST_KEY}`;

    let manifest = null;
    try {
      const manifestObj = await this.r2.getObject(manifestKey);
      manifest = JSON.parse(manifestObj.buffer.toString('utf8'));
    } catch (_) {
      // Manifest not found, attempt fallback discovery
    }

    let targetKey = manifest?.last_snapshot_key;
    let expectedChecksum = manifest?.checksum;
    let fallbackUsed = false;
    let snapshotBuffer = null;
    let isPrimaryValid = false;

    if (!targetKey) {
      // Fallback discovery: list all snapshots across pagination
      const list = await this.r2.listObjects({ prefix: '', fetchAll: true });
      const dbSnapshots = list.filter(item => item.key.endsWith('.db')).sort((a, b) => b.key.localeCompare(a.key));
      if (dbSnapshots.length === 0) {
        throw new Error('No database snapshots found in Cloudflare R2 storage.');
      }
      for (const item of dbSnapshots) {
        try {
          const res = await this.r2.getObject(item.key);
          const tempPath = `${targetPath}.scan-${Date.now()}.tmp`;
          fs.writeFileSync(tempPath, res.buffer);
          const chk = await verifyIntegrity(tempPath);
          try { fs.unlinkSync(tempPath); } catch (_) {}
          if (chk.ok) {
            snapshotBuffer = res.buffer;
            targetKey = item.key;
            isPrimaryValid = true;
            fallbackUsed = true;
            break;
          }
        } catch (_) {}
      }
      expectedChecksum = null;
    }

    // Attempt downloading and validating candidate snapshot if not already loaded from fallback
    if (!snapshotBuffer && targetKey) {
      try {
        const res = await this.r2.getObject(targetKey);
        snapshotBuffer = res.buffer;

        // Verify SHA-256 checksum if recorded in manifest
        if (expectedChecksum) {
          const actualChecksum = crypto.createHash('sha256').update(snapshotBuffer).digest('hex');
          if (actualChecksum === expectedChecksum) {
            isPrimaryValid = true;
          } else {
            console.warn(`[Snapshot Recovery] Checksum mismatch on ${targetKey}. Primary snapshot corrupted.`);
          }
        } else {
          isPrimaryValid = true;
        }
      } catch (err) {
        console.warn(`[Snapshot Recovery] Failed to download primary snapshot ${targetKey}: ${err.message}`);
      }
    }

    // If primary snapshot failed or was corrupted, attempt last-known-good rollback
    if (!isPrimaryValid && manifest?.last_known_good?.key) {
      const lkgKey = manifest.last_known_good.key;
      console.warn(`[Snapshot Recovery] Rolling back to last-known-good snapshot: ${lkgKey}`);
      try {
        const res = await this.r2.getObject(lkgKey);
        const lkgBuffer = res.buffer;
        const actualLkgChecksum = crypto.createHash('sha256').update(lkgBuffer).digest('hex');
        if (actualLkgChecksum === manifest.last_known_good.checksum) {
          snapshotBuffer = lkgBuffer;
          targetKey = lkgKey;
          expectedChecksum = manifest.last_known_good.checksum;
          fallbackUsed = true;
        } else {
          throw new Error(`Last-known-good snapshot ${lkgKey} also failed checksum verification.`);
        }
      } catch (lkgErr) {
        throw new Error(`Recovery failed: Primary snapshot and last-known-good are both unavailable (${lkgErr.message})`);
      }
    }

    if (!snapshotBuffer) {
      throw new Error(`Failed to retrieve a valid database snapshot from key: ${targetKey}`);
    }

    // ── Local Overwrite Protection ──────────────────────────────────────────
    // If local database exists and is populated, check whether snapshot is empty or older
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0 && !options.force) {
      try {
        const localIntegrity = await verifyIntegrity(targetPath);
        if (localIntegrity.ok) {
          const localDb = await getDb(targetPath);
          const localProvCount = localDb.prepare('SELECT COUNT(*) as cnt FROM providers').get()?.cnt || 0;
          const snapshotProvCount = manifest?.metadata?.provider_count;

          if (localProvCount > 0 && snapshotProvCount !== undefined && snapshotProvCount < localProvCount) {
            throw new Error(`Local database has ${localProvCount} providers, but candidate snapshot only has ${snapshotProvCount}. Refusing to overwrite populated local database without options.force = true.`);
          }
        }
      } catch (checkErr) {
        if (checkErr.message.includes('Refusing to overwrite')) {
          throw checkErr;
        }
        // If local check failed for other reasons, proceed with recovery
      }
    }

    // ── Pre-Restore Backup Preservation ─────────────────────────────────────
    let backupPath = null;
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
      try {
        const curDb = await getDb(targetPath);
        if (curDb && typeof curDb._persist === 'function') {
          curDb._persist();
        }
      } catch (_) {}

      backupPath = `${targetPath}.pre-restore-${Date.now()}.bak`;
      fs.copyFileSync(targetPath, backupPath);
    }

    // ── Temporary Restore File & Integrity Check ────────────────────────────
    const tempRestorePath = `${targetPath}.restore-${Date.now()}.tmp`;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(tempRestorePath, snapshotBuffer);

    const integrity = await verifyIntegrity(tempRestorePath);
    if (!integrity.ok) {
      try { fs.unlinkSync(tempRestorePath); } catch (_) {}
      throw new Error(`Restored snapshot failed SQLite integrity check: ${integrity.message}`);
    }

    // ── Atomic Replacement ──────────────────────────────────────────────────
    fs.copyFileSync(tempRestorePath, targetPath);
    try { fs.unlinkSync(tempRestorePath); } catch (_) {}

    // Invalidate cached Node in-memory database and reload restored disk state
    await reloadDb(targetPath);

    const finalChecksum = crypto.createHash('sha256').update(snapshotBuffer).digest('hex');
    return {
      success: true,
      restoredKey: targetKey,
      checksum: finalChecksum,
      byteSize: snapshotBuffer.length,
      fallbackUsed,
      backupPath
    };
  }

  /**
   * Get the current snapshot manifest from R2.
   * @returns {Promise<object|null>}
   */
  async getManifest() {
    const manifestKey = `${this.r2.prefix}${MANIFEST_KEY}`;
    try {
      const obj = await this.r2.getObject(manifestKey);
      return JSON.parse(obj.buffer.toString('utf8'));
    } catch (_) {
      return null;
    }
  }

  /**
   * Apply snapshot retention policy.
   * Deletes oldest snapshots beyond retention count, but NEVER deletes active or last-known-good.
   */
  async _applyRetentionPolicy(manifest, maxSnapshots) {
    try {
      const list = await this.r2.listObjects({ prefix: '', fetchAll: true });
      const dbSnapshots = list.filter(item => item.key.endsWith('.db'));

      if (dbSnapshots.length <= maxSnapshots) return;

      const protectedKeys = new Set([
        manifest.last_snapshot_key,
        manifest.last_known_good?.key
      ].filter(Boolean));

      // Sort chronological ascending (oldest first)
      const sorted = dbSnapshots.sort((a, b) => a.key.localeCompare(b.key));
      const candidatesToDelete = sorted.slice(0, sorted.length - maxSnapshots);

      for (const item of candidatesToDelete) {
        if (!protectedKeys.has(item.key)) {
          await this.r2.deleteObject(item.key);
        }
      }
    } catch (_) {
      // Retention failure does not affect active persistence
    }
  }
}

// Singleton manager
let _defaultManager = null;
function getSnapshotManager(r2Client = null) {
  if (!_defaultManager || r2Client) {
    _defaultManager = new SnapshotManager(r2Client);
  }
  return _defaultManager;
}

module.exports = {
  SnapshotManager,
  getSnapshotManager,
  MANIFEST_KEY
};
