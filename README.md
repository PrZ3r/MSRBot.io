# MSRBot.io
Automated cross-publisher standards index 
_built and maintained by [Steve LLamb](https://github.com/SteveLLamb)_

| Stage | Status |
|:--|:--|
| Extract | [![Extract Documents - SMPTE](https://github.com/PrZ3r/MSRBot.io/actions/workflows/extract-docs-smpte.yml/badge.svg)](https://github.com/PrZ3r/MSRBot.io/actions/workflows/extract-docs-smpte.yml) [![Extract Documents - IETF](https://github.com/PrZ3r/MSRBot.io/actions/workflows/extract-docs-ietf.yml/badge.svg)](https://github.com/PrZ3r/MSRBot.io/actions/workflows/extract-docs-ietf.yml) |
| Reports | [![Build MSI + MRI (PR)](https://github.com/PrZ3r/MSRBot.io/actions/workflows/build-reports-pr.yml/badge.svg)](https://github.com/PrZ3r/MSRBot.io/actions/workflows/build-reports-pr.yml) [![Refresh open data PRs](https://github.com/PrZ3r/MSRBot.io/actions/workflows/refresh-data-prs.yml/badge.svg)](https://github.com/PrZ3r/MSRBot.io/actions/workflows/refresh-data-prs.yml) [![Sync MSI/MRI issues](https://github.com/PrZ3r/MSRBot.io/actions/workflows/sync-report-issues.yml/badge.svg)](https://github.com/PrZ3r/MSRBot.io/actions/workflows/sync-report-issues.yml) |
| Site | [![Build MSRBot.io Site and Test](https://github.com/PrZ3r/MSRBot.io/actions/workflows/build-msr-site.yml/badge.svg)](https://github.com/PrZ3r/MSRBot.io/actions/workflows/build-msr-site.yml) [![Validate Document URLs](https://github.com/PrZ3r/MSRBot.io/actions/workflows/validate-urls.yml/badge.svg)](https://github.com/PrZ3r/MSRBot.io/actions/workflows/validate-urls.yml) |

## Why It Exists
[MSRBot.io](https://msrbot.io/) is a live, automated (and hand curated) Media Standards Registry (MSR) of media technology documents — extracting, validating, and linking documents across [SMPTE](https://www.smpte.org/), [ISO](https://www.iso.org/home.html), [ITU](https://www.itu.int/), [AES](https://aes2.org/) and other many other publishers, SDOs, and industry groups. 

MSRBot.io began in 2020 as a response to a long-standing gap in how the media and entertainment industry tracks its own standards, best practices, specifications, and other important documents and publications - and the references contained within. Understanding the tangled tree branches and roots of documents' dependencies due to the nature of nested references (sometimes circular, and often cross-org), was required for regular maintanance of these critically important documents. 

Documents from [SMPTE](https://www.smpte.org/), [ISO](https://www.iso.org/home.html), [ITU](https://www.itu.int/), [AES](https://aes2.org/) and others have always been interconnected — yet their references lived scattered across the internet as generated or scanned PDFs, HTML pages, TXT files, sometimes hidden behind paywalls, or trapped in inconsistent formats. MSRBot.io was built to solve that: an open, automated registry that maps those relationships, extracts structured metadata, and preserves a living history of the standards ecosystem. 

What started as a personal tool to make sense of reference trees has grown into a self-maintaining system that reveals the lineage, dependencies, and context of the world’s media technology documents

> See [docs/buildlog.md](docs/buildlog.md) for details of [v1.0.0](https://github.com/PrZ3r/MSRBot.io/releases/tag/v1.0.0) released on Nov 26, 2025.

### Live Stats

[![Documents](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fmsrbot.io%2Fapi%2Fstats.json&query=%24.documents.total&label=Documents&color=blue&style=flat&cacheSeconds=3600)](https://msrbot.io/api/)
[![Suites](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fmsrbot.io%2Fapi%2Fstats.json&query=%24.suites.total&label=Suites&color=orange&style=flat&cacheSeconds=3600)](https://msrbot.io/api/)
[![Active](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fmsrbot.io%2Fapi%2Fstats.json&query=%24.documents.active&label=Active%20docs&color=brightgreen&style=flat&cacheSeconds=3600)](https://msrbot.io/api/)
[![Doc types](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fmsrbot.io%2Fapi%2Fstats.json&query=%24.documents.docTypes&label=Doc%20types&color=informational&style=flat&cacheSeconds=3600)](https://msrbot.io/api/)
[![References](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fmsrbot.io%2Fapi%2Fstats.json&query=%24.documents.references&label=References&color=orange&style=flat&cacheSeconds=3600)](https://msrbot.io/api/)
[![Publishers](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fmsrbot.io%2Fapi%2Fstats.json&query=%24.documents.publishers&label=Publishers&color=brightgreen&style=flat&cacheSeconds=3600)](https://msrbot.io/api/)

> _All badges are generated from live JSON at [api/stats.json](https://msrbot.io/api/stats.json). Explore the full API at [msrbot.io/api/](https://msrbot.io/api/)._

#### Details
- **Published historical range:** 1896 → present  
- **Automation uptime:** 100% since August 2025 (SMPTE)
- **Publishers covered:** SMPTE, NIST, ISO, ITU, AES, and more

### Key Artifacts
- Core data stored as JSON: [`src/main/data`](src/main/data/)
- Schema for data: [`src/main/schemas`](src/main/schemas/)
- Main document Dataset: [`src/main/data/docs/`](src/main/data/docs/) — one JSON file per document, sharded by `{publisher}/{docType}/` (title-identified docTypes such as journal articles add a `{year}/` level). The `documents.json` monolith, registry slices, and per-docId API are build artifacts assembled from these files.
- Document lineages: [Master Suite Index (MSI)](src/main/reports/masterSuiteIndex.json)
- Document reference maps: [Master Reference Index (MRI)](src/main/reports/mri/) — schema `2.0.0`, slug-keyed, stored as one pretty-printed JSON file per ref (`mri/index.json` + `mri/refs/{prefix}/{refId}.json`, orphan slugs under `mri/refs/orphan/{sourceDoc}/`). Every cited reference has a first-class entry with `resolvedDocId` / `needsResolve` / `contentHash` fields; refs that aren't registry docs but live in MRI render inline on doc pages and the reference tree as `<cite>` blocks (data sidecar at [`build/api/mri-cite-map.json`](https://msrbot.io/api/mri-cite-map.json)). See [docs/mri-citation-system.md](docs/mri-citation-system.md) for the full architecture: how `doc.references[]` strings resolve, the slug ↔ docId relationship, the resolution lifecycle, and lookup recipes.
- API Explorer: [msrbot.io/api/](https://msrbot.io/api/)
- Live API Stats: [api/stats.json](https://msrbot.io/api/stats.json)
- JSON Schema: [api/schemas/documents.schema.json](https://msrbot.io/api/schemas/documents.schema.json) (reference endpoints: [api/schemas/reference.schema.json](https://msrbot.io/api/schemas/reference.schema.json))
- Reference endpoints (1.0.0): [by-publisher](https://msrbot.io/api/by-publisher.json), [publishers](https://msrbot.io/api/publishers.json), [vocabulary](https://msrbot.io/api/vocabulary.json), [groups](https://msrbot.io/api/groups.json), [projects](https://msrbot.io/api/projects.json), [by-doc](https://msrbot.io/api/by-doc.json)
- AI research skill + prompt: [`research/`](research/). See [Use MSRBot with AI assistants](#use-msrbot-with-ai-assistants)
- Manual / AI-assisted extraction (contributors): `npm run extract-manual` + the [`msrbot-extract`](.claude/skills/msrbot-extract/SKILL.md) project skill. See [Adding documents with AI](#adding-documents-with-ai-contributors)
- Public Site generated from `main` at <https://msrbot.io>
- Change Log: [msrbot.io/changelog/](https://msrbot.io/changelog/) ([source](CHANGELOG.md))

## Use MSRBot with AI assistants

**`msrbot-research`** makes AI assistants answer media-standards questions from MSRBot records, not from memory:

- Every answer cites the MSRBot record it used and flags superseded editions.
- It names any medium- or low-confidence field.
- It says **NOT FOUND** only after a complete check, and **COULD NOT VERIFY** when a lookup was blocked or cut off.

| Where you use AI | How to get it |
| --- | --- |
| **claude.ai / Claude Desktop** | Download **[msrbot-research.zip](https://github.com/PrZ3r/MSRBot.io/releases/latest/download/msrbot-research.zip)**, which is attached to every [MSRBot release](https://github.com/PrZ3r/MSRBot.io/releases/latest), so this link is always the newest. In Claude, open **Customize → Skills**, upload the zip, and make sure the skill is switched on. Use **Share** or **Publish to org** to pass it on. |
| **Your whole Claude organization** | An Owner opens **Organization settings → Plugins & skills → Add → Sync from GitHub** and enters `PrZ3r/MSRBot.io`. |
| **Claude Code** | `/plugin marketplace add PrZ3r/MSRBot.io`, then `/plugin install msrbot-research@msrbot` |
| **ChatGPT, Gemini, Copilot, others** | Paste [`research/prompt.md`](research/prompt.md) into the tool's instructions. |

The same instructions are on the website at **[msrbot.io/ai](https://msrbot.io/ai/)**, which is the easiest link to share. The step-by-step guide, including a five-question checklist to confirm it's working, is in [`research/README.md`](research/README.md).

### Adding documents with AI (contributors)

For publishers without an extractor (for example CST), an AI agent working in a repo checkout can read the publisher's page, PDFs or HTML documents and prepare the records. **`npm run extract-manual`** then runs them through the same pipeline as the SMPTE and IETF extractors: reference parsing, MRI, provenance and validation.

- **In Claude Code:** the [`msrbot-extract`](.claude/skills/msrbot-extract/SKILL.md) project skill loads automatically in this repo. Point Claude at the publisher page and it walks through the steps.
- **Other AI tools:** follow [`docs/manual-extraction.md`](docs/manual-extraction.md). AGENTS.md requires this path for AI extraction.
- **Treat it as a first pass that a person verifies by hand.** For one or two documents, editing by hand may be quicker. For sources that change over time, write a real extractor provider instead. See [when to use it](docs/manual-extraction.md#when-to-use-it-and-when-not).

This is a contributor tool. It is not the public research skill above, and it isn't on msrbot.io/ai.

## Portals

**Portals** are curated, topic-oriented landing pages that aggregate related documents, resources, and explanatory context across publishers, suites, collections, and document types.

Unlike Suites or Collections, which are derived directly from publication structure and numbering, Portals are intentionally editorial. They are designed to provide practical entry points into complex subject areas (such as Digital Cinema, IMF, or Accessibility) without requiring prior knowledge of specific standards bodies or document identifiers.

Each Portal may include:
- A narrative overview and background context.
- A curated, non-exhaustive list of relevant documents resolved to their latest applicable versions.
- Cross-publisher coverage (e.g., SMPTE, ISO, ITU, AES).
- Structured resource links (organizations, tools, references).
- Search, filtering, and sorting consistent with Suites and Collections.

Portals are rendered as first-class pages with stable URLs (e.g. `/dcinema/`) and are intended to complement — not replace — authoritative publisher documentation.

### Suites, Collections, and Portals

MSRBot.io organizes documents using three complementary concepts, each serving a distinct purpose:

| Concept | Primary Basis | Scope | Purpose |
|-------|---------------|-------|---------|
| **Suites** | Formal multipart standards (shared lineage / numbering) | Single publisher | Represent authoritative multipart standards and their evolution over time |
| **Collections** | Related documents grouped by title or theme | Single publisher | Group related documents that are not formally multipart |
| **Portals** | Curated topic areas | Cross-publisher | Provide navigable, contextual entry points across standards ecosystems |

Suites and Collections are derived directly from publisher-defined structures and identifiers. Portals, by contrast, are curated to support discovery, orientation, and cross-domain understanding, particularly in areas where relevant documents span multiple organizations and formats.

## Automation Overview
MSRBot.io updates itself through a chain of automated GitHub Actions. When appropriate, PRs generate MSR Build Preview review links. 

> See [`docs/samples.md`](docs/samples.md) for full workflow details and live run sample links.

| Stage | Purpose | Trigger | Key Output |
|:------|:---------|:---------|:------------|
| Extract | Pulls and parses provider metadata (SMPTE/IETF) | Scheduled + Manual | `documents.json` |
| MSI + MRI | Rebuilds document lineages + the reference map, committed back to the PR branch | Data PRs (incl. extract PRs) / Manual | `masterSuiteIndex.json`, `src/main/reports/mri/`, `mri_presence_audit.json`, [`missing_refs_worklist.md`](src/main/reports/missing_refs_worklist.md) |
| Issue sync | Opens/closes `UNKEYED` + priority 1–2 `MISSING REF` issues from the committed reports | Push to `main` (report changes) / Weekly / Manual | GitHub issues |
| MSR | Builds and publishes the site | Push to `main` / Manual | <https://msrbot.io/> |
| URL Validate | Checks and normalizes links | Scheduled (throttled) / Manual | `url_validate_audit.json` |
| PR Build Preview| Builds MSR preview prior to publication | PR updates + upstream workflow runs | <https://msrbot.io/pr/###/> |

```mermaid
%%{init: {'flowchart': {'curve': 'linear'}}}%%
graph LR
  subgraph Pipeline
    direction LR
    A[Extract PR / data PR] --> B[MSI + MRI rebuilt in the PR] --> M[Merge to main]
  end

  M --> D[MSR]
  M --> I[Issue sync]
  A -.-> P[PR Build Preview]
  B -.-> P
  S[Site/Template PR] -.-> P
```
_Dotted lines indicate PR-triggered preview builds. MSI/MRI are rebuilt inside the PR, so one merge ships data + reports together and the site builds once._

### Scheduled Workflows (UTC)
| When | Time (UTC) | Pacific (PST) | Workflow |
|:--|:--|:--|:--|
| Monday | 04:15 | Sunday 20:15 | `Extract Documents - SMPTE` |
| 1st + 15th of month | 04:15 | prev-day 20:15 | `Validate Document URLs` (biweekly) |
| 2nd + 16th of month | 04:45 | prev-day 20:45 | `Extract Documents - IETF` (biweekly) |
| Wednesday | 05:30 | Tuesday 21:30 | `Sync MSI/MRI issues` |
| Sunday | 09:00 | Sunday 01:00 | `PR Preview Sweeper` |
| Sunday | 09:30 | Sunday 01:30 | `Branch Sweeper` |

_PST shown above (UTC-8). During daylight saving (PDT, UTC-7), add 1 hour._

`Validate Document URLs` runs biweekly rather than weekly — each sweep takes 90+ minutes against the 26k-doc corpus, publishers throttle the request rate, and standards URLs rarely drift inside a 14-day window. See [CHANGELOG.md](CHANGELOG.md) for context.

Event-driven workflows run on upstream completion or repository events:
- `Build MSRBot.io Site and Test` (`push` to `main`)
- `Build MSI + MRI (PR)` (`pull_request` touching data/input/config/lib or the MSI/MRI scripts; commits refreshed reports back to the PR branch — pull before pushing again)
- `Refresh open data PRs` (`push` to `main` that changes data or reports; merges `main` into other open data PRs so their MSI/MRI rebuild on top of it — nothing is rebuilt on `main`)
- `Sync MSI/MRI issues` (`push` to `main` that changes `masterSuiteIndex.json` or `mri_presence_audit.json`, plus weekly Wednesday 05:30 UTC)
- `PR Build Preview (MSRBot.io site)` (`pull_request` and extract/MSI/MRI/URL Validate workflow runs)

URL validation throttle behavior:
- Biweekly throttle (14-day window): if a successful `Validate Document URLs` run completed within the last 14 days, the next `workflow_run`-triggered execution is skipped (matches the cron cadence so the upstream `Build MasterReference Index` trigger can't force a redundant sweep between scheduled runs).
- Only prior runs where `Run URL validation` executed successfully count toward the throttle.
- Skip-only successful runs (for example, upstream open-PR marker skips) do not trigger throttle.

### Development
Requires Node 20 + npm.  
Run scripts with:
```bash
npm run extract
npm run extract-smpte
npm run extract-ietf
npm run extract-manual -- --input <records.json>   # publishers without an extractor; see docs/manual-extraction.md
npm run extract-smpte-journal                      # maintainer only: needs a local copy of the SMPTE journal library
npm run build-msi
npm run build-mri
npm run seed-backfill-ietf
npm run validate-url
npm run normalize-url
npm run canonicalize
npm run validate
npm run validate -- --warn
npm run docs-validate
npm test
npm run new-doc -- --docId {id} --publisher {pub} --docType {type}
npm run review-refs -- list
npm run review-refs -- resolve {docId}
npm run keywords-sync
npm run keywords-sync -- --write
npm run assemble
npm run build
npm run local-server
```
Quick reference:
- `extract` / `extract-smpte`: run SMPTE document extraction.
- `extract-ietf`: run IETF document extraction.
- `extract-smpte-journal`: SMPTE journal/conference papers from a local copy of the SMPTE journal library (maintainer only; does nothing without the local XML).
- `build-msi`: build Master Suite Index (lineages/suites metadata).
- `build-mri`: build Master Reference Index (cross-doc reference map).
- `seed-backfill-ietf`: backfill missing IETF seeds (RFC + `IETF.draft-*`) from MRI presence-audit (`--write` to apply + canonicalize; `--limit N --out <file>` for a batch to extract with `--only`).
- `validate`: schema + registry validation (`--warn` for keyword warn-only mode).
- `docs-sort`: sort `documents.json` by `docId` (validator-compatible order).
- `docs-validate`: run document validation flow.
- `docs-fix`: run `docs-sort` then `docs-validate`.
- `review-refs`: list/resolve reference review flags (`reviewRequired`) in `documents.json`.
- `validate-url`: run URL reachability/audit checks.
- `normalize-url`: apply URL normalization/backfill from URL audit.
- `canonicalize`: normalize/sort registry JSON output format.
- `keywords-sync`: detect (or `--write` append) controlled keyword updates.
- `build-index`: build search index artifacts.
- `build-stats`: build API/site stats artifact.
- `build`: build full static site output.
- `local-server`: start local HTTP server to preview the built site.
- `audit`: generate document audit report.

For the full command and flag reference (including `build-mri`, `build-msi`, `audit`, `validate-url`, and runtime env vars), see [`docs/commands.md`](docs/commands.md).

#### Extraction Scripts and Providers
- `npm run extract`: convenience alias for SMPTE extraction (currently equivalent to `extract-smpte`).
- `npm run extract-smpte`: explicit SMPTE extraction.
- `npm run extract-ietf`: explicit IETF extraction.
- `npm run extract-manual -- --input <records.json>`: hand- or AI-prepared records for publishers without an extractor, run through the same pipeline. See [docs/manual-extraction.md](docs/manual-extraction.md) and [Adding documents with AI](#adding-documents-with-ai-contributors).
- `npm run extract-smpte-journal`: SMPTE Motion Imaging Journal and conference papers from the maintainer's **local** copy of the SMPTE journal library (content_batch + FTXML). Requires the library XML on disk; otherwise it reports "nothing to do". See [docs/commands.md](docs/commands.md#extraction).
- Under the hood, extraction now requires an explicit provider flag:
  - `node src/main/scripts/extractDocs.js --provider smpte`
  - `node src/main/scripts/extractDocs.js --provider ietf`
- If additional providers are added, use explicit scripts per provider (recommended naming: hyphen style, e.g. `extract-iso`, `extract-itu`) and keep workflow calls aligned to those script names.

#### Reference Resolution and MRI
- Shared reference parsing/resolution lives in `src/main/lib/referencing.js` and is reused across providers.
- `badRefs` reports only citations that cannot be parsed into a canonical `docId`.
- Mixed reference layouts (anchor + prose risk) are currently flagged on `references.bibliographic$meta` via:
  - `reviewRequired: true`
  - `flag: "MIXED_REF_LAYOUT_RISK ..."`
- `npm run review-refs -- list` reports review flags across all docs/providers and both reference types (`references.normative$meta` and `references.bibliographic$meta`), plus `badRefs.latest` correlation.
- `npm run review-refs -- resolve <DOCID...>` clears review flags on both reference types for the provided `docId` values after manual review.
- Parseable refs that are not yet present as source documents are tracked in MRI with unresolved presence state (`sourcePresent: false`) and should be backfilled via data updates or targeted `refMap` rules.
- Use `npm run seed-backfill-ietf` to identify missing IETF seed URLs (RFC + drafts) from MRI presence-audit; use `npm run seed-backfill-ietf -- --write` to append, dedupe, and canonicalize `src/main/input/seedUrls.ietf.json`.
- Prefer href-based normalization rules in `parseRefId` for stable web patterns (for example, Unicode versions, Bugzilla issue links) and use `src/main/input/refMap.json` for curated/manual edge mappings.

#### Keyword Governance
- Source of truth for allowed keywords is `src/main/config/controlledKeywords.json` (`terms`, sorted alphabetically). The rules that fold, drop and split source keywords onto those terms are in `src/main/config/keywordDecisions.json`.
- `src/main/schemas/documents.schema.json` intentionally does not enforce a hard keyword enum.
- Keyword conformance is validated in `src/main/scripts/documents.validate.js` during `npm run validate`.
- Ingested IETF keywords are normalized to project style (Title Case with preserved acronyms/common forms such as `JSON`, `URN`, `B-Chain`, `DCinema`, `DCP*`, `SHA-1`).
- Validation mode can be selected at runtime:
  - Strict (default): `npm run validate` or `npm run validate -- --error`
  - Warn-only for unknown keywords: `npm run validate -- --warn`
- Hand-added facet chips (`src/main/config/docRendering.json` `facets.add`) need not be controlled terms, but validate checks that each one token-matches some doc keyword (the build drops a chip that matches nothing).
- Extract workflows (`extract-docs-smpte.yml`, `extract-docs-ietf.yml`) run validation in warn mode for unknown keywords (`KEYWORD_VALIDATION_MODE=warn`), while build/local defaults remain strict unless overridden.
- Use keyword sync to review and optionally add new observed keywords:
  - Dry run: `npm run keywords-sync`
  - Write updates to `controlledKeywords.json`: `npm run keywords-sync -- --write`
---
### Contributing
Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). To add documents from a publisher without an extractor, including with an AI tool, see [docs/manual-extraction.md](docs/manual-extraction.md).  
For questions or collaboration inquiries, contact [Steve LLamb](https://github.com/SteveLLamb).

---

### Data Disclaimer
[MSRBot.io](https://msrbot.io) aggregates factual metadata and references
via [https://github.com/PrZ3r/MSRBot.io/](https://github.com/PrZ3r/MSRBot.io/) about publicly released standards, best practices, and other documents (e.g., [SMPTE](https://www.smpte.org/), [ISO](https://www.iso.org/home.html), [ITU](https://www.itu.int/), [AES](https://aes2.org/), and many others).

All metadata is derived from publicly available information and is provided
for research and interoperability purposes only. Original standards and other documents remain the intellectual property and copyright of their respective publishers, as applicable.
