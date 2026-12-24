// eslint-disable-next-line no-restricted-imports -- useEffect: timer with cleanup on unmount
import { useCallback, useEffect, useState } from "react";

/** True for `timeout` ms after the last `markCopied`. No timer outlives the component. */
export function useCopiedFlag(timeout: number): [copied: boolean, markCopied: () => void] {
  const [lastCopy, setLastCopy] = useState<object | null>(null);
  // eslint-disable-next-line no-restricted-syntax -- timer with cleanup on unmount
  useEffect(() => {
    if (!lastCopy) return;
    const timer = setTimeout(() => setLastCopy(null), timeout);
    return () => clearTimeout(timer);
  }, [lastCopy, timeout]);
  // A new object each time, so a second copy starts the time again.
  const markCopied = useCallback(() => setLastCopy({}), []);
  return [lastCopy !== null, markCopied];
}
