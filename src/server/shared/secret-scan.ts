export interface SecretRule {
  id: string;
  description: string;
  /** Must be global: scanLine iterates matches. */
  regex: RegExp;
}

// Require a token body so bare prefixes in prose do not match.
export const SECRET_RULES: SecretRule[] = [
  {
    id: "anthropic-api-key",
    description: "Anthropic API key (sk-ant-)",
    regex: /sk-ant-[A-Za-z0-9_-]{20,}/g,
  },
  {
    id: "github-pat",
    description: "GitHub personal access / OAuth / app token (gh[pousr]_)",
    // Open-ended length also catches longer tokens with the same prefix.
    regex: /gh[pousr]_[A-Za-z0-9]{36,}/g,
  },
  {
    id: "github-fine-grained-pat",
    description: "GitHub fine-grained personal access token (github_pat_)",
    regex: /github_pat_[A-Za-z0-9_]{40,}/g,
  },
  {
    id: "github-app-token-stateless",
    description: "GitHub App installation / Actions token, 2026 stateless format (ghs_…_JWT)",
    // The app-ID separator prevents the classic token rule from matching.
    regex: /ghs_[A-Za-z0-9]+_eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  },
  {
    id: "aws-access-key-id",
    description: "AWS access key ID (AKIA…)",
    regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  },
  {
    id: "private-key-block",
    description: "PEM private key block",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  {
    id: "slack-token",
    description: "Slack token (xox[baprs]-)",
    regex: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  },
  {
    id: "jwt",
    description: "JSON Web Token (eyJ…)",
    regex: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  },
  {
    id: "git-credential-url",
    description: "Token embedded in a git remote URL (x-access-token:…@)",
    regex: /https?:\/\/(?:x-access-token|[A-Za-z0-9._-]+):[^\s/@:]{8,}@/g,
  },
];

const INLINE_ALLOW_MARKERS = ["gitleaks:allow", "shipit:allow-secret"];

// Basename matches or broad docs exemptions permit bypasses.
const ALLOWLIST_PATH_PATTERNS: RegExp[] = [
  /^src\/server\/shared\/secret-scan\.ts$/,
  /^src\/server\/shared\/secret-scan\.test\.ts$/,
  /^src\/server\/shared\/git-secret-scan\.test\.ts$/,
  /^src\/server\/orchestrator\/services\/secret-scan-notice\.ts$/,
  /^src\/server\/orchestrator\/services\/secret-scan-notice\.test\.ts$/,
  /^docs\/\d+-secret-scan-autocommit\//,
];

export function isAllowlistedPath(filePath: string): boolean {
  return ALLOWLIST_PATH_PATTERNS.some((re) => re.test(filePath));
}

export interface SecretFinding {
  rule: string;
  description: string;
  file: string;
  /** 1-based line in the new file. */
  line?: number;
  redacted: string;
}

export function redactSecret(match: string): string {
  const prefix = match.slice(0, 4);
  return `${prefix}…[redacted, ${match.length} chars]`;
}

export function redactSecretsInText(text: string): string {
  let out = text;
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    out = out.replace(rule.regex, (m) => redactSecret(m));
  }
  return out;
}

function scanLine(content: string): { rule: SecretRule; match: string }[] {
  if (INLINE_ALLOW_MARKERS.some((m) => content.includes(m))) return [];
  const out: { rule: SecretRule; match: string }[] = [];
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.regex.exec(content)) !== null) {
      out.push({ rule, match: m[0] });
      // Advance past zero-width matches to avoid an infinite loop.
      if (m.index === rule.regex.lastIndex) rule.regex.lastIndex++;
    }
  }
  return out;
}

export function scanCommitMessageForSecrets(sha: string, message: string): SecretFinding[] {
  const findings = new Map<string, SecretFinding>();
  for (const line of message.split("\n")) {
    for (const { rule, match } of scanLine(line)) {
      const redacted = redactSecret(match);
      findings.set(`${rule.id}|${redacted}`, {
        rule: rule.id,
        description: `${rule.description} — in the message of commit ${sha.slice(0, 12)}`,
        file: "(commit message)",
        redacted,
      });
    }
  }
  return [...findings.values()];
}

export interface RawChange {
  path: string;
  /** Object id of the new content; null for a submodule, which has none here. */
  blob: string | null;
  /** Object ids of the old content, from each parent that had the file. */
  oldBlobs: string[];
}

const GITLINK_MODE = "160000";

/** Parse `--raw -z` output. Deleted files are left out, because they publish nothing. */
export function parseRawChanges(raw: string): RawChange[] {
  if (!raw) return [];
  const fields = raw.split("\0");
  if (fields.pop() !== "") throw new Error("Could not read the list of changed files.");
  const changes: RawChange[] = [];
  for (let i = 0; i < fields.length;) {
    const entry = fields[i++].split(" ");
    const blob = entry.at(-2) ?? "";
    const pathCount = /^[RC]\d/.test(entry.at(-1) ?? "") ? 2 : 1;
    const paths = fields.slice(i, i + pathCount);
    i += pathCount;
    if (!entry[0].startsWith(":") || !/^[\da-f]{40,}$/.test(blob) || paths.length !== pathCount) {
      throw new Error("Could not read the list of changed files.");
    }
    if (/^0+$/.test(blob)) continue;
    const parents = entry[0].lastIndexOf(":") + 1;
    const modes = entry.slice(0, parents + 1).map((mode) => mode.replace(/^:+/, ""));
    const oldBlobs = entry.slice(-2 - parents, -2)
      .filter((id, n) => !/^0+$/.test(id) && modes[n] !== GITLINK_MODE);
    changes.push({ path: paths[paths.length - 1], blob: modes[parents] === GITLINK_MODE ? null : blob, oldBlobs });
  }
  return changes;
}

