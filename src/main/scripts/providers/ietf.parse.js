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

const fs = require('fs');
const path = require('path');
const { splitAndNormalizeKeywords } = require('../utils/keyword.normalize');
const { loadKeywordDecisions, loadControlledKeywords } = require('../../lib/keywordConform');
const { joinPhrases, conformHeld } = require('../utils/reconcileIncoming');

// XMLDSig/XMLENC element names that show up as keywords in the RFC index XML.
// Kept here (not in the global ACRONYM_MAP) because they're IETF-corpus jargon —
// not real subject keywords. `signturemethod` is the legacy typo in the RFC
// source itself; mapping it to the corrected `SignatureMethod` form fixes it on
// import while letting the registry's `originalValue` $meta preserve the source.
const IETF_ACRONYMS = new Map([
  ['agreementmethod', 'AgreementMethod'],
  ['digestmethod', 'DigestMethod'],
  ['encryptionmethod', 'EncryptionMethod'],
  ['keyderivationmethod', 'KeyDerivationMethod'],
  ['keyinfo', 'KeyInfo'],
  ['nntp', 'NNTP'],
  ['tls', 'TLS'],
  ['dtls', 'DTLS'],
  ['ecn', 'ECN'],
  ['idn', 'IDN'],
  ['idna', 'IDNA'],
  ['rsa', 'RSA'],
  ['subjectpublickeyinfo', 'SubjectPublicKeyInfo'],
  ['ws', 'WS'],
  ['wss', 'WSS'],
  // Lowercase joiners inside multi-word index keywords ("Internet of Things", "CoAP in Browsers")
  ['of', 'of'],
  ['in', 'in'],
  ['signaturemethod', 'SignatureMethod'],
  ['signturemethod', 'SignatureMethod'],
]);

