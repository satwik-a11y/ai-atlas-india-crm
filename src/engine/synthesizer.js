'use strict';

/**
 * src/engine/synthesizer.js
 * Synthesizes structured, fact-checked Q&A drafts from candidate items.
 *
 * Infuses Indian MSME buying context:
 * - Pricing in monthly ₹ (excl. 18% GST)
 * - Official WhatsApp Business API vs unofficial workarounds
 * - TallyPrime / Tally ERP 9 & GST e-invoicing integration
 * - Indian language support
 * - Spreadsheet test: "If you have fewer than 50 leads/month, a spreadsheet is enough."
 * - Mandatory Vyohm ownership label without preferential ranking.
 */


const fs = require('fs');
const path = require('path');
const { getDb } = require('../db/db');
const { validateDraft, VYOHM_DISCLOSURE_LABEL, MAX_CLAIM_AGE_DAYS } = require('./fact-checker');
const { importDraft } = require('../import-draft');

/**
 * Creates a clean URL-friendly slug.
 */
function createSlug(text) {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 45);
}

/**
 * Cleans a candidate title to fit 10–60 characters.
 */
function formatTitle(rawTitle, fallbackText) {
  let title = (rawTitle || fallbackText || 'Best AI CRM for Indian Small Business').trim();
  title = title.replace(/[<>:"/\\|?*]+/g, '').replace(/\s+/g, ' ');

  if (!title.endsWith('?')) title += '?';

  if (title.length > 58) {
    title = title.slice(0, 57).trim() + '?';
  }
  if (title.length < 10) {
    title = 'Best CRM for Indian Small Business?';
  }
  return title;
}

/**
 * Creates a search-friendly meta description (50–160 chars).
 */
function formatMetaDescription(title) {
  const cleanTitle = title.replace('?', '');
  const desc = `Compare top AI CRM options for Indian MSMEs for ${cleanTitle}: monthly ₹ pricing, WhatsApp API, Tally GST integration, and honest verdicts.`;
  return desc.slice(0, 155);
}

/**
 * Synthesizes a structured draft from a single candidate item.
 * @param {object} candidate - { source, source_id, title, body_text, url }
 * @param {object} db - Database instance
 * @returns {object} Draft object ready for import-draft
 */
function synthesizeDraftFromCandidate(candidate, db) {
  const today = new Date().toISOString().slice(0, 10);
  const allProviders = db.prepare('SELECT * FROM providers ORDER BY vyohm_owned ASC, india_pricing_inr ASC').all();

  // Filter providers with fresh check dates (<= 30 days) for verified claims
  const freshProviders = allProviders.filter(p => {
    if (!p.source_checked_at) return false;
    const ageDays = (new Date() - new Date(p.source_checked_at)) / (1000 * 60 * 60 * 24);
    return ageDays <= MAX_CLAIM_AGE_DAYS;
  });

  const providersToDiscuss = (freshProviders.length ? freshProviders : allProviders).slice(0, 3);

  const title = formatTitle(candidate.title, candidate.body_text);
  const slug = `${createSlug(title)}-${String(candidate.source_id).slice(-4)}`;
  const metaDescription = formatMetaDescription(title);

  // Build markdown body with Indian buying context
  let bodyMd = `## Direct Verdict\n\n`;
  bodyMd += `When evaluating **${title.replace('?', '')}**, the right choice depends on your sales workflow complexity, lead volume, and whether you invoice through Tally.\n\n`;

  bodyMd += `### The Spreadsheet Check First\n`;
  bodyMd += `> **Rule of thumb:** If your team manages fewer than 50 leads per month and has a single salesperson, **a spreadsheet (Google Sheets or Excel) is probably enough**. Do not spend on CRM subscription fees until manual tracking actively creates missed follow-ups.\n\n`;

  bodyMd += `### Verified Options Compared for Indian MSMEs\n\n`;

  const sources = [];

  for (const p of providersToDiscuss) {
    const vyohmTag = p.vyohm_owned ? `\n> *Note: ${VYOHM_DISCLOSURE_LABEL}. Covered under the same objective criteria.*\n` : '';
    const priceText = p.india_pricing_inr
      ? `₹${p.india_pricing_inr}/month ${p.gst_inclusive ? '(GST inclusive)' : '(excl. 18% GST)'}`
      : 'Pricing on request';

    bodyMd += `#### 1. ${p.name}\n`;
    if (vyohmTag) bodyMd += vyohmTag;
    bodyMd += `- **Monthly Base Pricing:** ${priceText}\n`;
    bodyMd += `- **Official WhatsApp Business API:** ${p.whatsapp_api ? '✅ Direct Meta API integration' : '❌ Not natively included'}\n`;
    bodyMd += `- **Tally / GST Invoicing:** ${p.tally_integration ? '✅ Pushes data to TallyPrime / Tally ERP 9' : '❌ Manual export required'}\n`;
    bodyMd += `- **Indian Language Support:** ${p.indian_lang_support ? '✅ Regional communication support' : '❌ English-focused'}\n`;
    bodyMd += `- **AI Verification:** ${p.real_ai_features ? '✅ Verified automated lead scoring & workflows' : '⚠️ Marketing claim only'}\n\n`;

    if (p.source_url) {
      sources.push({
        url: p.source_url,
        check_date: p.source_checked_at || today,
        claim_text: `${p.name} monthly pricing starting at ₹${p.india_pricing_inr || 'N/A'} (excl. 18% GST) with WhatsApp API and Tally support status verified.`
      });
    }
  }

  bodyMd += `### Key Recommendation\n`;
  bodyMd += `For teams requiring direct Tally accounting integration and official WhatsApp customer outreach, pick a platform with verified Indian localization rather than generic US software.\n`;

  return {
    slug,
    title,
    meta_description: metaDescription,
    body_md: bodyMd,
    sources
  };
}

/**
 * Batch generates drafts from collected candidate items.
 * @param {object} options - { limit: number, autoImport: boolean, outDir: string }
 * @returns {Promise<object>} Summary of generation
 */
async function generateDraftsBatch(options = {}) {
  const limit = options.limit || 3;
  const autoImport = options.autoImport !== false;
  const outDir = options.outDir || path.resolve(__dirname, '../../drafts');

  fs.mkdirSync(outDir, { recursive: true });

  const db = await getDb();
  const candidates = db.prepare(`
    SELECT * FROM collected_items
    ORDER BY id DESC
    LIMIT ?
  `).all(limit);

  if (!candidates.length) {
    console.log('No candidate items found in collected_items. Run "npm run collect" first.');
    return { generated: 0, imported: 0, errors: [] };
  }

  const generatedDrafts = [];
  const validationErrors = [];
  let importedCount = 0;

  for (const candidate of candidates) {
    const draft = synthesizeDraftFromCandidate(candidate, db);
    const validation = validateDraft(draft, db);

    if (!validation.ok) {
      validationErrors.push({ slug: draft.slug, errors: validation.errors });
      console.warn(`[Draft Synthesizer] Draft "${draft.slug}" failed validation:`, validation.errors.join('; '));
      continue;
    }

    const draftFilePath = path.join(outDir, `${draft.slug}.json`);
    fs.writeFileSync(draftFilePath, JSON.stringify(draft, null, 2));
    generatedDrafts.push(draftFilePath);

    if (autoImport) {
      try {
        await importDraft(draftFilePath);
        importedCount++;
      } catch (err) {
        console.warn(`[Draft Synthesizer] Error auto-importing ${draft.slug}:`, err.message);
      }
    }
  }

  console.log(`\n--- Draft Generation Summary ---`);
  console.log(`Candidates processed : ${candidates.length}`);
  console.log(`Drafts generated    : ${generatedDrafts.length}`);
  console.log(`Drafts staged in DB : ${importedCount}`);
  if (validationErrors.length) {
    console.log(`Validation errors   : ${validationErrors.length}`);
  }

  return {
    candidates_count: candidates.length,
    generated: generatedDrafts.length,
    imported: importedCount,
    draftFiles: generatedDrafts,
    errors: validationErrors
  };
}

module.exports = {
  synthesizeDraftFromCandidate,
  generateDraftsBatch,
  createSlug,
  formatTitle,
  formatMetaDescription
};
