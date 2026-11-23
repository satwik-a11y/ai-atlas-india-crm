'use strict';
const os   = require('os');
const path = require('path');
const fs   = require('fs');

// ── mock-prefixed so Jest hoisting allows outer-scope reference ───────────────
let mockSyncDb = null;

jest.mock('../src/db/db', () => ({
  getDb:   () => Promise.resolve(mockSyncDb),
  resetDb: () => { mockSyncDb = null; }
}));

beforeAll(async () => {
  const initSqlJs  = require('sql.js');
  const wasmBinary = fs.readFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'));
  const SQL        = await initSqlJs({ wasmBinary });

  const sqlDb  = new SQL.Database();
  const schema = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
  schema.split(/;\s*(?=\S)/).filter(s => s.trim()).forEach(stmt => {
    try { sqlDb.run(stmt.trim() + ';'); } catch (_) {}
  });

  mockSyncDb = {
    prepare(sql) {
      return {
        run(...params) {
          sqlDb.run(sql, params.flat());
          const res   = sqlDb.exec('SELECT last_insert_rowid()');
          const rowid = res[0]?.values[0]?.[0] ?? 0;
          return { lastInsertRowid: rowid, changes: 1 };
        },
        all(...params) {
          const result = sqlDb.exec(sql, params.flat());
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
    },
    transaction(fn) {
      return function(...args) {
        sqlDb.run('BEGIN;');
        try {
          const result = fn(...args);
          sqlDb.run('COMMIT;');
          return result;
        } catch (err) {
          try { sqlDb.run('ROLLBACK;'); } catch (_) {}
          throw err;
        }
      };
    }
  };
});

const { importDraft } = require('../src/import-draft');
const today = new Date().toISOString().slice(0, 10);

function writeTmp(obj) {
  const f = path.join(os.tmpdir(), `draft-${Date.now()}-${Math.random()}.json`);
  fs.writeFileSync(f, JSON.stringify(obj));
  return f;
}

test('import-draft succeeds with fully valid data', async () => {
  const f = writeTmp({
    slug:             'best-crm-msme',
    title:            'Best CRM for Indian MSME?',
    meta_description: 'Comparing top CRM tools for Indian small businesses.',
    body_md:          'Zoho CRM and Salesforce are popular options in India.',
    sources: [{
      url:        'https://www.zoho.com/crm/pricing.html',
      check_date: today,
      claim_text: 'Zoho CRM Standard starts at Rs.800/user/month billed annually'
    }]
  });
  await expect(importDraft(f)).resolves.toBeDefined();
});

test('import-draft rejects a record with missing slug', async () => {
  const f = writeTmp({
    title:            'Some title for a question',
    meta_description: 'Some description of a question',
    body_md:          'Some body content here.',
    sources: [{ url: 'https://example.com', check_date: today, claim_text: 'claim' }]
  });
  await expect(importDraft(f)).rejects.toThrow(/slug is required/);
});

test('import-draft rejects a source missing its url', async () => {
  const f = writeTmp({
    slug:             'test-no-url',
    title:            'Test question without source url?',
    meta_description: 'A test question for the import validation.',
    body_md:          'Some body text for the answer.',
    sources: [{ check_date: today, claim_text: 'claim without a url field' }]
  });
  await expect(importDraft(f)).rejects.toThrow(/source missing url/);
});
