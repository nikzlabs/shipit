import type { AgentRegistry } from "../../shared/agent-registry.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import type { SessionManager } from "../sessions.js";
import type {
  PermissionMode,
  ImageAttachment,
  FileContextRef,
  UploadRef,
} from "../../shared/types.js";
import {
  validateImages,
  imageAttachmentRefusal,
  resolveFileAttachments,
  resolveUploadRefs,
} from "../validation.js";
import { modelSelectionOf } from "../session-agent-env.js";
import { graduateSession, type GraduateSessionDeps } from "./graduate-session.js";
import type { MaterializeRunnerOutcome } from "./materialize-runner.js";
import { ServiceError } from "./types.js";
import { prepareDispatch } from "../prepared-dispatch.js";
import { lastSteerSettled } from "../dispatch-steering.js";
import { nextSendOrder } from "../queue-identity.js";
import { acquireTurnClaimGate } from "../ws-handlers/turn-claim-gate.js";
import type { AgentInterfaceProvenance } from "../../shared/agent-interface-sdk/protocol.js";
import { agentAdmissionError } from "./agent-auth-gate.js";

const PERMISSION_MODES: ReadonlySet<PermissionMode> = new Set<PermissionMode>([
  "auto",
  "plan",
  "guarded",
]);

const MAX_TEXT_LEN = 50_000;
const MAX_ACTIVITY_LEN = 200;
const MAX_REQUEST_ID_LEN = 200;

export interface DispatchAgentMessageInput {
  text: string;
  agentInterface?: AgentInterfaceProvenance;
  activity?: string;
  permissionMode?: PermissionMode;
  images?: ImageAttachment[];
  files?: FileContextRef[];
  uploads?: UploadRef[];
  /**
   * docs/218 + docs/295 — the composer's per-send tick boxes, carried when the
   * USER clicked the thing that dispatched this (a ShipIt button beside that
   * composer) and by a message from an agent-built page (req 14). Absent for an
   * automatic dispatch — a CI auto-fix — which follows the global setting
   * (req 13), and `false` only ever SKIPS an action.
   */
  resetMergedBranch?: boolean;
  compactContext?: boolean;
  /** docs/322 — sent by the browser's own automation (the preview auto-fix), not by a click. */
  automatic?: boolean;
  /** docs/329-user-steers-every-turn req 3 — the user wrote this, in another program. */
  fromUser?: boolean;
  /** planning#691 — the id of the sender's optimistic bubble. */
  clientRequestId?: string;
}

export interface DispatchAgentMessageResult {
  ok: true;
  queued: boolean;
}

export interface DispatchAgentMessageDeps {
  runnerRegistry: SessionRunnerRegistry;
  agentRegistry: AgentRegistry;
  sessionManager: SessionManager;
  graduation: Omit<GraduateSessionDeps, "runnerRegistry" | "sessionManager">;
  warmSessionForRepo?: (repoUrl: string) => Promise<void>;
  /** Without this, sessions with no runner return 404. */
  wakeSession?: (sessionId: string) => Promise<MaterializeRunnerOutcome>;
}

export async function dispatchAgentMessage(
  deps: DispatchAgentMessageDeps,
  sessionId: string,
  input: DispatchAgentMessageInput,
): Promise<DispatchAgentMessageResult> {
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) throw new ServiceError(400, "Message text is required");
  if (text.length > MAX_TEXT_LEN) {
    throw new ServiceError(400, `Message text exceeds ${MAX_TEXT_LEN} characters`);
  }
  for (const [name, value] of [
    ["resetMergedBranch", input.resetMergedBranch],
    ["compactContext", input.compactContext],
    ["fromUser", input.fromUser],
  ] as const) {
    // A malformed value must be refused, not silently read as the default:
    // `"false"` is truthy, and quietly acting is the failure this whole feature
    // is about.
    if (value !== undefined && typeof value !== "boolean") {
      throw new ServiceError(400, `${name} must be a boolean`);
    }
  }
  if (input.activity !== undefined) {
    if (typeof input.activity !== "string") {
      throw new ServiceError(400, "Activity must be a string");
    }
    if (input.activity.length > MAX_ACTIVITY_LEN) {
      throw new ServiceError(400, `Activity exceeds ${MAX_ACTIVITY_LEN} characters`);
    }
  }
  if (input.clientRequestId !== undefined && (
    typeof input.clientRequestId !== "string" || input.clientRequestId.length > MAX_REQUEST_ID_LEN
  )) {
    throw new ServiceError(400, `requestId must be a string of at most ${MAX_REQUEST_ID_LEN} characters`);
  }
  if (input.permissionMode !== undefined && !PERMISSION_MODES.has(input.permissionMode)) {
    throw new ServiceError(400, `Unknown permission mode: ${input.permissionMode}`);
  }
  if (input.agentInterface !== undefined && (
    input.agentInterface.source !== "agent_interface_sdk"
    || (input.agentInterface.surface !== "preview" && input.agentInterface.surface !== "present")
  )) {
    throw new ServiceError(400, "Invalid agent interface provenance");
  }
  if (input.fromUser && (input.automatic || input.agentInterface !== undefined)) {
    throw new ServiceError(400, "fromUser cannot be combined with automatic or agentInterface");
  }
  if (input.images && input.images.length > 0) {
    const imageError = validateImages(input.images);
    if (imageError) throw new ServiceError(400, imageError);
  }
  {
    const session = deps.sessionManager.get(sessionId);
    const visionRefusal = imageAttachmentRefusal(
      session ? modelSelectionOf(session) : undefined,
      input.images,
      input.uploads,
    );
    if (visionRefusal) throw new ServiceError(400, visionRefusal);
  }

  if (!input.fromUser) return admitDispatch(deps, sessionId, input, text);
  // The gate of typed messages, taken before the first await: what the user sent first is
  // admitted first, also when its attachments take longer to check.
  const sendOrder = nextSendOrder();
  const release = await acquireTurnClaimGate(sessionId);
  try {
    return await admitDispatch(deps, sessionId, input, text, sendOrder);
  } finally {
    release();
  }
}

