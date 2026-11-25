'use strict';
const { getDb } = require('./db/db');

/**
 * Records an expert review. Sets question status to 'approved'.
 * @param {string|number} questionId
 * @param {string} expertHandle
 * @param {object} [customDb]
 */
async function recordReview(questionId, expertHandle, customDb = null) {
  if (!questionId) throw new Error('questionId is required');
  if (!expertHandle) throw new Error('expertHandle is required');

  const db  = customDb || await getDb();
  const now = new Date().toISOString();

  const question = db.prepare('SELECT * FROM questions WHERE id = ?').get(Number(questionId));
  if (!question) throw new Error(`Question id=${questionId} not found`);
  if (question.status === 'published') throw new Error('Cannot re-review a published question');

  const before = { status: question.status, expert_handle: question.expert_handle };

  db.prepare(`
    UPDATE questions
    SET status = 'approved', expert_handle = ?, expert_consent_at = ?
    WHERE id = ?
  `).run(expertHandle, now, Number(questionId));

  const after = { status: 'approved', expert_handle: expertHandle, expert_consent_at: now };

  db.prepare(`
    INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
    VALUES ('question', ?, 'record-review', ?, ?)
  `).run(Number(questionId), JSON.stringify({ before, after }), expertHandle);

  console.log(`Review recorded: question id=${questionId} approved by ${expertHandle}`);

  // Trigger automated Gemini-to-Bluesky social post draft generation
  try {
    const { generateSocialDraft } = require('./social/publisher');
    await generateSocialDraft({
      articleType: 'question',
      articleId: Number(questionId),
      expertHandle,
      customDb: db
    });
  } catch (err) {
    console.warn('[Social Trigger Notice]:', err.message);
  }

  return { questionId, expertHandle, expert_consent_at: now };
}

module.exports = { recordReview };
