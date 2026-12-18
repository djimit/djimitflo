# Lexical retrieval replay, 18 December 2026

This offline pilot asks whether SQLite FTS5 with BM25 can recover previously cited KB passages. It runs on the approved database host, with a read-only transaction on the source database and an in-memory search index. No model or network client is used. It exports aggregate measurements and two fingerprints for detecting changes between runs.

The cohort contains the latest 50 panels with at least one specialist review. The corpus consists of current, intact pages with a matching affirmative content-safety decision and an excerpt inside the checked text. Ranking uses up to 12 rare terms from the topic and serialized panel context. Comparison counts explicit Markdown KB citations in the review evidence fields. Current corpus and historical review dates may differ. The citations can be incomplete. Their presence does not establish relevance or task success.

All 50 queries returned candidates from 1,302 pages. Three had an eligible logged citation and none recovered it in the first five results. Median lookup time was 0.06 ms, excluding index construction, term selection, and verification. The evidence supports keeping this strategy offline. Human-graded recall and cost per verified task are unknown.

Run on the source host with Python and SQLite FTS5. Supply the actual deployed content-safety chunking mode (off for the reported run).

```sh
python3 reports/e-kb-20261216/lexical-replay.py /path/to/authorized/read-only-ledger.sqlite off
python3 -m unittest discover -s reports/e-kb-20261216 -p 'test_lexical_replay.py'
```
