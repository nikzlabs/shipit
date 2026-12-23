import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalName, familiarName, parseImageRef } from "./image-refs.js";
import { SessionImages, type SessionImagesOptions } from "./session-images.js";

/** Docker's image store as far as image isolation uses it: names that point to ids. */
export class FakeImageStore {
  /** By canonical name. */
  readonly names = new Map<string, string>();
  /** Names a container uses, which Docker refuses to remove. */
  readonly inUse = new Set<string>();

  static id(content: string): string {
    return `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;
  }

  set(name: string, content: string): string {
    const id = FakeImageStore.id(content);
    this.names.set(canonicalName(parseImageRef(name)!), id);
    return id;
  }

  find(raw: string): { Id: string; RepoTags: string[]; RepoDigests: string[] } | undefined {
    const ref = parseImageRef(raw);
    const hex = raw.replace(/^sha256:/, "");
    const id = (ref && this.names.get(canonicalName(ref)))
      ?? (/^[a-f0-9]+$/.test(hex) ? [...this.names.values()].find((value) => value.startsWith(`sha256:${hex}`)) : undefined);
    return id === undefined ? undefined : { Id: id, ...this.namesOf(id) };
  }

  private namesOf(id: string): { RepoTags: string[]; RepoDigests: string[] } {
    const names = [...this.names].filter(([, value]) => value === id).map(([name]) => familiarName(parseImageRef(name)!));
    return { RepoTags: names.filter((name) => !name.includes("@")), RepoDigests: names.filter((name) => name.includes("@")) };
  }

  list(): { Id: string; RepoTags: string[]; RepoDigests: string[] }[] {
    return [...new Set(this.names.values())].map((id) => ({ Id: id, ...this.namesOf(id) }));
  }

  docker(): SessionImagesOptions["docker"] {
    const fail = (statusCode: number): Promise<never> => Promise.reject(Object.assign(new Error(`status ${statusCode}`), { statusCode }));
    return {
      getImage: (ref: string) => ({
        inspect: () => { const image = this.find(ref); return image ? Promise.resolve(image) : fail(404); },
        remove: () => {
          const name = canonicalName(parseImageRef(ref)!);
          if (this.inUse.has(name)) return fail(409);
          return this.names.delete(name) ? Promise.resolve([]) : fail(404);
        },
      }),
      listImages: () => Promise.resolve(this.list()),
    } as unknown as SessionImagesOptions["docker"];
  }
}

export function testSessionImages(store: FakeImageStore, dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-images-"))): SessionImages {
  return new SessionImages({ docker: store.docker(), dir });
}

/** A public image that ShipIt saw come from its registry. */
export async function addPulled(store: FakeImageStore, images: SessionImages, name: string, content = `registry ${name}`): Promise<string> {
  const id = store.set(name, content);
  await images.recordPulled(parseImageRef(name)!);
  return id;
}
