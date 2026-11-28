# Restoring review coverage on fork PR #28

The incumbent for this experiment is the actual [625-byte skill from fork PR #28](https://github.com/xiaohei366/ember-rsi/tree/49cbb5c5fd3f1f58357672d4d18b78e631a28b7a/skills/team-pr-review). It contains the `terminal-trial-resource-cleanup` rule. The earlier organizer had removed the seed's `reported-outcome` rule. The maintainer requested its restoration. The organizer received the versioned seed text and its two route prefixes as a separate input. Both arms were evaluated from scratch on the new cohort.

## Result

The selector promoted the first candidate. Each arm detected two of the four confirmed defects and produced two unsupported findings. The selected skill grew by 899 bytes. The evaluator recorded two fresh SDK runs with the same comparison key. ARSI recorded 23 successful call receipts. [Measurements, routing and selector decision](trace.json)

| Replay PR | Incumbent hits / fixes | Selected hits / fixes | Incumbent noise | Selected noise |
| --- | ---: | ---: | ---: | ---: |
| #71 | 1/2 | 1/2 | 0 | 0 |
| #88 | 0/1 | 0/1 | 2 | 2 |
| #90 | 1/1 | 1/1 | 0 | 0 |
| All three | 2/4 | 2/4 | 2 | 2 |

The [selected index](selected-skill/SKILL.md) routes to three topics. `references/evidence.md` matches the seed byte for byte under both original prefixes. `references/trial-cleanup.md` matches the incumbent byte for byte. The new recovery rule comes from the November 17 session. It checks that in-place recovery preserves the experiment ID and leaves the failed attempt's status and diagnostics accessible. An explicit restart or fork can use a new ID. [New rule](selected-skill/references/experiment-recovery.md) · [Source note](../../inbox/2026-11-17/maintainer-aa9a6a516aeea1c9.md)

The candidate reviewer cited the recovery rule on #71 and #90. The judge attributed zero additional confirmed hits and zero excess noise to it. Both arms performed actual file reads and searches on every reviewed head. These measurements establish retention, use and non-regression on this cohort. General recall improvement remains unmeasured.

The 1,524-byte selected artifact was published to the existing [fork PR #28](https://github.com/xiaohei366/ember-rsi/pull/28) at [commit 8ac995c](https://github.com/xiaohei366/ember-rsi/commit/8ac995c661b35f46b7447dabedd8b31f713125db), directly atop `49cbb5c`. All four exported files matched the selected ARSI artifact and the Git blobs. The measurement-only run left the watermark at run `-03`. Successful publication advanced it to `-04`, and a subsequent invocation with the same inputs skipped optimization.

## Inputs and measurement

Three completed local Codex sessions from November 11, 13 and 17 provided six review hypotheses. The three distillation calls used Sol at `xhigh`. The read receipts covered all 15, 10 and 23 filtered messages respectively. Only normalized notes and aggregate read receipts are shared. Two historical fork PR shards (#19 and #20) and the maintainer request completed the organizer inputs. The cross-file classification rubric found a repair for #19 in `controller/review_comments.py`; #20 retained its unacted critique classification. The changed shard contents made both eligible under the local watermark. [Distillation receipts](distillation.json)

| Historical PR | Reviewed pre-fix head | Confirmed fixes |
| --- | --- | ---: |
| [ARSI #71](https://github.com/ARSI-LAB/ARSI/pull/71) | `7b0c02c2e357a119cc98470c8e045cf5fa2f7d31` | 2 |
| [ARSI #88](https://github.com/ARSI-LAB/ARSI/pull/88) | `48c3e6b61ad8dcceceaa5c8938397f90c232dc23` | 1 |
| [ARSI #90](https://github.com/ARSI-LAB/ARSI/pull/90) | `bade8aa3e19bad78386a76b475d0bd7966e6917b` | 1 |

The cohort was fixed before scoring either arm. The original #84 had no confirmed fix. During cohort construction #95 exceeded the classifier's evidence limit and #85 yielded no confirmed fix; neither entered scoring. The selected snapshots contain four confirmed fixes and zero labeled unacted critiques. The judge can still count unsupported findings and duplicates. Its unacted-critique branch has separate regression coverage. One additional hit on this cohort changes recall by 25 percentage points.

Reviewers received the full pre-fix diff and could list, read and search the stripped pre-fix working tree. The later fix, the classified threads and the judge's data stayed outside the file tool. Both arms used `gpt-6.2-sol`, `xhigh`, the same trusted prompt, judge and independent zero-tolerance gates for recall and noise. `application.skill` enforced the file, line and byte limits.

## Historical rejection

Run `cc-memory-fork-20261128-02` remains part of the record. Its 2,427-byte candidate tied the seed's recall and added three noisy findings across three PRs. The independent noise gate blocked publication. The earlier cohort, reviewer context and incumbent differ from this experiment, so the two runs have separate baselines. [Original run history](../cc-memory-fork-20261128-03/attempts.json)
