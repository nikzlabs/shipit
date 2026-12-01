// Antigravity PreInvocation hook: injects each instruction message that the model's context lacks.
// Usage: node instructions-hook.mjs <directory of message files>
import fs from "node:fs";
import path from "node:path";

function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return {};
  }
}

/** The transcript since the last compaction, which drops every earlier message. */
function liveTranscript(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.slice(Math.max(0, text.lastIndexOf('"type":"CHECKPOINT"')));
  } catch {
    return undefined;
  }
}

const dir = process.argv[2];
const input = readInput();
const transcript = liveTranscript(input.transcriptPath);

const injectSteps = [];
for (const file of fs.readdirSync(dir).sort()) {
  const message = fs.readFileSync(path.join(dir, file), "utf8");
  const token = message.slice(0, message.indexOf("]") + 1);
  // With no transcript to read, once per turn: repeating it per model call would fill the context.
  const present = transcript === undefined ? input.invocationNum > 0 : transcript.includes(token);
  if (!present) injectSteps.push({ systemMessage: { systemMessage: message } });
}
process.stdout.write(JSON.stringify(injectSteps.length > 0 ? { injectSteps } : {}));
