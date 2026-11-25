'use strict';

require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });

/**
 * src/social/publisher.js
 * Automated Gemini-to-Bluesky Social Publishing Engine for AI Atlas India CRM.
 * Integrates:
 * 1. Post-approval Gemini post drafting strictly grounded in verified articles.
 * 2. Strict safeguards (<300 chars, Indian MSME context, Vyohm disclosures, no hallucinations).
 * 3. Bluesky AT Protocol publishing via @atproto/api with mock fallback.
 * 4. Social queue management and audit logging.
 */

const path = require('path');
const fs = require('fs');
const { getDb } = require('../db/db');

// Safe post length limit for Bluesky (Protocol hard limit: 300 graphemes)
const MAX_BLUESKY_POST_LENGTH = 300;
const SITE_BASE_URL = process.env.SITE_BASE_URL || 'https://crm.aiatlasindia.com';
const VYOHM_DISCLOSURE_LABEL = 'Owned by Vyohm, the company that runs this site';

const STATUS = {
  WAITING: 'Waiting for expert approval',
  GENERATING: 'Generating draft',
  READY: 'Ready for review',
  PUBLISHED: 'Published',
  FAILED: 'Failed'
};

/**
 * Fallback deterministic grounded Bluesky post generator.
 * Used when Gemini API is offline, key is not set, or in deterministic mock tests.
 */
function generateGroundedFallbackPost({ title, url, expertHandle, claimsSummary, articleType }) {
  const cleanTitle = (title || 'CRM Evaluation').replace(/\?+$/, '').trim();
  const verifiedBadge = expertHandle
    ? `Verified by independent expert ${expertHandle}.`
    : `Independently expert-verified guide.`;
  const body = `Compare verified ₹ pricing, WhatsApp API & Tally for Indian MSMEs:`;

  const mentionsVyohm =
    cleanTitle.toLowerCase().includes('wotbot') ||
    cleanTitle.toLowerCase().includes('shotbot') ||
    (claimsSummary && (claimsSummary.toLowerCase().includes('wotbot') || claimsSummary.toLowerCase().includes('shotbot')));

  let post = `📊 New Guide: ${cleanTitle}?\n\n${verifiedBadge} ${body}\n${url}`;

  if (mentionsVyohm) {
    post = `📊 New Guide: ${cleanTitle}?\n\n${verifiedBadge} (${VYOHM_DISCLOSURE_LABEL})\n${url}`;
  }

  if (post.length > MAX_BLUESKY_POST_LENGTH - 5) {
    const excess = post.length - (MAX_BLUESKY_POST_LENGTH - 5) + 3;
    const truncatedTitle = cleanTitle.slice(0, -excess).trim() + '...';
    post = `📊 ${truncatedTitle}?\n\n${verifiedBadge}\n${url}`;
  }

  return post;
}

/**
 * Invokes Google Gemini API to draft an engaging, informative Bluesky post under 300 chars.
 */
