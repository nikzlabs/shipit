import { describe, it, expect } from "vitest";
import {
  scanDiffForSecrets,
  redactSecret,
  redactSecretsInText,
  isAllowlistedPath,
  SECRET_RULES,
} from "./secret-scan.js";

// Synthetic credentials; this test file is allowlisted in secret-scan.ts.
const FAKE = {
  anthropic: "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA1234567890bbbb",
  githubPat: "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
  githubFineGrained:
    "github_pat_11ABCDEFG0aBcDeFgHiJk_LmNoPqRsTuVwXyZ0123456789AbCdEfGhIjKlMnOpQrStUvWx",
  githubAppStateless:
    "ghs_123456_eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxMjM0NTYiLCJpYXQiOjE3MTgwMDAwMDB9.aGVsbG9zaWduYXR1cmVfdmFsdWVfaGVyZV9wYWRkaW5nX3RvX2xlbmd0aA",
  aws: "AKIAIOSFODNN7EXAMPLE",
  slack: "xoxb-1234567890-ABCDEFGHIJKLMNOP",
  jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  pem: "-----BEGIN RSA PRIVATE KEY-----",
  credUrl: "https://x-access-token:ghs_SomeTokenValue1234567890@github.com/o/r.git",
};

function addedDiff(file: string, lines: string[]): string {
  const body = lines.map((l) => `+${l}`).join("\n");
  return [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "index 0000000..1111111",
    "--- /dev/null",
    `+++ b/${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    body,
  ].join("\n");
}

describe("scanDiffForSecrets — detection", () => {
  it("counts a line of a merge only when it is new to every parent", () => {
    const token = `ghp_${"B".repeat(36)}`;
    const merge = (markers: string): string => [
      "diff --combined a.ts", "--- a/a.ts", "+++ b/a.ts", "@@@ -1,1 -1,1 +1,3 @@@",
      "  same", "+ from the other side", `${markers}const t = "${token}";`,
    ].join("\n");
    expect(scanDiffForSecrets(merge("++"))).toMatchObject([{ file: "a.ts", line: 3 }]);
    expect(scanDiffForSecrets(merge("+ "))).toEqual([]);
    expect(scanDiffForSecrets(merge(" +"))).toEqual([]);
  });

  it("detects an Anthropic key in an added line", () => {
    const findings = scanDiffForSecrets(addedDiff("src/config.ts", [`const k = "${FAKE.anthropic}";`]));
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("anthropic-api-key");
    expect(findings[0].file).toBe("src/config.ts");
  });

  it("detects a GitHub PAT", () => {
    const f = scanDiffForSecrets(addedDiff("a.txt", [FAKE.githubPat]));
    expect(f.map((x) => x.rule)).toContain("github-pat");
  });

  it("detects a GitHub fine-grained PAT (github_pat_)", () => {
    const f = scanDiffForSecrets(addedDiff("a.txt", [FAKE.githubFineGrained]));
    expect(f.map((x) => x.rule)).toContain("github-fine-grained-pat");
    expect(f.map((x) => x.rule)).not.toContain("github-pat");
  });

  it("detects the 2026 stateless GitHub App / Actions token (ghs_…_JWT)", () => {
    const f = scanDiffForSecrets(addedDiff("ci.log", [`token=${FAKE.githubAppStateless}`]));
    expect(f.map((x) => x.rule)).toContain("github-app-token-stateless");
  });

  it("detects an AWS access key id", () => {
    const f = scanDiffForSecrets(addedDiff("a.txt", [`AWS_KEY=${FAKE.aws}`]));
    expect(f.map((x) => x.rule)).toContain("aws-access-key-id");
  });

  it("detects a Slack token", () => {
    const f = scanDiffForSecrets(addedDiff("a.txt", [FAKE.slack]));
    expect(f.map((x) => x.rule)).toContain("slack-token");
  });

  it("detects a JWT", () => {
    const f = scanDiffForSecrets(addedDiff("a.txt", [FAKE.jwt]));
    expect(f.map((x) => x.rule)).toContain("jwt");
  });

  it("detects a PEM private key header", () => {
    const f = scanDiffForSecrets(addedDiff("key.pem", [FAKE.pem, "MIIE.....", "-----END RSA PRIVATE KEY-----"]));
    expect(f.map((x) => x.rule)).toContain("private-key-block");
  });

  it("detects a token embedded in a git remote URL", () => {
    const f = scanDiffForSecrets(addedDiff("setup.sh", [`git remote add origin ${FAKE.credUrl}`]));
    expect(f.map((x) => x.rule)).toContain("git-credential-url");
  });

  it("reports the new-file line number from the hunk header", () => {
    const diff = [
      "diff --git a/f.ts b/f.ts",
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -10,2 +10,3 @@",
      " context line",
      `+const token = "${FAKE.githubPat}";`,
      " another context",
    ].join("\n");
    const f = scanDiffForSecrets(diff);
    expect(f).toHaveLength(1);
    expect(f[0].line).toBe(11);
  });
});

describe("scanDiffForSecrets — file boundaries", () => {
  const file = (name: string, hunk: string, ...lines: string[]): string[] => [
    `diff --git a/${name} b/${name}`, "index 1111111..2222222 100644", `--- a/${name}`, `+++ b/${name}`, hunk, ...lines,
  ];

  it("scans every added line", () => {
    const diff = file("a.txt", "@@ -0,0 +1 @@", `+++ ${FAKE.githubPat}`).join("\n");
    expect(scanDiffForSecrets(diff)).toMatchObject([{ rule: "github-pat", file: "a.txt", line: 1 }]);
  });

  it("keeps the file and the line number until the next file starts", () => {
    const diff = [
      ...file("a.txt", "@@ -1,2 +1,4 @@", "--- gone", "+++ b/docs/213-secret-scan-autocommit/plan.md", " same",
        "\\ No newline at end of file", `+${FAKE.githubPat}`),
      ...file("b.txt", "@@ -4 +4 @@", "-old", `+${FAKE.slack}`),
    ].join("\n");
    expect(scanDiffForSecrets(diff)).toMatchObject([
      { rule: "github-pat", file: "a.txt", line: 3 },
      { rule: "slack-token", file: "b.txt", line: 4 },
    ]);
  });

  it("does the same in the combined diff of a merge", () => {
    const diff = [
      "diff --cc a.txt", "index 1111111,2222222..3333333", "--- a/a.txt", "+++ b/a.txt", "@@@ -1,1 -1,1 +1,3 @@@",
      "+++ b/docs/213-secret-scan-autocommit/plan.md", "--- gone", `++${FAKE.githubPat}`,
    ].join("\n");
    expect(scanDiffForSecrets(diff)).toMatchObject([{ rule: "github-pat", file: "a.txt", line: 2 }]);
  });

  it("matches an allowed path against the exact file name", () => {
    const lines = ["@@ -1 +1 @@", `+${FAKE.githubPat}`];
    const allowed = "src/server/shared/secret-scan.ts";
    // Git ends a name that holds a space with a tab.
    expect(scanDiffForSecrets(file(`${allowed} \t`, lines[0], lines[1]).join("\n"))).toMatchObject([{ file: `${allowed} ` }]);
    expect(scanDiffForSecrets(file("docs/213-secret-scan-autocommit/a b.md\t", lines[0], lines[1]).join("\n"))).toEqual([]);
  });

  it("applies an allowed path to that file only", () => {
    const diff = [
      ...file("docs/213-secret-scan-autocommit/plan.md", "@@ -1 +1 @@", `+${FAKE.githubPat}`),
      ...file("a.txt", "@@ -1 +1 @@", `+${FAKE.githubPat}`),
    ].join("\n");
    expect(scanDiffForSecrets(diff)).toMatchObject([{ file: "a.txt" }]);
  });

  it("counts a line with a repeated secret once", () => {
    const diff = file("a.txt", "@@ -0,0 +1,3 @@", `+${FAKE.githubPat}`, `+${FAKE.githubPat}`, `+${FAKE.slack}`).join("\n");
    expect(scanDiffForSecrets(diff)).toMatchObject([{ line: 1 }, { rule: "slack-token", line: 3 }]);
  });
});

describe("scanDiffForSecrets — no false positives", () => {
  it("ignores a bare scheme prefix without a token body (prose / placeholder)", () => {
    const lines = [
      "Paste your ghp_ token here, then run setup.",
      "The sk-ant- prefix identifies Anthropic keys.",
      "Set AWS_ACCESS_KEY_ID to your AKIA value.",
    ];
    expect(scanDiffForSecrets(addedDiff("README.md", lines))).toEqual([]);
  });

  it("ignores removed and context lines (only added content is scanned)", () => {
    const diff = [
      "diff --git a/f.ts b/f.ts",
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -1,2 +1,1 @@",
      ` const old = "${FAKE.githubPat}";`,
      `-const removed = "${FAKE.anthropic}";`,
      "+const clean = 1;",
    ].join("\n");
    expect(scanDiffForSecrets(diff)).toEqual([]);
  });

  it("returns [] for an empty diff", () => {
    expect(scanDiffForSecrets("")).toEqual([]);
  });
});

describe("scanDiffForSecrets — allowlist overrides", () => {
  it("skips a line carrying the gitleaks:allow marker", () => {
    const f = scanDiffForSecrets(addedDiff("a.ts", [`const k = "${FAKE.anthropic}"; // gitleaks:allow`]));
    expect(f).toEqual([]);
  });

  it("skips a line carrying the shipit:allow-secret marker", () => {
    const f = scanDiffForSecrets(addedDiff("a.ts", [`const k = "${FAKE.githubPat}" // shipit:allow-secret`]));
    expect(f).toEqual([]);
  });

  it("skips an allowlisted path entirely", () => {
    const f = scanDiffForSecrets(addedDiff("src/server/shared/secret-scan.test.ts", [FAKE.githubPat]));
    expect(f).toEqual([]);
  });

  it("does NOT allowlist a generic docs markdown file", () => {
    const f = scanDiffForSecrets(addedDiff("docs/099-foo/plan.md", [FAKE.githubPat]));
    expect(f.map((x) => x.rule)).toContain("github-pat");
  });

  it("does NOT allowlist a same-basename file outside its exact path (no bypass)", () => {
    const f = scanDiffForSecrets(addedDiff("some/other/secret-scan.test.ts", [FAKE.githubPat]));
    expect(f.map((x) => x.rule)).toContain("github-pat");
  });
});

