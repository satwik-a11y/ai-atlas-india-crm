'use strict';
require('dotenv').config();
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const [,, cmd, ...args] = process.argv;

function getPythonExec() {
  const candidates = [
    'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Python', 'pythoncore-3.14-64', 'python.exe') : null,
    process.env.PYTHON_PATH,
    'python3',
    'python'
  ].filter(Boolean);
  return candidates.find(c => {
    try { return fs.existsSync(c); } catch (_) { return false; }
  }) || 'python';
}

(async () => {
  switch (cmd) {
    case 'import-draft': {
      const { importDraft } = require('./import-draft');
      try {
        await importDraft(args[0]);
      } catch (e) {
        console.error(e.message);
        process.exit(1);
      }
      break;
    }
    case 'record-review': {
      const { recordReview } = require('./record-review');
      try {
        await recordReview(args[0], args[1]);
      } catch (e) {
        console.error(e.message);
        process.exit(1);
      }
      break;
    }
    case 'publish': {
      const { publish } = require('./engine/publish');
      try {
        if (!args[0]) throw new Error('Usage: npm run publish <questionId>');
        await publish(args[0]);
      } catch (e) {
        console.error(e.message);
        process.exit(1);
      }
      break;
    }
    case 'collect': {
      const { runAllCollectors } = require('./collectors/index');
      try {
        await runAllCollectors();
      } catch (e) {
        console.error('Collection failed:', e.message);
        process.exit(1);
      }
      break;
    }
    case 'purge': {
      const { purgeData } = require('./collectors/index');
      try {
        await purgeData(args[0]);
      } catch (e) {
        console.error('Purge failed:', e.message);
        process.exit(1);
      }
      break;
    }
    case 'generate-drafts': {
      const { generateDraftsBatch } = require('./engine/synthesizer');
      try {
        const limitArg = args.find(a => a.startsWith('--limit='));
        const limit = limitArg ? parseInt(limitArg.split('=')[1], 10) : 3;
        await generateDraftsBatch({ limit, autoImport: true });
      } catch (e) {
        console.error('Draft generation failed:', e.message);
        process.exit(1);
      }
      break;
    }
    case 'check-facts': {
      const { validateDraft } = require('./engine/fact-checker');
      const { getDb } = require('./db/db');
      try {
        if (!args[0]) throw new Error('Usage: node src/cli.js check-facts <draft-file.json>');
        const raw = fs.readFileSync(args[0], 'utf8');
        const draft = JSON.parse(raw);
        const db = await getDb();
        const res = validateDraft(draft, db);
        console.log(`\nFact-Check Report for: ${draft.title || args[0]}`);
        console.log(`Status: ${res.ok ? '✅ VALID' : '❌ INVALID'}`);
        if (res.errors.length) {
          console.log('\nErrors:');
          res.errors.forEach(e => console.log(`  - ❌ ${e}`));
        }
        if (res.warnings.length) {
          console.log('\nWarnings:');
          res.warnings.forEach(w => console.log(`  - ⚠️  ${w}`));
        }
        if (!res.ok) process.exit(1);
      } catch (e) {
        console.error('Fact-check check failed:', e.message);
        process.exit(1);
      }
      break;
    }
    case 'send-review': {
      const { sendReviewInvitation, sendComparisonReviewInvitation, sendProviderQAReviewInvitation } = require('./review/sender');
      try {
        const isComp = args[0] === '--comparison' || args[0] === '-c';
        const isProvider = args[0] === '--provider' || args[0] === '-p';
        const targetId = (isComp || isProvider) ? args[1] : args[0];
        const expertEmail = ((isComp || isProvider) ? args[2] : args[1]) || process.env.EXPERT_EMAIL;
        const expertHandle = ((isComp || isProvider) ? args[3] : args[2]) || process.env.EXPERT_HANDLE || '@suresh_crm';
        if (!targetId) {
          throw new Error('Usage: node src/cli.js send-review [--comparison|--provider] <id|slug> [expertEmail] [expertHandle]\nNote: expertEmail defaults to EXPERT_EMAIL in .env');
        }
        if (!expertEmail) {
          throw new Error('Recipient email is required: provide [expertEmail] argument or set EXPERT_EMAIL in .env');
        }
        if (isComp) {
          await sendComparisonReviewInvitation(targetId, { email: expertEmail, handle: expertHandle });
        } else if (isProvider) {
          await sendProviderQAReviewInvitation(targetId, { email: expertEmail, handle: expertHandle });
        } else {
          const { getDb } = require('./db/db');
          const db = await getDb();
          const q = db.prepare('SELECT id, status FROM questions WHERE id = ?').get(targetId);
          if (q && q.status !== 'published') {
            await sendReviewInvitation(targetId, { email: expertEmail, handle: expertHandle });
          } else {
            const comp = db.prepare('SELECT id FROM provider_comparisons WHERE id = ?').get(targetId);
            if (comp) {
              await sendComparisonReviewInvitation(targetId, { email: expertEmail, handle: expertHandle });
            } else {
              const prov = db.prepare('SELECT id FROM providers WHERE slug = ? OR id = ?').get(targetId, parseInt(targetId, 10) || 0);
              if (prov) {
                await sendProviderQAReviewInvitation(prov.id, { email: expertEmail, handle: expertHandle });
              } else if (q) {
                throw new Error(`Question #${targetId} is already published.`);
              } else {
                throw new Error(`Neither question, comparison, nor provider found with ID/slug "${targetId}"`);
              }
            }
          }
        }
      } catch (e) {
        console.error('Send review failed:', e.message);
        process.exit(1);
      }
      break;
    }
    case 'changelog': {
      const { printChangelog } = require('./engine/changelog');
      try {
        await printChangelog(args[0]);
      } catch (e) {
        console.error('Changelog query failed:', e.message);
        process.exit(1);
      }
      break;
    }
    case 'review-server': {
      const { createServer } = require('./review/server');
      const port = parseInt(args[0], 10) || 3001;
      const s = createServer(port);
      s.listen(port, () => {
        console.log(`\nLevel 4 Review Server & Admin Dashboard Active at http://localhost:${port}/admin\n`);
      });
      break;
    }
    case 'questions': {
      const questionsScript = path.resolve(__dirname, '../engine/questions.py');
      const candidates = [
        'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
        process.env.PYTHON_PATH,
        'python'
      ].filter(Boolean);

      const pyExec = candidates.find(c => fs.existsSync(c)) || 'python';
      const pyArgs = [questionsScript, ...args];
      const result = spawnSync(pyExec, pyArgs, { stdio: 'inherit', env: process.env });
      if (result.status !== 0) {
        process.exit(result.status || 1);
      }
      break;
    }
    case 'draft': {
      const draftScript = path.resolve(__dirname, '../engine/draft.py');
      const candidates = [
        'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
        process.env.PYTHON_PATH,
        'python'
      ].filter(Boolean);

      const pyExec = candidates.find(c => fs.existsSync(c)) || 'python';
      const pyArgs = [draftScript, ...args];
      const result = spawnSync(pyExec, pyArgs, { stdio: 'inherit', env: process.env });
      if (result.status !== 0) {
        process.exit(result.status || 1);
      }
      break;
    }
    case 'social': {
      const sub = args[0];
      if (sub === 'generate-draft') {
        const { generateSocialDraft } = require('./social/publisher');
        try {
          const res = await generateSocialDraft({
            articleType: args[1] || 'question',
            articleId: args[2],
            expertHandle: args[3],
            forceRegenerate: args.includes('--force')
          });
          console.log(JSON.stringify(res, null, 2));
        } catch (e) {
          console.error('Draft generation failed:', e.message);
          process.exit(1);
        }
        break;
      }
      if (sub === 'publish-draft') {
        const { publishToBluesky } = require('./social/publisher');
        try {
          const res = await publishToBluesky({ draftId: args[1] });
          console.log(JSON.stringify(res, null, 2));
        } catch (e) {
          console.error('Publish failed:', e.message);
          process.exit(1);
        }
        break;
      }
      if (sub === 'list-drafts') {
        const { getSocialQueue } = require('./social/publisher');
        try {
          const list = await getSocialQueue();
          console.log(JSON.stringify(list, null, 2));
        } catch (e) {
          console.error('List failed:', e.message);
          process.exit(1);
        }
        break;
      }

      const socialScript = path.resolve(__dirname, '../engine/social.py');
      const candidates = [
        'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
        process.env.PYTHON_PATH,
        'python'
      ].filter(Boolean);

      const pyExec = candidates.find(c => fs.existsSync(c)) || 'python';
      const pyArgs = [socialScript, ...args];
      const result = spawnSync(pyExec, pyArgs, { stdio: 'inherit', env: process.env });
      if (result.status !== 0) {
        process.exit(result.status || 1);
      }
      break;
    }
    case 'publish-comparison': {
      const { publishComparison } = require('./engine/publish');
      try {
        if (!args[0]) throw new Error('Usage: node src/cli.js publish-comparison <comparisonId>');
        await publishComparison(args[0]);
      } catch (e) {
        console.error(e.message);
        process.exit(1);
      }
      break;
    }
    case 'research': {
      const sub = args[0];
      const subArgs = args.slice(1);
      const { getDb } = require('./db/db');

      if (sub === 'publish-comparison') {
        const { publishComparison } = require('./engine/publish');
        try {
          if (!subArgs[0]) throw new Error('Usage: node src/cli.js research publish-comparison <comparisonId>');
          await publishComparison(subArgs[0]);
        } catch (e) {
          console.error(e.message);
          process.exit(1);
        }
        break;
      }

      if (sub === 'list-claims') {
        const db = await getDb();
        const target = subArgs[0];
        let query = `
          SELECT c.id, p.name as provider_name, c.claim_category, c.claim_text, c.source_url, c.research_status, c.expert_status, c.expert_correction
          FROM provider_claims c
          JOIN providers p ON c.provider_id = p.id
        `;
        const params = [];
        if (target) {
          query += ` WHERE p.slug = ? OR p.name LIKE ? OR c.provider_id = ?`;
          params.push(target, `%${target}%`, parseInt(target, 10) || 0);
        }
        query += ` ORDER BY p.name, c.id`;
        const rows = db.prepare(query).all(...params);
        console.log(`\nFactual Claims in Database (${rows.length} claims):`);
        rows.forEach(r => {
          console.log(`\n[Claim #${r.id}] Provider: ${r.provider_name} | Cat: ${r.claim_category}`);
          console.log(`  Claim: "${r.claim_text}"`);
          console.log(`  Source: ${r.source_url}`);
          console.log(`  Status: Research [${r.research_status}] | Expert [${r.expert_status}]`);
          if (r.expert_correction) console.log(`  Correction: "${r.expert_correction}"`);
        });
        break;
      }

      if (sub === 'list-comparisons') {
        const db = await getDb();
        const rows = db.prepare('SELECT id, title, slug, status, review_email_status, expert_id, expert_reviewed_at, research_date FROM provider_comparisons ORDER BY id DESC').all();
        console.log(`\nProvider Comparisons (${rows.length}):`);
        rows.forEach(r => {
          console.log(`\n[Comparison #${r.id}] ${r.title}`);
          console.log(`  Slug: ${r.slug} | Date: ${r.research_date}`);
          console.log(`  Status: ${r.status} | Email: ${r.review_email_status} | Expert: ${r.expert_id || 'unassigned'} | Reviewed: ${r.expert_reviewed_at || 'no'}`);
        });
        break;
      }

      if (sub === 'approval-history') {
        const db = await getDb();
        const targetId = subArgs[0];
        let query = `SELECT * FROM audit_log WHERE entity_type = 'comparison'`;
        const params = [];
        if (targetId) {
          query += ` AND entity_id = ?`;
          params.push(targetId);
        }
        query += ` ORDER BY id DESC LIMIT 50`;
        const rows = db.prepare(query).all(...params);
        console.log(`\nExpert Approval History (${rows.length} entries):`);
        rows.forEach(r => {
          console.log(`[${r.created_at}] Comp #${r.entity_id} | Action: ${r.action} | Actor: ${r.actor}`);
          if (r.diff_json) console.log(`  Details: ${r.diff_json}`);
        });
        break;
      }

      // Default: dispatch to engine/research.py
      const researchScript = path.resolve(__dirname, '../engine/research.py');
      const candidates = [
        'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
        process.env.PYTHON_PATH,
        'python'
      ].filter(Boolean);

      const pyExec = candidates.find(c => fs.existsSync(c)) || 'python';
      const pyArgs = [researchScript, ...args];
      const result = spawnSync(pyExec, pyArgs, { stdio: 'inherit', env: process.env });
      if (result.status !== 0) {
        process.exit(result.status || 1);
      }
      break;
    }
    case 'provider-faq': {
      const providerQAScript = path.resolve(__dirname, '../engine/provider_qa.py');
      const candidates = [
        'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
        process.env.PYTHON_PATH,
        'python'
      ].filter(Boolean);

      const pyExec = candidates.find(c => fs.existsSync(c)) || 'python';
      const pyArgs = [providerQAScript, ...args];
      const result = spawnSync(pyExec, pyArgs, { stdio: 'inherit', env: process.env });
      if (result.status !== 0) {
        process.exit(result.status || 1);
      }
      break;
    }
    case 'align-statuses': {
      const { getDb } = require('./db/db');
      const { build } = require('./build');
      try {
        const db = await getDb();
        const unverified = ['zoho-crm', 'leadsquared', 'salesforce-india', 'wotbot-ai', 'shotbot-ai'];
        console.log('--- Aligning unverified providers to "researched" status ---');
        const stmt = db.prepare("UPDATE providers SET status = 'researched' WHERE slug = ?");
        const auditStmt = db.prepare("INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor) VALUES ('provider', ?, 'status_aligned_to_researched', ?, 'system')");
        for (const slug of unverified) {
          const p = db.prepare("SELECT id, name, status FROM providers WHERE slug = ?").get(slug);
          if (p && p.status === 'published') {
            stmt.run(slug);
            auditStmt.run(p.id, JSON.stringify({ old_status: 'published', new_status: 'researched', reason: 'Missing approved provider_claims' }));
            console.log(` - ${p.name} (${slug}): published -> researched`);
          } else if (p) {
            console.log(` - ${p.name} (${slug}) already has status: ${p.status}`);
          }
        }
        await build();
        console.log('✅ Status alignment complete and site rebuilt.');
      } catch (err) {
        console.error('Status alignment failed:', err.message);
        process.exit(1);
      }
      break;
    }
    case 'discover-crm':
    case 'market-discovery': {
      const { runMarketDiscovery } = require('./collectors/discovery_orchestrator');
      try {
        const limitArg = args.find(a => a.startsWith('--limit='));
        const limit = limitArg ? parseInt(limitArg.split('=')[1], 10) : 50;
        const dryRun = args.includes('--dry-run');

        const summary = await runMarketDiscovery({ limit, dryRun });
        console.log('\n--- Market Discovery Summary ---');
        console.log(`Sources Scanned:`);
        Object.entries(summary.sources_scanned).forEach(([k, v]) => console.log(`  - ${k}: ${v}`));
        console.log(`Candidates in Catalog:`);
        console.log(`  - Total Candidates : ${summary.candidate_summary.total}`);
        console.log(`  - Qualified        : ${summary.candidate_summary.qualified}`);
        console.log(`  - Needs Review     : ${summary.candidate_summary.needs_review}`);
        console.log(`  - Rejected         : ${summary.candidate_summary.rejected}`);
        console.log(`  - Duplicates       : ${summary.candidate_summary.duplicates}`);
        if (summary.unavailable_sources.length > 0) {
          console.log(`Unavailable / Restricted Sources:`);
          summary.unavailable_sources.forEach(u => console.log(`  - ${u.directory}: ${u.reason}`));
        }
      } catch (err) {
        console.error('Market discovery run failed:', err.message);
        process.exit(1);
      }
      break;
    }
    case 'research-provider': {
      try {
        const slug = args.find(a => !a.startsWith('--'));
        if (!slug) {
          throw new Error('Usage: node src/cli.js research-provider <slug> [--dry-run]');
        }
        const dryRun = args.includes('--dry-run');
        const researchScript = path.resolve(__dirname, '../engine/research.py');
        const pyExec = getPythonExec();
        const pyArgs = [researchScript, 'provider', slug];
        if (dryRun) pyArgs.push('--dry-run');
        console.log(`\n🔍 Launching Deep Provider Research for: ${slug} (dry-run: ${dryRun})`);
        const result = spawnSync(pyExec, pyArgs, { stdio: 'inherit', env: process.env });
        if (result.status !== 0) {
          process.exit(result.status || 1);
        }
      } catch (err) {
        console.error('Research command failed:', err.message);
        process.exit(1);
      }
      break;
    }
    case 'research-all': {
      try {
        const limitArg = args.find(a => a.startsWith('--limit='));
        const limit = limitArg ? parseInt(limitArg.split('=')[1], 10) : 5;
        const dryRun = args.includes('--dry-run');
        const stageArg = args.find(a => a.startsWith('--stage='));
        const stage = stageArg ? stageArg.split('=')[1] : 'not_started';

        const researchScript = path.resolve(__dirname, '../engine/research.py');
        const pyExec = getPythonExec();
        const pyArgs = [researchScript, 'batch', '--limit', String(limit), '--stage', stage];
        if (dryRun) pyArgs.push('--dry-run');
        console.log(`\n🔍 Launching Batch Provider Research (limit: ${limit}, stage: ${stage}, dry-run: ${dryRun})`);
        const result = spawnSync(pyExec, pyArgs, { stdio: 'inherit', env: process.env });
        if (result.status !== 0) {
          process.exit(result.status || 1);
        }
      } catch (err) {
        console.error('Batch research command failed:', err.message);
        process.exit(1);
      }
      break;
    }
    default:
      console.error(`Unknown command: ${cmd}`);
      process.exit(1);
  }
})();
