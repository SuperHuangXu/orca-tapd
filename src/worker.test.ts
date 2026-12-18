// Worker 单元测试：凭证优先级、多项目聚合、缓存与状态栏、错误态、一键 Worktree 与已有工作区启动 Agent

import { afterEach, assert, describe, hostError, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildAgentPrompt,
  buildWorktreeDisplayTitle,
  normalizeBranchName,
  stripBranchPrefixForWorktreeSlug
} from './protocol'
import type { FetchLike } from './tapd'
import * as main from './worker'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function createStandardTapdFetch(authLog: string[]): FetchLike {
  return async (input, init) => {
    const headers = new Headers(init?.headers)
    authLog.push(headers.get('authorization') ?? '')
    const url = new URL(String(input))
    const ws = url.searchParams.get('workspace_id') ?? ''

    if (url.pathname === '/users/info') {
      return jsonResponse({
        status: 1,
        data: { id: '1001', nick: 'Alice.Chen', name: '陈爱丽' }
      })
    }
    if (url.pathname === '/open_user_app/workspace_list') {
      return jsonResponse({
        status: 1,
        data: [
          { Workspace: { id: '10000001', name: '核心项目' } },
          { Workspace: { id: '20000002', name: '客户端项目' } }
        ]
      })
    }
    if (url.pathname === '/workflows/status_map') {
      const sys = url.searchParams.get('system')
      if (sys === 'bug') return jsonResponse({ status: 1, data: { in_progress: '处理中', closed: '已关闭' } })
      if (sys === 'story') return jsonResponse({ status: 1, data: { developing: '实现中' } })
      return jsonResponse({ status: 1, data: { open: '未开始', progressing: '进行中', done: '已完成' } })
    }
    if (url.pathname === '/iterations') {
      return jsonResponse({
        status: 1,
        data: [{ Iteration: { id: `it-${ws}`, name: `迭代_${ws}`, status: 'open' } }]
      })
    }
    if (url.pathname === '/bugs') {
      if (ws === '10000001') {
        return jsonResponse({
          status: 1,
          data: [
            {
              Bug: {
                id: '1110000001001012345',
                title: '上传断网恢复异常',
                description: '<p>排查 universal 链路</p>',
                priority_label: 'High',
                severity: 'serious',
                status: 'in_progress',
                current_owner: 'Alice.Chen;',
                reporter: 'qa_1',
                iteration_id: `it-${ws}`,
                modified: '2026-12-16 18:00:00'
              }
            }
          ]
        })
      }
      return jsonResponse({ status: 1, data: [] })
    }
    if (url.pathname === '/stories') {
      if (ws === '20000002') {
        return jsonResponse({
          status: 1,
          data: [
            {
              Story: {
                id: '1120000002001054321',
                name: '桌面小组件支持主题跟随',
                description: '<p>对齐系统浅深色</p>',
                priority_label: 'Middle',
                status: 'developing',
                owner: 'Alice.Chen',
                creator: 'pm_1',
                iteration_id: `it-${ws}`,
                modified: '2026-12-16 17:00:00'
              }
            }
          ]
        })
      }
      return jsonResponse({ status: 1, data: [] })
    }
    if (url.pathname === '/tasks') {
      if (ws === '20000002') {
        return jsonResponse({
          status: 1,
          data: [
            {
              Task: {
                id: '1120000002001066666',
                name: '补充主题切换测试',
                status: 'open',
                owner: 'Alice.Chen',
                creator: 'Alice.Chen',
                iteration_id: `it-${ws}`,
                modified: '2026-12-16 16:00:00'
              }
            }
          ]
        })
      }
      return jsonResponse({ status: 1, data: [] })
    }
    if (url.pathname === '/comments') {
      return jsonResponse({
        status: 1,
        data: [
          {
            Comment: {
              id: 'cm-1',
              author: 'qa_1',
              title: '补充日志',
              description: '<p>弱网必现</p>',
              created: '2026-12-16 18:10:00'
            }
          }
        ]
      })
    }
    return jsonResponse({ status: 0, info: `unknown ${url.pathname}` }, 404)
  }
}

afterEach(() => {
  main.setTapdFetchForTests(undefined)
  main.setEnvProviderForTests(undefined)
  main.setClipboardWriterForTests(undefined)
  main.setExecutableCheckerForTests(undefined)
  main.setOrcaCliExecutorForTests(undefined)
  main.setOrcaCliPathResolverForTests(undefined)
  main.deactivate()
})