describe("scanDiffForSecrets — secret in a file name", () => {
  it("detects a secret embedded in the file path and never echoes it raw", () => {
    const f = scanDiffForSecrets(addedDiff(`config/${FAKE.githubPat}.txt`, ["nothing here"]));
    const hit = f.find((x) => x.rule === "github-pat");
    expect(hit).toBeDefined();
    expect(hit!.file).toBe("(file name)");
    expect(hit!.redacted).not.toContain(FAKE.githubPat.slice(4));
  });
});

describe("isAllowlistedPath — anchored", () => {
  it("only matches the exact repo-relative paths", () => {
    expect(isAllowlistedPath("src/server/shared/secret-scan.test.ts")).toBe(true);
    expect(isAllowlistedPath("packages/x/src/server/shared/secret-scan.test.ts")).toBe(false);
    expect(isAllowlistedPath("evil/secret-scan.ts")).toBe(false);
  });
});

describe("redactSecretsInText", () => {
  it("scrubs every secret-shaped substring, leaving surrounding text intact", () => {
    const out = redactSecretsInText(`deploy with ${FAKE.githubPat} now`);
    expect(out).toContain("deploy with ");
    expect(out).toContain(" now");
    expect(out).toContain("[redacted");
    expect(out).not.toContain(FAKE.githubPat.slice(4));
  });

  it("returns text unchanged when there is no secret", () => {
    expect(redactSecretsInText("Add the login page")).toBe("Add the login page");
  });
});

