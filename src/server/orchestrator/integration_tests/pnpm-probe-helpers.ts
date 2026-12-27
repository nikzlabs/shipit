import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import path from "node:path";

export interface Artifact { tgz: Buffer; integrity: string }

/** A loopback registry with one package. `artifact` is read on each request, so a test can switch it. */
export async function startProbeRegistry(opts: {
  pkg: string; version: string; artifact: () => Artifact;
}): Promise<{ server: http.Server; registry: string }> {
  const { pkg, version, artifact } = opts;
  let registry = "";
  const server = http.createServer((req, res) => {
    const url = (req.url ?? "").split("?")[0];
    if (url === `/${pkg}`) {
      const body = Buffer.from(JSON.stringify({
        name: pkg,
        "dist-tags": { latest: version },
        // pnpm's minimum-release-age gate reads `time`; an old date keeps the probe installable.
        time: { created: "2020-01-01T00:00:00.000Z", modified: "2020-01-01T00:00:00.000Z", [version]: "2020-01-01T00:00:00.000Z" },
        versions: {
          [version]: {
            name: pkg,
            version,
            main: "index.js",
            dist: { tarball: `${registry}${pkg}/-/${pkg}-${version}.tgz`, integrity: artifact().integrity },
          },
        },
      }));
      res.writeHead(200, { "content-type": "application/json", "content-length": String(body.length) });
      res.end(body);
      return;
    }
    if (url === `/${pkg}/-/${pkg}-${version}.tgz`) {
      const { tgz } = artifact();
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(tgz.length) });
      res.end(tgz);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return { server, registry };
}

/** Creates `dir` with a manifest that depends on the probe package, and returns `dir`. */
export function writeProbeProject(dir: string, pkg: string, version: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: `probe-${path.basename(dir)}`, version: "1.0.0", dependencies: { [pkg]: version } }),
  );
  return dir;
}
