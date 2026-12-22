/** docs/346-agent-comment-prefix req 3. */
export const DEFAULT_AGENT_COMMENT_PREFIX = "Agent: ";

/** Agents may type the prefix themselves, so a body that already starts with it is left alone. */
export function withAgentCommentPrefix(prefix: string, body: string): string {
  return body.startsWith(prefix) ? body : prefix + body;
}
