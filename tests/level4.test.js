'use strict';
/**
 * tests/level4.test.js
 * Unit & Integration tests for Level 4 / Phase 4:
 * Expert Review, Diff Tracking, Publish Gate, and Continuous Publishing Engine.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

let mockSyncDb = null;

jest.mock('../src/db/db', () => ({
  getDb: () => Promise.resolve(mockSyncDb),
  resetDb: () => { mockSyncDb = null; }
}));

const { runPublishGate, checkImageAltTags, checkQuoteLengths } = require('../src/publish-gate');
const { sendReviewInvitation } = require('../src/review/sender');
const { computeDiff } = require('../src/review/server');
const { getChangelog } = require('../src/engine/changelog');

const today = new Date().toISOString().slice(0, 10);
const staleDate = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

beforeAll(async () => {
  const initSqlJs = require('sql.js');
  const wasmBinary = fs.readFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'));
  const SQL = await initSqlJs({ wasmBinary });

  const sqlDb = new SQL.Database();
  const schema = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
  schema.split(/;\s*(?=\S)/).filter(s => s.trim()).forEach(stmt => {
    try { sqlDb.run(stmt.trim() + ';'); } catch (_) { }
  });

  // Seed question for level 4 testing
  sqlDb.run(`
    INSERT INTO questions (id, slug, title, meta_description, body_md, status)
    VALUES (101, 'zoho-vs-leadsquared', 'Zoho CRM vs LeadSquared for Indian MSME?', 'Compare Zoho CRM and LeadSquared on WhatsApp API and pricing.', 'Full comparison text.', 'draft');

    INSERT INTO answers (id, question_id, body_md, sources, status)
    VALUES (201, 101, 'Zoho costs ₹800/mo while LeadSquared costs ₹1250/mo.', '[{"url":"https://zoho.com","check_date":"${today}","claim_text":"Pricing verified"}]', 'draft');
  `);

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
      return function (...args) {
        sqlDb.run('BEGIN;');
        try {
          const result = fn(...args);
          sqlDb.run('COMMIT;');
          return result;
        } catch (err) {
          try { sqlDb.run('ROLLBACK;'); } catch (_) { }
          throw err;
        }
      };
    }
  };
});

describe('Level 4: Review Sender & One-Time Tokens', () => {
  test('sendReviewInvitation creates valid secure token and pending status', async () => {
    const res = await sendReviewInvitation(101, {
      email: 'expert@crmindia.test',
      handle: '@crm_consultant'
    });

    expect(res.token).toBeDefined();
    expect(res.token.length).toBe(48); // 24 bytes in hex
    expect(res.reviewUrl).toContain(res.token);

    const tokenInDb = mockSyncDb.prepare('SELECT * FROM review_tokens WHERE token = ?').get(res.token);
    expect(tokenInDb).toBeDefined();
    expect(tokenInDb.expert_email).toBe('expert@crmindia.test');
    expect(tokenInDb.used_at).toBeNull();

    const q = mockSyncDb.prepare('SELECT status FROM questions WHERE id = 101').get();
    expect(q.status).toBe('review_pending');
  });

  test('computeDiff accurately detects and summarizes text changes', () => {
    const before = 'Zoho CRM starts at ₹800.';
    const after = 'Zoho CRM starts at ₹800/user/month excluding 18% GST.';
    const diff = computeDiff(before, after);
    expect(diff).toBeDefined();
    expect(diff.before_length).toBe(before.length);
    expect(diff.after_length).toBe(after.length);
    expect(diff.summary).toBeDefined();

    expect(computeDiff(before, before)).toBeNull();
  });
});

describe('Level 4: Publish Gate Strict Rules', () => {
  const baseApprovedQuestion = {
    id: 1,
    title: 'Best CRM for Indian Small Business?',
    meta_description: 'Comparison of top CRM tools in India with WhatsApp and Tally integrations.',
    status: 'approved',
    expert_consent_at: today,
    body_md: 'Comprehensive verified comparison without unlinked long quotes.',
    jsonld: true,
    answers: [
      {
        body_md: 'Zoho and LeadSquared are verified.',
        sources: [{ url: 'https://zoho.com', check_date: today, claim_text: 'Verified' }]
      }
    ]
  };

  test('publish gate passes compliant approved question', () => {
    const res = runPublishGate(baseApprovedQuestion, 5);
    expect(res.ok).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  test('publish gate rejects unapproved / draft status', () => {
    const q = { ...baseApprovedQuestion, status: 'draft' };
    const res = runPublishGate(q, 5);
    expect(res.ok).toBe(false);
    expect(res.errors.some(e => e.includes('status must be "approved"'))).toBe(true);
  });

  test('publish gate rejects missing expert consent', () => {
    const q = { ...baseApprovedQuestion, expert_consent_at: null };
    const res = runPublishGate(q, 5);
    expect(res.ok).toBe(false);
    expect(res.errors.some(e => e.includes('expert written consent') || e.includes('expert_consent_at'))).toBe(true);
  });

  test('publish gate hard-blocks when 20-answer cap is reached', () => {
    // Current published is already 20
    const res = runPublishGate(baseApprovedQuestion, 20);
    expect(res.ok).toBe(false);
    expect(res.errors.some(e => e.includes('hard cap of 20') || e.includes('max 20'))).toBe(true);
  });

  test('publish gate rejects stale sources (>30 days)', () => {
    const q = {
      ...baseApprovedQuestion,
      answers: [
        {
          body_md: 'Pricing details.',
          sources: [{ url: 'https://old-crm.com', check_date: staleDate, claim_text: 'old' }]
        }
      ]
    };
    const res = runPublishGate(q, 5);
    expect(res.ok).toBe(false);
    expect(res.errors.some(e => e.includes('exceeds 30 days max') || e.includes('days old'))).toBe(true);
  });

  test('checkImageAltTags catches images with missing alt attributes', () => {
    const htmlNoAlt = '<p>Check diagram: <img src="chart.png"></p>';
    expect(checkImageAltTags(htmlNoAlt).length).toBe(1);

    const htmlWithAlt = '<p>Check diagram: <img src="chart.png" alt="CRM Comparison Flowchart"></p>';
    expect(checkImageAltTags(htmlWithAlt).length).toBe(0);

    const mdNoAlt = 'Here is the image: ![](https://example.com/crm.png)';
    expect(checkImageAltTags(mdNoAlt).length).toBe(1);

    const mdWithAlt = 'Here is the image: ![CRM Dashboard Screenshot](https://example.com/crm.png)';
    expect(checkImageAltTags(mdWithAlt).length).toBe(0);
  });

  test('checkQuoteLengths blocks unlinked blockquotes over 300 characters', () => {
    const longQuoteWithoutLink = '> ' + 'A'.repeat(350);
    expect(checkQuoteLengths(longQuoteWithoutLink).length).toBe(1);

    const longQuoteWithLink = '> ' + 'A'.repeat(350) + ' [Source](https://example.com)';
    expect(checkQuoteLengths(longQuoteWithLink).length).toBe(0);
  });
});

describe('Level 4: Changelog & Audit Trail', () => {
  test('getChangelog retrieves recorded audit entries', async () => {
    const logs = await getChangelog(101);
    expect(Array.isArray(logs)).toBe(true);
    expect(logs.length).toBeGreaterThanOrEqual(1);
    expect(['review_invitation_sent', 'review_invitation_mocked']).toContain(logs[0].action);
  });
});
