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

/**
 * Prune MRI to keep only sightings present in the given index.
 * @param {Set<string>} index - Set of keys `${refId}||${docId}||${type}` representing current truth.
 * @param {object} opts - Options: { removeEmptyRefs?: boolean }
 * @returns {{ removedVariants: number, removedRefs: number }}
 */
function mriPruneToSightings(index, opts = {}) {
  // index: Set of keys `${refId}||${docId}||${type}` representing CURRENT truth
  // Never drop entries when the registry failed to load: every uncited entry would look
  // like it has no doc behind it.
  _loadDocumentsIndex();
  const registryLoaded = !_docIndexLoadError;
  if (opts.removeEmptyRefs !== false && !registryLoaded) {
    console.warn(`⚠️ MRI prune: registry failed to load (${_docIndexLoadError}); keeping uncited entries this run.`);
  }
  const removeEmptyRefs = opts.removeEmptyRefs !== false && registryLoaded; // default true
  const mri = _loadMRI();
  let removedVariants = 0;
  let removedRefs = 0;
  // Every entry removed, with the reason, so a run log shows exactly what a prune dropped.
  const removed = [];

  for (const [refId, entry] of Object.entries(mri.refs || {})) {
    const before = Array.isArray(entry.rawVariants) ? entry.rawVariants.length : 0;
    if (before) {
      const kept = [];
      for (const v of entry.rawVariants) {
        const key = `${refId}||${v.docId || ''}||${v.type || ''}`;
        if (index.has(key)) kept.push(v); else removedVariants++;
      }
      if (kept.length !== before) {
        entry.rawVariants = kept;
        _dirty = true;
      }
    }

    // Optionally drop the entire refId if it has no variants and isn't a source doc itself.
    // Ask the registry now rather than trusting the stored `resolution.sourcePresent`: prune runs
    // before mriFlush refreshes it, so a renamed or removed doc (CMR.ML → MOVIELABS.CMR) would
    // otherwise survive one more build as an uncited "missing" ref.
    // "A source doc itself" means its exact docId is registered. An uncited alias that only
    // resolves to a doc (`SMPTE.RP27.3.1989` → `SMPTE.RP27-3.1989`, `ISO.2022` → `ISO.2022.1994`)
    // is not one: nothing cites it, so it goes.
    const hasAny = Array.isArray(entry.rawVariants) && entry.rawVariants.length > 0;
    const isSource = !hasAny && _hasDocId(refId);
    if (removeEmptyRefs && !hasAny && !isSource) {
      delete mri.refs[refId];
      removedRefs++;
      removed.push(`${refId} (${entry.isOrphan ? 'orphan no longer cited' : 'no citations, not a registry doc'})`);
      _dirty = true;
    }
  }

  // Recompute stats
  mri.stats.uniqueRefIds = Object.keys(mri.refs || {}).length;

  // Orphan pruning — operate on both legacy unmapped[] entries AND new
  // slug-keyed refs[] entries (isOrphan===true). Drops orphans whose source
  // doc is gone, OR whose citation can now be resolved to a canonical refId
  // present as a sighting elsewhere.
  let removedOrphans = 0;

  // Build a quick set of docIds present in current truth for fast lookups
  const presentDocIds = new Set();
  for (const key of index) {
    const parts = String(key).split('||');
    if (parts.length >= 3 && parts[1]) presentDocIds.add(parts[1]);
  }

  function tryResolveOrphan(docId, cite, href, type) {
    if (!docId || !presentDocIds.has(docId)) return { docGone: true, nowResolved: false };
    let nowResolved = false;
    try {
      // Title-safe: a citation whose TITLE mentions a standard ("Overview of
      // SMPTE ST 2110 …") must not count as resolved to it.
      const rid = parseCiteDesignator(cite || '', { isRegistryDoc: (x) => !!_findSourceDocIdForRefId(x) });
      if (rid) {
        const key = `${rid}||${docId}||${type || ''}`;
        if (index.has(key)) nowResolved = true;
      }
    } catch {}
    return { docGone: false, nowResolved };
  }

  // 1. Legacy unmapped[] (should mostly be empty post-migration, but keep for safety)
  if (mri.orphans && Array.isArray(mri.orphans.unmapped)) {
    const keptOrphans = [];
    for (const o of mri.orphans.unmapped) {
      const { docGone, nowResolved } = tryResolveOrphan(o && o.docId, o && o.cite, o && o.href, o && o.type);
      if (docGone || nowResolved) {
        removedOrphans++;
        removed.push(`${(o && o.docId) || '?'} legacy orphan (${docGone ? 'source doc gone' : 'citation now resolves'})`);
        _dirty = true;
      } else {
        keptOrphans.push(o);
      }
    }
    if (keptOrphans.length !== mri.orphans.unmapped.length) {
      mri.orphans.unmapped = keptOrphans;
    }
  }

  // 2. New slug-keyed orphans in refs[]
  for (const [slug, entry] of Object.entries(mri.refs || {})) {
    if (!entry || !entry.isOrphan) continue;
    // A slug its doc still cites is never dropped — that would leave the doc
    // pointing at nothing (the MRI coverage invariant).
    if (index.has(`${slug}||${entry.sourceDoc}||bibliographic`) || index.has(`${slug}||${entry.sourceDoc}||normative`)) continue;
    const { docGone, nowResolved } = tryResolveOrphan(entry.sourceDoc, entry.citationText, entry.href, (entry.rawVariants && entry.rawVariants[0] && entry.rawVariants[0].type) || null);
    if (docGone || nowResolved) {
      delete mri.refs[slug];
      removedOrphans++;
      removed.push(`${slug} (orphan: ${docGone ? 'source doc gone' : 'citation now resolves'})`);
      _dirty = true;
    }
  }

  if (process.env.DEBUG || process.env.MSR_DEBUG) {
    console.log(`🧹 MRI prune: removedVariants=${removedVariants}, removedRefs=${removedRefs}, removedOrphans=${typeof removedOrphans === 'number' ? removedOrphans : 0}`);
  }

  return { removedVariants, removedRefs, removedOrphans: typeof removedOrphans === 'number' ? removedOrphans : 0, removed };
}

// referencing.js — shared helpers for building references from HTML
// Centralizes refMap pattern loading, cite→refId mapping, and DOM extraction

const fs = require('fs');
const path = require('path');

// ---- document registry presence index (for quick source checks) ----
// The registry is a directory of per-doc files (issue #1108); loadAllDocs()
// globs + parses them no matter where Node is launched from.
const { loadAllDocs } = require('./registry');

// Retained for debug logging only.
function _getDocsPath() {
  return path.resolve(process.cwd(), 'src/main/data/docs');
}
let _docIdIndex = null; // Set<string> of docIds from the registry
let _docIndexLoadError = null; // message of the last failed registry load, else null
let _docBaseIndex = null; // Map<string base, string[]> of docIds by base
let _doiAliasIndex = null; // Map<string SMPTE designation from DOI, string docId> where they differ
const DATED_TAIL_RE = /\.(?:\d{8}|\d{4}(?:-\d{2}){0,2})$/; // .YYYY | .YYYY-MM | .YYYY-MM-DD | .YYYYMMDD

// Strip a dated tail, unless what's left has no digits at all: in `ISO.8567`,
// `IEC.1179` or `R-REC-BT.1680` the 4 digits are the document number, not a year.
// Without this guard, base `ISO` matched every ISO doc and undated refs
// resolved to the newest one (ISO.11664-5.2024).
function _stripDatedTail(id) {
  const base = String(id).replace(DATED_TAIL_RE, '');
  return /\d/.test(base) ? base : String(id);
}

function _loadDocumentsIndex() {
  if (_docIdIndex && _docBaseIndex) return _docIdIndex;
  _docIndexLoadError = null;
  try {
    _docIdIndex = new Set();
    _docBaseIndex = new Map();
    _doiAliasIndex = new Map();

    const addId = (id) => {
      if (!id || typeof id !== 'string') return;
      _docIdIndex.add(id);
      const base = _stripDatedTail(id);
      if (base) {
        const arr = _docBaseIndex.get(base) || [];
        if (!arr.includes(id)) arr.push(id);
        _docBaseIndex.set(base, arr);
      }
    };

    for (const d of loadAllDocs()) {
      if (d && typeof d === 'object') {
        if (typeof d.docId === 'string') addId(d.docId);
        if (typeof d.docBase === 'string') addId(d.docBase);
        // SMPTE DOIs carry the designation printed on the document ("RP 86-1991"), while the
        // docId uses the library release date (`SMPTE.RP86.1990`, released 1990-06-05,
        // published 1991). Citations use the printed designation, so index it.
        const doiId = typeof d.doi === 'string' && (d.doi.match(/^10\.5594\/(SMPTE\..+)$/) || [])[1];
        if (doiId && doiId !== d.docId && typeof d.docId === 'string') _doiAliasIndex.set(doiId, d.docId);
      }
    }
  } catch (e) {
    // Don't cache a failed load: an empty index reads as "no doc behind any ref", and the MRI
    // prune would then delete every uncited alias entry. Report it and retry on the next call.
    _docIndexLoadError = (e && e.message) || String(e);
    console.warn(`⚠️ MRI: could not load the registry for ref resolution: ${_docIndexLoadError}`);
    _docIdIndex = null;
    _docBaseIndex = null;
    _doiAliasIndex = null;
    return new Set();
  }
  return _docIdIndex;
}

function _hasDocId(id) {
  if (!id) return false;
  const idx = _loadDocumentsIndex();
  return idx.has(String(id));
}

function _dateRankFromId(id) {
  // Return a numeric rank for comparing dated ids; higher = newer. Undated -> -Infinity.
  if (!id || typeof id !== 'string') return Number.NEGATIVE_INFINITY;
  // ITU editions end in YYYYMM (`R-REC-BT.709-6.201506`)
  const ym = id.match(/\.((?:19|20)\d{2})(0[1-9]|1[0-2])$/);
  if (ym) return parseInt(ym[1], 10) * 10000 + parseInt(ym[2], 10) * 100;
  // DCI editions end in YYYY-MMDD (`DCI.DCSS.v1.2.2014-0904`)
  const ymd = id.match(/\.((?:19|20)\d{2})-(0[1-9]|1[0-2])(\d{2})$/);
  if (ymd) return parseInt(ymd[1], 10) * 10000 + parseInt(ymd[2], 10) * 100 + parseInt(ymd[3], 10);
  if (_stripDatedTail(id) === id) return Number.NEGATIVE_INFINITY;
  const m = id.match(/\.(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?$|\.(\d{8})$/);
  if (!m) return Number.NEGATIVE_INFINITY;
  if (m[4]) { // YYYYMMDD
    return parseInt(m[4], 10);
  }
  const y = parseInt(m[1], 10);
  const mo = m[2] ? parseInt(m[2], 10) : 0;
  const d = m[3] ? parseInt(m[3], 10) : 0;
  return y * 10000 + mo * 100 + d;
}

function _findSourceDocIdForRefId(refId) {
  if (!refId) return null;
  _loadDocumentsIndex();
  const id = String(refId);
  // 1) exact id present
  if (_docIdIndex && _docIdIndex.has(id)) return id;
  // 1b) the SMPTE designation registered as a doc's DOI (`SMPTE.RP86.1991` → `SMPTE.RP86.1990`).
  // Same document, not another edition. An exact docId always wins over a DOI alias.
  if (_doiAliasIndex && _doiAliasIndex.has(id)) return _doiAliasIndex.get(id);
  // 2) base match: choose the latest dated docId for the same base
  const base = _stripDatedTail(id);
  let arr = _docBaseIndex ? _docBaseIndex.get(base) : null;

  // Fallback: if base map is empty (e.g., index built from array without docBase fields),
  // derive candidates by scanning docIds that start with `${base}.` (dated editions of the
  // same document). `${base}-` is a different *part* for SMPTE/ISO/IEC/AES (ST299 vs
  // ST299-1 vs ST299-2), so it is never a candidate: an undated ref must not roll to a part.
  // ITU is the exception — there `-N` is a revision of the same Recommendation (BT.709-6).
  if ((!arr || arr.length === 0) && _docIdIndex && _docIdIndex.size) {
    const dotPrefix = `${base}.`;
    const dashPrefix = /^[RT]-REC-/.test(base) ? `${base}-` : null;
    arr = [];
    for (const cand of _docIdIndex) {
      if (
        cand === base ||
        // `${base}.` + a date or version (`.2009`, `.v1.2…`), not a dotted part (`RP27.4.1994`)
        (cand.startsWith(dotPrefix) && /^(?:(?:19|20)\d{2}|v\d)/.test(cand.slice(dotPrefix.length))) ||
        (dashPrefix && cand.startsWith(dashPrefix))
      ) {
        arr.push(cand);
      }
    }
  }

  if (arr && arr.length) {
    // A dated ref names one edition. If its exact id isn't registered ("T-REC-X.509.1997") it
    // may resolve to an edition from that year (`T-REC-X.509.199706`), never to another
    // edition: ICC.1.2022 must stay ICC.1.2022, not become ICC.1.2010. Only an undated ref
    // rolls to the exact base or the newest edition.
    if (id !== base) {
      const citedYear = (id.match(/\.((?:19|20)\d{2})(?:\d{2}|\d{4}|-\d{4}|-\d{2}(?:-\d{2})?)?$/) || [])[1];
      if (!citedYear) return null;
      arr = arr.filter((c) => (c.match(/\.(\d{4})(?:\d{2}|\d{4}|-\d{4}|-\d{2}(?:-\d{2})?)?$/) || [])[1] === citedYear);
      if (!arr.length) return null;
    }
    let best = null;
    let bestRank = Number.NEGATIVE_INFINITY;
    for (const cand of arr) {
      if (cand === base) return cand; // exact base id present
      const r = _dateRankFromId(cand);
      if (r > bestRank) {
        bestRank = r;
        best = cand;
      }
    }
    // If all ranks were -Infinity (unparseable dates), just pick the first candidate
    return best || arr[0] || null;
  }
  return null;
}

function _hasDocIdOrBase(id) {
  return !!_findSourceDocIdForRefId(id);
}

function reloadDocumentsIndex() {
  _docIdIndex = null;
  _docBaseIndex = null;
  _doiAliasIndex = null;
  return _loadDocumentsIndex();
}

// ---- refMap pattern loading / normalization ----

// ---- Master Reference Index (MRI) helpers ----
// Stored as one shard per ref under src/main/reports/mri/ (see mriStore.js).
const mriStore = require('./mriStore');
let _mri = null;
let _dirty = false;

function _initEmptyMRI() {
  return {
    version: '2.0.0',
    stats: { uniqueRefIds: 0, resolvedCount: 0, knownPublisherNoDocCount: 0, unknownPublisherOrphanCount: 0 },
    refs: {},
    reverse: {},
    // Kept for backwards-compat with consumers that still read this shape;
    // new orphans are written as `refs[orphan/<sourceDoc>/<refXmlId>]` slug
    // entries, not pushed into this list.
    orphans: { unmapped: [] }
  };
}

// Stable short hash of a normalised raw <ref> XML — used to group orphans that
// represent the same citation across multiple source docs. Drops per-sighting
// `<ref id="X">` attribute + whitespace + case so equivalent citations collide.
function _contentHash(rawRef) {
  const crypto = require('crypto');
  const norm = String(rawRef || '')
    .replace(/<ref\s+id="[^"]+"/g, '<ref')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!norm) return null;
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

// Extract the `<ref id="X">` value from a raw ref block — used as the per-doc
// component of source-anchored orphan slugs.
function _refXmlIdOf(rawRef) {
  const m = String(rawRef || '').match(/<ref\s+id="([^"]+)"/);
  return m ? m[1] : null;
}

// Minimal HTML entity decode for the handful of entities APTARA / NLM XML
// commonly carries (em-dash, ampersand, smart quotes). Avoids a full XML
// dependency just to synthesise a citation string.
function _decodeXmlEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(parseInt(n, 10)); } catch { return ''; }
    });
}

// Synthesise a human-readable citation string from raw `<ref>` XML when the
// extractor didn't carry an explicit cite text. Handles both APTARA
// (`<ref_authorgrp><ref_author><init>/<ref_surname>`, `<ref_articletitle>`,
// `<ref_pubtitle>`, `<standardnum>`, `<repno>`, `<edition>`, `<publishername>`,
// `<volume>`, `<startpage>/<endpage>`, `<date><month>/<year>`) and NLM
// (`<element-citation>`/`<name><surname><given-names>`, `<article-title>`,
// `<source>`, `<publisher-name>`, `<volume>`, `<fpage>/<lpage>`, `<year>`)
// shapes — both surface during SMPTE source-ref + NLM journal-article
// extraction. Returns null when there's nothing structured to compose.
function synthesizeCiteFromRawRef(rawRef) {
  if (!rawRef || typeof rawRef !== 'string') return null;
  const s = rawRef.replace(/\s+/g, ' ');

  const get = (tag) => {
    const m = s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    if (!m) return '';
    return _decodeXmlEntities(m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  };

  // Authors — try APTARA `<ref_author>` first, then NLM `<name>` / `<string-name>`.
  const authors = [];
  const aptaraBlocks = s.match(/<ref_author>[\s\S]*?<\/ref_author>/g) || [];
  for (const block of aptaraBlocks) {
    const init = (block.match(/<init>([^<]+)<\/init>/) || [])[1] || '';
    const surname = (block.match(/<ref_surname>([^<]+)<\/ref_surname>/) || [])[1] || '';
    if (surname.trim()) {
      authors.push(_decodeXmlEntities(`${init.trim()} ${surname.trim()}`.trim()));
    }
  }
  if (authors.length === 0) {
    const nlmBlocks = s.match(/<(?:name|string-name)[^>]*>[\s\S]*?<\/(?:name|string-name)>/g) || [];
    for (const block of nlmBlocks) {
      const surname = (block.match(/<surname>([^<]+)<\/surname>/) || [])[1] || '';
      const given = (block.match(/<given-names>([^<]+)<\/given-names>/) || [])[1] || '';
      if (surname.trim()) {
        authors.push(_decodeXmlEntities(`${given.trim()} ${surname.trim()}`.trim()));
      }
    }
  }

  const parts = [];

  // Standards refs lead with their identifier number.
  const standardNum = get('standardnum');
  if (standardNum) parts.push(standardNum);

  if (authors.length) parts.push(authors.join(', '));

  const articleTitle = get('ref_articletitle') || get('article-title');
  if (articleTitle) parts.push(`"${articleTitle}"`);

  const pubTitle = get('ref_pubtitle') || get('source');
  if (pubTitle) parts.push(pubTitle);

  const repNo = get('repno');
  if (repNo) parts.push(repNo);

  const edition = get('edition');
  if (edition) parts.push(edition);

  const publisher = get('publishername') || get('publisher-name');
  if (publisher) parts.push(publisher);

  const volume = get('volume');
  if (volume) parts.push(`vol. ${volume}`);

  const startPage = get('startpage') || get('fpage');
  const endPage = get('endpage') || get('lpage');
  if (startPage) {
    if (endPage && endPage !== startPage) parts.push(`pp. ${startPage}–${endPage}`);
    else parts.push(`p. ${startPage}`);
  }

  const month = get('month');
  const year = get('year');
  if (year) parts.push(month ? `${month} ${year}` : year);

  return parts.length ? parts.join(', ').trim() : null;
}

function _stableSort(arr, keyFn) {
  return arr
    .map((v, i) => ({ v, i }))
    .sort((a, b) => {
      const ka = keyFn(a.v);
      const kb = keyFn(b.v);
      if (ka < kb) return -1;
      if (ka > kb) return 1;
      return a.i - b.i;
    })
    .map(x => x.v);
}

function _loadMRI() {
  if (_mri) return _mri;
  try {
    const loaded = mriStore.loadMri();
    _mri = loaded && typeof loaded === 'object' ? loaded : _initEmptyMRI();
  } catch {
    _mri = _initEmptyMRI();
  }
  return _mri;
}

function _ensureRef(refId) {
  const mri = _loadMRI();
  if (!mri.refs[refId]) {
    mri.refs[refId] = {
      refId,
      normalized: null,
      resolvedDocId: null,
      needsResolve: 'known-publisher-no-doc',
      contentHash: null,
      resolution: null,
      provenance: { firstSeen: null, mapSource: [], mapDetails: [] },
      rawVariants: []
    };
  }
  return mri.refs[refId];
}

function _dedupeVariants(arr) {
  const seen = new Set();
  const out = [];
  for (const r of arr) {
    const key = [
      r.docId,
      r.type,
      (r.cite || '').trim(),
      (r.href || '').trim(),
      (r.rawRef || '').trim(),
      (r.title || '').trim()
    ].join('||');
    if (!seen.has(key)) {
      seen.add(key);
      out.push(r);
    }
  }
  return out;
}

function _dedupeStrings(arr) {
  const s = new Set();
  const out = [];
  for (const v of arr) {
    if (!s.has(v)) {
      s.add(v);
      out.push(v);
    }
  }
  return out;
}

function _normalizeRawRef(value) {
  let s = (typeof value === 'string' ? value : (value == null ? '' : String(value)))
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';

  // Drop numeric list/cite wrappers, but preserve named cite tokens.
  // "4 ] ..." -> "..."
  // "[4] ..." -> "..."
  // "GIF ] ..." -> "GIF ..."
  // "[GIF] ..." -> "GIF ..."
  s = s
    .replace(/^\[\s*\d{1,4}\s*\]\s*/u, '')
    .replace(/^\d{1,4}\s*\]\s*/u, '')
    .replace(/^\[\s*([A-Za-z][A-Za-z0-9_.:-]{0,31})\s*\]\s*/u, '$1 ')
    .replace(/^([A-Za-z][A-Za-z0-9_.:-]{0,31})\s*\]\s*/u, '$1 ')
    .trim();

  // Drop trailing orphan brackets left by some extracted cite wrappers.
  s = s.replace(/\s*\[\s*$/u, '').replace(/\s*\]\s*$/u, '').trim();

  return s;
}

function mriRecordSighting({ docId, type, refId, cite, href, mapSource, mapDetail, rawRef, title }) {
  // A set id (BCP47) is recorded as a sighting of each member record.
  if (refId && REF_EXPANSIONS[refId]) {
    let last;
    for (const id of REF_EXPANSIONS[refId]) last = mriRecordSighting({ docId, type, refId: id, cite, href, mapSource, mapDetail, rawRef, title });
    return last;
  }
  const mri = _loadMRI();

  _dirty = true;

  // Keep MRI aligned with documents.json reference semantics:
  // do not record self-references (e.g., RFC2049 citing "this document").
  if (refId && docId && String(refId).trim().toUpperCase() === String(docId).trim().toUpperCase()) {
    return;
  }

  if (refId) {
    const entry = _ensureRef(refId);
    // provenance
    if (!entry.provenance.firstSeen) {
      entry.provenance.firstSeen = new Date().toISOString();
    }
    if (mapSource) {
      entry.provenance.mapSource = _dedupeStrings([...(entry.provenance.mapSource || []), String(mapSource)]);
    }
    if (mapDetail) {
      const details = [...(entry.provenance.mapDetails || []), String(mapDetail)];
      entry.provenance.mapDetails = _dedupeStrings(details);
    }
    // resolution/source presence: note if this refId exists as a source doc in documents.json
    entry.resolution = entry.resolution || {};
    // Tentative hint; final truth set in mriFlush after documents.json is finalized
    if (typeof entry.resolution.sourcePresent !== 'boolean') {
      entry.resolution.sourcePresent = _hasDocIdOrBase(refId);
    }
    // variants (merge by (docId,type); never overwrite filled fields with blanks)
    entry.rawVariants = entry.rawVariants || [];
    const norm = v => (typeof v === 'string' ? v : (v == null ? '' : String(v)));
    const newVar = {
      docId,
      type,
      cite: norm(cite),
      href: norm(href),
      rawRef: _normalizeRawRef(rawRef),
      title: title == null ? '' : String(title)
    };

    let merged = false;
    for (let i = 0; i < entry.rawVariants.length; i++) {
      const v = entry.rawVariants[i] || {};
      if (v.docId === newVar.docId && v.type === newVar.type) {
        const out = { ...v };
        // Enrich field-wise: prefer existing non-empty; fill from new when existing is empty
        out.cite   = (out.cite && out.cite.trim().length)     ? out.cite   : newVar.cite;
        out.href   = (out.href && out.href.trim().length)     ? out.href   : newVar.href;
        out.rawRef = (out.rawRef && out.rawRef.trim().length) ? out.rawRef : newVar.rawRef;
        // title can legitimately be null; treat empty-string as missing
        const oldTitle = (out.title == null || String(out.title).trim() === '') ? '' : String(out.title);
        const newTitle = (newVar.title == null || String(newVar.title).trim() === '') ? '' : String(newVar.title);
        out.title = oldTitle || newTitle || null;

        // Only mark dirty if something actually changed
        const changed = (
          out.cite !== v.cite ||
          out.href !== v.href ||
          out.rawRef !== v.rawRef ||
          (out.title || null) !== (v.title || null)
        );
        if (changed) {
          entry.rawVariants[i] = out;
        }
        merged = true;
        break;
      }
    }
    if (!merged) {
      // Normalize empty fields to '' except title→null for consistency
      const v = { ...newVar, title: (newVar.title && newVar.title.trim().length) ? newVar.title : null };
      entry.rawVariants.push(v);
    }
    // Final safety: collapse any accidental dupes
    entry.rawVariants = _dedupeVariants(entry.rawVariants);
  } else {
    // orphan — parser couldn't form a canonical refId. Mint a source-anchored
    // slug (`orphan/<sourceDoc>/<suffix>`) and write as a first-class refs[]
    // entry so it's citable from doc.references[] and queryable like any other
    // ref. contentHash lets resolveOrphans.js group sightings of the same raw
    // citation across multiple source docs.
    //
    // Suffix preference, in order:
    //   1. `<ref id="X">` attribute when raw XML carries one (PR #1111-style
    //      SMPTE source-ref extraction).
    //   2. `h:<contentHash[:8]>` derived from cite text when there's no raw
    //      XML but we have a citation string (extractDocs badRefs from HTML/
    //      free-text providers like IETF/W3C). Stable across re-runs because
    //      the hash is content-deterministic, not random.
    const refXmlIdValue = _refXmlIdOf(rawRef);
    let suffix = refXmlIdValue || null;
    if (!suffix && (cite || href)) {
      const seed = String(cite || '') + '|' + String(href || '');
      suffix = `h:${_contentHash(seed).slice(0, 8)}`;
    }
    if (docId && suffix) {
      const slug = `orphan/${docId}/${suffix}`;
      const refXmlId = refXmlIdValue || suffix; // keep sourceRefId meaningful for either path
      const created = !mri.refs[slug];
      if (created) {
        // If the extractor passed no cite text but raw XML carries enough
        // structure to synthesise one, do it now — orphan slug renderers
        // (refTree, docId page) read citationText, not rawRef.
        const synthCite = cite || synthesizeCiteFromRawRef(rawRef);
        mri.refs[slug] = {
          refId: slug,
          isOrphan: true,
          sourceDoc: docId,
          sourceRefId: refXmlId,
          citationText: synthCite || null,
          href: href || null,
          title: title || null,
          rawRef: rawRef || null,
          // Hash from rawRef when present (canonical for XML-source orphans);
          // fall back to cite+href seed so cite-only orphans (extractDocs
          // badRefs etc.) still get a stable contentHash for cross-sighting
          // dedup at resolve-time.
          contentHash: rawRef
            ? _contentHash(rawRef)
            : _contentHash(String(cite || '') + '|' + String(href || '')),
          resolvedDocId: null,
          needsResolve: 'unknown-publisher',
          rawVariants: [{ docId, type, cite, href, rawRef, title }],
          provenance: {
            firstSeen: new Date().toISOString(),
            mapSource: mapSource ? [String(mapSource)] : ['orphan-mint'],
            mapDetails: mapDetail ? [String(mapDetail)] : [],
          },
        };
      } else {
        // Same slug seen again — should be rare (same doc, same refXmlId). Merge variants idempotently.
        const ent = mri.refs[slug];
        ent.rawVariants = ent.rawVariants || [];
        const exists = ent.rawVariants.some((v) => v && v.docId === docId && v.type === type);
        if (!exists) ent.rawVariants.push({ docId, type, cite, href, rawRef, title });
      }
      // Return the slug so callers can cite it from doc.references[].
      // (stats are computed once in mriFlush — recounting refs here on every
      // sighting was O(sightings × refs) and ~90% of a full MRI build.)
      // `created`: new to the MRI this run (a run log lists these, not every orphan seen).
      return { mintedSlug: slug, kind: 'orphan-slug', created };
    } else {
      // Can't mint a deterministic slug (missing docId or <ref id="...">) — fall
      // back to the legacy unmapped[] path so we don't drop the citation entirely.
      // resolveOrphans.js / a future cleanup can lift these once they have enough
      // anchor data to slug-ify.
      mri.orphans = mri.orphans || { unmapped: [] };
      const orphan = { docId, type, cite, href, rawRef, title };
      const key = JSON.stringify(orphan);
      const exists = (mri.orphans.unmapped || []).some(x => JSON.stringify(x) === key);
      if (!exists) (mri.orphans.unmapped ||= []).push(orphan);
    }
  }

  return { mintedSlug: null, kind: refId ? 'canonical' : 'legacy-unmapped' };
}

