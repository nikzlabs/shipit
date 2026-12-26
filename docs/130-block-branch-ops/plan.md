---
issue: planning#631
title: Keep the agent on the session branch (branch-op block hook)
description: The PreToolUse hook that refuses branch moves, destructive git during merged-branch recovery, and self-matching process tests.
---

# 130 — Keep the agent on the session branch (branch-op block hook)

## Summary

Every ShipIt session is created on its own dedicated branch — auto-commit,
auto-push, and `gh pr create` all target it. The agent sometimes runs
`git checkout -b …` (typically right before `gh pr create`), which strands
the turn's work on a branch ShipIt isn't tracking: the commit lands nowhere
useful and the PR is opened empty.

The system prompt already tells the agent not to create branches
(`agent-instructions.ts`), but the Claude Code CLI injects its own built-in
git guidance ("if on the default branch, branch first") that the agent
sometimes follows instead. Prompt-level instructions lose to prompt-level
instructions.

This feature adds a **PreToolUse hook** that structurally blocks
branch-creating / branch-switching `git` commands, regardless of prompt
precedence — the same enforcement-at-the-hook-layer pattern as
docs/129-stop-hook-pr-enforcement.

## Design

### The hook

`docker/agent-hooks/block-branch-ops.mjs` — a small Node script (no deps,
runs under the session-worker image's `node`). It reads the Claude Code
PreToolUse JSON envelope on stdin and:

- Fails open (exit 0) for non-`Bash` tools, empty commands, or unparseable
  stdin — the prompt instruction remains the first line of defense.
- Cuts the text that does not run in this container — a heredoc body that is
  data, and an `ssh` command's remote command (see
  [What the git rules read](#what-the-git-rules-read-only-what-runs-in-this-container)).
- Splits the rest on shell separators (`&&`, `||`, `;`, `|`,
  newlines) and inspects each segment that actually invokes `git` (stepping
  past leading `VAR=value` env assignments and git's own global options). A
  redirection is not an argument: it does not hide a branch move, and does not
  make a `git branch` listing one (not read: `>|`, which is split as a pipe, and `>(…)`).
- Blocks (exit 2, reason on stderr) when a segment is:
  - `git checkout -b` / `-B`
  - `git checkout <branch>` — only the unambiguous form; a name carrying `.`,
    `/` or `\`, a name that is a path here, and any `--` / `-p` form stay
    allowed (docs/312-base-branch-push-protection)
  - `git switch -c` / `-C` / `--create` / `--orphan`, or `git switch <branch>`
    (a plain switch moves off the session branch)
  - `git branch <name>` without a delete (`-d`/`-D`/`--delete`) or list
    (`--list`, `-a`, `--merged`, `--contains`, …) flag — i.e. create / rename / move
  - `git worktree add` with `-f` / `--force` / `-B`, or without `-b`,
    `--orphan`, `-d` or `--detach` — i.e. a worktree on an existing branch
- Allows everything else, including `git checkout -- <file>` (discard
  changes), `git branch` / `git branch -a` (list), `git branch -d`
  (delete), and `git worktree add -b <new-branch>` / `--detach`.

**Why a worktree on a new branch is allowed (2026-11-03).** Every
`git worktree add` was refused at first, which also stopped agents in one
session from working in parallel, each in its own tree. A worktree does not
strand work the way a branch switch does: the main checkout stays on the
session branch, and work in a worktree reaches the PR only when the agent
merges it back, which the agent prompt (`git-workflow.md`) and
`shipit-docs/github.md` say.

A worktree on an EXISTING branch stays refused, because ShipIt moves two
branch refs that such a tree could hold. The session branch: `--force` checks
it out in a second tree, a commit there leaves `/workspace`'s index stale, and
the next auto-commit writes the old files back over it. The base branch:
`syncLocalDefaultBranchToOrigin` (`git-utils.ts`) advances it with
`update-ref`, which leaves a tree on it with a moved `HEAD` and an unchanged
index, and the rebase driver's `git branch -f` refuses a branch checked out
elsewhere and swallows the error. A new branch or a detached `HEAD` is in
neither position. `-B` is refused too, because it resets an existing branch.

The other new hazard is auto-commit's `git add -A`, which stages a worktree
inside `/workspace` as an embedded repository (a `160000` gitlink). Claude's
worktree tools put their trees under `.claude/worktrees/`, so
`ensureWorkspaceGitExcluded` (`shared/git.ts`) adds that path to
`.git/info/exclude` beside `.pnpm-store/`. A worktree the agent places
elsewhere in the repo is not covered; the docs tell it where to put one.
Claude's own worktree tools run `git worktree add -B <a branch of their own>`
outside Bash (read from the CLI binary, 2026-11-03), so this hook does not see
them, and the branch they reset is one they named for the worktree. `git checkout` / `git switch` inside a worktree
are still judged by the rules above, because the hook cannot tell which tree a
command runs in.

It's a heuristic, not a shell parser: exotic quoting can slip a false
negative through, which is acceptable. False positives are avoided by
requiring `git` to be the command token of a segment.

### What the git rules read: only what runs in this container

**What the guard is.** A mistake-preventer for the agent, not a security
boundary. It reads command text, fails open, is Claude-only, does not cover the
terminal panel, and has always passed `bash -c 'git checkout main'`. ShipIt's
own pushes are guarded separately on the orchestrator side
(docs/312-base-branch-push-protection, layers 1 and 2); a raw git command the
hook misses is not. So an exemption here must keep an *accidental* branch move
refused. It need not resist an agent that sets out to get around the guard, and
it should be no larger than that.

**The defect (2026-10-01).** The rules split the command text and judged every
segment that starts with `git`, so they also refused text that does not run
here:

- **git on an SSH destination.** A heredoc on the stdin of `ssh <host> bash -s`,
  or a quoted remote command, `ssh <host> 'cd x && git checkout y'`, which the
  split cuts inside the quotes. Neither can move the session's branch. The way
  out was to copy a script to the host, which needed the user's approval.
- **Prose in a heredoc.** A `shipit session create --prompt-file -`,
  `gh pr create --body-file -` or `shipit issue comment --body-file -` body
  with a line that starts with `git checkout`. That text is data.

**The fix: cut what does not run here, then judge the rest as before.** Two
cuts run before the split; `offends` and `offendsDestructive` are unchanged.

1. **A heredoc body is cut only when it is data** (`commandsRunHere`). Data
   means three things. The delimiter is quoted (`<<'EOF'`, `<<"EOF"`,
   `<<\EOF`), so bash expands nothing in the body. Every command in the
   pipeline it feeds is a data reader — `cat`, `tee`, `gh`, `shipit`, or an
   `ssh` that runs nothing here (`feedsOnlyDataReaders`) — and the pipeline is
   finished on its line. And the command text has no group or substitution
   anywhere outside data bodies: no unquoted `(`, `)` or backtick, and no `{`,
   `}` or reserved word (`if`, `for`, `case`, …) as a command. Every other body
   is kept as written. The scanner reads quotes and comments across lines, so
   `'a <<EOF'` and `# a <<EOF` open nothing, and a `\` continuation starts the
   body after the joined line, as in bash.
2. **The words of an `ssh` command are cut** (`withoutSshRemoteCommands`), from
   after `ssh` to the end of that simple command. This uses the process-test
   rule's quote-aware tokenizer, so a `&&` inside the remote command stays
   inside and one outside ends it: `ssh host true && git checkout main` is
   still refused. An ssh that runs something here first is not cut: a `$(` or
   a backtick outside single quotes, an option that runs a command
   (`ProxyCommand`, `LocalCommand`, `KnownHostsCommand`, `Match exec`), or a
   `-F` config file, which can hold one.

Decisions, and why:

- **Data readers are listed, not shells.** The first version listed shells and
  cut every other body. Review found local readers it had no word for:
  `source /dev/stdin`, `{ true; bash; } <<EOF`, `$shell -s`, a pipe that names
  `bash` after the body, `x=$(cat <<EOF …); eval "$x"`. Each was a refusal the
  old hook had and the new one lost. Listing the readers that cannot run their
  input keeps every unknown reader judged, as before, and it is less mechanism.
  The list is the readers the incidents and ShipIt's own instructions use;
  `git` is not on it, because a `!` alias can run stdin. A redirection written
  against the name (`cat>notes.md`, `cat<<'EOF'`) does not change the program.
- **An ssh that runs something here is not a data reader.** A `ProxyCommand`
  runs here and inherits ssh's file descriptors, so
  `ssh -o 'ProxyCommand=bash /dev/fd/2' host 2<<'EOF'` runs the body here.
- **Any group or substitution keeps every body.** Rounds 3 and 4 of review
  found bodies whose output a construct on another line runs here:
  `source <(` above the heredoc, `{ … } | bash` and `if …; fi | bash` around
  it, a backtick substitution over several lines, and a `case` pattern's `)`
  that a parenthesis counter reads as the end of the `$(` it is inside.
  Knowing where each construct ends means parsing bash, which a
  mistake-preventer does not need. The incident shapes have no group or
  substitution. The cost is the old false refusal when a data heredoc shares
  its command with a loop, a group or an unquoted `$(…)`.
- **Only the pipeline the heredoc feeds decides.** A data reader on a line that
  also runs a shell elsewhere is still data:
  `bash --version && gh pr create --body-file - <<'EOF'` is cut, and so is
  `gh pr create --title bash …`, where `bash` is an argument.
- **An unquoted delimiter keeps the body judged.** bash expands `$(…)` in that
  body here, and it joins a `\`-ended line before it looks for the delimiter.
  ShipIt's instructions already ask for `<<'EOF'`, and `ssh.md` now says why.
  A `\`-ended line in an unquoted body makes the end of the body uncertain, so
  the whole text is judged as written.
- **A kept body is not read again.** The first version read a shell's body as
  a script and cut its own data heredocs. That is wrong for an unquoted body,
  where the outer shell runs the substitutions, and the cases it allowed
  (`bash <<'EOF'` around an ssh or a `gh` heredoc) are rare. Kept bodies are
  judged as written, as before.
- **Only an `ssh` in command position is remote.** A wrapped
  `timeout 60 ssh host '…'` or `sshpass … ssh` is read as before, including the
  split inside its quotes. Knowing wrappers is more mechanism than that false
  refusal is worth: ssh takes its own limits (`-o ConnectTimeout=`,
  `-o ServerAliveInterval=`), and `shipit-docs/ssh.md` says so.
- **`ssh localhost` is not special-cased.** The session image installs
  `openssh-client` and no `sshd`, and ShipIt signs only for a granted
  destination. The one granted destination that could reach this checkout is
  the ShipIt host itself, which `ssh.md` already names as breaking its
  guarantees, and there it is reachable only by the checkout's host path.
  Using ssh to move the local branch is a deliberate act, which this guard
  never claimed to stop.
- **A heredoc that a local shell reads is still judged.** `bash -s <<'EOF'`
  with a `git checkout main` line is refused exactly as before.
- **Writing a script is not running it.** `cat > fix.sh <<'EOF'` is data, and
  a later `bash fix.sh` is not read — as with the Write tool, which the guard
  never saw.
- **`scp` and `rsync` need nothing.** They carry no remote command text, so
  they never put a `git` segment in front of the rules. `rsync --rsync-path=…`
  carries command text, and nobody moves a branch through it by mistake.
- **The split stays blind to quotes.** A quote-aware split would also stop
  refusing prose in a quoted string (`git commit -m 'a; git checkout main'`),
  but it would stop refusing `bash -c 'cd x && git checkout main'` too, and that
  runs here. The refusal is an accident of the split, and it is kept.
- **Unreadable input falls back to the old reading.** A delimiter that does
  not end where its word ends (`<<EOF.txt`, `<<E"OF"`, the shift in
  `$((1<<2))`), or a double-quoted one with a backslash (`<<"E\\OF"`, which
  bash reads as `E\OF`), judges the whole text as written. Skipping only that
  opener is not enough: its body is then read as commands, and an opener-like
  line in it can swallow a command that bash runs after the real delimiter.
  Quoting the tokenizer cannot close cuts nothing, and a throw judges the text
  as written.
- **The process-test rule is unchanged.** It keeps `withoutHeredocBodies`,
  which drops every heredoc body. The git rules have their own scanner because
  making the shared one read quotes would change what the process test reads.

What still refuses text that does not run here, each the old behaviour: a body
whose reader is not on the list (`python3 -`, `psql`, `timeout 60 ssh …`); an
unquoted delimiter; a data heredoc in a command that also has a group, a loop
or an unquoted substitution; a heredoc inside `bash -c '…'`, inside `"$(…)"`
(`gh pr create --body "$(cat <<'EOF' …)"`) or inside a shell's heredoc; a remote
command with a local substitution (`ssh host "cd $(pwd) && git checkout x"`);
and anything the scanner cannot read.

**How it was checked.** Besides the unit tests, a differential oracle generated
commands from two levels of about 55 wrappers (ssh in each form, heredocs into
data readers, shells, `source`, groups, `if` and `case`, open and continued
pipes, substitutions and backticks over several lines, odd delimiters, comments
and quotes) around a branch switch, and ran each three ways: through the old
hook, through the new one, and through bash with a `git` that logs its calls
and an `ssh` that runs only its `ProxyCommand`, `LocalCommand` and
`KnownHostsCommand`. The same run was repeated for `git reset --hard` under the
destructive guard. The result is in the pull request. Four rounds of
independent review found the gaps listed above; the oracle and the unit tests
now cover each of them.

### Second rule — destructive git on a merged branch (planning#267)

The same hook carries a second, **conditional** rule. `shipit branch
reset-to-base` (docs/239) fails closed on a safety gate — `HEAD ===
mergedHeadSha`, clean tree, on the session branch, no in-progress sequencer —
and that refusal is what turns three hazards (a wake queued behind uncommitted
work, a branch advanced between merge and detection, a duplicate wake after a
restart) from unrecoverable data loss into a visible no-op. The refusal was
prompt-mediated only: a refused agent could run `git reset --hard origin/main`
and reproduce the loss in one line. This is the same "prompt precedence is not
enough" argument that created the hook.

**Blocked when armed:** `git reset --hard`, `git checkout -f` / `--force`,
`git push -f` / `--force` / `--force-with-lease[=…]` / `--force-if-includes[=…]`,
any `git rebase` that STARTS one, and `git pull --rebase` / `-r` — the same
rewrite under another name, and the form an agent reaches for once the plain
`rebase` is refused. (`git -c pull.rebase=true pull` sets it through config the
hook does not read; that is the same exotic-form false negative the heuristic
already accepts.)

The rebase clause was added after the 2026-08-30 incident (see
`docs/218-auto-reset-merged-branch-on-continue/plan.md` → "Continuing after the
reset"). It closes a gap rather than widening the rule: a rebase reaches the same
end state as the hard reset beside it, and in this exact window it is the wrong
tool twice over — add/add conflicts against a squash-merged base, plus stranded
published commits that no later plain auto-push can ever land. CLAUDE.md
post-turn invariant 4 already said "never a rebase" here; this is the structural
half of that sentence.

**Not blocked:** a mixed/soft reset, `git checkout -- <path>`, a plain push, a
plain `git pull` (it merges, so it loses nothing), `git rebase --help`,
`git rebase --continue` / `--abort` / `--skip` / `--quit` / `--edit-todo` /
`--show-current-patch` (a rebase already in flight must stay exitable — blocking
`--abort` would trap the agent inside it), and `shipit branch reset-to-base`
itself (it relays to the orchestrator, so no `git` runs in the agent's shell —
and the hook only matches segments whose command token is `git`).

**Scoping — deliberately not a blanket block.** `git reset --hard` has
legitimate uses (throwing away a local mess the user asked to discard), so the
rule is armed only in the state the reset command guards: the session row
carries a `mergedHeadSha`. That answer reaches the hook on two paths. Neither is
a file or a variable that a command of the agent's sets: the worker answers from
the orchestrator's session row, and the hook's environment is the CLI's own.

```
for each Bash call with a segment that a destructive rule would refuse
block-branch-ops.mjs   GET <worker>/agent-ops/branch/destructive-git-guard
        ▼
session/agent-ops-routes.ts   relays for the worker's own session
        ▼
api-routes-git.ts   GET /api/sessions/:id/branch/destructive-git-guard
                    → { guarded: Boolean(session.mergedHeadSha) }

at spawn: the answer when the read above gets none
session-agent-run-params.ts   guardDestructiveGitActive = Boolean(session.mergedHeadSha)
        ▼
agents/claude/run-params-prep.ts   → params.guardDestructiveGit
        ▼
claude/adapter.ts → claude/process.ts   spawnEnv.SHIPIT_GUARD_DESTRUCTIVE_GIT = "1"
```

`mergedHeadSha` is the right anchor rather than a new flag: it is set at merge
detection and dropped by `clearMerged` (`sessions.ts`), which the re-arm after a
successful reset calls (`services/pr-rearm.ts`), so the guard arms and disarms
itself with no extra bookkeeping. Sandbox sessions never carry one, and the
hook's docs/211 early exit covers them regardless.

#### 2026-10-13 — the hook reads the merged state for each command (planning#694)

**The defect.** The hook read the state from its environment only, and a
process keeps the environment it started with. Under live steering (docs/140)
one CLI process serves many turns, so a process that started before the merge
ran its later turns without the guard. Since `docs/329-user-steers-every-turn`
that includes the self-merge wake, the turn the guard exists for. This plan had
said that a wake always started a new process.

**How it works now.** When a segment of a Bash command matches a destructive
rule, and only then, the hook asks the session worker, which relays to the
orchestrator. Most commands match no destructive rule and cost no request. The
hook asks once for each Bash call, before the command runs, and waits 3 seconds
at most. The relay limits each attempt to 1 second, so a worker that still
holds the orchestrator's old address first (planning#626) reaches the next
address inside the hook's wait.

The hook asks with `node:http` and `agent: false`. Under
`NODE_USE_ENV_PROXY=1` (or `--use-env-proxy`) with `HTTP_PROXY` set and no
`NO_PROXY` entry for loopback, Node sends `fetch` and the default `http` agent
to the proxy, and the first version of this read used `fetch`. `agent: false`
makes a new agent with no `proxyEnv`, which gets no proxy configuration. The
worker's relay (`orchestrator-client.ts`) uses the same option. Measured on
Node 24.15, the version of the session-worker image.

With an answer, a turn on a merged branch is guarded on a resident process as
on a new one, and a turn after the reset is not. A reset or a recorded merge in
the middle of a turn takes effect at the next Bash call. With no answer (no
worker, no orchestrator, a status that is not 2xx, a body with no boolean or
longer than 1024 characters) the hook takes the value its process started
with, which is the earlier behaviour.

**Why the resident process is not retired instead.** The other fix was to add
the merged state to `sessionSpawnIdentity` (`service-routing.ts`), so that a
change retires the resident as a model change does. It is fewer lines, and it
does not hold the requirement:

- A resident that ShipIt adopts after an orchestrator restart has no recorded
  spawn identity, and `releaseResidentOnSpawnChange` leaves such a process
  alone. Each ShipIt update restarts the orchestrator, so a process from before
  the merge would stay unguarded.
- A retirement happens only when a turn starts. It cannot follow a reset or a
  merge during a turn, and a process that started guarded and reset its branch
  in that turn is retired once more at the next one.
- It has costs that buy nothing. The interactive path compares the identity
  before the pre-turn reset runs (`ws-handlers/agent-execution.ts`), so on the
  usual path (merge, next message, automatic reset) it would retire the
  resident for a guard the new process then starts without. Each retirement
  ends the agent's background jobs.

**Limits.**

- The answer is as new as the session row. Merge detection is poll-driven and
  is refreshed at turn admission (`docs/282-merge-race-at-turn-admission`).
- Two requests near this one still follow the proxy variables when their
  process has them: local mode's relay (`local-agent-ops.ts`, the default
  `http` agent) and the `shipit` commands (`agent-shim/shim-common.ts`,
  `fetch`). If the proxy does not pass such a request on, the hook gets no
  answer in local mode and takes the spawn value, and the
  `shipit branch reset-to-base` that the refusal names fails. ShipIt sets no
  such variable.
- A session container on an older image keeps the older hook until ShipIt
  replaces the container. A new hook on an older worker gets a 404 and takes
  the spawn value.

### Third rule — a process test that matches its own command line

Always on, and the only rule here that is not about `git`. The Bash tool runs a
command as `bash -c '<the whole command>'`, so every literal in the command is
part of the command line of the process running it — and `pgrep -f` / `pkill -f`
match full command lines. A pattern written in the command therefore matches the
shell running it.

**The precise claim, because a looser one is false.** This holds while that
shell is still alive to be matched, and here it always is: the harness appends
`&& pwd -P >| /tmp/claude-<id>-cwd`, so the agent's command is never the last
thing the shell does. Measured — `bash -c 'pgrep -fc UNIQUE'` alone reports **0**,
because bash `exec`s the final external command and replaces itself, while
`bash -c 'pgrep -fc UNIQUE; echo done'` reports **1**. So the rule rests on the
wrapper's trailing command, which is a property of the harness rather than a law
about shells, and it is worth knowing that the upstream fix this repository
cannot make — keeping the command text out of the wrapper's argv — would retire
this rule rather than change it.

**Blocked:** a readable `pgrep -f` / `pkill -f` whose pattern is a plain literal
that appears in the command text. **Not blocked:** every form that
excludes the caller (`-A`, `-P`, `-x`, `-v`, a uid or session filter), a pattern
with a regex metacharacter, a `$` or a backtick (`'[v]itest'`, `'(a|b)'`,
`"$PAT"`), `pgrep` without `-f` (it matches a
process *name*), an option the hook does not know, two operands, and quoting that
never closes. The option
list is an allowlist on purpose: only options that provably cannot change
whether the caller matches are understood, and anything else means no judgement,
because refusing the fix would be the worst outcome available.

Quoting is the line between code and data, so a loop inside `printf '…'`, an
`echo "…"` or a heredoc body is left alone; `#` comments are dropped for the
same reason. The match itself is a substring test, which is sound: the harness
embeds the command text in the process's argv, and an ERE without metacharacters
matches only itself. No pattern is compiled, so none can stall the hook.

**What the tokenizer has to get right, each found by a review hunting for false
refusals.** Leaving the loop condition exposed four ways to refuse correct work,
because a loop condition is a small, tidy region and the whole command is not:

- **Command position.** `echo pgrep -f x` prints a word; it runs no `pgrep`.
  Tokens now carry whether they are the command of a simple command, which an
  env assignment (`VAR=v pgrep …`) and a reserved word (`until`, `!`, `then`, …)
  preserve and an ordinary word ends.
- **Redirections do not end the arguments.** `pgrep -f x >/dev/null -A` passes
  `-A` to `pgrep`, and stopping the scan at the redirection read it as a plain
  `-f` and refused the very escape the message recommends. The scan steps over
  a redirection and its operand and keeps reading. Relatedly `2>&1` is one
  redirection word: reading its `&` as a control operator left a stray `1` that
  looked like a second pattern, which declined to judge `… >/dev/null 2>&1` —
  the commonest shape there is.
- **A newline ends a command.** Treated as plain whitespace, one line's
  arguments ran into the next, read as a second operand, and declined. Multi-line
  commands are most of what an agent writes.
- **A line continuation is removed, not turned into a newline.** Seeding a word
  with it hid the `#` on the next line from the comment test, so
  `echo one \` + `# note ; pgrep -f x` — which bash only echoes — was refused.
- **`pgrep` compiles POSIX ERE, and JS has no equal.** An earlier version compiled
  patterns as a JS `RegExp` and refused correct commands: ERE's `[[:digit:]]+`
  wants digits, JS reads it as a set of `[:digt` plus `]+` and matches the
  pattern's own text. So only literals are judged. The cost is a miss:
  `pgrep -f '(myjob|other)'` does match its own text and is let through.
- **A pipe means someone else reads the result — for `pgrep` only.**
  `pgrep -af x | grep -v '[p]grep'` filters the wrapper back out and is correct,
  and no reading of the filter is anything but a guess. `pkill` is not exempt:
  the signal is sent before anything downstream sees a byte, and
  `pkill -f <self-matching> | cat` was measured still killing the shell.
- **Quoting is read as bash reads it, not approximately.** Inside double quotes
  a backslash survives unless it escapes ``$ ` " \`` or a newline, so
  `"job\.js"` reaches `pgrep` as a literal dot; consuming it made the dot match
  anything and refused a correct command. A heredoc delimiter may be quoted,
  backslash-escaped or carry a hyphen, and one line may open two — each missed
  delimiter read a `cat`'s data as commands.
- **An opening `^` anchor cannot be judged from the submitted text.** The real
  argv starts with the wrapper, so `^pgrep…` never matches it, while the text
  the hook holds does start with `pgrep`. Declined.

The second and third of these were found by successive reviews asked to hunt for
false refusals, which is the standing lesson: the refusal is cheap to get wrong
in a direction nobody sees, because a refused agent rewrites its command and
moves on.

**Why it is not scoped to wait loops.** It first shipped judging only `until` /
`while` conditions, after a loop ran 36 minutes against a test run that had
already finished. The one-shot form was left alone on the reasoning that
"matching itself costs one extra line of output". That was wrong, and a second
incident refuted it: `pgrep -f` **exits 0** and `pgrep -fc` **counts 1** on the
strength of the self-match, so a bare liveness check returns a wrong answer with
nothing in the output to notice, and the agent told the user a suite was still
running minutes after it finished. `pkill -f` is worse than wrong — measured
here, it signals the shell running it, so the tool call dies part-way with no
error. Dropping the loop scope also removed the code that found loop conditions:
the rule judges the test, and a test that cannot change is broken with or
without a loop around it.

The refusal names the pattern and the ways out, and the escapes it recommends
are escapes the hook actually leaves alone — pinned by a test, so the advice
cannot drift from the behaviour. `pkill` gets a different message: the pgrep
advice is all about waiting, and none of it applies to a kill.

**The Monitor tool gets the same judgment (planning#710).** Monitor runs its
`command` in the same wrapper — measured 2026-10-28, its shell's argv is
`/bin/bash -c '… eval '<the command>' && pwd -P >| /tmp/claude-<id>-cwd'` — so a
pattern written there matches its own shell too. Its input field is `command`,
as for Bash, so the hook is registered for `Bash|Monitor` and judges both
alike, the git rules included. Before that, a self-matching wait written as a
Monitor never reached the hook, and the chat showed it as "Waiting for: …"
until the monitor's timeout.

### Wire-up — always-on settings file

Previously `managed-settings.json` was passed to the Claude CLI only when
`autoCreatePr` was on (docs/129). Branch-stranding happens regardless of
that setting, so the settings file is now passed **unconditionally** for the
`claude` agent. To keep PR enforcement opt-in, the Stop hook self-gates:

```
agent-execution.ts
  settingsPath = agentId === "claude" ? "/etc/shipit/managed-settings.json" : undefined
  autoCreatePr = autoCreatePrActive
        │
        ▼
claude.ts → claude CLI
  --settings <path>                       → registers BOTH hooks
  env SHIPIT_AUTO_CREATE_PR=1 (iff autoCreatePr) → consumed by the Stop hook
        │
        ├── PreToolUse: block-branch-ops.mjs   — always runs
        └── Stop:       stop-pr-check.sh        — runs, but exits early
                                                  unless SHIPIT_AUTO_CREATE_PR=1
```

### Files

| File | Role |
|---|---|
| `docker/agent-hooks/block-branch-ops.mjs` | New PreToolUse hook. Node, no deps. Blocks branch create/switch, and (planning#267, while the session's branch is merged) destructive git. |
| `docker/agent-hooks/managed-settings.json` | Adds the `PreToolUse` entry (matcher `Bash\|Monitor`; `Monitor` since planning#710) alongside the existing `Stop` entry. Also carries `"includeCoAuthoredBy": false` (always-on, ungated) so the Claude CLI drops the `Co-Authored-By: Claude` commit trailer and the `🤖 Generated with Claude Code` PR footer — ShipIt owns the commit/PR surface, so the upstream attribution is noise. Takes effect on the next session-worker image rebuild (the file is `COPY`'d in, not mounted). |
| `docker/agent-hooks/stop-pr-check.sh` | Early-exits unless `SHIPIT_AUTO_CREATE_PR=1` — PR enforcement stays opt-in now that the settings file is always wired up. |
| `docker/Dockerfile.session-worker.{prod,dev,dogfood}` | `COPY` + `chmod` the new hook into `/etc/shipit/agent-hooks/`. |
| `src/server/shared/types/agent-types.ts` | `AgentRunParams.autoCreatePr?: boolean` — new optional field. |
| `src/server/session/claude.ts` | `ClaudeRunOptions.autoCreatePr`; sets `SHIPIT_AUTO_CREATE_PR=1` in the CLI spawn env when true. |
| `src/server/session/agents/claude-adapter.ts` | Forwards `autoCreatePr` from `AgentRunParams` into `ClaudeRunOptions`. |
| `src/server/orchestrator/ws-handlers/agent-execution.ts` | `settingsPath` is now unconditional for `claude`; passes `autoCreatePr: autoCreatePrActive`. |

planning#267 additions:

| File | Role |
|---|---|
| `src/server/orchestrator/session-agent-run-params.ts` | Derives `guardDestructiveGitActive` from the session's `mergedHeadSha` (synchronous, in the pre-`await` DB block). |
| `src/server/orchestrator/agent-run-params-prep.ts` | `PrepareRunParamsInput.guardDestructiveGitActive`. |
| `src/server/orchestrator/agents/claude/run-params-prep.ts` | Forwards it as `guardDestructiveGit`. |
| `src/server/shared/types/agent-types.ts` | `AgentRunParams.guardDestructiveGit?: boolean` (Claude-only). |
| `src/server/session/agents/claude/adapter.ts` | Forwards it into `ClaudeRunOptions`. |
| `src/server/session/agents/claude/process.ts` | Sets/clears `SHIPIT_GUARD_DESTRUCTIVE_GIT` in the spawn env — both the PTY and the streaming class. |
| `src/server/shipit-docs/sessions.md` | Tells the agent the "don't hand-roll a reset" rule is enforced, and that the block is scoped to merged sessions. |

planning#694 additions:

| File | Role |
|---|---|
| `docker/agent-hooks/block-branch-ops.mjs` | Reads the merged state for each Bash call that a destructive rule would refuse; the environment is the fallback. |
| `src/server/session/agent-ops-routes.ts` | `GET /agent-ops/branch/destructive-git-guard`: the relay the hook calls, 1 second for each attempt. |
| `src/server/orchestrator/api-routes-git.ts` | `GET /api/sessions/:id/branch/destructive-git-guard`, reachable from the session's own container. |
| `src/server/orchestrator/local-agent-ops.ts` | Maps the same read in local mode. |

### Tests

| Test | What it covers |
|---|---|
| `src/server/session/agent-shim/block-branch-ops.test.ts` | Runs the real hook with `node`: ~15 blocked forms (incl. compound commands, env prefixes, git global options), ~15 allowed forms, and fail-open cases. planning#267 adds the destructive-git matrix: blocked-when-armed, untouched-when-not, sandbox-exempt, `shipit branch reset-to-base` allowed, and branch ops still getting the branch-op message. The third rule adds its own matrix: self-matching loops **and** one-shot checks blocked, every caller-excluding form allowed, the two message variants, and a pattern that would backtrack if compiled. planning#631 adds the remote/data matrix: git over `ssh` and git text in quoted data heredocs allowed, each paired with a check that the same git line is refused when it runs here; heredocs any other reader takes (shells, `source`, groups, captures, open or continued pipes), unquoted delimiters, commands chained after `ssh`, local substitutions and `ProxyCommand`, text that only looks like a heredoc opener, unreadable delimiters, and a `bash -c` git still refused; the same reading under the destructive guard. |
| `src/server/orchestrator/session-agent-run-params.test.ts` | planning#267: the guard arms iff the session row carries `mergedHeadSha` (off when unmerged, cleared, missing, or sandbox). |
| `src/server/orchestrator/agent-run-params-prep.test.ts` | planning#267: Claude's hook forwards `guardDestructiveGitActive` → `guardDestructiveGit`, defaulting false. |
| `src/server/session/agents/claude/process.test.ts` | planning#267: `SHIPIT_GUARD_DESTRUCTIVE_GIT=1` is set in the spawn env iff `guardDestructiveGit` is true. |
| `src/server/session/agent-shim/block-branch-ops.test.ts` | planning#694: against a worker the test serves, a process with no spawn value is blocked when the answer is "guarded" and a process with the spawn value is free when it is not; one request for each command, none for a command no destructive rule would refuse and none in a sandbox; the spawn value decides on a status that is not 2xx, a body with no boolean, an address where nothing listens, an address that is not a URL, a body longer than an answer, a worker that does not answer in time and a body that does not finish; with the proxy variables set and a proxy that refuses, the worker's answer still decides. The planning#267 matrix above runs with no worker, so it is the fallback's test. |
| `src/server/orchestrator/integration_tests/destructive-git-guard.test.ts` | planning#694: the real hook process, the worker's relay and the orchestrator's route over a real `SessionManager`, through merge detection and `clearMerged`; a first orchestrator address that does not answer; an orchestrator that is gone. It is the test that fails when the layers do not name the same path, or when the relay's attempts do not fit in the hook's wait. |
| `src/server/orchestrator/api-routes-git.test.ts` | planning#694: the route answers for the session in the path, and gives no answer for an unknown one. |
| `src/server/session/agent-ops-routes.test.ts` | planning#694: a 502 with no answer when the orchestrator gives none. |
| `src/server/orchestrator/local-agent-ops.test.ts` | planning#694: local mode maps the one path the hook's source names. |
| `src/server/orchestrator/api-container-guard.test.ts` | planning#694: the route is in the golden table of container-reachable routes. |
| `src/server/session/agent-shim/stop-pr-check.test.ts` | Updated: `runHook` now sets `SHIPIT_AUTO_CREATE_PR=1` by default; added a case proving the hook no-ops when the var is unset. |
| `src/server/session/claude.test.ts` | Added: `SHIPIT_AUTO_CREATE_PR=1` is set in the spawn env iff `autoCreatePr` is true. |

## Codex (out of scope)

Same as docs/129: the `codex-adapter` has no equivalent hook surface. The
`autoCreatePr` / `settingsPath` fields are Claude-only; the
`agentId === "claude"` guard keeps both off for Codex sessions.

## Future extensions

- **Block on the orchestrator side too** — the `gh` shim already resolves the
  current branch; if branch-stranding is ever observed via paths other than
  the Claude CLI, add a guard there.
