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

class SyncDb {
  constructor(sqlJsDb, filePath) {
    this._db            = sqlJsDb;
    this._filePath      = filePath;
    this._inTransaction = false;
  }

  _persist() {
    if (this._filePath && !this._inTransaction) {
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

async function getDb(dbPath) {
  if (_instance) return _instance;

  const cfgRaw   = fs.readFileSync(path.resolve(__dirname, '../../config.toml'), 'utf8');
  const cfg      = TOML.parse(cfgRaw, { bigint: false });
  const resolved = dbPath || path.resolve(__dirname, '../../', cfg.db.path);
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
}

function resetDb() { _instance = null; }

module.exports = { getDb, resetDb };
