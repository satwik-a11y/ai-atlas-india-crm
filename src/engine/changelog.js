'use strict';

/**
 * src/engine/changelog.js
 * Inspects and formats audit trail diffs and review history.
 */

const { getDb } = require('../db/db');

async function getChangelog(questionId = null) {
  const db = await getDb();

  let query = 'SELECT * FROM audit_log';
  const params = [];

  if (questionId) {
    query += ' WHERE entity_type = ? AND entity_id = ?';
    params.push('question', Number(questionId));
  }

  query += ' ORDER BY id DESC LIMIT 50';

  const rows = db.prepare(query).all(...params);

  return rows.map(r => {
    let diff = {};
    try { diff = JSON.parse(r.diff_json); } catch (_) {}
    return {
      id: r.id,
      entity: `${r.entity_type} #${r.entity_id}`,
      action: r.action,
      actor: r.actor,
      timestamp: r.created_at,
      details: diff
    };
  });
}

async function printChangelog(questionId = null) {
  const entries = await getChangelog(questionId);
  console.log(`\n================ AUDIT CHANGELOG ================`);
  if (!entries.length) {
    console.log('No changelog entries found.');
    return;
  }

  for (const e of entries) {
    console.log(`[${e.timestamp}] ${e.action.toUpperCase()} on ${e.entity} by ${e.actor}`);
    if (e.details && Object.keys(e.details).length) {
      console.log(`  Details: ${JSON.stringify(e.details, null, 2).replace(/\n/g, '\n  ')}`);
    }
  }
  console.log(`==================================================\n`);
}

module.exports = { getChangelog, printChangelog };
