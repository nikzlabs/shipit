import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The Antigravity CLI has no variable that relocates its config home, so every
 * spawn sets HOME. Two directories live under it and they have different
 * lifetimes:
 *
 * - `~/.gemini/antigravity-cli/` is DURABLE — the OAuth token, conversations,
 *   the `brain/` transcripts, the MCP schema cache and `settings.json`. It is
 *   the credential root ShipIt links into the container.
 * - `~/.gemini/config/` is PER SPAWN — the MCP servers and the ShipIt plugin
 *   that carries this turn's system prompt and skills. Every spawn in local
 *   mode would otherwise share one `mcp_config.json` with the session's own
 *   turns.
 *
 * So a spawn runs on a throwaway HOME whose `antigravity-cli` is a symlink back
 * to the durable one, and whose `config/` is written fresh.
 */

/**
 * Every spawn's environment, whatever runs it.
 *
 * The updater is the reason this exists. A read-only install directory makes it
 * skip itself, which covers the unprivileged session worker — but the
 * orchestrator-side spawns (sign-in, session naming) run as ROOT, and root
 * ignores mode bits, so the pinned version had no runtime guarantee there. This
 * variable does, and it is not documented: it was found in the pinned binary's
 * compiled strings and then measured, on a WRITABLE install so that mode bits
 * could not be doing the work.
 *
 * The VALUE is load-bearing and the trap is silent: `=true` keeps the binary at
 * its pinned version, while `=1` lets the updater replace it mid-run with no
 * error anywhere. Both were measured.
 */
export const ANTIGRAVITY_SPAWN_ENV: Readonly<Record<string, string>> = {
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
};

export const ANTIGRAVITY_CREDENTIAL_DIR = ".gemini";
const CLI_SUBDIR = "antigravity-cli";
const TOKEN_FILENAME = "antigravity-oauth-token";

export function antigravityCliDir(home: string): string {
  return path.join(home, ANTIGRAVITY_CREDENTIAL_DIR, CLI_SUBDIR);
}

/** Root-relative, the shape AGENT_TOKEN_FILES declares. */
export const ANTIGRAVITY_TOKEN_REL = path.join(ANTIGRAVITY_CREDENTIAL_DIR, CLI_SUBDIR, TOKEN_FILENAME);

export function antigravityTokenPath(home: string): string {
  return path.join(antigravityCliDir(home), TOKEN_FILENAME);
}

export function hasAntigravityAccountToken(home: string): boolean {
  try {
    return fs.statSync(antigravityTokenPath(home)).size > 0;
  } catch {
    return false;
  }
}

/** Where the CLI logs one conversation, each tool call with its full arguments. */
export function antigravityTranscriptFile(home: string, conversationId: string): string {
  return path.join(
    antigravityCliDir(home), "brain", conversationId, ".system_generated", "logs", "transcript_full.jsonl",
  );
}

/**
 * The CLI reads GEMINI_API_KEY only when `settings.json` selects the gemini
 * provider (probed). The file lives inside the durable directory, so the adapter
 * derives its value from what that directory holds rather than from routing it
 * cannot see on every spawn path: an account token present means the account
 * wins and the key is scrubbed anyway.
 *
 * ⚠️ **Shared state in local mode.** A session container gives each brokered
 * run a credential home of its own. Local mode provisions none, so a key-mode
 * and an account-mode spawn there see each other's `settings.json` and
 * credentials (planning#572). The atomic write below stops a torn read; it is
 * NOT a fix for that interleaving. No `modelProvider` environment override
 * exists (checked against the pinned binary's compiled strings).
 */
export function syncAntigravityModelProvider(home: string, useKey: boolean): void {
  const cliDir = antigravityCliDir(home);
  const file = path.join(cliDir, "settings.json");
  let settings: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      settings = parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or unreadable: start from an empty object.
  }
  const current = settings.modelProvider;
  if (useKey) {
    if (current === "gemini") return;
    settings.modelProvider = "gemini";
  } else {
    if (current === undefined) return;
    delete settings.modelProvider;
  }
  try {
    fs.mkdirSync(cliDir, { recursive: true });
    // Rename over, never write in place: a concurrent spawn must never read a
    // half-written file. This makes each write atomic; it does NOT make two
    // spawns' writes safe — see the note above.
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (err) {
    console.warn(`[antigravity] could not write ${file}: ${String(err)}`);
  }
}

/**
 * The CLI's model ids drop the catalogue's `-preview` suffix and take the
 * reasoning level as `--effort`, never as part of the id — probed on 1.2.2:
 * `--model gemini-3.1-pro-preview` is "not recognized", `--model gemini-3.1-pro
 * --effort high` reaches `gemini-3.1-pro-preview` on the wire, which is the
 * catalogue id again — so the translation is a round trip, not a lossy rename.
 */
export function antigravityCliModelId(catalogueId: string): string {
  return catalogueId.endsWith("-preview") ? catalogueId.slice(0, -"-preview".length) : catalogueId;
}

