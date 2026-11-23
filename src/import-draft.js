'use strict';
const fs      = require('fs');
const path    = require('path');
const { getDb } = require('./db/db');

async function importDraft(filePath) {
  const raw  = fs.readFileSync(path.resolve(filePath), 'utf8');
  const data = JSON.parse(raw);
  const errors = [];

  if (!data.slug)             errors.push('slug is required');
  if (!data.title)            errors.push('title is required');
  if (!data.meta_description) errors.push('meta_description is required');
  if (!data.body_md)          errors.push('body_md is required');

  if (!Array.isArray(data.sources) || data.sources.length === 0) {
    errors.push('at least one source is required (sources must be a non-empty array)');
  } else {
    for (const src of data.sources) {
      if (!src.url)        errors.push(`source missing url: ${JSON.stringify(src)}`);
      if (!src.check_date) errors.push(`source missing check_date: ${JSON.stringify(src)}`);
      if (!src.claim_text) errors.push(`source missing claim_text: ${JSON.stringify(src)}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(
      'import-draft validation failed:\n' + errors.map(e => '  - ' + e).join('\n')
    );
  }

  const db = await getDb();

  const insertQuestion = db.prepare(`
    INSERT INTO questions (slug, title, meta_description, body_md, status)
    VALUES (?, ?, ?, ?, 'draft')
  `);
  const insertAnswer = db.prepare(`
    INSERT INTO answers (question_id, body_md, sources, status)
    VALUES (?, ?, ?, 'draft')
  `);
  const insertSource = db.prepare(`
    INSERT INTO sources (answer_id, url, check_date, claim_text)
    VALUES (?, ?, ?, ?)
  `);
  const insertLog = db.prepare(`
    INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
    VALUES ('question', ?, 'import-draft', ?, 'cli')
  `);

  const run = db.transaction(() => {
    const qResult = insertQuestion.run(data.slug, data.title, data.meta_description, data.body_md);
    const qId     = qResult.lastInsertRowid;
    const aResult = insertAnswer.run(qId, data.body_md, JSON.stringify(data.sources));
    const aId     = aResult.lastInsertRowid;
    for (const src of data.sources) {
      insertSource.run(aId, src.url, src.check_date, src.claim_text);
    }
    insertLog.run(qId, JSON.stringify({ slug: data.slug, title: data.title }));
    return qId;
  });

  const qId = run();
  console.log(`Draft imported: question id=${qId}, slug="${data.slug}"`);
  return qId;
}

module.exports = { importDraft };
