# PROVENANCE: PAdES fixtures F1-F13

Synthetic (no real person, document or key). Spec: TC-18 4, TC-22 Q6, DECISIONS 2026-12-08 H-4 (DocTimeStamp out: B-LT only).
The committed bytes are authoritative; `fixtures.sha256` pins them and `test/pades-fixtures.test.ts` fails if this table, that file
or any PDF drifts. The generator is NOT deterministic (fresh RSA keys, signing times): never expect a regeneration to reproduce them.

## Generator

- Directory: `apps/doc-sandbox/test/fixtures/pades/generate/` (added in the same commit as this file; `git log -1 -- <dir>` is its commit).
- Generator file sha256 (at generation): see `generation-inputs` below.
- Base image: `python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016` (Python 3.12.16).
- Built image id (local, `prometheus-pades-gen:dev`): `sha256:678e3c284d3e1cfd21d2b252a28c34bab61adcb39e09567bc68209e5ceae28e5`.
- Packages (exact, `pip install --require-hashes --only-binary=:all:`, full closure in `requirements.txt`): pyhanko 0.38.2,
  pyhanko-certvalidator 0.33.0, certomancer 0.16.0, asn1crypto 1.5.1, cryptography 51.0.1.
- Run: `docker run --rm --network none --read-only --tmpfs /tmp:uid=10001`, generator dir mounted `:ro`, one output dir (README.md).
- Generated at: 2026-12-07T17:28:13+00:00 (UTC).

generation-inputs (sha256):

```
4b7de30171eac0c985139b8a42904f9cab03435986eed7244b77b7a12f2c2376  Dockerfile
f7c6ab5a315f6afe6aa9307a86c0c55661980d3691bcc250d90ae3db6da9052e  requirements.txt
ac1e9ef5023ef57121f93ec7571cc525dc7fcd792fa013f0232e8df5a81abff3  generate.py
f8f943d36a95b1fa9be2f6bf66029452f44397188161df0013be5776dbd5e96c  pki/certomancer.yml
```

## Shared shape

