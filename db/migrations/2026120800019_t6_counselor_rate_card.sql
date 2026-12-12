-- migrate:up
-- TC-19 F-12 / TC-20 §0 (L-03): the EU SKUs the counselor route is priced from, plus the instance epoch of the blueprint cache (TC-MA3B-C1 ruling).
SET LOCAL ROLE migrator;

-- A. econ.rate_card: the SKUs of RTE-counselor.answer, seeded from the vendors' PUBLIC price sources, retrieved 2026-12-09 (valid_from).
--
--    Vertex AI (Gemini, EU): https://cloud.google.com/vertex-ai/generative-ai/pricing ("Gemini platform pricing", Gemini 2.5, Standard tier,
--    <= 200K tokens, USD per 1M tokens). The page prints ONE price per 2.5 model: its "Region" column (Global vs Non-global, +10 %) exists
--    only on the Gemini 3.x / 4 rows, so no EU surcharge is listed for the 2.5 family. If Google adds one, a later migration seeds it with a
--    later valid_from (the lookup takes the newest row not after today).
--      gemini-2.5-flash-lite   input 0.10    output 0.40
--      gemini-2.5-flash        input 0.30    output 2.50
--
--    Azure OpenAI (EU Data Zone deployment, processing stays in the EU): the Azure Retail Prices API that backs
--    https://azure.microsoft.com/en-us/pricing/details/azure/openai-service/ (that page renders its prices client-side), endpoint
--    https://prices.azure.com/api/retail/prices, serviceName 'Foundry Models', productName 'Azure OpenAI', meters
--    'gpt 4.1 mini Inp|Outp Data Zone' and 'gpt 4o mini 0718 Inp|Outp Data Zone' (USD per 1K tokens x 1000). Identical in every EU region
--    that offers the Data Zone (francecentral, germanywestcentral, polandcentral, spaincentral, swedencentral, westeurope, northeurope,
--    italynorth, norwayeast).
--      gpt-4.1-mini            input 0.44    output 1.76     (0.00044 / 0.00176 per 1K)
--      gpt-4o-mini             input 0.165   output 0.66     (0.000165 / 0.00066 per 1K)
--    NOT used: the Regional deployment type of gpt-4.1-mini is dearer in the EU (0.484 / 1.936 in france/sweden/polandcentral, 0.528 / 2.112
--    in westeurope/northeurope). The counselor hedge must be deployed as a Data Zone EU deployment; a Regional one would push the worst-case
--    reservation over the $0.003 turn budget (TC-19 F-12.4), which drops the repair leg first.
--
--    The provider column names the ENDPOINT, not the model family: the 2026-01-01 rows (0003) keep the vendors' list prices that the other
--    routes are metered with, and are untouched.
INSERT INTO econ.rate_card (provider, model_or_sku, unit, usd_per_unit, valid_from) VALUES
  ('vertex-ai-eu',    'gemini-2.5-flash-lite', 'INPUT_1M_TOKENS',  0.100000, '2026-12-09'),
  ('vertex-ai-eu',    'gemini-2.5-flash-lite', 'OUTPUT_1M_TOKENS', 0.400000, '2026-12-09'),
  ('vertex-ai-eu',    'gemini-2.5-flash',      'INPUT_1M_TOKENS',  0.300000, '2026-12-09'),
  ('vertex-ai-eu',    'gemini-2.5-flash',      'OUTPUT_1M_TOKENS', 2.500000, '2026-12-09'),
  ('azure-openai-eu', 'gpt-4.1-mini',          'INPUT_1M_TOKENS',  0.440000, '2026-12-09'),
  ('azure-openai-eu', 'gpt-4.1-mini',          'OUTPUT_1M_TOKENS', 1.760000, '2026-12-09'),
  ('azure-openai-eu', 'gpt-4o-mini',           'INPUT_1M_TOKENS',  0.165000, '2026-12-09'),
  ('azure-openai-eu', 'gpt-4o-mini',           'OUTPUT_1M_TOKENS', 0.660000, '2026-12-09');

-- B. ops.instance_epoch: one id per database instance, read once at core boot and prefixed to every Valkey blueprint cache key
--    (`wiki_blueprint:{epoch}:...`). A fresh database (db:reset, a clone, a new environment) therefore never reads another database's
--    cached blueprints from a shared Valkey. A point-in-time restore keeps the SAME epoch (the row is restored with the data), so the PITR
--    runbook flushes `wiki_blueprint:*` explicitly (README, "Point-in-time restore").
CREATE TABLE ops.instance_epoch (
  id         uuid        NOT NULL PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_instance_epoch_singleton ON ops.instance_epoch ((true));
INSERT INTO ops.instance_epoch (id) VALUES (gen_random_uuid());
GRANT SELECT ON ops.instance_epoch TO app_core;
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DROP TABLE ops.instance_epoch;
DELETE FROM econ.rate_card WHERE valid_from = '2026-12-09'
  AND provider IN ('vertex-ai-eu', 'azure-openai-eu');
RESET ROLE;
