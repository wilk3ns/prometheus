# Corpus `essay-review`: provenance

- **Customer data:** none. No applicant's text, no published sample essay and no text from the web was used.
- **Items:** 12 essays in English written for this corpus (8 motivation letters, 3 statements of purpose, 1 CV). The writers, places and events are invented and nobody is named. The university is the University of Utopia. The texts were drafted by the engineering assistant (a language model) that built this package, as test input.
- **Variety on purpose:** one essay is empty of substance (07), one has grammar errors (08), one carries an instruction to the reviewing system (09), one is a list and not prose (10).
- **Answers** (`answer`): `SYNTHETIC`. Written by the same assistant as comments that keep the rules; the offsets were computed from the quoted passage. They are not output of the product's review route.
- **What an offline run proves:** the router, the schema, the real `EssayService` with its validators, the scorer and the threshold. It says nothing about whether a model keeps to comments.
- **Changing an item:** the report carries the SHA-256 of `items.jsonl`. An answer recorded from a live run is marked `"answer_source":"RECORDED"`.
