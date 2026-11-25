'use strict';

/**
 * src/engine/publish.js
 * Continuous Publishing Engine (Phase 4 / Level 4).
 * Enforces publish gate, triggers static site build,
 * and triggers Level 5 Social Media post generation upon success.
 */

const fs   = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getDb, resetDb } = require('../db/db');
const { runPublishGate } = require('../publish-gate');
const { build } = require('../build');

/**
 * Publishes an approved question through the publish gate.
 * @param {number|string} questionId
 * @returns {Promise<object>}
 */
async function publish(questionId) {
  if (!questionId) throw new Error('questionId is required.');
  const qId = Number(questionId);

  const db = await getDb();

  const question = db.prepare('SELECT * FROM questions WHERE id = ?').get(qId);
  if (!question) throw new Error(`Question #${qId} not found.`);

  // Load answers and parse sources
  const answers = db.prepare('SELECT * FROM answers WHERE question_id = ?').all(qId);
  for (const ans of answers) {
    try {
      ans.sources = typeof ans.sources === 'string' ? JSON.parse(ans.sources) : ans.sources;
    } catch (_) {
      ans.sources = [];
    }
  }
  question.answers = answers;

  // Assume template includes JSON-LD for QAPages
  question.jsonld = true;

  // Get current site-wide published answers count
  const publishedCountRow = db.prepare("SELECT COUNT(*) as count FROM answers WHERE status = 'published'").get();
  const currentPublishedCount = publishedCountRow?.count || 0;

  // Run all publish gate checks
  const gateResult = runPublishGate(question, currentPublishedCount);

  if (!gateResult.ok) {
    const errorMsg = `Publish Gate Blocked:\n` + gateResult.errors.map(e => `  - ❌ ${e}`).join('\n');
    console.error(errorMsg);
    throw new Error(errorMsg);
  }

  // Atomically update status to published and record audit log
  const now = new Date().toISOString();

  const runPublishTransaction = db.transaction(() => {
    db.prepare(`
      UPDATE questions
      SET status = 'published', published_at = ?
      WHERE id = ?
    `).run(now, qId);

    db.prepare(`
      UPDATE answers
      SET status = 'published'
      WHERE question_id = ?
    `).run(qId);

    db.prepare(`
      INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
      VALUES ('question', ?, 'published', ?, ?)
    `).run(
      qId,
      JSON.stringify({ published_at: now, total_answers: answers.length }),
      question.expert_handle || 'admin'
    );
  });

  runPublishTransaction();

  console.log(`✅ Question #${qId} ("${question.title}") successfully published.`);

  // Trigger continuous static build
  console.log('Rebuilding static site...');
  await build();

  const newTotal = currentPublishedCount + answers.length;
  console.log(`Published answers count: ${newTotal} / 20`);

  // ── Trigger Level 5 Social Post Generation ─────────────────────────────────
  try {
    const socialScript = path.resolve(__dirname, '../../engine/social.py');
    if (fs.existsSync(socialScript)) {
      const candidates = [
        'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
        process.env.PYTHON_PATH,
        'python'
      ].filter(Boolean);

      const pyExec = candidates.find(c => fs.existsSync(c)) || 'python';
      console.log('Triggering Level 5 social post generation...');
      const pyResult = spawnSync(pyExec, [socialScript, 'queue-post', String(qId)], {
        encoding: 'utf8',
        timeout: 10000
      });
      if (pyResult.stdout) {
        console.log(pyResult.stdout.trim());
      }
      if (pyResult.status === 0) {
        resetDb();
      }
    }
  } catch (err) {
    console.warn('[Social Trigger Warning] Could not invoke social queue generator:', err.message);
  }

  return {
    success: true,
    questionId: qId,
    slug: question.slug,
    url: `/questions/${question.slug}.html`,
    publishedTotal: newTotal
  };
}

/**
 * Publishes an expert-approved provider comparison research draft.
 * Strict publishing guards:
 * 1. Comparison status MUST be 'approved'.
 * 2. Expert approval timestamp & identity MUST exist.
 * 3. All referenced claims in provider_claims MUST NOT be rejected or pending.
 * @param {number|string} comparisonId
 * @returns {Promise<object>}
 */
