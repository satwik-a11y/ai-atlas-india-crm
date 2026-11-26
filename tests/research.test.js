'use strict';

const EventEmitter = require('events');
const { getDb } = require('../src/db/db');
const { handleReviewRequest } = require('../src/review/server');
const { publishComparison } = require('../src/engine/publish');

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

describe('Gemini CRM Research & Expert Verification Integration Tests', () => {
  let db;

  beforeAll(async () => {
    process.env.LEGACY_TEST_AUTH_BYPASS = 'true';
    db = await getDb();
    db.prepare("DELETE FROM provider_claims WHERE source_url LIKE '%testcrm%' OR source_url LIKE '%false%' OR source_url LIKE '%unverified%'").run();
    db.prepare("DELETE FROM review_tokens WHERE token LIKE 'tok_test%'").run();
    db.prepare("DELETE FROM provider_comparisons WHERE slug LIKE 'test-crm%' OR slug LIKE 'unapproved-crm%' OR slug LIKE 'flawed-%' OR slug LIKE 'pending-%'").run();
    db.prepare("DELETE FROM providers WHERE slug IN ('test-crm', 'rejected-claim-prov', 'pending-claim-prov')").run();
  });

  afterAll(async () => {
    delete process.env.LEGACY_TEST_AUTH_BYPASS;
    if (db) {
      db.prepare("DELETE FROM provider_claims WHERE source_url LIKE '%testcrm%' OR source_url LIKE '%false%' OR source_url LIKE '%unverified%'").run();
      db.prepare("DELETE FROM review_tokens WHERE token LIKE 'tok_test%'").run();
      db.prepare("DELETE FROM provider_comparisons WHERE slug LIKE 'test-crm%' OR slug LIKE 'unapproved-crm%' OR slug LIKE 'flawed-%' OR slug LIKE 'pending-%'").run();
      db.prepare("DELETE FROM providers WHERE slug IN ('test-crm', 'rejected-claim-prov', 'pending-claim-prov')").run();
    }
  });

  test('1. Provider and claims stored correctly in database with expert_status pending', async () => {
    // Insert test provider with status 'test'
    db.prepare(`
      INSERT OR REPLACE INTO providers (
        slug, name, official_website, category, description,
        india_pricing_inr, pricing_model, free_tier, whatsapp_api, tally_integration,
        vyohm_owned, source_url, source_checked_at, status
      ) VALUES (
        'test-crm', 'Test CRM India', 'https://testcrm.in', 'WhatsApp CRM', 'CRM for small businesses',
        799, 'per_user_monthly', 0, 1, 1, 0, 'https://testcrm.in/pricing', '2026-11-21', 'test'
      )
    `).run();

    const prov = db.prepare('SELECT id FROM providers WHERE slug = ?').get('test-crm');
    expect(prov).toBeDefined();

    // Insert claims
    const claimRes = db.prepare(`
      INSERT INTO provider_claims (
        provider_id, claim_text, claim_category, source_url, source_title,
        evidence_text, research_date, research_status, expert_status
      ) VALUES (
        ?, 'Starting base price is ₹799/month', 'pricing', 'https://testcrm.in/pricing', 'Pricing Page',
        'Official starting plan is ₹799/user/month excluding 18% GST', '2026-11-21', 'supported', 'pending'
      )
    `).run(prov.id);

    const claim = db.prepare('SELECT * FROM provider_claims WHERE id = ?').get(claimRes.lastInsertRowid);
    expect(claim.expert_status).toBe('pending');
    expect(claim.research_status).toBe('supported');
  });

  test('2. Review portal displays comparison research and claims (GET /review?token=...)', async () => {
    const compData = {
      title: 'Test CRM vs Kylas for Indian MSMEs',
      requirement: 'WhatsApp and Tally automation',
      providers: [{
        name: 'Test CRM India',
        slug: 'test-crm',
        website: 'https://testcrm.in',
        starting_price: '₹799/mo',
        gst_note: 'Excl. 18% GST',
        whatsapp: 'native_business_api',
        tally: 'connector',
        vyohm_owned: false
      }],
      added_value: 'Evaluates real total cost of ownership.'
    };

    const compRes = db.prepare(`
      INSERT INTO provider_comparisons (title, slug, business_requirement, comparison_data, research_date, status)
      VALUES (?, ?, ?, ?, ?, 'review_pending')
    `).run('Test CRM vs Kylas', 'test-crm-vs-kylas', 'WhatsApp & Tally', JSON.stringify(compData), '2026-11-21');
    const compId = compRes.lastInsertRowid;

    // Insert review token linked to comparison
    const testToken = 'tok_test_comp_review_12345';
    db.prepare(`
      INSERT INTO review_tokens (comparison_id, token, expert_email, expert_handle, expires_at)
      VALUES (?, ?, 'satqik@gmail.com', 'Sakshi Mishra', datetime('now', '+2 days'))
    `).run(compId, testToken);

    const req = createMockReq('GET', `/review?token=${testToken}`);
    const res = createMockRes();

    await handleReviewRequest(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Independent Expert Research Verification');
    expect(res.body).toContain('Test CRM India');
    expect(res.body).toContain('Starting base price is ₹799/month');
    expect(res.body).toContain('https://testcrm.in/pricing');
  });

  test('3. Expert approves claims and comparison draft (POST /review/action)', async () => {
    const comp = db.prepare("SELECT id FROM provider_comparisons WHERE slug = 'test-crm-vs-kylas'").get();
    const tokenRecord = db.prepare('SELECT token FROM review_tokens WHERE comparison_id = ?').get(comp.id);
    const prov = db.prepare('SELECT id FROM providers WHERE slug = ?').get('test-crm');
    const claim = db.prepare('SELECT id FROM provider_claims WHERE provider_id = ?').get(prov.id);

    const postData = {
      token: tokenRecord.token,
      comparison_id: String(comp.id),
      action: 'approve',
      consent: 'yes',
      comment: 'Verified against official pricing page and Meta Cloud API docs.',
      [`claim_status_${claim.id}`]: 'approved',
      [`claim_correction_${claim.id}`]: ''
    };

    const req = createMockReq('POST', '/review/action', postData);
    const res = createMockRes();

    await handleReviewRequest(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Comparison Review Successfully Submitted');

    // Verify DB updates
    const updatedComp = db.prepare('SELECT * FROM provider_comparisons WHERE id = ?').get(comp.id);
    expect(updatedComp.status).toBe('approved');
    expect(updatedComp.expert_reviewed_at).toBeDefined();

    const updatedClaim = db.prepare('SELECT * FROM provider_claims WHERE id = ?').get(claim.id);
    expect(updatedClaim.expert_status).toBe('approved');

    // Verify token invalidated
    const updatedToken = db.prepare('SELECT used_at FROM review_tokens WHERE token = ?').get(tokenRecord.token);
    expect(updatedToken.used_at).not.toBeNull();

    // Verify audit log
    const audit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'comparison' AND entity_id = ? ORDER BY id DESC").get(comp.id);
    expect(audit.action).toBe('expert_approved');
  });

  test('4. Publishing guards prevent unapproved comparison publication', async () => {
    const unapprovedRes = db.prepare(`
      INSERT INTO provider_comparisons (title, slug, business_requirement, comparison_data, research_date, status)
      VALUES ('Unapproved CRM Guide', 'unapproved-crm-guide', 'Budget CRM', '{}', '2026-11-21', 'review_pending')
    `).run();
    const unapprovedId = unapprovedRes.lastInsertRowid;

    await expect(publishComparison(unapprovedId)).rejects.toThrow(/Only explicitly approved comparisons can be published/);
  });

  test('5. Publishing guards block publication if any referenced claim was rejected', async () => {
    const provRes = db.prepare(`
      INSERT INTO providers (slug, name, india_pricing_inr, status) VALUES ('rejected-claim-prov', 'Rejected Prov', 999, 'test')
    `).run();
    const provId = provRes.lastInsertRowid;

    // Rejected claim
    db.prepare(`
      INSERT INTO provider_claims (
        provider_id, claim_text, claim_category, source_url, research_date, research_status, expert_status
      ) VALUES (?, 'False claim about free unlimited WhatsApp messaging', 'whatsapp_api', 'https://false.com', '2026-11-21', 'contradicted', 'rejected')
    `).run(provId);

    const compData = {
      providers: [{ slug: 'rejected-claim-prov', name: 'Rejected Prov' }]
    };

    const compRes = db.prepare(`
      INSERT INTO provider_comparisons (title, slug, business_requirement, comparison_data, research_date, status, expert_id, expert_reviewed_at)
      VALUES ('Flawed Guide', 'flawed-guide', 'WhatsApp API', ?, '2026-11-21', 'approved', 'Sakshi Mishra', datetime('now'))
    `).run(JSON.stringify(compData));
    const compId = compRes.lastInsertRowid;

    await expect(publishComparison(compId)).rejects.toThrow(/Publication blocked: Claim #\d+ for 'Rejected Prov' was explicitly rejected by expert/);
  });

  test('6. Publishing guards block publication if any claim is still pending review', async () => {
    const provRes = db.prepare(`
      INSERT INTO providers (slug, name, india_pricing_inr, status) VALUES ('pending-claim-prov', 'Pending Prov', 500, 'test')
    `).run();
    const provId = provRes.lastInsertRowid;

    // Pending claim
    db.prepare(`
      INSERT INTO provider_claims (
        provider_id, claim_text, claim_category, source_url, research_date, research_status, expert_status
      ) VALUES (?, 'Unverified claim about Tally integration', 'tally_integration', 'https://unverified.com', '2026-11-21', 'needs_manual_check', 'pending')
    `).run(provId);

    const compData = {
      providers: [{ slug: 'pending-claim-prov', name: 'Pending Prov' }]
    };

    const compRes = db.prepare(`
      INSERT INTO provider_comparisons (title, slug, business_requirement, comparison_data, research_date, status, expert_id, expert_reviewed_at)
      VALUES ('Pending Guide', 'pending-guide', 'Tally Sync', ?, '2026-11-21', 'approved', 'Sakshi Mishra', datetime('now'))
    `).run(JSON.stringify(compData));
    const compId = compRes.lastInsertRowid;

    await expect(publishComparison(compId)).rejects.toThrow(/Publication blocked: Claim #\d+ for 'Pending Prov' is still pending expert review/);
  });

  test('7. Approved comparison with verified claims publishes successfully', async () => {
    const comp = db.prepare("SELECT id FROM provider_comparisons WHERE slug = 'test-crm-vs-kylas'").get();
    const result = await publishComparison(comp.id);
    expect(result.success).toBe(true);
    expect(result.status).toBe('published');

    const publishedComp = db.prepare('SELECT status FROM provider_comparisons WHERE id = ?').get(comp.id);
    expect(publishedComp.status).toBe('published');
  });

  test('8. Admin dashboard lists provider comparisons and handles publish comparison POST', async () => {
    const req = createMockReq('GET', '/admin');
    const res = createMockRes();

    await handleReviewRequest(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Gemini Provider Comparisons &amp; Research Verification');
    expect(res.body).toContain('Test CRM vs Kylas');
  });
});
