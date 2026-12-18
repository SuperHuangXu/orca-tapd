// Panel <-> Worker 共享协议、领域模型与纯辅助函数（零 Node / DOM 依赖）

export type WorkItemKind = 'bug' | 'story' | 'task'
export type WorkItemScope = 'mine' | 'created' | 'all'
export type WorkItemStatusFilter = 'open' | 'all' | 'closed'
export type StartWorkMode = 'new-worktree' | 'existing-workspace'

export interface TapdUserInfo {
  id: string
  nick: string
  name: string
}

export interface TapdWorkspaceInfo {
  id: string
  name: string
}

export interface WorkItem {
  key: string
  kind: WorkItemKind
  id: string
  shortId: string
  workspaceId: string
  workspaceName: string
  title: string
  status: string
  statusLabel: string
  isClosed: boolean
  priority: string
  priorityLabel: string
  severity?: string
  severityLabel?: string
  owner: string
  creator: string
  iterationId: string
  iterationName: string
  module?: string
  storyId?: string
  due?: string
  created?: string
  modified?: string
  modifiedAt: number | null
  labels: string[]
  descriptionMarkdown: string
  url: string
}

export interface WorkItemComment {
  id: string
  author: string
  title: string
  contentMarkdown: string
  created: string
}

export interface TapdCounts {
  total: number
  bug: number
  story: number
  task: number
}

export interface TapdSnapshot {
  configured: boolean
  tokenSource: 'secret' | 'env' | 'none'
  apiEndpoint: string
  workspaceIdsSetting: string
  currentUser: TapdUserInfo | null
  currentUserOverride: string
  workspaces: TapdWorkspaceInfo[]
  iterations: Record<string, string>
  items: WorkItem[]
  pendingCounts: TapdCounts
  syncedAt: number | null
  fromCache: boolean
  error: string | null
}

export interface OrcaProjectSummary {
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
}

export interface OrcaWorkspaceSummary {
  id: string
  name: string
  kind: 'worktree' | 'folder'
  projectId: string | null
  project: string | null
  branch: string | null
  hostId: string | null
  path: string
}

export interface AgentOption {
  value: string
  label: string
}

export type LaunchSurface = 'chat' | 'terminal'

export interface OrcaTargetsResponse {
  projects: OrcaProjectSummary[]
  workspaces: OrcaWorkspaceSummary[]
  focusedWorkspaceId: string | null
  agents: AgentOption[]
}

export interface SaveTokenInput {
  token: string
  workspaceIds?: string
  apiEndpoint?: string
  currentUser?: string
}

export interface SaveTokenOutput {
  ok: boolean
  user: TapdUserInfo | null
  workspaces: TapdWorkspaceInfo[]
  snapshot: TapdSnapshot
  error?: string
}

export interface StartWorkInput {
  itemKey: string
  mode: StartWorkMode
  projectId?: string
  hostId?: string | null
  baseBranch?: string
  branchName?: string
  workspaceId?: string
  workspacePath?: string
  workspaceKind?: 'worktree' | 'folder'
  agent: string
  extraPrompt?: string
}

export interface StartWorkOutput {
  workspaceId: string
  workspaceName?: string
  terminalId?: string
  sessionId?: string
  branchName?: string
  mode: StartWorkMode
  surface: LaunchSurface
}

export const SUPPORTED_AGENTS: readonly AgentOption[] = [
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode2', label: 'OpenCode' },
  { value: 'gemini', label: 'Gemini CLI' },
  { value: 'cursor', label: 'Cursor Agent' }
]

export function getWorkItemKindLabel(kind: WorkItemKind): string {
  switch (kind) {
    case 'bug':
      return '缺陷'
    case 'story':
      return '需求'
    case 'task':
      return '任务'
  }
}

export function getShortWorkItemId(id: string): string {
  const clean = String(id ?? '').trim()
  if (clean.length <= 8) return clean
  return clean.slice(-7)
}

