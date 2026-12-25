/**
 * docs/318-compose-remaining-escapes req 8. A component, not a generated toggle, because the
 * value belongs to one repository.
 */

import { useRepoStore } from "../stores/repo-store.js";
import { DeclaredToggle } from "./Settings/declared.js";
import { useProjectRepoUrl } from "./Settings/components/project-repo.js";

export function DockerSocketPermission() {
  const repoUrl = useProjectRepoUrl();
  const allowed = useRepoStore(
    (s) => s.repos.find((r) => r.url === repoUrl)?.allowDockerSocket === true,
  );
  const setAllow = useRepoStore((s) => s.setRepoAllowDockerSocket);

  return (
    <DeclaredToggle
      settingKey="project.allowDockerSocket"
      enabled={allowed}
      onToggle={(next) => { if (repoUrl) void setAllow(repoUrl, next); }}
      testId="allow-docker-socket-toggle"
    />
  );
}
