/*
Copyright (c) 2025-26 PrZ3 LLC (d/b/a [PrZ3](https://github.com/PrZ3r))

Redistribution and use in source and binary forms, with or without modification, 
are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

3. Redistributions in binary form must reproduce the above copyright notice, this
   list of conditions and the following disclaimer in the documentation and/or
   other materials provided with the distribution.

4. Neither the name of the copyright holder nor the names of its contributors may
   be used to endorse or promote products derived from this software without specific 
   prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS “AS IS” AND 
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED 
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE 
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE 
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL 
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR 
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER 
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR 
TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF 
THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/

// testing versioning

const axios = require('axios');
const { resolveUrlAndInject, urlReachable } = require('./url.resolve.js');
const { getPrLogPath } = require('./utils/prLogPath');
const { logSmart, heartbeat } = require('./utils/logSmart');
const prLogPath = getPrLogPath();
const cheerio = require('cheerio');
const dayjs = require('dayjs');
const fs = require('fs');
const { execSync } = require('child_process');
const { getProvider, listProviders } = require('./providers');
const { reconcileIncoming } = require('./utils/reconcileIncoming');
const { loadKeywordDecisions, loadControlledKeywords } = require('../lib/keywordConform');

// The shared keyword rules, so a re-run conforms keywords an earlier run stored.
function loadKeywordRules() {
  try {
    const d = loadKeywordDecisions();
    return {
      vocab: new Map(loadControlledKeywords().map((k) => [String(k).toLowerCase(), k])),
      folds: new Map(Object.entries(d.folds || {}).map(([k, v]) => [k.toLowerCase(), v])),
      drops: new Set((d.drops || []).map((x) => String(typeof x === 'string' ? x : x.term || '').toLowerCase())),
      splits: new Map(Object.entries(d.splits || {}).map(([k, v]) => [k.toLowerCase(), v]))
    };
  } catch (e) {
    console.warn(`⚠️ Keyword rules not loaded (${e.message}); held keywords won't be conformed.`);
    return null;
  }
}
const keywordRules = loadKeywordRules();
// The shared rules plus the publisher's own folds (keywordDecisions.publisherFolds): IETF's
// "IAB" is the Internet Architecture Board, not media's Immersive Audio Bitstream.
const publisherRulesCache = new Map();
function keywordRulesFor(publisher) {
  if (!keywordRules) return keywordRules;
  const key = String(publisher || '');
  if (publisherRulesCache.has(key)) return publisherRulesCache.get(key);
  let own = {};
  try { own = (loadKeywordDecisions().publisherFolds || {})[key] || {}; } catch {}
  const rules = Object.keys(own).length
    ? { ...keywordRules, folds: new Map([...keywordRules.folds, ...Object.entries(own).map(([k, v]) => [k.toLowerCase(), v])]) }
    : keywordRules;
  publisherRulesCache.set(key, rules);
  return rules;
}

// Lines the legacy RFC HTML fallback picks up that aren't citations: never report them
// and never mint them as orphan refs.
//   "2. The CoAP client establishes…"   RFC8323 procedural example step
//   "1 ] ASCII", "5 ] Initial Connection Protocol"
//                                       RFC821-style key line; the citation itself is
//                                       on the next line and is captured separately
//   "[**] Editor's Note: …", "<4> It might be suggested…"
//                                       footnotes inside an old reference list
//   "Latest version available at <…>"   a citation's wrapped tail (RFC7303)
// Citation text without its reference-list label: "[DH] Diffie, W. …", "DH ] Diffie, W. …"
// and "[12] …" all become "Diffie, W. …". Orphans are keyed on this text, so the
// labelled and unlabelled captures of one citation (two parser passes) are one orphan,
// and doc pages show the citation, not "DH ] …".
function citeWithoutLabel(raw) {
  // A bracketed label with spaces ("[GB 2312]") is dropped only when the citation repeats
  // its designator ("… GB 2312-80"); "[ECMA TR/53]" is the only place that one appears.
  const spaced = String(raw || '').trim().match(/^\[([A-Za-z][A-Za-z0-9 .\/-]{1,38}[A-Za-z0-9])\]\s+(\S[\s\S]*)$/);
  if (spaced && /\s/.test(spaced[1])) {
    const key = (t) => t.toLowerCase().replace(/[^a-z0-9]/g, '');
    // Also an author-year key followed by the authors: "[Dyer 1987] Dyer, S., …" (RFC2929),
    // "[Moon 1981] D. Moon, …", "[SSM ARCH] Holbrook, H. …" (RFC3306).
    const authorFirst = /^(?:[A-Z][A-Za-z'-]+,\s+[A-Z]\.|(?:[A-Z]\.\s*){1,3}[A-Z][a-z])/.test(spaced[2]);
    if (key(spaced[2]).includes(key(spaced[1])) || authorFirst) raw = spaced[2];
  }
  // An author-year key with a comma: "[Bellovin, 1992] S. Bellovin, …", "[ABA, 1989] American Bar
  // Association, …" (RFC2196).
  raw = String(raw || '').trim().replace(/^\[[A-Z][^\]\n]{0,40},\s*(?:19|20)\d{2}[a-z]?\]\s+(?=\S)/u, '');
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/^\[\s*\d{1,4}\s*\]\s*/u, '')
    .replace(/^\d{1,4}\s*\]\s*/u, '')
    .replace(/^\d{1,3}\.\s+(?=[A-Z])/u, '')                 // old numbered list: "3. Pickens, J., …"
    .replace(/^\(\d{1,3}\)\s+(?=\S)/u, '')                   // parenthesized: "(4) IBM National …" (RFC1345)
    // labels may start with a digit and run long: "802.1X", "3GPP-SA3-030736",
    // "11-05-0822-03-000u-tgu-requirements" (RFC5113/RFC5281)
    .replace(/^\[\s*[A-Za-z0-9][A-Za-z0-9_.:+\/-]{0,63}\s*\]\s*(?=\S)/u, '')   // "[ISO/IEC-18033-2]"
    .replace(/^\[\s*[A-Za-z0-9][A-Za-z0-9_.:+\/-]*&(?:amp;)?[A-Za-z0-9_.:+\/-]{1,40}\s*\]\s*(?=\S)/u, '')   // "[AT&T-TR-54016]" (RFC4805)
    .replace(/^[A-Za-z0-9][A-Za-z0-9_.:+\/-]{0,63}\s*\]\s*(?=\S)/u, '')
    // numbered again after a label: "DDN-NEWS:….TXT ] 2. Defense Communications …" (RFC1032,
    // where an entry's bracketed FTP path is read as the next entry's label)
    .replace(/^\d{1,3}\.\s+(?=[A-Z])/u, '')
    // "[1]: D. W. Davies …" (RFC2025) and "- Network Security …" (RFC2065, RFC1750)
    .replace(/^[:\-\u2013]\s+(?=\S)/u, '')
    // A ditto for the previous entry's author: "---, "Financial Institution Key Management …"" (RFC2828)
    .replace(/^(?:-{2,3},\s*)+/u, '')
    // A key and colon before the authors: "ARM: Armijo, M., …" (RFC2782)
    .replace(/^[A-Z][A-Za-z0-9-]{1,15}:\s+(?=[A-Z][A-Za-z'-]+,\s+[A-Z]\.)/u, '')
    .replace(/\s+\S{2,40}\s+\[Page\s+\d+\]?\s*$/u, '')          // page footer "… Sirbu [Page 8" (RFC1049)
    // RFC1032's retrieval note after each entry: "[ DDN-NEWS:DDN-MGT-BULLETIN-32.TXT ]", "[ Not online ]"
    .replace(/\s*\[\s*(?:[A-Z0-9-]+:[^\]\s]+|Not\s+online)\s*\]?\s*$/iu, '')
    .replace(/\s*\[[a-z]{1,4}\d{2,4}\]?$/u, '')                // RFC2616 editor marker "… [jg647"
    .replace(/\s*\[\s*$/u, '')
    .replace(/\s*\]\s*$/u, '')
    .trim();
}

// A citation's URL wrapped onto its own line with no label ("[http://csrc.nist.gov/…",
// RFC4055). Checked on the raw text only: "[5] http://metalab.unc.edu/xml/" is a real
// reference whose citation is just a URL (RFC2629).
function isWrappedUrlLine(raw) {
  return /^[\[<]?\s*(?:&lt;)?\s*https?:\/\/\S+\s*(?:&gt;)?[\]>]?\.?$/i.test(String(raw || '').trim());
}

function isNonCitationLine(cite) {
  const c = String(cite || '').trim();
  if (/^\d+\.\s+The\s+CoAP\s+client\b/i.test(c)) return true;
  if (/^\d{1,3}\s*\]\s*[^"“,;:]{1,40}$/.test(c) && c.split(/\s+/).length <= 6) return true;
  if (/^(?:\[\*+\]|&lt;\d+&gt;|<\d+>)\s/.test(c)) return true;
  // The wrapped tail of the previous citation (RFC7303), not a citation of its own.
  if (/^Latest version available at\b/i.test(c)) return true;
  // An empty reference entry: a lone label ("[Ullmann IPv7]", "ANSI-X12" in RFC1700),
  // or nothing but "Work in Progress.".
  if (/^\[[^\]"“,]{1,40}\]?$/.test(c)) return true;
  if (/^[A-Za-z][A-Za-z0-9.\/-]{1,24}\s*\]?$/.test(c) && !/:\/\//.test(c)) return true;
  if (/^work\s+in\s+progress\.?$/i.test(c)) return true;
  // Copyright notice after the reference list (RFC5246).
  if (/^Copyright \(C\)/i.test(c)) return true;
  // An author's contact block (RFC4086), or a "reference" that is only contact details
  // (RFC2246 [RSADSI] "Contact RSA Data Security, Inc., Tel: 415-595-8782").
  if (/^(?:Phone|Tel|Fax|E-?Mail)\s*:/i.test(c)) return true;
  if (/^Contact\b[^"“]{0,120}\b(?:Tel|Phone|E-?Mail)\s*:/i.test(c)) return true;
  // An ASCII table in the reference section (RFC3250's change log: "+----+---------+").
  if (/^\+-{2,}/.test(c)) return true;
  // A licensing note in the reference list, not a citation (RFC2433, RFC2548, RFC2759).
  if (/^RC4 is a proprietary encryption algorithm\b/i.test(c)) return true;
  // An acronym table inside the References section (RFC3160 §9.4: "AD Area Director BCP Best
  // Current Practice BOF Birds Of a Feather …"), and that RFC's glossary/pointer paragraphs.
  if (/^(?:[A-Z][A-Z0-9]{1,6}\s+[A-Z][a-z]+(?:[ -][A-Za-z()]+){0,5}\s+){4,}/.test(c)) return true;
  if (/^Pronounced "dow", Tao is\b/.test(c) || /^The IETF web site, http:\/\/www\.ietf\.org\s*, is the best source\b/.test(c)) return true;
  // Mailing-list subscription instructions in the reference list (RFC1729: "To subscribe to the
  // Z39.50 Implementor's Workshop list send the message: …").
  if (/^To subscribe to\b[^"“]{0,120}\bsend\b/i.test(c)) return true;
  // A trademark notice after the reference list (RFC1044: "HYPERchannel is a trademark of …").
  if (/^[^"“,;]{1,60}\b(?:is|are)\s+(?:a\s+)?(?:registered\s+)?trademarks?\s+of\b/i.test(c)) return true;
  // An item this memo itself registers (RFC3297: "'Content-alternative' header (this memo, section 4)").
  if (/\(this memo,?\s+section\s+[\d.]+\s*\)\.?$/i.test(c)) return true;
  // Editors' change markers in RFC2616's reference list ("[jg639").
  if (/^\[?[a-z]{1,4}\d{2,4}\]?$/.test(c)) return true;
  return false;
}
const { loadAllDocs, saveDoc } = require('../lib/registry');

// --- Hashing for extractor script versioning ---
const crypto = require('crypto');
// Fingerprint this extractor build by commit; stamped into $meta.version on create/change only.
const SCRIPT_VERSION = (() => {
  // 1) Prefer CI-provided SHA (e.g., GitHub Actions)
  const envSha = (process.env.GITHUB_SHA || process.env.CI_COMMIT_SHA || '').trim();
  if (envSha) return `extractDocs.js@commit:${envSha.slice(0, 12)}`;
  try {
    // 2) Try local git (works in dev and most runners with .git present)
    const gitHash = execSync('git rev-parse --short=12 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
    if (gitHash) return `extractDocs.js@commit:${gitHash}`;
  } catch (_) {
    // ignore and fall through
  }
  try {
    // 3) Last-resort fallback to file-content fingerprint
    const fileHash = crypto.createHash('sha256')
      .update(fs.readFileSync(__filename))
      .digest('hex')
      .slice(0, 12);
    return `extractDocs.js@script:${fileHash}`;
  } catch {
    return 'extractDocs.js@commit:unknown';
  }
})();

// Generate timestamp string in format YYYYMMDD-HHmmss
const timestamp = dayjs().format('YYYYMMDD-HHmmss');
const fullDetailsPath = `src/main/logs/extract-runs/pr-log-full-${timestamp}.log`;
// `src/main/reports/badRefs.latest.json` was removed when the MRI v2 slug
// citation system landed — every unparseable ref is now a first-class entry
// in MRI (`orphan/<docId>/<suffix>`) and cited from the source doc's
// `references[]`. See CHANGELOG.md for the architecture writeup.
// Raw URL (kept for logging/diagnostics)
const detailsFileRawUrl = `https://raw.githubusercontent.com/PrZ3r/MSRBot.io/main/${fullDetailsPath}`;

const { parseRefId, expandRefId, extractRefs, mapRefByCite, mriFlush, mriEnsureFile, mriPruneToSightings, mriRecordSighting } = require('../lib/referencing');

// Guard to avoid double logging/flushing MRI on multiple exit signals
let _mriFlushedOnce = false;
let _mriPreFlushed = false;  
let _mriPreFlushResult = null;

// Ensure MRI file exists even if this run skips all documents
try { mriEnsureFile(); } catch (_) {}

// Ensure MRI is flushed at process end — even if all docs were filtered/skipped.
// This writes only when _dirty=true (i.e., sightings recorded) or the file is missing.
function _flushMRIOnExit(label) {
  try {
    if (_mriFlushedOnce) return;

    // Reuse pre-flush result if present; otherwise do a real flush now
    const res = (_mriPreFlushed && _mriPreFlushResult) ? _mriPreFlushResult : mriFlush({ force: false });

    if (res.wrote) {
      _mriFlushedOnce = true;
      console.log(`🧠 MRI updated (${label}) — uniqueRefIds=${res.uniqueRefIds}, orphans=${res.orphanCount}: ${res.path}`);
      // Minimal PR note for MRI-only or MRI-also updates
      try {
        const line = `\n### 🧠 MRI updated (${label}) — uniqueRefIds=${res.uniqueRefIds}, orphans=${res.orphanCount}`;
        fs.appendFileSync(prLogPath, line + '\n', 'utf8');
        fs.appendFileSync(fullDetailsPath, line + '\n', 'utf8');
      } catch (e2) {
        console.warn(`⚠️ Failed to append MRI update to PR log: ${e2.message}`);
      }
      return;
    }

    if (label !== 'exit') {
      if (res.reason === 'timestamp-only') {
        console.log(`🧠 MRI skipped write (${label}) — only generatedAt would have changed`);
        try {
          const prLine = `\n### 🧠 MRI skipped write (${label}) — only generatedAt would have changed`;
          fs.appendFileSync(prLogPath, prLine, 'utf8');
          fs.appendFileSync(fullDetailsPath, prLine + '\n', 'utf8');
        } catch (e) {
          console.warn(`⚠️ Failed to append MRI update to PR log: ${e.message} (${prLogPath})`);
        }
      } else {
        console.log(`🧠 MRI unchanged (${label}) — ${res.reason || 'no delta'}`);
      }
    }
  } catch (e) {
    console.warn(`⚠️ MRI flush failed (${label}): ${e.message}`);
  }
}

process.on('beforeExit', () => _flushMRIOnExit('beforeExit'));
process.on('exit',       () => _flushMRIOnExit('exit'));
process.on('SIGINT',  () => { _flushMRIOnExit('SIGINT');  process.exit(130); });
process.on('SIGTERM', () => { _flushMRIOnExit('SIGTERM'); process.exit(143); });

function cliArgValue(flag, fallback = null) {
  const i = process.argv.indexOf(flag);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  if (!next || next.startsWith('--')) return fallback;
  return next;
}

// --- Cache busting helper for CDN/proxy refresh ---
const NO_CACHE_HEADERS = { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' };
function withNoCache(u) {
  try {
    const url = new URL(u);
    const q = url.search ? '&' : '';
    url.search += `${q}nocache=${Date.now()}`;
    return url.toString();
  } catch (_) {
    return u + (u.includes('?') ? '&' : '?') + `nocache=${Date.now()}`;
  }
}

const providerArg = cliArgValue('--provider', null);
if (!providerArg) {
  console.error('❌ Missing required --provider <key>.');
  process.exit(1);
}
const providerKey = providerArg.toLowerCase().trim();
  const activeProvider = getProvider(providerKey, {
    axios,
    cheerio,
    dayjs,
    urlReachable,
    extractRefs,
    mapRefByCite,
    parseRefId,
    mriRecordSighting,
    inputPath: cliArgValue('--input', null),
    withNoCache,
    NO_CACHE_HEADERS,
    onBadRefs: (refs) => {
      if (!Array.isArray(refs) || !refs.length) return;
      // Three-step routing:
      //   1. Run-log buffer (`badRefs`), tagged with the orphan outcome: the log
      //      lists orphans this run created, counts ones already in the MRI, and
      //      lists as unparseable only citations that couldn't be recorded.
      //   2. MRI — each ref lands as a source-anchored orphan slug via
      //      `mriRecordSighting` (mint path picks a stable content-hash
      //      suffix when no `<ref id>` is available), so the citation info is
      //      addressable from `doc.references[]` going forward and replaces
      //      the deprecated `badRefs.latest.json` sidecar persistence.
      //   3. Queue the minted slug + sourceDoc for a deferred apply pass that
      //      runs after `existingDocs` is populated — pushes the slug into
      //      the source doc's `references[]` so the doc actually cites its
      //      orphan. Without this, the post-extract MRI prune would drop the
      //      orphan because the source doc has no references[] entry pointing
      //      at it.
      // A wrapped author line that looks like a new entry ("Kohlweiss, M., Pan, J., …"
      // inside RFC8446's [BDFKPPRSZZ16]) is captured as the tail of the full citation;
      // drop any citation that is the tail of a longer one from the same doc.
      const citeOf = (r) => citeWithoutLabel(String((r && r.refText) || (r && r.cite) || '').trim());
      const allCites = refs.map((r) => ({ docId: String((r && r.docId) || '').trim(), cite: citeOf(r) }));
      const isTailOfAnother = (r) => {
        const c = citeOf(r);
        const d = String((r && r.docId) || '').trim();
        return c.length >= 40 && allCites.some((o) => o.docId === d && o.cite.length > c.length && o.cite.endsWith(c));
      };
      for (const r of refs) {
        if (isTailOfAnother(r)) continue;
        const entry = { ...r, orphanStatus: 'unrecorded' };
        badRefs.push(entry);
        const docId = String((r && r.docId) || '').trim();
        // Key line checks run on the raw text ("1 ] ASCII"); the orphan stores the
        // citation without its label.
        const rawCite = String((r && r.refText) || (r && r.cite) || '').trim();
        const cite = citeWithoutLabel(rawCite);
        const href = String((r && r.href) || '').trim();
        const type = String((r && r.type) || 'bibliographic').trim();
        if (isNonCitationLine(rawCite) || isNonCitationLine(cite) || isWrappedUrlLine(rawCite)) { entry.orphanStatus = 'non-citation'; continue; }
        if (!docId || (!cite && !href)) continue;
        // The provider tried the labelled text ("Zhenqing2012 ] Zhenqing, S., …"); without
        // the label it may resolve (parser or refMap). Then cite the ID, not an orphan.
        let resolvedId = null;
        try { resolvedId = parseRefId(cite, href) || mapRefByCite(cite) || null; } catch {}
        if (resolvedId && resolvedId !== docId) {
          try {
            mriRecordSighting({ docId, type, refId: resolvedId, cite, href, rawRef: (r && r.rawRef) || null, mapSource: `extractDocs:${providerKey}`, mapDetail: 'onBadRefs-unlabelled' });
            orphanSlugApplyQueue.push({ docId, slug: resolvedId, type });
            entry.orphanStatus = 'resolved';
          } catch (e) {
            console.warn(`[mri] failed to record resolved sighting for ${docId}: ${e && e.message ? e.message : e}`);
          }
          continue;
        }
        try {
          const result = mriRecordSighting({
            docId,
            type,
            // refId omitted → triggers orphan-mint path in referencing.js
            cite,
            href,
            rawRef: (r && r.rawRef) || null,
            mapSource: `extractDocs:${providerKey}`,
            mapDetail: 'onBadRefs',
          });
          const slug = result && result.mintedSlug;
          if (slug) {
            orphanSlugApplyQueue.push({ docId, slug, type });
            entry.orphanStatus = result.created ? 'new' : 'existing';
            entry.slug = slug;
          }
        } catch (e) {
          console.warn(`[mri] failed to record bad-ref sighting for ${docId}: ${e && e.message ? e.message : e}`);
        }
      }
    }
  });
if (!activeProvider) {
  console.error(`❌ Unknown provider "${providerKey}". Supported: ${listProviders().join(', ')}`);
  process.exit(1);
}

const discovery = activeProvider.discovery;
const { discoverFromRootDocPage, normalizeSeedUrl, shouldFilterUrl } = discovery;

async function urlExistsNoRedirect(url) {
  try {
    const res = await axios.head(url, { maxRedirects: 0, validateStatus: null });
    return res.status === 200;
  } catch {
    return false;
  }
}

function mergeMetaConfig(base, override) {
  const out = { ...base };
  for (const src of Object.keys(override || {})) {
    const baseMap = base[src] || {};
    const overMap = override[src] || {};
    out[src] = { ...baseMap, ...overMap };
  }
  return out;
}

const baseMetaConfig = {
  parsed: {
    default: { confidence: 'high', note: 'Extracted directly from source content' }
  },
  inferred: {
    default: { confidence: 'medium', note: 'Inferred from URL or release context' }
  },
  resolved: {
    default: { confidence: 'high', note: 'Calculated or verified value' }
  },
  manual: {
    default: { confidence: 'medium' }
  },
  unknown: {
    default: { confidence: 'unknown', note: 'Source unknown' }
  }
};

const metaConfig = mergeMetaConfig(baseMetaConfig, activeProvider.metaConfig || {});

const badRefs = [];
// Queue of orphan-slug citation pushes deferred until after `existingDocs` is
// populated. Each entry: { docId, slug, type }. Drained inside the main
// extract function right before saveDoc loops so every doc cites its newly-
// minted orphan(s) and the post-extract MRI prune doesn't see them as
// "source doc has no references[] entry → drop".
const orphanSlugApplyQueue = [];

function buildMriSightingIndexFromDocs(docs = []) {
  const idx = new Set();
  for (const d of (Array.isArray(docs) ? docs : [])) {
    const docId = String(d?.docId || '').trim();
    if (!docId) continue;
    const refs = d?.references && typeof d.references === 'object' ? d.references : {};
    for (const [key, type] of [['normative', 'normative'], ['bibliographic', 'bibliographic']]) {
      const arr = Array.isArray(refs[key]) ? refs[key] : [];
      for (const refIdRaw of arr) {
        const refId = String(refIdRaw || '').trim();
        if (!refId) continue;
        idx.add(`${refId}||${docId}||${type}`);
      }
    }
  }
  return idx;
}

function refsAreDifferent(a, b) {
  const aSorted = [...a].sort();
  const bSorted = [...b].sort();
  if (aSorted.length !== bSorted.length) return true;
  return aSorted.some((val, idx) => val !== bSorted[idx]);
}

function getMetaDefaults(source, field) {
  const srcMap = metaConfig[source] || metaConfig.unknown;
  return srcMap[field] || srcMap[`status.${field}`] || srcMap.default || metaConfig.unknown.default;
}

// JSON with object keys sorted, so values that differ only in key order (canonicalize
// sorts keys inside array entries such as hrefAlternates) compare equal.
function stableStringify(value) {
  return JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.keys(v).sort().reduce((o, k) => { o[k] = v[k]; return o; }, {})
    : v));
}

function injectMeta(doc, field, source, mode, oldValue) {
  // Per-field hints (manual provider): source and sourceUrl can differ by field.
  const sourceOverride = doc && doc.__metaSources && doc.__metaSources[field];
  if (typeof sourceOverride === 'string' && sourceOverride) source = sourceOverride;
  const defaults = getMetaDefaults(source, field);
  const noteOverride = (doc && doc.__metaNotes && typeof doc.__metaNotes[field] === 'string')
    ? doc.__metaNotes[field]
    : '';
  const flagOverride = (doc && doc.__metaFlags && typeof doc.__metaFlags[field] === 'object')
    ? doc.__metaFlags[field]
    : null;
  const meta = {
    source,
    confidence: defaults.confidence,
    note: noteOverride || defaults.note,
    updated: new Date().toISOString(),
    originalValue: oldValue === undefined ? null : oldValue,
    sourceUrl: (doc.__metaSourceUrls && doc.__metaSourceUrls[field]) || doc.__sourceUrl,
    version: SCRIPT_VERSION
  };
  if (flagOverride) {
    if (typeof flagOverride.reviewRequired === 'boolean') {
      meta.reviewRequired = flagOverride.reviewRequired;
      if (flagOverride.reviewRequired && meta.confidence === 'high') {
        meta.confidence = 'medium';
      }
    }
    if (typeof flagOverride.flag === 'string' && flagOverride.flag.trim()) {
      meta.flag = flagOverride.flag.trim();
    }
  }
  if (mode === 'update' && oldValue !== undefined && oldValue !== doc[field]) {
    meta.overridden = true;
  }
  doc[`${field}$meta`] = meta;
}

function attachMetaSourceUrl(target, sourceUrl) {
  if (!target || typeof target !== 'object') return;
  if (!sourceUrl) return;
  try {
    Object.defineProperty(target, '__sourceUrl', {
      value: sourceUrl,
      enumerable: false,
      configurable: true,
      writable: true
    });
  } catch (_) {}
}

function buildScopedMetaNotes(notes, prefix) {
  const out = {};
  if (!notes || typeof notes !== 'object') return out;
  const p = `${prefix}.`;
  for (const [k, v] of Object.entries(notes)) {
    if (typeof v !== 'string') continue;
    if (!k.startsWith(p)) continue;
    out[k.slice(p.length)] = v;
  }
  return out;
}

function buildScopedMetaFlags(flags, prefix) {
  const out = {};
  if (!flags || typeof flags !== 'object') return out;
  const p = `${prefix}.`;
  for (const [k, v] of Object.entries(flags)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    if (!k.startsWith(p)) continue;
    out[k.slice(p.length)] = { ...v };
  }
  return out;
}

function attachMetaNotes(target, notes) {
  if (!target || typeof target !== 'object') return;
  if (!notes || typeof notes !== 'object') return;
  try {
    Object.defineProperty(target, '__metaNotes', {
      value: notes,
      enumerable: false,
      configurable: true,
      writable: true
    });
  } catch (_) {}
}

function attachMetaFlags(target, flags) {
  if (!target || typeof target !== 'object') return;
  if (!flags || typeof flags !== 'object') return;
  try {
    Object.defineProperty(target, '__metaFlags', {
      value: flags,
      enumerable: false,
      configurable: true,
      writable: true
    });
  } catch (_) {}
}

// --- LOCKING HELPERS ($meta.excludeOverwrite / $meta.excludeChanges) ---
// Read adjacent meta for a dot path (e.g., "status.active" -> parent["active$meta"])
function _getAdjacentMeta(root, path) {
  const parts = String(path).split('.');
  let obj = root;
  for (let i = 0; i < parts.length - 1; i++) {
    obj = obj && obj[parts[i]];
    if (!obj || typeof obj !== 'object') return null;
  }
  const key = parts[parts.length - 1];
  const metaKey = key + '$meta';
  return (obj && typeof obj === 'object') ? obj[metaKey] || null : null;
}

// Should we allow updating this path? True = allowed, False = locked
function canUpdateFieldWithMetaGuard(doc, path, { allowOverride = false } = {}) {
  if (allowOverride) return true;
  const meta = _getAdjacentMeta(doc, path);
  if (!meta || typeof meta !== 'object') return true;
  // Lock semantics: either flag name is accepted; if true, block writes.
  if (meta.excludeOverwrite === true || meta.excludeChanges === true) return false;
  return true;
}

// Central updater that blocks when the adjacent $meta has excludeOverwrite / excludeChanges.
// Also refreshes descriptive $meta.source / $meta.updated ONLY when a change succeeds.
function updateFieldGuarded(doc, path, newValue, {
  incomingSource = 'unknown',
  allowOverride = false,
  log = true
} = {}) {
  // Resolve parent + key
  const parts = String(path).split('.');
  let parent = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    parent = parent?.[parts[i]];
    if (!parent || typeof parent !== 'object') {
      return { updated: false, reason: 'no-parent' };
    }
  }
  const key = parts[parts.length - 1];
  const metaKey = key + '$meta';
  const meta = parent?.[metaKey] || null;

  // Hard lock from adjacent $meta
  const locked = !allowOverride && !!(meta && (meta.excludeOverwrite === true || meta.excludeChanges === true));
  if (locked) {
    const lockType = meta.excludeOverwrite === true ? 'excludeOverwrite' : 'excludeChanges';
    console.log(`🔒 skipped update: ${path} — locked by ${lockType} in $meta`);
    return { updated: false, reason: 'locked' };
  }

  // Avoid churn
  const oldValue = parent[key];
  const same = stableStringify(oldValue) === stableStringify(newValue);
  if (same) return { updated: false, reason: 'no-change' };

  // Apply
  parent[key] = newValue;

  // Refresh descriptive meta only when base field changed and meta exists
  if (meta && typeof meta === 'object') {
    if (meta.source !== incomingSource) meta.source = incomingSource;
    try { meta.updated = new Date().toISOString(); } catch (_) {}
    // Stamp extractor version only on successful value change (no per-run churn)
    meta.version = SCRIPT_VERSION;
  }

  return { updated: true, oldValue, newValue };
}

function mdEscape(val) {
  if (val === null || val === undefined) return String(val);
  const s = String(val);
  // Minimal, safe escapes so GitHub won’t parse as Markdown/links
  return s
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/#/g, '\\#')
    .replace(/\|/g, '\\|')
    .replace(/!/g, '\\!');
}

function injectMetaForDoc(doc, source, mode, changedFieldsMap = {}) {
  const resolvedFields = ['docId', 'docLabel', 'doi', 'href', 'resolvedHref', 'repo'];
  const resolvedStatusFields = ['active', 'latestVersion', 'superseded'];

  for (const field of Object.keys(doc)) {
    const value = doc[field];
    // Skip $meta fields themselves and any undefined values
    if (field.endsWith('$meta')) continue;
    if (value === undefined) continue;
    if (typeof value !== 'object' || Array.isArray(value)) {
      const fieldSource = resolvedFields.includes(field) ? 'resolved' : source;
      injectMeta(doc, field, fieldSource, mode, changedFieldsMap[field]);
    }
  }

  if (doc.status && typeof doc.status === 'object') {
    for (const sField of Object.keys(doc.status)) {
      if (sField.endsWith('$meta')) continue;
      const sVal = doc.status[sField];
      if (sVal === undefined || typeof sVal === 'object') continue;
      const fieldSource = resolvedStatusFields.includes(sField) ? 'resolved' : source;
      injectMeta(doc.status, sField, fieldSource, mode, changedFieldsMap[`status.${sField}`]);
    }
  }
}

const { extractFromSeedDoc, extractFromUrl } = activeProvider.parser;

// --only <ids|urls|file.json>: process just these seeds (doc IDs like RFC7595 or seed
// URLs, comma-separated, or a JSON array file), even ones on the filter list. For
// working through a backlog in batches without re-extracting everything.
function parseOnlyArg() {
  const raw = cliArgValue('--only', null);
  if (!raw) return null;
  let items = [];
  if (fs.existsSync(raw)) {
    try { items = JSON.parse(fs.readFileSync(raw, 'utf8')); } catch (e) { console.error(`❌ --only: cannot read ${raw}: ${e.message}`); process.exit(1); }
  } else {
    items = raw.split(',');
  }
  const out = (Array.isArray(items) ? items : []).map((v) => String(v || '').trim()).filter(Boolean);
  if (!out.length) { console.error('❌ --only: no doc IDs or URLs given.'); process.exit(1); }
  return out;
}
const onlyList = parseOnlyArg();
const onlyMatchesOne = (item, url) => {
  const u = String(url || '').toLowerCase().replace(/\/+$/, '');
  // a draft's registry ID names the same seed as its draft name: IETF.draft-foo-01 → draft-foo-01
  const it = String(item || '').toLowerCase().replace(/\/+$/, '').replace(/^ietf\.(?=draft-)/, '');
  if (/^https?:\/\//.test(it)) return u === it;
  const rfc = it.match(/^rfc\s*0*(\d+)$/);
  if (rfc) return new RegExp(`/rfc${rfc[1]}$`).test(u);
  return u.endsWith(`/${it}`);
};
const onlyMatches = (url) => onlyList.some((item) => onlyMatchesOne(item, url));

// Main async block
(async () => {
  //const urls = require('../input/urls.json');
  let urls = await discoverFromRootDocPage(); // already filtered via filterDiscoveredDocs()
  // --- Optional: merge in seed URLs (union) ---
  const seedPath = activeProvider.seedPath;
  const seedSet = new Set();
  let seedsAdded = 0, seedsSkipped = 0;
  if (seedPath && fs.existsSync(seedPath)) {
    try {
      const rawSeeds = JSON.parse(fs.readFileSync(seedPath, 'utf-8'));
      if (Array.isArray(rawSeeds)) {
        for (const raw of rawSeeds) {
          const seed = normalizeSeedUrl(raw);
          if (!seed) continue;
          if (onlyList && !onlyMatches(seed)) continue;
          if (!onlyList && shouldFilterUrl(seed)) {
            seedsSkipped++;
            continue;
          }
          if (!urls.includes(seed)) {
            urls.push(seed);
            seedsAdded++;
          }
          seedSet.add(seed);
        }
      }
    } catch (e) {
      console.warn(`⚠️ Failed to read/parse ${seedPath}: ${e.message}`);
    }
  }
  if (onlyList) {
    urls = urls.filter(onlyMatches);
    console.log(`🎯 --only: ${urls.length} of ${onlyList.length} requested seed(s) found (filter list bypassed).`);
    const unmatched = onlyList.filter((item) => !urls.some((u) => onlyMatchesOne(item, u)));
    if (unmatched.length) console.warn(`⚠️ --only: not in ${seedPath}: ${unmatched.join(', ')}`);
  }
  // Source of truth is the per-doc registry under src/main/data/docs/ (loaded here so the
  // provider can tell held docs from new ones before fetching).
  let existingDocs = loadAllDocs();

  // Incremental runs (provider opt-in): fetch only seeds whose source changed since the last
  // snapshot, plus new ones. --full fetches everything (after a parser change); --only always
  // fetches what it names.
  const fullRun = process.argv.includes('--full');
  if (!onlyList && !fullRun && typeof activeProvider.parser.selectSeedsToFetch === 'function') {
    const heldIds = new Set(existingDocs.map((d) => d && d.docId).filter(Boolean));
    const sel = await activeProvider.parser.selectSeedsToFetch(urls, { heldIds });
    if (sel && Array.isArray(sel.urls)) {
      console.log(`⏭️ Incremental run: ${sel.urls.length} to fetch, ${urls.length - sel.urls.length} unchanged since the last snapshot skipped${sel.note ? ` (${sel.note})` : ''}. Use --full to fetch all.`);
      urls = sel.urls;
    }
  } else if (fullRun) {
    console.log('🔁 --full: fetching every seed.');
  }

  console.log(`\n📂 Processing ${urls.length} ${activeProvider.label} URLs... (seeds added: ${seedsAdded}, seeds skipped: ${seedsSkipped})`);

  // Fetch seeds a few at a time when the provider paces its own requests per host (it sets
  // parser.fetchConcurrency; IETF: 4), so network waits overlap without raising the request
  // rate. Others fetch one at a time. MSR_FETCH_CONCURRENCY overrides. Results keep seed
  // order; progress prints every MSR_HEARTBEAT_EVERY seeds.
  const FETCH_CONCURRENCY = Math.max(1, Number(process.env.MSR_FETCH_CONCURRENCY || activeProvider.parser.fetchConcurrency || 1));
  const FETCH_BEAT_EVERY = Math.max(1, Number(process.env.MSR_HEARTBEAT_EVERY || 50));
  const fetchStarted = Date.now();
  const perSeed = new Array(urls.length);
  let nextSeed = 0, fetched = 0;
  const fetchWorker = async () => {
    while (nextSeed < urls.length) {
      const i = nextSeed++;
      const url = urls[i];
      try {
        perSeed[i] = seedSet.has(url)
          ? await extractFromSeedDoc(url)
          : await extractFromUrl(url);
      } catch (e) {
        console.error(`❌ Failed to process ${url}:`, e.message);
      }
      fetched++;
      if (fetched % FETCH_BEAT_EVERY === 0 || fetched === urls.length) {
        const mins = ((Date.now() - fetchStarted) / 60000).toFixed(1);
        logSmart(`📥 Fetched ${fetched}/${urls.length} (${Math.floor((fetched / urls.length) * 100)}%, ${mins} min)`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, urls.length) }, fetchWorker));
  const results = [];
  for (const docs of perSeed) if (Array.isArray(docs)) results.push(...docs);


  const newDocs = [];
  const updatedDocs = [];
  const skippedDocs = [];

logSmart(`\n🛠 Beginning document merge/update phase... (${results.length} documents to check)`);
let processed = 0;

for (const doc of results) {
    let hasRefChanges = false;
    let addedRefs = { normative: [], bibliographic: [] };
    let removedRefs = { normative: [], bibliographic: [] };
    let duplicateNormRemoved = false;
    let duplicateBibRemoved = false;

    // A set citation (BCP 47) becomes its member records (REF_EXPANSIONS in referencing.js).
    if (doc.references) {
      for (const t of ['normative', 'bibliographic']) {
        if (Array.isArray(doc.references[t])) doc.references[t] = [...new Set(doc.references[t].flatMap(expandRefId))];
      }
    }

    const index = existingDocs.findIndex(d => d.docId === doc.docId);
    logSmart(`  Checking ${doc.docId}...`);
    
    if (index === -1) {
      await resolveUrlAndInject(doc, 'href');
      const sourceType = doc.__inferred ? 'inferred' : 'parsed';
      attachMetaSourceUrl(doc, doc.__sourceUrl);
      attachMetaNotes(doc, doc.__metaNotes || {});
      attachMetaFlags(doc, doc.__metaFlags || {});
      attachMetaSourceUrl(doc.status, doc.__sourceUrl);
      attachMetaNotes(doc.status, buildScopedMetaNotes(doc.__metaNotes, 'status'));
      attachMetaFlags(doc.status, buildScopedMetaFlags(doc.__metaFlags, 'status'));
      attachMetaSourceUrl(doc.references, doc.__sourceUrl);
      attachMetaNotes(doc.references, buildScopedMetaNotes(doc.__metaNotes, 'references'));
      attachMetaFlags(doc.references, buildScopedMetaFlags(doc.__metaFlags, 'references'));
       if (doc.repo && !(await urlExistsNoRedirect(doc.repo))) {
        delete doc.repo;
      }
      injectMetaForDoc(doc, sourceType, 'new');
      if (doc.references) {
        // Drop empty reference arrays on new inserts so canonicalize does not
        // inject manual $meta for parser-empty placeholders.
        if (Array.isArray(doc.references.normative) && doc.references.normative.length === 0) {
          delete doc.references.normative;
          delete doc.references['normative$meta'];
        }
        if (Array.isArray(doc.references.bibliographic) && doc.references.bibliographic.length === 0) {
          delete doc.references.bibliographic;
          delete doc.references['bibliographic$meta'];
        }

        const hasNorm = Array.isArray(doc.references.normative) && doc.references.normative.length > 0;
        const hasBibl = Array.isArray(doc.references.bibliographic) && doc.references.bibliographic.length > 0;
        if (!hasNorm && !hasBibl) {
          delete doc.references;
        } else {
          if (hasNorm) injectMeta(doc.references, 'normative', sourceType, 'new', []);
          if (hasBibl) injectMeta(doc.references, 'bibliographic', sourceType, 'new', []);
        }
      }
      if (doc.revisionOf) {
        injectMeta(doc, 'revisionOf', sourceType, 'new', []);
      }
      // Only persist non-empty status arrays and their $meta; drop empties to avoid JSON noise
      const newStatusArrays = [
        { field: 'amendedBy', source: sourceType },
        { field: 'supersededBy', source: 'resolved' },
        { field: 'supersedes', source: sourceType },
        { field: 'amends', source: sourceType },
        { field: 'errataUrl', source: sourceType }
      ];
      for (const { field, source } of newStatusArrays) {
        if (!doc.status || !Array.isArray(doc.status[field])) continue;
        if (doc.status[field].length > 0) {
          injectMeta(doc.status, field, source, 'new', []);
        } else {
          delete doc.status[field];
          delete doc.status[`${field}$meta`];
        }
      }
      if (doc.status && typeof doc.status.supersededDate === 'string') {
        injectMeta(doc.status, 'supersededDate', 'resolved', 'new', null);
      }
      if (doc.status && doc.status.withdrawnNotice && doc.status['withdrawnNotice$meta'] && doc.__withdrawnNoticeSuffix) {
        // Normalize: strip any existing reachability suffix(es) before adding the current one
        const NOTE_SUFFIX_RE = /\s+—\s+(?:verified reachable|link unreachable at extraction)(?:\s+—\s+(?:verified reachable|link unreachable at extraction))*\s*$/;
        const currentNote = doc.status['withdrawnNotice$meta'].note || getMetaDefaults('parsed', 'status.withdrawnNotice').note;
        const baseNote = (currentNote || '').replace(NOTE_SUFFIX_RE, '') || getMetaDefaults('parsed', 'status.withdrawnNotice').note;
        const normalized = `${baseNote} — ${doc.__withdrawnNoticeSuffix}`;
        doc.status['withdrawnNotice$meta'].note = normalized;
      }
      logSmart(`   ➕ Adding ${doc.docId} (new document)`);
      newDocs.push(doc);
      existingDocs.push(doc);
      processed++;
      heartbeat(processed, results.length);
    } else {
      await resolveUrlAndInject(doc, 'href');
      if (doc.repo && !(await urlExistsNoRedirect(doc.repo))) {
        delete doc.repo;
      }
      const existingDoc = existingDocs[index];
      // Upstream re-renders of values we already hold (initials-form authors, trailing
      // slash, whitespace, reordered lists) are not updates.
      const keptFields = reconcileIncoming(existingDoc, doc, { keywordRules: keywordRulesFor(existingDoc.publisher || doc.publisher) });
      if (keptFields.length) logSmart(`   = ${doc.docId}: kept existing ${keptFields.join(', ')}`);
      attachMetaSourceUrl(existingDoc, doc.__sourceUrl);
      attachMetaNotes(existingDoc, doc.__metaNotes || {});
      attachMetaFlags(existingDoc, doc.__metaFlags || {});
      // Per-field source hints (manual provider) apply on update too.
      for (const key of ['__metaSources', '__metaSourceUrls']) {
        if (doc[key]) Object.defineProperty(existingDoc, key, { value: doc[key], enumerable: false, configurable: true, writable: true });
        if (doc.status && doc.status[key] && existingDoc.status) Object.defineProperty(existingDoc.status, key, { value: doc.status[key], enumerable: false, configurable: true, writable: true });
      }
      attachMetaSourceUrl(existingDoc.status, doc.__sourceUrl);
      attachMetaNotes(existingDoc.status, buildScopedMetaNotes(doc.__metaNotes, 'status'));
      attachMetaFlags(existingDoc.status, buildScopedMetaFlags(doc.__metaFlags, 'status'));
      attachMetaSourceUrl(existingDoc.references, doc.__sourceUrl);
      attachMetaNotes(existingDoc.references, buildScopedMetaNotes(doc.__metaNotes, 'references'));
      attachMetaFlags(existingDoc.references, buildScopedMetaFlags(doc.__metaFlags, 'references'));
      let changedFields = [];
      const oldValues = { ...existingDoc, status: { ...(existingDoc.status || {}) } };
      const newValues = { ...doc, status: { ...(doc.status || {}) } };
      // (after oldValues, so the PR log shows what was removed)
      // Every held keyword conformed away (all on the drop list): remove the field.
      if (doc.__clearKeywords && Array.isArray(existingDoc.keywords)) {
        delete existingDoc.keywords;
        delete existingDoc['keywords$meta'];
        changedFields.push('keywords');
      }

      const oldRefs = {
        normative: (existingDoc.references && existingDoc.references.normative) || [],
        bibliographic: (existingDoc.references && existingDoc.references.bibliographic) || []
      };
      // Orphan slugs minted for this doc in this run are only pushed into references[] after
      // the merge (orphanSlugApplyQueue); include them here so an unchanged citation list
      // isn't reported as a references change on every re-extract.
      const pendingOrphans = (type) => orphanSlugApplyQueue
        .filter((q) => q.docId === doc.docId && (q.type === 'normative' ? 'normative' : 'bibliographic') === type)
        .map((q) => q.slug);
      const withPending = (list, type) => [...new Set([...(list || []), ...pendingOrphans(type)])];
      const newRefs = {
        normative: withPending(doc.references && doc.references.normative, 'normative'),
        bibliographic: withPending(doc.references && doc.references.bibliographic, 'bibliographic')
      };

      // A list made only of orphans (RFC635: nothing resolves) has no doc.references from the
      // parser; compare it all the same, or stale orphans are never replaced and new ones pile on.
      if (doc.references || newRefs.normative.length || newRefs.bibliographic.length) {
        addedRefs = {
          normative: newRefs.normative.filter(ref => !oldRefs.normative.includes(ref)),
          bibliographic: newRefs.bibliographic.filter(ref => !oldRefs.bibliographic.includes(ref))
        };

        removedRefs = {
          normative: oldRefs.normative.filter(ref => !newRefs.normative.includes(ref)),
          bibliographic: oldRefs.bibliographic.filter(ref => !newRefs.bibliographic.includes(ref))
        };

        if (oldRefs.normative.length > new Set(oldRefs.normative).size) {
          duplicateNormRemoved = true;
        }

        if (oldRefs.bibliographic.length > new Set(oldRefs.bibliographic).size) {
          duplicateBibRemoved = true;
        }

        if (duplicateNormRemoved || duplicateBibRemoved) {
          if (!changedFields.includes('references')) {
            changedFields.push('references');
          }
        }

        hasRefChanges =
          addedRefs.normative.length > 0 || addedRefs.bibliographic.length > 0 ||
          removedRefs.normative.length > 0 || removedRefs.bibliographic.length > 0;

        if (hasRefChanges && !changedFields.includes('references')) {
          changedFields.push('references');
        }

        const normChanged = refsAreDifferent(newRefs.normative, oldRefs.normative);
        const biblChanged = refsAreDifferent(newRefs.bibliographic, oldRefs.bibliographic);
        const refsChanged = normChanged || biblChanged;

        if (refsChanged) {
          const hasNormNew = Array.isArray(newRefs.normative) && newRefs.normative.length > 0;
          const hasBiblNew = Array.isArray(newRefs.bibliographic) && newRefs.bibliographic.length > 0;

          const fieldSource = doc.__inferred ? 'inferred' : 'parsed';

          if (!hasNormNew && !hasBiblNew) {
            // Guarded delete of entire references object
            if (canUpdateFieldWithMetaGuard(existingDoc, 'references')) {
              delete existingDoc.references;
              delete newValues.references;
            }
          } else {
            // Ensure container
            if (!existingDoc.references) existingDoc.references = {};
            attachMetaSourceUrl(existingDoc.references, doc.__sourceUrl);
            attachMetaNotes(existingDoc.references, buildScopedMetaNotes(doc.__metaNotes, 'references'));
            attachMetaFlags(existingDoc.references, buildScopedMetaFlags(doc.__metaFlags, 'references'));

            if (hasNormNew && normChanged) {
              const resNorm = updateFieldGuarded(existingDoc, 'references.normative', newRefs.normative, { incomingSource: fieldSource, log: true });
              if (resNorm.updated) {
                if (!newValues.references) newValues.references = {};
                newValues.references.normative = newRefs.normative;
                injectMeta(existingDoc.references, 'normative', fieldSource, 'update', oldRefs.normative || []);
              }
            } else if (!hasNormNew && Array.isArray(oldRefs.normative)) {
              if (canUpdateFieldWithMetaGuard(existingDoc, 'references.normative')) {
                delete existingDoc.references.normative;
                delete existingDoc.references['normative$meta'];
              }
            }

            if (hasBiblNew && biblChanged) {
              const resBibl = updateFieldGuarded(existingDoc, 'references.bibliographic', newRefs.bibliographic, { incomingSource: fieldSource, log: true });
              if (resBibl.updated) {
                if (!newValues.references) newValues.references = {};
                newValues.references.bibliographic = newRefs.bibliographic;
                injectMeta(existingDoc.references, 'bibliographic', fieldSource, 'update', oldRefs.bibliographic || []);
              }
            } else if (!hasBiblNew && Array.isArray(oldRefs.bibliographic)) {
              if (canUpdateFieldWithMetaGuard(existingDoc, 'references.bibliographic')) {
                delete existingDoc.references.bibliographic;
                delete existingDoc.references['bibliographic$meta'];
              }
            }

            // Clean container if both arrays gone
            const hasAny =
              (existingDoc.references && Array.isArray(existingDoc.references.normative) && existingDoc.references.normative.length) ||
              (existingDoc.references && Array.isArray(existingDoc.references.bibliographic) && existingDoc.references.bibliographic.length);
            if (!hasAny) {
              if (canUpdateFieldWithMetaGuard(existingDoc, 'references')) {
                delete existingDoc.references;
                delete newValues.references;
              }
            }
          }
        }
      }

      // Update document fields if there are changes
      for (const key of Object.keys(doc)) {
        const oldVal = oldValues[key];
        const newVal = doc[key];
        const isEqual = typeof newVal === 'object'
          ? stableStringify(oldVal) === stableStringify(newVal)
          : oldVal === newVal;

        if (!isEqual) {
          if (key === 'references') {
            continue; 
          }

          const resolvedFields = ['docId', 'docLabel', 'doi', 'href', 'resolvedHref', 'repo'];
          const resolvedStatusFields = ['active', 'latestVersion', 'superseded'];

          if (key === 'status') {
            if (!existingDoc.status || typeof existingDoc.status !== 'object') {
              existingDoc.status = {};
            }
            attachMetaSourceUrl(existingDoc.status, doc.__sourceUrl);
            attachMetaNotes(existingDoc.status, buildScopedMetaNotes(doc.__metaNotes, 'status'));
            attachMetaFlags(existingDoc.status, buildScopedMetaFlags(doc.__metaFlags, 'status'));

            const statusFields = [
              'active',
              'latestVersion',
              'superseded',
              'stage',
              'state',
              'stabilized',
              'stabilizedDate',
              'withdrawn',
              'withdrawnDate',
              'withdrawnNotice',
              'amended',
              'amendedDate',
              'draft',
              'publicCd',
              'reaffirmed',
              'reaffirmDate',
              'unknown',
              'statusNote',
              'placeholder',
              'errataExist',
              'supersededDate',
              'versionless'
            ];
            for (const field of statusFields) {
              if (newVal[field] !== undefined) {
                const oldStatusVal = existingDoc.status[field];
                // A manual record's own metaSources ("status.<field>") win over the default.
                const declared = doc.status && doc.status.__metaSources && doc.status.__metaSources[field];
                const fieldSource = declared || (resolvedStatusFields.includes(field) ? 'resolved' : 'parsed');
                const res = updateFieldGuarded(existingDoc, `status.${field}`, newVal[field], { incomingSource: fieldSource, log: true });
                if (res.updated) {
                  injectMeta(existingDoc.status, field, fieldSource, 'update', oldStatusVal);
                  if (!changedFields.includes('status')) changedFields.push('status');
                }
              }
            }
            // Handle amendedBy (array) separately
            if (Array.isArray(newVal.amendedBy)) {
              const oldAB = Array.isArray(oldValues?.status?.amendedBy) ? oldValues.status.amendedBy : [];
              const newAB = newVal.amendedBy;
              const same = JSON.stringify(oldAB) === JSON.stringify(newAB);
              if (!same) {
                if (newAB.length > 0) {
                  const resAB = updateFieldGuarded(existingDoc, 'status.amendedBy', newAB, { incomingSource: 'parsed', log: true });
                  if (resAB.updated) {
                    injectMeta(existingDoc.status, 'amendedBy', 'parsed', 'update', oldAB);
                    if (!changedFields.includes('status')) changedFields.push('status');
                  }
                } else {
                  if (canUpdateFieldWithMetaGuard(existingDoc, 'status.amendedBy')) {
                    delete existingDoc.status.amendedBy;
                    delete existingDoc.status['amendedBy$meta'];
                    if (!changedFields.includes('status')) changedFields.push('status');
                  }
                }
              }
            }

            const statusArrayFields = [
              { field: 'supersededBy', source: 'resolved' },
              { field: 'supersedes', source: 'parsed' },
              { field: 'amends', source: 'parsed' },
              { field: 'errataUrl', source: 'parsed' }
            ];
            for (const { field, source } of statusArrayFields) {
              if (!Array.isArray(newVal[field])) continue;
              const oldArr = Array.isArray(oldValues?.status?.[field]) ? oldValues.status[field] : [];
              const newArr = newVal[field];
              const sameArr = JSON.stringify(oldArr) === JSON.stringify(newArr);
              if (sameArr) continue;

              if (newArr.length > 0) {
                const resArr = updateFieldGuarded(existingDoc, `status.${field}`, newArr, { incomingSource: source, log: true });
                if (resArr.updated) {
                  injectMeta(existingDoc.status, field, source, 'update', oldArr);
                  if (!changedFields.includes('status')) changedFields.push('status');
                }
              } else if (canUpdateFieldWithMetaGuard(existingDoc, `status.${field}`)) {
                delete existingDoc.status[field];
                delete existingDoc.status[`${field}$meta`];
                if (!changedFields.includes('status')) changedFields.push('status');
              }
            }
            const newWN = newVal.withdrawnNotice;
            const oldWN = oldValues?.status?.withdrawnNotice;
            if (newWN !== undefined) {
              // Only modify meta when the base field actually changes (to avoid PR noise)
              if (newWN !== oldWN) {
                if (!existingDoc.status['withdrawnNotice$meta']) {
                  injectMeta(existingDoc.status, 'withdrawnNotice', 'parsed', 'update', oldWN);
                }
                if (doc.__withdrawnNoticeSuffix) {
                  // Normalize: remove any trailing reachability suffix(es) and then add the current one exactly once
                  const NOTE_SUFFIX_RE = /\s+—\s+(?:verified reachable|link unreachable at extraction)(?:\s+—\s+(?:verified reachable|link unreachable at extraction))*\s*$/;
                  const currentNote = existingDoc.status['withdrawnNotice$meta'].note || getMetaDefaults('parsed', 'status.withdrawnNotice').note;
                  const baseNote = (currentNote || '').replace(NOTE_SUFFIX_RE, '') || getMetaDefaults('parsed', 'status.withdrawnNotice').note;
                  const normalized = `${baseNote} — ${doc.__withdrawnNoticeSuffix}`;
                  if (existingDoc.status['withdrawnNotice$meta'].note !== normalized) {
                    existingDoc.status['withdrawnNotice$meta'].note = normalized;
                  }
                }
                if (!changedFields.includes('status')) changedFields.push('status');
              }
            }
          } else if (key === 'revisionOf') {
            const oldList = Array.isArray(oldVal) ? oldVal.map(String) : [];
            const newList = Array.isArray(newVal) ? newVal.map(String) : [];

            // Merge and dedupe
            const merged = Array.from(new Set([...oldList, ...newList]));

            if (JSON.stringify(merged) !== JSON.stringify(oldList)) {
              const fieldSource = doc.__inferred ? 'inferred' : 'parsed';
              const resRev = updateFieldGuarded(existingDoc, key, merged, { incomingSource: fieldSource, log: true });
              if (resRev.updated) {
                newValues[key] = merged;
                injectMeta(existingDoc, key, fieldSource, 'update', oldList);
                changedFields.push(key);
              }
            }

            newValues[key] = existingDoc[key];

          } else {
            const fieldSource = resolvedFields.includes(key) ? 'resolved' : 'parsed';
            const resGen = updateFieldGuarded(existingDoc, key, newVal, { incomingSource: fieldSource, log: true });
            if (resGen.updated) {
              injectMeta(existingDoc, key, fieldSource, 'update', oldVal);
              changedFields.push(key);
            }
          }
        }
      }
      
      if (
        changedFields.length > 0 ||
        hasRefChanges ||
        duplicateNormRemoved ||
        duplicateBibRemoved
      ) {
        logSmart(`   ↻ Updating ${doc.docId} (fields: ${changedFields.length ? changedFields.join(', ') : 'references only'})`);
        updatedDocs.push({
          docId: doc.docId,
          href: existingDoc.href,
          resolvedHref: existingDoc.resolvedHref,
          fields: changedFields,
          addedRefs: {
            normative: [...addedRefs.normative],
            bibliographic: [...addedRefs.bibliographic]
          },
          removedRefs: {
            normative: [...removedRefs.normative],
            bibliographic: [...removedRefs.bibliographic]
          },
          duplicateNormRemoved,
          duplicateBibRemoved,
          oldValues,
          newValues
        });
        processed++;
        heartbeat(processed, results.length);
      } else {
        logSmart(`   ⤼ Skipped duplicate document`);
        skippedDocs.push(doc.docId);
        processed++;
        heartbeat(processed, results.length);
      }
    }
  }
  
  logSmart(`\n✅ Merge/update phase complete — processed ${processed}/${results.length}`);

  // Keep the in-memory array sorted for the MRI consumers below.
  existingDocs.sort((a, b) => a.docId.localeCompare(b.docId));

  // Drain the orphan-slug queue: push each minted slug into its source doc's
  // references[<type>] array, and mark the doc as touched so it gets saved.
  // This makes sure docs cite their freshly-minted MRI orphans before the
  // post-extract prune runs (otherwise the prune would drop the orphans
  // because the source doc has no references[] entry pointing at them).
  let orphanCitationsAdded = 0;
  const orphanForceTouched = new Set();
  for (const { docId, slug, type } of orphanSlugApplyQueue) {
    const doc = existingDocs.find((d) => d && d.docId === docId);
    if (!doc) continue;
    doc.references = doc.references || {};
    const bucket = type === 'normative' ? 'normative' : 'bibliographic';
    doc.references[bucket] = doc.references[bucket] || [];
    if (!doc.references[bucket].includes(slug)) {
      doc.references[bucket].push(slug);
      orphanCitationsAdded += 1;
      orphanForceTouched.add(docId);
    }
    // A list made only of these (RFC678: two orphans, nothing resolved) has no $meta
    // from the merge; write it here rather than leave canonicalize to inject a
    // "manual" default.
    if (!doc.references[`${bucket}$meta`]) {
      doc.references[`${bucket}$meta`] = {
        confidence: 'medium',
        note: 'Citations without a standard ID, kept as MRI orphan refs (or resolved once the reference label was stripped)',
        originalValue: null,
        source: 'parsed',
        sourceUrl: doc.__sourceUrl || doc.resolvedHref || doc.href || null,
        updated: new Date().toISOString(),
        version: SCRIPT_VERSION
      };
    }
  }
  if (orphanCitationsAdded > 0) {
    console.log(`🔗 Cited ${orphanCitationsAdded} reference(s) recovered from unparsed citations (orphan slugs, or IDs that resolved once the label was stripped) in ${orphanForceTouched.size} source doc(s).`);
  }

  // Persist only the docs this run touched, each to its own shard file.
  // saveDoc() re-homes a doc whose publisher/docType/docId changed.
  const touchedIds = new Set([
    ...newDocs.map(d => d.docId),
    ...updatedDocs.map(u => u.docId),
    ...orphanForceTouched,
  ]);
  let savedCount = 0;
  for (const d of existingDocs) {
    if (touchedIds.has(d.docId)) {
      saveDoc(d);
      savedCount++;
    }
  }
  console.log(`💾 Wrote ${savedCount} per-doc registry file(s).`);

  // Keep the raw source the run parsed alongside the data it changed (provider opt-in).
  // Not on an --only run: it fetched just the listed seeds, so a newer snapshot would hide
  // index changes to RFCs it skipped from the next incremental run.
  if (!onlyList && (newDocs.length || updatedDocs.length) && typeof activeProvider.parser.persistSourceSnapshots === 'function') {
    try {
      for (const p of activeProvider.parser.persistSourceSnapshots()) console.log(`🗄️ Saved source snapshot: ${p}`);
    } catch (e) {
      console.warn(`⚠️ Source snapshot save failed: ${e.message}`);
    }
  }

  console.log(`✅ Added ${newDocs.length} new documents.`);
  console.log(`🔁 Updated ${updatedDocs.length} documents.`);
  if (skippedDocs.length > 0) {
    console.log(`⚠️ Skipped ${skippedDocs.length} duplicate document(s):`);
    skippedDocs.forEach(docId => {
      console.log(`- ${docId}`);
    });
  }

  // Keep MRI variants aligned with current documents truth during extract runs,
  // so extract-time sightings do not create transient entries later pruned by
  // buildMasterReferenceIndex.
  try {
    const sightIdx = buildMriSightingIndexFromDocs(existingDocs);
    const pr = mriPruneToSightings(sightIdx, { removeEmptyRefs: true });
    if ((pr.removedVariants || 0) > 0 || (pr.removedRefs || 0) > 0 || (pr.removedOrphans || 0) > 0) {
      console.log(`🧹 MRI prune during extract: -${pr.removedVariants || 0} variants, -${pr.removedRefs || 0} refs, -${pr.removedOrphans || 0} orphans`);
      for (const r of pr.removed || []) console.log(`   - ${r}`);
    }
  } catch (e) {
    console.warn(`⚠️ MRI prune during extract failed: ${e.message}`);
  }

  const formatBadRefText = (raw) => citeWithoutLabel(raw);

  const toBadRefItem = (ref) => ({
    provider: providerKey,
    docId: String(ref.docId || '').trim(),
    type: String(ref.type || '').trim(),
    cite: formatBadRefText(ref.refText),
    href: String(ref.href || '').trim(),
    orphanStatus: ref.orphanStatus || 'unrecorded',
    slug: ref.slug || null
  });
  const shouldKeepBadRefItem = (item) => {
    const cite = String(item.cite || '').trim();
    const href = String(item.href || '').trim();
    if (!cite && !href) return false;
    if (item.orphanStatus === 'non-citation' || isNonCitationLine(cite)) return false;
    // Final guard: if a citation is now resolvable (by parser or refMap mapping),
    // do not emit/persist it as unparseable.
    try {
      if (parseRefId(cite, href)) return false;
    } catch {}
    try {
      if (mapRefByCite(cite)) return false;
    } catch {}
    return true;
  };
  const filteredBadRefItems = badRefs.map(toBadRefItem).filter(shouldKeepBadRefItem);
  // A citation without a standard ID is an orphan ref, not a failure. Report the orphans
  // this run created; count the ones already in the MRI; "unparseable" is only what
  // couldn't be recorded at all.
  const dedupeBySlug = (items) => {
    const seen = new Set();
    return items.filter((i) => { const k = i.slug || `${i.docId}|${i.cite}`; if (seen.has(k)) return false; seen.add(k); return true; });
  };
  const newOrphanItems = dedupeBySlug(filteredBadRefItems.filter((i) => i.orphanStatus === 'new'));
  const existingOrphanCount = dedupeBySlug(filteredBadRefItems.filter((i) => i.orphanStatus === 'existing')).length;
  const unrecordedItems = filteredBadRefItems.filter((i) => i.orphanStatus === 'unrecorded');
  const refItemLines = (ref) => [
    `- From ${ref.docId} (${ref.type})${ref.slug ? ` → \`${ref.slug}\`` : ''}:`,
    `  - cite: ${ref.cite}`,
    ...(ref.href ? [`  - href: ${ref.href}`] : [])
  ];
  const orphanReportLines = (cap = Infinity) => {
    const lines = [];
    if (newOrphanItems.length) {
      lines.push(`### 🆕 New orphan refs (${newOrphanItems.length}) — citations without a standard ID:\n`);
      newOrphanItems.slice(0, cap).forEach((ref) => lines.push(...refItemLines(ref)));
      if (newOrphanItems.length > cap) lines.push(`…and ${newOrphanItems.length - cap} more — [full list here](${DETAILS_DIFF_TOKEN})`);
      lines.push('');
    }
    if (existingOrphanCount) {
      lines.push(`ℹ️ ${existingOrphanCount} orphan ref(s) already in the MRI were seen again (not listed).`);
      lines.push('');
    }
    if (unrecordedItems.length) {
      lines.push(`### 🚫 Unparseable references (${unrecordedItems.length}) — not recorded:\n`);
      unrecordedItems.forEach((ref) => lines.push(...refItemLines(ref)));
      lines.push('');
    }
    return lines;
  };

  for (const line of orphanReportLines()) console.log(line);
  // The legacy `src/main/reports/badRefs.latest.json` persistence is gone.
  // Unparseable refs are now first-class entries in MRI keyed by source-
  // anchored slugs (`orphan/<docId>/<suffix>`), populated via the
  // `mriRecordSighting` call inside the `onBadRefs` callback above. The MRI
  // is the live source of truth — no merge-with-existing dance, no per-
  // provider sidecar, no stale-by-day-2 report.

  if (newDocs.length === 0 && updatedDocs.length === 0) {
  // Consider MRI-only updates: flush first
  let mriRes = { wrote: false };
  try {
    mriRes = mriFlush({ force: false }) || { wrote: false };
  } catch (e) {
    console.warn(`⚠️ MRI flush check failed: ${e.message}`);
  }

  if (!mriRes.wrote) {
    console.log('\nℹ️ No new or updated documents — skipping PR creation.');
    process.exit(0);
  } else {
    // Minimal PR log note; PR creation continues
    try {

      _mriPreFlushed = true;
      _mriPreFlushResult = mriRes;
    } catch (e) {
      console.warn(`⚠️ Failed to append MRI update to PR log: ${e.message}`);
    }
  }
}

  // --- PR log summary capping and full details file creation ---

  // Helper to slice with remainder count
  function sliceWithRemainder(arr, max) {
    return { shown: arr.slice(0, max), hidden: Math.max(0, arr.length - max) };
  }

  // NEW: placeholder token that the workflow will replace with the PR /files#diff-<blob> link
  const DETAILS_DIFF_TOKEN = '__PR_DETAILS_DIFF_LINK__';

  // docId linked to the href the extract picked up, so a click checks it; resolvedHref only if there is none
  function docLink(doc) {
    const url = [doc.href, doc.resolvedHref].find((u) => /^https?:\/\//i.test(u || ''));
    if (!url) return doc.docId;
    return `[${doc.docId}](${url.replace(/[()<>\s]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))})`;
  }

  // Format full details for Added
  function formatAddedDocFull(doc) {
    return `- ${docLink(doc)}`;
  }
  // Format full details for Updated
  function formatUpdatedDocFull(doc) {
    const lines = [`#### ${docLink(doc)} (updated fields: ${doc.fields.join(', ')})`];

    // Log field updates with old and new values
    doc.fields.forEach(field => {
      const oldVal = doc.oldValues[field];
      const newVal = doc.newValues[field];
      const formatVal = (val) => {
        if (val === undefined) return '`undefined`';
        if (val === null) return '`null`';
        if (typeof val === 'object') return '`' + mdEscape(JSON.stringify(val)) + '`';
        return '`' + mdEscape(String(val)) + '`';
      };

      if (field === 'status') {
        const oldStatus = doc.oldValues.status || {};
        const newStatus = doc.newValues.status || {};
        const statusFields = [
          'active',
          'latestVersion',
          'superseded',
          'stage',
          'state',
          'stabilized',
          'withdrawn',
          'withdrawnNotice',
          'amended',
          'supersededDate'
        ];
        const diffs = statusFields
          .filter(k => oldStatus[k] !== newStatus[k])
          .map(k => `${k}: ${formatVal(oldStatus[k])} → ${formatVal(newStatus[k])}`);
        // Also report amendedBy (array) changes
        const oldAB = Array.isArray(oldStatus.amendedBy) ? oldStatus.amendedBy : [];
        const newAB = Array.isArray(newStatus.amendedBy) ? newStatus.amendedBy : [];
        const amendedByChanged = JSON.stringify(oldAB) !== JSON.stringify(newAB);
        if (amendedByChanged) {
          diffs.push(`amendedBy: ${formatVal(oldAB)} → ${formatVal(newAB)}`);
        }
        // Also report supersededBy (array) changes
        const oldSB = Array.isArray(oldStatus.supersededBy) ? oldStatus.supersededBy : [];
        const newSB = Array.isArray(newStatus.supersededBy) ? newStatus.supersededBy : [];
        const supersededByChanged = JSON.stringify(oldSB) !== JSON.stringify(newSB);
        if (supersededByChanged) {
          diffs.push(`supersededBy: ${formatVal(oldSB)} → ${formatVal(newSB)}`);
        }
        if (diffs.length > 0) lines.push(`  - status changed: \r\n${diffs.join('\r\n')}`);
      } else if (field === 'revisionOf') {
        lines.push(`  - revisionOf changed: ${formatVal(oldVal || [])} → ${formatVal(newVal || [])}`);
      } else if (field === 'references') {
        // skip — refs summarized below
      } else {
        lines.push(`  - ${field}: ${formatVal(oldVal)} → ${formatVal(newVal)}`);
      }
    });

    // Added references
    const norm = doc.addedRefs.normative;
    const bibl = doc.addedRefs.bibliographic;
    if (norm.length || bibl.length) {
    if (norm.length) lines.push(`  - ➕ Normative Ref(s) added:\r\n ${norm.join('\r')}`);
    if (bibl.length) lines.push(`  - ➕ Bibliographic Ref(s) added:\r\n ${bibl.join('\r')}`);
    }

    // Removed references
    if (doc.removedRefs.normative.length) lines.push(`  - ➖ Normative Ref(s) removed:\r\n ${doc.removedRefs.normative.join('\r')}`);
    if (doc.removedRefs.bibliographic.length) lines.push(`  - ➖ Bibliographic Ref(s) removed:\r\n ${doc.removedRefs.bibliographic.join('\r')}`);

    if (doc.duplicateNormRemoved || doc.duplicateBibRemoved) {
      const types = [];
      if (doc.duplicateNormRemoved) types.push('normative');
      if (doc.duplicateBibRemoved) types.push('bibliographic');
      lines.push(`  - 🔄 Duplicate ${types.join('/')} reference(s) removed`);
    }
    return lines.join('\n');
  }

  // Prepare full details lines
  const fullDetailsLines = [];
  fullDetailsLines.push(`### 🆕 Added ${newDocs.length} new document(s):`);
  fullDetailsLines.push(...newDocs.map(formatAddedDocFull));
  fullDetailsLines.push('');
  fullDetailsLines.push(`### 🔁 Updated ${updatedDocs.length} existing document(s):`);
  updatedDocs.forEach(doc => {
    fullDetailsLines.push(formatUpdatedDocFull(doc));
  });
  fullDetailsLines.push('');
  fullDetailsLines.push(`### ⚠️ Skipped ${skippedDocs.length} duplicate(s)`);
  skippedDocs.forEach(docId => {
    fullDetailsLines.push(`- ${docId}`);
  });
  fullDetailsLines.push('');
  fullDetailsLines.push(...orphanReportLines());

  // Write full details file
  fs.mkdirSync('src/main/logs/extract-runs', { recursive: true });
  fs.writeFileSync(fullDetailsPath, fullDetailsLines.join('\n'));

  // Cap summary for PR log
  const MAX_SUMMARY = 20;
  const addedSlice = sliceWithRemainder(newDocs, MAX_SUMMARY);
  const updatedSlice = sliceWithRemainder(updatedDocs, MAX_SUMMARY);

  // Build PR body lines — use TOKEN for the link target
  const prLines = [];
  prLines.push(`### 🆕 Added ${newDocs.length} new document(s):`);
  prLines.push(...addedSlice.shown.map(formatAddedDocFull));
  if (addedSlice.hidden > 0) {
    prLines.push(`…and ${addedSlice.hidden} more — [full list here](${DETAILS_DIFF_TOKEN})`);
  }
  prLines.push('');
  prLines.push(`### 🔁 Updated ${updatedDocs.length} existing document(s):`);
  updatedSlice.shown.forEach(doc => {
    prLines.push(formatUpdatedDocFull(doc));
  });
  if (updatedSlice.hidden > 0) {
    prLines.push(`…and ${updatedSlice.hidden} more — [full list here](${DETAILS_DIFF_TOKEN})`);
  }
  prLines.push('');
  prLines.push(`### ⚠️ Skipped ${skippedDocs.length} duplicate(s)`);
  prLines.push('');
  prLines.push(...orphanReportLines(MAX_SUMMARY));

  fs.writeFileSync(prLogPath, prLines.join('\n'));
  console.log(`\n📄 PR log updated: ${prLogPath}`);
  console.log(`📄 Full PR log details saved: ${fullDetailsPath}`);
  console.log(`🔗 Full details (raw): ${detailsFileRawUrl}`);

})();
