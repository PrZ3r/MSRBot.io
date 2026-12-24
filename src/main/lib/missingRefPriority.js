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

/*
 * missingRefPriority.js — which missing refs to go after first.
 *
 *   1  A current standard from outside the IETF cites it normatively, or it is a missing
 *      edition of a document we hold another edition of (a gap in a lineage).
 *   2  Two or more documents cite it.
 *   3  Everything else, all RFCs (the scheduled IETF run seeds a cited RFC by itself), and any
 *      other IETF item, drafts included, that only IETF documents cite. Still missing, but no
 *      MISSING REF issue is opened: the worklist lists them and one standing issue counts them.
 *
 * buildMasterReferenceIndex.js stores the result on each `missing` entry of
 * mri_presence_audit.json and writes the worklist (missing_refs_worklist.md);
 * syncMissingRefIssues.js opens issues from it.
 */

const { lineageKeyFromDocId } = require('./keying');
const { citedOutsideIetf, isIetfOnlyDraft } = require('./ietfDrafts');

const PAPER_TYPES = /^(?:journal article|conference paper|book|book chapter|magazine article|thesis)$/i;

function isTopLevel(doc) {
  return !!doc && doc.status?.active === true && doc.publisher !== 'IETF' && !PAPER_TYPES.test(String(doc.docType || ''));
}

// Never worth an issue: RFCs arrive on the next IETF run; the rest is the IETF citing itself.
function isLeftToIetfRun(m) {
  return /^RFC\d+$/.test(m.refId) || (/^IETF\./.test(m.refId) && !citedOutsideIetf(m));
}

function lineageKeyOf(refId) {
  const key = lineageKeyFromDocId(refId);
  if (key) return key;
  // ITU-R cites name a revision with no date ("R-REC-BT.656-4"), which the keyer doesn't read.
  return /^R-REC-[A-Z]+\.\d+-\d+$/.test(refId) ? lineageKeyFromDocId(`${refId}.190001`) : null;
}

/**
 * @param {object[]} missing  audit entries: { refId, sightings: [{ docId, type }] }
 * @param {object[]} docs     registry documents
 * @param {object[]} lineages masterSuiteIndex.json `lineages`
 * @returns {Map<string, {priority, topLevelNormative, citingDocs, heldEditions}>} by refId
 */
function rankMissingRefs(missing, docs, lineages) {
  const topLevel = new Set(docs.filter(isTopLevel).map((d) => d.docId));
  const heldByKey = new Map((lineages || []).map((l) => [l.key, (l.docs || []).map((d) => d.docId)]));
  const out = new Map();
  for (const m of missing) {
    const sightings = (m.sightings || []).filter((s) => s && s.docId);
    const citingDocs = new Set(sightings.map((s) => s.docId)).size;
    const topLevelNormative = new Set(
      sightings.filter((s) => s.type === 'normative' && topLevel.has(s.docId)).map((s) => s.docId)
    ).size;
    const key = lineageKeyOf(m.refId);
    const held = (key && heldByKey.get(key)) || [];
    // An undated ref ("ISO.2022", with ISO.2022.1994 held) names no edition to go and get.
    const undated = held.some((id) => id.startsWith(`${m.refId}.`) || id.startsWith(`${m.refId}-`));
    const heldEditions = undated ? [] : held;
    let priority = 3;
    if (!isLeftToIetfRun(m)) {
      if (topLevelNormative || heldEditions.length) priority = 1;
      else if (citingDocs >= 2) priority = 2;
    }
    out.set(m.refId, { priority, topLevelNormative, citingDocs, heldEditions });
  }
  return out;
}

// Most needed first; the refId breaks ties so the order is stable.
function compareMissing(a, b) {
  return (a.priority || 3) - (b.priority || 3)
    || (b.topLevelNormative || 0) - (a.topLevelNormative || 0)
    || (b.citingDocs ?? b.sightingCount ?? 0) - (a.citingDocs ?? a.sightingCount ?? 0)
    || (a.refId < b.refId ? -1 : a.refId > b.refId ? 1 : 0);
}

