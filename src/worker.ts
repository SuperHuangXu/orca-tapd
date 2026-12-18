// Orca TAPD 插件 Worker：凭证管理、多类型工作项拉取与缓存、状态栏更新、评论与一键 Worktree/Agent 编排

import { execFile, spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  buildAgentPrompt,
  buildDefaultBranchName,
  buildWorkItemKey,
  buildWorktreeDisplayTitle,
  collectUserNeedles,
  normalizeBranchName,
  stripBranchPrefixForWorktreeSlug,
  SUPPORTED_AGENTS,
  type AgentOption,
  type LaunchSurface,
  type OrcaTargetsResponse,
  type OrcaWorkspaceSummary,
  type SaveTokenInput,
  type SaveTokenOutput,
  type StartWorkInput,
  type StartWorkOutput,
  type TapdCounts,
  type TapdSnapshot,
  type TapdUserInfo,
  type TapdWorkspaceInfo,
  type WorkItem,
  type WorkItemComment
} from './protocol'
import {
  computePendingCounts,
  DEFAULT_TAPD_API_ENDPOINT,
  fetchAccessibleWorkspaces,
  fetchCurrentUser,
  fetchWorkItemComments,
  fetchWorkItemDetail,
  fetchWorkspaceWorkItems,
  normalizeEndpoint,
  parseWorkspaceIdList,
  type FetchLike,
  type WorkspaceStatusMaps
} from './tapd'

export const SECRET_TOKEN_KEY = 'tapd_token'
export const CACHE_STORAGE_KEY = 'tapd.cache.v1'
export const STATUS_BAR_ITEM_ID = 'tapd-pending'

export const MAX_STORAGE_BYTES = 200 * 1024 // 200 KiB，留足余量低于 Orca 256 KiB 上限
export const MAX_PANEL_PAYLOAD_BYTES = 220 * 1024 // 220 KiB，确保 panels.post 与 RPC 响应均低于 256 KiB
const MAX_DETAIL_CACHE_ENTRIES = 200
const MAX_COMMENTS_CACHE_ENTRIES = 100
const MAX_ERROR_CHARS = 2000

const utf8Encoder = new TextEncoder()

export function measureJsonUtf8Bytes(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).byteLength
}

interface CachedPayload {
  version: 1
  syncedAt: number
  apiEndpoint: string
  currentUser: TapdUserInfo | null
  workspaces: TapdWorkspaceInfo[]
  statusMaps: Record<string, WorkspaceStatusMaps>
  iterations: Record<string, string>
  items: WorkItem[]
}

interface ResolvedConfig {
  token: string
  tokenSource: 'secret' | 'env' | 'none'
  apiEndpoint: string
  workspaceIdsSetting: string
  configuredWorkspaceIds: string[]
  currentUserOverride: string
  pollIntervalSec: number
}

type EnvRecord = Record<string, string | undefined>
type ClipboardWriter = (text: string) => Promise<void>
export type ExecutableChecker = (filePath: string) => boolean
export interface ExecFileResult {
  stdout: string
  stderr: string
}
export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options?: {
    env?: EnvRecord
    timeout?: number
    maxBuffer?: number
    signal?: AbortSignal
  }
) => Promise<ExecFileResult>

const AGENT_BINARY_CANDIDATES: Record<string, readonly string[]> = {
  antigravity: ['agy', 'antigravity'],
  claude: ['claude'],
  codex: ['codex'],
  opencode2: ['opencode'],
  gemini: ['gemini'],
  cursor: ['cursor-agent']
}

const FALLBACK_AGENT: AgentOption = { value: 'antigravity', label: 'Antigravity' }

const EXTRA_POSIX_BIN_DIRS: readonly string[] = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '~/.local/bin',
  '~/.local/share/mise/shims',
  '~/.volta/bin',
  '~/.npm-global/bin',
  '/usr/bin'
]

const ORCA_CLI_FIXED_PATHS: readonly string[] = [
  '/Applications/Orca.app/Contents/Resources/bin/orca',
  '/opt/homebrew/bin/orca',
  '/usr/local/bin/orca'
]

const ORCA_CLI_TIMEOUT_MS = 55_000
const ORCA_CLI_MAX_BUFFER_BYTES = 4 * 1024 * 1024

let customFetch: FetchLike | undefined
let customEnvProvider: (() => EnvRecord) | undefined
let customClipboardWriter: ClipboardWriter | undefined
let customExecutableChecker: ExecutableChecker | undefined
let customOrcaCliExecutor: ExecFileLike | undefined
let customOrcaCliPathResolver: (() => string | null) | undefined

export function setTapdFetchForTests(fn?: FetchLike): void {
  customFetch = fn
}

export function setEnvProviderForTests(fn?: () => EnvRecord): void {
  customEnvProvider = fn
}

export function setClipboardWriterForTests(fn?: ClipboardWriter): void {
  customClipboardWriter = fn
}

export function setExecutableCheckerForTests(fn?: ExecutableChecker): void {
  customExecutableChecker = fn
}

export function setOrcaCliExecutorForTests(fn?: ExecFileLike): void {
  customOrcaCliExecutor = fn
}

export function setOrcaCliPathResolverForTests(fn?: () => string | null): void {
  customOrcaCliPathResolver = fn
}

function getEnv(): EnvRecord {
  return customEnvProvider ? customEnvProvider() : process.env
}

function getHomeDir(env: EnvRecord): string {
  const fromEnv = (env.HOME ?? env.USERPROFILE ?? '').trim()
  if (fromEnv) return fromEnv
  try {
    return homedir()
  } catch {
    return ''
  }
}

function expandTildeDir(dir: string, homeDir: string): string | null {
  if (!dir.startsWith('~')) return dir
  if (!homeDir) return null
  if (dir === '~') return homeDir
  if (dir.startsWith('~/')) return join(homeDir, dir.slice(2))
  return dir
}

export function buildExecutableSearchDirs(
  env: EnvRecord,
  homeDir = getHomeDir(env),
  platform = process.platform
): string[] {
  const sep = platform === 'win32' ? ';' : ':'
  const rawPath = (env.PATH ?? env.Path ?? '').trim()
  const dirs: string[] = []
  const seen = new Set<string>()
  const push = (rawDir: string | null) => {
    if (!rawDir) return
    const cleaned = rawDir.trim().replace(/\/+$/, '') || (rawDir.trim() === '/' ? '/' : '')
    if (!cleaned || seen.has(cleaned)) return
    seen.add(cleaned)
    dirs.push(cleaned)
  }

  if (rawPath) {
    for (const part of rawPath.split(sep)) {
      push(expandTildeDir(part, homeDir))
    }
  }
  for (const extra of EXTRA_POSIX_BIN_DIRS) {
    push(expandTildeDir(extra, homeDir))
  }
  return dirs
}

