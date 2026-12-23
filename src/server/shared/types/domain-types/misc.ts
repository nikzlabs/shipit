// Local runs real behavior without Docker; it is not isTestMode.
export type RuntimeMode = "containerized" | "local";

export interface DocEntry {
  path: string;
  /** The `issue:` pointers as written; absent when the doc has none. */
  issues?: string[];
  title: string;
  description?: string;
  /** Display only: checkout rewrites mtimes, so this cannot identify session changes. */
  modifiedAt?: string;
  changedInSession?: boolean;
  /** From the sibling checklist for plans, otherwise the checklist's own items. */
  checklist?: { total: number; done: number };
}

export interface ProjectTemplate {
  id: string;
  name: string;
  description: string;
  category: "frontend" | "fullstack" | "backend" | "utility";
  icon: string;
  files: Record<string, string>;
}

export interface SecretRequirement {
  name: string;
  description?: string;
  required?: boolean;
  agent?: boolean;
  /** Unknown platform sources fall through to user-saved secrets. */
  source?: string;
}

export interface DockerMemoryStats {
  usedBytes: number;
  /** Zero means unlimited. */
  totalBytes: number;
  /** Client denominator: user budget clamped to host, or host total when unset. */
  budgetBytes?: number;
  warnAtBytes?: number;
  evictAtBytes?: number;
  bySession?: Record<string, SessionMemoryUsage>;
}

export interface SessionMemoryUsage {
  agentBytes: number;
  serviceBytes: number;
}

export interface HostCpuStats {
  /** 0–100 across all cores together: 100 means every core is busy. */
  usedPercent: number;
  cores: number;
}

export type ReleaseChannel = "stable" | "edge";

export interface VersionInfo {
  channel: ReleaseChannel;
  version: string;
  commit?: string;
  /** Checkout HEAD differs from the running image's commit, indicating an incomplete update. */
  mismatch?: boolean;
}

export interface SystemInfo {
  /** Epoch milliseconds. */
  processStartedAt: number;
  buildId?: string;
  version?: VersionInfo;
  updateMode?: "managed" | "manual";
}

/** What the background update check tells viewers (docs/304). */
export interface UpdateNotice {
  /** A newer version on this channel; never true for a downgrade. */
  available: boolean;
  latestVersion: string;
  dismissed: boolean;
}

/** Https over Tailscale needs the user (docs/353-tailnet-https-previews). */
export type HttpsNotice = {
  name: string;
  /** What failed on the server, in its words; can be empty. */
  reason: string;
} & (
  | { problem: "address" }
  | { problem: "certificate"; endsAt: string }
);

/** Persisted form. Discarded whole once `anchor` stops matching the running build. */
export interface UpdateNoticeRecord {
  /** The running build the rest of this record describes. */
  anchor: string;
  /** ISO; last check that succeeded. */
  lastCheckedAt?: string;
  /** ISO; last check attempted, successful or not — the failure backoff reads this. */
  lastAttemptAt?: string;
  dismissed?: boolean;
  result?: Omit<UpdateNotice, "dismissed">;
}

export interface HostContainerInfo {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  /** Unix seconds. */
  createdAt: number;
  sessionId?: string;
  sessionTitle?: string;
  agentRunning?: boolean;
}

export interface HostOverview {
  generatedAt: string;
  dockerAvailable: boolean;
  totals: { containers: number; running: number };
  containers: HostContainerInfo[];
}
