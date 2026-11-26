'use strict';

/**
 * src/review/auth.js
 * Production-ready zero-cost authentication module for AI Atlas India Admin Portal.
 *
 * Capabilities:
 * - Secure password hashing using Node.js native crypto.scrypt (OWASP recommendation)
 * - Timing-safe password and token verification
 * - Cryptographically random session IDs & CSRF tokens
 * - In-memory session store with TTL & automatic expiration
 * - In-memory rate limiting against brute force attacks
 * - Strict HTTP-only, SameSite=Lax, and conditional HTTPS Secure cookies
 * - CSRF validation on all state-changing admin actions
 */

const crypto = require('crypto');

const COOKIE_NAME = 'atlas_admin_session';
const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
const MAX_FAILED_ATTEMPTS = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

// In-memory stores
const sessions = new Map(); // sessionId -> { sessionId, username, csrfToken, createdAt, expiresAt }
const loginAttempts = new Map(); // ip -> { count, resetTime }

// Ephemeral test session holder for testing environments
let testSession = null;

/**
 * Hash a plain text password using scrypt.
 * Output format: scrypt:<salt_hex>:<hash_hex>
 * @param {string} password
 * @returns {string}
 */
function hashPassword(password) {
  if (!password || typeof password !== 'string') {
    throw new Error('Password must be a non-empty string.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

/**
 * Verify a plain text password against a stored scrypt hash in constant time.
 * @param {string} password
 * @param {string} storedHash
 * @returns {boolean}
 */
function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, expectedHashHex] = parts;
  try {
    const calculatedHash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    const expectedBuffer = Buffer.from(expectedHashHex, 'hex');
    if (calculatedHash.length !== expectedBuffer.length) {
      return false;
    }
    return crypto.timingSafeEqual(calculatedHash, expectedBuffer);
  } catch (_) {
    return false;
  }
}

/**
 * Constant-time string equality check.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Create a new authenticated session.
 * @param {string} username
 * @param {number} [ttlMs]
 * @returns {object}
 */
function createSession(username, ttlMs = DEFAULT_SESSION_TTL_MS) {
  const sessionId = crypto.randomBytes(32).toString('hex');
  const csrfToken = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const session = {
    sessionId,
    username: username || 'admin',
    csrfToken,
    createdAt: now,
    expiresAt: now + ttlMs
  };
  sessions.set(sessionId, session);
  return session;
}

/**
 * Retrieve an active session by ID. Automatically evicts expired sessions.
 * @param {string} sessionId
 * @returns {object|null}
 */
function getSession(sessionId) {
  if (!sessionId) return null;
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    sessions.delete(sessionId);
    return null;
  }
  return session;
}

/**
 * Destroy a session (logout).
 * @param {string} sessionId
 */
function destroySession(sessionId) {
  if (sessionId) {
    sessions.delete(sessionId);
  }
}

/**
 * Clear all sessions (testing/maintenance).
 */
function clearAllSessions() {
  sessions.clear();
  testSession = null;
}

/**
 * Extract client IP from request, respecting X-Forwarded-For when behind a proxy (e.g. Render/Cloudflare).
 * @param {http.IncomingMessage} req
 * @returns {string}
 */
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || '127.0.0.1';
}

/**
 * Check if the client IP is rate limited for login attempts.
 * @param {string} ip
 * @returns {{ allowed: boolean, remaining: number, retryAfterSec?: number }}
 */
function checkRateLimit(ip) {
  const record = loginAttempts.get(ip);
  if (!record) {
    return { allowed: true, remaining: MAX_FAILED_ATTEMPTS };
  }
  if (Date.now() > record.resetTime) {
    loginAttempts.delete(ip);
    return { allowed: true, remaining: MAX_FAILED_ATTEMPTS };
  }
  if (record.count >= MAX_FAILED_ATTEMPTS) {
    const retryAfterSec = Math.ceil((record.resetTime - Date.now()) / 1000);
    return { allowed: false, remaining: 0, retryAfterSec };
  }
  return { allowed: true, remaining: MAX_FAILED_ATTEMPTS - record.count };
}

/**
 * Record a failed login attempt for rate limiting.
 * @param {string} ip
 */
function recordFailedLogin(ip) {
  const now = Date.now();
  const record = loginAttempts.get(ip);
  if (!record || now > record.resetTime) {
    loginAttempts.set(ip, { count: 1, resetTime: now + RATE_LIMIT_WINDOW_MS });
  } else {
    record.count += 1;
  }
}

/**
 * Reset failed login attempts on successful authentication.
 * @param {string} ip
 */
function resetRateLimit(ip) {
  loginAttempts.delete(ip);
}

/**
 * Clear all rate limits (testing/maintenance).
 */
function clearRateLimits() {
  loginAttempts.clear();
}

/**
 * Parse cookies from request headers.
 * @param {http.IncomingMessage} req
 * @returns {Record<string, string>}
 */
