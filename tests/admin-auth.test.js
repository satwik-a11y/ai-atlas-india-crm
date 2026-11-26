'use strict';

/**
 * tests/admin-auth.test.js
 * Comprehensive test suite for Phase 6.1: Secure Admin Authentication.
 *
 * Verifies:
 * 1. Unauthenticated GET /admin and protected admin views redirect to /admin/login.
 * 2. Unauthenticated POST to EVERY sensitive admin endpoint returns 401 Unauthorized.
 * 3. Login rate limiter blocks brute force attempts after 5 failures with 429.
 * 4. Invalid credentials return 401.
 * 5. Server fails safe (500) if admin credentials are not configured in environment.
 * 6. Successful login returns 302, sets secure HttpOnly cookie, and redirects.
 * 7. Authenticated GET /admin returns 200 and embeds CSRF tokens in all forms.
 * 8. Authenticated POST with missing/invalid CSRF returns 403 Forbidden.
 * 9. Authenticated POST with valid CSRF succeeds.
 * 10. Session expiration invalidates access and redirects to login.
 * 11. Logout clears session, expires cookie, and blocks subsequent requests.
 * 12. Expert review tokens (/review and /review/action) remain functional without admin auth.
 * 13. Publishing eligibility gate rules remain preserved.
 * 14. Strict test isolation: data/atlas.db is untouched.
 */

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { getDb, resetDb } = require('../src/db/db');
const { migratePhase4 } = require('../src/db/migrate_phase4');
const { handleReviewRequest, checkPublishEligibility } = require('../src/review/server');
const {
  hashPassword,
  verifyPassword,
  createSession,
  getSession,
  clearAllSessions,
  clearRateLimits,
  COOKIE_NAME
} = require('../src/review/auth');

const TEST_DB_PATH = path.resolve(__dirname, '../data/test_admin_auth.db');
const ATLAS_DB_PATH = path.resolve(__dirname, '../data/atlas.db');

const TEST_USER = 'security_admin';
const TEST_PASS = 'P@ssw0rd!Secure2026';
const TEST_HASH = hashPassword(TEST_PASS);

