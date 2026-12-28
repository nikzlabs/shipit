import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { stripAnsi } from "../../shared/strip-ansi.js";
import type { AgentAuthManager, AgentAuthManagerEvents } from "../agent-auth-manager.js";
import type { LoginIntegrationId } from "../../shared/catalogue/types.js";
import type { AgentAuthPhase } from "../../shared/types/ws-server-messages.js";

/** The record of one sign-in, shown in Settings; not tied to one harness. */

export type AgentAuthLogLevel = "debug" | "info" | "warn" | "error";

/** `cli_*` is whichever harness CLI the flow spawned; `shipit` is our own line. */
export type AgentAuthLogSource = "shipit" | "cli_stdout" | "cli_stderr" | "cli_control";

export interface AgentAuthProgressPayload {
  loginId: LoginIntegrationId;
  accountId?: string;
  attemptId: string;
  phase: AgentAuthPhase;
  message: string;
  elapsedMs?: number;
}

export interface AgentAuthLogPayload {
  loginId: LoginIntegrationId;
  accountId?: string;
  attemptId: string;
  timestamp: string;
  level: AgentAuthLogLevel;
  source: AgentAuthLogSource;
  message: string;
}

/** Reports one sign-in attempt to the panel. Each manager brings its own redaction. */
export class AuthAttemptReporter {
  private attemptId: string | null = null;
  private startedAt = 0;

  constructor(
    private readonly manager: Pick<AgentAuthManager, "loginId" | "getActiveAccountId">
      & EventEmitter<AgentAuthManagerEvents>,
    private readonly redact: (text: string) => string,
  ) {}

  begin(): void {
    this.attemptId = randomUUID();
    this.startedAt = Date.now();
  }

  clear(): void {
    this.attemptId = null;
    this.startedAt = 0;
  }

  progress(phase: AgentAuthPhase, message: string): void {
    this.manager.emit("progress", {
      ...this.eventBase(),
      phase,
      message: sanitizeAuthDiagnostic(message),
      ...(this.startedAt ? { elapsedMs: Date.now() - this.startedAt } : {}),
    });
  }

  /** Returns what the panel was given, so a caller can log the same text. */
  log(level: AgentAuthLogLevel, source: AgentAuthLogSource, message: string): string | null {
    const sanitized = this.redact(message);
    if (!sanitized) return null;
    this.manager.emit("log", {
      ...this.eventBase(),
      timestamp: new Date().toISOString(),
      level,
      source,
      message: sanitized,
    });
    return sanitized;
  }

  private eventBase(): Pick<AgentAuthLogPayload, "loginId" | "accountId" | "attemptId"> {
    const accountId = this.manager.getActiveAccountId();
    return {
      loginId: this.manager.loginId,
      ...(accountId ? { accountId } : {}),
      attemptId: this.attemptId ?? "unknown",
    };
  }
}

/**
 * Turns a CLI's stream chunks into whole lines, because the redaction rules match whole
 * strings: a secret split at a chunk boundary would pass them. Each source has its own
 * tail, since stdout and stderr break at independent points.
 */
export interface CliLineRelay {
  push(source: AgentAuthLogSource, chunk: string): void;
  /** Drain every source's unterminated tail, at every path that ends the run. */
  flush(): void;
}

export interface CliLineRelayOptions {
  /**
   * The terminal width of a CLI spawned on a pty, equal to the spawn's `cols`. The CLI
   * breaks its output there, newline included, so a line can hold half a secret. Omit it
   * for a CLI on a pipe. A full-width line is only probably continued by the next one;
   * docs/301-antigravity-harness/plan.md has what the guess costs.
   */
  wrapWidth?: number;
}

/** A line with no break in this many characters is withheld, not relayed. */
const MAX_BUFFERED_LINE = 64 * 1024;

/**
 * The same, for lines joined as one wrapped block: far above the longest block a sign-in
 * prints, and low because a join aggregates unrelated rows.
 */