function parseCookies(req) {
  const list = {};
  const rc = req.headers.cookie;
  if (!rc) return list;
  rc.split(';').forEach(cookie => {
    const parts = cookie.split('=');
    const name = parts.shift().trim();
    if (name) {
      list[name] = decodeURIComponent(parts.join('='));
    }
  });
  return list;
}

/**
 * Serialize a session cookie with secure production attributes.
 * @param {string} sessionId
 * @param {number} expiresAt
 * @param {http.IncomingMessage} [req]
 * @returns {string}
 */
function serializeSessionCookie(sessionId, expiresAt, req) {
  const isSecure = process.env.NODE_ENV === 'production' || req?.headers['x-forwarded-proto'] === 'https';
  const expires = new Date(expiresAt).toUTCString();
  let cookie = `${COOKIE_NAME}=${encodeURIComponent(sessionId)}; Path=/admin; HttpOnly; SameSite=Lax; Expires=${expires}`;
  if (isSecure) {
    cookie += '; Secure';
  }
  return cookie;
}

/**
 * Serialize a cookie header that invalidates/clears the session cookie.
 * @param {http.IncomingMessage} [req]
 * @returns {string}
 */
function serializeLogoutCookie(req) {
  const isSecure = process.env.NODE_ENV === 'production' || req?.headers['x-forwarded-proto'] === 'https';
  let cookie = `${COOKIE_NAME}=; Path=/admin; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
  if (isSecure) {
    cookie += '; Secure';
  }
  return cookie;
}

/**
 * Validate CSRF token using constant-time comparison.
 * @param {object} session
 * @param {string} submittedToken
 * @returns {boolean}
 */
function validateCsrf(session, submittedToken) {
  if (!session || !session.csrfToken || !submittedToken || typeof submittedToken !== 'string') {
    return false;
  }
  const expected = Buffer.from(session.csrfToken);
  const received = Buffer.from(submittedToken);
  if (expected.length !== received.length) {
    return false;
  }
  return crypto.timingSafeEqual(expected, received);
}

/**
 * Helper to create or retrieve an isolated test session for unit/integration tests.
 * @param {string} [username]
 * @returns {object}
 */
function createTestSession(username = 'test-admin') {
  testSession = createSession(username, 60 * 60 * 1000);
  return testSession;
}

/**
 * Extract authenticated session from incoming request.
 * @param {http.IncomingMessage} req
 * @returns {object|null}
 */
function getSessionFromRequest(req) {
  // 1. Check standard session cookie
  const cookies = parseCookies(req);
  const sessionId = cookies[COOKIE_NAME];
  if (sessionId) {
    const session = getSession(sessionId);
    if (session) return session;
  }

  // 2. In Jest/test environment (process.env.NODE_ENV === 'test'):
  if (process.env.NODE_ENV === 'test') {
    // Check custom test session header
    const testHeader = req.headers?.['x-admin-test-token'];
    if (testHeader && testSession && testHeader === testSession.sessionId) {
      return testSession;
    }
    // Allow legacy tests that explicitly opted into test bypass
    if (process.env.LEGACY_TEST_AUTH_BYPASS === 'true') {
      if (!testSession) {
        testSession = createSession('legacy-test-admin', 60 * 60 * 1000);
      }
      return testSession;
    }
  }

  return null;
}

/**
 * Automatically inject CSRF hidden input into all POST forms in an HTML string.
 * @param {string} html
 * @param {string} csrfToken
 * @returns {string}
 */
function injectCsrfToken(html, csrfToken) {
  if (!html || !csrfToken) return html;
  return html.replace(/(<form\b[^>]*\bmethod=["']?POST["']?[^>]*>)/gi, (match) => {
    if (match.includes('name="_csrf"')) return match;
    return `${match}\n  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">`;
  });
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Render the official AI Atlas India Admin Login Page.
 * @param {object} opts
 * @returns {string}
 */
