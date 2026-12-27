import fs from "node:fs";
import { expect, it } from "vitest";
import { buildPageSdk, PAGE_SDK_FILE } from "./build-page-sdk.js";

it("the shipped page SDK matches bootstrap.ts (run `npx tsx scripts/build-page-sdk.ts`)", () => {
  expect(fs.readFileSync(PAGE_SDK_FILE, "utf-8")).toBe(buildPageSdk());
});
