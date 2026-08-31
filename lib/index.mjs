// dsh-git-status Node half：会话 git 状态采集 + 分支切换路由。
//
// 镜像 task-status 的自造数据通道模式：官方树零改动，client half 轮询/按需
// 拉取本插件路由。会话 -> cwd 经 ctx.sessions.get(id).header.cwd。
//
// 路由（prefix /plugins/dsh-git-status）：
// - GET  /status?session=<id>    状态快照（TTL 1.5s 缓存合并多端轮询）
// - GET  /branches?session=<id>  分支清单（菜单打开时拉取，TTL 5s）
// - POST /switch                 {session, mode:'switch'|'create', ref, startPoint?}
//
// 切换安全模型（docs/design.md §6）：
// - spawn 参数数组、无 shell（杜绝注入）；switch 模式 ref 白名单 = 分支清单
// - 只用 git switch，绝不带 --force：脏区有丢失风险时 git 自身拒绝
// - create 模式：check-ref-format --branch + 正则白名单
// - per-cwd 互斥锁串行；成功即失效缓存
// - 读命令加 --no-optional-locks，避免与 agent 的 git 操作抢索引锁

import { spawn } from 'node:child_process'
import * as path from 'node:path'

export const PREFIX = '/plugins/dsh-git-status'
export const STATUS_PATH = `${PREFIX}/status`
export const BRANCHES_PATH = `${PREFIX}/branches`
export const SWITCH_PATH = `${PREFIX}/switch`

export const name = 'git-status'
export const inject = ['webServer', 'sessions']

const STATUS_TTL_MS = 1500
const BRANCHES_TTL_MS = 5000
const SPAWN_TIMEOUT_MS = 5000
const SPAWN_OUTPUT_CAP = 256 * 1024
const CACHE_MAX = 32
const BODY_LIMIT = 64 * 1024
const GIT_CANDIDATES = [
  'git',
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
]
// 分隔符用 \t：refname 语法禁止控制字符，tab 不会出现在任何字段里
// （"|" 是合法 refname 字符，会被分支名带进来的字段错位）。
const BRANCH_REF_FORMAT = [
  '%(refname:short)',
  '%(upstream:short)',
  '%(upstream:track)',
  '%(HEAD)',
  '%(committerdate:relative)',
  '%(objectname:short)',
].join('\t')

/** git 可执行文件：undefined 未探测 / null 不可用 / string 命令。 */
let gitBin
/** cwd -> { at, value }；Map 迭代序 = 插入序，超限删最旧。 */
const statusCache = new Map()
const branchesCache = new Map()
/** cwd -> 进行中的切换 Promise（互斥串行）。 */
const switchLocks = new Map()

/** 跑一条命令：参数数组、无 shell、超时杀死、输出截断保护。 */
function run(cmd, args, cwd) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true })
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err?.message ?? err) })
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: out, stderr: err })
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      if (err === '') err = 'timeout'
      finish(-1)
    }, SPAWN_TIMEOUT_MS)
    child.on('error', (e) => {
      if (settled) return
      err = e?.code === 'ENOENT' ? 'ENOENT' : String(e?.message ?? e)
      finish(-1)
    })
    child.stdout?.on('data', (d) => {
      if (out.length < SPAWN_OUTPUT_CAP) out += String(d)
    })
    child.stderr?.on('data', (d) => {
      if (err.length < SPAWN_OUTPUT_CAP) err += String(d)
    })
    child.on('close', (code) => finish(code ?? -1))
  })
}

/**
 * 解析 git 可执行文件：PATH 优先，Windows 常见安装路径兜底。
 * 只有全部候选都 ENOENT（确定性缺席）才缓存不可用结论；瞬态失败
 * （超时/spawn 错误）不缓存，下次调用重试——避免一次抖动永久失效。
 */
async function resolveGit() {
  if (gitBin !== undefined) return gitBin
  let sawTransient = false
  for (const candidate of GIT_CANDIDATES) {
    const r = await run(candidate, ['--version'], process.cwd())
    if (r.code === 0) {
      gitBin = candidate
      return candidate
    }
    if (r.stderr !== 'ENOENT') sawTransient = true
  }
  if (!sawTransient) gitBin = null
  return null
}

/** 在 cwd 跑 git（-C 前置）。git 不可用返回 { code:-1, stderr:'git-unavailable' }。 */
async function git(args, cwd) {
  const cmd = await resolveGit()
  if (cmd === null) return { code: -1, stdout: '', stderr: 'git-unavailable' }
  return run(cmd, ['-C', cwd, ...args], cwd)
}

