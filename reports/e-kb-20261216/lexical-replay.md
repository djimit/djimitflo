# Lexical retrieval replay, 18 December 2026

This offline pilot asks whether SQLite FTS5 with BM25 can recover previously cited KB passages. It runs on the approved database host, with a read-only transaction on the source database and an in-memory search index. No model or network client is used. It exports aggregate measurements and two fingerprints for detecting changes between runs.

The cohort contains the latest 50 panels with at least one specialist review. The corpus consists of current, intact pages with a matching affirmative content-safety decision and an excerpt inside the checked text. Ranking uses up to 12 rare terms from the topic and serialized panel context. Comparison counts explicit Markdown KB citations in the review evidence fields. Current corpus and historical review dates may differ. The citations can be incomplete. Their presence does not establish relevance or task success.

All 50 queries returned candidates from 1,302 pages. Three had an eligible logged citation and none recovered it in the first five results. Median lookup time was 0.06 ms, excluding index construction, term selection, and verification. The evidence supports keeping this strategy offline. Human-graded recall and cost per verified task are unknown.

Run on the source host with Python and SQLite FTS5. Supply the actual deployed content-safety chunking mode (off for the reported run).

```sh
python3 reports/e-kb-20261216/lexical-replay.py /path/to/authorized/read-only-ledger.sqlite off
python3 -m unittest discover -s reports/e-kb-20261216 -p 'test_lexical_replay.py'
```

## Historical comparison fixed before execution

The recent cohort has few explicit citations after the embedding outage. A second descriptive cohort uses at most the 200 most recent panels and their reviews created before 2026-11-23 UTC, the previously observed start of the provider failures. Use exactly the same current eligible corpus, ranking, query extraction and top-five metric. Report all panels, the denominator with eligible citations, hits, and out-of-snapshot references. This is a retrospective historical-citation comparison against today's corpus. The cohort has no human labels and is excluded from independent holdout claims. Production promotion remains outside the scope of both cohorts.

The historical run returned candidates for all 200 panels. Of the 132 with an eligible logged citation, 56 recovered at least one in the top five (42.4%). Twelve panel/reference pairs pointed outside the current eligible snapshot. Median lookup time was 0.18 ms. Review content is the stored version at replay time. Repeated topics and shared citations can correlate results. Neither cohort is a random sample, so the two rates do not estimate a causal effect of the outage. Reproduce the historical measurement by appending `--historical` to the replay command.
