'use strict';
/**
 * tests/provider-research.test.js
 * Comprehensive integration tests for Phase 4: Deep Provider Research & Evidence Verification Engine.
 *
 * Verifies:
 * 1. Database schema migration (provider_research_reports, research_stage, claims columns).
 * 2. CLI commands (research-provider --dry-run, research-all --dry-run).
 * 3. Admin review dashboard endpoints (report view, evidence drill-down, claim approval/rejection).
 * 4. Strict publishing gate preservation (unapproved claims block publishing).
 * 5. Strict test database isolation (data/atlas.db is untouched).
 */

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { spawnSync } = require('child_process');
const { getDb, resetDb } = require('../src/db/db');
const { migratePhase4 } = require('../src/db/migrate_phase4');
const { handleReviewRequest } = require('../src/review/server');
const { publishProvider } = require('../src/engine/publish');

const TEST_DB_PATH = path.resolve(__dirname, '../data/test_provider_research_jest.db');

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

describe('Phase 4: Deep Provider Research & Evidence Engine', () => {
  let db;
  let atlasDbMtimeBefore;

  beforeAll(async () => {
    // Record atlas.db state to verify strict isolation
    const atlasPath = path.resolve(__dirname, '../data/atlas.db');
    if (fs.existsSync(atlasPath)) {
      atlasDbMtimeBefore = fs.statSync(atlasPath).mtimeMs;
    }

    // Set isolated test database
    process.env.ATLAS_DB_PATH = TEST_DB_PATH;
    process.env.LEGACY_TEST_AUTH_BYPASS = 'true';
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }

    resetDb();
    db = await getDb(TEST_DB_PATH);

    // Initialize full schema and phase 4 migrations
    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
    db.exec(schemaSql);
    await migratePhase4(db);

    // Seed test providers
    db.prepare(`
      INSERT INTO providers (id, slug, name, official_website, category, status, research_stage, research_completeness)
      VALUES (1, 'telecrm', 'TeleCRM', 'https://telecrm.in', 'WhatsApp CRM', 'researched', 'completed', 0.92)
    `).run();

    db.prepare(`
      INSERT INTO providers (id, slug, name, official_website, category, status, research_stage, research_completeness)
      VALUES (2, 'kylas', 'Kylas', 'https://kylas.io', 'Sales CRM', 'discovered', 'not_started', 0.0)
    `).run();

    // Seed test claims for provider 1
    db.prepare(`
      INSERT INTO provider_claims (
        id, provider_id, claim_text, claim_category, source_url, source_title,
        source_type, evidence_text, publication_date, date_accessed, research_method,
        inference_mode, confidence_score, research_date, research_status, expert_status
      ) VALUES (
        1, 1, 'TeleCRM starting base price is ₹849 per user/month', 'pricing',
        'https://telecrm.in/pricing/', 'TeleCRM Pricing', 'pricing_page',
        'Quarterly plan starts at ₹849 per user per month excluding taxes.',
        '2026-11-24', '2026-11-24', 'official_docs', 'mock', 0.92,
        '2026-11-24', 'supported', 'pending'
      )
    `).run();

    db.prepare(`
      INSERT INTO provider_claims (
        id, provider_id, claim_text, claim_category, source_url, source_title,
        source_type, evidence_text, publication_date, date_accessed, research_method,
        inference_mode, confidence_score, research_date, research_status, expert_status
      ) VALUES (
        2, 1, 'TeleCRM provides official WhatsApp Cloud API integration', 'whatsapp_api',
        'https://telecrm.in/whatsapp-crm/', 'TeleCRM WhatsApp', 'official',
        'Direct integration with WhatsApp Cloud API.',
        '2026-11-24', '2026-11-24', 'official_docs', 'mock', 0.92,
        '2026-11-24', 'supported', 'pending'
      )
    `).run();

    db.prepare(`
      INSERT INTO provider_claims (
        id, provider_id, claim_text, claim_category, source_url, source_title,
        source_type, evidence_text, publication_date, date_accessed, research_method,
        inference_mode, confidence_score, research_date, research_status, expert_status
      ) VALUES (
        3, 1, 'TeleCRM lacks native Tally sync', 'tally_integration',
        'https://telecrm.in/features/', 'TeleCRM Features', 'documentation',
        'Supports CSV exports for accounting.',
        '2026-11-24', '2026-11-24', 'official_docs', 'mock', 0.92,
        '2026-11-24', 'supported', 'pending'
      )
    `).run();

    // Seed test research report
    db.prepare(`
      INSERT INTO provider_research_reports (
        id, provider_id, executive_summary, company_overview, pricing_plans_json,
        crm_features_json, whatsapp_integration, tally_integration, ai_capabilities,
        security_compliance, customer_feedback, limitations_risks,
        competitor_comparison, evidence_references_json, missing_information,
        contradictory_info, report_json, research_completeness, model_used, inference_mode
      ) VALUES (
        1, 1, 'TeleCRM is an Indian-focused CRM software specializing in WhatsApp & telecalling.',
        '{"company_name":"TeleCRM Technologies Pvt Ltd","headquarters":"Gurugram, Haryana, India"}',
        '{"currency":"INR","starting_price_inr":849,"pricing_model":"per_user_monthly","gst_handling":"Excl. 18% GST"}',
        '{"lead_contact_management":true,"sales_pipeline":true,"telecalling_dialer":true}',
        '{"whatsapp_integration_type":"native_business_api","type":"native_business_api"}',
        '{"tally_integration":"export_only","type":"export_only"}',
        '{"overall_assessment":"Rule-based automation","breakdown":{"lead_scoring":"native"}}',
        '{"encryption":"TLS 1.3","access_controls":"Role-based permissions"}',
        '{"positives":["Easy auto-dialer"],"complaints":["Manual CSV export needed for Tally"]}',
        '["No bi-directional Tally sync"]',
        '[{"competitor":"NeoDove","key_difference":"Evaluated on telecalling"}]',
        '[{"title":"Pricing Page","url":"https://telecrm.in/pricing/","type":"pricing_page"}]',
        '[]', '[]', '{}', 0.92, 'grounded_knowledge_base', 'mock'
      )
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

  describe('1. Schema Migration Verification', () => {
    test('provider_research_reports table exists with all required columns', () => {
      const cols = db.prepare('PRAGMA table_info(provider_research_reports)').all();
      const colNames = cols.map(c => c.name);
      expect(colNames).toContain('id');
      expect(colNames).toContain('provider_id');
      expect(colNames).toContain('executive_summary');
      expect(colNames).toContain('company_overview');
      expect(colNames).toContain('pricing_plans_json');
      expect(colNames).toContain('crm_features_json');
      expect(colNames).toContain('whatsapp_integration');
      expect(colNames).toContain('tally_integration');
      expect(colNames).toContain('ai_capabilities');
      expect(colNames).toContain('security_compliance');
      expect(colNames).toContain('customer_feedback');
      expect(colNames).toContain('limitations_risks');
      expect(colNames).toContain('competitor_comparison');
      expect(colNames).toContain('evidence_references_json');
      expect(colNames).toContain('missing_information');
      expect(colNames).toContain('contradictory_info');
      expect(colNames).toContain('research_completeness');
      expect(colNames).toContain('model_used');
      expect(colNames).toContain('inference_mode');
    });

    test('providers table has research_stage and research_completeness', () => {
      const cols = db.prepare('PRAGMA table_info(providers)').all();
      const colNames = cols.map(c => c.name);
      expect(colNames).toContain('research_stage');
      expect(colNames).toContain('research_completeness');
    });

    test('provider_claims table has granular verifiable evidence columns', () => {
      const cols = db.prepare('PRAGMA table_info(provider_claims)').all();
      const colNames = cols.map(c => c.name);
      expect(colNames).toContain('source_type');
      expect(colNames).toContain('evidence_text');
      expect(colNames).toContain('publication_date');
      expect(colNames).toContain('date_accessed');
      expect(colNames).toContain('research_method');
      expect(colNames).toContain('inference_mode');
      expect(colNames).toContain('confidence_score');
    });
  });

  describe('2. CLI Orchestration Verification', () => {
    test('node src/cli.js research-provider <slug> --dry-run outputs full 15-section report', () => {
      const res = spawnSync('node', ['src/cli.js', 'research-provider', 'telecrm', '--dry-run'], {
        encoding: 'utf8',
        env: { ...process.env, ATLAS_DB_PATH: TEST_DB_PATH }
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('Launching Deep Provider Research for: telecrm');
      expect(res.stdout).toContain('"dry_run": true');
      expect(res.stdout).toContain('"TeleCRM"');
      expect(res.stdout).toContain('"whatsapp_integration"');
    });

    test('node src/cli.js research-all --limit=1 --dry-run executes batch research', () => {
      const res = spawnSync('node', ['src/cli.js', 'research-all', '--limit=1', '--dry-run'], {
        encoding: 'utf8',
        env: { ...process.env, ATLAS_DB_PATH: TEST_DB_PATH }
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('Launching Batch Provider Research');
    });
  });

  describe('3. Admin Review Dashboard Endpoints', () => {
    test('GET /admin displays Provider Research section with KPI summary cards', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/admin');
      handleReviewRequest(req, res);
      const result = await promise;
      expect(result.statusCode).toBe(200);
      expect(result.body).toContain('id="provider-research"');
      expect(result.body).toContain('Deep Provider Research &amp; Evidence Engine (Phase 4)');
      expect(result.body).toContain('Eligible Providers');
      expect(result.body).toContain('Claims Pending');
      expect(result.body).toContain('TeleCRM');
    });

    test('GET /admin/research/report?id=1 renders all 15 report sections', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/admin/research/report?id=1');
      handleReviewRequest(req, res);
      const result = await promise;
      expect(result.statusCode).toBe(200);
      expect(result.body).toContain('Deep Research Report: TeleCRM');
      expect(result.body).toContain('1. Executive Summary');
      expect(result.body).toContain('2. Company &amp; Product Profile');
      expect(result.body).toContain('3. Target Audience &amp; Indian MSME Fit');
      expect(result.body).toContain('4. Pricing &amp; Commercial Plans');
      expect(result.body).toContain('5. Core CRM Capabilities');
      expect(result.body).toContain('6. Indian Business Integrations');
      expect(result.body).toContain('7. AI Capabilities Breakdown');
      expect(result.body).toContain('8. Security &amp; Data Protection');
      expect(result.body).toContain('9. Customer Sentiment &amp; Feedback');
      expect(result.body).toContain('10. Key Limitations &amp; Risk Factors');
      expect(result.body).toContain('11. Competitive Positioning');
      expect(result.body).toContain('12. Verifiable Evidence References');
      expect(result.body).toContain('13. Missing or Ambiguous Information');
      expect(result.body).toContain('14. Contradictory Information');
      expect(result.body).toContain('15. Research Audit &amp; Metadata');
    });

    test('GET /admin/research/evidence?provider_id=1 renders claims and citations table', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/admin/research/evidence?provider_id=1');
      handleReviewRequest(req, res);
      const result = await promise;
      expect(result.statusCode).toBe(200);
      expect(result.body).toContain('Claims &amp; Grounded Evidence: TeleCRM');
      expect(result.body).toContain('TeleCRM starting base price is ₹849');
      expect(result.body).toContain('Quarterly plan starts at ₹849');
      expect(result.body).toContain('https://telecrm.in/pricing/');
    });

    test('POST /admin/research/approve-claim approves claim and records audit log', async () => {
      const { req, res, promise } = createMockReqRes('POST', '/admin/research/approve-claim', { claim_id: '1' });
      handleReviewRequest(req, res);
      const result = await promise;
      expect(result.statusCode).toBe(302);

      const claim = db.prepare('SELECT expert_status FROM provider_claims WHERE id = 1').get();
      expect(claim.expert_status).toBe('approved');

      const audit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'claim' AND entity_id = 1 AND action = 'claim_approved_by_expert'").get();
      expect(audit).toBeDefined();
    });

    test('POST /admin/research/reject-claim rejects claim with reason and records audit log', async () => {
      const { req, res, promise } = createMockReqRes('POST', '/admin/research/reject-claim', {
        claim_id: '2',
        reason: 'Unverified pricing claim'
      });
      handleReviewRequest(req, res);
      const result = await promise;
      expect(result.statusCode).toBe(302);

      const claim = db.prepare('SELECT expert_status, expert_correction FROM provider_claims WHERE id = 2').get();
      expect(claim.expert_status).toBe('rejected');
      expect(claim.expert_correction).toBe('Unverified pricing claim');

      const audit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'claim' AND entity_id = 2 AND action = 'claim_rejected_by_expert'").get();
      expect(audit).toBeDefined();
    });

    test('POST /admin/research/request-evidence sets research_status to needs_manual_review', async () => {
      const { req, res, promise } = createMockReqRes('POST', '/admin/research/request-evidence', { claim_id: '3' });
      handleReviewRequest(req, res);
      const result = await promise;
      expect(result.statusCode).toBe(302);

      const claim = db.prepare('SELECT research_status FROM provider_claims WHERE id = 3').get();
      expect(claim.research_status).toBe('needs_manual_review');
    });
  });

  describe('4. Strict Publishing Gate Preservation', () => {
    test('publishProvider strictly blocks provider with unapproved or rejected claims', async () => {
      // Provider 1 has claim 2 rejected and claim 3 pending
      await expect(publishProvider(1, 'Sakshi Mishra')).rejects.toThrow(
        /is still pending expert review|cannot be published/i
      );

      const p = db.prepare('SELECT status FROM providers WHERE id = 1').get();
      expect(p.status).toBe('researched'); // NEVER published!
    });
  });

  describe('5. Test Database Isolation', () => {
    test('data/atlas.db was not modified during test run', () => {
      const atlasPath = path.resolve(__dirname, '../data/atlas.db');
      if (fs.existsSync(atlasPath) && atlasDbMtimeBefore) {
        const mtimeAfter = fs.statSync(atlasPath).mtimeMs;
        expect(mtimeAfter).toBe(atlasDbMtimeBefore);
      }
    });
  });
});