const firstLine = (s) =>
  String(s ?? '').split(/\r?\n/).find((l) => l.trim() !== '') ?? ''

/** Windows 大小写不敏感路径等价判断。 */
function samePath(a, b) {
  const na = path.normalize(a).replace(/[\\/]+$/, '')
  const nb = path.normalize(b).replace(/[\\/]+$/, '')
  return process.platform === 'win32'
    ? na.toLowerCase() === nb.toLowerCase()
    : na === nb
}

/** rev-parse 输出可能相对 cwd（如 ".git"），统一解析为绝对路径。 */
const resolveFrom = (cwd, p) => (p ? path.resolve(cwd, p) : '')

/**
 * 状态快照：并行 status / rev-parse / log，linked worktree 追加 worktree list。
 * 非仓/异常统一降级 { git:false }（客户端隐藏 UI）。
 */
async function computeStatus(cwd) {
  const [st, rp, log] = await Promise.all([
    git(['--no-optional-locks', 'status', '--porcelain=v2', '--branch'], cwd),
    git(['rev-parse', '--git-dir', '--git-common-dir', 'HEAD'], cwd),
    git(['log', '-1', '--format=%H%n%h%n%s%n%cr'], cwd),
  ])
  if (st.code !== 0) {
    const notRepo = /not a git repository/i.test(st.stderr)
    return notRepo
      ? { git: false }
      : { git: false, error: firstLine(st.stderr) || `git exit ${st.code}` }
  }

  let branch = null
  let upstream = null
  let ahead = 0
  let behind = 0
  let staged = 0
  let unstaged = 0
  let untracked = 0
  for (const line of st.stdout.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      branch = line.slice('# branch.head '.length).trim()
    } else if (line.startsWith('# branch.upstream ')) {
      upstream = line.slice('# branch.upstream '.length).trim()
    } else if (line.startsWith('# branch.ab ')) {
      const m = line.match(/\+(\d+) -(\d+)/)
      if (m) {
        ahead = Number(m[1])
        behind = Number(m[2])
      }
    } else if (line.startsWith('?')) {
      untracked += 1
    } else if (/^[12u] /.test(line)) {
      const x = line[2]
      const y = line[3]
      if (x !== undefined && x !== '.') staged += 1
      if (y !== undefined && y !== '.') unstaged += 1
    }
  }
  const detached = branch === '(detached)'
  if (detached) branch = null

  // worktree 检测：--git-dir != --git-common-dir → linked worktree。
  const rpLines = rp.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
  const worktree = { linked: false }
  if (rp.code === 0 && rpLines.length >= 2) {
    const gitDir = resolveFrom(cwd, rpLines[0])
    const commonDir = resolveFrom(cwd, rpLines[1])
    if (gitDir !== '' && commonDir !== '' && !samePath(gitDir, commonDir)) {
      worktree.linked = true
      worktree.name = path.basename(gitDir)
    }
  }
  if (worktree.linked) {
    const wl = await git(['worktree', 'list', '--porcelain'], cwd)
    if (wl.code === 0) {
      worktree.list = parseWorktreeList(wl.stdout, cwd)
      if (worktree.list.length > 0) worktree.mainPath = worktree.list[0].path
    }
  }

  // HEAD：log -1 优先（带摘要），失败回退 rev-parse HEAD（空仓/detached 场景）。
  let head = null
  const logLines = log.stdout.split('\n')
  if (log.code === 0 && logLines.length >= 4) {
    head = { sha: logLines[0], short: logLines[1], subject: logLines[2], time: logLines[3] }
  } else if (rpLines.length >= 3 && /^[0-9a-f]{40}$/.test(rpLines[2])) {
    head = { sha: rpLines[2], short: rpLines[2].slice(0, 7) }
  }

  return {
    git: true,
    cwd,
    branch,
    detached,
    upstream: upstream ?? null,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    head,
    worktree,
  }
}

/** worktree list --porcelain -> [{path, head, branch, detached, current}]。 */
function parseWorktreeList(text, cwd) {
  const out = []
  for (const block of text.split(/\r?\n\s*(?:\r?\n|$)/)) {
    let wPath = ''
    let wHead = ''
    let wBranch = ''
    let wDetached = false
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) wPath = line.slice('worktree '.length).trim()
      else if (line.startsWith('HEAD ')) wHead = line.slice('HEAD '.length).trim()
      else if (line.startsWith('branch ')) wBranch = line.slice('branch '.length).replace(/^refs\/heads\//, '')
      else if (line === 'detached') wDetached = true
    }
    if (wPath === '') continue
    out.push({
      path: wPath,
      head: wHead,
      branch: wBranch || null,
      detached: wDetached,
      current: samePath(wPath, cwd),
    })
  }
  return out
}

