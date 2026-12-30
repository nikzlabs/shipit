# Rust — fast builds, shared between sessions

The session image has no Rust toolchain, and `~/.cargo` and `~/.rustup` are lost when the
container is replaced. Without setup, each session downloads and compiles everything again.
With the setup below, a new session starts from a toolchain, downloaded crates and compiled
libraries that an earlier session of the same repository made. You write these files; the
user has nothing to do.

It uses the shared dependency store ([shipit-yaml.md](shipit-yaml.md) → *Dependency
directories*): each session reads one shared copy and writes its own changes to a private layer.

## Setup

**1. `.gitignore`** — add `.cache/`. ShipIt shares only a directory that git ignores.

**2. `shipit.yaml`** — merge this into the existing `agent` block. `dep-dirs` replaces the
default, so a repository that also uses npm must keep `node_modules` in the list, and
`install-inputs` must then also name `package.json` and `package-lock.json`.

```yaml
agent:
  install: sh scripts/rust-install.sh
  dep-dirs: [.cache/rust]
  install-inputs: [Cargo.toml, Cargo.lock, rust-toolchain.toml, scripts/rust-install.sh, scripts/rust-env.sh]
```

Building in `agent.install` is correct here, although
[shipit-yaml.md](shipit-yaml.md) warns against it for other builds: Cargo itself checks what
is out of date, so a skipped install costs time and never gives a stale result.

**3. `scripts/rust-env.sh`**

```sh
# Sourced with $root set. Everything Rust writes goes into .cache/rust, which ShipIt shares between sessions.
export RUSTUP_HOME="$root/.cache/rust/rustup"
export CARGO_HOME="$root/.cache/rust/cargo"
export CARGO_TARGET_DIR="$root/.cache/rust/target"
export CARGO_PROFILE_DEV_DEBUG=line-tables-only
# Leave a quarter of the session's CPU quota to ShipIt and the agent.
jobs=$(awk '$1 != "max" { n = int($1 / $2 * 3 / 4); print (n < 1 ? 1 : n) }' /sys/fs/cgroup/cpu.max 2>/dev/null || true)
if [ -n "$jobs" ]; then export CARGO_BUILD_JOBS="$jobs"; fi
export PATH="$CARGO_HOME/bin:$PATH"
```

**4. `scripts/cargo`** (executable)

```sh
#!/bin/sh
root=$(cd "$(dirname "$0")/.." && pwd)
. "$root/scripts/rust-env.sh"
exec cargo "$@"
```

**5. `scripts/rust-install.sh`**

```sh
#!/bin/sh
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
. "$root/scripts/rust-env.sh"
cd "$root"

if [ ! -x "$CARGO_HOME/bin/rustup" ]; then
  curl -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none
fi
if [ -f rust-toolchain.toml ] || [ -f rust-toolchain ]; then
  rustup toolchain install
else
  rustup default stable
fi

cargo build --locked
cargo check --locked

# Share the libraries and the incremental data, but not this project's own build records:
# another session cannot set their times, and Cargo would then miss an edit made during a build.
incremental="$CARGO_TARGET_DIR/debug/incremental"
rm -rf "$CARGO_TARGET_DIR/incremental.keep"
if [ -d "$incremental" ]; then mv "$incremental" "$CARGO_TARGET_DIR/incremental.keep"; fi
cargo clean --workspace
if [ -d "$CARGO_TARGET_DIR/incremental.keep" ]; then mv "$CARGO_TARGET_DIR/incremental.keep" "$incremental"; fi
```

Then use `scripts/cargo build`, `scripts/cargo test` and so on, and write that in the
repository's `AGENTS.md` or `CLAUDE.md`, because a plain `cargo` is not on `PATH`.

The setup starts to help after it is merged and one session has started on the newest commit
of the default branch: only that install is shared. ShipIt makes a new shared copy when an
`install-inputs` file changes.

## Adjust it to the project

- **Build what you will run.** `cargo build`, `cargo check`, `cargo clippy` and
  `cargo test` each keep their own results. Add `cargo test --no-run --locked` or
  `cargo clippy --locked` to the install when they are part of the normal loop, and use the
  same features and flags as the loop. Each one makes the shared copy larger.
- **`cargo clean --workspace`** needs a recent Cargo (it is in 1.101). For an older one, name
  each of the project's own crates with `-p`. Do not leave the step out.
- **`line-tables-only`** keeps line numbers in backtraces and drops what a debugger needs to
  show variables. Remove it when the user debugs with one.
- **Network:** a contained session must reach `sh.rustup.rs`, `static.rust-lang.org`,
  `index.crates.io` and `static.crates.io`.
- **C libraries:** the image has `gcc`, `g++`, `make` and `perl`, but not `pkg-config`,
  OpenSSL headers, `cmake` or `clang`, and you cannot install system packages. Prefer
  features such as `rustls`, or build in a Compose service with an image that has them.

## Do not do this

- **Do not put `CARGO_HOME`, `target` or an `sccache` folder in `/dep-cache`.** Every session
  of the repository can write there, and neither tool checks what it reads back: Cargo builds
  a changed `.crate` file even with `--locked`, and `sccache` returns a changed result. One
  session could then run code in another.
- **Do not use a plain `target/` in the workspace or in `/persist` for a large project.**
  ShipIt watches those files for the Files tab, and tens of thousands of build files can stall
  the session. It does not watch `.cache`.

## What it saves

Measured on nushell (611 crates compiled) in a session container with 12 parallel jobs:

| First build in a new session | Time |
|---|---|
| Nothing shared | 104 s |
| `sccache` with every result cached | 60 s |
| This setup | 12 s (17 s with the 10 jobs that `rust-env.sh` chose there) |

After an edit in a large crate, a rebuild took 8 to 9 s, against 11 to 13 s with full debug
information. The shared copy for nushell is about 6 GB, so expect a large project to use disk.
