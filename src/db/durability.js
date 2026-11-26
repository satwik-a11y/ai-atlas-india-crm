'use strict';

/**
 * src/db/durability.js
 * Application Write Durability & State Persistence Guard.
 *
 * Ensures that critical administrative actions (claim approvals, research reports,
 * provider publishing, discovery qualification) do not falsely report durability
 * if the persistence snapshot has not been confirmed to R2 storage.
 */

const { getSnapshotManager } = require('./snapshot');
const { getDb } = require('./db');

let _hasUnsyncedWrites = false;
let _lastSyncTime = null;
let _lastSyncError = null;

/**
 * Confirm durability of a write operation.
 * If R2 persistence is configured, creates and verifies an immediate snapshot.
 * If R2 is not configured (local development), confirms local persistence only.
 *
 * @param {object} [options]
 * @returns {Promise<{ mode: 'r2'|'local', durable: boolean, snapshotKey?: string, error?: string }>}
 */
async function confirmDurability(options = {}) {
  const manager = options.snapshotManager || getSnapshotManager();

  if (!manager.isConfigured()) {
    // Local development mode: writes are durable on local filesystem
    return {
      mode: 'local',
      durable: true,
      message: 'Persisted to local SQLite database.'
    };
  }

  try {
    const res = await manager.createSnapshot(options);
    _hasUnsyncedWrites = false;
    _lastSyncTime = res.createdAt;
    _lastSyncError = null;

    return {
      mode: 'r2',
      durable: true,
      snapshotKey: res.key,
      checksum: res.checksum,
      createdAt: res.createdAt
    };
  } catch (err) {
    _hasUnsyncedWrites = true;
    _lastSyncError = err.message;

    // Log the failure to audit_log for security & accountability
    try {
      const db = await getDb();
      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('database', 0, 'persistence_sync_failed', ?, 'system')
      `).run(JSON.stringify({ error: err.message, timestamp: new Date().toISOString() }));
    } catch (_) {}

    return {
      mode: 'r2',
      durable: false,
      error: `Remote persistence sync failed: ${err.message}`
    };
  }
}

/**
 * Retrieve current durability health and sync status.
 * @returns {object}
 */
function getDurabilityStatus() {
  const manager = getSnapshotManager();
  return {
    mode: manager.isConfigured() ? 'r2' : 'local',
    isConfigured: manager.isConfigured(),
    hasUnsyncedWrites: _hasUnsyncedWrites,
    lastSyncTime: _lastSyncTime,
    lastSyncError: _lastSyncError
  };
}

module.exports = {
  confirmDurability,
  getDurabilityStatus
};
