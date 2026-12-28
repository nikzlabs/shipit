import { describe, it, expect } from "vitest";
import { formatSecretScanNotice } from "./secret-scan-notice.js";
import { scanNewLinesForSecrets, type SecretFinding } from "../../shared/secret-scan.js";

const finding = (over: Partial<SecretFinding> = {}): SecretFinding => ({
  rule: "github-pat",
  description: "GitHub personal access / OAuth / app token (gh[pousr]_)",
  file: "src/config.ts",
  line: 11,
  redacted: "ghp_…[redacted, 40 chars]",
  ...over,
});

describe("formatSecretScanNotice", () => {
  it("lists each finding with file:line, description, and the redacted match", () => {
    const msg = formatSecretScanNotice([finding()]);
    expect(msg).toContain("Blocked auto-commit");
    expect(msg).toContain("a likely secret");
    expect(msg).toContain("src/config.ts:11");
    expect(msg).toContain("ghp_…[redacted, 40 chars]");
    expect(msg).toContain("gitleaks:allow");
  });

  it("never echoes the token of a finding that the scanner made", () => {
    const token = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"; // gitleaks:allow
    const findings = scanNewLinesForSecrets("src/config.ts", `const token = "${token}";`, []);
    const msg = formatSecretScanNotice(findings);
    expect(msg).toContain("ghp_…[redacted, 40 chars]");
    expect(msg).not.toContain(token.slice(4));
  });

  it("pluralizes and counts multiple findings", () => {
    const msg = formatSecretScanNotice([finding(), finding({ file: "a.env", line: undefined })]);
    expect(msg).toContain("2 likely secrets");
    expect(msg).toContain("`a.env`");
  });

  it("says that a committed secret needs its commit rewritten, not a later fix", () => {
    const msg = formatSecretScanNotice([finding()], { committed: true });
    expect(msg).toContain("Blocked push");
    expect(msg).toContain("src/config.ts:11");
    expect(msg).toContain("must be rewritten");
    expect(msg).not.toContain("still in your working tree");
  });

  it("throws on an empty finding list (caller must guard)", () => {
    expect(() => formatSecretScanNotice([])).toThrow();
  });
});
