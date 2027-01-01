# Environment

You are running inside a Docker container managed by ShipIt.

## Runtime user — non-root

You run as the unprivileged user **`shipit`**, **not** root. Your home directory
is `/home/shipit`, and `whoami` reports `shipit`. This is a defense-in-depth
boundary (docs/150): a prompt-injected or mistaken shell command can't modify
system paths or read root-only files.

**Your UID is per-session — never hardcode it.** `id -u` reports a number
allocated to this session alone, in the range 2000000–2999999, so that one
session cannot reach another's files (docs/270). Your **GID is 1000** and is
shared by every session; that is the group the workspace is owned by. Read the
values instead of assuming them:

```
$ id
uid=2000006(shipit) gid=1000(shipit) groups=1000(shipit)
```

The number this doc used to give was `1000` for both, which is now wrong for the
UID and was the reason agents wrote `user: "1000:1000"` into a compose service.
**Do not do that**: a Compose service pinned to a UID that is not this session's
cannot own the workspace, so git refuses it (`detected dubious ownership`) and
dependency caches fail with `EACCES`. Omit `user:` and ShipIt supplies the right
identity — see the "Services share the agent's user" section of
/shipit-docs/compose.md.

What this means in practice:

- **Writable:** `/workspace`, `/persist`, `/dep-cache`, `/session-state`,
  `/credentials`, and your home `/home/shipit` (including `~/.claude`, `~/.codex`,
  `~/.grok` and the npm global prefix at `~/.npm-global`). npm's cache is at
  `/session-state/npm-cache` for a repo-backed session — see
  [The npm cache is split](#the-npm-cache-is-split) — and at `~/.npm` otherwise.
- **Persistent scratch:** `/persist` is a writable, non-git directory that
  **survives container restarts** (like `/workspace`, but never committed). Put
  files here that should outlive the container without entering the repo — see
  the filesystem layout below. The user sees its contents in the **Files** tab,
  under a `/persist` heading below the workspace tree. The Files tab and chat
  attachments do not follow a symlink out of the file's own root, so a link in
  `/workspace` that points into `/persist` does not open there — point the user
  at the real `/persist/…` path instead.
- **Read-only data:** `/uploads` is mounted **read-only** (docs/172 Gap 6) —
  you can read the user's attached files but not modify or delete them. If you
  need to transform an upload, copy it into `/workspace` or `/persist` first.
- **Read-only to you:** `/app` (the worker), `/opt/agent-cli` (the agent CLIs),
  `/usr/local/bin` shims (`gh`, `shipit`, `shipit-git-credential`), and system
  dirs. You can run them, but not modify them. Some deployments additionally run
  with a **read-only root filesystem** (docs/172 Gap 5): the writable paths above
  are unchanged (they're mounts or tmpfs), but writing *elsewhere* on the rootfs
  fails. Keep scratch under `/persist` (persistent) or your home and you'll never
  notice.
- **`npm install -g`** works — the global prefix is `~/.npm-global` (on your
  `PATH`), not the root-owned `/usr/local`. Manually-installed CLIs land there.
- **`sudo` is not available** and there is no passwordless privilege escalation.
  If something needs system-level changes, do it via the image / `shipit.yaml`,
  not at runtime.

## Filesystem layout

| Path | Description |
|------|-------------|
| `/workspace` | Project root. This is the git repo. Your working directory. |
| `/persist` | **Persistent, non-git scratch.** Writable; survives container restarts and checkout reclaim, but is never committed. Put files here that the user should still see tomorrow without polluting the repo (e.g. presented artifacts you don't want tracked). It is kept while the session is in use. After the session is archived or finished, ShipIt deletes it when a retention period ends — see [What survives what](#what-survives-what). A Compose service can mount it too: the `persist` volume in [compose.md](compose.md). |
| `/uploads` | User-uploaded files (outside git, never committed). **Read-only** — read attachments here, but copy elsewhere to modify. It has the same retention period as `/persist`. |
| `/credentials` | OAuth tokens (managed by ShipIt). Holds **only the credentials for this session's agent** — a Claude session sees `~/.claude` but not `~/.codex`, `~/.local/share/opencode`, `~/.local/share/opencode2` or `~/.grok`, and vice versa. An OpenCode 2 session on a Claude subscription also holds `~/.claude`, because OpenCode 2 runs `claude`. The agent is pinned on the first message and can't be changed afterward. Symlinked into your home (`~/.claude`, `~/.claude.json`, `~/.codex`, `~/.grok` → `/credentials/...`). Claude's credential and settings files here are write-protected (see below). |
| `/dep-cache` | Shared download cache across sessions for the same repo: yarn's cache and npm's *package content*. See [The npm cache is split](#the-npm-cache-is-split). Also the place for a lock between those sessions — see [A lock shared by the repo's sessions](#a-lock-shared-by-the-repos-sessions). |
| `/workspace/.pnpm-store` | **This session's own pnpm store.** Not shared with any other session — see [The pnpm store is yours alone](#the-pnpm-store-is-yours-alone). |
| `/session-state/npm-cache` | **`npm_config_cache` points here** — your session's own npm cache. Private to this session. |
| `/session-state/playwright-browsers` | **`PLAYWRIGHT_BROWSERS_PATH` points here** — browser builds for the project's Playwright. Private to this session, writable, and kept across container restarts. See [Playwright](#playwright). |
| `/session-state/run-logs` | Whole job logs that `gh run view --log` / `--log-failed` saved, one file per job and attempt. Not in git. |
| `/opt/playwright-browsers` | The image's browser builds. **Read-only.** |
| `/home/shipit` | Your home directory. Agent credentials (via symlink), npm global prefix, and caches live here. |

The user can attach files and images to a message; the contents appear in your
prompt, and the files are in `/uploads`. For an ad-hoc install, run the command in
bash; list a dependency the project needs in `agent.install`.

### The npm cache is split

`npm_config_cache` is `/session-state/npm-cache`, which only this session can
reach, and its `_cacache/content-v2` is a symlink to the repo's shared store under
`/dep-cache`. So npm's **resolution data** (which version and which bytes a name
resolves to) is yours alone, while downloaded **package content** is still shared
with the repo's other sessions — content is addressed by the hash of its own bytes
and re-hashed on every read, so sharing it cannot make you install something else.
Resolution data has no such property, and a session that could write yours would
be choosing what your `npm install` runs.

`npm install`, `npm ci`, `npm install <pkg>`, `npm install -g` and
`npm cache clean --force` all work normally. Three consequences to know:

- **`npm install --offline <pkg>` fails** with `ENOTCACHED` for a package this
  session has never resolved, even when another session has already downloaded it.
  Resolution is what is private; the download is not. Drop the flag, or use
  `--prefer-offline` (which is what ShipIt's own install command uses): it reads
  the cache first and asks the registry only for what is missing.
- **`npm cache verify` and `npm doctor` fail** on a split cache, with
  `Cannot read properties of null (reading 'toString')` — npm's garbage collector
  walks the content directory and does not expect it to be a link. Neither damages
  anything: the shared store is byte-identical afterwards. You do not need them —
  npm treats a bad cache entry as a miss and re-downloads, which is exactly what
  `cache verify` would repair. If a cache problem really is in the way, use
  `npm cache clean --force`, or `npm install --cache /tmp/fresh-cache` for a one-off.
- **`npm cache clean --force` removes the link** along with the rest of your cache
  (the repo's shared content is left intact). Your next install re-downloads
  privately; the link is restored the next time the container starts.

`yarn` is unaffected by this and still uses `/dep-cache` directly. `pnpm` has its own
arrangement — see below.

### The pnpm store is yours alone

In a repo-backed session, `/workspace/.pnpm-store` is **private to this session** — a
directory under this session's own state, mounted at that path because a `node_modules`
records the store it was built against and refuses another. No other session can read
or write it, so nothing another session installs can decide what yours does. It survives
a container restart and is removed with the session. (Elsewhere pnpm uses its own
in-container default, which is private too but does not survive a restart.)

Consequences for the commands you run:

- `pnpm install`, `pnpm add` and `pnpm store` all work normally, against your store.
  `pnpm store prune` and `pnpm store path` affect nothing outside this session.
- **Downloads are not shared with other sessions.** A cold container installs cold.
- You can edit a file inside an installed package — a `patch-package`-style fix, or
  instrumenting a dependency to debug it — and the edit stays in this session.
- The files under `node_modules` are **copies**, not hardlinks into the store
  (`stat -c %h <file>` reports 1), and this costs you nothing: your store is mounted
  separately from your workspace, and Linux refuses a hardlink across two mounts even when
  they sit on one filesystem, so pnpm copies here whatever it is asked to do. ShipIt sets
  `package-import-method=copy` explicitly on pnpm 10 and older.

That also answers the obvious worry about an **old `node_modules`**: it is a tree of copies
too, so nothing in it is shared with another session and there is nothing to rebuild. Edit
inside it freely.

`verify-store-integrity` is a local check on the store this session reads. It is left
at pnpm's default and is not a cross-session protection — the private store is.

**A pnpm session may get a shared `node_modules` base**, when ShipIt has built and verified one
for this repo, runtime and commit: a read-only tree under your own writable layer, so a warm
session skips most of the download. Your layer is on top, so a write to any file in it copies
that file up into your session and reaches no one else. A repo with no lockfile, whose
`package.json` allows pnpm 10 or older (a range such as `>=10` counts), or with no verified base
published gets none and installs privately instead —
the install works either way, it is just not warm, and there is nothing to configure.

**Everything you would do to `node_modules` still works, whether or not a base is under it.**
`pnpm install`, `pnpm add`, `pnpm rebuild` and `pnpm install --force` all behave normally, and
editing a file inside an installed package (a `patch-package`-style fix, or changing a
dependency to debug it) works and stays in your session. ShipIt pre-copies the base's
executable files into your own layer at container start precisely so that pnpm's `.bin`
relinking — which `chmod`s every one of them — operates on files your session owns.

The base is published **unbuilt**: its packages are installed with `--ignore-scripts`, so your
own `agent.install` runs over it and any install-time build runs here, as you. If a `pnpm`
command ever fails with `Operation not permitted` on a file under `node_modules`, that is
ShipIt's layer and not your repo — say so rather than working around it.

**A base deliberately does not carry every package.** Any dependency with an install-time build —
a `preinstall`/`install`/`postinstall` script, a `binding.gyp`, a `.hooks/` file — is left out of
it, because a shared read-only tree cannot carry the result of running one. Your own install
downloads exactly those into this session's private store and **builds them here, as you**, and the
rest of the tree is the shared base. So expect the first install after a container start to do
some real work rather than finish instantly, and expect a native package to be compiled or
downloaded in this session; that is the design, not a cache miss. Nothing about it needs
configuring, and every `pnpm` command still behaves normally.

### A lock shared by the repo's sessions

`/dep-cache` is one directory on the host, mounted into every session of the same repo, so a
lock file in it is a lock all of those sessions see. Use it when only one session of the repo
may do something at a time — a test run against a shared external account, a deploy to one
target, a heavy run the project wants to run alone:

```bash
flock -o -w 300 /dep-cache/deploy.lock ./scripts/deploy.sh
```

- **Always pass `-o`.** Without it the command inherits the lock, and so does anything it
  leaves running — a Gradle or Turbo daemon, a `&` child — which then holds the lock after the
  command exits and blocks every other session indefinitely.
- **Always pass `-w <seconds>`.** The wait counts against your shell tool's foreground limit
  (10 minutes for Claude's Bash tool), so leave room for the command itself, or run the line as
  a background job (what that does and does not guarantee is under *Session container
  lifecycle* below). On timeout `flock` exits 1 without running the command.
- **Never delete or replace the lock file.** Every session of the repo can delete files in
  `/dep-cache`, and a new file is a new lock: the next session takes it while the old holder is
  still running, and both commands run at once.
- **It binds only sessions of this repo that use the same file name.** Other repos' sessions
  have their own `/dep-cache`, and a command run without `flock` is not stopped. "This repo"
  means the same remote URL, as written: one repository added once over SSH and once over HTTPS
  gets two folders, and so two locks.
- **No mount, no lock.** A sandbox session has no shared directory; its `/dep-cache` is a plain
  directory inside the container. `mountpoint -q /dep-cache` tells you which you have.

The kernel releases the lock when the process holding it exits, including when ShipIt removes
the container, so a stopped session never leaves a stale lock behind.

### Write-protected paths

The Claude agent runs under an explicit permission policy (`/etc/shipit/managed-settings.json`). Editing is otherwise unrestricted, but the file-edit tools (Edit/Write/NotebookEdit) are **denied** on a few infrastructure paths:

- `/etc/shipit/**` — ShipIt's managed settings and hooks (the agent must not rewrite its own permission policy).
- The OAuth / CLI-config credential files: `~/.claude/.credentials.json`, `~/.claude/credentials.json`, `~/.claude/auth.json`, `~/.claude/settings*.json`, `~/.claude.json` — and the same files under `/credentials/`, which `~/.claude` and `~/.claude.json` link to.

These are infrastructure, not your project — you should never need to write to them. An attempt is refused with a permission error rather than silently succeeding. A shell command whose target the CLI can read, such as `echo … > ~/.claude/auth.json`, is refused too.

These rules guard against an accidental write. They are not a wall: a shell command whose target the CLI cannot read, such as `sh -c '…'`, is not refused.

Note: your own memory under `~/.claude/projects/<cwd>/memory/` is **not** restricted — the deny list targets the specific credential files, not the whole `~/.claude` tree, precisely so memory updates keep working. Confidentiality of the credentials (reads, exfil) is handled at the network/credential layer, not by these file-edit rules.

### Writes that wait for the user's approval

**In Auto mode the Claude agent never waits here:** ShipIt allows each such request at once and shows no card. A deny rule above still refuses. The rest of this section is about Plan and Guarded mode.

Some writes are neither allowed nor refused: the agent CLI asks, and ShipIt shows the user an approve/deny card. **The call returns nothing until the user answers.** With no user at the screen it waits: the Claude CLI ends an unanswered request after 30 minutes, and the call's result says that the MCP tool `permission_prompt` sent no response. Nobody denied it. ShipIt then puts a `[ShipIt]` line at the start of your next turn that names the call and says it did not run. So know what asks before you plan around it, most of all for work you give to subagents.

For the Claude agent (measured with Claude Code 2.1.293 and 2.1.300, in the CLI's `default` mode, which ShipIt now answers with allow in Auto mode):

| Write | Card? |
|---|---|
| An ordinary file under `/workspace`, by Write, Edit, or a shell command | No |
| `/persist` or `/tmp` by its **real path**, by Write, Edit, or a shell command | No |
| Through a **symlink in `/workspace` that points into `/persist`** | No |
| `rm -rf` of an ordinary folder in `/workspace`, `/tmp` or `/persist`, also with a glob, a variable or `cd`; and `git config --global` | No |
| Through a symlink in `/workspace` that points to **another place outside `/workspace`** (measured with `/tmp`), by Write, Edit, or a shell command whose target the CLI can read (`>`, `cp`, `mv`, `mkdir`, `touch`, `tee`, `sed -i`) | **Yes** |
| A path with a **`.claude` segment** — for example `.claude/skills/<name>/SKILL.md`, also through a `.claude/skills` symlink, or a `.claude` folder in `/tmp` — by Write, Edit, `mkdir`, `ln -s` or `rm -rf` | **Yes** |
| `rm -rf <dir>/.git` | **Yes** |
| A file the CLI treats as sensitive, for example `.env`, `.npmrc`, `.gitconfig` or `.bashrc`, also when a shell command writes or deletes it (`rm -f ~/.gitconfig`, `echo … >> .bashrc`) | **Yes** |

So a scratch directory that you move to `/persist` and link back into the workspace stays writable through the link. For any other place outside the workspace, use the real path, not a symlink in the workspace.

For the `.claude`, `.git` and `.gitconfig` requests, an allow rule that names the path did not remove the request in any case that was measured, so do not expect a setting to remove them. Use a form that does not ask:

- **Skills:** keep a Claude skill's files in `.agents/skills/<name>/`, with `.claude/skills` a symlink to `../.agents/skills`, and edit them at the `.agents/skills/` path. A write through `.claude/skills/` asks, and so does making that symlink, one time (see `/shipit-docs/skills.md`).
- **Git config:** for a scratch repository, use `git -C <dir> config …` or `git config --file <path> …`. `git config --global` changes this session's own git config (`$GIT_CONFIG_GLOBAL`). Do not write or delete a `.gitconfig` file by its path.
- **Cleanup:** to remove a scratch clone, remove its folder, not its `.git` folder.

When a **background subagent** makes a call that asks, you get no result and no error from it. After two minutes ShipIt puts a `[ShipIt]` line in your running turn that lists the calls that wait. You can stop that subagent, or get its work done in a way that needs no approval. The line needs a turn of yours that runs and the user's live steering setting to be on: if your turn ended while you waited for the subagents, the line comes in your next turn when the call still waits then. A call of your own that asks keeps you inside the call until it has an answer, and so does a call of a subagent that you did not start in the background.

This section is about the Claude agent. The other harnesses were not measured.

## Installed tools

- **Node.js** (with npm; `pnpm` and `yarn` are available via corepack — it reads the repo's `packageManager` field and fetches the pinned version). The container bakes Node 24, but **a repo's own Node pin wins** — see [Node version](#node-version) below.
- **git**, **git-lfs**, **curl** (see [Git LFS](#git-lfs) below)
- **python3**, **make**, **g++** (for native npm addons)
- **Agent CLIs** — the harnesses this install selected (`claude` / Claude Code, `codex` / Codex and `opencode` / OpenCode are installed by default; `opencode2` / OpenCode 2, `grok` / Grok Build and `antigravity` / Antigravity are available but off by default, and an install can narrow or widen the set) are installed; ShipIt invokes whichever the user selected for the session. With both OpenCode harnesses installed, `opencode` is OpenCode 1 and `opencode2` is OpenCode 2.

  Codex authentication has two modes — they are not interchangeable:

  - **ChatGPT subscription** (preferred). The user signs in with `Sign in with ChatGPT` in the UI; the credentials are written to `~/.codex/auth.json` (a symlink onto the credentials volume). Bills against their ChatGPT plan / Codex credits.
  - **OpenCode with ChatGPT** reuses the same connected OpenAI account and quota. The image keeps the Codex CLI as a login and renewal dependency even when only the OpenCode harness is selected. This does not add Codex to the session picker. It gives OpenCode only an access token, account identity, and expiry; Codex's account machinery owns renewal. Managed OpenCode runs use a private XDG data root under `HOME/.local/share/opencode/shipit-data`. Terminal OpenCode logins do not configure this route. Use ShipIt's account settings and model selection; do not copy auth files. Existing conversation state is migrated automatically.
  - **OpenCode 2 with ChatGPT** uses the same connected account the same way. OpenCode 2 keeps everything under its own root, `HOME/.local/share/opencode2` — data in `shipit-data`, state in `shipit-state`, config in `shipit-config` — and never reads OpenCode 1's. Each turn ShipIt starts a private `opencode2 serve` and imports the access token into its database. A bare `opencode2` in the terminal uses the CLI's default root, which is OpenCode 1's, and migrates it: do not run it for the user's work.
  - **OpenCode 2 with a Claude subscription** uses the connected Anthropic account. ShipIt puts that account's Claude Code login in the session (`~/.claude`, exactly as for a Claude Code session, refreshed and written back the same way), and OpenCode 2's built-in `claude-agent` provider runs the session's own `claude` CLI through Anthropic's Agent SDK. The image keeps Claude Code as a dependency whenever OpenCode 2 is installed, without adding it to the session picker. Only the login reaches OpenCode 2 — a pasted `ANTHROPIC_AUTH_TOKEN` stays Claude Code's. OpenCode 1 has no such provider and does not offer the Claude subscription.
  - **`OPENAI_API_KEY` env var**. Bills against their OpenAI Platform account. ShipIt only injects this into the agent process when no ChatGPT login is present — when both are configured, the env var is stripped so the user isn't double-billed. Your shell never has it: see [secrets.md](secrets.md) → *Field reference*.
- **Playwright** — the built-in browser behind your browser tools, and the Chromium builds of the current stable Playwright release for a project's own tests. See [Playwright](#playwright) below.
- **Android build toolchain** — JDK 17 (`JAVA_HOME=/opt/java`), the Android SDK (`ANDROID_SDK_ROOT=/opt/android-sdk` — `sdkmanager`, `adb`, platforms 34/35, build-tools), and Gradle 8.7. Always present, so any Android/Gradle repo builds, lints, and runs JVM/snapshot tests with no per-repo setup (no `shipit.yaml` Android fields). See [android.md](android.md).

## Node version

ShipIt honors the repository's Node version pin. Before your first turn and
before `agent.install` runs, it reads:

1. **`.nvmrc`** at the workspace root — takes precedence.
2. **`package.json` `engines.node`** — used when there is no `.nvmrc`.

If the container's baked Node already satisfies the pin (the usual case for a
range like `>=20`), nothing happens. Otherwise the matching version is
downloaded, verified, and put first on `PATH`, so `node`, `npm`, and anything
you build or run in the session use the version the project targets — native
addons compile against the right ABI, and the Node that installs dependencies
matches the Node a Compose service pins for the same workspace.

Other pin files (`.node-version`, `volta.node`, `mise.toml`, `.tool-versions`)
are **not** read. Neither is a pin honored when it resolves below Node 20 — the
agent CLIs resolve `node` through the same `PATH` and require 20+.

When a pin can't be honored — an unsupported form like `lts/*`, a version below
that floor, or a failed download — the session keeps running on the container's
Node and **you are told on your first turn**, in a `<system>` block ahead of the
user's message, naming the version you're running, what the repo asked for, and
why it couldn't be provisioned. Treat that as real: native addons you build
target the wrong ABI, tooling behaviour may differ from CI, and a failure you do
or don't reproduce may not reflect the project's target runtime. Say so if it
turns out to matter for the task rather than silently working around it.

The same information is in **session diagnostics** (the panel behind the session
health strip) under "Node runtime", which is where the user can see it too. It is
never silently ignored — if `node -v` surprises you, that panel says why.

Changing `.nvmrc` mid-session does not re-provision; the pin is resolved once at
container start. To pick up a new pin, restart the agent container — see
[Restarting your agent container](#restarting-your-agent-container).

## Playwright

The image has Chromium builds for two Playwright versions:

- **The built-in browser's build.** Your browser tools use it. It comes from a
  pre-release of Playwright, so no project uses it, and nothing a project does
  can change or remove it.
- **A stable Playwright release's build** — Chromium and the headless shell.
  ShipIt pins that release and moves the pin to a newer stable release once
  that release is at least seven days old and a person merges the update. So
  the covered release can trail the newest one. A project on the covered
  release runs `npx playwright test` with no setup step.

Read the covered release — do not assume it — and the build your project needs:

```bash
node -p 'require("/opt/agent-cli/node_modules/playwright-stable/package.json").version'
npx playwright install --dry-run chromium   # "Install location" names the build the project needs
ls "$PLAYWRIGHT_BROWSERS_PATH"               # the builds this session has
```

Patch releases of one minor release usually use the same build, so a project on
`1.N.0` often matches a covered `1.N.1`. The build number is what decides.

**`PLAYWRIGHT_BROWSERS_PATH` is `/session-state/playwright-browsers`.** That
directory is this session's own: it is writable, and it stays across container
restarts. At each container start ShipIt links every build of the image into
it, so Playwright finds them there, and you can install more.

**A project on another Playwright version** stops at launch with
`Executable doesn't exist at /session-state/playwright-browsers/…`. Do what
that message says:

```bash
npx playwright install chromium                  # Chromium and the headless shell
npx playwright install chromium-headless-shell   # headless runs only: about 110 MB to download
```

The build goes into the same directory and stays there for this session. A new
session does not have it. For a project that stays on another version, put the
command in `agent.install` ([shipit-yaml.md](shipit-yaml.md)), or tell the user
that an upgrade of `@playwright/test` to the covered release removes the
download. Do not upgrade it yourself only for this reason.

The download comes from `cdn.playwright.dev`. Some builds, such as `ffmpeg` and
those of older releases, also try `playwright.download.prss.microsoft.com`. If
the download fails with `ENOTFOUND`, `EAI_AGAIN` or another DNS error, read the
session's egress allowlist with `shipit settings list`. If the host is not in
it, propose it with `shipit settings propose` (see [settings.md](settings.md)).

Two things not to do:

- **Do not point `PLAYWRIGHT_BROWSERS_PATH` at `/opt/playwright-browsers`.** That
  is the image's read-only store. `playwright install` there waits about ten
  minutes for a lock it cannot take, and then fails.
- **Do not run `npx playwright uninstall --all` to clean up.** It removes the
  links to the image's builds from this session's directory, until the next
  container start puts them back. Plain `npx playwright uninstall` keeps them.
  The built-in browser does not use that directory in either case.

## Automatic behaviors

**Git commits**: ShipIt auto-commits your changes after each turn. Do not run
`git commit`, `git add`, or `git push` — this is handled automatically. The
commit message is derived from your turn summary.

The auto-commit **runs the repository's commit hooks** (`pre-commit`,
`commit-msg`, `post-commit`), with a limit of 60 seconds. When a hook refuses the
commit or runs too long before it, ShipIt commits the work without hooks, and a
chat notice shows what the hook printed. Two things still leave the work
uncommitted, and the chat says so: a hook that adds a likely secret, and one that
takes the changes away (a stash or a revert). ShipIt's git runs outside your
container, so a hook that needs a tool installed only in the container fails
there. When a check matters, run it yourself as part of your turn. An install
whose git would run as root skips the hooks.

Every other git operation that ShipIt performs on the workspace (merge, rebase,
checkout, push) runs with hooks disabled, so a `pre-push` hook does not run.
Hooks are unaffected when *you* run git inside the session container.

**Hot reload**: When you edit files, compose services with mounted volumes
pick up changes automatically. No need to restart dev servers after code edits.

**Dependency detection**: Changes to a dependency file — a lockfile
(`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`) or the manifest your
install reads — trigger an automatic install + service restart (throttled with
a 30s cooldown). This covers **git operations** (`git reset`/`checkout`/`rebase`
that change the dependency tree), not just direct edits — so a reset to a commit
that added a dependency reinstalls and restarts the preview automatically. It
also covers the rewrites **ShipIt itself** performs on the session from outside
the container (syncing/rebasing onto the base, a rollback, a post-merge reset
onto the base), which are reported directly rather than through the file
watcher. The one case it does not cover is an `agent.install` that is not
content-keyable — a codegen step or a shell script with no declared
`install-inputs`; there ShipIt has no way to tell a dependency change from any
other, and you re-run the install yourself. **You are told when that happens**,
and when a re-install fails: both post a `[System]` note and add a
`Dependencies:` line to `shipit service list`. Check that line before treating a
`Failed to resolve import` as a code fault — the service will still report
`running`, and restarting it will not help.

**pnpm repos re-validate on content, never on the commit alone.** For every other
package manager a container start skips `agent.install` when the commit it last ran on
is unchanged. A pnpm session does not: it skips only when the dependency *content* hash
matches, and `pnpm-workspace.yaml` is always part of that hash — so changing your build
approvals (`onlyBuiltDependencies`) re-runs the install that performs the build, even on
the same commit. The consequence to know about: if your `agent.install` is not
content-keyable (no `install-inputs`, and a command ShipIt cannot map to dependency
files), a pnpm session re-runs it on every container start. Declaring `install-inputs` in
`shipit.yaml` restores the skip.

**Compose services**: Project services (dev servers, databases, caches) run as
Docker Compose containers managed by ShipIt. Define them in
`docker-compose.yml`. See [compose.md](compose.md) for details.

**claude.ai connectors are off**: the connectors on the signed-in claude.ai
account (Gmail, Google Calendar, Drive, and similar) are **not** mounted as MCP
servers here. A session container is headless, so their OAuth flow can never be
completed from inside one — they would boot permanently unauthenticated, cost
startup time, and offer tools you cannot use. Do not tell the user to authorize
them; the capability is disabled by ShipIt, not merely unauthenticated. The MCP
servers you do get (Playwright, `present`, `voice_note`, and the rest) are
unaffected.

## Git LFS

`git-lfs` is installed and its filters are registered system-wide, so a repo that
tracks assets with Git LFS works normally: `git checkout` materializes real
content and committing a new tracked binary stores a pointer. ShipIt runs
`git lfs pull` when it provisions the workspace, so LFS-tracked files should
already hold their real bytes when your session starts.

It runs the same restore after anything ShipIt does that rewrites your working
tree from **outside** the session — a sync/rebase onto the base, a reset of a
merged branch, a rewind, a pull, a merge from another session, a release prepare.
Those run a git with the LFS smudge filter turned off, so without the restore
they would write pointer text over your assets.

The restore is best-effort. When it fails, ShipIt says so — a warning in the
user's chat for a new session or a sync, a note appended to the system message for
a merged-branch reset — and then your assets ARE stubs. Treat that message as a job: run `git lfs pull` before reading,
building with, or rendering any LFS-tracked file.

**A session forked from an LFS repo tells you the same way.** If the fork's
`git lfs pull` did not finish, your first turn starts with a `[System]` line
saying so and naming the cause. Read it as the same job: the tree looks complete
and every tracked file is present, so nothing else will tell you the contents are
pointers. If the line says ShipIt could not present a credential to the LFS
endpoint, that is a ShipIt fault worth reporting; if it says the LFS server
refused the credential, the connected GitHub account may simply not have access
to that repository's LFS storage.

**When they don't, you will see pointer stubs, not an error.** An LFS pointer is
a ~130-byte text file starting with `version https://git-lfs.github.com/spec/v1`.
That failure mode is easy to misdiagnose — images render broken, audio fails with
`Unable to decode audio data`, and the obvious suspects (sandbox networking,
headless-browser codec support, a corrupt asset) all look plausible. **Before
chasing any of those, check the file itself**:

```bash
head -c 120 path/to/asset.png
```

If it is a stub, fetch the content rather than debugging the renderer:

```bash
git lfs pull
```

Two things make this hard to spot on your own, so check deliberately rather than
waiting to notice: the pointer in the index never changes, so `git status`
reports the tree **clean**, and only the paths a rewrite touched go stale while
every other LFS file keeps its real content.

A deployment can disable automatic LFS downloads (`SHIPIT_GIT_LFS=off`) to avoid
the bandwidth cost on asset-heavy repos; a manual `git lfs pull` still works.

**ShipIt's pushes upload LFS objects first, and stop when the upload fails.**
Every push ShipIt makes for you (the auto-push after a turn, opening a pull
request, the force-push after a sync) runs `git lfs push` before it pushes the
branch. If that upload fails, the branch is **not pushed**: without its objects
the remote would name LFS files that no store holds, and every other clone would
get pointer stubs with a clean `git status`. The commits stay in the session's
local history, a notice in the chat quotes git-lfs's error, and every later push
retries the upload first. An upload still running after ShipIt's LFS time limit
(five minutes unless the deployment changed it) is stopped and counts as failed;
the notice then names the limit instead of an error. Objects that finished
uploading are not sent again. A branch that adds no new LFS objects still pushes
while the LFS server is down. To investigate, run `git lfs push origin <branch>`
and read its error. Do not get around it by pushing with the LFS upload skipped
(`--no-verify`, `GIT_LFS_SKIP_PUSH`); that publishes exactly the stubs this
refusal prevents.

Moving a repository to a new LFS server does not copy the objects already
pushed. A push uploads only the objects of commits the remote does not have yet,
so a commit that changes `lfs.url` and adds no LFS file uploads nothing.
`git lfs push --all origin` does not copy them either: with no ref named it
reads local refs only, and a session checkout has few local branches. It skips
the objects of the other remote branches, and fails with `(missing)` on an
object that neither the local store nor the new server holds. Instead, list
every object of every branch and tag, get the ones the local store lacks from
the old server, and push the list to the new server by object id:

```bash
git fetch --tags origin
git lfs ls-files --all --long | cut -d' ' -f1 | sort -u > /tmp/oids
git -c lfs.url=<old LFS URL> lfs fetch --all origin
git -c lfs.url=<new LFS URL> -c lfs.pushurl=<new LFS URL> \
  lfs push --object-id origin --stdin < /tmp/oids
```

For GitHub the old URL is `https://github.com/<owner>/<repo>.git/info/lfs`, and
GitHub bills that fetch as a download. Then check the result: send the new
server a download batch request (`POST <new LFS URL>/objects/batch`,
`"operation": "download"`) with the `oid` and `size` of every object, which
`git lfs ls-files --all --json` lists. Each object must come back with a
`download` action. Write the new `lfs.url` into `.lfsconfig` only after that
check passes. ShipIt commits the file when the turn ends, also when the turn
fails part-way, and a clone that reads the new `lfs.url` before the new server
holds the bytes gets pointer stubs with a clean `git status`.

Branches made before the move can need the copy again. A sync rebases such a
branch onto the new `lfs.url`, and the upload before its force-push sends every
LFS object of the rebased commits to the new server. If neither the session's
store nor the new server holds one of them, that upload fails with `(missing)`
and ShipIt does not push: run the copy in that session. A merge of the base into
the branch rewrites no commit, so the upload sends only the objects of commits
not pushed before. So a branch that reaches the base with no sync after the
move, or with only such a merge, makes the base name objects the new server
lacks. The list covers every remote branch, so run the copy and the check again
before such a branch merges, or immediately if it merged already. On a repeat,
also run `git lfs fetch --all origin` before the push: the push by object id
stops on an id the local store does not hold, and the new server then has
objects of its own.

**LFS objects are shared between sessions on one host.** ShipIt keeps one LFS
object store per repository per ShipIt host, beside its bare git cache. This is
what to use when you estimate LFS download volume:

- **What the store downloads.** The objects at the tip of the default branch,
  and nothing else: no other branch, no history. It fetches in the background
  every 3 minutes and right after a session's pull request merges, and it
  downloads only objects it does not hold yet.
- **What a new session gets.** Its clone hardlinks **every** object the store
  holds, not only those at its HEAD, so a workspace can show objects from old
  commits, all with a link count above 1 and older than the workspace. The
  session's own `git lfs pull` then downloads only what its checkout needs and
  the store lacked: objects on its branch but not on the default-branch tip.
- **What a fork gets.** The same links as a new session: the fork's clone of its
  parent's workspace hardlinks every object the store holds, and its
  `git lfs pull` downloads the rest. It gets nothing from the parent's own
  `.git/lfs`, so an object the parent committed but has not pushed yet stays a
  pointer stub in the fork until the parent pushes and the fork runs
  `git lfs pull`.
- **Objects a session creates** are uploaded by its push. Each host downloads
  them once more when they reach the default branch.
- **How long objects stay.** An object leaves the store only when no workspace
  on the host links it any more and it was downloaded more than 14 days ago
  (`DISK_JANITOR_LFS_OBJECT_DAYS`). Because every clone links every object, the
  store keeps an object while any workspace of that repository on the host exists.
- **A host with an empty store** (a new host, or one whose repository cache was
  reclaimed): the first sessions cloned before the store's first fetch link
  nothing and download every object at their HEAD themselves, and the store then
  downloads the default-branch tip's objects again. Expect about two full
  downloads of the tip's objects for the first session on a host, then only
  what is new.

A deployment can turn sharing off (`SHIPIT_GIT_LFS_SHARED_STORE=off`); then every
session downloads its own objects.

**An LFS server that is not GitHub needs an `lfs` declaration.** ShipIt
presents its GitHub credential to `github.com` only. A repository whose
committed `.lfsconfig` sets `lfs.url` to another host gets a credential for that
host only when `shipit.yaml` declares it:

```yaml
lfs:
  host: lfs.example.com
  credential: LFS_CREDENTIAL
```

The user stores the secret `LFS_CREDENTIAL` in **Project Settings → Secrets**
as one credential-store line, `https://<username>:<password>@lfs.example.com`.
ShipIt then presents it on its own uploads and downloads, and your `git lfs`
gets it through ShipIt's credential helper. Details and the refusal rules are in
`/shipit-docs/shipit-yaml.md` § `lfs`. The session reaches the host only if the
user allows it, and the storage host its server redirects downloads to (for
Cloudflare R2, the bucket's `r2.cloudflarestorage.com` or custom-domain host),
in the egress settings. Without the declaration, or when the secret names
another host, an LFS server that requires authentication fails ShipIt's uploads
and downloads, and the push refusal above says why. The store's own background
download reads the declaration from the default branch; when it keeps failing for
a cause the user can fix, ShipIt shows them a bar above the header with the fix.

## Session container lifecycle — idle containers are destroyed, not paused

When a session sits idle (no one viewing it and no agent turn running), ShipIt
may **stop and remove** its container to reclaim host resources. The UI may call
this "shutting down" or "pausing," but it is a full teardown — `docker stop` +
`docker rm`, **not** `docker pause`. The container is not frozen and later
thawed; it is deleted. When the user sends the next message, a **brand-new**
container is created and re-mounted onto the same host clone at `/workspace`.

**Three things cause it, and the fastest one is not a timer.**

**Memory pressure**, the steady-state one: ShipIt reclaims when it is over its
**memory budget** (Settings → Advanced). With none set, the default is the whole
machine on a server deployment and half of it on a local install, where the user
is working on the same machine. `shipit settings get advanced.memoryBudgetMb`
reads what the user configured — a number, or `not set` meaning the default
above. It is the configured value, not the enforced one: ShipIt clamps a budget
larger than the host's memory, so quote the number as what was set rather than
as what is in force (`/shipit-docs/settings.md`). It takes the longest-idle session first. Two tiers, in
order: the session's **agent container** goes first and its Compose services
keep running — an idle session's preview stays up and reachable — and only if
that did not free enough does the **preview stack** stop too. So a session you
left an hour ago may still have both, and a preview may outlive the agent
container that started it.

**A ShipIt update**: when ShipIt itself is updated, every container left on the
old image that is genuinely idle at that moment is destroyed and *not* replaced —
regardless of how much memory is free. A fresh one starts when the session is
next opened. "Genuinely idle" excludes a live turn, a turn the agent woke itself
for, an outstanding background task, a running terminal, an `agent.install` in
flight, an attached viewer, and a session with **Keep preview running** enabled.

**Idle age**, on a much longer clock: a session untouched for **24 hours** drops
a disk tier, which disposes its runner and destroys its container (and by two
days to two weeks, depending on whether its work merged, reclaims the checkout
itself). This one *is* time-driven — the "no fixed grace period" below is about
the memory path, not this ladder.

The user can explicitly enable **Keep preview running** for a session from its
overflow menu. While enabled, ShipIt reserves that session's container and its
`x-shipit-preview: auto` Compose services across viewer disconnects, idle cleanup,
memory-pressure eviction, and orchestrator restarts. Capacity is deliberately
limited by the deployment (one reservation by default). This reservation is for
managed preview services only: arbitrary shell background processes still have
no durability guarantee and belong in `docker-compose.yml`.

**What this means for you:**

- **In-container background work does not survive.** Anything you start at
  runtime — a `setInterval`, a `sleep && …`, a backgrounded `node script.js`,
  a cron entry, a polling loop, an in-memory queue or timer — is killed on
  eviction and does **not** come back. The next message lands in a fresh
  container with none of it running. To be woken later, use `shipit timer set`
  ([timers.md](timers.md)): that timer is ShipIt's, and it survives.
- **A *tracked* background task defers memory-path reclaim — but it is not a
  job lifetime.** A job you start with the Bash tool's `run_in_background`
  (rather than a bare `&` or `nohup`) is reported to ShipIt, and while it is
  outstanding the session counts as busy and is not reclaimed for memory.
  Two limits. It holds only while the agent CLI process stays resident — when
  that exits, its background work dies with it and the count goes to zero at
  once. And ShipIt honours the last reported task list for **one hour after
  that list last changed**, not one hour per task: a running task emits nothing
  in between, not even when it prints output, so a single long job coasts on
  one timestamp — while any *other* task starting or finishing restarts the
  window for everything still outstanding. Treat it as cover for a build or a
  test run, never as a guarantee your job runs to completion. Nothing about it
  survives eviction once that does happen.
- **A `run_in_background` job outlives your message only on a resident agent
  process.** With the `advanced.liveSteering` setting on
  (`shipit settings get advanced.liveSteering`) and a harness whose process
  stays up between turns, a turn runs on a resident process: you can end the
  message, and the end of the job starts a new turn for you. That holds for a
  turn the user typed and for a turn ShipIt started — the wake after
  `notify-on-merge --self`, a finished consult, a CI fix, a rebase follow-up,
  the turn after `shipit session restart` — and the user can send a message
  into either. A message that the user sent while the turn started normally
  reaches you in that turn, after the turn's own prompt. Otherwise the process
  exits about five seconds after your
  message ends. A job that is still running then is stopped before it finishes,
  and **no completion notice comes for it**. Do not count on those seconds.
  Where your harness would start a turn for a finished job, a turn that ShipIt
  started on a process that exits begins with a `[System]` line that says so; a
  turn the user typed carries no such line. The process of the turn that
  resolves the conflicts of a rebase always ends with that turn, before
  ShipIt continues the rebase; its prompt says so, and it carries no such line
  either. On these
  turns, run the work in the foreground and wait for it in the same message;
  split work that is longer than one tool call allows, or declare it as a
  Compose service. If you leave a job running, ShipIt normally starts
  one turn that names the jobs. It starts none if that turn leaves a job running
  too, or if another turn or a credential change took the agent process before
  it exited: then you get the note with a later turn, and the user normally gets
  a notice in the transcript. A backgrounded `shipit agent run` is the
  exception, because the consult runs on ShipIt's side and its result starts a
  turn of its own ([agent.md](agent.md)).
- **`/workspace` (the git repo) and `/persist` (non-git scratch) persist** —
  both are host-backed and re-mounted onto the new container. In-memory state,
  processes, and files written *elsewhere* (outside `/workspace`, `/persist`,
  and declared volumes) are gone after eviction.
- **Only committed work is guaranteed.** ShipIt may reclaim an idle session's
  checkout for disk and re-clone it from git on the next message. Committed
  files come back, and so do the dependency directories declared in
  `agent.dep-dirs`; anything else that is gitignored — a `dist/`, a scratch
  file at the repo root — does not. Nothing warns you first, so put scratch that
  must survive in `/persist` and declare build output you depend on
  ([shipit-yaml.md](shipit-yaml.md) → Dependency directories).
- **There is no grace period you can count on.** On the memory path a session
  is reclaimed only when ShipIt is over its budget, longest-idle first — so a
  timer may well outlive the turn that started it, and may equally be killed
  minutes later if the machine fills up. A ShipIt update can take it at any
  moment, and 24 hours idle takes it regardless. **Do not rely on any of it** —
  the cushion is incidental, not a guarantee.

### Waiting for work you started

Wait on something that ends when the work ends:

- A command your harness runs in the background and reports when it exits needs
  no wait, unless ShipIt tells you that this turn's process exits when your
  message ends.
- Otherwise wait in the same command on its process ID:
  `job & pid=$!; while kill -0 "$pid" 2>/dev/null; do sleep 5; done`.
- Or wait on a file that the work writes when it is done.
- For a consult, use `shipit agent result <RUN-ID> --wait` ([agent.md](agent.md)).

Never test with `pgrep -f`, `pkill -f` or `ps | grep` for text that is also in
your own command: the shell that runs it holds the same text, so the test always
matches itself and the wait never ends.

### What survives what

`/persist` is the session's `scratch` directory on the host. A Compose service
that mounts the `persist` volume sees the same directory, so it has the same
lifecycle. A project's own named volumes are different:

| Event | `/persist`, and `persist` mounts in services | The project's named Compose volumes |
|---|---|---|
| Container restart (idle reclaim, a ShipIt update, Restart all, Restart agent container) | Kept | Kept |
| Idle reclaim that also stops the preview stack | Kept | Kept |
| 24 hours idle | Kept | Can be deleted |
| Checkout reclaim, then a fresh clone | Kept | Kept |
| Archive | Kept for the retention period, then **deleted** | Can be deleted |
| Restore from the archive | Kept, as it was, if the period did not end. Empty after that | Empty, if they were deleted |
| The pull request merged or closed, the session has no newer work, and no question waits for an answer | Kept for the retention period, then **deleted** | Can be deleted |
| Delete — there is no separate session delete; removing a repository archives its sessions | As archive | Can be deleted |
| **Full reset** (Settings → Advanced) | **Deleted** | Deleted |

So data that the session needs while it is in use goes in `/persist`, and a
service that must keep data mounts `persist` instead of declaring a named
volume. `/persist` is not an archive: data that must stay after the session is
finished belongs in git, or outside ShipIt.

### The retention period for `/persist` and `/uploads`

ShipIt deletes everything in `/persist` and `/uploads` when the retention
period of the session ends. That includes what a Compose service wrote through
a `persist` mount.

- **Which sessions.** A session that the user archived, and a session that is
  finished: its pull request merged or closed and it was not used since, or it
  ran again after the merge and then rested with no new work and nothing open. A
  pinned session, a session with **Keep preview running**, a session with an armed
  timer, and a session whose agent waits for the user's answer to a question are
  not finished.
  A session in use keeps its files with no time limit.
- **How long.** 60 days. 14 days when the files use 100 MB or more. The person
  who deploys ShipIt can change these values.
- **From when.** For an archived session, from the archive. For a finished
  session, from the merge or close, or from the last time it was used or
  opened, the latest of these. A message in the session starts a new period.
- **What the user sees.** The session's row in **All sessions** shows the date.
  After the deletion, the transcript has a notice that says what was deleted,
  and your next turn in that session starts with a `[System]` line that says
  the same.
- **A sandbox session that has no remote** also loses its `/workspace` checkout
  when the period of its archive ends, because that checkout has no other copy.
  Restore gives it an empty workspace.

When a session holds data that the user must not lose — generated media that
cost money to make, a database file — say so before they archive it, and before
its pull request merges. To keep the data, the user restores or opens the
session before the date, or pins it.

### Restarting your agent container

When a change applies only from the next container start, restart the agent
container yourself — do not ask the user to:

```bash
shipit session restart --note "check that node -v prints 22, then run the tests"
```

That records the request; ShipIt restarts the agent container **after your
turn ends**, so the turn that asked is not cut off. The preview services keep
running — unless the session's network mode changed since they started, or the
new container rebuilt the dependency overlay. Then ShipIt stops or removes them
and starts again the ones that were running, manual ones included; the Logs tab
says so. ShipIt then starts a new turn on the new container with your note, so
write in it what to check or do next. A message the user sent during the
restart runs first, and your note's turn comes after it. Say in your reply what you restart and
why. See [sessions.md](sessions.md) → `shipit session restart`.

You cannot ask for **Restart all** (it also stops and restarts the Compose
stack). When a session is wedged, or restarting the agent container did not
help, ask the user, and name the button and where it is: **Restart all**, on
the health strip at the top of the **Terminal** tab. Never say only "restart
the container" — the user cannot tell which control that means. To restart a
single preview service, use `shipit service restart <name>`.

Where ShipIt shows a **Restart to apply now** button next to the change itself
(Session settings, a plugin host grant card), point the user to that button
instead.

**If something needs to keep running or run on every (re)start, declare it —
don't start it at runtime:**

| Need | Use |
|------|-----|
| Long-running process (dev server, scheduler, log tailer, queue worker) | A `docker-compose.yml` service — ShipIt rebuilds it on every container (re)start. See [compose.md](compose.md). |
| One-time setup on a fresh container (install, codegen, migrations) | `agent.install` in `shipit.yaml` — re-runs when a new container starts. See [shipit-yaml.md](shipit-yaml.md). |
| To come back to this session later | `shipit timer set` — wakes you at a time or after a while. See [timers.md](timers.md). |
| A recurring task the user wants run | A schedule, which the user confirms. See [schedules.md](schedules.md). |

A timer you install with a shell command, or with your harness's own timer tool, is
the wrong primitive: it's invisible to ShipIt and dies on the next eviction. Use
`shipit timer`, or move work that must keep running into compose.

## Resource limits

Session containers are sized automatically from host capacity — the repo cannot
set its own limits, and there is no `shipit.yaml` field for them. Memory is a
generous ceiling (roughly half the host's usable RAM), PIDs are capped at 8192,
and CPU is capped at **about half the host's cores after a reserve**, so one
session running a full test suite cannot claim the whole machine and starve the
orchestrator.

A CPU quota does not narrow what most tools see, so `nproc` and Node's
`os.availableParallelism()` can report more cores than the container may
actually use. A pool sized from that number oversubscribes the quota, which
costs context switching and memory and can end up slower than a right-sized
pool. When a test run or build is CPU-heavy, pass an explicit worker count
(`vitest run --maxWorkers=4`, `make -j4` — bare `make -j` is unlimited, which is
worse) rather than letting the tool guess.

Service containers declared in `docker-compose.yml` are separate containers, so
they do **not** draw on the session's CPU budget — they get their own. ShipIt
gives them a low scheduling weight so they yield to the platform under
contention; set your own `deploy.resources` limits if a service needs a cap.

## GPU

ShipIt gives the machine's NVIDIA GPU to a session only when the user has turned
on **GPU access** (`advanced.sessionGpu`, Settings → Advanced, off by default).
The switch is read when a container is created, so a change reaches this session
when its container next starts. `$SHIPIT_GPU` says what this container got:

| `$SHIPIT_GPU` | Meaning |
|---|---|
| `granted` | This container has the GPU. `nvidia-smi` lists it, and the driver's CUDA libraries are mounted in, so a framework that brings its own CUDA runtime (PyTorch's pip wheels, for example) uses it. Compose services that declare a GPU get it ([compose.md](compose.md)), and so do containers you start with `docker run --gpus all` in a session with Docker access. |
| `unavailable` | The switch is on, but Docker could not give the GPU, so the session started without it. `$SHIPIT_GPU_REASON` holds Docker's error, and the user has a notice about it in the transcript. The fix is on the host (the NVIDIA driver, Docker Desktop's WSL 2 backend, or the NVIDIA Container Toolkit), not in this container. |
| `off` | The switch is off. |

When a task needs the GPU and `$SHIPIT_GPU` is `off`, propose the switch rather
than working around it: `shipit settings propose advanced.sessionGpu=true
--reason "..."` (see [settings.md](settings.md)). The session gets the GPU when
its container next starts.

### Chrome on the GPU (WSL2)

On a WSL2 host, ShipIt also mounts the host's DirectX libraries
(`/usr/lib/wsl/lib`) and Windows GPU driver files (`/usr/lib/wsl/drivers`) into
a `granted` container, read-only. Mesa's OpenGL needs both to draw on the GPU,
through its Direct3D 12 driver. Without them it draws on the CPU (`llvmpipe`).

**The built-in browser** — the one behind `browser_navigate` and the
screenshots — draws WebGL on the GPU in such a container. No setting turns that
on or off. It uses the GPU for WebGL only: its picture of a page that has no
WebGL is the same as in a session with no GPU. Its picture of WebGL content is
not the same, because the GPU and a software renderer do not give identical
pixels. So:

- When a result depends on the renderer — a benchmark, a screenshot that you
  commit or compare — read the renderer in the page (below) and say which one
  it was.
- For a software picture of WebGL content in a GPU session, start your own
  headless Chrome with none of the flags below: it then draws on SwiftShader.
  For the built-in browser, the only switch is GPU access itself, and that is
  the user's.
- When the built-in browser reports `SwiftShader` in a `granted` container, the
  GPU path did not start and the browser went back to software. See the causes
  below.

A Chrome **you start yourself** — a Playwright or Puppeteer script, a test run,
a benchmark — reaches the GPU in one of these two ways. When a part is missing,
headless Chrome draws WebGL on SwiftShader, Chrome's own software renderer, and
says nothing. So read the renderer in the page before you call a result
GPU-drawn:

- **With no display: `--use-angle=gl-egl --ignore-gpu-blocklist`.** Headless
  Chrome and the headless shell reach Mesa through EGL. This is the usual way.
- **On an X display: `xvfb-run -a` and `--use-angle=gl --ignore-gpu-blocklist`.**
  For headed Chrome, or a tool that needs a display. Chrome reaches Mesa
  through GLX there. Headed Chrome selects Mesa by itself, so it draws on the
  GPU with no flag; headless Chrome needs `--use-angle=gl`. With no display,
  `--use-angle=gl` stays on SwiftShader.

`--ignore-gpu-blocklist` matters when Mesa is on the CPU: without it Chrome
then gives no WebGL context, or goes back to SwiftShader, and you cannot read
why. Give it each time.

```bash
# In the script: chromium.launch({ args: ["--use-angle=gl-egl", "--ignore-gpu-blocklist"] })
node render-check.mjs
```

Read the renderer in the page:

```js
const gl = document.createElement("canvas").getContext("webgl2");
gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info").UNMASKED_RENDERER_WEBGL);
```

| The renderer names | Meaning |
|---|---|
| `D3D12 (…)` with the card's name | Chrome draws on the GPU. If it names another adapter of the machine, an integrated one for example, set `MESA_D3D12_DEFAULT_ADAPTER_NAME=NVIDIA`. |
| `llvmpipe` | Chrome uses Mesa, but Mesa draws on the CPU. See the causes below. |
| `SwiftShader` | Chrome does not use Mesa. For your own Chrome, the usual cause is that a flag or the display is missing. With `--use-angle=gl-egl`, and for the built-in browser, see the causes below. |
| nothing — `getContext` returns `null` | Chrome gave no WebGL. If nothing in the script turns WebGL off, the usual cause is that Mesa draws on the CPU and `--ignore-gpu-blocklist` is missing. Add the flag, then follow the `llvmpipe` row. |

`GALLIUM_DRIVER=d3d12` in a browser's environment makes Mesa use the GPU or
nothing: a GPU fault then ends in SwiftShader, not in `llvmpipe`. The built-in
browser starts with it, so it reports the card or SwiftShader, never
`llvmpipe`.

When the built-in browser reports `SwiftShader` in a `granted` container, or
your own Chrome does with `--use-angle=gl-egl`, find the cause in this order:

1. **`libEGL.so.1` is not in the image** (`/sbin/ldconfig -p | grep libEGL`
   prints nothing; give the full path, because not every shell has `/sbin` in
   its `PATH`). The container is older than this feature. A restart of the
   container gets the new image (see "Restarting your agent container" above).
2. **Mesa could not use the GPU.** Start your own Chrome with
   `--use-angle=gl-egl --ignore-gpu-blocklist` and no `GALLIUM_DRIVER`. It then
   reports `llvmpipe`; follow the list below.

When the renderer is `llvmpipe`, find which part is missing, in this order:

1. **`$LIBGL_ALWAYS_SOFTWARE` is set.** Then the CPU is what was asked for.
2. **`/usr/lib/libd3d12.so` is not a link.** The image is older than this
   feature.
3. **`/usr/lib/wsl/lib/libd3d12.so` does not exist.** This container did not get
   the mounts, for one of these reasons:
   - `$SHIPIT_GPU` is not `granted`, or the host is not WSL2.
   - `$SHIPIT_GPU_GRAPHICS_REASON` is set. ShipIt could not start this
     container with the mounts, so it started it with the GPU alone. The
     variable holds Docker's error; tell the user.
   - The container was created before ShipIt had this feature. A restart of the
     container gets the mounts (see "Restarting your agent container" above).
   - The host directory is empty.
4. **All of these are in place.** Mesa could not start the card's driver. Run a
   Mesa program with `LD_DEBUG=files` to see which file it could not open.

**A reload does not skip the shader compile on the GPU.** Mesa's Direct3D 12
driver gives Chrome no program binary to keep. So Chrome links each WebGL
program again on each load, and the first draw of each program has a cost of
its own, which also comes back on each load. Measured on one host (an RTX
4090, Mesa 22.3.6) with 200 three.js programs: on average 22 to 37 ms to link
a program on a first load, 16 to 22 ms on a reload with the same shaders, and
35 to 44 ms for its first draw. The browser's GPU process used about one CPU
core for this. Two later browsers, which ran while other processes used the
CPUs of the host, took about 1.5 times as long. The cause was not examined.
The test page got no animation frame during the link when it asked for
`LINK_STATUS` of each program immediately. A page that animates got few frames
during the link, even when it waited on `COMPLETION_STATUS_KHR` between
frames: when it drew into its canvas in each frame, it got about one frame for
each group of programs that it sent. With groups of 25 to 100 programs, the
longest gap was 0.5 to 2.3 s. With groups of 1, it got 29 to 41 frames each
second, and the link took 4.9 to 7.7 s, against 3.3 to 4.6 s with groups of 25
to 100. Only a page that
drew nothing in its frames got about 60 frames each second during the link,
and only with 128 programs or fewer sent at one time. During the first draws,
the page got one frame for each group of draws: 16 to 25 frames each second
with one new program for each frame.
The cache variables of Mesa, `--disable-gpu-program-cache` and Mesa 25.0.7 did
not remove the link or the first-draw cost of a reload. Another card, host or
page can give other numbers. So when you measure a page load on the GPU, time
the link and the first draws separately, measure a warm load before you
expect it to be faster, and record the load on the host with each run. Do not
expect a page to keep its animation while it compiles on this route: measure
its frames during the link and the first draws.
In a sample of the browser's GPU process, the first draws were the compiler of
the card's driver. In a Mesa program with no browser, that driver and DirectX
asked for no cache file while they compiled 20 programs, so no cache of theirs
was found that a directory could turn on. The variable of the next paragraph
did not remove the link or the first draws (one browser each way).

**Some uploads of texture and buffer data are slow without one variable in
the browser's environment, and ShipIt sets it.** Mesa copies each upload into
memory that Direct3D 12 maps for the card. For a copy of about 2 KiB to
512 KiB, the `memcpy` of the image's C library (glibc 2.36) uses the CPU
instruction `rep movsb`. On one host (a Ryzen 9 5950X, an RTX 4090, Mesa
22.3.6) that instruction wrote this memory at 7 MB each second, and the other
paths of `memcpy` wrote it at 300 MB each second. One layer of 256 × 256 RGBA8
pixels is one copy of 256 KiB. So a WebGL 2 texture array of 145 such layers
(36 MB) took 8.3 to 11.9 s to upload, against 0.07 s on SwiftShader.
`GLIBC_TUNABLES=glibc.cpu.x86_rep_movsb_threshold=0x40000000` keeps `memcpy`
off that instruction, and the same upload then took 0.26 to 0.30 s. ShipIt
puts this variable into the environment of each container that has the two
mounts, and the built-in browser starts with it. A browser that you start
inherits it, with these conditions:

- **The container has it.** `echo $GLIBC_TUNABLES` prints the value. A
  container that was created before ShipIt had this remedy does not have it; a
  restart of the container gets it (see "Restarting your agent container"
  above).
- **The start of the browser keeps the environment.** Playwright's
  `launch({ env })` gives the browser only the variables of `env`, so write
  `env: { ...process.env, MY_VARIABLE: "…" }`. A command that sets its own
  `GLIBC_TUNABLES` replaces ShipIt's value: put both tunables into the one
  variable, with a colon between them.
- **To see what a running browser has,** read the environment of its main
  process: `tr '\0' '\n' < /proc/<pid>/environ | grep GLIBC_TUNABLES`. The
  main process is the child of the program that started the browser:
  `ps -o pid,args --ppid <pid of that program>`. For the built-in browser,
  that program is the `playwright-mcp` server. Each process of the browser,
  the GPU process too, had the main process's environment.
- **To find the GPU process itself** (for a CPU reading or a sampler), look in
  that browser's process tree for the process whose `/proc/<pid>/maps` has the
  renderer's library: `libd3d12.so` on the card, `libvk_swiftshader.so` on
  SwiftShader. Do not look for `--type=gpu-process` on a command line. When
  `GLIBC_TUNABLES` is in the browser's environment, also with an empty value,
  each process that Chromium forks from a zygote keeps the zygote's command
  line, `--type=zygote`: the GPU process, and the renderers too. So with
  ShipIt's value in place, no process shows `--type=gpu-process`. The same
  Chromium with no `GLIBC_TUNABLES` shows the types. The probable cause: the
  C library moves that variable's text away from the command line in memory,
  and Chromium then does not write the type over the command line.

Without the variable, these uploads were slow on that host, each of 36 MB when
no size is given: the texture array in one call (11.9 s) and in one call for
each layer (14.0 s), 145 separate 2D textures of 256 × 256 pixels (7.3 s), 145
`DYNAMIC_DRAW` buffers of 256 KiB (4.9 s), and one 2D texture of 1100 × 1100
pixels, 4.6 MB (0.67 s). With the variable they took 0.03 to 0.35 s. One 2D
texture of 4096 × 2320 pixels (0.39 s) and 145 `STATIC_DRAW` buffers of 256 KiB
(0.17 s) were not slow without it. Mesa 25.0.7 has the same slow copy.

What stayed with the variable on that host, and how to measure an upload:

- **An upload cost about 3.5 ms for each MB,** because the card's memory took
  300 MB each second. Chromium sent the data of a texture array to its GPU
  process in parts of less than 16 MiB. With Mesa 22.3.6, when the first part
  did not fill the texture level, the browser first made one upload of its own
  for the full level. So a texture array of 16 MiB or more was copied two
  times.
- **`gl.finish()` does not wait for an upload.** Chromium makes it a flush. For
  a texture array of 32 layers with no variable, `gl.finish()` returned after
  14 ms, and a `readPixels` after it returned after 1.1 s. So time an upload to
  the answer of a call that returns a value from the GPU process, `readPixels`
  for example.
- **The time of an upload shows at the next call that waits for the GPU
  process,** whatever that call asks. A long time around another call can be
  the upload before it.

What this does not cover:

- **WebGPU.** It needs Vulkan, and this image has no Vulkan driver for the card.
- **Other containers.** Compose services and containers you start through Docker
  get the GPU for CUDA, but not these two directories.
- **A native Linux host.** There the GPU is for CUDA only.

With the mounts in place, every OpenGL program that uses Mesa in this container
draws on the GPU, not only Chrome. Set `LIBGL_ALWAYS_SOFTWARE=1` for a run that
must draw on the CPU — a pixel comparison against software-rendered snapshots,
for example: the GPU and the CPU do not give identical pixels.

In a session with no GPU, the built-in browser and a Chrome with default flags
draw on SwiftShader. A Chrome that you start with `--use-angle=gl-egl` gets
Mesa on the CPU there (`llvmpipe`), and no WebGL context when
`--ignore-gpu-blocklist` is absent.

This was measured on Docker Desktop with the WSL 2 backend. Docker Engine with
the NVIDIA Container Toolkit in WSL2 is not yet measured.

## Network

In both Network modes, no container in this session — this one, its Compose
services, plugin containers, and containers started with Docker access — can
reach the machine that runs ShipIt, private networks (the LAN, `10.0.0.0/8`,
`172.16.0.0/12`, `192.168.0.0/16`, link-local) or the tailnet. This keeps code
running in a session away from ShipIt's host and the user's other machines.
From this container, what stays reachable:

- ShipIt itself at `$SHIPIT_HOST:$SHIPIT_PORT`, and this session's own services
  on the session network, by their Compose service name (`http://dev:3000/`;
  a name with a dot, such as `dev.local`, does not resolve in a Contained
  session) or by the `url` ShipIt lists for them ([preview.md](preview.md)).
  Never through a port published on the host.
- An SSH destination granted to this session, on its SSH port only
  ([ssh.md](ssh.md)).
- The internet: any host in an **Open** session, the allowlist in a
  **Contained** one. An allowlisted name whose address is private stays blocked.

So a refused or timed-out connection to a local address is this block, not a
network fault, and no allowlist entry changes it. Tell the user which address
the work needed and why. If it is a machine they reach over SSH, a destination
grant in Session settings is the way in.

A host that cannot run ShipIt's egress sidecar cannot apply this block. There
ShipIt listens only on loopback, and contained sessions do not start. A Compose
service given the Docker socket controls this machine, so none of this holds
for it ([compose.md](compose.md)).

### When a command loses its connection to ShipIt

A `shipit` or `gh` command reaches ShipIt through this container's worker. When
a command that changes something ends with
`The connection to the orchestrator failed after the request was sent (…)`,
ShipIt may have done the work. The worker did not send that request a second
time. Check the result first — the pull request, the issue, the comment — and
run the command again only when the work is not there.

Do the same after any other failure to reach ShipIt (a 502, 503 or 504,
`Could not reach orchestrator`, `Could not reach the ShipIt session worker`):
the message of a whole command does not say that nothing was done.
`shipit session create` has its own rules for this
([sessions.md](sessions.md), "When a spawn fails to answer"). A plugin's
command is stopped when its call loses the connection, and it can have done a
part of its work ([plugins.md](plugins.md), "A call that ends before its
command does stops the command").
