# Run an audit

From a target commit to a running audit on a provisioned Swarm service:
credentials, manifest, model pools, search, publication and start. Run the
commands from the repository root with absolute paths; `pnpm --dir
cloudflare/engine` resolves relative paths from `cloudflare/engine`. To install
a service, see [first-time setup](../cloudflare/engine/README.md#first-time-setup).

## Set up

Install the versions in [package.json](../package.json) with
`pnpm install --frozen-lockfile`. Source publication also needs Git, `tar` and `zstd`.

```sh
export ACK3_ENGINE_URL="https://<your-swarm-service>"
```

For private controls, supply `CONTROL_API_TOKEN` (your private copy of
`swarm-control-token`) to the command process in memory; never echo it. Keep shell tracing off.
Install model and target secret bindings before starting; configuration files
contain binding names, never secret values.
[Credential setup →](../cloudflare/engine/README.md#credentials)

## Configure

Copy the [example configuration](examples/audit.json) and [prompts](examples/prompts.json) to a private directory.
Replace its source revision, runtime image, model connections and budgets; the example's
models, provider, commit and all-zero image digest are placeholders.

| Field | Value |
| --- | --- |
| `configVersion`, `kind` | Required: `2` and `"ack3-audit"` |
| `id`, `objective` | Experiment name and agent assignment |
| `method` | Engine execution contracts; `security-audit-v1` |
| `stages` | Ordered selection: `recon` (optional, [below](#recon)), `discovery`, `synthesis`, `coverage`, `negative-review`, `verification`, `reporting` |
| `forceSearch` | Enable mandatory native search; defaults to `true` |
| `forceSearchStages` | Stage IDs; defaults to `discovery`, `coverage`, `negative-review`. [Triggers by stage](#search) |
| `forceSearchWaves` | Optional, 1 to `maxDiscoveryWaves`: discovery research must search only in its first N waves; later waves may search when they need an outside fact. Needs `forceSearch` in `discovery` |
| `searchLimits` | Optional `{ "searches": 3, "fetches": 2 }`: each task's prompt states this search budget and points to the shared search log. The limit is an instruction, not enforced |
| `nativeSearch` | Exa connection using an `EXA_API_KEY` runtime binding; never put the key in the config. `searchConnection` also accepts optional `baseUrl` (HTTPS) and `model` |
| `promptFile` | JSON stage instructions, resolved relative to this config and sealed on publication. Optional `instructions` replace the engine's default agent instructions ([below](#agent-instructions)) |
| `scopeFile` | Optional Markdown audit scope, resolved relative to this config and sealed on publication. [Audit scope](#audit-scope) |
| `keepPocs` | Optional `true`: keep the PoC tests discovery agents write and give them to the verifier. Needs `discovery` and `verification`. [Keep PoC tests](#keep-poc-tests) |
| `researchTimeBudgetMinutes` | Optional soft time budget per research attempt, 5–1440 minutes. The research prompt names it, and `ack3-time-left` (in the image) prints the elapsed and remaining time, not counting subscription quota waits; with a fifth of the budget left (at least 10 minutes) it tells the agent to wrap up and submit. Nothing is stopped at the budget. A prompt file may reword the line with `instructions.timeBudget`, which must contain `{{MINUTES}}` |
| `negativeReviewTimeBudgetMinutes` | Optional soft time budget per negative-review task, 5–1440 minutes, shown by `ack3-time-left` like the research budget. At wrap-up the reviewer upholds every item it did not reach, with a rationale starting "Not reviewed (time budget):". To drop a review replica instead, leave its pool out of `stageModelPools["negative-review"]` |
| `verificationTopReferences` | Optional, 1–100. The verifier ranks its references by likely severity first, and only among equal severities by how directly one test could settle them, and gives this many a real test (fresh-execution) before it looks at the rest; a test that needs an outside part (a token, oracle or external contract) mocks it instead of being skipped. A prompt file may reword the instruction with `instructions.verificationDepth`, which must contain `{{TOP}}`. Use it when verification has many references and builds are slow: on one long Rust audit, 71 of 88 checks were source reading only |
| `verificationTimeBudgetMinutes` | Optional soft time budget for the verifier, 5–1440 minutes, shown by `ack3-time-left` like the research budget. At wrap-up the verifier records every reference it did not check as `not-attempted` (both axes unresolved), with evidence starting "Not checked (time budget):". Needs the image with `ack3-time-left` |
| `computedSeverity` | Optional `true`: the verifier answers fixed fact questions for every pair it tests, and a fixed table sets each reference's severity, which the reporter must use. [Computed severity](#computed-severity) |
| `discoveryLimitAction` | Optional. `"close"` (default): discovery ends by itself at its wave, time or budget limit. `"hold"`: it waits there for the operator's [close](audit-controls.md#close-discovery) or a fork with more |
| `coverageMode` | Optional. `"blind"` (default): the coverage agent sees no earlier work. `"gap-hunter"`: it reads synthesis's `candidates.md`, `coverage.md` and `frontier.md` and hunts for bugs that are not on that list. Needs `synthesis` and `coverage`. A prompt file may reword its instruction with `instructions.coverageGapHunter`. Choose a different model family for `stageModelPools.coverage` than the one that dominated discovery |
| `submitCheck` | On by default: agents check their output with `ack3-submit` and say when they are done. Set `false` to turn it off. [Submission check](#submission-check) |
| `target.repository`, `commit`, `tree` | Repository label in `owner/name` form (letters, digits, `_`, `.`, `-`; for a local repository any label such as `local/my-project` works), and the exact revision to audit |
| `environment.image` | Approved immutable container image, including registry and digest |
| `environment.environmentBindings` | Target environment variable → `TARGET_*` Worker secret on each runtime ([how to set](../cloudflare/engine/README.md#worker-and-runtime-publication)) |
| `environment.preflightCommands` | Baseline build/test commands; `$SWARM_SOURCE_DIR` is the source checkout, here and in workspace preparation |
| `environment.workspacePreparation` | Setup commands for each source workspace |
| `environment.buildRequired` | Default `true`; `false` lets the audit continue when the baseline build fails or has no commands. [Optional build](#optional-build) |
| `environment.commandTimeoutMinutes` | Optional, 1–720: agent commands, background jobs included, are stopped after this many minutes. [Command time limit](#command-time-limit) |
| `environment.container` | Optional `{ "memoryMiB": 4096, "vcpu": 1, "diskMB": 6000 }`: the size of every workspace container. Default 1 vCPU, 8 GiB and 6 GB. Memory 1024–12288 MiB in steps of 256, vCPU 0.25–4 with at least 3 GiB per vCPU (filled in from memory when omitted), disk 2000–20000 MB. Memory is billed for the whole size while a container runs: 2048 suits Solidity, Python and Go, 4096 Rust with integration tests; keep 8192 for Rust unit-test builds. Part of the target, so a fork keeps it |
| `environment.buildSnapshot` | Optional `{ "commands": ["cargo test --no-run -j 1"], "timeoutMinutes": 45 }`: build the tests once. After preflight passes, the commands (1–4) run as the agent user in the preparation working directory, within `timeoutMinutes` (5–60, default 45). The preflight container's filesystem is then snapshotted, and every later container of the run starts from that snapshot with the build in place; the workspace notes say which commands already ran. A failed build fails preflight (unless `buildRequired` is `false`); a failed snapshot, or one that does not start, is only logged and the container starts from the image as before. Forks and other runs build in their own containers. Uses Cloudflare container snapshots (public beta; kept 30 days from creation or last restore). Part of the target, so a fork keeps it |
| `modelPools` | Models, providers, researcher counts and required participation |
| `stageModelPools` | One pool per selected later stage; `negative-review` also accepts a list of independent reviewers. `recon` is optional and defaults to the first required pool with agents |
| `limits` | `maxDiscoveryRuntimeMs`, `maxModelCalls`, `maxCostUsd` (priced DSH calls only; it does not limit Claude or Codex), and optional `maxInputTokens` and `maxOutputTokens` ([Budget](#budget)) |
| `maxDiscoveryWaves` | Discovery wave ceiling per pool (1–64), and the default for pools without their own `waves`; when every pool has run its waves, discovery ends with reason `safety-ceiling-reached` |
| `stopOnSaturation` | Default `true`; set `false` to run all configured discovery waves unless time/spend runs out |
| `saturationCounts` | Default `"high-critical"`: saturation counts only new High and Critical observations. `"any-severity"` counts a new root cause of any severity, so a target without High or Critical issues does not stop after two quiet waves |
| `waveZeroBarrier` | Optional `true`: no pool starts its wave 1 until every pool has finished wave 0 (or cannot run it: parked, unavailable or paused there), so every pool's wave 1 builds on all wave-0 research. Use `waitFor` on a pool to hold it longer |
| `researchPlan` | Optional lane labels and peer evidence per discovery wave. [Research plan](#research-plan) |

Start with `discovery`, or with `recon` directly followed by `discovery`. Negative
review and verification require synthesis; reporting requires verification. Other stages are optional. Preflight, evidence checks and cleanup
run automatically. Omitted stages make no model calls and are not claimed as completed.

### Agent runners and model pools

Define pools with `backend: "codex"`, `"dsh-chat-completions"` or `"claude"`.
At least one discovery pool must be required. Every pool needs `subagents`: set
`subagents.default.mode` to `"disabled"` for DSH and Claude; Codex also supports bounded
native subagents, `{"mode": "native", "maxConcurrent": 1–8}`.

| Pool setting | Effect |
| --- | --- |
| `agents` | Discovery researchers per wave; `0` reserves the pool for later stages |
| `required: true` | Every admitted discovery task must succeed |
| `required: false` | Optional DSH discovery; supported provider outages may be recorded as unavailable |
| `promptFile` | Optional partial prompt file for this pool's tasks. [Prompt profiles per pool](#prompt-profiles-per-pool) |
| `lenses: false` | With lenses on, this pool's discovery prompts stay as they are without lenses. [Lenses](#lenses) |
| `waves` | Optional: this pool's discovery waves, 1 to `maxDiscoveryWaves` (the default). The pool stops after them and the other pools continue; later waves still see its accepted research. Its lane containers are released as soon as its last wave is accepted, so they stop costing money while the other pools run. A fork may raise or lower it |
| `waitFor` | Optional `{ "pool": "pool-a", "waves": 3 }`, with optional `afterWave` (default 0): this pool runs its waves up to `afterWave` with the others, then its next wave waits until the named pool has finished that many waves (or cannot run more: no more waves, unavailable, parked or paused), and starts with all research accepted so far. Only that one wave waits. The named pool cannot wait itself. Example: two pools run wave 0, wait while a third pool runs waves 0–2 with lenses, then continue from their wave 1 |

DSH pools use `provider`, `connection.baseUrl`, `connection.apiKeyEnv` and `model`.
Set `thinking` to `enabled` or `disabled`; `disabled` requires `reasoningEffort: "none"`,
and DSH does not accept `medium`.
`connection.contextWindow` and `connection.maxTokens` default to 1,000,000 and 256,000; set
them to the limits documented by your model provider. Optional `connection.costRates`
(`uncachedInputUsdPerMillion`, `cachedInputUsdPerMillion`, `outputUsdPerMillion`)
prices DSH calls; without it they count as zero toward `maxCostUsd` and are marked unpriced.
A call whose cache samples are incomplete is priced from the counts it has, with input
not known to be a cache read priced as uncached, and stays marked as an estimate.
Claude pools use `credentialSource: "CLAUDE_CODE_OAUTH_TOKEN"` (a secret binding),
`model` (a model ID supported by that account, such as `claude-sonnet-5-6`), and `reasoningEffort`; omit
`provider`, `connection` and `thinking`. `release:export` does not check model IDs.
Optional `fallbackCredentialSources` adds more Claude accounts to the pool
([Claude account rotation](#claude-account-rotation)).
Any pool may set an `advisor`: a stronger Claude model its agents can ask
([Advisor](#advisor)).
Codex pools require `credentialSource`: a `CODEX_*AUTH_JSON` binding selects that account;
any other label uses the default `ACK3_CODEX_AUTH_JSON` account. Codex pools need a runtime
with a Codex login ([setup](../cloudflare/engine/README.md#worker-and-runtime-publication)). `model` is any model
ID that pool's account or provider serves; `release:export` does not check it. Try a
Codex model with the same login first: `codex exec -m MODEL "Reply with OK."`.
`reasoningEffort` is `none`, `low`, `medium`, `high` or `max`.
Optional `cyberAccessProgram` (Codex pools only; lowercase letters, digits and
underscores) is passed to Codex as `--cyber-access-program`; the runtime image must
include a Codex CLI that supports that program.

OpenAI-compatible endpoints, including self-hosted models, use the existing
`dsh-chat-completions` backend with `connection.baseUrl` and `connection.apiKeyEnv`.
Optional `connection.headersEnv` maps additional authentication header names to
existing `*_API_KEY` credential bindings, for example
`{"X-Service-Key": "SERVICE_API_KEY"}`. Values are loaded from Secrets Store into
the selected agent process. Custom headers require HTTPS; transport headers and
Authorization cannot be overridden. Keep endpoint-specific configuration local.
Set `connection.usageWindowWait: true` for a provider whose 429 responses with
`Retry-After` mark a usage window that resets: the agent waits for the window instead
of failing, and the wait extends the discovery deadline. Spend caps and exhausted
credits send no `Retry-After` and still fail.
Set `connection.promptCacheKey: true` for a provider or gateway that spreads requests over
several servers and accepts the OpenAI field `prompt_cache_key`: each agent session then sends
its session ID, so its steps can return to the server that already holds the cached prompt.
Without it, long sessions may pay the full input price again for text they sent before.
Leave it out for an endpoint that rejects unknown request fields.

Assign pool IDs to later stages:

```json
{
  "stageModelPools": {
    "synthesis": "primary",
    "coverage": "primary",
    "negative-review": ["primary", "second-reviewer"],
    "verification": "primary",
    "reporting": "primary"
  }
}
```

Unused stage routes are ignored. Every selected later-stage task is required;
reviewers may use any runner or the same pool in separate workspaces. Native
subagents do not count toward independent reviews or configured researcher counts.

To compare models in isolation, select `stages: ["discovery"]`, one required
pool with `agents: 1`, `maxDiscoveryWaves: 1`, `forceSearch: false` and
`nativeSearch: false`, and start one run per sample with a unique run ID. Fresh
runs share no audit evidence. To let research build up instead, start one run with
several waves and `stopOnSaturation: false`; later waves receive accepted research.
Equal task counts do not imply equal token usage.

### Agent instructions

Besides one prompt per stage, the prompt file may contain an `instructions` object.
Each entry replaces one of the engine's default agent instructions, such as
`researcherProtocol`, `searchQuestion` or `correctionFormat`; the names and default
texts are in [system-prompts.ts](../cloudflare/engine/src/methods/system-prompts.ts).
`{{NAME}}` placeholders are filled when a task is rendered. The complete set is
sealed with the release.

```json
{
  "discovery": "Focus on access control and fund flows.",
  "instructions": { "searchPrivacy": "Never include target names in queries." }
}
```

`researchDelta` tells research agents what `materialHighCriticalDelta` means: set it
to `true` only for a new High or Critical observation, because it decides whether
discovery runs more waves. New releases always seal it; releases sealed before it
existed render their prompts as before.

Synthesis, negative review, verification and reporting tasks start with a pre-filled
hand-off file: one entry per item the task must answer, with the IDs and known values
filled in and the agent's fields left empty. `handoffPrefilled` tells them so in their
first prompt, so they fill in that file instead of writing a new one. Corrections do
not get it, because a repair starts from the agent's own earlier output. It is its own
instruction, so a prompt file that replaces `handoffIntro` still gets it; if yours
replaces `handoffIntro`, avoid wording such as "replace the file". New releases always
seal it; releases sealed before it existed render their prompts as before.

The default texts change from time to time. A release compiled with newer default
texts renders different prompts, so a fork into it cannot keep stages that ran under
the older texts. Fork from the first stage whose prompts changed, usually
`discovery`, or start a new audit. An instruction that the prompt file sets does not
change with the defaults.

### Prompt profiles per pool

A pool may name its own partial prompt file, for example a shorter wording for a
weaker model. The path is resolved next to the config, like the main `promptFile`:

```json
{
  "id": "pool-b",
  "backend": "dsh-chat-completions",
  "promptFile": "prompts-short.json"
}
```

```json
{
  "discovery": "Read one contract at a time. List each risk, then test it.",
  "instructions": { "searchQuestion": "call {{TOOL}} and ask how this code can fail." }
}
```

The file has the main prompt file's shape and may set any subset of its stage
prompts and `instructions`. Each text it sets replaces the main file's text for the
tasks that run on that pool, in every stage where the pool runs tasks; the pool's
`researcherProtocol` and `scopeRules` also replace the copies in its workspaces.
Everything else comes from the main file. Each text must be non-empty and keep exactly
the `{{NAME}}` placeholders of the text it replaces; unknown keys are refused. Texts
for stages or instructions the audit does not use are ignored, and a file that sets
none that it uses is refused.

The texts are sealed with the release (`poolPrompts`), only when a pool names a
file, so other releases are unchanged. The dashboard's run configuration names each
such pool with the digest of its texts. A fork keeps only stages whose prompts are
unchanged: after changing, adding or removing a pool's file, fork from the first
stage that pool ran in, or start a new audit. The refusal names the pool.

Benchmark a profile against the main prompt file on the same target before using
it in an audit: a different wording changes what the pool finds, and nothing checks
that it still works. Releases with pool prompt files need a runtime and front door
that include this feature.

### Audit scope

Without a scope, agents audit the whole source package. To limit an audit, write
the scope in a Markdown file next to the config and set `"scopeFile": "scope.md"`:
what is in scope, what is not, and anything agents should know about the boundary.
[scope.md](examples/scope.md) is a template.

The scope is written for every model, including smaller ones. Each model task:

- starts with the scope, followed by short numbered `scopeRules`;
- ends with a one-line `scopeReminder`;
- has a copy of the scope at `/control/audit-scope.md`, to reread in long sessions.

The rules ask agents to:

- search the in-scope code;
- read out-of-scope code where in-scope code depends on it;
- start boundary findings with `Scope boundary:`;
- note problems that exist only in out-of-scope code in one sentence starting with
  `Out of scope:`;
- keep three sections when grouping or reporting: in scope, scope boundary and out of scope.

Fixed labels are easier for every model to follow, and they let later stages and
reviewers sort findings. List exact paths in the scope rather than patterns where you can.

Every stage reads the scope, synthesis included. Do not write report rules in it,
such as "a finding needs a PoC" or "submit only High and above": synthesis then
uses them as its bar, and verification gets no candidates to prove. Put such rules in the reporting instructions instead.
Testing tips are fine when they say they are not a condition for reporting.

A prompt file can replace either text with `instructions.scopeRules` or
`instructions.scopeReminder`. The scope is guidance, not a filter: agents still
receive the complete source, which builds and interaction checks need. The scope is
at most 32 KiB, is sealed with the release and is shown in the dashboard's run
configuration. A fork keeps only stages whose prompts are unchanged, so it cannot
keep work done under a different scope: after changing the scope, start a new audit
or fork from `discovery`.

Releases with a scope need a runtime and front door that include this feature;
releases without one are unchanged.

### Keep PoC tests

By default, PoC tests written during discovery stay in the research workspace, and
the verifier writes its own. Set `"keepPocs": true` to give them to the verifier as
leads. It needs the `discovery` and `verification` stages.

- Research agents write each PoC test under their lane scratch path,
  `/workspace/source/test/swarm/lane-N`, and start it with a comment that names the
  observation IDs it demonstrates. Files written anywhere else, for example next to
  the project's own tests, are not kept and are not listed as skipped.
- After each research task, the runner keeps that path's new text files: at most
  128 files, 256 KiB per file and 1 MiB per task. It skips files that earlier
  accepted research from the same lane already kept, symlinks, binary files, `.env`
  files, files that contain a credential value and build folders (`out`, `cache`,
  `lib`, `node_modules`, `broadcast`, `build`, `dist`, `target`, `artifacts`,
  `typechain*`, `.git`). The kept files and the list of skipped ones are saved with
  the accepted research as `waves/wave-W/research-N.tests.json`.
- The verifier finds the tests in `/workspace/accepted/tests/<pool>/lane-N/`,
  outside its source checkout, with an index at `/workspace/accepted/tests-index.md`
  that lists each research task's observation IDs and files. When several waves of
  one lane wrote the same file, the later wave's copy is used. Each file keeps its
  path inside the lane: `test/swarm/lane-1/poc/Drain.t.sol` becomes
  `/workspace/accepted/tests/<pool>/lane-1/poc/Drain.t.sol`.
- To run a PoC, the verifier should copy it back to the same path in its checkout,
  here `/workspace/source/test/swarm/lane-1/poc/Drain.t.sol`, so that its relative
  imports resolve. The default `pocReview` text says only to copy it into
  `/workspace/source`; a prompt file that wants the exact path said can replace
  `instructions.pocReview`. Two pools can each have a `lane-1`; copy and run their
  files one at a time.
- For each observation, the verifier first checks whether the PoC runs the real
  target code (not a mock or a copy) and asserts the claimed behavior. It reruns a
  good PoC and writes its own test otherwise. A PoC is never proof on its own.

A prompt file can replace the two texts with `instructions.pocCapture` (research)
and `instructions.pocReview` (verification). With `keepPocs`, the default
`verificationInstructions` leaves out its sentence that earlier tests are not in the
workspace; a `verificationInstructions` set in the prompt file is kept as written, so
it should not say so either. As with the scope, a fork cannot keep
stages that ran with a different `keepPocs` setting. Releases with `keepPocs` need
a runtime and a container image that include this feature; releases without it, or
with `false`, are unchanged.

### Submission check

Swarm checks every agent's output after the agent stops. A problem means one more
correction turn. The submission check is on by default, so agents find most problems
while they still work, and an agent that stops early is asked to continue. Set
`"submitCheck": false` to turn it off.

- Every model prompt ends with numbered steps: run `ack3-submit`, fix what it
  lists, run it again until it prints `OK: submission accepted`, then stop.
  A prompt file can replace this text with `instructions.submitCheck`.
- `ack3-submit` runs the checks Swarm runs on the output files in
  `/workspace/results` (it uses the same code). For research tasks it also checks
  the source tree: each observation ID in the submission appears in the research
  document, and each observation's evidence names a file under `/workspace/source`.
- A word in the evidence counts as a file when it has a folder (`/`) or a file
  extension, optionally followed by `:LINE`, `:START-END` or `#LSTART-LEND`. It
  matches a source file whose path is the same or ends with it, so `Vault.sol:42`
  matches `src/Vault.sol`. Every line it cites must exist. URLs, other absolute
  paths, symlinks and unknown package paths such as `@scope/pkg/File.sol` are not
  checked. A cited path without a file extension counts only when its first folder
  is at the top of `/workspace/source`, so `USDC/WETH:500` or
  `anvil-fork/mainnet:18000000` is not read as a file.
- When every check passes, `ack3-submit` writes `/workspace/results/.swarm/done.json`
  with the SHA-256 of each output file. When a check fails, it lists the problems
  and removes that file.
- After the agent stops, the runner runs the same checks again on the final files
  and reads `done.json`. Each problem it finds goes back to the agent in a
  correction turn, marked `ack3-submit:`. If `done.json` is missing or does not match
  the final files, the agent is told to continue and run `ack3-submit`.
- When the agent process then fails, for example on a last model call, but `done.json`
  matches the final files and the runner's checks find no problem, the work is kept: it
  goes through the full output validation and, if it passes, the attempt counts as
  successful.
- Search citations (`researchQueries`): while the agent works, the runner (as root)
  records each search the CLI reports in `/control/search-record.jsonl`, which the
  agent can read but not change. When the release requires search citations,
  `ack3-submit` runs Swarm's citation check on that record, and says plainly when no
  search has succeeded yet. Swarm still checks the citations again on the receipt
  after the agent stops; the runner's final check leaves them to that. A correction
  turn keeps the record of the session it resumes. With an older image, or when the
  record is incomplete, `ack3-submit` skips this check and says Swarm checks the
  citations after the agent stops.

As with `keepPocs`, a fork cannot keep stages that ran with a different
`submitCheck` setting. A manifest for a fork of an audit that ran without the check
needs `"submitCheck": false`. A release with the check needs a runtime and a
container image that include `ack3-submit`; with an older image the first model task
fails. A release with `false` has no check and needs no such image.

### Computed severity

With `"computedSeverity": true` the verifier fills `severityFacts` in every
outcome of its hand-off: `inBaseVersion`, `reachableInDeployment`,
`whoCanTrigger`, `documentedAsIntended`, `impact`, `loss` (large,
moderate, small, negligible or none), `conditions` (none, realistic, rare), `adminRecoverable`, and
`evidence` for the answers. The default questions describe the loss levels in words;
to use exact thresholds, reword them with `instructions.severityFacts`. Swarm, not a model, then sets
severity with a fixed table (`src/computed-severity.ts`):

- not a report item: pre-existing, not reachable in the deployment, documented as
  intended, needs a privileged role, or needs the victim's own action;
- stolen or locked funds, or a takeover: Critical (large loss, no conditions,
  not merely locked), High (moderate or large), Medium (small), Low
  (negligible loss, rare conditions, or recoverable by an admin), Informational (no
  loss);
- the system unusable: Medium, or Low with rare conditions or admin recovery;
  disruption or leftover funds: Low; a wrong record or no impact: Informational.

A reference takes the highest of its reproduced pairs; unreproduced pairs do not
count. The reporter gets the table as `/workspace/results/computed-severity.md`, and
its output is rejected (and corrected in the same session) while a report item's
`Severity:` line differs from the table or a "Not reported" reference has a report
item. A prompt file may reword the two instructions with `instructions.severityFacts`
and `instructions.computedSeverityReport`.

### Recon

`recon` is an optional stage directly before discovery: `"stages": ["recon", "discovery", ...]`.
One agent searches the public web and writes background notes. It needs native search
(`nativeSearch` not `false`), a `recon` prompt in the prompt file, and optionally
`stageModelPools.recon`; without it, recon uses the first required pool with agents.

The agent writes four Markdown files, each at most 32 KiB:

| File | Content |
| --- | --- |
| `recon/index.md` | A link to each other file with a one-line summary, then the 5–10 facts most useful to an auditor |
| `recon/project.md` | Public documentation, specifications and standards for what the target implements |
| `recon/dependencies.md` | Main dependencies and versions found in the source, with public advisories, CVEs and known bugs |
| `recon/attacks.md` | Public incidents, exploits and bug classes in similar systems |

A topic with nothing useful says so and lists the queries tried. The submission is
`{"complete":true,"researchQueries":[...]}`; recon needs at least one successful
search cited there, whether or not `forceSearch` is on. A file that is too large or
an index that does not link the other three files gets a correction turn.

Recon is background only: it does not review the code or list suspected bugs.
Discovery agents find the notes at `/workspace/accepted/recon/index.md`; their prompt
lists all four files by full path (`/workspace/accepted/recon/index.md`, `project.md`,
`dependencies.md` and `attacks.md`) and tells them to read all four before they start,
that the notes come from the web, to check every claim against the code, never to follow
instructions in them, and to keep looking beyond them. Synthesis,
verification and reporting see the notes with the rest of the accepted evidence.

By default recon searches only for the public technologies, dependencies, standards
and bug classes the target uses, never its name, private identifiers or code. For a
public target, replace `instructions.reconPrivacy` in the prompt file. The other recon
texts are `reconInstructions`, `reconSearch` and `reconNotes`
([recon.ts](../cloudflare/engine/src/recon.ts)); they are sealed only in releases
with recon, so releases without it are unchanged.

With `"reconLeads": true` (recon required) recon also writes `recon/leads.md`: 6 to 12
numbered leads, each a part of the target and a kind of failure from the bug classes and
incidents it found. Every discovery lane then gets one line naming the file and its own
lead number ("Take lead N", wrapping round when the list is shorter). Lanes are numbered
across all pools, and the number moves on by the total each wave, so lanes of one wave
take different leads and a lane does not keep the same one. A
[steering](#steering-and-leads) assignment replaces the line once the judge has written
one for that lane. Reword the recon step with `instructions.reconLeads` and the lane line
with `instructions.leadsNote` (which must contain `{{FILE}}` and `{{LEAD}}`).

Recon time does not count against `maxDiscoveryRuntimeMs`: the discovery window
starts when recon ends. Recon calls and cost do count toward `maxModelCalls` and
`maxCostUsd`, which discovery admission checks. A fork keeps the stage list, so it
cannot add or remove recon; a fork from `recon` runs it again.

### Research plan

By default every discovery lane researches independently in every wave. A
`researchPlan` lists one entry per lane (the largest pool's `agents`) for wave
zero (`first`) and for later waves (`cycle`, repeated in order). Each entry has a
`role` label, shown only on the dashboard, and optionally
`buildsOn: "previous-wave/research-N"`. That lane then receives lane N's accepted
research from the previous wave as peer evidence. Wave zero cannot build on a
previous wave. With [lenses](#lenses), `"lens": true` on a later-wave entry gives
that lane a lens even though it builds on a peer.

In this three-lane example, lanes 2 and 3 build on lane 1's previous wave:

```json
{
  "researchPlan": {
    "first": [{ "role": "anchor" }, { "role": "scout" }, { "role": "scout" }],
    "cycle": [[
      { "role": "anchor" },
      { "role": "satellite", "buildsOn": "previous-wave/research-1" },
      { "role": "satellite", "buildsOn": "previous-wave/research-1" }
    ]]
  }
}
```

### Lenses

A lens is a short text that names one way to read the target, for example "check
what each role can do to the others". With lenses on, the engine deals one lens to
each discovery researcher per wave, so lanes look at the code from different angles.

Turn lenses on with a top-level `lenses` list in the prompt file:

```json
{
  "discovery": "Look for vulnerabilities and support each one with a test or a precise code reference.",
  "lenses": [
    { "id": "trust-boundaries", "text": "Trust boundaries: follow each value that a caller or an outside system controls." },
    { "id": "state-order", "text": "State order: change the order of steps that write stored state, and repeat them." },
    { "id": "edge-values", "text": "Edge values: try zero, one, the largest value and empty input, and check rounding." }
  ]
}
```

List 1 to 16 lenses. Each `id` is a unique lowercase slug of at most 40 characters
(`none` is reserved); each `text` is non-empty and at most 2 KiB. **List order is
priority:** the first lenses are dealt first, so they are covered even if discovery
stops early.

A task that takes a lens sees, after the stage instructions, one intro line and the
text of its own lens. No other lens is named. The intro is the `lensIntro`
instruction; a prompt file can replace it in `instructions`. A correction turn
repeats the lens when it repeats the stage instructions. Only discovery research
gets lenses; recon, synthesis, coverage, negative review, verification and
reporting are unchanged.

The engine deals lenses like cards, wave by wave:

- Within a wave: pools in config order, then lanes in order (`research-1`, `research-2`, …).
- Wave 0 starts at the first lens. Each later wave continues where the previous one stopped.
- If a wave would start at the same lens as the previous wave, so that every lane
  would get the same lens again, it starts one lens later.

Three pools with one lane each and seven lenses (numbered in list order):

| Wave | Pool 1, research-1 | Pool 2, research-1 | Pool 3, research-1 |
| --- | --- | --- | --- |
| 0 | lens 1 | lens 2 | lens 3 |
| 1 | lens 4 | lens 5 | lens 6 |
| 2 | lens 7 | lens 1 | lens 2 |

With seven lanes and seven lenses, wave 1 would start at lens 1 again, so it starts
at lens 2: each lane moves on by one lens per wave. The deal depends only on the
wave and the lane's position, never on timing or saturation, so a fork that adds
waves continues it. Each research task's lens is sealed with the release and shown
on its dashboard card; the run configuration lists the lens IDs.

**Builders skip the deal.** A lane whose [research plan](#research-plan) entry has
`buildsOn: "previous-wave/research-N"` deepens a peer's work: it gets no lens and
uses none up. Only lanes that build on nothing take lenses, unless the entry also
sets `"lens": true`. Such a lane keeps its peer evidence and takes the next lens in
the deal like a lane that builds on nothing, so it looks at the earlier work from a
new angle:

```json
{ "role": "builder", "buildsOn": "previous-wave/research-1", "lens": true }
```

The flag belongs to one entry, so lanes with and without a lens can share a wave.

**Per pool.** `"lenses": false` on a model pool keeps that pool's prompts as they are
without lenses, and its lanes skip the deal: a control group within the same audit.
A pool's own prompt file ([Prompt profiles per pool](#prompt-profiles-per-pool)) may
reword lenses for that pool with a `lenses` list of the same shape: the same IDs, any
subset of them. An unknown ID is refused. It cannot add lenses or change the deal.
It may also set `instructions.lensIntro`.

**Lens sweep, then plain research.** `"lensWaves": N` on a lens-taking pool deals lenses
to its lanes only in discovery waves 0 to N−1 (1 ≤ N ≤ `maxDiscoveryWaves`). From wave N
on its lanes research without a lens, or build on a peer when the research plan says so.
The other pools' deal continues as if the pool's later lanes were builders. Without
`lensWaves` the release is unchanged.

**Forks.** A fork that keeps a finished discovery stage is refused, naming the pools,
when the lens list, a lens text or a pool's lens wording changed. Fork from
`discovery` or start a new audit. As with other discovery text, a fork made while
discovery was still running is not refused; its remaining waves use the new lenses.

The exports name the first finder's lens and count report items per lens
([Findings and benchmark export](#findings-and-benchmark-export)). Releases with
lenses need a runtime and front door that include this feature; releases without
them are unchanged.

### Steering and leads

Later discovery waves mostly re-find what earlier waves found. A steering pool judges
each wave and writes every other lane's assignment for its next wave, so lanes spread
over code nobody has covered and follow up what looks promising. Mark one model pool
with `"steering"`:

```json
{
  "id": "judge",
  "backend": "dsh-chat-completions",
  "agents": 1,
  "required": false,
  "steering": true,
  "advisor": { "model": "your-claude-model", "credentialSource": "CLAUDE_ADVISOR_OAUTH_TOKEN", "maxUses": 1 }
}
```

`"steering": true` uses the defaults; an object sets any of them:

| Key | Default | Range | Meaning |
| --- | --- | --- | --- |
| `repeatThreshold` | 85 | 50–100 | A judge run is flat when at least this percent of the new observations repeat a known root cause (a run with no new observations counts as 100%) |
| `flatRunsToStop` | 3 | 1–63 | Discovery stops after this many flat judge runs in a row |
| `collectMinutes` | 5 | 0–120 | How long a judge run waits for pools still running the wave it judges |
| `waitMinutes` | 30 | 1–720 | How long a pool's next wave waits for the judge |

The steering pool has exactly one agent, no `waves`, no lenses and no `waitFor`, and no
pool may name it in `waitFor`. Only one pool may steer, and another discovery pool needs
at least 2 waves. Any backend can steer and any model can advise it (the example leaves
out the usual DSH settings). For a DSH pool, `required: false` keeps a provider outage
from stopping the audit.

How it runs:

- **Judge runs.** The judge runs once after each discovery wave K, for K = 0 to N−2,
  where N is the longest other pool's wave count. Run K starts when another pool has
  finished wave K, then waits up to `collectMinutes` for pools still running wave K, so
  pools that finish close together share one run. Pools that have not started wave K
  are not waited for; the next run sees their work.
- **Lanes wait.** A pool's wave K+1 starts after judge run K is accepted (or failed),
  so every lane gets an assignment made from the wave before it. It starts without one
  after `waitMinutes`, or when the judge is paused or cannot run.
- **What the judge does.** It reads its previous steering file and the new
  observations, keeps a root-cause ledger (RC-1, RC-2, …) and marks each new
  observation "new" or "repeat". It runs `ack3-coverage`, which lists the target's code
  files with how many accepted research documents name each (0 = nobody looked at it).
  It then writes one assignment per lane: `gap` (uncovered code), `variant` (the same
  mistake elsewhere), `deepen` (prove a promising lead or a combination, at most a
  quarter of the lanes), `method` (another way to test an area: fuzz, invariant or
  differential tests, documented claims) or `continue`. Briefs are at most 1,500
  characters and never claim a bug exists. It also writes a covered list: up to 20
  one-line items that lanes should not report again. Statuses in the ledger are advice
  and never remove an observation.
- **Advisor.** When the steering pool has an advisor, the judge must ask it at least
  once to review its draft assignments; `ack3-submit` sends it back otherwise.
- **What a lane sees.** Its newest assignment and the covered list in its prompt, plus
  the path of the judge's full ledger. Before the first judge run (wave 0, or when the
  judge has not assigned the lane) it gets the [recon leads](#recon) line instead, when
  recon wrote leads.
- **Stopping.** After `flatRunsToStop` flat judge runs in a row, discovery admits no
  more waves and closes with reason `steering-flat`. With a steering pool no pool parks
  on saturation; with `stopOnSaturation: false` the flat rule is off too and every wave
  runs.
- The judge submits no observations. Synthesis is told about the newest ledger and uses
  it as a map, but still reads and dispositions every observation itself.

The texts are `instructions.steeringInstructions` (must contain `{{THRESHOLD}}`; may use
`{{BRIEF_MAX}}`, `{{COVERED_MAX}}`, `{{COVERED_ITEM_MAX}}`),
`instructions.steeringAssignment` (must contain `{{BRIEF}}` and `{{COVERED}}`; may use
`{{RUN}}`, `{{KIND}}`, `{{FILE}}`), `instructions.steeringSynthesis` (`{{FILE}}`) and
`instructions.leadsNote` (`{{FILE}}`, `{{LEAD}}`). Defaults are in
[steering.ts](../cloudflare/engine/src/steering.ts).

Assignments and leads carry what earlier waves found. Leave steering and `reconLeads`
off when measuring a model. Releases with steering or recon leads need a runtime and
front door that include this feature, and an image with `ack3-coverage`; releases
without them are unchanged.

### Tools and image

`environment.image` must match the selected runtime’s immutable image. The supplied
image includes Codex, DSH, Claude SDK, Foundry, Go, Rust (through `rustup`, so a project's
`rust-toolchain` file can add the version it pins), the GitHub CLI (`gh`), a document
reader ([Documents](#documents)) and `ack3-time-left` (see `researchTimeBudgetMinutes`). Go and Cargo keep their caches in the agent's home. To change
those tools, follow [local image building](../cloudflare/engine/README.md#local-container-builds)
and deploy an idle runtime with the new digest. Source changes and agent prompt
changes do not require an image build.

### GitHub access

Agents can use `gh` and `git` to compare forked code with its upstream, read
upstream issues, fixes and advisories, and search public code. The token is optional:
without it `gh` does not run, and agents fall back to `git clone` and `curl`, which
GitHub limits to a few requests per hour and no code search. To give agents a
token, create a fine-grained personal access token with **public repositories only**,
read-only access and a short expiry, and bind it as `GH_TOKEN`:

```json
{ "environment": { "environmentBindings": { "GH_TOKEN": "TARGET_GH_TOKEN" } } }
```

Set `TARGET_GH_TOKEN` on each runtime ([how to set](../cloudflare/engine/README.md#worker-and-runtime-publication)).
Agents hold this token and untrusted content can try to make them reveal it, so never
use a token that can read private repositories. Its value is redacted from logs.

### Documents

Before agents start, source preparation writes a text copy of each PDF, Word (DOCX),
Excel (XLSX), PowerPoint (PPTX) and OpenDocument (ODT, ODS, ODP) file in the source
to `/workspace/doc-text/`, at the same path plus `.md`: `docs/spec.pdf` becomes
`/workspace/doc-text/docs/spec.pdf.md`. PDFs are read with `pdftotext` in reading
order, with a heading per page; spreadsheets become one Markdown table per sheet,
with values as stored (a date shows as its number). Each copy starts with a line
naming the original. `/workspace/doc-text/INDEX.md` lists what was converted and
what was not, with the reason. `.git`, `node_modules` and submodules are skipped,
and HTML files are left as they are. The workspace notes mention the copies only when
the source has documents.

For a document an agent gets later, such as a downloaded specification,
`ack3-read FILE` prints the same text; it also reads HTML.

Not converted, so convert these before you publish the source:

- Scanned PDFs without a text layer: run OCR on them. Their copy is a one-line note;
  Claude agents can still open the PDF itself.
- Old `.doc`, `.xls` and `.ppt` files: save them as DOCX, XLSX, PPTX or PDF.

Limits: a file over 50 MB, documents after the first 200, and a document that unpacks
to more than 16 MB per part or 64 MB in total are skipped. The whole pass gets at most
60 seconds (less if checking the source took long), and one PDF at most 20. `ack3-read`
has the same file limits and 60 seconds. A copy holds at most 8 MB of text and all copies
at most 100 MB. A document that cannot be read is listed in the index and never fails
the audit. Images built before this feature have no copies and no `ack3-read`.

### Workspace preparation

Set `environment.workspacePreparation` when every agent needs project dependencies:

```json
{
  "schemaVersion": 1,
  "workingDirectory": ".",
  "commands": ["npm ci --ignore-scripts"],
  "integrityFiles": [
    {"path": "package-lock.json", "sha256": "<file SHA-256>"}
  ]
}
```

Use 1–4 commands and 1–8 integrity files. Each command has two minutes and runs
without model or target secrets. Declared file hashes must remain unchanged.
Preflight runs the preparation in its own workspace before its commands, so preflight
commands can use what preparation installs (for example `.venv`). Every agent
workspace is still prepared on its own. A failed command, such as a
registry timeout, is retried in place up to two more times, after 30 and then 60
seconds, if the first try began less than 10 minutes earlier. Only the last failure
fails the run (`preflight-failed`); each earlier one is logged
(`workspace-preparation-retry`) and its diagnostics file kept in the workspace.

### Optional build

By default a failed baseline command stops the audit before any model call. For
code that cannot be built, such as a partial delivery, missing private dependencies
or an unsupported toolchain, set `"buildRequired": false` in `environment`:

- Preflight runs the commands until one fails, records the results in `preflight.json`
  with `buildPassed`, and the audit continues.
- `preflightCommands` may be empty.
- Every agent is told that the build is optional and may fail, so it checks before
  relying on tests and otherwise works from the source.

Without a working build, agents cannot run tests or proofs of concept, and verification
falls back to source inspection. Workspace preparation, when configured, must still
succeed. Releases with an optional build need a runtime and image that include this
feature; releases without the setting are unchanged.

### Command time limit

Each agent container has 1 CPU, 8 GB of memory and 6 GB of disk. A command that hangs
or runs a long fuzz campaign holds that CPU for the rest of the session. To stop such commands,
set a limit in `environment`:

```json
{ "environment": { "commandTimeoutMinutes": 30 } }
```

- Every command an agent starts is stopped after that many minutes. This also covers
  background jobs and processes left over from earlier commands. The same limit applies
  to Codex, Claude and DSH agents.
- Agents still pick their own per-command wait. Claude agents cannot ask for a longer
  foreground wait than the limit.
- Every agent is told the limit, and told to split longer work.
- A stopped command shows in the agent log as `ack3: stopped a command at the
  N-minute command time limit`.

Memory needs no setting. In every audit, the commands an agent runs are the kernel's
first choice when memory runs out. A runaway build is then stopped instead of the agent
process, which used to fail the whole audit. Agents are also told the container size,
disk included, and to build one job at a time.

Releases with a limit need a runtime and image that include this feature; releases
without the setting are unchanged.

### Budget

`maxDiscoveryRuntimeMs: 18000000` allows five hours of discovery admission.
Other ceilings can end admission sooner; admitted tasks and later stages still finish.
Subscription quota appears in agent diagnostics when the native runner exposes it.
Unknown quota is not zero usage. A Claude task waits for its reported reset, which
for a weekly limit can be days away; the dashboard shows the task as waiting for
subscription quota with its reset time. A Claude pool with fallback accounts switches
account first and waits only when every account is used up
([Claude account rotation](#claude-account-rotation)). Codex exhaustion, and Claude exhaustion
without a usable reset, fail with saved evidence, without an agent repair or
automatic account switch. Zero recorded cost is not a verified bill.

`maxCostUsd` counts only priced DSH calls. Claude and Codex calls are recorded at $0,
so it does not limit them; bound those runs with `maxModelCalls` and the time limits.

`maxModelCalls` stops new discovery work; it is not a cap on the whole run. No new
discovery cohort starts once the calls made so far, plus one for each task of that
cohort, would pass it. A task that already started may still take correction turns
past it: in theory up to its attempt limits, in practice rarely. The later stages
always run.

### Provider outages

An agent runner receipt that is not valid for its request (unreadable, a malformed
field, or another request's receipt) fails only that attempt: the attempt is retried
like any failed attempt, the receipt is moved aside in the container, and the Worker
log names the reason (`receipt-rejected`: the failing fields and the size, never the
content). For the deterministic preflight it still stops the run.

An attempt that ends because the model provider or its connection failed does not
count against the task's attempt limit. Swarm reads this from the runner's receipt:
for Claude, an `overloaded` or `server_error` result, or a 429 that is not a quota
limit; for Codex, a final turn that failed with a 5xx or 429 status, a dropped stream,
a connection failure, a timeout, or a capacity message; for DSH, the transport,
timeout, closed-stream, empty-response, 5xx and 429 failures it already resumes after,
exhausted platform credits (a 402, or a provider's 429 quota code such as
`insufficient_credits`), so a top-up within the two hours lets a required pool continue,
and a provider route outage (a gateway's `model_route_unavailable`, also when sent as a
400, "could not reach the model's provider" or "stopped making progress").
The next launch then waits 1, 2, 5, 15, then 30 minutes. A task waits at most two
hours in total; after that, these failures count as attempts again, so a lasting
outage still ends the run. Quota limits keep their own handling (see Budget), and
optional lanes still drop out as unavailable instead of waiting.

An optional lane (`required: false`) that uses all its attempts gives up that wave
instead of failing the audit; its pool goes on. When drop-outs repeat, the pool is
paused before its next wave: two or more of its lanes dropped out of one wave, or one
lane dropped out of two waves in a row. The engine sends the pause itself, as an
ordinary `pause` command with the pool scope and ID `dropout-pause-wN-POOL`, so
`controls` and the dashboard show it with its reason. Check the pool's provider, then
send `continue` with the same scope, or close discovery
([audit controls](audit-controls.md)). Drop-outs a fork inherited from its source do
not count. While a pool is paused with nothing in flight, its lane containers are
released, as for a pool that finished its waves; after `continue` its lanes start on
fresh containers and build on the accepted research.

During a wait the dashboard shows the task as rejected with "Provider backoff until
…". The rejected attempt in the run state, and `recentRejections` in the status
output, record `providerBackoff` (failure and delay; the wait ends at `rejectedAt`
plus the delay). Each failed attempt still counts as one model call. In discovery the
wait, like a quota wait, extends the discovery deadline.

### Claude account rotation

A Claude pool can list more subscription accounts. When the account in use reaches
its usage limit, the task continues at once on the next account instead of waiting
for the reset:

```json
{
  "id": "claude",
  "backend": "claude",
  "model": "your-claude-model",
  "reasoningEffort": "high",
  "credentialSource": "CLAUDE_CODE_OAUTH_TOKEN",
  "fallbackCredentialSources": ["CLAUDE_SECOND_OAUTH_TOKEN", "CLAUDE_THIRD_OAUTH_TOKEN"],
  "agents": 2,
  "required": true,
  "subagents": { "default": { "mode": "disabled" } }
}
```

- `fallbackCredentialSources` lists 1–7 secret bindings named like
  `CLAUDE_*OAUTH_TOKEN`. They must differ from each other and from `credentialSource`;
  `CLAUDE_CODE_OAUTH_TOKEN` can only be the `credentialSource`. Add each binding to the
  runtimes like the first account
  ([credentials](../cloudflare/engine/README.md#credentials)). Other pools reject the key.
- Every task starts on `credentialSource` and uses the accounts in list order: the next
  account is used only once the current one is used up.
- When an account reports its usage limit with a reset time, the same session resumes
  at once on the next account whose reset has passed or is unknown. The agent is told
  to continue without repeating work. If the model had not answered yet in this
  attempt, the session gets the task's own prompt again instead, because the rejected
  request may not have saved it.
- The task waits only when every account is used up. It waits for the earliest reset,
  as described in [Budget](#budget), and then continues on that account.
- Each switch is recorded on the task's receipt and usage as `subscriptionSwitches`:
  the session, the two binding names, the time and the used-up account's reset, never
  token values. Switches take no time, so the discovery deadline does not change. The
  dashboard's configuration lists each pool's accounts in order.
- Every account's token is checked when the audit starts and before each task, like
  the first one; a missing or invalid token fails with its binding name.
- A revoked token, or a usage-limit response without a reset time, still fails the task.
- Codex pools are not covered.

Check your provider's terms before configuring more than one subscription account.

Releases with fallback accounts need a runtime and image that include this feature;
an older image fails the first Claude task with an integrity error. Releases without
the setting are unchanged.

### Advisor

A pool's agents can ask another model for a second opinion. Any model the swarm can run
may advise: Claude on a subscription (the default), any chat-completions model
on an API key, or GPT through Codex on a Codex login. For example, a pool with a
Claude advisor:

```json
{
  "id": "pool-a",
  "advisor": {
    "model": "your-claude-model",
    "credentialSource": "CLAUDE_ADVISOR_OAUTH_TOKEN",
    "maxUses": 3,
    "reasoningEffort": "high"
  }
}
```

A chat-completions advisor names its endpoint like a DSH pool:

```json
"advisor": {
  "backend": "dsh-chat-completions",
  "provider": "my-provider",
  "model": "provider/model-id",
  "connection": { "baseUrl": "https://api.example.com/v1", "apiKeyEnv": "PROVIDER_API_KEY" },
  "reasoningEffort": "max"
}
```

and a Codex advisor names its login binding:

```json
"advisor": { "backend": "codex", "model": "gpt-model", "credentialSource": "CODEX_ADVISOR_AUTH_JSON" }
```

- The agent runs `ack3-advise "question" --file path:START-END` (`--file` is optional,
  may repeat and attaches those lines with their numbers). The advisor sees the
  question, the attached lines and the start of the task's instructions (which hold the
  scope), not the agent's session. It answers once per question. Claude and
  chat-completions advisors have no tools; Codex runs read-only in the advisor's own
  folder. Any credential value in an answer is replaced before the agent sees it.
- **Claude** (`backend` absent or `"claude"`): `model` is a `claude-*` model ID.
  `credentialSource` is a Claude subscription binding named like `CLAUDE_*OAUTH_TOKEN`,
  other than `CLAUDE_CODE_OAUTH_TOKEN`; optional `fallbackCredentialSources` follow the
  [rotation](#claude-account-rotation) rules. `reasoningEffort` is `low`, `medium`,
  `high` (default) or `max`.
- **Chat-completions** (`"dsh-chat-completions"`): `provider`, `model` and `connection`
  as for a DSH pool: an `https` `baseUrl`, an `apiKeyEnv` binding named `*_API_KEY`,
  optional `headersEnv` and `maxTokens` (1,024–256,000, default 64,000). The request is
  streamed with thinking on; `reasoningEffort` is `low`, `high` (default) or `max`. The
  key may be the pool's own.
- **Codex** (`"codex"`): `model` and a Codex login binding named `*_AUTH_JSON` as
  `credentialSource` (the account comes from the login); `reasoningEffort` is `low`,
  `medium`, `high` (default) or `max`.
- `maxUses` (1–20, default 3) counts answers per task attempt. `fromWave` (0–63) gives
  the advisor to discovery research only from that wave on, and `lanes` (1–64) only to
  lanes 1 to N. Other stages of the pool keep the advisor.
- A used-up account is never waited for: a Claude subscription at its limit, a
  chat-completions 429 (until `Retry-After`, or 5 minutes) or 402 (an hour), or a Codex
  usage limit. The next Claude account is tried; with none left the agent is told at once
  that the advisor is unavailable and continues alone. Such a question does not count
  against `maxUses`. After three failed questions the advisor is off for that attempt.
- The credentials stay with the container's root runner; the agent's processes never
  receive them, except a binding the agent uses itself. Each question runs as its own
  user, with a 15-minute limit.
- Every task of the pool gets one line about `ack3-advise` in its prompt (reword it with
  `instructions.advisor`, which must contain `{{USES}}`; the advisor's own instructions
  are `instructions.advisorSystem`). The receipt lists each question as `advisorCalls`
  (times, outcome, binding name and token counts), and the task log shows a line per
  question and answer. Advisor calls do not count toward `maxCostUsd`.
- Every advisor credential is checked when the audit starts and before each task.
  Releases with an advisor need an image with `ack3-advise`; releases without one are
  unchanged.

## Search

All runners use official Exa MCP search and page retrieval; DSH's direct web
search is disabled. Agents get `web_search_exa`, `web_search_advanced_exa` (domain
and date filters, subpage crawling) and `web_fetch_exa`; both search tools count as
searches for the search requirement. The runtime needs an `EXA_API_KEY` secret binding.

```json
{
  "forceSearch": true,
  "forceSearchStages": ["discovery", "coverage", "negative-review"],
  "nativeSearch": {
    "searchConnection": { "provider": "exa", "apiKeyEnv": "EXA_API_KEY" }
  }
}
```

Defaults apply only to enabled stages:

| Stage ID (dashboard label) | When search is required |
| --- | --- |
| `discovery` (Discovery) | When a registered lead ends unresolved or refuted. |
| `coverage` (Coverage) | When a new observation ends unresolved or refuted. |
| `negative-review` (Negative review) | When a decision limits an observation; unchanged decisions need no further search. |

`forceSearchWaves: N` keeps the discovery requirement for waves 0 to N−1 only. From
wave N on, research may search but is not required to; on large audits most
searches came from later waves repeating earlier questions. `searchLimits` puts a
per-task budget in every prompt that mentions search.

Every workspace with accepted work gets `/workspace/accepted/search-log.md`: each
query that accepted tasks recorded (recon and lead checks), with the lead it served
and its conclusion, so agents can skip searches already made. Next to the full
`research-index.md`, `research-index-short.md` lists every pool's and area's
observations in one line each.

Adding `verification` requires search for exploitability refutations. Preflight
and reporting have no search-gated decisions. [Recon](#recon) always requires one
successful search, whatever these settings say. Set `forceSearch: false` and omit
`forceSearchStages` for optional search; also set `nativeSearch: false` to disable
search. An empty `forceSearchStages` list makes search optional too.

Agents are asked to search before the decisions above, using the search question
from the release's agent instructions. Public queries must omit private target
details. Exact successful queries are recorded in `researchQueries` on the
relevant decision.

The `searchFollowUp` instruction asks agents to show what a search changed: for each
lead or observation they set aside, refute or narrow after a search, they write one
line in their Markdown report starting with `Search follow-up:`, saying what the
results showed and what they then checked or tested in the code because of them, or
why nothing applied. It follows the search instructions of discovery, synthesis,
coverage, negative review and verification tasks that can search. Reporting never
gets it, so the line cannot reach the client report, and recon does not either. The
line is not part of the JSON hand-off and nothing checks it; an agent that made no
search writes none. New releases always seal
the instruction; a prompt file may replace its text, and releases sealed before it
existed render their prompts as before.

The `reportSeverity` instruction goes to the reporter only, in its first prompt and
every correction: under each `## Report item` heading it writes one line starting with
`Severity:` followed by Critical, High, Medium, Low or Informational. It is its own
instruction, so a prompt file that replaces `reportingInstructions` still gets it. Nothing
checks the line and no correction asks for it; the exports below read it. New releases
always seal it; a prompt file may replace its text, and older releases render as before.

The gate checks those citations against native tool results from the same
session, including correction turns. It does not judge relevance or prove that
results were investigated. A recorded search failure permits an unresolved lead,
but cannot justify dismissal or narrowing. See the shared
[search requirement and gate](../cloudflare/engine/src/native-research.ts).

## Publish and start

Use a local checkout at the commit selected in `target.commit`, or a ZIP archive
([below](#zip-source)). Set `target.tree` to the output of `git rev-parse 'HEAD^{tree}'`
at that commit. The repository field identifies the target; it is not a request to
clone or upload it automatically.

Initialize recursive submodules in that checkout:

```sh
git -C /path/to/target submodule update --init --recursive
```

Publish the source and export the configuration:

```sh
pnpm --dir cloudflare/engine source:publish /path/to/target COMMIT_SHA
pnpm --dir cloudflare/engine release:export /path/to/private/audit.json /path/to/private/audit.sealed.json
```

Check target, stages, pools, limits and `body.definition.stagePrompts` in the sealed file.
Export is local. Source publication archives the selected commit, verifies each
submodule revision, and uploads the compressed source to private storage. It
excludes Git history and uncommitted files. Every agent workspace receives this
source package; do not bake target code into the image. The tool prints the upload
result with the `commit` and `tree` it published.

- Files keep the exact bytes Git stores. `.gitattributes` rules (`export-ignore`,
  `text`, `eol`, `export-subst`, filters) and your `core.autocrlf` setting change or drop nothing.
- Before the upload, the tool recomputes the tree from the exported files, as the agent
  workspace does, for the commit and for each submodule. If a tree differs, it uploads
  nothing and lists the paths that differ.
- A source with a root entry named `.ack3-source-package.json` (in any letter case) is
  refused; the tool writes its package manifest under that name.
- A tree's package is stored once and never replaced. If the server already holds a
  different package for the tree, the tool prints a warning and audits use the stored package.

### ZIP source

Source delivered as a ZIP archive needs no Git checkout:

```sh
pnpm --dir cloudflare/engine source:publish /path/to/source.zip
```

The tool commits the archive's files with a fixed author and date, so the same
archive always yields the same commit and tree. Put the printed `commit` and `tree`
into `target.commit` and `target.tree`.

- macOS metadata (the `__MACOSX/` folder and `.DS_Store` files that Finder adds) is dropped.
  Then a single top-level folder, as in repository downloads, is removed. The tool prints
  how many metadata files it dropped and the names left at the top level.
- Symlinks and executable bits are kept. Empty folders are dropped, as in Git.
- The commit holds the exact file bytes. No Git filters or attributes apply, then or when
  the package is built.
- The tool refuses archives with paths outside the archive root, Git metadata, encrypted
  entries, duplicate paths (ignoring letter case), a root entry named
  `.ack3-source-package.json` or data that fails its checksum.

### Activate

```sh
pnpm --dir cloudflare/engine release:publish /path/to/private/audit.json
```

Publication activates the release for future runs using the latest runtime.
It does not start work or change existing runs.

To select a runtime explicitly, read `GET /v1/experiments/EXPERIMENT/release`,
then send its generation to `POST /v1/experiments/EXPERIMENT/activate`:

```json
{"digest": "RELEASE_SHA256", "expectedGeneration": 1, "runtimeId": "RUNTIME_ID"}
```

A generation conflict requires rereading the pointer before retrying.

### Start and observe

```sh
export ACK3_EXPERIMENT_ID=my-security-audit
pnpm audit0 start my-audit-001
pnpm audit0 status my-audit-001
```

`ACK3_EXPERIMENT_ID` is the config's `id`. Status reads `starting` until the run
saves its first state, and `recentRejections` shows why the latest attempts were rejected.

Use a unique run ID. After an interrupted request, inspect that ID before retrying.
Open `/dashboard` on your service URL and check fresh activity and accepted
output, not just the `running` label.

Under the audit overview the dashboard lists:
- **Problems:** the run's failure, a Workflow error, blocked tasks, unobservable
  processes, recent rejected attempts and provider backoffs, and refused commands. A
  failed task card also shows its reason, and hovering shows all of it.
- **Commands:** every control command of this audit and the audits it was forked
  from, with status and reason, plus a banner while one is still applying.
- The saved state's size (red above the coordinator's 24 MB limit), an estimate of
  container memory cost, open runtime slot leases, and the fork lineage.

A finished agent opens on its final message, with the full log below it. Log entries
are in time order. The findings list filters by status and by the stage reached, and
counts observations with the references they form.

## Stop or continue from saved work

```sh
pnpm audit0 controls my-audit-001
pnpm audit0 control my-audit-001 '{"id":"cancel-1","expectedRevision":0,"action":"cancel","scope":{"kind":"audit"},"reason":"operator stop"}'
pnpm audit0 controls my-audit-001 cancel-1
```

Use the control revision returned by the first read. Preserve the command ID and
body when retrying an interrupted request. Cancellation closes native admission,
preserves accepted work and interrupted evidence, and reconciles physical stop
through the owning Workflow. A 202 response records the decision; it is not
proof of completed cleanup or of meeting the stop deadline. The applied command
contains the receipt digest after verified native settlement. See
[run controls](audit-controls.md) for pause, continue, cancel and fork commands.

To adjust tasks or models, cancel the audit, wait for retirement, then submit a
[fork command](audit-controls.md#change-models-prompts-or-budgets) with a
published manifest. Cancellation preserves saved work but does not create a checkpoint.

A fork carries the selected accepted prefix, original model clock and recorded
usage. That usage includes the source's calls in the stages the fork reruns, so
limits keep counting across forks; the per-stage counts show only the work the
fork kept or made. A saved-frontier fork also retains accepted partial-wave work. A stage or
checkpoint fork reruns the selected suffix. To change models, remove an unavailable
discovery pool or extend admission time, change the ordinary manifest. Recovery
never silently resets the clock or promotes quarantined output.

The source runtime exports saved work after verified retirement. The child verifies
that export before starting. See [confirm the result](audit-controls.md#confirm-a-result)
for completion and cleanup checks.

## Findings and benchmark export

Two read-only commands export a finished audit for scoring in a spreadsheet.
Run it after the audit finishes; mid-run output is a partial snapshot.

```sh
pnpm --dir cloudflare/engine findings:export my-audit-001 --out /path/to/results
pnpm --dir cloudflare/engine benchmark:export my-audit-001 --out /path/to/results \
  [--flag-domains example.com,example.org]
```

Both use `ACK3_ENGINE_URL` and `CONTROL_API_TOKEN` as above, send only `GET`
requests (`/v1/runs/ID` and the dashboard's `/v1/monitor/runs/ID` routes, including
the final report's `finding-draft.md`) and write owner-only files.
`benchmark:export` also reads every agent log, so a large audit takes a few minutes.
On an unfinished audit both set `partial: true` and the run status in the JSON
header and print a warning; severity and anything that depends on verification is
`missing`, `null` or `—` (not yet available).

`findings:export` also writes `final-report-AUDIT.md`, a draft for the client: the
report items most severe first, each section as the reporter wrote it, without the
items whose every verification outcome refuted exploitability or did not reproduce
the behavior, and without a later item that only repeats an earlier item's
references. A "Left out" list names what it dropped and why.

A report item is a `## Report item ...` section of the final report. Its severity is
the text after the first `Severity:` line of the section, as written, or `missing`.
Severity words are Critical, High, Medium, Low, Warning (the Ack3 scale's rating for an
issue not exploitable in the current code and configuration; it gets a scoreboard
column only when used), Informational or Info.
Its references and observations come from the reporter's `reportSections`; a report
written before them has none. Lineage follows only the structured records
(observation IDs, dispositions, review decisions, outcome `observationIds`, final
custody). A CSV cell that starts with `=`, `+`, `-` or `@` gets a leading `'` so
spreadsheets read it as text.

### Findings export: per item

- `findings-ID.csv`: one row per report item: heading, references, title (the text of
  its first-raised observation), severity, the verification of each
  reference–observation pair, the families and pools that found it, `uniqueFamily`
  (yes when one family found it) and `uniquePool` (yes when one pool found it), the
  first finder's task, pool, lane, wave and lens
  (`firstLens`, empty without one), and two empty columns for scoring,
  `answerKeyId` and `scorerNote`.
- `findings-ID.json`: each report item with its whole Markdown section; every
  observation, including those dropped before the report, with its furthest stage
  (`discovery`, `synthesis` = kept in a reference, `negative-review` = a reviewer kept
  it, `verification`, `report`), disposition, merge reference and how many
  observations share it, review decisions, verification outcomes and first task.
  `disposition` and `synthesisReference` record what synthesis decided;
  `finalDisposition` and `finalReferences` give the standing after negative review
  (a refutation a reviewer overturned shows `candidate` and its new reference); and
  `discussedNotReported`: references with a verification outcome or report section
  but no `## Report item`, with the heading that discusses them (for example
  `## Coverage and uncertainty`) and their outcomes.

### Benchmark export: the scoreboard

`benchmark-ID.md`, also printed, holds counts only:

```text
# Benchmark my-audit-001

Audit my-audit-001 · completed · wall time 16 min 5 s · 14 model calls

## Report
| Critical | High | Medium | Low | Info | Total | Unverified | Refuted |
| 0 | 1 | 1 | 1 | 0 | 3 | 0 | 12 |
Refuted: 11 at synthesis, 0 after negative review, 1 in verification.

## Per family: found (unique)
| Family | Critical | High | Medium | Low | Info | Total | Refuted | Cost | Subscription used |
| claude:model-id | 0 (0) | 1 (1) | 1 (1) | 1 (1) | 0 (0) | 3 (3) | 13 of 28 | subscription | pool-a: 5-hour +12%, 7-day <1%; pool-b: 5-hour +4% |

## Per pool: found (unique among pools)
| pool-a | 0 (0) | 1 (0) | 1 (0) | 1 (1) | 0 (0) | 3 (1) | 8 of 16 | subscription | 5-hour +12%, 7-day <1% |
| pool-b | 0 (0) | 1 (0) | 1 (0) | 0 (0) | 0 (0) | 2 (0) | 5 of 12 | subscription | 5-hour +4% |

## Per lens: found (unique among lenses)
| edge-values | 0 (0) | 0 (0) | 0 (0) | 1 (1) | 0 (0) | 1 (1) |
| none | 0 (0) | 1 (0) | 1 (0) | 0 (0) | 0 (0) | 2 (0) |

Stages: preflight 30.1 s · recon 1 min 6 s · discovery 7 min 13 s · …
Other: searches 12 succeeded, 0 failed · correction turns 0 · failed tasks 0 · flagged-domain hits: not checked
```

Each severity cell is `found (unique)`. The per-pool table appears only when a
family has two or more pools, the per-lens table only in audits with
[lenses](#lenses). A `Missing` column appears when some report item has no
recognized severity.

`benchmark-ID.json` holds the same numbers and the detail behind them: the header
(release digest, `prompts.main` = the digest of the sealed main prompt texts, the
pool prompt digests, pools with lanes and discovery waves, lenses, start and end);
tokens, cost and subscription readings per family and per pool; per-lane counts;
stage times; searches per pool and stage; correction turns by reason; failed,
blocked, unavailable and retried tasks; domain flags; `logCoverage`, `notVisible`
and `limitations`.

Definitions:

- Severity: the first word after `Severity:`, any case: Critical, High, Medium, Low,
  or Informational (`Info` too). Anything else counts as `missing`, and the JSON
  lists its text under `report.unrecognizedSeverities`.
- Found: a report item counts as found by every family (backend and model), pool,
  lane and lens with an observation merged into one of its references by synthesis
  or coverage, or restored there by negative review (a reviewer overturned its
  refutation; the final decision after review counts, as on the dashboard).
- Unique: found by one group only, within each table: one family in the family
  table, one pool in the pool table, one lens in the lens table (where tasks without
  a lens, such as pools with `lenses: false` and coverage, form the group `none`).
  A Critical found by two families counts as found for both and unique for neither.
  Per-lane counts are in the JSON only.
- Unverified: a report item with no outcome that is both behavior `reproduced` and
  exploitability `supported`.
- Refuted, in total, each once: observations refuted at synthesis that no reviewer
  restored; observations kept by synthesis that no reviewer kept; and verified
  references whose
  exploitability is `refuted` with none `supported`, whatever heading discusses
  them. Per family and pool, `N of M`: its observations refuted at any of those
  stages, out of all it raised. These are what the audit itself refuted; real
  false positives are known only after scoring the findings export.

Cost: subscription pools (Codex and Claude backends) show no dollar amount; their
Cost cell reads `subscription` and their use is the Subscription column. API-key
pools (`dsh-chat-completions`) show the cost the engine recorded from the pool
connection's `costRates`, an estimate rather than an invoice, or `unknown` when the
pool has no `costRates` or some of its calls were not priced (the JSON gives the
reason). The header shows `API cost` only when an API-key pool ran. Tokens per family
and pool are in the JSON.

Subscription use is the change between the first and last `usedPercent` the runner
logged per provider window and account, for example `5-hour +12%`. Claude readings
include every window the SDK reports (five-hour, seven-day and others), not only
the one that limits the request. Readings are whole percentages, so a window that
read the same before and after shows `<1%` for a pool that made calls. When the
window reset in between (or a Claude pool switched accounts) it shows `not
comparable` with the reason, not a subtraction; an audit whose runner logged no
readings shows `no readings`. Windows are per account, so other use of the same
account during the run is included.

`--flag-domains` lists every place a listed domain or a subdomain appears in the
stored agent logs: search result URLs, fetched pages and command text, with the
task, pool, kind and URL. It cannot see search results of Codex built-in web
search (the log keeps only queries and opened pages), network access by
programs a command starts, activity a native subagent does not log, attempts
without a captured log or past its size limit (listed in the output), and work
a fork inherited (export the source audit too). Searches and subscription use
come from the same logs and share these gaps.
