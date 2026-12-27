import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { TerminalController } from "./terminal-controller.js";
import type { TerminalProcess } from "./terminal.js";

it("starts one shell for two requests that both wait for the Node version", async () => {
  const routes = new Map<string, (request: { body: object }) => Promise<unknown>>();
  let created = 0;
  new TerminalController({
    createTerminal: () => {
      created++;
      return Object.assign(new EventEmitter(), { start: () => undefined }) as unknown as TerminalProcess;
    },
    workspaceDir: "/workspace",
    broadcast: () => undefined,
    hasBackpressure: () => false,
  }).registerRoutes({
    post: (url: string, handler: (request: { body: object }) => Promise<unknown>) => routes.set(url, handler),
  } as unknown as FastifyInstance);

  const start = routes.get("/terminal/start")!;
  expect(await Promise.all([start({ body: {} }), start({ body: {} })])).toEqual([
    { started: true },
    { started: true, existing: true },
  ]);
  expect(created).toBe(1);
});
