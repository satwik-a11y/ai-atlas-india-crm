'use strict';

/**
 * src/collectors/youtube.js
 * Collects comments from YouTube videos comparing or discussing CRMs in India
 * using YouTube Data API v3 commentThreads endpoint.
 *
 * Guardrail:
 * If YOUTUBE_API_KEY is not set in the environment, it gracefully skips without crashing.
 * Never logs or exposes the API key.
 */

// Curated list of Indian CRM review / comparison video IDs (or configurable via params)
const DEFAULT_VIDEO_IDS = [
  '8tOnkU_6J80', // Example CRM for Small Business in India
  'kP8UjC_L718'  // Example WhatsApp Business API CRM demo
];

/**
 * Fetches top comments for given video IDs using YouTube Data API v3.
 * @param {string[]} videoIds - List of YouTube video IDs
 * @param {string|null} apiKey - YouTube Data API key (defaults to process.env.YOUTUBE_API_KEY)
 * @returns {Promise<Array>} Normalized array of collected items
 */
async function fetchYouTubeComments(videoIds = DEFAULT_VIDEO_IDS, apiKey = process.env.YOUTUBE_API_KEY) {
  if (!apiKey) {
    console.log('[YouTube Collector] YOUTUBE_API_KEY not set in environment. Skipping YouTube comments collection.');
    return [];
  }

  const items = [];
  const seenIds = new Set();

  for (const videoId of videoIds) {
    try {
      const url = `https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&textFormat=plainText&maxResults=25&videoId=${encodeURIComponent(videoId)}&key=${apiKey}`;
      const res = await fetch(url);

      if (!res.ok) {
        console.warn(`[YouTube Collector] HTTP ${res.status} for video "${videoId}"`);
        continue;
      }

      const data = await res.json();
      const threads = data.items || [];

      for (const thread of threads) {
        const commentSnippet = thread?.snippet?.topLevelComment?.snippet;
        if (!commentSnippet) continue;

        const commentId = thread.id || thread?.snippet?.topLevelComment?.id;
        if (!commentId || seenIds.has(commentId)) continue;
        seenIds.add(commentId);

        const bodyText = (commentSnippet.textDisplay || commentSnippet.textOriginal || '').trim();
        if (!bodyText) continue;

        items.push({
          source: 'youtube',
          source_id: String(commentId),
          author: commentSnippet.authorDisplayName || 'anonymous',
          title: '',
          body_text: bodyText,
          url: `https://www.youtube.com/watch?v=${videoId}&lc=${commentId}`,
          published_at: commentSnippet.publishedAt || new Date().toISOString()
        });
      }
    } catch (err) {
      console.warn(`[YouTube Collector] Failed fetching comments for video "${videoId}":`, err.message);
    }
  }

  return items;
}

module.exports = { fetchYouTubeComments, DEFAULT_VIDEO_IDS };
