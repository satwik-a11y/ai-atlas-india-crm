'use strict';
/**
 * schema.test.js — verifies the SQLite schema via sql.js (pure WASM).
 * Uses beforeAll with async init since sql.js is async.
 */
const path = require('path');
const fs   = require('fs');

let SQL = null;

beforeAll(async () => {
  const initSqlJs  = require('sql.js');
  const wasmPath   = require.resolve('sql.js/dist/sql-wasm.wasm');
  const wasmBinary = fs.readFileSync(wasmPath);
  SQL = await initSqlJs({ wasmBinary });
});

function makeTmpDb() {
  const db     = new SQL.Database();
  const schema = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
  schema.split(/;\s*(?=\S)/).filter(s => s.trim()).forEach(stmt => {
    try { db.run(stmt.trim() + ';'); } catch (_) {}
  });
  return db;
}

function getTables(db) {
  const res = db.exec("SELECT name FROM sqlite_master WHERE type='table'");
  if (!res.length) return [];
  return res[0].values.map(r => r[0]);
}

function getColumns(db, tableName) {
  const res = db.exec(`PRAGMA table_info(${tableName})`);
  if (!res.length) return [];
  const nameIdx = res[0].columns.indexOf('name');
  return res[0].values.map(r => r[nameIdx]);
}

test('schema creates all required tables', () => {
  const db     = makeTmpDb();
  const tables = getTables(db);
  expect(tables).toContain('providers');
  expect(tables).toContain('questions');
  expect(tables).toContain('answers');
  expect(tables).toContain('sources');
  expect(tables).toContain('social_posts');
  expect(tables).toContain('audit_log');
  expect(tables).toContain('collected_items');
  db.close();
});

test('providers table has all India-specific columns', () => {
  const db   = makeTmpDb();
  const cols = getColumns(db, 'providers');
  expect(cols).toContain('india_pricing_inr');
  expect(cols).toContain('gst_inclusive');
  expect(cols).toContain('whatsapp_api');
  expect(cols).toContain('tally_integration');
  expect(cols).toContain('indian_lang_support');
  expect(cols).toContain('vyohm_owned');
  expect(cols).toContain('real_ai_features');
  db.close();
});
