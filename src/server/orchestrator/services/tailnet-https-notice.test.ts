import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readHttpsNotice } from "./tailnet-https-notice.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2027-01-01T00:00:00Z");

describe("readHttpsNotice", () => {
  let dir: string;
  const write = (status: unknown) =>
    { fs.writeFileSync(path.join(dir, "status.json"), typeof status === "string" ? status : JSON.stringify(status)); };
  const certificate = (lifetimeDays: number, daysLeft: number, extra: object = {}) => ({
    name: "alice.yourteam.dedyn.io",
    notBefore: new Date(NOW + (daysLeft - lifetimeDays) * DAY).toISOString(),
    notAfter: new Date(NOW + daysLeft * DAY).toISOString(),
    certificateError: "",
    addressError: "",
    ...extra,
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "https-notice-"));
    process.env.SHIPIT_TAILNET_HTTPS_STATUS_FILE = path.join(dir, "status.json");
  });
  afterEach(() => {
    delete process.env.SHIPIT_TAILNET_HTTPS_STATUS_FILE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("says nothing on an install without the setup, or with an unreadable file", async () => {
    expect(await readHttpsNotice(NOW)).toBeNull();
    write("{");
    expect(await readHttpsNotice(NOW)).toBeNull();
  });

  // 90 days today, 64 from February 2027, 45 from February 2028.
  it.each([[90, 26], [64, 19], [45, 13]])(
    "warns for a %i-day certificate with %i days left, not while a renewal can still be due",
    async (lifetime, left) => {
      write(certificate(lifetime, left, { certificateError: "no answer" }));
      expect(await readHttpsNotice(NOW)).toMatchObject({ problem: "certificate", reason: "no answer" });
      write(certificate(lifetime, lifetime / 3));
      expect(await readHttpsNotice(NOW)).toBeNull();
    },
  );

  it("warns when the service is gone and nothing records an error any more", async () => {
    write(certificate(90, -2));
    expect(await readHttpsNotice(NOW)).toMatchObject({ problem: "certificate", reason: "" });
  });

  it("reports a name that leads elsewhere at once", async () => {
    write(certificate(90, 80, { addressError: "taken" }));
    expect(await readHttpsNotice(NOW)).toEqual({
      problem: "address", name: "alice.yourteam.dedyn.io", reason: "taken",
    });
  });
});
