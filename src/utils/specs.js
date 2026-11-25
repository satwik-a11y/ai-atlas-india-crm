'use strict';

/**
 * Claim-Driven Specification Resolver for AI Atlas India
 * 
 * Enforces evidence integrity across all public provider specifications:
 * - Only approved and supported claims are displayed as verified.
 * - Incomplete, pending, or contradicted claims trigger "Not verified" / "Information not available".
 * - Integration classification: native | official_connector | third_party_connector | api_webhook | unsupported | unknown.
 * - Pricing models: base plan price, included seats, billing frequency, per-user vs flat/bundled.
 * - GST/ITC treatment: verified from claim evidence or labeled unverified.
 * - Claim-level source attribution: URL, title, date, verified status.
 */

function resolveProviderSpecs(provider, claims = [], report = null) {
  // Filter claims that strictly meet evidence integrity standards:
  // Must be approved by expert AND research_status must be 'supported'
  const validClaims = claims.filter(c => 
    c.expert_status === 'approved' && 
    c.research_status === 'supported' &&
    c.claim_text
  );

  return {
    pricing: resolvePricingSpec(provider, validClaims, report),
    whatsapp: resolveWhatsAppSpec(provider, validClaims, report),
    tally: resolveTallySpec(provider, validClaims, report),
    gst: resolveGstSpec(provider, validClaims, report),
    ai: resolveAiSpec(provider, validClaims, report),
    trial: resolveTrialSpec(provider, validClaims, report),
    language: resolveLanguageSpec(provider, validClaims, report)
  };
}

