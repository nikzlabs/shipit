/**
 * planning#575 — the decision between queueing a message and running it as its
 * own turn spans awaits, so two sends could both see an idle session. This gate
 * serialises that region per session. Order is fixed when `acquire` is CALLED,
 * not when its promise settles, so messages decide in the order they arrived.
 *
 * The caller releases in a `finally`: a missed release blocks the session's
 * later sends.
 *
 * Deliberately not deadline-bounded. A holder can only keep the gate while one
 * of its own awaits is pending, and a timeout that let the next message through
 * would reopen the exact window this closes.
 */
const chains = new Map<string, Promise<void>>();

/**
 * Wait for the gate on `key`, then own it until the returned function is called.
 * Calling it more than once is harmless.
 */
export function acquireTurnClaimGate(key: string): Promise<() => void> {
  const previous = chains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  // Set before returning: this is what fixes the order at call time.
  const mine = (async () => { await previous; await held; })();
  chains.set(key, mine);
  void (async () => {
    await mine;
    // Last holder out drops the key, so the map does not keep a settled promise
    // per session for the life of the process.
    if (chains.get(key) === mine) chains.delete(key);
  })();
  return (async () => { await previous; return release; })();
}

/** How many sessions currently have a holder or a waiter. Asserted against leaks. */
export function turnClaimGateKeyCount(): number {
  return chains.size;
}
