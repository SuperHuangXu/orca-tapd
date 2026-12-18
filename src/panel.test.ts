// HTML 面板纯逻辑、安全渲染与静态资源结构单元测试

import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  buildAgentPrompt,
  buildTapdWebUrl,
  buildWorkItemKey,
  buildWorktreeDisplayTitle,
  type OrcaTargetsResponse,
  type TapdSnapshot,
  type WorkItem,
  type WorkItemComment
} from './protocol.ts'
import {
  createPanelController,
  type PanelControllerHistory,
  type PanelControllerWindow
} from './panel-app.ts'
import {
  countActiveAdvancedFilters,
  DEFAULT_PREFERENCES,
  deriveFilterOptions,
  filterWorkItems,
  findNavTargetIndex,
  formatRelativeTime,
  getUserNeedlesFromSnapshot,
  isEditableElement,
  NAV_HISTORY_LIMIT,
  partitionByKind,
  pushNavEntry,
  renderSafeMarkdownHtml,
  resolveBranchName,
  resolveTargetSelections,
  resolveThemeScheme,
  resolveValidOption,
  sanitizePreferences,
  toneForPriority,
  toneForStatus
} from './panel-model.ts'

const SRC_DIR = fileURLToPath(new URL('.', import.meta.url))

const bugItem: WorkItem = {
  key: buildWorkItemKey('bug', '10000001', '1110000001001012345'),
  kind: 'bug',
  id: '1110000001001012345',
  shortId: '1012345',
  workspaceId: '10000001',
  workspaceName: '核心项目',
  title: '示例模块上传断网重试卡死',
  status: 'in_progress',
  statusLabel: '处理中',
  isClosed: false,
  priority: 'high',
  priorityLabel: '高',
  severity: 'serious',
  severityLabel: '严重',
  owner: 'Alice.Chen;',
  creator: 'qa_alice',
  iterationId: 'it-1',
  iterationName: '20261218_迭代',
  due: '2026-12-20',
  modified: '2026-12-16 18:00:00',
  modifiedAt: Date.now() - 10_000,
  labels: ['弱网'],
  descriptionMarkdown: '',
  url: buildTapdWebUrl('bug', '10000001', '1110000001001012345')
}

const storyItem: WorkItem = {
  key: buildWorkItemKey('story', '10000001', '1110000001001022222'),
  kind: 'story',
  id: '1110000001001022222',
  shortId: '1022222',
  workspaceId: '10000001',
  workspaceName: '核心项目',
  title: '小组件库新增快捷面板',
  status: 'developing',
  statusLabel: '实现中',
  isClosed: false,
  priority: 'middle',
  priorityLabel: '中',
  owner: 'other_dev',
  creator: 'Alice.Chen',
  iterationId: 'it-1',
  iterationName: '20261218_迭代',
  modified: '2026-12-16 17:00:00',
  modifiedAt: Date.now() - 20_000,
  labels: ['widget'],
  descriptionMarkdown: '支持在桌面右侧栏快速配置。',
  url: buildTapdWebUrl('story', '10000001', '1110000001001022222')
}

const closedTaskItem: WorkItem = {
  key: buildWorkItemKey('task', '20000002', '1120000002001033333'),
  kind: 'task',
  id: '1120000002001033333',
  shortId: '1033333',
  workspaceId: '20000002',
  workspaceName: '客户端项目',
  title: '清理旧版构建脚本',
  status: 'done',
  statusLabel: '已完成',
  isClosed: true,
  priority: 'low',
  priorityLabel: '低',
  owner: 'Alice.Chen',
  creator: 'Alice.Chen',
  iterationId: 'it-2',
  iterationName: '20261211_迭代',
  modified: '2026-12-11 10:00:00',
  modifiedAt: Date.now() - 30_000,
  labels: [],
  descriptionMarkdown: '已合并。',
  url: buildTapdWebUrl('task', '20000002', '1120000002001033333')
}

const snapshot: TapdSnapshot = {
  configured: true,
  tokenSource: 'secret',
  apiEndpoint: 'https://api.tapd.cn',
  workspaceIdsSetting: '10000001,20000002',
  currentUser: { id: '1001', nick: 'Alice.Chen', name: '陈爱丽' },
  currentUserOverride: '',
  workspaces: [
    { id: '10000001', name: '核心项目' },
    { id: '20000002', name: '客户端项目' }
  ],
  iterations: { 'it-1': '20261218_迭代', 'it-2': '20261211_迭代' },
  items: [bugItem, storyItem, closedTaskItem],
  pendingCounts: { total: 1, bug: 1, story: 0, task: 0 },
  syncedAt: Date.now(),
  fromCache: true,
  error: null
}

