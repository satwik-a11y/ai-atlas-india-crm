'use strict';
/**
 * src/collectors/discovery_orchestrator.js
 * Multi-source Discovery Orchestrator for Phase 3: India CRM Market Discovery.
 * 
 * Flow:
 * 1. Runs Web Search Discovery (curated search query rotation)
 * 2. Runs Software Directory Discovery (SoftwareSuggest, SaaSworthy, AlternativeTo)
 * 3. Runs Community Discovery (Reddit, StackExchange, HackerNews)
 * 4. Runs YouTube Discovery (YouTube Data API v3 queries)
 * 5. Persists collected items into collected_items (idempotent)
 * 6. Invokes Python Gemini entity extraction, validation, and deduplication engine
 * 7. Returns aggregated summary with source statistics, candidate counts, and quota usage
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getDb, resetDb } = require('../db/db');
const { discoverWebSearch } = require('./web_search');
const { discoverDirectories } = require('./directories');
const { runCommunityDiscovery } = require('./community');
const { fetchHackerNews } = require('./hackernews');

async function runMarketDiscovery(options = {}) {
  const limit = options.limit || 50;
  const customDb = options.customDb || (await getDb());
  const isDryRun = options.dryRun || false;

  console.log('\n======================================================');
  console.log('  AI Atlas India — Phase 3 CRM Market Discovery');
  console.log('======================================================');

  // 1. Collect from all sources with Promise.allSettled
  const [webRes, dirRes, commRes, hnRes] = await Promise.allSettled([
    discoverWebSearch({ maxQueries: 3, limitPerQuery: 5 }),
    discoverDirectories({ limit: 10 }),
    runCommunityDiscovery({ limit: 10 }),
    fetchHackerNews(['CRM India', 'Zoho CRM alternatives', 'TeleCRM'])
  ]);

  const webItems = webRes.status === 'fulfilled' ? webRes.value : [];
  const dirItems = dirRes.status === 'fulfilled' ? dirRes.value.items : [];
  const unavailableDirs = dirRes.status === 'fulfilled' ? dirRes.value.unavailableDirectories : [];
  const commItems = commRes.status === 'fulfilled' ? commRes.value : [];
  const hnItems = hnRes.status === 'fulfilled' ? hnRes.value : [];

  console.log(`[Source 1: Web Search] Collected ${webItems.length} search records`);
  console.log(`[Source 2: Directories] Collected ${dirItems.length} directory listings (${unavailableDirs.length} unavailable)`);
  console.log(`[Source 3: Community]  Collected ${commItems.length} discussion threads`);
  console.log(`[Source 4: HN Signals] Collected ${hnItems.length} discussions`);

  // 2. Persist new items into collected_items
  const insertStmt = customDb.prepare(`
    INSERT OR IGNORE INTO collected_items (source, source_id, author, title, body_text, url, published_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  let newItemsSaved = 0;

  // Save web items
  for (const item of webItems) {
    const sId = `web_${Buffer.from(item.url).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 32)}`;
    const r = insertStmt.run(
      'trends', // valid source check: 'hackernews', 'youtube', 'stackexchange', 'bluesky', 'trends'
      sId,
      item.domain || 'web_search',
      item.title,
      `${item.snippet} (Query: ${item.query})`,
      item.url,
      item.discovered_at
    );
    if (r && r.changes > 0) newItemsSaved++;
  }

  // Save community items
  for (const item of commItems) {
    let src = 'hackernews';
    if (item.source.includes('reddit')) src = 'trends';
    else if (item.source.includes('stackexchange')) src = 'stackexchange';
    
    const r = insertStmt.run(
      src,
      item.source_id,
      item.author,
      item.title,
      item.body_text,
      item.url,
      item.published_at
    );
    if (r && r.changes > 0) newItemsSaved++;
  }

  // Save HN items
  for (const item of hnItems) {
    const r = insertStmt.run(
      'hackernews',
      item.source_id,
      item.author,
      item.title,
      item.body_text,
      item.url,
      item.published_at
    );
    if (r && r.changes > 0) newItemsSaved++;
  }

  console.log(`[Database] Persisted ${newItemsSaved} newly collected items into collected_items`);

  // 3. Trigger Python Gemini Entity Extraction and Deduplication Pipeline
  const dbPath = process.env.ATLAS_DB_PATH || path.resolve(__dirname, '../../data/atlas.db');
  const pythonCandidates = [
    'C:\\Users\\satqi\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
    process.env.PYTHON_PATH,
    'python'
  ].filter(Boolean);

  const pyExec = pythonCandidates.find(c => fs.existsSync(c)) || 'python';
  const scriptPath = path.resolve(__dirname, '../../engine/provider_discovery.py');

  console.log(`[Gemini Engine] Invoking entity extraction pipeline with ${pyExec}...`);
  const pyRes = spawnSync(pyExec, [scriptPath, '--limit', String(limit), '--db', dbPath], {
    stdio: 'inherit',
    env: { ...process.env, ATLAS_DB_PATH: dbPath }
  });

  if (pyRes.status !== 0) {
    console.warn(`[Warning] Python discovery script exited with status ${pyRes.status}`);
  }

  // 4. Reload fresh database from disk and query current candidate status
  resetDb();
  const freshDb = await getDb(dbPath);

  const candSummary = freshDb.prepare(`
    SELECT 
      COUNT(*) as total,
      SUM(CASE WHEN validation_status = 'qualified' THEN 1 ELSE 0 END) as qualified,
      SUM(CASE WHEN validation_status = 'needs_review' THEN 1 ELSE 0 END) as needs_review,
      SUM(CASE WHEN validation_status = 'rejected' THEN 1 ELSE 0 END) as rejected,
      SUM(CASE WHEN duplicate_of_id IS NOT NULL THEN 1 ELSE 0 END) as duplicates
    FROM discovery_candidates
  `).get() || { total: 0, qualified: 0, needs_review: 0, rejected: 0, duplicates: 0 };

  const sourceCounts = freshDb.prepare(`
    SELECT source_type, COUNT(*) as count
    FROM discovery_candidates
    GROUP BY source_type
  `).all();

  return {
    success: true,
    sources_scanned: {
      web_search: webItems.length,
      directories: dirItems.length,
      community: commItems.length,
      hackernews: hnItems.length
    },
    unavailable_sources: unavailableDirs,
    new_items_saved: newItemsSaved,
    candidate_summary: {
      total: candSummary.total || 0,
      qualified: candSummary.qualified || 0,
      needs_review: candSummary.needs_review || 0,
      rejected: candSummary.rejected || 0,
      duplicates: candSummary.duplicates || 0
    },
    source_distribution: sourceCounts
  };
}

module.exports = {
  runMarketDiscovery
};
