export const DEFAULT_AGENT_COMMENT_PREFIX = "Agent: ";

/** Agents may type the prefix themselves, so a body that already starts with it is left alone. */
export function withAgentCommentPrefix(prefix: string, body: string): string {
  return body.startsWith(prefix) ? body : prefix + body;
}

/** Whether a comment carries the mark. An empty prefix marks nothing. */
export function hasAgentCommentPrefix(prefix: string, body: string): boolean {
  return prefix.trim() !== "" && body.trimStart().startsWith(prefix.trimStart());
}