describe('HTML 面板筛选、分组与偏好逻辑', () => {
  test('按视角、状态、高级条件与关键词精确过滤并分组计数', () => {
    const needles = getUserNeedlesFromSnapshot(snapshot)

    // 默认 mine + open：仅命中 bugItem
    const mineOpen = filterWorkItems(snapshot.items, {
      userNeedles: needles,
      scope: 'mine',
      statusFilter: 'open',
      workspaceId: 'all',
      priority: 'all',
      iterationId: 'all',
      keyword: ''
    })
    assert.deepEqual(
      mineOpen.map((i) => i.key),
      [bugItem.key]
    )

    // created + open：命中 storyItem
    const createdOpen = filterWorkItems(snapshot.items, {
      userNeedles: needles,
      scope: 'created',
      statusFilter: 'open',
      workspaceId: 'all',
      priority: 'all',
      iterationId: 'all',
      keyword: ''
    })
    assert.deepEqual(
      createdOpen.map((i) => i.key),
      [storyItem.key]
    )

    // all + all：命中全部 3 项，再按类型分组
    const allItems = filterWorkItems(snapshot.items, {
      userNeedles: needles,
      scope: 'all',
      statusFilter: 'all',
      workspaceId: 'all',
      priority: 'all',
      iterationId: 'all',
      keyword: ''
    })
    const parts = partitionByKind(allItems)
    assert.equal(parts.all.length, 3)
    assert.equal(parts.bug.length, 1)
    assert.equal(parts.story.length, 1)
    assert.equal(parts.task.length, 1)

    // 关键词匹配标题、标签与严重度筛选
    const byKeyword = filterWorkItems(snapshot.items, {
      userNeedles: needles,
      scope: 'all',
      statusFilter: 'all',
      workspaceId: '10000001',
      priority: '严重',
      iterationId: 'it-1',
      keyword: '弱网'
    })
    assert.deepEqual(
      byKeyword.map((i) => i.id),
      [bugItem.id]
    )
  })

  test('选项派生、偏好清洗与高级筛选计数保持稳健', () => {
    const options = deriveFilterOptions(snapshot)
    assert.equal(options.workspaceOptions.length, 3)
    assert.ok(options.priorityOptions.some((o) => o.value === '严重'))
    assert.equal(options.iterationOptions.length, 3)
    assert.equal(resolveValidOption('missing', options.iterationOptions, 'all'), 'all')
    assert.equal(resolveValidOption('it-1', options.iterationOptions, 'all'), 'it-1')

    assert.equal(
      countActiveAdvancedFilters({ workspaceId: 'all', priority: '高', iterationId: 'it-1' }),
      2
    )

    const sanitized = sanitizePreferences({
      kind: 'bug',
      scope: 'invalid',
      statusFilter: 'closed',
      targetAgent: 'claude',
      startMode: 'existing-workspace'
    })
    assert.equal(sanitized.kind, 'bug')
    assert.equal(sanitized.scope, DEFAULT_PREFERENCES.scope)
    assert.equal(sanitized.statusFilter, 'closed')
    assert.equal(sanitized.targetAgent, 'claude')
    assert.equal(sanitized.startMode, 'existing-workspace')
  })

  test('Orca 目标项目与工作区默认选择与分支名回退', () => {
    const targets: OrcaTargetsResponse = {
      projects: [
        { id: 'folder-1', name: 'docs', kind: 'folder', hostId: 'local', path: '/docs' },
        { id: 'proj-app', name: 'demo-app', kind: 'git', hostId: 'local', path: '/repo/app' },
        { id: 'proj-web', name: 'demo-web', kind: 'git', hostId: 'ssh:dev', path: '/repo/web' }
      ],
      workspaces: [
        {
          id: 'ws-1',
          name: 'main',
          kind: 'worktree',
          projectId: 'proj-app',
          project: 'demo-app',
          branch: 'master',
          hostId: 'local',
          path: '/repo/app'
        },
        {
          id: 'ws-2',
          name: 'feat',
          kind: 'worktree',
          projectId: 'proj-web',
          project: 'demo-web',
          branch: 'tapd/feat',
          hostId: 'ssh:dev',
          path: '/repo/web'
        }
      ],
      focusedWorkspaceId: 'ws-2',
      agents: [
        { value: 'antigravity', label: 'Antigravity' },
        { value: 'opencode2', label: 'OpenCode' }
      ]
    }

    const resolved = resolveTargetSelections(targets, 'stale-id', '', 'codex')
    assert.equal(resolved.projectId, 'proj-app')
    assert.equal(resolved.workspaceId, 'ws-2')
    assert.equal(resolved.agent, 'antigravity')
    assert.equal(resolved.agentOptions.length, 2)
    assert.equal(resolved.projectOptions.length, 2)
    assert.equal(resolved.projectOptions[1].label, 'demo-web (ssh:dev)')

    assert.equal(resolveBranchName(bugItem, '  '), 'tapd/fix-bug-1012345')
    assert.equal(resolveBranchName(storyItem, ''), 'tapd/feat-story-1022222')
    assert.equal(resolveBranchName(closedTaskItem, 'tapd/custom'), 'tapd/custom')
    assert.equal(resolveBranchName(bugItem, '  tapd/tapd/fix-bug-123  '), 'tapd/fix-bug-123')
  })
})

describe('Markdown 安全渲染、主题解析与语义映射', () => {
  test('renderSafeMarkdownHtml 正确转换 Markdown 并阻断脚本与危险协议', () => {
    const md = [
      '## 复现步骤',
      '- 访问 [TAPD](https://www.tapd.cn/demo) 与 [恶意](javascript:alert(1))',
      '1. 输入 **关键参数** 和 `code_flag`',
      '> <script>alert("xss")</script>',
      '```ts',
      'const x = 1 < 2',
      '```'
    ].join('\n')

    const html = renderSafeMarkdownHtml(md)
    assert.ok(html.includes('<div class="md-h md-h-2">复现步骤</div>'))
    assert.ok(html.includes('data-external-url="https://www.tapd.cn/demo"'))
    assert.ok(!html.includes('javascript:'))
    assert.ok(!html.includes('<script>'))
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'))
    assert.ok(html.includes('<strong>关键参数</strong>'))
    assert.ok(html.includes('<code>code_flag</code>'))
    assert.ok(html.includes('<pre class="md-pre"><code>const x = 1 &lt; 2</code></pre>'))

    // 链接内嵌套行内代码与含控制字符 \u0000 不得残留内部占位符
    const nestedHtml = renderSafeMarkdownHtml('查看 [`worker.ts`](https://example.com/w) 与 \u0000MD0\u0000 文本')
    assert.ok(nestedHtml.includes('<a href="https://example.com/w" data-external-url="https://example.com/w" class="tone-link md-link"><code>worker.ts</code></a>'))
    assert.equal(nestedHtml.includes('\u0000'), false)
  })

  test('主题模式、相对时间与语义色映射准确', () => {
    assert.equal(resolveThemeScheme({ explicit: { colorScheme: 'dark' } }), 'dark')
    assert.equal(resolveThemeScheme({ explicit: 'light', hasDarkClass: true }), 'light')
    assert.equal(resolveThemeScheme({ hasDarkClass: true, prefersDark: false }), 'dark')
    assert.equal(resolveThemeScheme({ prefersDark: true }), 'dark')
    assert.equal(resolveThemeScheme({ prefersDark: false }), 'light')

    const now = Date.UTC(2026, 11, 17, 10, 0, 0)
    assert.equal(formatRelativeTime(now - 20_000, now), '刚刚')
    assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5 分钟前')
    assert.equal(formatRelativeTime(now - 3 * 3600_000, now), '3 小时前')
    assert.equal(formatRelativeTime(now - 2 * 86400_000, now), '2 天前')

    // 高优 Bug 保留琥珀强调色，普通未关闭状态一律中性，已关闭保持低对比中性灰
    assert.equal(toneForStatus(bugItem), 'warning')
    assert.equal(toneForStatus(storyItem), 'neutral')
    assert.equal(
      toneForStatus({ ...storyItem, status: 'planning', statusLabel: '规划中' }),
      'neutral'
    )
    assert.equal(
      toneForStatus({ ...storyItem, status: 'ui_review', statusLabel: '待UI评审' }),
      'neutral'
    )
    assert.equal(
      toneForStatus({ ...storyItem, status: 'dev', statusLabel: '开发阶段' }),
      'neutral'
    )
    assert.equal(
      toneForStatus({ ...storyItem, status: 'tested', statusLabel: '测试完成' }),
      'neutral'
    )
    assert.equal(
      toneForStatus({ ...closedTaskItem, isClosed: false, status: 'open', statusLabel: '未开始' }),
      'neutral'
    )
    assert.equal(
      toneForStatus({
        ...bugItem,
        status: 'new',
        statusLabel: '新',
        priority: 'middle',
        priorityLabel: '中',
        severity: 'normal',
        severityLabel: '一般'
      }),
      'warning'
    )
    assert.equal(
      toneForStatus({
        ...storyItem,
        priority: 'urgent',
        priorityLabel: 'P0'
      }),
      'danger'
    )
    assert.equal(
      toneForStatus({
        ...bugItem,
        status: 'reopened',
        statusLabel: '重新打开',
        priority: 'middle',
        priorityLabel: '中',
        severity: 'normal',
        severityLabel: '一般'
      }),
      'danger'
    )
    assert.equal(toneForStatus(closedTaskItem), 'muted')
    assert.equal(toneForPriority('紧急'), 'danger')
    assert.equal(toneForPriority('P0'), 'danger')
    assert.equal(toneForPriority('高'), 'warning')
    assert.equal(toneForPriority('P1'), 'warning')
    assert.equal(toneForPriority('中'), 'neutral')
  })
})