const MAX_JOINED_LINE = 8 * 1024;

interface SourceState {
  /** Characters since the last newline. */
  tail: string;
  /** Full-width lines held for their continuation. */
  join: string;
  /** Characters dropped since a cap was hit; 0 when not withholding. */
  withheld: number;
  withholding: boolean;
}

/**
 * A cap withholds the block: a published fragment can be half a secret, and nothing
 * retracts it. Dropping goes on through the next non-empty line that does not fill the
 * width (or a flush), because the lines before it are the same block.
 */
function withheldNotice(characters: number): string {
  return `[${characters} characters of unbroken CLI output withheld: no line break to redact them against]`;
}

export function createCliLineRelay(
  onLine: (source: AgentAuthLogSource, line: string) => void,
  opts: CliLineRelayOptions = {},
): CliLineRelay {
  const sources = new Map<AgentAuthLogSource, SourceState>();
  const stateOf = (source: AgentAuthLogSource): SourceState => {
    const existing = sources.get(source);
    if (existing) return existing;
    const created: SourceState = { tail: "", join: "", withheld: 0, withholding: false };
    sources.set(source, created);
    return created;
  };

  /** True where a line did NOT fill the terminal, so nothing continues it. */
  const endsBlock = (clean: string): boolean =>
    opts.wrapWidth === undefined || clean.length < opts.wrapWidth;

  const withhold = (state: SourceState, characters: number): void => {
    // The join goes into the count, not onto the panel: whatever was already
    // accumulated belongs to the block being dropped.
    state.withheld += characters + state.join.length;
    state.join = "";
    state.withholding = true;
  };

  /**
   * Strip the assembled line, not the chunk: an escape split across chunks is unrecognisable
   * in each half, and its leftover `m` removes the `\b` a redaction pattern needs. The width
   * check also needs the stripped length.
   */
  const accept = (source: AgentAuthLogSource, line: string): void => {
    const state = stateOf(source);
    const clean = stripAnsi(line);
    if (state.withholding) {
      state.withheld += clean.length;
      // An EMPTY line does not end the block. The rest of an over-long line
      // arrives as one when the newline follows immediately, and taking that as
      // the end published the line after it — which is the continuation the
      // withholding exists to keep back.
      if (!clean || !endsBlock(clean)) return;
      const characters = state.withheld;
      state.withheld = 0;
      state.withholding = false;
      onLine(source, withheldNotice(characters));
      return;
    }
    // Having decided the previous line was cut mid-token, the indent a CLI puts
    // in front of the remainder is decoration: left in, it ends the URL match at
    // the space and publishes everything after it.
    const joined = state.join ? state.join + clean.replace(/^[ \t]+/, "") : clean;
    if (!endsBlock(clean)) {
      if (joined.length >= MAX_JOINED_LINE) {
        state.join = "";
        withhold(state, joined.length);
        return;
      }
      state.join = joined;
      return;
    }
    // Cleared before the call, so a re-entrant push cannot replay the join.
    state.join = "";
    onLine(source, joined);
  };

  return {
    push(source, chunk) {
      const state = stateOf(source);
      const lines = (state.tail + chunk).split(/\r?\n/);
      state.tail = lines.pop() ?? "";
      for (const line of lines) accept(source, line);
      if (state.tail.length > MAX_BUFFERED_LINE) {
        withhold(state, state.tail.length);
        state.tail = "";
      }
    },
    flush() {
      for (const [source, state] of sources) {
        const tail = state.tail;
        state.tail = "";
        if (tail) accept(source, tail);
        if (state.withholding) {
          const characters = state.withheld + state.join.length;
          state.withheld = 0;
          state.join = "";
          state.withholding = false;
          onLine(source, withheldNotice(characters));
          continue;
        }
        // What is still joined has no continuation coming, so it is relayed
        // rather than withheld from the panel of a run that has ended — which
        // is why cancelling a run has to flush too, and not only exiting.
        const joined = state.join;
        state.join = "";
        if (joined) onLine(source, joined);
      }
    },
  };
}

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;
/**
 * The lengths keep this linear: unbounded, a long run with no `@` rescans every suffix.
 * They are RFC 5321's, 64 for the local part and 255 for the domain, here up to its last dot.
 */
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,255}\.[A-Z]{2,}\b/gi;
const SECRET_KEYS =
  "access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|api[_-]?key|client[_-]?secret|code_verifier|code_challenge|state|session|ticket|jwt|bearer";