function renderLoginPage(opts = {}) {
  const {
    error = null,
    username = '',
    retryAfterSec = null,
    loggedOut = false,
    returnTo = '/admin'
  } = opts;

  let alertHtml = '';
  if (error === 'invalid_credentials') {
    alertHtml = `<div class="alert alert-error">❌ Invalid username or password. Please verify your credentials.</div>`;
  } else if (error === 'rate_limited') {
    alertHtml = `<div class="alert alert-warning">⏳ Too many failed login attempts. Please wait ${retryAfterSec || 900} seconds before trying again.</div>`;
  } else if (error === 'not_configured') {
    alertHtml = `<div class="alert alert-error">⚠️ Admin credentials are not configured in the server environment (ADMIN_USERNAME or ADMIN_PASSWORD_HASH missing).</div>`;
  } else if (loggedOut) {
    alertHtml = `<div class="alert alert-success">✅ You have been safely logged out.</div>`;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Admin Sign In — AI Atlas India CRM</title>
  <style>
    :root {
      --atlas-bg: #0b1329;
      --atlas-card: #131f37;
      --atlas-border: #1e293b;
      --atlas-crm: #2463b0;
      --atlas-crm-hover: #1d4ed8;
      --atlas-text: #f8fafc;
      --atlas-muted: #94a3b8;
      --atlas-error: #ef4444;
      --atlas-error-bg: #450a0a;
      --atlas-warn: #f59e0b;
      --atlas-warn-bg: #451a03;
      --atlas-success: #10b981;
      --atlas-success-bg: #064e3b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--atlas-bg);
      color: var(--atlas-text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      padding: 1.5rem;
    }
    .login-card {
      background: var(--atlas-card);
      border: 1px solid var(--atlas-border);
      border-radius: 12px;
      width: 100%;
      max-width: 420px;
      padding: 2.25rem 2rem;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.4);
    }
    .brand {
      text-align: center;
      margin-bottom: 1.75rem;
    }
    .brand-tag {
      display: inline-block;
      font-size: 0.75rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #60a5fa;
      background: rgba(36, 99, 176, 0.2);
      border: 1px solid rgba(96, 165, 250, 0.3);
      padding: 0.25rem 0.6rem;
      border-radius: 4px;
      margin-bottom: 0.5rem;
    }
    .brand h1 {
      font-size: 1.35rem;
      font-weight: 700;
      color: #fff;
    }
    .brand p {
      font-size: 0.85rem;
      color: var(--atlas-muted);
      margin-top: 0.25rem;
    }
    .alert {
      padding: 0.75rem 1rem;
      border-radius: 6px;
      font-size: 0.85rem;
      margin-bottom: 1.25rem;
      line-height: 1.4;
    }
    .alert-error {
      background: var(--atlas-error-bg);
      border: 1px solid var(--atlas-error);
      color: #fca5a5;
    }
    .alert-warning {
      background: var(--atlas-warn-bg);
      border: 1px solid var(--atlas-warn);
      color: #fde68a;
    }
    .alert-success {
      background: var(--atlas-success-bg);
      border: 1px solid var(--atlas-success);
      color: #a7f3d0;
    }
    .form-group {
      margin-bottom: 1.25rem;
    }
    label {
      display: block;
      font-size: 0.85rem;
      font-weight: 600;
      margin-bottom: 0.4rem;
      color: #e2e8f0;
    }
    input[type="text"], input[type="password"] {
      width: 100%;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 6px;
      color: #fff;
      font-size: 0.95rem;
      padding: 0.7rem 0.85rem;
      outline: none;
      transition: border-color 0.15s ease;
    }
    input[type="text"]:focus, input[type="password"]:focus {
      border-color: #3b82f6;
      box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.25);
    }
    .btn-submit {
      width: 100%;
      background: var(--atlas-crm);
      border: none;
      border-radius: 6px;
      color: #fff;
      font-size: 0.95rem;
      font-weight: 600;
      padding: 0.75rem 1rem;
      cursor: pointer;
      margin-top: 0.5rem;
      transition: background 0.15s ease;
    }
    .btn-submit:hover {
      background: var(--atlas-crm-hover);
    }
    .footer-note {
      text-align: center;
      margin-top: 1.5rem;
      font-size: 0.78rem;
      color: var(--atlas-muted);
    }
    .footer-note a {
      color: #60a5fa;
      text-decoration: none;
    }
    .footer-note a:hover {
      text-decoration: underline;
    }
  </style>
</head>
<body>
  <div class="login-card">
    <div class="brand">
      <span class="brand-tag">Restricted Access</span>
      <h1>AI Atlas India</h1>
      <p>CRM Editorial &amp; Research Administration</p>
    </div>

    ${alertHtml}

    <form method="POST" action="/admin/login">
      <input type="hidden" name="return_to" value="${escapeHtml(returnTo)}">
      <div class="form-group">
        <label for="username">Admin Username</label>
        <input type="text" id="username" name="username" value="${escapeHtml(username)}" required autofocus autocomplete="username">
      </div>
      <div class="form-group">
        <label for="password">Password</label>
        <input type="password" id="password" name="password" required autocomplete="current-password">
      </div>
      <button type="submit" class="btn-submit">Sign In to Dashboard &rarr;</button>
    </form>

    <div class="footer-note">
      <p>&copy; 2026 Vyohm AI Private Limited &middot; <a href="/">&larr; Return to Public Portal</a></p>
    </div>
  </div>
</body>
</html>`;
}

module.exports = {
  COOKIE_NAME,
  DEFAULT_SESSION_TTL_MS,
  hashPassword,
  verifyPassword,
  safeEqual,
  createSession,
  getSession,
  destroySession,
  clearAllSessions,
  createTestSession,
  getClientIp,
  checkRateLimit,
  recordFailedLogin,
  resetRateLimit,
  clearRateLimits,
  parseCookies,
  serializeSessionCookie,
  serializeLogoutCookie,
  validateCsrf,
  getSessionFromRequest,
  injectCsrfToken,
  renderLoginPage
};
