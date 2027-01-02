import type {
  AgentDispatchOptions,
  QueuedMessage,
} from "./session-runner.js";
import type { TurnOutcome, TurnSettlement } from "./turn-settlement.js";
import type {
  ImageAttachment,
  FileContextRef,
  UploadRef,
  PermissionMode,
} from "../shared/types.js";
import type { AgentInterfaceProvenance } from "../shared/agent-interface-sdk/protocol.js";

// The private brand prevents drains from rebuilding options and silently dropping fields.
declare const PREPARED: unique symbol;

export type PreparedDispatch = AgentDispatchOptions & { readonly [PREPARED]: true };

// Write fields explicitly: homomorphic mapped types with -? remove undefined.
export interface AgentDispatchInit {
  text: string;
  agentInterface: AgentInterfaceProvenance | undefined;
  messageOrigin?: AgentDispatchOptions["messageOrigin"];
  execution: "interactive" | "dispatched" | undefined;
  activity: string | undefined;
  images: ImageAttachment[] | undefined;
  files: FileContextRef[] | undefined;
  uploads: UploadRef[] | undefined;
  permissionMode: PermissionMode | undefined;
  postTurn: "commit-push" | "none" | undefined;
  automatic: boolean | undefined;
  fromShipIt?: boolean;
  ciAutoFix?: boolean;
  heldId: number | undefined;
  onTurnComplete: ((outcome: TurnOutcome) => void) | undefined;
  deliveryId: string | undefined;
  dictated: boolean | undefined;
  resetMergedBranch: boolean | undefined;
  compactContext: boolean | undefined;
  silent: boolean | undefined;
  bestEffortSteer?: boolean;
  unattended?: boolean;
  promptShown?: boolean;
  clientRequestId?: string;
  sendOrder?: number;
  steeredDispatch?: boolean;
  uploadPaths?: string[];
}

type AssertNever<T extends never> = T;

export type _InitCoversEveryDispatchField = AssertNever<
  Exclude<keyof AgentDispatchOptions, keyof AgentDispatchInit>
>;
export type _InitHasNoExtraFields = AssertNever<
  Exclude<keyof AgentDispatchInit, keyof AgentDispatchOptions>
>;

const DISPATCH_FIELDS: Record<keyof AgentDispatchOptions, true> = {
  text: true,
  agentInterface: true,
  messageOrigin: true,
  execution: true,
  activity: true,
  images: true,
  files: true,
  uploads: true,
  permissionMode: true,
  postTurn: true,
  automatic: true,
  fromShipIt: true,
  ciAutoFix: true,
  heldId: true,
  onTurnComplete: true,
  deliveryId: true,
  dictated: true,
  resetMergedBranch: true,
  compactContext: true,
  silent: true,
  bestEffortSteer: true,
  unattended: true,
  promptShown: true,
  clientRequestId: true,
  sendOrder: true,
  steeredDispatch: true,
  uploadPaths: true,
};

const DISPATCH_FIELD_KEYS = Object.keys(DISPATCH_FIELDS) as (keyof AgentDispatchOptions)[];

/**
 * docs/322 req 10 — a page or another agent can also send automatic text; the latter only in a
 * turn that was held before the inbox existed.
 */
export function isFromShipIt(
  message: Pick<AgentDispatchOptions, "fromShipIt" | "automatic" | "agentInterface" | "messageOrigin">,
): boolean {
  return message.fromShipIt === true
    || (message.automatic === true && !message.agentInterface && !message.messageOrigin);
}

function pickDispatchFields(source: AgentDispatchOptions): PreparedDispatch {
  const opts: AgentDispatchOptions = { text: source.text };
  const sink = opts as unknown as Record<string, unknown>;
  for (const key of DISPATCH_FIELD_KEYS) {
    if (key === "text") continue;
    const value = source[key];
    if (value !== undefined) sink[key] = value;
  }
  if (isFromShipIt(opts)) opts.fromShipIt = true;
  return opts as PreparedDispatch;
}

export function prepareDispatch(init: AgentDispatchInit): PreparedDispatch {
  return pickDispatchFields(init);
}

export function queuedMessageToDispatchOptions(next: QueuedMessage): PreparedDispatch {
  return pickDispatchFields(next);
}

export function withSettlement(
  opts: PreparedDispatch,
  settlement: TurnSettlement,
): PreparedDispatch {
  const original = opts.onTurnComplete;
  const chained: PreparedDispatch = {
    ...opts,
    onTurnComplete: (outcome: TurnOutcome) => {
      // A caller's exception must not strand consumers awaiting settlement.
      try {
        original?.(outcome);
      } finally {
        settlement.settle(outcome);
      }
    },
  };
  return chained;
}
