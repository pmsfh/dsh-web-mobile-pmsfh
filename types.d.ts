/**
 * DSH wire protocol types (Typert Gateway) — shared between mobile/app.js
 * (unary RPC + remote.mux logical streams), client/client.js (bundle
 * registration protocol) and lib/index.js (cordis host surface). Pure
 * declarations: nothing here emits code.
 *
 * Source of truth = the wire shapes consumed in mobile/app.js; loosened with
 * optional fields where the page only reads a subset (e.g. SessionSummary).
 * The shapes were first read off DSH v0.1.2-rc.1; that label is provenance,
 * not a version requirement — the supported DSH range is `engines.dsh` in
 * package.json.
 *
 * Page-side state (AppState, ChatState, StepState, ToolCardState) is declared
 * with concrete DOM and wire types so tsc checks what mobile/app.js reads and
 * writes on it; the Window debug hooks stay loosely typed on purpose.
 */

// ── unary RPC envelope ─────────────────────────────────────────

export interface RpcRequestEnvelope {
  type: 'client-request'
  rpcId: string
  method: string
  payload: { args: Record<string, unknown> }
}

export interface RpcError {
  message: string
  code?: string
}

export interface RpcResponseEnvelope {
  type: 'server-response'
  rpcId: string
  result: {
    ok: boolean
    value?: unknown
    error?: RpcError
  }
}

// ── session/list ───────────────────────────────────────────────

export interface SessionSummary {
  sessionId: string
  cwd?: string
  running?: boolean
  blank?: boolean
  updatedAt?: number
  origin?: string
  parentSessionId?: string | null
  projections?: { values?: Record<string, unknown> }
  [key: string]: unknown
}

export interface SessionListResult {
  items: SessionSummary[]
}

// ── session/follow stream frames ───────────────────────────────

export interface JournalEvent {
  type?: string
  seq?: number
  time?: number
  data?: unknown
  [key: string]: unknown
}

/** One journal row: history pages and snapshot records are both record-wrapped. */
export interface JournalRecord {
  event: JournalEvent
  [key: string]: unknown
}

export interface FollowHeader {
  running?: boolean
  status?: string
  [key: string]: unknown
}

export interface SessionSnapshotFrame {
  type: 'snapshot'
  header?: FollowHeader
  cursor?: unknown
  records: JournalRecord[]
  hasMore?: boolean
  projections?: { values?: Record<string, unknown> }
}

export interface SessionEventFrame {
  type: 'event'
  event: JournalEvent
}

export type SessionFollowFrame = SessionSnapshotFrame | SessionEventFrame

// ── workspace/follow stream frames ─────────────────────────────

export interface Workspace {
  workspaceId: string
  path?: string
  title?: string
  sessionIds?: string[]
  [key: string]: unknown
}

export interface WorkspaceBaselineValue {
  items: Workspace[]
  archivedSessionIds?: string[]
}

export interface WorkspaceBaselineFrame {
  type: 'baseline'
  value: WorkspaceBaselineValue
}

export interface WorkspaceUpsertFrame {
  type: 'upsert'
  workspace: Workspace
}

export interface WorkspaceRemoveFrame {
  type: 'remove'
  workspaceId: string
}

export interface WorkspaceOrderFrame {
  type: 'order'
  workspaceIds: string[]
}

export interface WorkspaceArchivedFrame {
  type: 'archived'
  archivedSessionIds: string[]
}

export type WorkspaceFollowFrame =
  | WorkspaceBaselineFrame
  | WorkspaceUpsertFrame
  | WorkspaceRemoveFrame
  | WorkspaceOrderFrame
  | WorkspaceArchivedFrame

// ── sessionStatus/follow stream frames ─────────────────────────
// Host-confirmed session reading state: which completed turn the user has seen.
// A session is unread when manualUnread is set or completedTurn > readTurn.

export interface SessionReadState {
  sessionId: string
  /** Latest turn that ended while the Host served the session; 0 when none. */
  completedTurn: number
  failed: boolean
  readTurn: number
  manualUnread: boolean
  [key: string]: unknown
}

export interface SessionReadBaselineFrame {
  type: 'baseline'
  items: SessionReadState[]
}

export interface SessionReadChangedFrame {
  type: 'changed'
  state: SessionReadState
}

export type SessionReadFrame = SessionReadBaselineFrame | SessionReadChangedFrame

// ── remote.mux socket frames ───────────────────────────────────

