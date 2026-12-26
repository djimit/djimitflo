# Commons research replay, 15 December 2026

Production source was 3975838a. SQLite reads used mode=ro. The protocol was committed before scoring. The historical exports remain operator-local.

| Question | Measured result | Decision |
|---|---|---|
| Can discussions be traced to approvals? | 92 distinct reviewed roots, 14 linked to a run (one root proposal row missing), 13 to an approval via proposal, goal, run or execution task. Two roots had completed checker leases with accepted verdicts. | Reuse exact lineage queries. A historical join establishes a relationship. Timestamps establish possible direction. |
| Do operational retries improve predictions of 14-day source retention? | Of 188 settled records, 110 resolved under the registered Git identity rule. Only one training outcome had matured before the cutoff. The 33 holdout PRs included four regressions and zero recorded pre-merge retries. Both Brier losses were 0.171717. All 78 excluded observations were survivors. An independent implementation reproduced the counts and scores. | Inconclusive. For a fresh pilot ingest the authoritative merge SHA and freeze an adequately mature cohort with exposure to retries. |
| Can context be reduced on exact-ID lookups? | Six known-ID questions, two paired local conditions. Both produced 24/24 correct field values. Inputs totalled 5,282 tokens with full records and 1,030 with projected evidence. Outputs totalled 219 each. | Use deterministic lookup for exact IDs. These data cannot establish performance on open-ended research. |
| Did the first successor improve? | One added instruction to calibrate claims against evidence, four claims from two traces. Parent 3/4, successor 2/4. Both withheld both unknown survival results. The successor also withheld both known goal states. A deterministic checker reproduced scoring. | Reject this variant for promotion. Reward correct assertion as well as appropriate abstention. |

## Two cases

The proposal-grounding test review had three replies and completed before the goal was created. Its run completed. The checker and security checker each recorded acceptance, and the query linked one approval. Historical source retention is unknown.

The panel-calibration mutation proposal had zero recorded review replies. Its goal had already failed before the thread opened. Its run was cancelled, two approvals linked, and no checker completed. The proposal carries an archival hygiene reference. A terminal proposal may therefore still have a pending historical review. Do not label its failure an effect of discussion.

## Reproduction

Use an authorized local copy of the production schema and a full Git checkout containing the pinned revision. For example, with sqlite3 supporting JSON output:

    sqlite3 -readonly -json "$SNAPSHOT" < lineage.sql > lineage.json
    sqlite3 -readonly -json "$SNAPSHOT" < observations.sql > observations.json
    python3 score.py observations.json
    sqlite3 -readonly -json "$SNAPSHOT" < discovery.sql

The discovery query selects at most one expired, unanswered thread per source family. These are historical leads. Check the current objective and eligibility before spending model time. On this snapshot only the message and improvement families yielded leads. The improvement lead is the already archived case above.

The two inference diagnostics used loopback Ollama with digest dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364. Their protocols, receipts and verifier are kept alongside the operator's frozen evidence. Both diagnostics used known cases and do not establish transfer, money saved or retained learning. No flags were enabled.
