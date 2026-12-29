# Docker Compose for ShipIt

ShipIt uses Docker Compose to run project services (dev servers, databases,
caches, etc.). When a project needs a live preview, create a
`docker-compose.yml` at the workspace root **and name it in `shipit.yaml`**
(`compose: docker-compose.yml`). ShipIt does not auto-detect a compose file: from
one that `shipit.yaml` does not name, it starts no services and reads no
`x-shipit-secrets`. See "Pairing with shipit.yaml" below.

## Quick start

```yaml
services:
  web:
    image: node:24-slim
    command: npm run dev
    working_dir: /app
    ports: ["5173:5173"]
    environment:
      HOST: "0.0.0.0"
    volumes:
      - .:/app
```

## Image selection

Use standard public images — never custom ShipIt images:

- **Node.js**: use the active LTS/current image that matches `engines.node` in `package.json` (for ShipIt itself, `node:24-slim`)
- **Python**: `python:3.12` (match `.python-version` or `pyproject.toml`)
- **PostgreSQL**: `postgres:16`
- **Redis**: `redis:7`
- **MySQL**: `mysql:8`

## Port conventions

Expose ports via `ports: ["<port>:<port>"]`. Use the framework's default port:

| Framework | Default port |
|-----------|-------------|
| Vite | 5173 |
| Next.js | 3000 |
| Create React App | 3000 |
| Django | 8000 |
| Flask | 5000 |
| FastAPI / Uvicorn | 8000 |
| Streamlit | 8501 |
| Gradio | 7860 |
| Dash | 8050 |
| Express | 3000 |
| Rails | 3000 |

Set `HOST=0.0.0.0` in `environment` so the server binds to all interfaces
inside Docker. Without this, the preview won't be accessible. If your
framework config already binds to `0.0.0.0` (e.g. in `vite.config.ts` or
`next.config.js`), the `HOST` env var can be omitted.

## Volume mounts

Mount the workspace as `.:/app` and set `working_dir: /app`.
ShipIt rewrites `.` bind mounts to the correct named volume at runtime.
Use `/app` (not `/workspace`) to avoid conflicts with the agent container's
own `/workspace` directory.

For subdirectory mounts (monorepos):
```yaml
volumes:
  - ./packages/frontend:/app
```

A subdirectory mount must stay inside this session's workspace after symlinks are
resolved. If `packages/frontend` is a symlink to a place inside the workspace, the
mount follows it. If it points outside the workspace, Docker refuses the mount
and the service does not start. Mount the real directory instead.

**On a Docker Desktop host, ShipIt refuses a subdirectory or a file of the
workspace** (`./packages/frontend:/app`, `./nginx.conf:/etc/nginx/nginx.conf`).
Docker Desktop cannot mount one and keep it inside this session. Mount the whole
workspace (`.:/src`) and point the service at the path inside it:
`working_dir: /src/packages/frontend`, or the program's own option for a
configuration file. The refusal names the service and the mount.

The volume names `shipit-workspace` and `shipit-session-workspace` are reserved.
ShipIt rejects a compose file that declares either one or mounts it in a service.

### Data a service must keep: the `persist` volume

A service has two obvious places to write, and neither lasts. A named volume can
be removed when the session is archived or sits idle for a day. A gitignored
folder in the workspace is lost when ShipIt reclaims the checkout and clones it
again. For data the service must keep — generated media, uploads, a SQLite
file — mount the session's own `/persist`:

```yaml
services:
  api:
    image: node:24-slim
    working_dir: /app
    volumes:
      - .:/app
      - persist/api:/data   # you see the same files at /persist/api
```

- `persist:/data` mounts all of `/persist`, and `persist/<dir>:/data` mounts one
  subdirectory. Add `:ro` for read-only. The long form also works: `type: volume`,
  `source: persist`, and `volume: { subpath: <dir> }`.
- It is always this session's own `/persist`: the directory you read and write.
  It has the lifecycle of `/persist` (environment.md, "What survives what"), and
  a backup of the workspace volume includes it.