export interface MuxOpenFrame {
  type: 'open'
  streamId: string
  endpoint: string
  payload: { args: Record<string, unknown> }
}

export interface MuxCancelFrame {
  type: 'cancel'
  streamId: string
}

/** Inbound item frames carry streamId + a frame body whose shape depends on the endpoint. */
export interface MuxItemFrame {
  type: string
  streamId: string
  value?: unknown
  [key: string]: unknown
}

// ── $events bus (waterfall) ────────────────────────────────────

export interface EventsReadyFrame {
  type: 'ready'
  clientId: string
  host?: unknown
}

export interface EventsEmitFrame {
  type: 'emit'
  event: string
  args: unknown
}

export interface EventsWaterfallFrame {
  type: 'waterfall'
  event: string
  eventId: string
  agentId: string
  request: unknown
}

export type EventsFrame = EventsReadyFrame | EventsEmitFrame | EventsWaterfallFrame

/** POST /api/$events/result payload — answers a waterfall request. */
export interface EventsResultArgs {
  clientId: string
  eventId: string
  outcome: { kind: 'result'; value: unknown }
}

// ── misc RPC payloads used by the page ─────────────────────────

export interface DirectoryEntry {
  name: string
  path: string
  hidden?: boolean
  [key: string]: unknown
}

/** directoryPicker/list — one level of directories under `path`. */
export interface DirectoryListResult {
  path: string
  home?: string
  crumbs: DirectoryEntry[]
  entries: DirectoryEntry[]
  truncated?: boolean
  [key: string]: unknown
}

export interface FileUploadResult {
  receiptId?: string
  file?: unknown
  [key: string]: unknown
}

/** workspaceFiles/list — files under the session-scoped workspace path. */
export interface WorkspaceLocation {
  /** Absolute path on the host (0.4+ requires this for list/readBytes); relative only with readBytes baseFile. */
  path: string
  hostId?: string
  [key: string]: unknown
}

export interface WorkspaceFileEntry {
  name: string
  type: string
  size?: number
  [key: string]: unknown
}

export interface WorkspaceFilesListResult {
  path: string
  entries: WorkspaceFileEntry[]
  truncated?: boolean
  [key: string]: unknown
}

/** Translates one rpc() payload into the endpoint's named args. */
export type EndpointMapper = (payload: Record<string, unknown>) => Record<string, unknown>

export type EndpointEntry = [string, EndpointMapper]

export interface ChatState {
  id: string
  /** Chat view mounted for this session (list or chat). */
  app: HTMLElement
  /** Session summary captured when the chat opened. */
  s: SessionSummary | null
  /** Scrolling message column; created by the follow snapshot, before any message lands in it. */
  box: HTMLElement
  /** Message history container inside the chat view (role=log, #41-4). */
  log: HTMLElement
  events: JournalRecord[]
  /** Snapshot cursor: events past it are the live tail. */
  cursor: number
  hasMore: boolean
  /** Projections object from the follow snapshot. */
  projections: Projections | null
  baseSeq: number | null
  running: boolean
  /** 运行态请求令牌：每次本地写入或发起 session/state 读取时递增，迟到的回包据此作废。 */
  runningSeq?: number
  steps: Record<string, StepState>
  cards: Record<string, ToolCardState>
  lastAnchor: number | null
  stick: boolean
  ignoreScrollUntil: number
  jump: HTMLElement
  /** S10: 「正在思考…」占位行；由 refreshThinking() 创建与回收。 */
  thinking: HTMLElement | null
  /** S10: 本回合是否已有助手消息——真人消息/turn/start 归零，助手字节置位。 */
  sawAssistantThisTurn: boolean
  olderBtn: HTMLElement | null
  loadingOlder?: boolean
  /** 最近一次 session/follow 错误帧；错误码用于区分会话已不存在与一般失败。 */
  followError?: { code?: string; message?: string; details?: Record<string, unknown> } | null
  /** 当前会话打不开的原因（归档 / 已不存在 / 一般失败）；置位后重连不再重开 follow。 */
  unavailable?: 'archived' | 'gone' | 'fail' | null
  /** 最近一次整树渲染所依据的快照签名（游标 + 窗口首尾序号）；重连收到同一快照时跳过重画。 */
  renderedSnapshotKey?: string | null
  maxSeq: number
  /**
   * #47-1: index of the earliest folded event in `events`. Events below it stay
   * in memory only (no DOM) until the view scrolls near the top and a batch is
   * folded back in (foldBack). 0 means everything in memory is folded.
   */
  foldStart: number
  /**
   * #47-2: while truthy, foldEvent replays history and must not touch live
   * state (running, stick-scroll, titles, the thinking placeholder) — the tail
   * state was established when the window was folded and stays authoritative.
   */
  replaying?: boolean
  /** #47-2: while folding a batch backwards, new nodes insert before this node. */
  foldBefore: HTMLElement | null
  /** Composer controls; created together with the composer, read only after that. */
  input: HTMLTextAreaElement
  sendBtn: HTMLButtonElement
  attachRow: HTMLElement
  queueChip: HTMLElement
  queueCount: number
  modelBtn: HTMLButtonElement
}

