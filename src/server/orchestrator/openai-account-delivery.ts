import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ensureOpenCodeAccountHome,
  openCodeAccessToken,
  openCodeAccountHome,
  writeOpenCodeAccount,
  removeOpenCodeAccount,
  OPENCODE_ACCOUNT_MARKER,
  OPENCODE_STATE_READY,
} from "../shared/opencode-account.js";
import type { OpenCodeHarnessId } from "../shared/opencode-harness.js";
import { clearNonDirectories, clearNonFile, readTreeText } from "../shared/session-tree.js";

const MARKER = OPENCODE_ACCOUNT_MARKER;
interface Binding {
  id: string;
  accountId: string;
  identity: string;
  dataHome: string;
}
interface SourceWatch {
  directory: string;
  watcher: fs.FSWatcher;
  bindings: Map<string, Binding>;
}
const sources = new Map<string, SourceWatch>();

function readBinding(dataHome: string): Binding | null {
  const raw = readTreeText(dataHome, MARKER);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as Binding | null;
  } catch {
    return null;
  }
}

function currentBinding(binding: Binding): boolean {
  return readBinding(binding.dataHome)?.id === binding.id;
}

/** A session can write its home, so a link in the way is removed before anything goes through it. */
function dataHomeWithin(home: string, harness: OpenCodeHarnessId): string {
  const dataHome = openCodeAccountHome(home, harness);
  clearNonDirectories(home, path.relative(home, path.join(dataHome, "opencode")));
  return dataHome;
}

/** `ensureOpenCodeAccountHome` opens these by path, to carry an older database over. */
function clearOpenCodeStateLinks(home: string, dataHome: string): void {
  for (const name of ["opencode.db", "opencode.db-wal", "opencode.db-shm"]) {
    clearNonFile(home, path.join(".local", "share", "opencode", name));
  }
  clearNonFile(home, path.relative(home, path.join(dataHome, OPENCODE_STATE_READY)));
}

function updateBinding(sourceRoot: string, binding: Binding): void {
  if (!currentBinding(binding)) return;
  const file = path.join(sourceRoot, ".codex", "auth.json");
  try {
    const auth: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    // Check identity even after expiry; a partial renewal must not remove loaded credentials.
    const token = openCodeAccessToken(auth, 0);
    if (token.accountId !== binding.identity) {
      removeOpenCodeAccount(binding.dataHome);
      return;
    }
    if (token.expires > Date.now() && currentBinding(binding))
      {writeOpenCodeAccount(binding.dataHome, token);}
  } catch {
    if (!fs.existsSync(file) && currentBinding(binding))
      {removeOpenCodeAccount(binding.dataHome);}
  }
}

export function provisionOpenCodeAccount(
  sourceRoot: string,
  home: string,
  accountId: string,
  xdgHome?: string,
  harness: OpenCodeHarnessId = "opencode",
): string {
  const token = openCodeAccessToken(
    JSON.parse(
      fs.readFileSync(path.join(sourceRoot, ".codex", "auth.json"), "utf8"),
    ),
  );
  if (xdgHome === undefined) {
    const within = dataHomeWithin(home, harness);
    // OpenCode 2 never reads version 1's state.
    if (harness === "opencode") clearOpenCodeStateLinks(home, within);
  }
  const dataHome = xdgHome ?? ensureOpenCodeAccountHome(home, harness);
  fs.mkdirSync(dataHome, { recursive: true });
  const binding: Binding = {
    id: randomUUID(),
    accountId,
    identity: token.accountId,
    dataHome,
  };
  const marker = path.join(dataHome, MARKER);
  const temporary = `${marker}.${binding.id}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(binding), { mode: 0o600 });
    const owner = fs.statSync(dataHome);
    fs.chownSync(temporary, owner.uid, owner.gid);
    fs.renameSync(temporary, marker);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  writeOpenCodeAccount(dataHome, token);
  watchBinding(sourceRoot, binding);
  // Close the read-before-watch race against a concurrent source renewal.
  updateBinding(sourceRoot, binding);
  return dataHome;
}

function watchBinding(sourceRoot: string, binding: Binding): void {
  const previous = sources.get(sourceRoot);
  // A directory deleted and made again sends no more events to a watch of the old one.
  const { ino, birthtimeNs } = fs.statSync(path.join(sourceRoot, ".codex"), { bigint: true });
  const directory = `${ino}:${birthtimeNs}`;
  if (previous?.directory === directory) {
    previous.bindings.set(binding.dataHome, binding);
    return;
  }
  previous?.watcher.close();
  const bindings = previous?.bindings ?? new Map<string, Binding>();
  const update = (): void => {
    for (const [dest, entry] of bindings) {
      if (!currentBinding(entry)) bindings.delete(dest);
      else {
        try {
          updateBinding(sourceRoot, entry);
        } catch {
          console.warn(
            "[openai-account-delivery] could not update a consumer",
          );
        }
      }
    }
    if (bindings.size === 0) {
      watcher.close();
      sources.delete(sourceRoot);
    }
  };
  const watcher = fs.watch(path.join(sourceRoot, ".codex"), { persistent: false }, update);
  watcher.on("error", () => {
    for (const entry of bindings.values()) {
      try { if (currentBinding(entry)) removeOpenCodeAccount(entry.dataHome); }
      catch { console.warn("[openai-account-delivery] could not remove a consumer after watch failure"); }
    }
    watcher.close();
    sources.delete(sourceRoot);
  });
  sources.set(sourceRoot, { directory, watcher, bindings });
  bindings.set(binding.dataHome, binding);
  // The other consumers lost their token with the old directory.
  if (previous) update();
}

export function restoreOpenCodeAccount(
  home: string,
  sourceForAccount: (accountId: string) => string,
): void {
  restoreOpenCodeAccountFor(home, sourceForAccount, "opencode");
  restoreOpenCodeAccountFor(home, sourceForAccount, "opencode2");
}

function restoreOpenCodeAccountFor(
  home: string,
  sourceForAccount: (accountId: string) => string,
  harness: OpenCodeHarnessId,
): void {
  const dataHome = dataHomeWithin(home, harness);
  const binding = readBinding(dataHome);
  if (!binding) return;
  if (
    binding.dataHome !== dataHome ||
    typeof binding.accountId !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(binding.accountId)
  ) {
    revokeOpenCodeAccount(home, undefined, harness);
    return;
  }
  const sourceRoot = sourceForAccount(binding.accountId);
  try {
    watchBinding(sourceRoot, binding);
    updateBinding(sourceRoot, binding);
  } catch {
    revokeOpenCodeAccount(home, undefined, harness);
  }
}

/** Invalidate provenance first so a delayed source event cannot restore auth. */
export function revokeOpenCodeAccount(home: string, xdgHome?: string, harness: OpenCodeHarnessId = "opencode"): void {
  const dataHome = xdgHome ?? dataHomeWithin(home, harness);
  fs.rmSync(path.join(dataHome, MARKER), { force: true });
  removeOpenCodeAccount(dataHome);
  for (const [root, source] of sources) {
    source.bindings.delete(dataHome);
    if (!source.bindings.size) {
      source.watcher.close();
      sources.delete(root);
    }
  }
}

export function revokeOpenCodeSource(sourceRoot: string): void {
  const source = sources.get(sourceRoot);
  if (!source) return;
  for (const entry of [...source.bindings.values()]) {
    if (currentBinding(entry)) revokeOpenCodeAccount("", entry.dataHome);
  }
  source.watcher.close();
  sources.delete(sourceRoot);
}
