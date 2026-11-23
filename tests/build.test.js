'use strict';
const os   = require('os');
const path = require('path');
const fs   = require('fs');

const mockOutDir = path.join(os.tmpdir(), 'atlas-dist-build-test');
let mockSyncDb   = null;

jest.mock('../src/db/db', () => ({
  getDb:   () => Promise.resolve(mockSyncDb),
  resetDb: () => {}
}));

jest.mock('@ltd/j-toml', () => ({
  parse: () => ({
    site:  { name: 'AI Atlas Test', baseUrl: 'https://test.example.com', description: 'Test' },
    india: { gstNote: 'GST note', spreadsheetNote: 'Spreadsheet note' },
    owner: { disclosure: 'Disclosure', vyohmLabel: 'Vyohm label' },
    db:    { path: '/tmp/test-build.db' },
    build: { outDir: mockOutDir }
  })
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
        run(...params)  { sqlDb.run(sql, params.flat()); return { lastInsertRowid: 0 }; },
        all(...params)  {
          const r = sqlDb.exec(sql, params.flat());
          if (!r.length) return [];
          return r[0].values.map(row => {
            const o = {};
            r[0].columns.forEach((c, i) => { o[c] = row[i]; });
            return o;
          });
        },
        get(...params) { return this.all(...params)[0] ?? undefined; }
      };
    },
    transaction(fn) { return fn; }
  };
});

const { build } = require('../src/build');

test('build creates the dist directory with index.html', async () => {
  const result = await build();
  expect(fs.existsSync(path.join(result.outDir, 'index.html'))).toBe(true);
});

test('build creates about.html', async () => {
  const result = await build();
  expect(fs.existsSync(path.join(result.outDir, 'about.html'))).toBe(true);
});

test('build creates sitemap.xml', async () => {
  const result = await build();
  expect(fs.existsSync(path.join(result.outDir, 'sitemap.xml'))).toBe(true);
});
