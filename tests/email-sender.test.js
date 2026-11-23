'use strict';
/**
 * tests/email-sender.test.js
 * Unit tests for Resend Email Delivery in src/review/sender.js:
 * 1. Mock mode when RESEND_API_KEY is missing (clearly marked, not claimed as sent).
 * 2. Successful delivery when Resend API confirms message ID.
 * 3. Failed delivery when Resend API returns an error (never claimed as sent).
 * 4. Email HTML template generation with 48h token and written-consent context.
 */

const fs   = require('fs');
const path = require('path');

let mockSyncDb = null;

jest.mock('../src/db/db', () => ({
  getDb: () => Promise.resolve(mockSyncDb),
  resetDb: () => { mockSyncDb = null; }
}));

const { sendReviewInvitation, buildEmailHtml } = require('../src/review/sender');

beforeAll(async () => {
  const initSqlJs  = require('sql.js');
  const wasmBinary = fs.readFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'));
  const SQL        = await initSqlJs({ wasmBinary });

  const sqlDb = new SQL.Database();
  const schema = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
  schema.split(/;\s*(?=\S)/).filter(s => s.trim()).forEach(stmt => {
    try { sqlDb.run(stmt.trim() + ';'); } catch (_) {}
  });

  // Seed question for testing
  sqlDb.run(`
    INSERT INTO questions (id, slug, title, meta_description, body_md, status)
    VALUES (501, 'email-delivery-test', 'Best Tally CRM Integration in India?', 'Comparing TallyPrime CRM connectors.', 'Content body.', 'draft');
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

describe('Resend Email Delivery Integration', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test('Mock mode: correctly simulates delivery and indicates no real email was sent when credentials missing', async () => {
    delete process.env.RESEND_API_KEY;

    const res = await sendReviewInvitation(501, {
      email: 'expert@crmtest.in',
      handle: '@tally_specialist'
    });

    expect(res.token).toBeDefined();
    expect(res.token.length).toBe(48);
    expect(res.reviewUrl).toContain(res.token);

    // Verify delivery indicates mock mode
    expect(res.delivery.status).toBe('mocked');
    expect(res.delivery.sent).toBe(false);
    expect(res.delivery.note).toContain('no real email sent');

    // Verify token stored in DB with 48h expiry
    const tokenInDb = mockSyncDb.prepare('SELECT * FROM review_tokens WHERE token = ?').get(res.token);
    expect(tokenInDb).toBeDefined();
    expect(tokenInDb.expert_email).toBe('expert@crmtest.in');

    // Verify audit log recorded mock delivery
    const audit = mockSyncDb.prepare("SELECT * FROM audit_log WHERE action = 'review_invitation_mocked' AND entity_id = 501").get();
    expect(audit).toBeDefined();
  });

  test('Successful Resend delivery: confirms delivery and records provider message ID', async () => {
    const mockResendClient = {
      emails: {
        send: jest.fn().mockResolvedValue({
          data: { id: 'resend_msg_test_abc123' },
          error: null
        })
      }
    };

    const res = await sendReviewInvitation(501, {
      email: 'verified_expert@crmindia.test',
      handle: '@senior_crm_evaluator'
    }, {
      client: mockResendClient
    });

    expect(mockResendClient.emails.send).toHaveBeenCalledTimes(1);
    expect(mockResendClient.emails.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'verified_expert@crmindia.test',
        subject: expect.stringContaining('Best Tally CRM Integration in India?'),
        html: expect.stringContaining(res.token)
      })
    );

    // Verify delivery confirmed
    expect(res.delivery.status).toBe('sent');
    expect(res.delivery.sent).toBe(true);
    expect(res.delivery.messageId).toBe('resend_msg_test_abc123');

    // Verify audit log confirms sent with provider ID
    const audit = mockSyncDb.prepare("SELECT * FROM audit_log WHERE action = 'review_invitation_sent' AND entity_id = 501").get();
    expect(audit).toBeDefined();
    expect(audit.diff_json).toContain('resend_msg_test_abc123');
  });

  test('Failed Resend delivery: throws error and does not claim email was sent', async () => {
    const mockFailingClient = {
      emails: {
        send: jest.fn().mockResolvedValue({
          data: null,
          error: { message: 'Invalid API key or domain not verified on Resend.' }
        })
      }
    };

    await expect(
      sendReviewInvitation(501, {
        email: 'expert_fail@crmtest.in',
        handle: '@expert_fail'
      }, {
        client: mockFailingClient
      })
    ).rejects.toThrow(/Resend email delivery failed/);

    // Audit log should record failure
    const audit = mockSyncDb.prepare("SELECT * FROM audit_log WHERE action = 'review_email_delivery_failed' AND entity_id = 501").get();
    expect(audit).toBeDefined();
    expect(audit.diff_json).toContain('domain not verified');
  });

  test('buildEmailHtml includes question title, one-time link, and 48-hour security notice', () => {
    const html = buildEmailHtml(
      'Best CRM for WhatsApp Invoicing?',
      '@expert_user',
      'https://crm.aiatlasindia.com/review?token=token123',
      '2026-11-23T12:00:00Z'
    );

    expect(html).toContain('Best CRM for WhatsApp Invoicing?');
    expect(html).toContain('@expert_user');
    expect(html).toContain('https://crm.aiatlasindia.com/review?token=token123');
    expect(html).toContain('48 hours');
    expect(html).toContain('AI Atlas India');
  });

  test('EXPERT_EMAIL env variable fallback: uses EXPERT_EMAIL when expertInfo.email is omitted', async () => {
    delete process.env.RESEND_API_KEY;
    process.env.EXPERT_EMAIL = 'satqik@gmail.com';
    process.env.EXPERT_HANDLE = '@suresh_crm';

    const res = await sendReviewInvitation(501);

    expect(res.expert.email).toBe('satqik@gmail.com');
    expect(res.expert.handle).toBe('@suresh_crm');
    expect(res.delivery.to).toBe('satqik@gmail.com');
    expect(res.delivery.status).toBe('mocked');
    expect(res.delivery.sent).toBe(false);

    const tokenInDb = mockSyncDb.prepare('SELECT * FROM review_tokens WHERE token = ?').get(res.token);
    expect(tokenInDb.expert_email).toBe('satqik@gmail.com');
  });

  test('Missing email error: throws clear error if neither expertInfo.email nor EXPERT_EMAIL is set', async () => {
    delete process.env.EXPERT_EMAIL;
    await expect(sendReviewInvitation(501, {})).rejects.toThrow(/EXPERT_EMAIL environment variable is required/);
  });
});