async function callGeminiToDraftBlueskyPost({ title, url, expertHandle, claimsSummary, articleType }) {
  const apiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

  // If no Gemini API key or in unit testing mock mode, use deterministic grounded fallback
  if (!apiKey || apiKey.trim() === '' || process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test_mock') {
    return {
      text: generateGroundedFallbackPost({ title, url, expertHandle, claimsSummary, articleType }),
      mode: 'mock'
    };
  }

  const prompt = `You are the Social Media Lead for AI Atlas India (crm.aiatlasindia.com), an independent CRM evaluation guide for Indian MSMEs owned by Vyohm AI Private Limited.
An independent CRM expert has just reviewed, fact-checked, and approved the following evaluation:

Article Title: "${title}"
URL: ${url}
Expert Reviewer: ${expertHandle || '@suresh_crm'}
Article Summary & Grounded Claims:
${claimsSummary || 'Evaluation of ₹ pricing, WhatsApp API integration and Tally workflows.'}

Instructions:
1. Write a single engaging, informative, and concise Bluesky post.
2. The entire post MUST be strictly 280 characters or fewer (Bluesky hard limit is 300).
3. Ground strictly in the facts provided. DO NOT invent pricing, discounts, features, or expert endorsements.
4. Clearly distinguish AI-generated content from expert-verified content (e.g. mention "Expert-verified by ${expertHandle || '@suresh_crm'}").
5. Write specifically for Indian small-business owners, MSMEs, traders, or startup founders (mentioning ₹ pricing, WhatsApp API, or Tally where relevant).
6. You MUST include the article URL: ${url}.
7. If Vyohm products (wotbot.ai or shotbot.ai) are mentioned, include verbatim: "(${VYOHM_DISCLOSURE_LABEL})".
8. Output ONLY the raw post text, with no markdown backticks, no quotes around it, and no conversational filler.`;

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 9000);

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 200
        }
      }),
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (!response.ok) {
      throw new Error(`Gemini API HTTP ${response.status}: ${await response.text()}`);
    }

    const json = await response.json();
    let text = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';

    // Strip leading/trailing quotation marks if Gemini wrapped the post
    text = text.replace(/^["']|["']$/g, '').trim();

    // Verify link is present; if Gemini dropped it, append it
    if (!text.includes(url)) {
      if (text.length + url.length + 2 <= MAX_BLUESKY_POST_LENGTH) {
        text = `${text}\n\n${url}`;
      } else {
        const excess = text.length + url.length + 5 - MAX_BLUESKY_POST_LENGTH;
        text = `${text.slice(0, -excess).trim()}...\n${url}`;
      }
    }

    // Verify length
    if (text.length > MAX_BLUESKY_POST_LENGTH) {
      return {
        text: generateGroundedFallbackPost({ title, url, expertHandle, claimsSummary, articleType }),
        mode: 'fallback_length'
      };
    }

    return { text, mode: 'gemini' };
  } catch (err) {
    console.warn(`[Gemini Social Notice] Generation failed (${err.message}). Using grounded fallback post.`);
    return {
      text: generateGroundedFallbackPost({ title, url, expertHandle, claimsSummary, articleType }),
      mode: 'fallback_error',
      geminiError: err.message
    };
  }
}

/**
 * Triggers Gemini-powered social post draft generation for an expert-approved article.
 * Enforces:
 * - Content safeguard: article MUST be expert-approved/verified.
 * - Duplicate prevention: does not create duplicate drafts for same article and approval.
 */
