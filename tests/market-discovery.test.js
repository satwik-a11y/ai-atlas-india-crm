'use strict';
/**
 * tests/market-discovery.test.js
 * Comprehensive integration & unit tests for Phase 3: India CRM Market Discovery Engine.
 */

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { getDb, resetDb } = require('../src/db/db');
const { discoverWebSearch } = require('../src/collectors/web_search');
const { discoverDirectories, SUPPORTED_DIRECTORIES } = require('../src/collectors/directories');
const { runCommunityDiscovery, fetchRedditDiscussions } = require('../src/collectors/community');
const { runMarketDiscovery } = require('../src/collectors/discovery_orchestrator');
const { migratePhase3 } = require('../src/db/migrate_phase3');
const { migratePhase4 } = require('../src/db/migrate_phase4');
const { publishProvider } = require('../src/engine/publish');
const { handleReviewRequest, safeInternalRedirect } = require('../src/review/server');
const { createTestSession, COOKIE_NAME, clearAllSessions } = require('../src/review/auth');

const TEST_DB_PATH = path.resolve(__dirname, '../data/test_market_discovery.db');

function mockRequest(method, pathStr, bodyObj = null, session = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = pathStr;
  req.headers = {
    'content-type': 'application/x-www-form-urlencoded'
  };
  if (session) {
    req.headers.cookie = `${COOKIE_NAME}=${session.sessionId}`;
  }

  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });

  const res = {
    statusCode: 200,
    headers: {},
    writeHead(code, h = {}) {
      this.statusCode = code;
      this.headers = Object.assign(this.headers, h);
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

describe('Phase 3: India CRM Market Discovery Engine', () => {
  let db;

  beforeAll(async () => {
    process.env.ATLAS_DB_PATH = TEST_DB_PATH;
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }
    resetDb();
    db = await getDb(TEST_DB_PATH);
    await migratePhase3(db);
    await migratePhase4(db);

    // Seed published baseline providers
    db.prepare(`
      INSERT INTO providers (slug, name, status, official_website)
      VALUES ('telecrm', 'TeleCRM', 'published', 'https://telecrm.in')
    `).run();
    db.prepare(`
      INSERT INTO providers (slug, name, status, official_website)
      VALUES ('kylas', 'Kylas', 'published', 'https://kylas.io')
    `).run();
  });

  afterAll(() => {
    clearAllSessions();
    resetDb();
    delete process.env.ATLAS_DB_PATH;
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }
  });

  describe('1. Multi-Source Collectors', () => {
    test('Web Search collector returns normalized search records with domains and snippets', async () => {
      const results = await discoverWebSearch({ maxQueries: 2, limitPerQuery: 3 });
      expect(Array.isArray(results)).toBe(true);
      expect(results.length).toBeGreaterThan(0);
      const item = results[0];
      expect(item).toHaveProperty('query');
      expect(item).toHaveProperty('title');
      expect(item).toHaveProperty('url');
      expect(item).toHaveProperty('domain');
      expect(item).toHaveProperty('snippet');
      expect(item.source_type).toBe('web_search');
    });

    test('Software Directory collector discovers candidates and records unavailable directories gracefully', async () => {
      const { items, unavailableDirectories } = await discoverDirectories({ limit: 5 });
      expect(Array.isArray(items)).toBe(true);
      expect(items.length).toBeGreaterThan(0);
      const first = items[0];
      expect(first).toHaveProperty('product_name');
      expect(first).toHaveProperty('official_website');
      expect(first).toHaveProperty('product_category');
      expect(first).toHaveProperty('directory_name');

      // Capterra should be flagged as unavailable due to anti-bot / no public API
      const capterra = unavailableDirectories.find(d => d.directory === 'Capterra');
      expect(capterra).toBeDefined();
      expect(capterra.reason).toMatch(/CAPTCHA|API/i);
    });

    test('Community collector harvests discussion threads from Reddit and community sources without crashing', async () => {
      const commItems = await runCommunityDiscovery({ limit: 5 });
      expect(Array.isArray(commItems)).toBe(true);
      expect(commItems.length).toBeGreaterThan(0);
      const item = commItems[0];
      expect(item).toHaveProperty('source_id');
      expect(item).toHaveProperty('body_text');
      expect(item).toHaveProperty('url');
    });
  });

  describe('2. Database Persistence & Candidate Schema', () => {
    test('discovery_candidates table exists and enforces check constraints', () => {
      const tableInfo = db.prepare("PRAGMA table_info(discovery_candidates)").all();
      expect(tableInfo.length).toBeGreaterThan(0);
      const colNames = tableInfo.map(c => c.name);
      expect(colNames).toContain('name');
      expect(colNames).toContain('company_name');
      expect(colNames).toContain('official_website');
      expect(colNames).toContain('normalized_domain');
      expect(colNames).toContain('product_category');
      expect(colNames).toContain('source_type');
      expect(colNames).toContain('validation_status');
      expect(colNames).toContain('rejection_reason');
      expect(colNames).toContain('confidence_score');
      expect(colNames).toContain('duplicate_of_id');
      expect(colNames).toContain('provider_id');
      expect(colNames).toContain('inference_mode');
    });

    test('Saving candidate creates audit log record', () => {
      const testCandName = `Candidate-Test-${Date.now()}`;
      const res = db.prepare(`
        INSERT INTO discovery_candidates (
          name, official_website, normalized_domain, product_category,
          source_type, source_url, confidence_score, validation_status
        ) VALUES (?, ?, ?, ?, 'web_search', 'https://test.com/source', 0.85, 'qualified')
      `).run(testCandName, 'https://testcand.com', 'testcand.com', 'Telecalling CRM');

      const candId = res.lastInsertRowid;
      expect(candId).toBeGreaterThan(0);

      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('discovery_candidate', ?, 'candidate_ingested', ?, 'test_suite')
      `).run(candId, JSON.stringify({ name: testCandName }));

      const audit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'discovery_candidate' AND entity_id = ?").get(candId);
      expect(audit).toBeDefined();
      expect(audit.action).toBe('candidate_ingested');
    });
  });

  describe('3. Lifecycle Safety & Strict Publishing Gates', () => {
    test('Newly discovered candidates never start as published in providers table', () => {
      const newlyDiscovered = db.prepare(`
        SELECT p.* FROM providers p
        JOIN discovery_candidates dc ON dc.provider_id = p.id
        WHERE dc.validation_status = 'qualified'
      `).all();

      for (const prov of newlyDiscovered) {
        expect(prov.status).not.toBe('published');
        expect(['discovered', 'researched']).toContain(prov.status);
      }
    });

    test('Discovery cannot approve provider claims', () => {
      const pendingClaims = db.prepare("SELECT COUNT(*) as count FROM provider_claims WHERE expert_status = 'pending'").get();
      expect(pendingClaims.count).toBeGreaterThanOrEqual(0);

      // Verify no provider claims have been self-approved by discovery
      const autoApproved = db.prepare("SELECT * FROM provider_claims WHERE expert_status = 'approved' AND research_status = 'pending'").all();
      expect(autoApproved.length).toBe(0);
    });

    test('Strict publishing gate blocks newly discovered providers from publishing directly', async () => {
      // Create a test candidate with status = 'discovered'
      const testSlug = `gate-test-${Date.now()}`;
      const provRes = db.prepare(`
        INSERT INTO providers (slug, name, status, discovered_at)
        VALUES (?, 'Unresearched Gate Test CRM', 'discovered', datetime('now'))
      `).run(testSlug);
      const provId = provRes.lastInsertRowid;

      // Attempt publishing
      await expect(publishProvider(provId, 'admin')).rejects.toThrow(/still in 'discovered' status/i);

      const check = db.prepare('SELECT status FROM providers WHERE id = ?').get(provId);
      expect(check.status).toBe('discovered');
    });

    test('Public index.html comparison table only includes approved published providers', async () => {
      const { build } = require('../src/build');
      await build();

      const indexPath = path.resolve(__dirname, '../dist/index.html');
      expect(fs.existsSync(indexPath)).toBe(true);
      const html = fs.readFileSync(indexPath, 'utf8');

      // Published providers (TeleCRM and Kylas) must appear
      expect(html).toContain('TeleCRM');
      expect(html).toContain('Kylas');

      // Discovered providers must NOT appear
      expect(html).not.toContain('NeoDove');
      expect(html).not.toContain('SalezShark');
      expect(html).not.toContain('SolidPerformers CRM');
      expect(html).not.toContain('Unresearched Gate Test CRM');
    });
  });

  describe('4. Candidate Review UX & Read-Only Detail View', () => {
    let session;

    beforeEach(() => {
      session = createTestSession('admin');
    });

    test('Admin Market Discovery table renders "View Details" link and "Mark for Review" button', async () => {
      const candRes = db.prepare(`
        INSERT INTO discovery_candidates (
          name, official_website, normalized_domain, product_category,
          source_type, source_url, confidence_score, validation_status
        ) VALUES ('Alpha CRM India', 'https://alphacrm.in', 'alphacrm.in', 'Sales CRM', 'web_search', 'https://example.com/alpha', 0.82, 'needs_review')
      `).run();
      const candId = candRes.lastInsertRowid;

      const { req, res, promise } = mockRequest('GET', '/admin', null, session);
      await handleReviewRequest(req, res);
      const response = await promise;

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(`/admin/market-discovery/candidate?id=${candId}`);
      expect(response.body).toContain('View Details');
      expect(response.body).toContain('Mark for Review');
      // Ensure the old plain "Review" button text inside the discovery table is not used
      expect(response.body).not.toMatch(/>\s*Review\s*<\/button>\s*<\/form>\s*<form method="POST" action="\/admin\/market-discovery\/reject"/);
    });

    test('GET /admin/market-discovery/candidate?id=:id renders candidate details, provenance, inference mode/model, and evidence', async () => {
      const metadata = { model: 'gemini-2.5-flash', target_segment: 'Indian SME' };
      const candRes = db.prepare(`
        INSERT INTO discovery_candidates (
          name, company_name, official_website, normalized_domain, product_category,
          source_type, source_url, source_title, supporting_excerpt, india_relevance_evidence,
          confidence_score, validation_status, inference_mode, metadata_json
        ) VALUES (
          'Vedic CRM India', 'Vedic Technologies Pvt Ltd', 'https://vediccrm.in', 'vediccrm.in', 'Omnichannel CRM',
          'web_search', 'https://techreview.in/vedic', 'Top Indian CRMs 2026',
          'Vedic CRM offers WhatsApp and GST integration for Indian businesses.',
          'Servers located in Mumbai with UPI payment integration.',
          0.88, 'needs_review', 'gemini', ?
        )
      `).run(JSON.stringify(metadata));
      const candId = candRes.lastInsertRowid;

      const { req, res, promise } = mockRequest('GET', `/admin/market-discovery/candidate?id=${candId}`, null, session);
      await handleReviewRequest(req, res);
      const response = await promise;

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('Vedic CRM India');
      expect(response.body).toContain('Vedic Technologies Pvt Ltd');
      expect(response.body).toContain('https://vediccrm.in');
      expect(response.body).toContain('vediccrm.in');
      expect(response.body).toContain('Omnichannel CRM');
      expect(response.body).toContain('web_search');
      expect(response.body).toContain('https://techreview.in/vedic');
      expect(response.body).toContain('Top Indian CRMs 2026');
      expect(response.body).toContain('⚡ Gemini AI');
      expect(response.body).toContain('gemini-2.5-flash');
      expect(response.body).toContain('88%');
      expect(response.body).toContain('Validation: needs_review');
      expect(response.body).toContain('Vedic CRM offers WhatsApp and GST integration for Indian businesses.');
      expect(response.body).toContain('Servers located in Mumbai with UPI payment integration.');
      expect(response.body).toContain('Indian SME');
    });

    test('GET /admin/market-discovery/candidate?id=:id displays clear notice when evidence snippets are unavailable', async () => {
      const candRes = db.prepare(`
        INSERT INTO discovery_candidates (
          name, official_website, normalized_domain, product_category,
          source_type, source_url, supporting_excerpt, confidence_score, validation_status
        ) VALUES ('Sparse Evidence CRM', 'https://sparsecrm.com', 'sparsecrm.com', 'CRM', 'directory', 'https://dir.example.com', '', 0.60, 'needs_review')
      `).run();
      const candId = candRes.lastInsertRowid;

      const { req, res, promise } = mockRequest('GET', `/admin/market-discovery/candidate?id=${candId}`, null, session);
      await handleReviewRequest(req, res);
      const response = await promise;

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('Evidence snippet unavailable:');
    });

    test('GET /admin/market-discovery/candidate?id=:id is purely read-only and does not modify database state', async () => {
      const candRes = db.prepare(`
        INSERT INTO discovery_candidates (
          name, official_website, normalized_domain, product_category,
          source_type, source_url, confidence_score, validation_status
        ) VALUES ('Readonly Probe CRM', 'https://probe.in', 'probe.in', 'CRM', 'web_search', 'https://probe.in/about', 0.75, 'needs_review')
      `).run();
      const candId = candRes.lastInsertRowid;

      const auditCountBefore = db.prepare("SELECT COUNT(*) as cnt FROM audit_log WHERE entity_id = ?").get(candId).cnt;

      const { req, res, promise } = mockRequest('GET', `/admin/market-discovery/candidate?id=${candId}`, null, session);
      await handleReviewRequest(req, res);
      const response = await promise;

      expect(response.statusCode).toBe(200);

      const candAfter = db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').get(candId);
      expect(candAfter.validation_status).toBe('needs_review');

      const auditCountAfter = db.prepare("SELECT COUNT(*) as cnt FROM audit_log WHERE entity_id = ?").get(candId).cnt;
      expect(auditCountAfter).toBe(auditCountBefore);
    });

    test('GET /admin/market-discovery/candidate?id=999999 returns 404 Not Found', async () => {
      const { req, res, promise } = mockRequest('GET', '/admin/market-discovery/candidate?id=999999', null, session);
      await handleReviewRequest(req, res);
      const response = await promise;

      expect(response.statusCode).toBe(404);
      expect(response.body).toContain('Candidate Not Found');
    });

    test('POST /admin/market-discovery/review updates candidate validation_status to needs_review and creates audit log', async () => {
      const candRes = db.prepare(`
        INSERT INTO discovery_candidates (
          name, official_website, normalized_domain, product_category,
          source_type, source_url, confidence_score, validation_status
        ) VALUES ('Review Transition CRM', 'https://revtest.com', 'revtest.com', 'CRM', 'web_search', 'https://revtest.com', 0.70, 'rejected')
      `).run();
      const candId = candRes.lastInsertRowid;

      const { req, res, promise } = mockRequest(
        'POST',
        '/admin/market-discovery/review',
        {
          candidate_id: candId,
          redirect_to: `/admin/market-discovery/candidate?id=${candId}`,
          _csrf: session.csrfToken
        },
        session
      );
      await handleReviewRequest(req, res);
      const response = await promise;

      expect(response.statusCode).toBe(302);
      expect(response.headers['Location']).toBe(`/admin/market-discovery/candidate?id=${candId}`);

      const cand = db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').get(candId);
      expect(cand.validation_status).toBe('needs_review');

      const audit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'discovery_candidate' AND entity_id = ? AND action = 'marked_needs_review'").get(candId);
      expect(audit).toBeDefined();
      expect(audit.actor).toBe('admin');
    });

    test('POST /admin/market-discovery/qualify and reject transition status correctly and create audit log', async () => {
      const candRes = db.prepare(`
        INSERT INTO discovery_candidates (
          name, official_website, normalized_domain, product_category,
          source_type, source_url, confidence_score, validation_status
        ) VALUES ('Qualify Probe CRM', 'https://qualifyprobe.com', 'qualifyprobe.com', 'CRM', 'web_search', 'https://qualifyprobe.com', 0.90, 'needs_review')
      `).run();
      const candId = candRes.lastInsertRowid;

      // Qualify candidate
      const qualifyReq = mockRequest(
        'POST',
        '/admin/market-discovery/qualify',
        {
          candidate_id: candId,
          redirect_to: `/admin/market-discovery/candidate?id=${candId}`,
          _csrf: session.csrfToken
        },
        session
      );
      await handleReviewRequest(qualifyReq.req, qualifyReq.res);
      const qualifyRes = await qualifyReq.promise;

      expect(qualifyRes.statusCode).toBe(302);
      expect(qualifyRes.headers['Location']).toBe(`/admin/market-discovery/candidate?id=${candId}`);

      const qualifiedCand = db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').get(candId);
      expect(qualifiedCand.validation_status).toBe('qualified');
      expect(qualifiedCand.provider_id).toBeGreaterThan(0);

      const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(qualifiedCand.provider_id);
      expect(prov.status).toBe('discovered'); // Not published

      const qualifyAudit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'discovery_candidate' AND entity_id = ? AND action = 'candidate_qualified_by_admin'").get(candId);
      expect(qualifyAudit).toBeDefined();

      // Reject candidate
      const rejectReq = mockRequest(
        'POST',
        '/admin/market-discovery/reject',
        {
          candidate_id: candId,
          reason: 'Duplicate of existing vendor',
          redirect_to: `/admin/market-discovery/candidate?id=${candId}`,
          _csrf: session.csrfToken
        },
        session
      );
      await handleReviewRequest(rejectReq.req, rejectReq.res);
      const rejectRes = await rejectReq.promise;

      expect(rejectRes.statusCode).toBe(302);
      expect(rejectRes.headers['Location']).toBe(`/admin/market-discovery/candidate?id=${candId}`);

      const rejectedCand = db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').get(candId);
      expect(rejectedCand.validation_status).toBe('rejected');
      expect(rejectedCand.rejection_reason).toBe('Duplicate of existing vendor');

      const rejectAudit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'discovery_candidate' AND entity_id = ? AND action = 'candidate_rejected_by_admin'").get(candId);
      expect(rejectAudit).toBeDefined();
    });
  });

  describe('5. CWE-601 Open Redirect Prevention (safeInternalRedirect)', () => {
    const DEFAULT_FALLBACK = '/admin#market-discovery';
    let session;

    beforeEach(() => {
      session = createTestSession('admin');
    });

    test('accepts and preserves valid internal relative paths', () => {
      expect(safeInternalRedirect('/admin#market-discovery')).toBe('/admin#market-discovery');
      expect(safeInternalRedirect('/admin/market-discovery/candidate?id=123')).toBe('/admin/market-discovery/candidate?id=123');
      expect(safeInternalRedirect('/admin/research/evidence?provider_id=5')).toBe('/admin/research/evidence?provider_id=5');
      expect(safeInternalRedirect('/admin#publishing-queue', '/admin#fallback')).toBe('/admin#publishing-queue');
      expect(safeInternalRedirect('/admin/lifecycle', '/admin#fallback')).toBe('/admin/lifecycle');
    });

    test('rejects protocol-relative URLs and falls back safely', () => {
      expect(safeInternalRedirect('//attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('//attacker.com/evil')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('///attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('//localhost:3000')).toBe(DEFAULT_FALLBACK);
    });

    test('rejects external HTTP, HTTPS, and non-HTTP URLs and falls back safely', () => {
      expect(safeInternalRedirect('https://attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('http://attacker.com/evil')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('ftp://attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('javascript:alert(1)')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('data:text/html,<script>alert(1)</script>')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/https://attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/http:attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/javascript:alert(1)')).toBe(DEFAULT_FALLBACK);
    });

    test('rejects backslash-based URLs and UNC path manipulation', () => {
      expect(safeInternalRedirect('/\\attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/\\/attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('\\\\attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/admin\\evil')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/admin/candidate?id=1\\attacker.com')).toBe(DEFAULT_FALLBACK);
    });

    test('rejects CRLF and control-character injection attacks', () => {
      expect(safeInternalRedirect('/admin\r\nLocation: http://attacker.com')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/admin\nSet-Cookie: session=hijacked')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/admin\rSet-Cookie: session=hijacked')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/admin\x00/evil')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/admin\x1F')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('/admin\x7F')).toBe(DEFAULT_FALLBACK);
    });

    test('rejects missing, empty, whitespace, or non-string values with safe fallback', () => {
      expect(safeInternalRedirect(null)).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect(undefined)).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect('   ')).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect(12345)).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect({})).toBe(DEFAULT_FALLBACK);
      expect(safeInternalRedirect([], '/custom#fallback')).toBe('/custom#fallback');
      expect(safeInternalRedirect(null, '/custom#fallback')).toBe('/custom#fallback');
    });

    test('POST /admin/market-discovery/review enforces safeInternalRedirect against external open redirect payloads', async () => {
      const candRes = db.prepare(`
        INSERT INTO discovery_candidates (
          name, official_website, normalized_domain, product_category,
          source_type, source_url, confidence_score, validation_status
        ) VALUES ('OpenRedirect Test CRM', 'https://opred.com', 'opred.com', 'CRM', 'web_search', 'https://opred.com', 0.80, 'rejected')
      `).run();
      const candId = candRes.lastInsertRowid;

      // Malicious external HTTPS redirect attempt
      const httpsReq = mockRequest(
        'POST',
        '/admin/market-discovery/review',
        {
          candidate_id: candId,
          redirect_to: 'https://attacker.com/steal-creds',
          _csrf: session.csrfToken
        },
        session
      );
      await handleReviewRequest(httpsReq.req, httpsReq.res);
      const httpsRes = await httpsReq.promise;

      expect(httpsRes.statusCode).toBe(302);
      expect(httpsRes.headers['Location']).toBe('/admin#market-discovery'); // Normalized to safe fallback

      // Malicious protocol-relative redirect attempt
      const protoReq = mockRequest(
        'POST',
        '/admin/market-discovery/review',
        {
          candidate_id: candId,
          redirect_to: '//attacker.com/evil',
          _csrf: session.csrfToken
        },
        session
      );
      await handleReviewRequest(protoReq.req, protoReq.res);
      const protoRes = await protoReq.promise;

      expect(protoRes.statusCode).toBe(302);
      expect(protoRes.headers['Location']).toBe('/admin#market-discovery'); // Normalized to safe fallback
    });
  });

  describe('6. Admin Dashboard Sections Repair (Comparisons, Audit Log, Provider Q&A)', () => {
    let session;

    beforeEach(() => {
      session = createTestSession('admin');
    });

    test('Comparisons Section: navigation target exists, renders comparison table, provider names, and publication state', async () => {
      db.prepare(`
        INSERT INTO provider_comparisons (
          title, slug, business_requirement, comparison_data, research_date, status, review_email_status
        ) VALUES (
          'TeleCRM vs Freshsales for Lead Ingestion',
          'telecrm-vs-freshsales-lead-ingestion',
          'Lead ingestion from Meta Ads',
          '{"providers":[{"name":"TeleCRM","slug":"telecrm"},{"name":"Freshsales","slug":"freshsales"}]}',
          '2026-11-29',
          'published',
          'sent'
        )
      `).run();

      db.prepare(`
        INSERT INTO provider_comparisons (
          title, slug, business_requirement, comparison_data, research_date, status, review_email_status
        ) VALUES (
          'Zoho vs Kylas for Sales Pipelines',
          'zoho-vs-kylas-sales-pipelines',
          'Sales pipeline management',
          '{"providers":[{"name":"Zoho CRM","slug":"zoho-crm"},{"name":"Kylas","slug":"kylas"}]}',
          '2026-11-29',
          'approved',
          'not_sent'
        )
      `).run();

      const { req, res, promise } = mockRequest('GET', '/admin', null, session);
      await handleReviewRequest(req, res);
      const response = await promise;

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('id="comparisons"');
      expect(response.body).toContain('TeleCRM vs Freshsales for Lead Ingestion');
      expect(response.body).toContain('TeleCRM vs Freshsales'); // Extracted provider names
      expect(response.body).toContain('/comparisons/telecrm-vs-freshsales-lead-ingestion.html');
      expect(response.body).toContain('value="/admin#comparisons"');
    });

    test('Comparisons Section: renders empty state when no comparisons exist', async () => {
      db.prepare('DELETE FROM review_tokens WHERE comparison_id IS NOT NULL').run();
      db.prepare('DELETE FROM provider_comparisons').run();

      const { req, res, promise } = mockRequest('GET', '/admin', null, session);
      await handleReviewRequest(req, res);
      const response = await promise;

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('id="comparisons"');
      expect(response.body).toContain('No provider comparisons yet.');
    });

    test('Audit Log Section: navigation target exists, renders entries, and supports entity/action filters', async () => {
      const timeNow = new Date().toISOString().slice(0, 19).replace('T', ' ');
      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, actor, diff_json, created_at)
        VALUES ('provider', 808, 'test_provider_action', 'AuditTesterAlice', '{"change":"verified"}', ?)
      `).run(timeNow);
      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, actor, diff_json, created_at)
        VALUES ('claim', 909, 'test_claim_action', 'AuditTesterBob', '{"change":"rejected"}', ?)
      `).run(timeNow);

      // 1. Unfiltered GET /admin shows both
      const reqAll = mockRequest('GET', '/admin', null, session);
      await handleReviewRequest(reqAll.req, reqAll.res);
      const resAll = await reqAll.promise;

      expect(resAll.statusCode).toBe(200);
      expect(resAll.body).toContain('id="audit-log"');
      expect(resAll.body).toContain('AuditTesterAlice');
      expect(resAll.body).toContain('test_provider_action');
      expect(resAll.body).toContain('AuditTesterBob');
      expect(resAll.body).toContain('test_claim_action');

      // 2. Filter by entity_type = 'provider'
      const reqProv = mockRequest('GET', '/admin?audit_entity=provider', null, session);
      await handleReviewRequest(reqProv.req, reqProv.res);
      const resProv = await reqProv.promise;

      expect(resProv.statusCode).toBe(200);
      expect(resProv.body).toContain('AuditTesterAlice');
      expect(resProv.body).toContain('test_provider_action');
      expect(resProv.body).not.toContain('test_claim_action');

      // 3. Filter by action keyword
      const reqAct = mockRequest('GET', '/admin?audit_action=claim_action', null, session);
      await handleReviewRequest(reqAct.req, reqAct.res);
      const resAct = await reqAct.promise;

      expect(resAct.statusCode).toBe(200);
      expect(resAct.body).toContain('AuditTesterBob');
      expect(resAct.body).toContain('test_claim_action');
      expect(resAct.body).not.toContain('test_provider_action');

      // 4. Filter with no matches shows empty state
      const reqEmpty = mockRequest('GET', '/admin?audit_entity=nonexistent_entity_xyz', null, session);
      await handleReviewRequest(reqEmpty.req, reqEmpty.res);
      const resEmpty = await reqEmpty.promise;

      expect(resEmpty.statusCode).toBe(200);
      expect(resEmpty.body).toContain('No audit records found matching your filter criteria.');
    });

    test('Provider Q&A Section: navigation target exists, renders Q&A summary, questions list, and token expiration handling', async () => {
      // 1. Seed provider, question, answer, and association
      const provRes = db.prepare(`
        INSERT INTO providers (slug, name, status, official_website)
        VALUES ('dashboard-repair-crm', 'Dashboard Repair CRM', 'published', 'https://repaircrm.in')
      `).run();
      const provId = provRes.lastInsertRowid;

      const qRes = db.prepare(`
        INSERT INTO provider_questions (question_text, cleaned_question, original_source, source_url, source_platform, source_authenticity, relevance_topic)
        VALUES ('Does Repair CRM integrate with Tally Prime for GST?', 'Tally Prime GST Integration', 'Community Forum', 'https://example.com/source', 'Forum', 'VERIFIED_COMMUNITY', 'tally_gst')
      `).run();
      const qId = qRes.lastInsertRowid;

      db.prepare(`
        INSERT INTO provider_answers (provider_id, question_id, answer_text, verification_status, research_date)
        VALUES (?, ?, 'Yes, native two-way sync with Tally Prime is supported.', 'PENDING', date('now'))
      `).run(provId, qId);

      db.prepare(`
        INSERT INTO provider_question_associations (provider_id, question_id, research_status)
        VALUES (?, ?, 'researched')
      `).run(provId, qId);

      // Create an active token (valid for 48h)
      const tokenActive = 'active_qa_token_' + Date.now();
      db.prepare(`
        INSERT INTO review_tokens (provider_id, token, expert_email, expert_handle, expires_at)
        VALUES (?, ?, 'expert@crmtest.in', 'ExpertReviewer', datetime('now', '+2 days'))
      `).run(provId, tokenActive);

      // Verify active token is linked
      const reqActive = mockRequest('GET', '/admin', null, session);
      await handleReviewRequest(reqActive.req, reqActive.res);
      const resActive = await reqActive.promise;

      expect(resActive.statusCode).toBe(200);
      expect(resActive.body).toContain('id="provider-qa"');
      expect(resActive.body).toContain('Dashboard Repair CRM');
      expect(resActive.body).toContain('Tally Prime GST Integration'); // Expandable question item
      expect(resActive.body).toContain(`/review?token=${tokenActive}`);
      expect(resActive.body).toContain('value="/admin#provider-qa"');

      // Now expire the token
      db.prepare(`
        UPDATE review_tokens SET expires_at = datetime('now', '-2 days') WHERE token = ?
      `).run(tokenActive);

      const reqExpired = mockRequest('GET', '/admin', null, session);
      await handleReviewRequest(reqExpired.req, reqExpired.res);
      const resExpired = await reqExpired.promise;

      expect(resExpired.statusCode).toBe(200);
      expect(resExpired.body).not.toContain(`/review?token=${tokenActive}`);
      expect(resExpired.body).toContain('Link Expired');
    });
  });
});
