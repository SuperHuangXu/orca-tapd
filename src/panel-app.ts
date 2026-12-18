// Orca TAPD HTML 面板交互控制器（Tone UI v1.2 落地实现）

import type { JsonValue } from 'orca/host'
import {
  buildDefaultBranchName,
  getWorkItemKindLabel,
  type OrcaTargetsResponse,
  type StartWorkInput,
  type StartWorkMode,
  type TapdSnapshot,
  type WorkItem,
  type WorkItemComment,
  type WorkItemKind,
  type WorkItemScope,
  type WorkItemStatusFilter
} from './protocol.ts'
import {
  countActiveAdvancedFilters,
  DEFAULT_PREFERENCES,
  deriveFilterOptions,
  EMPTY_SNAPSHOT,
  EMPTY_TARGETS,
  escapeHtml,
  filterWorkItems,
  findNavTargetIndex,
  formatRelativeTime,
  getAgentDisplayLabel,
  getUserDisplayName,
  getUserNeedlesFromSnapshot,
  isEditableElement,
  NAV_HISTORY_LIMIT,
  PANEL_PREFS_STORAGE_KEY,
  partitionByKind,
  pushNavEntry,
  renderSafeMarkdownHtml,
  resolveBranchName,
  resolveTargetSelections,
  resolveThemeScheme,
  resolveValidOption,
  sanitizePreferences,
  toneForPriority,
  toneForStatus,
  type KindFilter,
  type PanelPreferences,
  type SemanticTone
} from './panel-model.ts'

type IconKey =
  | 'bug'
  | 'story'
  | 'task'
  | 'refresh'
  | 'settings'
  | 'search'
  | 'close'
  | 'back'
  | 'external'
  | 'copy'
  | 'link'
  | 'play'
  | 'chevron'
  | 'alert'
  | 'check'
  | 'plug'
  | 'filter'

const ICON_PATHS: Record<IconKey, string> = {
  bug: '<path d="M9 9h6v5a3 3 0 0 1-6 0V9Z"/><path d="M10 9V7a2 2 0 0 1 4 0v2"/><path d="M6 10h3M15 10h3M6 14h3M15 14h3M7 6l2 2M17 6l-2 2M7 18l2-2M17 18l-2-2"/>',
  story:
    '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.4 1 1.1 1 1.8V16h5v-.3c0-.7.4-1.4 1-1.8A6 6 0 0 0 12 3Z"/>',
  task: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 12 2.4 2.4 4.6-4.8"/>',
  refresh:
    '<path d="M20 12a8 8 0 1 1-2.3-5.6L20 8.5"/><path d="M20 4v4.5h-4.5"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.6 1.6 0 0 0-1.5 1Z"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  close: '<path d="M17 7 7 17M7 7l10 10"/>',
  back: '<path d="m14.5 6-6 6 6 6"/>',
  external: '<path d="M14 5h5v5M19 5l-8 8"/><path d="M17 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7l-1.5 1.5"/><path d="M14 10a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 0 0 5.7 5.7l1.5-1.5"/>',
  play: '<path d="M7 5.5v13l11-6.5-11-6.5Z"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  alert: '<circle cx="12" cy="12" r="8.5"/><path d="M12 8.5v4.5M12 16.2h.01"/>',
  check: '<path d="m5.5 12.5 4.2 4.2L18.5 8"/>',
  plug: '<path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0V8ZM12 16v5"/>',
  filter: '<path d="M4 6h16M7 12h10M10 18h4"/>'
}