describe('HTML 面板静态结构与离线沙箱边界检查', () => {
  test('panel.html 仅引用本地相对资源且单文件远小于 1 MiB', () => {
    const htmlPath = resolve(SRC_DIR, 'panel.html')
    const panelCssPath = resolve(SRC_DIR, 'styles/panel.css')
    const toneCssPath = resolve(SRC_DIR, 'styles/tone.css')
    const appTsPath = resolve(SRC_DIR, 'panel-app.ts')

    const html = readFileSync(htmlPath, 'utf8')
    const panelCss = readFileSync(panelCssPath, 'utf8')
    const appTs = readFileSync(appTsPath, 'utf8')

    assert.ok(html.includes('class="tone-app tapd-shell"'))
    assert.ok(html.includes('href="./styles/tone.css"'))
    assert.ok(html.includes('href="./styles/panel.css"'))
    assert.ok(html.includes('src="./panel-app.ts"'))
    assert.ok(!/https?:\/\//i.test(html), 'panel.html 不允许任何外链请求')
    assert.ok(!/\bonclick\s*=/i.test(html), 'panel.html 不允许内联事件处理器')

    assert.ok(appTs.includes('tone-glass-bar'), '顶栏应使用 Tone Glass Bar 原语')
    assert.ok(appTs.includes("from './panel-model.ts'"), '浏览器 ESM 相对导入应保留 .ts 扩展名')

    const bannedWildcardTransition = new RegExp(`transition\\s*:\\s*a${'ll'}\\b`, 'i')
    const bannedHeavyWeight = new RegExp(`font-weight\\s*:\\s*(70${'0'}|80${'0'}|90${'0'}|bo${'ld'})\\b`, 'i')
    assert.ok(!bannedWildcardTransition.test(panelCss), 'panel.css 禁止通配属性过渡简写')
    assert.ok(!bannedHeavyWeight.test(panelCss), 'panel.css 禁止超出 600 的字重')
    assert.ok(panelCss.includes('prefers-reduced-motion: reduce'), 'panel.css 必须支持 reduced-motion')
    assert.ok(panelCss.includes('align-items: stretch;'), 'panel.css 表单字段容器应覆盖居中对齐')
    assert.ok(panelCss.includes('text-align: left;'), 'panel.css 下拉标签应保持左对齐')

    for (const filePath of [htmlPath, panelCssPath, toneCssPath, appTsPath]) {
      const size = statSync(filePath).size
      assert.ok(size < 1024 * 1024, `${filePath} 必须小于 1 MiB，实际 ${size} bytes`)
    }
  })
})

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(err: unknown): void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class MockDomNode {
  readonly dataset: Record<string, string> = {}
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>()
  readonly slots = new Map<string, MockDomNode>()
  readonly inputs = new Map<string, MockDomNode>()
  readonly selects = new Map<string, MockDomNode>()
  innerHtmlWrites = 0
  disabled = false
  focusCount = 0
  selectionStart: number | null = null
  selectionEnd: number | null = null
  selectionRanges: Array<[number, number]> = []
  textContent = ''
  private _innerHTML = ''

  get innerHTML(): string {
    return this._innerHTML
  }

  set innerHTML(value: string) {
    this.innerHtmlWrites += 1
    this.hydrateHtml(value)
  }

  private hydrateHtml(value: string): void {
    this._innerHTML = value
    this.slots.clear()
    this.inputs.clear()
    this.selects.clear()

    const slotTagRe = /<([a-z0-9-]+)\b[^>]*data-slot="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/gi
    for (const match of value.matchAll(slotTagRe)) {
      const slotName = match[2]
      const slotBody = match[3] ?? ''
      if (!this.slots.has(slotName)) {
        const child = new MockDomNode()
        child.dataset.slot = slotName
        child.hydrateHtml(slotBody)
        this.slots.set(slotName, child)
      }
    }
    for (const match of value.matchAll(/data-slot="([^"]+)"/g)) {
      const slotName = match[1]
      if (!this.slots.has(slotName)) {
        const child = new MockDomNode()
        child.dataset.slot = slotName
        this.slots.set(slotName, child)
      }
    }
    for (const match of value.matchAll(/data-input="([^"]+)"/g)) {
      const inputName = match[1]
      if (!this.inputs.has(inputName)) {
        const child = new MockDomNode()
        child.dataset.input = inputName
        this.inputs.set(inputName, child)
      }
    }
    for (const match of value.matchAll(/data-select="([^"]+)"/g)) {
      const selectName = match[1]
      if (!this.selects.has(selectName)) {
        const child = new MockDomNode()
        child.dataset.select = selectName
        this.selects.set(selectName, child)
      }
    }
  }

  querySelector(selector: string): MockDomNode | null {
    const slotMatch = selector.match(/^\[data-slot="([^"]+)"\]$/)
    if (slotMatch) {
      const direct = this.slots.get(slotMatch[1])
      if (direct) return direct
      for (const child of this.slots.values()) {
        const nested = child.querySelector(selector)
        if (nested) return nested
      }
      return null
    }
    const inputMatch = selector.match(/^\[data-input="([^"]+)"\]$/)
    if (inputMatch) {
      return this.inputs.get(inputMatch[1]) ?? null
    }
    const selectMatch = selector.match(/^\[data-select="([^"]+)"\]$/)
    if (selectMatch) {
      return this.selects.get(selectMatch[1]) ?? null
    }
    return null
  }

  contains(target: unknown): boolean {
    if (target === this) return true
    for (const child of this.inputs.values()) {
      if (child === target) return true
    }
    for (const child of this.selects.values()) {
      if (child === target) return true
    }
    for (const child of this.slots.values()) {
      if (child.contains(target)) return true
    }
    return false
  }

  focus(): void {
    this.focusCount += 1
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start
    this.selectionEnd = end
    this.selectionRanges.push([start, end])
  }

  addEventListener(type: string, handler: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(handler)
    this.listeners.set(type, list)
  }

  dispatchActionClick(action: string, extraDataset: Record<string, string> = {}): void {
    const actionEl = { dataset: { action, ...extraDataset } }
    const target = {
      closest(sel: string) {
        return sel === '[data-action]' ? actionEl : null
      }
    }
    for (const handler of this.listeners.get('click') ?? []) {
      handler({ target, preventDefault() {} })
    }
  }
}

