-- migrate:up
-- ENG-T5 M-C pre-merge (TECH_CONSULT-17 M-1). Additive. The compiled artifact is keyed by the compiler's semantics as well as by
-- the Wiki node versions: rows compiled before this column existed get compiler_version 0, which no running compiler asks for, so a
-- compile change can never be served a stale artifact.
SET LOCAL ROLE migrator;
ALTER TABLE apps.compiled_blueprint ADD COLUMN compiler_version smallint NOT NULL DEFAULT 0;
ALTER TABLE apps.compiled_blueprint ALTER COLUMN compiler_version DROP DEFAULT;
ALTER TABLE apps.compiled_blueprint ADD CONSTRAINT ck_compiled_blueprint_compiler_version CHECK (compiler_version >= 0);
ALTER TABLE apps.compiled_blueprint DROP CONSTRAINT compiled_blueprint_composite_key_wiki_versions_hash_key;
ALTER TABLE apps.compiled_blueprint
  ADD CONSTRAINT uq_compiled_blueprint_key_hash_compiler
  UNIQUE (composite_key, wiki_versions_hash, compiler_version);
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
ALTER TABLE apps.compiled_blueprint DROP CONSTRAINT uq_compiled_blueprint_key_hash_compiler;
-- the old two-column key cannot hold rows that differ only by compiler version: keep the newest per (key, hash)
DELETE FROM apps.compiled_blueprint c USING apps.compiled_blueprint n
  WHERE c.composite_key = n.composite_key AND c.wiki_versions_hash = n.wiki_versions_hash
    AND (c.compiler_version, c.id) < (n.compiler_version, n.id)
    AND NOT EXISTS (SELECT 1 FROM apps.application a WHERE a.compiled_blueprint_id = c.id);
ALTER TABLE apps.compiled_blueprint
  ADD CONSTRAINT compiled_blueprint_composite_key_wiki_versions_hash_key UNIQUE (composite_key, wiki_versions_hash);
ALTER TABLE apps.compiled_blueprint DROP CONSTRAINT ck_compiled_blueprint_compiler_version;
ALTER TABLE apps.compiled_blueprint DROP COLUMN compiler_version;
RESET ROLE;
