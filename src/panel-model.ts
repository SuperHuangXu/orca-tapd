// HTML 面板纯逻辑模块（零 DOM 依赖，可直接在 Node 环境下单测）

import {
  buildDefaultBranchName,
  collectUserNeedles,
  matchOwnerNeedles,
  normalizeBranchName,
  SUPPORTED_AGENTS,
  type OrcaTargetsResponse,
  type StartWorkMode,
  type TapdSnapshot,
  type WorkItem,
  type WorkItemKind,
  type WorkItemScope,
  type WorkItemStatusFilter
} from './protocol.ts'

export type KindFilter = 'all' | WorkItemKind
export type SemanticTone = 'neutral' | 'muted' | 'accent' | 'success' | 'warning' | 'danger'

export const PANEL_PREFS_STORAGE_KEY = 'tapd.panel.prefs.v1'

export interface PanelPreferences {
  kind: KindFilter
  scope: WorkItemScope
  statusFilter: WorkItemStatusFilter
  workspaceId: string
  priority: string
  iterationId: string
  startMode: StartWorkMode
  targetProjectId: string
  targetAgent: string
}

export const DEFAULT_PREFERENCES: PanelPreferences = {
  kind: 'all',
  scope: 'mine',
  statusFilter: 'open',
  workspaceId: 'all',
  priority: 'all',
  iterationId: 'all',
  startMode: 'new-worktree',
  targetProjectId: '',
  targetAgent: 'antigravity'
}

export const EMPTY_SNAPSHOT: TapdSnapshot = {
  configured: false,
  tokenSource: 'none',
  apiEndpoint: 'https://api.tapd.cn',
  workspaceIdsSetting: '',
  currentUser: null,
  currentUserOverride: '',
  workspaces: [],
  iterations: {},
  items: [],
  pendingCounts: { total: 0, bug: 0, story: 0, task: 0 },
  syncedAt: null,
  fromCache: false,
  error: null
}

export const EMPTY_TARGETS: OrcaTargetsResponse = {
  projects: [],
  workspaces: [],
  focusedWorkspaceId: null,
  agents: []
}

export interface SelectOption {
  value: string
  label: string
}

export interface DerivedFilterOptions {
  workspaceOptions: SelectOption[]
  priorityOptions: SelectOption[]
  iterationOptions: SelectOption[]
}

export interface KindPartitions {
  all: WorkItem[]
  bug: WorkItem[]
  story: WorkItem[]
  task: WorkItem[]
}

export function sanitizePreferences(raw: unknown): PanelPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_PREFERENCES }
  }
  const obj = raw as Record<string, unknown>
  const validKinds: readonly KindFilter[] = ['all', 'bug', 'story', 'task']
  const validScopes: readonly WorkItemScope[] = ['mine', 'created', 'all']
  const validStatuses: readonly WorkItemStatusFilter[] = ['open', 'all', 'closed']
  const validModes: readonly StartWorkMode[] = ['new-worktree', 'existing-workspace']
  const validAgentValues = new Set(SUPPORTED_AGENTS.map((a) => a.value))

  const kind = validKinds.includes(obj.kind as KindFilter) ? (obj.kind as KindFilter) : DEFAULT_PREFERENCES.kind
  const scope = validScopes.includes(obj.scope as WorkItemScope)
    ? (obj.scope as WorkItemScope)
    : DEFAULT_PREFERENCES.scope
  const statusFilter = validStatuses.includes(obj.statusFilter as WorkItemStatusFilter)
    ? (obj.statusFilter as WorkItemStatusFilter)
    : DEFAULT_PREFERENCES.statusFilter
  const startMode = validModes.includes(obj.startMode as StartWorkMode)
    ? (obj.startMode as StartWorkMode)
    : DEFAULT_PREFERENCES.startMode
  const targetAgent =
    typeof obj.targetAgent === 'string' && validAgentValues.has(obj.targetAgent)
      ? obj.targetAgent
      : DEFAULT_PREFERENCES.targetAgent

  return {
    kind,
    scope,
    statusFilter,
    workspaceId: typeof obj.workspaceId === 'string' && obj.workspaceId ? obj.workspaceId : 'all',
    priority: typeof obj.priority === 'string' && obj.priority ? obj.priority : 'all',
    iterationId: typeof obj.iterationId === 'string' && obj.iterationId ? obj.iterationId : 'all',
    startMode,
    targetProjectId: typeof obj.targetProjectId === 'string' ? obj.targetProjectId : '',
    targetAgent
  }
}

