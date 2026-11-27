# Learning a trial-cleanup review rule from local Codex sessions

On 2026-11-28 the ARSI selector promoted a 625-byte skill after a replay of three historical pull requests. It tied the 741-byte seed on recall and noise. The new rule asks reviewers to inspect trial-owned temporary files, images and volumes on terminal paths. It allows separate retention for required evidence and shared caches. Its source is a [distilled November 18 session](../../inbox/2026-11-18/maintainer-7a5f480a0b92d0b1.md). The fork received the selected artifact in [skill PR #28](https://github.com/xiaohei366/ember-rsi/pull/28).

## Learning and evaluation inputs

Three completed local Codex sessions dated November 18–20 contributed five review hypotheses. Two merged fork PRs supplied the other learning shards. Each analyzer received one shard and the incumbent skill. The organizer received the proposals. The three historical replay PRs came from the parent repository because the fork had only two eligible merged PRs with inline reviews. The GitHub learning cutoff was `2026-11-20T03:59:22Z`. [Fork #19](https://github.com/xiaohei366/ember-rsi/pull/19) · [Fork #20](https://github.com/xiaohei366/ember-rsi/pull/20)

Each replay used the pre-fix patch, a read-only copy of the base revision, excerpts from changed base files, the frozen fork reviewer prompt and `gpt-6.2-sol` with `xhigh` reasoning. The reviewer received only the skill documents routed for its changed paths. Subsequent patches and classified thread outcomes informed a separate judge. Both quality gates used zero tolerance. Native Codex CLI controlled sampling, so repeated model calls can vary.

| Held-out PR | Confirmed defects | Seed hits | Selected hits | Seed noise | Selected noise |
| --- | ---: | ---: | ---: | ---: | ---: |
| [ARSI #84](https://github.com/ARSI-LAB/ARSI/pull/84) | 0 | 0 | 0 | 0 | 0 |
| [ARSI #88](https://github.com/ARSI-LAB/ARSI/pull/88) | 1 | 0 | 0 | 0 | 0 |
| [ARSI #90](https://github.com/ARSI-LAB/ARSI/pull/90) | 1 | 1 | 1 | 0 | 0 |

Both skills recalled one of two confirmed defects and averaged zero noise findings per PR. The tie favored the smaller bundle, a reduction of 116 bytes (15.7%). This cohort leaves one known defect undetected. It provides no estimate of a change in recall on future PRs. [Per-case scores and ARSI decision](trace.json) · [Selected skill](selected-skill/SKILL.md)

## Experiment history

| Run | Result |
| --- | --- |
| `cc-memory-fork-20261128-01` | Measured the seed on all three PRs. Native Codex then rejected a model-call ceiling it could not enforce. Subsequent runs retained time, operation, evaluation and round limits. |
| `cc-memory-fork-20261128-02` | Reused the frozen baseline. The 2,427-byte candidate scored the same recall but added three noise findings. The selector rejected it. A second organizer turn proposed no change. |
| `cc-memory-fork-20261128-03` | The optimizer received more specific instructions about compactness and unattributed noise. With the same inputs, judge and gates, it proposed the 625-byte skill in one round. The baseline came from the original SDK run and the candidate received a fresh replay on all three PRs. |

The last experiment recorded 21 successful ARSI call receipts. The native Dashboard returned the selected candidate and served the experiment details and index over HTTP. The native agent records cover five analyzer turns and one organizer turn. The audit matched the organizer's read of both empty measurement projections, and matched the shard reads for two of the five analyzers. Some compound commands were outside the audit parser's coverage. [Prior attempts](attempts.json) · [Native tool audit](audit.json)

## Fork publication and continuity

The automation branch holds the selected file tree at `49cbb5c5fd3f1f58357672d4d18b78e631a28b7a`. Initially, the branch push succeeded and the GitHub CLI's subsequent parent-organization lookup denied access. Retrying publication through the fork REST endpoint recovered the existing commit and created a single PR. Replaying the same prepared inputs after the watermark advanced printed `No new learning evidence.` [Published skill tree](https://github.com/xiaohei366/ember-rsi/tree/49cbb5c5fd3f1f58357672d4d18b78e631a28b7a/skills/team-pr-review)

## Independent fork reviews

Each probe fetched the published head from GitHub and checked every skill file against the selected ARSI artifact. Fresh Codex reviewers received either the published skill or the original seed, the same frozen system prompt and the same independent PR patch. They recorded any rule they used together with an exact source line. The probe required a changed rule, a matching quote in that rule and a valid diff anchor before sending the claim to a separate Codex judge. The first result for each PR was retained. These reviews did not enter the historical selection scores.

The preselected ordinary fork PR changed checkpoint naming outside `src/runtime/manager/`. Both reviewers loaded only `SKILL.md`. Neither received the trial-cleanup topic, so this natural case yielded no evidence of applying the new rule. [Fork PR #21](https://github.com/xiaohei366/ember-rsi/pull/21)

A separate, unmerged fixture exercised the routed path. Running its success and failure branches produced durable JSON receipts in both cases. The success branch removed its scratch directory. The failure branch left one directory containing `input.txt`. The published skill and the seed both identified the early return at line 30. The published skill also used its explicit retention exception to explain why the sibling JSON receipt at line 13 should survive cleanup. The seed reviewer did not record that distinction. The independent judge confirmed both rule applications against the cited lines. An unmentioned distinction in the control does not count as a false positive. The fixture PR was closed after verification. [Fork PR #29](https://github.com/xiaohei366/ember-rsi/pull/29) · [Fixture source](https://github.com/xiaohei366/ember-rsi/blob/183495e7db87ee90e2702bccff640ed8e8b79e24/src/runtime/manager/trial-receipt-fixture.mjs#L13-L36) · [Downstream receipts](downstream.json)

The fork skill PR remains open for human review. These probes consumed its branch read-only with the verification runner. Activation in a production GitHub Action remains a maintainer decision.

## Inspect the recorded run

The aggregate trace, earlier attempts and downstream receipts above can be read directly from Git. On the experiment workstation the native Dashboard reads the private local ARSI database. Open the experiment with the following commands from the showcase checkout.

```sh
pnpm exec arsi --plugin-dir src/arsi-plugin show cc-memory-fork-20261128-03
pnpm exec arsi --plugin-dir src/arsi-plugin dashboard
```

To rebuild the original GitHub replay inputs in a fresh checkout, run the collector with the same pins and cutoffs. The three committed local notes are available in `inbox/`. A new experiment may have a different incumbent or model output. A fresh clone contains the portable records linked above. The native Dashboard needs the local `.rsi/` data from the machine that ran the experiment.

```sh
node scripts/collect-github.mjs --repo /work/ember-rsi --github ARSI-LAB/ARSI --training-github xiaohei366/ember-rsi --pins 84,88,90 --training-pins 19,20 --training-before 2026-11-20T03:59:22Z --before 2026-11-27T17:00:00Z
```
