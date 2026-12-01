# AI Atlas India — Project Write-Up (#VyohmInternChallenge)

- **Live Platform:** [https://crm.aiatlasindia.com](https://crm.aiatlasindia.com)
- **GitHub Repository:** [https://github.com/satwik-a11y/ai-atlas-india-crm](https://github.com/satwik-a11y/ai-atlas-india-crm)
- **LinkedIn Demo:** [To be added after publishing]
- **Author:** Satwik Mishra

---

## Project Overview & Problem Statement

Indian Micro, Small, and Medium Enterprises (MSMEs) face a persistent information gap when evaluating CRM software. Global software directories emphasize USD enterprise pricing, generic feature checklists, and vendor marketing claims while overlooking the operational realities that govern adoption in India: base pricing in Indian Rupees (INR), whether 18% GST is included or billed separately, official Meta WhatsApp Business Cloud API support versus unofficial workarounds, TallyPrime or Tally ERP 9 accounting synchronization, Indian language support, and whether advertised "AI features" represent real capabilities or basic rule-based automation.

**AI Atlas India** addresses this gap as an evidence-backed CRM market intelligence and verification platform tailored to Indian MSMEs. Rather than publishing unverified AI summaries or vendor copy, the platform combines multi-source discovery and Gemini-assisted research with strict human-in-the-loop verification gates before generating static, audit-logged evaluations.

---

## Implemented Solution & Core Capabilities

### 1. Community Intelligence (YouTube & Hacker News)

To ground evaluations in real buyer questions rather than vendor brochures, the collection pipeline (`src/collectors/`) harvests discussions from **YouTube Data API v3** comments, **Algolia's Hacker News Search API**, and community/search collectors (`trends`, Reddit, Stack Exchange, and curated Indian CRM directory references). Harvested items are deduplicated by `source_id`, stored in SQLite (`collected_items`), and filtered for Indian MSME buying intent such as WhatsApp outreach, telecalling workflows, and Tally integration.

### 2. Gemini AI Research, Discovery & Content Generation

AI Atlas India uses **Google Gemini** (`google-genai` Python SDK and Gemini REST `generateContent` API) as a structured assistant across four workflows, backed by Pydantic schema validation and deterministic heuristic fallbacks when offline or unconfigured:

- **Market Discovery (`engine/provider_discovery.py`):** Extracts structured CRM candidate metadata, domains, and confidence scores into `discovery_candidates`.
- **Deep Provider Research (`engine/research.py`):** Generates 15-section intelligence reports (`provider_research_reports`) across eight categories and extracts atomic factual assertions into `provider_claims`.
- **Provider Q&A Synthesis (`engine/provider_qa.py`):** Matches real customer questions (`provider_questions`) to CRM providers and drafts non-technical answers grounded strictly in approved claims.
- **Social Post Drafting (`src/social/publisher.js`):** Automatically drafts Bluesky posts within the 300-character limit citing verified articles, INR pricing, expert attribution, and mandatory ownership disclosures.

### 3. CRM Provider Dashboard & Two-Provider Comparisons

The public homepage (`src/build.js` + Nunjucks templates compiled to `dist/`) renders a comparison dashboard of published CRMs alongside individual provider profile pages (`/providers/<slug>.html`) displaying verified pricing badges, official documentation citations, and expandable community Q&A sections. In addition, the **Comparison Engine** produces two-provider head-to-head evaluations (`/comparisons/<slug>.html`) tailored to concrete MSME business requirements and supported by cited provider claims. Vyohm-owned products (`Wotbot.ai`, `Shotbot.ai`) display explicit ownership disclosures and follow identical editorial rules.

### 4. Expert Verification, Claim-Level Approval & Admin Workflow

A foundational design rule in AI Atlas India is that **AI cannot self-approve or publish content**:

- **Admin Dashboard (`/admin`):** Provides eight operational workspaces—Market Discovery, Deep Research Dashboard, Publishing Queue, Provider Lifecycle (`discovered` → `researched` → `published` / `archived`), Provider Q&A, Comparisons, Social Media Queue, and a filterable read-only Audit Log.
- **Claim-Level Evidence Review (`/admin/research/evidence`):** Reviewers inspect official source URLs and excerpts to approve, reject, or request additional evidence per claim.
- **Publishing Eligibility Gate:** `checkPublishEligibility()` enforces six checks before publishing via `POST /admin/publish-provider`: (1) status is `researched`, (2) `research_stage` is `completed` with ≥1 documented claim, (3) 100% of claims are expert-approved (`approved_claims > 0`), (4) zero pending claims, (5) zero rejected claims, and (6) explicit admin authorization. Rejected Q&A answers are excluded from public builds, and source-authenticity checks prevent unverified mock links from rendering publicly.

### 5. Email-Based Expert Reviews & Bluesky Integration

To let external experts review drafts without admin credentials, `src/review/sender.js` (and Python counterparts) sends invitations via the **Resend API** containing a **48-hour, cryptographically random, single-use token** (`/review?token=...`) built using `FRONTEND_URL` / `RENDER_EXTERNAL_URL`. Reviewers inspect claims or Q&As, edit answers if needed, confirm written consent, and submit via `POST /review/action`.

Upon expert approval, drafts enter the **Admin Social Media Queue** (`social_publications` via `src/social/publisher.js`), where admins preview Bluesky cards, edit text within 300 characters, regenerate via Gemini, and manually publish via AT Protocol (`@atproto/api`). Separately, a **GitHub Actions workflow** (`.github/workflows/social-schedule.yml`) runs every four hours to execute `engine/social.py publish-queue` for queued legacy question posts (`social_queue`) and `fetch-mentions` to queue incoming mentions as `pending_approval` without auto-sending replies.

### 6. Technical Architecture & Security

The backend is a zero-framework **Node.js HTTP server** (`src/serve.js`, `src/review/server.js`) coordinating **Python 3** subprocesses under a write lock (`src/db/coordinator.js`). Persistence uses **SQLite** (`sql.js` WASM and `sqlite3`) across 20 tables with `seeds/seed.db` hydration and **Cloudflare R2** SigV4 snapshots (`src/db/r2.js`, `src/db/startup.js`), packaged via Docker (`Dockerfile`) for Render (`render.yaml`). Security controls include `crypto.scrypt` hashing, `HttpOnly` sessions with brute-force rate limiting, CSRF validation, `safeInternalRedirect()` CWE-601 protection, server-side token expiry/single-use checks, HTML escaping, and append-only `audit_log` tracking surfaced via a read-only Admin Audit Log view.

---

## Business Value for Indian MSMEs & Future Scope

By turning scattered vendor pricing pages and community threads into rupee-denominated, expert-verified benchmarks, AI Atlas India saves MSME founders research hours and prevents costly mismatches on WhatsApp API compliance and GST workflows.

**Future Scope (Planned Extensions — Not Yet Implemented):**

- Automated scheduled re-verification of vendor pricing pages to flag stale plans.
- Multi-reviewer role-based accounts backed by a persistent session store.
- Public user/vendor correction intake routed directly into the claims review queue.
