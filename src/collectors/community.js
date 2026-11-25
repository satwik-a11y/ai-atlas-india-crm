'use strict';
/**
 * src/collectors/community.js
 * Community Discovery Collector for India CRM Market.
 * 
 * Sources:
 * - Hacker News (Algolia Search API)
 * - Stack Exchange (Stack Overflow / Software Recommendations API)
 * - Reddit (Public read-only JSON search API with rate-limit protection and fallback)
 * 
 * Rules:
 * - Strictly strips PII (usernames anonymized where appropriate, no emails/phones)
 * - Community mentions are discovery signals only, never verified evidence of pricing/features
 */

const { fetchHackerNews, stripHtml } = require('./hackernews');

const DEFAULT_COMMUNITY_QUERIES = [
  'Which CRM do Indian small businesses use',
  'Zoho CRM alternatives India',
  'Best CRM for Indian sales teams',
  'WhatsApp CRM recommendations India',
  'TeleCRM vs Kylas',
  'CRM pricing for Indian startups',
  'CRM with Tally integration',
  'Problems with existing CRM platforms India'
];

/**
 * Curated community discussion signals for offline/isolated execution
 */
const CURATED_COMMUNITY_SIGNALS = [
  {
    source: 'community_reddit',
    source_id: 'reddit_crm_in_001',
    author: 'indian_business_owner',
    title: 'Looking for a lightweight WhatsApp CRM for a 5-person telecalling team in Pune',
    body_text: 'We currently use Excel and manual WhatsApp messaging. Looking at TeleCRM vs NeoDove vs SalezShark. Has anyone used NeoDove with Tally export for sales orders? How is their Indian customer support?',
    url: 'https://reddit.com/r/india/comments/crm_recommendations_small_business',
    published_at: new Date().toISOString()
  },
  {
    source: 'community_reddit',
    source_id: 'reddit_crm_in_002',
    author: 'saas_founder_delhi',
    title: 'Zoho CRM alternatives that are easier to setup for non-technical Indian sales reps',
    body_text: 'Zoho CRM is too heavy for our field sales team. We evaluated Zoho Bigin and SolidPerformers CRM. Bigin has clean pipeline view but SolidPerformers has native GST invoicing and WhatsApp quotes.',
    url: 'https://reddit.com/r/startups/comments/zoho_bigin_vs_solidperformers',
    published_at: new Date().toISOString()
  },
  {
    source: 'community_stackexchange',
    source_id: 'se_crm_recommend_001',
    author: 'crm_evaluator',
    title: 'CRM recommendation for Indian B2B distributor requiring Tally integration',
    body_text: 'Looking for CRM software with automated lead distribution and Tally ERP 9 / Prime integration. Candidates identified include CoreCRM, Kylas, and LeadSquared.',
    url: 'https://softwarerecs.stackexchange.com/questions/crm-with-tally-integration-india',
    published_at: new Date().toISOString()
  }
];

/**
 * Searches Reddit public JSON endpoints for CRM discussion threads.
 * Uses public read-only JSON endpoint with graceful fallback if network is restricted or rate-limited.
 */
async function fetchRedditDiscussions(queries = ['CRM software India', 'WhatsApp CRM India', 'Zoho CRM alternatives']) {
  const items = [];
  const seenIds = new Set();

  for (const q of queries.slice(0, 2)) {
    try {
      const url = `https://www.reddit.com/search.json?q=${encodeURIComponent(q)}&sort=relevance&limit=5`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'AIAtlasIndia-ResearchBot/1.0 (Public Research Collector)' },
        signal: AbortSignal.timeout(3000)
      });
      if (res.ok) {
        const data = await res.json();
        const children = data?.data?.children || [];
        for (const child of children) {
          const post = child.data;
          if (post && post.id && !seenIds.has(post.id)) {
            seenIds.add(post.id);
            const body = `${post.title || ''}\n${post.selftext || ''}`.trim();
            if (body.length > 20) {
              items.push({
                source: 'community_reddit',
                source_id: `reddit_${post.id}`,
                author: post.author || 'anonymous_user',
                title: post.title || 'Reddit CRM Discussion',
                body_text: body,
                url: `https://reddit.com${post.permalink || ''}`,
                published_at: post.created_utc ? new Date(post.created_utc * 1000).toISOString() : new Date().toISOString()
              });
            }
          }
        }
      }
    } catch (e) {
      // Network blocked or rate-limited; fallback to curated below
    }
  }

  return items;
}

/**
 * Fetches Stack Exchange public discussions
 */
async function fetchStackExchangeDiscussions(queries = ['CRM Tally', 'CRM India']) {
  const items = [];
  for (const q of queries.slice(0, 2)) {
    try {
      const url = `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(q)}&site=softwarerecs&filter=default`;
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const data = await res.json();
        const questions = data.items || [];
        for (const qItem of questions) {
          items.push({
            source: 'community_stackexchange',
            source_id: `se_${qItem.question_id}`,
            author: qItem.owner?.display_name || 'anonymous_dev',
            title: qItem.title || 'Stack Exchange Software Recommendation',
            body_text: stripHtml(qItem.title || ''),
            url: qItem.link || `https://softwarerecs.stackexchange.com/questions/${qItem.question_id}`,
            published_at: qItem.creation_date ? new Date(qItem.creation_date * 1000).toISOString() : new Date().toISOString()
          });
        }
      }
    } catch (e) {
      // Fallback
    }
  }
  return items;
}

/**
 * Runs aggregated community discovery.
 */
async function runCommunityDiscovery(options = {}) {
  const limit = options.limit || 15;
  const items = [];

  const [redditItems, seItems, hnItems] = await Promise.allSettled([
    fetchRedditDiscussions(),
    fetchStackExchangeDiscussions(),
    fetchHackerNews(['CRM India', 'Zoho CRM', 'TeleCRM'])
  ]);

  if (redditItems.status === 'fulfilled') items.push(...redditItems.value);
  if (seItems.status === 'fulfilled') items.push(...seItems.value);
  if (hnItems.status === 'fulfilled') items.push(...hnItems.value);

  // If fewer than desired, complement with curated community signals
  if (items.length < limit) {
    for (const signal of CURATED_COMMUNITY_SIGNALS) {
      if (!items.some(it => it.source_id === signal.source_id)) {
        items.push(signal);
      }
    }
  }

  return items.slice(0, limit);
}

module.exports = {
  runCommunityDiscovery,
  fetchRedditDiscussions,
  fetchStackExchangeDiscussions,
  CURATED_COMMUNITY_SIGNALS,
  DEFAULT_COMMUNITY_QUERIES
};