export function resolveValidOption(
  value: string,
  options: readonly SelectOption[],
  fallback = 'all'
): string {
  return options.some((opt) => opt.value === value) ? value : fallback
}

export function deriveFilterOptions(snapshot: TapdSnapshot): DerivedFilterOptions {
  const workspaceOptions: SelectOption[] = [
    { value: 'all', label: '全部项目' },
    ...snapshot.workspaces.slice(0, 100).map((w) => ({
      value: w.id,
      label: `${w.name} (${w.id})`
    }))
  ]

  const priorityValues = Array.from(
    new Set(
      snapshot.items
        .flatMap((i) => [i.priorityLabel, i.severityLabel ?? ''])
        .map((s) => s.trim())
        .filter(Boolean)
    )
  ).slice(0, 40)

  const priorityOptions: SelectOption[] = [
    { value: 'all', label: '全部优先级' },
    ...priorityValues.map((v) => ({ value: v, label: v }))
  ]

  const iterationMap = new Map<string, string>()
  for (const item of snapshot.items) {
    if (item.iterationId && item.iterationName) {
      iterationMap.set(item.iterationId, item.iterationName)
    }
  }
  const iterationOptions: SelectOption[] = [
    { value: 'all', label: '全部迭代' },
    ...Array.from(iterationMap.entries())
      .slice(0, 100)
      .map(([id, name]) => ({ value: id, label: name }))
  ]

  return { workspaceOptions, priorityOptions, iterationOptions }
}

export function filterWorkItems(
  items: readonly WorkItem[],
  opts: {
    userNeedles: readonly string[]
    scope: WorkItemScope
    statusFilter: WorkItemStatusFilter
    workspaceId: string
    priority: string
    iterationId: string
    keyword: string
  }
): WorkItem[] {
  const kw = opts.keyword.trim().toLowerCase()
  return items.filter((item) => {
    if (opts.statusFilter === 'open' && item.isClosed) return false
    if (opts.statusFilter === 'closed' && !item.isClosed) return false

    if (opts.scope === 'mine' && opts.userNeedles.length > 0) {
      if (!matchOwnerNeedles(item.owner, opts.userNeedles)) return false
    } else if (opts.scope === 'created' && opts.userNeedles.length > 0) {
      if (!matchOwnerNeedles(item.creator, opts.userNeedles)) return false
    }

    if (opts.workspaceId !== 'all' && item.workspaceId !== opts.workspaceId) return false
    if (opts.iterationId !== 'all' && item.iterationId !== opts.iterationId) return false
    if (opts.priority !== 'all') {
      const pMatch = item.priorityLabel === opts.priority || item.severityLabel === opts.priority
      if (!pMatch) return false
    }

    if (kw) {
      const haystack = [
        item.title,
        item.id,
        item.shortId,
        item.owner,
        item.creator,
        item.statusLabel,
        item.iterationName,
        item.workspaceName,
        item.labels.join(' ')
      ]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(kw)) return false
    }

    return true
  })
}

export function partitionByKind(items: readonly WorkItem[]): KindPartitions {
  const all = [...items]
  const bug: WorkItem[] = []
  const story: WorkItem[] = []
  const task: WorkItem[] = []
  for (const item of items) {
    if (item.kind === 'bug') bug.push(item)
    else if (item.kind === 'story') story.push(item)
    else task.push(item)
  }
  return { all, bug, story, task }
}

export function countActiveAdvancedFilters(opts: {
  workspaceId: string
  priority: string
  iterationId: string
}): number {
  let count = 0
  if (opts.workspaceId !== 'all') count += 1
  if (opts.priority !== 'all') count += 1
  if (opts.iterationId !== 'all') count += 1
  return count
}

export function getUserDisplayName(snapshot: TapdSnapshot): string {
  return (
    snapshot.currentUserOverride || snapshot.currentUser?.name || snapshot.currentUser?.nick || ''
  )
}

