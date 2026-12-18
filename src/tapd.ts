// 纯 TypeScript TAPD OpenAPI 客户端：支持 Bug / Story / Task、多 workspace 聚合、状态映射、评论拉取、可注入 fetch

import {
  buildTapdWebUrl,
  buildWorkItemKey,
  getShortWorkItemId,
  matchOwnerNeedles,
  type TapdCounts,
  type TapdUserInfo,
  type TapdWorkspaceInfo,
  type WorkItem,
  type WorkItemComment,
  type WorkItemKind
} from './protocol'

export const DEFAULT_TAPD_API_ENDPOINT = 'https://api.tapd.cn'

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface TapdClientOptions {
  token: string
  endpoint?: string
  fetch?: FetchLike
  signal?: AbortSignal
}

export interface TapdApiEnvelope {
  status?: number
  info?: string
  message?: string
  data?: unknown
}

export type RawTapdRow = Record<string, string | null | undefined>

export interface WorkspaceStatusMaps {
  bug: Record<string, string>
  story: Record<string, string>
  task: Record<string, string>
}

export interface WorkspaceSyncResult {
  workspace: TapdWorkspaceInfo
  statusMaps: WorkspaceStatusMaps
  iterations: Record<string, string>
  items: WorkItem[]
}

const DEFAULT_TASK_STATUS_MAP: Record<string, string> = {
  open: '未开始',
  progressing: '进行中',
  done: '已完成'
}

const DEFAULT_PRIORITY_LABELS: Record<string, string> = {
  urgent: '紧急',
  high: '高',
  medium: '中',
  middle: '中',
  low: '低',
  insignificant: '无关紧要',
  'nice to have': '低',
  '4': '高',
  '3': '中',
  '2': '低',
  '1': '无关紧要'
}

const DEFAULT_SEVERITY_LABELS: Record<string, string> = {
  fatal: '致命',
  serious: '严重',
  normal: '一般',
  prompt: '提示',
  advice: '建议'
}

const CLOSED_STATUS_KEYS = new Set([
  'closed',
  'resolved',
  'rejected',
  'done',
  'completed',
  'finished',
  'accomplished',
  'archived',
  'cancelled',
  'canceled',
  'postponed',
  'suspended',
  'verified',
  'status_done',
  'status_closed'
])

const CLOSED_LABEL_KEYWORDS = [
  '已关闭',
  '已完成',
  '已拒绝',
  '已取消',
  '已解决',
  '已发布',
  '已验收',
  '已归档',
  '挂起',
  '暂缓',
  '无效',
  '重复'
]

const OPEN_LABEL_KEYWORDS = ['待验证', '重新打开', '处理中', '进行中', '未开始', '新', '规划中', '实现中', '待处理', '开发中']

export function normalizeEndpoint(endpoint?: string): string {
  const trimmed = String(endpoint ?? '').trim().replace(/\/+$/, '')
  return trimmed || DEFAULT_TAPD_API_ENDPOINT
}

