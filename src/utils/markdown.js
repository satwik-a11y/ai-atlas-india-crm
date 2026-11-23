'use strict';

/**
 * src/utils/markdown.js
 * Robust CommonJS Markdown-to-HTML parser with zero external dependencies.
 * Renders headings (h1-h6), bold, italics, links, lists (ul/ol), blockquotes,
 * tables, code, and paragraphs with clean typography.
 */

function parseInline(text) {
  if (!text) return '';
  // Links: [text](url)
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer nofollow">$1</a>');
  // Bold: **text** or __text__
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  // Italic: *text* or _text_
  text = text.replace(/(^|[^*])\*([^*]+)\*([^*]|$)/g, '$1<em>$2</em>$3');
  text = text.replace(/(^|[^_])_([^_]+)_([^_]|$)/g, '$1<em>$2</em>$3');
  // Inline code: `code`
  text = text.replace(/`([^`]+)`/g, '<code>$1</code>');
  return text;
}

function renderMarkdown(md) {
  if (!md) return '';
  const lines = md.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out = [];

  let inList = false;
  let listType = null; // 'ul' or 'ol'
  let inBlockquote = false;
  let blockquoteLines = [];
  let inTable = false;
  let tableRows = [];

  function closeList() {
    if (inList) {
      out.push(listType === 'ol' ? '</ol>' : '</ul>');
      inList = false;
      listType = null;
    }
  }

  function closeBlockquote() {
    if (inBlockquote) {
      const innerHtml = renderMarkdown(blockquoteLines.join('\n'));
      out.push(`<blockquote>\n${innerHtml}\n</blockquote>`);
      inBlockquote = false;
      blockquoteLines = [];
    }
  }

  function closeTable() {
    if (inTable) {
      if (tableRows.length > 0) {
        let html = '<table>\n<thead>\n<tr>';
        const headers = tableRows[0];
        headers.forEach(h => {
          html += `<th>${parseInline(h.trim())}</th>`;
        });
        html += '</tr>\n</thead>\n<tbody>\n';
        for (let i = 1; i < tableRows.length; i++) {
          html += '<tr>';
          tableRows[i].forEach(cell => {
            html += `<td>${parseInline(cell.trim())}</td>`;
          });
          html += '</tr>\n';
        }
        html += '</tbody>\n</table>';
        out.push(html);
      }
      inTable = false;
      tableRows = [];
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    // Empty line closes block elements
    if (!trimmed) {
      closeList();
      closeBlockquote();
      closeTable();
      continue;
    }

    // Table rows: | cell | cell |
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      closeList();
      closeBlockquote();
      const isSep = /^\|[\s\-:|]+\|$/.test(trimmed);
      if (isSep) {
        continue;
      }
      const cells = trimmed.slice(1, -1).split('|');
      inTable = true;
      tableRows.push(cells);
      continue;
    } else {
      closeTable();
    }

    // Blockquote: > text
    if (trimmed.startsWith('>')) {
      closeList();
      closeTable();
      inBlockquote = true;
      const content = trimmed.replace(/^>\s?/, '');
      blockquoteLines.push(content);
      continue;
    } else {
      closeBlockquote();
    }

    // Headings: # h1, ## h2, ### h3, #### h4, ##### h5, ###### h6
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      closeList();
      const level = headingMatch[1].length;
      const text = parseInline(headingMatch[2].trim());
      out.push(`<h${level}>${text}</h${level}>`);
      continue;
    }

    // Bullet lists: - item, * item
    const bulletMatch = trimmed.match(/^[-*]\s+(.*)$/);
    if (bulletMatch) {
      if (!inList || listType !== 'ul') {
        closeList();
        inList = true;
        listType = 'ul';
        out.push('<ul>');
      }
      out.push(`<li>${parseInline(bulletMatch[1].trim())}</li>`);
      continue;
    }

    // Numbered lists: 1. item
    const numMatch = trimmed.match(/^(\d+)\.\s+(.*)$/);
    if (numMatch) {
      if (!inList || listType !== 'ol') {
        closeList();
        inList = true;
        listType = 'ol';
        out.push('<ol>');
      }
      out.push(`<li>${parseInline(numMatch[2].trim())}</li>`);
      continue;
    }

    // Regular paragraph
    closeList();
    out.push(`<p>${parseInline(trimmed)}</p>`);
  }

  closeList();
  closeBlockquote();
  closeTable();

  return out.join('\n');
}

module.exports = { renderMarkdown, parseInline };
