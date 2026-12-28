import type { ToolDescriptor } from "./types.js";
import { postToWorker } from "./worker-call.js";

const TOOL_DESCRIPTION = [
  "Remove an artifact from ShipIt's Present tab — the counterpart of `present`.",
  "Pass the same file path you presented; the path is the identity, so",
  "`design/plan.md`, `./design/plan.md` and `/workspace/design/plan.md` name the",
  "same entry. Use it when an artifact is outdated, superseded, or was presented",
  "by mistake, so the tab shows only what the user should look at. The file on",
  "disk is not touched, and an inline card already in the conversation stays",
  "there but shows that the artifact is no longer available. Removing a path",
  "that is not in the tab does nothing. Each call removes one file; call it",
  "once per file. Presenting the path again brings it back.",
  "Full guide: /shipit-docs/present.md.",
].join(" ");

const inputSchema = {
  type: "object" as const,
  properties: {
    file: {
      type: "string",
      minLength: 1,
      description:
        "Path of the presented file to remove, as given to `present`. Relative paths resolve against the workspace.",
    },
  },
  required: ["file"],
};

export const unpresentTool: ToolDescriptor = {
  id: "unpresent",
  name: "unpresent",
  description: TOOL_DESCRIPTION,
  inputSchema,
  async call(args, { workerUrl }) {
    const file = (args as { file?: unknown }).file;
    const res = await postToWorker<{ status?: string }>(workerUrl, "/agent-ops/present/remove", "unpresent", { file }, "present");
    if ("content" in res) return res;
    const { body } = res;
    return { content: [{ type: "text", text: JSON.stringify({ status: body.status ?? "removed" }) }] };
  },
};