function renderIcon(key: IconKey, extraClass = ''): string {
  const cls = extraClass ? `tapd-icon ${extraClass}` : 'tapd-icon'
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[key]}</svg>`
}

interface InlineFeedback {
  tone: SemanticTone
  text: string
}

interface PanelState {
  snapshot: TapdSnapshot
  bootstrapped: boolean
  refreshing: boolean
  prefs: PanelPreferences
  keyword: string
  visibleLimit: number
  moreFiltersOpen: boolean

  configOpen: boolean
  tokenInput: string
  workspaceIdsInput: string
  currentUserInput: string
  apiEndpointInput: string
  configSaving: boolean
  configMessage: InlineFeedback | null

  selectedKey: string | null
  navHistory: (string | null)[]
  navIndex: number
  detailDescription: string
  detailLoading: boolean
  detailError: string | null
  descOpen: boolean
  comments: WorkItemComment[]
  commentsLoading: boolean
  commentsError: string | null
  commentsOpen: boolean
  copyFeedback: string | null

  targets: OrcaTargetsResponse
  targetsLoading: boolean
  targetWorkspaceId: string
  branchName: string
  baseBranch: string
  extraPrompt: string
  startSubmitting: boolean
  startResult: InlineFeedback | null
}

export interface PanelControllerHistory {
  readonly state: unknown
  replaceState(data: unknown, unused: string, url?: string | URL | null): void
  pushState(data: unknown, unused: string, url?: string | URL | null): void
  go(delta?: number): void
}

export interface PanelControllerWindow {
  readonly scrollY: number
  scrollTo(options: { top: number; left?: number }): void
  setTimeout(handler: () => void, timeout?: number): number
  clearTimeout(id: number): void
  addEventListener?: (type: string, listener: (ev: unknown) => void) => void
  removeEventListener?: (type: string, listener: (ev: unknown) => void) => void
  history?: PanelControllerHistory
  orca?: typeof window.orca
  matchMedia?: Window['matchMedia']
}

export interface PanelControllerEnv {
  rootEl: HTMLElement | null
  doc?: Document | null
  win?: PanelControllerWindow | null
}

export function createPanelController(env: PanelControllerEnv) {
const state: PanelState = {
  snapshot: { ...EMPTY_SNAPSHOT },
  bootstrapped: false,
  refreshing: false,
  prefs: { ...DEFAULT_PREFERENCES },
  keyword: '',
  visibleLimit: 30,
  moreFiltersOpen: false,

  configOpen: false,
  tokenInput: '',
  workspaceIdsInput: '',
  currentUserInput: '',
  apiEndpointInput: 'https://api.tapd.cn',
  configSaving: false,
  configMessage: null,

  selectedKey: null,
  navHistory: [null],
  navIndex: 0,
  detailDescription: '',
  detailLoading: false,
  detailError: null,
  descOpen: true,
  comments: [],
  commentsLoading: false,
  commentsError: null,
  commentsOpen: true,
  copyFeedback: null,

  targets: { ...EMPTY_TARGETS },
  targetsLoading: false,
  targetWorkspaceId: '',
  branchName: '',
  baseBranch: '',
  extraPrompt: '',
  startSubmitting: false,
  startResult: null
}

const rootEl = env.rootEl
const doc = env.doc ?? (typeof document !== 'undefined' ? document : null)
const win: PanelControllerWindow | null =
  env.win ?? (typeof window !== 'undefined' ? (window as unknown as PanelControllerWindow) : null)

let headerEl: HTMLElement | null = null
let mainEl: HTMLElement | null = null
let lastHeaderHtml = ''
let listScrollY = 0
let targetsRequestInFlight = false
let detailRequestSeq = 0
let commentsRequestSeq = 0
let lastThemeApplied: 'light' | 'dark' | null = null
let copyFeedbackTimer: number | null = null
let navHistoryOffset = 0
let browserHistoryEnabled = false
let activeSideButton: number | null = null
let sideButtonHandledByPopstate = false

function getOrca(): typeof window.orca | undefined {
  return win?.orca
}

function applyTheme(scheme: 'light' | 'dark'): void {
  if (!doc?.documentElement || lastThemeApplied === scheme) return
  lastThemeApplied = scheme
  const html = doc.documentElement
  const isDark = scheme === 'dark'
  html.classList.toggle('dark', isDark)
  html.classList.toggle('light', !isDark)
  html.dataset.theme = scheme
  html.style.colorScheme = scheme
}

function setupThemeSync(): void {
  if (!doc?.documentElement || !win || typeof win.matchMedia !== 'function') return
  const media = win.matchMedia('(prefers-color-scheme: dark)')
  const syncFromDomOrSystem = (explicit?: unknown) => {
    const html = doc.documentElement
    const next = resolveThemeScheme({
      explicit,
      hasDarkClass: html.classList.contains('dark'),
      hasLightClass: html.classList.contains('light'),
      prefersDark: media.matches
    })
    applyTheme(next)
  }

  syncFromDomOrSystem()

  const host = getOrca()
  if (host && typeof host.on === 'function') {
    try {
      host.on('theme', (payload) => {
        syncFromDomOrSystem(payload)
      })
    } catch {
      // 忽略不支持事件的测试环境
    }
    try {
      const dynamicOn = host.on as unknown as (
        event: string,
        handler: (payload: unknown) => void
      ) => unknown
      dynamicOn('theme.changed', (payload) => {
        syncFromDomOrSystem(payload)
      })
    } catch {
      // 兼容仅注册了 theme 事件的宿主版本
    }
  }

  media.addEventListener('change', (ev) => {
    const html = doc.documentElement
    if (!html.classList.contains('dark') && !html.classList.contains('light')) {
      applyTheme(ev.matches ? 'dark' : 'light')
    }
  })

  if (typeof MutationObserver === 'function') {
    const observer = new MutationObserver(() => {
      const html = doc.documentElement
      if (html.classList.contains('dark') && html.dataset.theme !== 'dark') {
        applyTheme('dark')
      } else if (html.classList.contains('light') && html.dataset.theme !== 'light') {
        applyTheme('light')
      }
    })
    observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['class'] })
  }
}

async function loadPersistedPrefs(): Promise<void> {
  const host = getOrca()
  if (!host?.storage) return
  try {
    const raw = await host.storage.get(PANEL_PREFS_STORAGE_KEY)
    state.prefs = sanitizePreferences(raw)
  } catch {
    state.prefs = { ...DEFAULT_PREFERENCES }
  }
}

function persistPrefs(): void {
  const host = getOrca()
  if (!host?.storage) return
  const payload: Record<string, JsonValue> = {
    kind: state.prefs.kind,
    scope: state.prefs.scope,
    statusFilter: state.prefs.statusFilter,
    workspaceId: state.prefs.workspaceId,
    priority: state.prefs.priority,
    iterationId: state.prefs.iterationId,
    startMode: state.prefs.startMode,
    targetProjectId: state.prefs.targetProjectId,
    targetAgent: state.prefs.targetAgent
  }
  void host.storage.set(PANEL_PREFS_STORAGE_KEY, payload).catch(() => {
    // 持久化失败不阻断交互
  })
}

function applySnapshot(next: TapdSnapshot, opts?: { initial?: boolean }): void {
  const prev = state.snapshot
  state.snapshot = next
  if (!state.configSaving) {
    state.workspaceIdsInput = next.workspaceIdsSetting
    state.currentUserInput = next.currentUserOverride
    state.apiEndpointInput = next.apiEndpoint || 'https://api.tapd.cn'
  }
  if (!next.configured) {
    state.configOpen = true
  } else if (!next.error && (opts?.initial || !prev.configured || Boolean(prev.error))) {
    state.configOpen = false
  }
}

function getSelectedItem(): WorkItem | null {
  if (!state.selectedKey) return null
  return state.snapshot.items.find((item) => item.key === state.selectedKey) ?? null
}

function getFilteredData() {
  const options = deriveFilterOptions(state.snapshot)
  const workspaceId = resolveValidOption(state.prefs.workspaceId, options.workspaceOptions, 'all')
  const priority = resolveValidOption(state.prefs.priority, options.priorityOptions, 'all')
  const iterationId = resolveValidOption(state.prefs.iterationId, options.iterationOptions, 'all')
  const userNeedles = getUserNeedlesFromSnapshot(state.snapshot)

  const baseFiltered = filterWorkItems(state.snapshot.items, {
    userNeedles,
    scope: state.prefs.scope,
    statusFilter: state.prefs.statusFilter,
    workspaceId,
    priority,
    iterationId,
    keyword: state.keyword
  })

  const partitions = partitionByKind(baseFiltered)
  const activeList = partitions[state.prefs.kind]
  const activeAdvancedCount = countActiveAdvancedFilters({
    workspaceId,
    priority,
    iterationId
  })

  return {
    options,
    workspaceId,
    priority,
    iterationId,
    partitions,
    activeList,
    activeAdvancedCount
  }
}

async function refreshItems(force = true): Promise<void> {
  const host = getOrca()
  if (!host?.plugin || state.refreshing) return
  state.refreshing = true
  render()
  try {
    const next = await host.plugin.request('tapd.refresh', { force })
    applySnapshot(next)
  } catch (err) {
    state.snapshot = {
      ...state.snapshot,
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    state.refreshing = false
    render()
  }
}

async function loadOrcaTargets(opts?: { skipInitialRender?: boolean }): Promise<void> {
  const host = getOrca()
  if (!host?.plugin || targetsRequestInFlight) return
  targetsRequestInFlight = true
  state.targetsLoading = true
  if (!opts?.skipInitialRender) {
    patchStartWorkSlot()
  }
  try {
    const targets = await host.plugin.request('tapd.targets', undefined)
    state.targets = targets
    const resolved = resolveTargetSelections(
      targets,
      state.prefs.targetProjectId,
      state.targetWorkspaceId,
      state.prefs.targetAgent
    )
    let prefsChanged = false
    if (resolved.projectId !== state.prefs.targetProjectId) {
      state.prefs.targetProjectId = resolved.projectId
      prefsChanged = true
    }
    if (resolved.agentOptions.length > 0 && resolved.agent !== state.prefs.targetAgent) {
      state.prefs.targetAgent = resolved.agent
      prefsChanged = true
    }
    if (prefsChanged) {
      persistPrefs()
    }
    state.targetWorkspaceId = resolved.workspaceId
  } catch {
    // 忽略读取失败，用户可通过刷新图标重试
  } finally {
    targetsRequestInFlight = false
    state.targetsLoading = false
    patchStartWorkSlot()
  }
}

async function loadDetailForItem(
  item: WorkItem,
  opts?: { force?: boolean; skipInitialRender?: boolean }
): Promise<void> {
  const host = getOrca()
  if (!host?.plugin) return
  const force = Boolean(opts?.force)
  const seq = ++detailRequestSeq
  state.detailLoading = true
  state.detailError = null
  if (!force) {
    state.detailDescription = item.descriptionMarkdown || ''
  }
  if (!opts?.skipInitialRender) {
    patchDetailDescSlot()
  }
  try {
    const res = await host.plugin.request('tapd.detail', {
      workspaceId: item.workspaceId,
      kind: item.kind,
      id: item.id,
      ...(force ? { force: true } : {})
    })
    if (state.selectedKey === item.key && seq === detailRequestSeq) {
      state.detailDescription = res.descriptionMarkdown
    }
  } catch (err) {
    if (state.selectedKey === item.key && seq === detailRequestSeq) {
      state.detailError = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (state.selectedKey === item.key && seq === detailRequestSeq) {
      state.detailLoading = false
      patchDetailDescSlot()
    }
  }
}

async function loadCommentsForItem(
  item: WorkItem,
  opts?: { skipInitialRender?: boolean }
): Promise<void> {
  const host = getOrca()
  if (!host?.plugin) return
  const seq = ++commentsRequestSeq
  state.commentsLoading = true
  state.commentsError = null
  state.comments = []
  if (!opts?.skipInitialRender) {
    patchDetailCommentsSlot()
  }
  try {
    const res = await host.plugin.request('tapd.comments', {
      workspaceId: item.workspaceId,
      kind: item.kind,
      id: item.id
    })
    if (state.selectedKey === item.key && seq === commentsRequestSeq) {
      state.comments = res.comments
    }
  } catch (err) {
    if (state.selectedKey === item.key && seq === commentsRequestSeq) {
      state.commentsError = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (state.selectedKey === item.key && seq === commentsRequestSeq) {
      state.commentsLoading = false
      patchDetailCommentsSlot()
    }
  }
}

function getBrowserNavIndex(): number {
  return navHistoryOffset + state.navIndex
}

function readTapdNavIndex(rawState: unknown): number | null {
  if (!rawState || typeof rawState !== 'object') return null
  const val = (rawState as Record<string, unknown>).tapdNavIndex
  return typeof val === 'number' && Number.isInteger(val) && val >= 0 ? val : null
}

function initBrowserHistory(): void {
  const hist = win?.history
  if (!hist || typeof hist.replaceState !== 'function' || typeof hist.pushState !== 'function') {
    browserHistoryEnabled = false
    return
  }
  try {
    const existing =
      hist.state && typeof hist.state === 'object' ? (hist.state as Record<string, unknown>) : {}
    hist.replaceState({ ...existing, tapdNavIndex: getBrowserNavIndex() }, '')
    browserHistoryEnabled = true
  } catch {
    browserHistoryEnabled = false
  }
}

function pushBrowserHistory(browserIndex: number): void {
  if (!browserHistoryEnabled) return
  const hist = win?.history
  if (!hist || typeof hist.pushState !== 'function') return
  try {
    hist.pushState({ tapdNavIndex: browserIndex }, '')
  } catch {
    browserHistoryEnabled = false
  }
}

function syncBrowserHistoryGo(delta: number): void {
  if (!browserHistoryEnabled || delta === 0) return
  const hist = win?.history
  if (!hist || typeof hist.go !== 'function') return
  try {
    hist.go(delta)
  } catch {
    browserHistoryEnabled = false
  }
}

function recordNavTarget(target: string | null): void {
  const { next, pushed } = pushNavEntry(
    { entries: state.navHistory, index: state.navIndex, offset: navHistoryOffset },
    target
  )
  if (!pushed) return
  state.navHistory = next.entries
  state.navIndex = next.index
  navHistoryOffset = next.offset
  pushBrowserHistory(getBrowserNavIndex())
}

function applySelectWorkItem(item: WorkItem): void {
  const host = getOrca()
  const canRequest = Boolean(host?.plugin)
  const shouldLoadTargets =
    canRequest &&
    !targetsRequestInFlight &&
    state.targets.projects.length === 0 &&
    state.targets.workspaces.length === 0 &&
    state.targets.agents.length === 0

  if (!state.selectedKey) {
    listScrollY = win?.scrollY ?? 0
  }

  state.selectedKey = item.key
  state.branchName = buildDefaultBranchName(item.kind, item.id)
  state.baseBranch = ''
  state.extraPrompt = ''
  state.startResult = null
  state.copyFeedback = null
  state.descOpen = true
  state.commentsOpen = true
  state.detailDescription = item.descriptionMarkdown || ''
  state.detailLoading = canRequest
  state.detailError = null
  state.comments = []
  state.commentsLoading = canRequest
  state.commentsError = null
  if (shouldLoadTargets) {
    state.targetsLoading = true
  }

  render()
  win?.scrollTo({ top: 0 })

  if (canRequest) {
    void loadDetailForItem(item, { skipInitialRender: true })
    void loadCommentsForItem(item, { skipInitialRender: true })
    if (shouldLoadTargets) {
      void loadOrcaTargets({ skipInitialRender: true })
    }
  }
}

function applyClearSelection(): void {
  detailRequestSeq += 1
  commentsRequestSeq += 1
  state.selectedKey = null
  state.detailDescription = ''
  state.detailLoading = false
  state.detailError = null
  state.comments = []
  state.commentsLoading = false
  state.commentsError = null
  state.startResult = null
  state.copyFeedback = null
  render()
  win?.scrollTo({ top: listScrollY })
}

function selectWorkItem(item: WorkItem): void {
  applySelectWorkItem(item)
  recordNavTarget(item.key)
}

function clearSelection(): void {
  applyClearSelection()
  recordNavTarget(null)
}

function applyNavEntryAt(targetIndex: number, opts?: { syncBrowserDelta?: number }): boolean {
  const targetKey = state.navHistory[targetIndex] ?? null
  if (targetKey === null) {
    state.navIndex = targetIndex
    applyClearSelection()
    if (opts?.syncBrowserDelta) {
      syncBrowserHistoryGo(opts.syncBrowserDelta)
    }
    return true
  }
  const item = state.snapshot.items.find((it) => it.key === targetKey)
  if (!item) return false
  state.navIndex = targetIndex
  applySelectWorkItem(item)
  if (opts?.syncBrowserDelta) {
    syncBrowserHistoryGo(opts.syncBrowserDelta)
  }
  return true
}

function navigateBack(opts?: { fromPopstate?: boolean }): boolean {
  if (!state.snapshot.configured) return false
  if (state.navIndex <= 0) {
    if (state.selectedKey === null) return false
    if (navHistoryOffset > 0) {
      navHistoryOffset -= 1
      state.navHistory = [null, ...state.navHistory.slice(0, NAV_HISTORY_LIMIT - 1)]
      state.navIndex = 0
      applyClearSelection()
      if (!opts?.fromPopstate) {
        syncBrowserHistoryGo(-1)
      }
    } else {
      state.navHistory = [null, ...state.navHistory.slice(1)]
      state.navIndex = 0
      applyClearSelection()
    }
    return true
  }
  const prevIndex = state.navIndex
  const hasItem = (key: string) => state.snapshot.items.some((it) => it.key === key)
  const targetIndex = findNavTargetIndex(
    state.navHistory,
    prevIndex,
    -1,
    hasItem,
    state.selectedKey
  )
  if (targetIndex !== null) {
    return applyNavEntryAt(targetIndex, {
      syncBrowserDelta: opts?.fromPopstate ? 0 : targetIndex - prevIndex
    })
  }
  if (state.selectedKey !== null) {
    state.navHistory = [null, ...state.navHistory.slice(1)]
    state.navIndex = 0
    applyClearSelection()
    if (!opts?.fromPopstate) {
      syncBrowserHistoryGo(-prevIndex)
    }
    return true
  }
  return false
}

function navigateForward(opts?: { fromPopstate?: boolean }): boolean {
  if (!state.snapshot.configured || state.navIndex >= state.navHistory.length - 1) return false
  const prevIndex = state.navIndex
  const hasItem = (key: string) => state.snapshot.items.some((it) => it.key === key)
  const targetIndex = findNavTargetIndex(
    state.navHistory,
    prevIndex,
    1,
    hasItem,
    state.selectedKey
  )
  if (targetIndex === null) return false
  return applyNavEntryAt(targetIndex, {
    syncBrowserDelta: opts?.fromPopstate ? 0 : targetIndex - prevIndex
  })
}

function syncFromPopstate(targetBrowserIdx: number): void {
  const currentBrowserIdx = getBrowserNavIndex()
  const delta = targetBrowserIdx - currentBrowserIdx
  if (delta === 0 || !state.snapshot.configured) return

  const hasItem = (key: string) => state.snapshot.items.some((it) => it.key === key)
  const rawLocalIdx = targetBrowserIdx - navHistoryOffset
  if (rawLocalIdx < 0) {
    navHistoryOffset = targetBrowserIdx
    if (state.navHistory[0] !== null) {
      state.navHistory = [null, ...state.navHistory.slice(0, NAV_HISTORY_LIMIT - 1)]
    }
    state.navIndex = 0
    if (state.selectedKey !== null) {
      applyClearSelection()
    }
    return
  }

  const clampedIdx = Math.max(0, Math.min(state.navHistory.length - 1, rawLocalIdx))
  const directEntry = state.navHistory[clampedIdx] ?? null
  const canUseDirect =
    directEntry !== state.selectedKey && (directEntry === null || hasItem(directEntry))

  if (canUseDirect) {
    applyNavEntryAt(clampedIdx)
    return
  }

  const direction: -1 | 1 = delta < 0 ? -1 : 1
  const fallbackIdx = findNavTargetIndex(
    state.navHistory,
    clampedIdx,
    direction,
    hasItem,
    state.selectedKey
  )
  if (fallbackIdx !== null) {
    applyNavEntryAt(fallbackIdx, {
      syncBrowserDelta: navHistoryOffset + fallbackIdx - targetBrowserIdx
    })
    return
  }

  if (delta < 0 && state.selectedKey !== null) {
    state.navHistory = [null, ...state.navHistory.slice(1)]
    state.navIndex = 0
    applyClearSelection()
    const alignDelta = navHistoryOffset - targetBrowserIdx
    if (alignDelta !== 0) {
      syncBrowserHistoryGo(alignDelta)
    }
  }
}

async function saveTokenConfig(): Promise<void> {
  const host = getOrca()
  if (!host?.plugin || state.configSaving) return
  const token = state.tokenInput.trim()
  if (!token) {
    state.configMessage = { tone: 'danger', text: '请输入有效的 TAPD Bearer Token' }
    render()
    return
  }

  state.configSaving = true
  state.configMessage = null
  render()
  try {
    const res = await host.plugin.request('tapd.saveToken', {
      token,
      workspaceIds: state.workspaceIdsInput,
      apiEndpoint: state.apiEndpointInput,
      currentUser: state.currentUserInput
    })
    if (!res.ok) {
      // 校验失败时保留用户输入以便修改重试
      state.configMessage = { tone: 'danger', text: res.error || 'Token 校验失败' }
      return
    }
    applySnapshot(res.snapshot)
    state.tokenInput = ''
    if (!res.snapshot.error) {
      state.configOpen = false
    }
    const userLabel = res.user ? res.user.name || res.user.nick : '已认证'
    state.configMessage = { tone: 'success', text: `已保存并校验成功（${userLabel}）` }
  } catch (err) {
    state.configMessage = {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    }
  } finally {
    state.configSaving = false
    render()
  }
}

async function clearStoredToken(): Promise<void> {
  const host = getOrca()
  if (!host?.plugin || state.configSaving) return
  state.configSaving = true
  render()
  try {
    const next = await host.plugin.request('tapd.clearToken', undefined)
    applySnapshot(next)
    state.configMessage = {
      tone: 'neutral',
      text: next.configured ? '已清除本地 Token，当前使用环境变量' : '已清除本地 Token'
    }
  } catch (err) {
    state.configMessage = {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    }
  } finally {
    state.configSaving = false
    render()
  }
}

async function copyText(text: string, label: string): Promise<void> {
  const host = getOrca()
  if (!host?.plugin) return
  try {
    const res = await host.plugin.request('tapd.copyText', { text })
    state.copyFeedback = res.ok ? `已复制${label}` : `复制失败：${res.message ?? '未知原因'}`
  } catch (err) {
    state.copyFeedback = `复制失败：${err instanceof Error ? err.message : String(err)}`
  }
  if (copyFeedbackTimer !== null && win) {
    win.clearTimeout(copyFeedbackTimer)
  }
  if (win) {
    copyFeedbackTimer = win.setTimeout(() => {
      state.copyFeedback = null
      patchCopyFeedbackSlot()
    }, 2600)
  }
  patchCopyFeedbackSlot()
}

function openExternalUrl(url: string): void {
  const host = getOrca()
  if (!host?.shell) return
  void host.shell.openExternal(url)
}

async function startWorkOnItem(item: WorkItem): Promise<void> {
  const host = getOrca()
  if (!host?.plugin || state.startSubmitting) return
  const mode = state.prefs.startMode
  const resolved = resolveTargetSelections(
    state.targets,
    state.prefs.targetProjectId,
    state.targetWorkspaceId,
    state.prefs.targetAgent
  )
  const agent = resolved.agent || state.prefs.targetAgent || DEFAULT_PREFERENCES.targetAgent

  let payload: StartWorkInput
  if (mode === 'new-worktree') {
    const projectId = resolved.projectId
    if (!projectId) {
      state.startResult = { tone: 'danger', text: '请先选择目标 Git 项目' }
      patchStartWorkSlot()
      return
    }
    const project = state.targets.projects.find((p) => p.id === projectId)
    const branchName = resolveBranchName(item, state.branchName)
    const baseBranch = state.baseBranch.trim()
    const extra = state.extraPrompt.trim()
    payload = {
      itemKey: item.key,
      mode: 'new-worktree',
      projectId,
      branchName,
      agent,
      ...(project?.hostId ? { hostId: project.hostId } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(extra ? { extraPrompt: extra } : {})
    }
  } else {
    const workspaceId = resolved.workspaceId
    if (!workspaceId) {
      state.startResult = { tone: 'danger', text: '请先选择目标工作区' }
      patchStartWorkSlot()
      return
    }
    const workspace = state.targets.workspaces.find((w) => w.id === workspaceId)
    const extra = state.extraPrompt.trim()
    payload = {
      itemKey: item.key,
      mode: 'existing-workspace',
      workspaceId,
      ...(workspace?.path ? { workspacePath: workspace.path } : {}),
      ...(workspace?.kind ? { workspaceKind: workspace.kind } : {}),
      agent,
      ...(extra ? { extraPrompt: extra } : {})
    }
  }

  state.startSubmitting = true
  state.startResult = null
  patchStartWorkSlot()
  try {
    const res = await host.plugin.request('tapd.startWork', payload, { timeoutMs: 60000 })
    const agentLabel = getAgentDisplayLabel(agent, state.targets.agents)
    const surface = res.surface ?? 'chat'
    if (mode === 'new-worktree') {
      const branchText = res.branchName ?? payload.branchName ?? ''
      const nameText = res.workspaceName?.trim()
      const targetPrefix = nameText ? `「${nameText}」（分支 ${branchText}）` : `分支 ${branchText} `
      state.startResult = {
        tone: 'success',
        text:
          surface === 'chat'
            ? `已创建${targetPrefix}并开启 ${agentLabel} 会话`
            : `已创建${targetPrefix}并以终端方式启动 ${agentLabel}（当前环境暂不支持会话模式）`
      }
    } else {
      const workspace = state.targets.workspaces.find((w) => w.id === res.workspaceId)
      const wsLabel = workspace
        ? `${workspace.project ? `${workspace.project} / ` : ''}${workspace.name}`
        : res.workspaceId
      state.startResult = {
        tone: 'success',
        text:
          surface === 'chat'
            ? `已在工作区 ${wsLabel} 开启 ${agentLabel} 会话`
            : `已在工作区 ${wsLabel} 以终端方式启动 ${agentLabel}（当前环境暂不支持会话模式）`
      }
    }
  } catch (err) {
    state.startResult = {
      tone: 'danger',
      text: `开启失败：${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    state.startSubmitting = false
    patchStartWorkSlot()
  }
}