function defaultIsExecutable(filePath: string, platform = process.platform): boolean {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile()) return false
    accessSync(filePath, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function findExecutableInDirs(
  binName: string,
  dirs: readonly string[],
  isExecutable: ExecutableChecker,
  env: EnvRecord,
  platform = process.platform
): string | null {
  const candidates =
    platform === 'win32'
      ? [
          binName,
          ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
            .split(';')
            .map((ext) => ext.trim().toLowerCase())
            .filter(Boolean)
            .map((ext) => (binName.toLowerCase().endsWith(ext) ? binName : `${binName}${ext}`))
        ]
      : [binName]

  for (const dir of dirs) {
    for (const name of candidates) {
      const fullPath = join(dir, name)
      if (isExecutable(fullPath)) return fullPath
    }
  }
  return null
}

interface ExecutableSearchOptions {
  env?: EnvRecord
  homeDir?: string
  isExecutable?: ExecutableChecker
  platform?: string
}

function resolveExecutableSearchContext(opts?: ExecutableSearchOptions): {
  env: EnvRecord
  platform: string
  homeDir: string
  isExecutable: ExecutableChecker
  dirs: string[]
} {
  const env = opts?.env ?? getEnv()
  const platform = opts?.platform ?? process.platform
  const homeDir = opts?.homeDir ?? getHomeDir(env)
  const isExecutable =
    opts?.isExecutable ??
    customExecutableChecker ??
    ((filePath: string) => defaultIsExecutable(filePath, platform))
  const dirs = buildExecutableSearchDirs(env, homeDir, platform)
  return { env, platform, homeDir, isExecutable, dirs }
}

export function detectAvailableAgents(opts?: ExecutableSearchOptions): AgentOption[] {
  const { env, platform, isExecutable, dirs } = resolveExecutableSearchContext(opts)

  const detected: AgentOption[] = []
  for (const agent of SUPPORTED_AGENTS) {
    const binaries = AGENT_BINARY_CANDIDATES[agent.value] ?? []
    const found = binaries.some((bin) =>
      Boolean(findExecutableInDirs(bin, dirs, isExecutable, env, platform))
    )
    if (found) {
      detected.push({ value: agent.value, label: agent.label })
    }
  }

  return detected.length > 0 ? detected : [{ ...FALLBACK_AGENT }]
}

export function resolveOrcaCliPath(opts?: ExecutableSearchOptions): string | null {
  const { env, platform, homeDir, isExecutable, dirs } = resolveExecutableSearchContext(opts)

  const envCmd = (env.ORCA_CLI_COMMAND ?? '').trim()
  if (envCmd) {
    if (envCmd.includes('/') || envCmd.includes('\\')) {
      const expanded = expandTildeDir(envCmd, homeDir) ?? envCmd
      if (isExecutable(expanded)) return expanded
    } else {
      const resolvedFromEnvCmd = findExecutableInDirs(envCmd, dirs, isExecutable, env, platform)
      if (resolvedFromEnvCmd) return resolvedFromEnvCmd
    }
  }

  for (const fixedPath of ORCA_CLI_FIXED_PATHS) {
    if (isExecutable(fixedPath)) return fixedPath
  }

  return findExecutableInDirs('orca', dirs, isExecutable, env, platform)
}

function buildOrcaCliEnv(baseEnv: EnvRecord, platform = process.platform): EnvRecord {
  const sep = platform === 'win32' ? ';' : ':'
  const mergedDirs = buildExecutableSearchDirs(baseEnv, getHomeDir(baseEnv), platform)
  return {
    ...baseEnv,
    PATH: mergedDirs.join(sep)
  }
}

function defaultExecOrcaCli(
  file: string,
  args: readonly string[],
  options?: {
    env?: EnvRecord
    timeout?: number
    maxBuffer?: number
    signal?: AbortSignal
  }
): Promise<ExecFileResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      file,
      [...args],
      {
        env: options?.env,
        timeout: options?.timeout ?? ORCA_CLI_TIMEOUT_MS,
        maxBuffer: options?.maxBuffer ?? ORCA_CLI_MAX_BUFFER_BYTES,
        signal: options?.signal,
        encoding: 'utf8'
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout ?? ''
          error.stderr = stderr ?? ''
          rejectPromise(error)
          return
        }
        resolvePromise({ stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
  })
}

export function resolveRepoSelector(projectId: string): string {
  const cleanId = projectId.trim()
  if (cleanId.startsWith('id:')) {
    return cleanId
  }
  if (cleanId.startsWith('repo:')) {
    const stripped = cleanId.slice('repo:'.length)
    return stripped.startsWith('id:') ? stripped : `id:${stripped}`
  }
  return `id:${cleanId}`
}

export function resolveWorktreeSelector(
  workspaceId: string,
  workspace?: { id: string; kind: 'worktree' | 'folder'; path?: string }
): string {
  const cleanPath = workspace?.path?.trim()
  if (cleanPath) {
    return `path:${cleanPath}`
  }
  const cleanId = workspaceId.trim()
  if (workspace?.kind === 'folder') {
    return cleanId.startsWith('folder:') ? cleanId : `folder:${cleanId}`
  }
  if (/^(path|id|folder|identity|name|branch|issue):/i.test(cleanId)) {
    return cleanId
  }
  return `id:${cleanId}`
}

function parseOrcaCliJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]) as unknown
        if (isRecord(parsed)) return parsed
      } catch {
        // continue searching previous JSON line
      }
    }
    return null
  }
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed) return trimmed
    }
  }
  return undefined
}

const MAX_CLI_LOG_SNIPPET_CHARS = 400

