import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { findReservedImage, shipitImages } from "./reserved-images.js";

const REPO_ROOT = new URL("../../../", import.meta.url);

describe("shipitImages", () => {
  it.each(["deployment/vps/docker-compose.yml", "docker/local/prod/compose.yml", "docker/local/dev/compose.yml"])(
    "reserves every image %s builds, the orchestrator's included", (file) => {
      const stack = parseYaml(fs.readFileSync(new URL(file, REPO_ROOT), "utf-8")) as {
        name: string;
        services: Record<string, { image?: string; build?: unknown; environment?: string[] }>;
      };
      const settings = (stack.services.shipit.environment ?? []).map((entry) => entry.split("=", 2));
      const reserved = shipitImages(Object.fromEntries(settings) as NodeJS.ProcessEnv);

      const built = Object.entries(stack.services).filter(([, svc]) => svc.build);
      expect(built.map(([name]) => name)).toContain("shipit");
      for (const [name, svc] of built) {
        // Compose's own name for an image that the file does not name.
        const image = svc.image ?? `${stack.name}-${name}`;
        expect(findReservedImage([image], reserved), image).toBe(image);
      }
    },
  );
});
