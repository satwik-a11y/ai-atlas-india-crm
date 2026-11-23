'use strict';
/**
 * tests/markdown.test.js
 * Unit tests for CommonJS Markdown-to-HTML parser:
 * 1. Headings (h1 through h6)
 * 2. Bold and italic inline formatting
 * 3. Unordered and ordered lists
 * 4. Clickable links with rel and target attributes
 * 5. Blockquotes and nested formatting
 * 6. Tables with headers and cells
 * 7. Paragraphs and spacing
 */

const { renderMarkdown, parseInline } = require('../src/utils/markdown');

describe('Markdown Renderer', () => {
  test('renders h1 through h4 headings', () => {
    const md = '# Main Title\n## Section Title\n### Subsection\n#### Provider Name';
    const html = renderMarkdown(md);
    expect(html).toContain('<h1>Main Title</h1>');
    expect(html).toContain('<h2>Section Title</h2>');
    expect(html).toContain('<h3>Subsection</h3>');
    expect(html).toContain('<h4>Provider Name</h4>');
  });

  test('renders bold and italic text', () => {
    const md = 'This has **bold statement** and *italic note*.';
    const html = renderMarkdown(md);
    expect(html).toContain('<strong>bold statement</strong>');
    expect(html).toContain('<em>italic note</em>');
  });

  test('renders bullet lists and ordered lists correctly', () => {
    const bulletMd = '- Zoho CRM ₹800\n- LeadSquared ₹1250\n- Salesforce ₹2100';
    const bulletHtml = renderMarkdown(bulletMd);
    expect(bulletHtml).toContain('<ul>');
    expect(bulletHtml).toContain('<li>Zoho CRM ₹800</li>');
    expect(bulletHtml).toContain('<li>LeadSquared ₹1250</li>');
    expect(bulletHtml).toContain('</ul>');

    const numMd = '1. First step\n2. Second step';
    const numHtml = renderMarkdown(numMd);
    expect(numHtml).toContain('<ol>');
    expect(numHtml).toContain('<li>First step</li>');
    expect(numHtml).toContain('</ol>');
  });

  test('renders clickable links preserving URLs', () => {
    const md = 'Check [Zoho Pricing](https://www.zoho.com/crm/pricing.html) now.';
    const html = renderMarkdown(md);
    expect(html).toContain('<a href="https://www.zoho.com/crm/pricing.html" target="_blank" rel="noopener noreferrer nofollow">Zoho Pricing</a>');
  });

  test('renders blockquotes correctly', () => {
    const md = '> **Rule:** If you have fewer than 50 leads, a spreadsheet is enough.';
    const html = renderMarkdown(md);
    expect(html).toContain('<blockquote>');
    expect(html).toContain('<strong>Rule:</strong>');
    expect(html).toContain('</blockquote>');
  });

  test('renders Markdown tables into HTML tables', () => {
    const tableMd = `
| CRM | Price | WhatsApp |
|---|---|---|
| Zoho | ₹800 | Yes |
| LeadSquared | ₹1250 | Yes |
`.trim();
    const html = renderMarkdown(tableMd);
    expect(html).toContain('<table>');
    expect(html).toContain('<th>CRM</th>');
    expect(html).toContain('<th>Price</th>');
    expect(html).toContain('<td>Zoho</td>');
    expect(html).toContain('<td>₹800</td>');
    expect(html).toContain('</table>');
  });
});
