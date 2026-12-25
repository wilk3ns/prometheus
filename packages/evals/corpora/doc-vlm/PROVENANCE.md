# Corpus `doc-vlm`: provenance

- **Customer data:** none. No scan, no photograph, no portrait, no signature and no real document was used or looked at (founder default D-4). Nothing was downloaded.
- **Items:** 28 invented documents of Utopia, `UTO`, the country code ICAO Doc 9303 reserves for specimens. 23 may be read by a model (11 passports, 2 identity cards, 3 transcripts, 4 diplomas, 1 letter, 2 documents in the wrong slot); 5 are health documents that no model may ever receive.
- **Pages** (`page`): lines of text written for this corpus. `packages/evals/src/specimen-page.ts` draws them as a black and white raster, so the committed text is the whole document. The first line of every page says it is a specimen.
- **People:** the names are words, not names (`SPECIMEN ALPHA`, `MUSTER EPSILON`); numbers and dates are made up. The machine readable zones were computed with the ICAO check digit rule; `passport-07` has one wrong check digit on purpose.
- **Health items:** the title of the document and an empty result line. They hold no medical statement about anybody.
- **Expected values** (`expected`): what the page prints, and the decision the product must take on it.
- **Answers** (`answer`): `SYNTHETIC`. Written from the page text. No model produced them.
- **What an offline run proves:** the real validation run (registry, gates before the model, router, schema, deterministic judge), the health exclusion measured at the model port, and the thresholds. It says nothing about how well a model reads. The pages are clean print: a live score on them is an upper bound for phone photographs.
- **Changing an item:** the report carries the SHA-256 of `items.jsonl`. An answer recorded from a live run is marked `"answer_source":"RECORDED"`.