- That lifecycle has an end. ShipIt keeps the data while the session is in use,
  and deletes it when a retention period ends after the session is archived or
  finished (environment.md, "The retention period for `/persist` and
  `/uploads`"). Tell the user about data that must stay longer than that.
- ShipIt creates the directory before the service starts. It belongs to the
  session user and is group-writable, so a service with no `user:` and you can
  both write the same files. Docker does not copy the image's own files into it.
- A subdirectory must stay inside `/persist`. ShipIt refuses `..` and variable
  interpolation, and Docker refuses a symlink that leads out of it.
- On a Docker Desktop host, only all of `/persist` can be mounted. ShipIt
  refuses `persist/<dir>:` there, for the same reason as a workspace
  subdirectory. Mount `persist:/data` and use `/data/<dir>`.
- Give each service its own subdirectory, so that it does not see your other
  files in `/persist`.
- To run the same file outside ShipIt, also declare `volumes: { persist: {} }`
  at the top level. ShipIt replaces that volume with the session's directory.
  The `persist/<dir>:` shorthand works only in ShipIt; the long form with
  `volume.subpath` is standard Compose.
- Plugin fragments cannot mount it. A plugin keeps its state in `/plugin-state`.

### Services share the agent's user

ShipIt runs your compose services as the **same user as the agent and terminal**,
so files a dev server writes into the shared workspace — build caches like
`node_modules/.vite`, `.next/`, `.svelte-kit/` — are owned by that same user. This
is what lets you run a one-off `npm run build` or typecheck from the terminal while
the dev server is running, without hitting `EACCES` on a cache the server created.

You don't need to configure anything for this, **in an Open session and in a
contained one alike**. **Avoid setting `user:` (especially `user: root`) on a
service that writes into the mounted workspace** — an explicit `user:` is honored
as-is, which can re-introduce root-owned caches the terminal user can't delete or
rebuild.

One range is not yours to use: **UIDs 2000000–2999999 are reserved by ShipIt**
for per-session identities, and a `user:` inside it is rejected during
validation. Nothing real falls in that range — system accounts stop at 999, the
account your image ships is almost always in the low thousands, and `nobody` is
65534 — so this only ever affects a number picked arbitrarily. Pick a lower one.

That reservation is why declaring nothing is the right answer rather than merely
the convenient one: the UID your service wants is the session's own, and naming
it is exactly what the range refuses. Leave `user:` out and ShipIt supplies it.

**The home directory of such a service is `/tmp`.** No image has an account for
a UID in that reserved range, and Docker's home for a UID with no account is `/`,
which it cannot write — so every tool that keeps a cache or a config file below
`$HOME` (npm and `npx`, pip, Astro's telemetry store, a tool's first-run setup)
would fail with `EACCES` or run without its cache. ShipIt therefore sets
`HOME=/tmp` on a service it runs as a per-session UID. That is the image's own
`/tmp` unless the service mounts something there: on the container's filesystem,
and gone when the container is recreated. Use it for caches, not for data — data
a service must keep goes in the
[`persist` volume](#data-a-service-must-keep-the-persist-volume). A service with
`read_only: true` can write its home only if it gives `/tmp` a `tmpfs:`.

ShipIt never sets it over a value the service declares, and there is one value
it cannot see:

- A service that sets `HOME` itself — in `environment:` or through `env_file:` —
  keeps its value.
- A service that declares its own `user:` gets no `HOME` from ShipIt. Its home is
  whatever its image gives that user.
- **An image that sets `HOME` with `ENV` in its Dockerfile loses that value**:
  ShipIt cannot read an image's environment when it writes the service's, so
  `HOME=/tmp` replaces it, and the service no longer reads or writes the home
  its image prepared. If the image needs its own, repeat the value in the
  service's `environment:`.

**If your compose file declares a `user:` only because a contained session used to
refuse it, delete that line.** That rule is gone. A `user:` kept out of habit is
now actively harmful, in two ways that look nothing alike:

- **git refuses to work.** `safe.directory` checks who *owns* a repository, not
  whether the process can write it. A service running as a foreign UID fails with
  `fatal: detected dubious ownership in repository at …` on any git command,
  including ones your tooling runs for you. Group-writability cannot fix this, and
  adding a `safe.directory` exception papers over a real ownership mismatch.
- **Caches under `node_modules` break.** A cache directory created by one UID and
  written by another gives `EACCES … mkdir '…/node_modules/.vite/deps_temp_…'`.
  ShipIt repairs a leaked cache tree at container start, but the cheap fix is to
  stop creating the mismatch.

**If your image genuinely needs its own user** — it keeps startup scripts in that
account's home, or drops privileges itself — declare it, and the service still
runs: ShipIt adds the session's group to it, and the workspace is group-writable,
so it can write the tree the agent shares with it. What it *creates* there is
group-writable too — every workspace directory carries a POSIX default ACL, so a
file or directory the service makes under its own umask is still one the agent
can edit and `rm -rf` (docs/271 §3). Accept the two costs above in exchange, and
keep such a service away from git and from the workspace's dependency
directories, which are deliberately outside that guarantee.

## Hot reload (HMR) needs no polling

Dev servers in a preview service run in their **own container**, and the agent
edits files from a **different** one (`/workspace`). Both mount the same
directory of the same volume, and Linux delivers a file's inotify events to
every watcher of that file, whichever container made the change. So the dev
server's native file watcher hears the agent's edits within milliseconds, and
the framework's default watcher is enough. What is measured: event delivery
between the two containers on Linux, WSL2 and macOS hosts, and a rebuild after
an edit by the Vite and Next.js (webpack) dev servers on a Linux host.

Do **not** add polling — `server.watch.usePolling` for Vite or Astro,
`WATCHPACK_POLLING` or `watchOptions.poll` for Next.js / webpack. A polling
watcher stats every source file several times a second for as long as the
service runs, in every session. A project that still carries one of those
settings can drop it.

Polling stays the fallback for two cases: a dev server that fails with
`ENOSPC: System limit for number of file watchers reached` (the tree it watches
exceeds the host's inotify limit — narrow what it watches first), and a host
where a correctly configured dev server still misses edits.

Do **not** pin `hmr.clientPort` — ShipIt's preview proxy rewrites the HMR
WebSocket URL to the page origin, and a hardcoded port fights that rewrite.

## `x-shipit-preview`

Controls how ShipIt treats each service:

| Value | Behavior |
|-------|----------|
| `auto` | Starts automatically, preview shown when ready. Default for services with `ports`. |
| `manual` | Started on demand — by you via `shipit service start <name>`, or by the user clicking "Start" in the UI. Default for services without `ports`. |

```yaml
services:
  web:
    image: node:24-slim
    ports: ["5173:5173"]
    x-shipit-preview: auto

  db:
    image: postgres:16
    ports: ["5432:5432"]
    x-shipit-preview: manual
```

When omitted, the default is `auto` if the service has `ports`, `manual`
otherwise. The `x-` prefix means Docker Compose ignores it.

## `x-shipit-depends-on-install`

Gates a service on `agent.install` (from `shipit.yaml`) completing before it
starts. This prevents preview services that need `node_modules` (or other
install output) from racing the agent on cold boot and crash-looping.

| Value | Behavior |
|-------|----------|
| `true` | Held until `agent.install` finishes, then started exactly once. If install fails, the service is marked `error` (`agent.install failed — dependent service not started`); `shipit service start <name>` runs it anyway, and the next install restarts it. **Default for `auto` services.** |
| `false` | Starts immediately, in parallel with install. **Default for `manual` services.** |

```yaml
services:
  preview:
    image: node:24-slim
    command: npm run dev -- --host 0.0.0.0 --port 3000
    ports: ["3000:3000"]
    x-shipit-preview: auto
    x-shipit-depends-on-install: true
```

When omitted, it defaults to `true` for `auto` services and `false` for
`manual` ones. Set it to `false` to opt a preview service out of the gate when
it genuinely doesn't depend on install output. Editing `shipit.yaml` or a
lockfile re-runs install and briefly restarts gated services against the
fresh dependency tree. The `x-` prefix means Docker Compose ignores it.

## `x-shipit-webrtc`

Marks the project's **WebRTC media server** (LiveKit, for example), so that live
video, live audio and data channels work in the preview, also when the user's
browser is on another computer:

```yaml
services:
  livekit:
    image: livekit/livekit-server
    ports: ["7880:7880"]
    x-shipit-webrtc: true
    environment:
      LIVEKIT_KEYS: "devkey: a-secret-of-at-least-32-characters"
      LIVEKIT_RTC_USE_EXTERNAL_IP: "false"
```

ShipIt then runs a relay (a TURN server) and tells the preview page's
`RTCPeerConnection` about it. The app's code and the media server need no TURN
setting, and need not name ShipIt.

- **Put the mark on the media server only.** It names the service that the browser
  may exchange UDP with, on any port of it. A database or the web app does not
  need it.
- **The media server must be a Compose service.** One that you start in your own
  container is not reachable this way. Neither is a direct connection between two
  browsers without a media server.
- **Switch off the media server's lookup of its public address.** It has none in a
  session, and LiveKit does not start while it looks for one. The variable above
  does that for LiveKit and overrides `use_external_ip: true` in its settings file.
- **Signalling is ordinary preview traffic.** The page reaches the media server's
  WebSocket at its preview origin: replace the port in the page's own host name
  (`{session}--3000.<host>` → `{session}--7880.<host>`).
- **When there is no picture,** read `shipit service logs <media service>`: lines
  that start with `[shipit] Live video` say whether the relay runs, and why not.
- **A page over plain http cannot use the camera or the microphone,** except on
  localhost. Browsers decide that. Receiving and data channels work.

## `x-shipit-secrets`

Declare which env vars (API keys, connection strings, tokens) each service
needs. The user configures values once in **Project Settings → Secrets**;
ShipIt auto-injects them into every session for the repo:

```yaml
services:
  api:
    image: node:24-slim
    x-shipit-secrets:
      - STRIPE_SECRET_KEY
      - name: DATABASE_URL
        description: PostgreSQL URL
        required: true
```

Required secrets that lack values surface as a "Configure secrets" banner
above the preview. See [secrets.md](secrets.md) for the full reference
(extended syntax, `required`, `agent`, `source`, security model).

## Examples

### Node.js (Vite)

```yaml
services:
  web:
    image: node:24-slim
    command: npm run dev
    working_dir: /app
    ports: ["5173:5173"]
    environment:
      HOST: "0.0.0.0"
    volumes:
      - .:/app
```

### Next.js

```yaml
services:
  web:
    image: node:24-slim
    command: npm run dev
    working_dir: /app
    ports: ["3000:3000"]
    environment:
      HOSTNAME: "0.0.0.0"
    volumes:
      - .:/app
```

### Full-stack (Node + Postgres + Redis)

```yaml
services:
  web:
    image: node:24-slim
    command: npm run dev
    working_dir: /app
    ports: ["3000:3000"]
    environment:
      HOST: "0.0.0.0"
      DATABASE_URL: postgresql://dev:dev@db:5432/app
      REDIS_URL: redis://redis:6379
    volumes:
      - .:/app
    depends_on:
      - db
      - redis

  db:
    image: postgres:16
    environment:
      POSTGRES_USER: dev
      POSTGRES_PASSWORD: dev
      POSTGRES_DB: app
    ports: ["5432:5432"]
    x-shipit-preview: manual

  redis:
    image: redis:7
    x-shipit-preview: manual
```

### Python (Django)

```yaml
services:
  web:
    image: python:3.12
    command: python manage.py runserver 0.0.0.0:8000
    working_dir: /app
    ports: ["8000:8000"]
    volumes:
      - .:/app
```

## Python: the preview service owns its install

Python web apps (Streamlit, FastAPI/Uvicorn, Gradio, Dash) are the **one
exception** to the "don't install in a service `command`" rule below. For these,
the **preview service installs its own dependencies in its `command`** — and
that is correct, not a workaround.

**Why:** a Python virtualenv is hard-pinned to the interpreter that created it
(`.venv/bin/python` is an absolute symlink, `pyvenv.cfg` records its home, and
any compiled wheels are ABI-pinned to it). `agent.install` runs in the **agent
container** (Debian's `python3`), but the app runs in the **`python:3.12`
preview service** — a different interpreter at a different path. A venv built by
one is broken for the other. So the dependencies must be installed by the same
python that runs the app, which means the install lives in the preview service.

**Why it's safe:** the npm rule below exists to prevent a *two-writer race* —
the agent container and a compose service both installing into one bind-mounted
tree at once. Here only the preview service ever installs Python deps (the agent
never runs pip), so there is no second writer and no race. This is **single-writer
by construction**. Do **not** add a Python `agent.install` step as well.

Pattern — the service creates its venv, installs, then `exec`s the server:

```yaml
# docker-compose.yml
services:
  web:
    image: python:3.12
    working_dir: /app
    command: sh -c "test -d .venv || python -m venv .venv; .venv/bin/pip install -q -r requirements.txt && exec .venv/bin/streamlit run streamlit_app.py --server.port 8501 --server.address 0.0.0.0 --server.headless true --server.enableCORS false --server.enableXsrfProtection false"
    ports: ["8501:8501"]
    volumes: [".:/app"]
    x-shipit-preview: auto
    x-shipit-depends-on-install: false
```

```yaml
# shipit.yaml
compose: docker-compose.yml
```

Notes:

- **Bind to `0.0.0.0`**, not `127.0.0.1`, or the preview proxy can't reach the
  server. Each framework has its own flag/argument for this (there is no shared
  `HOST` env var convention like Node's): Streamlit `--server.address 0.0.0.0`,
  Uvicorn `--host 0.0.0.0`, Gradio `launch(server_name="0.0.0.0")`, Dash
  `app.run(host="0.0.0.0")`.
- **Streamlit needs `--server.headless true`** so it doesn't try to open a
  browser or prompt for an email on first run.
- **Streamlit needs `--server.enableCORS false --server.enableXsrfProtection
  false`** to run behind the preview proxy. Streamlit's WebSocket handler
  rejects any origin that isn't its own host, and through the proxy the
  browser's origin is `<sessionId>--8501.localhost` — so without these flags it
  logs `Rejecting WebSocket connection from disallowed origin` and the app never
  connects. Both flags are required: with XSRF protection left on, Streamlit
  silently overrides `enableCORS` back to `true`.
- **Gradio works behind the proxy with no extra flags** — just
  `launch(server_name="0.0.0.0", server_port=7860)`. The preview proxy forwards
  `X-Forwarded-Host`/`X-Forwarded-Proto`, which Gradio uses to compute its
  public root URL, so its frontend's `/gradio_api/...` calls target the
  browser-facing host instead of `localhost:7860` (which would resolve to the
  user's machine, not the container).
- `test -d .venv || python -m venv .venv` keeps the venv across restarts; the
  `pip install` line re-runs each boot but is a fast no-op once satisfied.
- **`exec`** hands the server the service's main PID so signals and shutdown
  work cleanly.
- **Default ports:** Streamlit 8501, FastAPI/Uvicorn 8000, Gradio 7860, Dash
  8050.

### The package manager is the project's choice

ShipIt provides `pip`, the stdlib `venv`, and the `uv` binary in the image, but
it does not mandate one. Pick the command from what the repo ships, exactly as
for JS (a `pnpm-lock.yaml` means pnpm): a `requirements.txt` → `pip install -r
requirements.txt`, a `uv.lock` → `uv sync`, a `poetry.lock` → `poetry install`.
`uv` is dramatically faster for cold installs, so prefer it when a repo already
uses it.

### v1 limitation: the agent can't import project deps

Because the deps live only in the preview service's venv, the agent's own shell
cannot `import` them in an ad-hoc `python -c '...'`. The agent edits source and
the running app reflects the change via the mounted volume, but it can't execute
the project's Python directly. This is expected for now.

## Controlling services — `shipit service`

You start the services this project declares. A `manual` service — a database, a
cache, a queue worker, an emulator — does not come up on its own, and the answer
is **not** "ask the user to click Start in the UI": when your task needs the
service, bring it up yourself.

```bash
shipit service list
shipit service start db
shipit service logs db --lines 200
shipit service restart web
shipit service stop db
```

`list` prints an aligned table:

```
NAME  STATUS   PREVIEW  PORT  URL
web   running  auto     5173  http://172.20.0.3:5173/
db    stopped  manual   5432
```

The `url` column is the **agent-reachable** address (the service's IP on this session's network),
which is what your own `curl` and `browser_navigate` should use. It is not the
user's preview origin (`{sessionId}--{port}.<host>`), which doesn't resolve from
inside your container. It is populated only while the service is running.

`logs` keeps the output of earlier containers. A `[shipit] ---- Start requested, … ----`
line marks each later start of the service. While that start builds or pulls, the
log ends with its `[compose]` output so far, which is dropped when the new container
is up. If the build fails, the output stays until the service prints again.

Add `--json` to any subcommand for a machine-readable object. The user can also
send you service logs directly from the UI.

### An empty list has two different meanings

`list` prints "No services defined" only when the project genuinely declares
none. If ShipIt read the compose file and **declined** it — a rule on this page
the file does not satisfy — the list says so instead, and quotes the rule and the
fix:

```
ShipIt refused this project's compose file, so none of its services are defined:

  Service `web`: `user: 2000145` is inside 2000000-2999999, the UID range ShipIt
  reserves for per-session identities …

Edit the compose file `shipit.yaml` declares to satisfy that rule — see /shipit-docs/compose.md.
```

Read the quoted rule rather than assuming which one fired. A refusal naming
`user:` is about a `user:` the file **declares** — root, a reserved egress UID, or
one in the per-session range. **An absent `user:` is not a refusal**, in a
contained session or an open one; ShipIt fills the session's own identity in, and
that is the arrangement the section above tells you to prefer. If you are looking
at a compose file that declares a `user:` only to satisfy a refusal, deleting the
line is the fix, not editing the number.

Do not add a second compose file in response — the one that exists needs the
named line changed, and it is whatever path `compose.file` in `shipit.yaml`
points at, not necessarily `docker-compose.yml`. A file ShipIt could not parse
at all is reported the same way, without a fix instruction, because there is
none to give.

`--json` and `GET /api/sessions/:id/services` carry the same thing as
`failure: { kind: "refused" | "malformed", message }` beside `services`.

### Starts can take minutes

A service is `manual` because it isn't needed on every boot, not because
starting it is a big decision. When your change can be verified against a
running service, start it and verify — a few minutes of start time is never a
reason to ship unverified work, or to hand the decision back to the user.

The first `start` runs `docker compose up -d --build`, so it may pull a
multi-gigabyte image or run a `build:`. `start` and `restart` wait up to **10
minutes** — if your shell caps foreground commands below that, run them in the
background.

If a start does hit the timeout, it is **still running**: the message says so.
Re-check with `shipit service list` and follow progress with `shipit service
logs <name>` rather than retrying the start.

A service that comes up and immediately dies is reported as `error` (with the
reason) and exits non-zero — `shipit service logs <name>` has the output.

### A service with `restart:`

`restart:` works as with plain Docker Compose, in every session: Docker starts the
service again when its program ends (`on-failure`: only after a non-zero exit), with
a pause that grows to one minute. Its network rules are in place in each run. One
that keeps crashing therefore shows `running` or `starting`, not `error`:
`shipit service list` adds the last exit code and the number of restarts since it
was last started. It becomes `error` when `on-failure:<n>` has used its attempts,
or when Docker cannot start it again; the message then gives Docker's reason. An
`auto` service that failed during `agent.install` is started once more after it.
`stop` ends the restarts. So that this always holds, a host that runs the egress
sidecar gets `always` as `unless-stopped`: they differ only after a restart of the
Docker daemon itself.

The exception is a service with `scale` or `deploy.replicas` above 1 where this
host runs the egress sidecar (see Network egress below). It gets `restart: "no"`,
because Docker would start it again without its network rules.

### The stack's shape is declared, not commanded

There is no `shipit service create`, `delete`, `build`, `exec`, `up`, or `down`.
To add, change, or remove a service, **edit `docker-compose.yml`** — ShipIt
reconciles the running stack against the file. `start`/`stop`/`restart` operate
on services that already exist there. An edit does not start a service that was
stopped by hand, an `auto` one included, unless a service that starts depends on
it: `start` it when you want it back.

### Raw HTTP

The same operations are available on the session worker at `localhost:9100`
(`GET /services/list`, `GET /services/logs?name=X&lines=N`, and
`POST /services/{start,stop,restart}` with `{"name": "..."}`). Prefer the CLI:
it handles the long-running start correctly, reports the real post-start status,
and gives actionable errors.

## Where to put `npm install`

Put dependency installation in `agent.install` (in `shipit.yaml`), **not**
in the compose service's `command`. The agent container and compose
services both bind-mount the same workspace, so running `npm install` from
two places simultaneously corrupts `node_modules` and leaves dev servers
unable to start.

> **Python is the exception.** This rule targets the JS two-writer race. Python
> deps live in a venv pinned to the interpreter that runs the app, so the
> *preview service* installs them in its `command` and the agent never does —
> single-writer, no race. See "Python: the preview service owns its install"
> above.

Recommended:

```yaml
# shipit.yaml
agent:
  install:
    - npm install
compose: docker-compose.yml
```

```yaml
# docker-compose.yml
services:
  web:
    image: node:24-slim
    command: npm run dev
    working_dir: /app
    ports: ["5173:5173"]
    volumes: [".:/app"]
```

The dev server may exit on its first cold-boot attempt while `node_modules`
is still being populated — ShipIt restarts it with backoff while
`agent.install` is in flight, then does one final restart pass once
install finishes. Do not paper over this with `(test -x ... || npm
install) && npm run dev` in the compose `command`; that re-introduces the
race the install-in-agent-only pattern avoids.

## Android emulator (`/dev/kvm`)

To run a live Android device (interactive preview + `adb` debugging — see
[android.md](android.md)), declare an emulator as a service. This and a virtual machine
([vm.md](vm.md)) are the cases where ShipIt permits a `devices:` entry, and **only** the exact
`/dev/kvm:/dev/kvm` mapping (hardware acceleration). Any other device — or
`/dev/kvm` remapped to a different container path — is rejected; this is not a
general device passthrough.

```yaml
services:
  emulator:
    image: budtmo/docker-android:emulator_14.0
    user: "1300:1301"
    environment:
      - WEB_VNC=true
      - EMULATOR_DEVICE=Samsung Galaxy S10
    devices: ["/dev/kvm:/dev/kvm"]
    ports: ["6080:6080"]
    expose: ["5555"]
    x-shipit-preview: auto
```

- **This image is one that needs an explicit `user:`, written numerically.** By
  default ShipIt runs compose services as the session's own UID so files a dev
  server writes into the *shared workspace* stay agent-owned, and most images want
  exactly that. Images that run as their own baked-in user and keep startup
  scripts in that user's home break under a foreign UID — the emulator fails with
  `sh: /home/androidusr/docker-android/mixins/scripts/run.sh: Permission denied`.
  An explicit `user:` is always honored verbatim (ShipIt never overrides a
  deliberate choice), so declaring the image's own user fixes it. Safe here
  because the emulator writes nothing to the shared workspace. Apply the same rule
  to any image with this shape. Write the UID as a **number**, not a name:
  `1300:1301` IS `androidusr` in this image, and a contained session rejects a
  name it cannot check — a rejection that fails the whole file, so one named user
  stops every other service too. Find the number with
  `docker run --rm --entrypoint id <image>`.
  A numeric `user:` makes the file valid; it does not by itself make a
  multi-process, root-init image work under containment. Use an Open session for
  the Android emulator preview.
- **`WEB_VNC=true` is required for the user-facing preview.** Without it the
  `budtmo` image boots the emulator (adb works for the agent) but never starts the
  noVNC web server, so the preview pane stays blank. The agent's adb debug/drive
  loop doesn't need it; the user's interactive preview does.
- **ShipIt adds the host's KVM group** to a service that maps `/dev/kvm`, so a service that
  is not root can open it. Do not write the group's number in `group_add:`; it differs
  between hosts.
- **Requires KVM on the host.** `/dev/kvm` is a host capability; a basic cloud VM
  may lack it (then the emulator is too slow — use a cloud device farm instead).
- **Operator kill-switch.** A deployment can disable the `/dev/kvm` passthrough
  entirely with `SESSION_ALLOW_DEV_KVM=0` (e.g. a shared/multi-tenant host). When
  it's off, declaring the device fails validation with a clear message.
- The agent reaches adb over the session network by service name
  (`adb connect emulator:5555`); host ports aren't published.

## GPU services

A service asks for the NVIDIA GPU in standard Compose syntax — the short form:

```yaml
services:
  llm:
    image: ollama/ollama
    gpus: all
```

or a device reservation:

```yaml
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
```

- **Only an NVIDIA GPU request is accepted.** `driver` must be `nvidia` or
  unset, a reservation's `capabilities` must include `gpu` and may add only
  NVIDIA's own (`compute`, `utility`, `graphics`, `video`, `display`,
  `compat32`), and `options` are refused. Any other device reservation fails
  validation.
- **The service gets the GPU only when this session has it** (`$SHIPIT_GPU` is
  `granted`; see [environment.md](environment.md)). Otherwise ShipIt removes the
  request and starts the service on the CPU, and writes a `[shipit]` line to the
  service's log saying why — so the same file works on a machine without a GPU.
- A plugin's services cannot ask for a GPU.

## What not to do

- **Don't mount the Docker socket** (`/var/run/docker.sock`) unless the user
  has granted it. A service gets the socket (a mount of exactly
  `/var/run/docker.sock`, or `use_api_socket: true`) only when `shipit.yaml`
  sets `compose.docker-socket: true` **and** the user has turned on the
  repository setting `project.allowDockerSocket`. You cannot turn that setting
  on: read it with `shipit settings get project.allowDockerSocket`, and if the
  work needs it, propose it so the user can accept. An ops session without the
  grant keeps only its read-only socket proxy. A sandbox has no repository, so
  its services get no socket. A service with the socket controls this machine,
  so none of the network limits below hold for it: ShipIt cannot keep it away
  from the host or private networks. Say so when you propose the grant.
- **Don't use `network_mode: host`** — use explicit port mappings.
- **Don't set `privileged: true`** — not allowed for security. For work that needs it, such as
  Kubernetes or Docker in Docker, run a virtual machine as a service: [vm.md](vm.md).
- **Don't request arbitrary `devices:`** — only `/dev/kvm:/dev/kvm` is permitted
  (Android emulator, see above, or a virtual machine, [vm.md](vm.md)). Every other device is rejected. A GPU is not a
  `devices:` entry: use `gpus:` or a reservation (see "GPU services" above).
- **Prefer pre-built public images to `build:`**. For a little custom setup, run commands
  in the `command` field. A `build:` works when you need it, as in [vm.md](vm.md).
- **Don't use absolute or `~` volume paths** — a bind source must be relative to
  the workspace root. Compose expands `~` to a directory on the Docker host, so
  ShipIt rejects it. For `/persist`, mount the `persist` volume (see "Data a
  service must keep" above).
- **Keep top-level `volumes:` and `networks:` plain.** A named volume must be an
  ordinary Compose-managed one (`pgdata:` with nothing under it, or just
  `labels:`), and a network an ordinary `bridge`. ShipIt rejects the whole file
  when either block carries options under `driver_opts:`, a true `external:`, a
  `name:` override, a non-`local` volume driver, a non-`bridge` network driver,
  or (networks) an `ipam:` config. An empty `driver_opts: {}` or `ipam: {}` is
  fine — it asks for nothing. Those attach storage or networking the session did not create:
  `driver_opts: {type: none, device: /…, o: bind}` is a host bind mount written
  as a volume, and `driver: macvlan` puts the container on the host's own
  network segment. For scratch space use a service's `tmpfs:` instead.
- **Don't use `include:`** — ShipIt validates the compose file you name and
  nothing an included file brings in, so it rejects the key outright. Declare
  your services in one file.
- **Don't run `npm install` (or pnpm/yarn/bun install) in a service's
  `command`** when the same install lives in `agent.install`. Two
  containers writing to the same bind-mounted `node_modules` race each
  other — see "Where to put `npm install`" above. (Python is the documented
  exception: its venv is interpreter-pinned, so the preview service installs
  its own deps and the agent never does — single-writer, no race.)

## Fields ShipIt checks in every session

ShipIt checks the service definitions that Compose will actually run, after
variable interpolation and `extends`, so a value is refused the same way
whether it is written literally or produced by `${VAR}` or a base service.
These rules apply in Open and contained sessions alike:

- **Only fields ShipIt knows.** A service key that ShipIt has not classified is
  refused, and the message names it. Keys that start with `x-` are always
  accepted. If a standard Compose field you need is refused, tell the user.
- **Added capabilities.** In an Open session, `cap_add` may name only
  capabilities on ShipIt's short safe list; the refusal names the list. Where
  this host runs the egress sidecar, `NET_ADMIN` is refused too, because a
  service holding it could remove the rules that keep it off this machine and
  private networks (see Network egress below). A contained session accepts none.
- **`security_opt`** may hold only `no-new-privileges`.
- **`device_cgroup_rules`** and **`provider`** are refused.
- **Shared namespaces.** `pid`, `ipc`, `network_mode`, `uts`, `cgroup`, and
  `userns_mode` may not be `host` or `container:<name>`. `service:<name>` for a
  service in this file is fine.
- **`volumes_from`** may name only a service in this file, never
  `container:<name>`, and never a service that has the Docker socket.
- **Builds.** `build.privileged`, a non-empty `build.entitlements`, and a
  `build.network` other than the default or `none` are refused.
- **Top-level `secrets:` and `configs:`** use `file:` inside the workspace;
  `external:` and `name:` are refused, as for volumes and networks.
- **`logging`** may use only the `json-file` or `local` driver, or none.
- **`deploy.resources.reservations.devices`** and **`gpus`** may only request
  an NVIDIA GPU (see "GPU services" above), and a `post_start` or `pre_stop`
  hook may not set `privileged`.
- **`label_file`** must be inside the workspace.
- **Ops sessions** trust `docker-socket-proxy` only as the ops template
  defines it. ShipIt always runs the proxy image at its pinned digest, and no
  other service may build or name that image.
- **ShipIt's own images** — the session worker, its Docker variant, the egress
  sidecar, and the Compose helper (for example `shipit-session-worker:prod`,
  `shipit-egress-sidecar:prod`, `shipit-compose-helper:prod`): no service may
  name their repositories in `image:` or `build.tags`, with any tag.
- **`image:` and `build.tags`** must be plain image references: letters,
  digits, and `. _ - / : @ [ ]` only. Compose's own `${VAR}` interpolation is
  fine, because it is resolved before ShipIt checks the file; an expression
  left for the build tool to expand (`$${…}`, `%{…}`) is refused.

### Files Compose reads, and mounts

ShipIt runs the Compose steps that read your files (`config`, `build`, and
the file reads) in a throwaway container that sees only this session's
workspace and `/persist`. Every file reference — `env_file`, `label_file`,
`.env`, `extends` files, build contexts, Dockerfiles, secret and config
`file:` — must lead to a file there. A symlink that leads out of the workspace
finds nothing, and the start fails with Compose's message plus that fix.

A bind source, however it is written (`./data`, `data`, `.cache`, or the long
form), must be inside the workspace; ShipIt refuses any other. For
`/persist`, mount the `persist` volume. A named volume a service mounts must
be declared in the top-level `volumes:` (`persist` and `persist/<sub>` need no
declaration), and a mount may be a bind, a volume, or `tmpfs`.
### Image names are the session's own

Every session on this ShipIt shares one Docker image store, so ShipIt stores each image
that a session builds under a private name (docs/352). Write the names as usual:

- `image: myapp:dev` with `build:` gives this session its own `myapp:dev`. Other
  services of the file that name it get that one, and so does a `FROM myapp:dev` in
  another service's Dockerfile. If this session has not built it yet, a start of one of
  those builds it first, without starting `myapp`'s own service; `depends_on` also builds
  it again at each start. No other session can use, replace or see it.
- An image without `build:` comes from its registry, unless this session built one of that
  name. An image that is only on the Docker host, and in no registry, is not used: the start
  fails with *Downloading the image … failed*. The first use of an image after ShipIt
  updated to this can download it once more.
- `image:` takes a name, not an image id.
- Folders of `RUN --mount=type=cache` belong to the session. The stored results of build
  steps are still shared between sessions, so never print or write a secret in a build step.
  A step whose cache mount sets neither `id=` nor `sharing=` is not shared: it and the steps
  that build on it run again in a new session.
- The images go when ShipIt reclaims the checkout or the session is archived. The next start
  builds them again; one that you built with `docker build` is gone.

A build does not get the orchestrator's registry login: use a public base
image, or publish the image and name it in `image:`. A build failure that
shows a DNS or connection error is a network problem, not a missing login.

## Pairing with shipit.yaml

This key is required: without it ShipIt starts none of the file's services. The minimal
`shipit.yaml` to reference a compose file:

```yaml
compose: docker-compose.yml
```

Or with agent configuration:

```yaml
agent:
  install: npm install

compose: docker-compose.yml
```

See [shipit-yaml.md](shipit-yaml.md) for the full shipit.yaml reference.

## Network egress

Compose services follow the owning session's Network setting. In both modes a
service cannot reach this machine, private networks (the LAN, `10.0.0.0/8`,
`172.16.0.0/12`, `192.168.0.0/16`, link-local) or the tailnet; it still reaches
this session's other services, and ShipIt, on the session network. A service
given the Docker socket is the exception (see "What not to do" above). A host
that cannot run the egress sidecar cannot apply this block, so ShipIt listens
only on loopback there (`/shipit-docs/environment.md`, Network).

In a contained session, ShipIt makes each service's network namespace first,
installs the standard egress allowlist in it, and only then starts the service. An
unlisted destination is blocked from a service in the same way that it is
blocked from the agent container, and so is an allowlisted host whose address
is on a private network.
Required package or API hosts are added through Settings → Network. Before you
send the user there, read the network settings yourself —
`shipit settings list --tab network`, then `shipit settings get
network.egressContained` — so you can say whether this session is contained at
all, and whether a change would take effect now or only after the container
restarts. A session that started open, or a deployment with containment
explicitly disabled, keeps internet access with no allowlist and needs no
allowlist entry; the read says which case you are in (`/shipit-docs/settings.md`).

This protection applies to running Compose services, not Dockerfile build
steps. BuildKit runs build commands in daemon-managed containers before the
service exists, so a build step still has ordinary Docker egress even in a
contained session — the allowlist does not reach it. A build step may not ask
for a *wider* namespace than the builder's default, in any session:
`build.network` may only be `none` or the default, and a
`build.privileged: true` or a non-empty `build.entitlements` is rejected.
ShipIt requires Docker Compose 2.24.4 or newer to replace a service's
networks.

Contained services cannot add Linux capabilities, use `deploy.restart_policy`,
request `use_api_socket`, add lifecycle hooks, or declare labels in ShipIt's
reserved `shipit-egress-*` namespace. Service `extends` is
also rejected in contained sessions because ShipIt cannot safely validate and override
definitions from a second file. Compose `include:` is rejected in **every**
session for the same reason — the effective model would be the root file plus
files ShipIt never validated.
YAML merge keys (`<<: *base`) and custom YAML tags are rejected in contained
sessions, also in a file that worked in an Open session. Write the merged keys out
in each service.
ShipIt replaces `dns:` and removes `SETUID` and `SETGID` for contained services.
Every contained service runs as a numeric, non-root UID that is neither of the
reserved UIDs 911 and 912. **You do not have to declare it** — a service with no
`user:` is given the session's own identity, which satisfies that rule by
construction. (On a deployment old enough to have no per-session identity to give,
the declaration is still required, and ShipIt says so by name when it refuses the
file. If you see that refusal, declare a numeric non-root UID.) If you *do* declare one it must meet the rule itself: numeric,
non-root, not 911 or 912, and outside ShipIt's per-session range 2000000–2999999
(which is refused for every service, contained or not), and the image must run
directly as that user. Use an Open session for images that require root
initialization or an entrypoint privilege drop.

Where this host runs the egress sidecar, an Open session's services start the
way contained ones do, because a service must not have a route out before its
rules are in place. So in an Open session too: a service that adds
`NET_ADMIN`, sets `deploy.restart_policy` (use `restart:`), or declares a
`shipit-egress-*` label is refused; and each service keeps only the session
network, replacing the networks the file declares. Services still reach each
other by service name there. The other contained-only rules above (the numeric
`user:`, lifecycle hooks, `dns:`, `extends`) do not apply to Open sessions.

In both cases a service has its network from its first instruction, so its
entrypoint may download or connect at once. Still put dependency installation in
`agent.install` or bake it into the image: it is faster there. The exception is a
service with `scale` or `deploy.replicas` above 1. Each of its containers starts
with no route and no DNS for about two seconds, until ShipIt has installed its
rules; let such an entrypoint retry. ShipIt runs one more small container for each
service, which holds its network; `shipit service list` does not show it. This
start requires Docker Engine 28 or newer (API 1.48) so ShipIt can select the
controlled egress bridge as the default route.