describe('Worker 凭证优先级、空态与错误态', () => {
  test('无 secrets 且无环境变量时返回未配置态并更新状态栏', async () => {
    main.setEnvProviderForTests(() => ({}))
    const host = mockHost({ settings: { pollIntervalSec: 0 } })
    const worker = await mountWorker(main, { host })

    const snap = await worker.request('tapd.bootstrap')
    assert.equal(snap.configured, false)
    assert.equal(snap.tokenSource, 'none')
    assert.deepEqual(snap.items, [])

    const barCalls = host.callsOf('statusBar.update')
    assert.ok(barCalls.length >= 1)
    const lastBar = barCalls[barCalls.length - 1] as { id: string; text: string }
    assert.equal(lastBar.id, main.STATUS_BAR_ITEM_ID)
    assert.equal(lastBar.text, 'TAPD 未配置')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('secrets:own 优先于环境变量，删除后回退环境变量并按 TAPD_ACCESS_TOKEN > TAPD_TOKEN > TAPD_API_TOKEN 优先级解析', async () => {
    const authHeaders: string[] = []
    main.setTapdFetchForTests(createStandardTapdFetch(authHeaders))
    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: 'env-access-token',
      TAPD_TOKEN: 'env-tapd-token',
      TAPD_API_TOKEN: 'env-api-token',
      TAPD_WORKSPACE_IDS: '10000001,20000002'
    }))

    const host = mockHost({
      secrets: { [main.SECRET_TOKEN_KEY]: 'secret-primary-token' },
      settings: { pollIntervalSec: 0 }
    })
    const worker = await mountWorker(main, { host })

    const snap1 = await worker.request('tapd.refresh', { force: true })
    assert.equal(snap1.configured, true)
    assert.equal(snap1.tokenSource, 'secret')
    assert.ok(authHeaders.every((h) => h === 'Bearer secret-primary-token'))
    assert.equal(snap1.items.length, 3)
    assert.deepEqual(snap1.pendingCounts, { total: 3, bug: 1, story: 1, task: 1 })

    // 验证状态栏 tooltip 细分 Bug / 需求 / 任务
    const barCalls = host.callsOf('statusBar.update')
    const latestBar = barCalls[barCalls.length - 1] as { text: string; tooltip: string; tone: string }
    assert.equal(latestBar.text, 'TAPD 3')
    assert.equal(latestBar.tone, 'warning')
    assert.ok(latestBar.tooltip.includes('缺陷 1'))
    assert.ok(latestBar.tooltip.includes('需求 1'))
    assert.ok(latestBar.tooltip.includes('任务 1'))

    // 清除 secret 后应回退 env（优先 TAPD_ACCESS_TOKEN）并触发新凭证同步
    authHeaders.length = 0
    const clearedSnap = await worker.request('tapd.clearToken')
    assert.equal(clearedSnap.tokenSource, 'env')
    assert.ok(authHeaders.length > 0)
    assert.ok(authHeaders.every((h: string) => h === 'Bearer env-access-token'))

    // 仅设置 TAPD_API_TOKEN 或前置变量为空串时均可正确回退读取
    authHeaders.length = 0
    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: '   ',
      TAPD_TOKEN: '',
      TAPD_API_TOKEN: 'env-api-only-token',
      TAPD_WORKSPACE_IDS: '   ',
      TAPD_WORKSPACE_ID: '10000001'
    }))
    const snapApi = await worker.request('tapd.refresh', { force: true })
    assert.equal(snapApi.tokenSource, 'env')
    assert.ok(authHeaders.length > 0)
    assert.ok(authHeaders.every((h: string) => h === 'Bearer env-api-only-token'))
    assert.deepEqual(
      snapApi.workspaces.map((w) => w.id),
      ['10000001']
    )

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('tapd.saveToken 校验失败不落盘；批量更新设置不与 onDidChange 竞态且中止旧 Token 在途同步', async () => {
    const requestedEndpoints: string[] = []
    const requestedTokens: string[] = []
    let releaseSlowOldSync!: () => void
    let oldSyncAborted = false
    const slowOldSync = new Promise<void>((resolve) => {
      releaseSlowOldSync = resolve
    })

    main.setEnvProviderForTests(() => ({}))
    main.setTapdFetchForTests(async (input, init) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      const auth = headers.get('authorization') ?? ''

      // 模拟旧 Token 在途请求阻塞并监听 abort
      if (auth === 'Bearer old-token' && url.pathname === '/bugs') {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            oldSyncAborted = true
            reject(new Error('aborted'))
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true })
          void slowOldSync.then(() => {
            init?.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }

      if (auth === 'Bearer bad-token') {
        return jsonResponse({ status: 0, info: 'invalid token' }, 401)
      }

      if (auth === 'Bearer new-token') {
        requestedEndpoints.push(url.origin)
        requestedTokens.push(auth)
      }

      if (url.pathname === '/users/info') {
        return jsonResponse({ status: 1, data: { id: '1002', nick: 'Bob.Li', name: '李博' } })
      }
      if (url.pathname === '/open_user_app/workspace_list') {
        return jsonResponse({ status: 1, data: [{ Workspace: { id: '30000003', name: '新项目' } }] })
      }
      if (url.pathname === '/workflows/status_map') {
        return jsonResponse({ status: 1, data: { in_progress: '处理中', open: '未开始' } })
      }
      if (url.pathname === '/iterations') {
        return jsonResponse({ status: 1, data: [] })
      }
      if (url.pathname === '/bugs') {
        return jsonResponse({
          status: 1,
          data: [
            {
              Bug: {
                id: '1130000003001000001',
                title: '新配置同步缺陷',
                status: 'in_progress',
                current_owner: 'CustomOwner',
                reporter: 'qa',
                modified: '2026-12-17 10:00:00'
              }
            }
          ]
        })
      }
      return jsonResponse({ status: 1, data: [] })
    })

    const host = mockHost({
      secrets: { [main.SECRET_TOKEN_KEY]: 'old-token' },
      settings: { pollIntervalSec: 0, workspaceIds: '10000001', apiEndpoint: 'https://api.tapd.cn' }
    })
    const worker = await mountWorker(main, { host })

    // 1) 校验失败：返回 ok=false，不覆盖已有 secret
    const badRes = await worker.request('tapd.saveToken', {
      token: 'bad-token',
      workspaceIds: '30000003',
      apiEndpoint: 'https://tapd.internal.example'
    })
    assert.equal(badRes.ok, false)
    assert.ok(badRes.error?.includes('Token 校验失败'))
    assert.equal(host.data().secrets[main.SECRET_TOKEN_KEY], 'old-token')

    // 2) 启动一个缓慢的旧 Token 刷新，再并发调用 saveToken 同时修改 workspaceIds + apiEndpoint + currentUser
    const slowRefreshPromise = worker.request('tapd.refresh', { force: true })
    await new Promise((r) => setTimeout(r, 15))

    const saveRes = await worker.request('tapd.saveToken', {
      token: 'new-token',
      workspaceIds: '30000003',
      apiEndpoint: 'https://tapd.internal.example',
      currentUser: 'CustomOwner'
    })
    releaseSlowOldSync()
    await slowRefreshPromise

    assert.equal(oldSyncAborted, true, '保存新 Token 应中止旧在途同步')
    assert.equal(saveRes.ok, true)
    assert.equal(saveRes.snapshot.apiEndpoint, 'https://tapd.internal.example')
    assert.equal(saveRes.snapshot.workspaceIdsSetting, '30000003')
    assert.equal(saveRes.snapshot.currentUserOverride, 'CustomOwner')
    assert.equal(saveRes.snapshot.items.length, 1)
    assert.equal(saveRes.snapshot.items[0].title, '新配置同步缺陷')
    assert.ok(requestedEndpoints.length > 0)
    assert.ok(
      requestedEndpoints.every((origin) => origin === 'https://tapd.internal.example'),
      '批量更新设置期间不应使用旧 apiEndpoint 发起同步'
    )
    assert.ok(requestedTokens.every((t) => t === 'Bearer new-token'))

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('tapd.clearToken 中止在途同步并清理本地缓存与详情内存缓存', async () => {
    let detailFetchCount = 0
    let inFlightAborted = false
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let slowOnBugs = false

    main.setEnvProviderForTests(() => ({}))
    main.setTapdFetchForTests(async (input, init) => {
      const url = new URL(String(input))
      if (slowOnBugs && url.pathname === '/bugs' && !url.searchParams.has('id')) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            inFlightAborted = true
            reject(new Error('aborted'))
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true })
          void slowGate.then(() => {
            init?.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }
      if (url.pathname === '/bugs' && url.searchParams.get('id') === '101') {
        detailFetchCount += 1
        return jsonResponse({ status: 1, data: [{ Bug: { id: '101', description: `<p>正文 ${detailFetchCount}</p>` } }] })
      }
      if (url.pathname === '/users/info') {
        return jsonResponse({ status: 1, data: { id: '1001', nick: 'Alice.Chen', name: '陈爱丽' } })
      }
      if (url.pathname === '/open_user_app/workspace_list') {
        return jsonResponse({ status: 1, data: [{ Workspace: { id: '10000001', name: '核心项目' } }] })
      }
      if (url.pathname === '/workflows/status_map') {
        return jsonResponse({ status: 1, data: { in_progress: '处理中' } })
      }
      if (url.pathname === '/iterations') {
        return jsonResponse({ status: 1, data: [] })
      }
      if (url.pathname === '/bugs') {
        return jsonResponse({
          status: 1,
          data: [{ Bug: { id: '101', title: '缓存测试缺陷', status: 'in_progress', current_owner: 'Alice.Chen' } }]
        })
      }
      return jsonResponse({ status: 1, data: [] })
    })

    const host = mockHost({
      secrets: { [main.SECRET_TOKEN_KEY]: 'tok-a' },
      settings: { pollIntervalSec: 0, workspaceIds: '10000001' }
    })
    const worker = await mountWorker(main, { host })

    await worker.request('tapd.refresh', { force: true })
    assert.ok(host.data().storage[main.CACHE_STORAGE_KEY], '刷新后应写入本地缓存')

    // 预热详情缓存
    await worker.request('tapd.detail', { workspaceId: '10000001', kind: 'bug', id: '101' })
    assert.equal(detailFetchCount, 1)

    // 触发一个在途同步，然后立刻 clearToken
    slowOnBugs = true
    const inFlight = worker.request('tapd.refresh', { force: true })
    await new Promise((r) => setTimeout(r, 15))

    const cleared = await worker.request('tapd.clearToken')
    releaseSlow()
    await inFlight

    assert.equal(inFlightAborted, true, 'clearToken 应中止在途同步')
    assert.equal(cleared.configured, false)
    assert.deepEqual(cleared.items, [])
    assert.equal(host.data().storage[main.CACHE_STORAGE_KEY], undefined, 'clearToken 应删除本地缓存')

    // 重新配置新 Token 后，同一单据详情不得命中旧账号的内存缓存
    slowOnBugs = false
    await worker.request('tapd.saveToken', { token: 'tok-b', workspaceIds: '10000001' })
    const d2 = await worker.request('tapd.detail', { workspaceId: '10000001', kind: 'bug', id: '101' })
    assert.equal(detailFetchCount, 2)
    assert.equal(d2.descriptionMarkdown, '正文 2')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('接口报错时返回错误信息且不崩溃，同时保留缓存回退', async () => {
    main.setEnvProviderForTests(() => ({ TAPD_TOKEN: 'bad-token', TAPD_WORKSPACE_ID: '10000001' }))
    main.setTapdFetchForTests(async () =>
      jsonResponse({ status: 0, info: 'invalid access token' }, 401)
    )

    const host = mockHost({ settings: { pollIntervalSec: 0 } })
    const worker = await mountWorker(main, { host })

    const snap = await worker.request('tapd.refresh', { force: true })
    assert.equal(snap.configured, true)
    assert.ok(snap.error?.includes('401'))

    const cmdResult = await worker.command('tapd.refresh')
    assert.equal(typeof cmdResult, 'string')
    assert.ok(String(cmdResult).includes('刷新失败'))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('deactivate() 中止在途主拉取触发 catch 分支时不把状态栏置为异常也不推送错误事件', async () => {
    let bugsAborted = false
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })

    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: 'tok',
      TAPD_WORKSPACE_IDS: '10000001'
    }))
    main.setTapdFetchForTests(async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/users/info') {
        return jsonResponse({ status: 1, data: { id: '1001', nick: 'Alice.Chen', name: '陈爱丽' } })
      }
      if (url.pathname === '/open_user_app/workspace_list') {
        return jsonResponse({ status: 1, data: [{ Workspace: { id: '10000001', name: '核心项目' } }] })
      }
      if (url.pathname === '/workflows/status_map') {
        return jsonResponse({ status: 1, data: { in_progress: '处理中', open: '未开始' } })
      }
      if (url.pathname === '/iterations') {
        return jsonResponse({ status: 1, data: [] })
      }
      if (url.pathname === '/bugs') {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            bugsAborted = true
            reject(new Error('aborted on deactivate'))
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true })
          void slowGate.then(() => {
            init?.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }
      return jsonResponse({ status: 1, data: [] })
    })

    const host = mockHost({ settings: { pollIntervalSec: 0 } })
    const worker = await mountWorker(main, { host })

    const postsBefore = worker.posts.length
    const refreshPromise = worker.request('tapd.refresh', { force: true })
    await new Promise((r) => setTimeout(r, 15))

    await worker.deactivate()
    releaseSlow()
    await refreshPromise

    assert.equal(bugsAborted, true, 'deactivate 应中止在途 /bugs 拉取并触发中止路径')
    const barCalls = host.callsOf('statusBar.update') as Array<{ text?: string; tone?: string }>
    assert.equal(
      barCalls.some((c) => c.text === 'TAPD 异常' || c.tone === 'danger'),
      false,
      '停用后不得将状态栏更新为异常'
    )
    assert.equal(
      worker.logs.some((line) => line.includes('同步 TAPD 工作项失败')),
      false,
      '停用中止不应记录同步失败错误日志'
    )
    assert.equal(worker.posts.length, postsBefore, '停用后不得推送 tapd.updated 错误事件')
  })

  test('syncFromTapd 对前置已中止与中段中止的 AbortSignal 均不报错广播，且释放 inFlightRefresh', async () => {
    let fetchCalls = 0
    let blockBugs = false
    let bugsAborted = false
    let releaseBugs!: () => void
    const bugsGate = new Promise<void>((resolve) => {
      releaseBugs = resolve
    })

    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: 'tok',
      TAPD_WORKSPACE_IDS: '10000001'
    }))
    main.setTapdFetchForTests(async (input, init) => {
      fetchCalls += 1
      const url = new URL(String(input))
      if (url.pathname === '/users/info') {
        return jsonResponse({ status: 1, data: { id: '1001', nick: 'Alice.Chen', name: '陈爱丽' } })
      }
      if (url.pathname === '/open_user_app/workspace_list') {
        return jsonResponse({ status: 1, data: [{ Workspace: { id: '10000001', name: '核心项目' } }] })
      }
      if (url.pathname === '/workflows/status_map') {
        return jsonResponse({ status: 1, data: { in_progress: '处理中', open: '未开始' } })
      }
      if (url.pathname === '/iterations') {
        return jsonResponse({ status: 1, data: [] })
      }
      if (url.pathname === '/bugs') {
        if (blockBugs) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              bugsAborted = true
              reject(new Error('aborted mid-flight'))
            }
            if (init?.signal?.aborted) {
              onAbort()
              return
            }
            init?.signal?.addEventListener('abort', onAbort, { once: true })
            void bugsGate.then(() => {
              init?.signal?.removeEventListener('abort', onAbort)
              resolve()
            })
          })
        }
        return jsonResponse({
          status: 1,
          data: [
            {
              Bug: {
                id: '1110000001001099001',
                title: '恢复后同步成功缺陷',
                status: 'in_progress',
                current_owner: 'Alice.Chen',
                reporter: 'qa_1',
                modified: '2026-12-17 12:00:00'
              }
            }
          ]
        })
      }
      return jsonResponse({ status: 1, data: [] })
    })

    const handlers = new Map<
      string,
      (
        input: unknown,
        ctx: { panel: { id: string; surface: 'panel'; contributionId: string }; signal: AbortSignal }
      ) => Promise<unknown>
    >()
    const statusBarUpdates: Array<{ text?: string; tone?: string }> = []
    const postedEvents: Array<{ event: string; payload: unknown }> = []
    const logs: string[] = []
    const fakeOrca = {
      api: { major: 1, minor: 10 },
      grantedCapabilities: [],
      log(msg: string) {
        logs.push(msg)
      },
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      hooks: { on: () => ({ dispose() {} }) },
      host: {
        has: (method: string) => method === 'statusBar.update',
        call: async (method: string, params: unknown) => {
          if (method === 'statusBar.update') {
            statusBarUpdates.push(params as { text?: string; tone?: string })
          }
          return null
        }
      },
      storage: {
        get: async () => null,
        set: async () => {},
        delete: async () => {},
        keys: async () => [],
        onDidChange: () => ({ dispose() {} })
      },
      settings: {
        get: async () => ({ pollIntervalSec: 0 }),
        set: async () => {},
        onDidChange: () => ({ dispose() {} })
      },
      secrets: {
        get: async () => null,
        set: async () => {},
        delete: async () => {}
      },
      panels: {
        handle(
          name: string,
          fn: (
            input: unknown,
            ctx: { panel: { id: string; surface: 'panel'; contributionId: string }; signal: AbortSignal }
          ) => Promise<unknown>
        ) {
          handlers.set(name, fn)
          return { dispose() {} }
        },
        post(event: string, payload: unknown) {
          postedEvents.push({ event, payload })
        }
      }
    }

    main.default(fakeOrca as unknown as Parameters<typeof main.default>[0])
    const refreshHandler = handlers.get('tapd.refresh')
    assert.ok(refreshHandler)

    // 1) 前置已中止的 AbortSignal：零 HTTP 请求
    const preAborted = new AbortController()
    preAborted.abort()
    const snap1 = (await refreshHandler(
      { force: true },
      { panel: { id: 'p1', surface: 'panel', contributionId: 'tapd-workitems' }, signal: preAborted.signal }
    )) as { configured: boolean; error: string | null }
    assert.equal(fetchCalls, 0, '已中止的 AbortSignal 不得发起 TAPD HTTP 请求')
    assert.equal(snap1.configured, true)
    assert.equal(snap1.error, null)

    // 2) 中段在 /bugs 挂起时中止外部 AbortSignal：不得置状态栏为异常、不得广播错误事件
    blockBugs = true
    const midController = new AbortController()
    const midPromise = refreshHandler(
      { force: true },
      { panel: { id: 'p1', surface: 'panel', contributionId: 'tapd-workitems' }, signal: midController.signal }
    )
    await new Promise((r) => setTimeout(r, 15))
    midController.abort()
    releaseBugs()
    const snap2 = (await midPromise) as { error: string | null }

    assert.equal(bugsAborted, true, '外部 signal 中止应传播到 /bugs 请求')
    assert.equal(snap2.error, null)
    assert.equal(
      statusBarUpdates.some((u) => u.text === 'TAPD 异常' || u.tone === 'danger'),
      false,
      '中段取消不得将状态栏置为 TAPD 异常'
    )
    assert.equal(postedEvents.length, 0, '中段取消不得广播 tapd.updated 错误事件')
    assert.equal(
      logs.some((line) => line.includes('同步 TAPD 工作项失败')),
      false,
      '中段取消不应记录同步失败错误日志'
    )

    // 3) 随后重新发起正常刷新仍能成功完成（验证 inFlightRefresh 与 activeController 已释放）
    blockBugs = false
    const snap3 = (await refreshHandler(
      { force: true },
      {
        panel: { id: 'p1', surface: 'panel', contributionId: 'tapd-workitems' },
        signal: new AbortController().signal
      }
    )) as { error: string | null; items: Array<{ title: string }> }
    assert.equal(snap3.error, null)
    assert.equal(snap3.items.length, 1)
    assert.equal(snap3.items[0].title, '恢复后同步成功缺陷')
    assert.equal(postedEvents.length, 1)

    main.deactivate()
  })

  test('reschedulePolling() 并发重入不泄漏孤儿定时器，且启动缓存加载不覆盖更新后的快照', async () => {
    let releaseInitialStorage!: () => void
    const initialStorageGate = new Promise<void>((resolve) => {
      releaseInitialStorage = resolve
    })
    let storageReadCount = 0
    let settingsListener: ((change: { key: string }) => void) | null = null
    let holdPollSettings = false
    const pendingSettingsResolvers: Array<() => void> = []

    const activeTimers = new Set<ReturnType<typeof setInterval>>()
    const origSetInterval = globalThis.setInterval
    const origClearInterval = globalThis.clearInterval

    const statusBarUpdates: Array<{ text?: string }> = []
    const handlers = new Map<
      string,
      (
        input: unknown,
        ctx: { panel: { id: string; surface: 'panel'; contributionId: string }; signal: AbortSignal }
      ) => Promise<unknown>
    >()

    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: 'tok',
      TAPD_WORKSPACE_IDS: '10000001'
    }))
    main.setTapdFetchForTests(createStandardTapdFetch([]))

    const fakeOrca = {
      api: { major: 1, minor: 10 },
      grantedCapabilities: [],
      log() {},
      commands: { register: () => ({ dispose() {} }) },
      events: { on: () => ({ dispose() {} }) },
      hooks: { on: () => ({ dispose() {} }) },
      host: {
        has: (method: string) => method === 'statusBar.update',
        call: async (method: string, params: unknown) => {
          if (method === 'statusBar.update') {
            statusBarUpdates.push(params as { text?: string })
          }
          return null
        }
      },
      storage: {
        get: async () => {
          storageReadCount += 1
          if (storageReadCount === 1) {
            await initialStorageGate
            return {
              version: 1,
              syncedAt: 1000,
              apiEndpoint: 'https://api.tapd.cn',
              currentUser: null,
              workspaces: [{ id: '10000001', name: '旧缓存项目' }],
              statusMaps: {},
              iterations: {},
              items: []
            }
          }
          return null
        },
        set: async () => {},
        delete: async () => {},
        keys: async () => [],
        onDidChange: () => ({ dispose() {} })
      },
      settings: {
        get: async () => {
          if (holdPollSettings) {
            await new Promise<void>((resolve) => {
              pendingSettingsResolvers.push(resolve)
            })
          }
          return { pollIntervalSec: 60 }
        },
        set: async () => {},
        onDidChange: (listener: (change: { key: string }) => void) => {
          settingsListener = listener
          return { dispose() {} }
        }
      },
      secrets: {
        get: async () => null,
        set: async () => {},
        delete: async () => {}
      },
      panels: {
        handle(
          name: string,
          fn: (
            input: unknown,
            ctx: { panel: { id: string; surface: 'panel'; contributionId: string }; signal: AbortSignal }
          ) => Promise<unknown>
        ) {
          handlers.set(name, fn)
          return { dispose() {} }
        },
        post() {}
      }
    }

    ;(globalThis as unknown as { setInterval: typeof setInterval }).setInterval = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const id = origSetInterval(fn, ms, ...args)
      activeTimers.add(id)
      return id
    }) as typeof setInterval
    ;(globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = ((
      id?: ReturnType<typeof setInterval>
    ) => {
      if (id !== undefined) activeTimers.delete(id)
      return origClearInterval(id)
    }) as typeof clearInterval

    try {
      main.default(fakeOrca as unknown as Parameters<typeof main.default>[0])
      const refreshHandler = handlers.get('tapd.refresh')
      const bootstrapHandler = handlers.get('tapd.bootstrap')
      assert.ok(refreshHandler && bootstrapHandler)

      // 在启动 IIFE 的首次 storage.get 尚未完成前，先主动完成一次真实刷新
      const fresh = (await refreshHandler(
        { force: true },
        {
          panel: { id: 'p1', surface: 'panel', contributionId: 'tapd-workitems' },
          signal: new AbortController().signal
        }
      )) as { items: unknown[]; syncedAt: number | null }
      assert.equal(fresh.items.length, 1)
      const statusCountAfterRefresh = statusBarUpdates.length

      // 放行启动 IIFE 的旧缓存加载：不得用空旧缓存覆盖刚刷新好的状态栏与内存快照
      releaseInitialStorage()
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(statusBarUpdates.length, statusCountAfterRefresh, '启动 IIFE 不得覆盖已完成刷新的状态栏')

      const bootSnap = (await bootstrapHandler(undefined, {
        panel: { id: 'p1', surface: 'panel', contributionId: 'tapd-workitems' },
        signal: new AbortController().signal
      })) as { items: unknown[]; syncedAt: number | null }
      assert.equal(bootSnap.items.length, 1, '内存最新快照不得被启动旧缓存回滚')

      // 连续触发 3 次并发 pollIntervalSec 变更，再依次释放 await
      assert.ok(settingsListener)
      holdPollSettings = true
      ;(settingsListener as (change: { key: string }) => void)({ key: 'pollIntervalSec' })
      ;(settingsListener as (change: { key: string }) => void)({ key: 'pollIntervalSec' })
      ;(settingsListener as (change: { key: string }) => void)({ key: 'pollIntervalSec' })
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(pendingSettingsResolvers.length, 3, '应有 3 个并发 reschedulePolling 挂起')

      while (pendingSettingsResolvers.length > 0) {
        pendingSettingsResolvers.shift()?.()
      }
      holdPollSettings = false
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(activeTimers.size, 1, '并发重入 reschedulePolling 后最多只应存在 1 个活跃定时器')

      main.deactivate()
      assert.equal(activeTimers.size, 0, 'deactivate 后应清零所有轮询定时器')
    } finally {
      main.deactivate()
      ;(globalThis as unknown as { setInterval: typeof setInterval }).setInterval = origSetInterval
      ;(globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = origClearInterval
    }
  })
})

