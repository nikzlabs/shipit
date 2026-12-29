import { describe, it, expect } from "vitest";
import { buildComposeAttachReplay, type ComposeReplaySource } from "./compose-attach-replay.js";
import type { ManagedService } from "./service-manager.js";
import type { SecretsStatusInternalSnapshot } from "./service-secrets-resolver.js";

const emptySnapshot: SecretsStatusInternalSnapshot = {
  declared: [],
  missingByService: {},
  missingRequired: [],
  agentNames: [],
  plugins: [],
  agentValues: {},
  projectAgentNames: [],
};

function makeSource(overrides: {
  startError?: string;
  services?: ManagedService[];
  secrets?: Partial<SecretsStatusInternalSnapshot>;
  secretsSynced?: boolean;
  startupComplete?: boolean;
} = {}): ComposeReplaySource {
  return {
    startError: overrides.startError,
    startupComplete: overrides.startupComplete ?? false,
    getServices: () => overrides.services ?? [],
    getSecretsSnapshot: () => ({ ...emptySnapshot, ...overrides.secrets }),
    secretsSynced: overrides.secretsSynced ?? overrides.secrets !== undefined,
  } as ComposeReplaySource;
}

describe("buildComposeAttachReplay", () => {
  it("replays declared secrets so a late viewer doesn't see them as custom", () => {
    const msgs = buildComposeAttachReplay(
      makeSource({
        secrets: {
          declared: [{ name: "STRIPE_KEY", required: true, services: ["api"] }],
          missingByService: { api: ["STRIPE_KEY"] },
          missingRequired: ["STRIPE_KEY"],
        },
      }),
      "s1",
    );

    const secrets = msgs.find((m) => m.type === "secrets_status");
    expect(secrets).toEqual({
      type: "secrets_status",
      sessionId: "s1",
      declared: [{ name: "STRIPE_KEY", required: true, services: ["api"] }],
      missingByService: { api: ["STRIPE_KEY"] },
      missingRequired: ["STRIPE_KEY"],
      plugins: [],
    });
  });

  it("never puts resolved secret values on the wire", () => {
    const msgs = buildComposeAttachReplay(
      makeSource({
        secrets: {
          declared: [{ name: "DATABASE_URL", agent: true, services: ["db"] }],
          agentNames: ["DATABASE_URL"],
          agentValues: { DATABASE_URL: "postgres://user:hunter2@db/app" },
          projectAgentNames: [],
        },
      }),
      "s1",
    );

    expect(JSON.stringify(msgs)).not.toContain("hunter2");
    const secrets = msgs.find((m) => m.type === "secrets_status");
    expect(secrets).not.toHaveProperty("agentValues");
    expect(secrets).not.toHaveProperty("agentNames");
  });

  it("replays a secrets snapshot that is missing-required only (nothing declared yet)", () => {
    const msgs = buildComposeAttachReplay(
      makeSource({ secrets: { missingRequired: ["API_KEY"] } }),
      "s1",
    );
    expect(msgs.map((m) => m.type)).toEqual(["secrets_status"]);
  });

  it("replays an empty declared list once a sync has run", () => {
    const msgs = buildComposeAttachReplay(makeSource({ secrets: {} }), "s1");
    expect(msgs).toEqual([
      {
        type: "secrets_status",
        sessionId: "s1",
        declared: [],
        missingByService: {},
        missingRequired: [],
        plugins: [],
      },
    ]);
  });

  it("sends nothing when the manager has no state to replay", () => {
    expect(buildComposeAttachReplay(makeSource(), "s1")).toEqual([]);
  });

  it("sends an empty list after a finished start, so the viewer drops the services it kept", () => {
    expect(buildComposeAttachReplay(makeSource({ startupComplete: true }), "s1")).toEqual([
      { type: "service_list", sessionId: "s1", services: [] },
    ]);
  });

  it("orders compose_error after service_list so it isn't swallowed", () => {
    const msgs = buildComposeAttachReplay(
      makeSource({
        startError: "compose up failed",
        services: [
          { name: "web", status: "running", port: 3000, preview: "auto" } as ManagedService,
        ],
        secrets: { declared: [{ name: "STRIPE_KEY", services: ["web"] }] },
      }),
      "s1",
    );
    expect(msgs.map((m) => m.type)).toEqual([
      "service_list",
      "compose_error",
      "secrets_status",
    ]);
  });

  it("sends an empty list before a start error, to clear an old \"not configured\"", () => {
    expect(buildComposeAttachReplay(makeSource({ startError: "no such file" }), "s1")).toEqual([
      { type: "service_list", sessionId: "s1", services: [] },
      { type: "compose_error", sessionId: "s1", message: "no such file" },
    ]);
  });

  it("omits the service list when no services are known yet", () => {
    const msgs = buildComposeAttachReplay(
      makeSource({ secrets: { declared: [{ name: "K", services: ["web"] }] } }),
      "s1",
    );
    expect(msgs.map((m) => m.type)).toEqual(["secrets_status"]);
  });
});
