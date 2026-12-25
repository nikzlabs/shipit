export interface WsFilesChanged {
  type: "files_changed";
  /** Workspace-relative paths. */
  paths: string[];
}
