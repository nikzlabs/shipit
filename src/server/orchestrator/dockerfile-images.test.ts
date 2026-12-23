import { describe, expect, it } from "vitest";
import { dockerfileImages } from "./dockerfile-images.js";
import { familiarName } from "./image-refs.js";

const bases = (text: string, args?: Record<string, string>): string[] => dockerfileImages(text, args).bases.map(({ ref }) => familiarName(ref));

describe("dockerfileImages", () => {
  it("finds each image that a stage, a copy and a mount take from", () => {
    expect(bases([
      "FROM --platform=linux/amd64 node:24 AS Build",
      "RUN --mount=type=bind,from=tools:1,target=/t --mount=type=cache,target=/c make",
      "FROM build AS test",
      "FROM scratch",
      "COPY --chown=1:1 --from=build /a /a",
      "COPY --from=0 /b /b",
      "COPY --from=nginx:alpine /etc/nginx /etc/nginx",
    ].join("\n"))).toEqual(["node:24", "tools:1", "nginx:alpine"]);
  });

  it("takes for BuildKit only the stages that the target needs", () => {
    const text = [
      "FROM a AS deps", "FROM b AS unused", "COPY --from=x / /", "FROM deps AS Dev", "RUN --mount=from=c true", "FROM dev", "COPY --from=0 / /", "FROM d",
    ].join("\n");
    const needed = (target?: string) => dockerfileImages(text, {}, undefined, target === undefined ? {} : { target }).bases.map(({ ref }) => ref.path.replace("library/", ""));
    expect(needed()).toEqual(["d"]);
    expect(needed("dev")).toEqual(["a", "c"]);
    expect(needed("3")).toEqual(["a", "c"]);
    expect(needed("UNUSED")).toEqual(["b", "x"]);
    // The builder reports a stage that is not there.
    expect(needed("absent")).toEqual(["a", "b", "x", "c", "d"]);
    expect(bases(text)).toEqual(["a:latest", "b:latest", "x:latest", "c:latest", "d:latest"]);
  });

  it("ignores a name it cannot work out in a stage that BuildKit does not run", () => {
    const text = `FROM a AS dev\nFROM \${X#y}\nCOPY --from=b / /`;
    const read = (target?: string) => {
      const { bases: found, incomplete } = dockerfileImages(text, {}, undefined, target ? { target } : {});
      return { found: found.map(({ ref }) => ref.path.replace("library/", "")), incomplete };
    };
    expect(read("dev")).toEqual({ found: ["a"], incomplete: false });
    expect(read()).toEqual({ found: ["a", "b"], incomplete: true });
  });

  it("fills in the arguments before the first stage, and lets a build argument decide", () => {
    const text = ["ARG BASE=node TAG=24", "ARG OTHER", 'ARG FULL="$BASE:$TAG"', "FROM $FULL", "ARG TAG=99", `FROM \${OTHER:-alpine}:\${TAG}`].join("\n");
    expect(bases(text)).toEqual(["node:24", "alpine:24"]);
    expect(bases(text, { TAG: "22", OTHER: "busybox" })).toEqual(["node:22", "busybox:22"]);
  });

  it("leaves out a name it cannot work out, and says so", () => {
    expect(dockerfileImages("FROM --platform=$BUILDPLATFORM node").incomplete).toBe(false);
    expect(dockerfileImages(`FROM \${A#x}`).incomplete).toBe(true);
    expect(bases(`FROM \${A#x}\nFROM node`)).toEqual(["node:latest"]);
    expect(dockerfileImages("FROM [::1]:5000/x").incomplete).toBe(true);
  });

  it("takes an argument without a value as empty, as the builder does", () => {
    expect(bases(`ARG PREFIX\nFROM \${PREFIX}alpine:3`)).toEqual(["alpine:3"]);
    expect(dockerfileImages("FROM $NOPE").incomplete).toBe(false);
  });

  it("reads quoted names, and the platform a stage asks for", () => {
    expect(bases("FROM 'a'\nCOPY --from=\"b:1\" / /")).toEqual(["a:latest", "b:1"]);
    const { bases: found } = dockerfileImages("FROM --platform=linux/arm64 a\nFROM b\nCOPY --from=c / /", {}, "linux/s390x");
    expect(found.map((base) => base.platform)).toEqual(["linux/arm64", "linux/s390x", "linux/s390x"]);
    expect(dockerfileImages("FROM a").bases[0].platform).toBeUndefined();
  });

  it("fills in the platform", () => {
    const found = (platform: string) => dockerfileImages("FROM app-$TARGETOS-$TARGETARCH$TARGETVARIANT", {}, platform).bases.map(({ ref }) => familiarName(ref));
    expect(found("linux/amd64")).toEqual(["app-linux-amd64:latest"]);
    expect(found("linux/arm/v7")).toEqual(["app-linux-armv7:latest"]);
  });

  it("does not take a quoted << for a here-document, nor one without an end", () => {
    expect(bases("FROM a\nRUN echo '<<EOF' \"<<TWO\"\nFROM b\nRUN echo $((1<<X))\nFROM c\nRUN cat <<'END' > /x\nFROM no\nEND\nFROM d")).toEqual([
      "a:latest", "b:latest", "c:latest", "d:latest",
    ]);
  });

  it("does not read a command, a comment or a here-document as an instruction", () => {
    expect(bases([
      "# escape=\\",
      "# FROM commented",
      "FROM node \\",
      "  # inside",
      "  AS build",
      "RUN echo --mount=from=no \\",
      "  FROM no",
      "RUN <<EOF",
      "FROM no",
      "EOF",
      "COPY <<-ONE <<TWO /x/",
      "\tFROM no",
      "\tONE",
      "FROM no",
      "TWO",
      "FROM build",
      "FROM last",
    ].join("\r\n"))).toEqual(["node:latest", "last:latest"]);
  });

  it("joins a continued line as the builder does", () => {
    expect(bases("FROM node:2\\\n4-slim")).toEqual(["node:24-slim"]);
  });

  it("reads the escape and syntax directives", () => {
    const { bases: found, syntax } = dockerfileImages("# syntax=docker/dockerfile:1\n# escape=`\nFROM node `\n AS a\nFROM a");
    expect(found.map(({ ref }) => familiarName(ref))).toEqual(["node:latest"]);
    expect(familiarName(syntax!)).toBe("docker/dockerfile:1");
    expect(dockerfileImages("FROM a\n# syntax=late").syntax).toBeUndefined();
  });
});
