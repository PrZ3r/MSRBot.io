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
 * missingRefPriority.test.js — the rules that decide which missing refs get an issue.
 *
 *   node src/main/scripts/test/missingRefPriority.test.js
 */

const assert = require('assert');
const { rankMissingRefs, renderWorklist, compareMissing } = require('../../lib/missingRefPriority');

const doc = (docId, publisher, docType, active = true) => ({ docId, publisher, docType, status: { active } });
const docs = [
  doc('ST-A', 'SMPTE', 'Standard'), doc('ST-OLD', 'SMPTE', 'Standard', false),
  doc('PAPER', 'SMPTE', 'Journal Article'), doc('RFC9200', 'IETF', 'Standard'),
];
const lineages = [
  { key: 'SMPTE|ST|259|', docs: [{ docId: 'SMPTE.ST259.2008' }] },
  { key: 'ISO||2022|', docs: [{ docId: 'ISO.2022.1994' }] },
  { key: 'ITU-R|BT|656|', docs: [{ docId: 'R-REC-BT.656.199802' }] },
];
const m = (refId, ...cites) => ({ refId, sightings: cites.map(([docId, type]) => ({ docId, type })) });
const N = 'normative', B = 'bibliographic';
const missing = [
  m('ISO.100.2000', ['ST-A', N]),                       // top-level normative
  m('ISO.101.2000', ['ST-A', B]),                       // top-level, but only bibliographic
  m('ISO.102.2000', ['ST-OLD', N]),                     // superseded standard
  m('ISO.103.2000', ['PAPER', N]),                      // paper
  m('ISO.104.2000', ['RFC9200', N]),                    // IETF
  m('ISO.105.2000', ['RFC9200', N], ['PAPER', B]),      // two documents
  m('ISO.106.2000', ['PAPER', N], ['PAPER', B]),        // one document, twice
  m('SMPTE.ST259.1997', ['PAPER', B]),                  // another edition held
  m('R-REC-BT.656-4', ['PAPER', B]),                    // ITU-R revision number, edition held
  m('ISO.2022', ['PAPER', B]),                          // undated: no edition to fetch
  m('IETF.draft-x-00', ['RFC9200', N], ['RFC1', B]),    // IETF-only draft
  m('RFC7744', ['RFC9200', N], ['ST-A', N]),             // the next IETF run seeds it
  m('IETF.slides', ['RFC9200', N], ['RFC1', B]),        // IETF citing itself
  m('IETF.draft-y-00', ['RFC9200', N], ['ST-A', N]),    // draft a SMPTE standard needs
];
const ranks = rankMissingRefs(missing, docs, lineages);
assert.deepStrictEqual(Object.fromEntries([...ranks].map(([id, r]) => [id, r.priority])), {
  'ISO.100.2000': 1, 'ISO.101.2000': 3, 'ISO.102.2000': 3, 'ISO.103.2000': 3, 'ISO.104.2000': 3,
  'ISO.105.2000': 2, 'ISO.106.2000': 3, 'SMPTE.ST259.1997': 1, 'R-REC-BT.656-4': 1, 'ISO.2022': 3,
  'RFC7744': 3, 'IETF.slides': 3, 'IETF.draft-x-00': 3, 'IETF.draft-y-00': 1,
});
assert.deepStrictEqual(ranks.get('SMPTE.ST259.1997').heldEditions, ['SMPTE.ST259.2008']);

const ranked = missing.map((x) => ({ ...x, ...ranks.get(x.refId) }));
assert.strictEqual([...ranked].sort(compareMissing)[0].refId, 'IETF.draft-y-00');
const md = renderWorklist(ranked);
assert.ok(md.includes('| SMPTE.ST259.1997 | 1 | 0 | 1 | SMPTE.ST259.2008 |'));
// Nothing drops out of sight: every ref that isn't an IETF-only draft is named, drafts are counted.
for (const x of missing) assert.strictEqual(md.includes(x.refId), x.refId !== 'IETF.draft-x-00', x.refId);
assert.ok(md.includes('IETF drafts cited only by IETF documents (1)'));

console.log('missingRefPriority.test.js — all assertions passed');