describe('Worker 动态 Agent 探测与 Orca CLI 路径解析', () => {
  test('仅返回本机已安装 Agent（覆盖 macOS GUI 极简 PATH 额外扫描目录），全空时兜底 Antigravity', () => {
    const installed = new Set([
      '/opt/homebrew/bin/agy',
      '/Users/tester/.local/bin/opencode',
      '/Users/tester/.volta/bin/cursor-agent'
    ])

    const detected = main.detectAvailableAgents({
      env: { PATH: '/usr/bin', HOME: '/Users/tester' },
      homeDir: '/Users/tester',
      platform: 'darwin',
      isExecutable: (p) => installed.has(p)
    })

    assert.deepEqual(detected, [
      { value: 'antigravity', label: 'Antigravity' },
      { value: 'opencode2', label: 'OpenCode' },
      { value: 'cursor', label: 'Cursor Agent' }
    ])

    // 探测全空时兜底返回 Antigravity
    const fallback = main.detectAvailableAgents({
      env: { PATH: '/usr/bin', HOME: '/Users/tester' },
      homeDir: '/Users/tester',
      platform: 'darwin',
      isExecutable: () => false
    })
    assert.deepEqual(fallback, [{ value: 'antigravity', label: 'Antigravity' }])
  })

  test('resolveOrcaCliPath 按 ORCA_CLI_COMMAND -> Orca.app -> homebrew -> /usr/local -> PATH 顺序查找', () => {
    const allPresent = new Set([
      '/custom/bin/orca',
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca',
      '/extra/bin/orca'
    ])

    assert.equal(
      main.resolveOrcaCliPath({
        env: { ORCA_CLI_COMMAND: '/custom/bin/orca', PATH: '/extra/bin' },
        platform: 'darwin',
        isExecutable: (p) => allPresent.has(p)
      }),
      '/custom/bin/orca'
    )

    assert.equal(
      main.resolveOrcaCliPath({
        env: { PATH: '/extra/bin' },
        platform: 'darwin',
        isExecutable: (p) =>
          p === '/Applications/Orca.app/Contents/Resources/bin/orca' || p === '/opt/homebrew/bin/orca'
      }),
      '/Applications/Orca.app/Contents/Resources/bin/orca'
    )

    assert.equal(
      main.resolveOrcaCliPath({
        env: { PATH: '/extra/bin' },
        platform: 'darwin',
        isExecutable: (p) => p === '/opt/homebrew/bin/orca' || p === '/usr/local/bin/orca'
      }),
      '/opt/homebrew/bin/orca'
    )

    assert.equal(
      main.resolveOrcaCliPath({
        env: { PATH: '/extra/bin' },
        platform: 'darwin',
        isExecutable: (p) => p === '/extra/bin/orca'
      }),
      '/extra/bin/orca'
    )

    assert.equal(
      main.resolveOrcaCliPath({
        env: { PATH: '/usr/bin' },
        platform: 'darwin',
        isExecutable: () => false
      }),
      null
    )
  })
})

