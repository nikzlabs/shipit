import { voiceFetch, type SttProvider, type SttTranscribeOptions } from "./types.js";
import { DEEPGRAM_KEYWORDS } from "../vocabulary.js";

const DEEPGRAM_LISTEN_URL = "https://api.deepgram.com/v1/listen";
const DEEPGRAM_MODEL = "nova-2";

export function createDeepgramProvider(apiKey: string, fetchImpl: typeof fetch = fetch): SttProvider {
  return {
    async transcribe(audio: Buffer, opts: SttTranscribeOptions): Promise<string> {
      const params = new URLSearchParams({ model: DEEPGRAM_MODEL, smart_format: "true" });
      // Deepgram expects a 2-letter ISO-639-1 hint; pass the leading subtag.
      if (opts.language) params.set("language", opts.language.split("-")[0]);
      for (const term of DEEPGRAM_KEYWORDS) params.append("keywords", `${term}:2`);
      const url = `${DEEPGRAM_LISTEN_URL}?${params.toString()}`;

      const res = await voiceFetch("Deepgram", fetchImpl, url, {
        method: "POST",
        headers: {
          Authorization: `Token ${apiKey}`,
          "Content-Type": opts.mimeType ?? "audio/webm",
        },
        body: new Uint8Array(audio),
      });

      const data = (await res.json()) as {
        results?: { channels?: { alternatives?: { transcript?: string }[] }[] };
      };
      return (data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "").trim();
    },
  };
}
