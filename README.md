# AI Atlas India — CRM Market Intelligence Platform

**An evidence-backed CRM research, evaluation, and verification engine built for Indian MSMEs.**  
Built by **Satwik Mishra** as part of the **#VyohmInternChallenge**.

[![Live Website](https://img.shields.io/badge/Live%20Demo-crm.aiatlasindia.com-2563eb?style=for-the-badge)](https://crm.aiatlasindia.com)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white)](https://www.python.org/)
[![SQLite](https://img.shields.io/badge/SQLite-sql.js%20%2B%20R2%20Snapshots-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://sqlite.org/)
[![Google Gemini](https://img.shields.io/badge/AI-Google%20Gemini-4285F4?style=flat-square&logo=google&logoColor=white)](https://ai.google.dev/)
[![Docker](https://img.shields.io/badge/Docker-Render%20Ready-2496ED?style=flat-square&logo=docker&logoColor=white)](https://www.docker.com/)
[![Tests](https://img.shields.io/badge/Tests-Jest%20%2B%20unittest-16a34a?style=flat-square)](#running-tests)

---

## Overview

Evaluating CRM software as an Indian MSME is fragmented and noisy. Most global software directories highlight USD enterprise pricing, generic feature checklists, and vendor-submitted marketing copy while overlooking critical Indian operational realities:

- **Rupee Pricing & GST Transparency:** Whether base plans are quoted in INR and whether 18% GST is included or billed extra.
- **Official WhatsApp Business API vs. Unofficial Workarounds:** Distinguishing native Meta Cloud API support from browser-extension hacks.
- **Tally / GST Accounting Workflows:** Clarifying native TallyPrime / Tally ERP 9 integration versus manual CSV exports or third-party connectors.
- **Real AI vs. Rebranded Automation:** Separating verified AI capabilities (lead scoring, voice/call transcription, summarization) from basic rule-based drip triggers.

**AI Atlas India** addresses this gap by combining **automated multi-source discovery**, **Gemini-assisted claim extraction and customer Q&A synthesis**, **community signal harvesting**, and a **strict human-in-the-loop verification pipeline** before any vendor, claim, or comparison is published to the static public site.

---

## Key Features

### Public Evaluation Platform (`dist/`)
- **CRM Provider Comparison Dashboard:** Interactive matrix comparing published CRMs on Monthly Price (₹), 18% GST inclusion, official WhatsApp API, Tally/GST compatibility, Indian language support, verified vs. claimed AI status, and source-check dates (`src/templates/index.html`).
- **Provider Profile Pages:** Dedicated pages (`/providers/<slug>.html`) displaying resolved product specifications, pricing badges, official links, and ownership disclosures.
- **Two-Provider Head-to-Head Comparisons:** Evidence-backed comparison articles (`/comparisons/<slug>.html`) tailored to concrete MSME business requirements with claim-by-claim citations.
- **Community Questions & Grounded Answers:** Expandable Q&A sections on provider pages backed by `provider_questions` and `provider_answers`, with strict `VERIFIED` source-authenticity attribution and automatic exclusion of `REJECTED` answers.
- **Transparent Corporate Disclosures:** Products owned by Vyohm (`Wotbot.ai`, `Shotbot.ai`) carry explicit disclosure banners and follow the exact same verification rules as every third-party provider.

### Admin Editorial & Intelligence Console (`/admin`)
- **Market Discovery Dashboard (`#market-discovery`):** Aggregates candidates from web search queries, software directories, Hacker News, YouTube, Reddit, and Stack Exchange into `discovery_candidates`. Includes read-only candidate dossiers (`/admin/market-discovery/candidate?id=...`), `Mark for Review`, `Qualify`, `Reject`, and duplicate resolution.
- **Deep Provider Research Engine (`#provider-research`):** Runs the Python research pipeline across 8 evaluation categories (Company Profile, Pricing/GST, CRM Features, Indian Integrations, AI Capabilities, Security, Customer Feedback, and Limitations) to generate 15-section reports (`provider_research_reports`) and granular `provider_claims`.
- **Claim-Level Evidence Review (`/admin/research/evidence`):** Enables reviewers to inspect official URLs and source excerpts, and individually `Approve`, `Reject`, or `Request More Evidence` for every extracted claim.
- **6-Condition Publishing Queue (`#publishing-queue`):** Programmatically blocks provider publication until research is complete, at least one claim exists, 100% of claims are expert-approved, zero claims are pending or rejected, and an admin explicitly authorizes publishing.
- **Provider Lifecycle Management (`#provider-lifecycle`):** Tracks vendors across `discovered` → `researched` → `published` / `archived`, with archive/unarchive controls and automatic static rebuilds.
- **Provider Q&A & Comparison Review Workflows (`#provider-qa`, `#comparisons`):** Displays question counts, verification status breakdowns, active vs. expired review token indicators, and one-click publishing once expert approval is recorded.
- **Email-Based Expert Review Invitations:** Generates 48-hour single-use review tokens and delivers HTML + plain-text invitations via the Resend API (`src/review/sender.js`, `engine/provider_qa.py`, `engine/research.py`), with production URL resolution via `FRONTEND_URL` / `RENDER_EXTERNAL_URL`.
- **Social Media Queue & Bluesky Publishing (`#social-queue`):** Automatically drafts `<300`-character Bluesky posts grounded in verified articles when experts approve content. Includes a live Bluesky card preview, in-place editor with character counter, Gemini regeneration, and explicit human-triggered publishing via AT Protocol (`@atproto/api` and `engine/social.py`).
- **Filterable Immutable Audit Log (`#audit-log`):** Read-only timeline of all entity changes with Entity Type filtering, Actor/Action search, and expandable formatted JSON diffs.

---

## How the Platform Works

```mermaid
flowchart TD
    A["1. Market Discovery<br/>Web Search, Directories, YouTube, HN, Reddit"] --> B["2. Entity Extraction & Deduplication<br/>engine/provider_discovery.py → discovery_candidates"]
    B --> C["3. Admin Qualification<br/>/admin#market-discovery → providers (status: discovered)"]
    C --> D["4. Deep Research & Q&A Synthesis<br/>engine/research.py & engine/provider_qa.py"]
    D --> E["5. Claim-Level Evidence Review<br/>/admin/research/evidence (Approve / Reject / Request Evidence)"]
    E --> F["6. External Expert Verification<br/>Resend 48h Single-Use Link → /review?token=..."]
    F --> G{"7. Strict Publishing Gate<br/>100% Claims Approved + Written Consent"}
    G -- Blocked --> E
    G -- Passed --> H["8. Static Site Publishing<br/>src/build.js (Nunjucks) → dist/"]
    F --> I["9. AI Social Post Drafting<br/>src/social/publisher.js (Gemini ≤ 300 chars)"]
    I --> J["10. Admin Social Review Queue<br/>/admin#social-queue (Preview / Edit / Regenerate)"]
    J --> K["11. Bluesky AT Protocol Publishing<br/>Explicit Admin Approval or Cron Sync"]
```

---

## Technical Architecture

| Layer | Implementation Details |
| :--- | :--- |
| **Public Frontend** | Static HTML5 & CSS3 compiled by Nunjucks (`src/build.js`, `src/templates/`) using the `aiatlasindia-kit/` design system (`tokens.css`, `logo.svg`), JSON-LD structured metadata, `sitemap.xml`, and `robots.txt`. |
| **Admin & Review UI** | Server-rendered HTML views inside `src/review/server.js` handling `/admin/*` editorial workflows and `/review` token-gated verification portals. |
| **Backend Server** | Zero-framework Node.js HTTP server (`src/serve.js`, `src/review/server.js`) and CLI orchestrator (`src/cli.js`) spawning Python 3 research subprocesses via an async single-writer lock (`src/db/coordinator.js`). |
| **Database & Storage** | SQLite schema across 20 tables (`src/db/schema.sql`), powered by `sql.js` (WASM) in Node.js (`src/db/db.js`) and `sqlite3` in Python. Includes startup hydration from `seeds/seed.db` or Cloudflare R2 snapshots (`src/db/startup.js`, `src/db/snapshot.js`, `src/db/r2.js`). |
| **AI Integration** | Google Gemini (`google-genai` Python SDK and Gemini REST `generateContent` endpoint in Node.js) with Pydantic schema validation and deterministic heuristic/mock fallbacks when offline or unconfigured. |
| **Authentication & Security** | Node.js `crypto.scrypt` password hashing (`src/review/auth.js`), `HttpOnly` cookie sessions, IP rate-limiting, CSRF validation, CWE-601 open-redirect prevention (`safeInternalRedirect()`), and single-use expiring tokens. |
| **Deployment** | Dockerized runtime (`Dockerfile`, `scripts/entrypoint.sh`) targeting Render Web Services (`render.yaml`), paired with a GitHub Actions workflow (`.github/workflows/social-schedule.yml`) for scheduled Bluesky queue sync. |
| **External Integrations** | Google Gemini API, YouTube Data API v3, Algolia Hacker News Search API, Resend Email API (`resend`), Bluesky AT Protocol (`@atproto/api` & `atproto`), and Cloudflare R2 (dependency-free S3 SigV4 client). |

---

## AI Implementation

Gemini is used as a structured research and drafting assistant—**never as an autonomous publisher**:

| Module | What Gemini Does | Deterministic Fallback & Guardrails |
| :--- | :--- | :--- |
| **Market Discovery** (`engine/provider_discovery.py`) | Extracts structured CRM vendor names, domains, India-relevance indicators, WhatsApp/Tally signals, and confidence scores from collected raw snippets using Pydantic schemas. | Falls back to `heuristic_fallback` / known Indian CRM knowledge validation if `GEMINI_API_KEY` is unavailable or rate-limited; records `inference_mode` explicitly. |
| **Deep Provider Research** (`engine/research.py`) | Synthesizes 15-section CRM intelligence reports and extracts atomic factual claims with source URLs and excerpts across 8 evaluation categories. | Validates outputs via Pydantic (`ClaimItem`); tracks `research_completeness` and marks unsupported assertions as `needs_manual_check`. |
| **Customer Q&A Engine** (`engine/provider_qa.py`) | Discovers small-business CRM questions from community threads and drafts non-technical answers grounded in approved `provider_claims`. | Enforces dual status: drafts start as `AI_GENERATED` + `PENDING` and cannot display verified badges until approved by a human expert. |
| **Social Post Drafting** (`src/social/publisher.js`) | Generates `<300`-character Bluesky posts citing verified articles, INR pricing, WhatsApp/Tally facts, expert attribution, and Vyohm disclosures. | Falls back to `generateGroundedFallbackPost()`; enforces character caps and blocks drafting/publishing for unverified articles. |

**Distinguishing AI vs. Expert-Verified Content:**  
Every generated answer and claim carries distinct generation and verification states (`AI_GENERATED` / `PENDING` vs. `EXPERT_VERIFIED` / `REJECTED`). Public pages visually distinguish pending AI-curated guidance from `✅ Verified by expert` entries, and rejected content is strictly filtered out during `src/build.js` compilation.

---

## Verification & Trust

1. **Human-in-the-Loop Publishing Gates:**
   - Providers cannot move to `published` unless `checkPublishEligibility()` verifies all 6 conditions (researched status, `>= 1` claim, 100% approved, 0 pending, 0 rejected, completed research stage).
   - Legacy questions and comparisons enforce `runPublishGate()` (`src/publish-gate.js`) requiring approved status, explicit `expert_consent_at`, source links, and a site-wide published answers cap (`maxPublished = 20` in `config.toml`).
2. **Written Expert Consent:** Experts visiting `/review?token=...` must inspect evidence, approve/edit/reject items, and check the written consent confirmation before `POST /review/action` accepts the submission.
3. **Source Authenticity Controls:** Community discussion links on provider profiles are rendered as clickable outbound links only when `source_authenticity === 'VERIFIED'`. Unverified or mock sources never emit deceptive outbound links.
4. **Immutable Audit Trail:** Every qualification, claim approval/rejection, edit diff, email delivery attempt, social draft edit, and publication event inserts an entry into `audit_log` with actor identity and `diff_json`.

---

## Security

- **Password Hashing & Timing-Safe Verification:** Admin passwords use `crypto.scrypt` (`N=16384, r=8, p=1`, 16-byte random salt, 64-byte derived key) verified via `crypto.timingSafeEqual()` (`src/review/auth.js`).
- **Session Management & Brute-Force Protection:** 8-hour `HttpOnly`, `SameSite=Lax` (and `Secure` in production/HTTPS) cookies backed by an IP-based rate limiter (5 failed attempts per 15-minute window).
- **CSRF Protection:** All state-changing `/admin/*` POST endpoints validate a per-session cryptographic CSRF token automatically injected into rendered HTML forms (`injectCsrfToken()`).
- **Open Redirect Prevention (CWE-601):** `safeInternalRedirect()` validates every `redirect_to` parameter, rejecting protocol-relative (`//`), external HTTP(S) URLs, backslashes, CRLF/control characters, and URI schemes before query/hash boundaries.
- **Review Token Security:** Expert review links use 24-byte (`48`-char hex) `crypto.randomBytes` tokens stored in `review_tokens` with a **48-hour expiry**. Both `GET /review` and `POST /review/action` independently enforce `expires_at` against current server time and invalidate tokens (`used_at`) immediately after single use.
- **Output Escaping & Secret Safety:** Admin and review HTML templates sanitize dynamic fields through `escapeHtml()`, public templates enable Nunjucks autoescaping, database queries use bound parameters, and R2 error logs redact Authorization headers and credentials.

---

## Screenshots / Demo

- **Live Deployment:** [https://crm.aiatlasindia.com](https://crm.aiatlasindia.com)
- **Video Walkthrough:** A recorded end-to-end walkthrough of the public portal, Admin Discovery/Research console, Expert Verification flow, Social Queue, and Audit Log is included with the **#VyohmInternChallenge** LinkedIn submission.

| Screen | Preview Placeholder |
| :--- | :--- |
| **Public CRM Comparison Dashboard** | `![Public Comparison Dashboard](docs/screenshots/public-homepage.png)` *(Placeholder — add screenshot to `docs/screenshots/`)* |
| **Provider Profile & Verified Q&A** | `![Provider Profile Page](docs/screenshots/provider-profile.png)` *(Placeholder — add screenshot to `docs/screenshots/`)* |
| **Admin Market Discovery & Claims Review** | `![Admin Dashboard](docs/screenshots/admin-dashboard.png)` *(Placeholder — add screenshot to `docs/screenshots/`)* |
| **Expert Single-Use Verification Portal** | `![Expert Review Portal](docs/screenshots/expert-review-portal.png)` *(Placeholder — add screenshot to `docs/screenshots/`)* |
| **Bluesky Social Queue & Audit Log** | `![Social Queue & Audit Log](docs/screenshots/social-audit.png)` *(Placeholder — add screenshot to `docs/screenshots/`)* |

---

## Technology Stack

- **Runtime & Backend:** Node.js (native `http`, `crypto`, `child_process`), Python 3 (`sqlite3`, `pydantic`, `requests`)
- **Templating & Styling:** Nunjucks (`nunjucks`), `@ltd/j-toml`, custom CSS design tokens (`aiatlasindia-kit/`)
- **Database & Persistence:** SQLite (`sql.js` WebAssembly), Cloudflare R2 S3-compatible snapshots (native SigV4)
- **AI & Search:** Google Gemini (`google-genai` SDK & REST API), Algolia HN Search API, YouTube Data API v3
- **Communications & Social:** Resend (`resend` SDK), Bluesky AT Protocol (`@atproto/api`, `atproto`)
- **Testing & Deployment:** Jest (`jest`), Python `unittest`, Docker (`Dockerfile`), Render (`render.yaml`), GitHub Actions

---

## Local Setup

### 1. Prerequisites
- **Node.js** `20+` and `npm`
- **Python** `3.11+` and `pip`

### 2. Clone and Install Dependencies
```bash
git clone https://github.com/satwik-a11y/ai-atlas-india-crm.git
cd ai-atlas-india-crm

# Install Node.js dependencies
npm install

# Install Python engine dependencies
pip install -r requirements.txt
```

### 3. Configure Environment Variables
Copy the provided template and populate your own configuration values (never commit `.env`):

```bash
cp .env.example .env
```

Generate a secure scrypt hash for your local admin password:

```bash
node scripts/hash-password.js "YourStrongLocalPassword"
```

Paste the generated `ADMIN_PASSWORD_HASH` along with `ADMIN_USERNAME` into `.env`. Refer to [`.env.example`](.env.example) for all supported keys:

| Variable | Purpose | Local Default / Placeholder |
| :--- | :--- | :--- |
| `ADMIN_USERNAME` | Admin dashboard login username | `admin` |
| `ADMIN_PASSWORD_HASH` | Scrypt hash generated via `scripts/hash-password.js` | `scrypt:<salt>:<hash>` |
| `FRONTEND_URL` | Canonical public URL used in review invitation emails | `http://localhost:3000` (in dev) |
| `REVIEW_BASE_URL` | Legacy/dev review URL fallback | `http://localhost:3000` |
| `GEMINI_API_KEY` | Enables live Gemini discovery, research, Q&A, and social drafting | *(optional; falls back if unset)* |
| `YOUTUBE_API_KEY` | Enables live YouTube comments collection | *(optional; skips gracefully if unset)* |
| `RESEND_API_KEY` | Enables live expert email delivery via Resend | *(optional; console mock mode if unset)* |
| `REVIEW_FROM_EMAIL` | Verified Resend sender identity | `AI Atlas India <onboarding@resend.dev>` |
| `EXPERT_EMAIL` / `EXPERT_HANDLE` | Default expert reviewer email and display handle | `<reviewer-email>` / `@reviewer` |
| `BLUESKY_HANDLE` / `BLUESKY_APP_PASSWORD` | Enables live Bluesky AT Protocol posting | *(optional; mock/queue-only if unset)* |
| `R2_*` | Cloudflare R2 snapshot backup/restore credentials | *(optional; uses local SQLite + `seeds/seed.db`)* |

### 4. Start the Application
```bash
# Hydrates data/atlas.db from seeds/seed.db (if missing), builds dist/, and starts the server
npm start
```

Open in your browser:
- **Public Site:** `http://localhost:3000`
- **Admin Dashboard:** `http://localhost:3000/admin`

### Running Tests
```bash
# Run the full Jest test suite (28 test suites)
npm test

# Run Python unit tests
python -m unittest discover -s tests -p "test_*.py"
```

---

## Project Limitations & Notes

- **External API & Credential Dependencies:** Live Gemini inference, YouTube comment harvesting, Resend email delivery, and Bluesky publishing require valid API keys/credentials and are subject to third-party API quotas. When credentials are absent or external endpoints are unreachable, the respective modules cleanly switch to deterministic `heuristic_fallback` or console mock modes so workflows remain testable locally.
- **SQLite Concurrency & In-Memory Sessions:** Persistence uses SQLite (`sql.js`) coordinated via a single-process write lock and periodic/write-confirmed R2 snapshots, making it well-suited for single-instance editorial workloads rather than horizontally scaled multi-writer deployments. Admin login sessions are stored in memory (`src/review/auth.js`), so active admin sessions clear upon server restart.
- **Directory Collectors:** Directory modules rely on public/permitted endpoints and structured catalog metadata; walled portals protected by anti-bot checks are treated as unavailable rather than bypassed.

---

## Future Scope

*These items represent planned extensions beyond the current implementation:*
- **Automated Pricing & Spec Freshness Monitoring:** Scheduled re-verification jobs to flag stale pricing or API changes older than 30 days.
- **Persistent Session Store & Multi-Reviewer RBAC:** Moving admin sessions to SQLite/Redis and supporting multiple independent expert reviewer accounts with per-category permissions.
- **Expanded Live Directory & Accounting Connectors:** Integrating official public SaaS directory APIs and deeper TallyPrime GST compliance test suites.
- **Public Feedback & Correction Intake:** Authenticated vendor/user correction request workflow routed directly into the Admin Claims Review queue.

---

## Challenge & Author

- **Author:** Satwik Mishra  
- **Challenge:** Built as an independent project submission for the **#VyohmInternChallenge**  
- **Disclaimer:** This repository is an independent engineering project created for the challenge and does not claim official endorsement or affiliation with Vyohm AI Private Limited. Within the platform's editorial rules, Vyohm products are explicitly labeled to demonstrate conflict-of-interest transparency.