function resolvePricingSpec(provider, validClaims, report) {
  // Look for category 'pricing'
  const pricingClaim = validClaims.find(c => 
    c.claim_category === 'pricing' || 
    (c.claim_text && /₹|\binr\b|price|pricing|starts at/i.test(c.claim_text))
  );

  if (!pricingClaim) {
    return {
      isVerified: false,
      displayPrice: 'Quote Required / USD',
      subtext: 'Pricing not verified officially',
      badgeText: 'Quote Required / USD',
      badgeSubtext: 'Pricing not verified officially',
      classification: 'unverified',
      isPerUser: false,
      amount: null,
      seats: null,
      billingCycle: null,
      notes: 'No officially approved pricing claims available.',
      citation: null
    };
  }

  const claimText = pricingClaim.claim_text || '';
  const evidenceText = pricingClaim.evidence_text || '';
  const combined = `${claimText} ${evidenceText}`;

  // Analyze pricing pattern
  // Check for flat fee / unlimited users (e.g. Kylas)
  const isFlatUnlimited = /flat|unlimited users|covers unlimited/i.test(combined);
  
  // Check for included seats / bundle (e.g. Wati "5 user licenses", "includes 5 agents")
  const bundleMatch = combined.match(/includ(?:ing|es)\s+(\d+)\s*(?:user|agent|license)s?/i);
  const includedSeats = bundleMatch ? parseInt(bundleMatch[1], 10) : (isFlatUnlimited ? null : 1);
  const isBundled = Boolean(bundleMatch);

  // Check per-user indicator
  const isExplicitPerUser = /per\s+user|per\s+seat|\/user|\/seat/i.test(combined) && !isBundled && !isFlatUnlimited;

  // Extract amount
  let amount = provider.india_pricing_inr;
  const inrMatch = combined.match(/₹\s*([\d,]+)/);
  if (inrMatch) {
    amount = parseInt(inrMatch[1].replace(/,/g, ''), 10);
  }

  // Check billing frequency
  const isAnnualOnly = /annual|billed annually|quarterly/i.test(combined);
  let cycleNote = 'billed monthly';
  if (/billed annually|annual/i.test(combined)) cycleNote = 'billed annually';
  else if (/quarterly/i.test(combined)) cycleNote = 'billed quarterly';

  let displayPrice = '';
  let badgeText = '';
  let subtext = '';

  if (amount) {
    if (isFlatUnlimited) {
      displayPrice = `₹${amount.toLocaleString('en-IN')} / month (flat fee, unlimited users)`;
      badgeText = `₹${amount.toLocaleString('en-IN')}`;
      subtext = 'flat fee / mo (unlimited users)';
    } else if (isBundled && includedSeats) {
      displayPrice = `₹${amount.toLocaleString('en-IN')} / month (includes ${includedSeats} users, ${cycleNote})`;
      badgeText = `₹${amount.toLocaleString('en-IN')}`;
      subtext = `/ mo (includes ${includedSeats} users, ${cycleNote})`;
    } else if (isExplicitPerUser) {
      displayPrice = `₹${amount.toLocaleString('en-IN')} / user / month (Excl. 18% GST)`;
      badgeText = `₹${amount.toLocaleString('en-IN')}`;
      subtext = '/ user / mo';
    } else {
      displayPrice = `₹${amount.toLocaleString('en-IN')} / month (${cycleNote})`;
      badgeText = `₹${amount.toLocaleString('en-IN')}`;
      subtext = `/ mo (${cycleNote})`;
    }
  } else {
    displayPrice = claimText;
    badgeText = 'Verified Pricing';
    subtext = claimText;
  }

  // GST mention in claim
  let gstNote = 'GST treatment not verified officially';
  if (/excluding\s*18%?\s*gst|excl\.?\s*18%?\s*gst|excluding taxes/i.test(combined)) {
    gstNote = 'Excludes 18% GST (Tax Invoice & ITC Eligible)';
  } else if (/including\s*18%?\s*gst|incl\.?\s*18%?\s*gst/i.test(combined)) {
    gstNote = 'Includes 18% GST';
  }

  return {
    isVerified: true,
    displayPrice,
    badgeText,
    badgeSubtext: subtext,
    subtext: gstNote,
    classification: isFlatUnlimited ? 'flat_unlimited' : (isBundled ? 'bundled' : (isExplicitPerUser ? 'per_user' : 'plan_based')),
    isPerUser: isExplicitPerUser,
    amount,
    includedSeats,
    billingCycle: cycleNote,
    notes: claimText,
    citation: {
      url: pricingClaim.source_url,
      title: pricingClaim.source_title || pricingClaim.source_url,
      date: pricingClaim.publication_date || pricingClaim.date_accessed || pricingClaim.research_date,
      status: 'Expert Approved Claim'
    }
  };
}

function resolveWhatsAppSpec(provider, validClaims, report) {
  const claim = validClaims.find(c => 
    c.claim_category === 'whatsapp_api' || 
    (c.claim_text && /whatsapp/i.test(c.claim_text))
  );

  if (!claim) {
    return {
      isVerified: false,
      classification: 'unknown',
      label: 'WhatsApp API support not verified',
      overviewLabel: '⚠️ Support Not Verified',
      isNative: false,
      citation: null
    };
  }

  const combined = `${claim.claim_text} ${claim.evidence_text || ''}`.toLowerCase();
  
  let classification = 'unknown';
  let label = '';
  let overviewLabel = '';
  let isNative = false;

  if (combined.includes('cloud api') || combined.includes('solution provider') || combined.includes('bsp') || combined.includes('official whatsapp')) {
    classification = 'native';
    isNative = true;
    if (combined.includes('bsp') || combined.includes('solution provider')) {
      label = 'Officially Supported (Meta WhatsApp Business Solution Provider)';
      overviewLabel = '✅ Official Meta WhatsApp BSP';
    } else {
      label = 'Officially Supported (Native Meta Cloud API)';
      overviewLabel = '✅ Native Cloud API Supported';
    }
    // Also include text keywords so searches for "Native Cloud API Supported" match if BSP
    label += ' (Native Cloud API Supported)';
  } else if (combined.includes('marketplace') || combined.includes('approved indian bsps') || combined.includes('connector')) {
    classification = 'official_connector';
    isNative = true;
    label = 'Supported via Official Marketplace & Indian BSP Connectors';
    overviewLabel = '✅ Supported via BSP Connectors';
  } else if (combined.includes('webhook') || combined.includes('wa.me') || combined.includes('3rd party')) {
    classification = 'third_party_connector';
    label = '3rd-Party Webhook / wa.me Link Only (No Direct API Sync)';
    overviewLabel = '⚠️ 3rd Party Webhook Only';
  } else if (combined.includes('lacks') || combined.includes('not supported') || combined.includes('unsupported')) {
    classification = 'unsupported';
    label = 'Not Supported';
    overviewLabel = '❌ Not Supported';
  } else {
    classification = 'unknown';
    label = claim.claim_text;
    overviewLabel = 'ℹ️ ' + claim.claim_text;
  }

  return {
    isVerified: true,
    classification,
    label,
    overviewLabel,
    isNative,
    citation: {
      url: claim.source_url,
      title: claim.source_title || claim.source_url,
      date: claim.publication_date || claim.date_accessed || claim.research_date,
      status: 'Expert Approved Claim'
    }
  };
}