export function parseWorkspaceIdList(raw?: string | null): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of String(raw).split(/[,，;；\s]+/)) {
    const id = part.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function isClosedStatus(kind: WorkItemKind, statusKey: string, statusLabel: string): boolean {
  const key = String(statusKey ?? '').trim().toLowerCase()
  const label = String(statusLabel ?? '').trim()

  if (kind === 'task') {
    if (key === 'done' || key === 'closed') return true
    if (key === 'open' || key === 'progressing') return false
  }

  if (label) {
    if (OPEN_LABEL_KEYWORDS.some((kw) => label === kw || label.includes(kw))) {
      return false
    }
    if (CLOSED_LABEL_KEYWORDS.some((kw) => label.includes(kw))) {
      return true
    }
  }

  return CLOSED_STATUS_KEYS.has(key)
}

export function normalizePriorityLabel(priority?: string | null, priorityLabel?: string | null): string {
  const direct = String(priorityLabel ?? '').trim()
  if (direct) {
    const mapped = DEFAULT_PRIORITY_LABELS[direct.toLowerCase()]
    return mapped ?? direct
  }
  const raw = String(priority ?? '').trim()
  if (!raw) return ''
  return DEFAULT_PRIORITY_LABELS[raw.toLowerCase()] ?? raw
}

export function normalizeSeverityLabel(severity?: string | null): string {
  const raw = String(severity ?? '').trim()
  if (!raw) return ''
  return DEFAULT_SEVERITY_LABELS[raw.toLowerCase()] ?? raw
}

export function parseTapdTimestamp(value?: string | null): number | null {
  const raw = String(value ?? '').trim()
  if (!raw || raw.startsWith('0000-00-00')) return null
  const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T')
  const withTz = /(?:Z|[+-]\d{2}:?\d{2})$/.test(normalized) ? normalized : `${normalized}+08:00`
  const ms = Date.parse(withTz)
  return Number.isFinite(ms) ? ms : null
}

function decodeHtmlEntities(text: string): string {
  const named: Record<string, string> = {
    '&nbsp;': ' ',
    '&lt;': '<',
    '&gt;': '>',
    '&amp;': '&',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&ldquo;': '“',
    '&rdquo;': '”',
    '&lsquo;': '‘',
    '&rsquo;': '’',
    '&mdash;': '—',
    '&ndash;': '–'
  }
  return text
    .replace(/&(?:nbsp|lt|gt|amp|quot|#39|apos|ldquo|rdquo|lsquo|rsquo|mdash|ndash);/gi, (m) => named[m.toLowerCase()] ?? m)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
}

/**
 * 将 TAPD 富文本 HTML 转为干净的 Markdown / 纯文本。
 * Orca 的 Markdown 组件禁止加载外链图片，因此 <img> 转为文本说明或链接占位。
 */
export function htmlToMarkdown(html?: string | null): string {
  const raw = String(html ?? '').trim()
  if (!raw) return ''
  if (!raw.includes('<') && !raw.includes('&')) {
    return raw.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  }

  let out = raw.replace(/\r\n?/g, '\n')
  out = out.replace(/<script[\s\S]*?<\/script>/gi, '')
  out = out.replace(/<style[\s\S]*?<\/style>/gi, '')
  out = out.replace(/<img\b[^>]*>/gi, (tag) => {
    const altMatch = tag.match(/\balt\s*=\s*["']([^"']*)["']/i)
    const alt = altMatch?.[1]?.trim()
    return alt ? `[图片: ${alt}]` : '[图片]'
  })
  out = out.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, body: string) => {
    const label = decodeHtmlEntities(body.replace(/<[^>]+>/g, '').trim())
    const cleanHref = href.trim()
    if (!cleanHref || cleanHref.startsWith('javascript:')) return label
    return label && label !== cleanHref ? `[${label}](${cleanHref})` : cleanHref
  })
  out = out.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, body: string) => {
    const plain = decodeHtmlEntities(body.replace(/<[^>]+>/g, '').trim())
    return plain ? `\n\`\`\`\n${plain}\n\`\`\`\n` : '\n'
  })
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, body: string) => {
    const plain = decodeHtmlEntities(body.replace(/<[^>]+>/g, '').trim())
    return plain ? `\`${plain}\`` : ''
  })
  out = out.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_, body: string) => {
    const inner = body.trim()
    return inner ? `**${inner}**` : ''
  })
  out = out.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_, body: string) => {
    const inner = body.trim()
    return inner ? `*${inner}*` : ''
  })
  out = out.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, body: string) => {
    const hashes = '#'.repeat(Math.min(6, Math.max(1, Number(level) || 3)))
    const inner = body.replace(/<[^>]+>/g, '').trim()
    return inner ? `\n${hashes} ${inner}\n` : '\n'
  })
  out = out.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, body: string) => {
    const inner = body.replace(/<[^>]+>/g, '').trim()
    return inner ? `\n- ${inner}` : ''
  })
  out = out.replace(/<br\s*\/?>/gi, '\n')
  out = out.replace(/<\/(?:p|div|tr|blockquote|ul|ol|table|section|article)>/gi, '\n')
  out = out.replace(/<td\b[^>]*>([\s\S]*?)<\/td>/gi, (_, body: string) => `${body.trim()} | `)
  out = out.replace(/<[^>]+>/g, '')

  out = decodeHtmlEntities(out)
  out = out
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return out
}

