'use strict';
/**
 * tests/collectors.test.js
 * Unit & Integration tests for Level 2 data collectors (Hacker News & YouTube Comments)
 * 100% mocked network calls — zero live requests.
 */

const fs   = require('fs');
const path = require('path');

let mockSyncDb = null;

jest.mock('../src/db/db', () => ({
  getDb: () => Promise.resolve(mockSyncDb),
  resetDb: () => { mockSyncDb = null; }
}));

const { fetchHackerNews, stripHtml } = require('../src/collectors/hackernews');
const { fetchYouTubeComments } = require('../src/collectors/youtube');
const { runAllCollectors, purgeData } = require('../src/collectors/index');

beforeAll(async () => {
  const initSqlJs  = require('sql.js');
  const wasmBinary = fs.readFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'));
  const SQL        = await initSqlJs({ wasmBinary });

  const sqlDb = new SQL.Database();
  const schema = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
  schema.split(/;\s*(?=\S)/).filter(s => s.trim()).forEach(stmt => {
    try { sqlDb.run(stmt.trim() + ';'); } catch (_) {}
  });

  mockSyncDb = {
    prepare(sql) {
      return {
        run(...params) {
          sqlDb.run(sql, params.flat());
          const res = sqlDb.exec('SELECT changes() as chg, last_insert_rowid() as rowid');
          const changes = res[0]?.values[0]?.[0] ?? 1;
          const rowid = res[0]?.values[0]?.[1] ?? 0;
          return { lastInsertRowid: rowid, changes };
        },
        all(...params) {
          const res = sqlDb.exec(sql, params.flat());
          if (!res.length) return [];
          const { columns, values } = res[0];
          return values.map(row => {
            const obj = {};
            columns.forEach((col, i) => { obj[col] = row[i]; });
            return obj;
          });
        },
        get(...params) {
          return this.all(...params)[0] ?? undefined;
        }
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

describe('Level 2: Hacker News Collector', () => {
  test('stripHtml cleans comment tags properly', () => {
    const raw = '<p>Check this out: <a href="https://example.com">CRM Link</a></p>&#x27;quote&#x27;';
    const cleaned = stripHtml(raw);
    expect(cleaned).toContain('CRM Link (https://example.com)');
    expect(cleaned).toContain("'quote'");
    expect(cleaned).not.toContain('<p>');
  });

  test('fetchHackerNews normalizes hits from Algolia API', async () => {
    const mockHits = {
      hits: [
        {
          objectID: 'hn-12345',
          author: 'rahul_tech',
          title: 'Best CRM for WhatsApp in India?',
          story_text: 'Looking for a CRM that natively connects to Tally and WhatsApp API.',
          url: 'https://news.ycombinator.com/item?id=hn-12345',
          created_at: '2026-11-20T10:00:00Z'
        }
      ]
    };

    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => mockHits
    });

    const items = await fetchHackerNews(['CRM India'], { limitPerQuery: 1 });

    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      source: 'hackernews',
      source_id: 'hn-12345',
      author: 'rahul_tech',
      title: 'Best CRM for WhatsApp in India?',
      body_text: 'Looking for a CRM that natively connects to Tally and WhatsApp API.',
      url: 'https://news.ycombinator.com/item?id=hn-12345',
      published_at: '2026-11-20T10:00:00Z'
    });

    global.fetch = originalFetch;
  });
});

describe('Level 2: YouTube Comments Collector', () => {
  test('skips collection gracefully when YOUTUBE_API_KEY is missing', async () => {
    const items = await fetchYouTubeComments(['video-123'], null);
    expect(items).toEqual([]);
  });

  test('normalizes YouTube comment thread when key is provided', async () => {
    const mockYTResponse = {
      items: [
        {
          id: 'yt-comm-999',
          snippet: {
            topLevelComment: {
              id: 'yt-comm-999',
              snippet: {
                authorDisplayName: 'Suresh Kumar',
                textDisplay: 'Does this CRM integrate directly with GST portal or TallyPrime?',
                publishedAt: '2026-11-19T14:30:00Z'
              }
            }
          }
        }
      ]
    };

    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => mockYTResponse
    });

    const items = await fetchYouTubeComments(['test-vid-1'], 'MOCK_API_KEY_NEVER_LOGGED');

    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      source: 'youtube',
      source_id: 'yt-comm-999',
      author: 'Suresh Kumar',
      title: '',
      body_text: 'Does this CRM integrate directly with GST portal or TallyPrime?',
      url: 'https://www.youtube.com/watch?v=test-vid-1&lc=yt-comm-999',
      published_at: '2026-11-19T14:30:00Z'
    });

    global.fetch = originalFetch;
  });
});

describe('Level 2: Orchestrator & Privacy Purge', () => {
  test('runAllCollectors collects, deduplicates and persists', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation((url) => {
      if (url.includes('algolia')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            hits: [
              {
                objectID: 'hn-dup-1',
                author: 'msme_owner',
                title: 'CRM automation query',
                comment_text: 'Is spreadsheet enough for 30 leads?',
                created_at: '2026-11-20T00:00:00Z'
              }
            ]
          })
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ items: [] })
      });
    });

    const summary = await runAllCollectors();
    expect(summary.total_fetched).toBeGreaterThanOrEqual(1);

    const saved = mockSyncDb.prepare('SELECT * FROM collected_items WHERE source_id = ?').get('hn-dup-1');
    expect(saved).toBeDefined();
    expect(saved.author).toBe('msme_owner');
    expect(saved.body_text).toContain('spreadsheet enough');

    global.fetch = originalFetch;
  });

  test('purgeData removes all items by author/source and creates audit log', async () => {
    const res = await purgeData('msme_owner');
    expect(res.purgedCount).toBe(1);

    const check = mockSyncDb.prepare('SELECT * FROM collected_items WHERE author = ?').get('msme_owner');
    expect(check).toBeUndefined();

    const audit = mockSyncDb.prepare("SELECT * FROM audit_log WHERE action = 'purge'").get();
    expect(audit).toBeDefined();
    expect(audit.diff_json).toContain('msme_owner');
  });
});
