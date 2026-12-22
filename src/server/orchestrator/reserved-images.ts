import { COMPOSE_HELPER_IMAGE_ENV } from "./compose-helper.js";

/**
 * The names Compose gives the orchestrator's image in each shipped deployment. All of them, because
 * two deployments can share a Docker daemon.
 */
const ORCHESTRATOR_IMAGES = ["shipit-shipit", "shipit-prod-shipit", "shipit-dev-shipit"] as const;

const SHIPIT_IMAGE_ENVS = [
  "SESSION_WORKER_IMAGE",
  "SESSION_WORKER_DOCKER_IMAGE",
  "SESSION_EGRESS_SIDECAR_IMAGE",
  COMPOSE_HELPER_IMAGE_ENV,
] as const;

/** The images started by name, whose tags no session may move (docs/318-compose-remaining-escapes). */
export function shipitImages(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = SHIPIT_IMAGE_ENVS.map((key) => env[key]).filter((ref): ref is string => Boolean(ref));
  return [...configured, ...ORCHESTRATOR_IMAGES];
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
