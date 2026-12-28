import { VoiceProviderError, voiceFetch, type TtsProvider, type TtsSpeakOptions } from "./types.js";

const OPENAI_SPEECH_URL = "https://api.openai.com/v1/audio/speech";
const TTS_MODEL = "tts-1";

export function createOpenAiTtsProvider(apiKey: string, fetchImpl: typeof fetch = fetch): TtsProvider {
  return {
    async speak(text: string, opts: TtsSpeakOptions): Promise<ReadableStream<Uint8Array>> {
      const res = await voiceFetch("OpenAI TTS", fetchImpl, OPENAI_SPEECH_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: TTS_MODEL,
          input: text,
          voice: opts.voice,
          speed: opts.speed,
          response_format: opts.format ?? "mp3",
        }),
      });
      if (!res.body) throw new VoiceProviderError(res.status, `OpenAI TTS returned ${res.status}: `);
      return res.body;
    },
  };
}
