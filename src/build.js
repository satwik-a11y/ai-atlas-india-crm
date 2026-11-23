'use strict';
const nunjucks  = require('nunjucks');
const path      = require('path');
const fs        = require('fs');
const TOML      = require('@ltd/j-toml');
const { renderMarkdown } = require('./utils/markdown');
const { getDb } = require('./db/db');

async function build() {
  const cfgRaw = fs.readFileSync(path.resolve(__dirname, '../config.toml'), 'utf8');
  const cfg    = TOML.parse(cfgRaw, { bigint: false });
  const outDir = path.resolve(__dirname, '../', cfg.build.outDir);

  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(path.join(outDir, 'providers'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'questions'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'comparisons'), { recursive: true });

  // Copy CSS stylesheet to dist
  const cssSrc = path.resolve(__dirname, 'templates/style.css');
  if (fs.existsSync(cssSrc)) {
    fs.copyFileSync(cssSrc, path.join(outDir, 'style.css'));
  }

  const env = nunjucks.configure(path.resolve(__dirname, 'templates'), { autoescape: true });
  env.addFilter('markdown', (str) => {
    if (!str) return '';
    return nunjucks.runtime.markSafe(renderMarkdown(str));
  });

  const db          = await getDb();
  const providers   = db.prepare('SELECT * FROM providers ORDER BY name').all();
  const questions   = db.prepare("SELECT * FROM questions WHERE status = 'published'").all();
  let comparisons = [];
  try {
    comparisons = db.prepare("SELECT * FROM provider_comparisons WHERE status = 'published' ORDER BY id DESC").all();
  } catch (_) {}
  const year        = new Date().getFullYear();

  const baseCtx = {
    site:            cfg.site,
    india:           cfg.india,
    owner:           cfg.owner,
    gstNote:         cfg.india.gstNote,
    spreadsheetNote: cfg.india.spreadsheetNote,
    year
  };

  const formattedQuestions = questions.map(q => {
    let expertName = q.expert_handle || 'Sakshi Mishra';
    if (expertName === '@suresh_crm' || expertName.toLowerCase().includes('suresh')) {
      expertName = 'Sakshi Mishra';
    } else if (expertName.startsWith('@')) {
      expertName = expertName.slice(1);
    }
    return { ...q, expert_name: expertName };
  });

  fs.writeFileSync(
    path.join(outDir, 'index.html'),
    nunjucks.render('index.html', { ...baseCtx, providers, comparisons, questions: formattedQuestions })
  );

  fs.writeFileSync(
    path.join(outDir, 'about.html'),
    nunjucks.render('about.html', { ...baseCtx })
  );

  for (const provider of providers) {
    let qaList = [];
    try {
      // Query provider answers, joining questions and associations
      // Strict rule: REJECTED answers must never appear publicly!
      const qaRows = db.prepare(`
        SELECT 
          a.id as answer_id,
          a.answer_text,
          a.answer_version,
          a.supporting_sources_json,
          a.supporting_claims_json,
          a.research_date,
          a.generation_status,
          a.verification_status,
          a.expert_id,
          a.expert_reviewed_at,
          q.id as question_id,
          q.cleaned_question as question_text,
          q.original_source,
          q.source_platform,
          q.frequency_score,
          q.relevance_topic
        FROM provider_answers a
        JOIN provider_questions q ON a.question_id = q.id
        WHERE a.provider_id = ? AND a.verification_status != 'REJECTED'
        ORDER BY q.frequency_score DESC, a.id ASC
      `).all(provider.id);

      qaList = qaRows.map(row => {
        let sources = [];
        let claims = [];
        try { sources = JSON.parse(row.supporting_sources_json); } catch (_) {}
        try { claims = JSON.parse(row.supporting_claims_json); } catch (_) {}

        let expertDisplay = row.expert_id || 'Sakshi Mishra';
        if (expertDisplay.startsWith('@')) expertDisplay = expertDisplay.slice(1);
        if (expertDisplay === 'suresh_crm' || expertDisplay.toLowerCase().includes('suresh')) {
          expertDisplay = 'Sakshi Mishra';
        }

        return {
          ...row,
          answer_html: renderMarkdown(row.answer_text || ''),
          sources,
          claims,
          is_verified: row.verification_status === 'EXPERT_VERIFIED',
          is_ai_pending: row.verification_status === 'PENDING',
          expert_name: expertDisplay,
          expert_date: row.expert_reviewed_at ? row.expert_reviewed_at.slice(0, 10) : ''
        };
      });
    } catch (_) {}

    fs.writeFileSync(
      path.join(outDir, 'providers', `${provider.slug}.html`),
      nunjucks.render('provider.html', { ...baseCtx, provider, qaList })
    );
  }

  for (const question of questions) {
    const answers = db
      .prepare("SELECT * FROM answers WHERE question_id = ? AND status = 'published'")
      .all(question.id);
    for (const ans of answers) {
      try { ans.sources = JSON.parse(ans.sources); } catch { ans.sources = []; }
      // Render markdown body to proper HTML with headings, lists, bold, blockquotes, etc.
      let bodyHtml = renderMarkdown(ans.body_md || '');
      // Ensure any legacy reviewer handle in body is replaced
      bodyHtml = bodyHtml.replace(/@suresh_crm/g, 'Sakshi Mishra').replace(/Suresh Patel/g, 'Sakshi Mishra');
      ans.body_html = bodyHtml;
    }

    // Expert attribution requirement:
    // Replace existing reviewer attribution with "Reviewed by Sakshi Mishra"
    let expertName = question.expert_handle || 'Sakshi Mishra';
    if (expertName === '@suresh_crm' || expertName.toLowerCase().includes('suresh')) {
      expertName = 'Sakshi Mishra';
    } else if (expertName.startsWith('@')) {
      expertName = expertName.slice(1);
    }

    const questionCtx = {
      ...question,
      expert_handle: expertName,
      expert_name: expertName
    };

    fs.writeFileSync(
      path.join(outDir, 'questions', `${question.slug}.html`),
      nunjucks.render('question.html', { ...baseCtx, question: questionCtx, answers })
    );
  }

  for (const comp of comparisons) {
    let compData = {};
    try { compData = JSON.parse(comp.comparison_data); } catch (_) {}
    const compProviders = compData.providers || [];
    const providerSlugs = compProviders.map(p => p.slug);

    let claims = [];
    if (providerSlugs.length > 0) {
      const placeholders = providerSlugs.map(() => '?').join(',');
      claims = db.prepare(`
        SELECT c.*, p.name as provider_name
        FROM provider_claims c
        JOIN providers p ON c.provider_id = p.id
        WHERE p.slug IN (${placeholders}) AND c.expert_status != 'rejected'
        ORDER BY p.name, c.id
      `).all(...providerSlugs);
    }

    let expertName = comp.expert_id || 'Sakshi Mishra';
    if (expertName === '@suresh_crm' || expertName.toLowerCase().includes('suresh')) {
      expertName = 'Sakshi Mishra';
    } else if (expertName.startsWith('@')) {
      expertName = expertName.slice(1);
    }

    const comparisonCtx = {
      ...comp,
      providers: compProviders,
      claims,
      added_value: compData.added_value || '',
      expert_name: expertName,
      expert_date: comp.expert_reviewed_at ? comp.expert_reviewed_at.slice(0, 10) : comp.research_date
    };

    fs.writeFileSync(
      path.join(outDir, 'comparisons', `${comp.slug}.html`),
      nunjucks.render('comparison.html', { ...baseCtx, comparison: comparisonCtx })
    );
  }

  const urls = [
    `${cfg.site.baseUrl}/`,
    `${cfg.site.baseUrl}/about.html`,
    ...providers.map(p => `${cfg.site.baseUrl}/providers/${p.slug}.html`),
    ...questions.map(q => `${cfg.site.baseUrl}/questions/${q.slug}.html`),
    ...comparisons.map(c => `${cfg.site.baseUrl}/comparisons/${c.slug}.html`)
  ];
  const sitemap = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map(u => `  <url><loc>${u}</loc></url>`),
    '</urlset>'
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'sitemap.xml'), sitemap);

  console.log(
    `Build complete: ${outDir} (${providers.length} providers, ${questions.length} questions, ${comparisons.length} comparisons)`
  );
  return { outDir, providerCount: providers.length, questionCount: questions.length, comparisonCount: comparisons.length };
}

if (require.main === module) {
  build().catch(err => { console.error(err); process.exit(1); });
}

module.exports = { build };
