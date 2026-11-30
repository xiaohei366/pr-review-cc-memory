# PR review cc-memory

This project runs a daily ARSI experiment that learns a review skill from completed Codex sessions and merged GitHub review threads. An independent replay compares the incumbent and proposed skills on three historical PRs before an update reaches a human reviewer.

![PR review knowledge-loop architecture](docs/images/review-memory-architecture.png)

The [latest fork experiment](experiments/cc-memory-fork-20261128-05/README.md) published two learned rules to fork PR #28 and retained all three incumbent topics. Both arms found two of five confirmed fixes with zero objective noise events and a maximum of six findings per PR. The [previous experiment](experiments/cc-memory-fork-20261128-04/README.md) restored the evidence seed. The [earlier rejection](experiments/cc-memory-fork-20261128-03/attempts.json) records the high-noise proposal that the selector blocked under the original rubric.

## Start a run

Install Git, GitHub CLI, the Codex CLI and Node 24. Sign in with `gh auth login` and `codex login`. Use the pnpm version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm test
node scripts/collect-codex-notes.mjs --repo /work/ember-rsi --handle maintainer --inbox inbox
```

The collector reads user and assistant messages from completed Codex sessions for the target repository. It removes injected system blocks, redacts the conversation locally, and gives the distiller read-only access to a temporary directory containing that one conversation. The distiller can page through long sessions. The team Git inbox receives validated, normalized Markdown notes. Run `node scripts/sync-notes.mjs --inbox inbox --remote <team-git-url> --branch main` to append the notes to the team repository. The hub reads the committed notes.

Use a local clone containing the historical PR commits. The target fork's default branch must include the [ARSI review Skill](https://github.com/ARSI-LAB/ARSI/blob/fdc043df06916245a26401b4ccf9815efdaddb6b/.github/review/skill/SKILL.md) and its `.github/review/context-routes.json`. Bring an existing automation branch up to that layout before using it as the incumbent. The following command runs the hub on a fork and opens or updates its skill PR after a successful selection.

```sh
node scripts/run-daily-hub.mjs --repo /work/ember-rsi --target YOUR_ACCOUNT/ember-rsi --history ARSI-LAB/ARSI --pull-team --publish
```

`--history` chooses the repository supplying merged replay PRs. Learning-side GitHub records and the skill PR come from `--target`. Use `--pins` for comma-separated replay PR numbers, `--training-pins` for specific learning PRs, and `--training-before` for an exclusive chronological cutoff. Omit `--publish` for a measurement-only run. To reuse a prepared input set, pass `--prepared`. The hub stores its local results under `.rsi/cc-memory` and the runtime records under `.rsi/`. An interrupted ARSI run can be resumed with the same inputs and `--id ID --resume`. When using a custom GitHub CLI location, set `GH_PATH` to its executable.

For each target, the hub remembers which GitHub PRs have supplied learning evidence and which have supplied held-out cases. It also checks merge commits across fork aliases. A later day can repeat a replay in the same role. A pin that would move an earlier learning PR into the replay set is rejected. Each new run freezes its GitHub collection metadata alongside its recipe.

### Trusted review inputs

Each run pins the target's default-branch SHA and the incumbent SHA in `source.json`. The default branch supplies the review protocol, `AGENTS.md`, route table and repository guides. An open automation PR can supply the incumbent's learned topics. Both replay arms use the candidate's `SKILL.md` as their single review entry and use the full set of changed paths to load the matching guides and existing files under `.github/review/skill/references/`.

The organizer preserves the trusted frontmatter and protocol. It can add a `## Team review knowledge` section with topic links and literal file paths or directory prefixes. On promotion, the hub publishes the selected Skill and the corresponding path-to-topic rows in `.github/review/context-routes.json` in one commit. Existing maintainer routes are preserved. After merge, the ARSI Worker and local review pick up those topics from their trusted baseline.

The bundled [evidence topic](.github/review/skill/references/evidence.md) retains the original `reported-outcome` rule. Its [seed routes](.github/review/context-routes.json) cover `src/runtime/` and `src/contracts/models/`. Pass `--restore-seed-topic evidence` to propose this rule explicitly if the target lost it. The fork's current Skill remains the measured incumbent. Publication checks the restored text and its effective routing.

When migrating an open Skill PR from the old layout, carry its learned references into `.github/review/skill/references/`, record their path mappings in the target route table, and preserve the default branch's review protocol. Remeasure this tree under a fresh run ID before publishing.

Reviewers and session distillers have paginated file listing, reading and literal search over the prepared directory. The Codex process starts in an empty directory with a read-only permissions profile. A local MCP server exposes the prepared text snapshot. Git credentials, command execution and repository scripts are outside this interface. The judge and GitHub thread classifier receive their supplied evidence without the file tools.

## What gets measured

