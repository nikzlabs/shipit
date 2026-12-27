import { StringDecoder } from "node:string_decoder";

/** Reads a child's output as text; a character split across two chunks arrives whole, with the second. */
export function onUtf8(stream: NodeJS.ReadableStream | null, onText: (text: string) => void): void {
  const decoder = new StringDecoder("utf8");
  stream?.on("data", (chunk: Buffer) => {
    const text = decoder.write(chunk);
    if (text) onText(text);
  });
}
