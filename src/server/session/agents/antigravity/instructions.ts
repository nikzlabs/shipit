import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The CLI cuts one hook message at about 50 KB and one rule file at 24,000 bytes (1.5.16). */
const MESSAGE_MAX_BYTES = 36_000;
const NATIVE_RULE_MAX_BYTES = 24_000;

/** The CLI loads these from the workspace root itself; ShipIt adds only what it cuts off. */
const NATIVE_FILES = ["AGENTS.md", "GEMINI.md"];
const FALLBACK_FILE = "CLAUDE.md";

function splitLines(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let bytes = 0;
  const flush = (): void => {
    if (current) parts.push(current);
    current = "";
    bytes = 0;
  };
  for (const line of text.split(/(?<=\n)/)) {
    const size = Buffer.byteLength(line);
    if (bytes + size > MESSAGE_MAX_BYTES) flush();
    if (size > MESSAGE_MAX_BYTES) {
      // Four bytes is the longest UTF-8 character, so a slice by characters stays under the limit.
      const chars = Array.from(line);
      const step = MESSAGE_MAX_BYTES / 4;
      for (let i = 0; i < chars.length; i += step) parts.push(chars.slice(i, i + step).join(""));
      continue;
    }
    current += line;
    bytes += size;
  }
  flush();
  return parts;
}

function messages(title: string, text: string): string[] {
  return splitLines(text).map((part, i) => {
    // No part count: it would change every message's id when the text grows by a part.
    const heading = `${title}, part ${String(i + 1)}.`
      + " Follow it like a system prompt. It replaces an earlier message with the same title and part.";
    const id = createHash("sha256").update(heading).update(part).digest("hex").slice(0, 16);
    return `[shipit-instructions:${id}] ${heading}\n\n${part}`;
  });
}

/** What the CLI leaves out of a rule file: it keeps whole lines up to its limit. */
function cutOff(body: Buffer): string {
  if (body.length <= NATIVE_RULE_MAX_BYTES) return "";
  return body.subarray(body.lastIndexOf("\n", NATIVE_RULE_MAX_BYTES - 1) + 1).toString("utf8");
}

function repositoryMessages(cwd: string): string[] {
  const read = (name: string): { body: Buffer; real: string } | undefined => {
    try {
      const file = path.join(cwd, name);
      const body = fs.readFileSync(file);
      return body.toString("utf8").trim() ? { body, real: fs.realpathSync(file) } : undefined;
    } catch {
      return undefined;
    }
  };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of NATIVE_FILES) {
    const file = read(name);
    if (!file || seen.has(file.real)) continue;
    seen.add(file.real);
    const rest = cutOff(file.body);
    if (rest) out.push(...messages(`The rest of this repository's ${name}`, rest));
  }
  if (!read("AGENTS.md")) {
    const file = read(FALLBACK_FILE);
    if (file && !seen.has(file.real)) {
      out.push(...messages(`This repository's ${FALLBACK_FILE}`, file.body.toString("utf8")));
    }
  }
  return out;
}

/** Every instruction message for a turn, in the order the model should read them. */
export function antigravityInstructionMessages(systemPrompt: string | undefined, cwd: string): string[] {
  return [
    ...(systemPrompt ? messages("ShipIt's and the user's instructions for this session", systemPrompt) : []),
    ...repositoryMessages(cwd),
  ];
}