export async function tapdGet(
  options: TapdClientOptions,
  pathWithQuery: string
): Promise<TapdApiEnvelope> {
  const token = options.token.trim()
  if (!token) {
    throw new Error('缺少 TAPD Token')
  }
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new Error('当前运行时不支持 fetch')
  }
  const url = `${normalizeEndpoint(options.endpoint)}${pathWithQuery}`
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    },
    signal: options.signal
  })
  const text = await res.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new Error(`TAPD 非 JSON 响应 (HTTP ${res.status}): ${text.slice(0, 160)}`)
  }
  if (!res.ok) {
    const maybeEnv = parsed as TapdApiEnvelope | null
    const detail = maybeEnv?.info ?? maybeEnv?.message ?? text.slice(0, 200)
    throw new Error(`TAPD HTTP ${res.status}: ${detail}`)
  }
  const envelope = parsed as TapdApiEnvelope
  if (envelope.status !== 1) {
    const err = envelope.info ?? envelope.message ?? JSON.stringify(parsed).slice(0, 200)
    throw new Error(`TAPD API 错误: ${err}`)
  }
  return envelope
}

function unwrapRows(envelope: TapdApiEnvelope, entityKey: 'Bug' | 'Story' | 'Task' | 'Iteration' | 'Comment' | 'Workspace'): RawTapdRow[] {
  const data = envelope.data
  if (!data) return []
  const list = Array.isArray(data) ? data : typeof data === 'object' ? [data] : []
  const out: RawTapdRow[] = []
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    if (entityKey in row) {
      const inner = (row as Record<string, unknown>)[entityKey]
      if (inner && typeof inner === 'object') {
        out.push(inner as RawTapdRow)
      }
    } else if ('id' in row) {
      out.push(row as RawTapdRow)
    }
  }
  return out
}

export async function fetchCurrentUser(options: TapdClientOptions): Promise<TapdUserInfo | null> {
  const envelope = await tapdGet(options, '/users/info')
  const data = envelope.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const record = data as Record<string, unknown>
  const id = String(record.id ?? '').trim()
  const nick = String(record.nick ?? '').trim()
  const name = String(record.name ?? '').trim()
  if (!id && !nick && !name) return null
  return { id, nick, name }
}

export async function fetchAccessibleWorkspaces(options: TapdClientOptions): Promise<TapdWorkspaceInfo[]> {
  const envelope = await tapdGet(options, '/open_user_app/workspace_list')
  const rows = unwrapRows(envelope, 'Workspace')
  const out: TapdWorkspaceInfo[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const id = String(row.id ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = String(row.name ?? row.pretty_name ?? '').trim() || `项目 ${id}`
    out.push({ id, name })
  }
  return out
}

export async function fetchStatusMap(
  options: TapdClientOptions,
  workspaceId: string,
  system: WorkItemKind
): Promise<Record<string, string>> {
  const q = new URLSearchParams({
    workspace_id: workspaceId,
    system
  })
  try {
    const envelope = await tapdGet(options, `/workflows/status_map?${q.toString()}`)
    const data = envelope.data
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return system === 'task' ? { ...DEFAULT_TASK_STATUS_MAP } : {}
    }
    const map: Record<string, string> = system === 'task' ? { ...DEFAULT_TASK_STATUS_MAP } : {}
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (!k) continue
      const label = String(v ?? '').trim()
      if (label) map[k] = label
    }
    return map
  } catch (err) {
    if (system === 'task') {
      return { ...DEFAULT_TASK_STATUS_MAP }
    }
    throw err
  }
}

export async function fetchIterations(
  options: TapdClientOptions,
  workspaceId: string,
  maxPages = 5
): Promise<Record<string, string>> {
  const limit = 200
  const map: Record<string, string> = {}
  for (let page = 1; page <= maxPages; page += 1) {
    const q = new URLSearchParams({
      workspace_id: workspaceId,
      limit: String(limit),
      page: String(page),
      fields: 'id,name,status'
    })
    const envelope = await tapdGet(options, `/iterations?${q.toString()}`)
    const rows = unwrapRows(envelope, 'Iteration')
    for (const row of rows) {
      const id = String(row.id ?? '').trim()
      const name = String(row.name ?? '').trim()
      if (id && name) map[id] = name
    }
    if (rows.length < limit) break
  }
  return map
}