describe('详情页切换与局部 Slot 更新防闪烁', () => {
  test('selectWorkItem 合并首帧状态仅 1 次渲染主区、不销毁顶栏，且异步回调仅局部更新对应 slot', async () => {
    const rootNode = new MockDomNode()
    const scrollCalls: Array<{ top: number; left?: number }> = []
    let currentScrollY = 360

    const detailDeferred = createDeferred<{ descriptionMarkdown: string }>()
    const commentsDeferred = createDeferred<{ comments: WorkItemComment[] }>()
    const targetsDeferred = createDeferred<OrcaTargetsResponse>()
    const requestLog: string[] = []

    const mockOrca = {
      storage: {
        async get() {
          return undefined
        },
        async set() {}
      },
      plugin: {
        on() {},
        request(method: string) {
          requestLog.push(method)
          if (method === 'tapd.bootstrap') {
            return Promise.resolve({ ...snapshot, syncedAt: Date.now() })
          }
          if (method === 'tapd.detail') {
            return detailDeferred.promise
          }
          if (method === 'tapd.comments') {
            return commentsDeferred.promise
          }
          if (method === 'tapd.targets') {
            return targetsDeferred.promise
          }
          return Promise.resolve({})
        }
      }
    }

    const mockDoc = {
      activeElement: null as unknown,
      addEventListener() {}
    }

    const mockWin: PanelControllerWindow = {
      get scrollY() {
        return currentScrollY
      },
      scrollTo(opts) {
        scrollCalls.push(opts)
        currentScrollY = opts.top
      },
      setTimeout() {
        return 1
      },
      clearTimeout() {},
      orca: mockOrca as unknown as typeof window.orca
    }

    const controller = createPanelController({
      rootEl: rootNode as unknown as HTMLElement,
      doc: mockDoc as unknown as Document,
      win: mockWin
    })

    await controller.bootstrap()

    // 首次挂载仅创建一次固定外壳，后续任何视图切换都不再覆盖 rootEl.innerHTML
    assert.equal(rootNode.innerHtmlWrites, 1)
    const headerNode = rootNode.querySelector('[data-slot="header-root"]')
    const mainNode = rootNode.querySelector('[data-slot="main-root"]')
    assert.ok(headerNode, '应创建固定 header-root 外壳')
    assert.ok(mainNode, '应创建固定 main-root 外壳')

    const headerWritesBeforeSelect = headerNode.innerHtmlWrites
    const mainWritesBeforeSelect = mainNode.innerHtmlWrites

    // 点击进入详情页（bugItem 初始无 descriptionMarkdown 且 targets 为空）
    controller.selectWorkItem(bugItem)

    // 1. 固定外壳与顶栏未被销毁重建，顶栏内容无变化时 0 次重写
    assert.equal(rootNode.innerHtmlWrites, 1)
    assert.equal(rootNode.querySelector('[data-slot="header-root"]'), headerNode)
    assert.equal(headerNode.innerHtmlWrites, headerWritesBeforeSelect)

    // 2. 同步阶段主区仅 1 次视图切换渲染（非 4 次全量重绘）
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)
    assert.equal(rootNode.dataset.view, 'detail')

    // 3. 首帧即处于加载态，绝不闪现「暂无描述内容 / 暂无评论 / 暂无可选项目」
    assert.ok(mainNode.innerHTML.includes('正在加载描述...'))
    assert.ok(mainNode.innerHTML.includes('正在加载评论...'))
    assert.ok(mainNode.innerHTML.includes('正在读取项目...'))
    assert.ok(!mainNode.innerHTML.includes('暂无描述内容'))
    assert.ok(!mainNode.innerHTML.includes('暂无评论'))
    assert.ok(!mainNode.innerHTML.includes('暂无可选项目'))

    // 4. 进入详情页立即滚动回顶部，并已发起 3 个异步请求
    assert.deepEqual(scrollCalls, [{ top: 0 }])
    assert.deepEqual(requestLog.slice(1), ['tapd.detail', 'tapd.comments', 'tapd.targets'])

    const descSlot = mainNode.querySelector('[data-slot="detail-desc"]')
    const commentsSlot = mainNode.querySelector('[data-slot="detail-comments"]')
    const startWorkSlot = mainNode.querySelector('[data-slot="start-work"]')
    assert.ok(descSlot && commentsSlot && startWorkSlot)

    // 5. 模拟用户在 targets 返回前已聚焦分支名输入框
    const initialBranchInput = startWorkSlot.querySelector('[data-input="branchName"]')
    assert.ok(initialBranchInput)
    initialBranchInput.selectionStart = 3
    initialBranchInput.selectionEnd = 7
    mockDoc.activeElement = initialBranchInput

    // 6. 三个异步接口陆续返回，仅局部 patch 对应 slot，不重绘 <main> 与 <header>
    detailDeferred.resolve({ descriptionMarkdown: '## 根因\n\n断网后未重置重试计数。' })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)
    assert.equal(headerNode.innerHtmlWrites, headerWritesBeforeSelect)
    assert.equal(descSlot.innerHtmlWrites, 1)
    assert.ok(descSlot.innerHTML.includes('断网后未重置重试计数。'))
    assert.ok(!descSlot.innerHTML.includes('正在加载描述...'))

    commentsDeferred.resolve({
      comments: [
        {
          id: 'c-1',
          author: 'qa_alice',
          title: '',
          contentMarkdown: '已稳定复现',
          created: '2026-12-17 10:20:00'
        }
      ]
    })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)
    assert.equal(headerNode.innerHtmlWrites, headerWritesBeforeSelect)
    assert.equal(commentsSlot.innerHtmlWrites, 1)
    assert.ok(commentsSlot.innerHTML.includes('已稳定复现'))
    assert.ok(commentsSlot.innerHTML.includes('最近评论 (1)'))

    targetsDeferred.resolve({
      projects: [{ id: 'proj-app', name: 'demo-app', kind: 'git', hostId: 'local', path: '/app' }],
      workspaces: [],
      focusedWorkspaceId: null,
      agents: [{ value: 'antigravity', label: 'Antigravity' }]
    })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)
    assert.equal(headerNode.innerHtmlWrites, headerWritesBeforeSelect)
    assert.equal(startWorkSlot.innerHtmlWrites, 1)
    assert.ok(startWorkSlot.innerHTML.includes('demo-app'))

    // 验证开始处理卡片局部刷新后恢复了输入框焦点与选区
    const restoredBranchInput = startWorkSlot.querySelector('[data-input="branchName"]')
    assert.ok(restoredBranchInput)
    assert.equal(restoredBranchInput.focusCount, 1)
    assert.deepEqual(restoredBranchInput.selectionRanges, [[3, 7]])

    // 7. 展开/收起描述与评论、切换启动方式均只局部 patch，不触发全量重建
    rootNode.dispatchActionClick('toggle-desc')
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)
    assert.equal(descSlot.innerHtmlWrites, 2)
    assert.ok(descSlot.innerHTML.includes('aria-expanded="false"'))

    rootNode.dispatchActionClick('toggle-comments')
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)
    assert.equal(commentsSlot.innerHtmlWrites, 2)
    assert.ok(commentsSlot.innerHTML.includes('aria-expanded="false"'))

    rootNode.dispatchActionClick('set-start-mode', { value: 'existing-workspace' })
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)
    assert.equal(startWorkSlot.innerHtmlWrites, 2)

    // 手动点击刷新描述 / 评论也仅局部 patch 对应 slot，不重建 <main> 或 <header>
    rootNode.dispatchActionClick('refresh-detail')
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)
    assert.equal(headerNode.innerHtmlWrites, headerWritesBeforeSelect)
    assert.equal(descSlot.innerHtmlWrites, 3)

    rootNode.dispatchActionClick('refresh-comments')
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)
    assert.equal(headerNode.innerHtmlWrites, headerWritesBeforeSelect)
    assert.equal(commentsSlot.innerHtmlWrites, 3)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 1)

    // 8. 返回列表时仅 1 次主区渲染、顶栏仍不销毁，且恢复进入详情前的列表滚动位置 360
    controller.clearSelection()
    assert.equal(rootNode.innerHtmlWrites, 1)
    assert.equal(headerNode.innerHtmlWrites, headerWritesBeforeSelect)
    assert.equal(mainNode.innerHtmlWrites, mainWritesBeforeSelect + 2)
    assert.equal(rootNode.dataset.view, 'list')
    assert.deepEqual(scrollCalls, [{ top: 0 }, { top: 360 }])
  })

  test('进入详情页后立即返回列表时，过期异步响应不会破坏列表视图', async () => {
    const rootNode = new MockDomNode()
    const detailDeferred = createDeferred<{ descriptionMarkdown: string }>()
    const commentsDeferred = createDeferred<{ comments: WorkItemComment[] }>()
    const targetsDeferred = createDeferred<OrcaTargetsResponse>()

    const mockOrca = {
      storage: {
        async get() {
          return undefined
        },
        async set() {}
      },
      plugin: {
        on() {},
        request(method: string) {
          if (method === 'tapd.bootstrap') {
            return Promise.resolve({ ...snapshot, syncedAt: Date.now() })
          }
          if (method === 'tapd.detail') return detailDeferred.promise
          if (method === 'tapd.comments') return commentsDeferred.promise
          if (method === 'tapd.targets') return targetsDeferred.promise
          return Promise.resolve({})
        }
      }
    }

    const controller = createPanelController({
      rootEl: rootNode as unknown as HTMLElement,
      doc: { activeElement: null, addEventListener() {} } as unknown as Document,
      win: {
        scrollY: 120,
        scrollTo() {},
        setTimeout: () => 1,
        clearTimeout() {},
        orca: mockOrca as unknown as typeof window.orca
      }
    })

    await controller.bootstrap()
    const mainNode = rootNode.querySelector('[data-slot="main-root"]')
    assert.ok(mainNode)

    controller.selectWorkItem(bugItem)
    controller.clearSelection()
    const mainWritesAfterBack = mainNode.innerHtmlWrites

    detailDeferred.resolve({ descriptionMarkdown: 'late detail' })
    commentsDeferred.resolve({ comments: [] })
    targetsDeferred.resolve({ projects: [], workspaces: [], focusedWorkspaceId: null, agents: [] })
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(rootNode.dataset.view, 'list')
    assert.equal(mainNode.innerHtmlWrites, mainWritesAfterBack)
    assert.equal(controller.state.detailDescription, '')
    assert.equal(controller.state.comments.length, 0)
  })
})

