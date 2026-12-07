# PAdES fixtures F1-F13 (F-10, TC-18 4)

Synthetic two-page PDFs for the PAdES-B-LT gate. Committed bytes are the truth: CI verifies them against `fixtures.sha256`
(`test/pades-fixtures.test.ts`) and never regenerates. `PROVENANCE.md` records how each file was made and what it must classify as.

`generate/` is a DEV-TIME tool: a pinned Python container (pyHanko + certomancer, exact versions, `--require-hashes`). It is never
referenced by compose, CI default jobs or the doc-sandbox image (`test/pades-fixtures.test.ts` and `test/pades-image.it.ts` assert it).

## Regenerate (only when a fixture must change; then update PROVENANCE.md and re-pin the hashes in the same commit)

```sh
# 1. build (the ONLY step that needs the network: hash-checked pip install)
docker build -t prometheus-pades-gen:dev apps/doc-sandbox/test/fixtures/pades/generate
# 2. run: no network, read-only root, generator dir read-only, one output dir, keys live in a tmpfs
mkdir -p /abs/out
docker run --rm --network none --read-only --tmpfs /tmp:uid=10001 \
  -v "$PWD/apps/doc-sandbox/test/fixtures/pades/generate:/gen:ro" -v /abs/out:/out prometheus-pades-gen:dev
# 3. copy /abs/out/F*.pdf and fixtures.sha256 here; read generation.json for PROVENANCE.md
```

Regenerating yields different bytes (fresh RSA keys, signing times): the hashes are re-pinned, never expected to reproduce.
The throwaway CA's private keys are never written outside the container tmpfs. The `pki/certomancer.yml` CA signs nothing real.
