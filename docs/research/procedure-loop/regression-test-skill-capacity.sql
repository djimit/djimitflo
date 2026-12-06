-- Read with sqlite3 -readonly against the gym database. No holdout contents are returned.
-- This is an upper bound before checkout, witness, exposure and sensitive-path checks.
WITH recent AS (
  SELECT id, grounding_json, evidence_refs_json
  FROM self_improvements
  WHERE source = 'gap_analysis' AND status = 'regressed'
  ORDER BY updated_at DESC
  LIMIT 500
), gaps AS (
  SELECT DISTINCT
    json_extract(grounding_json, '$.target') AS target,
    json_extract(grounding_json, '$.artifactPath') AS artifact
  FROM recent
  WHERE evidence_refs_json LIKE '%test-gap:%'
    AND evidence_refs_json NOT LIKE '%mutation-gap:%'
    AND trim(json_extract(grounding_json, '$.runtimeCommand')) LIKE 'npx vitest run src/__tests__/%'
    AND json_extract(grounding_json, '$.target') LIKE 'packages/server/src/services/%.ts'
    AND json_extract(grounding_json, '$.artifactPath') LIKE 'packages/server/src/__tests__/%.test.ts'
)
SELECT count(*) AS candidate_gaps, count(DISTINCT target) AS distinct_targets_upper_bound
FROM gaps;
