---
issue: planning#543
title: Antigravity CLI harness — design
description: Google's Antigravity CLI (binary `antigravity`, release 1.2.x) as the fifth harness — Claude-shaped spawn-per-turn adapter with a per-spawn plugin for prompt, MCP and skills, per the docs/266 recipe.
---

# Antigravity CLI harness — design

Implements [requirements.md](./requirements.md) by following
[docs/266-harness-integration-recipe/plan.md](../266-harness-integration-recipe/plan.md)
(req 6). This doc holds only what is Antigravity-specific: the Phase 0
findings, the catalogue row, the install path, the credential and sign-in
design, and the adapter. The step-by-step is [checklist.md](./checklist.md).
Desk research and the first probes are in
[docs/266 candidates.md §Antigravity](../266-harness-integration-recipe/candidates.md);
the catalogue vendor row landed in
[docs/302-gemini-catalogue-vendor](../302-gemini-catalogue-vendor/plan.md)
(req 7).

## Phase 0 findings (2026-09-13, in a session container)

**The pinned version is 1.1.27** — the newest release at least 7 days old
(published 2026-09-05; 1.2.2 was a day old). The first probe round ran on 1.2.2;
every load-bearing finding below was then **re-verified on 1.1.27**, and none of
them changed.

The later round used a **local HTTP recorder** pointed at by
`GOOGLE_GEMINI_BASE_URL` (`probes/recorder.js`, captures in
`probes/endpoint-redirect.ndjson`). Redirecting the endpoint turned out to be
the sharpest instrument available here: the request itself is the measurement,
so a claim about what the CLI *sends* — which model id, which rules, which
skills, which MCP servers — is answered exactly, offline, at no quota cost,
instead of being inferred from what the model happened to reply.

All probes ran headless in key mode (`GEMINI_API_KEY`, a free-tier key) on
`gemini-3.8-flash-low` / `gemini-3.7-flash-low`. Raw captures, the probe
scripts and the run log are vendored under [probes/](./probes/) — they carry
no credential. Each finding cites its capture.

- **Stream shape** (`flash-test.ndjson`, `global-mcp.ndjson`): `init`
  (`conversation_id`, `init.{model, cwd, tools[57], permission_mode}`;
  `permission_mode` reads `always-proceed` under
  `--dangerously-skip-permissions`), `step_update` (`step_index`, `state`
  ACTIVE|DONE, `step_type` user_input | agent_response | system_message |
  error_message | tool, `text_delta`, `tool_name` + `tool_info.{name,
  parameters, output}`, per-step `usage`, `duration_seconds`), terminal
  `result` (`status`, `response`, `error`, `num_turns`, `usage`). Errors also
  print on stderr as an `error:` line; exit 1.
- **`result.status` / `result.error` describe the conversation, not the
  turn.** `plugin-mcp.ndjson`: a 503 hit one request mid-turn, the CLI
  retried, the tool call and the final text completed (`response`
  present), and the result still reads `status: "ERROR"` with `error` set,
  exit 0. Worse, `compact-c.ndjson` (a resumed turn with **no** error step
  of its own and a correct answer) carries the *previous* turn's 503 in
  `result.error`. And an `error_message` step carries no text at all (only
  `state: DONE`); the text is on **stderr**, as an `error:` line printed by
  this process. So the outcome rule uses only process-local signals: the
  **exit code** decides — non-zero, or no `result` event, ⇒ error turn;
  zero with a `result` ⇒ success with the stream's `agent_response` text —
  and the error row's text comes from this process's stderr `error:` line,
  which every terminal refusal printed. A recovered `error_message` step
  (a mid-turn 503 the CLI retried) left **nothing** on stderr in either
  capture, so it is narrated only when this process's stderr carried text
  and is otherwise silent; nothing is invented for it. `result.status` and
  `result.error` are never read. In
  every observed run the exit code tracked the real outcome: 0 for the two
  recovered runs and for the resumed turn carrying a stale error
  (`probe-run.txt`, `compact-run.txt`), and 1 for every run Google refused
  outright with a 429 and an empty `response` — eight of them in the first,
  unpaced attempt, whose log was not kept, so that half is observed but not
  vendored and the implementation captures one. Fixtures: `plugin-mcp.ndjson`
  (recovered), `compact-c.ndjson` (stale error, success), plus two to
  capture at implementation with stderr and exit code recorded: a terminal
  refusal (exit 1, `error:` on stderr) and a failure after partial output
  (none observed yet; the rule must not assume text implies success).
- **Token accounting, verified on every captured step and result**
  (`plugin-mcp.ndjson`, `compact-b.ndjson`): `total_tokens = input_tokens +
  output_tokens` always; `thinking_tokens` ⊂ `output_tokens`; and
  **`cache_read_tokens` is outside `input_tokens`** — the step that read
  8,174 cached tokens reports `input_tokens: 2561, total: 2805`, so `input`
  is the uncached prompt and context occupancy is `input + cache_read`.
  **A resumed run's `result.usage` is cumulative across the whole
  conversation**, not the turn: `compact-b` (`num_turns: 2`) reports
  `input_tokens: 12999` while its only new step used 2,567 uncached plus
  8,099 cached tokens — a context of 10,666 for that call. So the adapter
  sums the turn's `step_update.usage` for the turn total and takes the last
  step's `input + cache_read` as context occupancy; it never maps
  `result.usage` straight through. Cache reads price at the catalogue's
  `cacheRead` rate; no dollar figure is on the wire. These two captures are
  the fixtures for that arithmetic.
- **MCP** (`global-mcp.ndjson`, resolves the open question): servers from
  `~/.gemini/config/mcp_config.json` (`mcpServers`, stdio) are listed by
  `antigravity mcp list` and called through `call_mcp_tool` with
  `tool_info.parameters.{ServerName, ToolName, Arguments}` and
  `tool_info.output` on DONE. The CLI writes each server's tool schemas to
  `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json`, and the model reads
  that file with `view_file` before its first call — an extra read step
  before every first MCP use, to be expected in transcripts. Plugin-supplied
  servers are namespaced `<plugin>_<server>`.
