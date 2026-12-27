export function stripForTts(input: string): string {
  let text = input;

  text = text.replace(/```[\s\S]*?```/g, " ");
  text = text.replace(/```[\s\S]*$/g, " ");

  text = text.replace(/^---\n[\s\S]*?\n---\n/, "");

  const lines = text.split("\n").map((line) => {
    let l = line;
    l = l.replace(/^\s{0,3}#{1,6}\s+/, "");
    l = l.replace(/^\s{0,3}>\s?/, "");
    l = l.replace(/^\s*([-*+]|\d+\.)\s+/, "");
    if (/^\s*([-*_])\1{2,}\s*$/.test(l)) return "";
    return l;
  });
  text = lines.join("\n");

  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Set code aside: a `_` or `*` in it is not emphasis.
  const code: string[] = [];
  text = text.replace(/`([^`]+)`/g, (_match, content: string) => `\0${code.push(content) - 1}\0`);
  // Underscores first: they need the boundary that a removed `*` leaves behind.
  text = text.replace(/(?<![\p{L}\p{N}_])__(?=\S)(.*?\S)__(?![\p{L}\p{N}_])/gu, "$1");
  text = text.replace(/(?<![\p{L}\p{N}_])_(?=\S)(.*?\S)_(?![\p{L}\p{N}_])/gu, "$1");
  text = text.replace(/\*\*(?=\S)(.*?\S)\*\*/g, "$1");
  text = text.replace(/\*(?=\S)(.*?\S)\*/g, "$1");
  text = text.replace(/~~(.*?)~~/g, "$1");
  text = text.replace(/\0(\d+)\0/g, (_match, index: string) => code[Number(index)] ?? "");

  text = text
    .split("\n")
    .map((l) => l.replace(/\s+$/g, ""))
    .join("\n")
    .replace(/\n{2,}/g, ". ")
    .replace(/\n/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\.\s*\.\s/g, ". ")
    .trim();

  return text;
}