// "SMPTE", "ISO", "ITU-T", … from the ref ID, for grouping the worklist.
function refFamily(refId) {
  const id = String(refId);
  if (/^T-REC-/.test(id)) return 'ITU-T';
  if (/^R-(?:REC|REP)-/.test(id)) return 'ITU-R';
  if (/^RFC\d/.test(id)) return 'IETF';
  if (/^10\.\d{4,}/.test(id)) return 'DOI (papers and books)';
  return (id.match(/^[A-Za-z0-9]*[A-Za-z]/) || [id])[0].replace(/^AES\d*.*/, 'AES');
}

// Priority 3 by publisher, most first: [[family, refIds], …], plus the IETF-only drafts apart.
function notFiled(missing) {
  const rest = missing.filter((m) => m.priority === 3);
  const drafts = rest.filter(isIetfOnlyDraft).length;
  const groups = new Map();
  for (const m of rest) {
    if (isIetfOnlyDraft(m)) continue;
    const fam = refFamily(m.refId);
    if (!groups.has(fam)) groups.set(fam, []);
    groups.get(fam).push(m.refId);
  }
  const families = [...groups].sort(([fa, a], [fb, b]) => b.length - a.length || (fa < fb ? -1 : 1));
  for (const [, ids] of families) ids.sort();
  return { total: rest.length, drafts, families };
}

function renderWorklist(missing) {
  const rows = missing.filter((m) => m.priority === 1 || m.priority === 2).sort(compareMissing);
  const count = (p) => missing.filter((m) => m.priority === p).length;
  const groups = new Map();
  for (const m of rows) {
    const fam = refFamily(m.refId);
    if (!groups.has(fam)) groups.set(fam, []);
    groups.get(fam).push(m);
  }
  const n = (list, p) => list.filter((m) => m.priority === p).length;
  const order = [...groups].sort(([fa, a], [fb, b]) => n(b, 1) - n(a, 1) || b.length - a.length || (fa < fb ? -1 : 1));
  const held = (ids) => (ids.length > 4 ? `${ids.slice(0, 4).join(', ')} +${ids.length - 4} more` : ids.join(', '));
  const lines = [
    '# Missing references worklist',
    '',
    '_Generated by `npm run build-mri` from `mri_presence_audit.json`. Do not edit._',
    '',
    `- **Priority 1 (${count(1)}):** a current standard from outside the IETF cites it normatively, or we hold another edition of it.`,
    `- **Priority 2 (${count(2)}):** two or more documents cite it.`,
    `- **Priority 3 (${count(3)}):** still missing, but no issue is opened. See [Not filed as issues](#not-filed-as-issues).`,
    '',
    '| Publisher | Priority 1 | Priority 2 |',
    '|---|---|---|',
    ...order.map(([fam, list]) => `| ${fam} | ${n(list, 1)} | ${n(list, 2)} |`),
  ];
  for (const [fam, list] of order) {
    lines.push('', `## ${fam}`, '', '| Missing ref | Priority | Current standards needing it | Citing docs | Editions we hold |', '|---|---|---|---|---|');
    for (const m of list) lines.push(`| ${m.refId} | ${m.priority} | ${m.topLevelNormative} | ${m.citingDocs} | ${held(m.heldEditions)} |`);
  }
  const rest = notFiled(missing);
  lines.push(
    '', '## Not filed as issues', '',
    `These ${rest.total} refs are still missing. One gets an issue when a second document or a current standard cites it, or when we add another edition of it. RFCs don't need one: the next scheduled IETF run seeds them.`,
    '', `- **IETF drafts cited only by IETF documents (${rest.drafts}):** never seeded, so only counted here; \`mri_presence_audit.json\` lists them.`
  );
  for (const [fam, ids] of rest.families) lines.push(`- **${fam} (${ids.length}):** ${ids.join(', ')}`);
  return `${lines.join('\n')}\n`;
}

module.exports = { rankMissingRefs, compareMissing, renderWorklist, notFiled };