/* ==========================================================================
 * 视图模板渲染
 * ========================================================================== */

function renderSelectOptions(
  options: readonly { value: string; label: string }[],
  selected: string
): string {
  return options
    .map(
      (opt) =>
        `<option value="${escapeHtml(opt.value)}"${opt.value === selected ? ' selected' : ''}>${escapeHtml(opt.label)}</option>`
    )
    .join('')
}

function renderHeaderInner(): string {
  const { snapshot, refreshing, configOpen } = state
  const userName = getUserDisplayName(snapshot)
  const syncLabel =
    snapshot.syncedAt !== null
      ? `${snapshot.fromCache ? '缓存' : '已同步'} · ${formatRelativeTime(snapshot.syncedAt)}`
      : ''
  const pendingTone = snapshot.pendingCounts.bug > 0 ? 'warning' : 'neutral'
  const showMeta = Boolean(userName || syncLabel)

  return `
    <div class="tapd-header-top">
      <div class="tapd-brand">
        <h1 class="tapd-title">TAPD</h1>
        ${
          snapshot.configured
            ? `<span class="tapd-pending-pill" data-tone="${pendingTone}">待办 ${snapshot.pendingCounts.total}</span>`
            : ''
        }
      </div>
      <div class="tapd-header-actions">
        <button
          type="button"
          class="tapd-icon-btn"
          data-action="refresh"
          title="刷新工作项"
          aria-label="刷新 TAPD 工作项"
          ${refreshing || !snapshot.configured ? 'disabled' : ''}
        >${renderIcon('refresh')}</button>
        <button
          type="button"
          class="tapd-icon-btn"
          data-action="toggle-config"
          title="连接配置"
          aria-label="配置 TAPD 凭证"
          aria-pressed="${configOpen ? 'true' : 'false'}"
        >${renderIcon('settings')}</button>
      </div>
    </div>
    ${
      showMeta
        ? `<div class="tapd-header-meta">
            <span class="tapd-header-account">${escapeHtml(userName || '未识别账号')}</span>
            ${syncLabel ? `<span class="tapd-header-sync">${escapeHtml(syncLabel)}</span>` : ''}
          </div>`
        : ''
    }
  `
}

