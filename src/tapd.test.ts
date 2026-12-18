// TAPD 客户端纯逻辑与 API 聚合单元测试

import { assert, describe, test } from 'orca/testing'
import {
  buildAgentPrompt,
  buildDefaultBranchName,
  buildTapdWebUrl,
  collectUserNeedles,
  matchOwnerNeedles
} from './protocol'
import {
  computePendingCounts,
  fetchWorkItemComments,
  fetchWorkItemDetail,
  fetchWorkspaceWorkItems,
  htmlToMarkdown,
  isClosedStatus,
  MAX_DETAIL_DESCRIPTION_CHARS,
  MAX_ITEMS_PER_KIND_PER_WORKSPACE,
  parseWorkspaceIdList,
  tapdGet,
  type FetchLike
} from './tapd'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

describe('protocol 与纯工具函数', () => {
  test('按类型生成合规的 tapd/ 分支名与 TAPD 详情 URL', () => {
    assert.equal(buildDefaultBranchName('bug', '1110000001001099881'), 'tapd/fix-bug-1099881')
    assert.equal(buildDefaultBranchName('story', '1110000001001088772'), 'tapd/feat-story-1088772')
    assert.equal(buildDefaultBranchName('task', '1120000002001077663'), 'tapd/task-1077663')

    assert.equal(
      buildTapdWebUrl('bug', '10000001', '1110000001001099881'),
      'https://www.tapd.cn/tapd_fe/10000001/bug/detail/1110000001001099881'
    )
    assert.equal(
      buildTapdWebUrl('story', '10000001', '1110000001001088772'),
      'https://www.tapd.cn/tapd_fe/10000001/story/detail/1110000001001088772'
    )
    assert.equal(
      buildTapdWebUrl('task', '20000002', '1120000002001077663'),
      'https://www.tapd.cn/tapd_fe/20000002/task/detail/1120000002001077663'
    )
  })

  test('分号分隔处理人大小写不敏感匹配与多 workspace 解析', () => {
    const needles = collectUserNeedles({ id: '1', nick: 'Alice.Chen', name: '陈爱丽' })
    assert.equal(matchOwnerNeedles('alice;alice.chen;bob;', needles), true)
    assert.equal(matchOwnerNeedles('陈爱丽；测试', needles), true)
    assert.equal(matchOwnerNeedles('alice;bob;', needles), false)

    assert.deepEqual(parseWorkspaceIdList('10000001, 20000002;10000001\n999'), [
      '10000001',
      '20000002',
      '999'
    ])
  })

  test('HTML 转干净 Markdown（移除脚本、安全转换外链图片并防御越界数字实体）', () => {
    const md = htmlToMarkdown(
      '<div><b>复现步骤</b><br/><ul><li>打开页面</li><li>点击&nbsp;<a href="https://example.com">链接</a></li></ul><img src="https://x.test/a.png" alt="截图"/><script>alert(1)</script></div>'
    )
    assert.ok(md.includes('**复现步骤**'))
    assert.ok(md.includes('- 打开页面'))
    assert.ok(md.includes('[链接](https://example.com)'))
    assert.ok(md.includes('[图片: 截图]'))
    assert.equal(md.includes('<script>'), false)
    assert.equal(md.includes('!['), false)

    // 越界及 0 码点数字实体不得抛 RangeError，合法实体正常解码
    const entityMd = htmlToMarkdown('<p>合法: &#65;&#x4E2D; 越界: &#9999999;&#x110000;&#0;!</p>')
    assert.equal(entityMd, '合法: A中 越界: !')
  })

  test('关闭状态语义识别区分未闭与已闭状态', () => {
    assert.equal(isClosedStatus('bug', 'in_progress', '处理中'), false)
    assert.equal(isClosedStatus('bug', 'resolved', '待验证'), false)
    assert.equal(isClosedStatus('bug', 'closed', '已关闭'), true)
    assert.equal(isClosedStatus('story', 'status_5', '已发布'), true)
    assert.equal(isClosedStatus('story', 'developing', '实现中'), false)
    assert.equal(isClosedStatus('task', 'progressing', '进行中'), false)
    assert.equal(isClosedStatus('task', 'done', '已完成'), true)
  })
})

