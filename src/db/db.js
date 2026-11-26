'use strict';
/**
 * db.js — sql.js async wrapper.
 * getDb() returns a Promise<SyncDb>. Call with await.
 * resetDb() clears the cache (for tests).
 */
const path = require('path');
const fs   = require('fs');
const TOML = require('@ltd/j-toml');

let _instance = null;
let _loadingPromise = null;

class SyncDb {
  constructor(sqlJsDb, filePath) {
    this._db            = sqlJsDb;
    this._filePath      = filePath;
    this._inTransaction = false;
    this._isDetached    = false;
  }

  detach() {
    this._isDetached = true;
    this._filePath   = null;
  }

  _persist() {
    if (this._filePath && !this._inTransaction && !this._isDetached) {
      try {
        const data = this._db.export();
        fs.writeFileSync(this._filePath, Buffer.from(data));
      } catch (err) {
        // If busy or export not possible, log silently
      }
    }
  }

  exec(sql) {
    sql.split(/;\s*(?=\S)/).filter(s => s.trim()).forEach(stmt => {
      try { this._db.run(stmt.trim() + ';'); } catch (_) {}
    });
    this._persist();
    return this;
  }

  prepare(sql) {
    const self = this;
    return {
      run(...params) {
        self._db.run(sql, params.flat());
        self._persist();
        const res     = self._db.exec('SELECT changes() as chg, last_insert_rowid() as rowid');
        const changes = res[0]?.values[0]?.[0] ?? 1;
        const rowid   = res[0]?.values[0]?.[1] ?? 0;
        return { lastInsertRowid: rowid, changes };
      },
      all(...params) {
        const result = self._db.exec(sql, params.flat());
        if (!result.length) return [];
        const { columns, values } = result[0];
        return values.map(row => {
          const obj = {};
          columns.forEach((col, i) => { obj[col] = row[i]; });
          return obj;
        });
      },
      get(...params) { return this.all(...params)[0] ?? undefined; }
    };
  }

  transaction(fn) {
    const self = this;
    return function(...args) {
      self._inTransaction = true;
      self._db.run('BEGIN;');
      try {
        const result = fn(...args);
        self._db.run('COMMIT;');
        self._inTransaction = false;
        self._persist();
        return result;
      } catch (err) {
        try { self._db.run('ROLLBACK;'); } catch (_) {}
        self._inTransaction = false;
        throw err;
      }
    };
  }

  close() { try { this._db.close(); } catch (_) {} }
}

function getDatabasePath(customPath = null) {
  if (customPath) {
    const resolved = path.resolve(customPath);
    process.env.ATLAS_DB_PATH = resolved;
    return resolved;
  }
  if (process.env.ATLAS_DB_PATH) {
    const resolved = path.resolve(process.env.ATLAS_DB_PATH);
    process.env.ATLAS_DB_PATH = resolved;
    return resolved;
  }
  if (process.env.NODE_ENV === 'test' && process.env.USE_TEST_DB === 'true') {
    const testPath = path.resolve(__dirname, '../../data/test_atlas.db');
    process.env.ATLAS_DB_PATH = testPath;
    return testPath;
  }
  try {
    const cfgRaw = fs.readFileSync(path.resolve(__dirname, '../../config.toml'), 'utf8');
    const cfg = TOML.parse(cfgRaw, { bigint: false });
    if (cfg?.db?.path) {
      const resolved = path.resolve(__dirname, '../../', cfg.db.path);
      process.env.ATLAS_DB_PATH = resolved;
      return resolved;
    }
  } catch (_) {}
  const fallback = path.resolve(__dirname, '../../data/atlas.db');
  process.env.ATLAS_DB_PATH = fallback;
  return fallback;
}

async function getDb(dbPath) {
  if (_instance && !_instance._isDetached) return _instance;
  if (_loadingPromise) return await _loadingPromise;

  _loadingPromise = (async () => {
    try {
      const resolved = getDatabasePath(dbPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });

      const initSqlJs  = require('sql.js');
      const wasmPath   = require.resolve('sql.js/dist/sql-wasm.wasm');
      const wasmBinary = fs.readFileSync(wasmPath);
      const SQL        = await initSqlJs({ wasmBinary });

      let sqlJsDb;
      if (fs.existsSync(resolved)) {
        sqlJsDb = new SQL.Database(fs.readFileSync(resolved));
      } else {
        sqlJsDb = new SQL.Database();
      }

      const syncDb = new SyncDb(sqlJsDb, resolved);

      const schema = fs.readFileSync(path.resolve(__dirname, 'schema.sql'), 'utf8');
      syncDb.exec(schema);

      _instance = syncDb;
      return syncDb;
    } finally {
      _loadingPromise = null;
    }
  })();

  return await _loadingPromise;
}

function resetDb() {
  if (_instance) {
    if (_instance._inTransaction) {
      try { _instance._db.run('ROLLBACK;'); } catch (_) {}
      _instance._inTransaction = false;
    }
    _instance.detach();
    _instance = null;
  }
  _loadingPromise = null;
}

async function reloadDb(dbPath) {
  resetDb();
  return await getDb(dbPath);
}

module.exports = { getDb, resetDb, reloadDb, getDatabasePath, SyncDb };