/** "ahead 2, behind 1" / "gone" -> {ahead, behind, gone}。 */
function parseTrack(track) {
  if (track === 'gone') return { ahead: 0, behind: 0, gone: true }
  const a = track.match(/ahead (\d+)/)
  const b = track.match(/behind (\d+)/)
  return { ahead: a ? Number(a[1]) : 0, behind: b ? Number(b[1]) : 0, gone: false }
}

/**
 * 分支清单：本地（按提交时间倒序）+ 远程（排除 <remote>/HEAD 条目）。
 * current 由 %(HEAD) 的 '*' 标记；upstream:track 解析为 ahead/behind。
 */
async function computeBranches(cwd) {
  const [lb, rb] = await Promise.all([
    git(['for-each-ref', `--sort=-committerdate`, `--format=${BRANCH_REF_FORMAT}`, 'refs/heads'], cwd),
    git(['for-each-ref', `--format=${BRANCH_REF_FORMAT}`, 'refs/remotes'], cwd),
  ])
  if (lb.code !== 0) {
    const notRepo = /not a git repository/i.test(lb.stderr)
    return notRepo ? { git: false } : { git: false, error: firstLine(lb.stderr) }
  }
  const local = []
  let current = null
  for (const line of lb.stdout.split('\n')) {
    const row = parseRefLine(line)
    if (row === null) continue
    if (row.isHead) current = row.name
    local.push({ name: row.name, upstream: row.upstream || null, ...parseTrack(row.track), current: row.isHead, time: row.time, sha: row.sha })
  }
  const remote = []
  if (rb.code === 0) {
    for (const line of rb.stdout.split('\n')) {
      const row = parseRefLine(line)
      if (row === null) continue
      if (row.name.endsWith('/HEAD')) continue
      remote.push({ name: row.name, time: row.time, sha: row.sha })
    }
  }
  return { git: true, current, local, remote }
}

/** for-each-ref 一行 -> {name, upstream, track, isHead, time, sha} | null。 */
function parseRefLine(line) {
  if (line === '') return null
  const [name, upstream, track, head, time, sha] = line.split('\t')
  if (name === undefined) return null
  return {
    name: name.trim(),
    upstream: upstream ?? '',
    track: track ?? '',
    isHead: head === '*',
    time: time ?? '',
    sha: sha ?? '',
  }
}

/** TTL 缓存读取；force 跳过；set 时刷新 LRU 位次并裁剪到 CACHE_MAX。 */
async function cached(cache, ttlMs, cwd, compute, force = false) {
  const hit = cache.get(cwd)
  const now = Date.now()
  if (!force && hit && now - hit.at < ttlMs) return hit.value
  const value = await compute(cwd)
  cache.delete(cwd)
  cache.set(cwd, { at: Date.now(), value })
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return value
}

/** per-cwd 互斥：同一工作区的切换串行执行。 */
async function withCwdLock(cwd, fn) {
  while (switchLocks.has(cwd)) {
    await switchLocks.get(cwd).catch(() => {})
  }
  const p = fn()
  switchLocks.set(cwd, p)
  try {
    return await p
  } finally {
    switchLocks.delete(cwd)
  }
}

/** ref 名白名单：分支名常见字符集，显式排除危险形态。 */
function isValidRefName(name) {
  return (
    typeof name === 'string' &&
    name !== '' &&
    /^[A-Za-z0-9._/-]+$/.test(name) &&
    !name.includes('..') &&
    !name.startsWith('-') &&
    !name.startsWith('/') &&
    !name.endsWith('/') &&
    !name.endsWith('.') &&
    !name.endsWith('.lock')
  )
}

/**
 * 切换/新建分支。switch 模式 ref 必须命中（强制刷新的）分支清单；
 * create 模式经 check-ref-format --branch 权威校验。错误回传 git stderr 首行。
 */
