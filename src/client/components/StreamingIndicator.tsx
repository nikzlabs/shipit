

import { sessionRelativePath } from "../path-utils.js";
import { pluginSkillLabel } from "../../server/shared/plugin-skill-marker.js";
import { Spinner } from "./Spinner.js";
import { ICON_SIZE } from "../design-tokens.js";

export interface StreamingActivity {
  label: string;
}

export function ToolSpinner() {
  return <Spinner size={ICON_SIZE.XS} className="text-(--color-info)" />;
}

export function activityFromTool(toolName: string, input: Record<string, unknown>): StreamingActivity {
  switch (toolName) {

    case "Edit":
    case "file_edit":
      return { label: `Editing ${shortPath(input.file_path)}` };
    case "Write":
    case "file_write":
      return { label: `Writing ${shortPath(input.file_path)}` };
    case "Read":
    case "file_read":
      return { label: `Reading ${shortPath(input.file_path)}` };
    case "Bash":
    case "PowerShell":
    case "Monitor":
    case "commandExecution":
    case "shell":
      return { label: `Running command...` };
    case "Glob":
    case "glob":
      return { label: `Searching files...` };
    case "Grep":
    case "grep":
      return { label: `Searching code...` };
    case "LSP":
    case "lsp":
      return { label: "Checking code..." };
    case "WebFetch":
    case "web_fetch":
      return { label: `Fetching URL...` };
    case "WebSearch":
    case "web_search":
    case "webSearch":
      return { label: `Searching web...` };
    case "AskUserQuestion":
    case "ask_user":
      return { label: "Waiting for your answer..." };
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
    case "TaskList":
    case "TaskGet":
      return { label: "Updating tasks..." };

    case "TaskStop":
      return { label: "Stopping background task..." };
    case "TaskOutput":
      return { label: "Reading task output..." };
    case "fileChange":
    case "apply_patch":
      return { label: "Editing files..." };
    case "NotebookEdit":
    case "notebook_edit":
      return { label: "Editing notebook..." };
    case "Task": {
      const desc = typeof input.description === "string" ? input.description : "";
      return { label: desc ? `Task: ${desc}` : "Running task..." };
    }
    case "Skill": {
      const raw = typeof input.skill === "string" ? input.skill : "unknown";

      const skill = pluginSkillLabel(raw) ?? raw;
      return { label: `Running skill: ${skill}...` };
    }
    case "Agent": {
      const desc = typeof input.description === "string" ? input.description : "";
      return { label: desc ? `Agent: ${desc}` : "Running agent..." };
    }
    case "collabToolCall":
    case "spawn_agent":
      return { label: "Running agent..." };
    case "mcpToolCall":
    case "dynamicToolCall":
    case "ListMcpResourcesTool":
    case "ReadMcpResourceTool":
    case "WaitForMcpServers":
      return { label: "Using external tool..." };
    case "imageView":
    case "view_image":
      return { label: "Viewing image..." };
    case "ToolSearch":
    case "tool_search":
      return { label: "Loading tool..." };
    default: {

      if (toolName.startsWith("mcp__")) {
        const BROWSER_LABELS: Record<string, string> = {
          "mcp__playwright__browser_navigate": "Navigating to page",
          "mcp__playwright__browser_snapshot": "Reading page content",
          "mcp__playwright__browser_click": "Clicking element",
          "mcp__playwright__browser_type": "Typing text",
          "mcp__playwright__browser_take_screenshot": "Taking screenshot",
          "mcp__playwright__browser_scroll": "Scrolling page",
          "mcp__playwright__browser_hover": "Hovering element",
          "mcp__playwright__browser_select_option": "Selecting option",
        };
        const label = BROWSER_LABELS[toolName];
        if (label) {
          return { label };
        }

        const parts = toolName.split("__");
        const toolPart = parts.length >= 3 ? parts.slice(2).join(" ").replace(/_/g, " ") : toolName;
        return { label: `Using ${toolPart}...` };
      }
      return { label: `Using ${toolName}...` };
    }
  }
}

function shortPath(filePath: unknown): string {
  const relative = sessionRelativePath(filePath);
  const parts = relative.split("/").filter(Boolean);
  if (parts.length <= 2) return relative;
  return `.../${  parts.slice(-2).join("/")}`;
}