describe('Worktree 分支名归一化、Slug 清洗与显示标题生成', () => {
  test('normalizeBranchName 清理空白并将重复前导 tapd/ 折叠为单层', () => {
    assert.equal(normalizeBranchName('tapd/tapd/fix-bug-123'), 'tapd/fix-bug-123')
    assert.equal(normalizeBranchName('  tapd/tapd/tapd/feat-story-999  '), 'tapd/feat-story-999')
    assert.equal(normalizeBranchName('/Tapd//tapd/fix-bug-123/'), 'tapd/fix-bug-123')
    assert.equal(normalizeBranchName('tapd/fix-bug-123'), 'tapd/fix-bug-123')
    assert.equal(normalizeBranchName('fix-bug-123'), 'fix-bug-123')
    assert.equal(normalizeBranchName('   '), '')
    assert.equal(normalizeBranchName('tapd/tapd/'), '')
  })

  test('stripBranchPrefixForWorktreeSlug 剥离前导 tapd/ 并清洗非法路径字符', () => {
    assert.equal(stripBranchPrefixForWorktreeSlug('tapd/fix-bug-123'), 'fix-bug-123')
    assert.equal(stripBranchPrefixForWorktreeSlug('tapd/tapd/fix-bug-123'), 'fix-bug-123')
    assert.equal(stripBranchPrefixForWorktreeSlug('fix-bug-123'), 'fix-bug-123')
    assert.equal(stripBranchPrefixForWorktreeSlug('tapd/feat/sub:task*1?中文'), 'feat-sub-task-1')
    assert.equal(stripBranchPrefixForWorktreeSlug('tapd/纯中文分支名'), 'worktree')
    assert.equal(stripBranchPrefixForWorktreeSlug(''), 'worktree')
  })

  test('buildWorktreeDisplayTitle 剥离开头连续业务标签、支持全标签回退并控制在 30 字符以内', () => {
    assert.equal(
      buildWorktreeDisplayTitle({
        shortId: '1012346',
        title: '网页端浏览器批量上传速率异常下降',
        kind: 'bug'
      }),
      '#1012346 网页端浏览器批量上传速率异常下降'
    )

    assert.equal(
      buildWorktreeDisplayTitle({
        shortId: '1012345',
        title: '  上传\n\t断网   恢复异常  ',
        kind: 'bug'
      }),
      '#1012345 上传 断网 恢复异常'
    )

    // 剥离开头连续 【...】 / [...] 标签
    const strippedCnTags = buildWorktreeDisplayTitle({
      shortId: '1012346',
      title: '【示例业务线 桌面】 【示例模块】 网页端浏览器使用HTTP批量上传速率明显下降并偶发中断',
      kind: 'bug'
    })
    assert.ok(strippedCnTags.startsWith('#1012346 网页端浏览器'))
    assert.ok(!strippedCnTags.includes('示例业务线'))
    assert.ok(!strippedCnTags.includes('示例模块'))
    assert.ok(strippedCnTags.endsWith('…'))
    assert.ok(Array.from(strippedCnTags).length <= 30)

    assert.equal(
      buildWorktreeDisplayTitle({
        shortId: '1012345',
        title: '[Web] 【示例模块】 [回归] 上传断网恢复异常',
        kind: 'bug'
      }),
      '#1012345 上传断网恢复异常'
    )

    // 非开头的括号标签应保留
    assert.equal(
      buildWorktreeDisplayTitle({
        shortId: '1012345',
        title: '【示例模块】 上传异常【弱网】',
        kind: 'bug'
      }),
      '#1012345 上传异常【弱网】'
    )

    // 全标签标题时安全回退保留原清洗标题
    assert.equal(
      buildWorktreeDisplayTitle({
        shortId: '1012345',
        title: '  【示例业务线】   [示例模块]  ',
        kind: 'bug'
      }),
      '#1012345 【示例业务线】 [示例模块]'
    )

    const longTitle = buildWorktreeDisplayTitle({
      shortId: '1012346',
      title: '这是一个非常非常非常非常非常非常非常非常非常非常长的需求标题用于测试截断逻辑',
      kind: 'story'
    })
    assert.ok(longTitle.startsWith('#1012346 '))
    assert.ok(longTitle.endsWith('…'))
    assert.ok(Array.from(longTitle).length <= 30)

    assert.equal(
      buildWorktreeDisplayTitle({ shortId: '1066666', title: '   ', kind: 'task' }),
      '#1066666 任务'
    )
  })

  test('buildAgentPrompt 仅在 autoRenameWorktree=true 时注入工作区自动重命名指令', () => {
    const sampleItem = {
      key: 'bug:10000001:1110000001001012345',
      kind: 'bug' as const,
      id: '1110000001001012345',
      shortId: '1012345',
      workspaceId: '10000001',
      workspaceName: '核心项目',
      title: '【桌面】 【示例模块】 上传断网恢复异常',
      status: 'in_progress',
      statusLabel: '处理中',
      isClosed: false,
      priority: 'high',
      priorityLabel: '高',
      owner: 'Alice.Chen',
      creator: 'qa_1',
      iterationId: 'it-1',
      iterationName: '迭代_1',
      modifiedAt: null,
      labels: [],
      descriptionMarkdown: '弱网复现',
      url: 'https://www.tapd.cn/tapd_fe/10000001/bug/detail/1110000001001012345'
    }

    const defaultPrompt = buildAgentPrompt(sampleItem)
    assert.ok(!defaultPrompt.includes('orca worktree set --worktree current --display-name'))

    const disabledPrompt = buildAgentPrompt(sampleItem, [], undefined, { autoRenameWorktree: false })
    assert.ok(!disabledPrompt.includes('orca worktree set --worktree current --display-name'))

    const enabledPrompt = buildAgentPrompt(sampleItem, [], undefined, { autoRenameWorktree: true })
    assert.ok(enabledPrompt.includes("orca worktree set --worktree current --display-name '<简洁标题>'"))
    assert.ok(enabledPrompt.includes('8～14 字'))
  })
})

