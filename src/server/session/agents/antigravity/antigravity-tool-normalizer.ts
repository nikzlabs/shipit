// Transcript names control field retention and inline rendering.
// Glob is the closest available name for a directory listing.
//
// `manage_task` is deliberately ABSENT. It manages background processes
// (`{Action: "kill", TaskId: …}`), not a to-do list, so mapping it to TodoWrite
// routed it to a task panel that rejects input without `todos` — and the task
// panel's rows are hidden from the ordinary transcript, so killing or inspecting
// a background task produced no row at all. Unmapped, it renders as itself.
export const ANTIGRAVITY_TRANSCRIPT_TOOL_NAMES: Record<string, string> = {
  browser_subagent: "Agent",
  command_status: "Bash",
  define_subagent: "Agent",
  edit_file: "Edit",
  find_by_name: "Glob",
  grep_search: "Grep",
  invoke_subagent: "Agent",
  list_dir: "Glob",
  multi_replace_file_content: "Edit",
  notebook_edit: "NotebookEdit",
  read_file: "Read",
  read_url_content: "WebFetch",
  replace_file_content: "Edit",
  run_command: "Bash",
  schedule: "CronCreate",
  search_web: "WebSearch",
  sed_file: "Edit",
  send_command_input: "Bash",
  update_steps: "TodoWrite",
  view_file: "Read",
  write_file: "Write",
  write_to_file: "Write",
};

// Keep unobserved interactive input shapes off cards that require a known schema.
export const ANTIGRAVITY_UNNORMALIZED_INTERACTIVE_TOOLS = new Set([
  "ask_custom_permission",
  "ask_permission",
  "ask_question",
]);

/**
 * The CLI's parameter keys are PascalCase; transcript cards read Claude's names.
 *
 * The CONTENT keys matter as much as the paths: a Write card with a `file_path`
 * and no `content`, or an Edit card with no `old_string`/`new_string`, renders
 * as an empty box — the card looks fine and the diff is simply gone
 * (`client/components/message-tools.tsx`).
 */
const INPUT_KEY_RENAMES: Record<string, string> = {
  AbsolutePath: "file_path",
  // read_file / write_file / edit_file, from CLI 1.5.
  Path: "file_path",
  TargetFile: "file_path",
  SearchDirectory: "path",
  // grep_search spells its root SearchPath, find_by_name spells its glob Pattern
  // — both observed on 1.1.27, and each is the one field its card is about.
  SearchPath: "path",
  DirectoryPath: "path",
  Query: "pattern",
  Pattern: "pattern",
  SearchTerm: "pattern",
  CommandLine: "command",
  Command: "command",
  Url: "url",
  CodeContent: "content",
  Content: "content",
  Target: "old_string",
  Replacement: "new_string",
  TargetContent: "old_string",
  ReplacementContent: "new_string",
};

/** `call_mcp_tool` names the server and tool in its parameters (planning#437 pattern). */
export function antigravityMcpLabel(input: Record<string, unknown>): string | undefined {
  const server = input.ServerName;
  const tool = input.ToolName;
  if (typeof server !== "string" || typeof tool !== "string") return undefined;
  return `mcp__${server}__${tool}`;
}

function stepToTodo(step: unknown): { content: unknown; status: unknown } {
  const { title, status } = (step ?? {}) as { title?: unknown; status?: unknown };
  // The task panel knows no "skipped"; left pending, it would hold the list open.
  return { content: title, status: status === "done" || status === "skipped" ? "completed" : status };
}

export interface AntigravitySubagent {
  type_name?: string;
  role?: string;
  initial_prompt?: string;
}

/** One `invoke_subagent` step can start several subagents; they share its card. */
export function antigravitySubagentInput(subagents: AntigravitySubagent[]): Record<string, unknown> {
  const join = (values: (string | undefined)[], separator: string): string =>
    values.filter((v) => v !== undefined && v !== "").join(separator);
  return {
    subagent_type: join(subagents.map((s) => s.type_name), ", "),
    description: join(subagents.map((s) => s.role), ", "),
    prompt: join(subagents.map((s) => s.initial_prompt), "\n\n"),
  };
}

export function normalizeAntigravityToolCall(
  name: string,
  input: Record<string, unknown>,
): { name: string; input: Record<string, unknown> } {
  if (name === "call_mcp_tool") {
    const label = antigravityMcpLabel(input);
    const args = input.Arguments;
    const inner = typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : input;
    return label ? { name: label, input: inner } : { name, input };
  }
  if (name === "update_steps" && Array.isArray(input.steps)) {
    return { name: "TodoWrite", input: { todos: input.steps.map(stepToTodo) } };
  }
  const transcriptName = ANTIGRAVITY_TRANSCRIPT_TOOL_NAMES[name];
  if (!transcriptName) return { name, input };
  if (!Object.keys(input).some((key) => key in INPUT_KEY_RENAMES)) {
    return { name: transcriptName, input };
  }
  const renamed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    renamed[INPUT_KEY_RENAMES[key] ?? key] = value;
  }
  return { name: transcriptName, input: renamed };
}