async function fetchPaginatedEntities(
  options: TapdClientOptions,
  path: '/bugs' | '/stories' | '/tasks',
  entityKey: 'Bug' | 'Story' | 'Task',
  baseParams: Record<string, string>,
  limit = 200,
  maxPages = 3
): Promise<RawTapdRow[]> {
  const rows: RawTapdRow[] = []
  for (let page = 1; page <= maxPages; page += 1) {
    const q = new URLSearchParams({
      ...baseParams,
      limit: String(limit),
      page: String(page)
    })
    const envelope = await tapdGet(options, `${path}?${q.toString()}`)
    const batch = unwrapRows(envelope, entityKey)
    rows.push(...batch)
    if (batch.length < limit) break
  }
  return rows
}

function splitLabels(raw?: string | null): string[] {
  const text = String(raw ?? '').trim()
  if (!text) return []
  return text
    .split(/[|,，;；]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function normalizeWorkItemRow(
  kind: WorkItemKind,
  row: RawTapdRow,
  workspace: TapdWorkspaceInfo,
  statusMap: Record<string, string>,
  iterations: Record<string, string>
): WorkItem | null {
  const id = String(row.id ?? '').trim()
  if (!id) return null

  const title = String((kind === 'bug' ? row.title : row.name) ?? '').trim() || `#${getShortWorkItemId(id)}`
  const status = String(row.status ?? '').trim()
  const vStatus = String(row.v_status ?? '').trim()
  const statusLabel = statusMap[status] || vStatus || status || '未知状态'
  const iterationId = String(row.iteration_id ?? '').trim()
  const iterationName = iterationId && iterationId !== '0' ? iterations[iterationId] || '' : ''
  const owner = String((kind === 'bug' ? row.current_owner : row.owner) ?? '').trim()
  const creator = String((kind === 'bug' ? row.reporter : row.creator) ?? '').trim()
  const priority = String(row.priority ?? '').trim()
  const priorityLabel = normalizePriorityLabel(priority, row.priority_label)
  const severity = kind === 'bug' ? String(row.severity ?? '').trim() : undefined
  const severityLabel = kind === 'bug' ? normalizeSeverityLabel(severity) : undefined
  const due = String((kind === 'bug' ? row.deadline || row.due : row.due) ?? '').trim() || undefined
  const created = String(row.created ?? '').trim() || undefined
  const modified = String(row.modified ?? '').trim() || undefined
  const storyId = kind === 'task' ? String(row.story_id ?? '').trim() || undefined : undefined
  const moduleName = String(row.module ?? '').trim() || undefined

  return {
    key: buildWorkItemKey(kind, workspace.id, id),
    kind,
    id,
    shortId: getShortWorkItemId(id),
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    title,
    status,
    statusLabel,
    isClosed: isClosedStatus(kind, status, statusLabel),
    priority,
    priorityLabel,
    ...(severity ? { severity } : {}),
    ...(severityLabel ? { severityLabel } : {}),
    owner,
    creator,
    iterationId: iterationId === '0' ? '' : iterationId,
    iterationName,
    ...(moduleName ? { module: moduleName } : {}),
    ...(storyId && storyId !== '0' ? { storyId } : {}),
    ...(due ? { due } : {}),
    ...(created ? { created } : {}),
    ...(modified ? { modified } : {}),
    modifiedAt: parseTapdTimestamp(modified ?? created),
    labels: splitLabels(row.label),
    // 列表同步不携带富文本正文，详细描述在选中或启动 Agent 时通过 tapd.detail 按需拉取
    descriptionMarkdown: '',
    url: buildTapdWebUrl(kind, workspace.id, id)
  }
}

export const MAX_ITEMS_PER_KIND_PER_WORKSPACE = 200
export const MAX_DETAIL_DESCRIPTION_CHARS = 24_000
const MAX_COMMENT_CHARS = 4_000

const BUG_LIST_FIELDS =
  'id,title,priority,priority_label,severity,status,v_status,current_owner,reporter,iteration_id,module,deadline,due,created,modified,label'
const STORY_LIST_FIELDS =
  'id,name,priority,priority_label,status,v_status,owner,creator,iteration_id,module,due,created,modified,label'
const TASK_LIST_FIELDS =
  'id,name,priority,priority_label,status,owner,creator,iteration_id,story_id,due,created,modified,label'

function ingestKindBatches(
  kind: WorkItemKind,
  batches: RawTapdRow[][],
  workspace: TapdWorkspaceInfo,
  statusMap: Record<string, string>,
  iterations: Record<string, string>,
  maxItems = MAX_ITEMS_PER_KIND_PER_WORKSPACE
): WorkItem[] {
  const deduped = new Map<string, WorkItem>()
  for (const batch of batches) {
    for (const row of batch) {
      const item = normalizeWorkItemRow(kind, row, workspace, statusMap, iterations)
      if (!item) continue
      if (!deduped.has(item.key)) {
        deduped.set(item.key, item)
      }
    }
  }
  const items = Array.from(deduped.values())
  if (items.length <= maxItems) return items

  // 超过单类上限时优先保留未关闭项，再按最近修改时间倒序保留
  items.sort((a, b) => {
    if (a.isClosed !== b.isClosed) return a.isClosed ? 1 : -1
    return (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0)
  })
  return items.slice(0, maxItems)
}

export async function fetchWorkspaceWorkItems(
  options: TapdClientOptions,
  workspace: TapdWorkspaceInfo,
  userNeedles: readonly string[] = []
): Promise<WorkspaceSyncResult> {
  const [bugStatusMap, storyStatusMap, taskStatusMap, iterations] = await Promise.all([
    fetchStatusMap(options, workspace.id, 'bug'),
    fetchStatusMap(options, workspace.id, 'story'),
    fetchStatusMap(options, workspace.id, 'task'),
    fetchIterations(options, workspace.id)
  ])

  const primaryNeedle = userNeedles[0]?.trim()

  const bugQueries: Promise<RawTapdRow[]>[] = []
  const storyQueries: Promise<RawTapdRow[]>[] = []
  const taskQueries: Promise<RawTapdRow[]>[] = []

  if (primaryNeedle) {
    // 已识别当前用户时，按处理人与创建/报告人定向拉取，按 modified desc 排序并限制单页上限，避免全量拉取历史已关闭单据
    const fuzzy = `%${primaryNeedle}%`
    bugQueries.push(
      fetchPaginatedEntities(
        options,
        '/bugs',
        'Bug',
        { workspace_id: workspace.id, current_owner: fuzzy, order: 'modified desc', fields: BUG_LIST_FIELDS },
        MAX_ITEMS_PER_KIND_PER_WORKSPACE,
        1
      ),
      fetchPaginatedEntities(
        options,
        '/bugs',
        'Bug',
        { workspace_id: workspace.id, reporter: primaryNeedle, order: 'modified desc', fields: BUG_LIST_FIELDS },
        100,
        1
      )
    )
    storyQueries.push(
      fetchPaginatedEntities(
        options,
        '/stories',
        'Story',
        { workspace_id: workspace.id, with_v_status: '1', owner: fuzzy, order: 'modified desc', fields: STORY_LIST_FIELDS },
        MAX_ITEMS_PER_KIND_PER_WORKSPACE,
        1
      ),
      fetchPaginatedEntities(
        options,
        '/stories',
        'Story',
        { workspace_id: workspace.id, with_v_status: '1', creator: primaryNeedle, order: 'modified desc', fields: STORY_LIST_FIELDS },
        100,
        1
      )
    )
    taskQueries.push(
      fetchPaginatedEntities(
        options,
        '/tasks',
        'Task',
        { workspace_id: workspace.id, owner: fuzzy, order: 'modified desc', fields: TASK_LIST_FIELDS },
        MAX_ITEMS_PER_KIND_PER_WORKSPACE,
        1
      ),
      fetchPaginatedEntities(
        options,
        '/tasks',
        'Task',
        { workspace_id: workspace.id, creator: primaryNeedle, order: 'modified desc', fields: TASK_LIST_FIELDS },
        100,
        1
      )
    )
  } else {
    // 未识别当前用户时回退拉取项目近期修改条目，每类仅拉 1 页精简字段
    bugQueries.push(
      fetchPaginatedEntities(
        options,
        '/bugs',
        'Bug',
        { workspace_id: workspace.id, order: 'modified desc', fields: BUG_LIST_FIELDS },
        100,
        1
      )
    )
    storyQueries.push(
      fetchPaginatedEntities(
        options,
        '/stories',
        'Story',
        { workspace_id: workspace.id, with_v_status: '1', order: 'modified desc', fields: STORY_LIST_FIELDS },
        100,
        1
      )
    )
    taskQueries.push(
      fetchPaginatedEntities(
        options,
        '/tasks',
        'Task',
        { workspace_id: workspace.id, order: 'modified desc', fields: TASK_LIST_FIELDS },
        100,
        1
      )
    )
  }

  const [bugBatches, storyBatches, taskBatches] = await Promise.all([
    Promise.all(bugQueries),
    Promise.all(storyQueries),
    Promise.all(taskQueries)
  ])

  const items = [
    ...ingestKindBatches('bug', bugBatches, workspace, bugStatusMap, iterations),
    ...ingestKindBatches('story', storyBatches, workspace, storyStatusMap, iterations),
    ...ingestKindBatches('task', taskBatches, workspace, taskStatusMap, iterations)
  ].sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0))

  return {
    workspace,
    statusMaps: {
      bug: bugStatusMap,
      story: storyStatusMap,
      task: taskStatusMap
    },
    iterations,
    items
  }
}