export function buildWorkItemKey(kind: WorkItemKind, workspaceId: string, id: string): string {
  return `${kind}:${workspaceId}:${id}`
}

export function buildTapdWebUrl(kind: WorkItemKind, workspaceId: string, id: string): string {
  const ws = encodeURIComponent(String(workspaceId).trim())
  const itemId = encodeURIComponent(String(id).trim())
  return `https://www.tapd.cn/tapd_fe/${ws}/${kind}/detail/${itemId}`
}

const MAX_WORKTREE_DISPLAY_TITLE_LENGTH = 30
const LEADING_TITLE_TAGS_RE = /^(?:(?:【[^】]*】|\[[^\]]*\])\s*)+/

export function normalizeBranchName(branch: string): string {
  const cleaned = String(branch ?? '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+|\/+$/g, '')
  if (!cleaned) return ''
  if (/^(?:tapd\/)*tapd$/i.test(cleaned)) return ''
  return cleaned.replace(/^(?:tapd\/)+/i, 'tapd/')
}

export function stripBranchPrefixForWorktreeSlug(branch: string): string {
  const normalized = normalizeBranchName(branch)
  const withoutPrefix = normalized.replace(/^(?:tapd\/)+/i, '')
  const slug = withoutPrefix
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
    .replace(/[-_]+$/g, '')
  return slug || 'worktree'
}

export function buildWorktreeDisplayTitle(item: Pick<WorkItem, 'shortId' | 'title' | 'kind'>): string {
  const shortId = String(item.shortId ?? '').trim()
  const normalizedTitle = String(item.title ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  const strippedTitle = normalizedTitle.replace(LEADING_TITLE_TAGS_RE, '').trim()
  const cleanTitle = strippedTitle || normalizedTitle
  const fallbackLabel = getWorkItemKindLabel(item.kind)

  let full: string
  if (shortId && cleanTitle) {
    full = `#${shortId} ${cleanTitle}`
  } else if (shortId) {
    full = `#${shortId} ${fallbackLabel}`
  } else if (cleanTitle) {
    full = cleanTitle
  } else {
    full = `TAPD ${fallbackLabel}`
  }

  const chars = Array.from(full)
  if (chars.length <= MAX_WORKTREE_DISPLAY_TITLE_LENGTH) {
    return full
  }
  const clipped = chars
    .slice(0, MAX_WORKTREE_DISPLAY_TITLE_LENGTH - 1)
    .join('')
    .trimEnd()
  return `${clipped}…`
}

export function buildDefaultBranchName(kind: WorkItemKind, id: string): string {
  const shortId = getShortWorkItemId(id).replace(/[^a-zA-Z0-9_-]/g, '') || 'item'
  switch (kind) {
    case 'bug':
      return `tapd/fix-bug-${shortId}`
    case 'story':
      return `tapd/feat-story-${shortId}`
    case 'task':
      return `tapd/task-${shortId}`
  }
}

export interface BuildAgentPromptOptions {
  autoRenameWorktree?: boolean
}

export function buildAgentPrompt(
  item: WorkItem,
  comments: readonly WorkItemComment[] = [],
  extraPrompt?: string,
  options?: BuildAgentPromptOptions
): string {
  const kindLabel = getWorkItemKindLabel(item.kind)
  const lines: string[] = [
    `请处理以下 TAPD ${kindLabel}：`,
    '',
    `- **类型**：${kindLabel} (${item.kind})`,
    `- **编号**：#${item.shortId}（完整 ID：${item.id}）`,
    `- **所属项目**：${item.workspaceName} (${item.workspaceId})`,
    `- **标题**：${item.title}`,
    `- **当前状态**：${item.statusLabel} (${item.status})`,
    `- **优先级**：${item.priorityLabel || item.priority || '未设置'}`
  ]

  if (item.severityLabel || item.severity) {
    lines.push(`- **严重程度**：${item.severityLabel || item.severity}`)
  }
  if (item.iterationName) {
    lines.push(`- **所属迭代**：${item.iterationName}`)
  }
  if (item.owner) {
    lines.push(`- **处理人**：${item.owner}`)
  }
  if (item.creator) {
    lines.push(`- **创建人**：${item.creator}`)
  }
  if (item.due) {
    lines.push(`- **截止时间**：${item.due}`)
  }
  lines.push(`- **TAPD 链接**：${item.url}`)

  const desc = item.descriptionMarkdown.trim()
  if (desc) {
    const clipped = desc.length > 2400 ? `${desc.slice(0, 2400)}\n...(已截断，完整内容请参考 TAPD 链接)` : desc
    lines.push('', '## 描述摘要', '', clipped)
  }

  if (comments.length > 0) {
    lines.push('', '## 最近评论摘录', '')
    for (const comment of comments.slice(0, 5)) {
      const body = comment.contentMarkdown.trim() || comment.title.trim()
      if (!body) continue
      const snippet = body.length > 300 ? `${body.slice(0, 300)}...` : body
      lines.push(`- **${comment.author || '未知用户'}** (${comment.created || '未知时间'}): ${snippet}`)
    }
  }

  const extra = extraPrompt?.trim()
  if (extra) {
    lines.push('', '## 补充要求', '', extra)
  }

  if (options?.autoRenameWorktree === true) {
    lines.push(
      '',
      '## 首步操作：更新工作区标题',
      '',
      '在开始排查或修改代码前，请先结合上述 TAPD 标题、描述与评论上下文，提炼一个 8～14 字的简洁中文标题（直接概括核心问题或目标，不带 `【】` 业务标签和分支名），执行以下命令更新当前工作区标题，再继续分析与落地：',
      '',
      '```sh',
      "orca worktree set --worktree current --display-name '<简洁标题>'",
      '```'
    )
  }

  lines.push(
    '',
    '请先结合代码库定位上下文，给出清晰的分析与实现/修复方案并落地验证；如涉及多仓库或边界风险请提前说明。'
  )

  return lines.join('\n')
}

export function matchOwnerNeedles(field: string | null | undefined, needles: readonly string[]): boolean {
  if (!field || needles.length === 0) return false
  const raw = String(field).trim()
  if (!raw) return false
  const lowerRaw = raw.toLowerCase()
  const segments = raw
    .split(/[;；,，]/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)

  for (const needle of needles) {
    const n = String(needle).trim().toLowerCase()
    if (!n) continue
    if (segments.includes(n)) return true
    if (n.length >= 2 && lowerRaw.includes(n)) return true
  }
  return false
}

export function collectUserNeedles(user: TapdUserInfo | null, override?: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (val: string | null | undefined) => {
    const trimmed = String(val ?? '').trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(trimmed)
  }
  push(override)
  if (user) {
    push(user.nick)
    push(user.name)
  }
  return out
}

declare module 'orca' {
  interface PluginRequests {
    'tapd.bootstrap': { output: TapdSnapshot }
    'tapd.refresh': { input: { force?: boolean } | undefined; output: TapdSnapshot }
    'tapd.detail': {
      input: { workspaceId: string; kind: WorkItemKind; id: string; force?: boolean }
      output: { descriptionMarkdown: string }
    }
    'tapd.comments': {
      input: { workspaceId: string; kind: WorkItemKind; id: string }
      output: { comments: WorkItemComment[] }
    }
    'tapd.saveToken': { input: SaveTokenInput; output: SaveTokenOutput }
    'tapd.clearToken': { output: TapdSnapshot }
    'tapd.targets': { output: OrcaTargetsResponse }
    'tapd.startWork': { input: StartWorkInput; output: StartWorkOutput }
    'tapd.copyText': { input: { text: string }; output: { ok: boolean; message?: string } }
  }

  interface PluginPanelEvents {
    'tapd.updated': TapdSnapshot
  }
}
