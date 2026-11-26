'use strict';

/**
 * src/db/coordinator.js
 * SQLite Write Coordinator & Consistency Manager.
 *
 * Coordinates write operations between Node.js (sql.js WASM) and Python (sqlite3)
 * to ensure that:
 * 1. Node and Python writes never overlap.
 * 2. Node flushes its in-memory buffer before Python executes.
 * 3. WAL checkpoints (PRAGMA wal_checkpoint(TRUNCATE)) ensure disk files are consolidated.
 * 4. Node reloads fresh disk state after Python completes.
 * 5. Structural integrity (PRAGMA integrity_check) is verified before snapshotting.
 * 6. Snapshots are never taken mid-transaction or during a write operation.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getDb, reloadDb, getDatabasePath } = require('./db');

let _writeQueue = Promise.resolve();
let _isWriting = false;
let _lastWriteTime = null;
let _lastIntegrityCheck = null;

/**
 * Locate Python executable dynamically.
 */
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

/**
 * Execute an exclusive write action through the coordinator queue.
 * @param {Function} actionFn - Async or sync function performing the write.
 * @returns {Promise<any>}
 */
function withWriteLock(actionFn) {
  const next = _writeQueue.then(async () => {
    _isWriting = true;
    try {
      return await actionFn();
    } finally {
      _isWriting = false;
      _lastWriteTime = new Date().toISOString();
    }
  });

  _writeQueue = next.catch(() => {});
  return next;
}

/**
 * Check if a write operation is currently in progress.
 * @returns {boolean}
 */
function isWriteInProgress() {
  return _isWriting;
}

/**
 * Run PRAGMA wal_checkpoint(TRUNCATE) on the database file if a WAL file exists.
 * Folds pending WAL journal transactions into the main database file.
 * @param {string} [targetPath]
 * @returns {{ ok: boolean, message: string }}
 */
function checkpointWal(targetPath = null) {
  const resolved = getDatabasePath(targetPath);
  if (!fs.existsSync(resolved)) {
    return { ok: true, message: 'Database file not found, skipping checkpoint' };
  }

  const walPath = `${resolved}-wal`;
  if (!fs.existsSync(walPath)) {
    return { ok: true, message: 'No WAL journal present' };
  }

  try {
    const pyScript = 'import sqlite3, sys; conn = sqlite3.connect(sys.argv[1]); conn.execute("PRAGMA wal_checkpoint(TRUNCATE);"); conn.close(); print("CHECKPOINT_OK")';
    const pyExec = getPythonExec();
    const proc = spawnSync(pyExec, ['-c', pyScript, resolved], { encoding: 'utf8', timeout: 8000 });
    if (proc.status === 0 && (proc.stdout || '').includes('CHECKPOINT_OK')) {
      return { ok: true, message: 'WAL checkpoint truncated successfully' };
    }
    return { ok: false, message: `WAL checkpoint returned non-zero status: ${proc.stderr || proc.stdout}` };
  } catch (err) {
    return { ok: false, message: `WAL checkpoint failed: ${err.message}` };
  }
}

/**
 * Verify SQLite structural integrity using PRAGMA integrity_check.
 * Automatically runs WAL checkpoint before checking if a WAL file exists.
 * @param {string} [targetPath]
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
async function verifyIntegrity(targetPath = null) {
  const resolved = getDatabasePath(targetPath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, message: `Database file not found at ${resolved}` };
  }

  // If a WAL file exists, fold changes into main file first
  if (fs.existsSync(`${resolved}-wal`)) {
    checkpointWal(resolved);
  }

  try {
    const initSqlJs = require('sql.js');
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
    const wasmBinary = fs.readFileSync(wasmPath);
    const SQL = await initSqlJs({ wasmBinary });

    const fileBuffer = fs.readFileSync(resolved);
    const tempDb = new SQL.Database(fileBuffer);
    const res = tempDb.exec('PRAGMA integrity_check;');
    tempDb.close();

    const output = res[0]?.values[0]?.[0];
    if (output === 'ok') {
      _lastIntegrityCheck = new Date().toISOString();
      return { ok: true, message: 'ok' };
    } else {
      return { ok: false, message: output || 'Integrity check failed' };
    }
  } catch (err) {
    return { ok: false, message: `Integrity check error: ${err.message}` };
  }
}

/**
 * Execute a Python research/discovery subprocess with strict write coordination:
 * 1. Flushes pending Node in-memory database to disk.
 * 2. Runs the subprocess with standardized ATLAS_DB_PATH.
 * 3. Checkpoints WAL if created by Python.
 * 4. Checks process exit code.
 * 5. Runs SQLite integrity check.
 * 6. Reloads fresh database into Node.js WASM heap.
 *
 * @param {string} pyExec - Python executable path.
 * @param {string[]} pyArgs - Script arguments.
 * @param {object} [options] - spawnSync options.
 * @returns {object} spawnSync result
 */
async function runCoordinatedSubprocess(pyExec, pyArgs, options = {}) {
  return await withWriteLock(async () => {
    const dbPath = getDatabasePath();

    // 1. Flush any pending Node in-memory changes before Python touches the file
    const db = await getDb(dbPath);
    if (db && typeof db._persist === 'function') {
      db._persist();
    }

    // 2. Prepare environment with standardized absolute path
    const env = {
      ...process.env,
      ATLAS_DB_PATH: dbPath,
      ...(options.env || {})
    };

    // 3. Execute subprocess synchronously
    const proc = spawnSync(pyExec, pyArgs, {
      stdio: options.stdio || 'inherit',
      env,
      ...options
    });

    if (proc.error) {
      throw new Error(`Subprocess invocation error (${pyArgs[0]}): ${proc.error.message}`);
    }

    // 4. Ensure any WAL journal created by Python is folded into main database
    checkpointWal(dbPath);

    if (proc.status !== 0) {
      // Still reload to ensure memory is not out of sync with partial disk writes
      await reloadDb(dbPath);
      return proc;
    }

    // 5. Verify integrity of the database modified by Python
    const integrity = await verifyIntegrity(dbPath);
    if (!integrity.ok) {
      throw new Error(`Post-subprocess database corruption detected: ${integrity.message}`);
    }

    // 6. Invalidate cached Node WASM memory and reload updated database
    await reloadDb(dbPath);

    return proc;
  });
}

function getCoordinatorStatus() {
  return {
    isWriting: _isWriting,
    lastWriteTime: _lastWriteTime,
    lastIntegrityCheck: _lastIntegrityCheck,
    dbPath: getDatabasePath()
  };
}

module.exports = {
  withWriteLock,
  isWriteInProgress,
  checkpointWal,
  verifyIntegrity,
  runCoordinatedSubprocess,
  getCoordinatorStatus
};