/**
 * The key may be quoted and the separator may be a colon, as in JSON. The value's opening
 * quote counts as separator, so a value whose closing quote has not arrived is redacted up to
 * its first whitespace, quote, comma or semicolon. {@link QUOTED_TOKEN_ASSIGNMENT_PATTERN}
 * takes complete quoted values and runs first.
 */
const TOKEN_ASSIGNMENT_PATTERN = new RegExp(
  `\\b(${SECRET_KEYS})\\b(["']?\\s*[:=]\\s*["']?)([^\\s"',;]+)`,
  "gi",
);
/**
 * A quoted value ends only at its own unescaped quote: it can hold the other quote
 * character, or an escaped one. The key's quote is optional.
 */
const QUOTED_TOKEN_ASSIGNMENT_PATTERN = new RegExp(
  `(["']?)\\b(${SECRET_KEYS})\\b\\1(\\s*[:=]\\s*)(["'])(?:\\\\.|(?!\\4)[^\\\\])*\\4`,
  "gi",
);
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const ANTHROPIC_KEY_PATTERN = /\bsk-ant-[A-Za-z0-9._-]+/g;
const LONG_SECRET_PATTERN = /\b[A-Za-z0-9_-]{32,}\b/g;
/**
 * Every harness keeps its credentials in a dot-directory of the account HOME,
 * and the set is open (`.claude`, `.codex`, `.gemini`, and whatever the next
 * harness brings), so this matches the shape rather than a list that silently
 * stops covering a newly added backend.
 */
const ROOT_SECRET_PATH_PATTERN = /\/root\/\.[A-Za-z][\w.-]*(?:\/[^\s"'<>)]*)?/g;
const CREDENTIALS_PATH_PATTERN = /\/credentials\/[^\s"'<>)]*/g;

function sanitizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = url.search ? "?[redacted]" : "";
    url.hash = url.hash ? "#[redacted]" : "";
    return url.toString();
  } catch {
    return "[url redacted]";
  }
}

/**
 * **A sign-in URL does not survive this, and must not be logged through it.** An
 * OAuth link is all query string, and that is exactly what is stripped — so a
 * manager reports that the link arrived, and the link itself reaches the user as
 * the challenge's button, which is not sanitized.
 */
export function sanitizeAuthDiagnostic(input: string): string {
  return (
    stripAnsi(input)
      // Before the URL rule, which rewrites the escaping this one reads: in
      // `{"access_token":"https://h/?x=a\"tail/secret"}` the URL match ends at
      // the backslash, and removing it turns the escaped quote into a real one,
      // after which this rule ends the value early and publishes the tail.
      .replace(
        QUOTED_TOKEN_ASSIGNMENT_PATTERN,
        (_match, keyQuote: string, key: string, separator: string, valueQuote: string) =>
          `${keyQuote}${key}${keyQuote}${separator}${valueQuote}[redacted]${valueQuote}`,
      )
      .replace(URL_PATTERN, (url) => sanitizeUrl(url))
      .replace(EMAIL_PATTERN, "[email redacted]")
      .replace(ANTHROPIC_KEY_PATTERN, "sk-ant-[redacted]")
      .replace(BEARER_PATTERN, "Bearer [redacted]")
      .replace(
        TOKEN_ASSIGNMENT_PATTERN,
        (_match, key: string, separator: string) => `${key}${separator}[redacted]`,
      )
      .replace(ROOT_SECRET_PATH_PATTERN, "/root/.[redacted]")
      .replace(CREDENTIALS_PATH_PATTERN, "/credentials/[redacted]")
      .replace(LONG_SECRET_PATTERN, (value) => {
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
          return value;
        }
        return "[redacted]";
      })
      // Line by line, and `trimEnd` rather than a pattern: `/[ \t]+\n/g` rescans
      // every suffix of a long run of spaces that never reaches a newline, which
      // cost 3.7 s on 64 KiB of them.
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim()
  );
}

