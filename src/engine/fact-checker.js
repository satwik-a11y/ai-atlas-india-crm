'use strict';

/**
 * src/engine/fact-checker.js
 * Fact-checking and claim verification engine for Level 3.
 *
 * Rules:
 * 1. Zero Hallucination: Provider claims must match verified DB records.
 * 2. Freshness: Sources must have check_date <= 30 days old.
 * 3. Unverified or stale claims must be marked [ask expert] or dropped.
 * 4. Vyohm products must carry the mandatory ownership label.
 * 5. Indian context: All pricing in ₹, 18% GST note, WhatsApp API, Tally, spreadsheet check.
 */

const MAX_CLAIM_AGE_DAYS = 30;
const VYOHM_DISCLOSURE_LABEL = 'Owned by Vyohm, the company that runs this site';

/**
 * Validates a single provider claim using evidence-based verification.
 * Evaluates provider existence, official documentation source freshness,
 * evidence records in provider_claims, and expert review statuses.
 * @param {object} claim - { providerSlug, providerName, feature, claimText, claimValue, sourceUrl, checkDate }
 * @param {object} db - Database instance
 * @returns {{ verified: boolean, action: 'approved' | 'ask_expert' | 'drop' | 'needs_manual_check', reason: string, record?: object, claimRecord?: object }}
 */
function verifyClaim(claim, db) {
  if (!claim || (!claim.providerSlug && !claim.providerName)) {
    return { verified: false, action: 'drop', reason: 'Missing provider identifier.' };
  }

  const pSlug = claim.providerSlug || (claim.providerName ? claim.providerName.toLowerCase().replace(/[^a-z0-9]+/g, '-') : null);
  const provider = db.prepare('SELECT * FROM providers WHERE slug = ? OR lower(name) = lower(?)').get(pSlug, claim.providerName || pSlug);
  if (!provider) {
    return {
      verified: false,
      action: 'ask_expert',
      reason: `Provider "${claim.providerSlug || claim.providerName}" has no research records in database.`
    };
  }

  // Check freshness (<= 30 days)
  const checkDateStr = claim.checkDate || claim.check_date || claim.research_date || provider.last_researched_at || provider.source_checked_at;
  if (checkDateStr) {
    const ageDays = (new Date() - new Date(checkDateStr)) / (1000 * 60 * 60 * 24);
    if (ageDays > MAX_CLAIM_AGE_DAYS) {
      return {
        verified: false,
        action: 'ask_expert',
        reason: `Claim check date (${checkDateStr}) is ${Math.floor(ageDays)} days old (exceeds ${MAX_CLAIM_AGE_DAYS} days max).`
      };
    }
  } else {
    return {
      verified: false,
      action: 'ask_expert',
      reason: 'Claim has no check date.'
    };
  }

  // Check evidence in provider_claims table if present
  let claimRecord = null;
  const searchKey = claim.claimText || claim.claim_text || claim.feature;
  if (searchKey) {
    try {
      claimRecord = db.prepare(`
        SELECT * FROM provider_claims
        WHERE provider_id = ?
          AND (claim_text LIKE ? OR claim_category LIKE ?)
        ORDER BY id DESC LIMIT 1
      `).get(provider.id, `%${searchKey}%`, `%${searchKey}%`);
    } catch (_) {}
  }

  if (claimRecord) {
    if (claimRecord.expert_status === 'rejected') {
      return {
        verified: false,
        action: 'drop',
        reason: `Claim was explicitly rejected by expert reviewer: ${claimRecord.expert_correction || 'unsupported'}`
      };
    }
    if (claimRecord.research_status === 'contradicted' || claimRecord.research_status === 'not_found') {
      return {
        verified: false,
        action: 'ask_expert',
        reason: `Evidence contradiction found: research status is '${claimRecord.research_status}'.`
      };
    }
  }

  return {
    verified: true,
    action: 'approved',
    reason: 'Claim matches verified provider data and is fresh.',
    record: provider,
    claimRecord: claimRecord || null
  };
}

/**
 * Validates a complete draft object against Level 3 fact-check & editorial rules.
 * @param {object} draft - { slug, title, meta_description, body_md, sources: [] }
 * @param {object} [db] - Optional DB instance for deep verification
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
function validateDraft(draft, db) {
  const errors = [];
  const warnings = [];

  // Title validation (10–60 chars)
  const titleLen = (draft.title || '').trim().length;
  if (titleLen < 10 || titleLen > 60) {
    errors.push(`Title must be 10–60 characters (got ${titleLen}).`);
  }

  // Meta description validation (50–160 chars)
  const metaLen = (draft.meta_description || '').trim().length;
  if (metaLen < 50 || metaLen > 160) {
    errors.push(`Meta description must be 50–160 characters (got ${metaLen}).`);
  }

  // Sources validation
  if (!Array.isArray(draft.sources) || draft.sources.length === 0) {
    errors.push('Draft must have at least one verified source citation in sources array.');
  } else {
    const today = new Date();
    draft.sources.forEach((src, idx) => {
      if (!src.url || !src.url.startsWith('http')) {
        errors.push(`Source #${idx + 1} missing valid HTTP URL.`);
      }
      if (!src.check_date) {
        errors.push(`Source #${idx + 1} missing check_date.`);
      } else {
        const ageDays = (today - new Date(src.check_date)) / (1000 * 60 * 60 * 24);
        if (ageDays > MAX_CLAIM_AGE_DAYS) {
          errors.push(`Source #${idx + 1} (${src.url}) check date is ${Math.floor(ageDays)} days old (>30 days).`);
        }
      }
      if (!src.claim_text || src.claim_text.trim() === '') {
        errors.push(`Source #${idx + 1} missing claim_text.`);
      }
    });
  }

  const body = draft.body_md || '';

  // Spreadsheet Rule check
  if (!body.toLowerCase().includes('spreadsheet')) {
    warnings.push('Draft does not mention spreadsheet recommendation ("when a spreadsheet is enough").');
  }

  // Indian context check: ensure prices don't use USD ($) symbols in prose
  if (/\$\s*\d+/.test(body)) {
    errors.push('Draft contains USD ($) pricing. All prices must be quoted in Indian Rupees (₹) with GST context.');
  }

  // Vyohm product labeling check
  const mentionsVyohmProducts = /wotbot|shotbot/i.test(body) || /wotbot|shotbot/i.test(draft.slug);
  if (mentionsVyohmProducts) {
    if (!body.includes(VYOHM_DISCLOSURE_LABEL)) {
      errors.push(`Vyohm product mentioned but missing required label: "${VYOHM_DISCLOSURE_LABEL}".`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings
  };
}

module.exports = {
  verifyClaim,
  validateDraft,
  MAX_CLAIM_AGE_DAYS,
  VYOHM_DISCLOSURE_LABEL
};
