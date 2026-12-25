import { describe, expect, it } from "vitest";
import {
  createCliLineRelay,
  credentialParseFailure,
  sanitizeAuthDiagnostic,
  withoutSubmittedCodes,
} from "./auth-diagnostics.js";

describe("sanitizeAuthDiagnostic", () => {
  it("redacts auth URL details, token-like values, emails, API keys, and credential paths", () => {
    const sanitized = sanitizeAuthDiagnostic(
      "Open https://claude.ai/oauth/authorize?code=true&state=secret-state&code_challenge=secret-challenge " +
      "for person@example.com with Authorization: Bearer abcdefghijklmnop and sk-ant-secret " +
      "from /root/.claude/.credentials.json plus /credentials/.claude/auth.json",
    );

    expect(sanitized).toContain("https://claude.ai/oauth/authorize?[redacted]");
    expect(sanitized).toContain("[email redacted]");
    expect(sanitized).toContain("Bearer [redacted]");
    expect(sanitized).toContain("sk-ant-[redacted]");
    expect(sanitized).toContain("/root/.[redacted]");
    expect(sanitized).toContain("/credentials/[redacted]");
    expect(sanitized).not.toContain("secret-state");
    expect(sanitized).not.toContain("person@example.com");
    expect(sanitized).not.toContain("abcdefghijklmnop");
  });

  it("redacts a credential path under any harness's home directory", () => {
    const sanitized = sanitizeAuthDiagnostic(
      "wrote /root/.gemini/antigravity-cli/antigravity-oauth-token",
    );

    expect(sanitized).toBe("wrote /root/.[redacted]");
  });

  it("redacts a token assignment written as quoted JSON", () => {
    expect(sanitizeAuthDiagnostic('saved {"access_token":"short.secret/value"}')).toBe(
      'saved {"access_token":"[redacted]"}',
    );
  });

  it("redacts a quoted key whose value is not quoted", () => {
    expect(sanitizeAuthDiagnostic('body {"refresh_token": v1.short/secret, "expiry": 1}')).toBe(
      'body {"refresh_token": [redacted], "expiry": 1}',
    );
  });

  // A quoted value ends only at its own unescaped quote.
  it.each([
    { name: "the other quote character inside the value", line: `{"client_secret":"short'private/secret"}` },
    { name: "an escaped quote inside the value", line: `{"client_secret":"short\\"private/secret"}` },
    { name: "an unquoted key with a quoted value", line: `access_token="short.secret/value"` },
  ])("redacts a quoted value with $name", ({ line }) => {
    const sanitized = sanitizeAuthDiagnostic(line);

    expect(sanitized).toContain("[redacted]");
    expect(sanitized).not.toContain("private/secret");
    expect(sanitized).not.toContain("secret/value");
  });

  // As long as the relay's buffered-line cap, with no `@` to end the local part.
  it("does not scan quadratically over a long near-address", () => {
    const started = Date.now();
    sanitizeAuthDiagnostic("a.".repeat(32 * 1024));

    expect(Date.now() - started).toBeLessThan(1000);
  });

  // The URL rule would consume the backslash and end the value early, so it must run second.
  it("redacts a quoted value holding a URL and an escaped quote", () => {
    const sanitized = sanitizeAuthDiagnostic(
      String.raw`{"access_token":"https://host.test/?x=abc\"tail/secret"}`,
    );

    expect(sanitized).not.toContain("tail/secret");
  });

  /**
   * A flush publishes what the CLI had written so far, and mid-write the
   * closing quote has not arrived — which the quoted-value rule requires. The
   * value's OPENING quote is what makes this an assignment.
   */
  it("redacts a quoted value whose closing quote has not arrived", () => {
    expect(sanitizeAuthDiagnostic('{"access_token":"short.secret/')).not.toContain("short.secret");
  });

  it("redacts an id_token", () => {
    expect(sanitizeAuthDiagnostic('{"id_token":"short.secret/value"}')).not.toContain("secret");
  });

  // A long run of spaces that never reaches a newline.
  it("does not scan quadratically over a long run of spaces", () => {
    const started = Date.now();
    sanitizeAuthDiagnostic(`x${" ".repeat(64 * 1024)}X`);

    expect(Date.now() - started).toBeLessThan(1000);
  });

  // The separator is re-emitted, so the line still reads like what the CLI said.
  it("keeps the separator a token assignment was written with", () => {
    expect(sanitizeAuthDiagnostic("api_key: v1.short/secret")).toBe("api_key: [redacted]");
    expect(sanitizeAuthDiagnostic("api_key=v1.short/secret")).toBe("api_key=[redacted]");
  });
});

