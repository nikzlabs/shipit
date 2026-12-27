import { runShim, type ShimIO } from "./shipit.js";

export interface MockResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
  timeoutMs?: number;
}

export interface ShimResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

type BrokerCall = (
  method: string,
  path: string,
  body: unknown,
  env: unknown,
  timeoutMs?: number,
) => Promise<MockResponse>;

type Timing = Parameters<typeof runShim>[4];

/** Runs the `shipit` shim with `call` as its broker, and collects what it printed. */
export async function captureShim(argv: string[], call: BrokerCall, timing?: Timing): Promise<ShimResult> {
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  const io: ShimIO = {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    exit: (code) => {
      exitCode = code;
      throw new Error("__shim_exit__");
    },
  };
  try {
    await runShim(argv, io, {}, call, timing);
  } catch (err) {
    if (err instanceof Error && err.message !== "__shim_exit__") throw err;
  }
  return { stdout, stderr, exitCode };
}

/**
 * Answers each "METHOD /path" from `responses`, with or without its query, and any other route
 * with 200 and `defaultBody`. `calls` is live, for a test that looks while the shim still runs.
 */
export function makeRunner(defaultBody: Record<string, unknown> = {}) {
  const calls: RecordedCall[] = [];

  async function run(
    argv: string[],
    responses: Record<string, MockResponse | (() => MockResponse | Promise<MockResponse>)> = {},
    timing?: Timing,
  ): Promise<ShimResult & { calls: RecordedCall[] }> {
    calls.length = 0;
    const result = await captureShim(argv, async (method, path, body, _env, timeoutMs) => {
      calls.push({ method, path, body, timeoutMs });
      const response = responses[`${method} ${path}`]
        ?? responses[`${method} ${path.split("?")[0]}`]
        ?? { status: 200, body: defaultBody };
      return typeof response === "function" ? response() : response;
    }, timing);
    return { ...result, calls: [...calls] };
  }

  return { run, calls };
}