describe('TAPD API 三类工作项拉取、状态映射与评论', () => {
  test('聚合 Bug / Story / Task 并动态映射中文状态与迭代名', async () => {
    const requestedUrls: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const url = new URL(String(input))
      requestedUrls.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/workflows/status_map') {
        const sys = url.searchParams.get('system')
        if (sys === 'bug') {
          return jsonResponse({ status: 1, data: { in_progress: '处理中', closed: '已关闭' } })
        }
        if (sys === 'story') {
          return jsonResponse({ status: 1, data: { status_2: '实现中', status_9: '已完成' } })
        }
        return jsonResponse({ status: 1, data: { open: '未开始', progressing: '进行中', done: '已完成' } })
      }
      if (url.pathname === '/iterations') {
        return jsonResponse({
          status: 1,
          data: [{ Iteration: { id: 'it-1', name: '20261218_迭代', status: 'open' } }]
        })
      }
      if (url.pathname === '/bugs') {
        return jsonResponse({
          status: 1,
          data: [
            {
              Bug: {
                id: '1110000001001001234',
                title: '上传异常',
                description: '<p>复现详情</p>',
                priority_label: 'High',
                severity: 'serious',
                status: 'in_progress',
                current_owner: 'Alice.Chen;',
                reporter: 'qa_a',
                iteration_id: 'it-1',
                modified: '2026-12-16 12:00:00',
                label: '紧急|前端'
              }
            },
            {
              Bug: {
                id: '1110000001001001235',
                title: '历史缺陷',
                status: 'closed',
                current_owner: 'Alice.Chen',
                reporter: 'qa_a',
                iteration_id: '0',
                modified: '2026-12-10 10:00:00'
              }
            }
          ]
        })
      }
      if (url.pathname === '/stories') {
        return jsonResponse({
          status: 1,
          data: [
            {
              Story: {
                id: '1110000001001005678',
                name: '新增同步面板',
                description: '支持<b>多类型</b>展示',
                priority_label: 'Middle',
                status: 'status_2',
                owner: 'dev_x;Alice.Chen;',
                creator: 'pm_y',
                iteration_id: 'it-1',
                modified: '2026-12-16 11:00:00'
              }
            }
          ]
        })
      }
      if (url.pathname === '/tasks') {
        return jsonResponse({
          status: 1,
          data: [
            {
              Task: {
                id: '1110000001001009999',
                name: '联调上传接口',
                description: '检查断点续传',
                priority: '4',
                status: 'progressing',
                owner: 'Alice.Chen',
                creator: 'Alice.Chen',
                iteration_id: 'it-1',
                story_id: '1110000001001005678',
                modified: '2026-12-16 10:00:00'
              }
            }
          ]
        })
      }
      return jsonResponse({ status: 0, info: `unexpected ${url.pathname}` }, 404)
    }

    const result = await fetchWorkspaceWorkItems(
      { token: 'test-token', endpoint: 'https://api.tapd.cn', fetch: mockFetch },
      { id: '10000001', name: '核心项目' },
      ['Alice.Chen']
    )

    // 去重后应有 4 条（2 bug + 1 story + 1 task）
    assert.equal(result.items.length, 4)

    const bug = result.items.find((i) => i.id === '1110000001001001234')
    assert.ok(bug)
    assert.equal(bug.statusLabel, '处理中')
    assert.equal(bug.isClosed, false)
    assert.equal(bug.priorityLabel, '高')
    assert.equal(bug.severityLabel, '严重')
    assert.equal(bug.iterationName, '20261218_迭代')
    assert.deepEqual(bug.labels, ['紧急', '前端'])
    // 列表同步瘦身：即使服务端返回 description，列表项也不携带富文本正文
    assert.equal(bug.descriptionMarkdown, '')

    const story = result.items.find((i) => i.kind === 'story')
    assert.ok(story)
    assert.equal(story.statusLabel, '实现中')
    assert.equal(story.descriptionMarkdown, '')

    const task = result.items.find((i) => i.kind === 'task')
    assert.ok(task)
    assert.equal(task.statusLabel, '进行中')
    assert.equal(task.priorityLabel, '高')
    assert.equal(task.descriptionMarkdown, '')

    // 状态栏待办计数：排除已关闭的 1 条 bug，剩余 1 bug + 1 story + 1 task = 3
    const counts = computePendingCounts(result.items, ['Alice.Chen'])
    assert.deepEqual(counts, { total: 3, bug: 1, story: 1, task: 1 })

    // 验证 status_map 三类都发起了查询
    assert.ok(requestedUrls.some((u) => u.includes('/workflows/status_map') && u.includes('system=bug')))
    assert.ok(requestedUrls.some((u) => u.includes('/workflows/status_map') && u.includes('system=story')))
    assert.ok(requestedUrls.some((u) => u.includes('/workflows/status_map') && u.includes('system=task')))

    // 验证列表查询均按 modified desc 排序、按当前用户过滤且 fields 不含 description
    const listUrls = requestedUrls.filter(
      (u) => u.startsWith('/bugs?') || u.startsWith('/stories?') || u.startsWith('/tasks?')
    )
    assert.ok(listUrls.length === 6)
    for (const u of listUrls) {
      const parsed = new URL(`https://api.tapd.cn${u}`)
      assert.equal(parsed.searchParams.get('order'), 'modified desc')
      const fields = (parsed.searchParams.get('fields') ?? '').split(',')
      assert.equal(fields.includes('description'), false)
    }
    assert.ok(listUrls.some((u) => u.startsWith('/bugs?') && u.includes('current_owner=')))
    assert.ok(listUrls.some((u) => u.startsWith('/bugs?') && u.includes('reporter=')))
    assert.ok(listUrls.some((u) => u.startsWith('/stories?') && u.includes('owner=')))
    assert.ok(listUrls.some((u) => u.startsWith('/stories?') && u.includes('creator=')))
    assert.ok(listUrls.some((u) => u.startsWith('/tasks?') && u.includes('owner=')))
    assert.ok(listUrls.some((u) => u.startsWith('/tasks?') && u.includes('creator=')))

    // Prompt 含关键元信息
    const prompt = buildAgentPrompt({ ...bug, descriptionMarkdown: '复现详情' }, [], '补充单测')
    assert.ok(prompt.includes('#1001234'))
    assert.ok(prompt.includes('复现详情'))
    assert.ok(prompt.includes('https://www.tapd.cn/tapd_fe/10000001/bug/detail/1110000001001001234'))
    assert.ok(prompt.includes('补充单测'))
  })

  test('单类工作项超过上限时按每类每项目上限截断并优先保留未关闭项', async () => {
    const mockFetch: FetchLike = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/workflows/status_map') {
        return jsonResponse({ status: 1, data: { in_progress: '处理中', closed: '已关闭' } })
      }
      if (url.pathname === '/iterations') {
        return jsonResponse({ status: 1, data: [] })
      }
      if (url.pathname === '/bugs') {
        if (url.searchParams.has('current_owner')) {
          const rows = Array.from({ length: 180 }, (_, idx) => ({
            Bug: {
              id: `1000${idx}`,
              title: `未关闭缺陷 ${idx}`,
              status: 'in_progress',
              current_owner: 'Alice.Chen',
              reporter: 'qa',
              modified: `2026-12-01 10:${String(idx % 60).padStart(2, '0')}:00`
            }
          }))
          return jsonResponse({ status: 1, data: rows })
        }
        const closedRows = Array.from({ length: 100 }, (_, idx) => ({
          Bug: {
            id: `2000${idx}`,
            title: `已关闭历史缺陷 ${idx}`,
            status: 'closed',
            current_owner: 'other',
            reporter: 'Alice.Chen',
            modified: `2026-12-16 10:${String(idx % 60).padStart(2, '0')}:00`
          }
        }))
        return jsonResponse({ status: 1, data: closedRows })
      }
      return jsonResponse({ status: 1, data: [] })
    }

    const result = await fetchWorkspaceWorkItems(
      { token: 't', fetch: mockFetch },
      { id: '10000001', name: '核心项目' },
      ['Alice.Chen']
    )

    assert.equal(result.items.length, MAX_ITEMS_PER_KIND_PER_WORKSPACE)
    const openCount = result.items.filter((i) => !i.isClosed).length
    assert.equal(openCount, 180)
  })

  test('fetchWorkItemDetail 按需拉取单条详情并转换/截断描述正文', async () => {
    const requested: string[] = []
    const hugeText = '长文本'.repeat(10_000)
    const mockFetch: FetchLike = async (input) => {
      const url = new URL(String(input))
      requested.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/bugs') {
        return jsonResponse({
          status: 1,
          data: [{ Bug: { id: '1001', description: '<p>复现步骤：<b>断网重试</b></p>' } }]
        })
      }
      if (url.pathname === '/stories') {
        return jsonResponse({
          status: 1,
          data: [{ Story: { id: '2002', description: `<div>${hugeText}</div>` } }]
        })
      }
      if (url.pathname === '/tasks') {
        return jsonResponse({
          status: 1,
          data: [{ Task: { id: '3003', description: '' } }]
        })
      }
      return jsonResponse({ status: 0, info: 'unexpected' }, 404)
    }

    const bugDetail = await fetchWorkItemDetail({ token: 't', fetch: mockFetch }, '10000001', 'bug', '1001')
    assert.equal(bugDetail.key, 'bug:10000001:1001')
    assert.equal(bugDetail.descriptionMarkdown, '复现步骤：**断网重试**')

    const storyDetail = await fetchWorkItemDetail({ token: 't', fetch: mockFetch }, '10000001', 'story', '2002')
    assert.ok(storyDetail.descriptionMarkdown.length <= MAX_DETAIL_DESCRIPTION_CHARS + 50)
    assert.ok(storyDetail.descriptionMarkdown.includes('内容较长'))

    const taskDetail = await fetchWorkItemDetail({ token: 't', fetch: mockFetch }, '10000001', 'task', '3003')
    assert.equal(taskDetail.descriptionMarkdown, '')

    assert.equal(requested.length, 3)
    for (const u of requested) {
      const parsed = new URL(`https://api.tapd.cn${u}`)
      assert.equal(parsed.searchParams.get('fields'), 'id,description')
      assert.equal(parsed.searchParams.get('limit'), '1')
    }
  })

  test('按实体类型正确查询评论并转换 HTML 内容', async () => {
    const seenTypes: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const url = new URL(String(input))
      seenTypes.push(url.searchParams.get('entry_type') ?? '')
      return jsonResponse({
        status: 1,
        data: [
          {
            Comment: {
              id: 'c1',
              author: 'qa_alice',
              title: '流转备注',
              description: '<div>请优先修复<b>回归问题</b></div>',
              created: '2026-12-16 15:00:00'
            }
          }
        ]
      })
    }

    const bugComments = await fetchWorkItemComments(
      { token: 't', fetch: mockFetch },
      '10000001',
      'bug',
      '1001'
    )
    await fetchWorkItemComments({ token: 't', fetch: mockFetch }, '10000001', 'story', '2002')
    await fetchWorkItemComments({ token: 't', fetch: mockFetch }, '10000001', 'task', '3003')

    assert.deepEqual(seenTypes, ['bug|bug_remark', 'stories', 'tasks'])
    assert.equal(bugComments.length, 1)
    assert.equal(bugComments[0].contentMarkdown, '请优先修复**回归问题**')
  })

  test('tapdGet 正确拦截空 Token、非 JSON 响应、HTTP 错误与 status !== 1 业务错误', async () => {
    await assert.rejects(
      () => tapdGet({ token: '   ', fetch: async () => jsonResponse({ status: 1 }) }, '/users/info'),
      /缺少 TAPD Token/
    )

    await assert.rejects(
      () =>
        tapdGet(
          {
            token: 't',
            fetch: async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })
          },
          '/users/info'
        ),
      /非 JSON 响应 \(HTTP 502\)/
    )

    await assert.rejects(
      () =>
        tapdGet(
          {
            token: 't',
            fetch: async () => jsonResponse({ status: 0, info: 'forbidden workspace' }, 403)
          },
          '/bugs'
        ),
      /TAPD HTTP 403: forbidden workspace/
    )

    await assert.rejects(
      () =>
        tapdGet(
          {
            token: 't',
            fetch: async () => jsonResponse({ status: 0, message: 'rate limit exceeded' }, 200)
          },
          '/stories'
        ),
      /TAPD API 错误: rate limit exceeded/
    )
  })

  test('fetchWorkspaceWorkItems 在无 currentUser 时回退拉取项目近期修改条目（不带处理人过滤）', async () => {
    const requestedUrls: string[] = []
    const mockFetch: FetchLike = async (input) => {
      const url = new URL(String(input))
      requestedUrls.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/workflows/status_map') {
        return jsonResponse({ status: 1, data: { in_progress: '处理中', open: '未开始' } })
      }
      if (url.pathname === '/iterations') {
        return jsonResponse({ status: 1, data: [] })
      }
      if (url.pathname === '/bugs') {
        return jsonResponse({
          status: 1,
          data: [{ Bug: { id: '501', title: '近期缺陷', status: 'in_progress', current_owner: 'dev_a' } }]
        })
      }
      if (url.pathname === '/stories') {
        return jsonResponse({
          status: 1,
          data: [{ Story: { id: '502', name: '近期需求', status: 'in_progress', owner: 'dev_b' } }]
        })
      }
      if (url.pathname === '/tasks') {
        return jsonResponse({
          status: 1,
          data: [{ Task: { id: '503', name: '近期任务', status: 'open', owner: 'dev_c' } }]
        })
      }
      return jsonResponse({ status: 1, data: [] })
    }

    const result = await fetchWorkspaceWorkItems(
      { token: 't', fetch: mockFetch },
      { id: '10000001', name: '核心项目' },
      []
    )
    assert.equal(result.items.length, 3)

    const listUrls = requestedUrls.filter(
      (u) => u.startsWith('/bugs?') || u.startsWith('/stories?') || u.startsWith('/tasks?')
    )
    assert.equal(listUrls.length, 3)
    for (const u of listUrls) {
      const parsed = new URL(`https://api.tapd.cn${u}`)
      assert.equal(parsed.searchParams.has('current_owner'), false)
      assert.equal(parsed.searchParams.has('owner'), false)
      assert.equal(parsed.searchParams.has('reporter'), false)
      assert.equal(parsed.searchParams.has('creator'), false)
      assert.equal(parsed.searchParams.get('limit'), '100')
    }
  })
})
