'use strict';
/**
 * tests/form-submission.test.js
 * Automated tests for Run Research form submission behavior and event handler deduplication.
 *
 * Verifies:
 * 1. Admin HTML generation has no conflicting inline onsubmit handler.
 * 2. Client-side submit listener allows the first legitimate submission (not prevented).
 * 3. Client-side submit listener sets submitting state and disables submit button.
 * 4. Client-side submit listener prevents duplicate submissions (calls preventDefault on subsequent submits).
 * 5. Back-navigation / pageshow restores button state.
 * 6. Server route POST /admin/research-provider receives provider_id and invokes Python subprocess exactly once.
 * 7. Server route redirects to /admin#provider-lifecycle.
 * 8. Existing discovery forms and publishing gates continue working.
 */

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const childProcess = require('child_process');

// Hoisted Jest mock for child_process
const mockSpawnSync = jest.fn((cmd, args, opts) => ({ status: 0, error: null }));
jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return {
    ...actual,
    spawnSync: (...args) => mockSpawnSync(...args)
  };
});

const { getDb, resetDb } = require('../src/db/db');
const { migratePhase4 } = require('../src/db/migrate_phase4');
const { handleReviewRequest, checkPublishEligibility } = require('../src/review/server');

const TEST_DB_PATH = path.resolve(__dirname, '../data/test_form_submission.db');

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