function renderConfigCard(): string {
  const { snapshot, configSaving, configMessage } = state
  const sourceLabel =
    snapshot.tokenSource === 'secret'
      ? '本地加密存储'
      : snapshot.tokenSource === 'env'
        ? '环境变量'
        : '未配置'

  return `
    <section class="tapd-surface" aria-label="TAPD 连接配置">
      <div class="tapd-surface-head">
        <h2 class="tapd-surface-title">连接配置</h2>
        <span class="tapd-surface-meta">${escapeHtml(sourceLabel)}</span>
      </div>
      ${
        configMessage
          ? `<div class="tapd-banner" data-tone="${configMessage.tone}" role="status">
              ${renderIcon(configMessage.tone === 'success' ? 'check' : 'alert', 'tapd-icon-sm')}
              <span class="tapd-banner-text">${escapeHtml(configMessage.text)}</span>
            </div>`
          : ''
      }
      <form data-form="config" class="tapd-filters" novalidate>
        <label class="tapd-field">
          <span class="tapd-field-label">Bearer Token<span class="tapd-field-req">*</span></span>
          <input
            type="password"
            class="tapd-input"
            data-input="token"
            autocomplete="off"
            placeholder="粘贴 TAPD OpenAPI Token"
            value="${escapeHtml(state.tokenInput)}"
            ${configSaving ? 'disabled' : ''}
          />
        </label>
        <label class="tapd-field">
          <span class="tapd-field-label">项目 ID（逗号分隔，可选）</span>
          <input
            type="text"
            class="tapd-input tapd-mono"
            data-input="workspaceIds"
            placeholder="10000001,10000002"
            value="${escapeHtml(state.workspaceIdsInput)}"
            ${configSaving ? 'disabled' : ''}
          />
        </label>
        <div class="tapd-grid-2">
          <label class="tapd-field">
            <span class="tapd-field-label">处理人覆盖（可选）</span>
            <input
              type="text"
              class="tapd-input"
              data-input="currentUser"
              placeholder="留空自动识别"
              value="${escapeHtml(state.currentUserInput)}"
              ${configSaving ? 'disabled' : ''}
            />
          </label>
          <label class="tapd-field">
            <span class="tapd-field-label">API 地址</span>
            <input
              type="url"
              class="tapd-input tapd-mono"
              data-input="apiEndpoint"
              placeholder="https://api.tapd.cn"
              value="${escapeHtml(state.apiEndpointInput)}"
              ${configSaving ? 'disabled' : ''}
            />
          </label>
        </div>
        <div class="tapd-form-actions">
          <button
            type="submit"
            class="tapd-btn tapd-btn-primary tapd-btn-sm"
            ${configSaving ? 'disabled' : ''}
          >
            ${renderIcon('check', 'tapd-icon-sm')}
            <span>${configSaving ? '校验中...' : '校验并保存'}</span>
          </button>
          ${
            snapshot.tokenSource === 'secret'
              ? `<button
                  type="button"
                  class="tapd-btn tapd-btn-danger tapd-btn-sm"
                  data-action="clear-token"
                  ${configSaving ? 'disabled' : ''}
                >清除本地 Token</button>`
              : ''
          }
          ${
            snapshot.configured
              ? `<button
                  type="button"
                  class="tapd-btn tapd-btn-ghost tapd-btn-sm"
                  data-action="close-config"
                  ${configSaving ? 'disabled' : ''}
                >收起</button>`
              : ''
          }
        </div>
      </form>
    </section>
  `
}

