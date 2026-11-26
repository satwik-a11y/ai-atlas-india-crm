'use strict';
/**
 * tests/publishing-workflow.test.js
 * Comprehensive automated verification for Phase 4 Finalization:
 * Deep Research -> Expert Verification -> Provider Publishing Workflow
 *
 * Verifies all 10 required scenarios:
 * 1. Provider completes research, all claims pending -> cannot be published.
 * 2. Provider has 1 claim approved, 1 claim pending -> cannot be published.
 * 3. Provider has all claims approved -> eligible for publication.
 * 4. Provider has 1 claim rejected -> cannot be published.
 * 5. Provider has 0 documented claims -> cannot be published.
 * 6. Admin authorizes publication -> status changes to published, audit log recorded.
 * 7. Published provider appears on public website (dist/index.html and dist/providers/<slug>.html).
 * 8. Unpublished provider remains excluded from public site.
 * 9. Test execution never modifies data/atlas.db (isolated test DB used).
 * 10. Audit log records approvals, rejections, evidence requests, and publishing actions.
 */

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { getDb, resetDb } = require('../src/db/db');
const { migratePhase4 } = require('../src/db/migrate_phase4');
const { handleReviewRequest, checkPublishEligibility } = require('../src/review/server');
const { publishProvider } = require('../src/engine/publish');
const { build } = require('../src/build');

const TEST_DB_PATH = path.resolve(__dirname, '../data/test_publishing_workflow.db');

function createMockReqRes(method, pathStr, bodyObj = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = pathStr;
  req.headers = { 'content-type': 'application/x-www-form-urlencoded' };

  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });

  const res = {
    statusCode: 200,
    headers: {},
    writeHead(code, h = {}) {
      this.statusCode = code;
      this.headers = h;
    },
    end(body = '') {
      this.body = body;
      resolvePromise(this);
    }
  };

  process.nextTick(() => {
    if (bodyObj) {
      const payload = new URLSearchParams(bodyObj).toString();
      req.emit('data', Buffer.from(payload));
    }
    req.emit('end');
  });

  return { req, res, promise };
}