// Normalise every entry for output (stable key/array order) and re-check
// source presence against the finalized documents index. Mutates entries'
// resolution / resolvedDocId / needsResolve and flags _dirty on any change.
function _buildRefsOut(mri) {
  const refsOut = {};
  for (const k of Object.keys(mri.refs || {}).sort()) {
    const e = mri.refs[k];
    const sortedVariants = _stableSort(e.rawVariants || [], v => `${v.docId}||${v.type}||${(v.cite || '').toLowerCase()}`);
    const sortedMapSource = (e.provenance?.mapSource || []).slice().sort();
    const sortedMapDetails = (e.provenance?.mapDetails || []).slice(); // keep order

    // Final authority: check documents.json (docId and docBase) now that it should be finalized
    const matchDocId = e.isOrphan ? null : _findSourceDocIdForRefId(e.refId);
    const present = !!matchDocId;
    e.resolution = e.resolution || {};
    const prevPresent = !!e.resolution.sourcePresent;
    const prevDoc = e.resolution.sourceDocId || null;
    if (present !== prevPresent || matchDocId !== prevDoc) {
      e.resolution.sourcePresent = present;
      e.resolution.sourceDocId = matchDocId || null;
      if (present && !e.resolution.firstConfirmedSourceAt) {
        e.resolution.firstConfirmedSourceAt = new Date().toISOString();
      }
      _dirty = true;
    }
    // Keep slug-schema fields in sync with resolution truth.
    if (present) {
      if (e.resolvedDocId !== matchDocId) { e.resolvedDocId = matchDocId; _dirty = true; }
      if (e.needsResolve !== null) { e.needsResolve = null; _dirty = true; }
    } else if (!e.isOrphan) {
      // Canonical-form refs with no docId-as-itself match.
      // N-to-1 slug→docId pointer survives if extractor wrote a
      // resolvedDocId that's still in the registry (e.g. IETF draft
      // refId like `IETF.draft-ietf-tls-rfc8446bis-03` resolved to
      // the published `RFC8446`; parser-family resolutions ditto).
      // mriFlush is NOT the sole authority on resolvedDocId — it only
      // fills the null case and (here) demotes pointers that have
      // gone stale. A pointer that this presence check set itself
      // (resolvedDocId === the previous sourceDocId) is not an extractor
      // mapping: once the check no longer confirms it, it goes too.
      const flushOwned = !!prevDoc && e.resolvedDocId === prevDoc;
      if (e.resolvedDocId && !flushOwned && _hasDocIdOrBase(e.resolvedDocId)) {
        if (e.needsResolve !== null) { e.needsResolve = null; _dirty = true; }
      } else {
        if (e.resolvedDocId !== null) { e.resolvedDocId = null; _dirty = true; }
        if (e.needsResolve !== 'known-publisher-no-doc') { e.needsResolve = 'known-publisher-no-doc'; _dirty = true; }
      }
    }

    refsOut[k] = {
      refId: e.refId,
      normalized: e.normalized || null,
      resolvedDocId: e.resolvedDocId || null,
      needsResolve: e.needsResolve || null,
      contentHash: e.contentHash || null,
      isOrphan: e.isOrphan || undefined,
      sourceDoc: e.sourceDoc || undefined,
      sourceRefId: e.sourceRefId || undefined,
      citationText: e.citationText || undefined,
      href: e.href || undefined,
      title: e.title || undefined,
      rawRef: e.rawRef || undefined,
      resolution: e.resolution || null,
      provenance: {
        firstSeen: e.provenance?.firstSeen || null,
        mapSource: sortedMapSource.length ? sortedMapSource : undefined,
        mapDetails: sortedMapDetails.length ? sortedMapDetails : undefined
      },
      rawVariants: sortedVariants.length ? sortedVariants : undefined
    };
  }
  // Drop undefined-valued fields now so shards match what JSON.stringify
  // would have emitted into the monolith.
  return JSON.parse(JSON.stringify(refsOut));
}

mriFlush
// Re-extraction: replace what an earlier sighting recorded for (docId, type).
// mriRecordSighting deliberately keeps existing non-empty cite / rawRef, so a
// corrected re-parse of the same source (e.g. the FTXML ref-list fix) would
// never land through it. For an orphan slug the doc itself minted, the entry's
// citationText / rawRef / title / contentHash are replaced as well.
// Returns false when refId is not in the MRI (caller mints instead).
function mriReplaceSighting({ docId, type, refId, cite, href, rawRef, title }) {
  const mri = _loadMRI();
  const entry = mri.refs && mri.refs[refId];
  if (!entry) return false;
  _dirty = true;
  entry.rawVariants = (entry.rawVariants || []).filter((v) => !(v && v.docId === docId && v.type === type));
  entry.rawVariants.push({
    docId,
    type,
    cite: cite == null ? '' : String(cite),
    href: href == null ? '' : String(href),
    rawRef: _normalizeRawRef(rawRef),
    title: title && String(title).trim() ? String(title) : null,
  });
  entry.rawVariants = _dedupeVariants(entry.rawVariants);
  if (entry.isOrphan && entry.sourceDoc === docId) {
    entry.citationText = cite || synthesizeCiteFromRawRef(rawRef) || null;
    entry.rawRef = rawRef || null;
    entry.title = title || null;
    entry.href = href || null;
    if (rawRef) entry.contentHash = _contentHash(rawRef);
  }
  return true;
}

function mriFlush(opts = {}) {
  const { force = false } = opts;
  const mri = _loadMRI();
  const fileExists = mriStore.mriExists();
  const shouldWrite = force || _dirty || !fileExists;

  // Ensure documents index reflects the final state of this run
  try { reloadDocumentsIndex(); } catch {}

  // Optionally, print debug info about which documents.json path was used
  if (process.env.DEBUG || process.env.MSR_DEBUG) {
    try { console.log(`🔎 Using documents.json at: ${_getDocsPath()}`); } catch {}
  }

  const refsOut = _buildRefsOut(mri);
  const refsList = Object.values(refsOut);
  const out = {
    // Hard-bump to v2 — the on-disk schema (resolvedDocId, needsResolve,
    // contentHash, slug-keyed orphan refs[]) is no longer v1.0.0, and we
    // don't want stale `version: "1.0.0"` strings lingering in the store
    // after migration. If we ever cut v3 this becomes a version()-aware step.
    version: '2.0.0',
    stats: {
      uniqueRefIds: refsList.length,
      resolvedCount: refsList.filter((r) => !!r.resolvedDocId).length,
      knownPublisherNoDocCount: refsList.filter((r) => r.needsResolve === 'known-publisher-no-doc').length,
      unknownPublisherOrphanCount: refsList.filter((r) => r.needsResolve === 'unknown-publisher').length,
    },
    refs: refsOut,
    reverse: mri.reverse || {},
    orphans: {
      unmapped: (mri.orphans?.unmapped || []).slice(0, 200)
    }
  };
  const orphanCount = out.orphans.unmapped.length;
  const root = mriStore.DEFAULT_ROOT;

  if (!shouldWrite) {
    return { path: root, wrote: false, reason: 'unchanged', uniqueRefIds: out.stats.uniqueRefIds, orphanCount };
  }

  // The store only rewrites files whose content changed — a flush with no
  // content change is a no-op.
  const res = mriStore.writeMri(out);
  _dirty = false;
  if (!res.changed) {
    return { path: root, wrote: false, reason: 'unchanged', uniqueRefIds: out.stats.uniqueRefIds, orphanCount };
  }
  return { path: root, wrote: true, uniqueRefIds: out.stats.uniqueRefIds, orphanCount, shardsWritten: res.written, shardsDeleted: res.deleted };
}

function mriEnsureFile() {
  // Will write if file is missing; otherwise no-op thanks to dirty guard
  return mriFlush({ force: false });
}
let _patternIndex = null;
let _refMapLoadError = null;

function _normalizePatterns(val) {
  if (Array.isArray(val)) return val.filter(v => typeof v === 'string' && v.trim().length > 0);
  if (typeof val === 'string' && val.trim().length > 0) return [val];
  return [];
}

function _buildPatternIndex(refMap) {
  const out = [];
  if (!refMap || typeof refMap !== 'object') return out;
  const byCitePatterns = refMap.byCitePatterns || {};
  for (const [refId, patternsVal] of Object.entries(byCitePatterns)) {
    const patterns = _normalizePatterns(patternsVal);
    if (!patterns.length) continue;
    for (const pat of patterns) {
      const m = pat.match(/^\s*\/(.*)\/([a-z]*)\s*$/i);
      if (m) {
        const body = m[1];
        const flags = m[2] || 'i';
        try { out.push({ type: 'regex', re: new RegExp(body, flags), refId }); } catch {/* ignore bad regex */}
      } else {
        const key = String(pat).replace(/\s+/g, ' ').trim().toLowerCase();
        if (key) out.push({ type: 'plain', key, refId });
      }
    }
  }
  return out;
}

function _lazyLoadPatternIndex() {
  if (_patternIndex) return _patternIndex;
  try {
    const refMapPath = path.resolve(process.cwd(), 'src/main/input/refMap.json');
    const raw = fs.readFileSync(refMapPath, 'utf-8');
    const refMap = JSON.parse(raw);
    _patternIndex = _buildPatternIndex(refMap);
  } catch (e) {
    _refMapLoadError = e;
    _patternIndex = [];
  }
  return _patternIndex;
}

function reloadRefMap() {
  _patternIndex = null;
  _refMapLoadError = null;
  return _lazyLoadPatternIndex();
}

// ---- cite→refId helpers ----
function mapRefByCiteDiag(text) {
  if (!text) return { refId: null, mapSource: null, mapDetail: null };
  const idx = _lazyLoadPatternIndex();
  const raw = String(text);
  const norm = raw.replace(/\s+/g, ' ').trim().toLowerCase();
  // plain first
  for (const p of idx) {
    if (p.type === 'plain' && p.key === norm) {
      return { refId: p.refId, mapSource: 'plain', mapDetail: `=${norm}` };
    }
  }
  // regex next
  for (const p of idx) {
    if (p.type === 'regex') {
      try {
        if (p.re.test(raw)) return { refId: p.refId, mapSource: 'regex', mapDetail: p.re.toString() };
      } catch {}
    }
  }
  return { refId: null, mapSource: null, mapDetail: null };
}

function mapRefByCite(text) {
  if (!text) return null;
  const idx = _lazyLoadPatternIndex();
  const norm = String(text).replace(/\s+/g, ' ').trim().toLowerCase();
  // 1) plain exact matches first (normalized)
  for (const p of idx) {
    if (p.type === 'plain' && p.key === norm) return p.refId;
  }
  // 2) regex patterns
  for (const p of idx) {
    if (p.type === 'regex') { try { if (p.re.test(text)) return p.refId; } catch {} }
  }
  return null;
}

