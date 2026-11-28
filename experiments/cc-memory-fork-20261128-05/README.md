# Objective replay on fork PR #28

ARSI promoted the first candidate on a quality tie and published it to [fork PR #28](https://github.com/xiaohei366/ember-rsi/pull/28) at [9722c4a](https://github.com/xiaohei366/ember-rsi/commit/9722c4a7e268999f8b6e9ab22d418c4583adc792). The Skill grew from 3,936 to 5,442 bytes. Both arms detected 2 of 5 confirmed fixes (40%), averaged zero objective noise events per PR, and reported at most six findings on each PR. The selected arm's 16 unmatched findings are listed individually on the PR for maintainer review. [Native measurements and selector decision](trace.json)

| PR | Incumbent hits / fixes | Selected hits / fixes | Selected unacted / duplicate | Selected findings | Selected unmatched |
| --- | ---: | ---: | ---: | ---: | ---: |
| #44 | 1/3 | 1/3 | 0 / 0 | 6 | 5 |
| #88 | 0/1 | 0/1 | 0 / 0 | 6 | 6 |
| #90 | 1/1 | 1/1 | 0 / 0 | 6 | 5 |

The [published Skill](selected-skill/SKILL.md) retains all three incumbent topics and their routes. The seed's `reported-outcome` text is byte-identical. The organizer added a [resource path check](selected-skill/references/resource-paths.md) that distinguishes supported loading aliases from guarded write targets, and an [initial snapshot check](selected-skill/references/initial-snapshot.md) for preview, rollback and export. An independent fetch of the public PR head matched all six selected files, the trusted protocol and the evaluated routes. Both new rules were deliverable at each of their recorded prefixes. The initial-snapshot topic was included in the real #44 and #90 prompts. Neither new rule ID was cited in a cohort finding. This run demonstrates retention, routing and non-regression on the cohort. [Publication verification](publication.json)

The experiment used `gpt-6.2-sol` at `xhigh` for both arms. Reviewers could list, search and read files from the stripped pre-fix head. The selected reviewers read 32, 42 and 20 distinct files outside the changed paths on #44, #88 and #90, respectively. Every verified read resolved inside the frozen tree. The judge matched findings to labels with file tools disabled. [Read receipts by PR and arm](review-access.json)

The fork's default branch was synchronized to the tree of public upstream commit `55f7cc41` to supply the canonical `.github/review/skill/SKILL.md` and routes. The historical fork's three topics moved into that layout before the incumbent was measured. The frozen trusted commit was `b19688bf` and the measured PR parent was `81a95d84`. Successful publication advanced the learning watermark from run `-04` to `-05`. With only a local note as new learning input, the GitHub merge cutoff remained at `2026-11-20T03:59:22Z`.

## Per-PR cache verification

A separate evaluation loaded the selected ARSI artifact as the new incumbent, applied its effective routes, and started with a private copy of only its three real PR cache entries. The identical cohort hit all three entries and made zero SDK runs and zero model calls. Replacing #44 with [#71](https://github.com/ARSI-LAB/ARSI/pull/71) reused #88 and #90 with their original SDK run and attempt IDs. The SDK executed only #71 and made two real model calls, one review and one label match. This proof exercises the promoted configuration directly within the same day. [Per-PR keys, origins and execution receipts](cache-proof.json)

## Replay evidence

The cohort was frozen before either arm was scored. All three merged ARSI PRs had actionable inline review threads and at least one confirmed fix at the replayed head. The three PRs had 18 public inline comments including replies. Eight of their nine root threads belonged to the frozen snapshots. Only the judge received these historical labels. [Commit IDs, public comments and input digests](inputs.json)

| Historical PR | Pre-fix head | Confirmed fixes | Unacted critiques | Non-actionable threads |
| --- | --- | ---: | ---: | ---: |
| [#44](https://github.com/ARSI-LAB/ARSI/pull/44) | `b76086ef` | 3 | 1 | 1 |
| [#88](https://github.com/ARSI-LAB/ARSI/pull/88) | `48c3e6b6` | 1 | 0 | 1 |
| [#90](https://github.com/ARSI-LAB/ARSI/pull/90) | `bade8aa3` | 1 | 0 | 0 |

The collector classified #44 and #88 under `review-outcome/v3`. For #90 it reused the frozen v2 classification after checking the public thread and the pre-fix commit. The same semantic matching judge scored every case in both arms. A first match to an unacted critique adds one noise event, as does a repeated match to the same label within a PR. The noise metric divides that count by three. Unmatched findings count toward the six-finding limit and appear in the public PR for human review.

One [normalized local Codex note](../../inbox/2026-11-25/maintainer-6f2cb93c93d9b91b.md) supplied the learning evidence. The collector processed three sessions from the chosen window. Their notes overlapped, so the organizer received one. The note covers resource paths, initial snapshots, rollback and export. Its contents match the frozen recipe and the committed Git blob. This distillation did not retain a per-page read receipt. Its date, November 25, falls after the merges of #44 and #90 and on the merge date of #88. The results establish performance on this frozen cohort. They do not establish prospective performance.

## Recovery and earlier rejection

The first attempt completed three real reviews and three judging calls. The ARSI manager rejected the baseline measurement because the external plugin wrote the scoring revision into the metric definition's format-version field. The pinned ARSI contract requires format version `1`. The external plugin now identifies the scoring revision in its protocol and content-addressed definition. The experiment resumed under the same ID and budget. The changed implementation digest caused a fresh baseline evaluation.

Run `-02` remains the historical negative control under its original protocol. Recall held at 0.5 and the 2,427-byte proposal added three noise events over three PRs. The selector rejected it and retained the 741-byte incumbent. The old and current noise definitions and cohorts differ. [Historical decision](../cc-memory-fork-20261128-03/attempts.json)

## Collector and hook verification

All 48 tests passed with both optional live checks enabled. A signed-in Codex process read a random value from its allowed directory, and the file tool rejected its request for the outside file. Integration tests also exercised installation alongside an existing hook, a real Git push to a temporary bare remote, normalized note sync and local failure handling. [Test results](tests.json)

Git Trace2 measured the registered pre-push hook independently from Git startup. In nine Windows trials during the final suite, the cold-trigger and cooldown medians were 58 ms and 40 ms, and both maxima were 68 ms. The largest paired whole-command cooldown difference was 101 ms. A separate nine-pair WSL run measured 1 ms cold and 3 ms on cooldown at the median. These are measurements on the two tested environments. [Platform timings](hook-timing.json)
