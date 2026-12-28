import { CONTAINER_WORKSPACE_DIR } from "../../server/shared/fs-constants.js";

/**
 * The one name a file's review is kept under, so `docs/a.md`, `./docs/a.md` and
 * `/workspace/docs/a.md` share their comments. A file outside the workspace keeps its absolute path.
 */
export function reviewPath(filePath: string): string {
  if (!filePath) return "";
  const absolute = filePath.startsWith("/") ? filePath : `${CONTAINER_WORKSPACE_DIR}/${filePath}`;
  const segments: string[] = [];
  for (const segment of absolute.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment !== "" && segment !== ".") segments.push(segment);
  }
  const resolved = `/${segments.join("/")}`;
  const workspacePrefix = `${CONTAINER_WORKSPACE_DIR}/`;
  return resolved.startsWith(workspacePrefix) ? resolved.slice(workspacePrefix.length) : resolved;
}

/** The viewer opens `/docs/plan.md` from the repository root; the worker would read it from the container's. */
export function viewerPathInContainer(filePath: string): string {
  return /^\/(persist|uploads)\//.test(filePath) ? filePath : filePath.replace(/^\//, "");
}

export function viewerReviewPath(filePath: string): string {
  return reviewPath(viewerPathInContainer(filePath));
}