function createNavTestHarness(opts?: {
  items?: WorkItem[]
  initialScrollY?: number
  historyMode?: 'normal' | 'security-error' | 'none'
}) {
  const rootNode = new MockDomNode()
  const scrollCalls: Array<{ top: number; left?: number }> = []
  let currentScrollY = opts?.initialScrollY ?? 240
  const docListeners = new Map<string, Array<(ev: unknown) => void>>()
  const winListeners = new Map<string, Array<(ev: unknown) => void>>()

  const emitWin = (type: string, ev: unknown) => {
    for (const handler of winListeners.get(type) ?? []) {
      handler(ev)
    }
  }
  const emitDoc = (type: string, ev: unknown) => {
    for (const handler of docListeners.get(type) ?? []) {
      handler(ev)
    }
  }

  const historyEntries: unknown[] = [null]
  let historyPos = 0
  const historyCalls: Array<{ op: 'replaceState' | 'pushState' | 'go'; arg: unknown }> = []

  const historyMode = opts?.historyMode ?? 'normal'
  let mockHistory: PanelControllerHistory | undefined
  if (historyMode === 'normal') {
    mockHistory = {
      get state() {
        return historyEntries[historyPos] ?? null
      },
      replaceState(data: unknown) {
        historyCalls.push({ op: 'replaceState', arg: data })
        historyEntries[historyPos] = data
      },
      pushState(data: unknown) {
        historyCalls.push({ op: 'pushState', arg: data })
        historyEntries.splice(historyPos + 1)
        historyEntries.push(data)
        historyPos = historyEntries.length - 1
      },
      go(delta = 0) {
        historyCalls.push({ op: 'go', arg: delta })
        const nextPos = historyPos + delta
        if (nextPos >= 0 && nextPos < historyEntries.length) {
          historyPos = nextPos
          emitWin('popstate', { state: historyEntries[historyPos] })
        }
      }
    }
  } else if (historyMode === 'security-error') {
    mockHistory = {
      state: null,
      replaceState() {
        throw new Error('SecurityError: opaque origin')
      },
      pushState() {
        throw new Error('SecurityError: opaque origin')
      },
      go() {
        throw new Error('SecurityError: opaque origin')
      }
    }
  }

  const snap: TapdSnapshot = {
    ...snapshot,
    items: opts?.items ?? [bugItem, storyItem, closedTaskItem],
    syncedAt: Date.now()
  }

  const mockOrca = {
    storage: {
      async get() {
        return undefined
      },
      async set() {}
    },
    plugin: {
      on() {},
      request(method: string) {
        if (method === 'tapd.bootstrap') return Promise.resolve(snap)
        if (method === 'tapd.detail') return Promise.resolve({ descriptionMarkdown: '详情正文' })
        if (method === 'tapd.comments') return Promise.resolve({ comments: [] })
        if (method === 'tapd.targets') {
          return Promise.resolve({
            projects: [],
            workspaces: [],
            focusedWorkspaceId: null,
            agents: [{ value: 'antigravity', label: 'Antigravity' }]
          })
        }
        return Promise.resolve({})
      }
    }
  }

  const mockDoc = {
    activeElement: null as unknown,
    addEventListener(type: string, handler: (ev: unknown) => void) {
      const list = docListeners.get(type) ?? []
      list.push(handler)
      docListeners.set(type, list)
    }
  }

  const mockWin: PanelControllerWindow = {
    get scrollY() {
      return currentScrollY
    },
    scrollTo(scrollOpts) {
      scrollCalls.push(scrollOpts)
      currentScrollY = scrollOpts.top
    },
    setTimeout: () => 1,
    clearTimeout() {},
    addEventListener(type, handler) {
      const list = winListeners.get(type) ?? []
      list.push(handler)
      winListeners.set(type, list)
    },
    history: mockHistory,
    orca: mockOrca as unknown as typeof window.orca
  }

  const controller = createPanelController({
    rootEl: rootNode as unknown as HTMLElement,
    doc: mockDoc as unknown as Document,
    win: mockWin
  })

  return {
    rootNode,
    mockDoc,
    mockWin,
    controller,
    scrollCalls,
    historyCalls,
    historyEntries,
    getHistoryPos: () => historyPos,
    emitWin,
    emitDoc,
    dispatchPopstateAt(index: number) {
      if (index >= 0 && index < historyEntries.length) {
        historyPos = index
      }
      emitWin('popstate', { state: { tapdNavIndex: index } })
    }
  }
}

