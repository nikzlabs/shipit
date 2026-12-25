export interface WsPreviewStatus {
  type: "preview_status";
  running: boolean;
  port: number;
  url: string;
  source?: "detected";
  detectedPorts?: number[];
  sessionId?: string;
}
