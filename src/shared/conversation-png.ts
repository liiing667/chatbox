/**
 * IPC channel names shared by the main process export service and the renderer
 * export/viewer surfaces. Keeping them in `shared` avoids a renderer -> main
 * import, which the process boundary forbids.
 */
export const CONVERSATION_PNG_CHANNELS = {
  begin: 'conversation-png:begin',
  start: 'conversation-png:start',
  cancel: 'conversation-png:cancel',
  open: 'conversation-png:open',
  region: 'conversation-png:region',
  close: 'conversation-png:close',
  saveCopy: 'conversation-png:save-copy',
  progress: 'conversation-png:progress',
} as const

export type ConversationPngChannel = (typeof CONVERSATION_PNG_CHANNELS)[keyof typeof CONVERSATION_PNG_CHANNELS]

/** Fixed export width in CSS pixels; 1 CSS pixel maps to 1 PNG pixel. */
export const CONVERSATION_EXPORT_WIDTH = 1200

export interface ConversationPngStartRequest {
  sessionId: string
  filename: string
  /** Token from `begin`; lets the renderer cancel a running export. */
  token?: string
}

export interface ConversationPngStartResponse {
  ok: boolean
  canceled?: boolean
  filePath?: string
  width?: number
  height?: number
  error?: string
}

export interface ConversationPngOpenResponse {
  token: string
  width: number
  height: number
  rowBytes: number
}

export interface ConversationPngRegionResponse {
  startRow: number
  height: number
  width: number
  /** Base64-encoded tightly packed RGBA bytes for the requested row window. */
  rgbaBase64: string
}
