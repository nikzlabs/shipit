// Why the shared LFS cache cannot be filled, as a notice for the user (docs/358-repo-attention-notice).
import { parse as parseYaml } from "yaml";
import { type LfsHostConfig, parseShipitConfigText } from "../shared/shipit-config.js";
import { LFS_PASSWORD_REFUSED } from "../shared/git-remote-credential.js";
import type { RepoNotice } from "../shared/types.js";
import { readCacheShipitYaml } from "./lfs-host-credential.js";
import type { LfsCacheFetchFailure } from "./git-lfs-store.js";

interface Refusal {
  url: URL;
  answer: "sign-in" | "password" | "403" | "404";
}

/** The LFS server's refusal, or null for a failure that says nothing about access. */
export function readLfsRefusal({ output, trace }: Pick<LfsCacheFetchFailure, "output" | "trace">): Refusal | null {
  const batch = [...trace.matchAll(/HTTP: POST (\S+)\/objects\/batch$/gm)].at(-1);
  const at = (url: string | undefined, answer: Refusal["answer"]): Refusal | null =>
    url && URL.canParse(url) ? { url: new URL(url), answer } : null;

  if (output.includes(LFS_PASSWORD_REFUSED)) return at(batch?.[1], "password");
  // Without "batch response:" the request that failed was a download from the storage behind the server.
  const unanswered = /^batch response: Git credentials for (\S+) not found/m.exec(output);
  if (unanswered) return at(unanswered[1], "sign-in");
  if (!batch || !/^batch response:/m.test(output)) return null;
  const status = /HTTP: (\d{3})$/m.exec(trace.slice(batch.index))?.[1];
  return status === "403" || status === "404" ? at(batch[1], status) : null;
}

type Declaration = LfsHostConfig | "absent" | "invalid" | "unreadable-file";

async function readDeclaration(bareRepoDir: string, ref: string): Promise<Declaration | null> {
  const text = await readCacheShipitYaml(bareRepoDir, ref);
  if (text === null) return null;
  if (text === undefined) return "absent";
  try {
    const { lfs } = parseShipitConfigText(text);
    if (lfs) return lfs;
    const raw = parseYaml(text) as { lfs?: unknown } | null;
    return raw?.lfs === undefined || raw.lfs === null ? "absent" : "invalid";
  } catch {
    return "unreadable-file";
  }
}

const secretLine = (host: string): string => `\`https://<username>:<password>@${host}\``;

/** Null when the user cannot fix the failure, or it can pass by itself. Never quotes a secret or git's output. */
export async function lfsCacheNotice(
  bareRepoDir: string,
  failure: LfsCacheFetchFailure,
): Promise<RepoNotice | null> {
  const refusal = readLfsRefusal(failure);
  // ShipIt presents a declared secret over https only, so no declaration fixes another scheme.
  if (refusal?.url.protocol !== "https:") return null;
  const { answer } = refusal;
  const { host } = refusal.url;
  const { ref } = failure;

  // Without a sign-in, a 404 is either a wrong address or a server that hides the repository.
  const checkAddress = answer === "404" && host !== "github.com" && !failure.hadSecret
    ? "First check that the LFS address in `.lfsconfig` is right. If it is, the server may want a sign-in. "
    : "";
  const notice = (cause: string, why: string, rest: Pick<RepoNotice, "fix" | "snippet" | "action">): RepoNotice => ({
    source: "lfs-cache",
    problem: cause,
    title: "ShipIt can't download some Git LFS files",
    detail: `${why} Files that \`${ref}\` keeps in Git LFS are missing from the copy that ShipIt `
      + "shares between sessions, so each session has to download them itself.",
    ...rest,
    fix: checkAddress + rest.fix,
  });
  const answered = answer === "403" || answer === "404"
    ? `answered ShipIt's request with ${answer}`
    : "asks for a sign-in";

  if (host === "github.com") {
    return notice(`github:${answer}`, `GitHub ${answered}.`, {
      fix: "Check that the GitHub account connected to ShipIt can read this repository, and that the owner's "
        + "Git LFS quota is not used up.",
      action: "integrations",
    });
  }

  const declaration = await readDeclaration(bareRepoDir, ref);
  if (declaration === null) return null;

  if (typeof declaration === "string" || declaration.host !== host) {
    const credential = typeof declaration === "string" ? "LFS_CREDENTIAL" : declaration.credential;
    const why = declaration === "absent"
      ? `\`shipit.yaml\` on \`${ref}\` has no \`lfs\` section that names a credential for it.`
      : declaration === "invalid"
        ? `ShipIt ignores the \`lfs\` section of \`shipit.yaml\` on \`${ref}\`, because it is not valid.`
        : declaration === "unreadable-file"
          ? `ShipIt can't read \`shipit.yaml\` on \`${ref}\`, because it is not valid.`
          : `\`shipit.yaml\` on \`${ref}\` names a credential for another host, \`${declaration.host}\`.`;
    const state = typeof declaration === "string" ? declaration : `declared:${declaration.host}`;
    return notice(`${state}:${host}`, `The LFS server \`${host}\` ${answered}, and ${why}`, {
      fix: `Ask the agent to put this in \`shipit.yaml\` and merge it into \`${ref}\`. Then add the variable \`${credential}\` `
        + `in Project Settings → Secrets, with this value on one line: ${secretLine(host)}.`,
      snippet: `lfs:\n  host: ${host}\n  credential: ${credential}\n`,
      action: "project-secrets",
    });
  }

  const secret = `\`${declaration.credential}\``;
  const key = `${host}:${declaration.credential}`;
  const save = `in Project Settings → Secrets, with this value on one line: ${secretLine(host)}.`;
  const action = "project-secrets";
  switch (failure.refusalReason) {
    case "secret-missing":
      return notice(`missing:${key}`, `The LFS server \`${host}\` ${answered}, and the secret ${secret} is not set.`, {
        fix: `Add the variable ${secret} ${save}`, action,
      });
    case "secret-malformed":
      return notice(`malformed:${key}`, `ShipIt can't use the secret ${secret} for the LFS server \`${host}\`, because it is not in the right form.`, {
        fix: `Save ${secret} again ${save}`, action,
      });
    case "secret-other-host":
      return notice(`other-host:${key}`, `The secret ${secret} is for another host than the LFS server \`${host}\`, so ShipIt did not send it.`, {
        fix: `Save ${secret} again ${save}`, action,
      });
    case undefined:
      break;
  }
  // ShipIt failed to look the secret up, so nothing is known about it.
  if (!failure.hadSecret) return null;
  if (answer === "password") {
    return notice(`refused:${key}`, `The LFS server \`${host}\` refused the username and password in the secret ${secret}.`, {
      fix: `Get a username and password that the server accepts, and save ${secret} again ${save}`, action,
    });
  }
  // The secret was usable, yet git-lfs found no credential: not a state the user can fix.
  if (answer === "sign-in") return null;
  return notice(`denied:${answer}:${key}`, `The LFS server \`${host}\` ${answered}, although the secret ${secret} is set.`, {
    fix: `Check on the LFS server that the user in ${secret} can read this repository${answer === "404" ? ", and that the LFS address in `.lfsconfig` is right" : ""}. `
      + `To use another user, save ${secret} again ${save}`,
    action,
  });
}
