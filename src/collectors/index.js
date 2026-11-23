'use strict';

/**
 * src/collectors/index.js
 * Collector Orchestrator for Level 2.
 * Concurrently runs active collectors (Hacker News and YouTube comments),
 * normalizes data, deduplicates by source_id, and safely persists into collected_items.
 * Also provides privacy purge function.
 */

const { fetchHackerNews } = require('./hackernews');
const { fetchYouTubeComments } = require('./youtube');
const { getDb } = require('../db/db');

/**
 * Runs all configured collectors, deduplicates, and saves candidate questions/items.
 * @returns {Promise<object>} Summary statistics of the collection run
 */
async function runAllCollectors() {
  console.log('--- Starting Level 2 Data Collection ---');

  const [hnResults, ytResults] = await Promise.allSettled([
    fetchHackerNews(),
    fetchYouTubeComments()
  ]);

  const hnItems = hnResults.status === 'fulfilled' ? hnResults.value : [];
  const ytItems = ytResults.status === 'fulfilled' ? ytResults.value : [];

  if (hnResults.status === 'rejected') {
    console.error('[HackerNews Collector Error]', hnResults.reason?.message);
  }
  if (ytResults.status === 'rejected') {
    console.error('[YouTube Collector Error]', ytResults.reason?.message);
  }

  const combined = [...hnItems, ...ytItems];

  const db = await getDb();

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO collected_items (source, source_id, author, title, body_text, url, published_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  let insertedCount = 0;

  const runBatch = db.transaction((items) => {
    for (const item of items) {
      const res = insertStmt.run(
        item.source,
        item.source_id,
        item.author,
        item.title,
        item.body_text,
        item.url,
        item.published_at
      );
      if (res && res.changes > 0) {
        insertedCount++;
      }
    }
  });

  runBatch(combined);

  const summary = {
    total_fetched: combined.length,
    hackernews_count: hnItems.length,
    youtube_count: ytItems.length,
    new_inserted: insertedCount
  };

  console.log('--- Data Collection Complete ---');
  console.log(`Total items fetched : ${summary.total_fetched}`);
  console.log(`  - Hacker News    : ${summary.hackernews_count}`);
  console.log(`  - YouTube        : ${summary.youtube_count}`);
  console.log(`New items saved   : ${summary.new_inserted}`);

  return summary;
}

/**
 * Purges collected items for a given author or source identifier (for privacy/Level 5 compliance).
 * @param {string} identifier - Author handle/name or source
 * @returns {Promise<{ purgedCount: number }>}
 */
async function purgeData(identifier) {
  if (!identifier) {
    throw new Error('An author handle or source name is required to purge data.');
  }

  const db = await getDb();

  const checkStmt = db.prepare(`
    SELECT COUNT(*) as count FROM collected_items WHERE author = ? OR source = ?
  `);
  const before = checkStmt.get(identifier, identifier);
  const count = before?.count || 0;

  if (count > 0) {
    db.prepare(`
      DELETE FROM collected_items WHERE author = ? OR source = ?
    `).run(identifier, identifier);

    db.prepare(`
      INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
      VALUES ('collected_items', 0, 'purge', ?, 'cli')
    `).run(JSON.stringify({ target: identifier, purged_rows: count }));
  }

  console.log(`Purged ${count} records matching "${identifier}".`);
  return { purgedCount: count };
}

module.exports = {
  runAllCollectors,
  purgeData
};
