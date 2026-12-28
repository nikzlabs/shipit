
import type { ToolDescriptor } from "./types.js";
import { postToWorker } from "./worker-call.js";

const TOOL_DESCRIPTION = [
  "Emit a short, ear-shaped spoken summary for the user. Call this ONLY when you",
  "genuinely need the user: a question, a decision, plan approval, blocking",
  "ambiguity, an error needing input, or a turn you failed or abandoned. Calling",
  "it means \"I need you\" — there is no FYI mode, so when there is nothing for the",
  "user to decide, do not call it at all. Usually that is at the END of a turn;",
  "call it mid-task only when you are genuinely blocked. The `summary` is a",
  "one-or-two-sentence HEADLINE written for the ear (no markdown, no code, no file",
  "paths, no PR numbers) — it grabs attention and orients the user. Don't read the",
  "full on-screen detail aloud (plan text, diff, long-form option descriptions stay",
  "on screen) — BUT when you are asking a question, the headline MUST voice the",
  "actual question and a brief gist of the options, since a hands-free user can't",
  "see the screen (\"Postgres or SQLite? Postgres is sturdier, SQLite is",
  "zero-setup\" — not \"I have a question, options are on screen\"). Before calling",
  "AskUserQuestion or ExitPlanMode, author the headline here FIRST in the same",
  "turn so the spoken note is a real script rather than a terse chip. Do not",
  "describe how the summary is delivered — that is the user's setting.",
].join(" ");

const inputSchema = {
  type: "object" as const,
  properties: {
    summary: {
      type: "string",
      minLength: 1,
      description:
        "A one-or-two-sentence spoken headline written for the ear. No markdown, code, file paths, commit hashes, or PR numbers. When asking a question, voice the actual question plus a brief gist of the options (a compressed version answerable by ear) — never just 'options are on screen'.",
    },
    context: {
      type: "object",
      description:
        "Optional display-only metadata. Include repo, prUrl, prTitle when known. prUrl is never spoken; prTitle becomes the link label on text channels.",
      properties: {
        repo: { type: "string" },
        prUrl: { type: "string" },
        prTitle: { type: "string" },
      },
    },
  },
  required: ["summary"],
};

export const voiceTool: ToolDescriptor = {
  id: "voice",
  name: "voice_note",
  description: TOOL_DESCRIPTION,
  inputSchema,
  async call(args, { workerUrl }) {
    const a = args as {
      summary?: string;
      context?: Record<string, unknown>;
    };
    const res = await postToWorker<{ delivered?: boolean }>(workerUrl, "/agent-ops/voice/note", "voice_note", {
      summary: a.summary,
      context: a.context,
    }, "voice");
    if ("content" in res) return res;
    const { body } = res;
    const delivered = body.delivered === true;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ status: delivered ? "delivered" : "not_delivered", delivered }),
        },
      ],
    };
  },
};
