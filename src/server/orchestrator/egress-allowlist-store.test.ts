import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DatabaseManager } from "../shared/database.js";
import { EgressAllowlistStore, EGRESS_GLOBAL_SCOPE } from "./egress-allowlist-store.js";
import { normalizeHost } from "./egress-allowlist.js";

describe("EgressAllowlistStore", () => {
  let dbManager: DatabaseManager;
  let store: EgressAllowlistStore;

  beforeEach(() => {
    dbManager = new DatabaseManager(":memory:");
    store = new EgressAllowlistStore(dbManager);
  });

  afterEach(() => {
    dbManager.close();
  });

  describe("allowlist hosts", () => {
    it("adds, lists, and removes hosts per scope", () => {
      expect(store.addHost(EGRESS_GLOBAL_SCOPE, "api.example.com")).toBe(true);
      expect(store.addHost(EGRESS_GLOBAL_SCOPE, ".cdn.example.com")).toBe(true);
      expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual(["api.example.com", ".cdn.example.com"]);

      expect(store.removeHost(EGRESS_GLOBAL_SCOPE, "api.example.com")).toBe(true);
      expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual([".cdn.example.com"]);
    });

    it("normalizes case + trailing dot and preserves a leading dot (suffix)", () => {
      store.addHost(EGRESS_GLOBAL_SCOPE, "API.Example.Com.");
      store.addHost(EGRESS_GLOBAL_SCOPE, ".Sub.Example.com");
      expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual(["api.example.com", ".sub.example.com"]);
    });

    it("stores a host the settings read can address back, however many trailing dots it had", () => {
      // The settings read normalizes the stored row AGAIN on the way out
      // (`buildEffectiveAllowlist`), so a stripping pass that is not idempotent
      // advertises an address this store no longer holds
      // (docs/299-agent-settings-access plan.md, `normalizeHost`).
      store.addHost(EGRESS_GLOBAL_SCOPE, "review-example.test..");
      const [stored] = store.listHosts(EGRESS_GLOBAL_SCOPE);

      expect(stored).toBe(normalizeHost(stored!));
      expect(store.removeHost(EGRESS_GLOBAL_SCOPE, stored!)).toBe(true);
      expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual([]);
    });

    it("removes a row an older normalizer left un-normalized, by the address the read shows", () => {
      // Written before `normalizeHost` stripped every trailing dot. Nothing
      // migrates it, and every reader normalizes it again on the way out — so
      // removal has to match the row the advertised address names, not the
      // string that happens to be stored.
      dbManager.db
        .prepare("INSERT INTO egress_allowlist (scope, host, created_at) VALUES (?, ?, ?)")
        .run(EGRESS_GLOBAL_SCOPE, "legacy-example.test.", new Date().toISOString());
      const advertised = normalizeHost("legacy-example.test.");

      expect(store.removeHost(EGRESS_GLOBAL_SCOPE, advertised)).toBe(true);
      expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual([]);
    });

    it("is idempotent — re-adding a host returns false and does not duplicate", () => {
      expect(store.addHost(EGRESS_GLOBAL_SCOPE, "x.com")).toBe(true);
      expect(store.addHost(EGRESS_GLOBAL_SCOPE, "x.com")).toBe(false);
      expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual(["x.com"]);
    });

    it("rejects a blank host", () => {
      expect(store.addHost(EGRESS_GLOBAL_SCOPE, "   ")).toBe(false);
      expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual([]);
    });

    it("scopes hosts per session and merges global + session in effectiveHosts", () => {
      store.addHost(EGRESS_GLOBAL_SCOPE, "global.example.com");
      store.addHost("session-1", "session.example.com");
      store.addHost("session-2", "other.example.com");

      expect(store.listHosts("session-1")).toEqual(["session.example.com"]);
      expect(store.effectiveHosts("session-1")).toEqual(["global.example.com", "session.example.com"]);
      expect(store.effectiveHosts("session-1")).not.toContain("other.example.com");
    });

    it("de-dupes a host present in both global and session scope", () => {
      store.addHost(EGRESS_GLOBAL_SCOPE, "dup.example.com");
      store.addHost("session-1", "dup.example.com");
      expect(store.effectiveHosts("session-1")).toEqual(["dup.example.com"]);
    });
  });

  describe("containment toggle", () => {
    it("defaults the global switch to Contained (true) when unset — fail-secure", () => {
      expect(store.getGlobalEnabled()).toBe(true);
    });

    it("persists the global switch", () => {
      store.setGlobalEnabled(false);
      expect(store.getGlobalEnabled()).toBe(false);
      store.setGlobalEnabled(true);
      expect(store.getGlobalEnabled()).toBe(true);
    });

    it("returns null for an unset session override (inherit)", () => {
      expect(store.getSessionOverride("session-1")).toBeNull();
    });

    it("persists and clears a session override", () => {
      store.setSessionOverride("session-1", false);
      expect(store.getSessionOverride("session-1")).toBe(false);
      store.setSessionOverride("session-1", true);
      expect(store.getSessionOverride("session-1")).toBe(true);
      store.setSessionOverride("session-1", null);
      expect(store.getSessionOverride("session-1")).toBeNull();
    });
  });

  describe("resolveContained", () => {
    it("defaults to Contained (no global, no override)", () => {
      expect(store.resolveContained("session-1")).toBe(true);
    });

    it("inherits the global switch when there is no override", () => {
      store.setGlobalEnabled(false);
      expect(store.resolveContained("session-1")).toBe(false);
    });

    it("lets a session override win over the global switch in both directions", () => {
      store.setGlobalEnabled(false);
      store.setSessionOverride("session-1", true);
      expect(store.resolveContained("session-1")).toBe(true);

      store.setGlobalEnabled(true);
      store.setSessionOverride("session-2", false);
      expect(store.resolveContained("session-2")).toBe(false);
    });
  });

  describe("overridable built-in defaults", () => {
    it("suppresses + restores defaults, and effectiveBase reflects suppression", () => {
      const aDefault = store.effectiveBase()[0];
      expect(store.hasSuppressedDefaults()).toBe(false);
      expect(store.effectiveBase()).toContain(aDefault);

      expect(store.suppressDefault(aDefault)).toBe(true);
      expect(store.listSuppressedDefaults()).toContain(aDefault);
      expect(store.hasSuppressedDefaults()).toBe(true);
      expect(store.effectiveBase()).not.toContain(aDefault);

      expect(store.unsuppressDefault(aDefault)).toBe(true);
      expect(store.effectiveBase()).toContain(aDefault);
    });

    it("restoreDefaults clears every suppression", () => {
      const base = store.effectiveBase();
      store.suppressDefault(base[0]);
      store.suppressDefault(base[1]);
      expect(store.hasSuppressedDefaults()).toBe(true);
      store.restoreDefaults();
      expect(store.hasSuppressedDefaults()).toBe(false);
      expect(store.listSuppressedDefaults()).toEqual([]);
      expect(store.effectiveBase()).toContain(base[0]);
    });

    it("suppression lives in a reserved scope, never leaking into effectiveHosts", () => {
      store.suppressDefault(store.effectiveBase()[0]);
      store.addHost(EGRESS_GLOBAL_SCOPE, "user.example.com");
      expect(store.effectiveHosts("s1")).toEqual(["user.example.com"]);
    });
  });

  describe("clearSession", () => {
    it("drops the session's hosts + override but leaves global intact", () => {
      store.addHost(EGRESS_GLOBAL_SCOPE, "global.example.com");
      store.addHost("session-1", "session.example.com");
      store.setSessionOverride("session-1", false);

      store.clearSession("session-1");

      expect(store.listHosts("session-1")).toEqual([]);
      expect(store.getSessionOverride("session-1")).toBeNull();
      expect(store.listHosts(EGRESS_GLOBAL_SCOPE)).toEqual(["global.example.com"]);
    });
  });
});
