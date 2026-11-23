'use strict';

/**
 * src/collectors/hackernews.js
 * Collects discussions & comments via Algolia Hacker News Search API.
 * Free & public, no API key required.
 * Targets Indian CRM & sales automation topics.
 */

const DEFAULT_QUERIES = [
  'CRM India',
  'WhatsApp CRM',
  'Tally CRM',
  'MSME CRM',
  'AI CRM sales'
];

/**
 * Helper to strip basic HTML tags from Hacker News comments.
 */
function stripHtml(html) {
  if (!html) return '';
  return html
    .replace(/<p>/gi, '\n\n')
    .replace(/<\/p>/gi, '')
    .replace(/<a\s+(?:[^>]*?\s+)?href="([^"]*)"[^>]*>(.*?)<\/a>/gi, '$2 ($1)')
    .replace(/<[^>]*>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

/**
 * Fetches items from Hacker News Algolia Search API.
 * @param {string[]} queries - Array of search query strings
 * @param {object} options - Optional fetch options (e.g. limitPerQuery)
 * @returns {Promise<Array>} Normalized array of collected items
 */
async function fetchHackerNews(queries = DEFAULT_QUERIES, options = {}) {
  const limit = options.limitPerQuery || 10;
  const items = [];
  const seenIds = new Set();

  for (const query of queries) {
    try {
      const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&hitsPerPage=${limit}`;
      const res = await fetch(url);
      if (!res.ok) {
        console.warn(`[HackerNews Collector] HTTP ${res.status} for query "${query}"`);
        continue;
      }

      const data = await res.json();
      const hits = data.hits || [];

      for (const hit of hits) {
        if (!hit.objectID || seenIds.has(hit.objectID)) continue;
        seenIds.add(hit.objectID);

        const rawText = hit.comment_text || hit.story_text || hit.title || '';
        const cleanText = stripHtml(rawText);
        if (!cleanText) continue;

        items.push({
          source: 'hackernews',
          source_id: String(hit.objectID),
          author: hit.author || 'anonymous',
          title: hit.title || hit.story_title || '',
          body_text: cleanText,
          url: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
          published_at: hit.created_at || new Date().toISOString()
        });
      }
    } catch (err) {
      console.warn(`[HackerNews Collector] Failed for query "${query}":`, err.message);
    }
  }

  return items;
}

module.exports = { fetchHackerNews, stripHtml, DEFAULT_QUERIES };
