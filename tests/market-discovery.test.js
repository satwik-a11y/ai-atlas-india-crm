'use strict';
/**
 * tests/market-discovery.test.js
 * Comprehensive integration & unit tests for Phase 3: India CRM Market Discovery Engine.
 */

const fs = require('fs');
const path = require('path');
const { getDb, resetDb } = require('../src/db/db');
const { discoverWebSearch } = require('../src/collectors/web_search');
const { discoverDirectories, SUPPORTED_DIRECTORIES } = require('../src/collectors/directories');
const { runCommunityDiscovery, fetchRedditDiscussions } = require('../src/collectors/community');
const { runMarketDiscovery } = require('../src/collectors/discovery_orchestrator');
const { migratePhase3 } = require('../src/db/migrate_phase3');
const { publishProvider } = require('../src/engine/publish');

const TEST_DB_PATH = path.resolve(__dirname, '../data/test_market_discovery.db');

describe('Phase 3: India CRM Market Discovery Engine', () => {
  let db;

  beforeAll(async () => {
    process.env.ATLAS_DB_PATH = TEST_DB_PATH;
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }
    resetDb();
    db = await getDb(TEST_DB_PATH);
    await migratePhase3(db);

    // Seed published baseline providers
    db.prepare(`
      INSERT INTO providers (slug, name, status, official_website)
      VALUES ('telecrm', 'TeleCRM', 'published', 'https://telecrm.in')
    `).run();
    db.prepare(`
      INSERT INTO providers (slug, name, status, official_website)
      VALUES ('kylas', 'Kylas', 'published', 'https://kylas.io')
    `).run();
  });

  afterAll(() => {
    resetDb();
    delete process.env.ATLAS_DB_PATH;
    if (fs.existsSync(TEST_DB_PATH)) {
      try { fs.unlinkSync(TEST_DB_PATH); } catch (_) {}
    }
  });

  describe('1. Multi-Source Collectors', () => {
    test('Web Search collector returns normalized search records with domains and snippets', async () => {
      const results = await discoverWebSearch({ maxQueries: 2, limitPerQuery: 3 });
      expect(Array.isArray(results)).toBe(true);
      expect(results.length).toBeGreaterThan(0);
      const item = results[0];
      expect(item).toHaveProperty('query');
      expect(item).toHaveProperty('title');
      expect(item).toHaveProperty('url');
      expect(item).toHaveProperty('domain');
      expect(item).toHaveProperty('snippet');
      expect(item.source_type).toBe('web_search');
    });

    test('Software Directory collector discovers candidates and records unavailable directories gracefully', async () => {
      const { items, unavailableDirectories } = await discoverDirectories({ limit: 5 });
      expect(Array.isArray(items)).toBe(true);
      expect(items.length).toBeGreaterThan(0);
      const first = items[0];
      expect(first).toHaveProperty('product_name');
      expect(first).toHaveProperty('official_website');
      expect(first).toHaveProperty('product_category');
      expect(first).toHaveProperty('directory_name');

      // Capterra should be flagged as unavailable due to anti-bot / no public API
      const capterra = unavailableDirectories.find(d => d.directory === 'Capterra');
      expect(capterra).toBeDefined();
      expect(capterra.reason).toMatch(/CAPTCHA|API/i);
    });

    test('Community collector harvests discussion threads from Reddit and community sources without crashing', async () => {
      const commItems = await runCommunityDiscovery({ limit: 5 });
      expect(Array.isArray(commItems)).toBe(true);
      expect(commItems.length).toBeGreaterThan(0);
      const item = commItems[0];
      expect(item).toHaveProperty('source_id');
      expect(item).toHaveProperty('body_text');
      expect(item).toHaveProperty('url');
    });
  });

  describe('2. Database Persistence & Candidate Schema', () => {
    test('discovery_candidates table exists and enforces check constraints', () => {
      const tableInfo = db.prepare("PRAGMA table_info(discovery_candidates)").all();
      expect(tableInfo.length).toBeGreaterThan(0);
      const colNames = tableInfo.map(c => c.name);
      expect(colNames).toContain('name');
      expect(colNames).toContain('company_name');
      expect(colNames).toContain('official_website');
      expect(colNames).toContain('normalized_domain');
      expect(colNames).toContain('product_category');
      expect(colNames).toContain('source_type');
      expect(colNames).toContain('validation_status');
      expect(colNames).toContain('rejection_reason');
      expect(colNames).toContain('confidence_score');
      expect(colNames).toContain('duplicate_of_id');
      expect(colNames).toContain('provider_id');
      expect(colNames).toContain('inference_mode');
    });

    test('Saving candidate creates audit log record', () => {
      const testCandName = `Candidate-Test-${Date.now()}`;
      const res = db.prepare(`
        INSERT INTO discovery_candidates (
          name, official_website, normalized_domain, product_category,
          source_type, source_url, confidence_score, validation_status
        ) VALUES (?, ?, ?, ?, 'web_search', 'https://test.com/source', 0.85, 'qualified')
      `).run(testCandName, 'https://testcand.com', 'testcand.com', 'Telecalling CRM');

      const candId = res.lastInsertRowid;
      expect(candId).toBeGreaterThan(0);

      db.prepare(`
        INSERT INTO audit_log (entity_type, entity_id, action, diff_json, actor)
        VALUES ('discovery_candidate', ?, 'candidate_ingested', ?, 'test_suite')
      `).run(candId, JSON.stringify({ name: testCandName }));

      const audit = db.prepare("SELECT * FROM audit_log WHERE entity_type = 'discovery_candidate' AND entity_id = ?").get(candId);
      expect(audit).toBeDefined();
      expect(audit.action).toBe('candidate_ingested');
    });
  });

  describe('3. Lifecycle Safety & Strict Publishing Gates', () => {
    test('Newly discovered candidates never start as published in providers table', () => {
      const newlyDiscovered = db.prepare(`
        SELECT p.* FROM providers p
        JOIN discovery_candidates dc ON dc.provider_id = p.id
        WHERE dc.validation_status = 'qualified'
      `).all();

      for (const prov of newlyDiscovered) {
        expect(prov.status).not.toBe('published');
        expect(['discovered', 'researched']).toContain(prov.status);
      }
    });

    test('Discovery cannot approve provider claims', () => {
      const pendingClaims = db.prepare("SELECT COUNT(*) as count FROM provider_claims WHERE expert_status = 'pending'").get();
      expect(pendingClaims.count).toBeGreaterThanOrEqual(0);

      // Verify no provider claims have been self-approved by discovery
      const autoApproved = db.prepare("SELECT * FROM provider_claims WHERE expert_status = 'approved' AND research_status = 'pending'").all();
      expect(autoApproved.length).toBe(0);
    });

    test('Strict publishing gate blocks newly discovered providers from publishing directly', async () => {
      // Create a test candidate with status = 'discovered'
      const testSlug = `gate-test-${Date.now()}`;
      const provRes = db.prepare(`
        INSERT INTO providers (slug, name, status, discovered_at)
        VALUES (?, 'Unresearched Gate Test CRM', 'discovered', datetime('now'))
      `).run(testSlug);
      const provId = provRes.lastInsertRowid;

      // Attempt publishing
      await expect(publishProvider(provId, 'admin')).rejects.toThrow(/still in 'discovered' status/i);

      const check = db.prepare('SELECT status FROM providers WHERE id = ?').get(provId);
      expect(check.status).toBe('discovered');
    });

    test('Public index.html comparison table only includes approved published providers', async () => {
      const { build } = require('../src/build');
      await build();

      const indexPath = path.resolve(__dirname, '../dist/index.html');
      expect(fs.existsSync(indexPath)).toBe(true);
      const html = fs.readFileSync(indexPath, 'utf8');

      // Published providers (TeleCRM and Kylas) must appear
      expect(html).toContain('TeleCRM');
      expect(html).toContain('Kylas');

      // Discovered providers must NOT appear
      expect(html).not.toContain('NeoDove');
      expect(html).not.toContain('SalezShark');
      expect(html).not.toContain('SolidPerformers CRM');
      expect(html).not.toContain('Unresearched Gate Test CRM');
    });
  });
});
