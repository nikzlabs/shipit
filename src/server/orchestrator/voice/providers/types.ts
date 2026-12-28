export interface SttTranscribeOptions {
  /** BCP-47 language hint. */
  language?: string;
  mimeType?: string;
}

export interface SttProvider {
  transcribe(audio: Buffer, opts: SttTranscribeOptions): Promise<string>;
}

export interface TtsSpeakOptions {
  voice: string;
  speed: number;
  format?: "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm";
}

export interface TtsProvider {
  speak(text: string, opts: TtsSpeakOptions): Promise<ReadableStream<Uint8Array>>;
}

export class VoiceProviderError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "VoiceProviderError";
  }
}

export async function voiceFetch(
  label: string,
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    throw new VoiceProviderError(502, `${label} request failed: ${(err as Error).message}`);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new VoiceProviderError(res.status, `${label} returned ${res.status}: ${detail.slice(0, 500)}`);
  }
  return res;
}
