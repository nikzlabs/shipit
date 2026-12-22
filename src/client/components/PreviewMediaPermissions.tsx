import { PREVIEW_MEDIA, type PreviewMediaGrants } from "../../server/shared/preview-media.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { DeclaredToggle } from "./Settings/declared.js";
import { useProjectRepoUrl } from "./Settings/components/project-repo.js";

/**
 * One repository's camera, microphone and screen capture grants
 * (docs/351-preview-browser-permissions req 5, 6), read and written through the
 * repositories store like `AgentPermissions`.
 */
export function PreviewMediaPermissions() {
  const repoUrl = useProjectRepoUrl();
  const repo = useRepoStore((s) => s.repos.find((r) => r.url === repoUrl));
  const setGrants = useRepoStore((s) => s.setRepoPreviewMedia);

  const save = async (grants: PreviewMediaGrants) => {
    if (repoUrl && !await setGrants(repoUrl, grants)) {
      useUiStore.getState().setToast({ message: "Could not save the permission. Try again.", variant: "error" });
    }
  };

  return PREVIEW_MEDIA.map(({ kind, field, settingKey }) => (
    <DeclaredToggle
      key={kind}
      settingKey={settingKey}
      enabled={repo?.[field] === true}
      onToggle={(next) => void save({ [field]: next })}
      testId={`preview-media-${kind}-toggle`}
    />
  ));
}
