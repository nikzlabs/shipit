import type { CredentialStore } from "../credential-store.js";
import { ServiceError } from "./types.js";
import { requireSaved } from "./require-saved.js";
import {
  getVoiceAdapters,
  cleanTranscript,
  stripForTts,
  ttsCacheKey,
  VoiceProviderError,
  type TtsCache,
  type CleanupErrorCode,
} from "../voice/index.js";
import { planCleanup, type CleanupPlan, type VoiceCleanupDeps } from "./voice-cleanup.js";
import { createStringCredential } from "./credential-routes.js";
import { getHarness, getService, type ConfiguredCredential } from "../../shared/catalogue/index.js";
import { runnerForNonTurnSelection } from "../non-turn-model.js";
import type { CredentialBillingMode, CredentialRoute } from "../../shared/types.js";
import {
  getVoiceProvider,
  isValidVoice,
  providerSupports,
} from "../../shared/voice-catalog.js";

const DEFAULT_STT_PROVIDER = "openai";
const DEFAULT_TTS_PROVIDER = "openai";

interface VoiceCredentialStatus {
  configured: string[];
}

interface TranscribeResult {
  text: string;
  rawText: string;
  cleanupErrorCode?: CleanupErrorCode;
}

/** Null where nothing can clean a transcript, so the status line can say so. */
export interface CleanupStatus {
  model: {
    serviceName: string;
    modelId: string;
    modelLabel: string;
    /**
     * What the status line owes the user beyond the model's name: a direct call
     * is quick, a harness takes a few seconds, and a dictation is the one place
     * where several seconds of silence reads as a fault.
     */
    execution: "direct" | "harness";
    harnessName?: string;
  } | null;
  adoptableVoiceKey: VoiceKeyAdoptionOffer | null;
}

interface VoiceKeyAdoptionOffer {
  providerId: string;
  providerLabel: string;
  serviceName: string;
}

/**
 * Voice keys that can also serve as a model-provider credential
 * (docs/299-direct-provider-calls req 5). Declared, not inferred from matching ids:
 * voice providers and model providers are separate catalogues.
 */
const ADOPTABLE_VOICE_KEYS: {
  voiceProviderId: string;
  serviceId: string;
  billingMode: CredentialBillingMode;
}[] = [{ voiceProviderId: "openai", serviceId: "openai", billingMode: "key" }];

type AdoptableVoiceKey = (typeof ADOPTABLE_VOICE_KEYS)[number];

function unadoptedVoiceKeys(credentialStore: CredentialStore): AdoptableVoiceKey[] {
  return ADOPTABLE_VOICE_KEYS.filter((entry) => {
    if (!credentialStore.getVoiceProviderKey(entry.voiceProviderId)?.trim()) return false;
    const stored = credentialStore.listCredentialRoutes(entry.serviceId, entry.billingMode);
    return !stored.some((r) => r.via === "string");
  });
}

/**
 * Adoption seeds background work only when nothing is set, so a pin the adopted key
 * cannot run would make the offer false. Ask the resolver, which also follows a retired
 * pin to its successor; do not restate its rule here.
 */
function adoptionWouldRunCleanup(
  credentialStore: CredentialStore,
  entry: AdoptableVoiceKey,
): boolean {
  const pinned = credentialStore.getNonTurnModel();
  if (!pinned) return true;
  const adopted: ConfiguredCredential = {
    serviceId: entry.serviceId,
    billingMode: entry.billingMode,
    via: "string",
  };
  return !!runnerForNonTurnSelection(pinned, [adopted]);
}

/**
 * The offer the Voice tab renders instead of its "nothing can clean" line. It
 * is a forecast — the tab re-reads this status after adopting, so a run that
 * still cannot clean says so rather than leaving the promise standing.
 */
function findVoiceKeyAdoptionOffer(
  credentialStore: CredentialStore,
  plan: CleanupPlan | null,
): VoiceKeyAdoptionOffer | null {
  if (plan) return null;
  for (const entry of unadoptedVoiceKeys(credentialStore)) {
    if (!adoptionWouldRunCleanup(credentialStore, entry)) continue;
    const provider = getVoiceProvider(entry.voiceProviderId);
    const service = getService(entry.serviceId);
    if (!provider || !service) continue;
    return {
      providerId: entry.voiceProviderId,
      providerLabel: provider.label,
      serviceName: service.name,
    };
  }
  return null;
}

/**
 * Takes the offer: the key also becomes an ordinary model-provider credential, and
 * speech still reads the voice key. Does not choose a background-work model: the
 * caller's `seedNonTurnModel` does that, only when none is set
 * (docs/252-custom-models req 9).
 */
export function adoptVoiceKeyAsCredential(
  credentialStore: CredentialStore,
  providerId: string,
): { route: CredentialRoute; routes: CredentialRoute[] } {
  const entry = unadoptedVoiceKeys(credentialStore).find((e) => e.voiceProviderId === providerId);
  if (!entry) {
    throw new ServiceError(
      409,
      `There is no ${getVoiceProvider(providerId)?.label ?? providerId} voice key left to add as a model provider.`,
    );
  }
  const secret = credentialStore.getVoiceProviderKey(entry.voiceProviderId) ?? "";
  return createStringCredential(credentialStore, {
    serviceId: entry.serviceId,
    billingMode: entry.billingMode,
    secret,
  });
}

function mapProviderError(err: unknown, fallback: string): ServiceError {
  if (err instanceof VoiceProviderError) {
    const status = err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 502;
    console.warn(`[voice] provider error ${err.statusCode}: ${err.message}`);
    const detail = err.message.trim().replace(/\s+/g, " ");
    const separator = /[.!?]$/.test(fallback) ? " " : ": ";
    return new ServiceError(status, detail ? `${fallback}${separator}${detail}` : fallback);
  }
  console.warn(`[voice] unexpected error:`, err);
  return new ServiceError(502, fallback);
}

