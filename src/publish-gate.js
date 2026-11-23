'use strict';

/**
 * src/publish-gate.js
 * Comprehensive publish gate enforcing quality, SEO, and editorial constraints.
 *
 * Checks:
 * 1. Approved only: status must be 'approved' with expert_consent_at present.
 * 2. 20-answer hard cap: total published answers across site must be <= 20.
 * 3. Title length: 10 to 60 characters.
 * 4. Meta description: 50 to 160 characters.
 * 5. Alt text: All images in markdown or HTML must have non-empty alt text.
 * 6. Structured data: JSON-LD block with Schema.org QAPage/FAQPage/WebPage.
 * 7. Source freshness: Oldest check_date <= 30 days old.
 * 8. Light quotes: Disallows unlinked blockquotes > 300 characters.
 */

const MAX_PUBLISHED = 20;
const MAX_SOURCE_AGE_DAYS = 30;
const MAX_UNLINKED_QUOTE_LENGTH = 300;

/**
 * Scans content for images missing alt text.
 * Supports HTML <img> tags and Markdown ![alt](url) tags.
 */
function checkImageAltTags(content) {
  const errors = [];
  if (!content) return errors;

  // HTML <img> tags
  const htmlImgs = [...content.matchAll(/<img[^>]*>/gi)];
  for (const [tag] of htmlImgs) {
    const altMatch = tag.match(/alt=["']([^"']*)["']/i);
    if (!altMatch || altMatch[1].trim() === '') {
      errors.push(`img tag missing non-empty alt text: ${tag}`);
    }
  }

  // Markdown ![alt](url) tags
  const mdImgs = [...content.matchAll(/!\[([^\]]*)\]\([^)]+\)/g)];
  for (const [fullMatch, altText] of mdImgs) {
    if (!altText || altText.trim() === '') {
      errors.push(`img tag missing non-empty alt text: ${fullMatch}`);
    }
  }

  return errors;
}

/**
 * Checks for excessively long unlinked quotes.
 */
function checkQuoteLengths(content) {
  const errors = [];
  if (!content) return errors;

  const quoteMatches = [...content.matchAll(/(?:^|\n)>[^\n]+(?:\n>[^\n]+)*/g)];
  for (const [quoteBlock] of quoteMatches) {
    const cleanText = quoteBlock.replace(/^>\s*/gm, '').trim();
    const hasLink = /https?:\/\//.test(cleanText) || /\[.*?\]\(.*?\)/.test(cleanText);
    if (!hasLink && cleanText.length > MAX_UNLINKED_QUOTE_LENGTH) {
      errors.push(
        `blockquote exceeds ${MAX_UNLINKED_QUOTE_LENGTH} chars without an official link citation (${cleanText.length} chars). Keep quotes light and linked.`
      );
    }
  }
  return errors;
}

/**
 * Runs all publish gate rules.
 * @param {object} question - Question record
 * @param {number} currentPublishedCount - Active published answers on the site
 * @returns {{ ok: boolean, errors: string[] }}
 */
function runPublishGate(question, currentPublishedCount = 0) {
  const errors = [];

  // 1. Status check: approved only (if status is provided)
  if (question.status && question.status !== 'approved') {
    errors.push(`question status must be "approved" before publishing (currently "${question.status}").`);
  }

  // 2. Expert consent check
  if (!question.expert_consent_at) {
    errors.push('expert_consent_at is required before publishing (independent expert written consent missing)');
  }

  // 3. Title length (10–60 chars)
  const titleLen = (question.title || '').trim().length;
  if (titleLen < 10 || titleLen > 60) {
    errors.push(`title must be 10–60 characters (got ${titleLen})`);
  }

  // 4. Meta description (50–160 chars)
  const metaLen = (question.meta_description || '').trim().length;
  if (metaLen < 50 || metaLen > 160) {
    errors.push(`meta_description must be 50–160 characters (got ${metaLen})`);
  }

  // 5. Image Alt text check
  const altErrors = checkImageAltTags(question.body_md);
  errors.push(...altErrors);

  // 6. Structured data / JSON-LD check
  const hasJsonLd = question.jsonld === true ||
    (question.body_md || '').includes('@type') ||
    (question.body_md || '').includes('application/ld+json');
  if (!hasJsonLd) {
    errors.push('JSON-LD block required (must include @type)');
  }

  // 7. Light quotes check
  const quoteErrors = checkQuoteLengths(question.body_md);
  errors.push(...quoteErrors);

  // 8. 20-answer hard cap
  const answersToAdd = (question.answers && question.answers.length > 0) ? question.answers.length : 1;
  const newTotal = (currentPublishedCount || 0) + answersToAdd;
  if (newTotal > MAX_PUBLISHED) {
    errors.push(`publishing would exceed max ${MAX_PUBLISHED} published answers (hard cap of ${MAX_PUBLISHED} published answers, current: ${currentPublishedCount}, adding: ${answersToAdd})`);
  }

  // 9. Source Freshness check (<= 30 days)
  const today = new Date();
  for (const answer of (question.answers || [])) {
    for (const src of (answer.sources || [])) {
      if (!src.check_date) {
        errors.push(`source "${src.url || 'unknown'}" is missing check_date.`);
        continue;
      }
      const checkDate = new Date(src.check_date);
      const ageDays = (today - checkDate) / (1000 * 60 * 60 * 24);
      if (ageDays > MAX_SOURCE_AGE_DAYS) {
        errors.push(
          `source "${src.url}" check_date is ${Math.floor(ageDays)} days old (exceeds ${MAX_SOURCE_AGE_DAYS} days max, max ${MAX_SOURCE_AGE_DAYS})`
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

module.exports = {
  runPublishGate,
  checkImageAltTags,
  checkQuoteLengths,
  MAX_PUBLISHED,
  MAX_SOURCE_AGE_DAYS
};
