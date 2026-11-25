'use strict';

const fs = require('fs');
const path = require('path');
const nunjucks = require('nunjucks');
const { resolveProviderSpecs } = require('../src/utils/specs');

describe('Phase 5: Claim-Driven Public Provider Pages & Evidence Integrity', () => {
  const baseCtx = {
    site: { title: 'AI Atlas India' },
    india: { gstNote: 'GST Note' },
    owner: { name: 'Vyohm' },
    year: 2026
  };

  const env = nunjucks.configure(path.resolve(__dirname, '../src/templates'), { autoescape: true });

  test('1. Public page renders verified claim values rather than unverified provider booleans', () => {
    // Provider has tally_integration = 1 (boolean), but claim says connector required
    const provider = {
      id: 108,
      slug: 'wati',
      name: 'Wati',
      tally_integration: 1,
      india_pricing_inr: 2499,
      status: 'published'
    };

    const claims = [
      {
        claim_category: 'tally_integration',
        claim_text: 'Integration with Tally requires API/Webhooks or third-party connectors.',
        evidence_text: 'Connect Wati to external platforms using webhooks, REST API, or Make/Zapier connectors.',
        research_status: 'supported',
        expert_status: 'approved',
        source_url: 'https://www.wati.io/integrations'
      }
    ];

    const specs = resolveProviderSpecs(provider, claims, null);
    expect(specs.tally.classification).toBe('third_party_connector');
    expect(specs.tally.label).toContain('Third-Party Connector');
    expect(specs.tally.label).not.toContain('Automated Sync Connector');

    const rendered = env.render('provider.html', { ...baseCtx, provider, specs });
    expect(rendered).toContain('Third-Party Connector / Webhook Required (No Native Sync)');
    expect(rendered).not.toContain('Automated Ledger / Voucher Sync');
  });

  test('2. Unverified or unsupported specifications render "Not verified" or "Information not available"', () => {
    const provider = {
      id: 999,
      slug: 'mystery-crm',
      name: 'Mystery CRM',
      tally_integration: 1,
      whatsapp_api: 1,
      real_ai_features: 1,
      status: 'published'
    };

    // No approved claims
    const specs = resolveProviderSpecs(provider, [], null);
    expect(specs.tally.isVerified).toBe(false);
    expect(specs.whatsapp.isVerified).toBe(false);
    expect(specs.pricing.isVerified).toBe(false);
    expect(specs.ai.isVerified).toBe(false);

    expect(specs.tally.label).toBe('Tally integration status not verified');
    expect(specs.whatsapp.label).toBe('WhatsApp API support not verified');
    expect(specs.pricing.displayPrice).toBe('Quote Required / USD');
    expect(specs.pricing.subtext).toBe('Pricing not verified officially');
    expect(specs.ai.label).toContain('Information not available');

    const rendered = env.render('provider.html', { ...baseCtx, provider, specs });
    expect(rendered).toContain('Pricing not verified officially');
    expect(rendered).toContain('WhatsApp API support not verified');
    expect(rendered).toContain('Tally integration status not verified');
    expect(rendered).toContain('Information not available / AI capabilities not verified');
  });

  test('3. Wati pricing renders starting plan with 5 users included, not per-user', () => {
    const provider = {
      id: 108,
      slug: 'wati',
      name: 'Wati',
      india_pricing_inr: 2499,
      status: 'published'
    };

    const claims = [
      {
        claim_category: 'pricing',
        claim_text: 'Growth plan in India starts at ₹2,499 per month billed annually.',
        evidence_text: 'Growth Plan starting at ₹2,499/month billed annually including 5 user licenses.',
        research_status: 'supported',
        expert_status: 'approved',
        source_url: 'https://www.wati.io/pricing'
      }
    ];

    const specs = resolveProviderSpecs(provider, claims, null);
    expect(specs.pricing.isVerified).toBe(true);
    expect(specs.pricing.isPerUser).toBe(false);
    expect(specs.pricing.includedSeats).toBe(5);
    expect(specs.pricing.displayPrice).toBe('₹2,499 / month (includes 5 users, billed annually)');
    expect(specs.pricing.badgeSubtext).toBe('/ mo (includes 5 users, billed annually)');

    const rendered = env.render('provider.html', { ...baseCtx, provider, specs });
    expect(rendered).toContain('₹2,499');
    expect(rendered).toContain('includes 5 users, billed annually');
    expect(rendered).not.toContain('₹2499<span style="font-size: 0.85rem; font-weight: 500; color: var(--text-muted);"> / user / mo</span>');
  });

  test('4. Wati Tally integration renders as third-party connector/webhook, not native', () => {
    const provider = { id: 108, slug: 'wati', name: 'Wati', tally_integration: 1, status: 'published' };
    const claims = [
      {
        claim_category: 'tally_integration',
        claim_text: 'Integration with Tally requires API/Webhooks or third-party connectors.',
        evidence_text: 'Connect Wati to external platforms using webhooks, REST API, or Make/Zapier connectors.',
        research_status: 'supported',
        expert_status: 'approved',
        source_url: 'https://www.wati.io/integrations'
      }
    ];

    const specs = resolveProviderSpecs(provider, claims, null);
    expect(specs.tally.classification).toBe('third_party_connector');
    expect(specs.tally.isNative).toBe(false);

    const rendered = env.render('provider.html', { ...baseCtx, provider, specs });
    expect(rendered).toContain('⚠️ Third-Party Connector / Webhook Required (No Native Sync)');
    expect(rendered).not.toContain('✅ Automated Ledger / Voucher Sync');
    expect(rendered).not.toContain('✅ Supported (Automated Sync Connector)');
  });

  test('5. Native Tally integration (CoreCRM) renders native direct sync with evidence citation', () => {
    const provider = { id: 98, slug: 'corecrm', name: 'CoreCRM', tally_integration: 1, status: 'published' };
    const claims = [
      {
        claim_category: 'tally_integration',
        claim_text: 'CoreCRM includes native direct integration utility for TallyPrime and Tally.ERP 9',
        evidence_text: 'Bi-directional sync of sales vouchers, inventory items, and customer balances into Tally.',
        research_status: 'supported',
        expert_status: 'approved',
        source_url: 'https://corecrm.in/tally-integration.html',
        source_title: 'CoreCRM Tally Integration',
        date_accessed: '2026-11-24'
      }
    ];

    const specs = resolveProviderSpecs(provider, claims, null);
    expect(specs.tally.classification).toBe('native');
    expect(specs.tally.isNative).toBe(true);
    expect(specs.tally.label).toContain('Native Direct Sync');

    const rendered = env.render('provider.html', { ...baseCtx, provider, specs });
    expect(rendered).toContain('✅ Supported (Native Direct Sync for TallyPrime &amp; Tally.ERP 9)');
    expect(rendered).toContain('https://corecrm.in/tally-integration.html');
  });

  test('6. Flat fee unlimited pricing (Kylas) renders correctly without per-user label', () => {
    const provider = { id: 7, slug: 'kylas', name: 'Kylas', india_pricing_inr: 12999, status: 'published' };
    const claims = [
      {
        claim_category: 'pricing',
        claim_text: 'Kylas charges flat ₹12,999/month for unlimited users rather than per-seat pricing',
        evidence_text: 'Kylas Growth Engine flat fee covers unlimited users at ₹12,999/month.',
        research_status: 'supported',
        expert_status: 'approved',
        source_url: 'https://kylas.io/pricing'
      }
    ];

    const specs = resolveProviderSpecs(provider, claims, null);
    expect(specs.pricing.classification).toBe('flat_unlimited');
    expect(specs.pricing.isPerUser).toBe(false);
    expect(specs.pricing.displayPrice).toBe('₹12,999 / month (flat fee, unlimited users)');
    expect(specs.pricing.badgeSubtext).toBe('flat fee / mo (unlimited users)');

    const rendered = env.render('provider.html', { ...baseCtx, provider, specs });
    expect(rendered).toContain('₹12,999');
    expect(rendered).toContain('flat fee / mo (unlimited users)');
    expect(rendered).not.toContain('₹12999<span style="font-size: 0.85rem; font-weight: 500; color: var(--text-muted);"> / user / mo</span>');
  });

  test('7. Pending or unapproved claims are strictly excluded from verified public display', () => {
    const provider = { id: 103, slug: 'kapture-crm', name: 'Kapture CRM', india_pricing_inr: 1500, status: 'published' };
    const claims = [
      {
        claim_category: 'pricing',
        claim_text: 'Official pricing for kapture-crm in Indian Rupees (₹) is currently unverified',
        evidence_text: 'Pricing page does not specify verified INR pricing with 18% GST breakdown.',
        research_status: 'needs_manual_check', // NOT supported
        expert_status: 'approved',
        source_url: 'https://www.kapture.cx/pricing'
      },
      {
        claim_category: 'whatsapp_api',
        claim_text: 'Supports WhatsApp Cloud API natively',
        evidence_text: 'Native connector claimed.',
        research_status: 'supported',
        expert_status: 'pending', // NOT approved
        source_url: 'https://www.kapture.cx'
      }
    ];

    const specs = resolveProviderSpecs(provider, claims, null);
    expect(specs.pricing.isVerified).toBe(false);
    expect(specs.whatsapp.isVerified).toBe(false);

    const rendered = env.render('provider.html', { ...baseCtx, provider, specs });
    expect(rendered).toContain('Quote Required / USD');
    expect(rendered).toContain('Pricing not verified officially');
    expect(rendered).toContain('WhatsApp API support not verified');
  });

  test('8. Claim citations include specific URLs, titles, and dates', () => {
    const provider = { id: 6, slug: 'telecrm', name: 'TeleCRM', status: 'published' };
    const claims = [
      {
        claim_category: 'pricing',
        claim_text: 'TeleCRM starting base price is ₹849 per user/month excluding 18% GST',
        evidence_text: 'Quarterly plan starts at ₹849 per user per month excluding taxes.',
        research_status: 'supported',
        expert_status: 'approved',
        source_url: 'https://telecrm.in/pricing/',
        source_title: 'TeleCRM Official Pricing',
        publication_date: '2026-11-21'
      }
    ];

    const specs = resolveProviderSpecs(provider, claims, null);
    expect(specs.pricing.citation).not.toBeNull();
    expect(specs.pricing.citation.url).toBe('https://telecrm.in/pricing/');
    expect(specs.pricing.citation.title).toBe('TeleCRM Official Pricing');
    expect(specs.pricing.citation.date).toBe('2026-11-21');

    const rendered = env.render('provider.html', { ...baseCtx, provider, specs });
    expect(rendered).toContain('Source: <a href="https://telecrm.in/pricing/"');
    expect(rendered).toContain('TeleCRM Official Pricing');
    expect(rendered).toContain('Verified: 2026-11-21');
  });

  test('9. Blanket source attribution is removed so one pricing URL does not certify all specs', () => {
    const provider = {
      id: 108,
      slug: 'wati',
      name: 'Wati',
      source_url: 'https://www.wati.io/pricing',
      source_checked_at: '2026-11-25',
      status: 'published'
    };

    const rendered = env.render('provider.html', { ...baseCtx, provider, specs: null });
    // Blanket footer note "Verified against: https://www.wati.io/pricing" should NOT exist in provider-specs-card
    expect(rendered).not.toContain('Verified against: <a href="https://www.wati.io/pricing"');
  });

  test('10. Full build pipeline generates compliant HTML files without errors', async () => {
    const { build } = require('../src/build');
    // Calling build()
    await build();

    const watiHtml = fs.readFileSync(path.resolve(__dirname, '../dist/providers/wati.html'), 'utf8');
    expect(watiHtml).toContain('₹2,499');
    expect(watiHtml).toContain('includes 5 users, billed annually');
    expect(watiHtml).toContain('⚠️ Third-Party Connector / Webhook Required (No Native Sync)');
    expect(watiHtml).not.toContain('₹2499<span style="font-size: 0.85rem; font-weight: 500; color: var(--text-muted);"> / user / mo</span>');
    expect(watiHtml).not.toContain('✅ Automated Ledger / Voucher Sync');
  });
});