1. The hub selects three distinct merged PRs. Each reviewed snapshot must have at least one actionable inline review comment that started a thread. A confirmed fix counts toward recall. An unacted critique supplies a noise example. General PR discussion, approvals and replies alone do not qualify a PR. Automatic selection skips ineligible PRs and continues looking. If the window yields fewer than three, collection stops. A rejected `--pins` entry or `--prepared` case is identified by its PR number.
2. Use `--require-confirmed` to require a confirmed fix in every replay PR. This retains unacted critiques from the same reviewed snapshot. Both arms see the same patch and a read-only tree of the reviewed head before the fix. The reviewer can look up callers, contracts and neighboring files at the diff's right-side line numbers. The judge matches findings to historical labels by meaning. SDK measurements record routed documents, rule IDs, source digests and verdicts. Each PR has its own cache entry tied to the reviewed commits, labels, delivered prompt, model settings, evaluator implementation and Skill. A sliding window evaluates only cache misses.
3. The ARSI policy analyzes the learning shards in parallel. The built-in organizer receives their proposals and an empty evidence-reference array. The target validates the Markdown skill tree. On regression, the selector returns rule-level feedback for another bounded round.
4. Promotion requires independent recall and noise gates. The finding limit for each PR is `min(12, max(3, ceil((added + deleted) / 250)))`. Git counts text lines across the full pre-fix diff with rename detection disabled. Binary contents add zero lines. For example, 750 changed lines allow 3 findings, 751 allow 4, and 3,000 allow 12. A clean review can return zero. The selector rejects the candidate if any PR exceeds its limit and gives the organizer the observed counts, limits and rule contributions. On a quality tie the skill can grow within the application limits. The organizer preserves valid rules and prunes obsolete, duplicate or noisy ones. The selected tree is written to `arsi/update-pr-review-skill` for human merge. Its PR description lists unmatched findings for maintainer review. An existing open PR supplies the next incumbent. A publishing run acknowledges its evidence after successful promotion or an explicit organizer `no-change`. A final rejected candidate leaves the evidence eligible for retry.
5. To inspect transfer to a different fork PR after publication, run `node scripts/verify-published-skill.mjs --run .rsi/cc-memory/runs/ID --probe-pr NUMBER`. It checks the actual published bytes and records application evidence separately from the selection metrics.

For an optimizer change after a rejected experiment, use `--prepared --repeat-of PREVIOUS_ID --id NEW_ID` to run a controlled comparison. The hub verifies the original source digest, replay cohort and target head before the repeat. The previous decision and daily watermark are retained. Use `node scripts/export-experiment.mjs --id ID` for a shareable metric and call timeline. `node scripts/audit-run.mjs --id ID` summarizes the native agent tool receipts.

The default model is `gpt-6.2-sol` with `xhigh` reasoning. Set `CC_MEMORY_MODEL` and `CC_MEMORY_EFFORT` before starting a run to override them. Codex controls sampling on its native CLI. Model output can vary between runs. Noise is the sum of first matches to unacted critiques and repeated matches to the same label, divided by the number of PRs. Unmatched findings count toward the same per-PR limit as matched findings. Three PRs provide a regression check on this cohort. More claims about daily review quality require additional held-out days.

The recipe bounds elapsed time, ARSI operations, evaluations and consolidation rounds. Native Codex turns may contain multiple provider requests. ARSI rejects a hard `modelCalls` limit on this backend. SDK replay calls and native agent turn receipts remain separately inspectable.

## Optional local pre-push collection

To collect from a development checkout on push, run the installer from this project. Supply the team inbox Git remote and the handle used for your notes.

```sh
node scripts/install-pre-push.mjs --repo /path/to/development-checkout --handle my-handle --remote git@github.com:my-team/review-inbox.git
```

The installer enables collection only for the configured checkout. It keeps the existing hooks and their exit decisions. The new hook closes its input and output, starts a detached worker, and returns while collection is still running. The worker uses the usual session filters, redaction and note validation, then syncs the private inbox to the configured team remote. Git operations from the worker suppress recursive collection.

By default a worker distills up to 20 eligible sessions and waits six hours between attempts, including failed attempts. Use `--limit`, `--interval-minutes`, `--branch` (default `main`), or `--sessions` to override those settings. Concurrent pushes share a local lock. The installer prints its state directory inside the Git directory. Removing its `enabled` file pauses collection until the installer runs again. `worker.log` records start, completion counts, or the failing stage and available error code. Check this log to confirm delivery.

To disable collection and remove its registration, run the following command. Queued workers check the switch before collecting and again before syncing.

```sh
node scripts/install-pre-push.mjs --repo /path/to/development-checkout --uninstall
```

## Operations

Schedule the collector and inbox sync on participating developer machines. Schedule one hub invocation with `--pull-team --publish` on the maintainer machine after collection. The deployment owner chooses the schedule, target repository, and local credential storage. Review and merge the generated skill PR on the target repository to activate it.

Use `pnpm exec arsi --plugin-dir src/arsi-plugin show ID` to inspect an experiment, or `pnpm exec arsi --plugin-dir src/arsi-plugin dashboard` to inspect its trace. ARSI owns candidates, measurements, decisions and checkpoints. The evaluator extension is registered using its own `patch.yaml`. Framework Memory and Reflection are disabled in the daily recipe.