- **A hand-written plugin delivers rules, skills and MCP — no install step,
  no manifest** (`endpoint-redirect.ndjson`, on 1.1.27, in a brand-new HOME).
  This is the finding the whole spawn design rests on, and the recorder settled
  it outright: a directory at `~/.gemini/config/plugins/<name>/` carrying only
  `plugin.json`, `rules/AGENTS.md`, `skills/<name>` (a **symlink**, followed)
  and `mcp_config.json` put all four on the wire — the rule inside the CLI's own
  `<RULE[path]>` block under "rules you must ALWAYS follow", the skill's name and
  description in the tool preamble, the plugin's MCP servers namespaced
  `<plugin>_<server>`. The earlier 1.2.2 round had needed `antigravity plugin
  install <path>`; what actually distinguishes the two is **not** the install
  command but the manifest. `import_manifest.json` is optional, and a
  MALFORMED one SUPPRESSES loading entirely — the first hand-written attempt
  failed for that reason alone. So ShipIt writes no manifest, which is the
  case that was probed. A plugin dropped under `antigravity-cli/plugins/`
  instead of `config/plugins/` is still ignored and its data directory deleted
  ("uninstalled plugin"). Two built-in skills (`agy-customizations`,
  `antigravity-guide`) are always disclosed.
- **Workspace instructions and skills are NOT read in a headless turn**
  (`skills.ndjson`, `skills-cli-log.txt`, `skills-transcript_full.jsonl`;
  the docs/209 probe, run with **no plugin installed**, status `SUCCESS`):
  a fresh git repo carrying `GEMINI.md`, `AGENTS.md` and `CLAUDE.md` (three
  distinct codewords) plus `.claude/skills/`, `.agents/skills/` and
  `.gemini/skills/` got the answer "1) None" and only the two built-in
  skills; the CLI log for that run resolves the `user_rules` prompt section
  as `empty component`, and the CLI's own transcript never contains a
  codeword. The vendor documentation says rules load from
  `GEMINI.md`/`AGENTS.md` walking up from cwd; 1.2.2 print mode did not, in
  two runs on two models. The positive control is the plugin run above,
  where a rule of the same shape was honoured. So for instructions and
  skills the plugin is the only proven path; MCP needs no plugin (the global
  `config/mcp_config.json` worked on its own, `global-mcp.ndjson`).
- **`/compact` is not compaction** (`compact-a/b/c.ndjson`,
  `compact-transcript_full.jsonl`, `compact-run.txt`; item 14 probe, run on
  `gemini-3.7-flash-low`, and once before on 3.8 with the same outcome):
  sent as the prompt of a resumed conversation it reached the model as
  `<USER_REQUEST>/compact</USER_REQUEST>` (step 2 of the CLI's own
  transcript, vendored), no summary step ran, every earlier step is still in
  the transcript, the next turn's input tokens did not fall, and the model
  answered conversationally ("I have noted the compaction request…").
  Recall on the following turn worked. The binary compiles no `/compact`
  (its slash commands are `/status`, `/goal`, `/model`, …; `strings` sweep,
  not vendored) and carries only an automatic `context_summary`
  pre-invocation hook. `supportsCompaction: false`, probed.
- **Resume works and injects a notice** (`compact-b`, `compact-c`):
  `--conversation <id>` continued the conversation and recalled the codeword
  (`TANGERINE`). Every resumed print turn first emits a `system_message`
  step whose content is Google's own "[Notice] All your subagents and
  background tasks have been stopped due to server restart" — one per
  spawn-per-turn resume. The adapter drops that step from the transcript.
- **Free-tier keys are unusable for real sessions.** Google answers 429
  `RESOURCE_EXHAUSTED` with `limit: 0` for `gemini-3.1-pro` and 5/min +
  20/day per flash model. The text is Google's own and lands in
  `result.error` + stderr; it must reach the user (see "Errors reach the
  user verbatim").
- **Model delivery, settled** (`endpoint-redirect.ndjson`,
  `refusal-no-effort.ndjson`). `antigravity models` lists ids with the level
  baked in (`gemini-3.8-flash-high`, `gemini-3.1-pro-low`, …), but that is the
  listing format, not the flag format. The CLI takes a **base id plus
  `--effort`**, and requires the pair: `--model gemini-3.8-flash` alone exits 1
  with *"--model gemini-3.8-flash requires --effort (available: low, medium,
  high)"*. Two consequences for the adapter. The catalogue's
  `gemini-3.1-pro-preview` is **not a CLI id** ("not recognized as a known
  model"); the CLI id is `gemini-3.1-pro`, so the adapter strips the `-preview`
  suffix, and the wire then carries the catalogue id straight back
  (`endpoint-redirect.ndjson`) — the translation is a round trip. And
  Pro has no `medium` — *"gemini-3.1-pro has no \"medium\" effort (available:
  low, high)"* — which is what `ModelDef.reasoningEfforts` narrows. Because the
  flag is mandatory, a turn that arrives with no effort still needs one; the
  adapter falls back to `high`, which every offered model accepts.
- **The CLI makes a second, unselected model call per run**
  (`endpoint-redirect.ndjson`): every print run also POSTs to
  `gemini-3.1-flash-lite-preview` with a "conversation title generator" system
  instruction. It is small (~800 bytes of prompt) and ShipIt neither selects nor
  prices it, but it is real spend on a model the picker never showed. Recorded
  here so a future bill or an egress rule is not a surprise; no mitigation is
  known short of a CLI setting that does not appear to exist.
- **No login subcommand.** The top-level commands are `help`, `mcp`,
  `models`, `plugin`, `update`. Sign-in happens inside a print run: URL on
  stderr, code read from stdin within 60 s, token file written
  (candidates.md, probed once with a real account).

## Pin 1.5.16 (2026-12-01)

Raised from 1.1.27 because only 1.5.x runs Gemini 4. What changed in the stream and
how it is handled:
[the docs/272 run](../272-harness-conversion-verification/runs/2026-12-01-antigravity-1.5.16.md).
The sections below keep the version each fact was measured on.

## Pin 1.6.1 (2026-12-19)

Raised from 1.5.16 to the newest release, one day old. The user waived the 7-day
rule for it. Nothing ShipIt reads changed:
[the docs/272 run](../272-harness-conversion-verification/runs/2026-12-19-antigravity-1.6.1.md).
One behaviour did change (1.5.20): a `--conversation` id the CLI does not have now
fails the turn (`conversation "<id>" not found`, exit 1) instead of starting a new
conversation. ShipIt shows that error. That matches its rule for Claude, which keeps
a conversation it cannot resume rather than start a new one.

## How the instructions reach the model (2026-12-01)

Goal: all of ShipIt's prompt, the user's rules and the repository's instructions
reach the model, once, and stay there. Measured on 1.5.16 in key mode with a local
recorder, the 71,495-byte prompt and this repository's 55,751-byte `AGENTS.md`:

