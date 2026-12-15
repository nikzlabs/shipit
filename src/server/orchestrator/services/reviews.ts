import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { FileReviewStore } from "../review-store.js";
import type {
  FileReview,
  FileReviewType,
  ReviewComment,
  SelectionReviewComment,
} from "../../shared/types.js";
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

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function readFileSafe(workspaceDir: string, filePath: string): Promise<string | null> {
  const fullPath = path.resolve(workspaceDir, filePath);
  if (!fullPath.startsWith(path.resolve(workspaceDir))) {
    throw new ServiceError(400, "Invalid file path");
  }
  try {
    return await fs.readFile(fullPath, "utf-8");
  } catch {
    return null;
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
): Promise<FileReview> {
  const existing = reviewStore.getDraft(sessionId, filePath);
  if (existing) return existing;

  const fileType = detectFileReviewType(filePath);
  const content = await readFileSafe(workspaceDir, filePath);
  if (content === null) {
    throw new ServiceError(404, "File not found");
  }

  const hash = hashContent(content);
  return reviewStore.createDraft(sessionId, filePath, fileType, hash);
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
  const review = reviewStore.getReview(reviewId);
  if (!review) {
    throw new ServiceError(404, "Review not found");
  }
  if (review.status !== "draft") {
    throw new ServiceError(400, "Cannot add comments to a sent review");
  }
  if (review.fileType !== "markdown") {
    throw new ServiceError(400, "Selection comments are only valid on markdown files");
  }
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
  const review = reviewStore.getReview(reviewId);
  if (!review) {
    throw new ServiceError(404, "Review not found");
  }
  if (review.status !== "draft") {
    throw new ServiceError(400, "Cannot add comments to a sent review");
  }
  if (review.fileType !== "code") {
    throw new ServiceError(400, "Line comments are only valid on code files");
  }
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
  const review = reviewStore.getReview(reviewId);
  if (!review) {
    throw new ServiceError(404, "Review not found");
  }
  if (review.status !== "draft") {
    throw new ServiceError(400, "Cannot edit a sent review");
  }
  reviewStore.updateComment(reviewId, commentId, text);
}

export function deleteReviewComment(
  reviewStore: FileReviewStore,
  reviewId: string,
  commentId: string,
): void {
  const review = reviewStore.getReview(reviewId);
  if (!review) {
    throw new ServiceError(404, "Review not found");
  }
  if (review.status !== "draft") {
    throw new ServiceError(400, "Cannot edit a sent review");
  }
  reviewStore.deleteComment(reviewId, commentId);
}

export function deleteDraftReview(reviewStore: FileReviewStore, reviewId: string): void {
  const review = reviewStore.getReview(reviewId);
  if (!review) {
    throw new ServiceError(404, "Review not found");
  }
  if (review.status !== "draft") {
    throw new ServiceError(400, "Cannot delete a sent review");
  }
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

export function buildReviewPrompt(
  filePath: string,
  fileType: FileReviewType,
  comments: ReviewComment[],
  fileContent: string,
  note?: string,
): string {
  if (fileType === "markdown") {
    return buildMarkdownPrompt(filePath, comments, fileContent, note);
  }
  return buildCodePrompt(filePath, comments, fileContent, note);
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
): Promise<{ prompt: string; review: FileReview }> {
  const review = reviewStore.getReview(reviewId);
  if (!review) {
    throw new ServiceError(404, "Review not found");
  }
  if (review.status !== "draft") {
    throw new ServiceError(400, "Review already sent");
  }
  if (review.comments.length === 0) {
    throw new ServiceError(400, "Cannot send a review with no comments");
  }
  if (note !== undefined && note.length > MAX_NOTE_LENGTH) {
    throw new ServiceError(400, `Note must be ${MAX_NOTE_LENGTH} characters or fewer`);
  }

  const content = (await readFileSafe(workspaceDir, review.filePath)) ?? "";
  // Re-read after the await: a comment added meanwhile must be in the prompt, not only in the sent review.
  const current = reviewStore.getReview(reviewId) ?? review;
  const prompt = buildReviewPrompt(
    current.filePath,
    current.fileType,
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