export function setVoiceKey(
  credentialStore: CredentialStore,
  providerId: string,
  apiKey: string,
): { ok: true } {
  const provider = getVoiceProvider(providerId);
  if (!provider?.requiresKey) {
    throw new ServiceError(400, `Unknown voice provider: ${providerId}`);
  }
  const trimmed = apiKey.trim();
  if (!trimmed) throw new ServiceError(400, "API key is required");
  requireSaved(credentialStore.transact(() => credentialStore.setVoiceProviderKey(providerId, trimmed)).outcome);
  return { ok: true };
}

export function clearVoiceKey(credentialStore: CredentialStore, providerId: string): { ok: true } {
  if (!getVoiceProvider(providerId)) {
    throw new ServiceError(400, `Unknown voice provider: ${providerId}`);
  }
  requireSaved(credentialStore.transact(() => credentialStore.clearVoiceProviderKey(providerId)).outcome);
  return { ok: true };
}

export function getVoiceCredentialStatus(credentialStore: CredentialStore): VoiceCredentialStatus {
  return { configured: credentialStore.getConfiguredVoiceProviders() };
}

/**
 * What would actually clean the next dictation — the background-work choice, or
 * nothing (docs/299-direct-provider-calls req 5). It reports the same
 * resolution cleanup runs, so the settings line cannot claim a provider that
 * would then fail.
 */
export function getCleanupStatus(deps: VoiceCleanupDeps): CleanupStatus {
  const plan = planCleanup(deps);
  const harnessName = plan?.harnessId
    ? getHarness(plan.harnessId)?.name ?? plan.harnessId
    : undefined;
  return {
    model: plan
      ? {
          serviceName: plan.serviceName,
          modelId: plan.modelId,
          modelLabel: plan.modelLabel,
          execution: plan.execution,
          ...(harnessName ? { harnessName } : {}),
        }
      : null,
    adoptableVoiceKey: findVoiceKeyAdoptionOffer(deps.credentialStore, plan),
  };
}

export async function transcribeVoice(
  deps: VoiceCleanupDeps,
  input: {
    audio: Buffer;
    mimeType?: string;
    language?: string;
    cleanup: boolean;
    sttProvider?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<TranscribeResult> {
  const providerId = input.sttProvider ?? DEFAULT_STT_PROVIDER;
  if (!providerSupports(providerId, "stt")) {
    throw new ServiceError(400, `Provider does not support transcription: ${providerId}`);
  }
  const adapters = getVoiceAdapters(providerId);
  if (!adapters?.createStt) {
    throw new ServiceError(400, `No transcription adapter for provider: ${providerId}`);
  }

  const key = deps.credentialStore.getVoiceProviderKey(providerId);
  if (!key) throw new ServiceError(400, `No API key configured for ${providerId}`);
  if (input.audio.length === 0) throw new ServiceError(400, "Empty audio");

  const stt = adapters.createStt(key, fetchImpl);
  let raw: string;
  try {
    raw = await stt.transcribe(input.audio, {
      ...(input.language ? { language: input.language } : {}),
      ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    });
  } catch (err) {
    throw mapProviderError(err, "Couldn't transcribe");
  }

  if (!raw) return { text: "", rawText: "" };
  if (!input.cleanup) return { text: raw, rawText: raw };

  const result = await cleanTranscript(raw, planCleanup(deps));
  return {
    text: result.text,
    rawText: raw,
    ...(result.cleanupErrorCode ? { cleanupErrorCode: result.cleanupErrorCode } : {}),
  };
}

export async function speakVoice(
  credentialStore: CredentialStore,
  ttsCache: TtsCache,
  input: { text: string; voice: string; speed: number; provider?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ audio: Buffer; contentType: string } | null> {
  const cleaned = stripForTts(input.text);
  if (!cleaned) return null;

  const providerId = input.provider ?? DEFAULT_TTS_PROVIDER;
  const catalogEntry = getVoiceProvider(providerId);
  if (!catalogEntry || !providerSupports(providerId, "tts")) {
    throw new ServiceError(400, `Provider does not support playback: ${providerId}`);
  }
  const adapters = getVoiceAdapters(providerId);
  if (!adapters?.createTts) {
    throw new ServiceError(400, `No playback adapter for provider: ${providerId}`);
  }

  const voice = input.voice;
  if (!isValidVoice(providerId, voice)) {
    throw new ServiceError(400, `Unknown voice: ${voice}`);
  }
  const speed = input.speed;
  const range = catalogEntry.speedRange ?? { min: 0.25, max: 4 };
  if (!Number.isFinite(speed) || speed < range.min || speed > range.max) {
    throw new ServiceError(400, `Speed must be between ${range.min} and ${range.max}`);
  }

  const key = credentialStore.getVoiceProviderKey(providerId);
  if (!key) throw new ServiceError(400, `No API key configured for ${providerId}`);

  const cacheKey = ttsCacheKey(cleaned, voice, speed, providerId);
  const cached = ttsCache.get(cacheKey);
  const contentType = adapters.ttsContentType ?? "audio/mpeg";
  if (cached) return { audio: cached, contentType };

  const tts = adapters.createTts(key, fetchImpl);
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = await tts.speak(cleaned, { voice, speed, format: "mp3" });
  } catch (err) {
    throw mapProviderError(err, "Couldn't synthesize speech — try again.");
  }

  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const audio = Buffer.concat(chunks);
  ttsCache.set(cacheKey, audio);
  return { audio, contentType };
}