/** The new content of each file for which git printed no lines. Needs `--full-index`. */
export function blobsWithoutPatch(patch: string): string[] {
  const blobs = new Set<string>();
  let blob = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --")) blob = "";
    blob = /^index [\da-f,]+\.\.([\da-f]+)/.exec(line)?.[1] ?? blob;
    if (blob && line.startsWith("Binary files ") && !/^0+$/.test(blob)) blobs.add(blob);
  }
  return [...blobs];
}

/** The path as shown to the user: without a secret, and on one line. */
function displayPath(filePath: string): string {
  return redactSecretsInText(filePath).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "?");
}

const QUOTED_ESCAPES: Record<string, string> = {
  a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r",
};

/** The path in a "+++ " line. Git quotes a name with a control character, a quote or a backslash. */
function headerPath(target: string): string {
  // Git ends a name that holds a space with a tab.
  const printed = target.replace(/\t$/, "");
  const quoted = /^"(.*)"$/s.exec(printed);
  const name = quoted
    ? quoted[1].replace(/\\([0-7]{3}|.)/g, (_all, code: string) =>
      code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : QUOTED_ESCAPES[code] ?? code)
    : printed;
  return name.replace(/^b\//, "");
}

/** Cheap check of a whole text, to spare most files the comparison with their earlier versions. */
export function mayHoldSecret(content: string): boolean {
  return SECRET_RULES.some(({ regex }) => content.search(regex) !== -1);
}

/** Scan the lines of a text file that no earlier version of it holds. */
export function scanNewLinesForSecrets(filePath: string, content: string, oldContents: string[]): SecretFinding[] {
  if (isAllowlistedPath(filePath)) return [];
  const hits = content.split("\n").flatMap((line, i) => scanLine(line).map((hit) => ({ ...hit, line, lineNo: i + 1 })));
  const candidates = new Set(hits.map(({ line }) => line));
  const known = new Set(oldContents.flatMap((old) => old.split("\n").filter((line) => candidates.has(line))));
  const findings = new Map<string, SecretFinding>();
  for (const { rule, match, line, lineNo } of hits) {
    const redacted = redactSecret(match);
    const key = `${rule.id}|${redacted}`;
    if (known.has(line) || findings.has(key)) continue;
    findings.set(key, {
      rule: rule.id, description: rule.description, file: displayPath(filePath), line: lineNo, redacted,
    });
  }
  return [...findings.values()];
}

/** `paths` names files that `diff` can hold without a header of their own, such as a pure rename. */
export function scanDiffForSecrets(diff: string, paths: string[] = []): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();

  // Report a secret-bearing filename through a placeholder, never its raw path.
  const scanFileName = (name: string): void => {
    if (isAllowlistedPath(name)) return;
    for (const { rule, match } of scanLine(name)) {
      const redacted = redactSecret(match);
      const key = `filename|${rule.id}|${redacted}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        rule: rule.id,
        description: `${rule.description} — in a file name`,
        file: "(file name)",
        redacted,
      });
    }
  };
  for (const name of paths) scanFileName(name);

  let currentFile = "(staged change)";
  let fileAllowlisted = false;
  let newLineNo = 0;
  // A merge's combined diff has one marker column per parent; only a line that is new to all counts.
  let parents = 1;
  // Every content line has a marker column, so only git's own "diff --" line can start a new file.
  let inHeader = true;

  for (const rawLine of diff.split("\n")) {
    if (rawLine.startsWith("diff --")) {
      inHeader = true;
      currentFile = "(staged change)";
      fileAllowlisted = false;
      continue;
    }
    if (inHeader && rawLine.startsWith("+++ ")) {
      currentFile = headerPath(rawLine.slice(4));
      if (currentFile === "/dev/null") currentFile = "(staged change)";
      fileAllowlisted = isAllowlistedPath(currentFile);
      scanFileName(currentFile);
      continue;
    }
    if (inHeader && rawLine.startsWith("--- ")) continue;
    if (rawLine.startsWith("@@")) {
      inHeader = false;
      parents = (/^@+/.exec(rawLine)?.[0].length ?? 2) - 1;
      const m = /\+(\d+)/.exec(rawLine);
      newLineNo = m ? parseInt(m[1], 10) : 0;
      continue;
    }
    const markers = rawLine.slice(0, parents);
    if (markers === "+".repeat(parents)) {
      const content = rawLine.slice(parents);
      if (!fileAllowlisted) {
        for (const { rule, match } of scanLine(content)) {
          const redacted = redactSecret(match);
          const key = `${currentFile}|${rule.id}|${redacted}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push({
            rule: rule.id,
            description: rule.description,
            file: displayPath(currentFile),
            line: newLineNo > 0 ? newLineNo : undefined,
            redacted,
          });
        }
      }
      newLineNo++;
      continue;
    }
    if (/^[ +]+$/.test(markers)) newLineNo++;
  }

  return findings;
}
