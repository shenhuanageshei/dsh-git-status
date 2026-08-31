# dsh-git-status 插件设计

日期：2026-08-31 · 状态：待用户评审 · 形态：官方 bundle 插件（Node half + client half）

## 1. 目标与非目标

在 DSH web 会话视图中实时展示**当前会话工作目录**的 git 状态，并提供手动分支切换/新建。

**目标**
- 实时展示：当前分支、upstream ahead/behind、暂存/未暂存/未跟踪计数、worktree 上下文、HEAD 摘要
- 交互：分支菜单（搜索 / 切换 / 新建），仅一个交互入口（会话头徽标）
- 零官方改动：全部经官方 slot 系统挂载

**非目标（用户已确认最小集）**
- pull / fetch / stash（后续可加，菜单结构已预留）
- 切换 worktree：session 的 cwd 在创建时固定，换 worktree = 换工作区/新会话（sidebar workspace 域的事）。worktree 仅展示
- commit / diff / 仓库管理

## 2. 形态与参考实现

结构克隆 `@dsh-external/dsh-task-status`（本地源码 `plugins/dsh-task-status`）：
- **Node half**：cordis entry（`name: 'git-status'`，`inject: ['webServer', 'sessions']`），注册 3 个 HTTP 路由
- **client half**：`dsh.client`（platform web）声明 + `ctx.slots.inject` 挂两个官方槽

### 2.1 零构建策略（本环境约束）

本 portable 环境无 tsdown/esbuild/tsc，npm 注册表不可达（实测）。因此：
- Node half：手写 ESM `.mjs`，无构建
- client half：手写 CJS JavaScript（`React.createElement`，无 JSX/TS），外包 `window.__ModuleLoader__.load` 包装——与 task-status 编译产物 `lib/client.js` 同构
- 源码即 `lib/`；将来接工具链时再引入 `src/ + tsdown`
- 迭代：`dev_inject_plugin` 注入 → `dev_reload_package` 热重载（Node half 即时）→ 页面刷新（client half）

## 3. 挂载点（用户拍板：A+B 组合）

| 位置 | 官方槽位 | kind | 职责 |
|---|---|---|---|
| B 头部徽标 | `conversation.session.header.actions` | list | **唯一交互入口**：`⎇ <branch> ▾` chip + 分支菜单 popover |
| A 环境行 | `conversation.composer.dock` | list | ambient readout：分支/计数/worktree 段 + 悬停 Tooltip |

依据官方槽位契约：header.actions 是"每会话交互控件"的指定座位；composer.dock 是"对话的环境读出行"（官方 StatsLine 同槽）。B `order: 5`（正小值，排静态上下文之后、其他交互按钮之前）；A 与官方 StatsLine 并列（`order: 10`）。

两组件共享同一数据 hook（`useGitStatus(sessionId)`）。

## 4. 数据链路

client（2s 轮询，页面可见时；visibilitychange 暂停）→ 路由 → Node half → `ctx.sessions.get(id).header.cwd` → spawn git → JSON 快照。Node 侧按 cwd 缓存（TTL 1.5s）合并多端轮询。

### 4.1 路由（prefix `/plugins/dsh-git-status`）

| 方法/路径 | 用途 |
|---|---|
| GET `/status?session=<id>` | 状态快照（轮询；TTL 1.5s） |
| GET `/branches?session=<id>` | 分支清单（菜单打开时才拉；TTL 5s） |
| POST `/switch` | `{session, mode:'switch'|'create', ref, startPoint?}` |

### 4.2 git 读命令（前 4 个并行 spawn）

```
git -C <cwd> --no-optional-locks status --porcelain=v2 --branch   # 分支/upstream/ab/变更计数
git -C <cwd> rev-parse --git-dir --git-common-dir HEAD            # worktree 检测 + HEAD sha
git -C <cwd> log -1 --format=%H%n%h%n%s%n%cr                      # HEAD 摘要
git -C <cwd> worktree list --porcelain                            # 仅 linked worktree 时（tooltip 用）
git -C <cwd> for-each-ref refs/heads  --format=<fmt>              # 分支清单（菜单）
git -C <cwd> for-each-ref refs/remotes --format=<fmt>             # 远程分支（排除 */HEAD）
```

for-each-ref format（tab 分隔——"|" 是合法 refname 字符会被分支名带坏，tab 是 refname 禁止的控制字符）：`%(refname:short)\t%(upstream:short)\t%(upstream:track)\t%(HEAD)\t%(committerdate:relative)\t%(objectname:short)`

### 4.3 porcelain v2 解析

- `# branch.head <name>`（detached 时为 `(detached)`）、`# branch.upstream`、`# branch.ab +N -M`
- 变更计数：staged = 变更行首字符（index 状态）非 `.` 的行数；unstaged = 次字符非 `.`；untracked = `?` 开头行数

### 4.4 会话 → cwd

`ctx.sessions.get(sessionId)?.header?.cwd`。无会话/无 cwd → `{git:false}`。子代理会话继承创建时工作区，正常工作。

## 5. UI 规格

### 5.1 B 头部徽标（BranchBadge）

