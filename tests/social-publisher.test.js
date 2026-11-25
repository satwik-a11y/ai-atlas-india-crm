'use strict';

/**
 * tests/social-publisher.test.js
 * Comprehensive automated test suite for Automated Gemini-to-Bluesky Social Publishing.
 * Covers:
 * 1. Expert approval triggers draft generation.
 * 2. Gemini draft generation failure handling.
 * 3. Draft editing, character length limits, and regeneration.
 * 4. Admin publishing to Bluesky (mock mode).
 * 5. Bluesky API failure handling without draft loss.
 * 6. Duplicate publishing and duplicate drafting prevention.
 * 7. Unverified article publishing restrictions.
 * 8. Vyohm product ownership disclosure preservation.
 */

const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

let SQL = null;
let testDb = null;

const {
  generateSocialDraft,
  updateSocialDraft,
  publishToBluesky,
  getSocialQueue,
  STATUS,
  MAX_BLUESKY_POST_LENGTH,
  VYOHM_DISCLOSURE_LABEL
} = require('../src/social/publisher');
const { recordReview } = require('../src/record-review');

beforeAll(async () => {
  const wasmBinary = fs.readFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'));
  SQL = await initSqlJs({ wasmBinary });
});

beforeEach(() => {
  const sqlDb = new SQL.Database();
  const schema = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.sql'), 'utf8');
  schema.split(/;\s*(?=\S)/).filter(s => s.trim()).forEach(stmt => {
    try { sqlDb.run(stmt.trim() + ';'); } catch (_) {}
  });

  // Seed test data
  sqlDb.run(`
    INSERT INTO questions (id, slug, title, meta_description, body_md, status)
    VALUES (1, 'best-crm-for-indian-msme', 'Which CRM is best for Indian MSME?', 'Meta description', 'Body comparison', 'draft');

    INSERT INTO answers (id, question_id, body_md, sources, status)
    VALUES (1, 1, 'Zoho and Freshsales compared on WhatsApp API and ₹ pricing.', '[]', 'draft');

    INSERT INTO provider_comparisons (id, title, slug, business_requirement, comparison_data, research_date, status)
    VALUES (1, 'TeleCRM vs Kylas for Indian MSMEs: WhatsApp sales', 'telecrm-vs-kylas', 'WhatsApp integration and Tally invoicing', '{"providers":[]}', '2026-11-23', 'draft');

    INSERT INTO questions (id, slug, title, meta_description, body_md, status)
    VALUES (2, 'wotbot-review', 'Is wotbot.ai suitable for WhatsApp marketing?', 'Wotbot review', 'Evaluation of wotbot.ai', 'draft');

    INSERT INTO answers (id, question_id, body_md, sources, status)
    VALUES (2, 2, 'Wotbot.ai WhatsApp bot review.', '[]', 'draft');
  `);

  testDb = {
    prepare(sql) {
      return {
        run(...params) {
          sqlDb.run(sql, params.flat());
          const res = sqlDb.exec('SELECT changes() as chg, last_insert_rowid() as rowid');
          const changes = res[0]?.values[0]?.[0] ?? 1;
          const rowid = res[0]?.values[0]?.[1] ?? 0;
          return { lastInsertRowid: rowid, changes };
        },
        all(...params) {
          const res = sqlDb.exec(sql, params.flat());
          if (!res.length) return [];
          const { columns, values } = res[0];
          return values.map(row => {
            const obj = {};
            columns.forEach((col, i) => { obj[col] = row[i]; });
            return obj;
          });
        },
        get(...params) {
          return this.all(...params)[0] ?? undefined;
        }
      };
    },
    transaction(fn) {
      return function (...args) {
        sqlDb.run('BEGIN;');
        try {
          const result = fn(...args);
          sqlDb.run('COMMIT;');
          return result;
        } catch (err) {
          try { sqlDb.run('ROLLBACK;'); } catch (_) {}
          throw err;
        }
      };
    }
  };
});