export interface WorkItemDetail {
  key: string
  descriptionMarkdown: string
}

export async function fetchWorkItemDetail(
  options: TapdClientOptions,
  workspaceId: string,
  kind: WorkItemKind,
  entryId: string
): Promise<WorkItemDetail> {
  const path = kind === 'bug' ? '/bugs' : kind === 'story' ? '/stories' : '/tasks'
  const entityKey = kind === 'bug' ? 'Bug' : kind === 'story' ? 'Story' : 'Task'
  const q = new URLSearchParams({
    workspace_id: workspaceId,
    id: entryId,
    fields: 'id,description',
    limit: '1',
    page: '1'
  })
  const envelope = await tapdGet(options, `${path}?${q.toString()}`)
  const rows = unwrapRows(envelope, entityKey)
  const rawDesc = htmlToMarkdown(rows[0]?.description)
  const descriptionMarkdown =
    rawDesc.length > MAX_DETAIL_DESCRIPTION_CHARS
      ? `${rawDesc.slice(0, MAX_DETAIL_DESCRIPTION_CHARS)}\n\n...(内容较长，请在 TAPD 查看完整描述)`
      : rawDesc
  return {
    key: buildWorkItemKey(kind, workspaceId, entryId),
    descriptionMarkdown
  }
}

export async function fetchWorkItemComments(
  options: TapdClientOptions,
  workspaceId: string,
  kind: WorkItemKind,
  entryId: string
): Promise<WorkItemComment[]> {
  const entryType = kind === 'bug' ? 'bug|bug_remark' : kind === 'story' ? 'stories' : 'tasks'
  const q = new URLSearchParams({
    workspace_id: workspaceId,
    entry_type: entryType,
    entry_id: entryId,
    limit: '50',
    page: '1',
    order: 'created desc'
  })
  const envelope = await tapdGet(options, `/comments?${q.toString()}`)
  const rows = unwrapRows(envelope, 'Comment')
  return rows.map((row) => {
    const raw = htmlToMarkdown(row.description)
    const contentMarkdown =
      raw.length > MAX_COMMENT_CHARS ? `${raw.slice(0, MAX_COMMENT_CHARS)}...(评论已截断)` : raw
    return {
      id: String(row.id ?? '').trim(),
      author: String(row.author ?? '').trim(),
      title: String(row.title ?? '').trim(),
      contentMarkdown,
      created: String(row.created ?? '').trim()
    }
  })
}

export function computePendingCounts(items: readonly WorkItem[], userNeedles: readonly string[]): TapdCounts {
  const counts: TapdCounts = { total: 0, bug: 0, story: 0, task: 0 }
  const filterByUser = userNeedles.length > 0
  for (const item of items) {
    if (item.isClosed) continue
    if (filterByUser && !matchOwnerNeedles(item.owner, userNeedles)) continue
    counts.total += 1
    counts[item.kind] += 1
  }
  return counts
}