function renderSegmentedCounts(partitions: ReturnType<typeof partitionByKind>): string {
  const tabs: readonly { value: KindFilter; label: string; count: number }[] = [
    { value: 'all', label: '全部', count: partitions.all.length },
    { value: 'bug', label: 'Bug', count: partitions.bug.length },
    { value: 'story', label: '需求', count: partitions.story.length },
    { value: 'task', label: '任务', count: partitions.task.length }
  ]
  return tabs
    .map((tab) => {
      const selected = state.prefs.kind === tab.value
      return `
        <button
          type="button"
          role="tab"
          class="tapd-seg-btn"
          data-action="set-kind"
          data-value="${tab.value}"
          aria-selected="${selected ? 'true' : 'false'}"
        >
          <span>${tab.label}</span>
          <span class="tapd-seg-count">${tab.count}</span>
        </button>
      `
    })
    .join('')
}

function renderItemRows(items: readonly WorkItem[]): string {
  if (items.length === 0) {
    return `
      <div class="tapd-empty tone-empty-state">
        <div class="tapd-empty-icon">${renderIcon('filter')}</div>
        <p class="tapd-empty-title">没有匹配的工作项</p>
        <p class="tapd-empty-note">调整筛选条件或刷新同步最新数据。</p>
      </div>
    `
  }

  const visible = items.slice(0, state.visibleLimit)
  const rowsHtml = visible
    .map((item) => {
      const statusTone = toneForStatus(item)
      const priorityText = item.priorityLabel || item.severityLabel || ''
      const ownerText = item.owner || '未分配'
      const isSelected = state.selectedKey === item.key

      return `
        <button
          type="button"
          class="tapd-item-row"
          data-action="select-item"
          data-key="${escapeHtml(item.key)}"
          aria-current="${isSelected ? 'true' : 'false'}"
        >
          <span class="tapd-item-kind" data-kind="${item.kind}" title="${escapeHtml(getWorkItemKindLabel(item.kind))}">
            ${renderIcon(item.kind)}
          </span>
          <span class="tapd-item-body">
            <span class="tapd-item-head">
              <span class="tapd-item-id">#${escapeHtml(item.shortId)}</span>
              <span class="tapd-item-title">${escapeHtml(item.title)}</span>
            </span>
            <span class="tapd-item-meta">
              <span class="tapd-badge tone-badge" data-tone="${statusTone}">${escapeHtml(item.statusLabel)}</span>
              ${priorityText ? `<span>${escapeHtml(priorityText)}</span><span class="tapd-meta-sep">·</span>` : ''}
              <span class="tapd-meta-truncate">${escapeHtml(ownerText)}</span>
              ${
                item.iterationName
                  ? `<span class="tapd-meta-sep">·</span><span class="tapd-meta-truncate">${escapeHtml(item.iterationName)}</span>`
                  : ''
              }
            </span>
          </span>
        </button>
      `
    })
    .join('')

  const moreBtn =
    items.length > state.visibleLimit
      ? `<button type="button" class="tapd-btn tapd-btn-ghost tapd-btn-sm tapd-btn-block tapd-list-more" data-action="load-more">显示更多（已显示 ${visible.length} / ${items.length}）</button>`
      : ''

  return `<div class="tapd-list" role="list" aria-label="TAPD 工作项列表">${rowsHtml}</div>${moreBtn}`
}

function renderListView(): string {
  const {
    options,
    workspaceId,
    priority,
    iterationId,
    partitions,
    activeList,
    activeAdvancedCount
  } = getFilteredData()

  return `
    <div class="tapd-filters" data-view-section="list">
      <div class="tapd-search-wrap">
        <span class="tapd-search-icon">${renderIcon('search', 'tapd-icon-sm')}</span>
        <input
          type="search"
          class="tapd-input tapd-search-input"
          data-input="keyword"
          aria-label="搜索工作项"
          placeholder="搜索编号、标题、处理人或标签"
          value="${escapeHtml(state.keyword)}"
        />
        ${
          state.keyword
            ? `<button type="button" class="tapd-icon-btn tapd-search-clear" data-action="clear-keyword" aria-label="清空搜索">${renderIcon('close', 'tapd-icon-sm')}</button>`
            : ''
        }
      </div>

      <div class="tapd-segmented" role="tablist" aria-label="工作项类型" data-slot="kind-tabs">
        ${renderSegmentedCounts(partitions)}
      </div>

      <div class="tapd-grid-2">
        <label class="tapd-field">
          <span class="tapd-field-label">视角</span>
          <select class="tapd-select" data-select="scope" aria-label="视角">
            ${renderSelectOptions(
              [
                { value: 'mine', label: '我处理的' },
                { value: 'created', label: '我创建的' },
                { value: 'all', label: '全部工作项' }
              ],
              state.prefs.scope
            )}
          </select>
        </label>
        <label class="tapd-field">
          <span class="tapd-field-label">状态</span>
          <select class="tapd-select" data-select="statusFilter" aria-label="状态">
            ${renderSelectOptions(
              [
                { value: 'open', label: '仅未关闭' },
                { value: 'all', label: '全部状态' },
                { value: 'closed', label: '已关闭' }
              ],
              state.prefs.statusFilter
            )}
          </select>
        </label>
      </div>

      <div class="tapd-collapsible">
        <button
          type="button"
          class="tapd-collapse-trigger"
          data-action="toggle-more-filters"
          aria-expanded="${state.moreFiltersOpen ? 'true' : 'false'}"
        >
          <span class="tapd-collapse-left">
            ${renderIcon('chevron', 'tapd-icon-sm tapd-chevron')}
            <span>更多筛选（项目 / 优先级 / 迭代）</span>
          </span>
          ${activeAdvancedCount > 0 ? `<span class="tapd-count-chip">${activeAdvancedCount}</span>` : ''}
        </button>
        ${
          state.moreFiltersOpen
            ? `<div class="tapd-collapse-body tapd-filter-panel">
                ${
                  options.workspaceOptions.length > 2
                    ? `<label class="tapd-field">
                        <span class="tapd-field-label">所属项目</span>
                        <select class="tapd-select" data-select="workspaceId">
                          ${renderSelectOptions(options.workspaceOptions, workspaceId)}
                        </select>
                      </label>`
                    : ''
                }
                <div class="tapd-grid-2">
                  <label class="tapd-field">
                    <span class="tapd-field-label">优先级</span>
                    <select class="tapd-select" data-select="priority">
                      ${renderSelectOptions(options.priorityOptions, priority)}
                    </select>
                  </label>
                  <label class="tapd-field">
                    <span class="tapd-field-label">迭代</span>
                    <select class="tapd-select" data-select="iterationId">
                      ${renderSelectOptions(options.iterationOptions, iterationId)}
                    </select>
                  </label>
                </div>
                <button type="button" class="tapd-btn tapd-btn-ghost tapd-btn-sm" data-action="reset-filters">
                  重置筛选
                </button>
              </div>`
            : ''
        }
      </div>

      <div data-slot="list-region">
        ${renderItemRows(activeList)}
      </div>
    </div>
  `
}

