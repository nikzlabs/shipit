// eslint-disable-next-line no-restricted-imports -- useEffect: Monaco editor lifecycle, useRef: editor ref
import { useMemo, useEffect, useRef, useId } from "react";
import { useFileReviewStore } from "../../stores/file-review-store.js";
import { showUnsavedCommentToast } from "../../utils/unsaved-comment-toast.js";
import { createCommentWidgetManager } from "../MonacoCommentWidgets.js";
import type { CommentWidgetManager, LineCommentLike } from "../MonacoCommentWidgets.js";
import type * as MonacoEditor from "monaco-editor";

export function getLanguageFromPath(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    ts: "typescript", tsx: "typescript",
    js: "javascript", jsx: "javascript",
    mjs: "javascript", cjs: "javascript",
    json: "json", jsonc: "json",
    html: "html", htm: "html",
    css: "css", scss: "scss", less: "less",
    md: "markdown", mdx: "markdown",
    py: "python",
    rs: "rust",
    go: "go",
    java: "java",
    c: "c", h: "c",
    cpp: "cpp", hpp: "cpp", cc: "cpp",
    yaml: "yaml", yml: "yaml",
    toml: "ini",
    xml: "xml", svg: "xml",
    sh: "shell", bash: "shell", zsh: "shell",
    sql: "sql",
    graphql: "graphql", gql: "graphql",
    dockerfile: "dockerfile",
  };
  const name = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (name === "dockerfile") return "dockerfile";
  if (name === "makefile") return "makefile";
  return map[ext] ?? "plaintext";
}

type Monaco = typeof MonacoEditor;

// Scrolls to the line and flashes it.
function revealAndFlash(editor: MonacoEditor.editor.IStandaloneCodeEditor, monaco: Monaco, line: number): void {
  const lineCount = editor.getModel()?.getLineCount() ?? line;
  const target = Math.min(line, lineCount);
  editor.revealLineInCenter(target);
  editor.setPosition({ lineNumber: target, column: 1 });
  const decorations = editor.createDecorationsCollection([
    {
      range: new monaco.Range(target, 1, target, 1),
      options: {
        isWholeLine: true,
        className: "shipit-preview-line-highlight",
      },
    },
  ]);
  setTimeout(() => {
    // A disposed editor has no model.
    if (editor.getModel()) decorations.clear();
  }, 2400);
}

export function CodeEditor({
  filePath,
  content,
  sessionId,
  comments,
  readOnly = false,
  revealLine,
  language,
}: {
  filePath: string;
  content: string;
  sessionId: string;
  comments: { id: string; kind: "line" | "selection"; line?: number; text: string }[];
  readOnly?: boolean;
  revealLine?: number;
  language?: string;
}) {
  const editorRef = useRef<HTMLDivElement>(null);
  const managerRef = useRef<CommentWidgetManager | null>(null);
  const editorInstanceRef = useRef<MonacoEditor.editor.IStandaloneCodeEditor | null>(null);

  const addLineComment = useFileReviewStore((s) => s.addLineComment);
  const editComment = useFileReviewStore((s) => s.editComment);
  const deleteComment = useFileReviewStore((s) => s.deleteComment);
  const setComposing = useFileReviewStore((s) => s.setComposing);
  const viewId = useId();

  const lineComments = useMemo<LineCommentLike[]>(() => {
    return comments
      .filter((c): c is { id: string; kind: "line"; line: number; text: string } =>
        c.kind === "line" && typeof c.line === "number",
      )
      .map((c) => ({ id: c.id, kind: "line", line: c.line, text: c.text }));
  }, [comments]);

  // Cover comment updates while Monaco's dynamic import is pending.
  const lineCommentsRef = useRef(lineComments);
  lineCommentsRef.current = lineComments;
  const contentRef = useRef(content);
  contentRef.current = content;
  const revealLineRef = useRef(revealLine);
  revealLineRef.current = revealLine;
  const monacoRef = useRef<Monaco | null>(null);

  // eslint-disable-next-line no-restricted-syntax -- Monaco lifecycle (createEditor + cleanup)
  useEffect(() => {
    if (!editorRef.current) return;
    let disposed = false;

    // eslint-disable-next-line no-restricted-syntax -- dynamic import for code splitting
    void import("monaco-editor").then((monaco) => {
      if (disposed || !editorRef.current) return;

      const editor = monaco.editor.create(editorRef.current, {
        value: contentRef.current,
        language: language ?? getLanguageFromPath(filePath),
        theme: "vs-dark",
        readOnly: true,
        minimap: { enabled: false },
        lineNumbers: "on",
        glyphMargin: true,
        folding: false,
        scrollBeyondLastLine: false,
        fontSize: 12,
        automaticLayout: true,
      });

      editorInstanceRef.current = editor;

      managerRef.current = createCommentWidgetManager(editor, {
        filePath,
        onAddComment: async (line, text) => {
          if (readOnly) return false;
          return (await addLineComment(sessionId, filePath, line, text)) !== null;
        },
        onEditComment: (id, text) => {
          if (readOnly) return false;
          return editComment(sessionId, filePath, id, text);
        },
        onDeleteComment: (id) => {
          if (readOnly) return;
          void deleteComment(sessionId, filePath, id);
        },
        onInputOpenChange: (open) => { setComposing(sessionId, filePath, viewId, open); },
        onUnsavedText: (text) => { showUnsavedCommentToast({ sessionId, filePath, text }); },
        readOnly,
      });

      managerRef.current.setComments(lineCommentsRef.current);

      monacoRef.current = monaco;
      const line = revealLineRef.current;
      if (line && line > 0) revealAndFlash(editor, monaco, line);
    });

    return () => {
      disposed = true;
      managerRef.current?.dispose();
      managerRef.current = null;
      editorInstanceRef.current?.dispose();
      editorInstanceRef.current = null;
    };
    // Adding lineComments, content or revealLine would recreate Monaco, and drop open comment boxes, on every update.
  }, [filePath, sessionId, addLineComment, editComment, deleteComment, setComposing, viewId, readOnly, language]);

  // eslint-disable-next-line no-restricted-syntax -- syncing the editor's text with file updates, in place
  useEffect(() => {
    const editor = editorInstanceRef.current;
    if (!editor || editor.getValue() === content) return;
    editor.setValue(content);
    // setValue clears decorations (the comment markers); re-apply them. Open boxes are kept.
    managerRef.current?.setComments(lineCommentsRef.current);
  }, [content]);

  // After the content effect: a line in new content must be revealed against the new text.
  // eslint-disable-next-line no-restricted-syntax -- moving to another line keeps the editor (and its open comment boxes)
  useEffect(() => {
    const editor = editorInstanceRef.current;
    const monaco = monacoRef.current;
    if (editor && monaco && revealLine && revealLine > 0) revealAndFlash(editor, monaco, revealLine);
  }, [revealLine]);

  // eslint-disable-next-line no-restricted-syntax -- syncing widget state with store updates
  useEffect(() => {
    managerRef.current?.setComments(lineComments);
  }, [lineComments]);

  return <div ref={editorRef} className="h-full w-full" />;
}
