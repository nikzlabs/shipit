import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const chokidar = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock("chokidar", () => ({ default: chokidar }));

import { FileWatcher } from "./file-watcher.js";

let source: EventEmitter & { close: () => Promise<void> };
let watcher: FileWatcher;
let reports: { at: number; paths: string[] }[];

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  source = Object.assign(new EventEmitter(), { close: () => Promise.resolve() });
  chokidar.watch.mockReturnValue(source);
  watcher = new FileWatcher(300, 3_000);
  reports = [];
  watcher.on("changes", (paths: string[]) => reports.push({ at: Date.now(), paths }));
  watcher.start("/w");
});

afterEach(() => {
  watcher.stop();
  vi.useRealTimers();
});

it("reports at the limit while a program never stops writing, and starts a new wait after it", () => {
  source.emit("change", "/w/docker-compose.yml");
  for (let t = 0; t < 7_000; t += 100) {
    source.emit("change", "/w/busy.log");
    vi.advanceTimersByTime(100);
  }
  expect(reports[0]).toEqual({ at: 3_000, paths: ["docker-compose.yml", "busy.log"] });
  expect(reports).toHaveLength(2);
  // Only a report that names the Compose file reconciles the services.
  expect(reports[1].paths).toEqual(["busy.log"]);
});

it("still waits for a quiet moment after a short burst", () => {
  for (let i = 0; i < 5; i++) {
    source.emit("add", `/w/${i}`);
    vi.advanceTimersByTime(200);
  }
  expect(reports).toEqual([]);
  vi.advanceTimersByTime(100);
  expect(reports).toEqual([{ at: 1_100, paths: ["0", "1", "2", "3", "4"] }]);
});

it("reports nothing after stop, and starts the wait afresh", () => {
  source.emit("change", "/w/a");
  vi.advanceTimersByTime(100);
  watcher.stop();
  vi.advanceTimersByTime(10_000);
  expect(reports).toEqual([]);
  watcher.start("/w");
  source.emit("change", "/w/b");
  vi.advanceTimersByTime(299);
  expect(reports).toEqual([]);
});
