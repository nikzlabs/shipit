# Secrets in docker-compose.yml

ShipIt injects environment variables into compose services from a per-repo
secret store. Declare what each service needs in its compose definition with
`x-shipit-secrets` — the same `x-shipit-*` extension pattern as
`x-shipit-preview`. Users configure the actual values once per repo in the
**Project Settings → Secrets** panel; the values are then auto-loaded into every
session for that repo and survive container restarts.

ShipIt reads these declarations only from the compose file that `shipit.yaml`
names (`compose: docker-compose.yml`). In a file it does not name, they do
nothing: the panel shows no declared-secret row for them and ShipIt injects no
value. See
[shipit-yaml.md](shipit-yaml.md) → "Config resolution".

## Why declare secrets?

- **Self-describing projects.** When you list `STRIPE_KEY` in the compose
  file, the user sees a placeholder for it in the secrets panel — they don't
  have to guess what env vars your app needs.
- **Per-service scoping.** Secrets are only injected into the services that
  declare them. A `web` frontend doesn't get the `db` password.
- **Missing-secret banner.** Required secrets that lack values surface as a
  banner above the preview pane with a one-click jump to the configure UI.
- **Auto-restart on save.** When the user saves a value, ShipIt rewrites
  the env files and runs `docker compose up -d`, recreating affected
  containers automatically.

## Quick start (string shorthand)

The simplest form — just list env var names:

```yaml
services:
  web:
    image: node:24-slim
    command: npm run dev
    ports: ["5173:5173"]
    x-shipit-secrets:
      - STRIPE_PUBLISHABLE_KEY

  api:
    image: node:24-slim
    command: npm start
    ports: ["3000:3000"]
    x-shipit-secrets:
      - DATABASE_URL
      - REDIS_URL
      - STRIPE_SECRET_KEY

  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: dev    # Development only.
```

Each name must be a valid env var identifier
(`^[A-Za-z_][A-Za-z0-9_]*$`). Invalid names cause compose start to fail
with a clear error.

## Extended form (descriptions, required, agent)

Use the object form to add metadata. Mix and match with strings in the same
list:

```yaml
services:
  api:
    image: node:24-slim
    x-shipit-secrets:
      - SENTRY_DSN

      - name: STRIPE_SECRET_KEY
        description: Stripe API key (starts with sk_live_ or sk_test_)

      - name: DATABASE_URL
        description: PostgreSQL connection string
        required: true

      - name: DATABASE_URL
        agent: true
```

### Compose services receive user-supplied secrets

Every value injected into a compose service comes from the **per-repo secret
store** — values the user entered in **Project Settings → Secrets**, keyed by the
declared `name`. To give a service a credential, the user sets a secret of the
same name.

> **MCP OAuth tokens reach the agent through a separate path.** Connecting a
> one-click provider (e.g. Notion) under Settings → Integrations wires the token
> into the *agent's* MCP servers via the `$platform:<id>` placeholder, which
> ShipIt resolves when it starts you. That is the user wiring an MCP server
> into their own agent — distinct from compose-service secret resolution.
>
> **A hand-added HTTP server that the user signed in to** has no placeholder and
> no environment variable. ShipIt starts a small bridge as that MCP server, and
> the bridge puts a current access token on each request, for that server's URL
> only. A one-click provider's server runs through the same bridge, so a token
> that expires while you work is replaced. There is nothing for you to refresh;
> if a tool says that the sign-in has ended, the user presses **Reconnect**.

### Field reference

| Field | Type | Description |
|-------|------|-------------|
| `name` | string (required) | Env var name. Must match `^[A-Za-z_][A-Za-z0-9_]*$`. |
| `description` | string | Free-form description shown to the user in the secrets panel. Helps them know what to configure. |
| `required` | boolean | If true, the orchestrator surfaces a "Configure secrets" banner when no value is set. The compose stack still attempts to start — the banner is informational, not a hard block. |
| `agent` | boolean | Also inject this env var into the agent container. Use for connection strings the agent needs when running CLI tools (`prisma migrate`, `bun test`, codegen). **Treat any `agent: true` value as exfiltratable**: it lands in the agent container's environment, and the agent can run arbitrary shell, so a prompt injection can read it — and POST it anywhere egress containment allows or isn't enforced (see the security note below). Avoid for true secrets — the agent doesn't usually need API keys. |

**Only `agent: true` values are in your environment.** The provider keys and MCP
secrets that the user stored in ShipIt's own settings are not: ShipIt gives your
CLI the one key that the turn runs on and removes it from your shell. So a
`DEEPSEEK_API_KEY` the user connected under Model providers is not there for the
project's code or tests. If they need one, declare it with `agent: true` and ask
the user to add it in Project Settings → Secrets. While the session itself runs on
a key with that same name, your shell has neither value.