/** Page-level state shared by the list and chat views. */
/** One entry of the commands/list catalog (dsh-commands CommandDescriptor). */
export interface CommandDescriptor {
  /** Stable plugin-owned identity; absent for definitions without identity-based client behavior. */
  definitionId?: string
  /** Lowercase command name without the leading slash. */
  name: string
  /** Human-readable summary shown in the discovery popup. */
  description: string
  /** Optional free-form input descriptor; attachments=true admits attachments. */
  input?: { hint: string; attachments?: boolean }
}

export interface AppState {
  /** Session list as the last session/list answer returned it. */
  sessions: SessionSummary[]
  /** Same rows keyed by sessionId. */
  byId: Record<string, SessionSummary>
  titles: Record<string, string>
  archived: Record<string, boolean>
  /** sessionId -> commands/list catalog, fetched once per chat open. */
  commands: Record<string, CommandDescriptor[]>
  workspaces: Workspace[]
  memberOf: Record<string, string>
  /** sessionId -> workspaceId for sessions created in this page-load whose workspace
   *  projection has not arrived yet; rebuildMemberOf keeps their local grouping. */
  createdHere: Record<string, string>
  collapsed: Record<string, boolean>
  /** Local pin preference: sessionId -> true (PIN_KEY, browser-only). */
  pinned: Record<string, boolean>
  /** In-page list search term; ephemeral, never persisted. */
  searchQuery: string
  drafts: Record<string, string>
  view: 'list' | 'chat'
  wsReady: boolean
  font: { px: number; family: string }
  /** Attachments ready to send: sessionId -> [{ receiptId, name }]. */
  attachments: Record<string, { receiptId: string; name: string }[]>
  /** In-flight attachment upload per session (placeholder chip): { name }, or null when idle. */
  uploads: Record<string, { name: string } | null>
  /** Last session/modelCatalog answer; null until one arrives. */
  modelCatalog: ModelCatalog | null
  /** sessionId -> host reading record from sessionStatus/follow. */
  reading: Record<string, SessionReadState>
  /** sessionId -> true: page-local fallback when the host has no reading stream (0.2.2). */
  localUnread: Record<string, boolean>
}

/** session/modelCatalog — models grouped by provider. */
export interface ModelCatalog {
  groups: ModelGroup[]
  [key: string]: unknown
}

export interface ModelGroup {
  id?: string
  models?: ModelEntry[]
  [key: string]: unknown
}

export interface ModelEntry {
  id?: string
  name?: string
  model?: string
  reasoning?: ModelReasoning
  [key: string]: unknown
}

/** Reasoning efforts a model route accepts; `defaultEffort` is absent when the adapter has none. */
export interface ModelReasoning {
  defaultEffort?: string
  efforts: { id: string; name?: string }[]
  [key: string]: unknown
}

/** A selected model route (session/selectModel answer, mirrored in projections). */
export interface ModelSelection {
  provider?: string
  model?: string
  reasoningEffort?: string
  [key: string]: unknown
}

/** Server projections: known keys typed, unknown ones carried as-is. */
export interface Projections {
  values?: Record<string, unknown>
  modelSelection?: ModelSelectionState
  [key: string]: unknown
}

/** projections.modelSelection — the route in use and the one used before it. */
export interface ModelSelectionState {
  next?: ModelSelection | null
  lastUsed?: ModelSelection | null
  [key: string]: unknown
}

export interface StepState {
  node: HTMLElement
  body: HTMLElement
  texts: Record<string, string>
  reasoning: Record<string, string>
  /** Reasoning fold; created with `reasonDet` the first time a step shows reasoning. */
  reasonEl: HTMLElement | null
  reasonDet?: HTMLElement
  raf: number
}

export interface ToolCardState {
  node: HTMLElement
  name: HTMLElement
  sum: HTMLElement
  st: HTMLElement
  body: HTMLElement
  args: string
  tool: string
}

