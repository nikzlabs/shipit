import type { LoginIntegrationId } from "../../catalogue/types.js";

/** Stops this session's turn; the sign-in URL follows on global SSE. */
export interface WsAuthRequired {
  type: "auth_required";
}

export type AgentAuthPendingDetails =
  | {
      kind: "code-paste-url";
      verificationUri: string;
    }
  | {
      kind: "device-code";
      verificationUri: string;
      userCode: string;
      expiresInSec: number;
    };

export type AgentAuthPhase =
  | "starting"
  | "waiting_for_cli"
  | "skipping_setup"
  | "waiting_for_url"
  | "waiting_for_code"
  | "checking_credentials"
  | "complete"
  | "failed";

export interface WsAgentAuthLog {
  type: "agent_auth_log";
  loginId: LoginIntegrationId;
  accountId?: string;
  attemptId: string;
  timestamp: string;
  level: "debug" | "info" | "warn" | "error";
  source: "shipit" | "cli_stdout" | "cli_stderr" | "cli_control";
  message: string;
}
