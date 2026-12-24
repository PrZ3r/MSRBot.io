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
 * ietfDrafts.js — which cited IETF drafts matter to the registry.
 *
 * A draft is worth holding only when a document outside the IETF (an SMPTE standard or paper,
 * say) cites it. Drafts cited only by RFCs or other drafts are the IETF's own working history:
 * they stay missing refs in the audit, but are never seeded (seedBackfill.ietf.js) and get no
 * MISSING REF issue (syncMissingRefIssues.js).
 */

const isIetfDocId = (id) => /^(?:RFC\d+|IETF\.draft-)/i.test(String(id || ''));

// `row` is an mri_presence_audit.json `missing` entry: { refId, sightings: [{ docId, … }] }.
function citedOutsideIetf(row) {
  return (Array.isArray(row?.sightings) ? row.sightings : []).some((s) => s && s.docId && !isIetfDocId(s.docId));
}

function isIetfOnlyDraft(row) {
  return /^IETF\.draft-/i.test(String(row?.refId || '')) && !citedOutsideIetf(row);
}

module.exports = { citedOutsideIetf, isIetfOnlyDraft };