Unknown fields on the object are ignored. The same secret declared by
multiple services merges its metadata: `required` and `agent` are OR'd, the
first non-empty `description` wins, and the consumer-services list is the
union.

## How it lands in the container

ShipIt supports two delivery modes for service secrets:

### env-file mode (default)

For each service that declares secrets, ShipIt writes a per-service env file
and references it via `env_file:` in the generated compose override:

```yaml
# Generated compose.override.yml
services:
  api:
    env_file: [/workspace/service-env/<sessionId>/.env.api]
```

```
# .env.api (generated)
DATABASE_URL="postgres://..."
REDIS_URL="redis://..."
STRIPE_SECRET_KEY="sk_test_..."
```

Each value is double-quoted and escaped so that Compose reads back exactly what
the user stored — `$`, quotes, backslashes, `#`, leading or trailing spaces, and
line breaks (a PEM key, for example) all arrive unchanged. The only values
ShipIt refuses are ones no environment variable can hold: a value with a NUL
character or invalid Unicode. Saving one fails with the reason. If one was
stored before this check existed, ShipIt leaves that variable unset, counts
the secret as missing, and writes the reason to the service's log.

**Service-only env files are NOT in your workspace.** In containerized runtime
ShipIt writes them to an orchestrator-private directory *outside* the workspace
(`<stateDir>/service-env/<sessionId>/.env.<service>`, overridable with
`SHIPIT_SERVICE_ENV_DIR`). The agent container mounts only the session's
workspace subpath of the shared volume, so it cannot read these files even
though they sit on the same volume. This keeps a service-only secret (a
database URL, a third-party API key) out of the agent's reach unless you
explicitly mark it `agent: true`. The `.env.agent` file — which holds
`agent: true` values and MCP credentials — also lives outside the workspace, on
the orchestrator's filesystem; `agent: true` values reach the agent through its
process environment, not through a file in your repo.

The files are rewritten on every session activation and on every secrets save.
Marking an entry `agent: true` is the supported way to expose its value to the
agent; everything else stays service-only.

### Docker-secrets mode (opt-in)

When the orchestrator is started with `SHIPIT_SECRETS_INTERNAL_DIR` set,
secrets are delivered via Docker Compose's native `secrets:` mechanism
instead of `env_file:`. Each value is written to a per-secret file outside
the workspace volume; compose bind-mounts it read-only at
`/run/secrets/shipit-<NAME>` inside only the service containers that
declared the secret. A small entrypoint wrapper baked into the
orchestrator image (`secrets-entrypoint.sh`) reads those files and
exports them as env vars before exec'ing the original command. Each value
arrives byte for byte, trailing newlines included (a PEM key, for example), and
ShipIt refuses the same values as in env-file mode. If the wrapper finds no
secret file or cannot read one, the service does not start and its log shows
the reason, so the service never gets an empty value in place of a secret. The
same happens for a secret whose name the image's shell keeps for itself: the
wrapper always refuses `PIPESTATUS`, `SHLVL`, `_`, `BASH_ARGC`, `BASH_ARGV`,
`BASH_LINENO` and `BASH_SOURCE`, which bash would change or drop without an
error, and the shell itself refuses names such as `UID`, `EUID` and `PPID`
under bash or `OPTIND` under dash. Give such a secret another name, or use
env-file mode. The wrapper is
staged next to the secret files (`<SHIPIT_SECRETS_INTERNAL_DIR>/_entrypoint/`)
and bind-mounted into each service container from there — never into your git
clone, so it can't be committed to your repository.

Required environment variables on the orchestrator:

| Variable | Purpose |
|----------|---------|
| `SHIPIT_SECRETS_INTERNAL_DIR` | Orchestrator-side directory where secret files are written (e.g. `/var/shipit/secrets`). |
| `SHIPIT_SECRETS_HOST_DIR` | Host-side path the Docker daemon sees for the same directory. Required when that path differs from the orchestrator's (for example, a directory inside a Docker volume); omit it when the orchestrator mounts the directory at its host path. Covers both the per-secret `file:` references and the staged entrypoint wrapper's bind mount. |
| `SHIPIT_SECRETS_ENTRYPOINT` | Path to `secrets-entrypoint.sh` inside the orchestrator image. Defaults to `/usr/local/share/shipit/secrets-entrypoint.sh`. |

What this does NOT buy you: the agent already cannot read the per-service env
file in either mode, because env-file mode writes it outside your clone as well.
Exfiltration via agent-authored code (writing
`process.env` to a workspace file, logging it to stdout, etc.) is still
possible — Docker secrets isolate the values from the *file system*, not
from the *code that runs in the service container*. See the plan in
`docs/087-reusable-preview-secrets/plan.md` under "Security" for the full
threat model.

## At-rest encryption (self-hosters)

