import { execFileSync, spawn } from "node:child_process";

/**
 * Makes a FIFO at `target` and measures how long `run` takes. A process opens and closes both ends
 * after two seconds, so code that waits on the FIFO fails the test instead of hanging the test worker.
 */
export async function msWithFifoAt(target: string, run: () => unknown): Promise<number> {
  execFileSync("mkfifo", [target]);
  const release = spawn(
    "sh",
    ["-c", 'sleep 2; for i in $(seq 30); do exec 3<>"$1"; sleep 0.2; exec 3>&-; sleep 0.1; done', "sh", target],
    { stdio: "ignore", detached: true },
  );
  const start = Date.now();
  try {
    await run();
    return Date.now() - start;
  } finally {
    if (release.pid !== undefined) {
      try {
        process.kill(-release.pid, "SIGKILL");
      } catch {
        // It has ended.
      }
    }
  }
}

export const FIFO_WAIT_MS = 1_500;