describe("withoutSubmittedCodes", () => {
  // Replacing the shorter one first leaves the longer code's tail behind with
  // nothing left to match it — and a corrected paste submits both.
  it("takes out the longest code first", () => {
    expect(
      withoutSubmittedCodes("rejected 4/short.private/long", ["4/short", "4/short.private/long"]),
    ).toBe("rejected [code-redacted]");
  });

  // A wrap can fall inside the code, and the refusal text is read unwrapped.
  it("takes out a code the CLI broke across a line", () => {
    expect(withoutSubmittedCodes("code 4/0AY\n-code here", ["4/0AY-code"])).toBe(
      "code [code-redacted] here",
    );
  });

  // A flush can publish the first half of an echoed code, which no whole-code match finds.
  it("takes out a trailing prefix of a code", () => {
    expect(withoutSubmittedCodes("echo 4/short.private/", ["4/short.private/code"])).toBe(
      "echo [code-redacted]",
    );
    expect(withoutSubmittedCodes("ends in 4/short", ["4/short.private/code"])).toBe(
      "ends in 4/short",
    );
  });

  // The half-printed echo can carry the CLI's wrap inside it too.
  it("takes out a trailing prefix the CLI broke across a line", () => {
    expect(withoutSubmittedCodes("echo 4/short.\nprivate/", ["4/short.private/code"])).toBe(
      "echo [code-redacted]",
    );
  });

  // Node refuses a pattern this long, with an error that carries the code.
  it("does not build a pattern from a code too long to be one", () => {
    const absurd = `${"a".repeat(8192)}b`;

    expect(withoutSubmittedCodes(`echo ${absurd} done`, [absurd])).toBe("echo [code-redacted] done");
  });

  // The code's own spaces must not become `\s*` runs that match the same spaces many ways.
  it("does not backtrack over a code that holds whitespace", () => {
    const started = Date.now();
    withoutSubmittedCodes(`a${" ".repeat(32)}c`, [`a${" ".repeat(16)}b`]);

    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("createCliLineRelay", () => {
  function collect() {
    const lines: { source: string; line: string }[] = [];
    const relay = createCliLineRelay((source, line) => lines.push({ source, line }));
    return { relay, lines };
  }

  it("holds a partial line back until its newline arrives", () => {
    const { relay, lines } = collect();
    relay.push("cli_stdout", "NSJF");
    expect(lines).toEqual([]);

    relay.push("cli_stdout", "-75ZB\nnext");
    expect(lines).toEqual([{ source: "cli_stdout", line: "NSJF-75ZB" }]);
  });

  /**
   * stdout and stderr break at independent points, so one shared tail would
   * splice a half-line from one stream onto a half-line from the other.
   */
  it("keeps each source's unterminated tail apart", () => {
    const { relay, lines } = collect();
    relay.push("cli_stdout", "out-");
    relay.push("cli_stderr", "err-");
    relay.push("cli_stdout", "one\n");
    relay.push("cli_stderr", "two\n");

    expect(lines).toEqual([
      { source: "cli_stdout", line: "out-one" },
      { source: "cli_stderr", line: "err-two" },
    ]);
  });

  it("drains every source's tail on flush, and drains it only once", () => {
    const { relay, lines } = collect();
    relay.push("cli_stdout", "no newline here");
    relay.push("cli_stderr", "nor here");
    relay.flush();
    relay.flush();

    expect(lines).toEqual([
      { source: "cli_stdout", line: "no newline here" },
      { source: "cli_stderr", line: "nor here" },
    ]);
  });

  it("strips ANSI so a colour code cannot split a secret in two", () => {
    const { relay, lines } = collect();
    relay.push("cli_stderr", "\x1b[90mNSJF-75ZB\x1b[0m\r\n");

    expect(lines).toEqual([{ source: "cli_stderr", line: "NSJF-75ZB" }]);
  });

  // Each half of a split escape is unrecognisable alone, and a leftover `m` would remove the
  // `\b` a redaction pattern needs.
  it("strips an escape sequence that was itself split across two chunks", () => {
    const { relay, lines } = collect();
    relay.push("cli_stderr", "  \x1b[9");
    relay.push("cli_stderr", "0mNSJF-75ZB\x1b[0m\n");

    expect(lines).toEqual([{ source: "cli_stderr", line: "  NSJF-75ZB" }]);
  });

  // The buffered fragment can be half a secret, and nothing retracts it once published.
  it("withholds a line that never ends, rather than publishing half of it", () => {
    const { relay, lines } = collect();
    relay.push("cli_stdout", `${" ".repeat(70 * 1024)}https://host.test/?sta`);
    expect(lines).toEqual([]);

    relay.push("cli_stdout", "te=private-state-value\n");
    expect(lines).toHaveLength(1);
    expect(lines[0].line).toContain("characters of unbroken CLI output withheld");
    expect(lines[0].line).not.toContain("private-state-value");

    relay.push("cli_stdout", "after\n");
    expect(lines[1], "the relay did not start again from empty").toEqual({
      source: "cli_stdout",
      line: "after",
    });
  });

  it("leaves a line under the cap buffered until its newline", () => {
    const { relay, lines } = collect();
    relay.push("cli_stdout", "y".repeat(60 * 1024));
    expect(lines).toEqual([]);
  });
});

describe("credentialParseFailure", () => {
  // The quoted fragment is part of the token, and can be too short for the generic rules.
  it("keeps the file's bytes out of the message, and says what failed", () => {
    let logged = "";
    try {
      JSON.parse('{"access_token":ya29.secret-token-value}');
    } catch (err) {
      logged = credentialParseFailure(err);
    }

    expect(logged, "quoted the credential back into the log").not.toContain("ya29");
    expect(logged).toContain("[content redacted]");
    expect(logged).toContain("is not valid JSON");
  });

  // A message with no quoted context keeps every word it had.
  it("leaves a message that quotes nothing alone", () => {
    expect(credentialParseFailure(new Error("Unexpected end of JSON input"))).toBe(
      "Unexpected end of JSON input",
    );
  });
});

// A CLI on a pty breaks its output at the spawn width, newline included, so a whole line can
// be half a secret.
describe("createCliLineRelay, on a CLI that wraps its own output", () => {
  const WIDTH = 80;

  function collect(wrapWidth?: number) {
    const lines: { source: string; line: string }[] = [];
    const relay = createCliLineRelay(
      (source, line) => lines.push({ source, line }),
      wrapWidth === undefined ? {} : { wrapWidth },
    );
    return { relay, lines };
  }

  // A real capture: the login link, broken at exactly the terminal width.
  const LINK = "https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-59"
    + "44d1962f5e&response_type=code&state=private-state-value";

  it("joins a wrapped line so the redaction sees the whole secret", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", `${LINK.slice(0, WIDTH)}\n${LINK.slice(WIDTH)}\n`);

    expect(lines.map((l) => sanitizeAuthDiagnostic(l.line))).toEqual([
      "https://claude.ai/oauth/authorize?[redacted]",
    ]);
  });

  it("relays a line that did not fill the width on its own", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", "Browser didn't open? Use the url below to sign in:\nnext line\n");

    expect(lines.map((l) => l.line)).toEqual([
      "Browser didn't open? Use the url below to sign in:",
      "next line",
    ]);
  });

  // A run can end mid-wrap, and the held half is then the user's only record of it.
  it("relays a still-held line on flush, once", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", `${LINK.slice(0, WIDTH)}\n`);
    expect(lines).toEqual([]);

    relay.flush();
    relay.flush();
    expect(lines).toEqual([{ source: "cli_stdout", line: LINK.slice(0, WIDTH) }]);
  });

  /** The unterminated tail is exactly the continuation of what is held. */
  it("completes a held line with the tail flush drains", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", `${LINK.slice(0, WIDTH)}\n${LINK.slice(WIDTH)}`);
    relay.flush();

    expect(lines).toEqual([{ source: "cli_stdout", line: LINK }]);
  });

  // Each stream wraps at its own points: one hold would splice them together.
  it("keeps each source's held line apart", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", `${LINK.slice(0, WIDTH)}\n`);
    relay.push("cli_stderr", "a short stderr line\n");

    expect(lines).toEqual([{ source: "cli_stderr", line: "a short stderr line" }]);
  });

  // A CLI on a pipe has no width to wrap at, so a long line must not wait for a continuation.
  it("joins nothing when no width was given", () => {
    const { relay, lines } = collect();
    relay.push("cli_stdout", `${LINK.slice(0, WIDTH)}\n${LINK.slice(WIDTH)}\n`);

    expect(lines.map((l) => l.line)).toEqual([LINK.slice(0, WIDTH), LINK.slice(WIDTH)]);
  });

  // The block is withheld because a published fragment may be half a secret, and nothing
  // retracts it.
  it("withholds the block the join cap ends, rather than publishing half of it", () => {
    const { relay, lines } = collect(WIDTH);
    // Just under the cap, so it is the link's first half that crosses it.
    const frames = `${"frame ".repeat(WIDTH).slice(0, WIDTH)}\n`.repeat(Math.floor((8 * 1024) / WIDTH));

    relay.push("cli_stdout", `${frames}${LINK.slice(0, WIDTH)}\nte=private-state-value\n`);

    // Exactly one line, and it is the notice: emitting the aggregate first and
    // then withholding would satisfy every assertion about what is absent.
    expect(lines).toHaveLength(1);
    expect(lines[0].line).toContain("characters of unbroken CLI output withheld");
    expect(sanitizeAuthDiagnostic(lines[0].line)).not.toContain("private-state-value");
  });

  // An empty line here is the rest of the over-long line, not the end of the block: the next
  // line continues it.
  it("does not let an empty remainder end a withheld block", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", `${" ".repeat(70 * 1024)}https://h/?sta`);
    relay.push("cli_stdout", "\nte=private-state-value\n");
    relay.flush();

    expect(lines).toHaveLength(1);
    expect(lines[0].line).toContain("characters of unbroken CLI output withheld");
  });

  // The cap has to account for what the join already held, or it is relayed
  // later as though a block that was dropped had never been part of it.
  it("drops what was already joined when a cap fires", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", `${"X".repeat(WIDTH - 4)}4/ab\n`);
    relay.push("cli_stdout", " ".repeat(70 * 1024));
    // Past the withholding rather than into a flush: a held line left behind
    // comes back attached to the next ordinary line, long after the block it
    // belonged to was dropped.
    relay.push("cli_stdout", "the block ends here\n");
    relay.push("cli_stdout", "an ordinary line\n");

    expect(lines.map((l) => l.line).join("\n")).not.toContain("4/ab");
  });

  // A run can end mid-block, and silence would read as "the CLI printed nothing".
  it("reports a withheld block on flush, and reports it once", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", `${"frame ".repeat(WIDTH).slice(0, WIDTH)}\n`.repeat(Math.ceil((8 * 1024) / WIDTH)));

    relay.flush();
    relay.flush();

    expect(lines).toHaveLength(1);
    expect(lines[0].line).toContain("characters of unbroken CLI output withheld");
  });

  // The escapes make the raw line longer than the width, though the terminal shows a short one.
  it("measures the line without its colour codes", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", `\x1b[90m${"short line".padEnd(40)}\x1b[0m${"\x1b[2m".repeat(12)}\n`);
    relay.push("cli_stdout", "a second line\n");

    expect(lines.map((l) => l.line.trim())).toEqual(["short line", "a second line"]);
  });

  // Having decided the line was cut mid-token, the remainder's indent is decoration.
  it("drops the indent a CLI puts in front of a continuation", () => {
    const { relay, lines } = collect(WIDTH);
    relay.push("cli_stdout", `${LINK.slice(0, WIDTH)}\n   ${LINK.slice(WIDTH)}\n`);

    expect(lines.map((l) => l.line)).toEqual([LINK]);
  });
});

