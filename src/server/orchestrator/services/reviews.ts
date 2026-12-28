import path from "node:path";
import type { FileReviewStore } from "../review-store.js";
import type {
  FileReview,
  FileReviewType,
  ReviewComment,
  SelectionReviewComment,
} from "../../shared/types.js";
import { readFileWithinRoot, resolveSessionFilePath } from "../session-file-open.js";
import { ServiceError } from "./types.js";

interface ReanchoredSplit {
  anchored: SelectionReviewComment[];
  orphaned: SelectionReviewComment[];
}

export function locateSelection(
  content: string,
  comment: Pick<SelectionReviewComment, "quotedText" | "contextBefore" | "contextAfter">,
): number {
  if (comment.quotedText === "") return -1;
  let from = 0;
  let firstMatch = -1;
  while (from <= content.length) {
    const idx = content.indexOf(comment.quotedText, from);
    if (idx === -1) break;
    if (firstMatch === -1) firstMatch = idx;
    const before = content.slice(Math.max(0, idx - comment.contextBefore.length), idx);
    const after = content.slice(idx + comment.quotedText.length, idx + comment.quotedText.length + comment.contextAfter.length);
    if (
      (comment.contextBefore === "" || before.endsWith(comment.contextBefore)) &&
      (comment.contextAfter === "" || after.startsWith(comment.contextAfter))
    ) {
      return idx;
    }
    from = idx + 1;
  }
  return firstMatch;
}

export function reanchorComments(
  comments: ReviewComment[],
  content: string,
): ReanchoredSplit & { lines: ReviewComment[] } {
  const anchored: SelectionReviewComment[] = [];
  const orphaned: SelectionReviewComment[] = [];
  const lines: ReviewComment[] = [];

  for (const comment of comments) {
    if (comment.kind === "line") {
      lines.push(comment);
      continue;
    }
    if (locateSelection(content, comment) >= 0) {
      anchored.push(comment);
    } else {
      orphaned.push(comment);
    }
  }

  return { anchored, orphaned, lines };
}

const MARKDOWN_EXTS = new Set(["md", "mdx", "markdown"]);

export function detectFileReviewType(filePath: string): FileReviewType {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  return MARKDOWN_EXTS.has(ext) ? "markdown" : "code";
}

/** Reads a file only the session's container can reach; null when there is none. */
export type ReadPresentedFile = (filePath: string) => Promise<string | null>;

async function readReviewedFile(
  workspaceDir: string,
  filePath: string,
  readPresented?: ReadPresentedFile,
): Promise<string | null> {
  if (!path.isAbsolute(filePath) && !path.resolve(workspaceDir, filePath).startsWith(path.resolve(workspaceDir))) {
    throw new ServiceError(400, "Invalid file path");
  }
  try {
    const { dir, relPath } = resolveSessionFilePath(workspaceDir, filePath);
    return (await readFileWithinRoot(dir, relPath)).toString("utf-8");
  } catch {
    return await readPresented?.(filePath) ?? null;
  }
}

export function listFileReviews(
  reviewStore: FileReviewStore,
  sessionId: string,
  filePath: string,
): FileReview[] {
  return reviewStore.listReviews(sessionId, filePath);
}

export function getDraftReview(
  reviewStore: FileReviewStore,
  sessionId: string,
  filePath: string,
): FileReview | null {
  return reviewStore.getDraft(sessionId, filePath);
}

export async function ensureDraftReview(
  reviewStore: FileReviewStore,
  sessionId: string,
  filePath: string,
  workspaceDir: string,
  readPresented?: ReadPresentedFile,
): Promise<FileReview> {
  const existing = reviewStore.getDraft(sessionId, filePath);
  if (existing) return existing;

  const fileType = detectFileReviewType(filePath);
  const content = await readReviewedFile(workspaceDir, filePath, readPresented);
  if (content === null) {
    throw new ServiceError(404, "File not found");
  }

  return reviewStore.createDraft(sessionId, filePath, fileType);
}

function requireDraft(reviewStore: FileReviewStore, reviewId: string, sentMessage: string): FileReview {
  const review = reviewStore.getReview(reviewId);
  if (!review) throw new ServiceError(404, "Review not found");
  if (review.status !== "draft") throw new ServiceError(400, sentMessage);
  return review;
}

export function addSelectionComment(
  reviewStore: FileReviewStore,
  reviewId: string,
  quotedText: string,
  contextBefore: string,
  contextAfter: string,
  text: string,
): ReviewComment {
  if (!text.trim()) {
    throw new ServiceError(400, "Comment text cannot be empty");
  }
  if (!quotedText.trim()) {
    throw new ServiceError(400, "Selection text cannot be empty");
  }
  requireDraft(reviewStore, reviewId, "Cannot add comments to a sent review");
  return reviewStore.addSelectionComment(
    reviewId,
    quotedText,
    contextBefore,
    contextAfter,
    text,
  );
}

export function addLineComment(
  reviewStore: FileReviewStore,
  reviewId: string,
  line: number,
  text: string,
): ReviewComment {
  if (!text.trim()) {
    throw new ServiceError(400, "Comment text cannot be empty");
  }
  if (!Number.isInteger(line) || line < 1) {
    throw new ServiceError(400, "Line must be a positive integer");
  }
  requireDraft(reviewStore, reviewId, "Cannot add comments to a sent review");
  return reviewStore.addLineComment(reviewId, line, text);
}

