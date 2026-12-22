/**
 * What a page in the preview pane may use only after the user agrees, per
 * repository (docs/351-preview-browser-permissions req 2, 6).
 */
export const PREVIEW_MEDIA = [
  {
    kind: "camera",
    field: "allowPreviewCamera",
    column: "allow_preview_camera",
    policy: "camera",
    settingKey: "project.previewCamera",
    noun: "the camera",
  },
  {
    kind: "microphone",
    field: "allowPreviewMicrophone",
    column: "allow_preview_microphone",
    policy: "microphone",
    settingKey: "project.previewMicrophone",
    noun: "the microphone",
  },
  {
    kind: "screenCapture",
    field: "allowPreviewScreenCapture",
    column: "allow_preview_screen_capture",
    policy: "display-capture",
    settingKey: "project.previewScreenCapture",
    noun: "screen capture",
  },
] as const;

export type PreviewMediaKind = (typeof PREVIEW_MEDIA)[number]["kind"];
export type PreviewMediaField = (typeof PREVIEW_MEDIA)[number]["field"];
export type PreviewMediaGrants = Partial<Record<PreviewMediaField, boolean>>;