// ── client bundle registration protocol (client/) ─────────────
//
// Shapes mirror @deepseek-ai/dsh-client-modules' manifest.d.ts; the plugin
// cannot import that package directly, so the subset it relies on is declared
// here and checked by tsc.

/** Module-table require passed to a client bundle factory. */
export interface ClientBundleRequire {
  (specifier: string): unknown
  /** Load and resolve a package-local dynamic chunk asynchronously. */
  async(specifier: string): Promise<unknown>
  /** Resolve a package-asset reference to the URL the page loads. */
  asset(reference: string): string
}

/** One bundle registration submitted through window.__ModuleLoader__.load. */
export interface ClientBundleRegistration {
  /** Plugin id (package name); must match the boot graph row being executed. */
  id: string
  /** Package-local chunk filename; absent for the package's client.js entry. */
  chunk?: string
  factory: (require: ClientBundleRequire) => Record<string, unknown>
}

/** Page-global facade installed by the DSH HTML bootstrap before plugin bundles run. */
export interface ClientModuleLoaderTarget {
  mode: 'queue' | 'live'
  pendingQueue: ClientBundleRegistration[]
  load(registration: ClientBundleRegistration): void
  create(options: unknown): unknown
}

// ── cordis host surface (lib/) ─────────────────────────────────

declare global {
  interface Window {
    /** Vendored markdown-it UMD global (mobile/vendor/markdown-it.min.js). */
    markdownit?: any
    /** Vendored CJK-friendly plugin UMD global. */
    markdownitCjkFriendly?: any
    /** Debug hooks: captured mux frames (probe/tests). */
    __frames?: any
    /** Debug handle: live API for e2e probes. */
    __dshwm?: any
    /** Registration facade; non-optional here because a bundle only runs after it is installed. */
    __ModuleLoader__: ClientModuleLoaderTarget
    /** dsh-auth-gateway 注入的部署子路径（根路径为 ""）。 */
    __dshAuthGatewayBasePath__?: string
  }
}

export interface IncomingMessage {
  headers: Record<string, string | string[] | undefined>
  method?: string
  [key: string]: unknown
}

export interface ServerResponse {
  /** True once writeHead ran; a handler must not try to answer again after that. */
  readonly headersSent?: boolean
  writeHead(statusCode: number, headers?: Record<string, string>): void
  end(body?: string | Uint8Array): void
  [key: string]: unknown
}

export interface RouteSpec {
  kind: string
  path: string
  /**
   * `'required'` asks DSH 0.2.3+ to authenticate the route before dispatch;
   * 0.2.2 has no such field and stores the spec untouched. From DSH 0.2.3 the
   * host also accepts a per-request rule function; the HTML entry routes use
   * one so a top-level navigation can be admitted to the login gate's guard
   * (see pageAuth in lib/index.js). Spelled out on every plugin route so the
   * gate does not depend on the host's default.
   */
  auth?: 'anonymous' | 'required' | 'deny' | ((request: { headers?: Record<string, unknown> }) => 'anonymous' | 'required' | 'deny')
  /**
   * DSH 0.2.3+ authenticates an `auth: 'required'` route before dispatch and
   * passes the admitted Peer as the third argument; 0.2.2 calls (req, res) only.
   */
  handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
}

/** ctx.webServer — exact-route registration used by lib/index.js. */
export interface WebServerService {
  register(spec: RouteSpec): () => void
}

/** One row of the host's whitelisted asset table (lib/index.js ASSETS). */
export interface AssetSpec {
  /** File under mobile/. */
  file: string
  type: string
  cache: string
  /** Extra response headers; the HTML entry carries its CSP set here. */
  headers?: Record<string, string>
}

/** connection.admit answer: `{ peer }` admits, `{ rejection }` denies. Anything else is treated as unverifiable. */
export type Admission = { rejection: 401 | 403 | 503 } | { peer: unknown }

/** ctx.connection — the host's own browser-session admission check. */
export interface ConnectionService {
  admit(req: IncomingMessage): Admission | null | undefined
}

/** The slice of ctx.logger lib/index.js uses. */
export interface HostLogger {
  warn(message: string): void
}

export interface CordisContext {
  logger?: HostLogger
  get(name: 'webServer'): WebServerService | undefined
  get(name: 'connection'): ConnectionService | undefined
  get(name: string): unknown
  connection?: ConnectionService
  webServer?: WebServerService
  effect(fn: () => void | (() => void), label?: string): void
}