export function updateReviewComment(
  reviewStore: FileReviewStore,
  reviewId: string,
  commentId: string,
  text: string,
): void {
  if (!text.trim()) {
    throw new ServiceError(400, "Comment text cannot be empty");
  }
  requireDraft(reviewStore, reviewId, "Cannot edit a sent review");
  reviewStore.updateComment(reviewId, commentId, text);
}

export function deleteReviewComment(
  reviewStore: FileReviewStore,
  reviewId: string,
  commentId: string,
): void {
  requireDraft(reviewStore, reviewId, "Cannot edit a sent review");
  reviewStore.deleteComment(reviewId, commentId);
}

export function deleteDraftReview(reviewStore: FileReviewStore, reviewId: string): void {
  const review = requireDraft(reviewStore, reviewId, "Cannot delete a sent review");
  // The client discards a draft it believes is empty; its copy can be stale (another tab added comments).
  if (review.comments.length > 0) {
    throw new ServiceError(409, "Cannot delete a draft that has comments");
  }
  reviewStore.deleteDraft(reviewId);
}

export const MAX_NOTE_LENGTH = 4000;

function noteBlock(note: string | undefined): string {
  const trimmed = note?.trim();
  return trimmed ? `${trimmed}\n\n` : "";
}

/**
 * The comments decide the form, not the file's extension: the same file can be shown as a document
 * in one place and as source in another, and a review can then hold both kinds.
 */
export function buildReviewPrompt(
  filePath: string,
  comments: ReviewComment[],
  fileContent: string,
  note?: string,
): string {
  const selections = comments.filter((c) => c.kind === "selection");
  const lines = comments.filter((c) => c.kind === "line");
  if (selections.length === 0) return buildCodePrompt(filePath, lines, fileContent, note);
  const prompt = buildMarkdownPrompt(filePath, selections, fileContent, note);
  return lines.length === 0 ? prompt : `${prompt}\n\n${buildCodePrompt(filePath, lines, fileContent)}`;
}

function truncateForPrompt(text: string, max = 200): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function buildMarkdownPrompt(
  filePath: string,
  comments: ReviewComment[],
  fileContent: string,
  note?: string,
): string {
  const { anchored, orphaned } = reanchorComments(comments, fileContent);
  const inDocOrder = [...anchored].sort((a, b) => {
    return locateSelection(fileContent, a) - locateSelection(fileContent, b);
  });

  let prompt = `I've reviewed ${filePath} and have the following feedback:\n\n`;
  prompt += noteBlock(note);

  for (const c of inDocOrder) {
    prompt += `> ${truncateForPrompt(c.quotedText)}\n\n`;
    prompt += `${c.text}\n\n`;
  }

  if (orphaned.length > 0) {
    prompt += `### Comments on removed/edited text\n\n`;
    prompt += `The following comments reference text that no longer appears verbatim in the document. `;
    prompt += `The feedback may still be relevant — consider whether it applies elsewhere.\n\n`;
    for (const c of orphaned) {
      prompt += `- (was: «${truncateForPrompt(c.quotedText, 80)}») ${c.text}\n`;
    }
    prompt += "\n";
  }

  prompt += `Please read ${filePath}, address each piece of feedback by `;
  prompt += "updating the file, and explain what you changed.";
  return prompt;
}

function buildCodePrompt(
  filePath: string,
  comments: ReviewComment[],
  fileContent: string,
  note?: string,
): string {
  const lines = fileContent.split("\n");
  const lineComments = comments
    .filter((c): c is Extract<ReviewComment, { kind: "line" }> => c.kind === "line")
    .sort((a, b) => a.line - b.line);

  let prompt = `I have the following comments on ${filePath}:\n\n`;
  prompt += noteBlock(note);

  for (const comment of lineComments) {
    const start = Math.max(0, comment.line - 3);
    const end = Math.min(lines.length, comment.line + 2);
    const snippet = lines.slice(start, end)
      .map((l, i) => {
        const lineNum = start + i + 1;
        const marker = lineNum === comment.line ? "→" : " ";
        return `${marker} ${lineNum} │ ${l}`;
      })
      .join("\n");

    prompt += `**${filePath}:${comment.line}**\n`;
    prompt += `\`\`\`\n${snippet}\n\`\`\`\n`;
    prompt += `Comment: ${comment.text}\n\n`;
  }

  prompt += "Please address each comment.";
  return prompt;
}

export async function sendReview(
  reviewStore: FileReviewStore,
  reviewId: string,
  workspaceDir: string,
  note?: string,
  readPresented?: ReadPresentedFile,
): Promise<{ prompt: string; review: FileReview }> {
  const review = requireDraft(reviewStore, reviewId, "Review already sent");
  if (review.comments.length === 0) {
    throw new ServiceError(400, "Cannot send a review with no comments");
  }
  if (note !== undefined && note.length > MAX_NOTE_LENGTH) {
    throw new ServiceError(400, `Note must be ${MAX_NOTE_LENGTH} characters or fewer`);
  }

  const content = (await readReviewedFile(workspaceDir, review.filePath, readPresented)) ?? "";
  // Re-read after the await: a comment added meanwhile must be in the prompt, not only in the sent review.
  const current = reviewStore.getReview(reviewId) ?? review;
  const prompt = buildReviewPrompt(
    current.filePath,
    current.comments,
    content,
    note,
  );
  // A concurrent send can pass the earlier check; the conditional update decides the winner.
  if (!reviewStore.markSent(reviewId, note)) {
    throw new ServiceError(400, "Review already sent");
  }
  const updated = reviewStore.getReview(reviewId);
  return { prompt, review: updated ?? review };
}