async function generateSocialDraft({
  articleType = 'question',
  articleId,
  expertHandle,
  forceRegenerate = false,
  simulateGeminiError = false,
  customDb = null
}) {
  if (!articleId) throw new Error('articleId is required.');
  const db = customDb || await getDb();
  const idNum = Number(articleId);

  let articleTitle = '';
  let articleUrl = '';
  let resolvedExpertHandle = expertHandle;
  let claimsSummary = '';
  let expertApprovalRef = '';

  // 1. Resolve and verify the article
  if (articleType === 'question') {
    const q = db.prepare('SELECT * FROM questions WHERE id = ?').get(idNum);
    if (!q) throw new Error(`Question #${idNum} not found.`);

    // Safeguard: unverified questions cannot be queued for publishing
    if (q.status !== 'approved' && q.status !== 'published') {
      throw new Error(`Cannot generate social draft: Question #${idNum} is not expert-verified (current status: '${q.status}').`);
    }

    articleTitle = q.title;
    articleUrl = `${SITE_BASE_URL}/questions/${q.slug}.html`;
    resolvedExpertHandle = resolvedExpertHandle || q.expert_handle || '@suresh_crm';
    expertApprovalRef = q.expert_consent_at || `expert_approved_${idNum}`;

    const answers = db.prepare('SELECT body_md FROM answers WHERE question_id = ?').all(idNum);
    claimsSummary = answers.map(a => a.body_md).join('\n').slice(0, 500);
  } else if (articleType === 'comparison') {
    const comp = db.prepare('SELECT * FROM provider_comparisons WHERE id = ?').get(idNum);
    if (!comp) throw new Error(`Comparison #${idNum} not found.`);

    if (comp.status !== 'approved' && comp.status !== 'published') {
      throw new Error(`Cannot generate social draft: Comparison #${idNum} is not expert-approved (current status: '${comp.status}').`);
    }

    articleTitle = comp.title;
    articleUrl = `${SITE_BASE_URL}/comparisons/${comp.slug}.html`;
    resolvedExpertHandle = resolvedExpertHandle || comp.expert_id || '@suresh_crm';
    expertApprovalRef = comp.expert_reviewed_at || `comparison_approved_${idNum}`;
    claimsSummary = comp.comparison_data ? comp.comparison_data.slice(0, 500) : comp.business_requirement;
  } else if (articleType === 'provider_qa' || articleType === 'provider') {
    const prov = db.prepare('SELECT * FROM providers WHERE id = ? OR slug = ?').get(idNum, String(articleId));
    if (!prov) throw new Error(`Provider #${articleId} not found.`);

    const verifiedAnswers = db.prepare(`
      SELECT * FROM provider_answers WHERE provider_id = ? AND verification_status = 'EXPERT_VERIFIED'
    `).all(prov.id);

    if (verifiedAnswers.length === 0) {
      throw new Error(`Cannot generate social draft: Provider '${prov.name}' has no expert-verified answers.`);
    }

    articleTitle = `${prov.name} CRM for Indian MSMEs: Verified Q&A`;
    articleUrl = `${SITE_BASE_URL}/providers/${prov.slug}.html`;
    resolvedExpertHandle = resolvedExpertHandle || verifiedAnswers[0]?.expert_id || '@suresh_crm';
    expertApprovalRef = verifiedAnswers[0]?.expert_reviewed_at || `provider_qa_verified_${prov.id}`;
    claimsSummary = verifiedAnswers.map(a => a.answer_text).slice(0, 3).join('\n').slice(0, 500);
  } else {
    throw new Error(`Unsupported articleType '${articleType}'.`);
  }

  // 2. Duplicate prevention check
  const existing = db.prepare(`
    SELECT * FROM social_publications WHERE article_type = ? AND article_id = ?
  `).get(articleType, idNum);

  if (existing && !forceRegenerate) {
    if (existing.status === STATUS.PUBLISHED) {
      return {
        ok: false,
        reason: 'already_published',
        message: `Article is already published to Bluesky (URI: ${existing.bluesky_post_uri}).`,
        draft: existing
      };
    }
    if (existing.status === STATUS.READY) {
      return {
        ok: false,
        reason: 'duplicate_prevented',
        message: 'Social draft already exists for this approved article in the queue.',
        draft: existing
      };
    }
  }

  const nowIso = new Date().toISOString();

  // Set / upsert state to 'Generating draft'
  let draftId;
  if (existing) {
    db.prepare(`
      UPDATE social_publications
      SET status = ?, expert_handle = ?, expert_approval_ref = ?, updated_at = ?
      WHERE id = ?
    `).run(STATUS.GENERATING, resolvedExpertHandle, expertApprovalRef, nowIso, existing.id);
    draftId = existing.id;
  } else {
    const ins = db.prepare(`
      INSERT INTO social_publications (
        article_type, article_id, article_title, article_url,
        expert_handle, expert_approval_ref, expert_verification_status,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'EXPERT_VERIFIED', ?, ?, ?)
    `).run(
      articleType, idNum, articleTitle, articleUrl,
      resolvedExpertHandle, expertApprovalRef,
      STATUS.GENERATING, nowIso, nowIso
    );
    draftId = ins.lastInsertRowid;
  }

  // 3. Trigger Gemini generation (or simulate failure if requested in test)
  if (simulateGeminiError) {
    const errorMsg = 'Gemini API inference failed: Connection refused or token quota exceeded.';
    db.prepare(`
      UPDATE social_publications
      SET status = ?, error_details = ?, updated_at = ?
      WHERE id = ?
    `).run(STATUS.FAILED, errorMsg, new Date().toISOString(), draftId);

    db.prepare(`
      INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
      VALUES ('social_draft', ?, 'gemini_draft_failed', ?, ?)
    `).run(draftId, JSON.stringify({ error: errorMsg }), resolvedExpertHandle || 'system');

    return { ok: false, draftId, status: STATUS.FAILED, error: errorMsg };
  }

  const genResult = await callGeminiToDraftBlueskyPost({
    title: articleTitle,
    url: articleUrl,
    expertHandle: resolvedExpertHandle,
    claimsSummary,
    articleType
  });

  const generatedText = genResult.text;
  const genTimestamp = new Date().toISOString();

  // 4. Update draft to 'Ready for review'
  db.prepare(`
    UPDATE social_publications
    SET generated_post_text = ?,
        generation_timestamp = ?,
        status = ?,
        error_details = NULL,
        updated_at = ?
    WHERE id = ?
  `).run(generatedText, genTimestamp, STATUS.READY, genTimestamp, draftId);

  db.prepare(`
    INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
    VALUES ('social_draft', ?, 'draft_generated', ?, ?)
  `).run(
    draftId,
    JSON.stringify({
      mode: genResult.mode,
      char_count: generatedText.length,
      text: generatedText
    }),
    resolvedExpertHandle || 'gemini'
  );

  const updatedDraft = db.prepare('SELECT * FROM social_publications WHERE id = ?').get(draftId);

  return {
    ok: true,
    draftId,
    status: STATUS.READY,
    text: generatedText,
    char_count: generatedText.length,
    mode: genResult.mode,
    draft: updatedDraft
  };
}