function clipCliLogText(text: string, maxChars = MAX_CLI_LOG_SNIPPET_CHARS): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars)}...` : normalized
}

function extractCliErrorDetails(
  parsed: Record<string, unknown> | null,
  stderr: string,
  fallback?: unknown
): string {
  if (parsed) {
    const errField = parsed.error
    if (typeof errField === 'string' && errField.trim()) return errField.trim()
    if (isRecord(errField)) {
      const code = pickNonEmptyString(errField.code)
      const msg = pickNonEmptyString(errField.message, errField.detail)
      if (code && msg) {
        return msg.toLowerCase().startsWith(code.toLowerCase()) ? msg : `${code}: ${msg}`
      }
      if (msg) return msg
      if (code) return code
    }
    const topMsg = pickNonEmptyString(parsed.message, parsed.detail)
    if (topMsg) return topMsg
  }
  if (stderr.trim()) return stderr.trim()
  return fallback !== undefined ? formatError(fallback) : 'Orca CLI 执行失败'
}

function extractCliErrorFromUnknown(err: unknown): string {
  const errObj = err as { stdout?: unknown; stderr?: unknown } | null | undefined
  const stdoutText = typeof errObj?.stdout === 'string' ? errObj.stdout : ''
  const stderrText = typeof errObj?.stderr === 'string' ? errObj.stderr : ''
  const parsed = stdoutText ? parseOrcaCliJson(stdoutText) : null
  if (parsed || stderrText.trim()) {
    return extractCliErrorDetails(parsed, stderrText, err)
  }
  if (stdoutText.trim()) {
    return stdoutText.trim()
  }
  return formatError(err)
}

function formatCliFallbackLogDetails(err: unknown): string {
  const errObj = err as { stdout?: unknown; stderr?: unknown } | null | undefined
  const stdoutText = typeof errObj?.stdout === 'string' ? errObj.stdout : ''
  const stderrText = typeof errObj?.stderr === 'string' ? errObj.stderr : ''
  const summary = clipCliLogText(extractCliErrorFromUnknown(err))

  const parts: string[] = [summary]
  const stderrSnippet = clipCliLogText(stderrText)
  if (stderrSnippet && !summary.includes(stderrSnippet)) {
    parts.push(`stderr=${stderrSnippet}`)
  }
  const stdoutSnippet = clipCliLogText(stdoutText)
  if (stdoutSnippet && !summary.includes(stdoutSnippet)) {
    parts.push(`stdout=${stdoutSnippet}`)
  }
  return parts.join(' | ')
}

function resolveLaunchSurfaceFromResult(data: Record<string, unknown>): LaunchSurface {
  const outcome = isRecord(data.outcome) ? data.outcome : null
  const receipt = isRecord(data.receipt) ? data.receipt : null
  const launch = isRecord(data.launch) ? data.launch : null
  const agentObj = isRecord(data.agent) ? data.agent : null

  const rawSurface = pickNonEmptyString(
    data.surface,
    outcome?.surface,
    outcome?.kind,
    receipt?.surface,
    launch?.surface,
    agentObj?.surface
  )
  if (!rawSurface) return 'chat'
  const lower = rawSurface.toLowerCase()
  if (lower.includes('terminal')) return 'terminal'
  if (lower.includes('chat')) return 'chat'
  return 'chat'
}

function extractOrcaCliLaunchResult(
  data: Record<string, unknown>,
  opts?: { allowTopLevelId?: boolean }
): {
  workspaceId?: string
  terminalId?: string
  sessionId?: string
  branchName?: string
  surface: LaunchSurface
} {
  const worktreeObj = isRecord(data.worktree) ? data.worktree : null
  const workspaceObj = isRecord(data.workspace) ? data.workspace : null
  const terminalObj = isRecord(data.terminal) ? data.terminal : null
  const launchObj = isRecord(data.launch) ? data.launch : null
  const agentObj = isRecord(data.agent) ? data.agent : null
  const outcomeObj = isRecord(data.outcome) ? data.outcome : null
  const receiptObj = isRecord(data.receipt) ? data.receipt : null
  const sessionObj = isRecord(data.session) ? data.session : null

  const workspaceId = pickNonEmptyString(
    data.workspaceId,
    data.worktreeId,
    worktreeObj?.id,
    workspaceObj?.id,
    opts?.allowTopLevelId ? data.id : undefined
  )
  const terminalId = pickNonEmptyString(
    data.terminalId,
    terminalObj?.id,
    launchObj?.terminalId,
    agentObj?.terminalId,
    outcomeObj?.terminalId,
    receiptObj?.terminalId
  )
  const sessionId = pickNonEmptyString(
    data.sessionId,
    data.chatSessionId,
    data.conversationId,
    sessionObj?.id,
    launchObj?.sessionId,
    agentObj?.sessionId,
    outcomeObj?.sessionId,
    receiptObj?.sessionId
  )
  const branchName = pickNonEmptyString(
    data.branchName,
    data.branch,
    worktreeObj?.branch,
    workspaceObj?.branch
  )
  return {
    workspaceId,
    terminalId,
    sessionId,
    branchName,
    surface: resolveLaunchSurfaceFromResult(data)
  }
}

function mapOrcaWorkspaceSummary(w: {
  id: string
  name: string
  kind: 'worktree' | 'folder'
  projectId?: string | null
  project?: string | null
  branch: string | null
  hostId: string | null
  path: string
}): OrcaWorkspaceSummary {
  return {
    id: w.id,
    name: w.name,
    kind: w.kind,
    projectId: w.projectId ?? null,
    project: w.project ?? null,
    branch: w.branch,
    hostId: w.hostId,
    path: w.path
  }
}

function shouldFallbackToHostApi(err: unknown): boolean {
  const errObj = err as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown }
  const code = typeof errObj?.code === 'string' ? errObj.code : ''
  const stdoutText = typeof errObj?.stdout === 'string' ? errObj.stdout : ''
  const stderrText = typeof errObj?.stderr === 'string' ? errObj.stderr : ''
  const parsed = stdoutText ? parseOrcaCliJson(stdoutText) : null
  const combined = [
    extractCliErrorDetails(parsed, stderrText, err),
    stderrText,
    typeof errObj?.message === 'string' ? errObj.message : ''
  ]
    .filter(Boolean)
    .join('\n')

  // 若 CLI 已创建好 Worktree 并提示 --retry-launch，禁止回退 workspace.create 避免重复建分支
  if (/--retry-launch/i.test(combined)) {
    return false
  }

  if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') {
    return true
  }

  return /--surface|surface\s+chat|cannot open as a chat|chat\b[^\n]*(not supported|unsupported|unavailable|refused)|only supports?\s+terminal|terminal\s+only|unknown (option|flag|argument)|unrecognized (option|flag|argument)|ECONNREFUSED|not running|cannot connect|failed to connect|enoent/i.test(
    combined
  )
}

function createHostError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function defaultClipboardWrite(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const platform = process.platform
    const [cmd, args]: [string, string[]] =
      platform === 'darwin'
        ? ['pbcopy', []]
        : platform === 'win32'
          ? ['clip', []]
          : ['xclip', ['-selection', 'clipboard']]

    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
    })
    child.on('error', (err) => reject(err))
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(stderr.trim() || `${cmd} 退出码 ${code}`))
    })
    child.stdin?.end(text, 'utf8')
  })
}

async function resolveConfig(orca: OrcaWorkerApi): Promise<ResolvedConfig> {
  const env = getEnv()
  const [secretToken, allSettings] = await Promise.all([
    orca.secrets.get(SECRET_TOKEN_KEY),
    orca.settings.get()
  ])

  const trimmedSecret = typeof secretToken === 'string' ? secretToken.trim() : ''
  const envToken = pickNonEmptyString(env.TAPD_ACCESS_TOKEN, env.TAPD_TOKEN, env.TAPD_API_TOKEN) ?? ''

  const token = trimmedSecret || envToken
  const tokenSource: 'secret' | 'env' | 'none' = trimmedSecret
    ? 'secret'
    : envToken
      ? 'env'
      : 'none'

  const settingEndpoint =
    typeof allSettings.apiEndpoint === 'string' ? allSettings.apiEndpoint.trim() : ''
  const envEndpoint = (env.TAPD_API_ENDPOINT ?? '').trim()
  const isCustomSettingEndpoint =
    Boolean(settingEndpoint) && normalizeEndpoint(settingEndpoint) !== DEFAULT_TAPD_API_ENDPOINT
  const apiEndpoint = normalizeEndpoint(
    isCustomSettingEndpoint ? settingEndpoint : envEndpoint || settingEndpoint || DEFAULT_TAPD_API_ENDPOINT
  )

  const workspaceIdsSetting =
    typeof allSettings.workspaceIds === 'string' ? allSettings.workspaceIds.trim() : ''
  const settingWsIds = parseWorkspaceIdList(workspaceIdsSetting)
  const envWsIds = parseWorkspaceIdList(
    pickNonEmptyString(env.TAPD_WORKSPACE_IDS, env.TAPD_WORKSPACE_ID) ?? ''
  )
  const configuredWorkspaceIds = settingWsIds.length > 0 ? settingWsIds : envWsIds

  const currentUserOverride =
    typeof allSettings.currentUser === 'string' ? allSettings.currentUser.trim() : ''

  const rawPoll = allSettings.pollIntervalSec
  const pollIntervalSec =
    typeof rawPoll === 'number' && Number.isFinite(rawPoll)
      ? Math.max(0, Math.min(3600, Math.round(rawPoll)))
      : 300

  return {
    token,
    tokenSource,
    apiEndpoint,
    workspaceIdsSetting,
    configuredWorkspaceIds,
    currentUserOverride,
    pollIntervalSec
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseCache(raw: JsonValue | null): CachedPayload | null {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.items)) return null
  const rawWorkspaces = Array.isArray(raw.workspaces) ? (raw.workspaces as unknown[]) : []
  return {
    version: 1,
    syncedAt: typeof raw.syncedAt === 'number' ? raw.syncedAt : Date.now(),
    apiEndpoint: typeof raw.apiEndpoint === 'string' ? raw.apiEndpoint : DEFAULT_TAPD_API_ENDPOINT,
    currentUser: isRecord(raw.currentUser)
      ? {
          id: String(raw.currentUser.id ?? ''),
          nick: String(raw.currentUser.nick ?? ''),
          name: String(raw.currentUser.name ?? '')
        }
      : null,
    workspaces: rawWorkspaces
      .filter(isRecord)
      .map((w) => ({ id: String(w.id ?? ''), name: String(w.name ?? '') }))
      .filter((w) => Boolean(w.id)),
    statusMaps: isRecord(raw.statusMaps)
      ? (raw.statusMaps as unknown as Record<string, WorkspaceStatusMaps>)
      : {},
    iterations: isRecord(raw.iterations) ? (raw.iterations as unknown as Record<string, string>) : {},
    items: raw.items as unknown as WorkItem[]
  }
}

function stripItemDescription(item: WorkItem): WorkItem {
  if (!item.descriptionMarkdown) return item
  return { ...item, descriptionMarkdown: '' }
}

function prioritizeItemsForRetention(items: readonly WorkItem[]): WorkItem[] {
  return [...items].sort((a, b) => {
    if (a.isClosed !== b.isClosed) return a.isClosed ? 1 : -1
    return (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0)
  })
}

function sortItemsByModifiedDesc(items: readonly WorkItem[]): WorkItem[] {
  return [...items].sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0))
}

function pickReferencedIterations(items: readonly WorkItem[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of items) {
    if (item.iterationId && item.iterationName) {
      out[item.iterationId] = item.iterationName
    }
  }
  return out
}

function fitListPayloadToBudget<T>(
  items: readonly WorkItem[],
  maxBytes: number,
  build: (keptItems: WorkItem[], iterations: Record<string, string>) => T,
  preserveDescriptionsIfFits = false
): { payload: T; keptCount: number; bytes: number } {
  if (preserveDescriptionsIfFits) {
    const initialItems = sortItemsByModifiedDesc(items)
    const initialPayload = build(initialItems, pickReferencedIterations(initialItems))
    const initialBytes = measureJsonUtf8Bytes(initialPayload)
    if (initialBytes <= maxBytes) {
      return { payload: initialPayload, keptCount: initialItems.length, bytes: initialBytes }
    }
  }

  const prioritized = prioritizeItemsForRetention(items).map(stripItemDescription)
  const fullSorted = sortItemsByModifiedDesc(prioritized)
  const fullPayload = build(fullSorted, pickReferencedIterations(fullSorted))
  const fullBytes = measureJsonUtf8Bytes(fullPayload)
  if (fullBytes <= maxBytes) {
    return { payload: fullPayload, keptCount: fullSorted.length, bytes: fullBytes }
  }

  let lo = 0
  let hi = prioritized.length
  let bestPayload = build([], {})
  let bestCount = 0
  let bestBytes = measureJsonUtf8Bytes(bestPayload)

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const candidateItems = sortItemsByModifiedDesc(prioritized.slice(0, mid))
    const candidatePayload = build(candidateItems, pickReferencedIterations(candidateItems))
    const candidateBytes = measureJsonUtf8Bytes(candidatePayload)
    if (candidateBytes <= maxBytes) {
      bestPayload = candidatePayload
      bestCount = mid
      bestBytes = candidateBytes
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  return { payload: bestPayload, keptCount: bestCount, bytes: bestBytes }
}

function fitCachePayloadToBudget(
  payload: CachedPayload,
  maxBytes = MAX_STORAGE_BYTES
): { payload: CachedPayload; keptCount: number; bytes: number } {
  return fitListPayloadToBudget(
    payload.items,
    maxBytes,
    (keptItems, iterations) => ({
      ...payload,
      statusMaps: {},
      iterations,
      items: keptItems
    }),
    false
  )
}

export function fitSnapshotToBudget(
  snapshot: TapdSnapshot,
  maxBytes = MAX_PANEL_PAYLOAD_BYTES
): TapdSnapshot {
  const { payload } = fitListPayloadToBudget(
    snapshot.items,
    maxBytes,
    (keptItems, iterations) => ({
      ...snapshot,
      iterations,
      items: keptItems
    }),
    true
  )
  return payload
}

function clipError(error: string | null): string | null {
  if (!error) return null
  return error.length > MAX_ERROR_CHARS ? `${error.slice(0, MAX_ERROR_CHARS)}...` : error
}

function rememberBounded<V>(cache: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (cache.has(key)) {
    cache.delete(key)
  } else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

function buildSnapshotFromState(
  config: ResolvedConfig,
  cache: CachedPayload | null,
  fromCache: boolean,
  error: string | null
): TapdSnapshot {
  const currentUser = cache?.currentUser ?? null
  const items = cache?.items ?? []
  const userNeedles = collectUserNeedles(currentUser, config.currentUserOverride)
  const pendingCounts: TapdCounts = computePendingCounts(items, userNeedles)

  return fitSnapshotToBudget({
    configured: Boolean(config.token),
    tokenSource: config.tokenSource,
    apiEndpoint: config.apiEndpoint,
    workspaceIdsSetting: config.workspaceIdsSetting,
    currentUser,
    currentUserOverride: config.currentUserOverride,
    workspaces: cache?.workspaces ?? [],
    iterations: pickReferencedIterations(items),
    items,
    pendingCounts,
    syncedAt: cache?.syncedAt ?? null,
    fromCache,
    error: clipError(error)
  })
}

async function updateStatusBar(orca: OrcaWorkerApi, snapshot: TapdSnapshot): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  try {
    if (!snapshot.configured) {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        icon: 'bug',
        text: 'TAPD 未配置',
        tone: 'neutral',
        tooltip: '尚未配置 TAPD Token，请在右侧 TAPD 面板完成配置'
      })
      return
    }

    if (snapshot.error && snapshot.items.length === 0) {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        icon: 'bug',
        text: 'TAPD 异常',
        tone: 'danger',
        tooltip: `TAPD 同步失败：${snapshot.error}`
      })
      return
    }

    const { total, bug, story, task } = snapshot.pendingCounts
    const tone = bug > 0 ? 'warning' : total > 0 ? 'accent' : 'success'
    const tooltip = `TAPD 待处理 ${total} 项（缺陷 ${bug} / 需求 ${story} / 任务 ${task}）· 点击刷新`

    await orca.host.call('statusBar.update', {
      id: STATUS_BAR_ITEM_ID,
      icon: 'bug',
      text: `TAPD ${total}`,
      tone,
      tooltip
    })
  } catch (err) {
    orca.log(`更新状态栏失败: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