describe("isAllowlistedPath", () => {
  it("allowlists the detector, its tests, and this feature dir", () => {
    expect(isAllowlistedPath("src/server/shared/secret-scan.ts")).toBe(true);
    expect(isAllowlistedPath("src/server/shared/secret-scan.test.ts")).toBe(true);
    expect(isAllowlistedPath("docs/213-secret-scan-autocommit/plan.md")).toBe(true);
  });
  it("does not allowlist ordinary source or docs", () => {
    expect(isAllowlistedPath("src/server/shared/git.ts")).toBe(false);
    expect(isAllowlistedPath("docs/001-foo/plan.md")).toBe(false);
  });
});

describe("redactSecret", () => {
  it("reveals only a 4-char prefix and the length, never the body", () => {
    const r = redactSecret(FAKE.githubPat);
    expect(r.startsWith("ghp_")).toBe(true);
    expect(r).toContain("[redacted");
    expect(r).not.toContain(FAKE.githubPat.slice(4));
  });

  it("dedupes a token repeated across lines into one finding", () => {
    const f = scanDiffForSecrets(addedDiff("a.ts", [FAKE.githubPat, FAKE.githubPat, FAKE.githubPat]));
    expect(f).toHaveLength(1);
  });
});

describe("SECRET_RULES", () => {
  it("every rule uses a global regex (required by the line scanner)", () => {
    for (const rule of SECRET_RULES) {
      expect(rule.regex.flags).toContain("g");
    }
  });
});