function renderStartWorkCardInner(item: WorkItem): string {
  const mode = state.prefs.startMode
  const submitting = state.startSubmitting
  const resolved = resolveTargetSelections(
    state.targets,
    state.prefs.targetProjectId,
    state.targetWorkspaceId,
    state.prefs.targetAgent
  )
  const canSubmit =
    !submitting &&
    Boolean(resolved.agent) &&
    (mode === 'new-worktree' ? Boolean(resolved.projectId) : Boolean(resolved.workspaceId))

  return `
    <div class="tapd-surface-head">
      <h3 class="tapd-surface-title">开始处理</h3>
      <button
        type="button"
        class="tapd-icon-btn"
        data-action="refresh-targets"
        title="刷新 Orca 项目列表"
        aria-label="刷新 Orca 项目列表"
        ${state.targetsLoading ? 'disabled' : ''}
      >${renderIcon('refresh', 'tapd-icon-sm')}</button>
    </div>

    <div class="tapd-segmented tapd-segmented-2" role="tablist" aria-label="启动方式">
      <button
        type="button"
        role="tab"
        class="tapd-seg-btn"
        data-action="set-start-mode"
        data-value="new-worktree"
        aria-selected="${mode === 'new-worktree' ? 'true' : 'false'}"
      >新建 Worktree</button>
      <button
        type="button"
        role="tab"
        class="tapd-seg-btn"
        data-action="set-start-mode"
        data-value="existing-workspace"
        aria-selected="${mode === 'existing-workspace' ? 'true' : 'false'}"
      >已有工作区</button>
    </div>

    <form data-form="start-work" class="tapd-filters" novalidate>
      ${
        mode === 'new-worktree'
          ? `
            <label class="tapd-field">
              <span class="tapd-field-label">目标项目<span class="tapd-field-req">*</span></span>
              ${
                resolved.projectOptions.length > 0
                  ? `<select class="tapd-select" data-select="targetProjectId" ${submitting ? 'disabled' : ''}>
                      ${renderSelectOptions(resolved.projectOptions, resolved.projectId)}
                    </select>`
                  : `<div class="tapd-surface-meta">${state.targetsLoading ? '正在读取项目...' : '暂无可选项目'}</div>`
              }
            </label>
            <div class="tapd-grid-2">
              <label class="tapd-field">
                <span class="tapd-field-label">分支名</span>
                <input
                  type="text"
                  class="tapd-input tapd-mono"
                  data-input="branchName"
                  placeholder="${escapeHtml(buildDefaultBranchName(item.kind, item.id))}"
                  value="${escapeHtml(state.branchName)}"
                  ${submitting ? 'disabled' : ''}
                />
              </label>
              <label class="tapd-field">
                <span class="tapd-field-label">基线分支（可选）</span>
                <input
                  type="text"
                  class="tapd-input tapd-mono"
                  data-input="baseBranch"
                  placeholder="留空用默认分支"
                  value="${escapeHtml(state.baseBranch)}"
                  ${submitting ? 'disabled' : ''}
                />
              </label>
            </div>
          `
          : `
            <label class="tapd-field">
              <span class="tapd-field-label">目标工作区<span class="tapd-field-req">*</span></span>
              ${
                resolved.workspaceOptions.length > 0
                  ? `<select class="tapd-select" data-select="targetWorkspaceId" ${submitting ? 'disabled' : ''}>
                      ${renderSelectOptions(resolved.workspaceOptions, resolved.workspaceId)}
                    </select>`
                  : `<div class="tapd-surface-meta">${state.targetsLoading ? '正在读取工作区...' : '暂无已打开的工作区'}</div>`
              }
            </label>
          `
      }

      <label class="tapd-field">
        <span class="tapd-field-label">目标 Agent</span>
        ${
          resolved.agentOptions.length > 0
            ? `<select class="tapd-select" data-select="targetAgent" ${submitting ? 'disabled' : ''}>
                ${renderSelectOptions(resolved.agentOptions, resolved.agent)}
              </select>`
            : `<div class="tapd-surface-meta">${state.targetsLoading ? '正在检测可用 Agent...' : '暂无可用 Agent'}</div>`
        }
      </label>

      <label class="tapd-field">
        <span class="tapd-field-label">补充指令（可选）</span>
        <textarea
          class="tapd-textarea"
          data-input="extraPrompt"
          rows="2"
          placeholder="例如：优先排查状态同步逻辑并补充单测"
          ${submitting ? 'disabled' : ''}
        >${escapeHtml(state.extraPrompt)}</textarea>
      </label>

      ${
        state.startResult
          ? `<div class="tapd-banner" data-tone="${state.startResult.tone}" role="status">
              ${renderIcon(state.startResult.tone === 'success' ? 'check' : 'alert', 'tapd-icon-sm')}
              <span class="tapd-banner-text">${escapeHtml(state.startResult.text)}</span>
            </div>`
          : ''
      }

      <button
        type="submit"
        class="tapd-btn tapd-btn-primary tapd-btn-block"
        ${canSubmit ? '' : 'disabled'}
      >
        ${renderIcon('play', 'tapd-icon-sm')}
        <span>${
          submitting
            ? '正在开启...'
            : mode === 'new-worktree'
              ? '建 Worktree 并开启会话'
              : '在工作区开启会话'
        }</span>
      </button>
    </form>
  `
}

function renderStartWorkCard(item: WorkItem): string {
  return `<section class="tapd-surface" aria-label="开始处理" data-slot="start-work">${renderStartWorkCardInner(item)}</section>`
}

function renderDetailDescInner(item: WorkItem): string {
  const effectiveDescription = state.detailDescription || item.descriptionMarkdown
  const descHtml = renderSafeMarkdownHtml(effectiveDescription, 10000)

  return `
    <div class="tapd-section-head">
      <button
        type="button"
        class="tapd-collapse-trigger"
        data-action="toggle-desc"
        aria-expanded="${state.descOpen ? 'true' : 'false'}"
      >
        <span class="tapd-collapse-left">
          ${renderIcon('chevron', 'tapd-icon-sm tapd-chevron')}
          <span>详细描述</span>
        </span>
      </button>
      <button
        type="button"
        class="tapd-icon-btn"
        data-action="refresh-detail"
        title="刷新描述"
        aria-label="刷新描述"
        ${state.detailLoading ? 'disabled' : ''}
      >${renderIcon('refresh', 'tapd-icon-sm')}</button>
    </div>
    ${
      state.descOpen
        ? `<div class="tapd-collapse-body">
            ${
              state.detailLoading && !descHtml
                ? `<div class="tapd-inline-status"><span class="tapd-spinner" aria-hidden="true"></span><span>正在加载描述...</span></div>`
                : ''
            }
            ${
              state.detailError
                ? `<div class="tapd-banner" data-tone="danger">${renderIcon('alert', 'tapd-icon-sm')}<span class="tapd-banner-text">${escapeHtml(state.detailError)}</span></div>`
                : ''
            }
            ${
              descHtml
                ? `<div class="tapd-md">${descHtml}</div>`
                : !state.detailLoading && !state.detailError
                  ? `<div class="tapd-surface-meta">暂无描述内容</div>`
                  : ''
            }
          </div>`
        : ''
    }
  `
}

function renderDetailCommentsInner(): string {
  return `
    <div class="tapd-section-head">
      <button
        type="button"
        class="tapd-collapse-trigger"
        data-action="toggle-comments"
        aria-expanded="${state.commentsOpen ? 'true' : 'false'}"
      >
        <span class="tapd-collapse-left">
          ${renderIcon('chevron', 'tapd-icon-sm tapd-chevron')}
          <span>最近评论${state.comments.length > 0 ? ` (${state.comments.length})` : ''}</span>
        </span>
      </button>
      <button
        type="button"
        class="tapd-icon-btn"
        data-action="refresh-comments"
        title="刷新评论"
        aria-label="刷新评论"
        ${state.commentsLoading ? 'disabled' : ''}
      >${renderIcon('refresh', 'tapd-icon-sm')}</button>
    </div>
    ${
      state.commentsOpen
        ? `<div class="tapd-collapse-body">
            ${
              state.commentsLoading
                ? `<div class="tapd-inline-status"><span class="tapd-spinner" aria-hidden="true"></span><span>正在加载评论...</span></div>`
                : ''
            }
            ${
              state.commentsError
                ? `<div class="tapd-banner" data-tone="danger">${renderIcon('alert', 'tapd-icon-sm')}<span class="tapd-banner-text">${escapeHtml(state.commentsError)}</span></div>`
                : ''
            }
            ${
              !state.commentsLoading && !state.commentsError && state.comments.length === 0
                ? `<div class="tapd-surface-meta">暂无评论</div>`
                : ''
            }
            ${
              state.comments.length > 0
                ? `<div class="tapd-comments-list">
                    ${state.comments
                      .slice(0, 15)
                      .map((c) => {
                        const body = c.contentMarkdown.trim() || c.title.trim() || '(空评论)'
                        return `
                          <article class="tapd-comment-item">
                            <div class="tapd-comment-head">
                              <span class="tapd-comment-author">${escapeHtml(c.author || '未知用户')}</span>
                              <span class="tapd-comment-time">${escapeHtml(c.created)}</span>
                            </div>
                            ${
                              c.title && c.contentMarkdown
                                ? `<div class="tapd-comment-title">${escapeHtml(c.title)}</div>`
                                : ''
                            }
                            <div class="tapd-md">${renderSafeMarkdownHtml(body, 1500)}</div>
                          </article>
                        `
                      })
                      .join('')}
                  </div>`
                : ''
            }
          </div>`
        : ''
    }
  `
}

