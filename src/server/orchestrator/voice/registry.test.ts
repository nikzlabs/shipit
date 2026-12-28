import { describe, it, expect } from "vitest";
import { getVoiceAdapters } from "./registry.js";
import { VOICE_PROVIDERS, providerSupports } from "../../shared/voice-catalog.js";

describe("getVoiceAdapters", () => {
  it.each(VOICE_PROVIDERS.map((p) => p.id))("gives %s an adapter for each speech capability in the catalog, and no other", (id) => {
    const adapters = getVoiceAdapters(id);
    expect(!!adapters?.createStt).toBe(providerSupports(id, "stt"));
    expect(!!adapters?.createTts).toBe(providerSupports(id, "tts"));
    expect(adapters?.ttsContentType).toBe(providerSupports(id, "tts") ? "audio/mpeg" : undefined);
  });

  it("returns undefined for an unknown provider", () => {
    expect(getVoiceAdapters("bogus")).toBeUndefined();
  });
});
