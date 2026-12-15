import type { WsTerminalReconnecting } from "../../../server/shared/types.js";
import type { Handler } from "./types.js";

const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

/**
 * A successful reconnect replays the buffer behind a terminal reset, which wipes these lines.
 * The server sends one more message with attempt > maxAttempts when it gives up, then terminal_exit.
 */
export function terminalReconnectingText(data: WsTerminalReconnecting): string {
  const line = data.attempt > data.maxAttempts
    ? `${RED}[ShipIt] Could not reconnect to the session. This shell has stopped.${RESET}`
    : `${YELLOW}[ShipIt] Lost the connection to the session. Reconnecting (try ${data.attempt} of ${data.maxAttempts})…${RESET}`;
  return `\r\n${line}`;
}

export const handleTerminalReconnecting: Handler<WsTerminalReconnecting> = (ctx, data) => {
  ctx.terminalRef.current?.write(terminalReconnectingText(data));
};