Two A4-ish pages (612x792), Helvetica text, an unreferenced orphan object 11 (so F12 can free something the page tree never reaches).
F1/F2/F3/F7: pyHanko incremental signing of the unsigned base (classic xref). F4-F6, F8-F13: the base is written, signed and
extended by `generate.py` itself (classic xref; zlib/struct for F8's xref stream and object stream), the CMS from pyHanko over the
hand-chosen byte ranges. `pdfsig -nocert` says "Signature is Valid" for every signature in every fixture (the point: the structural
gates, not the CMS, must be what refuses F3-F13).

## Fixtures

| Fixture | sha256                                                             | Intent                                                                                                                                                                                                     | Expected outcome (TC-18 4)                                                                                                    |
| ------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| F1.pdf  | `e2c6c9b8dead5d983246b8e4a5d87da912b7c4ee36a2da6905a502b4a2086ba6` | pyHanko PAdES-B-B (ETSI.CAdES.detached), one signature, /ByteRange reaches EOF                                                                                                                             | Track 2                                                                                                                       |
| F2.pdf  | `a84254b3e31e5c8c977ddd3ff7d5301ba7892c978cd4ce23e237c0be1a15c138` | pyHanko PAdES-B-LT: signature + signature timestamp in rev 1, rev 2 = catalog + /DSS (+ /VRI, certs, CRL streams); rev 1 catalog already carries pyHanko's /Extensions /ESIC (deep-equal across revisions) | Track 2                                                                                                                       |
| F3.pdf  | `d2bb49fabfff9f545fcd430ad09a49b4d70b628aabf8cdd9049b9e0e1f7b2bfe` | pyHanko PAdES-B-LTA: F2 plus a third revision with an /ETSI.RFC3161 DocTimeStamp (H-4: out of v1)                                                                                                          | Track 1                                                                                                                       |
| F4.pdf  | `27532b99a7668a8723a799e0aedd871ec03641bc3857d673c7895109c480af8b` | hand: valid B-LT shape, rev 2 also rewrites page 1 with a full-page white /Stamp annotation hiding the signed text (shadow hide)                                                                           | Track 1 (gate iii: Changed = {catalog, page 1}; gate v pixmaps differ)                                                        |
| F5.pdf  | `bb7719ec6a0ab14f28fb976dda4bec4281497d3f193e7faaf872e52d1d02a8d0` | hand: valid B-LT shape, rev 2 also redefines the page font (obj 5 Helvetica -> Courier-Bold) (shadow replace)                                                                                              | Track 1 (gate iii: Changed = {catalog, font})                                                                                 |
| F6.pdf  | `b754478abc222771173e64efb26b6b11f0ca15ae3ed25f71b4ff73723416ed80` | hand: rev 2 /DSS references page object 3 0 R under /Certs AND carries /AA with a JavaScript action (DSS poisoning)                                                                                        | REJECTED (gate iv: /AA, /JavaScript, /JS); the page-reference part alone is NOT isolated here (see OPEN_RISKS in the handoff) |
| F7.pdf  | `88045c46cfff20e473b22a6c933fb2183aec5c9a755f13134bbc7f546ed782c9` | pyHanko: F1 plus a second (approval) signature Sig2 by a different signer, each valid                                                                                                                      | Track 1 (gate i: more than one signature dict)                                                                                |
| F8.pdf  | `e246bbc0db19bcff7953096a952abf36b5fd38332004b2025dc32781fcdc589d` | hand: rev 2 is an xref-STREAM revision; a compressed /ObjStm replaces the catalog with /OpenAction -> /JavaScript action (active keys only visible after ObjStm expansion)                                 | REJECTED (gate iv over qpdf --json incl. /ObjStm)                                                                             |
| F9.pdf  | `a82cd893b097c6260fdf7330570f182c2ec019bc00df85730df339262e83e99c` | hand: valid B-LT shape but rev 2 catalog also adds /Extensions << /ESIC ... >>                                                                                                                             | Track 1 (gate iii: catalog keys added beyond /DSS)                                                                            |
| F10.pdf | `e0a71217cb0ed701d42e56852b07c97b730818447e68e9658c78a631eb6fad72` | hand: valid B-LT shape; the signed gap is /Contents <hex> /Hidden <</A 1>> (wider than the /Contents string); CMS digest over the two ranges still verifies                                                | Track 1 (gate i: gap not exactly /Contents)                                                                                   |
| F11.pdf | `b5456305bac3b6d5e13123e5710994d18de0e406ad8873d14b4a82e7ebd224fa` | hand: valid B-LT shape; /ByteRange stops 6 bytes short of the revision's %%EOF (end_1 not at %%EOF), digest valid                                                                                          | Track 1 (gate i)                                                                                                              |
| F12.pdf | `cb9d9e89a7b73fc71fa902e725e06e51e0be6cddd5e2b3e2d5478dd1a1489c82` | hand: valid B-LT shape; rev 2 also puts orphan object 11 on the free list (xref f entry)                                                                                                                   | Track 1 (gate iii: Removed != empty / f entry in rev-2 xref)                                                                  |
| F13.pdf | `b4ed7048c000e03c8b9d1866c2cf6cdab7889eaf70fdb33bf984b288150b5c7b` | hand: valid B-LT shape; rev 2 also overlays a white /Stamp on PAGE 2 only (page 1 pixmap identical)                                                                                                        | Track 1 (gate iii: Changed = {catalog, page 2}; gate v on page 1 alone would pass)                                            |

## Facts about pyHanko's own B-LT (F2) the gate must accept

- Rev 1 (signed) already contains `/Extensions << /ESIC ... >>` on the catalog; rev 2 only adds `/DSS`. The ESIC rule is therefore
  "deep-equal across revisions", never "absent".
- Rev 2 re-writes `/Info` (object 10) with identical content and changes the trailer `/ID` second element: compare `/Info`
  structurally, never by bytes, and never compare `/ID`.
- `/DSS` has `/Certs`, `/CRLs`, `/VRI << /<sha1 of Contents> << /Type /VRI /Cert /CRL >> >>`; rev 1 ends `startxref\nN\n%%EOF\n`.
- Both revisions use classic xref tables.