/**
 * Updates/edits a social post draft in the queue.
 */
async function updateSocialDraft({ draftId, postText, customDb = null }) {
  if (!draftId) throw new Error('draftId is required.');
  if (postText === undefined || postText === null) throw new Error('postText is required.');

  const trimmed = postText.trim();
  if (!trimmed) throw new Error('Post text cannot be empty.');
  if (trimmed.length > MAX_BLUESKY_POST_LENGTH) {
    throw new Error(`Post exceeds Bluesky length limit of ${MAX_BLUESKY_POST_LENGTH} characters (current: ${trimmed.length}).`);
  }

  const db = customDb || await getDb();
  const draft = db.prepare('SELECT * FROM social_publications WHERE id = ?').get(Number(draftId));
  if (!draft) throw new Error(`Draft #${draftId} not found.`);

  if (draft.status === STATUS.PUBLISHED) {
    throw new Error('Cannot edit a draft that has already been published to Bluesky.');
  }

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE social_publications
    SET generated_post_text = ?,
        status = ?,
        error_details = NULL,
        updated_at = ?
    WHERE id = ?
  `).run(trimmed, STATUS.READY, now, Number(draftId));

  db.prepare(`
    INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
    VALUES ('social_draft', ?, 'admin_draft_edited', ?, ?)
  `).run(
    Number(draftId),
    JSON.stringify({
      before: draft.generated_post_text,
      after: trimmed,
      char_count: trimmed.length
    }),
    'admin'
  );

  const updated = db.prepare('SELECT * FROM social_publications WHERE id = ?').get(Number(draftId));
  return { ok: true, draft: updated };
}

/**
 * Publishes an approved post draft to Bluesky using the official AT Protocol API.
 * Publishing happens ONLY when explicitly invoked by an admin.
 */
async function publishToBluesky({
  draftId,
  client = null,
  isMock = false,
  simulateApiError = false,
  customDb = null
}) {
  if (!draftId) throw new Error('draftId is required.');
  const db = customDb || await getDb();
  const idNum = Number(draftId);

  const draft = db.prepare('SELECT * FROM social_publications WHERE id = ?').get(idNum);
  if (!draft) throw new Error(`Draft #${idNum} not found.`);

  // Duplicate publish prevention
  if (draft.status === STATUS.PUBLISHED) {
    throw new Error(`Draft #${idNum} is already published to Bluesky (URI: ${draft.bluesky_post_uri}).`);
  }

  // Content safeguard: verify the underlying article is verified
  if (draft.article_type === 'question') {
    const q = db.prepare('SELECT status FROM questions WHERE id = ?').get(draft.article_id);
    if (!q || (q.status !== 'approved' && q.status !== 'published')) {
      throw new Error(`Publication rejected: Question #${draft.article_id} is unverified (status: '${q ? q.status : 'not_found'}').`);
    }
  } else if (draft.article_type === 'comparison') {
    const c = db.prepare('SELECT status FROM provider_comparisons WHERE id = ?').get(draft.article_id);
    if (!c || (c.status !== 'approved' && c.status !== 'published')) {
      throw new Error(`Publication rejected: Comparison #${draft.article_id} is unverified (status: '${c ? c.status : 'not_found'}').`);
    }
  }

  const postText = draft.generated_post_text;
  if (!postText || postText.trim() === '') {
    throw new Error('Draft has no post text to publish.');
  }

  if (postText.length > MAX_BLUESKY_POST_LENGTH) {
    throw new Error(`Post exceeds Bluesky length limit (${postText.length} / ${MAX_BLUESKY_POST_LENGTH}). Please edit before publishing.`);
  }

  // Error simulation for test suite
  if (simulateApiError) {
    const errorMsg = 'AT Protocol Network Error: Connection reset by peer';
    db.prepare(`
      UPDATE social_publications
      SET status = ?, error_details = ?, updated_at = ?
      WHERE id = ?
    `).run(STATUS.FAILED, errorMsg, new Date().toISOString(), idNum);

    db.prepare(`
      INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
      VALUES ('social_draft', ?, 'publish_failed', ?, ?)
    `).run(idNum, JSON.stringify({ error: errorMsg }), 'admin');

    throw new Error(errorMsg);
  }

  const handle = (process.env.BLUESKY_HANDLE || '').trim();
  const password = (process.env.BLUESKY_APP_PASSWORD || '').trim();
  const nowIso = new Date().toISOString();

  let postUri = '';
  let postCid = '';
  let mode = 'live';

  // If in automated test mock mode, run in mock mode
  if (isMock || process.env.NODE_ENV === 'test_mock') {
    mode = 'mock';
    postUri = `at://did:plc:mock/app.bsky.feed.post/${idNum}`;
    postCid = `bafyreimockcid${idNum}`;
  } else if (!handle || !password) {
    throw new Error('BLUESKY_HANDLE or BLUESKY_APP_PASSWORD is not configured in .env');
  } else {
    try {
      const { BskyAgent, RichText } = require('@atproto/api');
      const agent = client || new BskyAgent({ service: 'https://bsky.social' });

      if (!client) {
        await agent.login({ identifier: handle, password });
      }

      const rt = new RichText({ text: postText });
      await rt.detectFacets(agent);

      const postResult = await agent.post({
        text: rt.text,
        facets: rt.facets,
        createdAt: nowIso
      });

      postUri = postResult.uri;
      postCid = postResult.cid;
    } catch (apiErr) {
      db.prepare(`
        UPDATE social_publications
        SET status = ?, error_details = ?, updated_at = ?
        WHERE id = ?
      `).run(STATUS.FAILED, apiErr.message, nowIso, idNum);

      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('social_draft', ?, 'publish_failed', ?, ?)
      `).run(idNum, JSON.stringify({ error: apiErr.message }), 'admin');

      throw new Error(`Bluesky AT Protocol publish failed: ${apiErr.message}`);
    }
  }

  // Update draft to 'Published'
  db.prepare(`
    UPDATE social_publications
    SET status = ?,
        bluesky_post_uri = ?,
        bluesky_cid = ?,
        published_at = ?,
        error_details = NULL,
        updated_at = ?
    WHERE id = ?
  `).run(STATUS.PUBLISHED, postUri, postCid, nowIso, nowIso, idNum);

  // Maintain backwards compatibility with legacy social_posts table
  try {
    db.prepare(`
      INSERT INTO social_posts (platform, handle, text, uri, posted_at, approved_by)
      VALUES ('bluesky', ?, ?, ?, ?, 'admin')
    `).run(handle || 'aiatlasindia.bsky.social', postText, postUri, nowIso);
  } catch (_) {}

  db.prepare(`
    INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
    VALUES ('social_draft', ?, 'published_to_bluesky', ?, ?)
  `).run(
    idNum,
    JSON.stringify({
      mode,
      uri: postUri,
      cid: postCid,
      published_at: nowIso
    }),
    'admin'
  );

  const updated = db.prepare('SELECT * FROM social_publications WHERE id = ?').get(idNum);

  return {
    ok: true,
    draftId: idNum,
    status: STATUS.PUBLISHED,
    uri: postUri,
    cid: postCid,
    mode,
    draft: updated
  };
}

/**
 * Returns all social publishing queue items ordered by ID desc.
 */
async function getSocialQueue(customDb = null) {
  const db = customDb || await getDb();
  return db.prepare('SELECT * FROM social_publications ORDER BY id DESC').all();
}

module.exports = {
  STATUS,
  MAX_BLUESKY_POST_LENGTH,
  SITE_BASE_URL,
  VYOHM_DISCLOSURE_LABEL,
  generateGroundedFallbackPost,
  callGeminiToDraftBlueskyPost,
  generateSocialDraft,
  updateSocialDraft,
  publishToBluesky,
  getSocialQueue
};