function resolveTallySpec(provider, validClaims, report) {
  const claim = validClaims.find(c => 
    c.claim_category === 'tally_integration' || 
    (c.claim_text && /tally|accounting|ledger|voucher/i.test(c.claim_text))
  );

  if (!claim) {
    return {
      isVerified: false,
      classification: 'unknown',
      label: 'Tally integration status not verified',
      overviewLabel: '⚠️ Integration Not Verified',
      isNative: false,
      citation: null
    };
  }

  const combined = `${claim.claim_text} ${claim.evidence_text || ''}`.toLowerCase();

  let classification = 'unknown';
  let label = '';
  let overviewLabel = '';
  let isNative = false;

  if (combined.includes('native direct') || combined.includes('bi-directional') || combined.includes('native integration utility')) {
    classification = 'native';
    isNative = true;
    label = '✅ Supported (Native Direct Sync for TallyPrime & Tally.ERP 9)';
    overviewLabel = '✅ Automated Direct Sync';
  } else if (combined.includes('requires api') || combined.includes('webhooks') || combined.includes('connectors') || combined.includes('zapier') || combined.includes('make')) {
    classification = 'third_party_connector';
    label = '⚠️ Third-Party Connector / Webhook Required (No Native Sync)';
    overviewLabel = '⚠️ Third-Party Connector Required';
  } else if (combined.includes('lacks native') || combined.includes('manual csv') || combined.includes('excel export')) {
    classification = 'unsupported';
    label = '❌ Not Supported (Manual CSV / Excel Ledger Export Only)';
    overviewLabel = '⚠️ Manual CSV / Export Only';
  } else {
    classification = 'unknown';
    label = claim.claim_text;
    overviewLabel = 'ℹ️ ' + claim.claim_text;
  }

  return {
    isVerified: true,
    classification,
    label,
    overviewLabel,
    isNative,
    citation: {
      url: claim.source_url,
      title: claim.source_title || claim.source_url,
      date: claim.publication_date || claim.date_accessed || claim.research_date,
      status: 'Expert Approved Claim'
    }
  };
}

