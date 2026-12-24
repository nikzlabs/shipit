import type { RepoInfo } from "../../server/shared/types.js";

export function RepoStatusLabel({ status }: { status: RepoInfo["status"] }) {
  if (status === "cloning") {
    return <span className="shrink-0 text-[9px] text-(--color-warning) animate-pulse">cloning</span>;
  }
  if (status === "failed") {
    return <span className="shrink-0 text-[9px] text-(--color-error)">clone failed</span>;
  }
  return null;
}
