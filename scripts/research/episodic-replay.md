# Episodic memory retrieval pilot

Registered before running the ranking comparison. This exploratory diagnostic follows the December panel citation audit. The corpus size, number of distinct fingerprints and repeated files in that audit are already known.

Test whether SQLite FTS5 BM25 over operational memory bodies recovers more prior work on the same file at five than selecting the five most recently promoted memories. Use proposal titles as queries. The file from the single stored finding is a proxy for overlap, withheld from the ranker. It cannot establish relevance, execution, or improvement.

Use the current reciprocal panel and memory links with submitted KB citations, validated normal episodic promotions, a completed non-synthetic source run and a single finding. Require explicit matching organization, repository and loop. For each query index only records promoted and last updated strictly before proposal creation. Use the first eligible query per proposal fingerprint, omit the same fingerprint from the candidate pool and deduplicate candidates by fingerprint, newest eligible promotion first. Exclude changed proposal inputs by checking the producer fingerprint. Record scope and data exclusions. No model calls, raw exports, production writes, or feedback to agents.

Report both arms on the same tasks, tasks with no earlier matching file, top-five matches, paired wins and losses and ties. Below 30 comparable queries return INSUFFICIENT. Even a positive comparison requires a separate independent evaluation on human-labelled tasks before any serving decision. Do not tune against this cohort.

## Reproduction and limitations

Run on the authorized host with a local SQLite snapshot and Python 3 with FTS5. Use the exact repository and organization values from the ledger. An operator must already have read access to that scope.

```sh
python3 -m unittest discover -s scripts/research -p 'test_episodic_replay.py'
python3 scripts/research/episodic_replay.py /path/to/ledger.sqlite --repository /path/to/repo --organization org
```

The December 19 replay found 106 scoped records. Twenty had no proposal fingerprint. Among 86 eligible tasks, 84 had earlier candidates and 28 returned lexical matches. Eight had earlier work on the same recorded file. Recency recovered all eight, BM25 recovered one, with seven recency-only hits and one tie. Verdict INSUFFICIENT. Keep both strategies offline.

This retrospective sample conditions on eventual promotion and a completed run. The two arms use identical historical pools per query. The UTC timestamps are stored observations. Current metadata cannot reconstruct every historical edit or access decision. The replay uses the producer fingerprint for proposal integrity and does not infer a historical memory hash. Only the first 32 distinct title terms from 1,000 characters and 4,000 characters per memory are considered. The cohort has a hard limit of 1,000 rows. File overlap is a diagnostic proxy and may reflect batches of related work. No causal utility, financial savings or retained skill is inferred.
