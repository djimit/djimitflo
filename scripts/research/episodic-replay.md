# Episodic memory retrieval pilot

Registered before running the ranking comparison. This exploratory diagnostic follows the December panel citation audit. The corpus size, number of distinct fingerprints and repeated files in that audit are already known.

Test whether SQLite FTS5 BM25 over operational memory bodies recovers more prior work on the same file at five than selecting the five most recently promoted memories. Use proposal titles as queries. The file from the single stored finding is a proxy for overlap, withheld from the ranker. It cannot establish relevance, execution, or improvement.

Use the current reciprocal panel and memory links with submitted KB citations, validated normal episodic promotions, a completed non-synthetic source run and a single finding. Require explicit matching organization, repository and loop. For each query index only records promoted and last updated strictly before proposal creation. Use the first eligible query per proposal fingerprint, omit the same fingerprint from the candidate pool and deduplicate candidates by fingerprint, newest eligible promotion first. Exclude changed proposal inputs by checking the producer fingerprint. Record scope and data exclusions. No model calls, raw exports, production writes, or feedback to agents.

Report both arms on the same tasks, tasks with no earlier matching file, top-five matches, paired wins and losses and ties. Below 30 comparable queries return INSUFFICIENT. Even a positive comparison requires a separate independent evaluation on human-labelled tasks before any serving decision. Do not tune against this cohort.