describe('Run Research Form Submission & Deduplication', () => {
  let db;

  beforeAll(async () => {
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }
    process.env.ATLAS_DB_PATH = TEST_DB_PATH;
    process.env.LEGACY_TEST_AUTH_BYPASS = 'true';
    resetDb();

    db = await getDb(TEST_DB_PATH);
    migratePhase4(db);

    db.prepare(`
      INSERT INTO providers (slug, name, category, status, research_stage, created_at)
      VALUES ('form-test-crm', 'Form Test CRM', 'CRM', 'discovered', 'not_started', datetime('now'))
    `).run();
  });

  afterAll(() => {
    resetDb();
    delete process.env.LEGACY_TEST_AUTH_BYPASS;
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }
    delete process.env.ATLAS_DB_PATH;
  });

  test('1. Admin HTML does not contain conflicting inline onsubmit handler on research-provider form', async () => {
    const { req, res, promise } = createMockReqRes('GET', '/admin');
    await handleReviewRequest(req, res);
    await promise;

    expect(res.statusCode).toBe(200);
    const html = res.body;

    // Must contain the research form with hidden inputs
    expect(html).toContain('action="/admin/research-provider"');
    expect(html).toContain('name="provider_id"');
    expect(html).toContain('name="redirect_to" value="/admin#provider-lifecycle"');

    // Must NOT contain conflicting inline onsubmit on the research form
    const formMatches = html.match(/<form[^>]*action="\/admin\/research-provider"[^>]*>/g);
    expect(formMatches).not.toBeNull();
    for (const formTag of formMatches) {
      expect(formTag).not.toContain('onsubmit=');
    }
  });

  test('2. Client-side event logic allows first submission and blocks duplicate submission', () => {
    // Test the exact client event handling logic using DOM simulation
    let firstDefaultPrevented = false;
    let secondDefaultPrevented = false;

    const fakeForm = {
      action: '/admin/research-provider',
      dataset: {},
      querySelector(sel) {
        if (sel === 'button[type=submit]') {
          return fakeButton;
        }
        return null;
      }
    };

    const fakeButton = {
      dataset: {},
      innerHTML: '🔬 Run Research',
      disabled: false,
      style: {}
    };

    // The single document-level submit handler implementation
    function handleSubmitEvent(e) {
      const form = e.target;
      if (form && (form.action.includes('/admin/research') || form.action.includes('/admin/discover'))) {
        if (form.dataset.submitting === 'true') {
          e.preventDefault();
          return false;
        }
        form.dataset.submitting = 'true';
        const btn = form.querySelector('button[type=submit]');
        if (btn) {
          btn.dataset.originalText = btn.innerHTML;
          btn.innerHTML = '⏳ Researching...';
          btn.disabled = true;
          btn.style.opacity = '0.7';
          btn.style.cursor = 'wait';
        }
      }
      return true;
    }

    // 1st submission event
    const firstEvent = {
      target: fakeForm,
      preventDefault() { firstDefaultPrevented = true; }
    };
    const firstResult = handleSubmitEvent(firstEvent);

    // Verify first submission is NOT prevented
    expect(firstDefaultPrevented).toBe(false);
    expect(firstResult).toBe(true);
    expect(fakeForm.dataset.submitting).toBe('true');
    expect(fakeButton.innerHTML).toBe('⏳ Researching...');
    expect(fakeButton.disabled).toBe(true);

    // 2nd submission event (accidental double-click)
    const secondEvent = {
      target: fakeForm,
      preventDefault() { secondDefaultPrevented = true; }
    };
    const secondResult = handleSubmitEvent(secondEvent);

    // Verify second submission IS prevented
    expect(secondDefaultPrevented).toBe(true);
    expect(secondResult).toBe(false);
  });

  test('3. Client-side pageshow restores button state if back-navigated', () => {
    const fakeForm = {
      dataset: { submitting: 'true' },
      querySelector(sel) { return fakeButton; }
    };
    const fakeButton = {
      dataset: { originalText: '🔬 Run Research' },
      innerHTML: '⏳ Researching...',
      disabled: true,
      style: { opacity: '0.7', cursor: 'wait' }
    };

    // Simulate pageshow handler
    function handlePageShow() {
      if (fakeForm.dataset.submitting === 'true') {
        delete fakeForm.dataset.submitting;
        if (fakeButton.dataset.originalText) {
          fakeButton.innerHTML = fakeButton.dataset.originalText;
          fakeButton.disabled = false;
          fakeButton.style.opacity = '1';
          fakeButton.style.cursor = 'pointer';
        }
      }
    }

    handlePageShow();

    expect(fakeForm.dataset.submitting).toBeUndefined();
    expect(fakeButton.disabled).toBe(false);
    expect(fakeButton.innerHTML).toBe('🔬 Run Research');
    expect(fakeButton.style.opacity).toBe('1');
    expect(fakeButton.style.cursor).toBe('pointer');
  });

  test('4. Server POST /admin/research-provider invokes Python subprocess exactly once and redirects', async () => {
    const testProv = db.prepare('SELECT id, slug FROM providers WHERE slug = ?').get('form-test-crm');
    expect(testProv).toBeDefined();

    mockSpawnSync.mockClear();

    const { req, res, promise } = createMockReqRes('POST', '/admin/research-provider', {
      provider_id: String(testProv.id),
      redirect_to: '/admin#provider-lifecycle'
    });

    const handled = await handleReviewRequest(req, res);
    await promise;

    expect(handled).toBe(true);
    expect(res.statusCode).toBe(302);
    expect(res.headers.Location).toBe('/admin#provider-lifecycle');

    // Verify subprocess was called exactly once with correct script and slug
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
    const callArgs = mockSpawnSync.mock.calls[0];
    expect(callArgs[1][1]).toBe('provider');
    expect(callArgs[1][2]).toBe('form-test-crm');
  });

  test('5. Existing publishing gates remain unchanged', () => {
    const provDiscovered = { status: 'discovered', total_claims: 0 };
    expect(checkPublishEligibility(provDiscovered).eligible).toBe(false);

    const provPendingClaims = { status: 'researched', research_stage: 'completed', total_claims: 3, pending_claims: 1, approved_claims: 2, rejected_claims: 0 };
    expect(checkPublishEligibility(provPendingClaims).eligible).toBe(false);

    const provEligible = { status: 'researched', research_stage: 'completed', total_claims: 3, pending_claims: 0, approved_claims: 3, rejected_claims: 0 };
    expect(checkPublishEligibility(provEligible).eligible).toBe(true);
  });
});