export function getUserNeedlesFromSnapshot(snapshot: TapdSnapshot): string[] {
  return collectUserNeedles(snapshot.currentUser, snapshot.currentUserOverride)
}

export function getAgentDisplayLabel(
  agentValue: string,
  availableAgents: readonly SelectOption[] = []
): string {
  const fromAvailable = availableAgents.find((a) => a.value === agentValue)
  if (fromAvailable?.label) return fromAvailable.label
  const fromKnown = SUPPORTED_AGENTS.find((a) => a.value === agentValue)
  if (fromKnown?.label) return fromKnown.label
  return agentValue
}

export function resolveTargetSelections(
  targets: OrcaTargetsResponse,
  preferredProjectId: string,
  preferredWorkspaceId: string,
  preferredAgent = ''
): {
  projectOptions: SelectOption[]
  workspaceOptions: SelectOption[]
  agentOptions: SelectOption[]
  projectId: string
  workspaceId: string
  agent: string
} {
  const gitProjects = targets.projects.filter((p) => p.kind === 'git')
  const projectCandidates = gitProjects.length > 0 ? gitProjects : targets.projects

  const projectOptions: SelectOption[] = projectCandidates.slice(0, 200).map((p) => ({
    value: p.id,
    label: p.hostId && p.hostId !== 'local' ? `${p.name} (${p.hostId})` : p.name
  }))

  const workspaceOptions: SelectOption[] = targets.workspaces.slice(0, 200).map((w) => ({
    value: w.id,
    label: `${w.project ? `${w.project} / ` : ''}${w.name}${w.branch ? ` [${w.branch}]` : ''}`
  }))

  const agentOptions: SelectOption[] = Array.isArray(targets.agents)
    ? targets.agents.map((a) => ({ value: a.value, label: a.label }))
    : []

  const projectId = projectOptions.some((o) => o.value === preferredProjectId)
    ? preferredProjectId
    : projectOptions[0]?.value ?? ''

  const workspaceId = workspaceOptions.some((o) => o.value === preferredWorkspaceId)
    ? preferredWorkspaceId
    : targets.focusedWorkspaceId &&
        workspaceOptions.some((o) => o.value === targets.focusedWorkspaceId)
      ? targets.focusedWorkspaceId
      : workspaceOptions[0]?.value ?? ''

  const agent = agentOptions.some((o) => o.value === preferredAgent)
    ? preferredAgent
    : agentOptions[0]?.value ?? ''

  return { projectOptions, workspaceOptions, agentOptions, projectId, workspaceId, agent }
}

export function resolveBranchName(item: WorkItem, rawBranchInput: string): string {
  const normalized = normalizeBranchName(rawBranchInput)
  return normalized || buildDefaultBranchName(item.kind, item.id)
}

const UNHANDLED_BUG_STATUS_KEYS = new Set(['new', 'unconfirmed', 'open', 'reopened', 'pending'])
const UNHANDLED_BUG_LABEL_KEYWORDS = [
  '新建',
  '待处理',
  '未处理',
  '未开始',
  '待确认',
  '待修复',
  '待分配'
]

function isUnhandledBugStatus(item: WorkItem): boolean {
  if (item.kind !== 'bug' || item.isClosed) return false
  const statusKey = String(item.status ?? '').trim().toLowerCase()
  if (UNHANDLED_BUG_STATUS_KEYS.has(statusKey)) return true
  const label = String(item.statusLabel ?? '').trim()
  if (!label) return false
  if (label === '新' || label.startsWith('新')) return true
  return UNHANDLED_BUG_LABEL_KEYWORDS.some((kw) => label.includes(kw))
}

export function toneForStatus(item: WorkItem): SemanticTone {
  if (item.isClosed) return 'muted'

  const statusKey = String(item.status ?? '').trim().toLowerCase()
  const label = String(item.statusLabel ?? '').trim()
  if (
    label.includes('阻塞') ||
    label.includes('重新打开') ||
    statusKey === 'reopened' ||
    statusKey === 'blocked'
  ) {
    return 'danger'
  }

  const priorityTone = toneForPriority(item.priorityLabel || item.priority)
  const severityTone = toneForPriority(item.severityLabel || item.severity)
  if (priorityTone === 'danger' || severityTone === 'danger') {
    return 'danger'
  }
  if (priorityTone === 'warning' || severityTone === 'warning') {
    return 'warning'
  }

  if (isUnhandledBugStatus(item)) {
    return 'warning'
  }

  return 'neutral'
}

