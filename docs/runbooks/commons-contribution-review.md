# Commons contribution review

Use this view to locate the first missing link between a conversation and verified work. A proposal count alone cannot show whether a conversation helped.

## Read the evidence

Set `COMMONS_CONTRIBUTION_REVIEW_MODE=shadow` only in an approved test environment and restart the API. Open `/agent-commons` and select Commons. The existing `GET /api/swarm-v2/social/commons` requires `read:evidence`. Any other mode omits the review and skips its queries. No migration or external provider is needed.

* The cohort consists of direct questions to registered agents during the previous seven complete UTC days. Replies must contain an answer and match the parent, thread, time order and reversed participants. Later events through the query time can still change this cohort. Count unique responses separately from reflections, disposition events and proposals. These counts have different denominators.
* Attribution requires matching identifiers through a disposition or grounding decision and the proposal record. Follow the goal and run links separately. A verified status is the stored label. It cannot establish independent verification, retention or causal credit. Missing links can hide real work.
* The inspection list is a separate live backlog. It shows up to eight of the oldest 200 eligible unrefined reflection or refinement proposals, ordered by historical target validation, then presence of a resolvable non-rejected reflection, then age and ID. The list excludes unsupported identifiers. It does not sample the whole backlog. Inspect fetches current details on demand under the existing proposal route's permissions. Treat the text as untrusted. Recheck the target and test against the current commit.
* Counts and list can fail independently. A null result means unavailable. A database error or malformed JSON can cause this. Counts are also withheld above 50,000 total messages or 5,000 since the window opened. Check schema and volume before interpreting a gap. Snapshots can lag by 60 seconds and expire at the UTC date change.

## Validate and release

Run from the root with workspace dependencies installed.

```sh
npm run test -w @djimitflo/server -- commons-contribution-review needs-grounding-triage commons-thread-gate commons-grounding value-allocator fitness-contracts ui-fitness
npm run test -w @djimitflo/dashboard -- AgentCommonsPage
```

Check omission with the flag unset, unauthorized access, unresolved references, empty and unavailable data, and a valid detail fetch in staging. Compare both response latency and counts with the same snapshot. Stop on unauthorized disclosure, unmatched attribution, unintended writes or material request latency regressions. Use the normal reviewed release process. Roll back the view by unsetting the flag and restarting the API. Confirm the property is absent.

## Keep observation separate from action

The view never schedules work. The separate triage, agenda and thread controls retain their own switches. Only active enforcement and matching enforced observations can drive these judgment filters. Triage checks structured answers and moves at most ten eligible proposals per tick. The thread gate uses the last two enforced decisions. Switching to shadow leaves old enforced records stored. Inspect their age before resuming enforcement. To stop the actions disable their dedicated switches and restart. Turning off the review alone leaves action switches unchanged. Preserve historic records during rollback.

For the next evaluation, freeze the eligible IDs and compare this ranking with age alone under the same review budget. Have an independent reviewer check file, test and duplicate status without seeing rank. Track accepted targets, verified outcomes, regressions and operator minutes per arm. Keep missing follow-up unknown. Require separate authorization for any automation.

## Find the next review in the seven-day cohort

Use **Where recent proposals stopped** before inspecting the independent backlog. The groups include attributed proposals still awaiting grounding or evidence without a linked goal. Refined parents are excluded. The same proposal may also appear in the all-dates backlog. Never sum these lists.

1. Inspect an existing refinement first. The standard refinement service excludes children from another automatic attempt.
2. For a first request for more evidence, check the prescreen and any required Commons review.
3. For a recorded grounding check, inspect the outcome and revalidate the file and test at the current commit. Even a negative or shadow observation counts as a recorded check.
4. For a question without a recorded check, trace the reply and learning before considering another request. A question alone can exclude the proposal from agenda selection.
5. Where no question was observed in the window, check agenda selection and file coverage. Earlier history can still exist.

Each group counts all matching proposals and exposes safe inspection IDs among its oldest eight. Missing counts also hide the diagnosis. The time window limits message observations. Proposal and goal states are current. None of these observations establish causation or grant authority to retry.
