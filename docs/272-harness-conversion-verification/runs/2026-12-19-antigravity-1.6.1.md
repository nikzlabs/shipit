# Antigravity CLI 1.6.1 — conversion run, 2026-12-19

Version bump 1.5.16 → 1.6.1 (published 2026-12-18). The user waived the 7-day rule.
Both Linux tarballs match the SHA-256 digests GitHub lists for the release. Key mode,
binary extracted outside the repository, scratch `HOME`.
Verdict: **PASS in key mode, no delta; account mode not run** (no signed-in account).

Capture: `docs/301-antigravity-harness/probes/tour-161.ndjson`
(`gemini-4-hydrogen`, high, the docs/272 tour prompt).

| Check | Result |
|---|---|
| Event types, step types, tool names, input keys | same as 1.5.16 |
| Every JSON field path in the stream | same as 1.5.16 |
| `init.tools` | the same 60 names |
| Replay through `AntigravityAdapter` (the 1.5.16 tour test's assertions) | pass: TodoWrite, Read, Write, Edit, Bash, Agent; every call answered; success |
| Prompt on stdin (`--print= --input-format stream-json`) | works |
| Resume with `--conversation`, cumulative `result.usage` | works |
| `PreInvocation` hook from ShipIt's plugin (`makeAntigravitySpawnHome`) before the first model call | works: the model answered with a codeword only the hook carried, without tools |
| `gemini-4-hydrogen`, `gemini-4-neon` (xhigh), `gemini-3.8-flash` turns | succeed |
| `antigravity models` with a key | Neon, Carbon, Hydrogen, Argon, 3.8/3.7/3.6 Flash, 3.1 Pro; same efforts as the catalogue |

Changed, and how it is handled:

- **Unknown `--conversation` id** (since 1.5.20): exit 1 and
  `conversation "<id>" not found` instead of a new conversation. The adapter
  reports it as a failed turn; no code change.
- **`read_file` without line numbers** (1.6.1): its stream output is a summary
  (`1 lines, 32 bytes`) on both versions, so nothing ShipIt reads changed.
- **Subagents run without `update_steps`** (1.6.0): the main agent's to-do list is
  unchanged.
- **`gemini-helium` with a key**: not listed, and `--model gemini-helium` is
  refused, with or without `--effort`. The key-mode catalogue has no Helium row.

Not re-measured: tools-off, `/compact`, `supportsReview`, sign-in, and every
account-mode turn.
