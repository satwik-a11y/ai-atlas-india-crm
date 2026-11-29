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
      INSERT INTO providers (name, slug, official_website, category, description, pricing_inr_starting, features_json, status)
      VALUES ('Test QA CRM', 'test-qa-crm', 'https://testqacrm.com', 'AI CRM', 'Test provider for QA verification', 999, '{"whatsapp":"Native","tally":"Cloud Connector"}', 'published')
    `).run();
    testProviderId = pRes.lastInsertRowid;

    // Insert test questions
    const q1Res = db.prepare(`
      INSERT INTO provider_questions (question_text, cleaned_question, original_source, source_url, source_platform, source_authenticity, relevance_topic)
      VALUES ('Test Q: How does Test QA CRM integrate with WhatsApp?', 'WhatsApp integration', 'youtube', 'https://youtube.com/test1', 'YouTube', 'VERIFIED', 'whatsapp_leads')
    `).run();
    testQ1Id = q1Res.lastInsertRowid;

    const q2Res = db.prepare(`
      INSERT INTO provider_questions (question_text, cleaned_question, original_source, source_url, source_platform, source_authenticity, relevance_topic)
      VALUES ('Test Q: Can Test QA CRM sync with Tally ERP 9 automatically?', 'Tally integration', 'hackernews', 'https://news.ycombinator.com/test2', 'Hacker News', 'INVALID', 'tally_sync')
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

    // 3. Homepage comparison table remains intact with published providers
    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../dist/index.html'), 'utf8');
    expect(indexHtml).toContain('Monthly Price');
    expect(indexHtml).toContain('WhatsApp API');
    expect(indexHtml).toContain('Tally / GST');
    expect(indexHtml).toContain('TeleCRM');
    expect(indexHtml).toContain('Kylas');

    // 4. Source links, platform names, and editorial disclaimer are present
    expect(html).toContain('Editorial Disclaimer:');
    expect(html).toContain('Questions are discovered from public internet discussions');
    expect(html).toContain('https://youtube.com/test1');

    // 5. Invalid source URLs must NEVER appear as clickable links in public HTML
    expect(html).not.toContain('https://news.ycombinator.com/test2');
    expect(html).toContain('AI-curated FAQ &mdash; community source not verified');
  });

  test('Source-authenticity remediation: invalid sources are never rendered as authentic links', async () => {
    await build();
    const providerHtmlPath = path.resolve(__dirname, '../dist/providers/test-qa-crm.html');
    const html = fs.readFileSync(providerHtmlPath, 'utf8');

    // Verified question Q1 has clickable link
    expect(html).toContain('href="https://youtube.com/test1"');
    expect(html).toContain('Discovered community discussion:');

    // Invalid question Q2 must NOT have clickable link
    expect(html).not.toContain('href="https://news.ycombinator.com/test2"');
    expect(html).toContain('AI-curated FAQ &mdash; community source not verified');
  });

  test('Production published providers with invalid sources render AI-curated FAQ disclaimer', () => {
    // Check CoreCRM generated HTML: invalid sources Q1-Q7 must not render synthetic links
    const coreCrmHtmlPath = path.resolve(__dirname, '../dist/providers/corecrm.html');
    if (fs.existsSync(coreCrmHtmlPath)) {
      const coreHtml = fs.readFileSync(coreCrmHtmlPath, 'utf8');
      expect(coreHtml).not.toContain('youtube.com/watch?v=crm-whatsapp-india');
      expect(coreHtml).not.toContain('news.ycombinator.com/item?id=38192011');
      expect(coreHtml).not.toContain('webapps.stackexchange.com/questions/crm-inr-pricing');
      expect(coreHtml).not.toContain('bsky.app/profile/vyohm.bsky.social/post/crm-mobile-apps');
      expect(coreHtml).toContain('AI-curated FAQ &mdash; community source not verified');
    }
  });

  test('Graceful placeholder rendered for provider with zero community questions', async () => {
    // Insert provider with 0 questions
    db.prepare("DELETE FROM providers WHERE slug = 'test-zero-qa-crm'").run();
    db.prepare(`
      INSERT INTO providers (name, slug, official_website, category, description, pricing_inr_starting, features_json, status)
      VALUES ('Zero QA CRM', 'test-zero-qa-crm', 'https://zeroqacrm.com', 'CRM', 'Zero QA provider test', 500, '{}', 'published')
    `).run();

    await build();

    const providerHtmlPath = path.resolve(__dirname, '../dist/providers/test-zero-qa-crm.html');
    expect(fs.existsSync(providerHtmlPath)).toBe(true);

    const html = fs.readFileSync(providerHtmlPath, 'utf8');
    expect(html).toContain('No community questions have been researched yet for Zero QA CRM');
    expect(html).toContain('faq-empty-state');

    // Cleanup
    db.prepare("DELETE FROM providers WHERE slug = 'test-zero-qa-crm'").run();
  });

  describe('Claim-Driven Evidence Integrity Verification', () => {
    const { spawnSync } = require('child_process');
    const pyExec = [
      'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Python', 'pythoncore-3.14-64', 'python.exe') : null,
      process.env.PYTHON_PATH,
      'python3',
      'python'
    ].filter(Boolean).find(c => {
      try { return fs.existsSync(c); } catch (_) { return false; }
    }) || 'python';

    test('1. Unrelated approved claim (pricing mentioning WhatsApp) does not verify whatsapp_api', () => {
      const code = `
import sys, json
from engine.provider_qa import ProviderQAEngine
engine = ProviderQAEngine(db_path=':memory:')
provider = {'name': 'TestCRM', 'slug': 'testcrm', 'official_website': 'https://testcrm.com', 'source_url': None, 'india_pricing_inr': 500, 'vyohm_owned': 0}
unrelated_claims = [{
    'claim_category': 'pricing',
    'claim_text': 'Base plan is ₹500/month; optional WhatsApp add-on incurs extra monthly fee',
    'evidence_text': 'Verified pricing tier.',
    'source_url': 'https://testcrm.com/pricing'
}]
ans = engine._generate_grounded_answer(provider, 'Can I capture WhatsApp leads?', 'whatsapp_leads', '2026-11-29', unrelated_claims)
print(json.dumps({'is_verified': ans['claims'][0]['is_verified'], 'text': ans['answer_text']}))
`;
      const res = spawnSync(pyExec, ['-c', code], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      const output = JSON.parse(res.stdout.trim());
      expect(output.is_verified).toBe(false);
      expect(output.text).toContain('currently unverified in official documentation');
    });

    test('2. Unverified mobile apps produce is_verified=false and unverified answer', () => {
      const code = `
import sys, json
from engine.provider_qa import ProviderQAEngine
engine = ProviderQAEngine(db_path=':memory:')
provider = {'name': 'TestCRM', 'slug': 'testcrm', 'official_website': 'https://testcrm.com', 'source_url': None, 'india_pricing_inr': 500, 'vyohm_owned': 0}
ans = engine._generate_grounded_answer(provider, 'Does this CRM provide mobile apps?', 'mobile_apps', '2026-11-29', [])
print(json.dumps({'is_verified': ans['claims'][0]['is_verified'], 'text': ans['answer_text']}))
`;
      const res = spawnSync(pyExec, ['-c', code], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      const output = JSON.parse(res.stdout.trim());
      expect(output.is_verified).toBe(false);
      expect(output.text).toContain('Native mobile app availability for TestCRM (Android and iOS) is currently unverified in official documentation');
    });

    test('3. Unsupported limitations produce is_verified=false, evaluation guidance, and do not cite pricing URL', () => {
      const code = `
import sys, json
from engine.provider_qa import ProviderQAEngine
engine = ProviderQAEngine(db_path=':memory:')
provider = {'name': 'TestCRM', 'slug': 'testcrm', 'official_website': 'https://testcrm.com', 'source_url': None, 'india_pricing_inr': 500, 'vyohm_owned': 0}
ans = engine._generate_grounded_answer(provider, 'What are the main limitations?', 'limitations', '2026-11-29', [])
print(json.dumps({
    'is_verified': ans['claims'][0]['is_verified'],
    'source_url': ans['claims'][0]['source_url'],
    'sources': ans['sources'],
    'text': ans['answer_text']
}))
`;
      const res = spawnSync(pyExec, ['-c', code], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      const output = JSON.parse(res.stdout.trim());
      expect(output.is_verified).toBe(false);
      expect(output.source_url).toBeNull();
      expect(output.sources.some(s => s.url && s.url.includes('/pricing'))).toBe(false);
      expect(output.text).toContain('Practical evaluation considerations');
      expect(output.text).toContain('Advisory note');
    });

    test('4. Correct approved claims generate supported answers with is_verified=true', () => {
      const code = `
import sys, json
from engine.provider_qa import ProviderQAEngine
engine = ProviderQAEngine(db_path=':memory:')
provider = {'name': 'TestCRM', 'slug': 'testcrm', 'official_website': 'https://testcrm.com', 'source_url': None, 'india_pricing_inr': 500, 'vyohm_owned': 0}
supported_claims = [{
    'claim_category': 'whatsapp_api',
    'claim_text': 'TestCRM supports native WhatsApp Business API integration via Meta Cloud API',
    'evidence_text': 'Verified Meta Cloud API integration in vendor documentation.',
    'source_url': 'https://testcrm.com/whatsapp'
}]
ans = engine._generate_grounded_answer(provider, 'Can I capture WhatsApp leads?', 'whatsapp_leads', '2026-11-29', supported_claims)
print(json.dumps({'is_verified': ans['claims'][0]['is_verified'], 'text': ans['answer_text']}))
`;
      const res = spawnSync(pyExec, ['-c', code], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      const output = JSON.parse(res.stdout.trim());
      expect(output.is_verified).toBe(true);
      expect(output.text).toContain('Yes, TestCRM supports official WhatsApp Business API integration');
    });

    test('5. Missing claims produce an explicitly unverified answer with is_verified=false', () => {
      const code = `
import sys, json
from engine.provider_qa import ProviderQAEngine
engine = ProviderQAEngine(db_path=':memory:')
provider = {'name': 'TestCRM', 'slug': 'testcrm', 'official_website': 'https://testcrm.com', 'source_url': None, 'india_pricing_inr': 500, 'vyohm_owned': 0}
ans = engine._generate_grounded_answer(provider, 'How does AI lead scoring work?', 'ai_features', '2026-11-29', [])
print(json.dumps({'is_verified': ans['claims'][0]['is_verified'], 'text': ans['answer_text']}))
`;
      const res = spawnSync(pyExec, ['-c', code], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      const output = JSON.parse(res.stdout.trim());
      expect(output.is_verified).toBe(false);
      expect(output.text).toContain('AI capabilities for TestCRM are currently unverified in official documentation');
    });
  });

  describe('Review Token Expiry & Security Enforcement in POST /review/action', () => {
    let expProvId;
    let expQId;
    let expAnsId;
    let expCompId;
    let expLegacyQId;
    let unrelatedAnsId;

    beforeAll(async () => {
      // Clean up previous test artifacts
      db.prepare("DELETE FROM review_tokens WHERE token LIKE 'exp_tok_%'").run();
      db.prepare("DELETE FROM provider_answers WHERE provider_id IN (SELECT id FROM providers WHERE slug LIKE 'exp-test-%')").run();
      db.prepare("DELETE FROM provider_questions WHERE question_text LIKE 'Exp Q:%'").run();
      db.prepare("DELETE FROM provider_comparisons WHERE slug LIKE 'exp-test-%'").run();
      db.prepare("DELETE FROM questions WHERE slug LIKE 'exp-test-%'").run();
      db.prepare("DELETE FROM providers WHERE slug LIKE 'exp-test-%'").run();

      // Seed Provider Q&A
      const pRes = db.prepare(`
        INSERT INTO providers (name, slug, category, status)
        VALUES ('Expiry Test CRM', 'exp-test-crm', 'AI CRM', 'published')
      `).run();
      expProvId = pRes.lastInsertRowid;

      const qRes = db.prepare(`
        INSERT INTO provider_questions (question_text, cleaned_question, original_source, source_url, source_platform, source_authenticity)
        VALUES ('Exp Q: Does it integrate?', 'Integration', 'forum', 'https://example.com/exp', 'Forum', 'VERIFIED')
      `).run();
      expQId = qRes.lastInsertRowid;

      const aRes = db.prepare(`
        INSERT INTO provider_answers (provider_id, question_id, answer_text, verification_status, research_date)
        VALUES (?, ?, 'Pending Answer Text', 'PENDING', '2026-11-29')
      `).run(expProvId, expQId);
      expAnsId = aRes.lastInsertRowid;

      // Seed Unrelated Provider Q&A for cross-entity non-interference check
      const unpRes = db.prepare(`
        INSERT INTO providers (name, slug, category, status)
        VALUES ('Unrelated Test CRM', 'exp-test-unrelated', 'AI CRM', 'published')
      `).run();
      const unaRes = db.prepare(`
        INSERT INTO provider_answers (provider_id, question_id, answer_text, verification_status, research_date)
        VALUES (?, ?, 'Unrelated Answer Text', 'PENDING', '2026-11-29')
      `).run(unpRes.lastInsertRowid, expQId);
      unrelatedAnsId = unaRes.lastInsertRowid;

      // Seed Comparison
      const cRes = db.prepare(`
        INSERT INTO provider_comparisons (slug, title, business_requirement, comparison_data, research_date, status)
        VALUES ('exp-test-comp', 'Expiry Test Comp', 'Lead Management for Real Estate', '{"providers":["Kylas","LeadSquared"]}', '2026-11-29', 'draft')
      `).run();
      expCompId = cRes.lastInsertRowid;

      // Seed Legacy Question
      const lqRes = db.prepare(`
        INSERT INTO questions (slug, title, body_md, status)
        VALUES ('exp-test-legacy-q', 'Exp Legacy Question', 'Legacy Draft Body', 'draft')
      `).run();
      expLegacyQId = lqRes.lastInsertRowid;
    });

    afterAll(async () => {
      if (db) {
        db.prepare("DELETE FROM review_tokens WHERE token LIKE 'exp_tok_%'").run();
        db.prepare("DELETE FROM provider_answers WHERE provider_id IN (SELECT id FROM providers WHERE slug LIKE 'exp-test-%')").run();
        db.prepare("DELETE FROM provider_questions WHERE question_text LIKE 'Exp Q:%'").run();
        db.prepare("DELETE FROM provider_comparisons WHERE slug LIKE 'exp-test-%'").run();
        db.prepare("DELETE FROM questions WHERE slug LIKE 'exp-test-%'").run();
        db.prepare("DELETE FROM providers WHERE slug LIKE 'exp-test-%'").run();
      }
    });

    test('1. Expired unused Provider Q&A token -> POST rejected; no answer status change', async () => {
      const expToken = 'exp_tok_qa_expired_' + Date.now();
      db.prepare(`
        INSERT INTO review_tokens (token, provider_id, expert_email, expert_handle, expires_at)
        VALUES (?, ?, 'expert@test.com', '@expert', datetime('now', '-1 day'))
      `).run(expToken, expProvId);

      const req = createMockReq('POST', '/review/action', {
        token: expToken,
        action: 'reject_all',
        consent: 'yes',
        comment: 'Attempting to reject with expired token'
      });
      const res = createMockRes();

      await handleReviewRequest(req, res);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('Invalid or expired token');

      // Verify answer remains PENDING
      const ans = db.prepare('SELECT verification_status FROM provider_answers WHERE id = ?').get(expAnsId);
      expect(ans.verification_status).toBe('PENDING');

      // Verify token remains unused
      const tok = db.prepare('SELECT used_at FROM review_tokens WHERE token = ?').get(expToken);
      expect(tok.used_at).toBeNull();
    });

    test('2. Expired unused Comparison token -> POST rejected; no comparison status change', async () => {
      const expToken = 'exp_tok_comp_expired_' + Date.now();
      db.prepare(`
        INSERT INTO review_tokens (token, comparison_id, expert_email, expert_handle, expires_at)
        VALUES (?, ?, 'expert@test.com', '@expert', datetime('now', '-2 days'))
      `).run(expToken, expCompId);

      const req = createMockReq('POST', '/review/action', {
        token: expToken,
        action: 'approve',
        consent: 'yes'
      });
      const res = createMockRes();

      await handleReviewRequest(req, res);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('Invalid or expired token');

      // Verify comparison status remains draft
      const comp = db.prepare('SELECT status FROM provider_comparisons WHERE id = ?').get(expCompId);
      expect(comp.status).toBe('draft');

      // Verify token remains unused
      const tok = db.prepare('SELECT used_at FROM review_tokens WHERE token = ?').get(expToken);
      expect(tok.used_at).toBeNull();
    });

    test('3. Expired unused Question token -> POST rejected; no question status change', async () => {
      const expToken = 'exp_tok_legacy_expired_' + Date.now();
      db.prepare(`
        INSERT INTO review_tokens (token, question_id, expert_email, expert_handle, expires_at)
        VALUES (?, ?, 'expert@test.com', '@expert', datetime('now', '-3 days'))
      `).run(expToken, expLegacyQId);

      const req = createMockReq('POST', '/review/action', {
        token: expToken,
        action: 'reject',
        comment: 'Expired reject attempt'
      });
      const res = createMockRes();

      await handleReviewRequest(req, res);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('Invalid or expired token');

      // Verify question status remains draft
      const q = db.prepare('SELECT status FROM questions WHERE id = ?').get(expLegacyQId);
      expect(q.status).toBe('draft');

      // Verify token remains unused
      const tok = db.prepare('SELECT used_at FROM review_tokens WHERE token = ?').get(expToken);
      expect(tok.used_at).toBeNull();
    });

    test('4. Invalid or missing expiry -> POST rejected', async () => {
      const invalidToken = 'exp_tok_invalid_date_' + Date.now();
      db.prepare(`
        INSERT INTO review_tokens (token, provider_id, expert_email, expert_handle, expires_at)
        VALUES (?, ?, 'expert@test.com', '@expert', 'invalid-timestamp-value')
      `).run(invalidToken, expProvId);

      const req = createMockReq('POST', '/review/action', {
        token: invalidToken,
        action: 'reject_all',
        consent: 'yes'
      });
      const res = createMockRes();

      await handleReviewRequest(req, res);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('Invalid or expired token');

      // Verify answer remains PENDING
      const ans = db.prepare('SELECT verification_status FROM provider_answers WHERE id = ?').get(expAnsId);
      expect(ans.verification_status).toBe('PENDING');
    });

    test('5. Valid unused token -> existing workflow still works', async () => {
      const validToken = 'exp_tok_valid_' + Date.now();
      db.prepare(`
        INSERT INTO review_tokens (token, provider_id, expert_email, expert_handle, expires_at)
        VALUES (?, ?, 'expert@test.com', '@expert_valid', datetime('now', '+2 days'))
      `).run(validToken, expProvId);

      const req = createMockReq('POST', '/review/action', {
        token: validToken,
        action: 'reject_all',
        consent: 'yes',
        comment: 'Valid rejection batch'
      });
      const res = createMockRes();

      await handleReviewRequest(req, res);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('Provider Q&As Rejected');

      // Verify answer was updated
      const ans = db.prepare('SELECT verification_status, expert_id FROM provider_answers WHERE id = ?').get(expAnsId);
      expect(ans.verification_status).toBe('REJECTED');
      expect(ans.expert_id).toBe('@expert_valid');

      // Verify token was marked used
      const tok = db.prepare('SELECT used_at FROM review_tokens WHERE token = ?').get(validToken);
      expect(tok.used_at).not.toBeNull();
    });

    test('6. Already-used token -> POST remains rejected', async () => {
      const usedToken = 'exp_tok_used_' + Date.now();
      db.prepare(`
        INSERT INTO review_tokens (token, provider_id, expert_email, expert_handle, expires_at, used_at)
        VALUES (?, ?, 'expert@test.com', '@expert', datetime('now', '+2 days'), datetime('now', '-1 hour'))
      `).run(usedToken, expProvId);

      const req = createMockReq('POST', '/review/action', {
        token: usedToken,
        action: 'reject_all',
        consent: 'yes'
      });
      const res = createMockRes();

      await handleReviewRequest(req, res);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('Invalid or expired token');
    });

    test('7. Rejected expired-token attempts do not accidentally consume or modify unrelated records', async () => {
      // Check that unrelated provider answer was never modified
      const unrelatedAns = db.prepare('SELECT verification_status FROM provider_answers WHERE id = ?').get(unrelatedAnsId);
      expect(unrelatedAns.verification_status).toBe('PENDING');

      // Attempt another expired submission with arbitrary non-matching token
      const req = createMockReq('POST', '/review/action', {
        token: 'exp_tok_nonexistent_999999',
        action: 'reject_all',
        consent: 'yes'
      });
      const res = createMockRes();

      await handleReviewRequest(req, res);
      expect(res.statusCode).toBe(400);

      // Verify still unchanged
      const unrelatedAns2 = db.prepare('SELECT verification_status FROM provider_answers WHERE id = ?').get(unrelatedAnsId);
      expect(unrelatedAns2.verification_status).toBe('PENDING');
    });
  });
});
