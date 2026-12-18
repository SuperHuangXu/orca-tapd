# orca-tapd

原生 Orca 侧边栏插件，将 TAPD 的 **缺陷（Bug）**、**需求（Story）** 与 **任务（Task）** 接入 Orca，对齐 Linear / Jira 在 Orca 中的侧边栏研发闭环体验。

## 核心能力

- **三类工作项聚合**：同步拉取多项目（`workspace_id`）下的 Bug、Story、Task，并动态拉取 `/workflows/status_map` 中文状态映射与迭代名称。
- **多维度筛选**：类型 Tab（全部 / Bug / 需求 / 任务）、视角（我处理的 / 我创建的 / 全部）、状态（默认仅未关闭，可切换全部/已关闭）、项目、优先级/严重程度、迭代、关键词实时筛选与手动刷新。
- **详情与只读评论**：HTML 描述转干净 Markdown，按需拉取评论列表，支持点击手势调用 `shell.openExternal` 在 TAPD 打开详情页，以及复制链接/编号。
- **一键 Orca 研发闭环**：支持选择本机已注册 Git 项目新建 Worktree 分支（自动按 `tapd/fix-bug-<shortId>` / `tapd/feat-story-<shortId>` / `tapd/task-<shortId>` 命名）或在已有工作区直接启动 Agent，自动注入结构化工作项上下文 Prompt。
- **状态栏待办计数**：定期刷新并在状态栏显示当前待处理总数，悬停 tooltip 细分缺陷 / 需求 / 任务数量，点击即可立即刷新。
- **安全凭证与缓存**：不硬编码任何 Token；优先读取 Orca 加密存储 `secrets:own`（`tapd_token`），回退 `TAPD_ACCESS_TOKEN` / `TAPD_TOKEN` / `TAPD_API_TOKEN` 环境变量；缓存存入 `storage:own` 实现秒开。

## 校验与测试

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```

## 本地加载与授权（需用户确认）

```bash
# 查看权限清单与 fingerprint
orca plugin inspect /path/to/orca-tapd --json

# 开发模式加载（首次执行会输出待确认的权限列表与 --approve <fingerprint> 命令）
orca plugin dev load /path/to/orca-tapd --json
```