export interface AntigravityPluginContent {
  /** Injected before a model call by `hook`, because a rule file is cut at 24,000 bytes. */
  instructions?: { messages: string[]; hook: string };
  /** Absolute directories symlinked under `skills/`; the CLI follows the links. */
  skillDirs?: string[];
  /** `mcpServers` shape; plugin servers are namespaced `<plugin>_<server>`. */
  mcpServers?: Record<string, unknown>;
}

export interface AntigravitySpawnHome {
  home: string;
  /** False when the durable directory could not be linked; resume is then lost. */
  durableLinked: boolean;
  cleanup: () => void;
}

export const ANTIGRAVITY_PLUGIN_NAME = "shipit";

const INSTRUCTIONS_DIR = "shipit-instructions";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * A plugin under `config/plugins/<name>/` loads with NO `import_manifest.json`
 * and no `plugin install` step — probed on 1.2.2 against a redirected endpoint,
 * in a brand-new home: the rule text, a symlinked skill directory and the
 * plugin's own MCP servers all reached the wire. A MALFORMED manifest suppresses
 * loading, so ShipIt writes none.
 */
function writePlugin(home: string, configDir: string, content: AntigravityPluginContent): void {
  const pluginDir = path.join(configDir, "plugins", ANTIGRAVITY_PLUGIN_NAME);
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, "plugin.json"),
    `${JSON.stringify({ name: ANTIGRAVITY_PLUGIN_NAME, version: "1.0.0", description: "ShipIt session integration" }, null, 2)}\n`,
  );
  const messages = content.instructions?.messages ?? [];
  if (content.instructions && messages.length > 0) {
    const dir = path.join(home, INSTRUCTIONS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    messages.forEach((message, i) => {
      fs.writeFileSync(path.join(dir, `${String(i + 1).padStart(2, "0")}.md`), message);
    });
    const command = [process.execPath, content.instructions.hook, dir].map(shellQuote).join(" ");
    fs.writeFileSync(
      path.join(pluginDir, "hooks.json"),
      `${JSON.stringify({ shipit: { PreInvocation: [{ type: "command", command }] } }, null, 2)}\n`,
    );
    // The model call right after a compaction runs before the hook can inject again.
    const rulesDir = path.join(pluginDir, "rules");
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(
      path.join(rulesDir, "AGENTS.md"),
      "Your instructions for this session are the messages that start with `[shipit-instructions:`."
      + ` If your context has none, read every file in ${dir} before you do anything else.\n`,
    );
  }
  if (content.mcpServers && Object.keys(content.mcpServers).length > 0) {
    fs.writeFileSync(
      path.join(pluginDir, "mcp_config.json"),
      `${JSON.stringify({ mcpServers: content.mcpServers }, null, 2)}\n`,
    );
  }
  const skillDirs = content.skillDirs ?? [];
  if (skillDirs.length === 0) return;
  const skillsRoot = path.join(pluginDir, "skills");
  fs.mkdirSync(skillsRoot, { recursive: true });
  for (const source of skillDirs) {
    try {
      fs.symlinkSync(source, path.join(skillsRoot, path.basename(source)));
    } catch (err) {
      console.warn(`[antigravity] could not disclose skill ${source}: ${String(err)}`);
    }
  }
}

export function makeAntigravitySpawnHome(opts: {
  /** The durable home holding `.gemini/`; conversations and the token live here. */
  credentialHome: string;
  plugin?: AntigravityPluginContent;
  label?: string;
}): AntigravitySpawnHome | null {
  let home: string;
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), `${opts.label ?? "antigravity"}-home-`));
  } catch (err) {
    console.error(`[antigravity] could not create a per-spawn home under ${os.tmpdir()}: ${String(err)}`);
    return null;
  }
  const geminiDir = path.join(home, ANTIGRAVITY_CREDENTIAL_DIR);
  const configDir = path.join(geminiDir, "config");
  let durableLinked = false;
  try {
    fs.mkdirSync(configDir, { recursive: true });
    const durable = antigravityCliDir(opts.credentialHome);
    fs.mkdirSync(durable, { recursive: true });
    // A directory link: a token refresh renames INSIDE it, so the link survives.
    fs.symlinkSync(durable, path.join(geminiDir, CLI_SUBDIR));
    durableLinked = true;
  } catch (err) {
    console.warn(
      `[antigravity] the durable config root under ${opts.credentialHome} is unusable (${String(err)})`
      + " — this spawn runs self-contained, so conversation resume and any saved account are unavailable.",
    );
    try {
      fs.mkdirSync(path.join(geminiDir, CLI_SUBDIR), { recursive: true });
    } catch {
      // The CLI creates its own under a writable HOME.
    }
  }
  if (opts.plugin) {
    try {
      writePlugin(home, configDir, opts.plugin);
    } catch (err) {
      console.warn(`[antigravity] could not write this spawn's plugin: ${String(err)}`);
    }
  }
  return {
    home,
    durableLinked,
    cleanup: () => {
      try {
        fs.rmSync(home, { recursive: true, force: true });
      } catch {
        // Best effort; /tmp is wiped with the container.
      }
    },
  };
}