The values ShipIt persists — per-repo secrets (SQLite) and account-wide
credentials (`shipit-credentials.json`: GitHub token, Linear token, voice
provider keys, MCP secrets and OAuth tokens) — are **encrypted at rest** with
AES-256-GCM (`docs/220`). This protects the persisted bytes if they are copied
*without* the running system (a leaked DB dump, a credentials-file backup, a
value pasted into a log). It does **not** protect against an attacker who can
read the whole credentials volume — with the default key location the key file
lives on that same volume.

By default the orchestrator needs **no configuration**: on first boot it
generates a 32-byte key, writes it to `<credentials-dir>/secret-key` (mode
0600), and uses it. **Back up that key file** — losing it makes the encrypted
secrets unrecoverable.

To control key management, set these on the orchestrator:

| Variable | Purpose |
|----------|---------|
| `SHIPIT_SECRET_KEY` | Use this 32-byte key instead of a key file (64 hex chars, or base64, optionally `hex:` / `base64:` prefixed). Lets you keep the key **off** the credentials volume (Docker secret / KMS-injected). A malformed value fails the boot loudly — it never silently falls back to plaintext. |
| `SHIPIT_SECRET_KEY_FILE` | Path to the key file. Defaults to `<credentials-dir>/secret-key`. A present-but-unreadable / wrong-size file fails the boot rather than regenerating over it (which would orphan existing ciphertext). |
| `SHIPIT_SECRET_ENCRYPTION` | Set to `0` / `false` / `off` to disable encryption and store plaintext (explicit opt-out). |

Existing plaintext installs upgrade transparently: values are read whether or
not they're encrypted and re-encrypted on the next write (and once on startup).
A wrong or missing key surfaces as a clear error — ShipIt never wipes data to
recover. Provider OAuth CLI credential files (`provider-accounts/<provider>/…`,
written by the `claude` / `codex` CLIs) are out of scope for this encryption.

## Security note: agent-container egress

Agent containers are **network-contained by default** (planning#92,
`docs/172-agent-containment`): a default-deny egress allowlist + controlled DNS
resolver + transparent SNI proxy restrict outbound traffic to known hosts (the
agent APIs in ShipIt's service catalogue, your git host, package registries,
your connected MCP servers). Provider API access uses the catalogue's exact
endpoint hosts; it does not allow other subdomains from those providers. So a
value reachable inside the container — `agent: true` secrets, MCP tokens, the
agent's own CLI OAuth — can no longer be POSTed to an arbitrary attacker host by
code the agent runs (a malicious dependency README, fetched page, or repo
content). The GitHub PAT is additionally kept *out* of the container (brokered
via `gh` and `shipit-git-credential`; see `github.md`).

Containment is **on by default and fail-closed** — a session refuses to start on
a host that can't enforce it — but an operator **can** disable it
(`SESSION_EGRESS_ENFORCE=0`, e.g. when the host can't run the required NET_ADMIN
sidecar; the installer detects this and asks). When containment is disabled or
unenforceable, code in the container can reach any internet host again, so
still scope `agent: true` to non-sensitive values. (The machine running ShipIt,
private networks and the tailnet stay out of reach in either case wherever the
host can run the egress sidecar — see Network in `environment.md`.) The
Settings → Network panel shows whether containment is actually **enforced** on
this deployment (it warns "Contained — NOT enforced" when policy says contain
but the host can't).

## When secrets change

Saving a secret in the UI:

1. Stores the value in the per-repo secret store.
2. Rewrites the per-service env file for every active session backed by
   that repo.
3. Runs `docker compose up -d` for each session — Compose detects the env
   file change and recreates the affected containers.

No manual restart is needed. Manual services that the user explicitly
started are not auto-restarted. A service that waits for `agent.install`, or
that did not start because it failed, gets the new value when it starts.

## Optional vs required

Optional secrets (no `required: true`) silently start with the env var
unset if no value is configured. The service is responsible for handling
"unset" gracefully (defaulting to a no-op, falling back to local mode,
etc.).

Required secrets (`required: true`) trigger a banner above the preview
pane: "*N* required secrets are missing — Configure". The banner clears
automatically once all required values are saved.

## Custom (undeclared) secrets

Users can also add ad-hoc env vars in the secrets panel that aren't
declared in any compose service. Those are kept in the per-repo secret
store but are NOT injected anywhere — declaring them in
`x-shipit-secrets` is what wires them up. This keeps services scoped to
exactly what they asked for. One custom secret has a use without being
injected: the one `shipit.yaml`'s `lfs.credential` names, which ShipIt's own git
presents to a declared Git LFS host (`/shipit-docs/shipit-yaml.md` § `lfs`).

**So deleting a service is also a secrets change.** A declaration is the only
thing that injects a value, and it lives on a service. Delete the last service
declaring a name — even for an unrelated reason, like dropping a redundant
preview — and that name becomes undeclared: the value stays in the store, and it
stops reaching every container, including the agent's if it was `agent: true`.
Re-declare it on a service that survives.