export function toneForPriority(label?: string): SemanticTone {
  const text = String(label ?? '').trim().toLowerCase()
  if (
    text.includes('紧急') ||
    text.includes('致命') ||
    text.includes('urgent') ||
    text.includes('fatal') ||
    /\bp0\b/i.test(text)
  ) {
    return 'danger'
  }
  if (
    text.includes('高') ||
    text.includes('严重') ||
    text.includes('high') ||
    text.includes('serious') ||
    /\bp1\b/i.test(text)
  ) {
    return 'warning'
  }
  return 'neutral'
}

export function formatRelativeTime(timestampMs: number | null, nowMs = Date.now()): string {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (diffSec < 45) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 14) return `${diffDay} 天前`
  const d = new Date(timestampMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function resolveThemeScheme(input: {
  explicit?: unknown
  hasDarkClass?: boolean
  hasLightClass?: boolean
  prefersDark?: boolean
}): 'light' | 'dark' {
  if (typeof input.explicit === 'string') {
    const lower = input.explicit.toLowerCase()
    if (lower === 'dark') return 'dark'
    if (lower === 'light') return 'light'
  }
  if (input.explicit && typeof input.explicit === 'object') {
    const obj = input.explicit as Record<string, unknown>
    const candidate = obj.colorScheme ?? obj.theme ?? obj.mode
    if (candidate === 'dark') return 'dark'
    if (candidate === 'light') return 'light'
  }
  if (input.hasDarkClass) return 'dark'
  if (input.hasLightClass) return 'light'
  return input.prefersDark ? 'dark' : 'light'
}

export function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isSafeExternalUrl(raw: string): boolean {
  const trimmed = raw.trim()
  return /^https?:\/\/[^\s"'<>]+$/i.test(trimmed) || /^mailto:[^\s"'<>]+$/i.test(trimmed)
}

function renderInlineMarkdown(raw: string): string {
  // 占位符保护行内代码与链接，避免内部符号被二次转义或拆断
  const tokens: string[] = []
  const stash = (html: string): string => {
    const idx = tokens.length
    tokens.push(html)
    return `\u0000MD${idx}\u0000`
  }
  const restoreTokens = (input: string): string =>
    input.replace(/\u0000MD(\d+)\u0000/g, (_m, idx: string) => tokens[Number(idx)] ?? '')

  let text = escapeHtml(raw.replace(/\u0000/g, ''))

  // 行内代码 `code`
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${code}</code>`))

  // Markdown 链接 [label](url)（先展开 label 内嵌套的行内代码占位符）
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, rawUrl: string) => {
    const decodedUrl = rawUrl.replace(/&amp;/g, '&')
    const resolvedLabel = restoreTokens(label)
    if (!isSafeExternalUrl(decodedUrl)) {
      return resolvedLabel
    }
    const safeHref = escapeHtml(decodedUrl)
    return stash(
      `<a href="${safeHref}" data-external-url="${safeHref}" class="tone-link md-link">${resolvedLabel}</a>`
    )
  })

  // 裸 URL https://...
  text = text.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_m, lead: string, rawUrl: string) => {
    const decodedUrl = rawUrl.replace(/&amp;/g, '&')
    if (!isSafeExternalUrl(decodedUrl)) return `${lead}${rawUrl}`
    const safeHref = escapeHtml(decodedUrl)
    return `${lead}${stash(
      `<a href="${safeHref}" data-external-url="${safeHref}" class="tone-link md-link">${rawUrl}</a>`
    )}`
  })

  // 强调 **text**（使用 Tone UI 600 字重，严禁 700）
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')

  return restoreTokens(text)
}

export function renderSafeMarkdownHtml(markdown: string, maxChars = 10000): string {
  const raw = String(markdown ?? '').trim()
  if (!raw) return ''
  const clipped =
    raw.length > maxChars
      ? `${raw.slice(0, maxChars)}\n\n...(内容较长，请在 TAPD 查看完整内容)`
      : raw

  const lines = clipped.replace(/\r\n/g, '\n').split('\n')
  const blocks: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''

    // 围栏代码块
    if (/^\s*```/.test(line)) {
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? '')) {
        codeLines.push(lines[i] ?? '')
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push(`<pre class="md-pre"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
      continue
    }

    // 空行跳过
    if (!line.trim()) {
      i += 1
      continue
    }

    // 标题 # / ## / ###
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/)
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length)
      blocks.push(`<div class="md-h md-h-${level}">${renderInlineMarkdown(headingMatch[2])}</div>`)
      i += 1
      continue
    }

    // 引用块 >
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^\s*>\s?/, ''))
        i += 1
      }
      blocks.push(
        `<blockquote class="md-quote">${quoteLines.map((l) => renderInlineMarkdown(l)).join('<br>')}</blockquote>`
      )
      continue
    }

    // 无序列表
    if (/^\s*[-*•]\s+/.test(line)) {
      const listItems: string[] = []
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i] ?? '')) {
        listItems.push(
          `<li>${renderInlineMarkdown((lines[i] ?? '').replace(/^\s*[-*•]\s+/, ''))}</li>`
        )
        i += 1
      }
      blocks.push(`<ul class="md-list">${listItems.join('')}</ul>`)
      continue
    }

    // 有序列表
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const listItems: string[] = []
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i] ?? '')) {
        listItems.push(
          `<li>${renderInlineMarkdown((lines[i] ?? '').replace(/^\s*\d+[.)]\s+/, ''))}</li>`
        )
        i += 1
      }
      blocks.push(`<ol class="md-list md-list-ol">${listItems.join('')}</ol>`)
      continue
    }

    // 普通段落（合并连续非特殊行）
    const paraLines: string[] = []
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() !== '' &&
      !/^\s*```/.test(lines[i] ?? '') &&
      !/^(#{1,4})\s+/.test(lines[i] ?? '') &&
      !/^\s*>\s?/.test(lines[i] ?? '') &&
      !/^\s*[-*•]\s+/.test(lines[i] ?? '') &&
      !/^\s*\d+[.)]\s+/.test(lines[i] ?? '')
    ) {
      paraLines.push(lines[i] ?? '')
      i += 1
    }
    blocks.push(`<p class="md-p">${paraLines.map((l) => renderInlineMarkdown(l)).join('<br>')}</p>`)
  }

  return blocks.join('')
}

