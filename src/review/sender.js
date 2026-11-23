'use strict';

/**
 * src/review/sender.js
 * Generates one-time review tokens and delivers invitation links to independent experts
 * using the Resend API (https://resend.com).
 *
 * Guardrails:
 * 1. Never hardcode API keys or credentials.
 * 2. 48-hour token expiry.
 * 3. Mock mode during development if credentials missing (clearly logged: NO real email sent).
 * 4. Never claim an email was sent unless Resend confirms successful delivery.
 * 5. Full audit logging of delivery attempts.
 */

const crypto = require('crypto');
const { Resend } = require('resend');
const { getDb } = require('../db/db');

/**
 * Generates an HTML email body for expert review invitation.
 */
function buildEmailHtml(questionTitle, expertHandle, reviewUrl, expiresAt) {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #1e293b; padding: 24px; line-height: 1.6; }
    .container { background-color: #ffffff; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 8px; padding: 32px; box-shadow: 0 1px 3px rgba(0,0,0,0.05); }
    .header { border-bottom: 2px solid #2563eb; padding-bottom: 16px; margin-bottom: 24px; }
    .logo { font-size: 20px; font-weight: 800; color: #0f172a; text-decoration: none; }
    .title { font-size: 18px; font-weight: 700; color: #0f172a; margin: 16px 0; }
    .button { display: inline-block; background-color: #2563eb; color: #ffffff !important; font-weight: 600; text-decoration: none; padding: 12px 24px; border-radius: 6px; margin: 20px 0; }
    .token-box { background-color: #f1f5f9; border-radius: 6px; padding: 12px; font-family: monospace; font-size: 13px; word-break: break-all; margin: 16px 0; }
    .footer { margin-top: 32px; border-top: 1px solid #e2e8f0; padding-top: 16px; font-size: 13px; color: #64748b; }
    .disclosure { background-color: #fffbeb; border-left: 3px solid #f59e0b; padding: 10px 14px; font-size: 13px; margin-top: 16px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <span class="logo">AI Atlas India &middot; <span style="color:#2563eb;">CRM Section</span></span>
    </div>

    <p>Hello <strong>${expertHandle}</strong>,</p>

    <p>You have been invited as an independent domain expert to review and fact-check a candidate CRM guide for Indian MSMEs:</p>

    <div class="title">"${questionTitle}"</div>

    <p>Please review the draft content, verify pricing in ₹, WhatsApp API status, Tally integration claims, and submit your verdict (Approve, Edit, or Reject):</p>

    <div style="text-align: center;">
      <a href="${reviewUrl}" class="button" target="_blank">Open Private Review Page &rarr;</a>
    </div>

    <p style="font-size: 13px; color: #64748b;">Or copy this secure one-time link into your browser:</p>
    <div class="token-box">${reviewUrl}</div>

    <p style="font-size: 13px; color: #b91c1c;">
      <strong>Security Notice:</strong> This single-use link expires in 48 hours (${expiresAt}).
    </p>

    <div class="disclosure">
      <strong>Independent Editorial Policy:</strong> AI Atlas India covers all CRM providers objectively by the same rules. We require your written confirmation that claims are verified against official sources.
    </div>

    <div class="footer">
      &copy; Vyohm AI Private Limited &middot; AI Atlas India Content Engine &middot; crm.aiatlasindia.com
    </div>
  </div>
</body>
</html>
  `.trim();
}

/**
 * Generates a one-time token and delivers an expert review link via Resend.
 * @param {number|string} questionId
 * @param {object} [expertInfo] - { email, handle } (optional; falls back to EXPERT_EMAIL and EXPERT_HANDLE)
 * @param {object} [options] - { baseUrl, hoursValid, client }
 * @returns {Promise<object>}
 */
async function sendReviewInvitation(questionId, expertInfo = {}, options = {}) {
  if (!questionId) throw new Error('questionId is required.');

  // Resolve recipient email from expertInfo or EXPERT_EMAIL environment variable
  const recipientEmail = (expertInfo && expertInfo.email) || process.env.EXPERT_EMAIL;
  if (!recipientEmail) {
    throw new Error('expertInfo.email or EXPERT_EMAIL environment variable is required.');
  }

  const expertHandle = (expertInfo && expertInfo.handle) || process.env.EXPERT_HANDLE || recipientEmail;
  const expertObj = { email: recipientEmail, handle: expertHandle };

  const db = await getDb();
  const qId = Number(questionId);

  const question = db.prepare('SELECT * FROM questions WHERE id = ?').get(qId);
  if (!question) throw new Error(`Question #${qId} not found.`);
  if (question.status === 'published') throw new Error(`Question #${qId} is already published.`);

  // 1. Generate cryptographically secure one-time token (48-char hex)
  const token = crypto.randomBytes(24).toString('hex');
  const hoursValid = options.hoursValid || 48;
  const expiresAt = new Date(Date.now() + hoursValid * 3600 * 1000).toISOString();

  // 2. Store token in database
  db.prepare(`
    INSERT INTO review_tokens (question_id, token, expert_email, expert_handle, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(qId, token, expertObj.email, expertObj.handle, expiresAt);

  // Update question status to review_pending if supported by schema
  try {
    if (question.status === 'draft') {
      db.prepare("UPDATE questions SET status = 'review_pending' WHERE id = ?").run(qId);
    }
  } catch (_) {}

  const baseUrl = options.baseUrl || process.env.REVIEW_BASE_URL || 'http://localhost:3000';
  const reviewUrl = `${baseUrl}/review?token=${token}`;

  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const fromEmail = process.env.REVIEW_FROM_EMAIL || 'AI Atlas India <onboarding@resend.dev>';
  let deliveryResult = null;

  // 3. Email Delivery via Resend (or Mock Mode if credentials missing)
  if (!apiKey && !options.client) {
    // ── MOCK MODE (Zero credentials configured) ──────────────────────────────
    console.log(`\n======================================================`);
    console.log(`  [RESEND MOCK MODE] RESEND_API_KEY is not configured.`);
    console.log(`  ⚠️  NO REAL EMAIL WAS SENT.`);
    console.log(`  Question  : #${qId} - "${question.title}"`);
    console.log(`  To Email  : ${expertObj.email} (${expertObj.handle})`);
    console.log(`  From Email: ${fromEmail}`);
    console.log(`  Review URL: ${reviewUrl}`);
    console.log(`  Expires   : ${expiresAt} (48h)`);
    console.log(`======================================================\n`);

    deliveryResult = {
      provider: 'resend',
      status: 'mocked',
      sent: false,
      to: expertObj.email,
      from: fromEmail,
      note: 'RESEND_API_KEY not configured. Simulated delivery only — no real email sent.'
    };

    db.prepare(`
      INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
      VALUES ('question', ?, 'review_invitation_mocked', ?, ?)
    `).run(
      qId,
      JSON.stringify({
        email: expertObj.email,
        handle: expertObj.handle,
        expires_at: expiresAt,
        delivery: deliveryResult
      }),
      'system'
    );
  } else {
    // ── LIVE RESEND API DELIVERY ─────────────────────────────────────────────
    const resend = options.client || new Resend(apiKey);
    const emailHtml = buildEmailHtml(question.title, expertObj.handle, reviewUrl, expiresAt);

    try {
      const { data, error } = await resend.emails.send({
        from: fromEmail,
        to: expertObj.email,
        subject: `[Review Request] AI Atlas India CRM Guide: "${question.title}"`,
        html: emailHtml,
        text: `Hello ${expertObj.handle},\n\nYou have been invited to review: "${question.title}".\nReview URL (expires in 48h): ${reviewUrl}\n\nAI Atlas India Editorial Team`
      });

      if (error) {
        console.error(`[Resend Error] Delivery failed:`, error.message);
        db.prepare(`
          INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
          VALUES ('question', ?, 'review_email_delivery_failed', ?, ?)
        `).run(
          qId,
          JSON.stringify({ email: expertObj.email, error: error.message }),
          'system'
        );
        throw new Error(`Resend email delivery failed: ${error.message}`);
      }

      if (!data || !data.id) {
        throw new Error('Resend API did not return a valid message confirmation ID.');
      }

      console.log(`[Resend Success] Review invitation sent to ${expertObj.email} (Message ID: ${data.id})`);

      deliveryResult = {
        provider: 'resend',
        status: 'sent',
        sent: true,
        messageId: data.id,
        to: expertObj.email,
        from: fromEmail
      };

      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('question', ?, 'review_invitation_sent', ?, ?)
      `).run(
        qId,
        JSON.stringify({
          email: expertObj.email,
          handle: expertObj.handle,
          expires_at: expiresAt,
          resend_id: data.id
        }),
        'system'
      );
    } catch (err) {
      if (err.message.startsWith('Resend email delivery failed:')) throw err;
      console.error(`[Resend Exception]`, err.message);
      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('question', ?, 'review_email_delivery_failed', ?, ?)
      `).run(
        qId,
        JSON.stringify({ email: expertObj.email, error: err.message }),
        'system'
      );
      throw new Error(`Failed to deliver email via Resend: ${err.message}`);
    }
  }

  return {
    questionId: qId,
    token,
    reviewUrl,
    expiresAt,
    expert: expertObj,
    delivery: deliveryResult
  };
}

/**
 * Delivers an expert review invitation for a provider comparison via Resend.
 * @param {number|string} comparisonId
 * @param {object} [expertInfo]
 * @param {object} [options]
 */
async function sendComparisonReviewInvitation(comparisonId, expertInfo = {}, options = {}) {
  if (!comparisonId) throw new Error('comparisonId is required.');

  const recipientEmail = (expertInfo && expertInfo.email) || process.env.EXPERT_EMAIL;
  if (!recipientEmail) {
    throw new Error('expertInfo.email or EXPERT_EMAIL environment variable is required.');
  }

  const expertHandle = (expertInfo && expertInfo.handle) || process.env.EXPERT_HANDLE || recipientEmail;
  const expertObj = { email: recipientEmail, handle: expertHandle };

  const db = await getDb();
  const compId = Number(comparisonId);

  const comp = db.prepare('SELECT * FROM provider_comparisons WHERE id = ?').get(compId);
  if (!comp) throw new Error(`Comparison #${compId} not found.`);

  const token = crypto.randomBytes(24).toString('hex');
  const hoursValid = options.hoursValid || 48;
  const expiresAt = new Date(Date.now() + hoursValid * 3600 * 1000).toISOString();

  db.prepare(`
    INSERT INTO review_tokens (comparison_id, token, expert_email, expert_handle, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(compId, token, expertObj.email, expertObj.handle, expiresAt);

  const baseUrl = options.baseUrl || process.env.REVIEW_BASE_URL || 'http://localhost:3000';
  const reviewUrl = `${baseUrl}/review?token=${token}`;

  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const fromEmail = process.env.REVIEW_FROM_EMAIL || 'AI Atlas India <onboarding@resend.dev>';
  let deliveryResult = null;

  if (!apiKey && !options.client) {
    console.log(`\n======================================================`);
    console.log(`  [RESEND MOCK MODE] RESEND_API_KEY is not configured.`);
    console.log(`  Comparison: #${compId} - "${comp.title}"`);
    console.log(`  To Email  : ${expertObj.email} (${expertObj.handle})`);
    console.log(`  Review URL: ${reviewUrl}`);
    console.log(`======================================================\n`);

    deliveryResult = {
      provider: 'resend',
      status: 'mocked',
      sent: false,
      to: expertObj.email,
      from: fromEmail,
      note: 'Simulated delivery only'
    };

    db.prepare("UPDATE provider_comparisons SET review_email_sent_at = datetime('now'), review_email_status = 'mocked' WHERE id = ?").run(compId);
  } else {
    const resend = options.client || new Resend(apiKey);
    const emailHtml = buildEmailHtml(comp.title, expertObj.handle, reviewUrl, expiresAt);

    try {
      const { data, error } = await resend.emails.send({
        from: fromEmail,
        to: expertObj.email,
        subject: `[Review Required] AI Atlas India CRM Research: "${comp.title}"`,
        html: emailHtml,
        text: `Hello ${expertObj.handle},\n\nYou have been invited to verify CRM research: "${comp.title}".\nReview URL: ${reviewUrl}\n\nAI Atlas India Editorial Team`
      });

      if (error) {
        db.prepare("UPDATE provider_comparisons SET review_email_sent_at = datetime('now'), review_email_status = 'failed' WHERE id = ?").run(compId);
        throw new Error(`Resend email delivery failed: ${error.message}`);
      }

      deliveryResult = {
        provider: 'resend',
        status: 'sent',
        sent: true,
        messageId: data.id,
        to: expertObj.email,
        from: fromEmail
      };

      db.prepare("UPDATE provider_comparisons SET review_email_sent_at = datetime('now'), review_email_status = 'sent' WHERE id = ?").run(compId);

      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('comparison', ?, 'review_email_sent', ?, ?)
      `).run(compId, JSON.stringify({ email: expertObj.email, resend_id: data.id }), 'system');

      console.log(`[Resend Success] Review invitation sent for comparison #${compId} to ${expertObj.email} (Message ID: ${data.id})`);
    } catch (err) {
      db.prepare("UPDATE provider_comparisons SET review_email_sent_at = datetime('now'), review_email_status = 'failed' WHERE id = ?").run(compId);
      throw err;
    }
  }

  return {
    comparisonId: compId,
    token,
    reviewUrl,
    expiresAt,
    expert: expertObj,
    delivery: deliveryResult
  };
}

/**
 * Delivers an expert review invitation for provider Q&A research via Resend.
 * @param {number|string} providerId
 * @param {object} [expertInfo]
 * @param {object} [options]
 */
async function sendProviderQAReviewInvitation(providerId, expertInfo = {}, options = {}) {
  if (!providerId) throw new Error('providerId is required.');

  const recipientEmail = (expertInfo && expertInfo.email) || process.env.EXPERT_EMAIL;
  if (!recipientEmail) {
    throw new Error('expertInfo.email or EXPERT_EMAIL environment variable is required.');
  }

  const expertHandle = (expertInfo && expertInfo.handle) || process.env.EXPERT_HANDLE || recipientEmail;
  const expertObj = { email: recipientEmail, handle: expertHandle };

  const db = await getDb();
  let prov;
  if (typeof providerId === 'string' && isNaN(Number(providerId))) {
    prov = db.prepare('SELECT * FROM providers WHERE slug = ?').get(providerId);
  } else {
    prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(Number(providerId));
  }
  if (!prov) throw new Error(`Provider #${providerId} not found.`);

  const token = crypto.randomBytes(24).toString('hex');
  const hoursValid = options.hoursValid || 48;
  const expiresAt = new Date(Date.now() + hoursValid * 3600 * 1000).toISOString();

  db.prepare(`
    INSERT INTO review_tokens (provider_id, token, expert_email, expert_handle, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(prov.id, token, expertObj.email, expertObj.handle, expiresAt);

  const baseUrl = options.baseUrl || process.env.REVIEW_BASE_URL || 'http://localhost:3000';
  const reviewUrl = `${baseUrl}/review?token=${token}`;

  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const fromEmail = process.env.REVIEW_FROM_EMAIL || 'AI Atlas India <onboarding@resend.dev>';
  let deliveryResult = null;

  if (!apiKey && !options.client) {
    console.log(`\n======================================================`);
    console.log(`  [RESEND MOCK MODE] RESEND_API_KEY is not configured.`);
    console.log(`  Provider Q&A: #${prov.id} - "${prov.name}"`);
    console.log(`  To Email    : ${expertObj.email} (${expertObj.handle})`);
    console.log(`  Review URL  : ${reviewUrl}`);
    console.log(`======================================================\n`);

    deliveryResult = {
      provider: 'resend',
      status: 'mocked',
      sent: false,
      to: expertObj.email,
      from: fromEmail,
      note: 'Simulated delivery only'
    };
  } else {
    const resend = options.client || new Resend(apiKey);
    const emailHtml = buildEmailHtml(`Q&A Fact-Check for ${prov.name}`, expertObj.handle, reviewUrl, expiresAt);

    try {
      const { data, error } = await resend.emails.send({
        from: fromEmail,
        to: expertObj.email,
        subject: `[Review Required] AI Atlas India CRM Q&A Research: "${prov.name}"`,
        html: emailHtml,
        text: `Hello ${expertObj.handle},\n\nYou have been invited to verify CRM Q&A research for "${prov.name}".\nReview URL: ${reviewUrl}\n\nAI Atlas India Editorial Team`
      });

      if (error) {
        throw new Error(`Resend email delivery failed: ${error.message}`);
      }

      deliveryResult = {
        provider: 'resend',
        status: 'sent',
        sent: true,
        messageId: data.id,
        to: expertObj.email,
        from: fromEmail
      };

      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('provider_qa', ?, 'review_email_sent', ?, ?)
      `).run(prov.id, JSON.stringify({ email: expertObj.email, resend_id: data.id }), 'system');

      console.log(`[Resend Success] Review invitation sent for provider '${prov.name}' to ${expertObj.email} (Message ID: ${data.id})`);
    } catch (err) {
      throw err;
    }
  }

  return {
    providerId: prov.id,
    providerName: prov.name,
    token,
    reviewUrl,
    expiresAt,
    expert: expertObj,
    delivery: deliveryResult
  };
}

module.exports = {
  sendReviewInvitation,
  sendComparisonReviewInvitation,
  sendProviderQAReviewInvitation,
  buildEmailHtml
};
