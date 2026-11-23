'use strict';
/**
 * tests/engine.test.js
 * Unit & Integration tests for Level 3:
 * Content Engine, Fact-Checking, Claim Verification, and Indian Buying Context.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

let mockSyncDb = null;

jest.mock('../src/db/db', () => ({
  getDb: () => Promise.resolve(mockSyncDb),
  resetDb: () => { mockSyncDb = null; }
}));

const { verifyClaim, validateDraft, VYOHM_DISCLOSURE_LABEL } = require('../src/engine/fact-checker');
const { synthesizeDraftFromCandidate, formatTitle, formatMetaDescription } = require('../src/engine/synthesizer');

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

  // Seed providers for testing
  sqlDb.run(`
    INSERT INTO providers (slug, name, tier, india_pricing_inr, gst_inclusive, whatsapp_api, tally_integration, indian_lang_support, real_ai_features, vyohm_owned, source_url, source_checked_at)
    VALUES
      ('zoho-crm', 'Zoho CRM', 'starter', 800, 0, 1, 1, 1, 1, 0, 'https://zoho.com', '${today}'),
      ('wotbot-ai', 'Wotbot.ai', 'starter', 999, 0, 1, 1, 1, 1, 1, 'https://wotbot.ai', '${today}'),
      ('stale-crm', 'Stale CRM', 'starter', 500, 0, 1, 0, 0, 0, 0, 'https://stale.com', '${staleDate}');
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

describe('Level 3: Fact-Checker & Claim Verification', () => {
  test('verifyClaim approves verified, fresh provider claim', () => {
    const res = verifyClaim({ providerSlug: 'zoho-crm', checkDate: today }, mockSyncDb);
    expect(res.verified).toBe(true);
    expect(res.action).toBe('approved');
    expect(res.record.india_pricing_inr).toBe(800);
  });

  test('verifyClaim rejects stale claims (> 30 days) and marks ask_expert', () => {
    const res = verifyClaim({ providerSlug: 'stale-crm', checkDate: staleDate }, mockSyncDb);
    expect(res.verified).toBe(false);
    expect(res.action).toBe('ask_expert');
    expect(res.reason).toContain('exceeds 30 days');
  });

  test('verifyClaim rejects unrecorded provider and flags ask_expert', () => {
    const res = verifyClaim({ providerSlug: 'unknown-mystery-crm', checkDate: today }, mockSyncDb);
    expect(res.verified).toBe(false);
    expect(res.action).toBe('ask_expert');
  });

  test('validateDraft rejects USD ($) pricing in Indian CRM context', () => {
    const draft = {
      slug: 'crm-usd-pricing',
      title: 'Should I buy CRM in USD?',
      meta_description: 'Comparison of CRM pricing in USD vs Rupees for Indian MSMEs.',
      body_md: 'This tool costs $25 per month for user.',
      sources: [{ url: 'https://example.com', check_date: today, claim_text: 'claim' }]
    };
    const res = validateDraft(draft);
    expect(res.ok).toBe(false);
    expect(res.errors.some(e => e.includes('USD ($) pricing'))).toBe(true);
  });

  test('validateDraft enforces Vyohm disclosure label when wotbot/shotbot are mentioned', () => {
    const unlabelledDraft = {
      slug: 'wotbot-ai-review',
      title: 'Is Wotbot AI any good?',
      meta_description: 'Full review of Wotbot AI CRM with WhatsApp automation.',
      body_md: 'Wotbot is an AI sales CRM built for WhatsApp in India.',
      sources: [{ url: 'https://wotbot.ai', check_date: today, claim_text: 'claim' }]
    };
    const res1 = validateDraft(unlabelledDraft);
    expect(res1.ok).toBe(false);
    expect(res1.errors.some(e => e.includes(VYOHM_DISCLOSURE_LABEL))).toBe(true);

    // Now test with the label added
    const labelledDraft = {
      ...unlabelledDraft,
      body_md: `Wotbot is an AI sales CRM. Note: ${VYOHM_DISCLOSURE_LABEL}.`
    };
    const res2 = validateDraft(labelledDraft);
    expect(res2.errors.some(e => e.includes(VYOHM_DISCLOSURE_LABEL))).toBe(false);
  });
});

describe('Level 3: Synthesizer & Draft Engine', () => {
  test('formatTitle normalizes length to 10–60 chars', () => {
    const title1 = formatTitle('Short', '');
    expect(title1.length).toBeGreaterThanOrEqual(10);
    expect(title1.length).toBeLessThanOrEqual(60);

    const title2 = formatTitle('A very long title that exceeds the maximum allowed character limit for SEO and page headers in the system', '');
    expect(title2.length).toBeLessThanOrEqual(60);
    expect(title2.endsWith('?')).toBe(true);
  });

  test('formatMetaDescription fits 50–160 chars', () => {
    const desc = formatMetaDescription('Best CRM for WhatsApp in India?');
    expect(desc.length).toBeGreaterThanOrEqual(50);
    expect(desc.length).toBeLessThanOrEqual(160);
  });

  test('synthesizeDraftFromCandidate generates valid draft adhering to Indian MSME rules', () => {
    const candidate = {
      source: 'hackernews',
      source_id: 'item-8899',
      title: 'Best CRM for Indian small business',
      body_text: 'We are looking for WhatsApp and Tally integration with low cost.',
      url: 'https://news.ycombinator.com/item?id=8899'
    };

    const draft = synthesizeDraftFromCandidate(candidate, mockSyncDb);

    expect(draft.slug).toBeDefined();
    expect(draft.title.length).toBeGreaterThanOrEqual(10);
    expect(draft.title.length).toBeLessThanOrEqual(60);
    expect(draft.meta_description.length).toBeGreaterThanOrEqual(50);
    expect(draft.meta_description.length).toBeLessThanOrEqual(160);

    // Verify Indian MSME context inclusions
    expect(draft.body_md).toContain('spreadsheet');
    expect(draft.body_md).toContain('₹');
    expect(draft.body_md).toContain('WhatsApp');
    expect(draft.body_md).toContain('Tally');

    // If Vyohm product included, must have label
    if (draft.body_md.includes('Wotbot.ai')) {
      expect(draft.body_md).toContain(VYOHM_DISCLOSURE_LABEL);
    }

    // Pass through full draft validation
    const validation = validateDraft(draft, mockSyncDb);
    expect(validation.ok).toBe(true);
    expect(validation.errors).toHaveLength(0);
  });
});