export const NAV_HISTORY_LIMIT = 50

export interface NavHistoryState {
  entries: (string | null)[]
  index: number
  offset: number
}

export function pushNavEntry(
  history: NavHistoryState,
  target: string | null,
  limit = NAV_HISTORY_LIMIT
): { next: NavHistoryState; pushed: boolean } {
  const current = history.entries[history.index] ?? null
  if (target === current) {
    return { next: history, pushed: false }
  }
  const nextEntries = history.entries.slice(0, history.index + 1)
  nextEntries.push(target)
  let offset = history.offset
  let entries = nextEntries
  if (entries.length > limit) {
    const dropped = entries.length - limit
    entries = entries.slice(dropped)
    offset += dropped
  }
  return {
    next: { entries, index: entries.length - 1, offset },
    pushed: true
  }
}

export function findNavTargetIndex(
  entries: readonly (string | null)[],
  fromIndex: number,
  direction: -1 | 1,
  hasItem: (key: string) => boolean,
  currentKey: string | null = entries[fromIndex] ?? null
): number | null {
  for (let i = fromIndex + direction; i >= 0 && i < entries.length; i += direction) {
    const entry = entries[i] ?? null
    if (entry === currentKey) continue
    if (entry === null || hasItem(entry)) {
      return i
    }
  }
  return null
}

export function isEditableElement(el: unknown): boolean {
  if (!el || typeof el !== 'object') return false
  const node = el as {
    tagName?: unknown
    isContentEditable?: unknown
    getAttribute?: (name: string) => string | null
  }
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (node.isContentEditable === true) return true
  if (typeof node.getAttribute === 'function') {
    const ce = node.getAttribute('contenteditable')
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true
  }
  return false
}
