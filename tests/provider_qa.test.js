'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { getDb } = require('../src/db/db');
const { handleReviewRequest } = require('../src/review/server');
const { build } = require('../src/build');

function createMockRes() {
  let statusCode = 200;
  let headers = {};
  let body = '';
  return {
    writeHead(code, h) {
      statusCode = code;
      headers = h || {};
    },
    end(data) {
      if (data) body += data;
    },
    get statusCode() { return statusCode; },
    get headers() { return headers; },
    get body() { return body; }
  };
}

function createMockReq(method, urlStr, bodyObj = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = urlStr;
  req.headers = { 'content-type': 'application/x-www-form-urlencoded' };
  process.nextTick(() => {
    if (bodyObj) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(bodyObj)) {
        params.append(k, v);
      }
      req.emit('data', Buffer.from(params.toString()));
    }
    req.emit('end');
  });
  return req;
}

describe('Question-Driven CRM Provider Research & Expert Verification Tests', () => {
  let db;
  let testProviderId;
  let testQ1Id;
  let testQ2Id;
  let testAns1Id;
  let testAns2Id;
  let testToken = 'tok_qa_test_' + Date.now();

  beforeAll(async () => {
    db = await getDb();

    // Clean up prior test data
    db.prepare("DELETE FROM review_tokens WHERE token LIKE 'tok_qa_test_%'").run();
    db.prepare("DELETE FROM provider_answers WHERE provider_id IN (SELECT id FROM providers WHERE slug = 'test-qa-crm')").run();
    db.prepare("DELETE FROM provider_question_associations WHERE provider_id IN (SELECT id FROM providers WHERE slug = 'test-qa-crm')").run();
    db.prepare("DELETE FROM provider_questions WHERE question_text LIKE 'Test Q:%'").run();
    db.prepare("DELETE FROM providers WHERE slug = 'test-qa-crm'").run();

    // Insert test provider
    const pRes = db.prepare(`
      INSERT INTO providers (name, slug, official_website, category, description, pricing_inr_starting, features_json)
      VALUES ('Test QA CRM', 'test-qa-crm', 'https://testqacrm.com', 'AI CRM', 'Test provider for QA verification', 999, '{"whatsapp":"Native","tally":"Cloud Connector"}')
    `).run();
    testProviderId = pRes.lastInsertRowid;

    // Insert test questions
    const q1Res = db.prepare(`
      INSERT INTO provider_questions (question_text, cleaned_question, original_source, source_url, source_platform, relevance_topic)
      VALUES ('Test Q: How does Test QA CRM integrate with WhatsApp?', 'WhatsApp integration', 'youtube', 'https://youtube.com/test1', 'YouTube', 'whatsapp_leads')
    `).run();
    testQ1Id = q1Res.lastInsertRowid;

    const q2Res = db.prepare(`
      INSERT INTO provider_questions (question_text, cleaned_question, original_source, source_url, source_platform, relevance_topic)
      VALUES ('Test Q: Can Test QA CRM sync with Tally ERP 9 automatically?', 'Tally integration', 'hackernews', 'https://news.ycombinator.com/test2', 'Hacker News', 'tally_sync')
    `).run();
    testQ2Id = q2Res.lastInsertRowid;

    // Insert test answers (initially AI_GENERATED and PENDING)
    const a1Res = db.prepare(`
      INSERT INTO provider_answers (provider_id, question_id, answer_text, supporting_sources_json, research_date, generation_status, verification_status)
      VALUES (?, ?, 'Test QA CRM uses official WhatsApp Cloud API with webhook routing.', '[{"url":"https://testqacrm.com/whatsapp","title":"WhatsApp Docs"}]', '2026-11-22', 'AI_GENERATED', 'PENDING')
    `).run(testProviderId, testQ1Id);
    testAns1Id = a1Res.lastInsertRowid;

    const a2Res = db.prepare(`
      INSERT INTO provider_answers (provider_id, question_id, answer_text, supporting_sources_json, research_date, generation_status, verification_status)
      VALUES (?, ?, 'Tally integration is unconfirmed and requires third-party Zapier webhook connector.', '[{"url":"https://testqacrm.com/integrations","title":"Integrations"}]', '2026-11-22', 'AI_GENERATED', 'PENDING')
    `).run(testProviderId, testQ2Id);
    testAns2Id = a2Res.lastInsertRowid;

    // Insert review token
    db.prepare(`
      INSERT INTO review_tokens (token, provider_id, expert_email, expert_handle, expires_at)
      VALUES (?, ?, 'satqik@gmail.com', '@suresh_crm', datetime('now', '+2 days'))
    `).run(testToken, testProviderId);
  });

  afterAll(async () => {
    if (db) {
      db.prepare("DELETE FROM review_tokens WHERE token LIKE 'tok_qa_test_%'").run();
      db.prepare("DELETE FROM provider_answers WHERE provider_id IN (SELECT id FROM providers WHERE slug = 'test-qa-crm')").run();
      db.prepare("DELETE FROM provider_question_associations WHERE provider_id IN (SELECT id FROM providers WHERE slug = 'test-qa-crm')").run();
      db.prepare("DELETE FROM provider_questions WHERE question_text LIKE 'Test Q:%'").run();
      db.prepare("DELETE FROM providers WHERE slug = 'test-qa-crm'").run();
    }
  });

  test('GET /review?token=... renders the Provider Q&A Verification Portal', async () => {
    const req = createMockReq('GET', `/review?token=${testToken}`);
    const res = createMockRes();

    const handled = await handleReviewRequest(req, res);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Independent Expert Verification: Provider Q&amp;A');
    expect(res.body).toContain('Test QA CRM');
    expect(res.body).toContain('How does Test QA CRM integrate with WhatsApp?');
    expect(res.body).toContain('Can Test QA CRM sync with Tally ERP 9 automatically?');
    expect(res.body).toContain('Supporting Official Sources:');
    expect(res.body).toContain('Independent Consent:');
    expect(res.body).toContain('name="consent"');
  });

  test('POST /review/action rejects submission if written consent is not provided', async () => {
    const req = createMockReq('POST', '/review/action', {
      token: testToken,
      action: 'submit',
      // consent missing
      [`answer_status_${testAns1Id}`]: 'approved'
    });
    const res = createMockRes();

    await handleReviewRequest(req, res);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('Written expert consent is required');
  });

  test('POST /review/action approves Ans1, edits Ans2, and records verification', async () => {
    const req = createMockReq('POST', '/review/action', {
      token: testToken,
      action: 'submit',
      consent: 'yes',
      comment: 'Verified against official API docs',
      [`answer_status_${testAns1Id}`]: 'approved',
      [`answer_text_${testAns1Id}`]: 'Test QA CRM uses official WhatsApp Cloud API with webhook routing.',
      [`answer_status_${testAns2Id}`]: 'edited',
      [`answer_text_${testAns2Id}`]: 'Correction: Native Tally sync is not supported out of the box; an external bridge is required.'
    });
    const res = createMockRes();

    const handled = await handleReviewRequest(req, res);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Provider Q&A Verification Submitted!');

    // Check Ans1 in DB: approved, EXPERT_VERIFIED
    const ans1 = db.prepare('SELECT * FROM provider_answers WHERE id = ?').get(testAns1Id);
    expect(ans1.verification_status).toBe('EXPERT_VERIFIED');
    expect(ans1.expert_id).toBe('@suresh_crm');
    expect(ans1.expert_reviewed_at).toBeDefined();

    // Check Ans2 in DB: edited & approved, EXPERT_VERIFIED with expert_correction
    const ans2 = db.prepare('SELECT * FROM provider_answers WHERE id = ?').get(testAns2Id);
    expect(ans2.verification_status).toBe('EXPERT_VERIFIED');
    expect(ans2.answer_text).toBe('Correction: Native Tally sync is not supported out of the box; an external bridge is required.');
    expect(ans2.expert_correction).toContain('Tally integration is unconfirmed');
    expect(ans2.expert_id).toBe('@suresh_crm');

    // Token must be invalidated
    const tokenRec = db.prepare('SELECT used_at FROM review_tokens WHERE token = ?').get(testToken);
    expect(tokenRec.used_at).not.toBeNull();

    // Audit log entry must exist
    const audit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'provider_qa' AND entity_id = ?").get(testProviderId);
    expect(audit).toBeDefined();
    expect(audit.action).toBe('expert_verified_qa');
  });

  test('Public build filters out REJECTED answers and displays verified badges', async () => {
    // Insert a question with a rejected answer
    const q3Res = db.prepare(`
      INSERT INTO provider_questions (question_text, cleaned_question, original_source, source_url, source_platform, relevance_topic)
      VALUES ('Test Q: Question with rejected answer', 'Rejected answer question', 'youtube', 'https://youtube.com/test3', 'YouTube', 'pricing_inr')
    `).run();
    const testQ3Id = q3Res.lastInsertRowid;

    // Insert a third answer marked as REJECTED
    const a3Res = db.prepare(`
      INSERT INTO provider_answers (provider_id, question_id, answer_text, research_date, generation_status, verification_status)
      VALUES (?, ?, 'This is a rejected answer that should never appear on public page.', '2026-11-22', 'AI_GENERATED', 'REJECTED')
    `).run(testProviderId, testQ3Id);
    const rejectedAnsId = a3Res.lastInsertRowid;

    // Run build
    await build();

    const providerHtmlPath = path.resolve(__dirname, '../dist/providers/test-qa-crm.html');
    expect(fs.existsSync(providerHtmlPath)).toBe(true);

    const html = fs.readFileSync(providerHtmlPath, 'utf8');

    // 1. Rejected answer must NEVER appear in public HTML
    expect(html).not.toContain('This is a rejected answer that should never appear on public page.');

    // 2. Verified answer must appear with verified badge
    expect(html).toContain('Verified by expert');
    expect(html).toContain('Test QA CRM uses official WhatsApp Cloud API');
    expect(html).toContain('Correction: Native Tally sync is not supported out of the box');

    // 3. Homepage comparison table remains intact
    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../dist/index.html'), 'utf8');
    expect(indexHtml).toContain('Monthly Price');
    expect(indexHtml).toContain('WhatsApp API');
    expect(indexHtml).toContain('Tally / GST');
    expect(indexHtml).toContain('Freshsales');
    expect(indexHtml).toContain('Zoho CRM');
    expect(indexHtml).toContain('LeadSquared');
    expect(indexHtml).toContain('Salesforce');
  });
});