interface WorkerRuntime {
  pollTimer: ReturnType<typeof setInterval> | null
  pollScheduleGeneration: number
  activeController: AbortController | null
  disposables: { dispose(): void }[]
  latestItems: WorkItem[]
  latestWorkspaces: OrcaWorkspaceSummary[]
  latestSnapshot: TapdSnapshot | null
  inFlightRefresh: Promise<TapdSnapshot> | null
  syncGeneration: number
  suppressSettingsSync: boolean
  detailCache: Map<string, string>
  commentsCache: Map<string, WorkItemComment[]>
}

let runtime: WorkerRuntime | null = null

export function deactivate(): void {
  if (!runtime) return
  runtime.pollScheduleGeneration += 1
  if (runtime.pollTimer) {
    clearInterval(runtime.pollTimer)
    runtime.pollTimer = null
  }
  runtime.syncGeneration += 1
  runtime.activeController?.abort()
  runtime.activeController = null
  for (const d of runtime.disposables) {
    try {
      d.dispose()
    } catch {
      // ignore cleanup errors
    }
  }
  runtime.disposables = []
  runtime.latestItems = []
  runtime.latestWorkspaces = []
  runtime.latestSnapshot = null
  runtime.inFlightRefresh = null
  runtime.detailCache.clear()
  runtime.commentsCache.clear()
  runtime = null
}

