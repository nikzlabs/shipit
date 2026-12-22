import { readFile } from "node:fs/promises";
import type Docker from "dockerode";

import { COMPOSE_HELPER_IMAGE_ENV } from "./compose-helper.js";

/** Set at startup: Compose names the orchestrator's image itself, so no deployment sets it. */
export const ORCHESTRATOR_IMAGE_ENV = "SHIPIT_ORCHESTRATOR_IMAGE";

const SHIPIT_IMAGE_ENVS = [
  "SESSION_WORKER_IMAGE",
  "SESSION_WORKER_DOCKER_IMAGE",
  "SESSION_EGRESS_SIDECAR_IMAGE",
  COMPOSE_HELPER_IMAGE_ENV,
  ORCHESTRATOR_IMAGE_ENV,
] as const;

/** The images started by name, whose tags no session may move (docs/318-compose-remaining-escapes). */
export function shipitImages(env: NodeJS.ProcessEnv = process.env): string[] {
  return SHIPIT_IMAGE_ENVS.map((key) => env[key]).filter((ref): ref is string => Boolean(ref));
}

/** The repository an image reference names, without tag, digest, or Docker Hub's implied prefixes. */
export function imageRepository(ref: string): string {
  const withoutDigest = ref.trim().toLowerCase().split("@", 1)[0];
  const tagAt = withoutDigest.indexOf(":", withoutDigest.lastIndexOf("/") + 1);
  const repository = tagAt === -1 ? withoutDigest : withoutDigest.slice(0, tagAt);
  const hubPath = repository.replace(/^(docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, "");
  return /^library\/[^/]+$/.test(hubPath) ? hubPath.slice("library/".length) : hubPath;
}

/** The first of `refs` in the repository of one of `images`, whatever its tag. */
export function findReservedImage(refs: readonly unknown[], images: readonly string[]): string | undefined {
  const reserved = new Set(images.map(imageRepository));
  return refs.find((ref): ref is string => typeof ref === "string" && reserved.has(imageRepository(ref)));
}

/**
 * Reserves the name of the image this orchestrator runs: a restart without a rebuild
 * (`deployment/vps/restart.sh`) starts that name again, with the Docker socket.
 */
export async function reserveOrchestratorImage(
  docker: Pick<Docker, "getContainer">,
  readOwnId: () => Promise<string> = async () => (await readFile("/etc/hostname", "utf-8")).trim(),
): Promise<void> {
  if (process.env[ORCHESTRATOR_IMAGE_ENV]) return;
  try {
    const image = (await docker.getContainer(await readOwnId()).inspect()).Config.Image;
    if (image && !image.startsWith("sha256:")) process.env[ORCHESTRATOR_IMAGE_ENV] = image;
  } catch (err) {
    console.warn(
      "[server] could not read the orchestrator's own image name, so sessions are not kept from reusing it:",
      err instanceof Error ? err.message : String(err),
    );
  }
}