describe('Automated Gemini-to-Bluesky Social Publishing Workflow', () => {

  test('1. Unverified article publishing restriction: cannot queue unverified question or comparison', async () => {
    // Question #1 is currently in 'draft' status
    await expect(
      generateSocialDraft({ articleType: 'question', articleId: 1, customDb: testDb })
    ).rejects.toThrow(/not expert-verified/);

    // Comparison #1 is in 'draft' status
    await expect(
      generateSocialDraft({ articleType: 'comparison', articleId: 1, customDb: testDb })
    ).rejects.toThrow(/not expert-approved/);
  });

  test('2. Expert approval triggers Gemini social post draft generation', async () => {
    // Expert reviews and approves Question #1
    const reviewResult = await recordReview(1, '@suresh_crm', testDb);
    expect(reviewResult.questionId).toBe(1);

    // Verify question is now approved
    const q = testDb.prepare('SELECT status, expert_handle FROM questions WHERE id = 1').get();
    expect(q.status).toBe('approved');
    expect(q.expert_handle).toBe('@suresh_crm');

    // Check row in social_publications was automatically created by the expert approval trigger
    const row = testDb.prepare('SELECT * FROM social_publications WHERE article_type = ? AND article_id = ?').get('question', 1);
    expect(row).toBeDefined();
    expect(row.status).toBe(STATUS.READY);
    expect(row.expert_verification_status).toBe('EXPERT_VERIFIED');
    expect(row.expert_handle).toBe('@suresh_crm');
    expect(row.generated_post_text).toContain('Which CRM is best for Indian MSME');
    expect(row.generated_post_text).toContain('@suresh_crm');
    expect(row.generated_post_text).toContain('https://crm.aiatlasindia.com/questions/best-crm-for-indian-msme.html');
    expect(row.generated_post_text.length).toBeLessThanOrEqual(MAX_BLUESKY_POST_LENGTH);
  });

  test('3. Duplicate draft generation prevention', async () => {
    // Approve question #1
    testDb.prepare("UPDATE questions SET status = 'approved', expert_handle = '@suresh_crm' WHERE id = 1").run();

    // First draft generation
    const res1 = await generateSocialDraft({ articleType: 'question', articleId: 1, customDb: testDb });
    expect(res1.ok).toBe(true);

    // Second call without force should be blocked as duplicate
    const res2 = await generateSocialDraft({ articleType: 'question', articleId: 1, customDb: testDb });
    expect(res2.ok).toBe(false);
    expect(res2.reason).toBe('duplicate_prevented');

    // Ensure only 1 row exists in the database
    const queue = await getSocialQueue(testDb);
    const matching = queue.filter(item => item.article_type === 'question' && item.article_id === 1);
    expect(matching.length).toBe(1);
  });

  test('4. Draft editing and character limit enforcement', async () => {
    testDb.prepare("UPDATE questions SET status = 'approved', expert_handle = '@suresh_crm' WHERE id = 1").run();
    const draftRes = await generateSocialDraft({ articleType: 'question', articleId: 1, customDb: testDb });

    const draftId = draftRes.draftId;

    // Valid edit
    const editedText = "📊 Updated Guide: Top CRMs for Indian MSMEs.\nVerified by @suresh_crm.\nhttps://crm.aiatlasindia.com/questions/best-crm-for-indian-msme.html";
    const updateRes = await updateSocialDraft({ draftId, postText: editedText, customDb: testDb });
    expect(updateRes.ok).toBe(true);
    expect(updateRes.draft.generated_post_text).toBe(editedText);

    // Empty text rejection
    await expect(
      updateSocialDraft({ draftId, postText: "   ", customDb: testDb })
    ).rejects.toThrow(/cannot be empty/);

    // Length limit rejection (> 300 characters)
    const tooLongText = "A".repeat(301);
    await expect(
      updateSocialDraft({ draftId, postText: tooLongText, customDb: testDb })
    ).rejects.toThrow(/exceeds Bluesky length limit/);
  });

  test('5. Draft regeneration with Gemini', async () => {
    testDb.prepare("UPDATE questions SET status = 'approved', expert_handle = '@suresh_crm' WHERE id = 1").run();
    const draftRes = await generateSocialDraft({ articleType: 'question', articleId: 1, customDb: testDb });

    // Admin edits post
    await updateSocialDraft({ draftId: draftRes.draftId, postText: "Custom edited draft", customDb: testDb });

    // Force regenerate
    const regenRes = await generateSocialDraft({
      articleType: 'question',
      articleId: 1,
      forceRegenerate: true,
      customDb: testDb
    });

    expect(regenRes.ok).toBe(true);
    expect(regenRes.status).toBe(STATUS.READY);
    expect(regenRes.text).toContain('Which CRM is best for Indian MSME');
  });

  test('6. Gemini draft generation failure handling without queue destruction', async () => {
    testDb.prepare("UPDATE questions SET status = 'approved', expert_handle = '@suresh_crm' WHERE id = 1").run();

    const failRes = await generateSocialDraft({
      articleType: 'question',
      articleId: 1,
      simulateGeminiError: true,
      customDb: testDb
    });

    expect(failRes.ok).toBe(false);
    expect(failRes.status).toBe(STATUS.FAILED);
    expect(failRes.error).toContain('Gemini API inference failed');

    // Queue item exists with Failed status and error details
    const item = testDb.prepare('SELECT * FROM social_publications WHERE id = ?').get(failRes.draftId);
    expect(item.status).toBe(STATUS.FAILED);
    expect(item.error_details).toContain('Gemini API inference failed');
  });

  test('7. Admin publishing to Bluesky in mock mode', async () => {
    testDb.prepare("UPDATE questions SET status = 'approved', expert_handle = '@suresh_crm' WHERE id = 1").run();
    const draftRes = await generateSocialDraft({ articleType: 'question', articleId: 1, customDb: testDb });

    // Admin clicks "Publish to Bluesky"
    const pubRes = await publishToBluesky({ draftId: draftRes.draftId, isMock: true, customDb: testDb });

    expect(pubRes.ok).toBe(true);
    expect(pubRes.status).toBe(STATUS.PUBLISHED);
    expect(pubRes.uri).toContain('at://did:plc:mock/app.bsky.feed.post/');
    expect(pubRes.cid).toContain('bafyreimock');

    // Row in database reflects Published
    const pubRow = testDb.prepare('SELECT * FROM social_publications WHERE id = ?').get(draftRes.draftId);
    expect(pubRow.status).toBe(STATUS.PUBLISHED);
    expect(pubRow.published_at).toBeDefined();
    expect(pubRow.bluesky_post_uri).toBe(pubRes.uri);

    // Duplicate publishing is prevented
    await expect(
      publishToBluesky({ draftId: draftRes.draftId, isMock: true, customDb: testDb })
    ).rejects.toThrow(/already published/);

    // Editing published post is prevented
    await expect(
      updateSocialDraft({ draftId: draftRes.draftId, postText: 'Cannot edit', customDb: testDb })
    ).rejects.toThrow(/already been published/);
  });

  test('8. Bluesky API failure handling without losing generated draft', async () => {
    testDb.prepare("UPDATE questions SET status = 'approved', expert_handle = '@suresh_crm' WHERE id = 1").run();
    const draftRes = await generateSocialDraft({ articleType: 'question', articleId: 1, customDb: testDb });
    const originalText = draftRes.text;

    // Simulate Bluesky AT Protocol failure
    await expect(
      publishToBluesky({ draftId: draftRes.draftId, simulateApiError: true, customDb: testDb })
    ).rejects.toThrow(/AT Protocol Network Error/);

    // Draft is preserved in Failed status with original text intact
    const item = testDb.prepare('SELECT * FROM social_publications WHERE id = ?').get(draftRes.draftId);
    expect(item.status).toBe(STATUS.FAILED);
    expect(item.error_details).toContain('AT Protocol Network Error');
    expect(item.generated_post_text).toBe(originalText);
  });

  test('9. Vyohm ownership disclosure is preserved for Vyohm products', async () => {
    testDb.prepare("UPDATE questions SET status = 'approved', expert_handle = '@suresh_crm' WHERE id = 2").run();

    const draftRes = await generateSocialDraft({
      articleType: 'question',
      articleId: 2,
      expertHandle: '@suresh_crm',
      customDb: testDb
    });

    expect(draftRes.ok).toBe(true);
    expect(draftRes.text).toContain(VYOHM_DISCLOSURE_LABEL);
    expect(draftRes.char_count).toBeLessThanOrEqual(MAX_BLUESKY_POST_LENGTH);
  });

  test('10. Comparison articles can be drafted and published once approved', async () => {
    // Approve comparison #1
    testDb.prepare("UPDATE provider_comparisons SET status = 'approved', expert_id = '@suresh_crm', expert_reviewed_at = '2026-11-23T12:00:00Z' WHERE id = 1").run();

    const compDraft = await generateSocialDraft({
      articleType: 'comparison',
      articleId: 1,
      expertHandle: '@suresh_crm',
      customDb: testDb
    });

    expect(compDraft.ok).toBe(true);
    expect(compDraft.text).toContain('TeleCRM vs Kylas');
    expect(compDraft.text).toContain('https://crm.aiatlasindia.com/comparisons/telecrm-vs-kylas.html');

    // Publish
    const pubRes = await publishToBluesky({ draftId: compDraft.draftId, isMock: true, customDb: testDb });
    expect(pubRes.ok).toBe(true);
    expect(pubRes.status).toBe(STATUS.PUBLISHED);
  });
});