export default function activate(orca: OrcaWorkerApi): void {
  deactivate()

  const state: WorkerRuntime = {
    pollTimer: null,
    pollScheduleGeneration: 0,
    activeController: null,
    disposables: [],
    latestItems: [],
    latestWorkspaces: [],
    latestSnapshot: null,
    inFlightRefresh: null,
    syncGeneration: 0,
    suppressSettingsSync: false,
    detailCache: new Map(),
    commentsCache: new Map()
  }
  runtime = state

  async function readCachedPayload(): Promise<CachedPayload | null> {
    try {
      const raw = await orca.storage.get(CACHE_STORAGE_KEY)
      return parseCache(raw)
    } catch {
      return null
    }
  }

  async function writeCachedPayload(payload: CachedPayload): Promise<void> {
    const { payload: fitted, keptCount, bytes } = fitCachePayloadToBudget(payload, MAX_STORAGE_BYTES)
    if (keptCount < payload.items.length) {
      orca.log(
        `缓存体积超出 ${Math.round(MAX_STORAGE_BYTES / 1024)} KiB 上限，已截断保留 ${keptCount}/${payload.items.length} 条（${bytes} bytes）`
      )
    }
    try {
      await orca.storage.set(CACHE_STORAGE_KEY, fitted as unknown as JsonValue)
    } catch (err) {
      // 存储写入失败仅记日志，不中断主流程，绝不丢弃已拉取的内存数据
      orca.log(`写入本地缓存失败，保留内存数据继续运行: ${formatError(err)}`)
    }
  }

  function postUpdatedSnapshot(snapshot: TapdSnapshot, alreadyFitted = false): TapdSnapshot {
    const safe = alreadyFitted ? snapshot : fitSnapshotToBudget(snapshot, MAX_PANEL_PAYLOAD_BYTES)
    try {
      orca.panels.post('tapd.updated', safe)
    } catch (err) {
      orca.log(`推送 tapd.updated 面板事件失败: ${formatError(err)}`)
    }
    return safe
  }

  async function syncFromTapd(
    signal?: AbortSignal,
    opts?: { forceRestart?: boolean }
  ): Promise<TapdSnapshot> {
    if (signal?.aborted && !opts?.forceRestart && state.latestSnapshot) {
      return state.latestSnapshot
    }

    if (opts?.forceRestart) {
      state.syncGeneration += 1
      state.activeController?.abort()
      state.activeController = null
      state.inFlightRefresh = null
    } else if (state.inFlightRefresh) {
      return state.inFlightRefresh
    }

    const generation = state.syncGeneration
    const isCancelled = (): boolean =>
      runtime !== state || generation !== state.syncGeneration || Boolean(signal?.aborted)

    const run = (async (): Promise<TapdSnapshot> => {
      const config = await resolveConfig(orca)
      const cached = await readCachedPayload()

      if (isCancelled()) {
        return state.latestSnapshot ?? buildSnapshotFromState(config, cached, Boolean(cached), null)
      }

      if (!config.token) {
        const unconfigured = buildSnapshotFromState(config, null, false, null)
        state.latestSnapshot = unconfigured
        await updateStatusBar(orca, unconfigured)
        return unconfigured
      }

      const controller = new AbortController()
      state.activeController = controller
      const onExternalAbort = () => controller.abort()
      if (signal?.aborted) {
        controller.abort()
      } else {
        signal?.addEventListener('abort', onExternalAbort, { once: true })
      }

      try {
        const clientOpts = {
          token: config.token,
          endpoint: config.apiEndpoint,
          fetch: customFetch,
          signal: controller.signal
        }

        const [userResult, accessibleResult] = await Promise.allSettled([
          fetchCurrentUser(clientOpts),
          fetchAccessibleWorkspaces(clientOpts)
        ])

        if (isCancelled()) {
          return state.latestSnapshot ?? buildSnapshotFromState(config, cached, Boolean(cached), null)
        }

        const currentUser =
          userResult.status === 'fulfilled'
            ? userResult.value
            : cached?.currentUser ?? null

        if (userResult.status === 'rejected' && !config.currentUserOverride) {
          orca.log(`识别 TAPD 当前用户失败: ${formatError(userResult.reason)}`)
        }

        const accessibleWorkspaces =
          accessibleResult.status === 'fulfilled' ? accessibleResult.value : []
        const workspaceNameMap = new Map(accessibleWorkspaces.map((w) => [w.id, w.name]))

        const workspaces: TapdWorkspaceInfo[] =
          config.configuredWorkspaceIds.length > 0
            ? config.configuredWorkspaceIds.map((id) => ({
                id,
                name: workspaceNameMap.get(id) ?? `项目 ${id}`
              }))
            : accessibleWorkspaces

        if (workspaces.length === 0) {
          if (accessibleResult.status === 'rejected') {
            throw accessibleResult.reason
          }
          throw new Error('未找到可访问的 TAPD 项目，请在设置中配置 workspaceIds 或检查 Token 权限')
        }

        const userNeedles = collectUserNeedles(currentUser, config.currentUserOverride)

        const wsResults = await Promise.allSettled(
          workspaces.map((ws) => fetchWorkspaceWorkItems(clientOpts, ws, userNeedles))
        )

        if (isCancelled()) {
          return state.latestSnapshot ?? buildSnapshotFromState(config, cached, Boolean(cached), null)
        }

        const allItems: WorkItem[] = []
        const errors: string[] = []

        for (let i = 0; i < wsResults.length; i += 1) {
          const result = wsResults[i]
          const ws = workspaces[i]
          if (result.status === 'fulfilled') {
            allItems.push(...result.value.items)
          } else {
            errors.push(`${ws.name}(${ws.id}): ${formatError(result.reason)}`)
          }
        }

        if (errors.length === workspaces.length) {
          throw new Error(errors.join('；'))
        }

        const deduped = new Map<string, WorkItem>()
        for (const item of allItems) {
          if (!deduped.has(item.key)) deduped.set(item.key, stripItemDescription(item))
        }
        const sortedItems = sortItemsByModifiedDesc(Array.from(deduped.values()))
        state.latestItems = sortedItems

        const cachePayload: CachedPayload = {
          version: 1,
          syncedAt: Date.now(),
          apiEndpoint: config.apiEndpoint,
          currentUser,
          workspaces,
          statusMaps: {},
          iterations: pickReferencedIterations(sortedItems),
          items: sortedItems
        }

        const partialError = errors.length > 0 ? `部分项目拉取失败：${errors.join('；')}` : null
        const snapshot = buildSnapshotFromState(config, cachePayload, false, partialError)
        state.latestSnapshot = snapshot

        await writeCachedPayload(cachePayload)
        if (isCancelled()) {
          return state.latestSnapshot ?? snapshot
        }
        await updateStatusBar(orca, snapshot)
        if (isCancelled()) {
          return state.latestSnapshot ?? snapshot
        }
        return postUpdatedSnapshot(snapshot, true)
      } catch (err) {
        if (isCancelled()) {
          return state.latestSnapshot ?? buildSnapshotFromState(config, cached, Boolean(cached), null)
        }
        const message = formatError(err)
        orca.log(`同步 TAPD 工作项失败: ${message}`)
        const fallbackCache: CachedPayload | null =
          cached ??
          (state.latestItems.length > 0 && state.latestSnapshot
            ? {
                version: 1,
                syncedAt: state.latestSnapshot.syncedAt ?? Date.now(),
                apiEndpoint: config.apiEndpoint,
                currentUser: state.latestSnapshot.currentUser,
                workspaces: state.latestSnapshot.workspaces,
                statusMaps: {},
                iterations: pickReferencedIterations(state.latestItems),
                items: state.latestItems
              }
            : null)
        const fallback = buildSnapshotFromState(config, fallbackCache, Boolean(fallbackCache), message)
        state.latestSnapshot = fallback
        await updateStatusBar(orca, fallback)
        if (isCancelled()) {
          return state.latestSnapshot ?? fallback
        }
        return postUpdatedSnapshot(fallback, true)
      } finally {
        signal?.removeEventListener('abort', onExternalAbort)
        if (state.activeController === controller) {
          state.activeController = null
        }
      }
    })()

    state.inFlightRefresh = run
    try {
      return await run
    } finally {
      if (state.inFlightRefresh === run) {
        state.inFlightRefresh = null
      }
    }
  }

  async function reschedulePolling(): Promise<void> {
    const pollGen = ++state.pollScheduleGeneration
    if (state.pollTimer) {
      clearInterval(state.pollTimer)
      state.pollTimer = null
    }
    const config = await resolveConfig(orca)
    if (
      runtime !== state ||
      pollGen !== state.pollScheduleGeneration ||
      config.pollIntervalSec <= 0
    ) {
      return
    }
    if (state.pollTimer) {
      clearInterval(state.pollTimer)
      state.pollTimer = null
    }
    const timer = setInterval(() => {
      void syncFromTapd()
    }, config.pollIntervalSec * 1000)
    const maybeNodeTimer = timer as unknown as { unref?: () => void }
    maybeNodeTimer.unref?.()
    state.pollTimer = timer
  }

  // 1. 面板初始化：优先秒返内存/本地缓存
  state.disposables.push(
    orca.panels.handle('tapd.bootstrap', async () => {
      const config = await resolveConfig(orca)
      const cached = await readCachedPayload()
      if (!cached && config.token && state.latestSnapshot && state.latestSnapshot.items.length > 0) {
        const inMemory = fitSnapshotToBudget({
          ...state.latestSnapshot,
          configured: true,
          tokenSource: config.tokenSource,
          apiEndpoint: config.apiEndpoint,
          workspaceIdsSetting: config.workspaceIdsSetting,
          currentUserOverride: config.currentUserOverride
        })
        state.latestSnapshot = inMemory
        await updateStatusBar(orca, inMemory)
        return inMemory
      }
      const snapshot = buildSnapshotFromState(config, cached, Boolean(cached), null)
      if (cached && state.latestItems.length === 0) {
        state.latestItems = cached.items
      }
      state.latestSnapshot = snapshot
      await updateStatusBar(orca, snapshot)
      return snapshot
    })
  )

  // 2. 手动/主动刷新
  state.disposables.push(
    orca.panels.handle('tapd.refresh', async (_input, { signal }) => {
      return syncFromTapd(signal)
    })
  )

  // 3a. 按需拉取单条工作项详细描述（带内存缓存）
  state.disposables.push(
    orca.panels.handle('tapd.detail', async (input, { signal }) => {
      const key = buildWorkItemKey(input.kind, input.workspaceId, input.id)
      if (!input.force && state.detailCache.has(key)) {
        return { descriptionMarkdown: state.detailCache.get(key) ?? '' }
      }
      const config = await resolveConfig(orca)
      if (!config.token) {
        throw createHostError('action_failed', '请先配置 TAPD Token')
      }
      const detail = await fetchWorkItemDetail(
        {
          token: config.token,
          endpoint: config.apiEndpoint,
          fetch: customFetch,
          signal
        },
        input.workspaceId,
        input.kind,
        input.id
      )
      rememberBounded(state.detailCache, key, detail.descriptionMarkdown, MAX_DETAIL_CACHE_ENTRIES)
      return { descriptionMarkdown: detail.descriptionMarkdown }
    })
  )

  // 3b. 按需拉取只读评论
  state.disposables.push(
    orca.panels.handle('tapd.comments', async (input, { signal }) => {
      const config = await resolveConfig(orca)
      if (!config.token) {
        throw createHostError('action_failed', '请先配置 TAPD Token')
      }
      const comments = await fetchWorkItemComments(
        {
          token: config.token,
          endpoint: config.apiEndpoint,
          fetch: customFetch,
          signal
        },
        input.workspaceId,
        input.kind,
        input.id
      )
      rememberBounded(
        state.commentsCache,
        buildWorkItemKey(input.kind, input.workspaceId, input.id),
        comments,
        MAX_COMMENTS_CACHE_ENTRIES
      )
      return { comments }
    })
  )

  // 4. Token 校验并保存到 secrets:own，同时按需更新设置
  state.disposables.push(
    orca.panels.handle('tapd.saveToken', async (input: SaveTokenInput, { signal }): Promise<SaveTokenOutput> => {
      const token = String(input.token ?? '').trim()
      if (!token) {
        throw createHostError('invalid_params', 'Token 不能为空')
      }

      const currentConfig = await resolveConfig(orca)
      const endpoint = normalizeEndpoint(input.apiEndpoint?.trim() || currentConfig.apiEndpoint)

      let user: TapdUserInfo | null = null
      let workspaces: TapdWorkspaceInfo[] = []
      try {
        const clientOpts = { token, endpoint, fetch: customFetch, signal }
        const [u, ws] = await Promise.all([
          fetchCurrentUser(clientOpts),
          fetchAccessibleWorkspaces(clientOpts).catch(() => [])
        ])
        user = u
        workspaces = ws
      } catch (err) {
        const snapshot =
          state.latestSnapshot ?? buildSnapshotFromState(currentConfig, await readCachedPayload(), true, null)
        return {
          ok: false,
          user: null,
          workspaces: [],
          snapshot,
          error: `Token 校验失败：${formatError(err)}`
        }
      }

      state.suppressSettingsSync = true
      try {
        await orca.secrets.set(SECRET_TOKEN_KEY, token)
        if (typeof input.workspaceIds === 'string') {
          await orca.settings.set('workspaceIds', input.workspaceIds.trim())
        }
        if (typeof input.apiEndpoint === 'string' && input.apiEndpoint.trim()) {
          await orca.settings.set('apiEndpoint', normalizeEndpoint(input.apiEndpoint))
        }
        if (typeof input.currentUser === 'string') {
          await orca.settings.set('currentUser', input.currentUser.trim())
        }
      } finally {
        state.suppressSettingsSync = false
      }

      state.detailCache.clear()
      state.commentsCache.clear()
      const snapshot = await syncFromTapd(signal, { forceRestart: true })
      return {
        ok: true,
        user,
        workspaces,
        snapshot
      }
    })
  )

  // 5. 清除本地安全存储的 Token
  state.disposables.push(
    orca.panels.handle('tapd.clearToken', async () => {
      state.syncGeneration += 1
      state.activeController?.abort()
      state.activeController = null
      state.inFlightRefresh = null
      state.detailCache.clear()
      state.commentsCache.clear()
      state.latestItems = []

      await orca.secrets.delete(SECRET_TOKEN_KEY)
      try {
        await orca.storage.delete(CACHE_STORAGE_KEY)
      } catch (err) {
        orca.log(`清理本地缓存失败: ${formatError(err)}`)
      }

      const config = await resolveConfig(orca)
      if (config.token) {
        return syncFromTapd(undefined, { forceRestart: true })
      }
      const snapshot = buildSnapshotFromState(config, null, false, null)
      state.latestSnapshot = snapshot
      await updateStatusBar(orca, snapshot)
      return postUpdatedSnapshot(snapshot, true)
    })
  )

  // 6. 读取 Orca 已注册项目、工作区列表与本机可用 Agent
  state.disposables.push(
    orca.panels.handle('tapd.targets', async (): Promise<OrcaTargetsResponse> => {
      const [projectRes, workspaceRes, contextRes] = await Promise.allSettled([
        orca.host.call('project.list'),
        orca.host.call('workspace.list'),
        orca.host.call('workspace.readContext')
      ])

      const projects =
        projectRes.status === 'fulfilled'
          ? projectRes.value.projects
              .filter((p) => !p.hidden)
              .map((p) => ({
                id: p.id,
                name: p.name,
                kind: p.kind,
                hostId: p.hostId,
                path: p.path
              }))
          : []

      const workspaces =
        workspaceRes.status === 'fulfilled'
          ? workspaceRes.value.workspaces.map(mapOrcaWorkspaceSummary)
          : []

      state.latestWorkspaces = workspaces

      const focusedWorkspaceId =
        contextRes.status === 'fulfilled' ? contextRes.value?.workspaceId ?? null : null

      const agents = detectAvailableAgents()

      return { projects, workspaces, focusedWorkspaceId, agents }
    })
  )

  async function runOrcaCliJson(
    args: readonly string[],
    signal?: AbortSignal
  ): Promise<{ cliPath: string; data: Record<string, unknown> }> {
    const cliPath = customOrcaCliPathResolver ? customOrcaCliPathResolver() : resolveOrcaCliPath()
    if (!cliPath) {
      const err = new Error('未找到本机 orca CLI 可执行文件') as Error & { code?: string }
      err.code = 'ENOENT'
      throw err
    }

    const executor = customOrcaCliExecutor ?? defaultExecOrcaCli
    const result = await executor(cliPath, args, {
      env: buildOrcaCliEnv(getEnv()),
      timeout: ORCA_CLI_TIMEOUT_MS,
      maxBuffer: ORCA_CLI_MAX_BUFFER_BYTES,
      signal
    })

    const parsed = parseOrcaCliJson(result.stdout)
    if (parsed && parsed.ok === false) {
      const err = new Error(extractCliErrorDetails(parsed, result.stderr)) as Error & {
        stdout?: string
        stderr?: string
      }
      err.stdout = result.stdout
      err.stderr = result.stderr
      throw err
    }

    const data = parsed && isRecord(parsed.result) ? parsed.result : parsed ?? {}
    return { cliPath, data }
  }

  async function renameWorkspaceDisplayTitle(workspaceId: string, name: string): Promise<string | undefined> {
    if (!workspaceId || !name || !orca.host.has('workspace.rename')) {
      return undefined
    }
    try {
      const renamed = await orca.host.call('workspace.rename', { workspaceId, name })
      return pickNonEmptyString(renamed?.name) ?? name
    } catch (err) {
      orca.log(`重命名 Worktree 显示标题失败 (${workspaceId}): ${formatError(err)}`)
      return undefined
    }
  }

  // 7. 一键创建 Worktree 或在已有工作区启动 Agent（优先通过 Orca CLI 以会话形式打开，必要时回退 Host API）
  state.disposables.push(
    orca.panels.handle('tapd.startWork', async (input: StartWorkInput, { signal }): Promise<StartWorkOutput> => {
      const agent = String(input.agent ?? '').trim()
      if (!agent) {
        throw createHostError('invalid_params', '请选择目标 Agent')
      }

      const inMemory = state.latestItems.length > 0 ? state.latestItems : state.latestSnapshot?.items ?? []
      const cached = inMemory.length > 0 ? inMemory : (await readCachedPayload())?.items ?? []
      const item = cached.find((entry) => entry.key === input.itemKey)
      if (!item) {
        throw createHostError('invalid_params', '未找到目标工作项，请先刷新列表')
      }

      let descriptionMarkdown = item.descriptionMarkdown
      if (!descriptionMarkdown) {
        if (state.detailCache.has(item.key)) {
          descriptionMarkdown = state.detailCache.get(item.key) ?? ''
        } else {
          const config = await resolveConfig(orca)
          if (config.token) {
            try {
              const detail = await fetchWorkItemDetail(
                {
                  token: config.token,
                  endpoint: config.apiEndpoint,
                  fetch: customFetch,
                  signal
                },
                item.workspaceId,
                item.kind,
                item.id
              )
              descriptionMarkdown = detail.descriptionMarkdown
              rememberBounded(state.detailCache, item.key, descriptionMarkdown, MAX_DETAIL_CACHE_ENTRIES)
            } catch (err) {
              orca.log(`启动 Agent 前拉取工作项详情失败: ${formatError(err)}`)
            }
          }
        }
      }

      const itemWithDetail = descriptionMarkdown ? { ...item, descriptionMarkdown } : item
      const comments = state.commentsCache.get(item.key) ?? []
      const prompt = buildAgentPrompt(itemWithDetail, comments, input.extraPrompt, {
        autoRenameWorktree: input.mode === 'new-worktree'
      })

      if (input.mode === 'new-worktree') {
        const projectId = String(input.projectId ?? '').trim()
        if (!projectId) {
          throw createHostError('invalid_params', '请选择目标项目')
        }
        const branchName = normalizeBranchName(input.branchName ?? '') || buildDefaultBranchName(item.kind, item.id)
        const worktreeSlug = stripBranchPrefixForWorktreeSlug(branchName)
        const displayTitle = buildWorktreeDisplayTitle(item)
        const baseBranch = input.baseBranch?.trim()
        const hostId = input.hostId?.trim()

        const cliArgs: string[] = [
          'worktree',
          'create',
          '--repo',
          resolveRepoSelector(projectId),
          '--name',
          worktreeSlug,
          '--branch',
          branchName,
          '--agent',
          agent,
          '--surface',
          'chat',
          '--prompt',
          prompt,
          '--no-parent',
          '--activate',
          '--json'
        ]
        const itemUrl = item.url?.trim()
        if (itemUrl) {
          const shortId = item.shortId?.trim()
          const comment = shortId ? `TAPD #${shortId}: ${itemUrl}` : `TAPD: ${itemUrl}`
          cliArgs.push('--comment', comment)
        }
        if (baseBranch) {
          cliArgs.push('--base-branch', baseBranch)
        }
        if (hostId && hostId !== 'local') {
          cliArgs.push('--host', hostId)
        }

        try {
          const { data } = await runOrcaCliJson(cliArgs, signal)
          const parsed = extractOrcaCliLaunchResult(data, { allowTopLevelId: true })
          const workspaceId = parsed.workspaceId ?? ''
          const resolvedBranch = parsed.branchName ?? branchName
          const workspaceName = await renameWorkspaceDisplayTitle(workspaceId, displayTitle)

          return {
            workspaceId,
            ...(workspaceName ? { workspaceName } : {}),
            ...(parsed.terminalId ? { terminalId: parsed.terminalId } : {}),
            ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
            branchName: resolvedBranch,
            mode: 'new-worktree',
            surface: parsed.surface
          }
        } catch (err) {
          if (!shouldFallbackToHostApi(err)) {
            throw createHostError('action_failed', extractCliErrorFromUnknown(err))
          }
          orca.log(
            `通过 orca CLI 以会话形式创建 Worktree 不可用，已回退 Host API: ${formatCliFallbackLogDetails(err)}`
          )
        }

        const createParams: {
          projectId: string
          hostId?: string
          name?: string
          baseBranch?: string
          agent?: string
          prompt?: string
          open?: boolean
        } = {
          projectId,
          name: worktreeSlug,
          agent,
          prompt,
          open: true
        }
        if (hostId) {
          createParams.hostId = hostId
        }
        if (baseBranch) {
          createParams.baseBranch = baseBranch
        }

        const created = await orca.host.call('workspace.create', createParams)
        const workspaceName = await renameWorkspaceDisplayTitle(created.workspaceId, displayTitle)
        return {
          workspaceId: created.workspaceId,
          ...(workspaceName ? { workspaceName } : {}),
          ...(created.terminalId ? { terminalId: created.terminalId } : {}),
          branchName,
          mode: 'new-worktree',
          surface: 'terminal'
        }
      }

      const workspaceId = String(input.workspaceId ?? '').trim()
      if (!workspaceId) {
        throw createHostError('invalid_params', '请选择已有工作区')
      }

      let workspaceInfo: { id: string; kind: 'worktree' | 'folder'; path?: string } | undefined =
        input.workspacePath?.trim()
          ? {
              id: workspaceId,
              kind: input.workspaceKind ?? 'worktree',
              path: input.workspacePath.trim()
            }
          : state.latestWorkspaces.find((w) => w.id === workspaceId)

      if (!workspaceInfo?.path && orca.host.has('workspace.list')) {
        try {
          const listRes = await orca.host.call('workspace.list')
          state.latestWorkspaces = listRes.workspaces.map(mapOrcaWorkspaceSummary)
          const matched = state.latestWorkspaces.find((w) => w.id === workspaceId)
          if (matched) workspaceInfo = matched
        } catch {
          // 忽略查询失败，回退使用 workspaceId 构造 selector
        }
      }

      const worktreeSelector = resolveWorktreeSelector(workspaceId, workspaceInfo)
      const launchCliArgs: string[] = [
        'agent',
        'launch',
        '--worktree',
        worktreeSelector,
        '--agent',
        agent,
        '--surface',
        'chat',
        '--prompt',
        prompt,
        '--focus',
        '--json'
      ]

      try {
        const { data } = await runOrcaCliJson(launchCliArgs, signal)
        const parsed = extractOrcaCliLaunchResult(data)
        const resolvedWorkspaceId = parsed.workspaceId ?? workspaceId

        return {
          workspaceId: resolvedWorkspaceId,
          ...(parsed.terminalId ? { terminalId: parsed.terminalId } : {}),
          ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
          mode: 'existing-workspace',
          surface: parsed.surface
        }
      } catch (err) {
        if (!shouldFallbackToHostApi(err)) {
          throw createHostError('action_failed', extractCliErrorFromUnknown(err))
        }
        orca.log(
          `通过 orca CLI 以会话形式启动 Agent 不可用，已回退 Host API: ${formatCliFallbackLogDetails(err)}`
        )
      }

      const launched = await orca.host.call('agent.launch', {
        workspaceId,
        agent,
        prompt
      })

      if (orca.host.has('workspace.open')) {
        try {
          await orca.host.call('workspace.open', { workspaceId })
        } catch {
          // 忽略非桌面环境下的聚焦失败，Agent 已成功启动
        }
      }

      return {
        workspaceId,
        terminalId: launched.terminalId,
        mode: 'existing-workspace',
        surface: 'terminal'
      }
    })
  )

  // 8. 剪贴板复制
  state.disposables.push(
    orca.panels.handle('tapd.copyText', async (input) => {
      const text = String(input.text ?? '')
      if (!text) {
        return { ok: false, message: '没有可复制的内容' }
      }
      try {
        const writer = customClipboardWriter ?? defaultClipboardWrite
        await writer(text)
        return { ok: true }
      } catch (err) {
        return { ok: false, message: formatError(err) }
      }
    })
  )

  // 9. 注册刷新命令（状态栏点击 & 命令面板共用）
  state.disposables.push(
    orca.commands.register('tapd.refresh', async (_args, { signal }) => {
      const snapshot = await syncFromTapd(signal)
      if (!snapshot.configured) {
        return '尚未配置 TAPD Token，请在右侧 TAPD 面板完成配置。'
      }
      if (snapshot.error && snapshot.items.length === 0) {
        return `TAPD 刷新失败：${snapshot.error}`
      }
      const { total, bug, story, task } = snapshot.pendingCounts
      return `TAPD 已刷新：待处理 ${total} 项（缺陷 ${bug} / 需求 ${story} / 任务 ${task}）`
    })
  )

  // 10. 监听设置变化，自动调整轮询并在关键设置变更后刷新
  state.disposables.push(
    orca.settings.onDidChange(({ key }) => {
      if (key === 'pollIntervalSec') {
        void reschedulePolling()
      } else if (
        !state.suppressSettingsSync &&
        (key === 'workspaceIds' || key === 'apiEndpoint' || key === 'currentUser')
      ) {
        void syncFromTapd(undefined, { forceRestart: true })
      }
    })
  )

  // 启动时加载缓存更新状态栏，并开启后台轮询
  void (async () => {
    const config = await resolveConfig(orca)
    const cached = await readCachedPayload()
    if (runtime !== state) return
    if (!state.latestSnapshot) {
      const snapshot = buildSnapshotFromState(config, cached, Boolean(cached), null)
      state.latestSnapshot = snapshot
      await updateStatusBar(orca, snapshot)
      if (runtime !== state) return
    }
    await reschedulePolling()
  })()
}