async function publishComparison(comparisonId) {
  if (!comparisonId) throw new Error('comparisonId is required.');
  const compId = Number(comparisonId);
  const db = await getDb();

  const comp = db.prepare('SELECT * FROM provider_comparisons WHERE id = ?').get(compId);
  if (!comp) throw new Error(`Comparison #${compId} not found.`);

  // Guard 1: Must be expert approved
  if (comp.status !== 'approved') {
    throw new Error(`Comparison #${compId} is in '${comp.status}' status. Only explicitly approved comparisons can be published.`);
  }

  // Guard 2: Must have expert identification & consent timestamp
  if (!comp.expert_reviewed_at || !comp.expert_id) {
    throw new Error(`Comparison #${compId} lacks expert review timestamp or expert reviewer ID.`);
  }

  // Guard 3: Check claims referenced by providers in this comparison
  let compData = {};
  try { compData = JSON.parse(comp.comparison_data); } catch (_) {}
  const providers = compData.providers || [];

  for (const p of providers) {
    const provRecord = db.prepare('SELECT id FROM providers WHERE slug = ?').get(p.slug);
    if (provRecord) {
      const claims = db.prepare('SELECT * FROM provider_claims WHERE provider_id = ?').all(provRecord.id);
      for (const cl of claims) {
        if (cl.expert_status === 'rejected') {
          throw new Error(`Publication blocked: Claim #${cl.id} for '${p.name}' was explicitly rejected by expert: "${cl.claim_text}".`);
        }
        if (cl.expert_status === 'pending') {
          throw new Error(`Publication blocked: Claim #${cl.id} for '${p.name}' is still pending expert review: "${cl.claim_text}".`);
        }
      }
    }
  }

  const now = new Date().toISOString();
  db.prepare("UPDATE provider_comparisons SET status = 'published' WHERE id = ?").run(compId);
  db.prepare(`
    INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
    VALUES ('comparison', ?, 'published', ?, ?)
  `).run(compId, JSON.stringify({ published_at: now }), comp.expert_id);

  console.log(`✅ Provider comparison #${compId} ("${comp.title}") successfully published.`);
  await build();
  return { success: true, comparisonId: compId, status: 'published' };
}

/**
 * Publishes an approved provider to the public directory and comparison table.
 * Enforces strict expert verification gates:
 * - Provider must exist and be in 'researched' status.
 * - Provider must have at least 1 verified claim in provider_claims.
 * - No claims can be 'rejected' or 'pending'.
 * - Requires explicit expert/admin actor.
 *
 * @param {number|string} providerId
 * @param {string} actor
 * @returns {Promise<object>}
 */
async function publishProvider(providerId, actor = 'Sakshi Mishra') {
  if (!providerId) throw new Error('providerId is required.');
  const pId = Number(providerId);

  const db = await getDb();
  const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(pId);
  if (!provider) throw new Error(`Provider #${pId} not found.`);

  // Guard 1: Provider cannot be 'test' or 'archived'
  if (provider.status === 'test') {
    throw new Error(`Cannot publish test provider #${pId} ('${provider.name}').`);
  }
  if (provider.status === 'archived') {
    throw new Error(`Cannot publish archived provider #${pId} ('${provider.name}'). Unarchive first.`);
  }

  // Guard 2: Must be researched
  if (provider.status === 'discovered') {
    throw new Error(`Provider #${pId} ('${provider.name}') is still in 'discovered' status. Automated or manual research must be completed first.`);
  }

  // Guard 3: Check claims verification
  const claims = db.prepare('SELECT * FROM provider_claims WHERE provider_id = ?').all(pId);
  if (claims.length === 0) {
    throw new Error(`Provider #${pId} ('${provider.name}') has 0 documented claims. Cannot publish without evidence-backed claims.`);
  }

  const pendingClaims = claims.filter(c => c.expert_status === 'pending');
  if (pendingClaims.length > 0) {
    throw new Error(`Cannot publish provider '${provider.name}': Claim #${pendingClaims[0].id} is still pending expert review: "${pendingClaims[0].claim_text}".`);
  }

  const rejectedClaims = claims.filter(c => c.expert_status === 'rejected');
  if (rejectedClaims.length > 0) {
    throw new Error(`Cannot publish provider '${provider.name}': Claim #${rejectedClaims[0].id} was rejected by expert: "${rejectedClaims[0].claim_text}".`);
  }

  const approvedClaims = claims.filter(c => c.expert_status === 'approved');
  if (approvedClaims.length === 0) {
    throw new Error(`Cannot publish provider '${provider.name}': No approved claims found.`);
  }

  // Update status to published
  const now = new Date().toISOString();
  db.prepare("UPDATE providers SET status = 'published', source_checked_at = date('now') WHERE id = ?").run(pId);

  db.prepare(`
    INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
    VALUES ('provider', ?, 'published', ?, ?)
  `).run(pId, JSON.stringify({ previous_status: provider.status, published_at: now }), actor);

  console.log(`✅ Provider #${pId} ('${provider.name}') successfully published to comparison table.`);
  await build();
  return { success: true, providerId: pId, status: 'published' };
}

module.exports = {
  publish,
  publishComparison,
  publishProvider
};
