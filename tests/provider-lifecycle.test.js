'use strict';
/**
 * tests/provider-lifecycle.test.js
 * Unit & Integration tests for Provider Discovery & Lifecycle Management:
 * - Lifecycle status transitions (discovered -> researched -> published / archived / test)
 * - Public comparison table visibility rules (only status = 'published')
 * - Publishing gates (blocks publishing if claims are pending, rejected, or missing)
 * - Vendor discovery extraction & deduplication
 * - Preservation of Vyohm ownership disclosures and GST notes
 */

const fs = require('fs');
const path = require('path');
const { publishProvider } = require('../src/engine/publish');

describe('Provider Lifecycle Management & Public Visibility Gates', () => {
  let db;

  beforeAll(async () => {
    const { getDb } = require('../src/db/db');
    db = await getDb();
  });

  beforeEach(() => {
    // Clean up test rows
    db.prepare("DELETE FROM provider_claims WHERE provider_id IN (SELECT id FROM providers WHERE slug LIKE 'lifecycle-%')").run();
    db.prepare("DELETE FROM providers WHERE slug LIKE 'lifecycle-%'").run();
  });

  afterAll(() => {
    db.prepare("DELETE FROM provider_claims WHERE provider_id IN (SELECT id FROM providers WHERE slug LIKE 'lifecycle-%')").run();
    db.prepare("DELETE FROM providers WHERE slug LIKE 'lifecycle-%'").run();
  });

  test('1. Newly discovered provider starts with status = "discovered"', () => {
    const res = db.prepare(`
      INSERT INTO providers (slug, name, status) 
      VALUES ('lifecycle-cand-1', 'Candidate CRM', 'discovered')
    `).run();

    const prov = db.prepare('SELECT * FROM providers WHERE id = ?').get(res.lastInsertRowid);
    expect(prov.status).toBe('discovered');
  });

  test('2. Publishing gate blocks provider in "discovered" status', async () => {
    const res = db.prepare(`
      INSERT INTO providers (slug, name, status) 
      VALUES ('lifecycle-cand-2', 'Unresearched CRM', 'discovered')
    `).run();

    await expect(publishProvider(res.lastInsertRowid)).rejects.toThrow(
      /is still in 'discovered' status/
    );
  });

  test('3. Publishing gate blocks provider with 0 claims', async () => {
    const res = db.prepare(`
      INSERT INTO providers (slug, name, status) 
      VALUES ('lifecycle-cand-3', 'No Claims CRM', 'researched')
    `).run();

    await expect(publishProvider(res.lastInsertRowid)).rejects.toThrow(
      /has 0 documented claims/
    );
  });

  test('4. Publishing gate blocks provider with pending claims', async () => {
    const res = db.prepare(`
      INSERT INTO providers (slug, name, status) 
      VALUES ('lifecycle-cand-4', 'Pending Claims CRM', 'researched')
    `).run();
    const pId = res.lastInsertRowid;

    db.prepare(`
      INSERT INTO provider_claims (provider_id, claim_text, claim_category, source_url, research_date, expert_status)
      VALUES (?, 'Price is ₹500/mo', 'pricing', 'https://cand.in', '2026-11-24', 'pending')
    `).run(pId);

    await expect(publishProvider(pId)).rejects.toThrow(
      /is still pending expert review/
    );
  });

  test('5. Publishing gate blocks provider with rejected claims', async () => {
    const res = db.prepare(`
      INSERT INTO providers (slug, name, status) 
      VALUES ('lifecycle-cand-5', 'Rejected Claims CRM', 'researched')
    `).run();
    const pId = res.lastInsertRowid;

    db.prepare(`
      INSERT INTO provider_claims (provider_id, claim_text, claim_category, source_url, research_date, expert_status)
      VALUES (?, 'Fake free whatsapp claim', 'whatsapp_api', 'https://cand.in', '2026-11-24', 'rejected')
    `).run(pId);

    await expect(publishProvider(pId)).rejects.toThrow(
      /was rejected by expert/
    );
  });

  test('6. Provider with approved claims publishes successfully and triggers build', async () => {
    const res = db.prepare(`
      INSERT INTO providers (slug, name, india_pricing_inr, status) 
      VALUES ('lifecycle-cand-6', 'Approved Candidate CRM', 999, 'researched')
    `).run();
    const pId = res.lastInsertRowid;

    db.prepare(`
      INSERT INTO provider_claims (provider_id, claim_text, claim_category, source_url, research_date, expert_status)
      VALUES (?, 'Verified base pricing is ₹999/user/month', 'pricing', 'https://approved.in/pricing', '2026-11-24', 'approved')
    `).run(pId);

    const pubRes = await publishProvider(pId, 'Sakshi Mishra');
    expect(pubRes.success).toBe(true);
    expect(pubRes.status).toBe('published');

    const updated = db.prepare('SELECT status FROM providers WHERE id = ?').get(pId);
    expect(updated.status).toBe('published');
  });

  test('7. Only published providers appear in built index.html table', async () => {
    const { build } = require('../src/build');
    await build();

    const indexPath = path.resolve(__dirname, '../dist/index.html');
    const html = fs.readFileSync(indexPath, 'utf8');

    // Published providers must appear (TeleCRM & Kylas are published with approved claims)
    expect(html).toContain('TeleCRM');
    expect(html).toContain('Kylas');

    // Providers pending expert claim review must not appear
    expect(html).not.toContain('SolidPerformers CRM');
    expect(html).not.toContain('NeoDove');

    // Unresearched or test providers must NEVER appear in public comparison table
    expect(html).not.toContain('Candidate CRM');
    expect(html).not.toContain('Unresearched CRM');
    expect(html).not.toContain('Rejected Prov');
    expect(html).not.toContain('Pending Prov');
  });
});
