'use strict';

/**
 * src/review/server.js
 * Review web portal & Admin dashboard for Level 4 & Dynamic CRM Research.
 * Endpoints:
 * - GET  /review?token=...  : Expert review view for questions and provider comparisons
 * - POST /review/action     : Handles expert submission (approves/edits/rejects claims and draft)
 * - GET  /admin             : Lists all drafts, statuses, provider comparisons, and audit log
 * - POST /admin/publish     : Publishes an approved question via publish()
 * - POST /admin/publish-comparison : Publishes an approved comparison via publishComparison()
 */

const http = require('http');
const url = require('url');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getDb, resetDb, reloadDb } = require('../db/db');
const { publish, publishComparison, publishProvider } = require('../engine/publish');
const { recordReview } = require('../record-review');
const { sendReviewInvitation, sendComparisonReviewInvitation, sendProviderQAReviewInvitation } = require('./sender');
const { build } = require('../build');
const { runCoordinatedSubprocess, withWriteLock } = require('../db/coordinator');
const { confirmDurability, getDurabilityStatus } = require('../db/durability');
const { initApplicationDatabase } = require('../db/startup');
const {
  COOKIE_NAME,
  createSession,
  getSession,
  destroySession,
  getClientIp,
  checkRateLimit,
  recordFailedLogin,
  resetRateLimit,
  serializeSessionCookie,
  serializeLogoutCookie,
  validateCsrf,
  getSessionFromRequest,
  injectCsrfToken,
  renderLoginPage,
  safeEqual,
  verifyPassword
} = require('./auth');

function getPythonExec() {
  const candidates = [
    'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Python', 'pythoncore-3.14-64', 'python.exe') : null,
    process.env.PYTHON_PATH,
    'python3',
    'python'
  ].filter(Boolean);
  return candidates.find(c => {
    try { return fs.existsSync(c); } catch (_) { return false; }
  }) || 'python';
}

