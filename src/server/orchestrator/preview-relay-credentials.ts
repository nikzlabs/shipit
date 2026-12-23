import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const KEY_FILENAME = ".preview-relay-key";
const KEY_BYTES = 32;

/**
 * Each session's relay password (docs/352-preview-webrtc). Derived from a stored key, so a page
 * that is open while ShipIt restarts can connect again without a reload.
 */
export class PreviewRelayCredentials {
  private key: Buffer | undefined;

  constructor(private readonly credentialsDir: string) {}

  password(sessionId: string): string {
    this.key ??= loadOrCreateKey(path.join(this.credentialsDir, KEY_FILENAME));
    return crypto.createHmac("sha256", this.key).update(sessionId).digest("base64url");
  }
}

/** A random key kept in `file`, made at the first call. */
export function loadOrCreateKey(file: string): Buffer {
  const existing = readKey(file);
  if (existing) return existing;
  const key = crypto.randomBytes(KEY_BYTES);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Replaces a damaged file whole; the old passwords are then no longer valid.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${key.toString("base64")}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return key;
}

function readKey(file: string): Buffer | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const key = Buffer.from(raw.trim(), "base64");
  return key.length === KEY_BYTES ? key : undefined;
}