/**
 * The shortest prefix of an authorization code that is taken out of a flushed
 * tail. Long enough that ordinary text does not end in one by accident, short
 * enough to catch the first line of an echo the CLI had only half printed.
 */
const MIN_PARTIAL_CODE = 8;

/** No whitespace: a URL match ends at the first space, so a spaced marker
 * substituted inside a link truncates the redaction that follows it. */
const CODE_MARKER = "[code-redacted]";

/**
 * Take the authorization codes ShipIt submitted out of text the CLI produced: a pty echoes
 * them, and a CLI can quote a rejected one back. Longest code first, or a shorter one that
 * starts it leaves its tail behind. A code up to {@link MAX_CODE_PATTERN} also matches
 * across a wrap. A trailing prefix of at least {@link MIN_PARTIAL_CODE} non-whitespace characters
 * goes too, because a flush can publish half an echo.
 */
export function withoutSubmittedCodes(text: string, codes: readonly string[]): string {
  let out = text;
  for (const code of [...codes].sort((a, b) => b.length - a.length)) {
    if (!code) continue;
    out = code.length > MAX_CODE_PATTERN
      ? out.split(code).join(CODE_MARKER)
      : out.replace(wrappedCodePattern(code), CODE_MARKER);
    out = withoutTrailingPrefix(out, code);
  }
  return out;
}

/**
 * A submitted code is caller input: Node refuses a pattern built from a very long one, with
 * an error that carries the code. A longer code is taken out as an exact string instead.
 */
const MAX_CODE_PATTERN = 512;

/**
 * `\s*` goes only between the code's non-whitespace characters. Beside the code's own
 * whitespace it can match the same spaces many ways: 16 spaces took 10 s on one line.
 */
function wrappedCodePattern(code: string): RegExp {
  const chars = compactCharacters(code);
  return new RegExp(chars.map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*"), "g");
}

function compactCharacters(text: string): string[] {
  return (text.match(/[\s\S]/gu) ?? []).filter((ch) => !/\s/.test(ch));
}

/**
 * The comparison runs over the text with its whitespace taken out, because the
 * half-printed echo can carry the CLI's wrap inside it too — `4/short.\nprivate/`
 * is the same prefix as `4/short.private/`. The cut is made back in the original
 * text, at the character the count reached.
 */
function withoutTrailingPrefix(text: string, code: string): string {
  const compactCode = compactCharacters(code).join("");
  if (compactCode.length <= MIN_PARTIAL_CODE) return text;
  let compactTail = "";
  // The LONGEST match, not the first: a code whose first characters repeat
  // matches a short tail too, and cutting there leaves the rest of the prefix.
  let longestCut = -1;
  for (let i = text.length - 1; i >= 0 && compactTail.length < compactCode.length - 1; i -= 1) {
    const ch = text[i];
    if (/\s/.test(ch)) continue;
    compactTail = ch + compactTail;
    if (compactTail.length < MIN_PARTIAL_CODE) continue;
    if (compactCode.startsWith(compactTail)) longestCut = i;
  }
  return longestCut === -1 ? text : `${text.slice(0, longestCut)}${CODE_MARKER}`;
}

/**
 * What to log when a credential file will not parse. A parse error can quote the bytes it
 * tripped over, and in a credential file those bytes can be the credential.
 */
export function credentialParseFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return sanitizeAuthDiagnostic(message.replace(/"[\s\S]*"/, "[content redacted]"));
}
