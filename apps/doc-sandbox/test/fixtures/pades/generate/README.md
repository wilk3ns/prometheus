# generate/ (dev-time only)

`Dockerfile` pins `python:3.12-slim` by digest; `requirements.txt` pins the full pyHanko / pyhanko-certvalidator / certomancer closure
with sha256 hashes (`pip install --require-hashes --only-binary=:all:`). `generate.py` writes F1-F13.pdf, `fixtures.sha256` and
`generation.json` to its argument (`/out`). `pki/certomancer.yml` is the TEST ONLY CA. See `../README.md` for the exact commands.

Never add this directory to compose, to a CI default job or to the doc-sandbox build context.
