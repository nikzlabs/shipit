# Antigravity CLI 1.5.16 — conversion run, 2026-12-01

Version bump 1.1.27 → 1.5.16 (published 2026-11-24), made because 1.1.27 refuses
every Gemini 4 model. Key mode, real turns through ShipIt's own adapter
(`AntigravityAdapter`), binary extracted into a read-only directory.
Verdict: **PASS in key mode; account mode not run** (no signed-in account).

Capture: `docs/301-antigravity-harness/probes/tour-1516.ndjson`
(`gemini-4-hydrogen`, high). A second tour on `gemini-3.8-flash` gave the same
tool names, so the change belongs to the CLI and not to the model.

| Surface | 1.1.27 | 1.5.16 | Handling |
|---|---|---|---|
| Read / write / edit | `view_file`, `write_to_file`, `replace_file_content` (`AbsolutePath`, `TargetFile`) | `read_file`, `write_file`, `edit_file` (`Path`) | mapped; the stream still carries no file content |
| To-do list | none (a file in `brain/`) | `update_steps` `{steps:[{title,status}]}` | mapped to `TodoWrite`; `done` and `skipped` become `completed` |
| Subagent | not offered to the model | `step_type: "subagent"` with `subagent_info` | an `Agent` card; the report is not in the stream |
| Shell output | bare | prefixed with `Created At:` / `Completed At:` | prefix removed |
| Search | `grep_search`, `find_by_name`, `list_dir` | not offered; the model uses `run_command` | nothing to do |
| `init.tools` | 57 | 60 (+ `list_plugin_accounts`, `run_workflow`, `search_marketplace`) | declared |
| stderr on a failure | `error:` line | `error:` line, then `AGY_ERROR: {json}` | the JSON copy is dropped |

Unchanged, measured on 1.5.16: `--add-dir`, resume by `--conversation` with
cumulative `result.usage`, the MCP schema read before the first call, plugin rules,
skills and MCP without a manifest, exit code on a refusal, `--output-format json`
for naming, `AGY_CLI_DISABLE_AUTO_UPDATE`, and the pty sign-in up to the token
exchange (a false code gives `invalid_grant`). The token file is read from the same
path: a false unexpired token reaches Google and gets 401 on both versions.

Not re-measured: tools-off (the refusal stays), `/compact`, `supportsReview`, and
every account-mode turn.

Found, older than this change, not fixed here: the CLI cuts each rule file at
24,000 bytes on 1.1.27 **and** 1.5.16. ShipIt writes its whole prompt
(65,364 characters) and the repository's instructions as one rule file, so most of
it does not reach the model. The CLI also reads a workspace `AGENTS.md` and
`GEMINI.md` by itself on both versions once `--add-dir` names the workspace, so
`AGENTS.md` arrives twice.