| Channel | Prompt | User rules | `AGENTS.md` | Cost |
|---|---|---|---|---|
| one rule file (before) | first 24,000 bytes | none | first 24,000 bytes | cut silently, also on 1.1.27 |
| split `always_on` rules | about 2/3 | all | none | the 20,000-token rules budget turns the largest files into pointers |
| custom main agent | all | all | first 24,000 bytes | replaces parts of Google's system prompt; its `tools` list must be complete, and one unknown name makes the turn fail to start |
| `SessionStart` hook | all | all | first 24,000 bytes | lost at the first compaction; nothing for an older conversation |
| `PreInvocation` hook, only what is missing (**chosen**) | all | all | all | one model call after a compaction runs without it |

`model_decision` rules were not measured: they carry only a path and a description,
so the text would reach the model only when it decides to read it.

- `instructions.ts` splits the text into messages of at most 36,000 bytes (the CLI
  cuts a hook message near 50 KB). Each starts with `[shipit-instructions:<hash>]`.
- `instructions-hook.ts` runs before each model call. It reads the conversation's
  `transcript_full.jsonl` after its last `CHECKPOINT` (a compaction) and injects each
  message whose token is not there, or whose title and part came again later with another
  token. So a resumed turn repeats nothing, a changed message is sent again, also when it
  changes back, and an older conversation gets the text. It also fires in a
  subagent's conversation.
- A two-sentence rule names the messages and the directory they are in, for the one
  model call after a compaction.
- **The repository:** the CLI reads `AGENTS.md` and `GEMINI.md` itself, up to 24,000
  bytes of whole lines, so ShipIt sends only the rest of them. It sends `CLAUDE.md`
  when there is no `AGENTS.md`. This replaces the workspace-instructions finding
  under Phase 0, which was measured before `--add-dir`.
- Account mode was not measured.

## File edits in the transcript (2026-12-01)

The stream gives `write_file` and `edit_file` only a path, so their cards said "no
changes". `tool-arguments.ts` takes the text from the CLI's `transcript_full.jsonl`,
where the model's call stands before its step starts (every step of the measured
runs, parallel calls too). Compared: a git diff around the step (needs a git-tracked
file and mixes parallel edits), a `PreToolUse` hook (a process per call, and it can
change permissions). When the text is not found, the card makes no claim.

## Terms check (2026-12-01)

Antigravity Additional Terms, text of 2026-12-01, against the code:

- **(a) credentials outside the runtime — in line.** Only Google's CLI sends the
  token. ShipIt copies the token file between its own homes and reads its `expiry`
  (`token-sync-manager.ts`); no ShipIt code calls a Google host with it, and the
  account mode declares no `directCall`.
- **(b) modified runtime or raw model proxy — in line.** The binary is the release
  asset, checked by SHA-256 and installed read-only. Every turn is the CLI's own
  agent loop in headless mode with ShipIt's prompt, skills and MCP servers as a
  plugin. Session naming, PR descriptions and voice cleanup never run on it
  (`non-turn-model.ts:backgroundWorkHarnessFor`, `refuseIfToolsStayOn`).
- **(c) sharing or pooling — depends on the operator.** ShipIt can hold several
  Google accounts and move to the next one when Google refuses a turn. One person's
  own accounts are not "multiple users", but the text does not say so expressly.
  Accounts of different people, or one account for several people on one install,
  are what the clause forbids; ShipIt does not prevent either.
- **Claude models** would bring Anthropic's commercial terms; ShipIt does not offer
  them in account mode.

## Catalogue row (recipe step 2, req 1)

The row is what makes the harness selectable wherever a harness can be
selected (req 1): pickers, roles and `SHIPIT_HARNESSES` all derive from
`HARNESSES`.

- `id: "antigravity"`, `name: "Antigravity"`, `binary: "antigravity"`,
  `nativeService: "google"`, `styles: ["gemini-generate-content"]` — the
  docs/302 row joins the moment this lands; its "vendor no harness speaks
  yet" guard becomes this harness's join assertions.
- `spawn.credential`: `string: { kind: "env", name: "GEMINI_API_KEY" }`
  (plus `{"modelProvider":"gemini"}` written into the spawn home's
  `settings.json` by the adapter — the key alone is not enough, probed) and
  `account: { kind: "scoped-home" }` (req 2; the token is a plain file).
  `spawn.model: { kind: "flag", flag: "--model" }`; `spawn.endpoint`: env
  `GOOGLE_GEMINI_BASE_URL` — **probed** (Phase 0 item 11, closed): redirected
  to a local recorder the CLI POSTs
  `<base>/v1beta/models/<id>:streamGenerateContent?alt=sse` with the key on an
  `x-goog-api-key` header, so the bare-host endpoint docs/302 declares is the
  right shape.
- The `google` `ServiceDef` gains a `sub` mode (the account)
  with `login: "google-antigravity-oauth"`, `carriers: ["antigravity"]`, and
  the account-mode models observed in candidates.md (the Gemini pair plus
  `claude-sonnet-4-6`, `claude-opus-4-6-thinking`, `gpt-oss-120b-medium`).
  **Quota is a gap**: a `sub` mode requires a `QuotaIntegrationId`
  (`types.ts`), and no usage reader is known for the Antigravity account.
  Search the binary and the account-mode host for a usage route with a
  signed-in token before deciding; if none exists, the docs/274 "no-reader
  subscription gets no meters" rule applies and the `quota: null` arm that
  docs/274 removed comes back for this one mode.