describe('Worker 研发闭环：Worktree 创建与 Agent 会话启动', () => {
  test('tapd.startWork 优先调用 orca CLI --surface chat（含 --repo/--comment/--activate/--focus），并正确返回 agents', async () => {
    const authLog: string[] = []
    main.setTapdFetchForTests(createStandardTapdFetch(authLog))
    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: 'tok',
      TAPD_WORKSPACE_IDS: '10000001,20000002',
      PATH: '/usr/bin',
      HOME: '/Users/tester'
    }))

    const installedBins = new Set([
      '/opt/homebrew/bin/agy',
      '/Users/tester/.local/share/mise/shims/claude'
    ])
    main.setExecutableCheckerForTests((p) => installedBins.has(p))
    main.setOrcaCliPathResolverForTests(() => '/Applications/Orca.app/Contents/Resources/bin/orca')

    const cliCalls: Array<{ file: string; args: readonly string[] }> = []
    main.setOrcaCliExecutorForTests(async (file, args) => {
      cliCalls.push({ file, args: [...args] })
      if (args[0] === 'worktree' && args[1] === 'create') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              workspaceId: 'ws-new-chat-bug',
              sessionId: 'sess-chat-1',
              branch: 'tapd/fix-bug-1012345',
              outcome: { kind: 'chat' }
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              workspaceId: 'ws-existing',
              sessionId: 'sess-chat-2',
              terminalId: 'term-chat-2',
              outcome: { kind: 'chat' }
            }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected cli args: ${args.join(' ')}`)
    })

    const host = mockHost({
      settings: { pollIntervalSec: 0 },
      results: {
        'project.list': {
          projects: [
            { id: 'proj-demo-web', name: 'demo-web', kind: 'git', hostId: 'local', path: '/repo/demo-web' },
            { id: 'proj-remote', name: 'remote-repo', kind: 'git', hostId: 'ssh:dev', path: '/srv/remote' }
          ],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-existing',
              kind: 'worktree',
              name: 'main',
              project: 'demo-web',
              projectId: 'proj-demo-web',
              path: '/repo/demo-web',
              branch: 'master',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'ws-existing',
          branch: 'master',
          displayName: 'main',
          terminals: []
        },
        'workspace.rename': (params: { workspaceId: string; name: string }) => ({
          name: params.name
        })
      }
    })

    const worker = await mountWorker(main, { host })
    const snap = await worker.request('tapd.refresh', { force: true })
    const bug = snap.items.find((i) => i.kind === 'bug')
    assert.ok(bug)
    assert.equal(bug.descriptionMarkdown, '')

    // 先拉取评论，确保 Prompt 会带入评论摘录；未手动调用 tapd.detail 时 startWork 应按需拉取完整描述
    const cm = await worker.request('tapd.comments', {
      workspaceId: bug.workspaceId,
      kind: bug.kind,
      id: bug.id
    })
    assert.equal(cm.comments.length, 1)

    // 查询项目、工作区与动态探测的可用 Agent
    const targets = await worker.request('tapd.targets')
    assert.equal(targets.projects.length, 2)
    assert.equal(targets.focusedWorkspaceId, 'ws-existing')
    assert.deepEqual(targets.agents, [
      { value: 'antigravity', label: 'Antigravity' },
      { value: 'claude', label: 'Claude Code' }
    ])

    // 1) 新建 Worktree 模式（local host 不传 --host；验证双重 tapd/ 折叠、ASCII slug、以及 workspace.rename）
    const created = await worker.request('tapd.startWork', {
      itemKey: bug.key,
      mode: 'new-worktree',
      projectId: 'proj-demo-web',
      hostId: 'local',
      baseBranch: 'develop',
      branchName: '  tapd/tapd/fix-bug-1012345  ',
      agent: 'antigravity',
      extraPrompt: '优先查看 universal 上传模块'
    })
    assert.equal(created.workspaceId, 'ws-new-chat-bug')
    assert.equal(created.workspaceName, '#1012345 上传断网恢复异常')
    assert.equal(created.sessionId, 'sess-chat-1')
    assert.equal(created.branchName, 'tapd/fix-bug-1012345')
    assert.equal(created.surface, 'chat')
    assert.equal(host.callsOf('workspace.create').length, 0)

    const renameCallsAfterCli = host.callsOf('workspace.rename') as Array<{ workspaceId: string; name: string }>
    assert.equal(renameCallsAfterCli.length, 1)
    assert.deepEqual(renameCallsAfterCli[0], {
      workspaceId: 'ws-new-chat-bug',
      name: '#1012345 上传断网恢复异常'
    })

    assert.equal(cliCalls.length, 1)
    assert.equal(cliCalls[0].file, '/Applications/Orca.app/Contents/Resources/bin/orca')
    const createArgs = cliCalls[0].args
    assert.equal(createArgs[0], 'worktree')
    assert.equal(createArgs[1], 'create')
    assert.equal(createArgs[createArgs.indexOf('--repo') + 1], 'id:proj-demo-web')
    assert.ok(!createArgs.includes('--project'))
    assert.equal(createArgs[createArgs.indexOf('--name') + 1], 'fix-bug-1012345')
    assert.equal(createArgs[createArgs.indexOf('--branch') + 1], 'tapd/fix-bug-1012345')
    assert.equal(createArgs[createArgs.indexOf('--agent') + 1], 'antigravity')
    assert.equal(createArgs[createArgs.indexOf('--surface') + 1], 'chat')
    assert.ok(!createArgs.includes('--reference'))
    assert.equal(createArgs[createArgs.indexOf('--comment') + 1], `TAPD #${bug.shortId}: ${bug.url}`)
    assert.equal(createArgs[createArgs.indexOf('--base-branch') + 1], 'develop')
    assert.ok(createArgs.includes('--no-parent'))
    assert.ok(createArgs.includes('--activate'))
    assert.ok(createArgs.includes('--json'))
    assert.ok(!createArgs.includes('--host'))
    const promptArg = createArgs[createArgs.indexOf('--prompt') + 1]
    assert.ok(promptArg.includes('1110000001001012345'))
    assert.ok(promptArg.includes('排查 universal 链路'))
    assert.ok(promptArg.includes('弱网必现'))
    assert.ok(promptArg.includes('优先查看 universal 上传模块'))
    assert.ok(promptArg.includes('orca worktree set --worktree current --display-name'))

    // 非 local host 应透传 --host，且 repo:/id: 前缀均正确规范化为 id:<uuid>
    await worker.request('tapd.startWork', {
      itemKey: bug.key,
      mode: 'new-worktree',
      projectId: 'repo:proj-remote',
      hostId: 'ssh:dev',
      agent: 'claude'
    })
    const remoteArgs = cliCalls[1].args
    assert.equal(remoteArgs[remoteArgs.indexOf('--repo') + 1], 'id:proj-remote')
    assert.equal(remoteArgs[remoteArgs.indexOf('--host') + 1], 'ssh:dev')

    assert.equal(
      main.resolveRepoSelector('ee39077d-9aff-40d5-9da8-b235a0333579'),
      'id:ee39077d-9aff-40d5-9da8-b235a0333579'
    )
    assert.equal(
      main.resolveRepoSelector('id:ee39077d-9aff-40d5-9da8-b235a0333579'),
      'id:ee39077d-9aff-40d5-9da8-b235a0333579'
    )
    assert.equal(
      main.resolveRepoSelector('repo:ee39077d-9aff-40d5-9da8-b235a0333579'),
      'id:ee39077d-9aff-40d5-9da8-b235a0333579'
    )

    // 2) 已有工作区模式（使用 path:<workspace.path> 与 --focus）
    const story = snap.items.find((i) => i.kind === 'story')
    assert.ok(story)
    const launched = await worker.request('tapd.startWork', {
      itemKey: story.key,
      mode: 'existing-workspace',
      workspaceId: 'ws-existing',
      agent: 'claude'
    })
    assert.equal(launched.workspaceId, 'ws-existing')
    assert.equal(launched.sessionId, 'sess-chat-2')
    assert.equal(launched.terminalId, 'term-chat-2')
    assert.equal(launched.surface, 'chat')
    assert.equal(host.callsOf('agent.launch').length, 0)

    const launchArgs = cliCalls[2].args
    assert.equal(launchArgs[0], 'agent')
    assert.equal(launchArgs[1], 'launch')
    assert.equal(launchArgs[launchArgs.indexOf('--worktree') + 1], 'path:/repo/demo-web')
    assert.equal(launchArgs[launchArgs.indexOf('--agent') + 1], 'claude')
    assert.equal(launchArgs[launchArgs.indexOf('--surface') + 1], 'chat')
    assert.ok(launchArgs.includes('--focus'))
    assert.ok(launchArgs.includes('--json'))
    const storyPromptArg = launchArgs[launchArgs.indexOf('--prompt') + 1]
    assert.ok(storyPromptArg.includes('桌面小组件支持主题跟随'))
    assert.ok(storyPromptArg.includes('对齐系统浅深色'))
    assert.ok(!storyPromptArg.includes('orca worktree set --worktree current --display-name'))

    // 验证 folder selector 兜底规则
    assert.equal(
      main.resolveWorktreeSelector('folder-abc', { id: 'folder-abc', kind: 'folder' }),
      'folder:folder-abc'
    )
    assert.equal(
      main.resolveWorktreeSelector('ws-1', { id: 'ws-1', kind: 'folder', path: '/Users/dev/docs' }),
      'path:/Users/dev/docs'
    )

    // 3) 剪贴板复制可注入且无副作用
    let copied = ''
    main.setClipboardWriterForTests(async (text) => {
      copied = text
    })
    const copyRes = await worker.request('tapd.copyText', { text: bug.url })
    assert.equal(copyRes.ok, true)
    assert.equal(copied, bug.url)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('CLI 不可用或不支持 --surface chat 时自动回退到 Host API 并标记 surface=terminal', async () => {
    const authLog: string[] = []
    main.setTapdFetchForTests(createStandardTapdFetch(authLog))
    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: 'tok',
      TAPD_WORKSPACE_IDS: '10000001,20000002'
    }))

    const host = mockHost({
      settings: { pollIntervalSec: 0 },
      results: {
        'workspace.create': {
          workspaceId: 'ws-fallback-bug',
          terminalId: 'term-fallback-1'
        },
        'workspace.rename': (params: { workspaceId: string; name: string }) => ({
          name: params.name
        }),
        'agent.launch': {
          terminalId: 'term-fallback-2'
        },
        'workspace.open': {
          opened: true
        }
      }
    })

    const worker = await mountWorker(main, { host })
    const snap = await worker.request('tapd.refresh', { force: true })
    const bug = snap.items.find((i) => i.kind === 'bug')
    const story = snap.items.find((i) => i.kind === 'story')
    assert.ok(bug && story)

    // 1) CLI 找不到 -> 新建 Worktree 回退 workspace.create（name 剥离 tapd/ 前缀并调用 workspace.rename）
    main.setOrcaCliPathResolverForTests(() => null)
    const created = await worker.request('tapd.startWork', {
      itemKey: bug.key,
      mode: 'new-worktree',
      projectId: 'proj-demo-web',
      hostId: 'local',
      baseBranch: 'develop',
      branchName: 'tapd/tapd/fix-bug-1012345',
      agent: 'antigravity'
    })
    assert.equal(created.workspaceId, 'ws-fallback-bug')
    assert.equal(created.workspaceName, '#1012345 上传断网恢复异常')
    assert.equal(created.terminalId, 'term-fallback-1')
    assert.equal(created.branchName, 'tapd/fix-bug-1012345')
    assert.equal(created.surface, 'terminal')
    const createCalls = host.callsOf('workspace.create') as Array<{
      name?: string
      projectId: string
      prompt?: string
    }>
    assert.equal(createCalls.length, 1)
    assert.equal(createCalls[0].name, 'fix-bug-1012345')
    assert.ok(createCalls[0].prompt?.includes('orca worktree set --worktree current --display-name'))
    const renameCalls = host.callsOf('workspace.rename') as Array<{ workspaceId: string; name: string }>
    assert.equal(renameCalls.length, 1)
    assert.deepEqual(renameCalls[0], {
      workspaceId: 'ws-fallback-bug',
      name: '#1012345 上传断网恢复异常'
    })

    // 2) CLI 进程非零退出且仅带笼统 Command failed message -> 回退日志必须保留真实 stderr/stdout 摘要
    main.setOrcaCliPathResolverForTests(() => '/opt/homebrew/bin/orca')
    main.setOrcaCliExecutorForTests(async () => {
      const cliErr = new Error('Command failed: /opt/homebrew/bin/orca worktree create --surface chat') as Error & {
        stdout?: string
        stderr?: string
      }
      cliErr.stdout = JSON.stringify({
        ok: false,
        error: { code: 'invalid_argument', message: 'unknown option --surface' }
      })
      cliErr.stderr = 'stderr detail: chat surface unavailable'
      throw cliErr
    })
    const fallbackWithDetails = await worker.request('tapd.startWork', {
      itemKey: bug.key,
      mode: 'new-worktree',
      projectId: 'proj-demo-web',
      agent: 'antigravity'
    })
    assert.equal(fallbackWithDetails.surface, 'terminal')
    assert.ok(
      worker.logs.some(
        (line) =>
          line.includes('已回退 Host API') &&
          line.includes('invalid_argument: unknown option --surface') &&
          line.includes('stderr detail: chat surface unavailable')
      )
    )

    // 3) CLI 明确提示仅支持 terminal -> 已有工作区回退 agent.launch + workspace.open
    main.setOrcaCliPathResolverForTests(() => '/opt/homebrew/bin/orca')
    main.setOrcaCliExecutorForTests(async () => ({
      stdout: JSON.stringify({
        ok: false,
        error: { message: 'Agent cannot open as a chat on this host; only supports terminal' }
      }),
      stderr: ''
    }))

    const launched = await worker.request('tapd.startWork', {
      itemKey: story.key,
      mode: 'existing-workspace',
      workspaceId: 'ws-existing',
      workspacePath: '/repo/demo-web',
      agent: 'claude'
    })
    assert.equal(launched.workspaceId, 'ws-existing')
    assert.equal(launched.terminalId, 'term-fallback-2')
    assert.equal(launched.surface, 'terminal')
    const launchCalls = host.callsOf('agent.launch') as Array<{ prompt?: string }>
    assert.equal(launchCalls.length, 1)
    assert.ok(!launchCalls[0].prompt?.includes('orca worktree set --worktree current --display-name'))
    assert.equal(host.callsOf('workspace.open').length, 1)

    // 4) 若 CLI 报错含 --retry-launch（说明 worktree 已创建），禁止回退重复建 worktree
    main.setOrcaCliExecutorForTests(async () => ({
      stdout: JSON.stringify({
        ok: false,
        error: { message: 'Launch timed out after worktree created; rerun with --retry-launch op-123' }
      }),
      stderr: ''
    }))
    let retryErr: unknown = null
    try {
      await worker.request('tapd.startWork', {
        itemKey: bug.key,
        mode: 'new-worktree',
        projectId: 'proj-demo-web',
        agent: 'antigravity'
      })
    } catch (err) {
      retryErr = err
    }
    assert.ok(retryErr instanceof Error)
    assert.ok(retryErr.message.includes('--retry-launch'))
    assert.equal(host.callsOf('workspace.create').length, 2)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('workspace.rename 失败时仅记日志不阻断 Worktree 创建主流程', async () => {
    const authLog: string[] = []
    main.setTapdFetchForTests(createStandardTapdFetch(authLog))
    main.setEnvProviderForTests(() => ({
      TAPD_TOKEN: 'tok',
      TAPD_WORKSPACE_IDS: '10000001'
    }))
    main.setOrcaCliPathResolverForTests(() => null)

    const host = mockHost({
      settings: { pollIntervalSec: 0 },
      results: {
        'workspace.create': {
          workspaceId: 'ws-rename-fail',
          terminalId: 'term-rename-fail'
        },
        'workspace.rename': () => {
          throw hostError('action_failed', 'rename unavailable')
        }
      }
    })

    const worker = await mountWorker(main, { host })
    const snap = await worker.request('tapd.refresh', { force: true })
    const bug = snap.items.find((i) => i.kind === 'bug')
    assert.ok(bug)

    const created = await worker.request('tapd.startWork', {
      itemKey: bug.key,
      mode: 'new-worktree',
      projectId: 'proj-demo-web',
      agent: 'antigravity'
    })
    assert.equal(created.workspaceId, 'ws-rename-fail')
    assert.equal(created.workspaceName, undefined)
    assert.equal(created.branchName, 'tapd/fix-bug-1012345')
    assert.ok(worker.logs.some((line) => line.includes('重命名 Worktree 显示标题失败')))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('tapd.startWork 校验缺参及非环境类 CLI 失败（如分支已存在）时拒绝回退 workspace.create', async () => {
    const authLog: string[] = []
    main.setTapdFetchForTests(createStandardTapdFetch(authLog))
    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: 'tok',
      TAPD_WORKSPACE_IDS: '10000001'
    }))
    main.setOrcaCliPathResolverForTests(() => '/opt/homebrew/bin/orca')

    const host = mockHost({
      settings: { pollIntervalSec: 0 },
      results: {
        'workspace.create': { workspaceId: 'should-not-create' }
      }
    })
    const worker = await mountWorker(main, { host })
    const snap = await worker.request('tapd.refresh', { force: true })
    const bug = snap.items.find((i) => i.kind === 'bug')
    assert.ok(bug)

    // 缺少 agent
    await assert.rejects(
      () =>
        worker.request('tapd.startWork', {
          itemKey: bug.key,
          mode: 'new-worktree',
          projectId: 'proj-demo-web',
          agent: '   '
        }),
      /请选择目标 Agent/
    )

    // 不存在的 itemKey
    await assert.rejects(
      () =>
        worker.request('tapd.startWork', {
          itemKey: 'bug:10000001:missing',
          mode: 'new-worktree',
          projectId: 'proj-demo-web',
          agent: 'antigravity'
        }),
      /未找到目标工作项/
    )

    // 新建 Worktree 缺少 projectId
    await assert.rejects(
      () =>
        worker.request('tapd.startWork', {
          itemKey: bug.key,
          mode: 'new-worktree',
          projectId: '',
          agent: 'antigravity'
        }),
      /请选择目标项目/
    )

    // 已有工作区缺少 workspaceId
    await assert.rejects(
      () =>
        worker.request('tapd.startWork', {
          itemKey: bug.key,
          mode: 'existing-workspace',
          workspaceId: '',
          agent: 'antigravity'
        }),
      /请选择已有工作区/
    )

    // CLI 返回业务冲突错误（分支已存在）-> 不得回退 workspace.create，抛出 action_failed
    main.setOrcaCliExecutorForTests(async () => ({
      stdout: JSON.stringify({
        ok: false,
        error: { code: 'conflict', message: 'branch tapd/fix-bug-1012345 already exists' }
      }),
      stderr: ''
    }))
    let conflictErr: unknown = null
    try {
      await worker.request('tapd.startWork', {
        itemKey: bug.key,
        mode: 'new-worktree',
        projectId: 'proj-demo-web',
        agent: 'antigravity'
      })
    } catch (err) {
      conflictErr = err
    }
    assert.ok(conflictErr instanceof Error)
    assert.ok(conflictErr.message.includes('already exists'))
    assert.equal((conflictErr as { code?: string }).code, 'action_failed')
    assert.equal(host.callsOf('workspace.create').length, 0)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })
})