async function admitDispatch(
  deps: DispatchAgentMessageDeps,
  sessionId: string,
  input: DispatchAgentMessageInput,
  text: string,
  sendOrder?: number,
): Promise<DispatchAgentMessageResult> {
  let runner = deps.runnerRegistry.get(sessionId);
  if (!runner || runner.disposed) {
    if (!deps.wakeSession) throw new ServiceError(404, "Session is not active");
    const outcome = await deps.wakeSession(sessionId);
    if (outcome.status === "restore-failed") {
      throw new ServiceError(
        503,
        `Session workspace could not be restored: ${outcome.message}`,
      );
    }
    if (outcome.status !== "ready") throw new ServiceError(404, "Session is not active");
    runner = outcome.runner;
  }
  // Reject before side effects; dispatch repeats the check to cover races.
  runner.assertCanDispatch();

  const activeAgentId = runner.agentId;
  const refusal = agentAdmissionError(deps.agentRegistry, activeAgentId);
  if (refusal) {
    throw new ServiceError(401, refusal);
  }

  // Only a check: the turn resolves these again when it starts, so that it reads current content.
  if (input.files && input.files.length > 0) {
    const result = await resolveFileAttachments(input.files, runner.sessionDir);
    if (result.error) throw new ServiceError(400, result.error);
  }
  if (input.uploads && input.uploads.length > 0) {
    const uploadResult = await resolveUploadRefs(input.uploads, runner.sessionDir);
    if (uploadResult.error) throw new ServiceError(400, uploadResult.error);
  }

  // Graduate before dispatch so a new session cannot recycle this warm clone.
  const session = deps.sessionManager.get(sessionId);
  if (session?.warm) {
    graduateSession(
      { ...deps.graduation, sessionManager: deps.sessionManager, runnerRegistry: deps.runnerRegistry },
      { sessionId, userText: text, agentId: session.agentId ?? activeAgentId },
    );
    // This path bypasses claimSessionService, which normally refills the pool.
    if (session.remoteUrl && deps.warmSessionForRepo) {
      void deps.warmSessionForRepo(session.remoteUrl);
    }
  }

  if (input.fromUser) await lastSteerSettled(runner);

  const wasRunning = runner.running;
  runner.dispatch(prepareDispatch({
    text,
    agentInterface: input.agentInterface,
    activity: input.activity,
    images: input.images,
    files: input.files,
    uploads: input.uploads,
    permissionMode: input.permissionMode,
    execution: input.fromUser ? "interactive" : undefined,
    postTurn: undefined,
    automatic: input.automatic === true ? true : undefined,
    heldId: undefined,
    onTurnComplete: undefined,
    deliveryId: undefined,
    dictated: undefined,
    // docs/218 + docs/295 — a user-clicked dispatch and an agent-interface message
    // carry the composer's tick boxes; an automatic one omits them (req 13).
    resetMergedBranch: input.resetMergedBranch,
    compactContext: input.compactContext,
    silent: undefined,
    clientRequestId: input.clientRequestId,
    ...(sendOrder !== undefined ? { sendOrder } : {}),
  }));

  return { ok: true, queued: wasRunning };
}
