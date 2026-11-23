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

const http  = require('http');
const url   = require('url');
const { getDb } = require('../db/db');
const { publish, publishComparison } = require('../engine/publish');
const { recordReview } = require('../record-review');
const { sendReviewInvitation, sendComparisonReviewInvitation, sendProviderQAReviewInvitation } = require('./sender');
const { build } = require('../build');

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        if (req.headers['content-type']?.includes('application/json')) {
          resolve(JSON.parse(body || '{}'));
        } else {
          const params = new URLSearchParams(body);
          const obj = {};
          for (const [k, v] of params) obj[k] = v;
          resolve(obj);
        }
      } catch (e) { resolve({}); }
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

async function handleReviewRequest(req, res) {
  const parsedUrl = url.parse(req.url, true);
  const pathname  = parsedUrl.pathname;
  const db        = await getDb();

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
        try { sources = JSON.parse(item.supporting_sources_json || '[]'); } catch (_) {}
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
      try { compData = JSON.parse(comp.comparison_data); } catch (_) {}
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
    const answers  = db.prepare('SELECT * FROM answers WHERE question_id = ?').all(question.id);
    const firstAnswer = answers[0] || { body_md: '', sources: '[]' };
    let sources = [];
    try { sources = JSON.parse(firstAnswer.sources); } catch (_) {}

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
    const data = await parseBody(req);
    const token = data.token;
    const action = data.action;

    const tokenRecord = db.prepare('SELECT * FROM review_tokens WHERE token = ?').get(token);
    if (!tokenRecord || tokenRecord.used_at) {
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

      try {
        await build();
      } catch (e) {
        console.error('Rebuild failed after Q&A verification:', e);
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

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`
      <h1>Review Successfully Submitted!</h1>
      <p>Question #${qId} has been marked as <strong>Approved</strong> with your consent.</p>
      <p><a href="/admin">&larr; Go to Admin Dashboard</a></p>
    `);
    return true;
  }

  // ── 3. Admin Dashboard (GET /admin) ────────────────────────────────────────
  if (pathname === '/admin' && req.method === 'GET') {
    const questions = db.prepare('SELECT * FROM questions ORDER BY id DESC').all();
    const comparisons = db.prepare('SELECT * FROM provider_comparisons ORDER BY id DESC').all();
    const publishedCountRow = db.prepare("SELECT COUNT(*) as count FROM answers WHERE status = 'published'").get();
    const publishedCount = publishedCountRow?.count || 0;
    const auditEntries = db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 20").all();

    const providerQASummary = db.prepare(`
      SELECT p.id, p.name, p.slug,
             COUNT(a.id) as total_qa,
             SUM(CASE WHEN a.verification_status = 'PENDING' THEN 1 ELSE 0 END) as pending_count,
             SUM(CASE WHEN a.verification_status = 'EXPERT_VERIFIED' THEN 1 ELSE 0 END) as verified_count,
             SUM(CASE WHEN a.verification_status = 'REJECTED' THEN 1 ELSE 0 END) as rejected_count
      FROM providers p
      LEFT JOIN provider_answers a ON p.id = a.provider_id
      GROUP BY p.id
      HAVING total_qa > 0
      ORDER BY p.name ASC
    `).all();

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
    .badge-draft { background: #f1f5f9; color: #475569; }
    .badge-rejected { background: #fee2e2; color: #b91c1c; }
    .badge-review_pending { background: #fef3c7; color: #b45309; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
    th, td { padding: 0.75rem; border-bottom: 1px solid #e2e8f0; text-align: left; }
    th { background: #f8fafc; }
    .btn { padding: 0.4rem 0.8rem; border-radius: 4px; border: none; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-block; }
    .btn-pub { background: #16a34a; color: #fff; }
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

  <!-- Provider Q&A Verification Section -->
  <div class="card">
    <h2>Gemini Provider Q&amp;A Research &amp; Expert Verification</h2>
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
        ${providerQASummary.length === 0 ? '<tr><td colspan="7" style="text-align:center; color:#94a3b8;">No provider Q&A research found. Run <code>node src/cli.js provider-faq batch</code></td></tr>' : ''}
        ${providerQASummary.map(p => {
          const tok = db.prepare('SELECT token FROM review_tokens WHERE provider_id = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1').get(p.id);
          return `
          <tr>
            <td>
              <strong><a href="/providers/${p.slug}.html" target="_blank">${p.name}</a></strong>
            </td>
            <td>${p.total_qa}</td>
            <td><span class="badge ${p.pending_count > 0 ? 'badge-review_pending' : 'badge-draft'}">${p.pending_count}</span></td>
            <td><span class="badge badge-published">${p.verified_count}</span></td>
            <td><span class="badge ${p.rejected_count > 0 ? 'badge-rejected' : 'badge-draft'}">${p.rejected_count}</span></td>
            <td>
              ${tok ? `<a href="/review?token=${tok.token}" target="_blank" style="color:#2563eb; font-size:0.85rem; font-weight:600;">🔗 Open Review Portal</a>` : '<span style="color:#94a3b8; font-size:0.8rem;">No active token</span>'}
            </td>
            <td>
              <form method="POST" action="/admin/send-review-email" style="display:inline;">
                <input type="hidden" name="type" value="provider">
                <input type="hidden" name="id" value="${p.id}">
                <button type="submit" class="btn" style="background:#0284c7; color:#fff; font-size:0.75rem; padding: 3px 8px;">
                  ${tok ? 'Resend' : 'Send'} Review Email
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
  <div class="card">
    <h2>Gemini Provider Comparisons &amp; Research Verification</h2>
    <table>
      <thead>
        <tr>
          <th>ID</th>
          <th>Comparison Title</th>
          <th>Status</th>
          <th>Email Notification</th>
          <th>Expert</th>
          <th>Reviewed At</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        ${comparisons.length === 0 ? '<tr><td colspan="7" style="text-align:center; color:#94a3b8;">No provider comparisons yet. Run <code>node src/cli.js research compare ...</code></td></tr>' : ''}
        ${comparisons.map(c => {
          const tok = db.prepare('SELECT token FROM review_tokens WHERE comparison_id = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1').get(c.id);
          return `
          <tr>
            <td>#${c.id}</td>
            <td>
              <strong>${c.title}</strong>
              ${tok ? `<div style="margin-top:4px;"><a href="/review?token=${tok.token}" target="_blank" style="color:#2563eb; font-size:0.85rem; font-weight:600;">🔗 Open Review Portal</a></div>` : ''}
            </td>
            <td><span class="badge badge-${c.status}">${c.status}</span></td>
            <td>
              <span class="badge badge-${c.review_email_status}">${c.review_email_status}</span>
              ${c.status !== 'published' ? `
                <form method="POST" action="/admin/send-review-email" style="display:inline; margin-left:6px;">
                  <input type="hidden" name="type" value="comparison">
                  <input type="hidden" name="id" value="${c.id}">
                  <button type="submit" class="btn" style="background:#0284c7; color:#fff; font-size:0.75rem; padding: 2px 6px;">
                    ${c.review_email_status === 'sent' ? 'Resend' : 'Send'} Email
                  </button>
                </form>
              ` : ''}
            </td>
            <td>${c.expert_id || '—'}</td>
            <td style="font-size: 0.85rem;">${c.expert_reviewed_at ? c.expert_reviewed_at.slice(0, 10) : '—'}</td>
            <td>
              ${c.status === 'approved' ? `
                <form method="POST" action="/admin/publish-comparison" style="display:inline;">
                  <input type="hidden" name="comparison_id" value="${c.id}">
                  <button type="submit" class="btn btn-pub">Publish Comparison</button>
                </form>
              ` : c.status === 'published' ? `
                <a href="/comparisons/${c.slug}.html" target="_blank" style="color:#2563eb; font-weight:700; text-decoration:underline;">View Live &rarr;</a>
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

  <div class="card">
    <h2>Recent Audit Log &amp; Diffs</h2>
    <table>
      <thead>
        <tr>
          <th>Time</th>
          <th>Entity</th>
          <th>Action</th>
          <th>Actor</th>
          <th>Diff Summary</th>
        </tr>
      </thead>
      <tbody>
        ${auditEntries.map(a => `
          <tr>
            <td style="font-size:0.8rem;">${a.created_at}</td>
            <td>${a.entity_type} #${a.entity_id}</td>
            <td><strong>${a.action}</strong></td>
            <td>${a.actor || 'system'}</td>
            <td style="font-size:0.8rem; font-family:monospace;">${a.diff_json ? a.diff_json.slice(0, 80) + '...' : ''}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  </div>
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
      await publish(qId);
      res.writeHead(302, { 'Location': '/admin' });
      res.end();
      return true;
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Publish Failed</h1><p>${err.message}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
  }

  // ── 5. Admin Publish Comparison Trigger (POST /admin/publish-comparison) ───
  if (pathname === '/admin/publish-comparison' && req.method === 'POST') {
    const data = await parseBody(req);
    const compId = data.comparison_id;
    try {
      await publishComparison(compId);
      res.writeHead(302, { 'Location': '/admin' });
      res.end();
      return true;
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h1>Publish Comparison Failed</h1><p>${err.message}</p><p><a href="/admin">&larr; Back to Admin</a></p>`);
      return true;
    }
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
  const s = createServer(port);
  s.listen(port, () => {
    console.log(`\n======================================================`);
    console.log(`  Level 4 Review Server & Admin Dashboard Active!`);
    console.log(`  Admin Dashboard: http://localhost:${port}/admin`);
    console.log(`======================================================\n`);
  });
}

module.exports = { createServer, computeDiff, handleReviewRequest };