function renderDetailView(item: WorkItem): string {
  const kvEntries: { label: string; value: string; mono?: boolean; wide?: boolean }[] = [
    { label: '编号', value: item.id, mono: true, wide: true },
    { label: '项目', value: `${item.workspaceName} (${item.workspaceId})`, wide: true },
    { label: '处理人', value: item.owner || '未分配' },
    { label: '创建人', value: item.creator || '未知' },
    { label: '迭代', value: item.iterationName || '未关联' },
    ...(item.module ? [{ label: '模块', value: item.module }] : []),
    ...(item.due ? [{ label: '截止时间', value: item.due, mono: true }] : []),
    ...(item.modified ? [{ label: '最近修改', value: item.modified, mono: true }] : []),
    ...(item.labels.length > 0
      ? [{ label: '标签', value: item.labels.join(' / '), wide: true }]
      : [])
  ]

  return `
    <div class="tapd-detail" data-view-section="detail">
      <div class="tapd-detail-bar">
        <button type="button" class="tapd-btn tapd-btn-ghost tapd-btn-sm" data-action="back-list">
          ${renderIcon('back', 'tapd-icon-sm')}
          <span>返回列表</span>
        </button>
        <div class="tapd-detail-actions">
          <button
            type="button"
            class="tapd-icon-btn"
            data-action="open-external"
            data-url="${escapeHtml(item.url)}"
            title="在 TAPD 打开"
            aria-label="在 TAPD 打开"
          >${renderIcon('external', 'tapd-icon-sm')}</button>
          <button
            type="button"
            class="tapd-icon-btn"
            data-action="copy-url"
            title="复制链接"
            aria-label="复制链接"
          >${renderIcon('link', 'tapd-icon-sm')}</button>
          <button
            type="button"
            class="tapd-icon-btn"
            data-action="copy-id"
            title="复制编号"
            aria-label="复制编号"
          >${renderIcon('copy', 'tapd-icon-sm')}</button>
        </div>
      </div>

      ${
        state.copyFeedback
          ? `<div class="tapd-copy-hint" data-slot="copy-feedback" role="status">${escapeHtml(state.copyFeedback)}</div>`
          : ''
      }

      <div class="tapd-detail-summary">
        <div class="tapd-badge-row">
          <span class="tapd-badge tone-badge" data-tone="${item.kind === 'bug' && !item.isClosed ? 'danger' : 'neutral'}">
            ${escapeHtml(getWorkItemKindLabel(item.kind))}
          </span>
          <span class="tapd-badge tone-badge" data-tone="${toneForStatus(item)}">
            ${escapeHtml(item.statusLabel)}
          </span>
          ${
            item.priorityLabel
              ? `<span class="tapd-badge tone-badge" data-tone="${toneForPriority(item.priorityLabel)}">优先级 ${escapeHtml(item.priorityLabel)}</span>`
              : ''
          }
          ${
            item.severityLabel
              ? `<span class="tapd-badge tone-badge" data-tone="${toneForPriority(item.severityLabel)}">严重度 ${escapeHtml(item.severityLabel)}</span>`
              : ''
          }
        </div>
        <h2 class="tapd-detail-title">
          <span class="tapd-item-id">#${escapeHtml(item.shortId)}</span> ${escapeHtml(item.title)}
        </h2>
        ${
          item.modifiedAt !== null
            ? `<div class="tapd-detail-sub">更新于 ${escapeHtml(formatRelativeTime(item.modifiedAt))}</div>`
            : ''
        }
        <dl class="tapd-kv-grid">
          ${kvEntries
            .map(
              (entry) => `
                <div class="tapd-kv-item${entry.wide ? ' tapd-kv-item-wide' : ''}">
                  <dt class="tapd-kv-label">${escapeHtml(entry.label)}</dt>
                  <dd class="tapd-kv-value${entry.mono ? ' tapd-mono' : ''}">${escapeHtml(entry.value)}</dd>
                </div>
              `
            )
            .join('')}
        </dl>
      </div>

      ${renderStartWorkCard(item)}

      <section class="tapd-section" aria-label="详细描述" data-slot="detail-desc">
        ${renderDetailDescInner(item)}
      </section>

      <section class="tapd-section" aria-label="最近评论" data-slot="detail-comments">
        ${renderDetailCommentsInner()}
      </section>
    </div>
  `
}

function ensureShell(): void {
  if (!rootEl) return
  if (headerEl && mainEl) return
  headerEl = rootEl.querySelector<HTMLElement>('[data-slot="header-root"]')
  mainEl = rootEl.querySelector<HTMLElement>('[data-slot="main-root"]')
  if (!headerEl || !mainEl) {
    rootEl.innerHTML =
      '<header class="tapd-header tone-glass-bar" data-slot="header-root"></header>' +
      '<main class="tapd-main" data-slot="main-root"></main>'
    headerEl = rootEl.querySelector<HTMLElement>('[data-slot="header-root"]')
    mainEl = rootEl.querySelector<HTMLElement>('[data-slot="main-root"]')
    lastHeaderHtml = ''
  }
}

function syncHeader(): void {
  ensureShell()
  if (!headerEl) return
  const nextHtml = renderHeaderInner()
  if (nextHtml === lastHeaderHtml) return
  headerEl.innerHTML = nextHtml
  lastHeaderHtml = nextHtml
}

function patchSearchResultsOnly(): void {
  const scopeEl = mainEl ?? rootEl
  if (!scopeEl) return
  const { partitions, activeList } = getFilteredData()
  const tabsSlot = scopeEl.querySelector<HTMLElement>('[data-slot="kind-tabs"]')
  const listSlot = scopeEl.querySelector<HTMLElement>('[data-slot="list-region"]')
  if (tabsSlot) tabsSlot.innerHTML = renderSegmentedCounts(partitions)
  if (listSlot) listSlot.innerHTML = renderItemRows(activeList)

  const searchWrap = scopeEl.querySelector<HTMLElement>('.tapd-search-wrap')
  if (searchWrap) {
    const existingClear = searchWrap.querySelector<HTMLButtonElement>('[data-action="clear-keyword"]')
    if (state.keyword && !existingClear) {
      searchWrap.insertAdjacentHTML(
        'beforeend',
        `<button type="button" class="tapd-icon-btn tapd-search-clear" data-action="clear-keyword" aria-label="清空搜索">${renderIcon('close', 'tapd-icon-sm')}</button>`
      )
    } else if (!state.keyword && existingClear) {
      existingClear.remove()
    }
  }
}

function patchDetailDescSlot(): void {
  const item = getSelectedItem()
  if (!item || !mainEl) return
  const slot = mainEl.querySelector<HTMLElement>('[data-slot="detail-desc"]')
  if (!slot) return
  slot.innerHTML = renderDetailDescInner(item)
}

function patchDetailCommentsSlot(): void {
  if (!getSelectedItem() || !mainEl) return
  const slot = mainEl.querySelector<HTMLElement>('[data-slot="detail-comments"]')
  if (!slot) return
  slot.innerHTML = renderDetailCommentsInner()
}

function patchStartWorkSlot(): void {
  const item = getSelectedItem()
  if (!item || !mainEl) return
  const slot = mainEl.querySelector<HTMLElement>('[data-slot="start-work"]')
  if (!slot) return

  const active = doc?.activeElement as
    | (HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement)
    | null
  const inSlot = Boolean(active && typeof slot.contains === 'function' && slot.contains(active))
  const focusInput = inSlot ? active?.dataset?.input : undefined
  const focusSelect = inSlot ? active?.dataset?.select : undefined
  const selStart =
    focusInput && active && 'selectionStart' in active ? active.selectionStart : null
  const selEnd = focusInput && active && 'selectionEnd' in active ? active.selectionEnd : null

  slot.innerHTML = renderStartWorkCardInner(item)

  if (focusInput) {
    const nextInput = slot.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `[data-input="${focusInput}"]`
    )
    if (nextInput && !nextInput.disabled) {
      nextInput.focus()
      if (
        selStart !== null &&
        selEnd !== null &&
        typeof nextInput.setSelectionRange === 'function'
      ) {
        nextInput.setSelectionRange(selStart, selEnd)
      }
    }
  } else if (focusSelect) {
    const nextSelect = slot.querySelector<HTMLSelectElement>(`[data-select="${focusSelect}"]`)
    if (nextSelect && !nextSelect.disabled) {
      nextSelect.focus()
    }
  }
}

function patchCopyFeedbackSlot(): void {
  if (!mainEl) return
  const existing = mainEl.querySelector<HTMLElement>('[data-slot="copy-feedback"]')
  if (!state.copyFeedback) {
    existing?.remove()
    return
  }
  if (existing) {
    existing.textContent = state.copyFeedback
    return
  }
  const bar = mainEl.querySelector<HTMLElement>('.tapd-detail-bar')
  if (bar) {
    bar.insertAdjacentHTML(
      'afterend',
      `<div class="tapd-copy-hint" data-slot="copy-feedback" role="status">${escapeHtml(state.copyFeedback)}</div>`
    )
  }
}

function render(): void {
  if (!rootEl) return
  ensureShell()
  const { snapshot, bootstrapped, refreshing, configOpen } = state
  const selectedItem = snapshot.configured ? getSelectedItem() : null
  const showConfig = configOpen || (bootstrapped && !snapshot.configured)

  rootEl.dataset.view = !bootstrapped
    ? 'loading'
    : !snapshot.configured
      ? 'unconfigured'
      : selectedItem
        ? 'detail'
        : 'list'

  syncHeader()

  if (!mainEl) return
  const mainParts: string[] = []

  if (refreshing) {
    mainParts.push(
      `<div class="tapd-inline-status"><span class="tapd-spinner" aria-hidden="true"></span><span>正在同步工作项...</span></div>`
    )
  }

  if (snapshot.error) {
    mainParts.push(
      `<div class="tapd-banner" data-tone="danger" role="alert">${renderIcon('alert', 'tapd-icon-sm')}<span class="tapd-banner-text">${escapeHtml(snapshot.error)}</span></div>`
    )
  }

  if (showConfig) {
    mainParts.push(renderConfigCard())
  }

  if (!bootstrapped) {
    mainParts.push(
      `<div class="tapd-inline-status"><span class="tapd-spinner" aria-hidden="true"></span><span>正在加载缓存...</span></div>`
    )
  } else if (!snapshot.configured) {
    mainParts.push(`
      <div class="tapd-empty tone-empty-state">
        <div class="tapd-empty-icon">${renderIcon('plug')}</div>
        <p class="tapd-empty-title">尚未连接 TAPD</p>
        <p class="tapd-empty-note">填写 Bearer Token 并校验保存，或通过环境变量 TAPD_ACCESS_TOKEN / TAPD_TOKEN / TAPD_API_TOKEN 注入后刷新。</p>
      </div>
    `)
  } else if (selectedItem) {
    mainParts.push(renderDetailView(selectedItem))
  } else {
    mainParts.push(renderListView())
  }

  mainEl.innerHTML = mainParts.join('')
}

/* ==========================================================================
 * 事件委托与交互绑定
 * ========================================================================== */