// European/French citation typography (CST, AFNOR and other non-English sources), normalised
// before the publisher families run:
//   "ISO 26 428 – 3" / "ISO26 428 – 2" / "ISO/DIS 26 428 – 3" → "ISO 26428-3" / "ISO DIS 26428-3"
//   "ISO/R 1996 :1971" → "ISO 1996:1971";  "SMPTE RP 200 :2012" → "SMPTE RP 200:2012"
//   "UIT-R" / "CEI 61672-1" → "ITU-R" / "IEC 61672-1";  "ITU–R : BT 709 - 6" / "ITU-BT.709" → "ITU-R BT.709-6" / "ITU-R BT.709"
//   "SMPTE ST2067-40", "SMPTE, «RP 177-1993", "le SMPTE (268M-2003)" → "SMPTE ST 2067-40", "SMPTE RP 177-1993", "SMPTE 268M-2003"
//   "EBU – R95" / "EBU–R 95" → "EBU R95"
function normalizeCiteTypography(text) {
  const D = '[\\u2010-\\u2015-]'; // hyphen and dash family
  let s = String(text || '').replace(/[\u00A0\u2009\u202F]/g, ' ');
  s = s.replace(new RegExp(`\\bUIT\\s*${D}\\s*([RT])\\b`, 'g'), 'ITU-$1')
    .replace(/\bCEI\s+(?=\d)/g, 'IEC ')
    .replace(new RegExp(`\\bITU\\s*${D}\\s*([RT])\\b`, 'g'), 'ITU-$1')
    .replace(/\bITU-([RT])\s*:\s*/g, 'ITU-$1 ')
    .replace(/\bITU-(BT|BS)(?=[.\s]\d)/g, 'ITU-R $1')
    .replace(new RegExp(`\\b(ITU-[RT]\\s+[A-Z]{1,2})\\s+(\\d+)\\s*${D}\\s*(\\d+)\\b`, 'g'), '$1.$2-$3');
  s = s.replace(/\bISO\s*\/\s*(DIS|FDIS|CD|FCD|WD|CDV)\s+/g, 'ISO $1 ')
    .replace(/\bISO\s*\/\s*R\s*(?=\d)/g, 'ISO ')
    .replace(/\b(ISO|IEC)((?:\s*\/\s*(?:IEC|CIE))?(?:\s+(?:DIS|FDIS|CD|FCD|WD|CDV))?)\s*(\d{1,3})\b (\d{3})\b/g, '$1$2 $3$4')
    .replace(new RegExp(`\\b((?:ISO|IEC)(?:\\s*\\/\\s*(?:IEC|CIE))?(?:\\s+(?:DIS|FDIS|CD|FCD|WD|CDV))?\\s+\\d{3,6})\\s*[\\u2010-\\u2015]\\s*(\\d{1,3})\\b(?!\\d)|\\b((?:ISO|IEC)(?:\\s*\\/\\s*(?:IEC|CIE))?(?:\\s+(?:DIS|FDIS|CD|FCD|WD|CDV))?\\s+\\d{3,6})\\s+-\\s*(\\d{1,3})\\b(?!\\d)`, 'g'), (m0, a, b, c, d) => `${a || c}-${b || d}`);
  // SMPTE part after an en dash: "ST 2110–10", "ST2071–1"
  s = s.replace(/\b((?:ST|RP|RDD|EG)\s*\d{1,4})\s*[\u2010-\u2015]\s*(\d{1,3})\b(?!\d)/g, '$1-$2');
  // Year colon with stray spaces: "RP 200 :2012", "ST 291–1: 2011"
  s = s.replace(/(\d)\s*:\s+((?:19|20)\d{2})\b/g, '$1:$2').replace(/(\d)\s+:\s*((?:19|20)\d{2})\b/g, '$1:$2');
  s = s.replace(/\bSMPTE\s*,\s*[«"\u201C]\s*(?=(?:ST|RP|RDD|EG)\s*\d)/g, 'SMPTE ')
    .replace(/\bSMPTE\s+(ST|RP|RDD|EG|AG|OV|ECR)(?=\d)/g, 'SMPTE $1 ')
    .replace(/\bSMPTE\s*\(\s*(?=\d{1,4}M\b)/g, 'SMPTE ');
  // UER (Union européenne de radio-télévision) is the EBU in French; "EBU-Tech 3341" → "EBU Tech 3341"
  s = s.replace(new RegExp(`\\bUER\\s*${D}\\s*(?=[RD]\\s*\\d|Tech)`, 'g'), 'EBU-')
    .replace(new RegExp(`\\bEBU\\s*${D}\\s*Tech\\b`, 'g'), 'EBU Tech');
  s = s.replace(new RegExp(`\\bEBU\\s*${D}?\\s*([RD])\\s*(?=\\d)`, 'g'), 'EBU $1');
  return s;
}

// Citations of a document set that the registry holds as separate records. parseRefId
// returns the set id; mriRecordSighting and extractDocs record each member instead.
// BCP 47 = RFC 5646 (language tags) + RFC 4647 (matching), used only when the cite
// doesn't name one of them.
const REF_EXPANSIONS = { BCP47: ['RFC5646', 'RFC4647'] };
function expandRefId(refId) {
  return (refId && REF_EXPANSIONS[refId]) || [refId];
}

// Main parser: derive a canonical refId from a citation text + optional href
// Bibliography styles (SMPTE's journal among them) lead with the publisher
// before the designator: "SMPTE, ST 2084:2014, “…”", "International
// Organization for Standardization/International Electrotechnical Commission
// (ISO/IEC) 23009-1:2019", "International Telecommunication Union-
// Radiocommunication (ITU-R), Recommendation BT.709-6", "SMPTE, EG 432-1: 2010".
// Reduce the lead-in to the bare designator the parser families already read.
const LEAD_IN_BODIES = 'ISO\\/IEC|ISO|IEC|ITU-R|ITU-T|ITU|ETSI|IETF|IEEE|CTA|ATSC|EBU|AES|SMPTE|ANSI|DVB|CIE';
function normalizePublisherLeadIn(text) {
  return String(text || '')
    // Only a spelled-out name (words, no digits — not "CEA-608-E (ANSI)") and only
    // when a designator follows (not a date: W3C author-date keeps its long form).
    .replace(new RegExp(`^[A-Z][A-Za-z.&/'’ \u2013\u2014-]{3,160}?\\(\\s*(${LEAD_IN_BODIES})\\s*\\)\\s*,?\\s*(?=(?:[A-Z]{1,4}[ -]?)?\\d|Recommendation\\b|[A-Z]{2,5}-\\d)`), '$1 ')
    .replace(/\bI?IS[O0]\s*\/\s*IEC\b/g, 'ISO/IEC')                // source typos "IISO/IEC", "IS0/IEC"
    .replace(/([A-Za-z0-9.])\s*[\u2013\u2014]\s*(\d)/g, '$1-$2')     // "BT.2100–2", "2059–1"
    .replace(/^SMPTE\s*,\s*/, 'SMPTE ')
    .replace(/^EBU\s+Tech(?:nical)?\.?\s+Doc(?:ument)?\.?\s+(?=\d)/i, 'EBU Tech ')   // "EBU Technical Document 3344"
    // Spelled-out document type: "SMPTE Recommended Practice 168", "SMPTE Standard 2084"
    .replace(/^SMPTE\s+(Standard|Recommended Practice|Engineering Guideline)\s+(?=\d)/,
      (_, t) => `SMPTE ${{ Standard: 'ST', 'Recommended Practice': 'RP', 'Engineering Guideline': 'EG' }[t]} `)
    .replace(/\bSMPTE\s+(ST|RP|EG|RDD|OV)\s*,\s*(?=\d)/, 'SMPTE $1 ')   // "SMPTE ST, 2059-1:2021"
    .replace(/\b(ST|RP|EG|RDD|OV)-(?=\d)/g, '$1 ')                   // "ST-2022-6", "ST-352"
    // ITU-R only: "ITU-T Recommendation X.660, July 2011" must keep its "Recommendation"
    // so the dated ITU-T block (T-REC-X.660.2011) matches, not the undated sector block.
    .replace(/\b(ITU-R)\s*,?\s*Recommendation\s+/, '$1 ')
    .replace(/\b((?:ST|RP|EG|RDD|OV|AG)\s*\d+[A-Z]?(?:-\d+)*)\s*:\s+((?:19|20)\d{2})\b/, '$1:$2');
}

// Citation text as printed, from a JATS/NLM <ref> (or plain text): the
// <mixed-citation> (else <element-citation>, else the body) without its
// <label> number, tags joined WITHOUT inserted spaces, entities decoded and
// punctuation spacing tidied — "Xu , “ Survey ,” 16 ( 3 ): 645 – 678" →
// "Xu, “Survey,” 16(3): 645–678".
function tidyCiteText(rawRef) {
  const src = String(rawRef || '');
  const pick = (t) => { const m = src.match(new RegExp(`<${t}\\b[^>]*>([\\s\\S]*?)</${t}>`, 'i')); return m ? m[1] : null; };
  const body = pick('mixed-citation') || pick('element-citation') || src.replace(/<ref\b[^>]*>|<\/ref>/g, '');
  return body
    .replace(/<label\b[^>]*>[\s\S]*?<\/label>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ''; } })
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?)\]”’])/g, '$1')
    .replace(/([(\[“‘])\s+/g, '$1')
    .replace(/(\d)\s*([\u2013\u2014])\s*(\d)/g, '$1$2$3')
    .trim();
}

// The link a JATS/NLM <ref> carries: its <uri> (text or xlink:href) or
// <ext-link xlink:href>, else its <pub-id pub-id-type="doi"> as a doi.org URL.
// Trailing sentence punctuation is trimmed. Returns '' when there is none.
function citeHref(rawRef) {
  const src = String(rawRef || '');
  const clean = (u) => String(u || '').replace(/&amp;/g, '&').replace(/\s+/g, '').replace(/[.,;:)\]]+$/, '');
  const attr = src.match(/<(?:uri|ext-link)\b[^>]*\bxlink:href=["']([^"']+)["']/i);
  if (attr && /^https?:\/\//i.test(clean(attr[1]))) return clean(attr[1]);
  const uri = src.match(/<uri\b[^>]*>([\s\S]*?)<\/uri>/i);
  if (uri && /^https?:\/\//i.test(clean(uri[1].replace(/<[^>]+>/g, '')))) return clean(uri[1].replace(/<[^>]+>/g, ''));
  const doi = src.match(/<pub-id\b[^>]*pub-id-type=["']doi["'][^>]*>([^<]+)<\/pub-id>/i);
  if (doi) return `https://doi.org/${clean(doi[1])}`;
  return '';
}

// The designator a free-text bibliography entry cites, read with its quoted
// TITLE removed — so a paper whose title merely mentions a standard ("Is SMPTE
// ST 2110 the future of your facility?") is never pulled onto it, while both
// publisher-first ("SMPTE, ST 2084:2014, “…”") and author-first ("R. Pantos,
// “HTTP Live Streaming,” IETF RFC 8216, 2017") styles resolve. The text before
// the title is tried first. SMPTE standard DOIs (10.5594/SMPTE.ST2110-20.2022)
// map to the standard. Never taken: a bare DOI that isRegistryDoc(id) doesn't
// know, an ISBN (the proceedings volume, not the paper), a year read as a
// number ("(CTA), 2021"), a malformed id ("ISO.11172-"), a study group. A
// designator found only AFTER the title is also refused when the entry is a
// meeting / proceedings / session / draft ("ITU-T Q.6/SG16 VCEG 13th Meeting",
// "draft-pantos-hls-rfc8216bis") unless it is a registry doc. Returns refId or null.
const DESIGNATOR_BODIES = /\b(SMPTE|ISO|IEC|ITU|ETSI|IETF|IEEE|CTA|CEA|ATSC|EBU|AES|ANSI|DVB|CIE|RFC|DCI|SCTE)\b/;
const VENUE_WORDS = /\b(proceedings|proc\.|presented at|session|symposium|meeting|draft)\b/i;
function parseCiteDesignator(cite, { isRegistryDoc = () => false } = {}) {
  const text = String(cite || '');
  const tryParse = (s) => {
    if (!DESIGNATOR_BODIES.test(s)) return null;
    let id = null;
    try { id = parseRefId(s); } catch { return null; }
    if (!id) return null;
    id = id.replace(/^10\.5594-(SMPTE\..+)$/, '$1');
    if (/^10\./.test(id) && !isRegistryDoc(id)) return null;
    if (/^T-REC-SG\./.test(id) || /^ISBN\./.test(id) || /^[A-Za-z]+\.(?:19|20)\d{2}$/.test(id) || /-$/.test(id)) return null;
    return id;
  };
  const head = text.split(/[“"]/)[0];
  const fromHead = tryParse(head);
  if (fromHead) return fromHead;
  const withoutTitle = text.replace(/“[^”]*”/g, ' ').replace(/"[^"]*"/g, ' ');
  if (withoutTitle === head) return null;
  const fromTail = tryParse(withoutTitle);
  if (!fromTail) return null;
  if (VENUE_WORDS.test(withoutTitle) && !isRegistryDoc(fromTail)) return null;
  return fromTail;
}

function urlFromCiteText(text) {
  const joined = String(text || '')
    .replace(/&lt;|&gt;/g, ' ')
    .replace(/(https?:\/\/[^\s<>"]*[\/-])\s+(?=[A-Za-z0-9])/g, '$1');
  // The first URL printed, bare "www." ones included: VSF TR-11 gives its PDF as
  // "www.vsf.tv/…" before a GitHub link, and the PDF is the document cited.
  const m = joined.match(/(?:https?:\/\/|\bwww\.)[^\s<>"]+/i);
  if (!m) return '';
  const url = m[0].replace(/[.,;:)\]]+$/, '');
  return /^www\./i.test(url) ? `https://${url}` : url;
}

// Another body's "Request for Comments" series (OSF DCE RFCs), not the IETF's.
function otherSeriesRfc(text) {
  return /\b(?:DCE|OSF|Open\s+Software\s+Foundation)\s+(?:Request\s+for\s+Comments?|RFC)\b/i.test(String(text || ''));
}

// DOI case: the DOI system resolves any case to the same document, but an ID must be spelled one
// way or one document splits into two MRI entries (10.1109-IEEESTD… / 10.1109-ieeestd…). These
// give the publisher's own spelling for the publishers whose cites come in both cases. SMPTE
// (10.5594) is never touched: its registry keeps J and j DOIs as different documents.
//   NIST: series uppercase (FIPS, SP), a part letter uppercase (800-56A), "pt" and the "r"
//   revision lowercase (800-57pt1r5, 800-56Ar3) — NIST's DOI spelling.
// A cite's "Accessed: Nov. 19, 2022" (or "Retrieved …") is when the link was read, not the edition.
function citeWithoutAccessDate(text) {
  return String(text || '').replace(/\b(?:Accessed|Retrieved|Last\s+accessed)(?:\s+on)?:?\s*(?:[A-Z][a-z]{2,8}\.?\s+)?(?:\d{1,2}(?:st|nd|rd|th)?,?\s*)?(?:[A-Z][a-z]{2,8}\.?,?\s+)?(?:19|20)\d{2}\b/gi, ' ');
}
function canonicalNistNumber(num) {
  return String(num || '').toUpperCase().replace(/PT(?=\d)/g, 'pt').replace(/-UPD(\d+)/g, '-upd$1').replace(/R(\d+)$/, 'r$1');
}
function canonicalNistId(id) {
  const m = String(id || '').match(/^([A-Za-z]+)\.(.+)$/);
  return m ? `${m[1].toUpperCase()}.${canonicalNistNumber(m[2])}` : String(id || '');
}
//   IEEE (10.1109) registers uppercase suffixes; Springer's old series is BF… / BFb….
function canonicalDoiCase(doi) {
  const m = String(doi || '').match(/^(10\.\d{4,9})\/(.+)$/);
  if (!m) return doi;
  if (m[1] === '10.1109') return `${m[1]}/${m[2].toUpperCase()}`;
  if (m[1] === '10.1007') return `${m[1]}/${m[2].replace(/^bfb(?=\d)/i, 'BFb').replace(/^bf(?=\d)/i, 'BF')}`;
  return doi;
}

function parseRefId(text, href = '', opts = {}) {
  const wantDiag = !!opts.wantDiag;
  // allow explicit cite→refId normalization via refMap.json
  const diag = mapRefByCiteDiag(text);
  if (diag.refId) return wantDiag ? { refId: diag.refId, diag } : diag.refId;
  text = normalizePublisherLeadIn(normalizeCiteTypography(text));
  // "ANSI INCITS.342:2001" (RFC3821) → "INCITS 342-2001"; a W3C TR name wrapped after its stage
  // ("W3C REC REC- html40-19980424", RFC5122) is rejoined.
  // also "ANSI/INCITS 357:2002" (RFC4172)
  // Cited-RFC batch 1: "US FIPS197" (RFC3607), "ANSI Std. X3.139-1987" (RFC2816), "ANSI
  // X3.269:1996" (RFC3347), "W3C REC REC-CSS2- 19980512" with the date wrapped (RFC5022).
  // Cited-RFC batch 4: "ANSI/ASHRAE Standard 135-2016" (RFC8163); 'ISO/IEC, "Standard 13818-1, …"' (RFC6776).
  // (Not an addenda package: "Addenda an, at, … to ANSI/ASHRAE Standard 135-2012" stays an orphan.)
  if (!/\bAddend/i.test(String(text || ''))) text = String(text || '').replace(/\bANSI\/ASHRAE\s+Standard\s+(?=\d)/g, 'ANSI/ASHRAE ');
  text = String(text || '')
    .replace(/\bISO(\s*\/\s*IEC)?,\s*["“]Standard\s+(?=\d)/g, 'ISO$1 Standard ');
  // Weekly run 2026-10-20: "ANSI/INCITS, 350-2003" (RFC8881), "3GPP …, TS.29.281" (RFC9301).
  text = String(text || '').replace(/\bINCITS,\s+(?=\d{2,4}-(?:19|20)\d{2}\b)/g, 'INCITS ')
    .replace(/\bTS\.(?=\d{2}\.\d{3}\b)/g, 'TS ');
  // Cited-RFC batch 3: a designator leading the cite with its body named later — ETSI
  // ("TS 101 812, "…", v1.2.1, European Telecommunications Standards Institute", RFC4259) and
  // ATSC ("A/54A, "…", Advanced Television Systems Committee (ATSC)"); "3GPP TS33.402" (RFC5836);
  // "ITU-T Doc. G.663" (RFC4054).
  if (/^\s*(?:TS|TR|EN|ES|EG|ETS)\s+\d{3}\s+\d{3}\b/.test(String(text || '')) && /\bEuropean\s+Telecommunications?\s+Standards?\s+Institute\b|\bETSI\b/.test(String(text || ''))) text = `ETSI ${String(text).trim()}`;
  if (/^\s*A\/\d+[A-Z]?\b/.test(String(text || '')) && /\bATSC\b|Advanced\s+Television\s+Systems\s+Committee/.test(String(text || ''))) text = `ATSC ${String(text).trim()}`;
  text = String(text || '').replace(/\b3GPP\s+TS(?=\d{2}\.\d{3})/g, '3GPP TS ').replace(/\bITU-T\s+Doc\.\s+(?=[A-Z]\.\d)/g, 'ITU-T Recommendation ');
  // Cited-RFC batch 2: "ITU-T G.G.8011.1" (RFC6004), "NIST SP800- 38B" (RFC6218),
  // "FIP PUBS 188" (RFC6274).
  text = String(text || '').replace(/\bG\.G\.(?=\d)/g, 'G.')
    .replace(/\bNIST\s+SP\s*800-\s*(?=\d)/g, 'NIST SP 800-')
    .replace(/\bFIP\s+PUBS?\b/g, 'FIPS PUB');
  text = String(text || '').replace(/\bU\.?S\.?\s+FIPS(\d{2,3})\b/g, 'US FIPS $1')
    .replace(/\bANSI\s+Std\.?\s+(?=X\d)/g, 'ANSI ')
    .replace(/\b(X\d{1,2}\.\d{1,3}):((?:19|20)\d{2})\b/g, '$1-$2')
    .replace(/\b((?:REC|CR|PR|WD|NOTE)-[A-Za-z][\w.-]*-)\s+((?:19|20)\d{6})\b/g, '$1$2')
    // "ITU-T Recommedation Y.2111" (RFC5431), "ITU-T Recomendation G.8271/Y.1366" (RFC8169)
    .replace(/\bReco(?:mmedation|mendation)\b/g, 'Recommendation')
    // 'ITU-T, "…", Series H H.239, July 2003' (RFC4796)
    .replace(/\bSeries\s+([A-Z])\s+(?=\1\.\d)/g, 'Recommendation ');
  text = String(text || '').replace(/\bANSI\s*\/\s*INCITS\b/g, 'ANSI INCITS')
    .replace(/\bINCITS[.\s](\d{2,4})(?::|-)((?:19|20)\d{2})\b/g, 'INCITS $1-$2')
    .replace(/\b(REC|WD|CR|PR|NOTE)-\s+([a-z][\w.-]*-(?:19|20)\d{6})\b/g, '$1-$2');
  // A part number wrapped onto the next line: "ISO/IEC 9594- 8:2001" (RFC3546, RFC4510) gave "ISO.9594-".
  text = String(text || '').replace(/(\bISO(?:\s*\/\s*(?:IEC|DIS|FDIS|CD))?\s+\d{3,5})-\s+(\d)/g, '$1-$2');
  // No link: use a URL printed in the citation (old RFCs), rejoining one wrapped
  // across lines ("…/TR/2000/WD-xsl- 20000327/xslspec.html", RFC3075).
  if (!href) href = urlFromCiteText(text);
  // A 3GPP spec named only by its DynaReport link: '3GPP, "…", version 18.4.0, September 2023,
  // <https://www.3gpp.org/DynaReport/24008.htm>' (RFC9463). The link gives the number; the
  // 3GPP rule below dates it from the cite.
  {
    const m = /\b3GPP\b/.test(String(text || '')) && !/\bT[SR]\s*\d{2}\.\d{3}\b/.test(String(text || ''))
      && String(href || '').match(/3gpp\.org\/DynaReport\/(\d{2})(\d{3})\.htm/i);
    if (m) text = `${String(text).trim()} 3GPP TS ${m[1]}.${m[2]}`;
  }

  // --- ALLPARTS hinting from cite text ---
  // Some sources explicitly cite a standard as "(all parts)". Preserve that intent
  // by emitting a pseudo-id with the `.ALLPARTS` suffix (used downstream for suite linking).
  const allPartsHint = /\(\s*all\s+parts\s*\)|\ball\s+parts\b/i.test(String(text || ''));
  if (allPartsHint) {
    // Prefer ISO/IEC style numeric extraction from the cite string.
    // Examples:
    //   "ISO 80000 (all parts)" -> ISO.80000.ALLPARTS
    //   "ISO/IEC 15444-1 (all parts)" -> ISO.15444-1.ALLPARTS
    const mIso = String(text || '').match(/\bISO(?:\s*\/\s*IEC|\/IEC)?\s+([0-9]{3,6}(?:-[0-9A-Za-z]+)*)\b/i);
    if (mIso && mIso[1]) {
      const refId = `ISO.${mIso[1]}.ALLPARTS`;
      return wantDiag ? { refId, diag: { mapSource: 'cite', mapDetail: 'allparts:iso' } } : refId;
    }
  }

  // Bare BCP 47 ("BCP 47: Tags for Identifying Languages", ".../html/bcp47") → BCP47, which
  // expands to RFC 5646 + RFC 4647. A cite or href naming an RFC ("BCP 47 (RFC 5646)") falls
  // through to the RFC rules and keeps that RFC.
  {
    const src = String(text || '');
    const h = String(href || '');
    if ((/\bBCP\s*[\u2010-\u2015-]?\s*0*47\b/i.test(src) || /\bbcp\/?0*47\b/i.test(h))
      && !/\bRFC\s*[-\/]?\s*\d{1,5}\b/i.test(src) && !/rfc\.?\d{1,5}/i.test(h)) {
      const refId = 'BCP47';
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'bcp47-set' } } : refId;
    }
  }

  // WHATWG living standards by their spec host or name: "WHATWG, "URL Living Standard",
  // <https://url.spec.whatwg.org/>" (RFC8089) → WHATWG.URL; FETCH and HTML as refMap already has them.
  {
    const host = String(href || '').match(/\b([a-z][a-z0-9-]*)\.spec\.whatwg\.org\b/i)
      || String(text || '').match(/\b([a-z][a-z0-9-]*)\.spec\.whatwg\.org\b/i);
    const named = !host && String(text || '').match(/\bWHATWG\b[,.]?\s*["“]?\s*([A-Za-z][A-Za-z0-9 -]{1,40}?)\s*[-–:]?\s*Living\s+Standard\b/i);
    const name = host ? host[1] : (named ? named[1].trim().split(/\s+/)[0] : '');
    if (name) {
      const refId = `WHATWG.${name.toUpperCase()}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'whatwg-living-standard' } } : refId;
    }
  }
  // W3C dated stage docs under /TR/YYYY/, e.g.:
  // - .../TR/2017/REC-foo-20170101
  // - .../TR/2017/CR-referrer-policy-20170126
  // - .../TR/2016/WD-CSP3-20160913
  //   also the older /YYYY/MM/ layout (…/1999/07/WD-xlink-19990726) and a page after the
  //   date (…/WD-xsl-20000327/xslspec.html)
  if (/w3\.org\/(?:TR\/\d{4}|\d{4}\/\d{2})\/([A-Za-z]+)-([^\/?#]+)-(\d{8})(?:\.html?)?(?:\/[^?#\s]*)?(?:[?#].*)?$/i.test(href)) {
    const [, stageRaw, shortnameRaw, yyyymmdd] = href.match(/w3\.org\/(?:TR\/\d{4}|\d{4}\/\d{2})\/([A-Za-z]+)-([^\/?#]+)-(\d{8})/i);
    const stage = String(stageRaw || '').toUpperCase();
    const shortname = String(shortnameRaw || '').toLowerCase();
    const refId = stage === 'REC'
      ? `W3C.${shortname}.${yyyymmdd}`
      : `W3C.${stage}-${shortname}.${yyyymmdd}`;
    return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'w3c:dated-stage' } } : refId;
  }
  // W3C dated REC tokens in cite text (no href available), e.g.:
  // "W3C Recommendation REC-xmlschema-1-20041028"
  // also a Candidate/Proposed Recommendation or draft: "W3C CR CR-xml11-20011006" (RFC4661)
  if (/\b(?:REC|CR|PR|WD)-([A-Za-z0-9._-]+)-(\d{8})\b/i.test(text)) {
    const [, shortname, yyyymmdd] = text.match(/\b(?:REC|CR|PR|WD)-([A-Za-z0-9._-]+)-(\d{8})\b/i);
    { const refId = `W3C.${String(shortname).toLowerCase()}.${yyyymmdd}`; return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'w3c:dated-REC-cite' } } : refId; }
  }
  // W3C author-date cites with no href (SMPTE ST 2053, ST 2067-21), e.g.:
  // "World Wide Web Consortium (W3C) (2004, October 28). XML Schema Part 1: Structures (Second Edition)"
  // → W3C.xmlschema-1.20041028. Only titles with a known shortname map; others fall through.
  {
    const m = String(text || '').match(/\bWorld\s+Wide\s+Web\s+Consortium\s*\(W3C\)\s*\(\s*((?:19|20)\d{2})\s*,\s*([A-Za-z]+)\.?\s+(\d{1,2})\s*\)\s*\.?\s*(.+)$/i);
    const mo = m && ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2].slice(0, 3).toLowerCase());
    if (m && mo >= 0) {
      const title = m[4];
      const xsd = title.match(/^XML\s+Schema\s+Part\s+([0-2])\b/i);
      const shortname = xsd ? `xmlschema-${xsd[1]}`
        : /^Extensible\s+Markup\s+Language\s*\(XML\)\s*1\.0\b/i.test(title) ? 'xml'
          : null;
      if (shortname) {
        const refId = `W3C.${shortname}.${m[1]}${String(mo + 1).padStart(2, '0')}${m[3].padStart(2, '0')}`;
        return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'w3c:author-date-cite' } } : refId;
      }
    }
  }
  // xml2rfc bibxml4 W3C dated entries (e.g., reference.W3C.REC-ldp-20150226.xml)
  if (/reference\.W3C\.([A-Za-z]+)-([A-Za-z0-9._-]+)-(\d{8})\.xml(?:[?#].*)?$/i.test(href)) {
    const [, stage, shortname, yyyymmdd] = href.match(/reference\.W3C\.([A-Za-z]+)-([A-Za-z0-9._-]+)-(\d{8})\.xml/i);
    const stageNorm = String(stage).toUpperCase();
    const refId = stageNorm === 'REC'
      ? `W3C.${shortname}.${yyyymmdd}`
      : `W3C.${stageNorm}-${shortname}.${yyyymmdd}`;
    return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'w3c:bibxml4-dated' } } : refId;
  }
  // W3C undated shortname
  if (/w3\.org\/TR\/([^\/?#]+)\/?(?:[?#].*)?$/i.test(href)) {
    const [, shortname] = href.match(/w3\.org\/TR\/([^\/?#]+)\/?(?:[?#].*)?$/i);
    const s = String(shortname || '').trim();
    const mRec = s.match(/^REC-(.+)$/i);
    const normalized = (mRec?.[1] || s).toLowerCase();
    { const refId = `W3C.${normalized}`; return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: mRec ? 'w3c:shortname-rec' : 'w3c:shortname' } } : refId; }
  }

  // SMPTE DOI/HREF-first canonical parsing.
  // Prefer explicit DOI tokens (including amendment suffixes) when present.
  // Examples:
  // - https://doi.org/10.5594/SMPTE.RP2057.2011
  // - https://doi.org/10.5594/SMPTE.RP2057.2011Am1.2013
  // - .../SMPTE.ST2067-201.2026
  {
    const hrefStr = String(href || '').trim();
    const doiToken = hrefStr.match(/\b10\.5594\/(SMPTE\.(?:ST|RP|RDD|EG|AG|OV|OM)[A-Za-z0-9-]*(?:\.\d{4}(?:-\d{2})?)?(?:Am\d+\.\d{4})?)\b/i);
    if (doiToken?.[1]) {
      const refId = String(doiToken[1]).replace(/\s+/g, '');
      return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'smpte:doi-token' } } : refId;
    }
    const pubToken = hrefStr.match(/\bSMPTE\.(?:ST|RP|RDD|EG|AG|OV|OM)[A-Za-z0-9-]*(?:\.\d{4}(?:-\d{2})?)?(?:Am\d+\.\d{4})?\b/i);
    if (pubToken?.[0]) {
      const refId = String(pubToken[0]).replace(/\s+/g, '');
      return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'smpte:href-token' } } : refId;
    }
  }

  // ECMA canonical pages / cites.
  // Preferred suffix: YYYYMM if month is known, else YYYY, else edition.
  {
    const mHref = href.match(/ecma-international\.org\/ecma-(\d+)(?:\/(\d+)(?:\.\d+)?)?/i);
    const mText = String(text || '').match(/ECMA[-\s]?(\d+)(?:,\s*(\d+)(?:st|nd|rd|th)\s+edition)?/i);
    const num = (mHref && mHref[1]) || (mText && mText[1]);
    const edition = (mHref && mHref[2]) || (mText && mText[2]) || '';
    if (num) {
      const monthMap = {
        jan: '01', january: '01',
        feb: '02', february: '02',
        mar: '03', march: '03',
        apr: '04', april: '04',
        may: '05',
        jun: '06', june: '06',
        jul: '07', july: '07',
        aug: '08', august: '08',
        sep: '09', sept: '09', september: '09',
        oct: '10', october: '10',
        nov: '11', november: '11',
        dec: '12', december: '12'
      };
      const s = String(text || '');
      let y = '';
      let mm = '';
      const monthYear = s.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\b[\s,.-]*(\d{4})\b/i);
      if (monthYear) {
        y = monthYear[2];
        mm = monthMap[String(monthYear[1]).toLowerCase()] || '';
      } else {
        const isoMonth = s.match(/\b(\d{4})-(\d{2})\b/);
        if (isoMonth) {
          y = isoMonth[1];
          mm = isoMonth[2];
        } else {
          const yearOnly = s.match(/\b(19|20)\d{2}\b/);
          if (yearOnly) y = yearOnly[0];
        }
      }

      const suffix = (y && mm) ? `${y}${mm}` : (y || edition);
      const refId = `ECMA.${num}${suffix ? `.${suffix}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: mHref ? 'href' : 'regex', mapDetail: 'ecma-canonical' } } : refId;
    }
  }

  // Handle multi-part cite strings split by '|', prefer ISO/IEC slice if present
  const parts = String(text).split('|').map(p => p.trim());
  text = parts.find(p => /ISO\/IEC|ISO/.test(p)) || parts[0];

  // SMPTE (ST/RP/RDD/EG/AG/OV, and ECR: Engineering Committee Report, a one-off SMPTE
  // designation), optional part, optional year[:YYYY or YYYY-MM]
  {
    // part is 1-3 digits NOT followed by another digit, so a hyphen-separated year
    // ("SMPTE EG 21-1993") is read as the year, not as part "1993"/"199". A dotted part
    // ("SMPTE ST 363.2-2002", "RP 27.3-1989") is a part; dotted *revisions* ("305.2M",
    // "210.4") are refMap entries, since the notation doesn't say which it is.
    const smpteRe = /SMPTE\s+(ST|RP|RDD|EG|AG|OV|ECR)[\s\u00A0\u2010-\u2015\-]+(\d+[A-Za-z]?)(?:[-.](\d{1,3})(?!\d))?(?:[:\u2010-\u2015-]\s*(\d{4})(?:-(\d{2}))?)?/i;
    const m = text.match(smpteRe);
    // A legacy designator earlier in the same cite ("SMPTE 326M …; … SMPTE RP204-2000") wins:
    // the first designator is the one being cited.
    const legacyFirst = m && text.slice(0, m.index).match(/\bSMPTE\s+\d{1,4}(?:\.\d+)?M\b/i);
    if (m && !legacyFirst) {
      const [, typeRaw, numRaw, partRaw, year, month] = m;
      // A legacy "M" suffix after a type token ("ST 336M:2007") is not part of the number,
      // and neither are leading zeros ("ST 0352", "RDD 09") — except for AG, whose
      // registry ids are zero-padded (SMPTE.AG02).
      const num = String(numRaw).toUpperCase().replace(/^(\d+)M$/, '$1')
        .replace(/^0+(?=\d)/, (z) => (/^AG$/i.test(typeRaw) ? z : ''));
      // RP 210 (Metadata Dictionary) numbers its revisions with a dot ("RP 210.4-2002" is
      // revision 4, published 2002), so for RP 210 a dotted suffix is not a part.
      const dottedRevision = /^RP$/i.test(typeRaw) && num === '210' && new RegExp(`${numRaw}\\.${partRaw}`).test(m[0]);
      const part = dottedRevision ? undefined : partRaw;
      // Part 0 of a SMPTE suite is its Overview Document, whatever type it's cited as
      // ("SMPTE ST 2081-0:2015 — … Roadmap" → SMPTE.OV2081-0.2015).
      const type = part === '0' ? 'OV' : typeRaw.toUpperCase();
      const lineage = `SMPTE.${type}${part ? `${num}-${part}` : num}`;
      if (year) {
        const y = parseInt(year, 10);
        const suffix = (y >= 2023 && month) ? `${year}-${month}` : year;
        { const refId = `${lineage}.${suffix}`; return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'smpte-designator' } } : refId; }
      }
      { const refId = `${lineage}`; return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'smpte-designator' } } : refId; }
    }
  }

  // Legacy SMPTE designators with no ST/RP/EG type token:
  //   "SMPTE 259M-2006", "SMPTE 299M-2004", "ANSI/SMPTE 244M-1995", "SMPTE 145-2004"
  // The M-suffixed (or bare) number is always a Standard — RP/EG/AG/OM/RDD/OV always carry
  // their type token (handled by the block above) — so emit SMPTE.ST<num>[-part].<year>.
  {
    const m = text.match(/(?:\bANSI\s*\/\s*)?\bSMPTE\s+(\d{1,4})(?:\.(\d+))?(M)?\b(?:-(\d{1,2})(?=[-:\s,]|$))?(?:[-\u2010-\u2015:\s]\s*(\d{4}))?/i);
    if (m && (m[3] || m[5])) { // require an M suffix or a year — don't match bare prose
      const num = m[1].replace(/^0+(?=\d)/, ''); // "SMPTE 0352–2010" → 352
      const part = m[2] || m[4]; // dotted ("305.2M") or hyphenated ("2016-1:2008") part
      const year = m[5];
      const lineage = `SMPTE.${part === '0' ? 'OV' : 'ST'}${part ? `${num}-${part}` : num}`;
      const refId = year ? `${lineage}.${year}` : lineage;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'smpte-legacy-designator' } } : refId;
    }
  }

  // DCI Digital Cinema System Specification: "Digital Cinema System Specification Version 1.2",
  // "Digital Cinema System Specifications V1. 0", "DCI DCSS v1.4.5" → DCI.DCSS.v1.2 (version-level,
  // undated; the resolver picks the newest edition of that version).
  {
    const src = String(text || '');
    const m = src.match(/\b(?:Digital\s+Cinema\s+System\s+Specifications?|DCI\s+DCSS)\s*,?\s*(?:Version|Ver\.?|V)\s*(\d+)\s*\.\s*(\d+)(?:\s*\.\s*(\d+))?/i);
    if (m) {
      const refId = `DCI.DCSS.v${m[1]}.${m[2]}${m[3] ? `.${m[3]}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'dci-dcss' } } : refId;
    }
  }

  // ISDCF numbered documents, cited by paper URL (in the text or href) or by number:
  //   "…/papers/ISDCF-Doc8-TheaterKeyRetrieval-TKR-v03.pdf", "ISDCF Doc 7", "ISDCF Document 10"
  //   → ISDCF.D08 (undated; resolves to the registry edition). Doc 1 is the naming convention, ISDCF.DCNC.
  {
    const src = `${String(text || '')} ${String(href || '')}`;
    const m = src.match(/isdcf\.com\/papers\/ISDCF-Doc0?(\d{1,2})(?!\d)/i)
      || src.match(/\bISDCF\s+Doc(?:ument)?\.?\s*(?:No\.?\s*|#\s*)?0?(\d{1,2})(?!\d)/i);
    if (m) {
      const n = Number(m[1]);
      const refId = n === 1 ? 'ISDCF.DCNC' : `ISDCF.D${String(n).padStart(2, '0')}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'isdcf-doc' } } : refId;
    }
  }

  // CST (Commission supérieure technique de l'image et du son) recommendations and notes:
  //   "CST RT 031 – Projection – 2012", "CST - RT – 007 - S - 2001", "CST-RT 040 TV - 2016",
  //   "C.S.T. – RT - 005 - P - 2002", "CST-RT021:2016", "CST-RT021-annexe:2016", "CST NT 001"
  //   → CST.RT031.2012 / CST.RT021annex.2016 / CST.NT001
  // The year is taken only from the designator tail (before any «, ", ( or title text).
  {
    const src = String(text || '');
    const m = src.match(/\bC\.?S\.?T\.?\s*[\u2010-\u2015-]?\s*(RT|NT)\s*[\u2010-\u2015-]?\s*(\d{1,3})(?!\d)/);
    if (m) {
      const rest = src.slice(m.index + m[0].length);
      const tail = rest.split(/[«"\u201C(]/)[0].slice(0, 40);
      const annex = /^\s*[\u2010-\u2015-]?\s*annexe\b/i.test(tail);
      const y = (tail.match(/^(?:\s*[\u2010-\u2015:-]?\s*(?:annexe|[A-Za-zÀ-ÿ.]{1,12}|v\s*\d+(?:\.\d+)?))*\s*[\u2010-\u2015:-]\s*((?:19|20)\d{2})(?!\d)/i) || [])[1];
      const refId = `CST.${m[1]}${m[2].padStart(3, '0')}${annex ? 'annex' : ''}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'cst-designator' } } : refId;
    }
  }

  // AFNOR / NF (French national standards): "Afnor NF S 27100", "NF S27-100:2014", "NF-S 27001",
  // "NF S 27–001", "Réf Afnor NF-S 27100 - 2006" → AFNOR.NFS27-100[.year];
  // "NF EN 61947-2" → AFNOR.NFEN61947-2. (S27-100 is index + number, not a part.)
  {
    const src = String(text || '');
    const en = src.match(/\bNF\s+EN\s+(?:ISO\s+)?(\d{3,6}(?:-\d{1,3})*)(?:\s*[\u2010-\u2015:-]\s*((?:19|20)\d{2})(?!\d))?/);
    if (en) {
      const refId = `AFNOR.NFEN${en[1]}${en[2] ? `.${en[2]}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'afnor-nf-en' } } : refId;
    }
    const m = src.match(/\bNF\s*[\u2010-\u2015-]?\s*([A-Z])\s*(\d{2})\s*[\u2010-\u2015-]?\s*(\d{3})(?!\d)(?:\s*[\u2010-\u2015:-]\s*((?:19|20)\d{2})(?!\d))?/);
    if (m) {
      const refId = `AFNOR.NF${m[1]}${m[2]}-${m[3]}${m[4] ? `.${m[4]}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'afnor-nf' } } : refId;
    }
  }

  // 3GPP Technical Specifications
  // Examples:
  // - "3GPP Technical Specification 33.501, July 2021."
  // - "3GPP Draft Technical Specification 24.501, June 2021."
  // - "3GPP TS 33.501, September 2024."
  {
    const src = String(text || '');
    // spelled out too, but not "… Project 2" (3GPP2, a different body): RFC4169
    const has3gpp = /\b3GPP\b/i.test(src) || /\b3rd\s+Generation\s+Partnership\s+Project\b(?!\s*2)/i.test(src);
    // Direct form: "3GPP TS 33.501" or "3GPP Technical Specification 33.501"
    // also pre-Release-99 GSM-era numbers: "3GPP TS 03.60 version 7.9.0" (RFC4957)
    const direct = src.match(/\b3GPP\s+(?:(?:Draft\s+)?Technical\s+Specification|TS)\s+(\d{2})\.(\d{2,3})\b/i);
    // Split form: "3GPP, ... TS 33.501, ..." (3GPP appears earlier, TS appears later)
    // also "3GPP, "…", Technical Specification 29.281." and a Technical Report "3GPP TR 23.793" (RFC9599, RFC9522)
    // also '3GPP, "…", Specification 24.182' (RFC8859)
    const split = has3gpp ? src.match(/\b(?:TS|(?:Technical\s+)?Specification|(TR))\s+(\d{2})\.(\d{3})\b/i) : null;
    const m3gpp = direct || (split && [split[0], split[2], split[3]]);
    const kind = !direct && split && split[1] ? 'TR' : 'TS';
    // An ETSI-numbered TR ("ETSI TR 126 928 … (3GPP TR 26.928)") is the ETSI publication: the ETSI rule keeps it.
    if (kind === 'TR' && /\bETSI\b/.test(src) && /\bTR\s+\d{3}\s+\d{3}\b/.test(src)) m3gpp[1] = '';
    if (m3gpp?.[1] && m3gpp?.[2] && has3gpp) {
      const spec = `${m3gpp[1]}.${m3gpp[2]}`;
      const monthMap = {
        jan: '01', january: '01',
        feb: '02', february: '02',
        mar: '03', march: '03',
        apr: '04', april: '04',
        may: '05',
        jun: '06', june: '06',
        jul: '07', july: '07',
        aug: '08', august: '08',
        sep: '09', sept: '09', september: '09',
        oct: '10', october: '10',
        nov: '11', november: '11',
        dec: '12', december: '12'
      };
      let suffix = '';
      const monthYear = src.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\b[\s,.-]*(\d{4})\b/i);
      if (monthYear?.[1] && monthYear?.[2]) {
        const mm = monthMap[String(monthYear[1]).toLowerCase()] || '';
        suffix = mm ? `${monthYear[2]}${mm}` : String(monthYear[2]);
      } else {
        const y = src.match(/\b(19|20)\d{2}\b/);
        if (y?.[0]) suffix = String(y[0]);
      }
      const refId = `3GPP.${kind}-${spec}${suffix ? `.${suffix}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: direct ? '3gpp-ts-direct' : '3gpp-ts-split' } } : refId;
    }
  }

  // Unicode Standard and Unicode Technical Reports
  if (/unicode\.org\/versions\/Unicode(\d+(?:\.\d+)+)\/?/i.test(href)) {
    const [, version] = href.match(/unicode\.org\/versions\/Unicode(\d+(?:\.\d+)+)\/?/i);
    { const refId = `UNICODE.STD.${version}`; return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'unicode:version-url' } } : refId; }
  }
  if (/unicode\.org\/reports\/tr(\d+)\/tr\1-(\d+)(?:\.html?)?/i.test(href)) {
    const [, tr, rev] = href.match(/unicode\.org\/reports\/tr(\d+)\/tr\1-(\d+)(?:\.html?)?/i);
    { const refId = `UNICODE.STD.TR${tr}-${rev}`; return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'unicode:tr-url' } } : refId; }
  }
  // Text form without a usable link: "TR15, Unicode Normalization Forms. … Revision 18"
  {
    const m = String(text || '').match(/\b(?:Unicode\s+(?:Technical\s+Report|Standard\s+Annex)\s*#?\s*|UTR\s*#?\s*|UAX\s*#?\s*|TR\s*)(\d{1,3})\b[^\n]{0,120}?\bRevision\s+(\d+)\b/i);
    if (m && /unicode/i.test(String(text || '') + ' ' + href)) {
      const refId = `UNICODE.STD.TR${m[1]}-${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'unicode:tr-revision' } } : refId;
    }
  }
  if (/unicode\.org\/faq\/utf_bom(?:\.html?)?/i.test(href)) {
    { const refId = 'UNICODE.UTF.BOM'; return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'unicode:utf-bom-url' } } : refId; }
  }
  if (/The\s+Unicode\s+Standard/i.test(text) && /\bVersion\s+(\d+(?:\.\d+)+)\b/i.test(text)) {
    const [, version] = text.match(/\bVersion\s+(\d+(?:\.\d+)+)\b/i);
    { const refId = `UNICODE.STD.${version}`; return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'unicode:standard-version' } } : refId; }
  }

  // Issue trackers (href-first, no refMap required)
  try {
    const u = new URL(href);
    if (/^bugzilla\.mozilla\.org$/i.test(u.hostname) && /^\/show_bug\.cgi$/i.test(u.pathname)) {
      const bugId = String(u.searchParams.get('id') || '').trim();
      const c = (u.hash || '').match(/^#c(\d+)$/i);
      if (/^\d+$/.test(bugId)) {
        const refId = `MOZ.Bugzilla.${bugId}${c?.[1] ? `.c${c[1]}` : ''}`;
        return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'mozilla-bugzilla' } } : refId;
      }
    }
  } catch {}

  // RFC, also spelled out or with "#" as old RFCs print it: "Request For Comments 870"
  // (RFC878), "[RFC#635, INWG Note # ***]" (RFC675).
  {
    // Not another body's series of the same name: "Open Software Foundation DCE Request for
    // Comments 26" (RFC1510) is OSF's, and IETF RFC26 was never issued.
    const otherSeries = /\b(?:DCE|OSF|Open\s+Software\s+Foundation)\s+(?:Request\s+for\s+Comments?|RFC)\b/i.test(text);
    const sm = otherSeries ? null : (text.match(/\bRequest\s+for\s+Comments?\s*(?:No\.?\s*|#\s*)?(\d{1,5})\b/i) || text.match(/\bRFC\s*#\s*(\d{1,5})\b/i));
    if (sm) { const refId = `RFC${parseInt(sm[1], 10)}`; return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'rfc-number' } } : refId; }
  }
  if (!otherSeriesRfc(text) && /RFC\s*(\d+)/i.test(text)) {
    { const refId = `RFC${parseInt(text.match(/RFC\s*(\d+)/i)[1], 10)}`; return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'rfc-number' } } : refId; }
  }

  // IEN (Internet Experiment Note) references, commonly hosted by RFC Editor.
  // Examples:
  // - "IEN-116 ... August 1979"
  // - https://www.rfc-editor.org/ien/ien116.txt
  {
    const ienFromHref = String(href || '').match(/\/ien\/ien(\d+)\.txt\b/i);
    const ienFromText = String(text || '').match(/\bIEN[-\s]?(\d+)\b/i);
    const ienNum = ienFromHref?.[1] || ienFromText?.[1] || '';
    if (ienNum) {
      const refId = `ISI.IEN${parseInt(ienNum, 10)}`;
      return wantDiag ? { refId, diag: { mapSource: ienFromHref ? 'href' : 'regex', mapDetail: 'isi-ien' } } : refId;
    }
  }

  // U.S. Patent references
  // Examples:
  // - "U.S. Patent No. 5,724,428"
  // - "US Patent No 5835600"
  // - "U.S. Patent #5,848,159"  (the "#" / "&#x0023;" form)
  // Canonical docId format in this repo is "US########".
  {
    const patentMatch = String(text || '').match(/\b(?:U\.?\s*S\.?|US)\s+Patent(?:\s+No\.?)?\s*[##]?\s*(\d[\d,\s]{5,})\b/i);
    if (patentMatch?.[1]) {
      const digits = String(patentMatch[1]).replace(/[^\d]/g, '');
      if (digits.length >= 6) {
        const refId = `US${digits}`;
        return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'us-patent-cite' } } : refId;
      }
    }
  }

  // NIST via DOI href
  if (/10\.6028\/NIST\.(.+)/i.test(href)) {
    const [, id] = href.match(/10\.6028\/NIST\.(.+)/i);
    { const refId = `NIST.${canonicalNistId(id)}`; return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'nist-doi' } } : refId; }
  }
  // NIST FIPS (strip optional PUB)
  if (/NIST\s+FIPS\s+(?:PUB\s+)?(\d+)(-\d+)?/i.test(text)) {
    const [, num, rev] = text.match(/NIST\s+FIPS\s+(?:PUB\s+)?(\d+)(-\d+)?/i);
    { const refId = `NIST.FIPS.${num}${rev || ''}`; return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'nist-fips' } } : refId; }
  }
  // FIPS references that don't include contiguous "NIST FIPS" tokens, e.g.:
  // "National Institute ... (NIST). FIPS PUB 46-2: ..."
  // spelled out with no "FIPS" token: "Federal Information Processing Standards Publication 197",
  //   or with it in parentheses: "… Standards Publication (FIPS PUB) 81" (RFC1423)
  {
    // also the bare singular: "…, Federal Information Processing Standard 186-2, August 2002" (RFC5091)
    const m = String(text || '').match(/\bFederal\s+Information\s+Processing\s+Standards?\s+(?:(?:Publication|Pub\.?|PUB)\s+)?(?:\(FIPS\s+PUB\)\s+)?(\d+)(-\d+)?\b/i);
    if (m) {
      const refId = `NIST.FIPS.${m[1]}${m[2] || ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'fips-spelled' } } : refId;
    }
  }
  // also "Federal Information Processing Standard (FIPS) 180-2", "FIPS Publication 180-3"
  if (/\bFIPS\)?[\s-]+(?:PUB(?:LICATION)?\.?[\s-]+)?(\d+)(-\d+)?\b/i.test(text)) {
    const [, num, rev] = text.match(/\bFIPS\)?[\s-]+(?:PUB(?:LICATION)?\.?[\s-]+)?(\d+)(-\d+)?\b/i);
    { const refId = `NIST.FIPS.${num}${rev || ''}`; return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'fips-generic' } } : refId; }
  }
  // '"Secure Hash Standard", FIPS, U.S. Department of Commerce, …, publication 180-1' (RFC4782)
  {
    const m = String(text || '').match(/\bFIPS\b[^\n]{0,120}?\bpublication\s+(\d{2,3})(-\d)?\b/i);
    if (m) {
      const refId = `NIST.FIPS.${m[1]}${m[2] || ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'fips-publication' } } : refId;
    }
  }
  // FIPS structure in hrefs .../fips/186/2/...
  if (/csrc\.nist\.gov\/.+\/fips\/(\d+)(?:\/(\d+))?/i.test(href)) {
    const m = href.match(/fips\/(\d+)(?:\/(\d+))?/i);
    const num = m[1];
    const rev = m[2] ? `-${m[2]}` : '';
    { const refId = `NIST.FIPS.${num}${rev}`; return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'nist-fips-path' } } : refId; }
  }
  // "National Institute of Standards and Technology, "Recommendation for Block Cipher Modes …",
  // SP 800-38A, December 2001" (RFC5289): a bare "SP" after the spelled-out NIST.
  {
    const src = String(text || '');
    const m = /\bNational\s+Institute\s+of\s+Standards\s+and\s+Technology\b/i.test(src) && src.match(/\bSP\s+(\d{3,4}-\d+[A-Za-z]?)\b/);
    if (m) {
      const refId = `NIST.SP.${m[1]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'nist-sp-spelled' } } : refId;
    }
  }
  // NIST Special Publications in CSRC paths, e.g.:
  // - https://csrc.nist.gov/publications/detail/sp/800-67/rev-2/final
  {
    const m = String(href || '').match(/csrc\.nist\.gov\/publications\/detail\/sp\/(800-[0-9A-Za-z-]+)(?:\/rev-?([0-9]+))?/i);
    if (m?.[1]) {
      const sp = canonicalNistNumber(m[1]);
      const rev = m[2] ? `r${m[2]}` : '';
      const refId = `NIST.SP.${sp}${rev}`;
      return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'nist-sp-path' } } : refId;
    }
  }
  // NIST SP references in citation text when DOI/path are absent, e.g.:
  // - "NIST 800-67, Rev. 2"
  // - "NIST SP 800-56A Rev. 3"
  {
    const src = String(text || '');
    // 500 series too: "NIST. Special Publication 500-202" (RFC2315)
    const m = src.match(/\bNIST\b[\s\S]{0,120}?\b(?:SP|Special\s+Publication)?\s*((?:800|500)-[0-9A-Za-z-]+)\b/i);
    if (m?.[1]) {
      // NIST writes the revision lowercase ("800-56Ar3", from a DOI in the cite text);
      // uppercasing it would split one SP into two ids (NIST.SP.800-56AR3).
      const sp = canonicalNistNumber(m[1]);
      const revMatch = src.match(/\bRev\.?\s*([0-9]+)\b/i);
      const rev = revMatch?.[1] ? `r${revMatch[1]}` : '';
      const refId = `NIST.SP.${sp}${rev}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'nist-sp-text' } } : refId;
    }
  }

  // Internet-Drafts: an xml2rfc reference anchor ("I-D.ietf-core-coap-tcp-tls", the only text
  // an included bibxml reference leaves) or a draft name with its version printed in the
  // citation ("…, Work in Progress, Internet-Draft, draft-ietf-tls-dtls13-39, …").
  {
    const src = String(text || '').trim();
    const anchor = src.match(/^I-D\.([a-z0-9]+(?:-[a-z0-9]+)+)$/i);
    if (anchor) {
      const refId = `IETF.draft-${anchor[1].toLowerCase()}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ietf-draft-anchor' } } : refId;
    }
    const named = src.match(/\bdraft-([a-z0-9]+(?:-[a-z0-9]+)*?-\d{2})\b/i);
    if (named) {
      const refId = `IETF.draft-${named[1].toLowerCase()}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ietf-draft-name' } } : refId;
    }
  }

  // Generic DOI normalization fallback.
  // Keep this after RFC/NIST-specific logic so canonical RFC/NIST mappings win.
  {
    const doiSource = `${String(text || '')} ${String(href || '')}`;
    const doiMatch = doiSource.match(/\b(10\.\d{4,9}\/[-._;()/:A-Z0-9]+)\b/i);
    if (doiMatch?.[1]) {
      const raw = canonicalDoiCase(String(doiMatch[1] || '')
        .trim()
        .replace(/[>,.;:]+$/g, ''));
      const normalized = raw
        .replace(/\//g, '-')
        .replace(/[()]/g, '_')
        .replace(/[^A-Za-z0-9._-]/g, '_');
      if (normalized) {
        const refId = normalized;
        return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'doi-generic' } } : refId;
      }
    }
  }

  // Generic ISBN normalization fallback.
  {
    const isbnSource = String(text || '');
    const isbnMatch = isbnSource.match(/\bISBN(?:-1[03])?(?:[.:]|\s)*([0-9Xx][0-9Xx\-\s]{8,24}[0-9Xx])\b/i);
    if (isbnMatch?.[1]) {
      const digits = String(isbnMatch[1] || '').replace(/[^0-9Xx]/g, '').toUpperCase();
      if (digits.length === 10 || digits.length === 13) {
        const refId = `ISBN.${digits}`;
        return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'isbn-generic' } } : refId;
      }
    }
  }

  // IEEE standards (generic)
  // Examples:
  // - "IEEE Std 1363a-2004"
  // - "IEEE Std 1003.1 -1988/Int, 1992 edition" (explicit refMap may still override)
  // - "IEEE 754:2008"
  {
    const src = String(text || '');
    // also a project number: "IEEE Std P1363" (RFC8422) → IEEE.STD1363
    const stdMatch = src.match(/\bIEEE\s+Std\.?\s*P?([0-9]{2,5}(?:\.[0-9A-Za-z]+)?[A-Za-z]?)(?:\s*[-:]\s*(\d{4})(?:\/[A-Za-z0-9.-]+)?)?/i);
    const genericMatch = src.match(/\bIEEE\s+([0-9]{2,5}(?:\.[0-9A-Za-z]+)?[A-Za-z]?)\s*[:\-]\s*(\d{4})\b/i);
    const m = stdMatch || genericMatch;
    if (m?.[1]) {
      const designator = String(m[1] || '').replace(/\s+/g, '').toUpperCase();
      const year = String(m[2] || '').trim() || ((src.match(/\b(19|20)\d{2}\b/) || [])[0] || '');
      if (designator) {
        const refId = `IEEE.STD${designator}${year ? `.${year}` : ''}`;
        return wantDiag
          ? { refId, diag: { mapSource: 'regex', mapDetail: stdMatch ? 'ieee-std' : 'ieee-generic' } }
          : refId;
      }
    }
  }

  // ITU-T / historical CCITT recommendations
  // Examples:
  // - "CCITT Recommendation X.509 (1988)"
  // - "CCITT Recommendation T.30 ... (1988)"
  // - "Fascicle III.4 - Recommendation G.711 ... 1972"
  // - "Recommendations X.400 - X.420 (1988 version)"
  {
    // The first 19xx/20xx that is a year: not a rate or size ("2048 kbit/s", RFC1406's O.162
    // and G.732 became `.2048`), and not past next year.
    let year = '';
    {
      const maxYear = new Date().getUTCFullYear() + 1;
      const yre = /\b(19|20)\d{2}\b(?!\s*(?:[kKMG]?(?:bit|bps|b\/s|Hz|baud|byte|octet)|x\d))/g;
      let ym;
      while ((ym = yre.exec(String(text || ''))) !== null) {
        if (Number(ym[0]) <= maxYear) { year = ym[0]; break; }
      }
    }

    const range = String(text || '').match(/\bRecommendations?\s+([A-Z])\.(\d{1,4})\s*[-\u2013\u2014]\s*\1\.(\d{1,4})\b/i);
    if (range) {
      const series = String(range[1] || '').toUpperCase();
      const hi = parseInt(range[3], 10);
      const refId = `T-REC-${series}.${hi}${year ? `.${year}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itut-range' } } : refId;
    }

    // also a bare "ITU" (or "ITU-T") lead-in with no "Recommendation": "ITU Q.931, Digital Subscriber
    // Signaling System No. 1", "ITU Q. 2965.1, …", "ITU E.164 - … (May 1997)" (RFC3108, RFC2764)
    // ITU-T spelled out, the year in parentheses after the number: "International Telecommunication
    // Union - Telecommunication Standardization Sector, "The Directory: …", X.509(2000)" (RFC4523).
    {
      const src = String(text || '');
      // (Not a co-publication with ISO: "X.680 … ISO/IEC 8824-1" stays with the ISO rules.)
      const sp = /\bInternational\s+Telecommunications?\s+Union\s*[-–—]\s*Telecommunications?\s+Standardi[sz]ation\s+Sector\b/i.test(src) && !/\bISO\b/.test(src)
        && src.match(/(?<![\w.])([A-Z])\.(\d{1,4}(?:\.\d{1,2})?)\s*\(\s*((?:19|20)\d{2})\s*\)/);
      if (sp) {
        const refId = `T-REC-${sp[1]}.${sp[2]}.${sp[3]}`;
        return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itut-spelled-paren-year' } } : refId;
      }
    }
    // "ITU-T, "The Directory -- Models," X.501, 1993." and "ITU-T Recommendation "…", Rec. Q.931"
    // (RFC4510-era lists): the lead-in, a quoted title, then the number.
    {
      const src = String(text || '');
      const tq = src.match(/^\s*(?:\[?[^\s\]]{1,30}\s*\]\s*)?ITU-T(?:\s+Recommendation)?,?\s*["“][^"”]{4,200}["”],?\s*(?:Rec\.\s*)?([A-Z])\.(\d{1,4}(?:\.\d{1,2})?)\b(?:[^\n]{0,40}?\b((?:19|20)\d{2})\b)?/);
      if (tq) {
        const refId = `T-REC-${tq[1]}.${tq[2]}${tq[3] ? `.${tq[3]}` : ''}`;
        return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itut-title-then-number' } } : refId;
      }
    }
    // ("ITU-T …" is left to the rules below, which keep it undated.)
    // also after a title: "Distributed Call and Connection Management …, ITU G.7713.3, January 2003" (RFC3475)
    const bare = String(text || '').match(/(?:^\s*(?:\[?[^\s\]]{1,30}\s*\]\s*)?|,\s+)ITU\s+([A-Z])\.\s?(\d{1,4}(?:\.\d{1,2})?)(?:-(\d+))?(?=[\s,.:;)-]|$)/);
    if (bare) {
      const series = bare[1].toUpperCase();
      const part = bare[3] ? `-${parseInt(bare[3], 10)}` : '';
      // The year comes after the designator, so "ITU Q.1901" isn't dated 1901.
      const after = String(text || '').slice(bare.index + bare[0].length);
      const by = (after.match(/\b((?:19|20)\d{2})\b(?!\s*(?:[kKMG]?(?:bit|bps|b\/s|Hz)))/) || [])[1] || '';
      const refId = `T-REC-${series}.${bare[2]}${part}${by && Number(by) <= new Date().getUTCFullYear() + 1 ? `.${by}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itut-bare' } } : refId;
    }
    // The designator leading, the ITU named after the title: 'H.222.0, "Information technology - …",
    // International Telecommunication Union' and 'I.363.5, "…", ITU-T, 1996' (RFC4326); 'Y.1312 -
    // Layer 1 Virtual Private Network …, ITU-T Recommendation, September 2003' (RFC4847).
    const lead = /\bInternational\s+Telecommunications?\s+Union\b|\bITU(?:-T)?\b/.test(String(text || ''))
      && String(text || '').match(/^\s*([A-Z])\.(\d{1,4}(?:\.\d{1,2})?)(?:,\s*["“]|\s+[-–]\s+[A-Z])/);
    if (lead) {
      const after = String(text || '').slice(lead.index + lead[0].length);
      const y = (after.match(/\b((?:19|20)\d{2})\b/) || [])[1] || '';
      const refId = `T-REC-${lead[1]}.${lead[2]}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itut-designator-lead' } } : refId;
    }
    // 'International Telecommunication Union, "X.700: Management Framework …", September 1992' (RFC6632)
    const spelledTitle = String(text || '').match(/(?:\bInternational\s+Telecommunications?\s+Union|^\s*ITU(?:-T)?),\s*["“]([A-Z])\.(\d{1,4}(?:\.\d{1,2})?)\s*:/);
    if (spelledTitle) {
      const after = String(text || '').slice(spelledTitle.index + spelledTitle[0].length);
      const y = (after.match(/["”][^"”]*?\b((?:19|20)\d{2})\b/) || [])[1] || '';
      const refId = `T-REC-${spelledTitle[1]}.${spelledTitle[2]}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itu-spelled-title-designator' } } : refId;
    }
    // 'ITU-T Recommendation, "G.114 - One-way transmission time", …, 05/2003' (RFC5757)
    const recQuoted = String(text || '').match(/\bITU-T\s+Recommendation,?\s*["“]([A-Z])\.(\d{1,4}(?:\.\d{1,2})?)\s+[-–]/);
    if (recQuoted) {
      const y = year || (String(text || '').match(/\b\d{2}\/((?:19|20)\d{2})\b/) || [])[1] || '';
      const refId = `T-REC-${recQuoted[1]}.${recQuoted[2]}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itut-recommendation-quoted' } } : refId;
    }
    // also "ITU, "…", ITU, Recommendation, I.255.3, July, 1990" (RFC4190)
    const recSub = String(text || '').match(/\bITU\b[^\n\r]{0,120}?\bRecommendation,\s+([A-Z])\.(\d{1,4}\.\d{1,2})\b/);
    if (recSub) {
      const refId = `T-REC-${recSub[1]}.${recSub[2]}${year ? `.${year}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itut-recommendation-comma' } } : refId;
    }
    const rec = String(text || '').match(/\b(?:CCITT|ITU-?T)?[^\n\r]{0,80}?\bRecommendation(?:s)?\s+([A-Z])\.(\d{1,4})(?:-(\d+))?\b/i)
      || String(text || '').match(/\b([A-Z])\.(\d{1,4})(?:-(\d+))?\b(?=[^\n\r]{0,80}\bRecommendation\b)/i);
    if (rec) {
      const series = String(rec[1] || '').toUpperCase();
      const num = parseInt(rec[2], 10);
      const part = rec[3] ? `-${parseInt(rec[3], 10)}` : '';
      const refId = `T-REC-${series}.${num}${part}${year ? `.${year}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itut-recommendation' } } : refId;
    }
  }

  // ITU-R / ITU-T recommendations carrying the sector token (broader than the block above,
  // which only catches the classic "Recommendation X.nnn" form). Matches a <standardnum> or
  // the designator embedded in prose.
  //   "ITU-R BT.601-5 (10/95)"        → R-REC-BT.601-5
  //   "Recommendation ITU-T G.694.2"  → T-REC-G.694.2
  //   "ITU-R TF.457-1"                → R-REC-TF.457-1
  {
    const m = String(text || '').match(/\b(?:Recommendation\s+)?ITU[-\s]?([RT])\s+(?:Rec(?:ommendation)?\.?\s+)?([A-Z]{1,2})\.?\s*(\d+(?:\.\d+)?)(?:-(\d+))?/i);
    if (m) {
      const sector = m[1].toUpperCase();
      const series = m[2].toUpperCase();
      const rev = m[4] ? `-${m[4]}` : '';
      const refId = `${sector}-REC-${series}.${m[3]}${rev}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'itu-recommendation' } } : refId;
    }
  }

  // ANSI committee standards: "ANSI S4.40-1992", "ANSI PH5.4-1970", "ANSI S4.6-1982 (R1992)".
  // (ANSI/SMPTE co-designations are handled by the legacy-SMPTE block — slash, not space.)
  {
    // xml2rfc prints the year after a comma: "ANSI X3.106, 1983".
    const m = String(text || '').match(/\bANSI\s+([A-Z]{1,4}\d{0,3})\.(\d+(?:\.\d+)?[A-Za-z]?)(?:,\s*|[\s‐-―-]+)(\d{4})/i);
    // Designator first, year after the title: "ANSI X3.106, \"<title>\", American National
    // Standards Institute, 1983."
    const lead = !m && String(text || '').match(/^\s*ANSI\s+([A-Z]{1,4}\d{1,3})\.(\d+(?:\.\d+)?),\s*["“][^"”]+["”][^\n]*?\b((?:19|20)\d{2})\b/);
    if (lead) {
      const refId = `ANSI.${lead[1].toUpperCase()}.${lead[2]}.${lead[3]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ansi-designator-lead' } } : refId;
    }
    // Undated after the spelled-out lead-in: "American National Standards Institute (ANSI) X9.62."
    const undated = !m && String(text || '').match(/\(ANSI\)\s+([A-Z]{1,4}\d{1,3})\.(\d+(?:\.\d+)?)\.?(?=\s|$)/);
    if (undated) {
      const refId = `ANSI.${undated[1].toUpperCase()}.${undated[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ansi-designator-undated' } } : refId;
    }
    // "ANSI X12.6 Applications Control Structures for Electronic Data Interchange, Washington
    // D.C.: DISA" (RFC1767): an X-series designator with no year; a year after it dates it.
    // A placeholder year ("ANSI X9.57-199x", not yet published) leaves it undated.
    const bareX = !m && String(text || '').match(/^\s*(?:\[?[^\s\]]{1,30}\s*\]\s*)?ANSI\s+(X\d{1,2})\.(\d{1,3})\b(?![.\/]\d)/);
    if (bareX) {
      const tail = String(text || '').slice(bareX.index + bareX[0].length);
      const yx = /^\s*-\s*\d{2,3}x/i.test(tail) ? null : (tail.match(/\b((?:19|20)\d{2})\b/) || [])[1];
      const pub = bareX[1] === 'X3' && bareX[2] === '4' ? 'INCITS' : 'ANSI';
      const refId = `${pub}.${bareX[1]}.${bareX[2]}${yx ? `.${yx}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ansi-x-series-bare' } } : refId;
    }
    // Spelled out with a bare X-series designator: "American National Standards Institute,
    // "Financial Institution Key Management (Wholesale)", X9.17, 4 Apr 1985." (RFC2828)
    // also "American National Standard for Telecommunications -- …, T1.403, February 1989" (RFC4805);
    // a hyphenated label ("ANSI-T1.403 …") is skipped so the dated designator in the body is used.
    // also "…, ANSI T1.105, October 2000" (RFC3946) and 'ANSI, "SONET …", T1.105, October 2000' (RFC4139)
    // The bare "ANSI" token only where no ISO/INCITS number names the document (ISO 9899:1990,
    // INCITS 4-1986 resolve through their own rules), and never from inside a quoted title.
    const spelledLead = /\bAmerican\s+National\s+Standards?\s+(?:Institute|for)\b/.test(String(text || ''));
    const ansiToken = !spelledLead && /\bANSI\b/.test(String(text || ''))
      && !/\bISO(?:\s*\/\s*IEC)?\s+(?:(?:DIS|DP|CD|FDIS)\s+)?\d{3,5}\b|\bINCITS\b/.test(String(text || ''));
    const spelled = !m && (spelledLead || ansiToken)
      && String(text || '').match(/(?<![\w.\/-])(X\d{1,2}|T1)\.(\d{1,3}(?:\.\d{2})?)\b(?![.\/]\d)(?:[^\n]{0,80}?\b((?:19|20)\d{2})\b)?/);
    const inQuotes = spelled && ansiToken && (() => {
      const before = String(text || '').slice(0, spelled.index);
      return ((before.match(/["“”]/g) || []).length % 2) === 1;
    })();
    if (spelled && !inQuotes) {
      // US-ASCII (X3.4) is filed under INCITS, as refMap does for "ANSI X3.4, 1986".
      const pub = spelled[1] === 'X3' && spelled[2] === '4' ? 'INCITS' : 'ANSI';
      const refId = `${pub}.${spelled[1]}.${spelled[2]}${spelled[3] ? `.${spelled[3]}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ansi-spelled-x-series' } } : refId;
    }
    if (m) {
      const refId = `ANSI.${m[1].toUpperCase()}.${m[2].toUpperCase()}.${m[3]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ansi-designator' } } : refId;
    }
  }

  // ANSI co-designations — drop the "ANSI/" and resolve to the inner org:
  //   "ANSI/SCTE 127 2007" → SCTE.127.2007    "ANSI/ASTM D638M-91" → ASTM.D638M.1991
  //   "ANSI/ASME B1.1-1989" → ASME.B1.1.1989  "ANSI/AIIM MS34-1990" → AIIM.MS34.1990
  {
    // part numbers too: "ANSI/SCTE 23-3 2005" → SCTE.23-3.2005; "(ANSI/SCTE) 67 2010" → SCTE.67.2010
    const m = String(text || '').match(/\bANSI[\/\s]([A-Z]{2,6})\)?\s+([A-Z]{0,4}\d[\w.]*?(?:-(?!(?:19|20)\d{2}\b)\d+)*)[\s‐-―-]+((?:19|20)?\d{2})\b/i);
    if (m && m[1].toUpperCase() !== 'SMPTE') { // ANSI/SMPTE belongs to the legacy-SMPTE block
      const yr = m[3].length === 2 ? `19${m[3]}` : m[3];
      const refId = `${m[1].toUpperCase()}.${m[2].toUpperCase()}.${yr}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ansi-codesignation' } } : refId;
    }
  }

  // INCITS by its own number: "INCITS 373-2003, Fibre Channel Framing and Signaling Interface
  // (FC-FS)" (RFC3980) → INCITS.373.2003. A placeholder year ("ANSI INCITS 513-201x", a
  // project not yet published, RFC7143) leaves it undated. Project numbers ("INCITS Project
  // 1828-D", "T10/1416-D") are drafts and stay orphans.
  {
    const m = String(text || '').match(/\bINCITS\s+(\d{2,4})(?:[-:]((?:19|20)\d{2})\b|[-:](?:19|20)\d?x\b)/i);
    if (m) {
      const refId = `INCITS.${m[1]}${m[2] ? `.${m[2]}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'incits-designator' } } : refId;
    }
  }

  // AES (Audio Engineering Society): "AES3-2003", "AES3-3:2009" (part 3), "AES3-4-2009",
  // "AES11-2009 (r2014)" → AES3.2003 / AES3-3.2009
  {
    const m = String(text || '').match(/\bAES[-\s]?(\d{1,4}[A-Za-z]?)(?:-(\d{1,2}))?[\s:‐-―-]+(\d{4})/i);
    if (m) {
      const num = m[2] ? `${m[1].toUpperCase()}-${m[2]}` : m[1].toUpperCase();
      const refId = `AES${num}.${m[3]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'aes-designator' } } : refId;
    }
  }

  // EBU (European Broadcasting Union): "EBU R48-1988", "EBU D84-1999",
  // "EBU Tech. 3250-E — Specification of … Third Edition 2004" → EBU.R48.1988 / EBU.Tech3250.2004
  // (year scanned from anywhere in the cite — it often trails the title, not the designator)
  {
    const m = String(text || '').match(/\bEBU\s+(?:Tech(?:nical)?\.?\s*(\d{1,4}[a-z]?)|([RD]\d{1,4}[A-Za-z]?))/i);
    if (m) {
      const series = m[1] ? `Tech${m[1]}` : m[2].toUpperCase();
      const y = (String(text || '').match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `EBU.${series}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ebu-designator' } } : refId;
    }
  }

  // CIE: "CIE 15:2004", "CIE S001 (1986)", "CIE Publication 15.2 (1986)" → CIE.015.2004
  // (numeric CIE numbers zero-padded to 3 digits; an edition suffix like ".2" is dropped —
  //  the year distinguishes editions, matching registry docIds like CIE.015.2004)
  {
    const m = String(text || '').match(/\bCIE\s+(?:Publication\s+|Pub\.?\s+)?(S?\d{1,4})(?:\.\d+)?\b/i);
    if (m) {
      let num = m[1].toUpperCase();
      if (/^\d+$/.test(num)) num = num.padStart(3, '0');
      const y = (String(text || '').match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `CIE.${num}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'cie-designator' } } : refId;
    }
  }

  // "IEEE 1363: Standard Specifications for Public Key Cryptography. August 2000." (RFC3075)
  {
    const m = String(text || '').match(/\bIEEE\s+(\d{3,4}(?:\.\d+)?):\s[^\n]{0,160}?\b((?:19|20)\d{2})\b/);
    if (m) {
      const refId = `IEEE.STD${m[1]}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-colon-title' } } : refId;
    }
  }

  // IEEE standards as xml2rfc prints them (RFC reference lists):
  //   "IEEE 802 Std 802.11F(TM)-2003" → IEEE.STD802.11F.2003 (working-group lead-in, ™ mark)
  //   "IEEE 1003.1, 2013 Edition"     → IEEE.STD1003.1.2013
  //   "…", IEEE 754.                  → IEEE.STD754 (undated designator closing the cite)
  {
    const src = String(text || '');
    const wg = src.match(/\bIEEE\s+\d{3,4}\s+Std\.?\s+(\d{3,4}(?:\.\d+)?[A-Z]{0,3})(?:\s*\(TM\)|™)?[\s‐-―-]+((?:19|20)\d{2})\b/);
    const ed = src.match(/\bIEEE\s+(\d{3,4}(?:\.\d+)?),\s*((?:19|20)\d{2})\s+Edition\b/i);
    const tail = src.match(/,\s*IEEE\s+(\d{3,4}(?:\.\d+)?)\.?\s*$/);
    const hit = wg || ed;
    if (hit || tail) {
      const refId = hit ? `IEEE.STD${hit[1]}.${hit[2]}` : `IEEE.STD${tail[1]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-xml2rfc' } } : refId;
    }
  }

  // The LAN/MAN committee lead-in: "…", IEEE LAN/MAN Std 802.21-2008, January 2009 (RFC5677, RFC6418)
  {
    // also a comma and month: "IEEE LAN/MAN Standard 802.1x, June, 2001" (RFC4831)
    const m = String(text || '').match(/\bIEEE\s+LAN\/MAN\s+(?:Std\.?|Standard)\s+(\d{3,4}(?:\.\d+[A-Za-z]{0,3})?)(?:[-:]|,\s*(?:[A-Z][a-z]+,?\s+)?)((?:19|20)\d{2})\b/);
    if (m) {
      const refId = `IEEE.STD${m[1].replace(/[a-z]+$/, (x) => x.toUpperCase())}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-lanman-std' } } : refId;
    }
  }
  // IEEE standards: "IEEE Standard 1588-2008", "IEEE 802-1990", "... P754-2008" → IEEE.STD1588.2008
  {
    // also a letter suffix and a comma before the year (xml2rfc): "IEEE Standard 802.1X-2004",
    // "IEEE Standard 802.11, 2003", "IEEE Standard 802.1X, December 2004"
    const m = String(text || '').match(/\bIEEE\)?\s+(?:Std\.?\s+|Standards?\s+(?:for\s+[^\n]{0,40}?)?)?P?(\d{2,4})(?:\.(\d+(?:\.\d+)?[A-Z]{0,3}))?(?:,\s*(?:[A-Z][a-z]+\.?\s+)?|[\s‐-―-]+)((?:19|20)\d{2})\b/i);
    if (m) {
      const refId = `IEEE.STD${m[1]}${m[2] ? `.${m[2].toUpperCase()}` : ''}.${m[3]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-designator' } } : refId;
    }
  }

  // IEEE's own catalogue titles start with the number: IEEE, "1588-2008 - IEEE Standard for a
  // Precision Clock …", "802.1AS-2011 - IEEE Standard for …" (RFC8169-era lists).
  {
    const m = String(text || '').match(/^\s*(?:\[?[^\s\]]{1,30}\s*\]\s*)?IEEE(?:\s+Standards\s+Association)?,\s*["“](802(?:\.\d+)?[A-Z]{0,3}|\d{3,4}(?:\.\d+)?[A-Z]?)-((?:19|20)\d{2})\s+-\s+IEEE\b/i);
    if (m) {
      const refId = `IEEE.STD${m[1].toUpperCase()}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-catalogue-title' } } : refId;
    }
  }
  // "IEEE802.1ab Station and Media Access Control", December 2004 / "IEEE 802.1AR Secure Device
  // Identifier", December 2009: an 802 designator in the title, the year after it.
  {
    const m = String(text || '').match(/^\s*(?:\[?[^\s\]]{1,30}\s*\]\s*)?IEEE(?:\s+Standards\s+Association)?,\s*["“]IEEE\s?(802\.\d+[A-Za-z]{0,3})\b[^"”]{2,160}["”],?\s*(?:[A-Z][a-z]+\.?\s+)?(?:\d{1,2},?\s+)?((?:19|20)\d{2})\b/);
    if (m) {
      const refId = `IEEE.STD${m[1].toUpperCase()}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-802-in-title' } } : refId;
    }
  }
  // An IEEE 802 designator-year followed by its catalogue title: 'IEEE, "802.11-2007 IEEE Standard
  // for LAN/MAN …"' (RFC5184), '"Institute of Electrical and Electronic Engineers, 802.1D-2004,
  // IEEE Standard for …"' (RFC4837).
  {
    const m = /\bIEEE\b|Institute\s+of\s+Electrical/.test(String(text || ''))
      // also other IEEE numbers: '"1588-2008 IEEE Standard for a Precision Clock …"' (RFC6669)
      && String(text || '').match(/(?<![\w.])(802(?:\.\d+[A-Za-z]{0,3})?|\d{3,4}(?:\.\d+)?)-((?:19|20)\d{2}),?\s+(?:IEEE\s+)?Standard\b/);
    if (m) {
      const refId = `IEEE.STD${m[1].replace(/[a-z]+$/, (x) => x.toUpperCase())}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-802-catalogue' } } : refId;
    }
  }
  // Cited-RFC batch 4 IEEE forms:
  //   '"…", Std. 802.1AX-2008, IEEE Computer Society' (RFC7209) → IEEE.STD802.1AX.2008
  //   '"IEEE, Virtual Bridged Local Area Networks, IEEE 802.1Q", May 2003' (RFC4968) → dated
  //   '"IEEE 802.16e, IEEE standard for …", October 2005' (RFC4968) → dated
  //   'IEEE, "IEEE Standard for … Connectivity Discovery", IEEE 802.1AB.' (RFC8520) and
  //   '…", IEEE 802.15.4, <https://…>.' (RFC8180): the designator closing the cite → undated
  {
    const src = String(text || '');
    const up = (d) => d.replace(/[a-z]+$/, (x) => x.toUpperCase());
    const hasIeee = /\bIEEE\b/.test(src) && !/\bDraft\b|-REV\b|\bP802/i.test(src);
    const std = hasIeee && src.match(/\bStd\.?\s+(802(?:\.\d+[A-Za-z]{0,3})?)-((?:19|20)\d{2})\b/);
    const inQuote = hasIeee && (src.match(/\bIEEE\s+(802(?:\.\d+[A-Za-z]{0,3})?)["”],?\s*(?:[A-Z][a-z]+\.?\s+)?((?:19|20)\d{2})\b/)
      || src.match(/^\s*["“]IEEE\s+(802(?:\.\d+[A-Za-z]{0,3})?),[^"”]{4,300}["”],?\s*(?:[A-Z][a-z]+\.?\s+)?((?:19|20)\d{2})\b/));
    const closing = hasIeee && /^\s*IEEE\b/.test(src)
      && src.match(/["”],?\s*IEEE\s+(?:Standard\s+|Std\.?\s+)?(802(?:\.\d+[A-Za-z]{0,3})*|\d{3,4}(?:\.\d+)?)\s*[.,]?\s*(?:(?:<|&lt;)\s*https?:[^<>]*?(?:>|&gt;)|https?:\S+)?\s*\.?\s*$/);
    const hit = std || inQuote;
    if (hit || closing) {
      // an undated closing designator takes the edition from its linked page:
      // '…", IEEE Standard 1588, <https://standards.ieee.org/findstds/standard/1588-2008.html>.' (RFC8578)
      const page = !hit && String(href || '').match(/standards\.ieee\.org\/(?:findstds\/)?standard\/(\d{3,4}(?:[._]\d+)*[A-Za-z]{0,3})-((?:19|20)\d{2})\.html/i);
      const pageYear = page && up(page[1].replace(/_/g, '.')).toUpperCase() === up(closing[1]).toUpperCase() ? `.${page[2]}` : '';
      const refId = hit ? `IEEE.STD${up(hit[1])}.${hit[2]}` : `IEEE.STD${up(closing[1])}${pageYear}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: std ? 'ieee-std-dot' : inQuote ? 'ieee-in-quote' : 'ieee-closing' } } : refId;
    }
  }
  // The designator-year after the title: '"IEEE Standard for … / MAC Bridges", 802.1D-2004, 9 June
  // 2004' (RFC6325). Not a draft or a revision project ("802.1X-REV Draft 2.9", "802.1aj Draft 4.2").
  {
    const src = String(text || '');
    const m = /\bIEEE\b|Institute\s+of\s+Electrical/.test(src) && !/\bDraft\b|-REV\b/i.test(src)
      && src.match(/["”],?\s*(802(?:\.\d+[A-Za-z]{0,3})?)-((?:19|20)\d{2})\b/);
    if (m) {
      const refId = `IEEE.STD${m[1].replace(/[a-z]+$/, (x) => x.toUpperCase())}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-802-after-title' } } : refId;
    }
  }
  // 'IEEE 754, "IEEE Standard for Floating-Point Arithmetic", August 2008' (RFC6397)
  {
    const m = String(text || '').match(/^\s*IEEE\s+(\d{3,4}(?:\.\d+)?),\s*["“][^"”]{4,200}["”],?\s*(?:[A-Z][a-z]+\.?\s+)?((?:19|20)\d{2})\b/);
    if (m) {
      const refId = `IEEE.STD${m[1]}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-number-title-date' } } : refId;
    }
  }
  // An undated IEEE 802 standard leading the citation: "IEEE 802.3 CSMA/CD Access Method.",
  // "IEEE 802.11 Wireless LAN standard.", "IEEE, 802.1p, Standard for Local and Metropolitan …"
  // (RFC3819). Not a project or draft ("IEEE P802.1Q/D10", "802.16e/D8").
  {
    // ("IEEE 802.3/ISO 8802-3" is a co-designation the ISO rules already resolve.)
    const m = String(text || '').match(/^\s*(?:\[?[^\s\]]{1,30}\s*\]\s*)?IEEE,?\s+(802(?:\.\d+(?:\.\d+)?)?)([A-Za-z]{0,3})(?![\w.])(?!\s*\/\s*ISO)(?![\/.\-]?\s*D\d)(?![^\n]{0,40}\bDraft\b)(?![^\n]{0,20}\b(?:Liaison|letter)\b)/i);
    const yr = m && (String(text || '').slice(m.index + m[0].length, m.index + m[0].length + 200).match(/\b((?:19|20)\d{2})\b/) || [])[1];
    if (m) {
      // dated by the year after the title: "IEEE 802.1Q, IEEE Standards for … (2003)" (RFC5087)
      const refId = `IEEE.STD${m[1]}${m[2] ? m[2].toUpperCase() : ''}${yr ? `.${yr}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: yr ? 'ieee-802-lead-dated' : 'ieee-802-undated' } } : refId;
    }
  }
  // A quoted title between the designator and the date: "IEEE Standard 802.6, "Distributed
  // Queue Dual Bus (DQDB) Subnetwork of a …", December 1990." (RFC1209) → IEEE.STD802.6.1990
  {
    const m = String(text || '').match(/\bIEEE\s+(?:Std\.?|Standard)\s+P?(\d{2,4})(?:\.(\d+[A-Z]{0,3}))?,\s*["“][^"”]{3,240}["”],?\s*(?:[A-Z][a-z]+\.?\s+)?(?:\d{1,2},?\s+)?((?:19|20)\d{2})\b/i);
    if (m) {
      const refId = `IEEE.STD${m[1]}${m[2] ? `.${m[2].toUpperCase()}` : ''}.${m[3]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'ieee-quoted-title' } } : refId;
    }
  }

  // ISO's publicly available standards name the file after the standard: 'ISO, "… Part 4:
  // Management Framework", November 1989, <http://standards.iso.org/ittf/PubliclyAvailableStandards/
  // s014258_ISO_IEC_7498-4_1989(E).zip>' (RFC7927) → ISO.7498-4.1989
  {
    const m = `${String(text || '')} ${String(href || '')}`.match(/PubliclyAvailableStandards\/\s*s\d{6}_ISO(?:_IEC)?_(\d{3,5}(?:-\d+)*)_((?:19|20)\d{2})/i);
    if (m) {
      const refId = `ISO.${m[1]}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-pas-file' } } : refId;
    }
  }

  // ETSI Group Specifications and Reports: "ETSI GS NFV 003 V1.2.1", "ETSI GS NFV-EVE 005 V1.1.1"
  //   (RFC8568), "ETSI GR NFV 001 V1.2.1" (RFC8192) → ETSI.GS-NFV-003.2014, ETSI.GR-NFV-001.2017
  {
    const src = String(text || '');
    const m = src.match(/\bETSI\s+(GS|GR)\s+([A-Z]{2,6}(?:-[A-Z]{2,6})?)[\s-]+(\d{3})\b/);
    if (m) {
      const y = (src.match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `ETSI.${m[1]}-${m[2]}-${m[3]}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'etsi-gs' } } : refId;
    }
  }

  // ETSI: "ETSI TS 101 154", "ETSI ETS-300706", "ETSI EN 300 743" → ETSI.TS-101-154[.year]
  //   also "ETSI Standard EN 300 429", and a citation that opens with an ETSI EN number
  //   and no "ETSI": "EN 300 001 V1.5.1 (1998-10)", "EN 300 659-1" (RFC4682)
  {
    const src = String(text || '');
    const m = src.match(/\bETSI\s+(?:Standard\s+)?(TS|TR|EN|ES|ETS|ETR)[\s‐-―-]+(\d[\d\s‐-―-]*\d)/i)
      || src.match(/^\s*(EN)\s+(3\d\d[\s‐-―-]\d{3}(?:-\d+)?)\b/)
      // "GSM 03.20 (ETS 300 534)" (RFC4186)
      || src.match(/\((ETS)\s+(3\d\d\s\d{3})\)/)
      // ETSI leading, the number after the title: 'ETSI, "Digital Audio Compression (AC-3, Enhanced
      // AC-3) Standard", TS 102 366, February 2005' (RFC4598)
      || (/^\s*ETSI\b/.test(src) && src.match(/["”],?\s*(TS|TR|EN|ES)\s+(\d{3}\s\d{3}(?:-\d+)?)\b/));
    if (m) {
      const num = m[2].replace(/[\s‐-―-]+/g, '-');
      const y = (String(text || '').match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `ETSI.${m[1].toUpperCase()}-${num}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'etsi-designator' } } : refId;
    }
  }

  // SCTE standards outside the "ANSI/SCTE" form: "… Specification SCTE 22-2 2002",
  // "… SCTE 22-1\", 2002." → SCTE.22-2.2002 (year inline, else the first year after it)
  {
    const src = String(text || '');
    // a year is never a part number: "SCTE 127-2007" → SCTE.127.2007
    // "2023r1" (revision 1 of the 2023 edition) keeps the edition year: SCTE.35.2023
    const m = src.match(/\bSCTE\s+(\d+(?:-(?!(?:19|20)\d{2}\b)\d+)*)\b(?:[\s:-]+((?:19|20)\d{2})(?:r\d+)?\b)?/);
    if (m) {
      const y = m[2] || (src.slice(m.index + m[0].length).match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `SCTE.${m[1]}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'scte-designator' } } : refId;
    }
  }

  // RSA Laboratories PKCS: "RSA Laboratories, \"PKCS #7: …,\" version 1.5, November 1993",
  //   "RSA Laboratories. PKCS #1 v2.0: RSA Encryption Standard. October 1998" → RSA.PKCS7.v1.5.1993
  //   (registry form, as RSA.PKCS5.v1.5.1993). Only with RSA as publisher: a paper titled
  //   "…as Standardized in PKCS #1 v2.0" (Manger) is not the standard.
  {
    const src = String(text || '');
    const pub = /\bRSA\s+(?:Laboratories|Data\s+Security)\b/i.test(src);
    const n = pub && src.match(/\bPKCS\s*#\s*(\d{1,2})\b/i);
    // also "ver. 1.5" (RFC2828)
    const ver = n && (src.match(/\b(?:version|ver\.)\s*(\d+(?:\.\d+)?)\b/i) || src.match(/\bPKCS\s*#\s*\d{1,2}\s+v(\d+(?:\.\d+)?)\b/i));
    const y = ver && src.match(/\b((?:19|20)\d{2})\b/);
    if (n && ver && y) {
      const refId = `RSA.PKCS${n[1]}.v${ver[1]}.${y[1]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'rsa-pkcs' } } : refId;
    }
    // No version, only a date ("PKCS #11 Cryptographic Token Interface Standard, RSA Laboratories,
    // December 1999", RFC4387): RSA published one edition per year, so the year names it. A year
    // with no known edition stays undated rather than rolling to a neighbour.
    // The standard itself, titled "PKCS #n…": not a paper about it ("Recent Results on PKCS #1", RFC3218).
    const titled = /(?:^|["“,]|\]\s*)\s*(?:The\s+Public-Key\s+Cryptography\s+Standards\s*[-–:]\s*)?PKCS\s*#\s*\d/i.test(src);
    if (n && !ver && titled) {
      const editions = {
        1: { 1991: '1.4', 1993: '1.5', 1998: '2.0', 2002: '2.1', 2012: '2.2' }, 3: { 1993: '1.4' },
        5: { 1993: '1.5', 1999: '2.0' }, 6: { 1993: '1.5' }, 7: { 1993: '1.5' }, 8: { 1993: '1.2' },
        9: { 1993: '1.1', 2000: '2.0' }, 10: { 1993: '1.0', 2000: '1.7' },
        11: { 1995: '1.0', 1997: '2.01', 1999: '2.10', 2001: '2.11', 2004: '2.20' },
        12: { 1999: '1.0', 2012: '1.1' }, 15: { 1999: '1.0', 2000: '1.1' },
      };
      const yr = (src.match(/\b((?:19|20)\d{2})\b/) || [])[1];
      const v = yr && (editions[n[1]] || {})[yr];
      const refId = v ? `RSA.PKCS${n[1]}.v${v}.${yr}` : `RSA.PKCS${n[1]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'rsa-pkcs-dated' } } : refId;
    }
  }

  // NIST Interagency/Internal Reports: "…", NIST Interagency Report 7695, August 2011 (RFC7970) → NIST.IR.7695
  {
    const m = String(text || '').match(/\bNIST(?:IR|\s+(?:Interagency|Internal)\s+Report)\s*(\d{4})\b/i);
    if (m) {
      const refId = `NIST.IR.${m[1]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'nist-ir' } } : refId;
    }
  }

  // SECG: "Standards for Efficient Cryptography Group, SEC 1: …, Version 1.0, September 2000"
  //   → SECG.SEC1.v1.2000-09 (registry form: SECG.SEC1.v2.2009-05)
  {
    const src = String(text || '');
    // also the acronym as publisher: 'SECG, "…", SEC 2 Version 2.0, January 2010' (RFC7401)
    const m = /\bStandards\s+for\s+Efficient\s+Cryptography\b|\bSECG\b/i.test(src) && src.match(/\bSEC\s*(\d)\b/);
    const v = m && src.match(/\bVersion\s+(\d+)(?:\.\d+)?\b/i);
    const d = m && src.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+((?:19|20)\d{2})\b/i);
    if (m && v && d) {
      const mm = String(['january','february','march','april','may','june','july','august','september','october','november','december'].indexOf(d[1].toLowerCase()) + 1).padStart(2, '0');
      const refId = `SECG.SEC${m[1]}.v${v[1]}.${d[2]}-${mm}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'secg' } } : refId;
    }
  }

  // ARIB: "ARIB STD-B11", "ARIB TR-B4" → ARIB.STD-B11
  {
    const m = String(text || '').match(/\bARIB\s+(STD|TR)[\s‐-―-]*B[\s‐-―-]*(\d+)/i);
    if (m) {
      const refId = `ARIB.${m[1].toUpperCase()}-B${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'arib-designator' } } : refId;
    }
  }

  // ATSC: "ATSC A/53", "ATSC A/65C" → ATSC.A53[.year]
  {
    const m = String(text || '').match(/\bATSC\s+A\/?\s*(\d+[A-Z]?)/i);
    if (m) {
      const y = (String(text || '').match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `ATSC.A${m[1].toUpperCase()}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'atsc-designator' } } : refId;
    }
  }

  // TIA: "TIA-232 (2002)", "TIA-604-5-E-2015" → TIA.232[.year]
  {
    const m = String(text || '').match(/\bTIA[\s‐-―-](\d{2,4}(?:-\d+)?)/i);
    if (m) {
      const y = (String(text || '').match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `TIA.${m[1].toUpperCase()}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'tia-designator' } } : refId;
    }
  }

  // EIA: "EIA-189-A", "EIA RS-170" → EIA.189-A / EIA.RS-170
  {
    const m = String(text || '').match(/\bEIA[\s‐-―-]+(RS[\s‐-―-]?\d+|\d{2,4}[\s‐-―-]?[A-Z]?)/i);
    if (m) {
      const id = m[1].replace(/[\s‐-―-]+/g, '-').toUpperCase().replace(/-+$/, '');
      return wantDiag
        ? { refId: `EIA.${id}`, diag: { mapSource: 'regex', mapDetail: 'eia-designator' } }
        : `EIA.${id}`;
    }
  }

  // DVB: "DVB-A010" → DVB.A010  (DVB/ETSI forms resolve via the ETSI block above)
  {
    const m = String(text || '').match(/\bDVB[\s‐-―-]([A-Z]?\d{2,4}[A-Za-z]?)\b/i);
    if (m) {
      const refId = `DVB.${m[1].toUpperCase()}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'dvb-designator' } } : refId;
    }
  }

  // CEA / ANSI-CEA (Consumer Electronics Association): "CEA-608-E (ANSI) (2008)", "CEA-708"
  // → CEA.608.2008  (revision letter dropped — the year distinguishes, matching registry docIds)
  {
    const m = String(text || '').match(/\b(?:ANSI[\/-])?CEA[\s‐-―-](\d{2,4})(?:[\s‐-―-][A-Z])?\b/i);
    if (m) {
      const y = (String(text || '').match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `CEA.${m[1]}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'cea-designator' } } : refId;
    }
  }

  // CTA / ANSI-CTA (Consumer Technology Association, CEA's successor): "CTA 861-G", "CTA-608-E S-2019"
  // → CTA.861-G / CTA.608-ES.2019  (revision letter kept, plus the R/S reaffirmed/stabilized mark,
  // matching registry docIds; an undated ref resolves to the newest edition via the base index).
  // Case-sensitive: "cta" in prose isn't a designator.
  {
    const src = String(text || '');
    const m = src.match(/\b(?:ANSI[\/-])?CTA[\s‐-―-](\d{2,4}(?:\.\d+)?)(?:[\s‐-―-]([A-Z]{1,2})\b(?:\s*([RS])[\s‐-―-]*(?=(?:19|20)\d{2}\b))?)?/);
    if (m) {
      // Year from the text after the designator, so "CTA-2045" isn't read as the year 2045
      const y = (src.slice(m.index + m[0].length).match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `CTA.${m[1]}${m[2] ? `-${m[2]}${m[3] || ''}` : ''}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'cta-designator' } } : refId;
    }
  }

  // ICC (International Color Consortium): "Specification ICC.1:2022", ".../ICC.1-2022-05.pdf"
  // → ICC.1.2022  (registry docIds are ICC.<n>.<year>)
  {
    const m = String(text || '').match(/\bICC\.(\d+)\s*:\s*((?:19|20)\d{2})\b/)
      || String(href || '').match(/color\.org\/specification\/ICC\.(\d+)[-_:]((?:19|20)\d{2})\b/i);
    if (m) {
      const refId = `ICC.${m[1]}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'icc-designator' } } : refId;
    }
  }

  // FCC (US Federal Communications Commission): "FCC 08-255-2008" → FCC.08-255.2008
  {
    const m = String(text || '').match(/\bFCC\s+(\d+(?:-\d+)*)[\s‐-―-]+((?:19|20)\d{2})\b/i);
    if (m) {
      const refId = `FCC.${m[1]}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'fcc-designator' } } : refId;
    }
  }

  // ISO marker-first legacy forms seen in older RFCs:
  // e.g., "[ISO-10744] ... ISO/IEC 10744:1992 ..." or
  // "[ISO-8879] ... Part 1 ... 1987".
  {
    const mIsoMarker = String(text || '').match(/\bISO-([0-9]{3,6})\b/i);
    if (mIsoMarker) {
      const base = String(mIsoMarker[1] || '');
      const mIsoDesignator = String(text || '').match(
        /\bISO(?:\s*\/\s*IEC|\/IEC)?\s+([0-9]{3,6}(?:-[0-9A-Za-z]+)*)\s*:\s*((?:19|20)\d{2})\b/i
      );
      if (mIsoDesignator?.[1] && mIsoDesignator?.[2]) {
        const designator = String(mIsoDesignator[1]);
        const year = parseInt(mIsoDesignator[2], 10);
        // If the inline ISO/IEC designator matches the marker lineage,
        // preserve its specificity (e.g., 7498-1 -> ISO.7498-1.1994).
        if (designator === base || designator.startsWith(`${base}-`)) {
          const refId = `ISO.${designator}.${year}`;
          return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-marker+designator' } } : refId;
        }
        // If the marker and designator disagree (legacy RFC quirk), keep marker base
        // but trust the explicit year from the designator (e.g., ISO-8879 vs ISO 8859-1:1987).
        const partMatch = String(text || '').match(/\bPart\s+([0-9]{1,3})\b/i);
        const part = partMatch ? `-${parseInt(partMatch[1], 10)}` : '';
        const refId = `ISO.${base}${part}.${year}`;
        return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-marker-mismatch' } } : refId;
      }

      const partMatch = String(text || '').match(/\bPart\s+([0-9]{1,3})\b/i);
      const years = [...String(text || '').matchAll(/\b((?:19|20)\d{2})\b/g)]
        .map(m => parseInt(m[1], 10))
        .filter(y => String(y) !== base);
      const year = years.length ? Math.max(...years) : null;
      if (year) {
        const part = partMatch ? `-${parseInt(partMatch[1], 10)}` : '';
        const refId = `ISO.${base}${part}.${year}`;
        return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-marker-legacy' } } : refId;
      }
    }
  }

  // ISO/IEC family — scan all occurrences and prefer matches that include year suffixes.
  const pickBestStdMatch = (re) => {
    const matches = [...String(text || '').matchAll(re)];
    if (!matches.length) return null;
    // Not "ISO 7-bit coded character set" (RFC1345), and never an ID ending in a hyphen
    // ("ISO/IEC 13818-Parts 1, 2, 3" gave ISO.13818-).
    const scored = matches.filter((m) => !/^\d{1,2}-$/.test(m[1] || '') || !/^bit\b/i.test(String(text || '').slice(m.index + m[0].length)))
      .map((m) => {
      const base = String(m[1] || '').trim().replace(/-+$/, '');
      const suffix = String(m[2] || '');
      const years = suffix ? [...suffix.matchAll(/(\d{4})/g)].map((ym) => parseInt(ym[1], 10)) : [];
      const year = years.length ? Math.max(...years) : null;
      const specificity = base.includes('-') ? 1 : 0;
      const score = (year ? 100000 : 0) + (year || 0) + specificity;
      return { base, year, score };
    }).filter((v) => v.base);
    if (!scored.length) return null;
    scored.sort((a, b) => b.score - a.score);
    return scored[0];
  };

  // xml2rfc's "ISO Standard 10646:2014, 2014" / "ISO Standard 26324, 2012": the series
  // name sits between ISO and the number, and the year may follow a comma.
  {
    // also "ISO/IEC Standard 8601, December 2000" (RFC7826)
    const m = String(text || '').match(/\bISO(?:\s*\/\s*IEC)?\s+Standard\s+(\d+(?:(?:-|–|&#x2013;|&ndash;)\d+)*)(?::((?:19|20)\d{2}))?(?:\s*,\s*(?:[A-Z][a-z]+\s+)?((?:19|20)\d{2})\b)?/);
    if (m) {
      const year = m[2] || m[3];
      const refId = `ISO.${m[1].replace(/–|&#x2013;|&ndash;/g, '-')}${year ? `.${year}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-standard-xml2rfc' } } : refId;
    }
  }
  // "International Organization for Standardization, International Standard 8824, December
  // 1987" (RFC1098): the number follows "International Standard", the year comes after it.
  {
    const src = String(text || '');
    const m = /\bInternational\s+Organi[sz]ation\s+for\s+Standardi[sz]ation\b/i.test(src)
      && src.match(/\bInternational\s+Standard\s+(\d{3,5}(?:-\d+)*)\b(?:[,:\s]+(?:[A-Z][a-z]+\s+)?((?:19|20)\d{2})\b)?/);
    if (m) {
      const refId = `ISO.${m[1]}${m[2] ? `.${m[2]}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-international-standard' } } : refId;
    }
  }
  // ISO/IEC Technical Reports keep "TR" in the ID, apart from a standard of the same number:
  // "ISO/IEC TR 9577:1990(E)" → ISO.TR9577.1990 (iso.org labels it "ISO/IEC TR 9577:1990");
  // also "Technical Report 9575" in an ISO citation (RFC1629). A draft (PDTR/DTR) is not the report.
  {
    const src = String(text || '');
    const tr = !/\b(?:Working\s+)?Draft\s+ISO\b/i.test(src) && src.match(/\bISO(?:\s*\/\s*IEC)?\s+TR\s+(\d{3,5}(?:-\d+)*)\b(?:\s*:\s*((?:19|20)\d{2}))?/)
      || ((/\bISO\b/.test(src) || /\bInternational\s+Organi[sz]ation\s+for\s+Standardi[sz]ation\b/i.test(src))
        && src.match(/(?<!\b(?:Draft|Proposed|PD|D)\s*)\bTechnical\s+Report\s+(\d{4,5}(?:-\d+)*)\b/));
    if (tr) {
      const y = tr[2] || (src.slice(tr.index + tr[0].length).match(/\b((?:19|20)\d{2})\b/) || [])[1];
      const refId = `ISO.TR${tr[1]}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-technical-report' } } : refId;
    }
  }
  // The stage written out: "ISO International Standard (IS) 3309, "…", 1979." and "International
  // Organization for Standardization, "ISO …", IS 3309, October 1984" (RFC1547, RFC1510). An
  // addendum ("ISO IS 9595 1989: DAD1", RFC1189) cites the amendment, not the standard.
  {
    const src = String(text || '');
    // also misnamed "International Standards Organization" (RFC2030)
    if ((/\bInternational\s+Organi[sz]ation\s+for\s+Standardi[sz]ation\b/i.test(src) || /\bISO\b/.test(src)
      || /\bInternational\s+Standards?\s+Organi[sz]ation\b/i.test(src))
      && !/\b(?:P?DAD\d*|DAM\d*|Addendum|Amendment)\b/i.test(src)) {
      // also "International Standard 7809, "…", ISO, 1984" (RFC935), but not a draft
      // ("Draft International Standard 8802.2", "Draft Proposed …").
      // A part after an en dash, also as an entity: "International Standard 13818&#x2013;1".
      const m = src.match(/(?<!\b(?:Draft|Proposed)\s+)\b(?:International\s+Standards?(?:\s+\(IS\))?|IS)\s+(\d{3,5}(?:(?:-|[\u2010-\u2015]|&#x201[0-5];|&ndash;)\d+)*)\b(?![.\/]\d)(?:[^\n]{0,240}?\b((?:19|20)\d{2})\b)?/);
      if (m) {
        const num = m[1].replace(/&#x201[0-5];|&ndash;|[\u2010-\u2015]/gi, '-');
        const refId = `ISO.${num}${m[2] ? `.${m[2]}` : ''}`;
        return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-is-stage' } } : refId;
      }
    }
  }
  {
    const best = pickBestStdMatch(/\bISO\s*\/\s*(?:IEC|CIE)\s+(?:(?:DIS|FDIS|CD|FCD|WD|PDTR|PDTS|CDV)[\s\/]+)?([\d\-]+)(:[\dA-Za-z+:\.-]+)?/ig);
    if (best) {
      const refId = `ISO.${best.base}${best.year ? `.${best.year}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso|iec designator' } } : refId;
    }
  }
  {
    const best = pickBestStdMatch(/\bISO(?!\s*\/\s*IEC|\/IEC)\s+(?:(?:DIS|FDIS|CD|FCD|WD|PDTR|PDTS|CDV)[\s\/]+)?([\d\-]+)(:[\dA-Za-z+:\.-]+)?/ig);
    if (best) {
      const refId = `ISO.${best.base}${best.year ? `.${best.year}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso designator' } } : refId;
    }
  }
  {
    const best = pickBestStdMatch(/\bISO-(\d+(?:-\d+)+)(:[\dA-Za-z+:\.-]+)?/ig);
    if (best) {
      const refId = `ISO.${best.base}${best.year ? `.${best.year}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-hyphen-part designator' } } : refId;
    }
  }
  {
    const best = pickBestStdMatch(/\bISO-([\d\-]+)(:[\dA-Za-z+:\.-]+)?/ig);
    if (best) {
      const refId = `ISO.${best.base}${best.year ? `.${best.year}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iso-hyphen designator' } } : refId;
    }
  }
  // An IEC Technical Report or Specification: "IEC TR 61850-90-12, July 2015" (RFC8578) →
  // IEC.TR61850-90-12, spelled like ISO's "ISO.TR29170-1"; dated only by a ":year".
  {
    const m = String(text || '').match(/(?<!\/\s*)\bIEC\s+(TR|TS)\s+(\d[\d-]*\d)(?::((?:19|20)\d{2}))?/);
    if (m) {
      const refId = `IEC.${m[1]}${m[2]}${m[3] ? `.${m[3]}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iec-tr-ts' } } : refId;
    }
  }
  {
    const best = pickBestStdMatch(/\bIEC\s+([\d\-]+)(:[\dA-Za-z+:\.-]+)?/ig);
    if (best) {
      const refId = `IEC.${best.base}${best.year ? `.${best.year}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'regex', mapDetail: 'iec designator' } } : refId;
    }
  }

  // Last resort, after every text rule: a cite naming no designator the rules read, linked to
  // its ITU or IEEE page. (Earlier, the page would override a DOI or a cited edition.)
  // ITU-T Recommendation pages: …/rec/T-REC-G.8013-201508-I/en → T-REC-G.8013.2015 (RFC8924).
  // An undated page (…/rec/T-REC-H.264) takes the cite's year.
  {
    const m = !/!(?:Add|Amd|Cor|Sup)/i.test(String(href || ''))
      && String(href || '').match(/itu\.int\/rec\/T-REC-([A-Z])\.(\d{1,4}(?:\.\d{1,2})?)(?:(?:-|&#x2013;|–)((?:19|20)\d{2})\d{2})?(?![\d.A-Za-z])/i);
    if (m) {
      const y = m[3] || (citeWithoutAccessDate(text).match(/\b(?:19|20)\d{2}\b/) || [])[0];
      const refId = `T-REC-${m[1].toUpperCase()}.${m[2]}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'itu-rec-page' } } : refId;
    }
  }
  // IEEE standard pages: …/standard/802_1Q-2018.html, …/findstds/standard/1588-2008.html
  // (RFC9181, RFC8578) → IEEE.STD802.1Q.2018; …/ieee/802.1AR/6995/ (RFC9646) takes the cite's year.
  {
    const up = (d) => d.replace(/[a-z]+$/, (x) => x.toUpperCase());
    const page = String(href || '').match(/standards\.ieee\.org\/(?:findstds\/)?standard\/(\d{3,4}(?:[._]\d+)*[A-Za-z]{0,3})-((?:19|20)\d{2})\.html/i);
    const cat = !page && String(href || '').match(/standards\.ieee\.org\/ieee\/(\d{3,4}(?:\.\d+[A-Za-z]{0,3})?)\/\d+\/?$/i);
    if (page || cat) {
      const num = up((page || cat)[1].replace(/_/g, '.'));
      // a year printed with the same number wins over the page's: '"1722-2001 - IEEE Standard …",
      // <…/1722-2011.html>' (RFC7273) stays IEEE.STD1722.2001, as cited
      const esc = num.replace(/\./g, '\\.');
      const printed = (String(text || '').match(new RegExp(`(?<![\\d.])${esc}-((?:19|20)\\d{2})\\b`, 'i')) || [])[1];
      const y = printed || (page ? page[2] : (citeWithoutAccessDate(text).match(/\b(?:19|20)\d{2}\b/) || [])[0]);
      const refId = `IEEE.STD${num}${y ? `.${y}` : ''}`;
      return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'ieee-std-page' } } : refId;
    }
  }

  // Last resort: a cite no family recognised whose href is a GitHub repository root
  // ("OpenJPH", https://github.com/aous72/OpenJPH) → GITHUB.aous72.OpenJPH, matching the
  // GITHUB.<owner>.<repo> refMap ids. Deeper links (blobs, releases) aren't the repo itself.
  {
    const m = String(href || '').trim().match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i);
    if (m) {
      const refId = `GITHUB.${m[1]}.${m[2]}`;
      return wantDiag ? { refId, diag: { mapSource: 'href', mapDetail: 'github-repo' } } : refId;
    }
  }

  return wantDiag ? { refId: null, diag: { mapSource: null, mapDetail: null } } : null;
}

// Extract references from a cheerio-loaded doc
// Returns: { references: {normative?, bibliographic?}, badRefs: [...] }
// opts.mode:
// - 'default' (legacy HTML list extraction)
// - 'ietf-xml' (xml2rfc references extraction)
// - 'ietf-rfc-html' (RFC HTML references sections)
function extractRefs($, currentDocId, opts = {}) {
  const mode = String(opts.mode || 'default').toLowerCase();
  const recordSightings = opts.recordSightings !== false;
  const out = { references: {}, badRefs: [], flags: [] };
  const parserDiag = {
    anchoredMarkers: 0,
    plainMarkers: 0,
    numberedItems: 0,
    proseBlocksTotal: 0,
    proseBlocksSkippedForAnchor: 0
  };

  function recordSighting(payload) {
    if (!recordSightings) return;
    mriRecordSighting(payload);
  }

  // Final guard: if a "bad ref" now resolves via parser/refMap, suppress it.
  // This prevents cases where one extraction path emits badRefs while another
  // path resolves the same citation in the same run.
  function suppressResolvableBadRefs() {
    if (!Array.isArray(out.badRefs) || !out.badRefs.length) return;
    const dedupe = new Set();
    out.badRefs = out.badRefs.filter((r) => {
      const docId = String(r?.docId || '').trim();
      const type = String(r?.type || '').trim();
      const refText = String(r?.refText || '').trim();
      const href = String(r?.href || '').trim();
      if (!refText && !href) return false;
      try {
        if (parseRefId(refText, href)) return false;
      } catch {}
      try {
        if (mapRefByCite(refText)) return false;
      } catch {}
      const key = [docId.toLowerCase(), type.toLowerCase(), refText.toLowerCase(), href.toLowerCase()].join('||');
      if (dedupe.has(key)) return false;
      dedupe.add(key);
      return true;
    });
  }

  function resolveXmlRefId(citeCandidates = [], hrefCandidates = []) {
    const cites = [...new Set(citeCandidates.map(v => String(v || '').trim()).filter(Boolean))];
    const hrefs = [...new Set(hrefCandidates.map(v => String(v || '').trim()).filter(Boolean))];
    const conciseCites = cites.filter(c => c.length <= 120);

    // 1) IETF draft shortcut
    // Prefer href-derived draft tokens when present (more authoritative than
    // wrapped/prose cite text), then fall back to cite-derived tokens.
    {
      const extractDraftTokens = (values = []) => {
        const out = [];
        for (const v of values) {
          const src = String(v || '').replace(/\s*-\s*/g, '-');
          const m = src.match(/\b(draft-[A-Za-z0-9._-]+)\b/i);
          if (!m?.[1]) continue;
          // An Internet-Draft name is lowercase with at least two parts after "draft-"
          // (draft-<source>-<topic>…). RFC1052's 1988 "DRAFT-SMI" / "DRAFT-AAAA" are
          // temporary letter codes, not drafts.
          // Nor a capitalized file name: NIST's ".../drafts/fips_186-3/Draft-FIPS-186-3_March2006.pdf"
          // (RFC4880) became "IETF.draft-fips-186-3". A real Internet-Draft name is lowercase after
          // "draft-", even when a sentence capitalizes the D ("Draft-ietf-codec-ambisonics-00").
          if (/[A-Z]/.test(m[1].slice(6))) continue;
          const token = String(m[1] || '')
            .replace(/[)\],.;:]+$/g, '')
            .replace(/\.(?:txt|xml|html?|pdf)$/i, '')
            .toLowerCase();
          // Reject false positives from generic filenames such as
          // "...preliminary-draft-4.pdf".
          if (/^draft-\d+(?:\.\d+)?$/.test(token)) continue;
          // A draft name has no dots: "draft-culley-iwarp-mpa-v1.0.pdf" (RDMA Consortium, RFC5044) is a file.
          if (token.includes('.')) continue;
          if (!/^draft-[a-z0-9]+-[a-z0-9]/i.test(token)) continue;
          out.push(token);
        }
        return out;
      };
      const pickLongest = (arr = []) => {
        const uniq = [...new Set(arr)];
        uniq.sort((a, b) => b.length - a.length);
        return uniq[0] || '';
      };
      // (Drafts mirrored on authors' own sites are real drafts, so the host doesn't matter; the name does.)
      const hrefToken = pickLongest(extractDraftTokens(hrefs));
      const citeToken = pickLongest(extractDraftTokens(cites));
      // A link cut at a line wrap ("/doc/html/draft-canetti-secure" for "draft-canetti-secure -
      // multicast-taxonomy-00", RFC2627) loses to the cite's longer name that extends it.
      if (hrefToken && citeToken && citeToken.length > hrefToken.length && citeToken.startsWith(`${hrefToken}-`)) return `IETF.${citeToken}`;
      if (hrefToken) return `IETF.${hrefToken}`;
      if (citeToken) return `IETF.${citeToken}`;
    }

    // 2) canonical parser (cite + href), prioritize full cite variants first so
    // marker-only tokens (e.g., "ISO-8879") do not short-circuit richer text.
    for (const href of [...hrefs, '']) {
      for (const cite of [...cites, '']) {
        try {
          const parsed = parseRefId(cite, href);
          if (parsed && String(parsed).trim()) return String(parsed).trim();
        } catch {}
      }
    }
    // 2b) concise-only retry (cheap fallback)
    for (const href of [...hrefs, '']) {
      for (const cite of [...conciseCites, '']) {
        try {
          const parsed = parseRefId(cite, href);
          if (parsed && String(parsed).trim()) return String(parsed).trim();
        } catch {}
      }
    }

    // 3) direct RFC token shortcuts (fallback)
    for (const c of conciseCites) {
      const m = c.match(/^RFC(\d{1,5})$/i) || c.match(/\bRFC\s*[-\/\s]?(\d{1,5})\b/i);
      if (m?.[1]) return `RFC${parseInt(m[1], 10)}`;
    }
    for (const h of hrefs) {
      const m = h.match(/reference\.RFC\.(\d{1,5})\.xml/i) || h.match(/\/rfc(\d{1,5})\b/i);
      if (m?.[1]) return `RFC${parseInt(m[1], 10)}`;
    }

    // 4) explicit refMap cite mapping fallback
    for (const cite of cites) {
      const mapped = mapRefByCite(cite);
      if (mapped && String(mapped).trim()) return String(mapped).trim();
    }
    return null;
  }

  if (mode === 'ietf-rfc-html') {
    const sanitizeRfcHtmlHrefs = (hrefList = []) => (
      [...new Set(
        hrefList
          .map(v => String(v || '').trim())
          .filter(Boolean)
          // Ignore same-document anchors (e.g., #appendix-A.2); they are not external refs.
          .filter(h => !h.startsWith('#'))
      )]
    );
    const isOrdinalMarker = (markerRaw) => /^\d+(?:\.\d+)?$/.test(String(markerRaw || '').trim());
    // refMap first: a printed RFC number can be wrong ("RFC3889", never issued).
    const rfcMarkerId = (marker) => mapRefByCite(normalizeMarker(marker)) || normalizeMarker(marker);
    const isRfcMarker = (markerRaw) => /^RFC[\s._-]*0*\d{1,5}$/i.test(String(markerRaw || '').trim());
    const trimRfcRefTail = (textRaw) => {
      const text = String(textRaw || '').replace(/\s+/g, ' ').trim();
      if (!text) return '';
      // Guard against spillover into post-reference sections when parsing the last ref in a block.
      // Do not trim on generic "Appendix" tokens because many valid references cite
      // "Appendix X.Y of ...", which must remain parseable.
      const tailStopRe = /\b(?:ACKNOWLEDGEMENTS?|AUTHORS?'?\s+ADDRESSES?|AUTHOR'?S\s+ADDRESS(?:ES)?|CHAIR,\s*EDITOR,\s*AND\s+AUTHORS?'?\s+ADDRESSES?|APPENDIX\s+[A-Z0-9]+(?:\s*(?:--|[-–—:])\s*)?\s*REFERENCE\s+IMPLEMENTATION|CHANGES?\s+FROM\s+RFC\s*\d{3,5})\b[\s\S]*$/i;
      return text.replace(tailStopRe, '').trim();
    };
    const normalizeMarker = (markerRaw) => {
      const marker = String(markerRaw || '')
        .trim()
        .replace(/^ref-/i, '')
        .replace(/^\[\s*([^\]]+?)\s*\]$/, '$1')
        .trim();
      const rfcMatch = marker.match(/^RFC[\s._-]*0*([0-9]{1,5})$/i);
      if (rfcMatch?.[1]) return `RFC${parseInt(rfcMatch[1], 10)}`;
      return marker;
    };
    const addRef = (key, refId) => {
      if (!refId) return;
      if (!out.references[key]) out.references[key] = [];
      out.references[key].push(refId);
    };
    const parsedMarkers = new Set();
    const parsedDtKeys = new Set();

    const parseStructuredDlReferences = (sectionKey, $root) => {
      if (!$root || !$root.length) return;
      $root.find('dl.references dt').each((_, dtEl) => {
        const $dt = $(dtEl);
        const markerRaw = String($dt.attr('id') || $dt.text() || '').trim();
        const marker = normalizeMarker(markerRaw);
        if (!marker) return;

        const dtGlobalIndex = $('dt').index(dtEl);
        const dtKey = `${sectionKey}::${dtGlobalIndex}::${marker}`;
        if (parsedDtKeys.has(dtKey)) return;
        parsedDtKeys.add(dtKey);
        parsedMarkers.add(marker);

        const $dds = $dt.nextUntil('dt').filter('dd');
        const $ctx = $dds.length ? $dds : $dt.parent();
        const ctxTextRaw = ($ctx.text() || '').replace(/\s+/g, ' ').trim();
        const ctxText = trimRfcRefTail(ctxTextRaw);
        const hrefs = sanitizeRfcHtmlHrefs(
          $ctx.find('a[href]')
            .map((__, linkEl) => String($(linkEl).attr('href') || '').trim())
            .get()
        );
        const markerText = marker.replace(/[_-]+/g, ' ').trim();
        const markerIsOrdinal = isOrdinalMarker(marker);
        const markerIsRfc = isRfcMarker(marker);
        // RFC2828 labels RFCs "R1591"; its R1591 entry names neither the RFC number nor the right authors.
        const rLabel = /^R(\d{3,5})$/.exec(marker);
        const refId = markerIsRfc
          ? rfcMarkerId(marker)
          : rLabel ? `RFC${parseInt(rLabel[1], 10)}`
          : resolveXmlRefId(
            [
              ctxText,
              `${markerText} ${ctxText}`.trim(),
              ...(markerIsOrdinal ? [] : [marker, markerText])
            ],
            hrefs
          );

        if (refId) {
          addRef(sectionKey, refId);
          recordSighting({
            docId: currentDocId,
            type: sectionKey,
            refId,
            cite: marker,
            href: hrefs[0] || '',
            mapSource: 'ietf-rfc-html',
            mapDetail: 'dl.references dt/dd',
            rawRef: ctxText || marker,
            title: null
          });
        } else {
          out.badRefs.push({
            docId: currentDocId,
            type: sectionKey,
            refText: ctxText || markerText || marker,
            href: hrefs[0] || ''
          });
        }
      });
    };

    const isModernRfcHtml =
      $('meta[name="generator"][content*="xml2rfc" i]').length > 0
      || $('link[rel="alternate"][type="application/rfc+xml"]').length > 0
      || $('dl.references dt[id]').length > 0;

    if (isModernRfcHtml) {
      const parseByHeading = (headingSelector, key) => {
        $(headingSelector).each((_, hEl) => {
          const $section = $(hEl).closest('section');
          if ($section.length) parseStructuredDlReferences(key, $section);
        });
      };
      parseByHeading('h3#name-normative-references', 'normative');
      parseByHeading('h3#name-informative-references', 'bibliographic');

      // ID/text fallbacks for modern-ish markup variants.
      $('section').each((_, secEl) => {
        const $sec = $(secEl);
        const secId = String($sec.attr('id') || '').toLowerCase();
        const headText = $sec.children('h2,h3').first().text().replace(/\s+/g, ' ').trim().toLowerCase();
        if (/normative-references/.test(secId) || /normative references/.test(headText)) {
          parseStructuredDlReferences('normative', $sec);
        } else if (/informative-references/.test(secId) || /informative references/.test(headText)) {
          parseStructuredDlReferences('bibliographic', $sec);
        }
      });

      // Some RFCs keep all refs under a single "References" section with no split.
      const splitPresent =
        (Array.isArray(out.references.normative) && out.references.normative.length > 0)
        || (Array.isArray(out.references.bibliographic) && out.references.bibliographic.length > 0);
      if (!splitPresent) {
        $('h2#name-references').each((_, hEl) => {
          const $section = $(hEl).closest('section');
          if ($section.length) parseStructuredDlReferences('bibliographic', $section);
        });
        $('section').each((_, secEl) => {
          const $sec = $(secEl);
          const secId = String($sec.attr('id') || '').toLowerCase();
          const headText = $sec.children('h2,h3').first().text().replace(/\s+/g, ' ').trim().toLowerCase();
          if (/references/.test(secId) || /^references(?: and (?:bibliography|citations))?$/.test(headText)) {
            parseStructuredDlReferences('bibliographic', $sec);
          }
        });
      }
    }

    const sectionDefs = [
      {
        key: 'normative',
        selectors: [
          'section#normative-references',
          'section[id*="normative"]'
        ]
      },
      {
        key: 'bibliographic',
        selectors: [
          'section#informative-references',
          'section[id*="informative"]'
        ]
      }
    ];

    for (const def of sectionDefs) {
      for (const sel of def.selectors) {
        $(sel).each((_, secEl) => {
          const $sec = $(secEl);
          $sec.find('a[id^="ref-"]').each((__, aEl) => {
            const $a = $(aEl);
            const rawId = String($a.attr('id') || '').trim();
            if (!rawId) return;

            const marker = normalizeMarker(rawId.replace(/^ref-/i, ''));
            parsedMarkers.add(marker);
            const markerText = marker.replace(/[_-]+/g, ' ').trim();
            const $ctx = $a.closest('li, p, dt, dd, div').first();
            const ctxTextRaw = (($ctx.length ? $ctx.text() : $a.parent().text()) || '')
              .replace(/\s+/g, ' ')
              .trim();
            const ctxText = ctxTextRaw;
            const hrefs = sanitizeRfcHtmlHrefs(
              ($ctx.length ? $ctx.find('a[href]') : $a.parent().find('a[href]'))
                .map((___, linkEl) => String($(linkEl).attr('href') || '').trim())
                .get()
            );

            const markerIsOrdinal = isOrdinalMarker(marker);
            const citeCandidates = [
              ctxText,
              ...(markerIsOrdinal ? [] : [marker, markerText]),
              String($a.text() || '').trim()
            ];
            // If the anchor id itself is an RFC marker (e.g., ref-RFC 1327),
            // prefer that explicit target over incidental RFC links in the
            // citation prose (e.g., "... ISO 10021 and RFC 822 ...").
            const refId = isRfcMarker(marker)
              ? rfcMarkerId(marker)
              : resolveXmlRefId(citeCandidates, hrefs);

            if (refId) {
              addRef(def.key, refId);
              recordSighting({
                docId: currentDocId,
                type: def.key,
                refId,
                cite: marker || markerText || ctxText,
                href: hrefs[0] || '',
                mapSource: 'ietf-rfc-html',
                mapDetail: rawId,
                rawRef: ctxText || marker || null,
                title: null
              });
            } else {
              out.badRefs.push({
                docId: currentDocId,
                type: def.key,
                refText: ctxText || markerText || marker,
                href: hrefs[0] || ''
              });
            }
          });
        });
      }
    }

    // Fallback for classic RFC HTML layout (preformatted refs with ref-* anchors).
    // Run even when structured parsing found some refs, to pick up markers split by page breaks.
    {
      let raw = String(opts.htmlRaw || $.html() || '');
      // Some old RFCs are double-spaced: every text line is followed by a spacer line
      // (RFC878). Wrapped reference entries then read as one paragraph per line. Collapse
      // the single spacers; a run of two or more still separates paragraphs.
      {
        // Count text lines only (no markup): page chrome and headers run together in any RFC.
        // Text lines followed by another text line: ~0.2 double-spaced (RFC878, RFC783),
        // 0.5+ otherwise.
        const lines = raw.split('\n');
        const isText = (l) => /\S/.test(l) && !/[<>]/.test(l);
        let nonBlank = 0;
        let pairs = 0;
        for (let i = 0; i < lines.length; i++) {
          if (!isText(lines[i])) continue;
          nonBlank++;
          if (i + 1 < lines.length && isText(lines[i + 1])) pairs++;
        }
        if (nonBlank > 200 && pairs / nonBlank < 0.25) {
          raw = raw.replace(/([^\n]*\S[^\n]*)\n[ \t]*\n(?=[ \t]*\S)/g, '$1\n');
        }
      }
      const findHeadingPositions = (re) => {
        const pos = [];
        let m;
        while ((m = re.exec(raw)) !== null) pos.push(m.index);
        return pos;
      };
      // Prefer true RFC heading markup (span.h2/h3 + section selflink) over text fallbacks.
      const normHeadingRe = /(?:<span[^>]*class=["'][^"']*\bh[23]\b[^"']*["'][^>]*>|<h[23][^>]*>)\s*<a[^>]*\bid=["']section-[^"']+["'][^>]*>[^<]*<\/a>\.?(?:\s|&nbsp;)*Normative\s+References(?:\s|&nbsp;)*<\/(?:span|h[23])>/ig;
      const infoHeadingRe = /(?:<span[^>]*class=["'][^"']*\bh[23]\b[^"']*["'][^>]*>|<h[23][^>]*>)\s*<a[^>]*\bid=["']section-[^"']+["'][^>]*>[^<]*<\/a>\.?(?:\s|&nbsp;)*Informative\s+References(?:\s|&nbsp;)*<\/(?:span|h[23])>/ig;
      const refsHeadingRe = /(?:<span[^>]*class=["'][^"']*\bh[23]\b[^"']*["'][^>]*>|<h[23][^>]*>)\s*<a[^>]*\bid=["']section-[^"']+["'][^>]*>[^<]*<\/a>(?:\s|&nbsp;|<a[^>]*>[^<]*<\/a>)*\.?(?:\s*(?:--|[-–—:])\s*)?(?:\s|&nbsp;)*References(?:\s+and\s+(?:Bibliography|Citations))?(?:\s|&nbsp;)*<\/(?:span|h[23])>/ig;
      // Appendix-style reference headings are common in older RFC HTML renderings.
      const refsHeadingAppendixRe = /(?:<span[^>]*class=["'][^"']*\bh[23]\b[^"']*["'][^>]*>|<h[23][^>]*>)\s*<a[^>]*\bid=["']appendix-[^"']+["'][^>]*>[^<]*<\/a>\.?(?:\s|&nbsp;)*(?:Appendix(?:es)?(?:\s+[A-Z0-9]+)?(?:\s*(?:--|[-–—:])\s*)?)?References(?:\s+and\s+(?:Bibliography|Citations))?(?:\s|&nbsp;)*<\/(?:span|h[23])>/ig;
      // Some RFCs place citations under appendix headings such as
      // "Appendix E: Recommended reading".
      const recommendedReadingAppendixRe = /(?:<span[^>]*class=["'][^"']*\bh[23]\b[^"']*["'][^>]*>|<h[23][^>]*>)\s*<a[^>]*\bid=["']appendix-[^"']+["'][^>]*>[^<]*<\/a>\.?(?:\s|&nbsp;)*(?:Appendix(?:es)?(?:\s+[A-Z0-9]+)?(?:\s*(?:--|[-–—:])\s*)?)?Recommended\s+reading(?:\s|&nbsp;)*<\/(?:span|h[23])>/ig;
      // Plain-text heading fallbacks (line-start only). These are strict to avoid
      // matching prose mentions of "references" elsewhere in the document body.
      const normHeadingLineRe = /(?:^|\n)\s*(?:\d+(?:\.\d+)?)?\.?\s*Normative\s+References\s*(?=\n|$)/ig;
      const infoHeadingLineRe = /(?:^|\n)\s*(?:\d+(?:\.\d+)?)?\.?\s*Informative\s+References\s*(?=\n|$)/ig;
      const refsHeadingLineRe = /(?:^|\n)\s*(?:\d+(?:\.\d+)?)?\.?\s*References(?:\s+and\s+(?:Bibliography|Citations))?\s*(?=\n|$)/ig;
      const refsHeadingAppendixLineRe = /(?:^|\n)\s*Appendix(?:es)?\s+[A-Z0-9]+(?:\s*(?:--|[-–—:])\s*)?\s*References(?:\s+and\s+(?:Bibliography|Citations))?\s*(?=\n|$)/ig;
      const recommendedReadingAppendixLineRe = /(?:^|\n)\s*Appendix(?:es)?\s+[A-Z0-9]+(?:\s*(?:--|[-–—:])\s*)?\s*Recommended\s+reading\s*(?=\n|$)/ig;
      // Older RFC pages can use a preformatted bibliography header instead of "References":
      // <hr class='noprint'/><!--NewPage--><pre class='newpage'>... Bibliography ... BIBLIOGRAPHY ...
      // Keep this strict to avoid treating incidental prose as a reference boundary.
      const bibliographyPreHeadingRe = /<hr[^>]*class=["'][^"']*\bnoprint\b[^"']*["'][^>]*>\s*<!--\s*NewPage\s*-->\s*<pre[^>]*class=["'][^"']*\bnewpage\b[^"']*["'][^>]*>[\s\S]{0,1400}?(?:^|\n)\s*Bibliography\s*(?:\n|$)[\s\S]{0,900}?(?:^|\n)\s*BIBLIOGRAPHY\s*(?:\n|$)/gim;

      let normPositions = findHeadingPositions(normHeadingRe);
      let infoPositions = findHeadingPositions(infoHeadingRe);
      const bibliographyPrePositions = findHeadingPositions(bibliographyPreHeadingRe);
      let refsPositions = findHeadingPositions(refsHeadingRe);
      refsPositions = refsPositions.concat(findHeadingPositions(refsHeadingAppendixRe));
      refsPositions = refsPositions.concat(findHeadingPositions(recommendedReadingAppendixRe));
      if (!normPositions.length) normPositions = findHeadingPositions(normHeadingLineRe);
      if (!infoPositions.length) infoPositions = findHeadingPositions(infoHeadingLineRe);
      // A glossary entry named "References" is not the section (RFC767's field list: "  References"
      // indented two, then "    The message identifiers of other messages."). A section heading
      // sits at column 0, is centered, numbered or in capitals; a term indented a little with a
      // more-indented paragraph under it is a definition.
      const isGlossaryTerm = (pos) => {
        let ts = pos;
        while (ts < raw.length && /\s/.test(raw[ts])) ts++;
        const ls = raw.lastIndexOf('\n', ts - 1) + 1;
        const le = raw.indexOf('\n', ts);
        const line = raw.slice(ts, le < 0 ? raw.length : le).trim();
        const indent = ts - ls;
        if (indent < 1 || indent > 8 || /^\d/.test(line) || line === line.toUpperCase()) return false;
        const next = /\n([ \t]*)\S/.exec(raw.slice(le < 0 ? raw.length : le));
        return !!next && next[1].length > indent;
      };
      if (!refsPositions.length) refsPositions = findHeadingPositions(refsHeadingLineRe).filter((p) => !isGlossaryTerm(p));
      refsPositions = refsPositions.concat(findHeadingPositions(refsHeadingAppendixLineRe));
      refsPositions = refsPositions.concat(findHeadingPositions(recommendedReadingAppendixLineRe));
      refsPositions = refsPositions.concat(bibliographyPrePositions);
      // When we have the strict old-RFC bibliography preformatted heading and
      // no explicit normative/informative split, prefer that boundary over any
      // earlier generic "References" hits (e.g., table-of-contents lines).
      if (bibliographyPrePositions.length && !normPositions.length && !infoPositions.length) {
        const firstBibPos = Math.min(...bibliographyPrePositions);
        refsPositions = refsPositions.filter((p) => p >= firstBibPos);
        if (!refsPositions.length) refsPositions = [firstBibPos];
      }
      refsPositions = Array.from(new Set(refsPositions)).sort((a, b) => a - b);
      // A numbered "References" subsection ahead of a top-level References section documents a
      // header of that name (RFC1849 §6.5, the Usenet References header), not the bibliography (§12).
      {
        const idAt = (p) => ((raw.slice(p, p + 300).match(/\bid=["'](?:section|appendix)-([^"']+)["']/) || [])[1] || '');
        const firstTop = refsPositions.find((p) => /^[A-Za-z0-9]+$/.test(idAt(p)));
        if (firstTop !== undefined) refsPositions = refsPositions.filter((p) => p >= firstTop || !/\./.test(idAt(p)));
      }
      // A "Normative References" section that discusses references (RFC3967 §1.1) has a twin
      // under the document's own "References" heading (§6.1): keep the twin only.
      if (refsPositions.length) {
        const mainRefs = Math.min(...refsPositions);
        const dropEarly = (arr) => (arr.some((p) => p > mainRefs) ? arr.filter((p) => p > mainRefs) : arr);
        normPositions = dropEarly(normPositions);
        infoPositions = dropEarly(infoPositions);
      }
      const hasNorm = normPositions.length > 0;
      const hasInfo = infoPositions.length > 0;
      const hasRefs = refsPositions.length > 0;
      const lastAtOrBefore = (arr, pos) => {
        let out = -1;
        for (const p of arr) {
          if (p <= pos && p > out) out = p;
        }
        return out;
      };
      const bounds = [];
      for (const p of normPositions) bounds.push({ pos: p, key: 'normative' });
      for (const p of infoPositions) bounds.push({ pos: p, key: 'bibliographic' });
      if (!bounds.length && refsPositions.length) {
        for (const p of refsPositions) bounds.push({ pos: p, key: 'bibliographic' });
      }
      bounds.sort((a, b) => a.pos - b.pos);
      const firstRefSectionPos = bounds.length ? bounds[0].pos : -1;
      const allSectionHeadingPositions = [];
      const sectionHeadings = [];
      {
        // rfc-editor.org htmlized RFCs use <span class="h2">; Datatracker's draft pages use <h2>.
        const sectionHeadingRe = /<(?:span|h[1-6])[^>]*>\s*<a[^>]*\bid=["'](section|appendix)-([^"'.]+)[^"']*["'][^>]*>/ig;
        let hm;
        while ((hm = sectionHeadingRe.exec(raw)) !== null) {
          allSectionHeadingPositions.push(hm.index);
          sectionHeadings.push({ pos: hm.index, top: `${hm[1].toLowerCase()}-${hm[2]}` });
        }
      }
      // A references block ends at the next bound, or at the first heading outside its own
      // top-level section (Appendix A after "12. References"), never at end of document:
      // otherwise appendices (RFC8446's state machines, RFC7296's message flows),
      // acknowledgments and author addresses were parsed as citations.
      // Unnumbered sections ("Acknowledgments", "Authors' Addresses") are plain text at
      // column 0 in htmlized RFCs, where entries and body text are indented; the first
      // such line after the References heading ends the block too.
      const unindentedHeadingAfter = (start, end) => {
        // start can sit on the blank lines before a plain-text heading ("\n\nNormative
        // References"): skip them, or the heading itself reads as the next one and the block
        // is empty.
        // The RFC archive's transcriber note ("[ This RFC was put into machine readable form for
        // entry ]", then "Notes by …" on the formatting) follows the list in many old RFCs (RFC635).
        {
          const tn = /\n[ \t]*\[\s*This RFC was put into machine readable form/i.exec(raw.slice(start, end));
          if (tn) end = start + tn.index + 1;
        }
        let headingStart = start;
        while (headingStart < raw.length && /\s/.test(raw[headingStart])) headingStart++;
        const headingLineEnd = raw.indexOf('\n', headingStart);
        if (headingLineEnd < 0 || headingLineEnd >= end) return end;
        // Some RFCs indent every line, headings included (RFC905's "     2  REFERENCES",
        // RFC878): no heading sits at column 0. A numbered References heading ends at the
        // next numbered heading at its own indent with a higher number ("     3  DEFINITIONS").
        {
          const lineStart = raw.lastIndexOf('\n', headingStart) + 1;
          const hm = /^([ \t]*)(\d+)(?:\.\d+)*\.?[ \t]+\S/.exec(raw.slice(lineStart, headingLineEnd).replace(/<[^>]+>/g, ''));
          if (hm) {
            const indent = hm[1].replace(/\t/g, '        ').length;
            const num = Number(hm[2]);
            const nre = /\n([ \t]*)(\d+)(?:\.\d+)*\.?[ \t]{1,4}([A-Z][A-Za-z0-9 ,'()&\/-]{2,80})[ \t]*(?=\n)/g;
            nre.lastIndex = headingLineEnd;
            let nm;
            while ((nm = nre.exec(raw)) !== null) {
              if (nm.index >= end) break;
              if (nm[1].replace(/\t/g, '        ').length === indent && Number(nm[2]) > num) {
                end = nm.index + 1;
                break;
              }
            }
          }
        }
        // Judge the line without its tags: "Appendix: Changes from <a …>RFC 4634</a>" (RFC6234).
        // A heading follows a blank line and has no period; some old RFCs (RFC2060) print
        // reference entries unindented, so a wrapped line like "Work in Progress." must
        // not end the block.
        const re = /\n[ \t]*\n([A-Z][^\n]{2,240})(?=\n)/g;
        re.lastIndex = Math.max(0, headingLineEnd - 1);
        let m;
        while ((m = re.exec(raw)) !== null) {
          const lineStart = raw.indexOf(m[1], m.index);
          if (lineStart >= end) break;
          const text = m[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/[ \t]+$/, '');
          if (/^[A-Z][A-Za-z0-9'’ ,()&:-]{2,90}$/.test(text)) return lineStart;
          // A lettered annex or appendix heading: "Annex B.  Changes since RFC 5430" (RFC6460).
          if (/^(?:Annex|Appendix)\s+[A-Z0-9]{1,3}\.?\s{1,3}[A-Z][^\n]{2,100}$/.test(text) && !/\b(?:19|20)\d{2}\b/.test(text)) return lineStart;
          re.lastIndex = lineStart;
        }
        return end;
      };
      // Datatracker draft pages end the document text at "</pre></div>"; what follows is site
      // chrome (logo, buttons, the version list) and must not be read as references.
      // rfc-editor.org RFC pages have no such marker.
      const docTextEnd = (() => {
        const re = /<\/pre>\s*<\/div>/ig;
        re.lastIndex = Math.max(0, firstRefSectionPos);
        const m = re.exec(raw);
        return m ? m.index : raw.length;
      })();
      const boundEndAt = (i) => {
        const start = bounds[i].pos;
        const nextBound = i + 1 < bounds.length ? bounds[i + 1].pos : docTextEnd;
        const own = sectionHeadings.find((h) => h.pos === start);
        // An unnumbered "References" heading has no section anchor (RFC2629, RFC2898): still
        // stop at the next unindented heading ("Author's Address", "Contact Information").
        // An unanchored References heading (plain text, RFC1583) still ends at the next real
        // section or appendix heading: RFC1583's appendices A-G followed it and their bracketed
        // lines ("[IP address, mask]") were read as citations. Old RFCs whose htmlized entries
        // became section links ("1.    L. G. Roberts and B. D. Wessler, \"Computer Network",
        // RFC756) don't count: such an anchor reuses a section number already taken, or reads as
        // a citation (quotes, "Surname, X." or "J. Postel," authors).
        if (!own) {
          const realHeading = sectionHeadings.find((h, idx) => {
            if (h.pos <= start || h.pos >= nextBound) return false;
            if (sectionHeadings.slice(0, idx).some((e) => e.top === h.top)) return false;
            const close = raw.indexOf('</', raw.indexOf('</a>', h.pos) + 4);
            const text = raw.slice(h.pos, close < 0 ? h.pos + 300 : close).replace(/<[^>]+>/g, '').replace(/&[a-z]+;/gi, ' ');
            return !/["“”]/.test(text) && !/\b[A-Z][A-Za-z'-]+,\s+[A-Z]\./.test(text)
              && !/^[^A-Za-z]*(?:[A-Z]\.\s*){1,3}[A-Z][A-Za-z'-]+,/.test(text.replace(/^\s*\d+\.?/, '')) && text.length < 120;
          });
          return unindentedHeadingAfter(start, realHeading ? realHeading.pos : nextBound);
        }
        const out = sectionHeadings.find((h) => h.pos > start && h.top !== own.top);
        const end = out ? Math.min(out.pos, nextBound) : nextBound;
        return unindentedHeadingAfter(start, end);
      };
      const classifyPosByBounds = (pos) => {
        for (let i = 0; i < bounds.length; i++) {
          const start = bounds[i].pos;
          const end = boundEndAt(i);
          if (pos >= start && pos < end) return bounds[i].key;
        }
        return null;
      };
      const boundEndForPos = (pos) => {
        for (let i = 0; i < bounds.length; i++) {
          const start = bounds[i].pos;
          const end = boundEndAt(i);
          if (pos >= start && pos < end) return end;
        }
        return raw.length;
      };
      const nextSectionHeadingPos = (pos) => {
        for (const p of allSectionHeadingPositions) {
          if (p > pos) return p;
        }
        return raw.length;
      };
      const nextPageBreakPos = (pos) => {
        const rel = raw.slice(pos);
        const markers = [
          /<!--\s*NewPage\s*-->/i,
          /<hr[^>]*class=["'][^"']*\bnoprint\b[^"']*["'][^>]*>/i,
          /<span[^>]*class=["'][^"']*\bgrey\b[^"']*["'][^>]*>/i
        ];
        let best = -1;
        for (const re of markers) {
          const m = re.exec(rel);
          if (!m) continue;
          const idx = pos + m.index;
          if (best < 0 || idx < best) best = idx;
        }
        return best >= 0 ? best : raw.length;
      };
      // A page break inside a reference entry (footer "[Page 117]", the NewPage divider and
      // the next page's running header) is layout, not the end of the entry: RFC1700's
      // [RFC1468] continues "Keio University, Panda Programming, June 1993." on the next page.
      // Two layouts: rfc-editor.org ("…</span></pre><hr class='noprint'/><!--NewPage--><pre
      // class='newpage'>…") and Datatracker drafts ("…</span></pre><pre class="newpage"><hr
      // class="noprint" id="page-8">…").
      const pageBreakBlockRe = /\n*[ \t]*<span[^>]*class=["'][^"']*\bgrey\b[^"']*["'][^>]*>[^<]*\[Page\s+\d+\][^<]*<\/span>\s*<\/pre>\s*(?:<hr[^>]*>\s*)?(?:<!--\s*NewPage\s*-->\s*)?<pre[^>]*>\s*(?:<hr[^>]*>\s*)?(?:<span[^>]*\bid=["']page-\d+["'][^>]*>\s*<\/span>)?\s*(?:<span[^>]*class=["'][^"']*\bgrey\b[^"']*["'][^>]*>\s*(?:[A-Z][a-z]+\s+)?\d{4}\s*<\/span>[ \t]*\n[^\n<]{1,80}(?=\n|$)|<span[^>]*class=["'][^"']*\bgrey\b[^"']*["'][^>]*>[\s\S]*?<\/span>)[ \t]*\n*/g;
      const stripPageBreaks = (s) => String(s || '').replace(pageBreakBlockRe, '\n');
      const consumedEntryTexts = [];
      const normalizeForContainment = (t) => String(t || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
      const nextLineRefMarkerPos = (pos) => {
        // Find next bracketed ref marker at line start (plain or anchor), e.g.:
        // [Dyer 87] ...  or  [<a id="ref-IEN-116">IEN-116</a>] ...
        const rel = raw.slice(pos + 1);
        const m = /(?:^|\n)\s*\[(?:\s*<a[^>]*id=["']ref-[^"']+["'][^>]*>\s*)?[^\]\n<]{1,96}(?:\s*<\/a>)?\s*\]/i.exec(rel);
        if (!m) return raw.length;
        return pos + 1 + m.index;
      };

      const re = /<a[^>]+id=["']ref-([^"']+)["'][^>]*>/ig;
      const anchors = [];
      let m;
      while ((m = re.exec(raw)) !== null) {
        anchors.push({
          marker: normalizeMarker(String(m[1] || '').trim()),
          index: m.index,
          end: re.lastIndex
        });
      }
      parserDiag.anchoredMarkers += anchors.length;
      const anchoredResolvedRanges = [];
      // A ditto ("---,") stands for the previous entry's author: RFC2828's "[A9017] ---,
      // "Financial Institution Key Management (Wholesale)", X9.17" follows "[A3092] American
      // National Standards Institute, …". Substitute it so the entry resolves like its neighbour.
      let lastEntryAuthor = '';
      for (let i = 0; i < anchors.length; i++) {
        const marker = anchors[i].marker;
        if (!marker) continue;

        const pos = anchors[i].index;
        if (firstRefSectionPos >= 0 && pos < firstRefSectionPos) continue;
        let key = classifyPosByBounds(pos);
        if (!key) continue;
        // Rules:
        // 1) If Normative/Informative headings exist, use nearest preceding one for each anchor.
        // 2) If neither exists and only References exists, refs go to bibliographic.
        if (!key && (hasNorm || hasInfo)) {
          const nPos = lastAtOrBefore(normPositions, pos);
          const iPos = lastAtOrBefore(infoPositions, pos);
          if (nPos >= 0 || iPos >= 0) {
            key = nPos > iPos ? 'normative' : 'bibliographic';
          }
        } else if (!key && hasRefs) {
          const rPos = lastAtOrBefore(refsPositions, pos);
          if (rPos >= 0) key = 'bibliographic';
        }

        // If we cannot confidently place the anchor in a refs block, skip it.
        if (!key) continue;
        const nextStart = (i + 1 < anchors.length) ? anchors[i + 1].index : raw.length;
        // Start scanning for the next marker after this anchor, so we don't
        // immediately match the current marker line and drop its citation text.
        const nextBracketMarker = nextLineRefMarkerPos(anchors[i].end);
        const sectionEnd = boundEndForPos(pos);
        const headingEnd = nextSectionHeadingPos(pos);
        const chunkEnd = Math.min(nextStart, nextBracketMarker, sectionEnd, headingEnd);
        const chunk = stripPageBreaks(raw.slice(anchors[i].index, chunkEnd));
        // Treat each anchored marker as a single reference block. If multiple
        // prose references follow without markers, only parse the first paragraph
        // here; remaining blocks are handled by prose fallback below.
        const anchorChunk = chunk.split(/\n\s*\n+/)[0] || chunk;
        const hrefs = sanitizeRfcHtmlHrefs([...anchorChunk.matchAll(/href=["']([^"']+)["']/ig)]
          .map(hm => String(hm[1] || '').trim())
        );
        let chunkText = anchorChunk
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        {
          const lead = chunkText.match(/^(\S{1,40}\s*\]\s*)([\s\S]*)$/);
          if (lead) {
            const body = lead[2];
            if (/^-{2,3},\s*/.test(body)) {
              if (lastEntryAuthor) chunkText = `${lead[1]}${lastEntryAuthor}, ${body.replace(/^-{2,3},\s*/, '')}`;
            } else {
              const au = body.match(/^([^,"“]{2,80}),/);
              lastEntryAuthor = au ? au[1].trim() : '';
            }
          }
        }
        const cleanedChunkText = trimRfcRefTail(chunkText);
        consumedEntryTexts.push(normalizeForContainment(cleanedChunkText || chunkText));
        const markerText = marker.replace(/[_-]+/g, ' ').trim();
        const markerIsOrdinal = isOrdinalMarker(marker);
        const markerIsRfc = isRfcMarker(marker);
        // RFC2828 labels RFCs "R1591"; its R1591 entry names neither the RFC number nor the right authors.
        const rLabel = /^R(\d{3,5})$/.exec(marker);
        const refId = markerIsRfc
          ? rfcMarkerId(marker)
          : rLabel ? `RFC${parseInt(rLabel[1], 10)}`
          : resolveXmlRefId(
            [
              cleanedChunkText || chunkText,
              ...(markerIsOrdinal ? [] : [marker, markerText]),
              ...(markerIsRfc ? [`RFC ${marker.replace(/^RFC/i, '')}`] : []),
            ],
            hrefs
          );
        if (refId) {
          addRef(key, refId);
          if (markerIsRfc) {
            anchoredResolvedRanges.push({ start: anchors[i].index, end: chunkEnd });
          }
          recordSighting({
            docId: currentDocId,
            type: key,
            refId,
            cite: marker,
            href: hrefs[0] || '',
            mapSource: 'ietf-rfc-html-fallback',
            mapDetail: 'ref-anchor',
            rawRef: cleanedChunkText || chunkText || marker,
            title: null
          });
        } else {
          out.badRefs.push({
            docId: currentDocId,
            type: key,
            refText: cleanedChunkText || chunkText || marker,
            href: hrefs[0] || ''
          });
        }
      }

      // Plain unanchored bracket-marker fallback within reference bounds only.
      // Examples: [Dyer 87], [Quarterman 86]
      // Intentionally excludes markers that start with '<' to avoid grammar
      // constructs like [<TTL>] and other non-citation syntax.
      const plainMarkerRe = /(^|\n)(\s*)\[(?!\s*<)([^\]\n<>{]{1,96})\]\s*/ig;
      const plainSeen = new Set();
      for (let b = 0; b < bounds.length; b++) {
        const start = bounds[b].pos;
        const end = boundEndAt(b);
        if (end <= start) continue;

        const sectionSlice = raw.slice(start, end);
        let pm;
        while ((pm = plainMarkerRe.exec(sectionSlice)) !== null) {
          const prefixLen = (pm[1] ? pm[1].length : 0) + (pm[2] ? pm[2].length : 0);
          const absPos = start + pm.index + prefixLen;
          let markerText = String(pm[3] || '').replace(/\s+/g, ' ').trim();
          if (!markerText) continue;
          // Skip numeric-only markers; these are often list ordinals and too ambiguous.
          if (/^\d+(?:\.\d+)?$/.test(markerText)) continue;
          // Page footers ("[Page 85]") look like markers in old text RFCs.
          if (/^Page\s+\d+$/i.test(markerText)) continue;
          // A bracket that opens a wrapped line of the entry above is not a new entry:
          // RFC675's "…July l974\n      [RFC#635, INWG Note # ***]." The line before is text,
          // indented no less, and is not itself a bracketed entry.
          {
            const lineStart = raw.lastIndexOf('\n', absPos - 1) + 1;
            const indent = absPos - lineStart;
            const prevEnd = lineStart - 1;
            const prevLine = prevEnd > 0 ? raw.slice(raw.lastIndexOf('\n', prevEnd - 1) + 1, prevEnd).replace(/<[^>]+>/g, '') : '';
            const indentOf = (l) => (/^[ \t]*/.exec(l)[0] || '').length;
            if (/\S/.test(prevLine) && !/^\s*\[/.test(prevLine) && indentOf(prevLine) <= indent) continue;
          }

          const key = classifyPosByBounds(absPos);
          if (!key) continue;

          const dedupeKey = `${key}@@${absPos}@@${markerText.toLowerCase()}`;
          if (plainSeen.has(dedupeKey)) continue;
          plainSeen.add(dedupeKey);
          parserDiag.plainMarkers += 1;

          const nextMarkerStart = nextLineRefMarkerPos(absPos);
          const sectionEnd = boundEndForPos(absPos);
          const headingEnd = nextSectionHeadingPos(absPos);
          const chunkEnd = Math.min(nextMarkerStart, sectionEnd, headingEnd);
          if (chunkEnd <= absPos) continue;

          const chunk = stripPageBreaks(raw.slice(absPos, chunkEnd));
          const hrefs = sanitizeRfcHtmlHrefs([...chunk.matchAll(/href=["']([^"']+)["']/ig)]
            .map(hm => String(hm[1] || '').trim())
          );
          const chunkText = chunk
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          const cleanedChunkText = trimRfcRefTail(chunkText);
          consumedEntryTexts.push(normalizeForContainment(cleanedChunkText || chunkText));

          const refId = resolveXmlRefId([cleanedChunkText || chunkText, markerText], hrefs);
          if (refId) {
            addRef(key, refId);
            recordSighting({
              docId: currentDocId,
              type: key,
              refId,
              cite: markerText,
              href: hrefs[0] || '',
              mapSource: 'ietf-rfc-html-fallback',
              mapDetail: 'ref-bracket',
              rawRef: cleanedChunkText || chunkText || markerText,
              title: null
            });
          } else {
            out.badRefs.push({
              docId: currentDocId,
              type: key,
              refText: cleanedChunkText || chunkText || markerText,
              href: hrefs[0] || ''
            });
          }
        }
        plainMarkerRe.lastIndex = 0;
      }

      // Numbered list fallback for older RFC HTML pages where reference entries
      // are plain numbered lines (e.g., "1. ...") without ref-* anchors.
      for (let b = 0; b < bounds.length; b++) {
        const start = bounds[b].pos;
        const end = boundEndAt(b);
        if (end <= start) continue;
        const key = bounds[b].key;
        const sectionSlice = raw.slice(start, end);
        // "3.CESU74" (RFC675) has no space after the number. An entry also ends at a line
        // holding only a citation label ("BELS74", whose number RFC675 left out).
        const numberedRe = /(?:^|\n)\s{0,8}(\d{1,3})\.(?:\s{1,6}|(?=[A-Z]))([\s\S]*?)(?=(?:\n\s{0,8}\d{1,3}\.(?:\s{1,6}|(?=[A-Z])))|(?:\n[ \t]*\n[ \t]{0,8}[A-Z]{2,}\d{2}[A-Z]?[ \t]*\n)|$)/g;
        let nm;
        while ((nm = numberedRe.exec(sectionSlice)) !== null) {
          const markerNo = String(nm[1] || '').trim();
          let chunk = String(nm[0] || '').trim();
          if (!chunk) continue;
          // An annotated list puts a note under each entry after a blank line (RFC740: "This
          // document together with References 3 and 8 define …"). Keep the citation only. A
          // short first paragraph is just a label ("1. CEKA74", RFC675) and keeps what follows.
          {
            // Page breaks first: an entry wrapped onto the next page has blank lines before the
            // footer, and the next page's running header links the RFC itself, which made RFC1032's
            // entry 10 resolve to RFC1032 (a self-reference, dropped).
            chunk = stripPageBreaks(chunk).trim();
            const parts = chunk.split(/\n[ \t]*\n/);
            if (parts.length > 1 && parts[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length >= 40) chunk = parts[0];
          }
          parserDiag.numberedItems += 1;
          const hrefs = sanitizeRfcHtmlHrefs([...chunk.matchAll(/href=["']([^"']+)["']/ig)]
            .map((hm) => String(hm[1] || '').trim())
          );
          const chunkText = chunk
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          const cleanedChunkText = trimRfcRefTail(chunkText);
          if (!cleanedChunkText) continue;
          consumedEntryTexts.push(normalizeForContainment(cleanedChunkText));

          const refId = resolveXmlRefId([cleanedChunkText], hrefs);
          if (refId) {
            addRef(key, refId);
            recordSighting({
              docId: currentDocId,
              type: key,
              refId,
              cite: markerNo ? `[${markerNo}]` : cleanedChunkText,
              href: hrefs[0] || '',
              mapSource: 'ietf-rfc-html-fallback',
              mapDetail: 'ref-numbered',
              rawRef: cleanedChunkText,
              title: null
            });
          } else {
            // Only emit as badRef when numbered text looks citation-like;
            // this avoids appendix/procedure step leakage (e.g., examples).
            const looksCitationLike = /\b(19|20)\d{2}\b/.test(cleanedChunkText)
              || /\bRFC\s*[0-9]{1,5}\b/i.test(cleanedChunkText)
              || /\b(?:ISO|IEC|IEEE|STD|IETF|draft-ietf)\b/i.test(cleanedChunkText)
              || /["“][^"”]{8,}["”]/.test(cleanedChunkText)
              || /\b[A-Z][A-Za-z'`.-]+,\s*[A-Z]\./.test(cleanedChunkText);
            if (looksCitationLike) {
              out.badRefs.push({
                docId: currentDocId,
                type: key,
                refText: cleanedChunkText,
                href: hrefs[0] || ''
              });
            }
          }
        }
      }

      // Prose-block fallback for older RFC pages where references are plain
      // paragraph-like entries separated by blank lines (no markers/numbering).
      for (let b = 0; b < bounds.length; b++) {
        const start = bounds[b].pos;
        const end = boundEndAt(b);
        if (end <= start) continue;
        const key = bounds[b].key;
        const sectionSlice = raw.slice(start, end);
        const sectionHeadText = sectionSlice
          .slice(0, 600)
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/ig, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const recommendedReadingBound = /\bRecommended\s+reading\b/i.test(sectionHeadText);
        // Split prose references by blank lines and by likely author-start lines.
        // Older RFC HTML sometimes omits blank lines between adjacent references.
        const blocks = sectionSlice
          .split(/\n\s*\n+/)
          .flatMap((chunk) => String(chunk || '').split(/(?=\n\s*[A-Z][A-Za-z'`.-]+,\s*[A-Z]\.)/));
        const proseSeen = new Set();
        for (const blockRaw of blocks) {
          const block = String(blockRaw || '');
          if (!block.trim()) continue;
          parserDiag.proseBlocksTotal += 1;
          const blockTextForStop = block
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/ig, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          // Stop parsing this reference bound once we hit obvious post-reference headings.
          const appendixHeading =
            /^APPENDIX(?:ES)?\b/i.test(blockTextForStop)
            // Older RFC HTML often embeds appendix headings with selflink markup
            // and page header text before "Appendix ...", so anchor-id detection
            // is a reliable boundary signal.
            || /\bid=["']appendix-[^"']+["']/i.test(block)
            // Catch inline appendix headings even when not at column 0.
            || /\bAppendix(?:es)?\s+[A-Z0-9]+\b\s*(?:\.|:|--|-)/i.test(blockTextForStop);
          if (/^(?:\d+(?:\.\d+)?)?\s*\.?\s*AUTHOR'?S?\s+ADDRESS(?:ES)?\b/i.test(blockTextForStop)
            || /^(?:\d+(?:\.\d+)?)?\s*\.?\s*CHAIR,\s*EDITOR,\s*AND\s+AUTHORS?'?\s+ADDRESSES?\b/i.test(blockTextForStop)
            || /^(?:\d+(?:\.\d+)?)?\s*\.?\s*ACKNOWLEDGEMENTS?\b/i.test(blockTextForStop)
            || (appendixHeading && !recommendedReadingBound)
            || /^(?:[A-Z]\s*\.\s*)?Changes?\s+(?:since|from)\s+RFC\s*\d{3,5}\b/i.test(blockTextForStop)) {
            break;
          }
          // Skip entries already handled by marker-based and numbered fallbacks.
          if (/\[\s*(?:<a[^>]*id=["']ref-[^"']+["'][^>]*>)?/i.test(block)) {
            parserDiag.proseBlocksSkippedForAnchor += 1;
            continue;
          }
          if (/(?:^|\n)\s{0,8}\d{1,3}\.(?:\s{1,6}|(?=[A-Z]))/.test(block)) continue;

          const hrefs = sanitizeRfcHtmlHrefs([...block.matchAll(/href=["']([^"']+)["']/ig)]
            .map((hm) => String(hm[1] || '').trim())
          );
          const chunkText = block
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/ig, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          const cleanedChunkText = trimRfcRefTail(chunkText);
          // A paragraph that is part of an entry a marker pass already read (its tail after a
          // page break, RFC1700 "Keio University, Panda Programming, June 1993.") is not a new citation.
          {
            const norm = normalizeForContainment(cleanedChunkText);
            if (norm.length >= 20 && consumedEntryTexts.some((t) => t.length > norm.length && t.includes(norm))) continue;
          }
          if (!cleanedChunkText || cleanedChunkText.length < 28) continue;
          if (/^references?(?:\s+and\s+(?:bibliography|citations))?$/i.test(cleanedChunkText)) continue;

          const seenKey = cleanedChunkText.toLowerCase();
          if (proseSeen.has(seenKey)) continue;
          proseSeen.add(seenKey);

          const refId = resolveXmlRefId([cleanedChunkText], hrefs);
          if (refId) {
            addRef(key, refId);
            recordSighting({
              docId: currentDocId,
              type: key,
              refId,
              cite: cleanedChunkText,
              href: hrefs[0] || '',
              mapSource: 'ietf-rfc-html-fallback',
              mapDetail: 'ref-prose',
              rawRef: cleanedChunkText,
              title: null
            });
          } else {
            // Only emit as badRef when it looks citation-like to limit noise.
            const looksCitationLike = /\b(19|20)\d{2}\b/.test(cleanedChunkText)
              || /\bRFC\s*[0-9]{1,5}\b/i.test(cleanedChunkText)
              || /\b(?:ISO|IEC|IEEE|STD)\b/i.test(cleanedChunkText)
              // An ISO draft by its stage and number: "DP 8072 Information processing systems …" (RFC905)
              || /^(?:DP|DIS)\s+\d{3,5}\b/.test(cleanedChunkText)
              // ARPANET Network Information Center documents: "NIC document 8246, …" (RFC333)
              || /\bNIC\s*(?:document\s*)?#?\s*\d{3,5}\b/i.test(cleanedChunkText)
              || /["“][^"”]{8,}["”]/.test(cleanedChunkText);
            if (looksCitationLike) {
              out.badRefs.push({
                docId: currentDocId,
                type: key,
                refText: cleanedChunkText,
                href: hrefs[0] || ''
              });
            }
          }
        }
      }

      // Secondary fallback: parse RFC numbers directly from reference-section text ranges.
      // This catches cases where ref-* anchor ids are missing/altered across page breaks.
      const addRfcFromSlice = (slice, key, sliceStart = 0) => {
        if (!slice || !key) return;
        const matchSlice = String(slice || '')
          .replace(/<span[^>]*class=["'][^"']*\bgrey\b[^"']*["'][^>]*>[\s\S]*?<\/span>/ig, (m) => ' '.repeat(m.length))
          .replace(/<!--\s*NewPage\s*-->/ig, (m) => ' '.repeat(m.length))
          .replace(/<hr[^>]*class=["'][^"']*\bnoprint\b[^"']*["'][^>]*>/ig, (m) => ' '.repeat(m.length));
        // Stop RFC-token harvesting once we leave the references body.
        const postRefStopRe = /<span[^>]*class=["'][^"']*\bh2\b[^"']*["'][^>]*>\s*<a[^>]*\bid=["'](?:section|appendix)-[^"']+["'][^>]*>[^<]*<\/a>\.?(?:\s|&nbsp;)*(?:Security\s+Considerations|Acknowledgements?|Author'?s?\s+Address(?:es)?|Chair,\s*Editor,\s*and\s+Authors?'?\s+Addresses?)\b[\s\S]*$/i;
        const appendixChangesRe = /\bAppendix\b[\s\S]{0,120}\bchanges\s+since\s+RFC\s*\d{3,5}\b[\s\S]*$/i;
        const appendixChangesFromRe = /\bAppendix\b[\s\S]{0,120}\bchanges\s+from\s+RFC\s*\d{3,5}\b[\s\S]*$/i;
        const appendixDeltaHeadingRe = /<span[^>]*class=["'][^"']*\bh[23]\b[^"']*["'][^>]*>\s*<a[^>]*\bid=["']appendix-[^"']+["'][^>]*>[^<]*<\/a>\.?(?:\s|&nbsp;)*(?:Changes?\s+(?:since|from)\s+(?:<a[^>]*>\s*)?RFC\s*\d{3,5}(?:\s*<\/a>)?)\b[\s\S]*$/i;
        const genericChangesDeltaRe = /\bChanges?\s+(?:since|from)\s+RFC\s*\d{3,5}\b[\s\S]*$/i;
        const trimmedSlice = matchSlice
          .replace(postRefStopRe, (m) => ' '.repeat(m.length))
          .replace(appendixChangesRe, (m) => ' '.repeat(m.length))
          .replace(appendixChangesFromRe, (m) => ' '.repeat(m.length))
          .replace(appendixDeltaHeadingRe, (m) => ' '.repeat(m.length))
          .replace(genericChangesDeltaRe, (m) => ' '.repeat(m.length));
        const isInsideAnchoredResolvedRange = (relIdx) => {
          const absIdx = sliceStart + relIdx;
          return anchoredResolvedRanges.some((r) => absIdx >= r.start && absIdx < r.end);
        };
        const pushId = (id) => {
          if (!id) return;
          if (String(id) === String(currentDocId)) return;
          addRef(key, id);
          recordSighting({
            docId: currentDocId,
            type: key,
            refId: id,
            cite: id,
            href: '',
            mapSource: 'ietf-rfc-html-fallback',
            mapDetail: 'rfc-text',
            rawRef: id,
            title: null
          });
        };
        const set = new Set();
        let rm;
        const bracketRe = /\[\s*(?:<a[^>]*>)?\s*RFC\s*([0-9]{3,5})\s*(?:<\/a>)?\s*\]/ig;
        while ((rm = bracketRe.exec(trimmedSlice)) !== null) {
          if (isInsideAnchoredResolvedRange(rm.index)) continue;
          set.add(rfcMarkerId(`RFC${rm[1]}`));
        }
        const hrefRe = /href=["'][^"']*\/rfc([0-9]{3,5})(?:[.#?/"'][^"']*)?["']/ig;
        while ((rm = hrefRe.exec(trimmedSlice)) !== null) {
          if (isInsideAnchoredResolvedRange(rm.index)) continue;
          set.add(rfcMarkerId(`RFC${rm[1]}`));
        }
        const bareRe = /\bRFC\s*([0-9]{3,5})\b/ig;
        while ((rm = bareRe.exec(trimmedSlice)) !== null) {
          if (isInsideAnchoredResolvedRange(rm.index)) continue;
          set.add(rfcMarkerId(`RFC${rm[1]}`));
        }
        // A BCP cited by itself, its link leading the line: "BCP 9     "The Internet Standards
        // Process"" (RFC3160 §9.5) → BCP9. Not one inside an RFC entry ("…, BCP 14, RFC 2119").
        const bcpRe = /(^|\n)[ \t]*<a[^>]*href=["'][^"']*\/bcp\/?bcp0*([0-9]{1,3})(?:\.(?:html|txt))?["'][^>]*>\s*BCP\s*\d+\s*<\/a>([^\n]*)/ig;
        while ((rm = bcpRe.exec(trimmedSlice)) !== null) {
          if (isInsideAnchoredResolvedRange(rm.index)) continue;
          // The whole entry: its first line plus the lines indented deeper under it ("BCP 14:  Bradner,
          // …,\n             BCP 14, RFC 2119", RFC2782). A line at the same indent starts the next one.
          const lines = trimmedSlice.slice(rm.index + rm[1].length).split('\n');
          const indentOf = (l) => (l.match(/^[ \t]*/) || [''])[0].length;
          const first = indentOf(lines[0]);
          let entry = lines[0];
          for (let li = 1; li < lines.length && lines[li].trim() && indentOf(lines[li]) > first; li++) entry += `\n${lines[li]}`;
          if (/\bRFC\s*\d/i.test(entry.replace(/<[^>]+>/g, ''))) continue;
          set.add(`BCP${parseInt(rm[2], 10)}`);
        }
        for (const id of set) pushId(id);
      };

      for (let i = 0; i < bounds.length; i++) {
        const start = bounds[i].pos;
        const end = i + 1 < bounds.length ? bounds[i + 1].pos : raw.length;
        if (end <= start) continue;
        const slice = raw.slice(start, end);
        addRfcFromSlice(slice, bounds[i].key, start);
      }
    }

    const mixedRefLayoutRisk =
      parserDiag.anchoredMarkers > 0
      && parserDiag.proseBlocksTotal > 0
      && parserDiag.proseBlocksSkippedForAnchor > 0;
    if (mixedRefLayoutRisk) {
      out.flags.push({
        scope: 'references.bibliographic',
        code: 'MIXED_REF_LAYOUT_RISK',
        detail: `anchored=${parserDiag.anchoredMarkers} proseBlocks=${parserDiag.proseBlocksTotal} skippedAnchorBlocks=${parserDiag.proseBlocksSkippedForAnchor}`
      });
    }

    if (Array.isArray(out.references.normative)) {
      out.references.normative = [...new Set(out.references.normative)];
      if (!out.references.normative.length) delete out.references.normative;
    }
    if (Array.isArray(out.references.bibliographic)) {
      out.references.bibliographic = [...new Set(out.references.bibliographic)];
      if (!out.references.bibliographic.length) delete out.references.bibliographic;
    }
    if (Array.isArray(out.references.normative) && Array.isArray(out.references.bibliographic)) {
      const normSet = new Set(out.references.normative);
      out.references.bibliographic = out.references.bibliographic.filter(id => !normSet.has(id));
      if (!out.references.bibliographic.length) delete out.references.bibliographic;
    }
    // Suppress low-signal fallback artifacts (ordinal markers only, no href),
    // which otherwise surface as empty cite lines in extractor PR logs.
    out.badRefs = out.badRefs.filter((r) => {
      const href = String(r?.href || '').trim();
      const text = String(r?.refText || '').trim();
      if (href) return true;
      if (!text) return false;
      if (/^\[?\s*\d+(?:\.\d+)?\s*\]?$/.test(text)) return false;
      const normalized = text
        .toLowerCase()
        .replace(/^\[\s*\*\s*\]\s*/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (normalized === 'non-ascii character') return false;
      // Cross-reference-only placeholders (e.g., "MIME See [Base64]") are not
      // standalone citations and should not be emitted as unresolved bad refs.
      if (/^[a-z0-9._-]+\s*\]?\s+see\s+\[\s*[a-z0-9._-]+\s*\]?$/i.test(normalized)) return false;
      return true;
    });
    // Old RFC list numbering and labels left on an unresolved entry's text: "1 . L. G.
    // Roberts" (the htmlizer made RFC756's "1." a section link), "3.CESU74 V. Cerf" and
    // "CEKA74 V. Cerf" (RFC675's labels), "(1974)._" (a stray underline).
    for (const b of out.badRefs) {
      if (typeof b.refText !== 'string') continue;
      b.refText = b.refText
        .replace(/^References?\s+(?=\d)/i, '')                  // heading glued on (RFC635)
        .replace(/^[A-Z][A-Z0-9-]{1,15}:\d{1,3}\.?\s+(?=\S)/, '')    // "FORWARD:3." on its own line (RFC1812)
        .replace(/^[:\-\u2013]\s+(?=\S)/, '')                      // ": D. W. Davies" (RFC2025), "- Network Security" (RFC2065, RFC1750)
        // An unbracketed label before the citation: "COMER Comer, D., …", "ZEN Kehoe, B., …",
        // "BIG-LAN "BIG-LAN Frequently …"" (RFC1392), "SAX SAX: The Simple API for XML" (RFC2376).
        .replace(/^([A-Z][A-Z0-9-]{1,15})\s+(?=[A-Z][A-Za-z'-]+,\s+[A-Z]\.)/, '')
        .replace(/^([A-Z][A-Z0-9-]{1,15})\s+(?=["“]?\1\b)/i, (m0, l) => (l === l.toUpperCase() ? '' : m0))
        .replace(/^\d{1,3}\s*\.\s*(?=[A-Z"“'])/, '')
        .replace(/^\d{1,3}\)\s+/, '')                            // "4) a system of …" (RFC333)
        .replace(/^[A-Z]{2,}\d{2}[A-Z]?\s+(?=[A-Z]\.)/, '')
        .replace(/(\.)_+$/, '$1');
    }
    suppressResolvableBadRefs();
    return out;
  }

  if (mode === 'ietf-xml') {
    const xmlRaw = String(opts.xmlRaw || '');
    const entityMap = new Map();
    const entityBySystem = new Map();
    const entityRe = /<!ENTITY\s+([A-Za-z0-9._:-]+)\s+SYSTEM\s+["']([^"']+)["']\s*>/g;
    let em;
    while ((em = entityRe.exec(xmlRaw)) !== null) {
      const name = String(em[1] || '').trim();
      const systemUrl = String(em[2] || '').trim();
      if (!name || !systemUrl) continue;
      entityMap.set(name, systemUrl);
      entityBySystem.set(systemUrl, name);
      try {
        const u = new URL(systemUrl);
        u.hash = '';
        if (u.searchParams.has('nocache')) u.searchParams.delete('nocache');
        entityBySystem.set(u.toString(), name);
      } catch {}
    }

    const classifyBucket = (titleRaw) => {
      const t = String(titleRaw || '').toLowerCase();
      if (t.includes('normative')) return 'normative';
      if (t.includes('informative') || t.includes('bibliographic')) return 'bibliographic';
      return null;
    };

    const addRef = (key, refId) => {
      if (!refId) return;
      if (!out.references[key]) out.references[key] = [];
      out.references[key].push(refId);
    };

    const escapeRx = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    $('references').each((_, referencesEl) => {
      const $references = $(referencesEl);
      const titleRaw = String($references.attr('title') || '').trim();
      const key = classifyBucket($references.attr('title') || '');
      if (!key) return;

      const sectionXml = String($.xml(referencesEl) || '');

      // Entity tokens: &RFC2119; or &ldp;
      const tokens = [];
      const tokenRe = /&([A-Za-z0-9._:-]+);/g;
      let tm;
      while ((tm = tokenRe.exec(sectionXml)) !== null) {
        tokens.push(String(tm[1] || '').trim());
      }
      // Some XML parsers strip unresolved entity tokens from sectionXml.
      // Fall back to raw XML section keyed by <references title="...">.
      if (xmlRaw && titleRaw) {
        const sectionRe = new RegExp(
          `<references\\b[^>]*title\\s*=\\s*["']${escapeRx(titleRaw)}["'][^>]*>([\\s\\S]*?)<\\/references>`,
          'ig'
        );
        let sm;
        while ((sm = sectionRe.exec(xmlRaw)) !== null) {
          const rawSectionBody = String(sm[1] || '');
          let rm;
          while ((rm = tokenRe.exec(rawSectionBody)) !== null) {
            tokens.push(String(rm[1] || '').trim());
          }
          tokenRe.lastIndex = 0;
        }
      }
      const xmlBuiltins = new Set(['amp', 'lt', 'gt', 'quot', 'apos']);
      for (const tokenRaw of [...new Set(tokens)]) {
        const token = String(tokenRaw || '').trim();
        if (!token) continue;
        if (xmlBuiltins.has(token.toLowerCase())) continue;
        const href = entityMap.get(token) || '';
        const refId = resolveXmlRefId([token, `RFC ${token.replace(/^RFC/i, '')}`], [href]);
        if (refId) {
          addRef(key, refId);
          recordSighting({
            docId: currentDocId,
            type: key,
            refId,
            cite: token,
            href,
            mapSource: 'xml-entity',
            mapDetail: token,
            rawRef: token,
            title: null
          });
        } else {
          out.badRefs.push({ docId: currentDocId, type: key, refText: token, href });
        }
      }

      // xml2rfc includes
      $references.find('*').each((__, el) => {
        const tagName = String(el?.tagName || '').toLowerCase();
        if (!(tagName === 'include' || tagName.endsWith(':include'))) return;
        const href = String($(el).attr('href') || '').trim();
        if (!href) return;
        const token = entityBySystem.get(href) || '';
        const refId = resolveXmlRefId(token ? [token, `RFC ${token.replace(/^RFC/i, '')}`] : [], [href]);
        if (refId) {
          addRef(key, refId);
          recordSighting({
            docId: currentDocId,
            type: key,
            refId,
            cite: token || '',
            href,
            mapSource: 'xml-include',
            mapDetail: tagName,
            rawRef: href,
            title: null
          });
        } else {
          out.badRefs.push({ docId: currentDocId, type: key, refText: token || '', href });
        }
      });

      // Explicit <reference ...>
      $references.find('reference').each((__, refEl) => {
        const $ref = $(refEl);
        const anchor = String($ref.attr('anchor') || '').trim();
        const href = String($ref.attr('target') || '').trim();
        const titleText = String($ref.find('front > title').first().text() || '').trim();
        const dateEl = $ref.find('front > date').first();
        const dateMonth = String(dateEl.attr('month') || '').trim();
        const dateYear = String(dateEl.attr('year') || '').trim();
        const dateDay = String(dateEl.attr('day') || '').trim();
        const dateText = [dateMonth, dateDay, dateYear].filter(Boolean).join(' ').trim();
        const seriesVals = $ref.find('seriesInfo').map((___, si) => {
          const $si = $(si);
          return String($si.attr('value') || '').trim();
        }).get().filter(Boolean);
        const cites = [
          dateText ? `${titleText} ${dateText}` : '',
          titleText,
          dateText,
          ...seriesVals,
          ...seriesVals.map(v => `IETF ${v}`),
          anchor
        ];
        const refId = resolveXmlRefId(cites, [href]);
        if (refId) {
          addRef(key, refId);
          recordSighting({
            docId: currentDocId,
            type: key,
            refId,
            cite: titleText || anchor || '',
            href,
            mapSource: 'xml-reference',
            mapDetail: anchor || null,
            rawRef: String($.xml(refEl) || ''),
            title: titleText || null
          });
        } else {
          out.badRefs.push({ docId: currentDocId, type: key, refText: titleText || anchor || '', href });
        }
      });
    });

    if (Array.isArray(out.references.normative)) {
      out.references.normative = [...new Set(out.references.normative)];
      if (!out.references.normative.length) delete out.references.normative;
    }
    if (Array.isArray(out.references.bibliographic)) {
      out.references.bibliographic = [...new Set(out.references.bibliographic)];
      if (!out.references.bibliographic.length) delete out.references.bibliographic;
    }
    suppressResolvableBadRefs();
    return out;
  }

  const sections = [
    { id: 'normative-references', key: 'normative' },
    { id: 'bibliography', key: 'bibliographic' }
    // W3C occasionally uses 'informative-references'; add here if needed
  ];

  for (const s of sections) {
    const list = [];
    $(`#sec-${s.id} ul li`).each((_, el) => {
      const cite = $(el).find('cite');
      const refText = cite.text();
      const href = $(el).find('a.ext-ref').attr('href') || '';
      // Collect rawRef (entire LI text) and title (text between <cite> and <a>)
      const rawRef = $(el).text().replace(/\s+/g, ' ').trim();
      const $clone = $(el).clone();
      const citeOnly = $clone.find('cite').text() || '';
      $clone.find('a').remove();
      $clone.find('cite').remove();
      let midText = $clone.text().replace(/\s+/g, ' ').trim();
      // Drop leading comma/space and any trailing "url: ..." segment
      midText = midText.replace(/^,?\s*/, '').replace(/\burl:\s*.*$/i, '').trim();
      const titleText = midText || null;
      const parsed = parseRefId(refText, href, { wantDiag: true });
      const refId = parsed && parsed.refId ? parsed.refId : null;
      if (refId) {
        if (Array.isArray(refId)) {
          for (const r of refId) {
            list.push(r);
            recordSighting({
              docId: currentDocId,
              type: s.key,
              refId: r,
              cite: refText,
              href,
              mapSource: parsed.diag?.mapSource,
              mapDetail: parsed.diag?.mapDetail,
              rawRef,
              title: titleText
            });
          }
        } else {
          list.push(refId);
          recordSighting({
            docId: currentDocId,
            type: s.key,
            refId,
            cite: refText,
            href,
            mapSource: parsed.diag?.mapSource,
            mapDetail: parsed.diag?.mapDetail,
            rawRef,
            title: titleText
          });
        }
      } else {
        out.badRefs.push({ docId: currentDocId, type: s.key, refText, href });
        recordSighting({
          docId: currentDocId,
          type: s.key,
          refId: null,
          cite: refText,
          href,
          mapSource: null,
          mapDetail: null,
          rawRef,
          title: titleText
        });
      }
    });
    if (list.length > 0) out.references[s.key] = list;
  }
  suppressResolvableBadRefs();
  return out;
}

module.exports = {
  expandRefId,
  mapRefByCite,
  parseRefId,
  normalizePublisherLeadIn,
  parseCiteDesignator,
  tidyCiteText,
  citeHref,
  extractRefs,
  reloadRefMap,
  reloadDocumentsIndex,
  // Read-only: the registry docId a refId resolves to (same logic mriFlush uses), or null.
  // Lets previews and checks use the real resolver instead of re-implementing it.
  findSourceDocIdForRefId: _findSourceDocIdForRefId,
  // MRI helpers
  mriRecordSighting,
  mriReplaceSighting,
  mriFlush,
  mriEnsureFile,
  mriPruneToSightings,
  synthesizeCiteFromRawRef,
  // Content-hash utility for extractors that need to check whether a raw
  // <ref> XML collides with an existing MRI entry BEFORE minting a new slug.
  // Prevents the leaked-slug + twin-pair classes surfaced by Phase 3a
  // (see #1229 + the Phase 3a dedup cleanup on PR #1228).
  _contentHash
};