async function doSwitch(cwd, body) {
  const mode = body?.mode
  if (mode !== 'switch' && mode !== 'create') {
    return { ok: false, error: 'invalid mode', code: 400 }
  }
  const ref = String(body?.ref ?? '')
  if (!isValidRefName(ref)) {
    return { ok: false, error: 'invalid ref name', code: 400 }
  }
  let result
  if (mode === 'switch') {
    const list = await cached(branchesCache, BRANCHES_TTL_MS, cwd, computeBranches, true)
    if (list.git !== true) {
      return { ok: false, error: 'not a git repository', code: 400 }
    }
    const known =
      list.local.some((b) => b.name === ref) ||
      list.remote.some((b) => b.name === ref)
    if (!known) {
      return { ok: false, error: `unknown branch: ${ref}`, code: 400 }
    }
    result = await git(['switch', ref], cwd)
  } else {
    const check = await git(['check-ref-format', '--branch', ref], cwd)
    if (check.code !== 0) {
      return { ok: false, error: firstLine(check.stderr) || 'invalid branch name', code: 400 }
    }
    const args = ['switch', '-c', ref]
    const startPoint = String(body?.startPoint ?? '')
    if (startPoint !== '') {
      if (!isValidRefName(startPoint)) {
        return { ok: false, error: 'invalid start point', code: 400 }
      }
      args.push(startPoint)
    }
    result = await git(args, cwd)
  }
  if (result.code === 0) {
    statusCache.delete(cwd)
    branchesCache.delete(cwd)
    const status = await computeStatus(cwd)
    statusCache.delete(cwd)
    statusCache.set(cwd, { at: Date.now(), value: status })
    return { ok: true, status }
  }
  return { ok: false, error: firstLine(result.stderr) || `git exit ${result.code}` }
}

/** 读 POST body（JSON，上限 BODY_LIMIT）。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (d) => {
      size += d.length
      if (size > BODY_LIMIT) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(d)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text === '' ? {} : JSON.parse(text))
      } catch (err) {
        reject(new Error('invalid json body'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * 插件主体：注册 status/branches/switch 三条路由；dispose 时全部卸载。
 * @param ctx - host cordis context。
 */
export function apply(ctx) {
  ctx.effect(() => {
    const json = (res, code, value) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(value))
    }
    const sessionCwd = (id) => {
      const session = ctx.sessions?.get?.(id)
      return session?.header?.cwd ?? null
    }
    const guard = async (res, fn) => {
      try {
        await fn()
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        json(res, 500, { error: message })
      }
    }
    const sessionParam = (req) => {
      const url = new URL(req.url ?? '/', 'http://dsh.internal')
      return url.searchParams.get('session') ?? ''
    }

    const disposeStatus = ctx.webServer.register({
      kind: 'exact',
      path: STATUS_PATH,
      handler: (req, res) =>
        guard(res, async () => {
          if (req.method !== 'GET') {
            json(res, 405, { error: 'GET only' })
            return
          }
          const cwd = sessionCwd(sessionParam(req))
          if (cwd === null) {
            json(res, 404, { error: 'unknown session' })
            return
          }
          json(res, 200, await cached(statusCache, STATUS_TTL_MS, cwd, computeStatus))
        }),
    })

    const disposeBranches = ctx.webServer.register({
      kind: 'exact',
      path: BRANCHES_PATH,
      handler: (req, res) =>
        guard(res, async () => {
          if (req.method !== 'GET') {
            json(res, 405, { error: 'GET only' })
            return
          }
          const cwd = sessionCwd(sessionParam(req))
          if (cwd === null) {
            json(res, 404, { error: 'unknown session' })
            return
          }
          json(res, 200, await cached(branchesCache, BRANCHES_TTL_MS, cwd, computeBranches))
        }),
    })

    const disposeSwitch = ctx.webServer.register({
      kind: 'exact',
      path: SWITCH_PATH,
      handler: (req, res) =>
        guard(res, async () => {
          if (req.method !== 'POST') {
            json(res, 405, { error: 'POST only' })
            return
          }
          // CSRF 加固：真实客户端固定发 application/json（非简单请求，跨站
          // 会被预检拦下）；text/plain 等简单请求体的跨站投递在这里拒绝。
          const contentType = String(req.headers['content-type'] ?? '')
          if (!contentType.toLowerCase().startsWith('application/json')) {
            json(res, 415, { error: 'content-type must be application/json' })
            return
          }
          let body
          try {
            body = await readBody(req)
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            json(res, 400, { error: message })
            return
          }
          const cwd = sessionCwd(String(body?.session ?? ''))
          if (cwd === null) {
            json(res, 404, { error: 'unknown session' })
            return
          }
          const result = await withCwdLock(cwd, () => doSwitch(cwd, body))
          json(res, result.code ?? 200, result)
        }),
    })

    return () => {
      disposeStatus()
      disposeBranches()
      disposeSwitch()
    }
  }, 'git-status: routes')
}

/** 仅供开发期自检（dev_stage 单测）：内部纯函数直通。 */
export const __test = { computeStatus, computeBranches, doSwitch, parseTrack, parseWorktreeList }
