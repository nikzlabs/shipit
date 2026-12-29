// Antigravity PreInvocation hook: injects each instruction message that the model's context lacks.
// Run by plain `node`, so only erasable type syntax and node: imports.
// Usage: node instructions-hook.ts <directory of message files>
import fs from "node:fs";
import path from "node:path";

interface HookInput {
  transcriptPath?: string;
  invocationNum?: number;
}

function readInput(): HookInput {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8")) as HookInput;
  } catch {
    return {};
  }
}

/** The transcript since the last compaction, which drops every earlier message. */
function liveTranscript(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.slice(Math.max(0, text.lastIndexOf('"type":"CHECKPOINT"')));
  } catch {
    return undefined;
  }
}

/** False also when a later message with the same title and part replaced it: a text can change back. */
function isCurrent(transcript: string, message: string, token: string): boolean {
  const title = /^ .*?, part \d+\./.exec(message.slice(token.length))?.[0];
  const latest = title === undefined ? -1 : transcript.lastIndexOf(`]${title}`);
  if (latest === -1) return transcript.includes(token);
  return transcript.slice(0, latest + 1).endsWith(token);
}

const dir = process.argv[2];
const input = readInput();
const transcript = liveTranscript(input.transcriptPath);

const injectSteps: { systemMessage: { systemMessage: string } }[] = [];
for (const file of fs.readdirSync(dir).sort()) {
  const message = fs.readFileSync(path.join(dir, file), "utf8");
  const token = message.slice(0, message.indexOf("]") + 1);
  // With no transcript to read, once per turn: repeating it per model call would fill the context.
  const present = transcript === undefined ? (input.invocationNum ?? 0) > 0 : isCurrent(transcript, message, token);
  if (!present) injectSteps.push({ systemMessage: { systemMessage: message } });
}
process.stdout.write(JSON.stringify(injectSteps.length > 0 ? { injectSteps } : {}));
