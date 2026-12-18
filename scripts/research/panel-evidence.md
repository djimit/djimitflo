# Reconcile specialist citations with earlier KB retrieval

Run locally on the authorized database host using Python 3 and SQLite. The tool opens an existing ledger read-only, reads one transaction and prints aggregate counts. Run on a frozen copy for repeatability.

```sh
python3 scripts/research/panel_evidence.py /path/to/ledger.sqlite
python3 -m unittest discover -s scripts/research -p 'test_panel_evidence.py'
```

The report uses stored history through the time of execution. A submitted review matches a panel's earlier successful KB retrieval when the citation names the same path. Exact matches are reported separately. An exploratory second count also accepts a Markdown path followed by a space or a colon and space. Ambiguous space-delimited retrieval records are skipped and counted. Reviews may be revised, so their update time is the observation time. Equal timestamps cannot establish order. The ledger lacks a per-review retrieval identifier and historical content hashes. A path match establishes an association only.

Proposals use the stored panel ID. Later runs use the proposal's goal and must postdate the earliest matching review. Counts of proposals deduplicate retries. Run states count individual records, including administrative records. The maker count requires a completed nonmanual maker lease. The final count checks the current proposal status, which may reflect another attempt. The report never assigns causal credit, changes ranking, or promotes a skill.

Memory review is a separate destination. Count a citing panel only when both the panel and memory candidate identify each other. Current promotion and rejection status are reported independently of subsequent use. The access log for engineering rules cannot establish consumption of operational memories.