describe('面板内导航历史栈、鼠标侧键与快捷键导航', () => {
  test('列表 -> 详情 A -> 详情 B 支持完整后退/前进、滚动恢复、截断前进栈与跳过已删条目', async () => {
    const h = createNavTestHarness({ initialScrollY: 320 })
    await h.controller.bootstrap()

    assert.deepEqual(h.controller.state.navHistory, [null])
    assert.equal(h.controller.state.navIndex, 0)
    assert.equal(h.rootNode.dataset.view, 'list')

    // 列表 -> 详情 A -> 详情 B
    h.controller.selectWorkItem(bugItem)
    h.controller.selectWorkItem(storyItem)
    assert.deepEqual(h.controller.state.navHistory, [null, bugItem.key, storyItem.key])
    assert.equal(h.controller.state.navIndex, 2)
    assert.equal(h.controller.state.selectedKey, storyItem.key)

    const mainNode = h.rootNode.querySelector('[data-slot="main-root"]')
    assert.ok(mainNode)
    const writesBeforeBack = mainNode.innerHtmlWrites

    // 后退到详情 A（无重复入栈，仅 1 次主区切页渲染）
    assert.equal(h.controller.navigateBack(), true)
    assert.equal(h.controller.state.selectedKey, bugItem.key)
    assert.equal(h.controller.state.navIndex, 1)
    assert.deepEqual(h.controller.state.navHistory, [null, bugItem.key, storyItem.key])
    assert.equal(mainNode.innerHtmlWrites, writesBeforeBack + 1)

    // 再后退到列表，并恢复进入详情前的 listScrollY = 320
    assert.equal(h.controller.navigateBack(), true)
    assert.equal(h.controller.state.selectedKey, null)
    assert.equal(h.controller.state.navIndex, 0)
    assert.equal(h.rootNode.dataset.view, 'list')
    assert.equal(h.scrollCalls[h.scrollCalls.length - 1]?.top, 320)

    // 已在栈底，继续后退返回 false 且不触发额外渲染
    const writesAtBottom = mainNode.innerHtmlWrites
    assert.equal(h.controller.navigateBack(), false)
    assert.equal(mainNode.innerHtmlWrites, writesAtBottom)

    // 前进到详情 A，再前进到详情 B
    assert.equal(h.controller.navigateForward(), true)
    assert.equal(h.controller.state.selectedKey, bugItem.key)
    assert.equal(h.controller.state.navIndex, 1)

    assert.equal(h.controller.navigateForward(), true)
    assert.equal(h.controller.state.selectedKey, storyItem.key)
    assert.equal(h.controller.state.navIndex, 2)

    // 已在栈顶，继续前进返回 false
    assert.equal(h.controller.navigateForward(), false)

    // 若中间条目 A 已被刷新移除，从 B 后退自动跳过 A 回到列表
    h.controller.state.snapshot = {
      ...h.controller.state.snapshot,
      items: [storyItem, closedTaskItem]
    }
    assert.equal(h.controller.navigateBack(), true)
    assert.equal(h.controller.state.selectedKey, null)
    assert.equal(h.controller.state.navIndex, 0)

    // 后退后新选详情 C，截断原前进历史
    h.controller.selectWorkItem(closedTaskItem)
    assert.deepEqual(h.controller.state.navHistory, [null, closedTaskItem.key])
    assert.equal(h.controller.state.navIndex, 1)

    // 纯函数验证历史栈上限裁剪与可编辑元素判断
    let navState = { entries: [null] as (string | null)[], index: 0, offset: 0 }
    for (let i = 1; i <= NAV_HISTORY_LIMIT + 5; i += 1) {
      navState = pushNavEntry(navState, `item-${i}`).next
    }
    assert.equal(navState.entries.length, NAV_HISTORY_LIMIT)
    assert.equal(navState.index, NAV_HISTORY_LIMIT - 1)
    assert.equal(navState.offset, 6)
    assert.equal(findNavTargetIndex([null, 'a', 'b'], 2, -1, () => false, 'b'), 0)
    assert.equal(isEditableElement({ tagName: 'INPUT' }), true)
    assert.equal(isEditableElement({ tagName: 'div', isContentEditable: true }), true)
    assert.equal(isEditableElement({ tagName: 'BUTTON' }), false)
  })

  test('鼠标侧键 mousedown + mouseup（button 3/4）单次切换且与 popstate 互斥、沙箱 SecurityError 静默降级', async () => {
    const h = createNavTestHarness({ historyMode: 'normal' })
    await h.controller.bootstrap()

    h.controller.selectWorkItem(bugItem)
    h.controller.selectWorkItem(storyItem)
    assert.equal(h.controller.state.selectedKey, storyItem.key)

    // 1. 模拟鼠标后退侧键：mousedown 仅 preventDefault，mouseup 切回 A 且只跳 1 步
    let downPrevented = false
    let upPrevented = false
    h.emitWin('mousedown', {
      button: 3,
      preventDefault() {
        downPrevented = true
      }
    })
    assert.equal(downPrevented, true)
    assert.equal(h.controller.state.selectedKey, storyItem.key)

    h.emitWin('mouseup', {
      button: 3,
      preventDefault() {
        upPrevented = true
      }
    })
    assert.equal(upPrevented, true)
    assert.equal(h.controller.state.selectedKey, bugItem.key)
    assert.equal(h.controller.state.navIndex, 1)

    // 紧随其后即使收到相同索引的 popstate 也不发生双跳
    h.emitWin('popstate', { state: { tapdNavIndex: 1 } })
    assert.equal(h.controller.state.selectedKey, bugItem.key)
    assert.equal(h.controller.state.navIndex, 1)

    // 2. 若浏览器在 mousedown 与 mouseup 之间抢先触发 popstate，mouseup 不重复后退
    h.emitWin('mousedown', { button: 3, preventDefault() {} })
    h.dispatchPopstateAt(0)
    assert.equal(h.controller.state.selectedKey, null)
    assert.equal(h.controller.state.navIndex, 0)
    h.emitWin('mouseup', { button: 3, preventDefault() {} })
    assert.equal(h.controller.state.selectedKey, null)
    assert.equal(h.controller.state.navIndex, 0)

    // 3. 模拟鼠标前进侧键（button 4）：列表 -> A -> B
    let fwdDownPrevented = false
    let fwdUpPrevented = false
    h.emitWin('mousedown', {
      button: 4,
      preventDefault() {
        fwdDownPrevented = true
      }
    })
    h.emitWin('mouseup', {
      button: 4,
      preventDefault() {
        fwdUpPrevented = true
      }
    })
    assert.equal(fwdDownPrevented, true)
    assert.equal(fwdUpPrevented, true)
    assert.equal(h.controller.state.selectedKey, bugItem.key)

    h.emitWin('mousedown', { button: 4, preventDefault() {} })
    h.emitWin('mouseup', { button: 4, preventDefault() {} })
    assert.equal(h.controller.state.selectedKey, storyItem.key)

    // 4. Opaque origin 沙箱 history 抛 SecurityError 时静默降级，鼠标侧键仍正常工作
    const sandbox = createNavTestHarness({ historyMode: 'security-error' })
    await sandbox.controller.bootstrap()
    sandbox.controller.selectWorkItem(bugItem)
    sandbox.controller.selectWorkItem(storyItem)
    sandbox.emitWin('mousedown', { button: 3, preventDefault() {} })
    sandbox.emitWin('mouseup', { button: 3, preventDefault() {} })
    assert.equal(sandbox.controller.state.selectedKey, bugItem.key)
    sandbox.emitWin('mousedown', { button: 4, preventDefault() {} })
    sandbox.emitWin('mouseup', { button: 4, preventDefault() {} })
    assert.equal(sandbox.controller.state.selectedKey, storyItem.key)
  })

  test('快捷键 Meta+[/] 与 Alt+ArrowLeft/Right 正常导航，输入框聚焦时不误拦截 Alt+ArrowLeft', async () => {
    const h = createNavTestHarness({ historyMode: 'none' })
    await h.controller.bootstrap()

    h.controller.selectWorkItem(bugItem)
    h.controller.selectWorkItem(storyItem)

    // Meta+[ 后退到 A
    let metaBackPrevented = false
    h.emitDoc('keydown', {
      key: '[',
      metaKey: true,
      preventDefault() {
        metaBackPrevented = true
      }
    })
    assert.equal(metaBackPrevented, true)
    assert.equal(h.controller.state.selectedKey, bugItem.key)

    // Meta+] 前进到 B
    let metaFwdPrevented = false
    h.emitDoc('keydown', {
      key: ']',
      metaKey: true,
      preventDefault() {
        metaFwdPrevented = true
      }
    })
    assert.equal(metaFwdPrevented, true)
    assert.equal(h.controller.state.selectedKey, storyItem.key)

    // 聚焦 INPUT / TEXTAREA / contentEditable 时，Alt+ArrowLeft 不拦截、不切换视图
    for (const editableEl of [
      { tagName: 'INPUT' },
      { tagName: 'TEXTAREA' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true }
    ]) {
      h.mockDoc.activeElement = editableEl
      let prevented = false
      h.emitDoc('keydown', {
        key: 'ArrowLeft',
        altKey: true,
        target: editableEl,
        preventDefault() {
          prevented = true
        }
      })
      assert.equal(prevented, false)
      assert.equal(h.controller.state.selectedKey, storyItem.key)
    }

    // 失焦后 Alt+ArrowLeft 后退到 A，Alt+ArrowRight 前进回 B
    h.mockDoc.activeElement = null
    let altBackPrevented = false
    h.emitDoc('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      preventDefault() {
        altBackPrevented = true
      }
    })
    assert.equal(altBackPrevented, true)
    assert.equal(h.controller.state.selectedKey, bugItem.key)

    let altFwdPrevented = false
    h.emitDoc('keydown', {
      key: 'ArrowRight',
      altKey: true,
      preventDefault() {
        altFwdPrevented = true
      }
    })
    assert.equal(altFwdPrevented, true)
    assert.equal(h.controller.state.selectedKey, storyItem.key)
  })

  test('导航历史超过 NAV_HISTORY_LIMIT 裁掉栈底列表项后，后退到栈底仍可回列表且 popstate 保持同步', async () => {
    const h = createNavTestHarness({ historyMode: 'normal' })
    await h.controller.bootstrap()

    // 连续交替切换超过 50 次，使栈底初始 null 被裁掉
    for (let i = 0; i < NAV_HISTORY_LIMIT + 6; i += 1) {
      h.controller.selectWorkItem(i % 2 === 0 ? bugItem : storyItem)
    }
    assert.equal(h.controller.state.navHistory.length, NAV_HISTORY_LIMIT)
    assert.notEqual(h.controller.state.navHistory[0], null)

    // 一直后退到 navIndex === 0（此时仍停留在最早保留的详情页）
    while (h.controller.state.navIndex > 0) {
      assert.equal(h.controller.navigateBack(), true)
    }
    const bottomItemKey = h.controller.state.selectedKey
    assert.ok(bottomItemKey !== null)

    // 在栈底再次后退：应兜底回到列表页，且再点前进可回到原栈底详情页
    assert.equal(h.controller.navigateBack(), true)
    assert.equal(h.controller.state.selectedKey, null)
    assert.equal(h.controller.state.navIndex, 0)

    assert.equal(h.controller.navigateForward(), true)
    assert.equal(h.controller.state.selectedKey, bottomItemKey)

    // 模拟浏览器 popstate 退回被裁掉的更早历史（browserIndex = 0 < navHistoryOffset）
    h.dispatchPopstateAt(0)
    assert.equal(h.controller.state.selectedKey, null)
    assert.equal(h.controller.state.navIndex, 0)
  })
})

