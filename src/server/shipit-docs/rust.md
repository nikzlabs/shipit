# Rust — fast builds, shared between sessions

The session image has no Rust toolchain, and `~/.cargo` and `~/.rustup` are lost when the
container is replaced. Without setup, each session downloads and compiles everything again.
With the setup below, a new session starts from a toolchain, downloaded crates and compiled
libraries that an earlier session of the same repository made. You write these files; the
user has nothing to do.

**Do not use it in a repository that installs with pnpm.** A second entry in `dep-dirs` turns off
sharing for both directories there. Tell the user that this case is not supported.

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
  install-inputs: [Cargo.toml, Cargo.lock, rust-toolchain.toml, rust-toolchain, scripts/rust-install.sh, scripts/rust-env.sh]
```

Commit `Cargo.lock`: `--locked` fails without it. Building in `agent.install` is correct here,
although [shipit-yaml.md](shipit-yaml.md) warns against it for other builds: Cargo checks what is out
of date when you build, so a skipped install costs only time.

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

# Call before Cargo. A base from another session holds build records of this project's own crates. Cargo cannot set
# their times, because the files belong to another user, and would then miss an edit made during a build.
# So remove those records once per session, and keep the compiler's incremental data.
own_records() (
  # ShipIt creates the folders of a shared copy itself, so this session owns the marker only when it made it.
  owned="$root/.cache/rust/owned"
  if [ -O "$owned" ]; then exit 0; fi
  exec 9>"$root/.cache/rust/owned.lock" || exit 1
  flock 9 || exit 1
  if [ -O "$owned" ]; then exit 0; fi
  cd "$root" || exit 1
  lock=$(mktemp) || exit 1
  if [ -f Cargo.lock ]; then cp Cargo.lock "$lock" || exit 1; fi
  # Cargo can write Cargo.lock here, which would hide the error of a later --locked. Undo that on each exit.
  trap 'if [ ! -s "$lock" ]; then rm -f Cargo.lock; elif ! cmp -s "$lock" Cargo.lock; then cat "$lock" > Cargo.lock; fi; rm -f "$lock"' EXIT
  for profile in dev release; do
    out="$CARGO_TARGET_DIR/$profile"
    if [ "$profile" = dev ]; then out="$CARGO_TARGET_DIR/debug"; fi
    if [ ! -d "$out" ]; then continue; fi
    rm -rf "$out.incremental" || exit 1
    if [ -d "$out/incremental" ]; then mv "$out/incremental" "$out.incremental" || exit 1; fi
    cargo clean -q --workspace --profile "$profile" || exit 1
    if [ -d "$out.incremental" ]; then mkdir -p "$out" && mv "$out.incremental" "$out/incremental" || exit 1; fi
  done
  rm -rf "$owned" && mkdir "$owned"
)
```

**4. `scripts/cargo`** (executable)

```sh
#!/bin/sh
root=$(cd "$(dirname "$0")/.." && pwd)
. "$root/scripts/rust-env.sh"
own_records || exit 1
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
  init=$(mktemp)
  curl -sSf https://sh.rustup.rs -o "$init"
  sh "$init" -y --no-modify-path --profile minimal --default-toolchain none
fi
if [ -f rust-toolchain.toml ] || [ -f rust-toolchain ]; then
  rustup toolchain install
else
  rustup toolchain install stable --profile minimal
  rustup default stable
fi

own_records
cargo build --locked
cargo check --locked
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
  same features and flags as the loop. Remove the ones that are not. Each one makes the shared copy
  larger. Clippy is not in the minimal toolchain: add `rustup component add clippy`.
- **Do not remove `own_records`, and do not call Cargo around it.** Its `cargo clean --workspace` needs a
  recent Cargo (it is in 1.101); for an older one, name each of the project's own crates with `-p`. It
  covers workspace members in the `dev` and `release` profiles. Add a `cargo clean` for a local `path`
  dependency outside the workspace (`-p NAME`), another profile, or a `--target` that you also build.
- **`line-tables-only`** keeps line numbers in backtraces and drops what a debugger needs to
  show variables. Remove it when the user debugs with one.
- **Network:** a contained session must reach `sh.rustup.rs`, `static.rust-lang.org`,
  `index.crates.io` and `static.crates.io`.
- **C libraries:** the image has `gcc`, `g++`, `make` and `perl`, but not `pkg-config`,
  OpenSSL headers, `cmake` or `clang`, and you cannot install system packages. Prefer
  features such as `rustls`, or build in a Compose service with an image that has them.

## Do not do this

- **Do not keep a registry token in `.cache/rust/cargo`** (`cargo login` writes one there). The folder
  is shared with the repository's other sessions. Use a
  project secret with `agent: true` ([secrets.md](secrets.md)) and Cargo's variable for it:
  `CARGO_REGISTRY_TOKEN` for crates.io, `CARGO_REGISTRIES_<NAME>_TOKEN` for another registry.
  The install can start before ShipIt has delivered the secret, so an install that needs a private
  registry can fail in a new session.
- **Do not treat the shared copy as verified.** As with `node_modules`, it holds what a session on the
  default branch had in the folder after its install. ShipIt checks which commit that was, not the
  contents.
- **Do not put `CARGO_HOME`, `target` or an `sccache` folder in `/dep-cache`.** Every session
  of the repository can write there, and neither tool checks what it reads back: Cargo builds
  a changed `.crate` file even with `--locked`, and `sccache` returns a changed result. One
  session could then run code in another.
- **Do not copy or unpack a large build folder into the workspace or `/persist`.** ShipIt watches those
  files for the Files tab, and tens of thousands of them can stall the session. It does not watch
  `.cache`, or a folder that holds a valid `CACHEDIR.TAG` or a `.rustc_info.json`, as Cargo's own `target` does.

## What it saves

Time of the first `cargo build` in a new session, for nushell (611 crates compiled). The second session
was simulated with a copy of the shared folder; the start of the session is not in these figures.

| Setup | Time |
|---|---|
| Nothing shared, 12 parallel jobs | 104 s |
| `sccache` with every result cached, 12 parallel jobs | 60 s |
| This setup, with the 10 parallel jobs that `rust-env.sh` chose | 18 s |

After an edit in a large crate, a rebuild took 8.5 s, against 11 to 13 s with full debug information.
The shared copy for nushell is about 7 GB. The first install took 168 s, and then making the copy took
55 s in the background.
