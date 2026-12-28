import { VoiceProviderError, voiceFetch, type TtsProvider, type TtsSpeakOptions } from "./types.js";

const ELEVENLABS_TTS_URL = "https://api.elevenlabs.io/v1/text-to-speech";
const ELEVENLABS_MODEL = "eleven_multilingual_v2";

export function createElevenLabsTtsProvider(apiKey: string, fetchImpl: typeof fetch = fetch): TtsProvider {
  return {
    async speak(text: string, opts: TtsSpeakOptions): Promise<ReadableStream<Uint8Array>> {
      const url = `${ELEVENLABS_TTS_URL}/${encodeURIComponent(opts.voice)}`;
      const res = await voiceFetch("ElevenLabs TTS", fetchImpl, url, {
        method: "POST",
        headers: {
          "xi-api-key": apiKey,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text,
          model_id: ELEVENLABS_MODEL,
          voice_settings: { speed: opts.speed },
        }),
      });
      if (!res.body) throw new VoiceProviderError(res.status, `ElevenLabs TTS returned ${res.status}: `);
      return res.body;
    },
  };
}
