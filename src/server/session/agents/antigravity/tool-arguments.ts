import fs from "node:fs";
import { antigravityTranscriptFile } from "../../../shared/antigravity-home.js";

interface TranscriptCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface TranscriptLine {
  step_index?: number;
  type?: string;
  tool_calls?: TranscriptCall[];
}

/**
 * The arguments of one tool step, from the conversation's `transcript_full.jsonl`. The
 * model's answer is written there before its tool steps start (measured on 1.5.16), so the
 * step's call is in the last answer before it. `used` keeps two equal calls apart.
 */
export function antigravityToolArguments(opts: {
  home: string;
  conversationId: string;
  stepIndex: number;
  name: string;
  path: unknown;
  used: Set<string>;
}): Record<string, unknown> | undefined {
  let lines: string[];
  try {
    lines = fs.readFileSync(antigravityTranscriptFile(opts.home, opts.conversationId), "utf8").split("\n");
  } catch {
    return undefined;
  }
  for (const line of lines.reverse()) {
    if (!line.includes('"type":"PLANNER_RESPONSE"')) continue;
    let answer: TranscriptLine;
    try {
      answer = JSON.parse(line) as TranscriptLine;
    } catch {
      continue;
    }
    const answerStep = answer.step_index ?? Infinity;
    if (answerStep >= opts.stepIndex) continue;
    const calls = answer.tool_calls ?? [];
    const i = calls.findIndex((call, n) =>
      call.name === opts.name && call.args?.Path === opts.path && !opts.used.has(`${String(answerStep)}:${String(n)}`));
    if (i < 0) return undefined;
    opts.used.add(`${String(answerStep)}:${String(i)}`);
    return calls[i].args;
  }
  return undefined;
}