function bindEvents(): void {
  if (!rootEl) return

  rootEl.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null
    if (!target) return

    const link = target.closest<HTMLAnchorElement>('a[data-external-url]')
    if (link) {
      event.preventDefault()
      const url = link.dataset.externalUrl
      if (url) openExternalUrl(url)
      return
    }

    const actionEl = target.closest<HTMLElement>('[data-action]')
    if (!actionEl) return
    const action = actionEl.dataset.action

    switch (action) {
      case 'refresh':
        void refreshItems(true)
        break
      case 'toggle-config':
        state.configOpen = !state.configOpen
        render()
        break
      case 'close-config':
        state.configOpen = false
        render()
        break
      case 'clear-token':
        void clearStoredToken()
        break
      case 'clear-keyword': {
        state.keyword = ''
        state.visibleLimit = 30
        const input = rootEl.querySelector<HTMLInputElement>('[data-input="keyword"]')
        if (input) {
          input.value = ''
          input.focus()
        }
        patchSearchResultsOnly()
        break
      }
      case 'set-kind': {
        const nextKind = actionEl.dataset.value as KindFilter | undefined
        if (nextKind && nextKind !== state.prefs.kind) {
          state.prefs.kind = nextKind
          state.visibleLimit = 30
          persistPrefs()
          patchSearchResultsOnly()
        }
        break
      }
      case 'toggle-more-filters':
        state.moreFiltersOpen = !state.moreFiltersOpen
        render()
        break
      case 'reset-filters':
        state.prefs.workspaceId = 'all'
        state.prefs.priority = 'all'
        state.prefs.iterationId = 'all'
        state.keyword = ''
        state.visibleLimit = 30
        persistPrefs()
        render()
        break
      case 'select-item': {
        const key = actionEl.dataset.key
        const item = state.snapshot.items.find((i) => i.key === key)
        if (item) selectWorkItem(item)
        break
      }
      case 'load-more':
        state.visibleLimit += 30
        patchSearchResultsOnly()
        break
      case 'back-list':
        clearSelection()
        break
      case 'open-external': {
        const url = actionEl.dataset.url
        if (url) openExternalUrl(url)
        break
      }
      case 'copy-url': {
        const item = getSelectedItem()
        if (item) void copyText(item.url, '链接')
        break
      }
      case 'copy-id': {
        const item = getSelectedItem()
        if (item) void copyText(item.id, '编号')
        break
      }
      case 'refresh-targets':
        void loadOrcaTargets()
        break
      case 'set-start-mode': {
        const mode = actionEl.dataset.value as StartWorkMode | undefined
        if (mode && mode !== state.prefs.startMode) {
          state.prefs.startMode = mode
          state.startResult = null
          persistPrefs()
          patchStartWorkSlot()
        }
        break
      }
      case 'toggle-desc':
        state.descOpen = !state.descOpen
        patchDetailDescSlot()
        break
      case 'refresh-detail': {
        const item = getSelectedItem()
        if (item) void loadDetailForItem(item, { force: true })
        break
      }
      case 'toggle-comments':
        state.commentsOpen = !state.commentsOpen
        patchDetailCommentsSlot()
        break
      case 'refresh-comments': {
        const item = getSelectedItem()
        if (item) void loadCommentsForItem(item)
        break
      }
    }
  })

  rootEl.addEventListener('input', (event) => {
    const target = event.target as HTMLInputElement | HTMLTextAreaElement | null
    if (!target) return
    const field = target.dataset.input
    if (!field) return

    switch (field) {
      case 'keyword':
        state.keyword = target.value
        state.visibleLimit = 30
        patchSearchResultsOnly()
        break
      case 'token':
        state.tokenInput = target.value
        break
      case 'workspaceIds':
        state.workspaceIdsInput = target.value
        break
      case 'currentUser':
        state.currentUserInput = target.value
        break
      case 'apiEndpoint':
        state.apiEndpointInput = target.value
        break
      case 'branchName':
        state.branchName = target.value
        break
      case 'baseBranch':
        state.baseBranch = target.value
        break
      case 'extraPrompt':
        state.extraPrompt = target.value
        break
    }
  })

  rootEl.addEventListener('change', (event) => {
    const target = event.target as HTMLSelectElement | null
    if (!target) return
    const selectName = target.dataset.select
    if (!selectName) return

    switch (selectName) {
      case 'scope':
        state.prefs.scope = target.value as WorkItemScope
        state.visibleLimit = 30
        persistPrefs()
        patchSearchResultsOnly()
        break
      case 'statusFilter':
        state.prefs.statusFilter = target.value as WorkItemStatusFilter
        state.visibleLimit = 30
        persistPrefs()
        patchSearchResultsOnly()
        break
      case 'workspaceId':
        state.prefs.workspaceId = target.value
        state.visibleLimit = 30
        persistPrefs()
        render()
        break
      case 'priority':
        state.prefs.priority = target.value
        state.visibleLimit = 30
        persistPrefs()
        render()
        break
      case 'iterationId':
        state.prefs.iterationId = target.value
        state.visibleLimit = 30
        persistPrefs()
        render()
        break
      case 'targetProjectId':
        state.prefs.targetProjectId = target.value
        persistPrefs()
        break
      case 'targetWorkspaceId':
        state.targetWorkspaceId = target.value
        break
      case 'targetAgent':
        state.prefs.targetAgent = target.value
        persistPrefs()
        break
    }
  })

  rootEl.addEventListener('submit', (event) => {
    const form = event.target as HTMLFormElement | null
    if (!form) return
    event.preventDefault()
    const kind = form.dataset.form
    if (kind === 'config') {
      void saveTokenConfig()
    } else if (kind === 'start-work') {
      const item = getSelectedItem()
      if (item) void startWorkOnItem(item)
    }
  })

  initBrowserHistory()

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('mousedown', (ev) => {
      const mouseEv = ev as MouseEvent
      if (mouseEv.button !== 3 && mouseEv.button !== 4) return
      if (typeof mouseEv.preventDefault === 'function') mouseEv.preventDefault()
      activeSideButton = mouseEv.button
      sideButtonHandledByPopstate = false
    })

    win.addEventListener('mouseup', (ev) => {
      const mouseEv = ev as MouseEvent
      if (mouseEv.button !== 3 && mouseEv.button !== 4) return
      if (typeof mouseEv.preventDefault === 'function') mouseEv.preventDefault()
      const alreadyHandled = activeSideButton === mouseEv.button && sideButtonHandledByPopstate
      activeSideButton = null
      sideButtonHandledByPopstate = false
      if (alreadyHandled) return
      if (mouseEv.button === 3) {
        navigateBack()
      } else {
        navigateForward()
      }
    })

    win.addEventListener('popstate', (ev) => {
      const popEv = ev as PopStateEvent
      const targetBrowserIdx = readTapdNavIndex(popEv.state)
      if (targetBrowserIdx === null) return
      if (targetBrowserIdx === getBrowserNavIndex()) return
      if (activeSideButton === 3 || activeSideButton === 4) {
        sideButtonHandledByPopstate = true
      }
      syncFromPopstate(targetBrowserIdx)
    })
  }

  doc?.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return

    if (
      event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      (event.key === '[' || event.code === 'BracketLeft')
    ) {
      if (typeof event.preventDefault === 'function') event.preventDefault()
      navigateBack()
      return
    }

    if (
      event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      (event.key === ']' || event.code === 'BracketRight')
    ) {
      if (typeof event.preventDefault === 'function') event.preventDefault()
      navigateForward()
      return
    }

    const editable = isEditableElement(doc.activeElement) || isEditableElement(event.target)

    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
    ) {
      if (editable) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (event.key === 'ArrowLeft') {
        navigateBack()
      } else {
        navigateForward()
      }
      return
    }

    if (event.key !== 'Escape' || !state.selectedKey || editable) return
    clearSelection()
  })
}

async function bootstrap(): Promise<void> {
  setupThemeSync()
  bindEvents()
  render()

  const host = getOrca()
  if (!host?.plugin) return

  host.plugin.on('tapd.updated', (next) => {
    applySnapshot(next)
    render()
  })

  await loadPersistedPrefs()

  try {
    const snap = await host.plugin.request('tapd.bootstrap', undefined)
    applySnapshot(snap, { initial: true })
    state.bootstrapped = true
    render()

    const isStale = snap.syncedAt === null || Date.now() - snap.syncedAt > 60_000
    if (snap.configured && (snap.items.length === 0 || isStale)) {
      void refreshItems(false)
    }
  } catch (err) {
    state.bootstrapped = true
    state.snapshot = {
      ...state.snapshot,
      error: err instanceof Error ? err.message : String(err)
    }
    render()
  }
}

  return {
    state,
    bootstrap,
    render,
    selectWorkItem,
    clearSelection,
    navigateBack,
    navigateForward,
    loadDetailForItem,
    loadCommentsForItem,
    loadOrcaTargets,
    patchDetailDescSlot,
    patchDetailCommentsSlot,
    patchStartWorkSlot
  }
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const defaultRoot = document.getElementById('app')
  if (defaultRoot) {
    const controller = createPanelController({
      rootEl: defaultRoot,
      doc: document,
      win: window as unknown as PanelControllerWindow
    })
    void controller.bootstrap()
  }
}