- 静态：`⎇ main ▾`；detached → `⎇ @a1b2c3d ▾`；linked worktree → 前缀 `⧉`（title 显示 cwd）；工作区脏时琥珀圆点
- 点击 → popover：**fixed 定位**（按按钮 `getBoundingClientRect` 计算，防 header 溢出裁剪；点击外部 / Escape 关闭）
- popover 内容：
  - 搜索框（本地过滤）
  - 本地分支列表：当前分支 `●` 标记不可点；每行 = 分支名 + `↑N↓N`（对 upstream）+ 相对时间
  - 远程分支折叠区（默认收起；点击 → `git switch <remote/name>` DWIM 自动建本地跟踪分支）
  - 底部「＋ 新建分支」行：分支名（必填）+ 起点（可选，默认 HEAD）→ `git switch -c`
  - 列表渲染 cap 50 行 + 搜索过滤
- 切换中：菜单项禁用 + 行内「切换中…」文案；完成后失效缓存并 refetch
- **会话 running（agent 干活中）时点击分支 → 行内二次确认条**（"agent 正在运行，仍要切换？"）
- 结果：成功 = 菜单关闭 + 徽标刷新；失败 = 菜单内错误区显示 git stderr 原文
- 非 git 会话：徽标整体不渲染

### 5.2 A 环境行（GitStatusLine）

追加在 composer.dock（与官方 StatsLine 并列）。段格式（点分隔，无则省略）：

```
⎇ main ↑2↓1 · +3 ~2 ?1 · ⧉ wt:feature-x · 0a1b2c3 10m前
```

- ⎇ 段：分支 + ahead/behind；脏区段：+staged ~unstaged ?untracked；worktree 段：linked worktree 目录名；HEAD 段：短 sha + 相对时间
- 悬停 Tooltip（官方 `@deepseek-ai/dsh-client-ui-primitives` 的 Tooltip，StatsLine 同款）：cwd 绝对路径、主仓路径、HEAD 完整提交行、upstream、兄弟 worktree 列表
- **纯 ambient：无点击控件**（用户已确认）
- 非 git 会话：整段不渲染
- 视觉：对齐 StatsLine 字号/颜色 token（`--dsw-alias-label-*`）

### 5.3 i18n

`ctx.locale.register('git-status', {zh, en})`，组件经槽位 locale 标准位取 `t()`。

## 6. 切换安全模型（写操作重点）

1. 只用 `git switch`（**绝不带 --force**）：脏区有丢失风险时 git 自身拒绝 → stderr 原文回显菜单
2. ref 白名单：switch 模式的 ref 必须命中 branches 清单（本地名或远程简名）；spawn 参数数组、无 shell，杜绝注入
3. create 模式：`git check-ref-format --branch <name>` 校验 + 正则白名单 `^[A-Za-z0-9._/-]+$`（禁 `..`、空格、控制符）
4. per-cwd 互斥锁（`Map<cwd, Promise>`）：切换串行；POST 在操作完成后才返回
5. 切换成功 → 立即失效该 cwd 的 status/branches 缓存；客户端 refetch
6. 分支被其他 worktree 检出 → git 拒绝 → 回显（不提供 `--ignore-other-worktrees` 强切）
7. body 校验失败 → 400；未知 session → 404

## 7. 性能

- `--no-optional-locks`：status 不写 index，避免与 agent 的 git 操作争锁
- 自适应轮询：单次 status >800ms → 客户端间隔翻倍（上限 8s），快了再回落
- Node 缓存：status TTL 1.5s / branches TTL 5s，按 cwd，LRU 上限 32
- spawn 超时 5s：超时返回 `{error:'timeout'}`，客户端保持上帧

## 8. 降级矩阵

| 情形 | 行为 |
|---|---|
| 非 git 目录 / 无 cwd | `{git:false}` → A、B 都不渲染 |
| git 不存在（spawn ENOENT） | 同上（首次探测后缓存结论） |
| detached HEAD | 徽标 `⎇ @短sha ▾`；菜单可切回分支 |
| status 超时/失败 | 客户端保持上帧，下轮重试 |

## 9. 信任模型

路由挂本地 webserver，与 task-status 等宿主插件路由同域：无鉴权，本地信任（agent 本身就能跑 git，无新增攻击面）。

## 10. 目录结构

```
plugins/dsh-git-status/
├── package.json          # name: dsh-git-status；dsh.bundle.patch + dsh.client 声明
├── cordis.patch.yml      # insert: git-status → 本包（bundle 组合层）
├── README.md             # 能力面表格 + 安装/管理说明（make-dsh-plugin 规范）
├── docs/design.md        # 本文档
└── lib/
    ├── index.mjs         # Node half（手写 ESM，源码即产物）
    └── client.js         # client half（手写 CJS + __ModuleLoader__ 包装）
```

## 11. 验证计划

1. `dev_inject_plugin` 注入 → `dev_plugin_status` fiber active；boot log 无 "loaded without registering"
2. 刷新页面：非 git 会话（任意非仓库目录）→ A/B 隐藏
3. 临时 git 仓（workspace 下建测试仓）→ A 行/B 徽标渲染正确；菜单打开；切换成功路径 + 脏区拒绝路径 + 新建分支路径
4. 会话 running 时的二次确认（可借后台任务触发）
5. `dev_uninject_plugin` 卸载 → 状态干净

## 12. 决策记录

| 决策 | 依据 |
|---|---|
| A+B 组合，B 交互 / A ambient | 用户拍板；顺官方槽位契约分工 |
| 最小操作集（切换 + 新建） | 用户拍板 |
| A 行纯悬停、无点击 | 用户拍板；符合 composer.dock ambient 契约 |
| 零构建（手写 CJS client） | 环境实测：无 tsdown/esbuild/tsc，注册表不可达 |
| worktree 只展示不切换 | session cwd 创建时固定的架构约束 |
| 轮询而非推送 | 官方无推送帧；task-status 同模式 |
