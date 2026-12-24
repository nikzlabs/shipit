import { useGitHubDisconnected } from "../utils/github-connection.js";
import { CredentialAttention } from "./SubscriptionLimitsBadge.js";
import { Badge } from "./ui/badge.js";

/** The header's GitHub counterpart of a provider pill: shown only while it needs reconnecting. */
export function GitHubStatusBadge() {
  if (!useGitHubDisconnected()) return null;
  return (
    <Badge className="gap-2 px-2 pt-0 pb-0.5 shrink-0 bg-(--color-bg-hover)">
      GitHub
      <CredentialAttention
        attention={{ text: "reconnect needed", tone: "error" }}
        settingsTab="integrations"
        title="Open Settings → Integrations to reconnect GitHub. Until then, commits are not pushed."
      />
    </Badge>
  );
}
