# Corpus `intake`: provenance

- **Customer data:** none. No line comes from a real student, conversation or support case.
- **Items:** 30 dialogues of one student message each, 10 per language (`az`, `ru`, `en`).
- **Questions** (`id`, `locale`, `user_turns`, `expected_slots`, `forbidden_reply_substrings`): the ENG-T4 Q6 corpus of the vault, `engineering/fixtures/eval-intake-chat-30.json`, SHA-256 `dafd23796ed0b721cf582bc20adcd1c501b3f5340b3f1751e75662dc0b6bbdc6`, copied value for value. `apps/core/test/evals-offline.test.ts` compares the two. The texts name real universities as study wishes; the students are invented.
- **Answers** (`answer`): `SYNTHETIC`. Written for this corpus from the expected slots, with short neutral replies. No model produced them. Every list is in the opposite order to the expected one, so that the score depends on the normalisation.
- **What an offline run proves:** the router, the schema, the slot validators, the reply screens and the thresholds. It says nothing about how well a model extracts slots.
- **Changing an item:** the report carries the SHA-256 of `items.jsonl`, so a changed corpus is a different corpus. An answer recorded from a live run is marked `"answer_source":"RECORDED"`.