describe('Phase 4 Finalization: Publishing Workflow & Gate Verification', () => {
  let db;
  let atlasDbMtimeBefore = null;

  beforeAll(async () => {
    // 1. Record atlas.db state to verify strict isolation
    const atlasPath = path.resolve(__dirname, '../data/atlas.db');
    if (fs.existsSync(atlasPath)) {
      atlasDbMtimeBefore = fs.statSync(atlasPath).mtimeMs;
    }

    // 2. Set isolated test DB environment variable
    process.env.ATLAS_DB_PATH = TEST_DB_PATH;
    process.env.LEGACY_TEST_AUTH_BYPASS = 'true';
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }

    resetDb();
    db = await getDb(TEST_DB_PATH);

    // 3. Apply schema & phase 4 migrations
    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
    db.exec(schemaSql);
    await migratePhase4(db);

    // Seed test providers for all 10 scenarios
    // Provider 10: all claims pending
    db.prepare(`
      INSERT INTO providers (id, slug, name, official_website, category, status, research_stage, research_completeness)
      VALUES (10, 'prov-all-pending', 'Prov All Pending', 'https://allpending.in', 'Sales CRM', 'researched', 'completed', 0.85)
    `).run();
    db.prepare(`
      INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, evidence_text, expert_status, research_status, research_date)
      VALUES (101, 10, 'Pricing is ₹500/mo', 'pricing', 'https://allpending.in/pricing', 'Starter plan ₹500', 'pending', 'supported', '2026-11-25')
    `).run();
    db.prepare(`
      INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, evidence_text, expert_status, research_status, research_date)
      VALUES (102, 10, 'Has WhatsApp integration', 'whatsapp_api', 'https://allpending.in/wa', 'Cloud API included', 'pending', 'supported', '2026-11-25')
    `).run();

    // Provider 20: 1 claim approved, 1 claim pending
    db.prepare(`
      INSERT INTO providers (id, slug, name, official_website, category, status, research_stage, research_completeness)
      VALUES (20, 'prov-one-pending', 'Prov One Pending', 'https://onepending.in', 'WhatsApp CRM', 'researched', 'completed', 0.90)
    `).run();
    db.prepare(`
      INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, evidence_text, expert_status, research_status, research_date)
      VALUES (201, 20, 'Pricing starts at ₹800/mo', 'pricing', 'https://onepending.in/pricing', 'Plan starts at ₹800', 'approved', 'supported', '2026-11-25')
    `).run();
    db.prepare(`
      INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, evidence_text, expert_status, research_status, research_date)
      VALUES (202, 20, 'Has Tally export', 'tally_integration', 'https://onepending.in/tally', 'CSV export available', 'pending', 'supported', '2026-11-25')
    `).run();

    // Provider 30: all claims approved (eligible to publish)
    db.prepare(`
      INSERT INTO providers (id, slug, name, official_website, category, status, research_stage, research_completeness, india_pricing_inr, whatsapp_api, tally_integration)
      VALUES (30, 'prov-eligible', 'Prov Eligible CRM', 'https://eligiblecrm.in', 'All-in-One CRM', 'researched', 'completed', 1.0, 999, 1, 0)
    `).run();
    db.prepare(`
      INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, evidence_text, expert_status, research_status, research_date)
      VALUES (301, 30, 'Starting price is ₹999/mo', 'pricing', 'https://eligiblecrm.in/plans', 'Professional ₹999/user', 'approved', 'supported', '2026-11-25')
    `).run();
    db.prepare(`
      INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, evidence_text, expert_status, research_status, research_date)
      VALUES (302, 30, 'Direct WhatsApp Business API', 'whatsapp_api', 'https://eligiblecrm.in/api', 'Official Meta BSP partner', 'approved', 'supported', '2026-11-25')
    `).run();

    // Provider 40: 1 claim approved, 1 claim rejected
    db.prepare(`
      INSERT INTO providers (id, slug, name, official_website, category, status, research_stage, research_completeness)
      VALUES (40, 'prov-one-rejected', 'Prov One Rejected', 'https://onerejected.in', 'Lead CRM', 'researched', 'completed', 0.88)
    `).run();
    db.prepare(`
      INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, evidence_text, expert_status, research_status, research_date)
      VALUES (401, 40, 'Pricing is ₹650/mo', 'pricing', 'https://onerejected.in/pricing', 'Starter ₹650', 'approved', 'supported', '2026-11-25')
    `).run();
    db.prepare(`
      INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, evidence_text, expert_status, research_status, research_date)
      VALUES (402, 40, 'Supports live Tally bidirectional sync', 'tally_integration', 'https://onerejected.in/tally', 'Unverified statement', 'rejected', 'contradicted', '2026-11-25')
    `).run();

    // Provider 50: 0 claims
    db.prepare(`
      INSERT INTO providers (id, slug, name, official_website, category, status, research_stage, research_completeness)
      VALUES (50, 'prov-no-claims', 'Prov No Claims', 'https://noclaims.in', 'Sales CRM', 'researched', 'completed', 0.50)
    `).run();

    // Provider 60: discovered status
    db.prepare(`
      INSERT INTO providers (id, slug, name, official_website, category, status, research_stage, research_completeness)
      VALUES (60, 'prov-discovered', 'Prov Discovered Only', 'https://discovered.in', 'CRM', 'discovered', 'not_started', 0.0)
    `).run();
  });

  afterAll(() => {
    resetDb();
    delete process.env.ATLAS_DB_PATH;
    delete process.env.LEGACY_TEST_AUTH_BYPASS;
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }
  });

  // ── Scenario 1 ─────────────────────────────────────────────────────────────
  test('Scenario 1: Provider completes research, all claims pending -> cannot be published', async () => {
    const p10 = db.prepare(`
      SELECT p.*,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id) as total_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'pending') as pending_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'approved') as approved_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'rejected') as rejected_claims
      FROM providers p WHERE p.id = 10
    `).get();

    const eligibility = checkPublishEligibility(p10);
    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toContain('pending expert review');

    await expect(publishProvider(10, 'Test Expert')).rejects.toThrow(/pending expert review/i);

    const record = db.prepare('SELECT status FROM providers WHERE id = 10').get();
    expect(record.status).toBe('researched'); // Remains researched
  });

  // ── Scenario 2 ─────────────────────────────────────────────────────────────
  test('Scenario 2: Provider has 1 claim approved, 1 claim pending -> cannot be published', async () => {
    const p20 = db.prepare(`
      SELECT p.*,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id) as total_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'pending') as pending_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'approved') as approved_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'rejected') as rejected_claims
      FROM providers p WHERE p.id = 20
    `).get();

    const eligibility = checkPublishEligibility(p20);
    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toContain('1 claim(s) are pending expert review');

    await expect(publishProvider(20, 'Test Expert')).rejects.toThrow(/pending expert review/i);

    const record = db.prepare('SELECT status FROM providers WHERE id = 20').get();
    expect(record.status).toBe('researched');
  });

  // ── Scenario 3 ─────────────────────────────────────────────────────────────
  test('Scenario 3: Provider has all claims approved -> eligible for publication', async () => {
    const p30 = db.prepare(`
      SELECT p.*,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id) as total_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'pending') as pending_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'approved') as approved_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'rejected') as rejected_claims
      FROM providers p WHERE p.id = 30
    `).get();

    const eligibility = checkPublishEligibility(p30);
    expect(eligibility.eligible).toBe(true);
    expect(eligibility.reason).toContain('Ready for expert publish authorization');
  });

  // ── Scenario 4 ─────────────────────────────────────────────────────────────
  test('Scenario 4: Provider has 1 claim rejected -> cannot be published', async () => {
    const p40 = db.prepare(`
      SELECT p.*,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id) as total_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'pending') as pending_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'approved') as approved_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'rejected') as rejected_claims
      FROM providers p WHERE p.id = 40
    `).get();

    const eligibility = checkPublishEligibility(p40);
    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toContain('rejected by expert');

    await expect(publishProvider(40, 'Test Expert')).rejects.toThrow(/rejected by expert/i);

    const record = db.prepare('SELECT status FROM providers WHERE id = 40').get();
    expect(record.status).toBe('researched');
  });

  // ── Scenario 5 ─────────────────────────────────────────────────────────────
  test('Scenario 5: Provider has 0 documented claims -> cannot be published', async () => {
    const p50 = db.prepare(`
      SELECT p.*,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id) as total_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'pending') as pending_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'approved') as approved_claims,
             (SELECT COUNT(*) FROM provider_claims WHERE provider_id = p.id AND expert_status = 'rejected') as rejected_claims
      FROM providers p WHERE p.id = 50
    `).get();

    const eligibility = checkPublishEligibility(p50);
    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toContain('No documented claims found');

    await expect(publishProvider(50, 'Test Expert')).rejects.toThrow(/0 documented claims/i);

    const record = db.prepare('SELECT status FROM providers WHERE id = 50').get();
    expect(record.status).toBe('researched');
  });

  // ── Scenario 6 ─────────────────────────────────────────────────────────────
  test('Scenario 6: Admin authorizes publication -> status changes to published, audit log recorded', async () => {
    const result = await publishProvider(30, 'Sakshi Mishra');
    expect(result.success).toBe(true);
    expect(result.status).toBe('published');

    const prov = db.prepare('SELECT status, source_checked_at FROM providers WHERE id = 30').get();
    expect(prov.status).toBe('published');
    expect(prov.source_checked_at).toBeDefined();

    const audit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'provider' AND entity_id = 30 AND action = 'published'").get();
    expect(audit).toBeDefined();
    expect(audit.actor).toBe('Sakshi Mishra');
    expect(JSON.parse(audit.diff_json).previous_status).toBe('researched');
  });

  // ── Scenario 7 ─────────────────────────────────────────────────────────────
  test('Scenario 7: Published provider appears on public website (dist/index.html and dist/providers/<slug>.html)', async () => {
    await build();

    const indexHtmlPath = path.resolve(__dirname, '../dist/index.html');
    expect(fs.existsSync(indexHtmlPath)).toBe(true);
    const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
    expect(indexHtml).toContain('Prov Eligible CRM');
    expect(indexHtml).toContain('/providers/prov-eligible.html');

    const providerHtmlPath = path.resolve(__dirname, '../dist/providers/prov-eligible.html');
    expect(fs.existsSync(providerHtmlPath)).toBe(true);
    const providerHtml = fs.readFileSync(providerHtmlPath, 'utf8');
    expect(providerHtml).toContain('Prov Eligible CRM');
    expect(providerHtml).toContain('https://eligiblecrm.in');
    expect(providerHtml).toContain('999');
    expect(providerHtml).toContain('Native Cloud API Supported');
  });

  // ── Scenario 8 ─────────────────────────────────────────────────────────────
  test('Scenario 8: Unpublished provider remains excluded from public site', () => {
    const indexHtmlPath = path.resolve(__dirname, '../dist/index.html');
    const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');

    // Unpublished providers MUST NOT appear on index.html
    expect(indexHtml).not.toContain('Prov All Pending');
    expect(indexHtml).not.toContain('Prov One Pending');
    expect(indexHtml).not.toContain('Prov One Rejected');
    expect(indexHtml).not.toContain('Prov No Claims');
    expect(indexHtml).not.toContain('Prov Discovered Only');

    // Nor should individual public html pages exist for unpublished providers
    expect(fs.existsSync(path.resolve(__dirname, '../dist/providers/prov-all-pending.html'))).toBe(false);
    expect(fs.existsSync(path.resolve(__dirname, '../dist/providers/prov-one-pending.html'))).toBe(false);
    expect(fs.existsSync(path.resolve(__dirname, '../dist/providers/prov-one-rejected.html'))).toBe(false);
    expect(fs.existsSync(path.resolve(__dirname, '../dist/providers/prov-no-claims.html'))).toBe(false);
  });

  // ── Scenario 9 ─────────────────────────────────────────────────────────────
  test('Scenario 9: Test execution never modifies data/atlas.db (isolated test DB used)', () => {
    const atlasPath = path.resolve(__dirname, '../data/atlas.db');
    if (fs.existsSync(atlasPath) && atlasDbMtimeBefore !== null) {
      const mtimeAfter = fs.statSync(atlasPath).mtimeMs;
      expect(mtimeAfter).toBe(atlasDbMtimeBefore);
    }
  });

  // ── Scenario 10 ────────────────────────────────────────────────────────────
  test('Scenario 10: Audit log records approvals, rejections, evidence requests, and publishing actions', async () => {
    // 1. Approve claim 101
    const { req: reqApp, res: resApp, promise: pApp } = createMockReqRes('POST', '/admin/research/approve-claim', { claim_id: '101' });
    handleReviewRequest(reqApp, resApp);
    await pApp;

    // 2. Reject claim 102 with reason
    const { req: reqRej, res: resRej, promise: pRej } = createMockReqRes('POST', '/admin/research/reject-claim', {
      claim_id: '102',
      reason: 'Feature removed in 2026 update'
    });
    handleReviewRequest(reqRej, resRej);
    await pRej;

    // 3. Request evidence for claim 202
    const { req: reqEv, res: resEv, promise: pEv } = createMockReqRes('POST', '/admin/research/request-evidence', { claim_id: '202' });
    handleReviewRequest(reqEv, resEv);
    await pEv;

    // Verify all 4 audit log action types exist
    const approvedLog = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'claim' AND entity_id = 101 AND action = 'claim_approved_by_expert'").get();
    expect(approvedLog).toBeDefined();
    expect(approvedLog.actor).toBe('Sakshi Mishra');

    const rejectedLog = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'claim' AND entity_id = 102 AND action = 'claim_rejected_by_expert'").get();
    expect(rejectedLog).toBeDefined();
    expect(rejectedLog.diff_json).toContain('Feature removed in 2026 update');

    const evidenceLog = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'claim' AND entity_id = 202 AND action = 'evidence_requested_by_expert'").get();
    expect(evidenceLog).toBeDefined();

    const publishLog = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'provider' AND entity_id = 30 AND action = 'published'").get();
    expect(publishLog).toBeDefined();
    expect(publishLog.actor).toBe('Sakshi Mishra');
  });
});