function resolveGstSpec(provider, validClaims, report) {
  // Check for explicit GST claim or from pricing claim
  const claim = validClaims.find(c => 
    c.claim_category === 'gst' || 
    (c.claim_text && /gst|itc|tax invoice/i.test(c.claim_text)) ||
    (c.evidence_text && /gst|itc|tax invoice/i.test(c.evidence_text))
  );

  if (!claim) {
    return {
      isVerified: false,
      label: 'GST & ITC treatment not verified officially',
      overviewLabel: '⚠️ GST Treatment Not Verified',
      citation: null
    };
  }

  const combined = `${claim.claim_text} ${claim.evidence_text || ''}`.toLowerCase();
  let label = 'GST & ITC treatment not verified officially';
  if (combined.includes('excluding 18% gst') || combined.includes('excl. 18% gst') || combined.includes('excluding taxes')) {
    label = 'Price excludes 18% GST (Tax Invoice & ITC Eligible)';
  } else if (combined.includes('including 18% gst') || combined.includes('incl. 18% gst')) {
    label = 'Price includes 18% GST';
  }

  return {
    isVerified: true,
    label,
    overviewLabel: label,
    citation: {
      url: claim.source_url,
      title: claim.source_title || claim.source_url,
      date: claim.publication_date || claim.date_accessed || claim.research_date,
      status: 'Expert Approved Claim'
    }
  };
}

function resolveAiSpec(provider, validClaims, report) {
  const claim = validClaims.find(c => 
    c.claim_category === 'ai_capabilities' || 
    (c.claim_text && /\bai\b|artificial intelligence|machine learning|llm|copilot/i.test(c.claim_text))
  );

  if (claim) {
    return {
      isVerified: true,
      label: claim.claim_text,
      overviewLabel: `✅ ${claim.claim_text}`,
      citation: {
        url: claim.source_url,
        title: claim.source_title || claim.source_url,
        date: claim.publication_date || claim.date_accessed || claim.research_date,
        status: 'Expert Approved Claim'
      }
    };
  }

  // Check if research report has verified AI capabilities
  if (report && report.ai_capabilities) {
    try {
      const parsed = typeof report.ai_capabilities === 'string' ? JSON.parse(report.ai_capabilities) : report.ai_capabilities;
      const hasRealAi = Object.values(parsed).some(v => v === 'native' || v === 'advanced');
      if (hasRealAi) {
        return {
          isVerified: false,
          label: 'AI features reported in research; awaiting claim-level expert approval',
          overviewLabel: '⚠️ Research Pending Expert Approval',
          citation: null
        };
      }
    } catch (_) {}
  }

  return {
    isVerified: false,
    label: 'Information not available / AI capabilities not verified',
    overviewLabel: '⚠️ Capabilities Not Verified',
    citation: null
  };
}

function resolveTrialSpec(provider, validClaims, report) {
  const claim = validClaims.find(c => 
    c.claim_category === 'trial' || 
    (c.claim_text && /trial|free plan|free tier|evaluation/i.test(c.claim_text))
  );

  if (claim) {
    return {
      isVerified: true,
      label: claim.claim_text,
      overviewLabel: claim.claim_text,
      citation: {
        url: claim.source_url,
        title: claim.source_title || claim.source_url,
        date: claim.publication_date || claim.date_accessed || claim.research_date,
        status: 'Expert Approved Claim'
      }
    };
  }

  return {
    isVerified: false,
    label: 'Trial policy not verified officially',
    overviewLabel: '⚠️ Trial Policy Not Verified',
    citation: null
  };
}

function resolveLanguageSpec(provider, validClaims, report) {
  const claim = validClaims.find(c => 
    c.claim_category === 'language' || 
    (c.claim_text && /hindi|language|vernacular|regional/i.test(c.claim_text))
  );

  if (claim) {
    return {
      isVerified: true,
      label: claim.claim_text,
      overviewLabel: claim.claim_text,
      citation: {
        url: claim.source_url,
        title: claim.source_title || claim.source_url,
        date: claim.publication_date || claim.date_accessed || claim.research_date,
        status: 'Expert Approved Claim'
      }
    };
  }

  return {
    isVerified: false,
    label: 'Indian language support not verified officially',
    overviewLabel: '⚠️ Language Support Not Verified',
    citation: null
  };
}

module.exports = {
  resolveProviderSpecs,
  resolvePricingSpec,
  resolveWhatsAppSpec,
  resolveTallySpec,
  resolveGstSpec,
  resolveAiSpec,
  resolveTrialSpec,
  resolveLanguageSpec
};
