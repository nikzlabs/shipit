import os from "node:os";

/** Node gives no exit code for a process that a signal killed; the shell's 128+n form keeps the cause. */
export function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return signal ? 128 + os.constants.signals[signal] : 1;
}
