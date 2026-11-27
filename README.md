# PR review cc-memory

This project runs a daily ARSI experiment that learns a review skill from completed Codex sessions and merged GitHub review threads. An independent replay compares the incumbent and proposed skills on three historical PRs before an update reaches a human reviewer.

The [fork experiment and dashboard trace](experiments/cc-memory-fork-20261128-03/README.md) record a rejected candidate, a subsequent promotion and the published review skill.

## Start a run

Install Git, GitHub CLI, the Codex CLI and Node 24. Sign in with `gh auth login` and `codex login`. Use the pnpm version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm test
node scripts/collect-codex-notes.mjs --repo /work/ember-rsi --handle maintainer --inbox inbox
```

The collector filters completed sessions by repository, redacts local evidence, and pre-distills it with Codex. Only normalized Markdown notes belong in the team's Git inbox. Keep raw sessions, GitHub classification inputs, held-out cases and ARSI state local. Run `node scripts/sync-notes.mjs --inbox inbox --remote <team-git-url> --branch main` to append the notes to the team repository. The hub reads the committed notes.

Use a local clone containing the historical PR commits. The hub uses the live review system prompt from the target branch and reads the incumbent under `skills/team-pr-review/`. On first use it falls back to the seed in this project. The following command runs the hub on a fork and opens or updates its skill PR after a successful selection.

```sh
node scripts/run-daily-hub.mjs --repo /work/ember-rsi --target YOUR_ACCOUNT/ember-rsi --history ARSI-LAB/ARSI --pull-team --publish
```

`--history` chooses the repository supplying merged replay PRs. Learning-side GitHub records and the skill PR come from `--target`. Use `--pins` for comma-separated replay PR numbers, `--training-pins` for specific learning PRs, and `--training-before` for an exclusive chronological cutoff. Omit `--publish` for a measurement-only run. To reuse a prepared input set, pass `--prepared`. The hub stores its local results under `.rsi/cc-memory` and the runtime records under `.rsi/`. An interrupted ARSI run can be resumed with the same inputs and `--id ID --resume`. When using a custom GitHub CLI location, set `GH_PATH` to its executable.

For each target, the hub remembers which GitHub PRs have supplied learning evidence and which have supplied held-out cases. It also checks merge commits across fork aliases. A later day can repeat a replay in the same role. A pin that would move an earlier learning PR into the replay set is rejected. Each new run freezes its GitHub collection metadata alongside its recipe.

## What gets measured

1. The hub selects a three-PR cohort and classifies review threads against subsequent changes on the reviewed path. Actionable fixes count toward recall. Unacted critiques are noise examples. Non-actionable conversation is excluded.
2. The baseline and candidates use the same Codex model, reasoning effort, trusted prompt, pre-fix patch, base revision, rubric and cohort. The reviewer receives selected skill topics and base context without the later fix or the judge's labels. SDK measurements record routed documents, rule IDs, source digests and verdicts. Results are cached by comparison conditions and skill digest.
3. The ARSI policy analyzes the learning shards in parallel. The built-in organizer receives their proposals and an empty evidence-reference array. The target validates the Markdown skill tree. On regression, the selector returns rule-level feedback for another bounded round.
4. Promotion requires independent recall and noise gates. An exact quality tie favors the smaller skill. The new tree is written to `arsi/update-pr-review-skill` for human merge. An existing open PR supplies the next incumbent. A completed publishing run advances the local evidence watermark. A day with no new learning input skips optimization.
5. To inspect transfer to a different fork PR after publication, run `node scripts/verify-published-skill.mjs --run .rsi/cc-memory/runs/ID --probe-pr NUMBER`. It checks the actual published bytes and records application evidence separately from the selection metrics.

For an optimizer change after a rejected experiment, use `--prepared --repeat-of PREVIOUS_ID --id NEW_ID` to run a controlled comparison. The hub verifies the original source digest, replay cohort and target head before the repeat. The previous decision and daily watermark are retained. Use `node scripts/export-experiment.mjs --id ID` for a shareable metric and call timeline. `node scripts/audit-run.mjs --id ID` summarizes the native agent tool receipts.

Sol uses `gpt-6.2-sol` with `xhigh` reasoning. Codex controls sampling on its native CLI. Model output can vary between runs. Noise is counted per PR and includes unsupported new findings as well as unacted or duplicate critiques. Three PRs provide a regression check on this cohort. More claims about daily review quality require additional held-out days.

The recipe bounds elapsed time, ARSI operations, evaluations and consolidation rounds. Native Codex turns may contain multiple provider requests. ARSI rejects a hard `modelCalls` limit on this backend. SDK replay calls and native agent turn receipts remain separately inspectable.

## Operations

Schedule the collector and inbox sync on participating developer machines. Schedule one hub invocation with `--pull-team --publish` on the maintainer machine after collection. The deployment owner chooses the schedule, target repository, and local credential storage. Review and merge the generated skill PR on the target repository to activate it.

Use `pnpm exec arsi --plugin-dir src/arsi-plugin show ID` to inspect an experiment, or `pnpm exec arsi --plugin-dir src/arsi-plugin dashboard` to inspect its trace. ARSI owns candidates, measurements, decisions and checkpoints. The evaluator extension is registered using its own `patch.yaml`. Framework Memory and Reflection are disabled in the daily recipe.