describe('动态 Agent 校正与会话启动交互', () => {
  test('持久化的无效 Agent（如 codex）在 tapd.targets 返回后自动切回可用第一项并持久化，下拉框仅展示探测结果', async () => {
    const rootNode = new MockDomNode()
    const persistedWrites: Array<{ key: string; value: Record<string, unknown> }> = []
    const startRequests: Array<Record<string, unknown>> = []
    let nextSurface: 'chat' | 'terminal' = 'chat'

    const mockOrca = {
      storage: {
        async get() {
          return {
            targetProjectId: 'proj-app',
            targetAgent: 'codex',
            startMode: 'new-worktree'
          }
        },
        async set(key: string, value: Record<string, unknown>) {
          persistedWrites.push({ key, value })
        }
      },
      plugin: {
        on() {},
        request(method: string, input?: Record<string, unknown>) {
          if (method === 'tapd.bootstrap') {
            return Promise.resolve({ ...snapshot, syncedAt: Date.now() })
          }
          if (method === 'tapd.detail') {
            return Promise.resolve({ descriptionMarkdown: '详情' })
          }
          if (method === 'tapd.comments') {
            return Promise.resolve({ comments: [] })
          }
          if (method === 'tapd.targets') {
            return Promise.resolve({
              projects: [
                { id: 'proj-app', name: 'demo-app', kind: 'git', hostId: 'local', path: '/repo/app' }
              ],
              workspaces: [
                {
                  id: 'ws-1',
                  name: 'main',
                  kind: 'worktree',
                  projectId: 'proj-app',
                  project: 'demo-app',
                  branch: 'master',
                  hostId: 'local',
                  path: '/repo/app'
                }
              ],
              focusedWorkspaceId: 'ws-1',
              agents: [
                { value: 'antigravity', label: 'Antigravity' },
                { value: 'opencode2', label: 'OpenCode' }
              ]
            })
          }
          if (method === 'tapd.startWork') {
            startRequests.push(input ?? {})
            return Promise.resolve({
              workspaceId: 'ws-created',
              ...(input?.mode === 'new-worktree' ? { workspaceName: '#1012345 上传任务断网重连后进度条卡住' } : {}),
              branchName: String(input?.branchName ?? 'tapd/fix-bug-1012345'),
              mode: input?.mode ?? 'new-worktree',
              surface: nextSurface
            })
          }
          return Promise.resolve({})
        }
      }
    }

    const controller = createPanelController({
      rootEl: rootNode as unknown as HTMLElement,
      doc: { activeElement: null, addEventListener() {} } as unknown as Document,
      win: {
        scrollY: 0,
        scrollTo() {},
        setTimeout: () => 1,
        clearTimeout() {},
        orca: mockOrca as unknown as typeof window.orca
      }
    })

    await controller.bootstrap()
    assert.equal(controller.state.prefs.targetAgent, 'codex')

    controller.selectWorkItem(bugItem)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    // 自动校正回可用第一项并持久化
    assert.equal(controller.state.prefs.targetAgent, 'antigravity')
    assert.ok(
      persistedWrites.some((w) => w.value.targetAgent === 'antigravity'),
      '应将校正后的 targetAgent 持久化写入 storage'
    )

    const mainNode = rootNode.querySelector('[data-slot="main-root"]')
    const startWorkSlot = mainNode?.querySelector('[data-slot="start-work"]')
    assert.ok(startWorkSlot)
    assert.ok(startWorkSlot.innerHTML.includes('value="antigravity"'))
    assert.ok(startWorkSlot.innerHTML.includes('value="opencode2"'))
    assert.ok(!startWorkSlot.innerHTML.includes('value="codex"'))
    assert.ok(!startWorkSlot.innerHTML.includes('value="claude"'))
    assert.ok(!startWorkSlot.innerHTML.includes('value="gemini"'))
    assert.ok(!startWorkSlot.innerHTML.includes('value="cursor"'))
    assert.ok(startWorkSlot.innerHTML.includes('建 Worktree 并开启会话'))

    // 提交新建 Worktree：验证会话提示文案
    const submitHandlers = rootNode.listeners.get('submit') ?? []
    for (const handler of submitHandlers) {
      handler({
        target: { dataset: { form: 'start-work' } },
        preventDefault() {}
      })
    }
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(startRequests.length, 1)
    assert.equal(startRequests[0].agent, 'antigravity')
    assert.ok(
      startWorkSlot.innerHTML.includes(
        '已创建「#1012345 上传任务断网重连后进度条卡住」（分支 tapd/fix-bug-1012345）并开启 Antigravity 会话'
      )
    )

    // 切到已有工作区模式并模拟回退 terminal：验证按钮文案、workspacePath 透传与降级提示
    rootNode.dispatchActionClick('set-start-mode', { value: 'existing-workspace' })
    assert.ok(startWorkSlot.innerHTML.includes('在工作区开启会话'))

    nextSurface = 'terminal'
    for (const handler of submitHandlers) {
      handler({
        target: { dataset: { form: 'start-work' } },
        preventDefault() {}
      })
    }
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(startRequests.length, 2)
    assert.equal(startRequests[1].workspacePath, '/repo/app')
    assert.ok(startWorkSlot.innerHTML.includes('以终端方式启动 Antigravity'))
  })

  test('Worktree 初始标题去噪与 Agent 重命名提示协议保持一致', () => {
    const noisyBug: WorkItem = {
      ...bugItem,
      title: '【示例业务线 桌面】 [示例模块] 网页端浏览器使用HTTP批量上传速率明显下降并偶发中断'
    }
    const cleanDisplayTitle = buildWorktreeDisplayTitle(noisyBug)
    assert.ok(cleanDisplayTitle.startsWith('#1012345 网页端浏览器'))
    assert.ok(!cleanDisplayTitle.includes('示例业务线'))
    assert.ok(!cleanDisplayTitle.includes('示例模块'))
    assert.ok(Array.from(cleanDisplayTitle).length <= 30)

    const tagsOnlyTitle = buildWorktreeDisplayTitle({
      shortId: '1012345',
      title: '【示例业务线】 [示例模块]',
      kind: 'bug'
    })
    assert.equal(tagsOnlyTitle, '#1012345 【示例业务线】 [示例模块]')

    const newWorktreePrompt = buildAgentPrompt(noisyBug, [], undefined, { autoRenameWorktree: true })
    assert.ok(newWorktreePrompt.includes('orca worktree set --worktree current --display-name'))

    const existingWorkspacePrompt = buildAgentPrompt(noisyBug)
    assert.ok(!existingWorkspacePrompt.includes('orca worktree set --worktree current --display-name'))
  })
})