function parseBody(req) {
  if (req.parsedBody) return Promise.resolve(req.parsedBody);
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        if (req.headers['content-type']?.includes('application/json')) {
          req.parsedBody = JSON.parse(body || '{}');
          resolve(req.parsedBody);
        } else {
          const params = new URLSearchParams(body);
          const obj = {};
          for (const [k, v] of params) obj[k] = v;
          req.parsedBody = obj;
          resolve(obj);
        }
      } catch (e) {
        req.parsedBody = {};
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function computeDiff(beforeText, afterText) {
  if (beforeText === afterText) return null;
  return {
    before_length: beforeText.length,
    after_length: afterText.length,
    summary: 'Content revised by independent expert'
  };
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

function renderDurabilityError(res, errMessage, redirectUrl = '/admin') {
  res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`
    <!DOCTYPE html>
    <html>
    <head><title>Persistence Sync Failed — AI Atlas India</title><style>body{font-family:sans-serif;padding:2rem;background:#0f172a;color:#f8fafc;line-height:1.6;} .box{max-width:600px;margin:2rem auto;background:#1e293b;padding:2rem;border-radius:8px;border:1px solid #ef4444;} h1{color:#f87171;} a{color:#38bdf8;text-decoration:none;font-weight:600;}</style></head>
    <body>
      <div class="box">
        <h1>⚠️ Persistence Sync Failed</h1>
        <p>The action was recorded to the local database, but remote synchronization to Cloudflare R2 storage failed:</p>
        <pre style="background:#020617;padding:1rem;border-radius:4px;overflow-x:auto;color:#fca5a5;">${escapeHtml(errMessage)}</pre>
        <p>Your local changes have been preserved, but uncommitted writes remain on this instance.</p>
        <p><a href="${escapeHtml(redirectUrl)}">&larr; Return to Dashboard</a></p>
      </div>
    </body>
    </html>
  `);
}

function safeInternalRedirect(target, fallback = '/admin#market-discovery') {
  if (typeof target !== 'string') return fallback;
  const trimmed = target.trim();
  if (!trimmed) return fallback;
  // Must start with exactly one forward slash and reject protocol-relative (//) or backslash (/\)
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return fallback;
  }
  // Must reject any backslashes
  if (trimmed.includes('\\')) {
    return fallback;
  }
  // Must reject control characters and CR/LF
  if (/[\x00-\x1F\x7F]/.test(trimmed)) {
    return fallback;
  }
  // Must reject any scheme/protocol indicators before query or anchor (e.g. /http:, /javascript:)
  const pathPart = trimmed.split(/[?#]/)[0];
  if (pathPart.includes(':')) {
    return fallback;
  }
  return trimmed;
}

async function executeWithDurability(res, redirectUrl, writeAction) {
  const safeRedirectUrl = redirectUrl ? safeInternalRedirect(redirectUrl, '/admin#market-discovery') : null;
  return await withWriteLock(async () => {
    await writeAction();
    const dur = await confirmDurability();
    if (!dur.durable) {
      renderDurabilityError(res, dur.error, safeRedirectUrl);
      return true;
    }
    if (safeRedirectUrl) {
      res.writeHead(302, { 'Location': safeRedirectUrl });
      res.end();
    }
    return true;
  });
}

function safeParse(str, fallback = {}) {
  if (typeof str !== 'string') return str || fallback;
  try {
    return JSON.parse(str);
  } catch (_) {
    return fallback;
  }
}

function checkPublishEligibility(p) {
  if (!p) return { eligible: false, reason: 'Provider record missing.' };
  if (p.status === 'published') {
    return { eligible: false, reason: 'Already published on live site', isPublished: true };
  }
  if (p.status === 'discovered') {
    return { eligible: false, reason: 'Cannot publish: Research is incomplete. Provider is still in discovered status.' };
  }
  if (p.status === 'test' || p.status === 'archived') {
    return { eligible: false, reason: `Cannot publish: Provider is in '${p.status}' status.` };
  }
  const total = Number(p.total_claims || 0);
  const pending = Number(p.pending_claims || 0);
  const rejected = Number(p.rejected_claims || 0);
  const approved = Number(p.approved_claims || 0);

  if (total === 0) {
    return { eligible: false, reason: 'Cannot publish: No documented claims found.' };
  }
  if (pending > 0) {
    return { eligible: false, reason: `Cannot publish: ${pending} claim(s) are pending expert review.` };
  }
  if (rejected > 0) {
    return { eligible: false, reason: `Cannot publish: ${rejected} claim(s) were rejected by expert.` };
  }
  if (approved === 0) {
    return { eligible: false, reason: 'Cannot publish: No approved claims found.' };
  }
  if (p.research_stage && p.research_stage !== 'completed') {
    return { eligible: false, reason: 'Cannot publish: Research is incomplete.' };
  }
  return { eligible: true, reason: 'All checks passed. Ready for expert publish authorization.' };
}

async function handleReviewRequest(req, res) {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;
  const db = await getDb();

  // ── 1. Expert Review Page (GET /review?token=...) ──────────────────────────
  if (pathname === '/review' && req.method === 'GET') {
    const token = parsedUrl.query.token;
    if (!token) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>400 Bad Request</h1><p>Missing review token.</p>');
      return true;
    }

    const tokenRecord = db.prepare(`
      SELECT * FROM review_tokens WHERE token = ?
    `).get(token);

    if (!tokenRecord) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>Invalid Review Link</h1><p>Token not found or already invalidated.</p>');
      return true;
    }

    if (tokenRecord.used_at) {
      res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>Review Completed</h1><p>This token has already been used.</p>');
      return true;
    }

    if (new Date(tokenRecord.expires_at) < new Date()) {
      res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>Link Expired</h1><p>This review link has expired.</p>');
      return true;
    }

    // ─── 1C. Provider Q&A Verification Review ───────────────────────────
    if (tokenRecord.provider_id) {
      const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(tokenRecord.provider_id);
      if (!prov) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Provider Not Found</h1>');
        return true;
      }

      const qaList = db.prepare(`
        SELECT a.id as answer_id, a.answer_text, a.generation_status, a.verification_status,
               a.supporting_sources_json, a.supporting_claims_json, a.expert_correction,
               q.id as question_id, q.question_text, q.cleaned_question, q.relevance_topic,
               q.original_source, q.source_url, q.source_platform
        FROM provider_answers a
        JOIN provider_questions q ON a.question_id = q.id
        WHERE a.provider_id = ?
        ORDER BY q.frequency_score DESC, a.id ASC
      `).all(prov.id);

      const isVyohmOwned = (prov.slug === 'wotbot-ai' || prov.slug === 'shotbot-ai');

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
<!DOCTYPE html>
<html lang="en-IN">
<head>
  <meta charset="UTF-8">
  <title>Expert Review: ${escapeHtml(prov.name)} Q&amp;A Research</title>
  <style>
    body { font-family: -apple-system, system-ui, sans-serif; background: #f8fafc; color: #1e293b; max-width: 1000px; margin: 2rem auto; padding: 0 1.5rem; line-height: 1.6; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem; box-shadow: 0 1px 3px rgba(0,0,0,0.05); }
    h1 { font-size: 1.75rem; color: #0f172a; margin-bottom: 0.25rem; }
    h2 { font-size: 1.25rem; margin-top: 0.25rem; }
    .badge { padding: 0.2rem 0.5rem; border-radius: 4px; font-size: 0.75rem; font-weight: 700; text-transform: uppercase; display: inline-block; }
    .badge-supported { background: #dcfce7; color: #15803d; }
    .badge-needs_manual_check { background: #fef3c7; color: #b45309; }
    .badge-contradicted { background: #fee2e2; color: #b91c1c; }
    .disclosure-box { background: #fffbeb; border: 1px solid #fef3c7; border-left: 4px solid #f59e0b; padding: 0.75rem; margin: 0.75rem 0; border-radius: 4px; font-size: 0.9rem; }
    .qa-box { border: 1px solid #e2e8f0; border-radius: 8px; padding: 1.25rem; margin-bottom: 1.25rem; background: #fafafa; }
    .qa-meta { font-size: 0.85rem; color: #64748b; margin-bottom: 0.5rem; display: flex; gap: 0.75rem; align-items: center; flex-wrap: wrap; }
    textarea { width: 100%; height: 160px; font-family: -apple-system, system-ui, monospace; font-size: 0.9rem; padding: 0.6rem; border: 1px solid #cbd5e1; border-radius: 6px; box-sizing: border-box; }
    .sources-list { font-size: 0.85rem; margin-top: 0.5rem; background: #fff; padding: 0.5rem 0.75rem; border-radius: 4px; border: 1px solid #e2e8f0; }
    .sources-list a { color: #2563eb; text-decoration: underline; word-break: break-all; }
    .decision-row { margin-top: 0.75rem; display: flex; gap: 1.5rem; align-items: center; flex-wrap: wrap; background: #fff; padding: 0.6rem 0.8rem; border-radius: 4px; border: 1px solid #e2e8f0; }
    .btn { padding: 0.6rem 1.2rem; border-radius: 6px; border: none; font-weight: 600; cursor: pointer; margin-right: 0.5rem; font-size: 0.95rem; }
    .btn-approve { background: #16a34a; color: #fff; }
    .btn-reject { background: #dc2626; color: #fff; }
    .consent-box { background: #eff6ff; border-left: 4px solid #3b82f6; padding: 1rem; margin: 1.5rem 0; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>Independent Expert Verification: Provider Q&amp;A</h1>
  <p>Verifying Gemini-researched customer questions &amp; answers for <strong>AI Atlas India</strong> &middot; Reviewer: <code>${tokenRecord.expert_handle}</code></p>

  <div class="card">
    <h2>Provider: ${escapeHtml(prov.name)}</h2>
    <p><strong>Official Website:</strong> <a href="${escapeHtml(prov.official_website || '')}" target="_blank">${escapeHtml(prov.official_website || 'N/A')}</a></p>
    <p><strong>Category:</strong> ${escapeHtml(prov.category || 'CRM Platform')}</p>
    <p><strong>Description:</strong> ${escapeHtml(prov.description || '')}</p>
    ${isVyohmOwned ? `
      <div class="disclosure-box">
        <strong>Mandatory Ownership Disclosure:</strong> Owned by Vyohm, the company that runs this site. Must be clearly disclosed on this provider profile.
      </div>
    ` : ''}
    <p style="font-size: 0.9rem; color: #64748b; margin-top: 0.5rem;">
      Customer questions were discovered from real discussions on YouTube, Hacker News, Stack Exchange, and Bluesky. Answers are researched against official provider documentation. Verify the claims, edit answers if necessary, or reject unverified entries.
    </p>
  </div>

  <form method="POST" action="/review/action">
    <input type="hidden" name="token" value="${token}">
    <input type="hidden" name="provider_id" value="${prov.id}">
    <input type="hidden" name="expert_handle" value="${tokenRecord.expert_handle}">

    <div class="card">
      <h3>Customer Questions &amp; Grounded Answers (${qaList.length} items)</h3>

      ${qaList.map((item, idx) => {
        let sources = [];
        try { sources = JSON.parse(item.supporting_sources_json || '[]'); } catch (_) { }
        const isVerified = item.verification_status === 'EXPERT_VERIFIED';
        const isRejected = item.verification_status === 'REJECTED';
        const badgeClass = isVerified ? 'badge-supported' : isRejected ? 'badge-contradicted' : 'badge-needs_manual_check';
        const badgeText = isVerified ? 'Verified by Expert' : isRejected ? 'Rejected' : 'AI-Generated · Pending Review';

        return `
          <div class="qa-box">
            <div class="qa-meta">
              <strong>#${idx + 1}</strong>
              <span class="badge ${badgeClass}">${badgeText}</span>
              <span><strong>Topic:</strong> ${escapeHtml(item.relevance_topic)}</span>
              ${item.original_source ? `<span><strong>Source:</strong> ${escapeHtml(item.source_platform || item.original_source)}</span>` : ''}
              ${item.source_url ? `<a href="${escapeHtml(item.source_url)}" target="_blank" style="color:#2563eb; font-size:0.8rem;">Discussion Reference &rarr;</a>` : ''}
            </div>

            <p style="font-weight: 700; font-size: 1.05rem; margin: 0.25rem 0 0.5rem 0; color: #0f172a;">
              Q: ${escapeHtml(item.question_text)}
            </p>

            <label style="font-size: 0.85rem; font-weight: 600; color: #475569;">Grounded Answer (Markdown):</label>
            <textarea name="answer_text_${item.answer_id}">${escapeHtml(item.answer_text)}</textarea>

            ${sources.length > 0 ? `
              <div class="sources-list">
                <strong>Supporting Official Sources:</strong>
                <ul style="margin: 0.25rem 0; padding-left: 1.25rem;">
                  ${sources.map(s => `
                    <li><a href="${escapeHtml(s.url)}" target="_blank">${escapeHtml(s.title || s.url)}</a> ${s.snippet ? `&mdash; <em>&ldquo;${escapeHtml(s.snippet)}&rdquo;</em>` : ''}</li>
                  `).join('')}
                </ul>
              </div>
            ` : ''}

            <div class="decision-row">
              <label>
                <input type="radio" name="answer_status_${item.answer_id}" value="approved" ${!isRejected ? 'checked' : ''}>
                <span style="color:#16a34a; font-weight:700;">✅ Approve</span>
              </label>
              <label>
                <input type="radio" name="answer_status_${item.answer_id}" value="edited">
                <span style="color:#2563eb; font-weight:700;">✏️ Edited &amp; Approve</span>
              </label>
              <label>
                <input type="radio" name="answer_status_${item.answer_id}" value="rejected" ${isRejected ? 'checked' : ''}>
                <span style="color:#dc2626; font-weight:700;">❌ Reject (Do not publish)</span>
              </label>
            </div>
          </div>
        `;
      }).join('')}
    </div>

    <div class="card">
      <h3>Expert Comments &amp; Written Consent</h3>
      <div>
        <label><strong>Review Comments (Optional):</strong></label>
        <input type="text" name="comment" placeholder="Optional editorial or verification notes..." style="width: 100%; padding: 0.5rem; border: 1px solid #cbd5e1; border-radius: 4px; box-sizing: border-box; margin-top: 0.25rem;">
      </div>

      <div class="consent-box">
        <label>
          <input type="checkbox" name="consent" value="yes" required>
          <strong>Independent Consent:</strong> I confirm as an independent expert that I have verified the official sources and answers for <em>${escapeHtml(prov.name)}</em> and provide written consent for publication under AI Atlas India guidelines.
        </label>
      </div>

      <div style="margin-top: 1.5rem;">
        <button type="submit" name="action" value="submit" class="btn btn-approve">✅ Submit Provider Verification</button>
        <button type="submit" name="action" value="reject_all" class="btn btn-reject">❌ Reject Entire Batch</button>
      </div>
    </div>
  </form>
</body>
</html>
      `);
      return true;
    }

    // ─── 1A. Provider Comparison Research Review ───────────────────────────
    if (tokenRecord.comparison_id) {
      const comp = db.prepare('SELECT * FROM provider_comparisons WHERE id = ?').get(tokenRecord.comparison_id);
      if (!comp) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Comparison Not Found</h1>');
        return true;
      }

      let compData = {};
      try { compData = JSON.parse(comp.comparison_data); } catch (_) { }
      const providers = compData.providers || [];
      const providerSlugs = providers.map(p => p.slug);

      let claims = [];
      if (providerSlugs.length > 0) {
        const placeholders = providerSlugs.map(() => '?').join(',');
        claims = db.prepare(`
          SELECT c.*, p.name as provider_name, p.slug as provider_slug
          FROM provider_claims c
          JOIN providers p ON c.provider_id = p.id
          WHERE p.slug IN (${placeholders})
          ORDER BY p.name, c.id
        `).all(...providerSlugs);
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
<!DOCTYPE html>
<html lang="en-IN">
<head>
  <meta charset="UTF-8">
  <title>Expert Review: ${comp.title}</title>
  <style>
    body { font-family: -apple-system, system-ui, sans-serif; background: #f8fafc; color: #1e293b; max-width: 1000px; margin: 2rem auto; padding: 0 1.5rem; line-height: 1.6; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem; box-shadow: 0 1px 3px rgba(0,0,0,0.05); }
    h1 { font-size: 1.75rem; color: #0f172a; margin-bottom: 0.25rem; }
    h2 { font-size: 1.25rem; margin-top: 1.25rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; font-size: 0.95rem; }
    th, td { padding: 0.75rem; border-bottom: 1px solid #e2e8f0; text-align: left; vertical-align: top; }
    th { background: #f1f5f9; font-weight: 600; }
    .badge { padding: 0.2rem 0.5rem; border-radius: 4px; font-size: 0.75rem; font-weight: 700; text-transform: uppercase; }
    .badge-supported { background: #dcfce7; color: #15803d; }
    .badge-needs_manual_check { background: #fef3c7; color: #b45309; }
    .badge-contradicted { background: #fee2e2; color: #b91c1c; }
    .disclosure-box { background: #fffbeb; border: 1px solid #fef3c7; border-left: 4px solid #f59e0b; padding: 0.75rem; margin-top: 0.5rem; border-radius: 4px; font-size: 0.9rem; }
    .evidence { font-family: monospace; font-size: 0.85rem; background: #f8fafc; padding: 0.4rem; border-radius: 4px; border: 1px solid #e2e8f0; margin-top: 0.25rem; }
    .btn { padding: 0.6rem 1.2rem; border-radius: 6px; border: none; font-weight: 600; cursor: pointer; margin-right: 0.5rem; }
    .btn-approve { background: #16a34a; color: #fff; }
    .btn-reject { background: #dc2626; color: #fff; }
    .consent-box { background: #eff6ff; border-left: 4px solid #3b82f6; padding: 1rem; margin: 1.5rem 0; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>Independent Expert Research Verification</h1>
  <p>Verifying Gemini CRM Research for <strong>AI Atlas India</strong> &middot; Reviewer: <code>${tokenRecord.expert_handle}</code></p>

  <div class="card">
    <h2>${comp.title}</h2>
    <p><strong>Business Requirement:</strong> ${comp.business_requirement}</p>
    <p><strong>Researched Date:</strong> ${comp.research_date}</p>
    <p>${compData.added_value || ''}</p>

    <h3>Provider Summary</h3>
    <table>
      <thead>
        <tr>
          <th>Provider</th>
          <th>Starting Price</th>
          <th>GST Note</th>
          <th>WhatsApp API</th>
          <th>Tally Integration</th>
          <th>Disclosures</th>
        </tr>
      </thead>
      <tbody>
        ${providers.map(p => `
          <tr>
            <td><strong><a href="${p.website}" target="_blank">${p.name}</a></strong></td>
            <td>${p.starting_price}</td>
            <td>${p.gst_note}</td>
            <td><code>${p.whatsapp}</code></td>
            <td><code>${p.tally}</code></td>
            <td>
              ${p.vyohm_owned ? `<div class="disclosure-box"><strong>Ownership:</strong> ${p.vyohm_disclosure || 'Owned by Vyohm'}</div>` : 'None'}
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  </div>

  <form method="POST" action="/review/action">
    <input type="hidden" name="token" value="${token}">
    <input type="hidden" name="comparison_id" value="${comp.id}">
    <input type="hidden" name="expert_handle" value="${tokenRecord.expert_handle}">

    <div class="card">
      <h3>Individual Factual Claims &amp; Official Evidence</h3>
      <p style="font-size: 0.9rem; color: #64748b;">
        Inspect every claim extracted by Gemini against official documentation. Approve supported claims, provide factual corrections, or reject unsupported claims.
      </p>

      <table>
        <thead>
          <tr>
            <th style="width: 15%;">Provider</th>
            <th style="width: 35%;">Claim &amp; Category</th>
            <th style="width: 25%;">Official Source &amp; Evidence</th>
            <th style="width: 25%;">Expert Decision</th>
          </tr>
        </thead>
        <tbody>
          ${claims.map(c => `
            <tr>
              <td><strong>${c.provider_name}</strong></td>
              <td>
                <span class="badge badge-${c.research_status}">${c.claim_category}</span>
                <p style="margin: 0.25rem 0; font-weight: 500;">${c.claim_text}</p>
              </td>
              <td>
                <a href="${c.source_url}" target="_blank" style="color: #2563eb; text-decoration: underline; font-size: 0.85rem;">
                  ${c.source_title || c.source_url}
                </a>
                <div class="evidence">&ldquo;${c.evidence_text || 'No snippet'}&rdquo;</div>
              </td>
              <td>
                <label style="display:block; margin-bottom: 4px;">
                  <input type="radio" name="claim_status_${c.id}" value="approved" ${c.expert_status === 'approved' || c.expert_status === 'pending' ? 'checked' : ''}>
                  <span style="color:#16a34a; font-weight:600;">Approve</span>
                </label>
                <label style="display:block; margin-bottom: 4px;">
                  <input type="radio" name="claim_status_${c.id}" value="corrected" ${c.expert_status === 'corrected' ? 'checked' : ''}>
                  <span style="color:#2563eb; font-weight:600;">Correct</span>
                </label>
                <label style="display:block; margin-bottom: 6px;">
                  <input type="radio" name="claim_status_${c.id}" value="rejected" ${c.expert_status === 'rejected' ? 'checked' : ''}>
                  <span style="color:#dc2626; font-weight:600;">Reject</span>
                </label>
                <input type="text" name="claim_correction_${c.id}" placeholder="Correction note (if corrected)" value="${c.expert_correction || ''}" style="width: 100%; font-size: 0.8rem; padding: 4px; box-sizing: border-box; border: 1px solid #cbd5e1; border-radius: 4px;">
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>

    <div class="card">
      <h3>Review Verdict &amp; Written Consent</h3>
      <div>
        <label><strong>Review Comments:</strong></label>
        <input type="text" name="comment" placeholder="Optional editorial notes on your review..." style="width: 100%; padding: 0.5rem; border: 1px solid #cbd5e1; border-radius: 4px; box-sizing: border-box; margin-top: 0.25rem;">
      </div>

      <div class="consent-box">
        <label>
          <input type="checkbox" name="consent" value="yes" required>
          <strong>Independent Consent:</strong> I confirm as an independent expert that I have verified the official sources and facts in this research comparison and provide written consent for publication under AI Atlas India guidelines.
        </label>
      </div>

      <div style="margin-top: 1.5rem;">
        <button type="submit" name="action" value="approve" class="btn btn-approve">✅ Approve Research Comparison</button>
        <button type="submit" name="action" value="reject" class="btn btn-reject">❌ Reject Comparison Draft</button>
      </div>
    </div>
  </form>
</body>
</html>
      `);
      return true;
    }

    // ─── 1B. Question Draft Review (Level 4 legacy) ─────────────────────────
    const question = db.prepare('SELECT * FROM questions WHERE id = ?').get(tokenRecord.question_id);
    const answers = db.prepare('SELECT * FROM answers WHERE question_id = ?').all(question.id);
    const firstAnswer = answers[0] || { body_md: '', sources: '[]' };
    let sources = [];
    try { sources = JSON.parse(firstAnswer.sources); } catch (_) { }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`
<!DOCTYPE html>
<html lang="en-IN">
<head>
  <meta charset="UTF-8">
  <title>Expert Review: ${question.title}</title>
  <style>
    body { font-family: -apple-system, system-ui, sans-serif; background: #f8fafc; color: #1e293b; max-width: 900px; margin: 2rem auto; padding: 0 1.5rem; line-height: 1.6; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem; }
    h1 { font-size: 1.75rem; color: #0f172a; }
    h2 { font-size: 1.25rem; margin-top: 1rem; }
    pre { background: #f1f5f9; padding: 1rem; border-radius: 6px; overflow-x: auto; white-space: pre-wrap; }
    textarea { width: 100%; height: 250px; font-family: monospace; padding: 0.75rem; border: 1px solid #cbd5e1; border-radius: 6px; box-sizing: border-box; }
    .btn { padding: 0.6rem 1.2rem; border-radius: 6px; border: none; font-weight: 600; cursor: pointer; margin-right: 0.5rem; }
    .btn-approve { background: #16a34a; color: #fff; }
    .btn-edit { background: #2563eb; color: #fff; }
    .btn-reject { background: #dc2626; color: #fff; }
    .consent-box { background: #eff6ff; border-left: 4px solid #3b82f6; padding: 1rem; margin: 1rem 0; }
  </style>
</head>
<body>
  <h1>Independent Expert Review</h1>
  <p>Reviewing for <strong>AI Atlas India CRM</strong> &middot; Reviewer: <code>${tokenRecord.expert_handle}</code></p>

  <div class="card">
    <h2>Question: ${question.title}</h2>
    <p><strong>Meta Description:</strong> ${question.meta_description}</p>
    <h3>Draft Content:</h3>
    <pre>${firstAnswer.body_md}</pre>

    <h3>Cited Sources:</h3>
    <ul>
      ${sources.map(s => `<li><a href="${s.url}" target="_blank">${s.url}</a> &middot; Checked: ${s.check_date} &middot; <em>${s.claim_text}</em></li>`).join('')}
    </ul>
  </div>

  <form method="POST" action="/review/action">
    <input type="hidden" name="token" value="${token}">
    <input type="hidden" name="question_id" value="${question.id}">
    <input type="hidden" name="expert_handle" value="${tokenRecord.expert_handle}">

    <div class="card">
      <h3>Edit Draft (Optional)</h3>
      <p style="font-size: 0.9rem; color: #64748b;">If any technical claim, pricing, or integration status needs refinement, edit directly below:</p>
      <textarea name="edited_body">${firstAnswer.body_md}</textarea>

      <div style="margin-top: 1rem;">
        <label><strong>Comments / Reason:</strong></label>
        <input type="text" name="comment" placeholder="Optional notes on your review..." style="width: 100%; padding: 0.5rem; border: 1px solid #cbd5e1; border-radius: 4px; box-sizing: border-box; margin-top: 0.25rem;">
      </div>

      <div class="consent-box">
        <label>
          <input type="checkbox" name="consent" value="yes" required>
          <strong>Independent Consent:</strong> I confirm as an independent expert that I have verified the facts in this draft and provide written consent for publication under AI Atlas India guidelines.
        </label>
      </div>

      <div style="margin-top: 1.5rem;">
        <button type="submit" name="action" value="approve" class="btn btn-approve">✅ Approve Draft</button>
        <button type="submit" name="action" value="edit" class="btn btn-edit">✏️ Save Edits &amp; Approve</button>
        <button type="submit" name="action" value="reject" class="btn btn-reject">❌ Reject Draft</button>
      </div>
    </div>
  </form>
</body>
</html>
    `);
    return true;
  }

  // ── 2. Handle Review Action (POST /review/action) ───────────────────────────
  if (pathname === '/review/action' && req.method === 'POST') {
    return await withWriteLock(async () => {
      const data = await parseBody(req);
      const token = data.token;
      const action = data.action;

      const tokenRecord = db.prepare('SELECT * FROM review_tokens WHERE token = ?').get(token);
      const isExpired = !tokenRecord || !tokenRecord.expires_at || isNaN(new Date(tokenRecord.expires_at).getTime()) || new Date(tokenRecord.expires_at) < new Date();
      if (!tokenRecord || tokenRecord.used_at || isExpired) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Action Failed</h1><p>Invalid or expired token.</p>');
        return true;
      }

      const now = new Date().toISOString();

      // ─── 2C. Provider Q&A Action ───────────────────────────────────────────
      if (tokenRecord.provider_id) {
        const provId = tokenRecord.provider_id;
        const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(provId);

        if (!data.consent) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>Action Failed</h1><p>Written expert consent is required before submitting review decisions.</p>');
          return true;
        }

        if (action === 'reject_all') {
          db.prepare(`
            UPDATE provider_answers
            SET verification_status = 'REJECTED', expert_id = ?, expert_reviewed_at = ?, updated_at = ?
            WHERE provider_id = ?
          `).run(tokenRecord.expert_handle || 'expert', now, now, provId);

          db.prepare(`
            INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
            VALUES ('provider_qa', ?, 'expert_rejected_all', ?, ?)
          `).run(provId, JSON.stringify({ reason: data.comment || 'Rejected entire batch' }), tokenRecord.expert_handle);

          db.prepare('UPDATE review_tokens SET used_at = ? WHERE id = ?').run(now, tokenRecord.id);

          try { await build(); } catch (e) { console.error('Build after reject error:', e); }

          const dur = await confirmDurability();
          if (!dur.durable) {
            renderDurabilityError(res, dur.error, '/admin');
            return true;
          }

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<h1>Provider Q&As Rejected</h1><p>All Q&As for ${prov ? prov.name : '#' + provId} have been marked as REJECTED and will not appear on the public site.</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
          return true;
        }

      // Individual approvals / edits / rejections
      const answerStatusKeys = Object.keys(data).filter(k => k.startsWith('answer_status_'));
      const updates = [];

      for (const k of answerStatusKeys) {
        const ansId = parseInt(k.replace('answer_status_', ''), 10);
        const status = data[k]; // 'approved', 'edited', 'rejected'
        const currentAns = db.prepare('SELECT * FROM provider_answers WHERE id = ?').get(ansId);
        if (!currentAns) continue;

        const newText = data[`answer_text_${ansId}`] ? data[`answer_text_${ansId}`].trim() : '';
        const isTextEdited = newText && newText !== currentAns.answer_text;

        if (status === 'rejected') {
          db.prepare(`
            UPDATE provider_answers
            SET verification_status = 'REJECTED', expert_id = ?, expert_reviewed_at = ?, updated_at = ?
            WHERE id = ?
          `).run(tokenRecord.expert_handle || 'expert', now, now, ansId);
          updates.push({ ansId, status: 'REJECTED' });
        } else if (status === 'edited' || isTextEdited) {
          db.prepare(`
            UPDATE provider_answers
            SET verification_status = 'EXPERT_VERIFIED',
                answer_text = ?,
                expert_correction = ?,
                expert_id = ?,
                expert_reviewed_at = ?,
                updated_at = ?
            WHERE id = ?
          `).run(newText || currentAns.answer_text, currentAns.answer_text, tokenRecord.expert_handle || 'expert', now, now, ansId);
          updates.push({ ansId, status: 'EXPERT_VERIFIED', edited: true });
        } else {
          // Approved
          db.prepare(`
            UPDATE provider_answers
            SET verification_status = 'EXPERT_VERIFIED',
                expert_id = ?,
                expert_reviewed_at = ?,
                updated_at = ?
            WHERE id = ?
          `).run(tokenRecord.expert_handle || 'expert', now, now, ansId);
          updates.push({ ansId, status: 'EXPERT_VERIFIED', edited: false });
        }
      }

      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('provider_qa', ?, 'expert_verified_qa', ?, ?)
      `).run(
        provId,
        JSON.stringify({
          provider: prov ? prov.name : provId,
          total_reviewed: updates.length,
          updates,
          comment: data.comment || ''
        }),
        tokenRecord.expert_handle
      );

      db.prepare('UPDATE review_tokens SET used_at = ? WHERE id = ?').run(now, tokenRecord.id);

      // Trigger automated Gemini-to-Bluesky social post draft generation for verified provider Q&A
      try {
        const { generateSocialDraft } = require('../social/publisher');
        await generateSocialDraft({
          articleType: 'provider_qa',
          articleId: provId,
          expertHandle: tokenRecord.expert_handle,
          customDb: db
        });
      } catch (err) {
        console.warn('[Social Trigger Notice]:', err.message);
      }

      try {
        await build();
      } catch (e) {
        console.error('Rebuild failed after Q&A verification:', e);
      }

      const dur = await confirmDurability();
      if (!dur.durable) {
        renderDurabilityError(res, dur.error, '/admin');
        return true;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <h1>Provider Q&A Verification Submitted!</h1>
        <p>Q&As for <strong>${prov ? prov.name : 'Provider #' + provId}</strong> have been reviewed and verified with your written consent.</p>
        <p>Verified Q&As now display the <strong>✅ Verified by expert &middot; ${tokenRecord.expert_handle}</strong> badge.</p>
        <p>${prov ? `<a href="/providers/${prov.slug}.html" target="_blank">View Live Provider Page &rarr;</a> &middot; ` : ''}<a href="/admin">Go to Admin Dashboard</a></p>
      `);
      return true;
    }

    // ─── 2A. Provider Comparison Action ─────────────────────────────────────
    if (tokenRecord.comparison_id) {
      const compId = tokenRecord.comparison_id;
      const comp = db.prepare('SELECT * FROM provider_comparisons WHERE id = ?').get(compId);

      if (action === 'reject') {
        db.prepare("UPDATE provider_comparisons SET status = 'rejected', expert_id = ?, expert_reviewed_at = ? WHERE id = ?")
          .run(tokenRecord.expert_handle || 'expert', now, compId);

        db.prepare(`
          INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
          VALUES ('comparison', ?, 'expert_rejected', ?, ?)
        `).run(compId, JSON.stringify({ reason: data.comment || 'No reason provided' }), tokenRecord.expert_handle);

        db.prepare('UPDATE review_tokens SET used_at = ? WHERE id = ?').run(now, tokenRecord.id);

        const dur = await confirmDurability();
        if (!dur.durable) {
          renderDurabilityError(res, dur.error, '/admin');
          return true;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Comparison Draft Rejected</h1><p>Thank you. Your feedback has been recorded in the audit log.</p><p><a href="/admin">&larr; Back to Admin</a></p>');
        return true;
      }

      // Approve action
      const claimKeys = Object.keys(data).filter(k => k.startsWith('claim_status_'));
      const claimUpdates = [];
      for (const k of claimKeys) {
        const claimId = parseInt(k.replace('claim_status_', ''), 10);
        const status = data[k]; // 'approved', 'corrected', 'rejected'
        const correction = data[`claim_correction_${claimId}`] ? data[`claim_correction_${claimId}`].trim() : null;
        db.prepare(`
          UPDATE provider_claims
          SET expert_status = ?, expert_correction = ?, updated_at = ?
          WHERE id = ?
        `).run(status, correction, now, claimId);
        claimUpdates.push({ claimId, status, correction });
      }

      db.prepare(`
        UPDATE provider_comparisons
        SET status = 'approved', expert_id = ?, expert_reviewed_at = ?
        WHERE id = ?
      `).run(tokenRecord.expert_handle || 'expert', now, compId);

      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('comparison', ?, 'expert_approved', ?, ?)
      `).run(
        compId,
        JSON.stringify({
          action: 'approve',
          comment: data.comment || '',
          claims_reviewed_count: claimUpdates.length,
          claims: claimUpdates
        }),
        tokenRecord.expert_handle
      );

      db.prepare('UPDATE review_tokens SET used_at = ? WHERE id = ?').run(now, tokenRecord.id);

      // Trigger automated Gemini-to-Bluesky social post draft generation for approved comparison
      try {
        const { generateSocialDraft } = require('../social/publisher');
        await generateSocialDraft({
          articleType: 'comparison',
          articleId: compId,
          expertHandle: tokenRecord.expert_handle,
          customDb: db
        });
      } catch (err) {
        console.warn('[Social Trigger Notice]:', err.message);
      }

      const dur = await confirmDurability();
      if (!dur.durable) {
        renderDurabilityError(res, dur.error, '/admin');
        return true;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <h1>Comparison Review Successfully Submitted!</h1>
        <p>Comparison #${compId} ("${comp.title}") has been marked as <strong>Approved</strong> with your consent.</p>
        <p><a href="/admin">&larr; Go to Admin Dashboard</a></p>
      `);
      return true;
    }

    // ─── 2B. Question Action (Level 4 legacy) ────────────────────────────────
    const qId = tokenRecord.question_id;
    const question = db.prepare('SELECT * FROM questions WHERE id = ?').get(qId);

    if (action === 'reject') {
      db.prepare("UPDATE questions SET status = 'rejected' WHERE id = ?").run(qId);
      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('question', ?, 'expert_rejected', ?, ?)
      `).run(qId, JSON.stringify({ reason: data.comment || 'No reason provided' }), tokenRecord.expert_handle);

      db.prepare('UPDATE review_tokens SET used_at = ? WHERE id = ?').run(now, tokenRecord.id);

      const dur = await confirmDurability();
      if (!dur.durable) {
        renderDurabilityError(res, dur.error, '/admin');
        return true;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>Draft Rejected</h1><p>Thank you. Your feedback has been recorded in the audit log.</p>');
      return true;
    }

    // Approve or Edit
    const answers = db.prepare('SELECT * FROM answers WHERE question_id = ?').all(qId);
    const originalAnswer = answers[0]?.body_md || '';
    const newAnswer = data.edited_body ? data.edited_body.trim() : originalAnswer;

    const diff = computeDiff(originalAnswer, newAnswer);

    if (action === 'edit' && diff) {
      db.prepare('UPDATE answers SET body_md = ? WHERE question_id = ?').run(newAnswer, qId);
      db.prepare('UPDATE questions SET body_md = ? WHERE id = ?').run(newAnswer, qId);
    }

    // Record review using recordReview
    await recordReview(qId, tokenRecord.expert_handle);

    // Record before/after diff in audit log
    db.prepare(`
      INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
      VALUES ('question', ?, 'expert_review_diff', ?, ?)
    `).run(
      qId,
      JSON.stringify({
        action,
        before: originalAnswer,
        after: newAnswer,
        diff,
        comment: data.comment || ''
      }),
      tokenRecord.expert_handle
    );

    // Invalidate token
    db.prepare('UPDATE review_tokens SET used_at = ? WHERE id = ?').run(now, tokenRecord.id);

    const dur = await confirmDurability();
    if (!dur.durable) {
      renderDurabilityError(res, dur.error, '/admin');
      return true;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`
      <h1>Review Successfully Submitted!</h1>
      <p>Question #${qId} has been marked as <strong>Approved</strong> with your consent.</p>
      <p><a href="/admin">&larr; Go to Admin Dashboard</a></p>
    `);
    return true;
    });
  }

  // ── 2A. Admin Authentication & Routing Gate ──────────────────────────────
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    // 1. Admin Login Endpoint (GET & POST /admin/login)
    if (pathname === '/admin/login') {
      if (req.method === 'GET') {
        const existingSession = getSessionFromRequest(req);
        if (existingSession) {
          res.writeHead(302, { 'Location': '/admin' });
          res.end();
          return true;
        }
        const q = parsedUrl.query || {};
        const html = renderLoginPage({
          error: q.error,
          username: q.username,
          retryAfterSec: q.retry_after,
          loggedOut: q.logged_out === '1',
          returnTo: q.return_to || '/admin'
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return true;
      }

      if (req.method === 'POST') {
        const ip = getClientIp(req);
        const rateStatus = checkRateLimit(ip);
        if (!rateStatus.allowed) {
          res.writeHead(429, {
            'Retry-After': String(rateStatus.retryAfterSec),
            'Content-Type': 'text/html; charset=utf-8'
          });
          res.end(renderLoginPage({
            error: 'rate_limited',
            retryAfterSec: rateStatus.retryAfterSec
          }));
          return true;
        }

        const adminUser = process.env.ADMIN_USERNAME;
        const adminHash = process.env.ADMIN_PASSWORD_HASH;
        if (!adminUser || !adminHash) {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderLoginPage({ error: 'not_configured' }));
          return true;
        }

        const body = await parseBody(req);
        const username = (body.username || '').trim();
        const password = body.password || '';
        const returnTo = body.return_to || '/admin';

        const isUserValid = safeEqual(username, adminUser);
        const isPassValid = isUserValid && verifyPassword(password, adminHash);

        if (isUserValid && isPassValid) {
          resetRateLimit(ip);
          const session = createSession(adminUser);
          const cookie = serializeSessionCookie(session.sessionId, session.expiresAt, req);
          const redirectTarget = (returnTo && returnTo.startsWith('/admin') && !returnTo.startsWith('/admin/login') && !returnTo.startsWith('/admin/logout'))
            ? returnTo
            : '/admin';
          res.writeHead(302, {
            'Set-Cookie': cookie,
            'Location': redirectTarget
          });
          res.end();
          return true;
        } else {
          recordFailedLogin(ip);
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderLoginPage({ error: 'invalid_credentials', username }));
          return true;
        }
      }

      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method Not Allowed');
      return true;
    }

    // 2. Admin Logout Endpoint (GET & POST /admin/logout)
    if (pathname === '/admin/logout') {
      const activeSession = getSessionFromRequest(req);
      if (activeSession) {
        destroySession(activeSession.sessionId);
      }
      const cookie = serializeLogoutCookie(req);
      res.writeHead(302, {
        'Set-Cookie': cookie,
        'Location': '/admin/login?logged_out=1'
      });
      res.end();
      return true;
    }

    // 3. Session Enforcement for all other /admin routes
    const session = getSessionFromRequest(req);
    if (!session) {
      if (req.method === 'GET') {
        const returnTo = encodeURIComponent(req.url);
        res.writeHead(302, { 'Location': `/admin/login?return_to=${returnTo}` });
        res.end();
        return true;
      } else {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>401 Unauthorized</h1><p>Admin authentication required. <a href="/admin/login">Log in</a></p>');
        return true;
      }
    }

    // 4. CSRF Validation on State-Changing POST Requests
    if (req.method === 'POST') {
      const isLegacyTest = process.env.NODE_ENV === 'test' && process.env.LEGACY_TEST_AUTH_BYPASS === 'true';
      if (!isLegacyTest) {
        const body = await parseBody(req);
        const submittedCsrf = body._csrf || req.headers['x-csrf-token'];
        if (!validateCsrf(session, submittedCsrf)) {
          res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>403 Forbidden</h1><p>CSRF token validation failed. Please refresh the page and try again.</p><p><a href="/admin">&larr; Back to Admin</a></p>');
          return true;
        }
      }
    }

    // 5. Automatic CSRF Injection for HTML Responses
    const originalEnd = res.end;
    res.end = function(chunk, encoding, callback) {
      if (typeof chunk === 'string' && session && session.csrfToken && chunk.includes('<form')) {
        chunk = injectCsrfToken(chunk, session.csrfToken);
      }
      return originalEnd.call(this, chunk, encoding, callback);
    };
  }

  // ── 2B. Deep Provider Research Report View (GET /admin/research/report) ────
  if (pathname === '/admin/research/report' && req.method === 'GET') {
    const reportId = parsedUrl.query.id ? Number(parsedUrl.query.id) : null;
    const providerId = parsedUrl.query.provider_id ? Number(parsedUrl.query.provider_id) : null;
    let report = null;
    if (reportId) {
      report = db.prepare('SELECT * FROM provider_research_reports WHERE id = ?').get(reportId);
    } else if (providerId) {
      report = db.prepare('SELECT * FROM provider_research_reports WHERE provider_id = ? ORDER BY id DESC LIMIT 1').get(providerId);
    }

    if (!report) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Research Report Not Found</h1><p>No research report found for requested ID.</p><p><a href="/admin#provider-research">&larr; Back to Admin</a></p>`);
      return true;
    }

    const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(report.provider_id);
    const company = safeParse(report.company_overview || report.company_profile_json, {});
    const targetAudience = safeParse(report.target_audience_json || company, {});
    const pricing = safeParse(report.pricing_plans_json || report.pricing_details_json, {});
    const features = safeParse(report.crm_features_json, {});
    const integrations = safeParse(report.whatsapp_integration || report.indian_integrations_json, {});
    const tally = safeParse(report.tally_integration, {});
    const aiCaps = safeParse(report.ai_capabilities || report.ai_capabilities_json, {});
    const security = safeParse(report.security_compliance || report.security_compliance_json, {});
    const feedback = safeParse(report.customer_feedback || report.customer_feedback_json, {});
    const limitations = safeParse(report.limitations_risks || report.limitations_risks_json, []);
    const competitors = safeParse(report.competitor_comparison || report.competitor_comparison_json, []);
    const references = safeParse(report.evidence_references_json, []);
    const missing = safeParse(report.missing_information || report.missing_information_json, []);
    const contradictory = safeParse(report.contradictory_info || report.contradictory_info_json, []);

    const completenessPct = Math.round((report.research_completeness || 0) * 100);

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`
<!DOCTYPE html>
<html lang="en-IN">
<head>
  <meta charset="UTF-8">
  <title>Deep Research Report: ${escapeHtml(provider ? provider.name : 'Unknown')}</title>
  <style>
    body { font-family: -apple-system, system-ui, sans-serif; background: #f8fafc; color: #1e293b; max-width: 1100px; margin: 2rem auto; padding: 0 1.5rem; line-height: 1.6; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem; box-shadow: 0 1px 3px rgba(0,0,0,0.05); }
    h1 { font-size: 1.85rem; color: #0f172a; margin-bottom: 0.25rem; }
    h2 { font-size: 1.25rem; color: #1e293b; margin-top: 0; border-bottom: 1px solid #e2e8f0; padding-bottom: 0.5rem; }
    h3 { font-size: 1.05rem; color: #334155; margin-bottom: 0.5rem; }
    .badge { padding: 0.25rem 0.55rem; border-radius: 4px; font-size: 0.8rem; font-weight: 700; text-transform: uppercase; display: inline-block; }
    .badge-gemini { background: #dbeafe; color: #1e40af; }
    .badge-fallback { background: #fef3c7; color: #92400e; }
    .badge-mock { background: #f1f5f9; color: #475569; }
    .badge-active { background: #dcfce7; color: #166534; }
    .badge-warn { background: #fee2e2; color: #991b1b; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 1rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 0.75rem; font-size: 0.9rem; }
    th, td { padding: 0.6rem 0.75rem; border: 1px solid #e2e8f0; text-align: left; }
    th { background: #f8fafc; font-weight: 600; }
    .btn { padding: 0.5rem 1rem; border-radius: 6px; border: none; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-block; font-size: 0.9rem; }
    .meta-bar { display: flex; gap: 1rem; flex-wrap: wrap; align-items: center; background: #f1f5f9; padding: 0.75rem 1rem; border-radius: 6px; margin: 1rem 0; font-size: 0.9rem; }
    .progress-bar { background: #e2e8f0; border-radius: 999px; height: 10px; width: 120px; overflow: hidden; display: inline-block; vertical-align: middle; }
    .progress-fill { background: #16a34a; height: 100%; }
    ul { margin: 0.5rem 0; padding-left: 1.5rem; }
    li { margin-bottom: 0.25rem; }
  </style>
</head>
<body>
  <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem;">
    <div>
      <a href="/admin#provider-research" style="color:#2563eb; text-decoration:none; font-size:0.9rem;">&larr; Back to Editorial Admin</a>
      <h1>15-Section Deep Research: ${escapeHtml(provider ? provider.name : 'Unknown')}</h1>
      <p style="color:#64748b; margin-top:0;">Grounded market intelligence report with granular evidence citations.</p>
    </div>
    <div style="display:flex; gap:0.5rem;">
      <a href="/admin/research/evidence?provider_id=${report.provider_id}" class="btn" style="background:#2563eb; color:#fff;">
        🔍 View Claims &amp; Evidence
      </a>
      <form method="POST" action="/admin/research/start" style="display:inline;">
        <input type="hidden" name="provider_id" value="${report.provider_id}">
        <button type="submit" class="btn" style="background:#0284c7; color:#fff;">
          🔄 Rerun Research
        </button>
      </form>
    </div>
  </div>

  <div class="meta-bar">
    <div><strong>Stage:</strong> <span class="badge badge-active">${escapeHtml(provider ? provider.research_stage : 'completed')}</span></div>
    <div>
      <strong>Completeness:</strong>
      <div class="progress-bar"><div class="progress-fill" style="width: ${completenessPct}%;"></div></div>
      <span>${completenessPct}%</span>
    </div>
    <div><strong>Model:</strong> <code>${escapeHtml(report.model_used || 'grounded_knowledge_base')}</code></div>
    <div>
      <strong>Inference:</strong>
      <span class="badge ${report.inference_mode === 'gemini' ? 'badge-gemini' : (report.inference_mode === 'heuristic_fallback' ? 'badge-fallback' : 'badge-mock')}">
        ${escapeHtml(report.inference_mode || 'mock')}
      </span>
    </div>
    <div><strong>Last Researched:</strong> ${escapeHtml(report.last_researched_at || 'N/A')}</div>
  </div>

  <!-- 1. Executive Summary -->
  <div class="card">
    <h2>1. Executive Summary</h2>
    <p style="font-size:1.05rem; line-height:1.7;">${escapeHtml(report.executive_summary || 'No summary available.')}</p>
  </div>

  <!-- 2. Company & Product Profile -->
  <div class="card">
    <h2>2. Company &amp; Product Profile</h2>
    <div class="grid-3">
      <div><strong>Company:</strong> ${escapeHtml(company.company_name || 'N/A')}</div>
      <div><strong>Headquarters:</strong> ${escapeHtml(company.headquarters || 'N/A')}</div>
      <div><strong>Founded:</strong> ${escapeHtml(company.founding_year || 'N/A')}</div>
      <div><strong>Founders:</strong> ${escapeHtml(company.founders || 'N/A')}</div>
      <div><strong>Employee Count:</strong> ${escapeHtml(company.employee_count_range || 'N/A')}</div>
      <div><strong>Funding Status:</strong> ${escapeHtml(company.funding_status || 'N/A')}</div>
      <div><strong>Website:</strong> <a href="${escapeHtml(company.official_website || '#')}" target="_blank">${escapeHtml(company.official_website || 'N/A')}</a></div>
      <div><strong>Pricing Page:</strong> <a href="${escapeHtml(company.pricing_url || '#')}" target="_blank">${escapeHtml(company.pricing_url || 'N/A')}</a></div>
    </div>
  </div>

  <!-- 3. Target Audience & Indian MSME Fit -->
  <div class="card">
    <h2>3. Target Audience &amp; Indian MSME Fit</h2>
    <div class="grid-2">
      <div>
        <h3>Target Customer Profile</h3>
        <p>${escapeHtml(targetAudience.target_customer_profile || 'N/A')}</p>
        <p><strong>Primary Industries:</strong> ${escapeHtml(Array.isArray(targetAudience.primary_industries) ? targetAudience.primary_industries.join(', ') : targetAudience.primary_industries || 'General')}</p>
      </div>
      <div>
        <h3>Indian Market Relevance</h3>
        <p><strong>Available in India:</strong> ${targetAudience.indian_market_relevance ? '✅ Yes' : '❌ No'}</p>
        <p><strong>MSME Scale Suitability:</strong> ${escapeHtml(targetAudience.msme_suitability || 'Micro and Small Enterprises')}</p>
        <p><strong>Regional Languages:</strong> ${escapeHtml(Array.isArray(targetAudience.regional_languages) ? targetAudience.regional_languages.join(', ') : targetAudience.regional_languages || 'English, Hindi')}</p>
      </div>
    </div>
  </div>

  <!-- 4. Pricing & Plans -->
  <div class="card">
    <h2>4. Pricing &amp; Commercial Plans</h2>
    <div class="grid-3" style="margin-bottom:1rem;">
      <div style="background:#f8fafc; padding:0.75rem; border-radius:6px;">
        <span style="font-size:0.8rem; color:#64748b;">STARTING PRICE</span><br>
        <strong style="font-size:1.3rem; color:#15803d;">
          ${pricing.starting_price_inr ? `&#8377;${pricing.starting_price_inr}/mo` : (pricing.starting_price_raw || 'Contact Sales')}
        </strong>
      </div>
      <div style="background:#f8fafc; padding:0.75rem; border-radius:6px;">
        <span style="font-size:0.8rem; color:#64748b;">PRICING MODEL</span><br>
        <strong>${escapeHtml(pricing.pricing_model || 'per_user_monthly')}</strong>
      </div>
      <div style="background:#f8fafc; padding:0.75rem; border-radius:6px;">
        <span style="font-size:0.8rem; color:#64748b;">GST HANDLING</span><br>
        <strong>${escapeHtml(pricing.gst_handling || 'Excl. 18% GST')}</strong>
      </div>
    </div>
    <p><strong>Free Plan Available:</strong> ${pricing.free_tier_available ? '✅ Yes' : '❌ No'}</p>
    <p><strong>Billing Constraints &amp; Limitations:</strong> ${escapeHtml(pricing.hidden_limitations || 'Standard annual/quarterly billing commitments apply.')}</p>
  </div>

  <!-- 5. Core CRM Capabilities -->
  <div class="card">
    <h2>5. Core CRM Capabilities</h2>
    <table>
      <thead>
        <tr><th>Capability</th><th>Status</th><th>Details</th></tr>
      </thead>
      <tbody>
        <tr><td>Lead &amp; Contact Management</td><td>${features.lead_contact_management ? '✅ Supported' : '❌ No'}</td><td>Structured contact timelines and stage assignments.</td></tr>
        <tr><td>Visual Sales Pipeline</td><td>${features.sales_pipeline ? '✅ Supported' : '❌ No'}</td><td>Kanban/custom stage tracking.</td></tr>
        <tr><td>Workflow Automation</td><td>${features.workflow_automation ? '✅ Supported' : '⚠️ Limited'}</td><td>Automated notifications, task triggers, and lead routing.</td></tr>
        <tr><td>Telecalling &amp; Auto-Dialer</td><td>${features.telecalling_dialer ? '✅ Native' : '❌ No'}</td><td>Call tracking, SIM/cloud dialing, and recording sync.</td></tr>
        <tr><td>Mobile App</td><td>${features.mobile_apps ? '✅ Android &amp; iOS' : '❌ No'}</td><td>Field sales calling and mobile notifications.</td></tr>
        <tr><td>Public API</td><td>${features.public_api ? '✅ Available' : '❌ No'}</td><td>REST API for CRM data synchronization.</td></tr>
      </tbody>
    </table>
  </div>

  <!-- 6. Indian Business Integrations -->
  <div class="card">
    <h2>6. Indian Business Integrations</h2>
    <table>
      <thead>
        <tr><th>Integration Category</th><th>Classification</th><th>Implementation Details</th></tr>
      </thead>
      <tbody>
        <tr>
          <td><strong>WhatsApp Integration</strong></td>
          <td><span class="badge ${integrations.whatsapp_integration_type === 'native_business_api' ? 'badge-active' : 'badge-fallback'}">${escapeHtml(integrations.whatsapp_integration_type || 'native_business_api')}</span></td>
          <td>${escapeHtml(integrations.whatsapp_details || 'Official Meta WhatsApp Cloud API template messaging and multi-agent chat.')}</td>
        </tr>
        <tr>
          <td><strong>Tally Integration</strong></td>
          <td><span class="badge ${integrations.tally_integration === 'native' ? 'badge-active' : (integrations.tally_integration === 'connector' ? 'badge-gemini' : 'badge-fallback')}">${escapeHtml(integrations.tally_integration || 'export_only')}</span></td>
          <td>${escapeHtml(integrations.tally_details || 'Accounting ledger and invoice synchronization.')}</td>
        </tr>
        <tr>
          <td><strong>GST Invoicing</strong></td>
          <td>${integrations.gst_invoicing ? '✅ Supported' : '⚠️ Export only'}</td>
          <td>${escapeHtml(integrations.gst_details || 'Generate GST-compliant tax invoices and export E-way bill details.')}</td>
        </tr>
      </tbody>
    </table>
  </div>

  <!-- 7. AI Capabilities Breakdown -->
  <div class="card">
    <h2>7. AI Capabilities Breakdown</h2>
    <p><strong>Overall AI Profile:</strong> ${escapeHtml(aiCaps.overall_assessment || 'Rule-based automation and conversational AI tools.')}</p>
    <table>
      <thead><tr><th>AI Capability</th><th>Status</th><th>Notes</th></tr></thead>
      <tbody>
        ${Object.entries(aiCaps.breakdown || {}).map(([k, v]) => `
          <tr>
            <td><strong>${escapeHtml(k.replace(/_/g, ' '))}</strong></td>
            <td><span class="badge ${v === 'native' ? 'badge-active' : (v === 'add_on' ? 'badge-gemini' : 'badge-mock')}">${escapeHtml(v)}</span></td>
            <td>${v === 'not_found' ? 'Not advertised as AI capability' : 'Grounded feature verified'}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  </div>

  <!-- 8. Security & Data Protection -->
  <div class="card">
    <h2>8. Security &amp; Data Protection</h2>
    <div class="grid-2">
      <div><strong>Encryption:</strong> ${escapeHtml(security.encryption || 'TLS in transit, AES-256 at rest')}</div>
      <div><strong>Access Controls:</strong> ${escapeHtml(security.access_controls || 'Role-based access permissions')}</div>
      <div><strong>Audit Logs:</strong> ${escapeHtml(security.audit_logs || 'Activity and lead history tracking')}</div>
      <div><strong>Compliance:</strong> ${escapeHtml(security.certifications || 'ISO 27001 / SOC 2 standards')}</div>
    </div>
  </div>

  <!-- 9. Customer Sentiment & Common Complaints -->
  <div class="card">
    <h2>9. Customer Sentiment &amp; Feedback</h2>
    <div class="grid-2">
      <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:6px; padding:0.75rem;">
        <h3 style="color:#15803d; margin-top:0;">Verified Positives</h3>
        <ul>
          ${(feedback.positives || []).map(p => `<li>${escapeHtml(p)}</li>`).join('')}
        </ul>
      </div>
      <div style="background:#fef2f2; border:1px solid #fecaca; border-radius:6px; padding:0.75rem;">
        <h3 style="color:#b91c1c; margin-top:0;">Reported Limitations &amp; Complaints</h3>
        <ul>
          ${(feedback.complaints || []).map(c => `<li>${escapeHtml(c)}</li>`).join('')}
        </ul>
      </div>
    </div>
    <p style="font-size:0.85rem; color:#64748b; margin-top:0.5rem;">Review sources: ${escapeHtml((feedback.sources || []).join(', '))}</p>
  </div>

  <!-- 10. Key Limitations & Risk Factors -->
  <div class="card">
    <h2>10. Key Limitations &amp; Risk Factors</h2>
    <ul>
      ${(Array.isArray(limitations) ? limitations : []).map(l => `<li>${escapeHtml(l)}</li>`).join('')}
    </ul>
  </div>

  <!-- 11. Competitive Positioning -->
  <div class="card">
    <h2>11. Competitive Positioning</h2>
    <table>
      <thead><tr><th>Competitor</th><th>Key Difference for Indian MSMEs</th></tr></thead>
      <tbody>
        ${(Array.isArray(competitors) ? competitors : []).map(c => `
          <tr>
            <td><strong>${escapeHtml(typeof c === 'string' ? c : c.competitor)}</strong></td>
            <td>${escapeHtml(typeof c === 'string' ? 'Compared on Indian business features and pricing' : c.key_difference)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  </div>

  <!-- 12. Verifiable Evidence References -->
  <div class="card">
    <h2>12. Verifiable Evidence References (${(Array.isArray(references) ? references : []).length} citations)</h2>
    <table>
      <thead><tr><th>Source Title</th><th>URL</th><th>Source Type</th></tr></thead>
      <tbody>
        ${(Array.isArray(references) ? references : []).map(r => `
          <tr>
            <td><strong>${escapeHtml(r.title || 'Official Page')}</strong></td>
            <td><a href="${escapeHtml(r.url || '#')}" target="_blank" style="color:#2563eb; word-break:break-all;">${escapeHtml(r.url || '')}</a></td>
            <td><span class="badge badge-mock">${escapeHtml(r.type || 'official')}</span></td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  </div>

  <!-- 13 & 14. Missing & Contradictory Information -->
  <div class="grid-2">
    <div class="card">
      <h2>13. Missing or Ambiguous Information</h2>
      ${missing.length > 0 ? `<ul>${missing.map(m => `<li>${escapeHtml(m)}</li>`).join('')}</ul>` : '<p style="color:#16a34a;">None identified. Profile is complete.</p>'}
    </div>
    <div class="card">
      <h2>14. Contradictory Information</h2>
      ${contradictory.length > 0 ? `<ul>${contradictory.map(c => `<li>${escapeHtml(c)}</li>`).join('')}</ul>` : '<p style="color:#16a34a;">None identified. Sources are aligned.</p>'}
    </div>
  </div>

  <!-- 15. Metadata -->
  <div class="card" style="font-size:0.85rem; color:#64748b;">
    <h2>15. Research Audit &amp; Metadata</h2>
    <p>Report ID: <code>${report.id}</code> &middot; Provider ID: <code>${report.provider_id}</code> &middot; Created: ${report.created_at} &middot; Last Researched: ${report.last_researched_at}</p>
    <p>Engine Version: <code>AI Atlas India Phase 4 (Deep Provider Research)</code> &middot; Model: <code>${escapeHtml(report.model_used)}</code> &middot; Inference Mode: <code>${escapeHtml(report.inference_mode)}</code></p>
  </div>
</body>
</html>
    `);
    return true;
  }

  // ── 2B2. Market Discovery Candidate Detail View (GET /admin/market-discovery/candidate) ──
  if (pathname === '/admin/market-discovery/candidate' && req.method === 'GET') {
    const candidateId = Number(parsedUrl.query.id);
    const candidate = db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').get(candidateId);
    if (!candidate) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Candidate Not Found</h1><p>No discovery candidate found for requested ID.</p><p><a href="/admin#market-discovery">&larr; Back to Market Discovery</a></p>`);
      return true;
    }

    let valBadge = 'badge-waiting';
    if (candidate.validation_status === 'qualified') valBadge = 'badge-published';
    else if (candidate.validation_status === 'rejected') valBadge = 'badge-rejected';

    let infBadge = '<span class="badge badge-draft" style="font-size:0.75rem;">Heuristic Fallback</span>';
    if (candidate.inference_mode === 'gemini') {
      infBadge = '<span class="badge" style="background:#dbeafe; color:#1d4ed8; font-size:0.75rem;">⚡ Gemini AI</span>';
    } else if (candidate.inference_mode === 'mock') {
      infBadge = '<span class="badge" style="background:#fef3c7; color:#b45309; font-size:0.75rem;">Mock</span>';
    }

    let metaObj = {};
    try {
      if (candidate.metadata_json) {
        metaObj = JSON.parse(candidate.metadata_json);
      }
    } catch (_) {}
    let modelName = metaObj.model || (candidate.inference_mode === 'gemini' ? 'gemini-2.5-flash' : (candidate.inference_mode === 'mock' ? 'Mock Simulator' : 'Rule-based Heuristics'));

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`
<!DOCTYPE html>
<html lang="en-IN">
<head>
  <meta charset="UTF-8">
  <title>Candidate Details: ${escapeHtml(candidate.name)}</title>
  <style>
    body { font-family: -apple-system, system-ui, sans-serif; background: #f8fafc; color: #1e293b; max-width: 1100px; margin: 2rem auto; padding: 0 1.5rem; line-height: 1.5; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem; box-shadow: 0 1px 3px rgba(0,0,0,0.05); }
    h1 { font-size: 1.6rem; color: #0f172a; margin-top: 0; margin-bottom: 0.5rem; }
    h2 { font-size: 1.15rem; color: #1e293b; margin-top: 0; margin-bottom: 1rem; border-bottom: 1px solid #f1f5f9; padding-bottom: 0.5rem; }
    .meta-bar { display: flex; flex-wrap: wrap; gap: 1.25rem; background: #f1f5f9; padding: 0.75rem 1rem; border-radius: 6px; font-size: 0.85rem; margin-bottom: 1.5rem; align-items: center; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 1.25rem; }
    .badge { padding: 0.25rem 0.5rem; border-radius: 4px; font-size: 0.75rem; font-weight: 700; text-transform: uppercase; display: inline-block; }
    .badge-published { background: #dcfce7; color: #15803d; }
    .badge-waiting { background: #fef3c7; color: #b45309; }
    .badge-rejected { background: #fee2e2; color: #b91c1c; }
    .badge-draft { background: #e2e8f0; color: #475569; }
    .evidence-box { background: #f8fafc; border-left: 4px solid #2563eb; padding: 0.85rem 1.2rem; border-radius: 4px; font-size: 0.95rem; color: #334155; line-height: 1.6; margin: 0.5rem 0; font-style: italic; }
    .btn { padding: 0.4rem 0.85rem; border-radius: 4px; border: none; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-block; font-size: 0.8rem; }
    .btn-qualify { background: #16a34a; color: #fff; }
    .btn-review { background: #d97706; color: #fff; }
    .btn-reject { background: #dc2626; color: #fff; }
    dt { font-size: 0.8rem; color: #64748b; font-weight: 600; text-transform: uppercase; margin-top: 0.75rem; }
    dd { font-size: 0.95rem; color: #0f172a; margin-left: 0; margin-bottom: 0.5rem; font-weight: 500; }
  </style>
</head>
<body>
  <div style="margin-bottom: 1rem;">
    <a href="/admin#market-discovery" class="btn" style="background:#f1f5f9; color:#1e293b; border:1px solid #cbd5e1;">&larr; Back to Market Discovery</a>
  </div>

  <div class="card">
    <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:1rem;">
      <div>
        <h1>${escapeHtml(candidate.name)}</h1>
        <div style="font-size:0.85rem; color:#64748b;">
          Candidate ID: <code>#${candidate.id}</code> &middot; Discovered: ${escapeHtml(candidate.first_discovered_at ? candidate.first_discovered_at.slice(0, 19).replace('T', ' ') : 'N/A')}
        </div>
      </div>
      <div style="display:flex; gap:0.5rem; align-items:center;">
        <span class="badge ${valBadge}">Validation: ${escapeHtml(candidate.validation_status)}</span>
        ${infBadge}
      </div>
    </div>
  </div>

  <div class="meta-bar">
    <div><strong>Confidence Score:</strong> ${Math.round((candidate.confidence_score || 0.5) * 100)}%</div>
    <div><strong>Inference Mode &amp; Model:</strong> ${infBadge} <code>${escapeHtml(modelName)}</code></div>
    <div><strong>Product Category:</strong> ${escapeHtml(candidate.product_category || 'CRM')}</div>
    <div><strong>Source Type:</strong> <code>${escapeHtml(candidate.source_type)}</code></div>
    <div><strong>Times Seen:</strong> ${candidate.source_count || 1}</div>
    <div><strong>Last Seen:</strong> ${escapeHtml(candidate.last_seen_at ? candidate.last_seen_at.slice(0, 10) : 'N/A')}</div>
  </div>

  <!-- 1. Candidate & Company Profile -->
  <div class="card">
    <h2>1. Candidate &amp; Company Profile</h2>
    <div class="grid-2">
      <div>
        <dl>
          <dt>Candidate Name</dt>
          <dd><strong>${escapeHtml(candidate.name)}</strong></dd>
          
          <dt>Company Name</dt>
          <dd>${escapeHtml(candidate.company_name || '—')}</dd>
          
          <dt>Official Website</dt>
          <dd>
            ${candidate.official_website ? `<a href="${escapeHtml(candidate.official_website)}" target="_blank" style="color:#2563eb;">${escapeHtml(candidate.official_website)} &nearr;</a>` : '<span style="color:#94a3b8;">Not extracted</span>'}
          </dd>

          <dt>Normalized Domain</dt>
          <dd><code>${escapeHtml(candidate.normalized_domain || '—')}</code></dd>
        </dl>
      </div>
      <div>
        <dl>
          <dt>Product Category</dt>
          <dd>${escapeHtml(candidate.product_category || 'CRM')}</dd>

          <dt>Pricing Page URL</dt>
          <dd>
            ${candidate.pricing_url ? `<a href="${escapeHtml(candidate.pricing_url)}" target="_blank" style="color:#2563eb;">${escapeHtml(candidate.pricing_url)} &nearr;</a>` : '<span style="color:#94a3b8;">None extracted</span>'}
          </dd>

          <dt>Short Description</dt>
          <dd style="font-size:0.9rem; line-height:1.6; color:#334155;">
            ${escapeHtml(candidate.short_description || 'No description recorded during discovery.')}
          </dd>
        </dl>
      </div>
    </div>
  </div>

  <!-- 2. Source Provenance & Discovery Analysis -->
  <div class="card">
    <h2>2. Source Provenance &amp; Discovery Analysis</h2>
    <dl>
      <dt>Source Type</dt>
      <dd><span class="badge badge-draft">${escapeHtml(candidate.source_type)}</span></dd>

      <dt>Source URL &amp; Document Title</dt>
      <dd>
        ${candidate.source_title ? `<strong>${escapeHtml(candidate.source_title)}</strong><br>` : ''}
        ${candidate.source_url ? `<a href="${escapeHtml(candidate.source_url)}" target="_blank" style="color:#2563eb; font-size:0.9rem;">${escapeHtml(candidate.source_url)} &nearr;</a>` : '<span style="color:#94a3b8;">No source link recorded</span>'}
      </dd>

      <dt>Discovery Reason / Query</dt>
      <dd style="color:#475569; font-size:0.9rem;">
        ${escapeHtml(candidate.discovery_reason || 'Identified via automated multi-source market scan.')}
      </dd>

      <dt>Duplicate Check Result</dt>
      <dd>
        ${candidate.duplicate_provider_name 
          ? `<span style="color:#b45309; font-weight:600;">⚠️ Matches existing directory provider: <strong>${escapeHtml(candidate.duplicate_provider_name)}</strong> (ID #${candidate.duplicate_of_id})</span>`
          : '<span style="color:#15803d; font-weight:600;">✅ Unique candidate &mdash; no duplicate directory provider matched</span>'
        }
      </dd>

      ${candidate.rejection_reason ? `
        <dt>Rejection Reason</dt>
        <dd style="color:#dc2626; font-weight:600;">${escapeHtml(candidate.rejection_reason)}</dd>
      ` : ''}

      ${Object.keys(metaObj).length > 0 ? `
        <dt>Discovery Metadata</dt>
        <dd style="margin-top:0.35rem;">
          <pre style="background:#f8fafc; border:1px solid #e2e8f0; padding:0.6rem; border-radius:4px; font-size:0.8rem; overflow-x:auto; margin:0;">${escapeHtml(JSON.stringify(metaObj, null, 2))}</pre>
        </dd>
      ` : ''}
    </dl>
  </div>

  <!-- 3. Grounding Evidence & Excerpts -->
  <div class="card">
    <h2>3. Extracted Evidence &amp; Grounding Excerpts</h2>
    
    <div style="margin-bottom: 1.25rem;">
      <strong style="font-size:0.9rem; color:#475569;">Supporting Source Excerpt:</strong>
      ${candidate.supporting_excerpt && candidate.supporting_excerpt.trim() ? `
        <div class="evidence-box">
          &ldquo;${escapeHtml(candidate.supporting_excerpt.trim())}&rdquo;
        </div>
      ` : `
        <div style="background:#fef3c7; color:#92400e; padding:0.75rem 1rem; border-radius:6px; border:1px solid #fde68a; font-size:0.85rem; margin-top:0.35rem;">
          ⚠️ <strong>Evidence snippet unavailable:</strong> No raw source excerpt was captured from the source during automated discovery.
        </div>
      `}
    </div>

    <div style="margin-bottom: 1.25rem;">
      <strong style="font-size:0.9rem; color:#475569;">India Relevance Evidence:</strong>
      ${candidate.india_relevance_evidence && candidate.india_relevance_evidence.trim() ? `
        <div class="evidence-box">
          &ldquo;${escapeHtml(candidate.india_relevance_evidence.trim())}&rdquo;
        </div>
      ` : `
        <div style="color:#64748b; font-size:0.85rem; margin-top:0.35rem;">
          No specific India localization excerpt recorded.
        </div>
      `}
    </div>

    <div style="margin-top: 1rem;">
      <strong style="font-size:0.9rem; color:#475569;">Detected SME Feature Indicators:</strong>
      <div style="display:flex; gap:1.5rem; margin-top:0.5rem; flex-wrap:wrap; font-size:0.85rem;">
        <div>WhatsApp Business Support: <strong>${candidate.whatsapp_indication ? '✅ Detected' : '❌ Not detected'}</strong></div>
        <div>Tally Prime Sync: <strong>${candidate.tally_indication ? '✅ Detected' : '❌ Not detected'}</strong></div>
        <div>AI Features: <strong>${candidate.ai_indication ? '✅ Detected' : '❌ Not detected'}</strong></div>
      </div>
    </div>
  </div>

  <!-- 4. Available Editorial Actions -->
  <div class="card" style="background:#f8fafc; border:1px solid #cbd5e1;">
    <h2>4. Candidate Actions</h2>
    <div style="display:flex; gap:0.75rem; flex-wrap:wrap; align-items:center;">
      ${candidate.validation_status !== 'qualified' ? `
        <form method="POST" action="/admin/market-discovery/qualify" style="display:inline;">
          <input type="hidden" name="candidate_id" value="${candidate.id}">
          <input type="hidden" name="redirect_to" value="/admin/market-discovery/candidate?id=${candidate.id}">
          <button type="submit" class="btn btn-qualify">
            ✅ Qualify Candidate
          </button>
        </form>
      ` : `
        <span style="color:#15803d; font-weight:700; font-size:0.85rem;">✅ Candidate Qualified ${candidate.provider_id ? `(Linked to Provider #${candidate.provider_id})` : ''}</span>
      `}

      ${candidate.validation_status !== 'needs_review' ? `
        <form method="POST" action="/admin/market-discovery/review" style="display:inline;">
          <input type="hidden" name="candidate_id" value="${candidate.id}">
          <input type="hidden" name="redirect_to" value="/admin/market-discovery/candidate?id=${candidate.id}">
          <button type="submit" class="btn btn-review">
            ⚠️ Mark for Review
          </button>
        </form>
      ` : `
        <span style="color:#b45309; font-weight:600; font-size:0.85rem;">⚠️ Status: In Review Queue</span>
      `}

      ${candidate.validation_status !== 'rejected' ? `
        <form method="POST" action="/admin/market-discovery/reject" style="display:inline;">
          <input type="hidden" name="candidate_id" value="${candidate.id}">
          <input type="hidden" name="redirect_to" value="/admin/market-discovery/candidate?id=${candidate.id}">
          <input type="text" name="reason" placeholder="Rejection reason..." style="font-size:0.8rem; padding:4px 8px; border:1px solid #cbd5e1; border-radius:4px; margin-right:4px;">
          <button type="submit" class="btn btn-reject" onclick="return confirm('Reject candidate ${escapeHtml(candidate.name)}?');">
            ❌ Reject Candidate
          </button>
        </form>
      ` : `
        <span style="color:#dc2626; font-weight:600; font-size:0.85rem;">❌ Candidate Rejected</span>
      `}

      ${candidate.validation_status === 'qualified' && candidate.provider_id ? `
        <form method="POST" action="/admin/research-provider" style="display:inline;">
          <input type="hidden" name="provider_id" value="${candidate.provider_id}">
          <input type="hidden" name="redirect_to" value="/admin#provider-lifecycle">
          <button type="submit" class="btn" style="background:#0284c7; color:#fff;">
            🔬 Run Deep Research
          </button>
        </form>
      ` : ''}
    </div>
  </div>
</body>
</html>
    `);
    return true;
  }

  // ── 2C. Provider Claims Evidence View (GET /admin/research/evidence) ─────────
  if (pathname === '/admin/research/evidence' && req.method === 'GET') {
    const providerId = Number(parsedUrl.query.provider_id);
    const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(providerId);
    if (!provider) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Provider Not Found</h1><p><a href="/admin#provider-research">&larr; Back to Admin</a></p>`);
      return true;
    }

    const claims = db.prepare('SELECT * FROM provider_claims WHERE provider_id = ? ORDER BY id ASC').all(providerId);
    const latestReport = db.prepare('SELECT id FROM provider_research_reports WHERE provider_id = ? ORDER BY id DESC LIMIT 1').get(providerId);

    const totalClaims = claims.length;
    const approvedCount = claims.filter(c => c.expert_status === 'approved').length;
    const pendingCount = claims.filter(c => c.expert_status === 'pending').length;
    const rejectedCount = claims.filter(c => c.expert_status === 'rejected').length;
    const supportedCount = claims.filter(c => c.research_status === 'supported').length;
    const contradictedCount = claims.filter(c => c.research_status === 'contradicted').length;
    const missingEvidenceCount = claims.filter(c => !c.evidence_text || !c.evidence_text.trim() || ['insufficient_evidence', 'not_found', 'needs_manual_review'].includes(c.research_status)).length;

    const eligibility = checkPublishEligibility({
      ...provider,
      total_claims: totalClaims,
      approved_claims: approvedCount,
      pending_claims: pendingCount,
      rejected_claims: rejectedCount
    });

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`
<!DOCTYPE html>
<html lang="en-IN">
<head>
  <meta charset="UTF-8">
  <title>Claims &amp; Evidence: ${escapeHtml(provider.name)}</title>
  <style>
    body { font-family: -apple-system, system-ui, sans-serif; background: #f8fafc; color: #1e293b; max-width: 1250px; margin: 2rem auto; padding: 0 1.5rem; line-height: 1.5; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem; box-shadow: 0 1px 3px rgba(0,0,0,0.05); }
    h1 { font-size: 1.75rem; color: #0f172a; margin-bottom: 0.25rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
    th, td { padding: 0.75rem; border-bottom: 1px solid #e2e8f0; text-align: left; vertical-align: top; font-size: 0.9rem; }
    th { background: #f8fafc; }
    .badge { padding: 0.25rem 0.5rem; border-radius: 4px; font-size: 0.75rem; font-weight: 700; text-transform: uppercase; display: inline-block; }
    .badge-approved { background: #dcfce7; color: #15803d; }
    .badge-pending { background: #fef3c7; color: #b45309; }
    .badge-rejected { background: #fee2e2; color: #b91c1c; }
    .badge-supported { background: #dcfce7; color: #15803d; }
    .badge-manual { background: #fed7aa; color: #c2410c; }
    .badge-contradicted { background: #fee2e2; color: #b91c1c; }
    .btn { padding: 0.35rem 0.7rem; border-radius: 4px; border: none; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-block; font-size: 0.8rem; }
    .btn-approve { background: #16a34a; color: #fff; }
    .btn-reject { background: #dc2626; color: #fff; }
    .btn-warn { background: #d97706; color: #fff; }
    .btn-pub { background: #16a34a; color: #fff; }
    .evidence-box { background: #f8fafc; border-left: 3px solid #3b82f6; padding: 0.5rem 0.75rem; margin: 0.35rem 0; font-size: 0.85rem; }
    .nav-bar { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 1rem; }
    .nav-link { color: #2563eb; text-decoration: none; font-size: 0.85rem; padding: 4px 8px; border-radius: 4px; background: #eff6ff; }
  </style>
</head>
<body>
  <div class="nav-bar">
    <a href="/admin" class="nav-link">&larr; Back to Editorial Admin</a>
    <a href="/admin#provider-research" class="nav-link">🔬 Provider Research Dashboard</a>
    <a href="/admin#publishing-queue" class="nav-link">🚀 Publishing Queue</a>
    <a href="/admin#provider-lifecycle" class="nav-link">📋 Provider Management</a>
  </div>

  <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem; margin-bottom:1rem;">
    <div>
      <h1>Claims &amp; Grounded Evidence: ${escapeHtml(provider.name)}</h1>
      <p style="color:#64748b; margin:0;">
        Expert claim verification portal &middot; Lifecycle Status: <strong>${provider.status}</strong> &middot; Research Stage: <strong>${provider.research_stage}</strong>
      </p>
    </div>
    <div style="display:flex; gap:0.5rem;">
      ${latestReport ? `
        <a href="/admin/research/report?id=${latestReport.id}" class="btn" style="background:#0284c7; color:#fff; font-size:0.85rem; padding:0.5rem 0.9rem;">
          📄 View Full Research Report
        </a>
      ` : ''}
    </div>
  </div>

  <!-- Publish Provider Interface Banner -->
  ${eligibility.isPublished ? `
    <div class="card" style="background:#eff6ff; border:2px solid #bfdbfe; padding:1.2rem; margin-bottom:1.5rem;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem;">
        <div>
          <h3 style="margin:0 0 0.25rem 0; color:#1d4ed8; font-size:1.15rem;">✅ Provider is Published &amp; Live</h3>
          <p style="margin:0; font-size:0.9rem; color:#1e40af;">
            <strong>${escapeHtml(provider.name)}</strong> is currently published on the public comparison table with verified factual claims.
          </p>
        </div>
        <div style="display:flex; gap:0.5rem; align-items:center;">
          <a href="/providers/${provider.slug}.html" target="_blank" class="btn" style="background:#2563eb; color:#fff; font-size:0.85rem; padding:0.5rem 1rem;">
            🌐 View Public Provider Page &rarr;
          </a>
          <form method="POST" action="/admin/archive-provider" style="display:inline;" onsubmit="return confirm('Archive ${escapeHtml(provider.name)}? It will be removed from public table.');">
            <input type="hidden" name="provider_id" value="${provider.id}">
            <button type="submit" class="btn" style="background:#64748b; color:#fff; font-size:0.85rem; padding:0.5rem 1rem;">
              Archive
            </button>
          </form>
        </div>
      </div>
    </div>
  ` : (eligibility.eligible ? `
    <div class="card" style="background:#f0fdf4; border:2px solid #86efac; padding:1.25rem; margin-bottom:1.5rem;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem;">
        <div>
          <h3 style="margin:0 0 0.25rem 0; color:#15803d; font-size:1.15rem;">🚀 Publish Eligibility: Gate Passed</h3>
          <p style="margin:0; font-size:0.9rem; color:#166534;">
            All <strong>${totalClaims}</strong> claims are verified and approved by expert. Zero pending or rejected claims remain. This provider satisfies all 6 publishing gate requirements.
          </p>
        </div>
        <div>
          <form method="POST" action="/admin/publish-provider" style="display:inline;" onsubmit="return confirm('Authorize and publish ${escapeHtml(provider.name)} to the public comparison table?');">
            <input type="hidden" name="provider_id" value="${provider.id}">
            <input type="hidden" name="actor" value="Sakshi Mishra">
            <input type="hidden" name="redirect_to" value="/admin/research/evidence?provider_id=${provider.id}">
            <button type="submit" class="btn btn-pub" style="padding:0.6rem 1.3rem; font-size:0.95rem; font-weight:700; box-shadow:0 2px 4px rgba(0,0,0,0.1);">
              🚀 Authorize &amp; Publish Provider
            </button>
          </form>
        </div>
      </div>
    </div>
  ` : `
    <div class="card" style="background:#fffbeb; border:2px solid #fde68a; padding:1.25rem; margin-bottom:1.5rem;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem;">
        <div>
          <h3 style="margin:0 0 0.25rem 0; color:#b45309; font-size:1.15rem;">🔒 Publishing Gate: Locked</h3>
          <p style="margin:0; font-size:0.9rem; color:#92400e;">
            <strong>${escapeHtml(eligibility.reason)}</strong><br>
            <span style="font-size:0.85rem; color:#64748b;">
              Requirement: Status must be 'researched', have &ge;1 documented claim, 100% of claims approved by expert, 0 pending, and 0 rejected.
            </span>
          </p>
        </div>
        <div>
          <button type="button" class="btn" disabled style="background:#cbd5e1; color:#475569; padding:0.5rem 1rem; font-size:0.85rem; cursor:not-allowed;" title="${escapeHtml(eligibility.reason)}">
            🚫 Cannot Publish: ${pendingCount > 0 ? `${pendingCount} Pending` : (rejectedCount > 0 ? 'Claims Rejected' : 'Incomplete')}
          </button>
        </div>
      </div>
    </div>
  `)}

  <!-- 6 Detailed Claims & Evidence KPI Summary Cards -->
  <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(130px, 1fr)); gap:0.75rem; margin:1rem 0;">
    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:6px; padding:0.75rem; text-align:center;">
      <div style="font-size:0.75rem; color:#64748b; font-weight:700; text-transform:uppercase;">Total Claims</div>
      <div style="font-size:1.4rem; font-weight:800;">${claims.length}</div>
    </div>
    <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:6px; padding:0.75rem; text-align:center;">
      <div style="font-size:0.75rem; color:#16a34a; font-weight:700; text-transform:uppercase;">Approved</div>
      <div style="font-size:1.4rem; font-weight:800; color:#15803d;">${approvedCount}</div>
    </div>
    <div style="background:#fffbeb; border:1px solid #fef3c7; border-radius:6px; padding:0.75rem; text-align:center;">
      <div style="font-size:0.75rem; color:#d97706; font-weight:700; text-transform:uppercase;">Pending Review</div>
      <div style="font-size:1.4rem; font-weight:800; color:#b45309;">${pendingCount}</div>
    </div>
    <div style="background:#fef2f2; border:1px solid #fecaca; border-radius:6px; padding:0.75rem; text-align:center;">
      <div style="font-size:0.75rem; color:#dc2626; font-weight:700; text-transform:uppercase;">Rejected</div>
      <div style="font-size:1.4rem; font-weight:800; color:#b91c1c;">${rejectedCount}</div>
    </div>
    <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:6px; padding:0.75rem; text-align:center;">
      <div style="font-size:0.75rem; color:#059669; font-weight:700; text-transform:uppercase;">Supported</div>
      <div style="font-size:1.4rem; font-weight:800; color:#047857;">${supportedCount}</div>
    </div>
    <div style="background:#fff7ed; border:1px solid #ffedd5; border-radius:6px; padding:0.75rem; text-align:center;">
      <div style="font-size:0.75rem; color:#ea580c; font-weight:700; text-transform:uppercase;">Missing Evidence</div>
      <div style="font-size:1.4rem; font-weight:800; color:#c2410c;">${missingEvidenceCount}</div>
    </div>
  </div>

  <div class="card">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem;">
      <h3 style="margin:0;">Factual Claims &amp; Verifiable Evidence (${claims.length} assertions)</h3>
      <div style="font-size:0.85rem; color:#64748b;">
        Expert Reviewer: <strong>Sakshi Mishra</strong> &middot; Human-in-the-Loop Gate
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th style="width:70px;">ID / Cat</th>
          <th>Claim Statement</th>
          <th>Evidence &amp; Citation (URLs, Dates, Snippet)</th>
          <th style="width:160px;">Verification Provenance</th>
          <th style="width:110px;">Expert Status</th>
          <th style="width:170px;">Admin Action</th>
        </tr>
      </thead>
      <tbody>
        ${claims.length === 0 ? '<tr><td colspan="6" style="text-align:center; padding:2rem; color:#94a3b8;">No claims extracted yet for this provider. Run research to extract claims.</td></tr>' : ''}
        ${claims.map(c => `
          <tr>
            <td>
              <code>#${c.id}</code><br>
              <span style="font-size:0.75rem; color:#64748b;">${escapeHtml(c.claim_category)}</span>
            </td>
            <td>
              <strong>${escapeHtml(c.claim_text)}</strong>
              ${c.expert_correction ? `<div style="color:#b91c1c; font-size:0.8rem; margin-top:0.25rem;">Note: ${escapeHtml(c.expert_correction)}</div>` : ''}
            </td>
            <td>
              <div class="evidence-box">
                <em>&ldquo;${escapeHtml(c.evidence_text || 'No snippet text attached.')}&rdquo;</em>
              </div>
              <div style="font-size:0.8rem; margin-top:0.25rem;">
                <strong>Source:</strong> <a href="${escapeHtml(c.source_url || '#')}" target="_blank" style="color:#2563eb;">${escapeHtml(c.source_title || c.source_url || 'N/A')}</a><br>
                <span style="color:#64748b;">Type: <code>${escapeHtml(c.source_type || 'official_docs')}</code></span> &middot;
                <span style="color:#64748b;">Published: ${escapeHtml(c.publication_date || 'N/A')}</span> &middot;
                <span style="color:#64748b;">Accessed: ${escapeHtml(c.date_accessed || c.research_date || 'N/A')}</span>
              </div>
            </td>
            <td style="font-size:0.8rem;">
              Status: <span class="badge ${c.research_status === 'supported' ? 'badge-supported' : (c.research_status === 'contradicted' ? 'badge-contradicted' : 'badge-manual')}">${escapeHtml(c.research_status || 'supported')}</span><br>
              Confidence: <strong>${c.confidence_score ? Math.round(c.confidence_score * 100) + '%' : '92%'}</strong><br>
              Method: <code>${escapeHtml(c.research_method || 'official_docs')}</code><br>
              Inference: <code>${escapeHtml(c.inference_mode || 'mock')}</code>
            </td>
            <td>
              <span class="badge ${c.expert_status === 'approved' ? 'badge-approved' : (c.expert_status === 'rejected' ? 'badge-rejected' : 'badge-pending')}">
                ${escapeHtml(c.expert_status || 'pending')}
              </span>
            </td>
            <td>
              <div style="display:flex; flex-direction:column; gap:0.35rem;">
                ${c.expert_status !== 'approved' ? `
                  <form method="POST" action="/admin/research/approve-claim" style="margin:0;">
                    <input type="hidden" name="claim_id" value="${c.id}">
                    <input type="hidden" name="redirect_to" value="/admin/research/evidence?provider_id=${providerId}">
                    <button type="submit" class="btn btn-approve" style="width:100%;">
                      ✅ Approve Claim
                    </button>
                  </form>
                ` : ''}

                ${c.expert_status !== 'rejected' ? `
                  <form method="POST" action="/admin/research/reject-claim" style="margin:0;">
                    <input type="hidden" name="claim_id" value="${c.id}">
                    <input type="hidden" name="redirect_to" value="/admin/research/evidence?provider_id=${providerId}">
                    <input type="text" name="reason" placeholder="Rejection reason..." style="width:100%; font-size:0.75rem; padding:2px; box-sizing:border-box; margin-bottom:2px;">
                    <button type="submit" class="btn btn-reject" style="width:100%;">
                      ❌ Reject Claim
                    </button>
                  </form>
                ` : ''}

                <form method="POST" action="/admin/research/request-evidence" style="margin:0;">
                  <input type="hidden" name="claim_id" value="${c.id}">
                  <input type="hidden" name="redirect_to" value="/admin/research/evidence?provider_id=${providerId}">
                  <button type="submit" class="btn btn-warn" style="width:100%; font-size:0.75rem;">
                    ⚠️ Request Evidence
                  </button>
                </form>
              </div>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  </div>
  <script>
    // Handle instant loading feedback on all research and discovery forms
    document.addEventListener('submit', function(e) {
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
          setTimeout(() => {
            btn.innerHTML = '⏳ Researching...';
            btn.disabled = true;
            btn.style.opacity = '0.7';
            btn.style.cursor = 'wait';
          }, 0);
        }
      }
    });

    // Restore button states if navigated via back button / bfcache
    window.addEventListener('pageshow', function() {
      document.querySelectorAll('form[data-submitting=true]').forEach(function(f) {
        delete f.dataset.submitting;
        const btn = f.querySelector('button[type=submit]');
        if (btn && btn.dataset.originalText) {
          btn.innerHTML = btn.dataset.originalText;
          btn.disabled = false;
          btn.style.opacity = '1';
          btn.style.cursor = 'pointer';
        }
      });
    });
  </script>
</body>
</html>
    `);
    return true;
  }

  // ── 3. Admin Dashboard (GET /admin) ────────────────────────────────────────
  if (pathname === '/admin' && req.method === 'GET') {
    const questions = db.prepare('SELECT * FROM questions ORDER BY id DESC').all();
    const publishedCountRow = db.prepare("SELECT COUNT(*) as count FROM answers WHERE status = 'published'").get();
    const publishedCount = publishedCountRow?.count || 0;
    const socialQueue = db.prepare("SELECT * FROM social_publications ORDER BY id DESC").all();

    // 1. Comparisons Query & Error Handling
    let comparisons = [];
    let comparisonsError = null;
    try {
      comparisons = db.prepare('SELECT * FROM provider_comparisons ORDER BY id DESC').all();
    } catch (err) {
      comparisonsError = err.message;
    }

    // 2. Audit Log Filtering & Retrieval
    const auditEntityFilter = (parsedUrl.query.audit_entity || '').trim();
    const auditActionFilter = (parsedUrl.query.audit_action || '').trim();
    let auditSql = 'SELECT * FROM audit_log WHERE 1=1';
    const auditParams = [];
    if (auditEntityFilter && auditEntityFilter !== 'all') {
      auditSql += ' AND entity_type = ?';
      auditParams.push(auditEntityFilter);
    }
    if (auditActionFilter) {
      auditSql += ' AND (action LIKE ? OR actor LIKE ?)';
      auditParams.push(`%${auditActionFilter}%`, `%${auditActionFilter}%`);
    }
    auditSql += ' ORDER BY id DESC LIMIT 50';

    let auditEntries = [];
    let auditError = null;
    let auditEntityTypes = [];
    try {
      auditEntries = db.prepare(auditSql).all(...auditParams);
      auditEntityTypes = db.prepare('SELECT DISTINCT entity_type FROM audit_log WHERE entity_type IS NOT NULL ORDER BY entity_type ASC').all().map(r => r.entity_type);
    } catch (err) {
      auditError = err.message;
    }

    // 3. Provider Q&A Summary & Detailed Items
    let providerQASummary = [];
    let providerQAError = null;
    const providerQADetails = {};
    try {
      providerQASummary = db.prepare(`
        SELECT p.id, p.name, p.slug, p.status as provider_status,
               COUNT(DISTINCT pqa.question_id) as total_associated,
               COUNT(DISTINCT a.id) as total_qa,
               SUM(CASE WHEN a.verification_status = 'PENDING' THEN 1 ELSE 0 END) as pending_count,
               SUM(CASE WHEN a.verification_status = 'EXPERT_VERIFIED' THEN 1 ELSE 0 END) as verified_count,
               SUM(CASE WHEN a.verification_status = 'REJECTED' THEN 1 ELSE 0 END) as rejected_count
        FROM providers p
        LEFT JOIN provider_question_associations pqa ON p.id = pqa.provider_id
        LEFT JOIN provider_answers a ON p.id = a.provider_id
        GROUP BY p.id
        HAVING total_qa > 0 OR total_associated > 0
        ORDER BY p.name ASC
      `).all();

      const allAnswersWithQ = db.prepare(`
        SELECT a.id as answer_id, a.provider_id, a.verification_status, q.cleaned_question, q.question_text
        FROM provider_answers a
        JOIN provider_questions q ON a.question_id = q.id
        ORDER BY a.provider_id, a.id ASC
      `).all();
      for (const item of allAnswersWithQ) {
        if (!providerQADetails[item.provider_id]) providerQADetails[item.provider_id] = [];
        providerQADetails[item.provider_id].push(item);
      }
    } catch (err) {
      providerQAError = err.message;
    }

    const allProvidersLifecycle = db.prepare(`
      SELECT p.*,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id) as total_claims,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.expert_status = 'pending') as pending_claims,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.expert_status = 'approved') as approved_claims,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.expert_status = 'rejected') as rejected_claims,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.research_status = 'supported') as supported_claims,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.research_status = 'contradicted') as contradicted_claims,
             (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND (c.evidence_text IS NULL OR TRIM(c.evidence_text) = '')) as missing_evidence_claims
      FROM providers p
      ORDER BY 
        CASE p.status
          WHEN 'discovered' THEN 1
          WHEN 'researched' THEN 2
          WHEN 'published' THEN 3
          WHEN 'archived' THEN 4
          WHEN 'test' THEN 5
          ELSE 6
        END, p.name ASC
    `).all();

    let discoveryStats = { total: 0, qualified: 0, needs_review: 0, rejected: 0, duplicates: 0 };
    let discoveryCandidates = [];
    let sourceCounts = [];
    let lastDiscoveryRun = null;
    try {
      discoveryCandidates = db.prepare(`
        SELECT * FROM discovery_candidates ORDER BY id DESC LIMIT 50
      `).all();
      discoveryStats = db.prepare(`
        SELECT 
          COUNT(*) as total,
          SUM(CASE WHEN validation_status = 'qualified' THEN 1 ELSE 0 END) as qualified,
          SUM(CASE WHEN validation_status = 'needs_review' THEN 1 ELSE 0 END) as needs_review,
          SUM(CASE WHEN validation_status = 'rejected' THEN 1 ELSE 0 END) as rejected,
          SUM(CASE WHEN duplicate_of_id IS NOT NULL THEN 1 ELSE 0 END) as duplicates,
          SUM(CASE WHEN inference_mode = 'gemini' THEN 1 ELSE 0 END) as gemini_count,
          SUM(CASE WHEN inference_mode = 'heuristic_fallback' OR inference_mode = 'mock' OR inference_mode IS NULL THEN 1 ELSE 0 END) as fallback_count
        FROM discovery_candidates
      `).get() || discoveryStats;
      sourceCounts = db.prepare(`
        SELECT source_type, COUNT(*) as count FROM discovery_candidates GROUP BY source_type
      `).all();
      const lastLog = db.prepare(`
        SELECT created_at FROM audit_log WHERE entity_type = 'discovery_candidate' ORDER BY id DESC LIMIT 1
      `).get();
      lastDiscoveryRun = lastLog ? lastLog.created_at : null;
    } catch (e) {
      // safe fallback if unmigrated
    }

    let researchStats = {
      total_eligible: 0,
      not_started: 0,
      in_progress: 0,
      completed: 0,
      insufficient_evidence: 0,
      failed: 0,
      claims_awaiting: 0,
      claims_approved: 0,
      claims_rejected: 0,
      total_claims: 0,
      claims_with_evidence: 0
    };
    let researchedProvidersList = [];
    try {
      const eligibleRow = db.prepare("SELECT COUNT(*) as count FROM providers WHERE status IN ('discovered', 'researched', 'published')").get();
      researchStats.total_eligible = eligibleRow?.count || 0;

      const stageCounts = db.prepare(`
        SELECT 
          SUM(CASE WHEN COALESCE(research_stage, 'not_started') = 'not_started' THEN 1 ELSE 0 END) as not_started,
          SUM(CASE WHEN research_stage = 'in_progress' THEN 1 ELSE 0 END) as in_progress,
          SUM(CASE WHEN research_stage = 'completed' THEN 1 ELSE 0 END) as completed,
          SUM(CASE WHEN research_stage = 'insufficient_evidence' THEN 1 ELSE 0 END) as insufficient_evidence,
          SUM(CASE WHEN research_stage = 'failed' THEN 1 ELSE 0 END) as failed
        FROM providers
        WHERE status IN ('discovered', 'researched', 'published')
      `).get();
      if (stageCounts) {
        researchStats.not_started = stageCounts.not_started || 0;
        researchStats.in_progress = stageCounts.in_progress || 0;
        researchStats.completed = stageCounts.completed || 0;
        researchStats.insufficient_evidence = stageCounts.insufficient_evidence || 0;
        researchStats.failed = stageCounts.failed || 0;
      }

      const claimStats = db.prepare(`
        SELECT
          COUNT(*) as total_claims,
          SUM(CASE WHEN expert_status = 'pending' THEN 1 ELSE 0 END) as claims_awaiting,
          SUM(CASE WHEN expert_status = 'approved' THEN 1 ELSE 0 END) as claims_approved,
          SUM(CASE WHEN expert_status = 'rejected' THEN 1 ELSE 0 END) as claims_rejected,
          SUM(CASE WHEN evidence_text IS NOT NULL AND TRIM(evidence_text) != '' THEN 1 ELSE 0 END) as claims_with_evidence
        FROM provider_claims
      `).get();
      if (claimStats) {
        researchStats.total_claims = claimStats.total_claims || 0;
        researchStats.claims_awaiting = claimStats.claims_awaiting || 0;
        researchStats.claims_approved = claimStats.claims_approved || 0;
        researchStats.claims_rejected = claimStats.claims_rejected || 0;
        researchStats.claims_with_evidence = claimStats.claims_with_evidence || 0;
      }

      researchedProvidersList = db.prepare(`
        SELECT p.*,
               r.id as latest_report_id,
               r.research_completeness as report_completeness,
               r.model_used,
               r.inference_mode as report_inference_mode,
               r.last_researched_at,
               (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id) as total_claims,
               (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.expert_status = 'approved') as approved_claims,
               (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.expert_status = 'pending') as pending_claims,
               (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.expert_status = 'rejected') as rejected_claims,
               (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.research_status = 'supported') as supported_claims,
               (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.research_status = 'contradicted') as contradicted_claims,
               (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND (c.evidence_text IS NULL OR TRIM(c.evidence_text) = '')) as missing_evidence_claims,
               (SELECT COUNT(*) FROM provider_claims c WHERE c.provider_id = p.id AND c.evidence_text IS NOT NULL AND TRIM(c.evidence_text) != '') as evidence_count
        FROM providers p
        LEFT JOIN (
          SELECT * FROM provider_research_reports WHERE id IN (
            SELECT MAX(id) FROM provider_research_reports GROUP BY provider_id
          )
        ) r ON r.provider_id = p.id
        WHERE p.status IN ('discovered', 'researched', 'published')
        ORDER BY 
          CASE COALESCE(p.research_stage, 'not_started')
            WHEN 'completed' THEN 1
            WHEN 'in_progress' THEN 2
            WHEN 'insufficient_evidence' THEN 3
            WHEN 'failed' THEN 4
            ELSE 5
          END, p.name ASC
      `).all();
    } catch (e) {
      // safe fallback if unmigrated
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`
<!DOCTYPE html>
<html lang="en-IN">
<head>
  <meta charset="UTF-8">
  <title>AI Atlas India CRM — Editorial Admin</title>
  <style>
    body { font-family: -apple-system, system-ui, sans-serif; background: #f8fafc; color: #1e293b; max-width: 1100px; margin: 2rem auto; padding: 0 1.5rem; line-height: 1.5; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 1.5rem; margin-bottom: 2rem; box-shadow: 0 1px 3px rgba(0,0,0,0.05); }
    .badge { padding: 0.25rem 0.5rem; border-radius: 4px; font-size: 0.8rem; font-weight: 700; text-transform: uppercase; }
    .badge-published { background: #dcfce7; color: #15803d; }
    .badge-approved { background: #dbeafe; color: #1d4ed8; }
    .badge-ready { background: #e0e7ff; color: #4338ca; }
    .badge-generating { background: #e0f2fe; color: #0369a1; }
    .badge-waiting { background: #fef3c7; color: #b45309; }
    .badge-draft { background: #f1f5f9; color: #475569; }
    .badge-rejected { background: #fee2e2; color: #b91c1c; }
    .badge-review_pending { background: #fef3c7; color: #b45309; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
    th, td { padding: 0.75rem; border-bottom: 1px solid #e2e8f0; text-align: left; vertical-align: top; }
    th { background: #f8fafc; }
    .btn { padding: 0.4rem 0.8rem; border-radius: 4px; border: none; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-block; }
    .btn-pub { background: #16a34a; color: #fff; }
    .bsky-preview { background: #0f172a; color: #f8fafc; border-radius: 8px; padding: 1rem; margin-top: 0.5rem; font-size: 0.9rem; }
  </style>
</head>
<body>
  <div style="display: flex; justify-content: space-between; align-items: center;">
    <h1>AI Atlas India &mdash; Editorial Admin</h1>
    <div>
      <strong>Published Answers Cap:</strong>
      <span style="font-size: 1.25rem; font-weight: 800; color: ${publishedCount >= 20 ? '#dc2626' : '#16a34a'};">
        ${publishedCount} / 20
      </span>
    </div>
  </div>

  <!-- Sticky Admin Navigation Bar -->
  <nav style="position: sticky; top: 0.5rem; z-index: 999; background: #0f172a; color: #fff; border-radius: 8px; padding: 0.75rem 1rem; margin: 1rem 0 1.5rem 0; display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.15);">
    <span style="font-weight: 700; font-size: 0.8rem; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.05em; margin-right: 0.5rem;">Admin Navigation:</span>
    <a href="#market-discovery" style="color: #38bdf8; text-decoration: none; font-size: 0.85rem; font-weight: 600;">🔍 Market Discovery</a>
    <a href="#provider-research" style="color: #38bdf8; text-decoration: none; font-size: 0.85rem; font-weight: 600;">🔬 Deep Research Dashboard</a>
    <a href="#publishing-queue" style="color: #38bdf8; text-decoration: none; font-size: 0.85rem; font-weight: 600;">🚀 Publishing Queue</a>
    <a href="#provider-lifecycle" style="color: #38bdf8; text-decoration: none; font-size: 0.85rem; font-weight: 600;">📋 Provider Lifecycle</a>
    <a href="#provider-qa" style="color: #38bdf8; text-decoration: none; font-size: 0.85rem; font-weight: 600;">💬 Provider Q&amp;A</a>
    <a href="#comparisons" style="color: #38bdf8; text-decoration: none; font-size: 0.85rem; font-weight: 600;">⚖️ Comparisons</a>
    <a href="#social-queue" style="color: #38bdf8; text-decoration: none; font-size: 0.85rem; font-weight: 600;">📣 Social Media</a>
    <a href="#audit-log" style="color: #38bdf8; text-decoration: none; font-size: 0.85rem; font-weight: 600;">📜 Audit Log</a>
    <div style="margin-left: auto; display: flex; align-items: center; gap: 0.75rem;">
      <span style="color: #cbd5e1; font-size: 0.8rem; font-family: monospace;">👤 Admin</span>
      <a href="/admin/logout" style="color: #f87171; text-decoration: none; font-size: 0.85rem; font-weight: 600; padding: 0.25rem 0.6rem; background: rgba(239, 68, 68, 0.15); border-radius: 4px; border: 1px solid rgba(239, 68, 68, 0.3);">Sign Out &rarr;</a>
    </div>
  </nav>

  <!-- India CRM Market Discovery Section -->
  <div class="card" id="market-discovery">
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem;">
      <div>
        <h2 style="margin-bottom:0.25rem;">India CRM Market Discovery</h2>
        <p style="color:#64748b; margin-top:0; font-size:0.9rem;">
          Multi-source CRM vendor discovery from Web Search, Software Directories, YouTube, Community discussions, and Alternatives.
          Candidates must be qualified and researched before publication.
        </p>
      </div>
      <div>
        <form method="POST" action="/admin/market-discovery/scan" style="display:inline-block;">
          <button type="submit" class="btn" style="background:#2563eb; color:#fff; font-size:0.85rem; padding:6px 12px;">
            ⚡ Run Market Discovery Scan
          </button>
        </form>
      </div>
    </div>

    <!-- Discovery Overview Stats Cards -->
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(130px, 1fr)); gap:0.75rem; margin:1rem 0;">
      <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:6px; padding:0.75rem; text-align:center;">
        <div style="font-size:0.75rem; color:#64748b; font-weight:700; text-transform:uppercase;">Total Candidates</div>
        <div style="font-size:1.5rem; font-weight:800; color:#0f172a;">${discoveryStats.total || 0}</div>
      </div>
      <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:6px; padding:0.75rem; text-align:center;">
        <div style="font-size:0.75rem; color:#16a34a; font-weight:700; text-transform:uppercase;">Qualified</div>
        <div style="font-size:1.5rem; font-weight:800; color:#15803d;">${discoveryStats.qualified || 0}</div>
      </div>
      <div style="background:#fffbeb; border:1px solid #fef3c7; border-radius:6px; padding:0.75rem; text-align:center;">
        <div style="font-size:0.75rem; color:#d97706; font-weight:700; text-transform:uppercase;">Needs Review</div>
        <div style="font-size:1.5rem; font-weight:800; color:#b45309;">${discoveryStats.needs_review || 0}</div>
      </div>
      <div style="background:#fef2f2; border:1px solid #fecaca; border-radius:6px; padding:0.75rem; text-align:center;">
        <div style="font-size:0.75rem; color:#dc2626; font-weight:700; text-transform:uppercase;">Rejected</div>
        <div style="font-size:1.5rem; font-weight:800; color:#b91c1c;">${discoveryStats.rejected || 0}</div>
      </div>
      <div style="background:#f1f5f9; border:1px solid #cbd5e1; border-radius:6px; padding:0.75rem; text-align:center;">
        <div style="font-size:0.75rem; color:#475569; font-weight:700; text-transform:uppercase;">Duplicates</div>
        <div style="font-size:1.5rem; font-weight:800; color:#334155;">${discoveryStats.duplicates || 0}</div>
      </div>
      <div style="background:#eff6ff; border:1px solid #bfdbfe; border-radius:6px; padding:0.75rem; text-align:center;">
        <div style="font-size:0.75rem; color:#1d4ed8; font-weight:700; text-transform:uppercase;">Live Gemini AI</div>
        <div style="font-size:1.5rem; font-weight:800; color:#1e40af;">${discoveryStats.gemini_count || 0}</div>
      </div>
      <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:6px; padding:0.75rem; text-align:center;">
        <div style="font-size:0.75rem; color:#64748b; font-weight:700; text-transform:uppercase;">Heuristic / Fallback</div>
        <div style="font-size:1.5rem; font-weight:800; color:#475569;">${discoveryStats.fallback_count || 0}</div>
      </div>
    </div>

    <!-- Source Distribution Badges & Last Run -->
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; font-size:0.85rem; color:#64748b; margin-bottom:1rem; border-bottom:1px solid #e2e8f0; padding-bottom:0.75rem;">
      <div>
        <strong>Source Distribution:</strong>
        ${sourceCounts.length > 0 ? sourceCounts.map(s => `<span class="badge badge-draft" style="margin-left:4px;">${s.source_type}: ${s.count}</span>`).join('') : '<span>No sources scanned yet</span>'}
      </div>
      <div>
        <strong>Last Discovery Run:</strong> ${lastDiscoveryRun ? lastDiscoveryRun.slice(0, 19).replace('T', ' ') : 'Never'}
      </div>
    </div>

    <!-- Candidates Review Table -->
    <table>
      <thead>
        <tr>
          <th>Provider</th>
          <th>Company</th>
          <th>Website</th>
          <th>Category</th>
          <th>Source</th>
          <th>Extraction</th>
          <th>Confidence</th>
          <th>Validation</th>
          <th>Duplicate</th>
          <th>Discovered</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        ${discoveryCandidates.length === 0 ? '<tr><td colspan="11" style="text-align:center; color:#94a3b8;">No discovery candidates found. Click "Run Market Discovery Scan" above.</td></tr>' : ''}
        ${discoveryCandidates.map(c => {
          let valBadge = 'badge-review_pending';
          if (c.validation_status === 'qualified') valBadge = 'badge-published';
          else if (c.validation_status === 'rejected') valBadge = 'badge-rejected';

          return `
          <tr>
            <td>
              <strong>${escapeHtml(c.name)}</strong>
              ${c.rejection_reason ? `<div style="font-size:0.75rem; color:#dc2626; margin-top:2px;">Reason: ${escapeHtml(c.rejection_reason)}</div>` : ''}
            </td>
            <td style="font-size:0.85rem; color:#475569;">
              ${escapeHtml(c.company_name || '—')}
            </td>
            <td>
              ${c.official_website ? `<a href="${escapeHtml(c.official_website)}" target="_blank" style="color:#2563eb; font-size:0.85rem;">${escapeHtml(c.normalized_domain || 'Visit')}</a>` : '<span style="color:#94a3b8; font-size:0.85rem;">—</span>'}
            </td>
            <td style="font-size:0.8rem; color:#475569;">
              ${escapeHtml(c.product_category || 'CRM')}
            </td>
            <td>
              <span class="badge badge-draft" style="font-size:0.75rem;">${escapeHtml(c.source_type)}</span>
              ${c.source_url ? `<br><a href="${escapeHtml(c.source_url)}" target="_blank" style="color:#2563eb; font-size:0.75rem;">Source &nearr;</a>` : ''}
            </td>
            <td>
              ${c.inference_mode === 'gemini' 
                ? '<span class="badge" style="background:#dbeafe; color:#1d4ed8; font-size:0.75rem;">⚡ Gemini AI</span>'
                : (c.inference_mode === 'mock'
                    ? '<span class="badge" style="background:#fef3c7; color:#b45309; font-size:0.75rem;">Mock</span>'
                    : '<span class="badge badge-draft" style="font-size:0.75rem;">Heuristic Fallback</span>')
              }
            </td>
            <td style="font-size:0.85rem; font-weight:600;">
              ${Math.round((c.confidence_score || 0.5) * 100)}%
            </td>
            <td>
              <span class="badge ${valBadge}">${escapeHtml(c.validation_status)}</span>
            </td>
            <td style="font-size:0.8rem;">
              ${c.duplicate_provider_name ? `<span style="color:#475569;">Matches: <strong>${escapeHtml(c.duplicate_provider_name)}</strong></span>` : '<span style="color:#94a3b8;">None</span>'}
            </td>
            <td style="font-size:0.75rem; color:#64748b;">
              ${c.first_discovered_at ? c.first_discovered_at.slice(0, 10) : '—'}
            </td>
            <td>
              <div style="display:flex; gap:4px; flex-wrap:wrap;">
                <a href="/admin/market-discovery/candidate?id=${c.id}" class="btn" style="background:#2563eb; color:#fff; font-size:0.7rem; padding:2px 6px; text-decoration:none; display:inline-block;">
                  View Details
                </a>

                ${c.validation_status !== 'qualified' ? `
                  <form method="POST" action="/admin/market-discovery/qualify" style="display:inline;">
                    <input type="hidden" name="candidate_id" value="${c.id}">
                    <button type="submit" class="btn" style="background:#16a34a; color:#fff; font-size:0.7rem; padding:2px 6px;">
                      Qualify
                    </button>
                  </form>
                ` : ''}

                ${c.validation_status !== 'needs_review' ? `
                  <form method="POST" action="/admin/market-discovery/review" style="display:inline;">
                    <input type="hidden" name="candidate_id" value="${c.id}">
                    <button type="submit" class="btn" style="background:#d97706; color:#fff; font-size:0.7rem; padding:2px 6px;">
                      Mark for Review
                    </button>
                  </form>
                ` : ''}

                ${c.validation_status !== 'rejected' ? `
                  <form method="POST" action="/admin/market-discovery/reject" style="display:inline;">
                    <input type="hidden" name="candidate_id" value="${c.id}">
                    <button type="submit" class="btn" style="background:#dc2626; color:#fff; font-size:0.7rem; padding:2px 6px;" onclick="return confirm('Reject candidate ${escapeHtml(c.name)}?');">
                      Reject
                    </button>
                  </form>
                ` : ''}

                ${c.validation_status === 'qualified' && c.provider_id ? `
                  <form method="POST" action="/admin/research-provider" style="display:inline;">
                    <input type="hidden" name="provider_id" value="${c.provider_id}">
                    <input type="hidden" name="redirect_to" value="/admin#provider-lifecycle">
                    <button type="submit" class="btn" style="background:#0284c7; color:#fff; font-size:0.7rem; padding:2px 6px;">
                      🔬 Research
                    </button>
                  </form>
                ` : ''}
              </div>
            </td>
          </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  </div>


  <!-- Provider Research & Evidence Engine Section (Phase 4) -->
  <div class="card" id="provider-research">
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem;">
      <div>
        <h2 style="margin-bottom:0.25rem;">Deep Provider Research &amp; Evidence Engine (Phase 4)</h2>
        <p style="color:#64748b; margin-top:0; font-size:0.9rem;">
          Autonomous deep provider intelligence across 8 categories: Company Profile, Pricing/GST, CRM Features, Indian Integrations, AI Capabilities, Security, Customer Sentiment, and Limitations.
          Generates 15-section verified reports with granular claim citations.
        </p>
      </div>
      <div>
        <form method="POST" action="/admin/research/batch" style="display:inline-flex; align-items:center; gap:0.5rem;">
          <label style="font-size:0.8rem; color:#64748b; font-weight:600;">Limit:</label>
          <input type="number" name="limit" value="5" min="1" max="20" style="width:50px; padding:4px 6px; border:1px solid #cbd5e1; border-radius:4px; font-size:0.85rem;">
          <button type="submit" class="btn" style="background:#2563eb; color:#fff; font-size:0.85rem; padding:6px 12px;">
            ⚡ Run Batch Research
          </button>
        </form>
      </div>
    </div>

    <!-- 8 Research Summary KPI Cards -->
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(115px, 1fr)); gap:0.6rem; margin:1rem 0;">
      <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:6px; padding:0.6rem; text-align:center;">
        <div style="font-size:0.7rem; color:#64748b; font-weight:700; text-transform:uppercase;">Eligible Providers</div>
        <div style="font-size:1.35rem; font-weight:800; color:#0f172a;">${researchStats.total_eligible}</div>
      </div>
      <div style="background:#f1f5f9; border:1px solid #cbd5e1; border-radius:6px; padding:0.6rem; text-align:center;">
        <div style="font-size:0.7rem; color:#475569; font-weight:700; text-transform:uppercase;">Not Started</div>
        <div style="font-size:1.35rem; font-weight:800; color:#334155;">${researchStats.not_started}</div>
      </div>
      <div style="background:#e0f2fe; border:1px solid #bae6fd; border-radius:6px; padding:0.6rem; text-align:center;">
        <div style="font-size:0.7rem; color:#0369a1; font-weight:700; text-transform:uppercase;">In Progress</div>
        <div style="font-size:1.35rem; font-weight:800; color:#0284c7;">${researchStats.in_progress}</div>
      </div>
      <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:6px; padding:0.6rem; text-align:center;">
        <div style="font-size:0.7rem; color:#16a34a; font-weight:700; text-transform:uppercase;">Completed</div>
        <div style="font-size:1.35rem; font-weight:800; color:#15803d;">${researchStats.completed}</div>
      </div>
      <div style="background:#fffbeb; border:1px solid #fef3c7; border-radius:6px; padding:0.6rem; text-align:center;">
        <div style="font-size:0.7rem; color:#d97706; font-weight:700; text-transform:uppercase;">Claims Pending</div>
        <div style="font-size:1.35rem; font-weight:800; color:#b45309;">${researchStats.claims_awaiting}</div>
      </div>
      <div style="background:#ecfdf5; border:1px solid #a7f3d0; border-radius:6px; padding:0.6rem; text-align:center;">
        <div style="font-size:0.7rem; color:#059669; font-weight:700; text-transform:uppercase;">Claims Approved</div>
        <div style="font-size:1.35rem; font-weight:800; color:#047857;">${researchStats.claims_approved}</div>
      </div>
      <div style="background:#fef2f2; border:1px solid #fecaca; border-radius:6px; padding:0.6rem; text-align:center;">
        <div style="font-size:0.7rem; color:#dc2626; font-weight:700; text-transform:uppercase;">Claims Rejected</div>
        <div style="font-size:1.35rem; font-weight:800; color:#b91c1c;">${researchStats.claims_rejected}</div>
      </div>
      <div style="background:#fff7ed; border:1px solid #ffedd5; border-radius:6px; padding:0.6rem; text-align:center;">
        <div style="font-size:0.7rem; color:#ea580c; font-weight:700; text-transform:uppercase;">Low Evidence</div>
        <div style="font-size:1.35rem; font-weight:800; color:#c2410c;">${researchStats.insufficient_evidence}</div>
      </div>
    </div>

    <!-- Provider Research Table -->
    <table>
      <thead>
        <tr>
          <th>Provider</th>
          <th>Research Stage</th>
          <th>Completeness</th>
          <th>Claims Status</th>
          <th>Evidence Status</th>
          <th>Model / Inference</th>
          <th>Last Researched</th>
          <th>Actions &amp; Publishing</th>
        </tr>
      </thead>
      <tbody>
        ${researchedProvidersList.map(p => {
          const stage = p.research_stage || 'not_started';
          let stageBadge = 'badge-draft';
          if (stage === 'completed') stageBadge = 'badge-published';
          else if (stage === 'in_progress') stageBadge = 'badge-generating';
          else if (stage === 'insufficient_evidence') stageBadge = 'badge-waiting';
          else if (stage === 'failed') stageBadge = 'badge-rejected';

          const completeness = Math.round((p.report_completeness || p.research_completeness || 0) * 100);
          const infMode = p.report_inference_mode || 'mock';
          const el = checkPublishEligibility(p);

          return `
          <tr>
            <td>
              <strong>${escapeHtml(p.name)}</strong>
              ${p.vyohm_owned ? '<span style="font-size:0.65rem; background:#fee2e2; color:#b91c1c; padding:1px 4px; border-radius:3px; margin-left:4px;">Vyohm Owned</span>' : ''}<br>
              <span style="font-size:0.8rem; color:#64748b;">${escapeHtml(p.category || 'CRM')}</span><br>
              <a href="${escapeHtml(p.official_website || '#')}" target="_blank" style="font-size:0.75rem; color:#2563eb;">${escapeHtml(p.official_website || 'No website')}</a>
            </td>
            <td>
              <span class="badge ${stageBadge}">${escapeHtml(stage)}</span>
            </td>
            <td>
              <div style="display:flex; align-items:center; gap:0.4rem;">
                <div style="background:#e2e8f0; border-radius:999px; height:8px; width:55px; overflow:hidden;">
                  <div style="background:#16a34a; height:100%; width:${completeness}%;"></div>
                </div>
                <span style="font-size:0.8rem; font-weight:700;">${completeness}%</span>
              </div>
            </td>
            <td style="font-size:0.8rem;">
              Total: <strong>${p.total_claims}</strong><br>
              <span style="color:#16a34a; font-weight:600;">App: ${p.approved_claims}</span> &middot;
              <span style="color:#d97706; font-weight:600;">Pend: ${p.pending_claims}</span> &middot;
              <span style="color:#dc2626; font-weight:600;">Rej: ${p.rejected_claims}</span>
            </td>
            <td style="font-size:0.8rem;">
              <span style="color:#16a34a;">Supp: ${p.supported_claims || 0}</span> &middot;
              <span style="color:#dc2626;">Contra: ${p.contradicted_claims || 0}</span><br>
              <span style="color:${(p.missing_evidence_claims || 0) > 0 ? '#ea580c' : '#64748b'}; font-size:0.75rem;">
                Missing Ev: ${p.missing_evidence_claims || 0}
              </span>
            </td>
            <td style="font-size:0.8rem;">
              <code>${escapeHtml(p.model_used || 'grounded_knowledge_base')}</code><br>
              <span class="badge ${infMode === 'gemini' ? 'badge-approved' : (infMode === 'heuristic_fallback' ? 'badge-waiting' : 'badge-draft')}" style="font-size:0.7rem; padding:1px 4px;">
                ${escapeHtml(infMode)}
              </span>
            </td>
            <td style="font-size:0.75rem; color:#64748b;">
              ${escapeHtml(p.last_researched_at ? p.last_researched_at.slice(0, 10) : 'Never')}
            </td>
            <td>
              <div style="display:flex; flex-direction:column; gap:0.25rem;">
                <div style="display:flex; gap:0.25rem;">
                  <form method="POST" action="/admin/research/start" style="margin:0; flex:1;">
                    <input type="hidden" name="provider_id" value="${p.id}">
                    <input type="hidden" name="redirect_to" value="/admin#provider-lifecycle">
                    <button type="submit" class="btn" style="background:#0284c7; color:#fff; font-size:0.7rem; padding:2px 5px; width:100%;">
                      ${stage === 'not_started' || stage === 'failed' ? '🔬 Research' : '🔄 Rerun'}
                    </button>
                  </form>
                  ${p.latest_report_id ? `
                    <a href="/admin/research/report?id=${p.latest_report_id}" class="btn" style="background:#f1f5f9; color:#1e293b; border:1px solid #cbd5e1; font-size:0.7rem; padding:2px 5px; text-align:center; flex:1;">
                      📄 Report
                    </a>
                  ` : ''}
                </div>

                <a href="/admin/research/evidence?provider_id=${p.id}" class="btn" style="background:#e0f2fe; color:#0369a1; font-size:0.7rem; padding:2px 6px; text-align:center;">
                  🔍 Review Claims (${p.total_claims})
                </a>

                ${p.status === 'published' ? `
                  <a href="/providers/${p.slug}.html" target="_blank" class="btn" style="background:#dcfce7; color:#15803d; font-size:0.7rem; padding:2px 6px; text-decoration:none; text-align:center; font-weight:700;">
                    ✅ Live on Site &nearr;
                  </a>
                ` : (p.status === 'researched' ? (
                  el.eligible ? `
                    <form method="POST" action="/admin/publish-provider" style="margin:0;">
                      <input type="hidden" name="provider_id" value="${p.id}">
                      <input type="hidden" name="redirect_to" value="/admin#provider-research">
                      <button type="submit" class="btn btn-pub" style="font-size:0.7rem; padding:3px 6px; width:100%;" onclick="return confirm('Authorize and publish ${escapeHtml(p.name)} to the public site?');">
                        🚀 Publish Provider
                      </button>
                    </form>
                  ` : `
                    <button class="btn" disabled style="background:#cbd5e1; color:#64748b; font-size:0.65rem; padding:2px 4px; cursor:not-allowed; width:100%; text-align:left;" title="${escapeHtml(el.reason)}">
                      🔒 ${escapeHtml(el.reason.length > 35 ? el.reason.slice(0, 32) + '...' : el.reason)}
                    </button>
                  `
                ) : '')}
              </div>
            </td>
          </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  </div>


  <!-- Dedicated Provider Publishing Queue & Gate Verification Section -->
  <div class="card" id="publishing-queue">
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem;">
      <div>
        <h2 style="margin-bottom:0.25rem;">🚀 Provider Publishing Queue &amp; Verification Gate</h2>
        <p style="color:#64748b; margin-top:0; font-size:0.9rem;">
          Strict 6-condition publishing gate: Status is <code>researched</code>, &ge;1 documented claim, 100% of claims approved by expert, 0 pending, 0 rejected, and explicit admin authorization.
        </p>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th>Provider</th>
          <th>Lifecycle Status</th>
          <th>Completeness</th>
          <th>Claim Verification Breakdown</th>
          <th>Publishing Gate Check</th>
          <th>Publish Action</th>
        </tr>
      </thead>
      <tbody>
        ${researchedProvidersList.filter(p => p.status === 'researched' || p.status === 'published').length === 0 ? '<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:1.5rem;">No researched or published providers in queue.</td></tr>' : ''}
        ${researchedProvidersList.filter(p => p.status === 'researched' || p.status === 'published').map(p => {
          const el = checkPublishEligibility(p);
          return `
          <tr>
            <td>
              <strong>${escapeHtml(p.name)}</strong>
              ${p.vyohm_owned ? '<span style="font-size:0.65rem; background:#fee2e2; color:#b91c1c; padding:1px 4px; border-radius:3px; margin-left:4px;">Vyohm Owned</span>' : ''}<br>
              <span style="font-size:0.75rem; color:#64748b;">slug: ${escapeHtml(p.slug)}</span>
            </td>
            <td>
              <span class="badge ${p.status === 'published' ? 'badge-published' : 'badge-ready'}">${escapeHtml(p.status)}</span>
            </td>
            <td style="font-size:0.85rem; font-weight:600;">
              ${Math.round((p.report_completeness || p.research_completeness || 0) * 100)}%
            </td>
            <td style="font-size:0.8rem;">
              Total: <strong>${p.total_claims}</strong> &middot;
              <span style="color:#16a34a; font-weight:600;">${p.approved_claims} Approved</span> &middot;
              <span style="color:#d97706; font-weight:600;">${p.pending_claims} Pending</span> &middot;
              <span style="color:#dc2626; font-weight:600;">${p.rejected_claims} Rejected</span>
            </td>
            <td>
              ${p.status === 'published' ? `
                <span style="color:#15803d; font-weight:700; font-size:0.8rem;">✅ Published &amp; Live</span>
              ` : el.eligible ? `
                <span style="color:#16a34a; font-weight:700; font-size:0.8rem;">✅ Gate Passed &mdash; Ready to Publish</span>
              ` : `
                <span style="color:#dc2626; font-weight:600; font-size:0.75rem;">🔒 Gate Locked: ${escapeHtml(el.reason)}</span>
              `}
            </td>
            <td>
              ${p.status === 'published' ? `
                <a href="/providers/${p.slug}.html" target="_blank" class="btn" style="background:#dcfce7; color:#15803d; font-size:0.75rem; padding:3px 8px; text-decoration:none; font-weight:600;">
                  View Live Page &nearr;
                </a>
              ` : el.eligible ? `
                <form method="POST" action="/admin/publish-provider" style="display:inline;">
                  <input type="hidden" name="provider_id" value="${p.id}">
                  <input type="hidden" name="redirect_to" value="/admin#publishing-queue">
                  <button type="submit" class="btn btn-pub" style="font-size:0.75rem; padding:4px 10px;" onclick="return confirm('Authorize and publish provider ${escapeHtml(p.name)} to the public live site?');">
                    🚀 Authorize &amp; Publish
                  </button>
                </form>
              ` : `
                <div style="display:flex; flex-direction:column; gap:3px;">
                  <button class="btn" disabled style="background:#cbd5e1; color:#64748b; font-size:0.7rem; padding:3px 6px; cursor:not-allowed;" title="${escapeHtml(el.reason)}">
                    🔒 Publish Locked
                  </button>
                  <a href="/admin/research/evidence?provider_id=${p.id}" style="color:#0284c7; font-size:0.75rem; font-weight:600; text-decoration:underline;">
                    Review Claims (${p.pending_claims} pending) &rarr;
                  </a>
                </div>
              `}
            </td>
          </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  </div>


  <!-- Provider Lifecycle & Discovery Management Section -->
  <div class="card" id="provider-lifecycle">
    <div style="display:flex; justify-content:space-between; align-items:center;">
      <div>
        <h2 style="margin-bottom:0.25rem;">Provider Discovery &amp; Lifecycle Management</h2>
        <p style="color:#64748b; margin-top:0; font-size:0.9rem;">
          Lifecycle pipeline: <strong>discovered &rarr; researched &rarr; awaiting expert review &rarr; published (or archived / test)</strong>.
          Only <code>published</code> providers appear on the public comparison table.
        </p>
      </div>
      <div>
        <form method="POST" action="/admin/discover-providers" style="display:inline-block; margin-right:0.5rem;">
          <button type="submit" class="btn" style="background:#2563eb; color:#fff; font-size:0.85rem;">
            🔍 Scan Signals for New Vendors
          </button>
        </form>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th>Provider</th>
          <th>Lifecycle Status</th>
          <th>Website &amp; Category</th>
          <th>Starting Price</th>
          <th>Claims Status</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${allProvidersLifecycle.map(p => {
          let badgeClass = 'badge-draft';
          if (p.status === 'published') badgeClass = 'badge-published';
          else if (p.status === 'researched') badgeClass = 'badge-ready';
          else if (p.status === 'discovered') badgeClass = 'badge-waiting';
          else if (p.status === 'archived') badgeClass = 'badge-rejected';
          else if (p.status === 'test') badgeClass = 'badge-draft';

          const eligibility = checkPublishEligibility(p);

          return `
          <tr>
            <td>
              <strong>${p.name}</strong> ${p.vyohm_owned ? '<span style="font-size:0.7rem; background:#fee2e2; color:#b91c1c; padding:2px 4px; border-radius:3px;">Vyohm Owned</span>' : ''}<br>
              <span style="font-size:0.8rem; color:#64748b;">slug: ${p.slug}</span>
            </td>
            <td>
              <span class="badge ${badgeClass}">${p.status || 'discovered'}</span>
            </td>
            <td>
              <a href="${p.official_website || '#'}" target="_blank" style="color:#2563eb; font-size:0.85rem;">${p.official_website || 'No website'}</a><br>
              <span style="font-size:0.8rem; color:#475569;">${p.category || 'General CRM'}</span>
            </td>
            <td>
              ${p.india_pricing_inr ? `&#8377;${p.india_pricing_inr}/mo` : '<span style="color:#94a3b8; font-size:0.85rem;">Unresearched / Missing</span>'}
            </td>
            <td style="font-size:0.85rem;">
              Claims: <strong>${p.total_claims}</strong><br>
              <span style="color:#16a34a;">Approved: ${p.approved_claims}</span> &middot;
              <span style="color:#d97706;">Pending: ${p.pending_claims}</span> &middot;
              <span style="color:#dc2626;">Rejected: ${p.rejected_claims}</span><br>
              ${p.status === 'researched' ? (
                eligibility.eligible
                  ? '<span style="color:#16a34a; font-size:0.75rem; font-weight:700;">✅ Gate Passed</span>'
                  : `<span style="color:#dc2626; font-size:0.75rem;">Gate Blocked: ${escapeHtml(eligibility.reason)}</span>`
              ) : ''}
            </td>
            <td>
              <div style="display:flex; gap:0.4rem; flex-wrap:wrap; align-items:center;">
                ${p.status === 'discovered' ? `
                  <form method="POST" action="/admin/research-provider" style="display:inline;">
                    <input type="hidden" name="provider_id" value="${p.id}">
                    <input type="hidden" name="redirect_to" value="/admin#provider-lifecycle">
                    <button type="submit" class="btn" style="background:#0284c7; color:#fff; font-size:0.75rem; padding:3px 8px;">
                      🔬 Run Research
                    </button>
                  </form>
                ` : ''}

                ${p.status === 'researched' ? (
                  eligibility.eligible ? `
                    <form method="POST" action="/admin/publish-provider" style="display:inline;">
                      <input type="hidden" name="provider_id" value="${p.id}">
                      <button type="submit" class="btn btn-pub" style="font-size:0.75rem; padding:3px 8px;" onclick="return confirm('Publish provider ${escapeHtml(p.name)}?');">
                        🚀 Publish
                      </button>
                    </form>
                  ` : `
                    <button class="btn" disabled style="background:#cbd5e1; color:#64748b; font-size:0.7rem; padding:3px 6px; cursor:not-allowed;" title="${escapeHtml(eligibility.reason)}">
                      🔒 Publish Blocked
                    </button>
                    <a href="/admin/research/evidence?provider_id=${p.id}" style="font-size:0.7rem; color:#0284c7; text-decoration:underline;">Review Claims &rarr;</a>
                  `
                ) : ''}

                ${p.status === 'published' ? `
                  <a href="/providers/${p.slug}.html" target="_blank" style="font-size:0.75rem; color:#15803d; font-weight:600; text-decoration:none; margin-right:4px;">
                    ✅ Live &nearr;
                  </a>
                  <form method="POST" action="/admin/archive-provider" style="display:inline;">
                    <input type="hidden" name="provider_id" value="${p.id}">
                    <button type="submit" class="btn" style="background:#64748b; color:#fff; font-size:0.75rem; padding:3px 8px;">
                      Archive
                    </button>
                  </form>
                ` : ''}

                ${p.status === 'archived' ? `
                  <form method="POST" action="/admin/unarchive-provider" style="display:inline;">
                    <input type="hidden" name="provider_id" value="${p.id}">
                    <button type="submit" class="btn" style="background:#475569; color:#fff; font-size:0.75rem; padding:3px 8px;">
                      Unarchive
                    </button>
                  </form>
                ` : ''}
              </div>
            </td>
          </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  </div>

  <!-- Provider Q&A Verification Section -->
  <div class="card" id="provider-qa">
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-bottom:0.5rem;">
      <h2 style="margin:0;">Gemini Provider Q&amp;A Research &amp; Expert Verification</h2>
      <span style="font-size:0.8rem; color:#64748b;">Total Providers with Q&amp;A: <strong>${providerQASummary.length}</strong></span>
    </div>
    <p style="color:#64748b; font-size:0.85rem; margin-top:0; margin-bottom:1rem;">
      Independent expert verification of Gemini-researched customer FAQs and community questions. Answers are published only after verification.
    </p>

    ${providerQAError ? `
      <div style="background:#fee2e2; color:#b91c1c; padding:0.75rem 1rem; border-radius:6px; border:1px solid #fecaca; font-size:0.85rem; margin-bottom:1rem;">
        ⚠️ <strong>Provider Q&amp;A Query Error:</strong> ${escapeHtml(providerQAError)}
      </div>
    ` : ''}

    <table>
      <thead>
        <tr>
          <th>Provider</th>
          <th>Total Q&amp;As</th>
          <th>Pending Review</th>
          <th>Verified</th>
          <th>Rejected</th>
          <th>Active Review Link</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        ${providerQASummary.length === 0 ? '<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:1.5rem;">No provider Q&A research found. Run <code>node src/cli.js provider-faq batch</code> to generate research.</td></tr>' : ''}
        ${providerQASummary.map(p => {
          const tok = db.prepare(`
            SELECT token, expires_at, used_at FROM review_tokens 
            WHERE provider_id = ? AND used_at IS NULL 
            ORDER BY id DESC LIMIT 1
          `).get(p.id);
          const isTokExpired = tok && tok.expires_at && new Date(tok.expires_at) < new Date();
          const qaItems = providerQADetails[p.id] || [];

          return `
          <tr>
            <td>
              <strong><a href="/providers/${escapeHtml(p.slug)}.html" target="_blank" style="color:#0f172a; text-decoration:none;">${escapeHtml(p.name)}</a></strong>
              ${qaItems.length > 0 ? `
                <details style="margin-top:0.35rem;">
                  <summary style="font-size:0.75rem; color:#2563eb; cursor:pointer;">
                    View Q&amp;A Questions (${qaItems.length}) &darr;
                  </summary>
                  <ul style="margin:0.35rem 0; padding-left:1.2rem; font-size:0.75rem; color:#475569; max-height:160px; overflow-y:auto;">
                    ${qaItems.map(q => `
                      <li style="margin-bottom:3px;">
                        <span class="badge ${q.verification_status === 'EXPERT_VERIFIED' ? 'badge-published' : q.verification_status === 'REJECTED' ? 'badge-rejected' : 'badge-waiting'}" style="font-size:0.65rem; padding:1px 4px;">${escapeHtml(q.verification_status)}</span>
                        ${escapeHtml(q.cleaned_question || q.question_text || '')}
                      </li>
                    `).join('')}
                  </ul>
                </details>
              ` : ''}
            </td>
            <td>${p.total_qa || p.total_associated || 0}</td>
            <td><span class="badge ${p.pending_count > 0 ? 'badge-review_pending' : 'badge-draft'}">${p.pending_count || 0}</span></td>
            <td><span class="badge badge-published">${p.verified_count || 0}</span></td>
            <td><span class="badge ${p.rejected_count > 0 ? 'badge-rejected' : 'badge-draft'}">${p.rejected_count || 0}</span></td>
            <td>
              ${tok && !isTokExpired ? `
                <a href="/review?token=${escapeHtml(tok.token)}" target="_blank" style="color:#2563eb; font-size:0.85rem; font-weight:600;">🔗 Open Review Portal</a>
              ` : tok && isTokExpired ? `
                <span class="badge badge-rejected" style="font-size:0.7rem;">⚠️ Link Expired</span>
              ` : `
                <span style="color:#94a3b8; font-size:0.8rem;">No active token</span>
              `}
            </td>
            <td>
              <form method="POST" action="/admin/send-review-email" style="display:inline;">
                <input type="hidden" name="type" value="provider">
                <input type="hidden" name="id" value="${p.id}">
                <input type="hidden" name="redirect_to" value="/admin#provider-qa">
                <button type="submit" class="btn" style="background:#0284c7; color:#fff; font-size:0.75rem; padding: 3px 8px;">
                  ${tok && !isTokExpired ? 'Resend' : 'Generate'} Review Email
                </button>
              </form>
            </td>
          </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  </div>

  <!-- Provider Comparisons Section -->
  <div class="card" id="comparisons">
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-bottom:0.5rem;">
      <h2 style="margin:0;">Gemini Provider Comparisons &amp; Research Verification</h2>
      <span style="font-size:0.8rem; color:#64748b;">Total Comparisons: <strong>${comparisons.length}</strong></span>
    </div>
    <p style="color:#64748b; font-size:0.85rem; margin-top:0; margin-bottom:1rem;">
      In-depth competitive CRM comparisons for Indian MSMEs. Comparisons require expert review and admin publishing approval.
    </p>

    ${comparisonsError ? `
      <div style="background:#fee2e2; color:#b91c1c; padding:0.75rem 1rem; border-radius:6px; border:1px solid #fecaca; font-size:0.85rem; margin-bottom:1rem;">
        ⚠️ <strong>Comparisons Query Error:</strong> ${escapeHtml(comparisonsError)}
      </div>
    ` : ''}

    <table>
      <thead>
        <tr>
          <th>ID</th>
          <th>Comparison Title</th>
          <th>Compared Providers</th>
          <th>Status</th>
          <th>Publication State</th>
          <th>Email Notification</th>
          <th>Expert</th>
          <th>Reviewed At</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        ${comparisons.length === 0 ? '<tr><td colspan="9" style="text-align:center; color:#94a3b8; padding:1.5rem;">No provider comparisons yet. Run <code>node src/cli.js research compare ...</code></td></tr>' : ''}
        ${comparisons.map(c => {
          const tok = db.prepare(`
            SELECT token, expires_at, used_at FROM review_tokens 
            WHERE comparison_id = ? AND used_at IS NULL 
            ORDER BY id DESC LIMIT 1
          `).get(c.id);
          const isTokExpired = tok && tok.expires_at && new Date(tok.expires_at) < new Date();

          let providerNames = '—';
          try {
            if (c.comparison_data) {
              const cData = JSON.parse(c.comparison_data);
              if (Array.isArray(cData.providers) && cData.providers.length > 0) {
                providerNames = cData.providers.map(p => p.name || p.slug).filter(Boolean).join(' vs ');
              }
            }
          } catch (_) {}

          return `
          <tr>
            <td>#${c.id}</td>
            <td>
              <strong>${escapeHtml(c.title)}</strong>
              ${tok && !isTokExpired ? `<div style="margin-top:4px;"><a href="/review?token=${escapeHtml(tok.token)}" target="_blank" style="color:#2563eb; font-size:0.85rem; font-weight:600;">🔗 Open Review Portal</a></div>` : ''}
            </td>
            <td style="font-size:0.85rem; color:#334155;"><strong>${escapeHtml(providerNames)}</strong></td>
            <td><span class="badge badge-${escapeHtml(c.status)}">${escapeHtml(c.status)}</span></td>
            <td>
              ${c.status === 'published' ? `
                <span class="badge badge-published">Published</span>
                <a href="/comparisons/${escapeHtml(c.slug)}.html" target="_blank" style="color:#16a34a; font-weight:700; text-decoration:underline; font-size:0.8rem; margin-left:4px;">View Live &nearr;</a>
              ` : c.status === 'approved' ? `
                <span class="badge badge-waiting">Approved (Ready)</span>
              ` : c.status === 'rejected' ? `
                <span class="badge badge-rejected">Rejected</span>
              ` : `
                <span class="badge badge-draft">Draft</span>
              `}
            </td>
            <td>
              <span class="badge badge-${escapeHtml(c.review_email_status || 'not_sent')}">${escapeHtml(c.review_email_status || 'not_sent')}</span>
              ${c.status !== 'published' ? `
                <form method="POST" action="/admin/send-review-email" style="display:inline; margin-left:6px;">
                  <input type="hidden" name="type" value="comparison">
                  <input type="hidden" name="id" value="${c.id}">
                  <input type="hidden" name="redirect_to" value="/admin#comparisons">
                  <button type="submit" class="btn" style="background:#0284c7; color:#fff; font-size:0.75rem; padding: 2px 6px;">
                    ${c.review_email_status === 'sent' && !isTokExpired ? 'Resend' : 'Send'} Email
                  </button>
                </form>
              ` : ''}
            </td>
            <td>${escapeHtml(c.expert_id || '—')}</td>
            <td style="font-size: 0.85rem;">${escapeHtml(c.expert_reviewed_at ? c.expert_reviewed_at.slice(0, 10) : '—')}</td>
            <td>
              ${c.status === 'approved' ? `
                <form method="POST" action="/admin/publish-comparison" style="display:inline;">
                  <input type="hidden" name="comparison_id" value="${c.id}">
                  <input type="hidden" name="redirect_to" value="/admin#comparisons">
                  <button type="submit" class="btn btn-pub">Publish Comparison</button>
                </form>
              ` : c.status === 'published' ? `
                <a href="/comparisons/${escapeHtml(c.slug)}.html" target="_blank" style="color:#2563eb; font-weight:700; text-decoration:underline;">View Live &rarr;</a>
              ` : `
                <span style="color:#94a3b8; font-size: 0.85rem;">Review required</span>
              `}
            </td>
          </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  </div>

  <!-- Social Media Publishing Section (Bluesky AT Protocol) -->
  <div class="card" id="social-queue">
    <div style="display: flex; justify-content: space-between; align-items: center;">
      <h2 style="margin: 0;">Gemini Social Media Publishing (Bluesky AT Protocol)</h2>
      <span style="font-size: 0.85rem; color: #64748b;">
        Handle: <strong>${escapeHtml(process.env.BLUESKY_HANDLE || 'aiatlasindia.bsky.social')}</strong>
      </span>
    </div>
    <p style="color: #64748b; font-size: 0.9rem; margin: 0.5rem 0 1rem 0;">
      Automated Gemini drafts triggered by expert approval. Posts are strictly grounded in verified articles (&lt; 300 chars).
      Publishing occurs <strong>only</strong> when admin explicitly clicks "Publish to Bluesky".
    </p>

    <table>
      <thead>
        <tr>
          <th style="width: 18%;">Article Title</th>
          <th style="width: 14%;">Expert Verification</th>
          <th style="width: 32%;">Gemini-Generated Post</th>
          <th style="width: 12%;">Article URL</th>
          <th style="width: 10%;">Status</th>
          <th style="width: 14%;">Admin Controls</th>
        </tr>
      </thead>
      <tbody>
        ${socialQueue.length === 0 ? '<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding: 2rem;">No social media drafts yet. When an expert approves an article, Gemini will automatically generate a draft here.</td></tr>' : ''}
        ${socialQueue.map(item => {
      let statusBadgeClass = 'badge-draft';
      if (item.status === 'Published' || item.status === 'published') statusBadgeClass = 'badge-published';
      else if (item.status === 'Ready for review' || item.status === 'ready_for_review') statusBadgeClass = 'badge-ready';
      else if (item.status === 'Generating draft' || item.status === 'generating_draft') statusBadgeClass = 'badge-generating';
      else if (item.status === 'Waiting for expert approval' || item.status === 'waiting_for_approval') statusBadgeClass = 'badge-waiting';
      else if (item.status === 'Failed' || item.status === 'failed') statusBadgeClass = 'badge-rejected';

      const postLen = (item.generated_post_text || '').length;
      const isPublished = item.status === 'Published' || item.status === 'published';
      const rkey = item.bluesky_post_uri ? item.bluesky_post_uri.split('/').pop() : '';
      const bskyLink = item.bluesky_post_uri
        ? (item.bluesky_post_uri.startsWith('at://did:plc:mock')
          ? `<span style="font-size:0.75rem; color:#64748b;">[Mock Post] ${escapeHtml(item.bluesky_post_uri)}</span>`
          : `<a href="https://bsky.app/profile/${escapeHtml(process.env.BLUESKY_HANDLE || 'aiatlasindia.bsky.social')}/post/${rkey}" target="_blank" style="color:#0284c7; font-weight:700; text-decoration:underline;">View on Bluesky &rarr;</a>`)
        : '';

      return `
          <tr id="draft-row-${item.id}">
            <td>
              <strong>${escapeHtml(item.article_title)}</strong>
              <div style="font-size: 0.75rem; color: #94a3b8; margin-top: 4px;">
                Type: ${escapeHtml(item.article_type)} #${item.article_id}
              </div>
            </td>
            <td>
              <span class="badge badge-published" style="display:inline-block; margin-bottom: 4px;">
                ${escapeHtml(item.expert_verification_status || 'EXPERT_VERIFIED')}
              </span>
              <div style="font-size: 0.8rem; color: #475569;">
                ${escapeHtml(item.expert_handle || '@suresh_crm')}
              </div>
              <div style="font-size: 0.75rem; color: #94a3b8;">
                Ref: ${escapeHtml((item.expert_approval_ref || '').slice(0, 16))}
              </div>
            </td>
            <td>
              <div style="background: #f1f5f9; padding: 8px 12px; border-radius: 6px; font-size: 0.85rem; border-left: 3px solid #2563eb; white-space: pre-wrap; word-break: break-word;">${escapeHtml(item.generated_post_text || 'Draft generation in progress...')}</div>
              <div style="display:flex; justify-content:space-between; align-items:center; margin-top: 4px; font-size: 0.75rem;">
                <span style="color: ${postLen > 300 ? '#dc2626' : postLen >= 280 ? '#d97706' : '#64748b'}; font-weight: 600;">
                  ${postLen} / 300 chars
                </span>
                <span style="color: #94a3b8;">
                  Created: ${item.generation_timestamp ? item.generation_timestamp.slice(0, 19).replace('T', ' ') : item.created_at.slice(0, 19).replace('T', ' ')}
                </span>
              </div>
              ${item.error_details ? `<div style="background:#fee2e2; color:#b91c1c; padding:4px 8px; border-radius:4px; font-size:0.75rem; margin-top:4px;">Error: ${escapeHtml(item.error_details)}</div>` : ''}
              ${bskyLink ? `<div style="margin-top:6px;">${bskyLink}</div>` : ''}
            </td>
            <td>
              <a href="${escapeHtml(item.article_url)}" target="_blank" style="color: #2563eb; font-size: 0.8rem; word-break: break-all;">
                ${escapeHtml(item.article_url ? item.article_url.replace(/^https?:\/\/[^\/]+/, '') : '')} &nearr;
              </a>
            </td>
            <td>
              <span class="badge ${statusBadgeClass}">${escapeHtml(item.status)}</span>
              ${item.published_at ? `<div style="font-size:0.75rem; color:#15803d; margin-top:4px;">${item.published_at.slice(0, 10)}</div>` : ''}
            </td>
            <td>
              <div style="display: flex; flex-direction: column; gap: 6px;">
                ${!isPublished ? `
                  <form method="POST" action="/admin/social/publish" style="margin: 0;">
                    <input type="hidden" name="draft_id" value="${item.id}">
                    <button type="submit" class="btn btn-pub" style="width: 100%; font-size: 0.8rem; padding: 4px 8px;" onclick="return confirm('Publish this verified draft to Bluesky?');">
                      🚀 Publish to Bluesky
                    </button>
                  </form>
                ` : `
                  <span style="color: #15803d; font-size: 0.8rem; font-weight: 700;">✅ Published</span>
                `}

                <details style="font-size: 0.8rem;">
                  <summary style="cursor: pointer; color: #2563eb; font-weight: 600;">Preview Post</summary>
                  <div class="bsky-preview" style="background:#0f172a; color:#f8fafc; border-radius:8px; padding:12px; margin-top:6px;">
                    <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
                      <div style="width:28px; height:28px; border-radius:50%; background:#2563eb; color:#fff; display:flex; align-items:center; justify-content:center; font-weight:bold; font-size:12px;">AI</div>
                      <div>
                        <div style="font-weight:700; font-size:0.85rem;">AI Atlas India CRM</div>
                        <div style="font-size:0.75rem; color:#94a3b8;">@${escapeHtml(process.env.BLUESKY_HANDLE || 'aiatlasindia.bsky.social')}</div>
                      </div>
                    </div>
                    <div style="white-space:pre-wrap; line-height:1.4; word-break:break-word;">${escapeHtml(item.generated_post_text || '')}</div>
                  </div>
                </details>

                ${!isPublished ? `
                  <details style="font-size: 0.8rem;">
                    <summary style="cursor: pointer; color: #475569; font-weight: 600;">✏️ Edit Post</summary>
                    <form method="POST" action="/admin/social/edit" style="margin-top: 6px;">
                      <input type="hidden" name="draft_id" value="${item.id}">
                      <textarea name="post_text" rows="4" style="width: 100%; box-sizing: border-box; font-family: inherit; font-size: 0.8rem; padding: 6px; border: 1px solid #cbd5e1; border-radius: 4px;" maxlength="300" required>${escapeHtml(item.generated_post_text || '')}</textarea>
                      <div style="display:flex; justify-content:space-between; margin-top:4px;">
                        <button type="submit" class="btn" style="background:#0f172a; color:#fff; font-size:0.75rem; padding:3px 8px;">Save Edit</button>
                      </div>
                    </form>
                  </details>

                  <form method="POST" action="/admin/social/regenerate" style="margin: 0;">
                    <input type="hidden" name="draft_id" value="${item.id}">
                    <button type="submit" class="btn" style="background: #e2e8f0; color: #1e293b; font-size: 0.75rem; padding: 3px 8px; width: 100%;" onclick="return confirm('Regenerate this draft with Gemini? Existing edits will be overwritten.');">
                      ⚡ Regenerate with Gemini
                    </button>
                  </form>
                ` : ''}
              </div>
            </td>
          </tr>
          `;
    }).join('')}
      </tbody>
    </table>
  </div>

  <div class="card">
    <h2>Draft Questions &amp; Publication Gate</h2>
    <table>
      <thead>
        <tr>
          <th>ID</th>
          <th>Title</th>
          <th>Status</th>
          <th>Expert</th>
          <th>Consent At</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        ${questions.map(q => {
      const tok = db.prepare('SELECT token FROM review_tokens WHERE question_id = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1').get(q.id);
      return `
          <tr>
            <td>#${q.id}</td>
            <td>
              <strong>${q.title}</strong>
              ${tok ? `<div style="margin-top:4px;"><a href="/review?token=${tok.token}" target="_blank" style="color:#2563eb; font-size:0.85rem; font-weight:600;">🔗 Open Review Portal</a></div>` : ''}
            </td>
            <td>
              <span class="badge badge-${q.status}">${q.status}</span>
              ${q.status !== 'published' ? `
                <form method="POST" action="/admin/send-review-email" style="display:inline; margin-left:6px;">
                  <input type="hidden" name="type" value="question">
                  <input type="hidden" name="id" value="${q.id}">
                  <button type="submit" class="btn" style="background:#0284c7; color:#fff; font-size:0.75rem; padding: 2px 6px;">Send Email</button>
                </form>
              ` : ''}
            </td>
            <td>${q.expert_handle || '—'}</td>
            <td style="font-size: 0.85rem;">${q.expert_consent_at ? q.expert_consent_at.slice(0, 10) : '—'}</td>
            <td>
              ${q.status === 'approved' ? `
                <form method="POST" action="/admin/publish" style="display:inline;">
                  <input type="hidden" name="question_id" value="${q.id}">
                  <button type="submit" class="btn btn-pub">Publish</button>
                </form>
              ` : q.status === 'published' ? `
                <a href="/questions/${q.slug}.html" target="_blank" style="color:#2563eb; font-weight:600;">View Live</a>
              ` : `
                <span style="color:#94a3b8; font-size: 0.9rem;">Review required</span>
              `}
            </td>
          </tr>
          `;
    }).join('')}
      </tbody>
    </table>
  </div>

  <div class="card" id="audit-log">
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-bottom:0.75rem;">
      <h2 style="margin:0;">Recent Audit Log &amp; Diffs</h2>
      <span style="font-size:0.8rem; color:#64748b;">Showing ${auditEntries.length} entries (Sorted by most recent)</span>
    </div>

    <!-- Audit Log Filter Bar -->
    <form method="GET" action="/admin" style="display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap; margin-bottom:1rem; background:#f8fafc; padding:0.6rem 0.8rem; border-radius:6px; border:1px solid #e2e8f0;">
      <label style="font-size:0.8rem; font-weight:600; color:#475569;">Entity Type:</label>
      <select name="audit_entity" style="font-size:0.8rem; padding:3px 6px; border:1px solid #cbd5e1; border-radius:4px; background:#fff;">
        <option value="all">All Entities</option>
        ${auditEntityTypes.map(t => `<option value="${escapeHtml(t)}" ${auditEntityFilter === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
      </select>

      <label style="font-size:0.8rem; font-weight:600; color:#475569; margin-left:0.5rem;">Action / Actor Search:</label>
      <input type="text" name="audit_action" value="${escapeHtml(auditActionFilter)}" placeholder="Search action or actor..." style="font-size:0.8rem; padding:3px 6px; border:1px solid #cbd5e1; border-radius:4px; min-width:180px;">

      <button type="submit" class="btn" style="background:#0f172a; color:#fff; font-size:0.75rem; padding:4px 10px;">Filter Log</button>
      ${(auditEntityFilter && auditEntityFilter !== 'all') || auditActionFilter ? `
        <a href="/admin#audit-log" style="font-size:0.75rem; color:#dc2626; text-decoration:none; margin-left:4px; font-weight:600;">&times; Reset Filter</a>
      ` : ''}
    </form>

    ${auditError ? `
      <div style="background:#fee2e2; color:#b91c1c; padding:0.75rem 1rem; border-radius:6px; border:1px solid #fecaca; font-size:0.85rem; margin-bottom:1rem;">
        ⚠️ <strong>Audit Log Query Error:</strong> ${escapeHtml(auditError)}
      </div>
    ` : ''}

    <table>
      <thead>
        <tr>
          <th>Time</th>
          <th>Entity</th>
          <th>Action</th>
          <th>Actor</th>
          <th>Change Details</th>
        </tr>
      </thead>
      <tbody>
        ${auditEntries.length === 0 ? `
          <tr><td colspan="5" style="text-align:center; color:#64748b; padding:1.5rem;">No audit records found matching your filter criteria.</td></tr>
        ` : auditEntries.map(a => {
          let detailsHtml = '<span style="color:#94a3b8; font-size:0.8rem;">None recorded</span>';
          if (a.diff_json && a.diff_json.trim()) {
            try {
              const parsed = JSON.parse(a.diff_json);
              detailsHtml = `
                <details>
                  <summary style="cursor:pointer; color:#2563eb; font-size:0.75rem; font-family:sans-serif;">View Details</summary>
                  <pre style="margin:4px 0 0 0; padding:4px 6px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:4px; font-size:0.75rem; max-height:120px; overflow:auto;">${escapeHtml(JSON.stringify(parsed, null, 2))}</pre>
                </details>
              `;
            } catch (_) {
              detailsHtml = `<span style="font-size:0.8rem; font-family:monospace;">${escapeHtml(a.diff_json)}</span>`;
            }
          }
          return `
            <tr>
              <td style="font-size:0.8rem; white-space:nowrap;">${escapeHtml(a.created_at || '—')}</td>
              <td style="font-size:0.85rem;"><span class="badge badge-draft" style="font-size:0.7rem;">${escapeHtml(a.entity_type)}</span> <code>#${escapeHtml(String(a.entity_id))}</code></td>
              <td><strong>${escapeHtml(a.action)}</strong></td>
              <td style="font-size:0.85rem;">${escapeHtml(a.actor || 'system')}</td>
              <td>${detailsHtml}</td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  </div>
  <script>
    // Handle instant loading feedback on all research and discovery forms
    document.addEventListener('submit', function(e) {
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
          setTimeout(() => {
            btn.innerHTML = '⏳ Researching...';
            btn.disabled = true;
            btn.style.opacity = '0.7';
            btn.style.cursor = 'wait';
          }, 0);
        }
      }
    });

    // Restore button states if navigated via back button / bfcache
    window.addEventListener('pageshow', function() {
      document.querySelectorAll('form[data-submitting=true]').forEach(function(f) {
        delete f.dataset.submitting;
        const btn = f.querySelector('button[type=submit]');
        if (btn && btn.dataset.originalText) {
          btn.innerHTML = btn.dataset.originalText;
          btn.disabled = false;
          btn.style.opacity = '1';
          btn.style.cursor = 'pointer';
        }
      });
    });
  </script>
</body>
</html>
    `);
    return true;
  }

  // ── 4. Admin Publish Trigger (POST /admin/publish) ──────────────────────────
  if (pathname === '/admin/publish' && req.method === 'POST') {
    const data = await parseBody(req);
    const qId = data.question_id;
    try {
      return await executeWithDurability(res, '/admin', async () => {
        await publish(qId);
      });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Publish Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  // ── 5. Admin Publish Comparison Trigger (POST /admin/publish-comparison) ───
  if (pathname === '/admin/publish-comparison' && req.method === 'POST') {
    const data = await parseBody(req);
    const compId = data.comparison_id;
    try {
      return await executeWithDurability(res, '/admin', async () => {
        await publishComparison(compId);
      });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Publish Comparison Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  // ── 5B. Admin Publish Provider Trigger (POST /admin/publish-provider) ──────
  if (pathname === '/admin/publish-provider' && req.method === 'POST') {
    const data = await parseBody(req);
    const pId = data.provider_id;
    const actor = data.actor || 'Sakshi Mishra';
    const redirectTo = safeInternalRedirect(data.redirect_to, '/admin#publishing-queue');
    try {
      return await executeWithDurability(res, redirectTo, async () => {
        await publishProvider(pId, actor);
      });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Publish Provider Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="${escapeHtml(redirectTo)}">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  // ── 5C. Admin Run Research for Provider (POST /admin/research-provider & /admin/research/start)
  if ((pathname === '/admin/research-provider' || pathname === '/admin/research/start') && req.method === 'POST') {
    const data = await parseBody(req);
    const pId = data.provider_id ? Number(data.provider_id) : null;
    const slug = data.slug;
    const redirectTo = safeInternalRedirect(data.redirect_to, '/admin#provider-lifecycle');
    try {
      let prov = null;
      if (pId) {
        prov = db.prepare('SELECT slug, name FROM providers WHERE id = ?').get(pId);
      } else if (slug) {
        prov = db.prepare('SELECT slug, name FROM providers WHERE slug = ?').get(slug);
      }
      if (!prov) {
        throw new Error(`Provider not found (id: ${pId}, slug: ${slug})`);
      }

      const pyExec = getPythonExec();
      const scriptPath = path.resolve(__dirname, '../../engine/research.py');
      const proc = await runCoordinatedSubprocess(pyExec, [scriptPath, 'provider', prov.slug]);

      if (proc.status !== 0) {
        throw new Error(`Research process for provider "${prov.name || prov.slug}" failed with exit code ${proc.status}`);
      }

      const dur = await confirmDurability();
      if (!dur.durable) {
        renderDurabilityError(res, dur.error, redirectTo);
        return true;
      }

      res.writeHead(302, { 'Location': redirectTo });
      res.end();
      return true;
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Research Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="/admin#provider-lifecycle">&larr; Back to Provider Lifecycle</a></p>`);
      return true;
    }
  }

  // ── 5C2. Admin Run Batch Research (POST /admin/research/batch) ─────────────
  if (pathname === '/admin/research/batch' && req.method === 'POST') {
    const data = await parseBody(req);
    const limit = Number(data.limit) || 5;
    const redirectTo = safeInternalRedirect(data.redirect_to, '/admin#provider-lifecycle');
    try {
      const pyExec = getPythonExec();
      const scriptPath = path.resolve(__dirname, '../../engine/research.py');
      const proc = await runCoordinatedSubprocess(pyExec, [scriptPath, 'batch', '--limit', String(limit)]);

      if (proc.status !== 0) {
        throw new Error(`Batch research process failed with exit code ${proc.status}`);
      }

      const dur = await confirmDurability();
      if (!dur.durable) {
        renderDurabilityError(res, dur.error, redirectTo);
        return true;
      }

      res.writeHead(302, { 'Location': redirectTo });
      res.end();
      return true;
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Batch Research Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="/admin#provider-lifecycle">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  // ── 5C3. Admin Approve Claim (POST /admin/research/approve-claim) ───────────
  if (pathname === '/admin/research/approve-claim' && req.method === 'POST') {
    const data = await parseBody(req);
    const claimId = Number(data.claim_id);
    const claim = db.prepare('SELECT * FROM provider_claims WHERE id = ?').get(claimId);
    const defaultRedirect = `/admin/research/evidence?provider_id=${claim ? claim.provider_id : ''}`;
    const redirect = safeInternalRedirect(data.redirect_to, defaultRedirect);
    return await executeWithDurability(res, redirect, async () => {
      if (claim) {
        db.prepare(`
          UPDATE provider_claims
          SET expert_status = 'approved', updated_at = datetime('now')
          WHERE id = ?
        `).run(claimId);
        db.prepare(`
          INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
          VALUES ('claim', ?, 'claim_approved_by_expert', ?, 'Sakshi Mishra')
        `).run(claimId, JSON.stringify({ claim_text: claim.claim_text, category: claim.claim_category }));
      }
    });
  }

  // ── 5C4. Admin Reject Claim (POST /admin/research/reject-claim) ─────────────
  if (pathname === '/admin/research/reject-claim' && req.method === 'POST') {
    const data = await parseBody(req);
    const claimId = Number(data.claim_id);
    const reason = data.reason || 'Rejected by expert';
    const claim = db.prepare('SELECT * FROM provider_claims WHERE id = ?').get(claimId);
    const defaultRedirect = `/admin/research/evidence?provider_id=${claim ? claim.provider_id : ''}`;
    const redirect = safeInternalRedirect(data.redirect_to, defaultRedirect);
    return await executeWithDurability(res, redirect, async () => {
      if (claim) {
        db.prepare(`
          UPDATE provider_claims
          SET expert_status = 'rejected', expert_correction = ?, updated_at = datetime('now')
          WHERE id = ?
        `).run(reason, claimId);
        db.prepare(`
          INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
          VALUES ('claim', ?, 'claim_rejected_by_expert', ?, 'Sakshi Mishra')
        `).run(claimId, JSON.stringify({ claim_text: claim.claim_text, reason }));
      }
    });
  }

  // ── 5C5. Admin Request Evidence (POST /admin/research/request-evidence) ──────
  if (pathname === '/admin/research/request-evidence' && req.method === 'POST') {
    const data = await parseBody(req);
    const claimId = Number(data.claim_id);
    const claim = db.prepare('SELECT * FROM provider_claims WHERE id = ?').get(claimId);
    const defaultRedirect = `/admin/research/evidence?provider_id=${claim ? claim.provider_id : ''}`;
    const redirect = safeInternalRedirect(data.redirect_to, defaultRedirect);
    return await executeWithDurability(res, redirect, async () => {
      if (claim) {
        db.prepare(`
          UPDATE provider_claims
          SET research_status = 'needs_manual_review'
          WHERE id = ?
        `).run(claimId);
        db.prepare(`
          INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
          VALUES ('claim', ?, 'evidence_requested_by_expert', ?, 'Sakshi Mishra')
        `).run(claimId, JSON.stringify({ claim_text: claim.claim_text }));
      }
    });
  }

  // ── 5D. Admin Scan Signals for Discovery (POST /admin/discover-providers) ───
  if (pathname === '/admin/discover-providers' && req.method === 'POST') {
    try {
      const pyExec = getPythonExec();
      const scriptPath = path.resolve(__dirname, '../../engine/provider_discovery.py');
      const proc = await runCoordinatedSubprocess(pyExec, [scriptPath]);
      if (proc.status !== 0) {
        throw new Error(`Discovery process failed with exit code ${proc.status}`);
      }
      const dur = await confirmDurability();
      if (!dur.durable) {
        renderDurabilityError(res, dur.error, '/admin');
        return true;
      }
      res.writeHead(302, { 'Location': '/admin' });
      res.end();
      return true;
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Discovery Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  // ── 5E. Admin Archive/Unarchive Provider (POST /admin/archive-provider) ─────
  if (pathname === '/admin/archive-provider' && req.method === 'POST') {
    const data = await parseBody(req);
    return await executeWithDurability(res, '/admin', async () => {
      db.prepare("UPDATE providers SET status = 'archived' WHERE id = ?").run(Number(data.provider_id));
      await build();
    });
  }

  if (pathname === '/admin/unarchive-provider' && req.method === 'POST') {
    const data = await parseBody(req);
    return await executeWithDurability(res, '/admin', async () => {
      db.prepare("UPDATE providers SET status = 'researched' WHERE id = ?").run(Number(data.provider_id));
      await build();
    });
  }

  // ── 5F. Market Discovery Actions ──────────────────────────────────────────
  if (pathname === '/admin/market-discovery/scan' && req.method === 'POST') {
    try {
      return await executeWithDurability(res, '/admin#market-discovery', async () => {
        const { runMarketDiscovery } = require('../collectors/discovery_orchestrator');
        await runMarketDiscovery({ limit: 50, customDb: db });
      });
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Scan Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  if (pathname === '/admin/market-discovery/qualify' && req.method === 'POST') {
    const data = await parseBody(req);
    const candId = Number(data.candidate_id);
    const redirect = safeInternalRedirect(data.redirect_to, '/admin#market-discovery');
    return await executeWithDurability(res, redirect, async () => {
      const cand = db.prepare('SELECT * FROM discovery_candidates WHERE id = ?').get(candId);
      if (cand) {
        let provId = cand.provider_id;
        if (!provId) {
          const slug = cand.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `cand-${cand.id}`;
          const existing = db.prepare('SELECT id FROM providers WHERE slug = ?').get(slug);
          const finalSlug = existing ? `${slug}-${cand.id}` : slug;
          const isVyohm = (cand.name.toLowerCase().includes('vyohm') || cand.name.toLowerCase().includes('wotbot') || cand.name.toLowerCase().includes('shotbot')) ? 1 : 0;
          const r = db.prepare(`
            INSERT INTO providers (slug, name, official_website, category, description, status, vyohm_owned, source_url, source_checked_at, discovered_at)
            VALUES (?, ?, ?, ?, ?, 'discovered', ?, ?, date('now'), datetime('now'))
          `).run(finalSlug, cand.name, cand.official_website || `https://${cand.normalized_domain || finalSlug + '.com'}`, cand.product_category || 'CRM', cand.short_description || '', isVyohm, cand.source_url || '');
          provId = r.lastInsertRowid;
        }
        db.prepare("UPDATE discovery_candidates SET validation_status = 'qualified', rejection_reason = NULL, provider_id = ?, updated_at = datetime('now') WHERE id = ?").run(provId, candId);
        db.prepare("INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor) VALUES ('discovery_candidate', ?, 'candidate_qualified_by_admin', ?, 'admin')").run(
          candId, JSON.stringify({ name: cand.name, linked_provider_id: provId })
        );
      }
    });
  }

  if (pathname === '/admin/market-discovery/review' && req.method === 'POST') {
    const data = await parseBody(req);
    const candId = Number(data.candidate_id);
    const redirect = safeInternalRedirect(data.redirect_to, '/admin#market-discovery');
    return await executeWithDurability(res, redirect, async () => {
      db.prepare("UPDATE discovery_candidates SET validation_status = 'needs_review', updated_at = datetime('now') WHERE id = ?").run(candId);
      db.prepare("INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor) VALUES ('discovery_candidate', ?, 'marked_needs_review', '{}', 'admin')").run(candId);
    });
  }

  if (pathname === '/admin/market-discovery/reject' && req.method === 'POST') {
    const data = await parseBody(req);
    const candId = Number(data.candidate_id);
    const reason = data.reason || 'Manually rejected by admin';
    const redirect = safeInternalRedirect(data.redirect_to, '/admin#market-discovery');
    return await executeWithDurability(res, redirect, async () => {
      db.prepare("UPDATE discovery_candidates SET validation_status = 'rejected', rejection_reason = ?, updated_at = datetime('now') WHERE id = ?").run(reason, candId);
      db.prepare("INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor) VALUES ('discovery_candidate', ?, 'candidate_rejected_by_admin', ?, 'admin')").run(
        candId, JSON.stringify({ reason })
      );
    });
  }

  if (pathname === '/admin/market-discovery/resolve-duplicate' && req.method === 'POST') {
    const data = await parseBody(req);
    const candId = Number(data.candidate_id);
    const provId = Number(data.provider_id);
    const redirect = safeInternalRedirect(data.redirect_to, '/admin#market-discovery');
    return await executeWithDurability(res, redirect, async () => {
      const prov = db.prepare('SELECT name FROM providers WHERE id = ?').get(provId);
      db.prepare("UPDATE discovery_candidates SET duplicate_of_id = ?, duplicate_provider_name = ?, updated_at = datetime('now') WHERE id = ?").run(provId, prov ? prov.name : 'Unknown', candId);
      db.prepare("INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor) VALUES ('discovery_candidate', ?, 'duplicate_resolved_by_admin', ?, 'admin')").run(
        candId, JSON.stringify({ duplicate_of_id: provId, provider_name: prov ? prov.name : null })
      );
    });
  }

  // ── 6. Admin Send Review Email Trigger (POST /admin/send-review-email) ─────
  if (pathname === '/admin/send-review-email' && req.method === 'POST') {
    const data = await parseBody(req);
    try {
      if (data.type === 'provider') {
        await sendProviderQAReviewInvitation(data.id);
      } else if (data.type === 'comparison') {
        await sendComparisonReviewInvitation(data.id);
      } else {
        await sendReviewInvitation(data.id);
      }
      res.writeHead(302, { 'Location': '/admin' });
      res.end();
      return true;
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Send Email Failed</h1><p>${err.message}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  // ── 7. Admin Social Publish Trigger (POST /admin/social/publish) ───────────
  if (pathname === '/admin/social/publish' && req.method === 'POST') {
    const data = await parseBody(req);
    const draftId = data.draft_id;
    try {
      return await executeWithDurability(res, '/admin#social-queue', async () => {
        const { publishToBluesky } = require('../social/publisher');
        await publishToBluesky({ draftId, customDb: db });
      });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Social Publish Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  // ── 8. Admin Social Edit Trigger (POST /admin/social/edit) ──────────────────
  if (pathname === '/admin/social/edit' && req.method === 'POST') {
    const data = await parseBody(req);
    const draftId = data.draft_id;
    const postText = data.post_text;
    try {
      return await executeWithDurability(res, '/admin#social-queue', async () => {
        const { updateSocialDraft } = require('../social/publisher');
        await updateSocialDraft({ draftId, postText, customDb: db });
      });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Draft Edit Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  // ── 9. Admin Social Regenerate Trigger (POST /admin/social/regenerate) ─────
  if (pathname === '/admin/social/regenerate' && req.method === 'POST') {
    const data = await parseBody(req);
    const draftId = data.draft_id;
    try {
      return await executeWithDurability(res, '/admin#social-queue', async () => {
        const draft = db.prepare('SELECT * FROM social_publications WHERE id = ?').get(Number(draftId));
        if (!draft) throw new Error(`Draft #${draftId} not found.`);
        const { generateSocialDraft } = require('../social/publisher');
        await generateSocialDraft({
          articleType: draft.article_type,
          articleId: draft.article_id,
          expertHandle: draft.expert_handle,
          forceRegenerate: true,
          customDb: db
        });
      });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Regeneration Failed</h1><p>${escapeHtml(err.message)}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  return false;
}

function createServer(port = 3001) {
  const server = http.createServer(async (req, res) => {
    const handled = await handleReviewRequest(req, res);
    if (!handled) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    }
  });

  return server;
}

if (require.main === module) {
  const port = process.env.REVIEW_PORT || 3001;
  (async () => {
    try {
      await initApplicationDatabase();
      const s = createServer(port);
      s.listen(port, () => {
        console.log(`\n======================================================`);
        console.log(`  Level 4 Review Server & Admin Dashboard Active!`);
        console.log(`  Admin Dashboard: http://localhost:${port}/admin`);
        console.log(`======================================================\n`);
      });
    } catch (err) {
      console.error('[Fatal Review Server Startup Error]:', err.message);
      process.exit(1);
    }
  })();
}

module.exports = { createServer, computeDiff, handleReviewRequest, checkPublishEligibility, safeInternalRedirect };