function createIetfParser(deps) {
  const {
    axios,
    cheerio,
    dayjs,
    extractRefs,
    mapRefByCite,
    withNoCache,
    NO_CACHE_HEADERS,
    onBadRefs
  } = deps;

  function cleanUrl(u) {
    try {
      const url = new URL(u);
      url.protocol = 'https:';
      url.hash = '';
      url.search = '';
      let s = url.toString();
      const fileLike = /\/[^/]+\.[A-Za-z0-9]{1,8}$/.test(url.pathname || '');
      if (fileLike) {
        s = s.replace(/\/$/, '');
      } else if (!s.endsWith('/')) {
        s += '/';
      }
      return s;
    } catch {
      return String(u || '').trim();
    }
  }

  const docIdMapPath = path.resolve(process.cwd(), 'src/main/input/docIdMap.ietf.json');
  // Snapshot of the index the run parsed. Read as the offline fallback; rewritten by
  // persistSourceSnapshots() only when a run changes registry docs, so each data PR
  // carries the index it was built from.
  const rfcIndexCachePath = path.resolve(process.cwd(), 'src/main/input/sources/ietf/rfc-index.xml');
  const RFC_INDEX_URL = 'https://www.rfc-editor.org/rfc-index.xml';
  let rfcIndexMapPromise = null;
  let rfcIndexLiveXml = null;
  // Incremental runs: RFCs whose index entry changed since the snapshot (selectSeedsToFetch),
  // and RFCs this run extracted. The snapshot only moves on when every changed RFC came through,
  // so a failed fetch is retried next run instead of being hidden by the newer snapshot.
  let changedRfcs = null;
  const extractedRfcs = new Set();
  // RFC index XML/XSD mapping contract (https://www.rfc-editor.org/rfc-index.xsd; a copy is kept at
  // src/main/input/sources/ietf/rfc-index.xsd — last schema change 2026-04-01, 5-digit numbers).
  // status:
  // - required: expected from index for valid RFC entries and should be present.
  // - optional: parsed when available; not guaranteed.
  // - ignored: currently not mapped into documents.json (tracked here explicitly).
  const RFC_INDEX_FIELD_MAP = Object.freeze({
    'doc-id': { status: 'required', target: 'docId/docNumber' },
    title: { status: 'required', target: 'docTitle' },
    author: { status: 'required', target: 'authors[]' },
    date: { status: 'required', target: 'publicationDate' },
    format: { status: 'optional', target: 'ignored (for now)' },
    'page-count': { status: 'optional', target: 'pages' },
    keywords: { status: 'optional', target: 'keywords[]' },
    abstract: { status: 'optional', target: 'abstract' },
    draft: { status: 'optional', target: 'ignored (for now)' },
    notes: { status: 'optional', target: 'ignored (for now)' },
    obsoletes: { status: 'optional', target: 'status.supersedes[]' },
    'obsoleted-by': { status: 'optional', target: 'status.supersededBy[]' },
    updates: { status: 'optional', target: 'status.amends[]' },
    'updated-by': { status: 'optional', target: 'status.amendedBy[]' },
    'is-also': { status: 'optional', target: 'ignored (for now)' },
    'see-also': { status: 'optional', target: 'ignored (for now)' },
    'current-status': { status: 'required', target: 'status.statusNote (fallback)' },
    'publication-status': { status: 'required', target: 'status.statusNote (preferred)' },
    stream: { status: 'optional', target: 'ignored (for now)' },
    area: { status: 'optional', target: 'ignored (for now)' },
    wg_acronym: { status: 'optional', target: 'ignored (for now)' },
    'errata-url': { status: 'optional', target: 'status.errataUrl[]' },
    doi: { status: 'optional', target: 'doi/href' }
  });
  const docIdMap = (() => {
    try {
      if (!fs.existsSync(docIdMapPath)) return {};
      const raw = JSON.parse(fs.readFileSync(docIdMapPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const out = {};
      for (const [k, v] of Object.entries(raw)) {
        const key = cleanUrl(k);
        const val = String(v || '').trim();
        if (key && val) out[key] = val;
      }
      return out;
    } catch {
      return {};
    }
  })();

  function extractRfcNumber(value) {
    // A draft's name can contain an RFC number ("draft-ietf-netmod-rfc8022bis-11",
    // "draft-ietf-tls-rfc8446bis-03"): that is the draft, not the RFC.
    if (/(?:^|\/)draft-/i.test(String(value || ''))) return null;
    const m = String(value || '').match(/rfc[-\s\/]?(\d{1,5})(?![a-z0-9])/i);
    return m ? m[1] : null;
  }

  function text($, sel) {
    const t = $(sel).first().text();
    return t ? String(t).trim() : '';
  }

  function safeText($, sel) {
    if (!$) return '';
    return text($, sel);
  }

  function metaList($, name) {
    return $(`meta[name="${name}"]`)
      .map((_, el) => ($(el).attr('content') || '').trim())
      .get()
      .filter(Boolean);
  }

  function textList($, sel) {
    if (!$) return [];
    return $(sel)
      .map((_, el) => ($(el).text() || '').trim())
      .get()
      .filter(Boolean);
  }

  function cleanAuthorName(value) {
    const s = String(value || '')
      .replace(/\s+/g, ' ')
      .replace(/,\s*(Ed|Editor)\.?$/i, '')
      .trim();
    return s || '';
  }

  function cleanAbstractText(value) {
    const s = String(value || '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return s || '';
  }

  // The shared keyword folds and drops (keywordDecisions.json) apply to IETF terms too,
  // so the index's "internet of things" lands on the controlled "IoT" like SMPTE's does,
  // and contentless index words ("values", "implementations") are left out.
  let keywordRules = null;
  function keywordDecisions() {
    if (!keywordRules) {
      try {
        const d = loadKeywordDecisions();
        keywordRules = {
          folds: new Map(Object.entries(d.folds || {}).map(([k, v]) => [k.toLowerCase(), v])),
          drops: new Set((d.drops || []).map((x) => String(typeof x === 'string' ? x : x.term || '').toLowerCase())),
          splits: new Map(Object.entries(d.splits || {}).map(([k, v]) => [k.toLowerCase(), v])),
          vocab: new Map()
        };
        // IETF's own folds win over the shared ones ("IAB" → Internet Architecture Board).
        for (const [k, v] of Object.entries((d.publisherFolds || {}).IETF || {})) keywordRules.folds.set(k.toLowerCase(), v);
        // A term already in controlledKeywords.json takes that casing ("MAIL" → "Mail").
        try {
          for (const k of loadControlledKeywords()) keywordRules.vocab.set(String(k).toLowerCase(), k);
        } catch {}
      } catch {
        keywordRules = { folds: new Map(), drops: new Set(), splits: new Map(), vocab: new Map() };
      }
    }
    return keywordRules;
  }

  function foldKeyword(kw) {
    const { folds, vocab } = keywordDecisions();
    const folded = folds.get(String(kw).toLowerCase()) || kw;
    return vocab.get(String(folded).toLowerCase()) || folded;
  }

  function isDroppedKeyword(kw) {
    return keywordDecisions().drops.has(String(kw).toLowerCase());
  }

  // The index's own casing is deliberate when a word has capitals past its first
  // letter (BOOTP, TLSv1.0, IPv6, WebSocket, PKIX) or is a version ("PKCS #1 v1.5");
  // the normalizer would title-case them ("Bootp", "Ipv6", "V1.5"). Keep those words
  // as written. "(MTU)" listed on its own loses the parentheses.
  function splitKeywordValues(values = []) {
    const acronyms = new Map(IETF_ACRONYMS);
    // A list tail the index kept as its own keyword ("and URN") loses the conjunction.
    const cleaned = values.map((v) => String(v || '').trim()
      .replace(/^\((.+)\)$/, '$1')
      .replace(/^(?:and|or)\s+/i, ''));
    for (const v of cleaned) {
      for (const word of v.split(/[\s;,]+/)) {
        // Capitals past the first letter (BOOTP, IPv6), or a version token ("v1.5").
        const keep = /[A-Z]/.test(word.slice(1)) || /^v\d+(?:\.\d+)*$/.test(word);
        if (keep && !acronyms.has(word.toLowerCase())) acronyms.set(word.toLowerCase(), word);
      }
    }
    // "Authentication Integrity" → Authentication, Integrity (keywordDecisions splits)
    const splitTerms = (kw) => keywordDecisions().splits.get(String(kw).toLowerCase()) || [kw];
    // The index sometimes lists a phrase as one-word keywords; rejoin known phrases first.
    const joined = joinPhrases(splitAndNormalizeKeywords(cleaned, acronyms), keywordDecisions());
    const out = unique(joined.flatMap(splitTerms).filter((kw) => !isDroppedKeyword(kw)).map(foldKeyword));
    // Settle the list the way a held list is conformed on the next run, so it doesn't
    // re-shuffle then ("Internet" "Protocol" "Security" → IP, Security → IPSEC).
    return conformHeld(out, keywordDecisions());
  }

  function buildReferences(normative = [], bibliographic = []) {
    const refs = {};
    const norm = unique((normative || []).filter(Boolean));
    const bibl = unique((bibliographic || []).filter(Boolean));
    if (norm.length) refs.normative = norm;
    if (bibl.length) refs.bibliographic = bibl;
    return refs;
  }

  function metaContent($, names = []) {
    for (const n of names) {
      const v = $(`meta[name="${n}"]`).attr('content') || $(`meta[property="${n}"]`).attr('content');
      if (v && String(v).trim()) return String(v).trim();
    }
    return '';
  }

  function parsePublishedDate(raw) {
    const s = String(raw || '').trim();
    if (!s) return undefined;

    const d = dayjs(s);
    if (d.isValid()) return d.format('YYYY-MM-DD');

    const monthYear = s.match(/^([A-Za-z]+)\s+(\d{4})$/);
    if (monthYear) {
      const p = dayjs(`${monthYear[1]} ${monthYear[2]} 01`, 'MMMM YYYY DD');
      if (p.isValid()) return p.format('YYYY-MM-DD');
    }

    const monthCommaYear = s.match(/^([A-Za-z]+)\s*,\s*(\d{4})$/);
    if (monthCommaYear) {
      const p = dayjs(`${monthCommaYear[1]} ${monthCommaYear[2]} 01`, 'MMMM YYYY DD');
      if (p.isValid()) return p.format('YYYY-MM-DD');
    }
    return undefined;
  }

  function unique(arr) {
    return Array.from(new Set(arr.filter(Boolean)));
  }

  function parseRfcRefsFromText(input) {
    const refs = [];
    const re = /\bRFC\s*([0-9]{3,5})\b/gi;
    let m;
    while ((m = re.exec(String(input || ''))) !== null) refs.push(`RFC${m[1]}`);
    return unique(refs);
  }

  function escapeRegExp(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function extractRelationRefsFromText(text, phrase, allPhrases) {
    const source = String(text || '');
    if (!source || !phrase) return [];
    const phrasePattern = escapeRegExp(phrase);
    const others = (allPhrases || [])
      .filter(p => p && p.toLowerCase() !== phrase.toLowerCase())
      .map(escapeRegExp);
    const stop = others.length ? `(?:${others.join('|')})` : null;
    const lookahead = stop
      ? `(?=\\b${stop}\\b|[\\n\\r]|$)`
      : `(?=[\\n\\r]|$)`;
    const re = new RegExp(`\\b${phrasePattern}\\b\\s*:?[\\s]*([\\s\\S]{0,240}?)${lookahead}`, 'ig');
    const out = [];
    let m;
    while ((m = re.exec(source)) !== null) {
      out.push(...parseRfcRefsFromText(m[1] || ''));
    }
    return unique(out);
  }

  function collectValuesForKeys(input, relationKeys) {
    const keySet = new Set((relationKeys || []).map(k => String(k).toLowerCase()));
    const out = [];
    const walk = (node) => {
      if (!node) return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (typeof node !== 'object') return;
      for (const [k, v] of Object.entries(node)) {
        if (keySet.has(String(k).toLowerCase())) out.push(v);
        walk(v);
      }
    };
    walk(input);
    return out;
  }

  function parseRfcRefsFromUnknown(value) {
    if (!value) return [];
    if (typeof value === 'string') return parseRfcRefsFromText(value);
    if (Array.isArray(value)) return unique(value.flatMap(v => parseRfcRefsFromUnknown(v)));
    if (typeof value === 'object') {
      const candidates = [
        value.rfc,
        value.doc,
        value.name,
        value.title,
        value.value,
        value.id,
        value.reference
      ];
      return unique(candidates.flatMap(v => parseRfcRefsFromUnknown(v)));
    }
    return [];
  }

  function isUsableErrataUrl(url) {
    const s = String(url || '').trim();
    if (!s) return false;
    try {
      const u = new URL(s);
      if (/^datatracker\.ietf\.org$/i.test(u.hostname)) {
        const p = (u.pathname || '').toLowerCase();
        // Keep errata URLs canonical and stable by excluding Datatracker errata pages.
        if (p === '/errata.php' || p.startsWith('/errata/')) return false;
      }
    } catch {}
    return true;
  }

  function relationsFromInfoDl($) {
    const empty = { supersededBy: [], supersedes: [], amendedBy: [], amends: [] };
    if (!$) return empty;

    const out = { ...empty };
    $('dt').each((_, dtEl) => {
      const $dt = $(dtEl);
      const label = ($dt.text() || '').replace(/[:\s]+/g, ' ').trim().toLowerCase();
      if (!label) return;

      // RFC info pages are not always strict dt/dd siblings; dd may be nested or later sibling.
      let $dd = $dt.children('dd').first();
      if (!$dd.length) $dd = $dt.next('dd');
      if (!$dd.length) $dd = $dt.nextAll('dd').first();
      if (!$dd.length) return;

      const fromLinks = $dd.find('a').map((__, a) => {
        const href = ($(a).attr('href') || '').trim();
        const m = href.match(/\/info\/rfc(\d{1,5})/i) || href.match(/rfc[-\/]?(\d{1,5})/i);
        return m ? `RFC${m[1]}` : null;
      }).get().filter(Boolean);
      const fromText = parseRfcRefsFromText($dd.text() || '');
      const refs = unique([...fromLinks, ...fromText]);
      if (!refs.length) return;

      if (label.includes('obsoleted by')) out.supersededBy.push(...refs);
      else if (label.includes('obsoletes')) out.supersedes.push(...refs);
      else if (label.includes('updated by')) out.amendedBy.push(...refs);
      else if (label.includes('updates')) out.amends.push(...refs);
    });

    const normalized = {
      supersededBy: unique(out.supersededBy),
      supersedes: unique(out.supersedes),
      amendedBy: unique(out.amendedBy),
      amends: unique(out.amends)
    };

    if (
      normalized.supersededBy.length ||
      normalized.supersedes.length ||
      normalized.amendedBy.length ||
      normalized.amends.length
    ) {
      return normalized;
    }

    // Fallback for malformed RFC info markup where dt/dd pairs are not represented
    // as clean DOM siblings (common with unclosed <dt> tags).
    const html = String($.html() || '');
    if (!html) return normalized;

    const pullRefsForLabel = (label) => {
      const safeLabel = escapeRegExp(label);
      const re = new RegExp(
        `<dt[^>]*>[\\s\\S]*?(?:<b[^>]*>)?\\s*${safeLabel}\\s*:?\\s*(?:</b>)?[\\s\\S]*?<dd[^>]*>([\\s\\S]*?)(?=<dt\\b|</dl>|$)`,
        'ig'
      );
      const refs = [];
      let m;
      while ((m = re.exec(html)) !== null) {
        const block = String(m[1] || '');
        const fromInfoLinks = [];
        const linkRe = /href\s*=\s*(["']?)([^"'\s>]+)\1/ig;
        let lm;
        while ((lm = linkRe.exec(block)) !== null) {
          const href = String(lm[2] || '');
          const r = href.match(/\/info\/rfc(\d{1,5})/i) || href.match(/rfc[-\/]?(\d{1,5})/i);
          if (r) fromInfoLinks.push(`RFC${r[1]}`);
        }
        refs.push(...fromInfoLinks, ...parseRfcRefsFromText(block));
      }
      return unique(refs);
    };

    const rawFallback = {
      supersededBy: pullRefsForLabel('Obsoleted by'),
      supersedes: pullRefsForLabel('Obsoletes'),
      amendedBy: pullRefsForLabel('Updated by'),
      amends: pullRefsForLabel('Updates')
    };
    return {
      supersededBy: unique(rawFallback.supersededBy),
      supersedes: unique(rawFallback.supersedes),
      amendedBy: unique(rawFallback.amendedBy),
      amends: unique(rawFallback.amends)
    };
  }

  function classifyIetfDoc(combinedText, { isDraft = false } = {}) {
    if (isDraft) {
      return { docType: 'Standard', statusNote: 'Internet-Draft' };
    }

    const t = String(combinedText || '').toLowerCase();
    if (/\bproposed standard\b/.test(t) || /\binternet standard\b/.test(t)) {
      return { docType: 'Standard', statusNote: 'Proposed Standard' };
    }
    if (/\bbest current practice\b|\bbcp\b/.test(t)) {
      return { docType: 'Best Practice', statusNote: 'Best Current Practice' };
    }
    if (/\bexperimental\b/.test(t)) {
      return { docType: 'Experimental', statusNote: 'Experimental' };
    }
    if (/\binformational\b/.test(t)) {
      return { docType: 'Informational', statusNote: 'Informational' };
    }
    return { docType: 'Specification', statusNote: '' };
  }

  function refsFromSection($, sectionSelectors) {
    const raw = [];
    for (const sel of sectionSelectors) {
      $(sel).each((_, el) => {
        const $el = $(el);
        raw.push($el.text());
        $el.find('a').each((__, a) => {
          const href = $(a).attr('href') || '';
          const m = href.match(/rfc[-\/]?(\d{1,5})/i);
          if (m) raw.push(`RFC ${m[1]}`);
        });
      });
    }
    return parseRfcRefsFromText(raw.join('\n'));
  }

  // Per-host pacing and retry, so a batch doesn't trip rate limits: Datatracker answers
  // bursts with 403/429. Requests to one host start at least REQUEST_GAP_MS apart
  // (MSRBOT_REQUEST_GAP_MS overrides); 403/429/5xx retry up to 3 times, honouring
  // Retry-After, else after 5s / 15s / 45s. Other errors (404) fail at once.
  const REQUEST_GAP_MS = Number(process.env.MSRBOT_REQUEST_GAP_MS || 400);
  const RETRY_STATUSES = new Set([403, 429, 502, 503, 504]);
  const RETRY_WAITS_MS = [5000, 15000, 45000];
  const nextSlotByHost = new Map();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function politeGet(url, config) {
    let host = '';
    try { host = new URL(url).host; } catch {}
    for (let attempt = 0; ; attempt++) {
      const now = Date.now();
      const slot = Math.max(now, nextSlotByHost.get(host) || 0);
      nextSlotByHost.set(host, slot + REQUEST_GAP_MS);
      if (slot > now) await sleep(slot - now);
      try {
        return await axios.get(url, config);
      } catch (e) {
        const status = e && e.response && e.response.status;
        if (!RETRY_STATUSES.has(status) || attempt >= RETRY_WAITS_MS.length) throw e;
        const retryAfter = Number(e.response.headers && e.response.headers['retry-after']);
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : RETRY_WAITS_MS[attempt];
        console.warn(`⏳ ${status} from ${host}; retry ${attempt + 1}/${RETRY_WAITS_MS.length} in ${Math.round(wait / 1000)}s: ${url}`);
        nextSlotByHost.set(host, Date.now() + wait + REQUEST_GAP_MS);
        await sleep(wait);
      }
    }
  }

  async function fetchHtml(url) {
    const res = await politeGet(withNoCache(url), { headers: NO_CACHE_HEADERS });
    return cheerio.load(res.data);
  }

  async function fetchJson(url) {
    const res = await politeGet(withNoCache(url), { headers: NO_CACHE_HEADERS });
    return res?.data && typeof res.data === 'object' ? res.data : null;
  }

  async function fetchXml(url) {
    const res = await politeGet(withNoCache(url), { headers: NO_CACHE_HEADERS });
    const raw = String(res.data || '');
    return {
      raw,
      $: cheerio.load(raw, { xmlMode: true, decodeEntities: true })
    };
  }

  function pickFirst(...vals) {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  }

  function monthYearToRaw(month, year) {
    const m = String(month || '').trim();
    const y = String(year || '').trim();
    if (m && y) return `${m}, ${y}`;
    if (y) return y;
    return '';
  }

  function parseRfcIndexMap(xmlRaw) {
    const raw = String(xmlRaw || '').trim();
    if (!raw) return new Map();
    const $ = cheerio.load(raw, { xmlMode: true, decodeEntities: true });
    const out = new Map();

    $('rfc-entry').each((_, el) => {
      const $entry = $(el);
      const docId = ($entry.find('doc-id').first().text() || '').trim().toUpperCase();
      const m = docId.match(/^RFC(\d{1,5})$/i);
      if (!m) return;
      const rfcNum = m[1];

      const title = ($entry.find('title').first().text() || '').trim();
      const month = ($entry.find('date > month').first().text() || '').trim();
      const year = ($entry.find('date > year').first().text() || '').trim();
      const publicationDate = monthYearToRaw(month, year);
      const authors = unique(
        $entry.find('author > name')
          .map((__, a) => ($(a).text() || '').trim())
          .get()
          .filter(Boolean)
      );
      const abstract = cleanAbstractText(
        $entry.find('abstract > p')
          .map((__, p) => ($(p).text() || '').trim())
          .get()
          .join('\n')
      );
      const doi = normalizeDoi(($entry.find('doi').first().text() || '').trim());
      const pageCount = ($entry.find('page-count').first().text() || '').trim();
      const keywords = splitKeywordValues(
        $entry.find('keywords > kw')
          .map((__, kw) => ($(kw).text() || '').trim())
          .get()
      );
      const stream = ($entry.find('stream').first().text() || '').trim();
      const currentStatus = ($entry.find('current-status').first().text() || '').trim();
      const publicationStatus = ($entry.find('publication-status').first().text() || '').trim();
      const errataUrl = ($entry.find('errata-url').first().text() || '').trim();

      const refIds = (sel) => unique(
        $entry.find(sel)
          .map((__, n) => {
            const t = ($(n).text() || '').trim().toUpperCase();
            const rm = t.match(/^RFC(\d{1,5})$/);
            return rm ? `RFC${rm[1]}` : '';
          })
          .get()
          .filter(Boolean)
      );

      out.set(rfcNum, {
        docId: `RFC${rfcNum}`,
        title,
        publicationDate,
        authors,
        abstract,
        doi,
        pageCount,
        keywords,
        stream,
        currentStatus,
        publicationStatus,
        errataUrl,
        relations: {
          supersededBy: refIds('obsoleted-by > doc-id'),
          supersedes: refIds('obsoletes > doc-id'),
          amendedBy: refIds('updated-by > doc-id'),
          amends: refIds('updates > doc-id')
        }
      });
    });
    return out;
  }

  function evaluateRfcIndexCoverage(entry) {
    if (!entry) return { missingRequired: [] };
    const has = {
      'doc-id': !!entry.docId,
      title: !!entry.title,
      author: Array.isArray(entry.authors) && entry.authors.length > 0,
      date: !!entry.publicationDate,
      format: false,
      'page-count': !!entry.pageCount,
      keywords: Array.isArray(entry.keywords) && entry.keywords.length > 0,
      abstract: !!entry.abstract,
      draft: false,
      notes: false,
      obsoletes: Array.isArray(entry.relations?.supersedes) && entry.relations.supersedes.length > 0,
      'obsoleted-by': Array.isArray(entry.relations?.supersededBy) && entry.relations.supersededBy.length > 0,
      updates: Array.isArray(entry.relations?.amends) && entry.relations.amends.length > 0,
      'updated-by': Array.isArray(entry.relations?.amendedBy) && entry.relations.amendedBy.length > 0,
      'is-also': false,
      'see-also': false,
      'current-status': !!entry.currentStatus,
      'publication-status': !!entry.publicationStatus,
      stream: !!entry.stream,
      area: false,
      wg_acronym: false,
      'errata-url': !!entry.errataUrl,
      doi: !!entry.doi
    };
    const missingRequired = Object.entries(RFC_INDEX_FIELD_MAP)
      .filter(([, rule]) => rule.status === 'required')
      .map(([field]) => field)
      .filter((field) => !has[field]);
    return { missingRequired };
  }

  async function getRfcIndexMap() {
    if (rfcIndexMapPromise) return rfcIndexMapPromise;
    rfcIndexMapPromise = (async () => {
      // Primary source: live RFC Editor index.
      try {
        const res = await politeGet(withNoCache(RFC_INDEX_URL), { headers: NO_CACHE_HEADERS, responseType: 'text' });
        const map = parseRfcIndexMap(res.data);
        if (map.size) {
          rfcIndexLiveXml = typeof res.data === 'string' ? res.data : null;
          return map;
        }
      } catch {}

      // Fallback: local checked-in cache for offline/local runs.
      try {
        if (fs.existsSync(rfcIndexCachePath)) {
          const raw = fs.readFileSync(rfcIndexCachePath, 'utf8');
          const map = parseRfcIndexMap(raw);
          if (map.size) return map;
        }
      } catch {}
      return new Map();
    })();
    return rfcIndexMapPromise;
  }

  function pickFirstWithSource(pairs = []) {
    for (const [raw, sourceNote] of pairs) {
      const value = normalizeText(raw);
      if (value) return { value, sourceNote: String(sourceNote || '').trim() };
    }
    return { value: '', sourceNote: '' };
  }

  function pickDateWithSource(pairs = []) {
    for (const [raw, sourceNote] of pairs) {
      const parsed = parsePublishedDate(raw);
      if (parsed) return { value: parsed, sourceNote: String(sourceNote || '').trim() };
    }
    return { value: undefined, sourceNote: '' };
  }

  function normalizeText(v) {
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'number') return String(v);
    return '';
  }

  function firstNonEmpty(...vals) {
    for (const v of vals) {
      const s = normalizeText(v);
      if (s) return s;
    }
    return '';
  }

  function normalizeDoi(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const withoutPrefix = raw.replace(/^doi:\s*/i, '').trim();
    try {
      const asUrl = new URL(withoutPrefix);
      if (/doi\.org$/i.test(asUrl.hostname)) {
        return decodeURIComponent(asUrl.pathname.replace(/^\/+/, '').trim());
      }
    } catch {}
    return withoutPrefix.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim();
  }

  function hrefFromDoiOrSeed(doi, seed) {
    const normalizedDoi = normalizeDoi(doi);
    return normalizedDoi ? `https://doi.org/${normalizedDoi}` : seed;
  }

  function seedFormatHints(seed) {
    try {
      const pathname = new URL(seed).pathname || '';
      return {
        looksHtml: /\.html?$/i.test(pathname),
        looksJson: /\.json$/i.test(pathname)
      };
    } catch {
      return { looksHtml: false, looksJson: false };
    }
  }

  function deriveArchiveXmlUrl(seed) {
    try {
      const u = new URL(seed);
      const pathname = u.pathname || '';
      if (/^\/archive\/id\/[^/]+\.xml$/i.test(pathname)) return cleanUrl(seed);
      const mArchive = pathname.match(/^\/archive\/id\/([^/]+)\.(?:html?|txt)$/i);
      if (mArchive?.[1]) return `https://www.ietf.org/archive/id/${mArchive[1]}.xml`;
    } catch {}

    const slug = extractDatatrackerSlug(seed) || inferReportFromSeed(seed);
    if (slug && /^draft-/i.test(slug)) {
      return `https://www.ietf.org/archive/id/${slug}.xml`;
    }
    return '';
  }

  function xmlFrontBundle($) {
    if (!$) return {};
    const root = $('rfc').first();
    const dateEl = $('rfc > front > date').first();
    const year = (dateEl.attr('year') || '').trim();
    const month = (dateEl.attr('month') || '').trim();
    const day = (dateEl.attr('day') || '').trim();

    let dateRaw = '';
    if (year && month && day) dateRaw = `${month} ${day}, ${year}`;
    else if (year && month) dateRaw = `${month}, ${year}`;
    else if (year) dateRaw = year;

    const authors = unique($('rfc > front > author').map((_, el) => {
      const a = $(el);
      const full = (a.attr('fullname') || a.attr('asciiFullname') || '').trim();
      if (full) return full;
      const initials = (a.attr('initials') || '').trim();
      const surname = (a.attr('surname') || '').trim();
      return `${initials}${initials && surname ? ' ' : ''}${surname}`.trim();
    }).get().filter(Boolean));

    const abstract = cleanAbstractText(
      $('rfc > front > abstract > t').map((_, el) => ($(el).text() || '').trim()).get().filter(Boolean).join('\n')
    );

    const doi = firstNonEmpty(
      $('rfc > front > seriesInfo[name="DOI"]').attr('value'),
      $('rfc > front > seriesInfo[name="doi"]').attr('value')
    );
    const report = firstNonEmpty(
      root.attr('docName'),
      root.attr('docname'),
      $('rfc > front > seriesInfo[name="Internet-Draft"]').attr('value')
    );
    const title = firstNonEmpty($('rfc > front > title').first().text());
    const keywords = splitKeywordValues(
      $('rfc > front > keyword')
        .map((_, el) => ($(el).text() || '').trim())
        .get()
    );

    return {
      title,
      publicationDate: dateRaw,
      doi,
      report,
      authors,
      abstract,
      keywords
    };
  }

  function extractDatatrackerSlug(seed) {
    const raw = String(seed || '');
    try {
      const u = new URL(raw);
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts[0]?.toLowerCase() === 'doc') {
        if (parts[1]?.toLowerCase() === 'html' && parts[2]) return parts[2];
        if (parts[1]) return parts[1];
      }
    } catch {}
    const dm = raw.match(/\b(draft-[A-Za-z0-9._-]+)\b/i);
    if (dm?.[1]) return dm[1];
    return '';
  }

  function inferReportFromSeed(seed) {
    const raw = String(seed || '');
    const draftMatch = raw.match(/\b(draft-[A-Za-z0-9._-]+)\b/i);
    if (draftMatch?.[1]) return draftMatch[1].toLowerCase();
    return '';
  }

  function canonicalIdPart(input) {
    const s = String(input || '').trim();
    if (!s) return '';
    return s
      .replace(/^https?:\/\//i, '')
      .replace(/[^A-Za-z0-9]+/g, '.')
      .replace(/\.+/g, '.')
      .replace(/^\.+|\.+$/g, '')
      .toUpperCase();
  }

  function deriveNonRfcDocId({ seed, report, trackerJson, titleRaw }) {
    const override = docIdMap[cleanUrl(seed)];
    if (override) return override;

    const draftSlug = (extractDatatrackerSlug(seed) || inferReportFromSeed(seed) || '').toLowerCase();
    if (draftSlug.startsWith('draft-')) {
      // Canonical non-RFC draft identity should track the draft slug in the seed URL.
      return `IETF.${draftSlug}`;
    }

    const citeCandidates = unique([
      titleRaw,
      report,
      trackerJson?.title,
      trackerJson?.name,
      extractDatatrackerSlug(seed),
      `IETF ${extractDatatrackerSlug(seed)}`,
      `IETF ${report || ''}`.trim()
    ]);
    if (typeof mapRefByCite === 'function') {
      for (const c of citeCandidates) {
        const mapped = mapRefByCite(c);
        if (mapped) return mapped;
      }
    }

    const reportCandidate = String(report || '').trim();
    if (reportCandidate) return `IETF.${canonicalIdPart(reportCandidate)}`;

    const jsonName = String(trackerJson?.name || '').trim();
    if (jsonName) return `IETF.${canonicalIdPart(jsonName)}`;

    const slug = extractDatatrackerSlug(seed);
    if (slug) return `IETF.${canonicalIdPart(slug)}`;

    try {
      const u = new URL(seed);
      const lastSegment = u.pathname.split('/').filter(Boolean).slice(-1)[0] || '';
      const base = canonicalIdPart(lastSegment || u.hostname);
      return `IETF.${base || 'DOC'}`;
    } catch {
      return `IETF.${canonicalIdPart(seed) || 'DOC'}`;
    }
  }

  function normalizeAuthorNames(value) {
    if (!Array.isArray(value)) return [];
    return unique(value.map((entry) => {
      if (!entry) return '';
      if (typeof entry === 'string') return entry.trim();
      if (typeof entry === 'object' && typeof entry.name === 'string') return entry.name.trim();
      return '';
    }));
  }

  function pickFirstArray(...arrays) {
    for (const arr of arrays) {
      if (!Array.isArray(arr)) continue;
      const normalized = unique(arr.map(v => String(v || '').trim()).filter(Boolean));
      if (normalized.length) return normalized;
    }
    return [];
  }

  function pickFirstArrayWithSource(pairs = []) {
    for (const [arr, sourceNote] of pairs) {
      if (!Array.isArray(arr)) continue;
      // Polymorphic: preserve objects with a `name` field (schema 2.3.0
      // authors); coerce everything else to trimmed strings. Dedupe by
      // canonical key (object.name for objects, string itself for strings).
      const seen = new Set();
      const normalized = [];
      for (const v of arr) {
        if (!v) continue;
        if (typeof v === 'object' && typeof v.name === 'string') {
          const key = v.name.trim();
          if (!key || seen.has(key)) continue;
          seen.add(key);
          normalized.push(v);
        } else {
          const s = String(v).trim();
          if (!s || seen.has(s)) continue;
          seen.add(s);
          normalized.push(s);
        }
      }
      if (normalized.length) return { value: normalized, sourceNote: String(sourceNote || '').trim() };
    }
    return { value: [], sourceNote: '' };
  }

  function toIetfLabel(base) {
    const s = String(base || '').trim();
    if (!s) return 'IETF';
    if (/^IETF\b/i.test(s)) return s;
    return `IETF ${s}`;
  }

  function citationBundle($) {
    if (!$) return {};
    const metaAuthors = unique([
      ...metaList($, 'citation_author'),
      ...metaList($, 'author'),
      ...metaList($, 'dc.creator'),
      ...metaList($, 'dcterms.creator')
    ]);

    function abstractFromHeadings() {
      const out = [];
      $('h1, h2, h3').each((_, el) => {
        const heading = ($(el).text() || '').trim();
        if (!/^abstract$/i.test(heading)) return;
        let cur = $(el).next();
        while (cur && cur.length) {
          const tag = (cur[0]?.tagName || '').toLowerCase();
          if (/^h[1-6]$/.test(tag)) break;
          const $clone = cur.clone();
          $clone.find('a.selfRef, a.pilcrow').remove();
          const t = ($clone.text() || '').replace(/\s+/g, ' ').trim();
          if (t) out.push(t);
          cur = cur.next();
        }
      });
      return out.join('\n').trim();
    }

    return {
      title: pickFirst(
        metaContent($, ['citation_title', 'dc.title', 'dcterms.title', 'og:title']),
        text($, 'h1'),
        text($, 'title')
      ),
      publicationDate: pickFirst(metaContent($, [
        'citation_publication_date',
        'citation_date',
        'citation_online_date',
        'dc.date',
        'dc.date.issued',
        'dcterms.date',
        'dcterms.issued',
        'date',
        'article:published_time'
      ])),
      doi: pickFirst(metaContent($, ['citation_doi'])),
      issn: pickFirst(metaContent($, ['citation_issn'])),
      report: pickFirst(
        metaContent($, ['citation_technical_report_number', 'dcterms.identifier', 'dc.identifier'])
      ),
      authors: unique([
        ...metaAuthors,
        ...textList($, 'dd.authors .author-name'),
        ...textList($, '.authors .author-name'),
        ...textList($, '.author'),
        ...textList($, '.authors'),
        ...textList($, 'a.author')
      ]).map(cleanAuthorName).filter(Boolean),
      keywords: splitKeywordValues([
        ...metaList($, 'keyword'),
        ...metaList($, 'keywords'),
        ...metaList($, 'dc.subject'),
        ...metaList($, 'dcterms.subject')
      ]),
      abstract: cleanAbstractText(pickFirst(
        metaContent($, ['dcterms.abstract', 'description', 'dc.description', 'og:description']),
        text($, 'section#section-abstract p'),
        text($, 'section#abstract p'),
        text($, '#abstract p'),
        abstractFromHeadings()
      ))
    };
  }

  function classifyIetfFromStdLevel(stdLevel, { isDraft = false } = {}) {
    if (isDraft) return { docType: 'Standard', statusNote: 'Internet-Draft' };

    const level = String(stdLevel || '').trim();
    const l = level.toLowerCase();
    if (!l) return { docType: 'Specification', statusNote: '' };
    if (l.includes('best current practice')) return { docType: 'Best Practice', statusNote: level };
    if (l.includes('proposed standard') || l.includes('internet standard') || l.includes('draft standard')) {
      return { docType: 'Standard', statusNote: level };
    }
    if (l.includes('experimental')) return { docType: 'Experimental', statusNote: level };
    if (l.includes('informational')) return { docType: 'Informational', statusNote: level };
    return { docType: 'Specification', statusNote: level };
  }

  async function extractFromSeedDoc(seedRootUrl) {
    const seed = cleanUrl(seedRootUrl);
    const rfcNum = extractRfcNumber(seed);
    if (rfcNum) {
      const infoUrl = `https://www.rfc-editor.org/info/rfc${rfcNum}`;
      const datatrackerUrl = `https://datatracker.ietf.org/doc/rfc${rfcNum}/`;
      const datatrackerJsonUrl = `${datatrackerUrl}doc.json`;
      const htmlUrl = `https://www.rfc-editor.org/rfc/rfc${rfcNum}.html`;

      const [rfcIndexMap, infoRes, trackerRes, trackerJsonRes, htmlRes] = await Promise.all([
        getRfcIndexMap(),
        fetchHtml(infoUrl).catch(() => null),
        fetchHtml(datatrackerUrl).catch(() => null),
        fetchJson(datatrackerJsonUrl).catch(() => null),
        fetchHtml(htmlUrl).catch(() => null)
      ]);

      const index = rfcIndexMap.get(String(rfcNum));
      const $info = infoRes;
      const $tracker = trackerRes;
      const trackerJson = trackerJsonRes;
      const $html = htmlRes;

      if (!index && !$info && !$tracker && !$html && !trackerJson) {
        console.warn(`⚠️ IETF parse failed: unable to fetch info/tracker/html/doc.json for RFC${rfcNum}`);
        return [];
      }

      const cHtml = citationBundle($html);
      const cTracker = citationBundle($tracker);
      const cInfo = citationBundle($info);
      const metaNotes = {};
      if (index) {
        const coverage = evaluateRfcIndexCoverage(index);
        if (coverage.missingRequired.length) {
          console.warn(`⚠️ RFC index XML missing required fields for RFC${rfcNum}: ${coverage.missingRequired.join(', ')}`);
        }
      }

      const titlePick = pickFirstWithSource([
        [index?.title, 'Parsed from RFC index XML title'],
        [trackerJson?.title, 'Parsed from Datatracker doc.json title'],
        [cHtml.title, 'Parsed from RFC HTML citation/title'],
        [cTracker.title, 'Parsed from Datatracker HTML title metadata'],
        [cInfo.title, 'Parsed from RFC info page title metadata'],
        [`RFC ${rfcNum}`, 'Fallback to RFC identifier']
      ]);
      const titleRaw = titlePick.value;
      const docTitle = titleRaw.replace(/^RFC\s*\d+\s*[:\-–—]?\s*/i, '').trim() || `RFC ${rfcNum}`;
      if (titlePick.sourceNote) metaNotes.docTitle = titlePick.sourceNote;

      const publicationDatePick = pickDateWithSource([
        [index?.publicationDate, 'Parsed from RFC index XML date'],
        [cHtml.publicationDate, 'Parsed from RFC HTML citation date'],
        [cTracker.publicationDate, 'Parsed from Datatracker HTML date metadata'],
        [cInfo.publicationDate, 'Parsed from RFC info page date metadata'],
        [trackerJson?.published, 'Parsed from Datatracker doc.json published'],
        [trackerJson?.pub_date, 'Parsed from Datatracker doc.json pub_date'],
        [trackerJson?.time, 'Parsed from Datatracker doc.json time (last-resort fallback)']
      ]);
      const publicationDate = publicationDatePick.value;
      if (publicationDatePick.sourceNote) metaNotes.publicationDate = publicationDatePick.sourceNote;

      // Datatracker doc.json (and the RFC index) now give initials only ("R. Braden").
      // The doc page's article:author meta carries the profile's full name, in author
      // order; use it when it lines up one-to-one with doc.json.
      const trackerJsonAuthors = normalizeAuthorNames(trackerJson?.authors);
      const trackerFullAuthors = $tracker
        ? $tracker('meta[property="article:author"]').map((_, el) => ($tracker(el).attr('content') || '').trim()).get().filter(Boolean)
          // A profile typo that doubles the surname ("Jeff Downs Downs", RFC6597).
          .map((name) => name.replace(/^(\S.*?\s)(\S+)\s+\2$/u, '$1$2'))
        : [];
      const fullNamesAlign = trackerFullAuthors.length > 0 &&
        (!trackerJsonAuthors.length || trackerFullAuthors.length === trackerJsonAuthors.length);
      const authorsPick = pickFirstArrayWithSource([
        [fullNamesAlign ? trackerFullAuthors : [], 'Parsed from Datatracker doc page article:author (profile full names)'],
        [trackerJsonAuthors, 'Parsed from Datatracker doc.json authors'],
        [index?.authors, 'Parsed from RFC index XML authors'],
        [cHtml.authors, 'Parsed from RFC HTML citation_author metadata'],
        [cTracker.authors, 'Parsed from Datatracker HTML author metadata'],
        [cInfo.authors, 'Parsed from RFC info page author metadata']
      ]);
      // Schema 2.3.0 object form (#1196). Shape only — every extraction path
      // currently returns strings; wrap as { name } here. Affiliation
      // extraction from the various sources (RFC XML <organization>,
      // Datatracker JSON, HTML meta) tracked separately.
      const authors = (authorsPick.value || [])
        .map((a) => (typeof a === 'string' ? { name: a.trim() } : a))
        .filter((o) => o && o.name);
      if (authorsPick.sourceNote) metaNotes.authors = authorsPick.sourceNote;

      const doiPick = pickFirstWithSource([
        [index?.doi, 'Parsed from RFC index XML doi'],
        [cHtml.doi, 'Parsed from RFC HTML citation_doi'],
        [cTracker.doi, 'Parsed from Datatracker HTML DOI metadata'],
        [cInfo.doi, 'Parsed from RFC info page DOI metadata']
      ]);
      const doi = doiPick.value;
      if (doiPick.sourceNote) metaNotes.doi = doiPick.sourceNote;

      const issnPick = pickFirstWithSource([
        [cHtml.issn, 'Parsed from RFC HTML citation_issn'],
        [cTracker.issn, 'Parsed from Datatracker HTML ISSN metadata'],
        [cInfo.issn, 'Parsed from RFC info page ISSN metadata']
      ]);
      const issn = issnPick.value;
      if (issnPick.sourceNote) metaNotes.issn = issnPick.sourceNote;

      const reportPick = pickFirstWithSource([
        [cHtml.report, 'Parsed from RFC HTML technical report metadata'],
        [cTracker.report, 'Parsed from Datatracker HTML report metadata'],
        [cInfo.report, 'Parsed from RFC info page report metadata']
      ]);
      const report = reportPick.value;
      // The number comes from the RFC Editor's own record, the RFC index entry's <doc-id>, else
      // the RFC number in the seed URL. Page citation metadata is only a cross-check: its format
      // changed under us ("RFC 9549" vs "rfc9549", 2026-10) and the RFC HTML pages dropped it.
      const indexNum = index && index.docId ? String(index.docId).replace(/^RFC0*/i, '') : '';
      const docNumber = indexNum || String(parseInt(rfcNum, 10));
      metaNotes.docNumber = indexNum ? 'From the RFC index entry (rfc-index.xml <doc-id>)' : 'From the RFC number in the seed URL';
      const pageNum = report ? String(report).replace(/^rfc\s*/i, '').replace(/^0+/, '').trim() : '';
      if (pageNum && pageNum !== docNumber) console.warn(`⚠️ RFC${rfcNum}: page report number "${report}" disagrees with ${docNumber}`);

      const abstractPick = pickFirstWithSource([
        [index?.abstract, 'Parsed from RFC index XML abstract'],
        [trackerJson?.abstract, 'Parsed from Datatracker doc.json abstract'],
        [cHtml.abstract, 'Parsed from RFC HTML abstract'],
        [cTracker.abstract, 'Parsed from Datatracker HTML abstract'],
        [cInfo.abstract, 'Parsed from RFC info page abstract']
      ]);
      const abstract = abstractPick.value;
      if (abstractPick.sourceNote) metaNotes.abstract = abstractPick.sourceNote;

      const pagesPick = pickFirstWithSource([
        [index?.pageCount, 'Parsed from RFC index XML page-count'],
        [trackerJson?.pages, 'Parsed from Datatracker doc.json pages']
      ]);
      const pages = pagesPick.value;
      if (pagesPick.sourceNote) metaNotes.pages = pagesPick.sourceNote;
      const keywordsPick = pickFirstArrayWithSource([
        [index?.keywords, 'Parsed from RFC index XML keywords']
      ]);
      const keywords = keywordsPick.value;
      if (keywordsPick.sourceNote) metaNotes.keywords = keywordsPick.sourceNote;

      const stdLevel = firstNonEmpty(trackerJson?.std_level);
      const indexStatus = firstNonEmpty(index?.publicationStatus, index?.currentStatus);
      const statusLevel = firstNonEmpty(stdLevel, indexStatus);
      if (stdLevel) metaNotes['status.statusNote'] = 'Mapped from Datatracker doc.json std_level';
      else if (indexStatus) metaNotes['status.statusNote'] = 'Mapped from RFC index XML status';
      const href = hrefFromDoiOrSeed(doi, seed);
      metaNotes.href = doi
        ? 'Derived from DOI (https://doi.org/<doi>)'
        : 'Retained from seed URL';

      const trackerText = $tracker ? $tracker.root().text() : '';
      const infoText = $info ? $info.root().text() : '';
      const combinedText = `${trackerText}\n${infoText}`;

      // The RFC index is canonical for relations. The info page <dl> is only a fallback for
      // RFCs missing from the index: its redesigned markup leaks stray ids into the loose
      // label match (RFC1035 "amends" its obsoleted RFCs, RFC9190 "amends" RFC2119).
      const rel = index?.relations || relationsFromInfoDl($info);
      const relNote = index?.relations ? 'Parsed from RFC index XML' : 'Parsed from RFC info relation <dl>';
      const notSelf = (ids) => unique(ids || []).filter(id => id !== `RFC${rfcNum}`);
      const supersededBy = notSelf(rel.supersededBy);
      const supersedes = notSelf(rel.supersedes);
      const amendedBy = notSelf(rel.amendedBy);
      const amends = notSelf(rel.amends);

      if (supersededBy.length) metaNotes['status.supersededBy'] = relNote;
      if (supersedes.length) metaNotes['status.supersedes'] = relNote;
      if (amendedBy.length) metaNotes['status.amendedBy'] = relNote;
      if (amends.length) metaNotes['status.amends'] = relNote;

      const errataUrls = unique([
        index?.errataUrl,
        ...(($tracker ? $tracker('a[href*=\"errata\"]').map((_, a) => $tracker(a).attr('href')).get() : [])),
        ...(($info ? $info('a[href*=\"errata\"]').map((_, a) => $info(a).attr('href')).get() : [])),
        ...(($html ? $html('a[href*=\"errata\"]').map((_, a) => $html(a).attr('href')).get() : []))
      ]).map(h => {
        try { return new URL(h, datatrackerUrl).toString(); } catch { return null; }
      }).filter(isUsableErrataUrl);
      metaNotes['status.errataExist'] = 'Derived from presence of errata links on RFC/Datatracker pages';
      if (errataUrls.length) metaNotes['status.errataUrl'] = 'Parsed from errata links on RFC/Datatracker pages';

      let normative = [];
      let bibliographic = [];
      const metaFlags = {};
      if ($html) {
        const parsedHtmlRefs = extractRefs($html, `RFC${rfcNum}`, {
          mode: 'ietf-rfc-html',
          recordSightings: true
        });
        const htmlNorm = ((parsedHtmlRefs.references && parsedHtmlRefs.references.normative) || [])
          .filter(id => id !== `RFC${rfcNum}`);
        const htmlBibl = ((parsedHtmlRefs.references && parsedHtmlRefs.references.bibliographic) || [])
          .filter(id => id !== `RFC${rfcNum}`);
        const localBad = Array.isArray(parsedHtmlRefs.badRefs) ? parsedHtmlRefs.badRefs : [];
        if (localBad.length && typeof onBadRefs === 'function') onBadRefs(localBad);
        const localFlags = Array.isArray(parsedHtmlRefs.flags) ? parsedHtmlRefs.flags : [];
        const mixedFlag = localFlags.find((f) => String(f?.code || '') === 'MIXED_REF_LAYOUT_RISK');
        if (mixedFlag) {
          metaFlags['references.bibliographic'] = {
            reviewRequired: true,
            flag: `MIXED_REF_LAYOUT_RISK ${String(mixedFlag.detail || '').trim()}`.trim()
          };
        }

        // Keep legacy section scan as fallback safety if structured RFC HTML parse yields nothing.
        normative = htmlNorm.length
          ? htmlNorm
          : refsFromSection($html, [
            'section#normative-references',
            'section[id*="normative"]'
          ]).filter(id => id !== `RFC${rfcNum}`);

        bibliographic = htmlBibl.length
          ? htmlBibl
          : refsFromSection($html, [
            'section#references',
            'section#informative-references',
            'section[id*="informative"]',
            'section[id*="references"]'
          ]).filter(id => id !== `RFC${rfcNum}`);
      }

      const refs = buildReferences(
        normative.filter(id => id !== `RFC${rfcNum}`),
        bibliographic.filter(id => id !== `RFC${rfcNum}`)
      );
      if (Array.isArray(refs.normative) && refs.normative.length) {
        metaNotes['references.normative'] = 'Parsed from RFC HTML normative references sections';
      }
      if (Array.isArray(refs.bibliographic) && refs.bibliographic.length) {
        metaNotes['references.bibliographic'] = 'Parsed from RFC HTML references/informative sections';
      }

      const classified = statusLevel
        ? classifyIetfFromStdLevel(statusLevel, { isDraft: false })
        : classifyIetfDoc(combinedText, { isDraft: false });
      if (!statusLevel && classified.statusNote) {
        metaNotes['status.statusNote'] = 'Mapped from RFC info/datatracker text classification';
      }

      const doc = {
        docId: `RFC${rfcNum}`,
        docLabel: toIetfLabel(`RFC ${rfcNum}`),
        docNumber,
        docTitle,
        docType: classified.docType,
        publicationDate,
        publisher: 'IETF',
        href,
        ...(abstract ? { abstract } : {}),
        ...(pages ? { pages } : {}),
        ...(authors.length ? { authors } : {}),
        ...(doi ? { doi } : {}),
        ...(issn ? { issn } : {}),
        ...(keywords.length ? { keywords } : {}),
        status: {
          active: supersededBy.length === 0,
          latestVersion: supersededBy.length === 0,
          superseded: supersededBy.length > 0,
          supersededBy,
          supersedes,
          amendedBy,
          amends,
          ...(classified.statusNote ? { statusNote: classified.statusNote } : {}),
          errataExist: errataUrls.length > 0,
          errataUrl: errataUrls
        },
        ...(Object.keys(refs).length ? { references: refs } : {})
      };

      Object.defineProperty(doc, '__sourceUrl', { value: seed, enumerable: false });
      Object.defineProperty(doc, '__metaNotes', { value: metaNotes, enumerable: false });
      Object.defineProperty(doc, '__metaFlags', { value: metaFlags, enumerable: false });
      extractedRfcs.add(String(rfcNum));
      return [doc];
    }

    // Non-RFC: seed page + draft archive XML enrichment (when available).
    const { looksHtml, looksJson } = seedFormatHints(seed);
    let trackerJson = null;
    let $seed = null;
    const archiveXmlUrl = deriveArchiveXmlUrl(seed);
    let xmlBundle = null;
    let xml = {};
    let xmlRefs = { normative: [], bibliographic: [] };
    let pendingXmlBadRefs = [];

    // Prefer parsing HTML tags directly when the seed is an HTML page.
    if (looksHtml) {
      try { $seed = await fetchHtml(seed); } catch {}
      if (!$seed) {
        try { trackerJson = await fetchJson(seed); } catch {}
      }
    } else if (looksJson) {
      try { trackerJson = await fetchJson(seed); } catch {}
      if (!trackerJson) {
        try { $seed = await fetchHtml(seed); } catch {}
      }
    } else {
      // Unknown extension: try JSON first, then HTML, on the same seed URL.
      try { trackerJson = await fetchJson(seed); } catch {}
      if (!trackerJson) {
        try { $seed = await fetchHtml(seed); } catch {}
      }
    }

    if (!$seed && !trackerJson) {
      console.warn(`⚠️ IETF parse failed: unable to fetch non-RFC seed ${seed}`);
      return [];
    }
    if (archiveXmlUrl) {
      try {
        xmlBundle = await fetchXml(archiveXmlUrl);
        xml = xmlFrontBundle(xmlBundle.$);
      } catch {}
    }

    // Datatracker's document JSON for a draft seed (draft-name-NN): older drafts have no
    // archive XML and their HTML page carries no citation metadata, so this is the only source
    // of the revision's date and of the authors. The date is this revision's own entry in
    // rev_history (never another revision's); authors are the document's current list.
    let draftRevDate = '';
    let draftAuthors = [];
    {
      const dm = String(seed).match(/\/(draft-[a-z0-9-]+?)-(\d{2})\/?(?:[?#].*)?$/i);
      if (dm && !trackerJson) {
        try {
          const dj = await fetchJson(`https://datatracker.ietf.org/doc/${dm[1].toLowerCase()}/doc.json`);
          const rev = Array.isArray(dj?.rev_history) ? dj.rev_history.find((r) => r && r.name === dm[1].toLowerCase() && String(r.rev) === dm[2]) : null;
          draftRevDate = rev && rev.published ? String(rev.published).slice(0, 10) : '';
          draftAuthors = normalizeAuthorNames(dj?.authors);
        } catch {}
      }
    }

    const cSeed = citationBundle($seed);
    const metaNotes = {};
    const seedDateHint = firstNonEmpty(
      $seed ? ($seed('meta[name="citation_date"]').attr('content') || '').trim() : '',
      $seed ? ($seed('time[datetime]').first().attr('datetime') || '').trim() : '',
      cSeed.publicationDate
    );

    // Explicit non-RFC source precedence by field:
    // - report/docNumber: XML -> seed HTML -> seed-inferred -> seed JSON
    // - title: XML -> seed HTML -> seed JSON -> seed path
    // - publicationDate: seed HTML -> XML -> seed JSON
    // - authors: XML OR seed HTML OR seed JSON (first non-empty source only; no merge)
    // - doi: XML -> seed HTML -> seed JSON
    // - abstract: XML -> seed HTML -> seed JSON
    // - pages/stdLevel: seed JSON only
    const reportPick = pickFirstWithSource([
      [xml.report, 'Parsed from archive XML (rfc@docName / seriesInfo Internet-Draft)'],
      [cSeed.report, 'Parsed from seed HTML metadata'],
      [inferReportFromSeed(seed), 'Inferred from seed URL draft slug'],
      [trackerJson?.name, 'Parsed from seed JSON name']
    ]);
    const report = reportPick.value;
    if (reportPick.sourceNote) metaNotes.docNumber = reportPick.sourceNote;

    const titlePick = pickFirstWithSource([
      [xml.title, 'Parsed from archive XML front/title'],
      [cSeed.title, 'Parsed from seed HTML title metadata'],
      [trackerJson?.title, 'Parsed from seed JSON title'],
      [safeText($seed, 'h1'), 'Parsed from seed HTML h1'],
      [report, 'Derived from draft identifier'],
      [seed, 'Fallback to seed URL']
    ]);
    const titleRaw = titlePick.value;
    if (titlePick.sourceNote) metaNotes.docTitle = titlePick.sourceNote;

    const publicationDatePick = pickDateWithSource([
      [seedDateHint, 'Parsed from seed HTML date metadata (citation/time datetime)'],
      [xml.publicationDate, 'Parsed from archive XML front/date'],
      [draftRevDate, 'Datatracker doc.json rev_history (this revision)'],
      [trackerJson?.time, 'Parsed from seed JSON time'],
      [trackerJson?.published, 'Parsed from seed JSON published'],
      [trackerJson?.pub_date, 'Parsed from seed JSON pub_date']
    ]);
    const publicationDate = publicationDatePick.value;
    if (publicationDatePick.sourceNote) metaNotes.publicationDate = publicationDatePick.sourceNote;

    const authorsPick = pickFirstArrayWithSource([
      [xml.authors, 'Parsed from archive XML front/author'],
      [cSeed.authors, 'Parsed from seed HTML author metadata'],
      [normalizeAuthorNames(trackerJson?.authors), 'Parsed from seed JSON authors'],
      [draftAuthors, 'Datatracker doc.json authors (current author list)']
    ]);
    // Schema 2.3.0 object form (#1196). Shape only — affiliation extraction
    // from RFC XML <organization> + Datatracker JSON tracked separately.
    const authors = (authorsPick.value || [])
      .map((a) => (typeof a === 'string' ? { name: a.trim() } : a))
      .filter((o) => o && o.name);
    if (authorsPick.sourceNote) metaNotes.authors = authorsPick.sourceNote;

    const doiPick = pickFirstWithSource([
      [normalizeDoi(xml.doi), 'Parsed from archive XML seriesInfo DOI'],
      [normalizeDoi(cSeed.doi), 'Parsed from seed HTML DOI metadata'],
      [normalizeDoi(trackerJson?.doi), 'Parsed from seed JSON doi'],
      [normalizeDoi(trackerJson?.doi_name), 'Parsed from seed JSON doi_name']
    ]);
    const doi = doiPick.value;
    if (doiPick.sourceNote) metaNotes.doi = doiPick.sourceNote;
    const issn = pickFirst(cSeed.issn);
    const abstractPick = pickFirstWithSource([
      [xml.abstract, 'Parsed from archive XML front/abstract'],
      [cSeed.abstract, 'Parsed from seed HTML abstract'],
      [trackerJson?.abstract, 'Parsed from seed JSON abstract']
    ]);
    const abstract = abstractPick.value;
    if (abstractPick.sourceNote) metaNotes.abstract = abstractPick.sourceNote;
    const keywordsPick = pickFirstArrayWithSource([
      [xml.keywords, 'Parsed from archive XML front/keyword'],
      [cSeed.keywords, 'Parsed from seed HTML keyword metadata'],
      [splitKeywordValues(Array.isArray(trackerJson?.keywords) ? trackerJson.keywords : []), 'Parsed from seed JSON keywords']
    ]);
    const keywords = keywordsPick.value;
    if (keywordsPick.sourceNote) metaNotes.keywords = keywordsPick.sourceNote;
    const pages = firstNonEmpty(trackerJson?.pages);
    if (pages) metaNotes.pages = 'Parsed from seed JSON pages';
    const stdLevel = firstNonEmpty(trackerJson?.std_level);
    if (stdLevel) metaNotes['status.statusNote'] = 'Mapped from seed JSON std_level';
    const href = hrefFromDoiOrSeed(doi, seed);
    const docNumber = '';
    const reportLower = String(report || '').toLowerCase();
    const isDraft = reportLower.startsWith('draft-') || seed.includes('/draft-');
    const docId = deriveNonRfcDocId({ seed, report, trackerJson, titleRaw });
    if (xmlBundle) {
      const parsed = extractRefs(xmlBundle.$, docId, {
        mode: 'ietf-xml',
        xmlRaw: xmlBundle.raw,
        recordSightings: true
      });
      pendingXmlBadRefs = Array.isArray(parsed.badRefs) ? parsed.badRefs : [];
      xmlRefs = {
        normative: (parsed.references && parsed.references.normative) || [],
        bibliographic: (parsed.references && parsed.references.bibliographic) || []
      };
    }
    // No archive XML (a text-only submission, or an old draft): read the references from
    // the Datatracker page, which uses the same text layout as RFC pages.
    let xmlRefSource = 'archive XML';
    if (!xmlBundle && $seed) {
      const parsed = extractRefs($seed, docId, {
        mode: 'ietf-rfc-html',
        htmlRaw: $seed.html(),
        recordSightings: true
      });
      pendingXmlBadRefs = Array.isArray(parsed.badRefs) ? parsed.badRefs : [];
      xmlRefs = {
        normative: (parsed.references && parsed.references.normative) || [],
        bibliographic: (parsed.references && parsed.references.bibliographic) || []
      };
      xmlRefSource = 'Datatracker HTML';
    }
    if (pendingXmlBadRefs.length && typeof onBadRefs === 'function') {
      onBadRefs(pendingXmlBadRefs.map((r) => ({ ...r, docId })));
    }
    const docLabel = toIetfLabel(report || docId.replace(/^IETF\./i, ''));
    const refs = buildReferences(
      (xmlRefs.normative || []).filter(id => id !== docId),
      (xmlRefs.bibliographic || []).filter(id => id !== docId)
    );
    if (Array.isArray(refs.normative) && refs.normative.length) metaNotes['references.normative'] = `Parsed from ${xmlRefSource} references (Normative References)`;
    if (Array.isArray(refs.bibliographic) && refs.bibliographic.length) metaNotes['references.bibliographic'] = `Parsed from ${xmlRefSource} references (Informative/Bibliographic References)`;

    const classified = stdLevel
      ? classifyIetfFromStdLevel(stdLevel, { isDraft })
      : classifyIetfFromStdLevel('', { isDraft });

    const doc = {
      docId,
      docLabel,
      docTitle: titleRaw,
      docType: classified.docType,
      publicationDate,
      publisher: 'IETF',
      href,
      ...(abstract ? { abstract } : {}),
      ...(pages ? { pages } : {}),
      ...(authors.length ? { authors } : {}),
      ...(doi ? { doi } : {}),
      ...(issn ? { issn } : {}),
      ...(keywords.length ? { keywords } : {}),
      ...(Object.keys(refs).length ? { references: refs } : {}),
      status: {
        active: true,
        latestVersion: true,
        superseded: false,
        ...(classified.statusNote ? { statusNote: classified.statusNote } : {}),
        ...(isDraft ? { draft: true } : {}),
        errataExist: false
      }
    };

    Object.defineProperty(doc, '__sourceUrl', { value: seed, enumerable: false });
    Object.defineProperty(doc, '__metaNotes', { value: metaNotes, enumerable: false });
    Object.defineProperty(doc, '__metaFlags', { value: {}, enumerable: false });
    return [doc];
  }

  async function extractFromUrl(rootUrl) {
    return extractFromSeedDoc(rootUrl);
  }

  // One normalized string per RFC entry, keyed by number, for comparing two index versions.
  function rfcIndexEntries(xml) {
    const out = new Map();
    const re = /<rfc-entry>([\s\S]*?)<\/rfc-entry>/g;
    let m;
    while ((m = re.exec(String(xml || ''))) !== null) {
      const id = m[1].match(/<doc-id>\s*RFC0*(\d+)\s*<\/doc-id>/);
      if (id) out.set(id[1], m[1].replace(/\s+/g, ' ').trim());
    }
    return out;
  }

  // Scheduled runs fetch only what can have changed. A published RFC's text never changes; its
  // status does (obsoleted-by, updated-by, current-status, is-also, errata-url), and that is
  // all in its rfc-index.xml entry. So an RFC we hold is fetched only when its entry differs
  // from the committed snapshot; new RFCs and non-RFC seeds (drafts) are always fetched.
  // Without a live index there is nothing to compare: fetch everything.
  async function selectSeedsToFetch(urls, { heldIds } = {}) {
    await getRfcIndexMap();
    if (!rfcIndexLiveXml) return { urls, note: 'live RFC index unavailable, fetching all' };
    let snapshotXml = '';
    try { snapshotXml = fs.readFileSync(rfcIndexCachePath, 'utf8'); } catch {}
    if (!snapshotXml) return { urls, note: 'no RFC index snapshot, fetching all' };
    const live = rfcIndexEntries(rfcIndexLiveXml);
    const snap = rfcIndexEntries(snapshotXml);
    changedRfcs = new Set();
    const keep = [];
    let changed = 0, fresh = 0, other = 0;
    for (const url of urls) {
      const n = extractRfcNumber(url);
      if (!n) { keep.push(url); other++; continue; }
      if (!heldIds || !heldIds.has(`RFC${n}`)) { keep.push(url); fresh++; continue; }
      if (live.get(n) !== snap.get(n)) { keep.push(url); changed++; changedRfcs.add(n); }
    }
    return { urls: keep, note: `${changed} changed in the RFC index, ${fresh} new, ${other} non-RFC` };
  }

  // Write the live-fetched RFC index over the committed snapshot. Called by extractDocs
  // only when the run added/updated docs. No-op when the index came from the fallback
  // (nothing new to record) or was never fetched, or when a changed RFC failed to extract.
  function persistSourceSnapshots() {
    if (!rfcIndexLiveXml) return [];
    const missed = changedRfcs ? [...changedRfcs].filter((n) => !extractedRfcs.has(n)) : [];
    if (missed.length) {
      console.warn(`⚠️ RFC index snapshot not updated: ${missed.length} changed RFC(s) failed to extract (${missed.slice(0, 20).map((n) => `RFC${n}`).join(', ')}${missed.length > 20 ? ', …' : ''}); they are retried next run.`);
      return [];
    }
    let current = null;
    try { current = fs.readFileSync(rfcIndexCachePath, 'utf8'); } catch {}
    if (current === rfcIndexLiveXml) return [];
    fs.mkdirSync(path.dirname(rfcIndexCachePath), { recursive: true });
    fs.writeFileSync(rfcIndexCachePath, rfcIndexLiveXml);
    return [path.relative(process.cwd(), rfcIndexCachePath)];
  }

  // Requests are paced per host (politeGet), so extractDocs may fetch several seeds at once.
  return { extractFromSeedDoc, extractFromUrl, persistSourceSnapshots, selectSeedsToFetch, fetchConcurrency: 4 };
}

module.exports = { createIetfParser };