function createMockReqRes(method, pathStr, bodyObj = null, cookieStr = null, headers = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = pathStr;
  req.headers = {
    'content-type': 'application/x-www-form-urlencoded',
    ...headers
  };
  if (cookieStr) {
    req.headers.cookie = cookieStr;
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

describe('Phase 6.1: Secure Admin Authentication', () => {
  let db;
  let atlasMtimeBefore = null;

  beforeAll(async () => {
    if (fs.existsSync(ATLAS_DB_PATH)) {
      atlasMtimeBefore = fs.statSync(ATLAS_DB_PATH).mtimeMs;
    }

    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }

    process.env.ATLAS_DB_PATH = TEST_DB_PATH;
    process.env.ADMIN_USERNAME = TEST_USER;
    process.env.ADMIN_PASSWORD_HASH = TEST_HASH;
    delete process.env.LEGACY_TEST_AUTH_BYPASS;

    resetDb();
    db = await getDb(TEST_DB_PATH);
    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
    db.exec(schemaSql);
    await migratePhase4(db);

    // Seed test provider & claim for testing actions
    db.prepare(`
      INSERT INTO providers (id, slug, name, category, status, research_stage)
      VALUES (99, 'auth-test-crm', 'Auth Test CRM', 'CRM', 'researched', 'completed')
    `).run();

    db.prepare(`
      INSERT INTO provider_claims (id, provider_id, claim_text, claim_category, source_url, research_status, expert_status, research_date)
      VALUES (901, 99, 'Pricing claim', 'pricing', 'https://authtest.com', 'supported', 'pending', '2026-11-25')
    `).run();

    // Seed question and expert review token
    db.prepare(`
      INSERT INTO questions (id, slug, title, meta_description, body_md, status)
      VALUES (99, 'q-auth-test', 'Question Auth Test', 'Meta desc', 'Body MD', 'draft')
    `).run();

    db.prepare(`
      INSERT INTO review_tokens (id, token, question_id, expert_email, expires_at)
      VALUES (1, 'valid_expert_token_123', 99, 'expert@test.in', datetime('now', '+2 days'))
    `).run();
  });

  afterAll(() => {
    resetDb();
    delete process.env.ATLAS_DB_PATH;
    delete process.env.ADMIN_USERNAME;
    delete process.env.ADMIN_PASSWORD_HASH;
    clearAllSessions();
    clearRateLimits();

    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }

    if (atlasMtimeBefore !== null && fs.existsSync(ATLAS_DB_PATH)) {
      const atlasMtimeAfter = fs.statSync(ATLAS_DB_PATH).mtimeMs;
      expect(atlasMtimeAfter).toBe(atlasMtimeBefore);
    }
  });

  beforeEach(() => {
    clearRateLimits();
  });

  // ── 1. Unauthenticated GET Requests ───────────────────────────────────────
  describe('1. Unauthenticated GET Protection', () => {
    test('GET /admin without session redirects 302 to /admin/login', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/admin');
      const handled = await handleReviewRequest(req, res);
      await promise;

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(302);
      expect(res.headers.Location).toBe('/admin/login?return_to=%2Fadmin');
    });

    test('GET /admin/research/report without session redirects 302 to /admin/login', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/admin/research/report?id=1');
      const handled = await handleReviewRequest(req, res);
      await promise;

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(302);
      expect(res.headers.Location).toContain('/admin/login?return_to=');
    });

    test('GET /admin/research/evidence without session redirects 302 to /admin/login', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/admin/research/evidence?provider_id=99');
      const handled = await handleReviewRequest(req, res);
      await promise;

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(302);
      expect(res.headers.Location).toContain('/admin/login?return_to=');
    });
  });

  // ── 2. Unauthenticated POST Requests to All Sensitive Admin Endpoints ─────
  describe('2. Unauthenticated POST Protection on Every Admin Action', () => {
    const sensitiveEndpoints = [
      { path: '/admin/publish', body: { question_id: '1' } },
      { path: '/admin/publish-comparison', body: { comparison_id: '1' } },
      { path: '/admin/publish-provider', body: { provider_id: '99' } },
      { path: '/admin/research-provider', body: { provider_id: '99' } },
      { path: '/admin/research/start', body: { provider_id: '99' } },
      { path: '/admin/research/batch', body: { batch_limit: '1' } },
      { path: '/admin/research/approve-claim', body: { claim_id: '901' } },
      { path: '/admin/research/reject-claim', body: { claim_id: '901', reason: 'Unverified' } },
      { path: '/admin/research/request-evidence', body: { claim_id: '901' } },
      { path: '/admin/discover-providers', body: {} },
      { path: '/admin/archive-provider', body: { provider_id: '99' } },
      { path: '/admin/unarchive-provider', body: { provider_id: '99' } },
      { path: '/admin/market-discovery/scan', body: {} },
      { path: '/admin/market-discovery/qualify', body: { candidate_id: '1' } },
      { path: '/admin/market-discovery/review', body: { candidate_id: '1' } },
      { path: '/admin/market-discovery/reject', body: { candidate_id: '1' } },
      { path: '/admin/market-discovery/resolve-duplicate', body: { candidate_id: '1' } },
      { path: '/admin/send-review-email', body: { question_id: '1' } },
      { path: '/admin/social/publish', body: { publication_id: '1' } },
      { path: '/admin/social/edit', body: { publication_id: '1', text: 'Edited' } },
      { path: '/admin/social/regenerate', body: { publication_id: '1' } }
    ];

    test.each(sensitiveEndpoints)('Unauthenticated POST %s returns 401 Unauthorized', async ({ path: endpointPath, body }) => {
      const { req, res, promise } = createMockReqRes('POST', endpointPath, body);
      const handled = await handleReviewRequest(req, res);
      await promise;

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(401);
      expect(res.body).toContain('401 Unauthorized');
      expect(res.body).toContain('Admin authentication required');
    });
  });

  // ── 3. Login, Rate Limiting, and Credentials Verification ─────────────────
  describe('3. Login Flow, Rate Limiting, and Credentials Verification', () => {
    test('GET /admin/login displays the login form with username field and brand styling', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/admin/login');
      const handled = await handleReviewRequest(req, res);
      await promise;

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('<form method="POST" action="/admin/login">');
      expect(res.body).toContain('name="username"');
      expect(res.body).toContain('name="password"');
      expect(res.body).toContain('Sign In to Dashboard');
    });

    test('POST /admin/login with invalid password returns 401 and error message', async () => {
      const { req, res, promise } = createMockReqRes('POST', '/admin/login', {
        username: TEST_USER,
        password: 'WrongPassword123'
      });
      const handled = await handleReviewRequest(req, res);
      await promise;

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(401);
      expect(res.body).toContain('Invalid username or password');
    });

    test('POST /admin/login with invalid username returns 401', async () => {
      const { req, res, promise } = createMockReqRes('POST', '/admin/login', {
        username: 'unknown_user',
        password: TEST_PASS
      });
      const handled = await handleReviewRequest(req, res);
      await promise;

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(401);
      expect(res.body).toContain('Invalid username or password');
    });

    test('Login rate limiter locks out IP with 429 after 5 failed attempts', async () => {
      const ipHeaders = { 'x-forwarded-for': '203.0.113.42' };

      // 5 failed attempts
      for (let i = 0; i < 5; i++) {
        const { req, res, promise } = createMockReqRes('POST', '/admin/login', {
          username: TEST_USER,
          password: 'BadPassword' + i
        }, null, ipHeaders);
        await handleReviewRequest(req, res);
        await promise;
        expect(res.statusCode).toBe(401);
      }

      // 6th attempt should be blocked by rate limiter with 429
      const { req, res, promise } = createMockReqRes('POST', '/admin/login', {
        username: TEST_USER,
        password: TEST_PASS // Even with correct password, IP is locked out
      }, null, ipHeaders);
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(429);
      expect(res.body).toContain('Too many failed login attempts');
      expect(res.headers['Retry-After']).toBeDefined();
    });

    test('Server returns 500 if ADMIN_USERNAME or ADMIN_PASSWORD_HASH are missing', async () => {
      const savedUser = process.env.ADMIN_USERNAME;
      delete process.env.ADMIN_USERNAME;

      const { req, res, promise } = createMockReqRes('POST', '/admin/login', {
        username: 'admin',
        password: 'password'
      });
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(500);
      expect(res.body).toContain('Admin credentials are not configured');

      process.env.ADMIN_USERNAME = savedUser;
    });

    test('Successful login sets secure HttpOnly cookie and redirects to /admin', async () => {
      const { req, res, promise } = createMockReqRes('POST', '/admin/login', {
        username: TEST_USER,
        password: TEST_PASS,
        return_to: '/admin'
      });
      const handled = await handleReviewRequest(req, res);
      await promise;

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(302);
      expect(res.headers.Location).toBe('/admin');

      const setCookie = res.headers['Set-Cookie'];
      expect(setCookie).toBeDefined();
      expect(setCookie).toContain(`${COOKIE_NAME}=`);
      expect(setCookie).toContain('Path=/admin');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
    });

    test('Already-logged-in user accessing /admin/login is redirected to /admin', async () => {
      const session = createSession(TEST_USER);
      const cookieHeader = `${COOKIE_NAME}=${session.sessionId}`;

      const { req, res, promise } = createMockReqRes('GET', '/admin/login', null, cookieHeader);
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(302);
      expect(res.headers.Location).toBe('/admin');
    });
  });

  // ── 4. Authenticated Dashboard & CSRF Protection ──────────────────────────
  describe('4. Authenticated Session & CSRF Protection', () => {
    let activeSession;
    let authCookie;

    beforeEach(() => {
      activeSession = createSession(TEST_USER);
      authCookie = `${COOKIE_NAME}=${activeSession.sessionId}`;
    });

    test('Authenticated GET /admin returns 200 and embeds CSRF tokens in all forms', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/admin', null, authCookie);
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('AI Atlas India &mdash; Editorial Admin');
      expect(res.body).toContain(`name="_csrf" value="${activeSession.csrfToken}"`);
      expect(res.body).toContain('Sign Out &rarr;');
    });

    test('Authenticated POST with missing CSRF token returns 403 Forbidden', async () => {
      const { req, res, promise } = createMockReqRes('POST', '/admin/research/approve-claim', {
        claim_id: '901'
        // Missing _csrf
      }, authCookie);
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(403);
      expect(res.body).toContain('403 Forbidden');
      expect(res.body).toContain('CSRF token validation failed');
    });

    test('Authenticated POST with incorrect CSRF token returns 403 Forbidden', async () => {
      const { req, res, promise } = createMockReqRes('POST', '/admin/research/approve-claim', {
        claim_id: '901',
        _csrf: 'bad_token_1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef'
      }, authCookie);
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(403);
      expect(res.body).toContain('403 Forbidden');
      expect(res.body).toContain('CSRF token validation failed');
    });

    test('Authenticated POST with valid CSRF token succeeds and executes action', async () => {
      const { req, res, promise } = createMockReqRes('POST', '/admin/research/approve-claim', {
        claim_id: '901',
        _csrf: activeSession.csrfToken
      }, authCookie);
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(302);
      expect(res.headers.Location).toContain('/admin/research/evidence?provider_id=99');

      const claim = db.prepare('SELECT expert_status FROM provider_claims WHERE id = 901').get();
      expect(claim.expert_status).toBe('approved');
    });
  });

  // ── 5. Session Expiration & Logout ────────────────────────────────────────
  describe('5. Session Expiration and Logout', () => {
    test('Expired session is rejected and redirected to /admin/login', async () => {
      // Create session expired 1 minute ago
      const expiredSession = createSession(TEST_USER, -60 * 1000);
      const expiredCookie = `${COOKIE_NAME}=${expiredSession.sessionId}`;

      const { req, res, promise } = createMockReqRes('GET', '/admin', null, expiredCookie);
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(302);
      expect(res.headers.Location).toContain('/admin/login');

      // Ensure session was deleted from memory store
      expect(getSession(expiredSession.sessionId)).toBeNull();
    });

    test('GET /admin/logout clears session, sets expired cookie, and redirects', async () => {
      const session = createSession(TEST_USER);
      const cookie = `${COOKIE_NAME}=${session.sessionId}`;

      const { req, res, promise } = createMockReqRes('GET', '/admin/logout', null, cookie);
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(302);
      expect(res.headers.Location).toBe('/admin/login?logged_out=1');

      const setCookie = res.headers['Set-Cookie'];
      expect(setCookie).toContain(`${COOKIE_NAME}=;`);
      expect(setCookie).toContain('Expires=Thu, 01 Jan 1970');

      // Ensure session is no longer active in store
      expect(getSession(session.sessionId)).toBeNull();

      // Subsequent access with same cookie is rejected
      const { req: req2, res: res2, promise: p2 } = createMockReqRes('GET', '/admin', null, cookie);
      await handleReviewRequest(req2, res2);
      await p2;
      expect(res2.statusCode).toBe(302);
      expect(res2.headers.Location).toContain('/admin/login');
    });
  });

  // ── 6. Preservation of Expert Review Tokens & Publishing Gate ─────────────
  describe('6. Expert Review Tokens & Publishing Gate Preservation', () => {
    test('GET /review?token=... works without admin login or session cookie', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/review?token=valid_expert_token_123');
      const handled = await handleReviewRequest(req, res);
      await promise;

      expect(handled).toBe(true);
      // Valid review page should render, not redirect to /admin/login
      expect(res.statusCode).not.toBe(302);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('Independent Expert Review');
    });

    test('GET /review with invalid token returns 404', async () => {
      const { req, res, promise } = createMockReqRes('GET', '/review?token=invalid_nonexistent_token');
      await handleReviewRequest(req, res);
      await promise;

      expect(res.statusCode).toBe(404);
      expect(res.body).toContain('Invalid Review Link');
    });

    test('checkPublishEligibility continues to enforce claim approval rules', () => {
      const incompleteProv = { status: 'discovered', total_claims: 0 };
      expect(checkPublishEligibility(incompleteProv).eligible).toBe(false);

      const pendingProv = { status: 'researched', research_stage: 'completed', total_claims: 2, pending_claims: 1, approved_claims: 1 };
      expect(checkPublishEligibility(pendingProv).eligible).toBe(false);

      const approvedProv = { status: 'researched', research_stage: 'completed', total_claims: 2, pending_claims: 0, approved_claims: 2, rejected_claims: 0 };
      expect(checkPublishEligibility(approvedProv).eligible).toBe(true);
    });
  });
});