- **Model delivery translates in the adapter** (`antigravityCliModelId`,
  Claude's `[1m]`-strip precedent): catalogue id minus a `-preview` suffix,
  plus a mandatory `--effort`. See the Phase 0 finding for the probe.
- Capabilities, each grounded above: `supportsResume: true`
  (`--conversation`); `supportsImages: false` — **not-wired**, tracked in
  planning#543's follow-ups: the CLI has no image flag and the
  `<attached_images>` block is untested (docs/266 item 13 says probe with a
  negative control; run it in Phase 10 before flipping); `supportsSystemPrompt:
  true` (standing instructions via the plugin rule — Grok's `--rules`
  shape); `supportsPermissionModes: true` with a one-member
  `ANTIGRAVITY_PERMISSION_MODES` (full-auto only, req 8);
  `reasoning: { options: low|medium|high }` with the Pro row narrowed to
  `low|high` via `ModelDef.reasoningEfforts` (docs/302 left the field for
  this); `supportsReview: true` — **probed** on 1.1.27 once the saved key
  became billable (2026-09-14). The docs/266 item-15 depth-0 probe ran the
  verbatim `composeReviewMessage` inside a real session container: the CLI
  composed the heredoc, ran `shipit agent run --role reviewer` twice, polled the
  backgrounded run with `manage_task {Action: "status"}`, read the reviewer's
  markdown off stdout and applied the fixes — one 419 s turn, no MCP tool
  (`probes/review.ndjson`). The flow uses `run_command` + `manage_task`, not
  `command_status` or `invoke_subagent`: neither of those is declared to the
  model in a headless spawn (`probes/tool-declarations.json`);
  `supportsSteering: false` —
  **structural** (spawn per turn; the CLI's `--input-format stream-json`
  resident shape is a follow-up); `startsOwnTurns: false` — structural;
  `supportsCompaction: false` — probed; `supportsGoals: false` — not-wired
  (the CLI has a `/goal` command; docs/297 shape, follow-up);
  `skillsDirName: ".claude"` with disclosure through the plugin (below);
  `skillInvocationPrefix: "/"` — **probed** (`slash-skill.ndjson`,
  `slash-skill-transcript_full.jsonl`, `slash-probe.sh`): a print-mode turn
  whose whole prompt was `/probe-skill`, the bare name of an installed
  plugin skill, answered that skill's passphrase.
- `ANTIGRAVITY_TOOL_NAMES`: the 57 names in `probes/flash-test.ndjson`'s
  `init.tools`. The transcript vocabulary normalizer maps `view_file` →
  read, `write_to_file` / `replace_file_content` /
  `multi_replace_file_content` / `sed_file` → edit, `run_command` +
  `command_status` + `send_command_input` → shell, `grep_search` /
  `find_by_name` / `list_dir` → search,
  `invoke_subagent` / `define_subagent` / `browser_subagent` → the subagent
  card, and `call_mcp_tool` → the MCP label built from
  `ServerName`/`ToolName` (planning#437 pattern). `manage_task` is deliberately
  NOT mapped: it manages background processes, so routing it to the task panel
  produced no transcript row at all. Parameter keys are
  PascalCase (`AbsolutePath`, `SearchDirectory`) and translate at the same
  boundary.
- **`init.tools` is the CLI's catalogue, not the model's toolset.** Measured on
  the wire on 1.1.27 (`probes/tool-declarations.sh` →
  `probes/tool-declarations.json`), in four key-mode configurations — a fresh
  turn, the same conversation resumed, `gemini-3.8-flash`, and one stdio MCP
  server: **11** functions reach the model, 14 with the MCP server. The subagent
  family, the `ask_*` family, every `browser_*`, `command_status`,
  `send_command_input`, `sed_file`, `multi_replace_file_content`, `notebook_edit`
  and `schedule` are advertised and offered in none of them — so 9 of the
  normalizer's 18 names did not arrive in any measured configuration. The map
  stays a superset on purpose: it costs nothing, and a later version that
  declares them renders a named card rather than a raw tool name. **Account mode
  is not measured this way**: it calls `cloudcode-pa`, which
  `GOOGLE_GEMINI_BASE_URL` does not redirect. A new conversation also makes a
  tool-free side call to `gemini-3.1-flash-lite-preview` to generate a title,
  which the stream's `usage` does not cover; a resumed spawn does not.

## Install (recipe step 3, req 5)

The binary is not on npm. `install-agent-clis.sh` keeps its shape and gains
one non-npm branch, gated on `contains antigravity $selected`:

- `KNOWN_HARNESSES` gains `antigravity`; `harness_bin` echoes `antigravity`;
  `harness_pkg_prefix` gets a sentinel arm (the parity test requires the arm
  and the pruning loop calls it; it prunes nothing for this harness).
- `ANTIGRAVITY_VERSION=1.1.27` and `ANTIGRAVITY_SHA256_{X64,ARM64}` pinned
  in the script; the branch curls
  `https://github.com/google-antigravity/antigravity-cli/releases/download/<version>/agy_cli_linux_<arch>.tar.gz`
  (arch from `uname -m` as `Dockerfile.session-worker.docker` does), checks
  the digest, extracts to `/opt/antigravity/`, and `chmod -R a-w` the
  directory. **A checksum on a curled artefact is a new convention in this
  repo** (Gradle, the Android tools and docker-compose are version-pinned
  without one); it is proposed here because the tarball is the only
  unhashed executable in the image and the pin is what makes req 5 true.
- `harness_link_target` returns `/opt/antigravity/antigravity`; the generic
  link, `--version` verification (under the scratch `HOME`) and
  `installed.json` loops then cover it. The prune arm removes
  `/opt/antigravity` when deselected — after `chmod -R u+w`, because the seal
  that stops the updater also stops the delete, and a reinstall or a prune that
  only works as root is a trap for every other caller.
- **Read-only install neutralises the updater — for the worker uid.** On
  1.2.2 the updater logs `Directory … is not fully accessible (readable:
  true, writable: false), skipping update` and exits (probed as the
  unprivileged session user, candidates.md). `/opt/agent-cli` is already
  root-owned and read-only to the worker; `/opt/antigravity` follows the
  same rule, and that covers every turn. **It does not cover root**: the
  orchestrator-side spawns (the sign-in run in the auth manager, session
  naming) inherit the orchestrator's identity, and mode bits do not stop a
  root process. Probe the updater's decision as root at implementation; if
  it writes, run those two spawns under a dropped uid (the docs/266 git
  rule) or mount the install path read-only in the orchestrator image. The
  checksum proves the artefact at build time only; the runtime guarantee is
  this one. Re-check the log line on every version bump (docs/272).
- **Version choice: 1.1.27, published 2026-09-05.** Releases are near-daily,
  so the dependency policy's 7-day cooldown is the binding constraint and this
  was the newest release old enough on 2026-09-13. `check-deps` covers only the
  two npm manifests, so the pin is policed by review, not CI. The first probe
  round had run on 1.2.2 (one day old); every load-bearing finding was re-run
  against 1.1.27 before it was pinned, so the design is measured on the version
  that actually ships.
- `agent-cli-install.test.ts` runs the real script against a stub `npm`. The
  tarball fetch stays offline the same way, but **without a second code path**:
  `ANTIGRAVITY_BASE_URL` and the two digests are `${VAR:-default}` shell
  variables, so a test points the fetch at a `file://` tarball and supplies that
  tarball's own digest. There is one fetch, and it always verifies — an
  env-controlled "skip the checksum" branch would be a supply-chain hole that
  outlives the test that needed it.
- Dogfood: the root `docker-compose.yml` hard-codes `SHIPIT_HARNESSES` in
  both dogfood blocks; add `antigravity` to both. `DEFAULT_HARNESSES` and
  `HARNESS_DEFAULT` stay unchanged (docs/271: installable, not default).

## Credentials, sign-in and identity (reqs 2–4)

- **Credential root is `~/.gemini`**, linked as a directory:
  `AGENT_CREDENTIAL_PATHS.antigravity = [".gemini"]`, Dockerfile symlinks
  `/home/shipit/.gemini → /credentials/.gemini` (+ `chown -h`) in the three
  images, `entrypoint.sh` materialises `/credentials/.gemini` via gosu as it
  does for `.grok` (planning#444). `AGENT_TOKEN_FILES.antigravity =
  [".gemini/antigravity-cli/antigravity-oauth-token"]` — the token is one
  level below the link, so a refresh rename cannot swap the link (docs/266
  step 3 rule).
- **Revocation is a silent site the recipe list does not name.**
  `removeProviderSubtreeForReplacement` (`session-agent-credentials.ts`)
  returns without deleting anything for a directory root that has no
  `SUBTREE_STATE_SUBPATHS` entry (`token-sync-manager.ts`), so a bare
  `AGENT_CREDENTIAL_PATHS` entry would leave a revoked account's token in
  place. And the entry cannot simply preserve `antigravity-cli/`, because
  the token sits inside it beside the state. So the entry lists the
  state subpaths *under* `antigravity-cli/` (`conversations`, `brain`,
  `conversation_summaries.db`, `mcp`, `plugin_data`, `cache`, `log`) and the
  removal walks one level deeper for this root — with a test that revokes a
  seeded `.gemini` and asserts the token is gone and a conversation file
  survives.
- **Nested token paths are a second silent site.** `tokenFileNamesForSubtree`
  (`token-sync-manager.ts`) matches only two-component entries
  (`<root>/<file>`), so a three-component
  `.gemini/antigravity-cli/antigravity-oauth-token` is invisible to orphan
  discovery and leak repair — which would preserve the conversation state
  and delete the only token copy. The helper returns paths relative to the
  declared root instead, and the orphan-recovery test gets a nested-token
  case.
- **`settings.json` has one owner: the adapter, from the home's own
  state.** The CLI needs `{"modelProvider":"gemini"}` in
  `antigravity-cli/settings.json` to use the key (probed), and that file
  lives in the credential root. At every spawn the adapter derives the
  value from what the home contains — token file present ⇒ the
  `modelProvider` key is removed (account wins, the key is scrubbed anyway);
  token absent and a key routed ⇒ `gemini` — and writes it only when it
  differs. Idempotent, needs no routing information, and covers every
  spawn path (turn, brokered run, naming, local mode) with the same code.
  `POST_PROVISION_CONFIG` was considered and rejected: it receives only a
  directory, so it cannot know the route, and it does not run for local or
  naming homes. This is the one file the adapter writes into the durable
  directory.
- **Freshness reader** on the token's `expiry` field (ISO-8601 per
  candidates.md; verify on the real file), falling back to the JWT `exp` of
  `id_token`/`access_token` (Codex's shape). Fixture: the real file with
  values blanked, committed under `__fixtures__/token-freshness/antigravity.json`
  (the guard test requires it).
- **Identity** (`provider-account-identity.ts`): decode `id_token`'s
  payload — `sub` as `externalId`, `email` as the label. No plan name:
  the preview is free; the row says nothing about a plan (docs/274's
  honest-absence rule).
- **Auth manager `google-antigravity-oauth`** (`orchestrator/agents/antigravity/auth-manager.ts`),
  the Claude `code-paste-url` shape with Grok's process handling: spawn
  `antigravity -p "Reply with the single word pong." --output-format text`
  with `HOME` at the account's credential root **on a pty** — the CLI starts an
  interactive login only when stdin is a character device, and a pipe is what
  delivering the code needs (`probes/signin-stdin-shape.md`) — scrub
  `GEMINI_API_KEY` first, detect the Google URL in the merged output and emit
  `pending {kind: "code-paste-url", verificationUri}`; `submitCode` writes the
  code + `\r`. **Success is the token file changing since the flow started**, not
  the exit code: the sign-in rides a print run, so a refusal past the exchange
  exits non-zero over a good credential, and node-pty reports a normal exit as
  `signal: 0` rather than `undefined` — reading it as `undefined` made success
  unreachable and announced every completed sign-in as a failure
  (`probes/signin-exit-shape.md`). A clean exit over an unchanged token still
  completes (an already-signed-in home rewrites nothing); a signalled run never
  does; and an `Error:` sentence outranks the token, because the eligibility
  check runs after the exchange, so an ineligible account gets a good credential
  and then Google's refusal (req 4). The CLI's 60 s window is surfaced as the
  failure reason on timeout and now also in the challenge panel before the
  attempt. The client already renders the paste box
  for `code-paste-url` — the only client edit is `ServicesPanel.tsx`'s
  hardcoded `signInProvider === "claude" ? "paste" : "code"` placeholder
  gate, which becomes a set of paste-shaped providers.
- **The sign-in reports itself to the panel, like Claude's.** The manager emits
  `progress` (`starting`, `waiting_for_url`, `checking_credentials`) and `log`
  (the CLI's own lines as `cli_stdout`, plus ShipIt's own: the link arriving, the
  code being delivered, and the `sign-in ended exit=… signal=… link=… token=…
  refusal=…` line that says which branch the exit took). That line used to reach
  the terminal only — which the user cannot read, and a completed exchange
  reported as a failure is exactly when they need it. The diagnostics types moved
  to `orchestrator/agents/auth-diagnostics.ts` and stopped being Claude-shaped
  (`loginId: LoginIntegrationId`, sources `shipit` / `cli_stdout` / `cli_stderr` /
  `cli_control`); the client's `AuthCliOutput` renders for any harness that
  reports anything, labelled with that harness's name. **The sign-in URL is never
  logged**: the sanitizer strips a URL's query string, which is all an OAuth link
  is, so the manager reports that the link arrived and the usable link stays the
  challenge's button. Two properties of the relay are load-bearing, and
  cross-backend review caught both missing. It relays **whole lines, not pty
  chunks** — every redaction protecting the panel is a whole-string rule, so a
  URL split at `&sta`/`te=…` or an echoed code split anywhere passes straight
  through a chunk-at-a-time sanitize (the same boundary that already cost the
  link itself). And the data callback carries `this.proc !== proc`, like the exit
  callback: a cancelled run keeps draining, and by then the manager may be
  running the next account's flow, so unguarded output lands on that account's
  panel and its expired link is replayed as that account's challenge. A third
  property followed once the shape was copied into the Codex and Grok managers:
  **the two redactions compose in one order only — strip terminal escapes, take
  out the known code, then run the generic rules — and the marker that replaces
  the code carries no whitespace.** A pty colours its echo, so an escape inside
  the code defeats an exact match until it is stripped; and a generic rule run
  first rewrites the long middle of a code, after which no exact match can
  recognise what is left and the tail is published as ordinary text. The marker
  has no space because a URL match ends at the first one, so a spaced marker
  substituted inside a link truncates the redaction and publishes every
  parameter after it. The Claude manager, which had no code redaction at all,
  now shares both rules — a code under 32 characters was reaching its panel
  verbatim, and its chunk-at-a-time relay published a split link's query string,
  a split token's tail and a split code's halves. Holding back only what could
  still become the *code* was tried first and rejected: the code is one of
  several whole-string rules, so the relay has to assemble the whole line.
  **All four managers now share one line relay** — `createCliLineRelay` in
  `agents/auth-diagnostics.ts`, added when the Codex and Grok sign-ins were
  wired up — rather than a hand-rolled buffer each: per-source tails, ANSI
  stripped off the assembled line, a flush at every path that ends the run, and
  a 64 KiB cap — which acted as a synthetic break until the rule below replaced
  it, since a break is exactly what publishes half a secret. Claude holds its relay **per flow**, so a killed run's unterminated tail
  cannot be flushed onto the next attempt's panel. Its panel logging also goes
  through the redaction — a credential kept off the screen and written to the
  orchestrator's log is still a credential in a log — and its data callback
  checks the flow generation, which `kill()` now advances so a *cancelled* run
  is covered and not only a superseded one. One more rule is easy to get
  backwards: **every** code submitted during an attempt stays redacted, because
  a second submission would otherwise strip the first one's protection off
  output still sitting in the buffer. A consequence of the shared relay worth
  knowing when reading the tests: because it hands over an already-stripped
  line, each manager's own `stripAnsi` is unreachable from the relay path, so
  the guards pin that ordering through the relay and the call in the emitter is
  defence for callers that skip it. A whole line was still not a whole string,
  which planning#586 carried and the relay now narrows: **a CLI on a pty wraps
  its own output at the width ShipIt spawned it with**, newline included — a
  capture of the Claude login at 80 columns breaks its link across three lines
  — so a link split at `&sta`/`te=…` loses its query string on the first line
  and publishes it on the second, where no whole-string rule recognises a key
  cut in half. **Widening the spawn is not the fix**: anything longer than the
  width still wraps, and the OAuth links are longer than any width worth
  spawning, so it only moves the boundary. The relay takes a `wrapWidth`
  instead, holds a line that fills it, and joins the continuation — without its
  indent, which would otherwise end the URL match at the space — before the
  redaction runs. The width comes from the spawn, which is why each manager
  keeps the two in one constant (`SIGN_IN_COLS`, `LOGIN_COLS`) and the guards
  read it back from the spawn call rather than restating it. **"This line
  continues that one" is still a guess, and the bounds are known rather than
  assumed** (ShipIt's reviewer reproduced each): a line that reaches the width
  through cursor motion or a double-width character holds fewer characters than
  the width and is not recognised; and a line that merely happens to fill the
  width is joined to a successor it never continued, which costs more than a
  long panel line — the successor's text is read as part of the first line's
  URL, so a short diagnostic after a full-width one can be redacted away with
  it. Reading the display width exactly means emulating a terminal, which none
  of this is worth.
- **A cap withholds; it never publishes a fragment.** Joining lines forced this
  rule and then generalized it. Review broke the same assumption from opposite
  sides: the relay first published the aggregate at its cap and carried the tail
  forward so the *next* line could be redacted against it, and the answer was
  the other half — the fragment published at the break can itself be the first
  half of a secret, and nothing retracts it. The withholding is **stateful, not
  per line**: it runs until a line arrives that is non-empty AND does not fill
  the width (an empty remainder is what the rest of an over-long line looks like
  when its newline follows immediately, and taking that as the end published the
  continuation), and it takes whatever was already joined down with it — left
  behind, a held line came back attached to an ordinary line long after the
  block it belonged to was dropped. **Every bound has that property**, the pre-existing 64 KiB buffered-line
  cap included (`" ".repeat(65530) + "https://h/?sta"` then `te=…` leaked
  through that one on main). So a cap now drops instead, keeps dropping until a
  line arrives that does not fill the width — the lines between are the rest of
  the same block — and relays one `[N characters … withheld]` notice in place of
  what it dropped. The join's own cap is far below the line cap (8 KiB against
  64 KiB) because a join aggregates unrelated rows where the line cap only ever
  held one line, and the sanitizer's cost is paid on whatever it is handed:
  64 KiB of joined near-addresses cost one call **5.6 seconds** on the thread
  that serves the UI. Three quadratic paths were fixed rather than bounded
  around — the email rule now carries RFC 5321's length bounds (5.2 s → 23 ms),
  trailing whitespace is trimmed per line instead of by a pattern that rescans
  every suffix of a run of spaces (3.7 s → 0 ms), and `stripAnsi`'s OSC body
  excludes ESC, which also lets it end at the string terminator the way a
  terminal reads it (425 ms → 0 ms).
- **What a flush publishes is a fragment too, and the redaction answers for
  it.** A cancellation, a timeout and an exit all end in a flush, and what it
  publishes is whatever the CLI had printed so far — mid-echo, half a code;
  mid-write, a quoted value whose closing quote has not arrived. So the code
  removal takes a **trailing prefix** of a submitted code, across the CLI's own
  wrap, and the value's opening quote counts as part of an assignment's
  separator. The code pattern is built from caller input, so it is bounded: an
  8 KiB "code" built a regex Node refuses with a stack overflow, thrown out of
  the redaction carrying the pattern — and therefore the code — into the HTTP
  error.
- **Every path that ends a run flushes, cancellation included.** The exit
  callback that flushes is gated on a process the manager has already detached,
  so a cancelled run's held line — the user's only record of why they cancelled
  — was dropped, and Codex and Grok never flushed on cancel at all. The flush
  also has to happen **before** the attempt's scope is cleared, since a log line
  with no `accountId` and `attemptId: "unknown"` is dropped by the client
  (`useServerEvents.ts`) — which is what Antigravity's timeout was doing by
  failing before it killed. And what a flush publishes can be **half** an echoed
  code, which no whole-code match recognises, so the code removal takes a
  trailing prefix of a code as well as the code.
- **The rest of planning#586's family, each reproduced before it was fixed.**
  The sanitizer reads a token assignment written as quoted JSON
  (`{"access_token":"short.secret/value"}` matched no rule at all, being below
  the long-secret threshold), with the value ending at **its own** quote — since
  excluding both quote characters let `"short'private/secret"` through whole and
  published the tail of `"short\"private/secret"` — and that rule runs **before**
  the URL rule, which rewrites the escaping it reads. The refusal text goes
  through the same rules: req 4 is about which sentence the user gets, not about
  publishing it unread, and the requirement's own example passes through byte
  for byte (a guard test pins that with the sentence copied out of
  requirements.md), while `Error: token exchange failed: access_token=…` used to
  reach `failed.message` whole. Code removal takes the **longest** code first,
  because replacing `4/short` before `4/short.private/long` leaves the longer
  one's tail behind with nothing left to match it, and it tolerates whitespace
  **between** characters while being built from the code without its own: 16
  spaces inside a submitted code took 10 s on one line. Codex and Grok printed
  the CLI's raw chunks to the orchestrator log from their detection path — a
  redacted chunk is still half a secret when the split fell inside one, and
  `console.log` has no relay behind it, so both now log what the PANEL got — and
  both truncated their failure-buffer dump before redacting it rather than
  after. Every manager's spawn and process-error path redacts the message it
  hands the failure card and the terminal, not only the panel's copy. And a credential file that will not parse was logged with the parse
  error whole in all four managers, where Node quotes the bytes it tripped over
  (`Unexpected token 'y', ..."ss_token":ya29.secre"...`);
  `credentialParseFailure` drops the quoted context and keeps the reason.
- **What is NOT unwrapped: the refusal sentence.** It is read from the raw
  stderr buffer rather than through the relay, so a credential the CLI wrapped
  inside it stays half-redacted — left open deliberately, after both ways of
  closing it were tried and measured. Unwrapping the whole buffer joins the
  sign-in link, which is longer than the terminal, onto the `error:` line after
  it and hides the refusal completely; unwrapping the refusal's own lines joins
  the two sentences of the captured eligibility refusal into one, because its
  first line is 86 characters and the width test cannot tell a long line from a
  wrapped one. A certain cost to req 4 against a speculative gain. The concrete
  case — a submitted code quoted back across a wrap — is closed instead by the
  code removal tolerating whitespace between characters.
- **Refusals reach the user verbatim (req 4).** At sign-in: the manager
  emits `failed({reason: "error", message: <the stderr error: line>})` —
  `app-lifecycle.ts` forwards `message` and `useServerEvents.ts` prefers it
  over the generic copy (verified at source), so the eligibility sentence
  renders in the sign-in card as-is. At turn time: the adapter does **not**
  classify an `error:` line as `auth_required` (that path replaces the text
  with `AGENT_NOT_AUTHENTICATED_MESSAGE` in `agent-auth-handler.ts`); it ends
  the turn by the Phase 0 outcome rule (exit code + `result` received), and only
  once that rule has said error does it choose text: this process's stderr error
  line, else the result envelope's. Choosing the text and deciding the outcome
  are two separate steps, which is exactly what makes the envelope safe to read
  here and unsafe to read for the outcome. The sign-in run uses `--output-format
  text`, where the pinned CLI does print to stderr — with a capital `Error:`. The one exception is a
  missing credential before spawn, where the generic gate is the right
  answer. Same rule carries Google's 429 quota text to the user.
- **Key mode**: `settings.json` as above, and the adapter scrubs
  `GEMINI_API_KEY` when the account file is present (Grok's "file auth
  wins" rule; `HARNESS_CREDENTIAL_VARS.antigravity = ["GEMINI_API_KEY",
  "GOOGLE_API_KEY"]`). Egress: sign-in and refresh need
  Google's OAuth hosts and account mode talks to a host candidates.md does
  not name — measure both with a signed-in token before the allowlist tests
  are extended. Three of the four were found that way rather than read off a
  list: `daily-cloudcode-pa.googleapis.com` (the account-mode backend), and
  `www.googleapis.com` — the **eligibility check, which runs after the token
  exchange**. Blocked, the exchange succeeds, the token is written, and the run
  then ends `Error: Eligibility check failed: … lookup www.googleapis.com …
  server misbehaving`; the refusal outranks the token, correctly, so the account
  never connects and the user sees a sign-in that failed with a good credential
  on disk (observed in the dogfood, 2026-09-16). Allowing that host moved the
  same check one step further and it failed again — `failed to get profile
  picture: … lookup lh3.googleusercontent.com …`, this time on every **turn**,
  not only at sign-in. So `.googleusercontent.com` is allowed as a domain rather
  than a host: Google picks the shard (`lh3`…`lh6`) per account, and pinning the
  one this account got would break for the next. **Four hosts, three found by
  running it** — each after the previous one was allowed, which is the argument
  against reading an allowlist off a candidate list and calling it complete.

## Adapter (`session/agents/antigravity/`, Claude-shaped)

- **Spawn per turn**: `antigravity --print='' --input-format stream-json
  --output-format stream-json --dangerously-skip-permissions --model <id>
  [--effort <lvl>] [--conversation <id>] --print-timeout <n> --add-dir <cwd>`
  with cwd = the workspace, the prompt written to stdin as one
  `{"event":"user","message":{"content":"…"}}` line, then stdin closed —
  the prompt never rides argv (128 KiB ceiling; Grok's `--prompt-file`
  lesson). **`--add-dir` is load-bearing and was missing at launch.** The
  CLI's tools ignore the process cwd and operate under `HOME`, which here is
  a throwaway `/tmp` directory — so a turn read and wrote an empty scratch
  home and never touched the repository, while exiting 0 and reporting
  success. `init.cwd` echoes the spawn cwd either way, so nothing in the
  stream reveals it; only the tool arguments do. Measured on 1.1.27 with a
  minimal pair: `run_command`'s own `pwd` prints `HOME` without the flag and
  the repository with it
  ([the docs/272 run](../272-harness-conversion-verification/runs/2026-09-14-1050-antigravity-1.1.27.md)). The `conversation_id` from `init` is stored for `--conversation`
  on the next turn; an unknown id starts a new conversation with a warning
  (candidates.md) — surface it as Claude's resume-invalid recovery does.
- **Spawn home** (`makeSpawnHome`, Grok's shape): a throwaway `HOME` under
  `/tmp` holding `.gemini/antigravity-cli → <credential root>/.gemini/antigravity-cli`
  (a directory link: token, conversations, `mcp/` schema cache and
  `plugin_data/` stay durable and shared) and a fresh `.gemini/config/`
  written per spawn: `mcp_config.json` (Playwright + the `shipit` bridge +
  the user's servers with `$secret:` resolved, in `mcpServers` shape),
  `plugins/shipit/` (`plugin.json`; the instructions as a hook since 2026-12-01, see
  "How the instructions reach the model"; at launch `rules/AGENTS.md` = ShipIt's system
  prompt fragment **followed by the repository's own instructions**, read at
  spawn from the workspace's `AGENTS.md`, else `CLAUDE.md`, else `GEMINI.md`,
  under a heading naming the file — because the CLI reads none of them
  itself (probed above) and ShipIt's instruction builder does not include
  them for any harness; `skills/` = symlinks to the repo's `.claude/skills/*`
  for docs/209 disclosure) and `import_manifest.json` naming it. **Verify at
  implementation** that a hand-written `config/plugins/<name>/` +
  manifest entry is honoured without running `plugin install` (the probe ran
  the command; the files it wrote are exactly these), and that a symlinked
  skill directory inside the plugin is followed. Cleanup is `rmSync` on the
  throwaway root. **Why a throwaway root at all, given ShipIt already
  scopes homes:** in a session container every brokered run gets a
  provisioned `homeDir` of its own (`services/sub-agent.ts`, verified at
  source), but the session's own turns share one home, and in **local mode**
  (dogfood, `RUNTIME_MODE=local`) a spawn's `HOME` is the account root
  itself, so a turn and a brokered run would share one
  `config/mcp_config.json` — the exact race docs/274 hit. The throwaway root
  makes `config/` per-process in both cases; the durable link is what keeps
  the token, conversations and the MCP schema cache with the home the spawn
  was given. Built unconditionally (one code path), and cheap.
- **Event mapping** (`mapEvent`): `init` → `agent_init`; `agent_response`
  deltas → `agent_assistant` text; a `tool` step ACTIVE → tool_use (name +
  normalized input), DONE → `agent_tool_result` (`tool_info.output`);
  `error_message` → the error narration; the resume `system_message` notice
  is dropped; the `result` envelope is **buffered, not emitted**: the
  adapter waits for process close and emits exactly one `agent_result`,
  success only when the exit code is zero AND a `result` was received
  (tokens summed from this stream's steps, cost priced from the
  catalogue), error otherwise with this process's stderr text — the Phase 0
  outcome rule, applied once. A truncated stream (no `result`) is therefore
  an error turn by construction, whatever text preceded it. Conformance
  fixtures replay the vendored captures byte for byte.
- **Permission gate**: none at launch (req 8) — `--dangerously-skip-permissions`
  always; the `PreToolUse` hook (`hooks.json` in the plugin) is the tracked
  guarded-mode follow-up.
- **Session naming**: `--output-format json` is Antigravity's own envelope
  (`result.response`), so a `parseAntigravityJson` beside `parseGrokJson`,
  under a scratch home as Grok's naming runs get.
- Env discipline at spawn, Grok's shape, not Claude's: `resolveAgentHome()`
  → `scrubHarnessEnvCredentials(env, "antigravity")` → deliver the routed
  credential to `routing.credentialTarget` and the endpoint to
  `GOOGLE_GEMINI_BASE_URL = routing.baseUrl` in the adapter itself.
  `scrubEnvAuthForScopedHome` and `applyServiceRouting` (`spawn-routing.ts`)
  are Anthropic-specific — the latter sets `ANTHROPIC_BASE_URL` — and are
  not reused (verified at source). Also unset `GOOGLE_API_KEY` /
  `AGY_ADC_AUTH` / `GOOGLE_APPLICATION_CREDENTIALS` so ADC cannot bill a
  different Google account (the probes unset them for the same reason). The
  naming run takes the same env path under its scratch home.

## Follow-ups tracked on planning#543, not in this feature

Guarded mode via `PreToolUse` (req 8); images (`supportsImages`, probe with
a negative control); steering via the resident `--input-format stream-json`
process; goals via the CLI's `/goal`; an account-usage reader if one
exists. Each is a `false` of the not-wired kind and says so beside the
flag. `supportsReview` is not on this list: its probe is part of this
feature (item 15) and sets the launch value — it ran on 2026-09-14 once the
key became billable, and set it to `true`
([`probes/review.ndjson`](./probes/review.ndjson): the CLI ran
`shipit agent run --role reviewer` itself at depth 0, polled it while it was
backgrounded, read the markdown off stdout and applied the fixes, in one
419 s turn).

**ACCOUNT mode was measured on 2026-09-14**, after a human completed a Google
sign-in once. Getting that far took a fix of its own: the sign-in spawns on a
**pty**, because the CLI starts an interactive login only when stdin is a
character device and refuses on a pipe — and a pipe is what delivering the pasted
code requires, so the shipped flow could never complete. Phase 0 missed it
because `probe.sh` ran the CLI from a shell, where stdin was already interactive;
the probe and production differed in invocation shape, not in version or
environment (`probes/signin-stdin-shape.md`).

The three items that waited on the sign-in are all closed, and each was a defect:

- **A dogfood turn on the account billing route** — done twice
  (`probes/account-spawn.log`, `probes/account-turn-history.json`), and the
  docs/272 Step 4 matrix was re-run on that route.
- **The freshness fixture** — a real capture now, and it corrected the reader: a
  sign-in writes `{auth_method, token:{…}}`, so every real token read `null` at
  the top level (`token-freshness=unorderable outcome=stranded-rotation`).
  Account identity is honestly ABSENT: a `consumer` token carries no `id_token`.
- **The account-mode egress host** — observed, and the inferred one was wrong. A
  real account turn called `daily-cloudcode-pa.googleapis.com`; the bare
  `cloudcode-pa.googleapis.com` from the compiled host list appeared nowhere, and
  allowlist entries are exact unless they start with a dot. Both are listed now.
