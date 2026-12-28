import fs from "node:fs";
import path from "node:path";

/** When a log in `dir` was last written, or null when there is none to read. */
export function newestLogMtime(dir: string | null): number | null {
  if (!dir) return null;
  try {
    let newest = 0;
    for (const entry of fs.readdirSync(dir)) {
      const { mtimeMs } = fs.statSync(path.join(dir, entry));
      if (mtimeMs > newest) newest = mtimeMs;
    }
    return newest > 0 ? newest : null;
  } catch {
    return null;
  }
}
