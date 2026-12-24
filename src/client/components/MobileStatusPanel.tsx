import type { ReactNode } from "react";
import type { DockerMemoryStats, HostCpuStats, SubscriptionLimitsMap } from "../../server/shared/types.js";
import { DockerMemoryBadge } from "./DockerMemoryBadge.js";
import { GitHubStatusBadge } from "./GitHubStatusBadge.js";
import { HostCpuBadge } from "./HostCpuBadge.js";
import { SubscriptionLimitsBadge, useSubscriptionPillCount } from "./SubscriptionLimitsBadge.js";
import { UptimeBadge } from "./UptimeBadge.js";
import { useGitHubDisconnected } from "../utils/github-connection.js";

interface MobileStatusPanelProps {
  subscriptionLimits: SubscriptionLimitsMap;
  dockerMemory: DockerMemoryStats | null;
  hostCpu: HostCpuStats | null;
  processStartedAt: number | null;
}

export function MobileStatusPanel({ subscriptionLimits, dockerMemory, hostCpu, processStartedAt }: MobileStatusPanelProps) {

  const hasSubscription = useSubscriptionPillCount(subscriptionLimits) > 0;
  const githubDisconnected = useGitHubDisconnected();
  const hasMemoryLimit = dockerMemory && dockerMemory.totalBytes > 0;

  return (
    <div className="flex flex-col items-stretch gap-3 min-w-[200px]">
      {githubDisconnected && (
        <Section label="Integrations">
          <GitHubStatusBadge />
        </Section>
      )}
      {hasSubscription && (
        <Section label="Subscription">
          <div className="flex flex-col items-start gap-2 max-w-full">
            <SubscriptionLimitsBadge limits={subscriptionLimits} autoRefresh stacked />
          </div>
        </Section>
      )}
      {processStartedAt !== null && (
        <Section label="Uptime">
          <UptimeBadge processStartedAt={processStartedAt} />
          <Caption>Started {new Date(processStartedAt).toLocaleString()}</Caption>
        </Section>
      )}
      {hostCpu && (
        <Section label="Machine CPU">
          <HostCpuBadge stats={hostCpu} />
        </Section>
      )}
      {dockerMemory && (
        <Section label="Docker memory">
          <DockerMemoryBadge stats={dockerMemory} />
          {hasMemoryLimit && (
            <Caption>
              {Math.round((dockerMemory.usedBytes / dockerMemory.totalBytes) * 100)}% used
            </Caption>
          )}
        </Section>
      )}
    </div>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="flex flex-col items-start gap-1">
      <span className="text-[10px] uppercase tracking-wide text-(--color-text-tertiary) font-semibold">
        {label}
      </span>
      {children}
    </section>
  );
}

function Caption({ children }: { children: ReactNode }) {
  return <span className="text-[11px] text-(--color-text-secondary)">{children}</span>;
}
