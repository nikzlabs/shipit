import type { WsGitPushRejected } from "../../../server/shared/types.js";
import { useGitStore } from "../../stores/git-store.js";
import type { Handler } from "./types.js";

export const handleGitPushRejected: Handler<WsGitPushRejected> = (_ctx, _data) => {
  const git = useGitStore.getState();

  // The rebase banner owns the surface while a rebase is active.
  if (git.rebaseStatus !== "idle") return;

  git.setPushRejected(true);
};