describe('Worker 体积兜底保护、按需详情缓存与存储容错', () => {
  test('tapd.detail 按需拉取详细描述并命中内存缓存，force=true 可强制刷新', async () => {
    let detailFetchCount = 0
    main.setEnvProviderForTests(() => ({ TAPD_TOKEN: 'tok', TAPD_WORKSPACE_ID: '10000001' }))
    main.setTapdFetchForTests(async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/bugs' && url.searchParams.get('id') === '101') {
        detailFetchCount += 1
        return jsonResponse({
          status: 1,
          data: [{ Bug: { id: '101', description: `<p>第 ${detailFetchCount} 次详情</p>` } }]
        })
      }
      return jsonResponse({ status: 1, data: [] })
    })

    const host = mockHost({ settings: { pollIntervalSec: 0 } })
    const worker = await mountWorker(main, { host })

    const d1 = await worker.request('tapd.detail', { workspaceId: '10000001', kind: 'bug', id: '101' })
    assert.equal(d1.descriptionMarkdown, '第 1 次详情')
    assert.equal(detailFetchCount, 1)

    const d2 = await worker.request('tapd.detail', { workspaceId: '10000001', kind: 'bug', id: '101' })
    assert.equal(d2.descriptionMarkdown, '第 1 次详情')
    assert.equal(detailFetchCount, 1)

    const d3 = await worker.request('tapd.detail', {
      workspaceId: '10000001',
      kind: 'bug',
      id: '101',
      force: true
    })
    assert.equal(d3.descriptionMarkdown, '第 2 次详情')
    assert.equal(detailFetchCount, 2)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('超大项目数据写入 storage <= 200 KiB、panels.post <= 220 KiB，且优先保留未关闭项', async () => {
    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: 'tok',
      TAPD_WORKSPACE_IDS: '10000001,20000002'
    }))

    const longSuffix = '这是一个非常长的工作项标题用于模拟真实项目下大量中文字符序列化体积膨胀的场景_'.repeat(3)
    main.setTapdFetchForTests(async (input) => {
      const url = new URL(String(input))
      const ws = url.searchParams.get('workspace_id') ?? ''
      if (url.pathname === '/users/info') {
        return jsonResponse({ status: 1, data: { id: '1', nick: 'Alice.Chen', name: '陈爱丽' } })
      }
      if (url.pathname === '/open_user_app/workspace_list') {
        return jsonResponse({
          status: 1,
          data: [
            { Workspace: { id: '10000001', name: '核心项目' } },
            { Workspace: { id: '20000002', name: '客户端项目' } }
          ]
        })
      }
      if (url.pathname === '/workflows/status_map') {
        return jsonResponse({ status: 1, data: { in_progress: '处理中', closed: '已关闭', open: '未开始', done: '已完成' } })
      }
      if (url.pathname === '/iterations') {
        const iters = Array.from({ length: 200 }, (_, i) => ({
          Iteration: { id: `it-${ws}-${i}`, name: `2026迭代_${ws}_${i}` }
        }))
        return jsonResponse({ status: 1, data: iters })
      }
      if (url.pathname === '/bugs' && url.searchParams.has('current_owner')) {
        const rows = Array.from({ length: 180 }, (_, i) => ({
          Bug: {
            id: `11${ws}00${String(i).padStart(4, '0')}`,
            title: `缺陷_${ws}_${i}_${longSuffix}`,
            description: '超长正文'.repeat(1000),
            status: i < 30 ? 'in_progress' : 'closed',
            priority_label: 'High',
            severity: 'serious',
            current_owner: 'Alice.Chen;',
            reporter: 'qa_1',
            iteration_id: `it-${ws}-${i % 5}`,
            modified: `2026-12-${String((i % 15) + 1).padStart(2, '0')} 12:00:00`,
            label: '示例模块|弱网|大体积'
          }
        }))
        return jsonResponse({ status: 1, data: rows })
      }
      if (url.pathname === '/stories' && url.searchParams.has('owner')) {
        const rows = Array.from({ length: 180 }, (_, i) => ({
          Story: {
            id: `22${ws}00${String(i).padStart(4, '0')}`,
            name: `需求_${ws}_${i}_${longSuffix}`,
            status: i < 20 ? 'in_progress' : 'closed',
            priority_label: 'Middle',
            owner: 'Alice.Chen',
            creator: 'pm_1',
            iteration_id: `it-${ws}-${i % 5}`,
            modified: `2026-12-${String((i % 15) + 1).padStart(2, '0')} 11:00:00`
          }
        }))
        return jsonResponse({ status: 1, data: rows })
      }
      return jsonResponse({ status: 1, data: [] })
    })

    const host = mockHost({ settings: { pollIntervalSec: 0 } })
    const worker = await mountWorker(main, { host })

    const snap = await worker.request('tapd.refresh', { force: true })
    assert.equal(snap.error, null)
    assert.ok(snap.items.length > 0)
    // 未关闭总数准确：2 个项目 × (30 bug + 20 story) = 100
    assert.deepEqual(snap.pendingCounts, { total: 100, bug: 60, story: 40, task: 0 })
    // 所有未关闭项均应保留，不被截断丢弃
    assert.equal(snap.items.filter((i) => !i.isClosed).length, 100)

    const storedPayload = host.data().storage[main.CACHE_STORAGE_KEY]
    assert.ok(storedPayload)
    const storageBytes = main.measureJsonUtf8Bytes(storedPayload)
    assert.ok(storageBytes <= main.MAX_STORAGE_BYTES, `storage bytes ${storageBytes} exceeded limit`)

    const updatedPosts = worker.posts.filter((p) => p.event === 'tapd.updated')
    assert.ok(updatedPosts.length >= 1)
    const latestPost = updatedPosts[updatedPosts.length - 1].payload
    const postBytes = main.measureJsonUtf8Bytes(latestPost)
    assert.ok(postBytes <= main.MAX_PANEL_PAYLOAD_BYTES, `panel post bytes ${postBytes} exceeded limit`)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('orca.storage.set 写入报错时仅记日志不中断主流程，绝不清空内存数据', async () => {
    const authLog: string[] = []
    main.setTapdFetchForTests(createStandardTapdFetch(authLog))
    main.setEnvProviderForTests(() => ({
      TAPD_ACCESS_TOKEN: 'tok',
      TAPD_WORKSPACE_IDS: '10000001,20000002'
    }))

    const host = mockHost({
      settings: { pollIntervalSec: 0 },
      results: {
        'storage.set': () => {
          throw hostError('invalid_params', 'value exceeds 262144 bytes')
        }
      }
    })
    const worker = await mountWorker(main, { host })

    const snap = await worker.request('tapd.refresh', { force: true })
    assert.equal(snap.error, null)
    assert.equal(snap.fromCache, false)
    assert.equal(snap.items.length, 3)
    assert.deepEqual(snap.pendingCounts, { total: 3, bug: 1, story: 1, task: 1 })
    assert.ok(worker.logs.some((line) => line.includes('写入本地缓存失败')))

    // 面板再次 bootstrap 时也能从内存拿到刚刚同步的数据
    const bootSnap = await worker.request('tapd.bootstrap')
    assert.equal(bootSnap.items.length, 3)

    const barCalls = host.callsOf('statusBar.update')
    const latestBar = barCalls[barCalls.length - 1] as { text: string }
    assert.equal(latestBar.text, 'TAPD 3')

    await worker.deactivate()
  })
})
