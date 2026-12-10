/**
 * dsh-git-manager — Agent Team × Git 聚合视图。
 *
 * 官方的 Team 任务板只回答「谁在做什么」，不回答「做在哪个分支、改到了哪些文件、
 * 有没有越过自己声明的写范围」。这里把 `ctx.agentTeams` 的任务板与每个成员此刻的
 * git 落点（仓库 / 分支 / 未提交改动）拼到一起，供面板「团队」页签只读展示。
 *
 * 只读：不改任务、不改工作区，任何异常都退化为该行信息缺失，绝不影响 git 操作。
 * @module dsh-git-manager/host/team
 */

import type { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { gitRootOf } from './git-root.ts'
import type { GitService } from './git-service.ts'
import { findWorktree } from './worktrees.ts'

/** 团队任务的 git 落点。 */
export interface TeamTaskRow {
  id: string
  subject: string
  description: string
  status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  ownerId?: string
  ownerName?: string
  blockedBy: string[]
  writeScopes: string[]
  /** 任务就绪（pending 且依赖全部完成）。 */
  ready: boolean
  /** 官方给出的写范围重叠提示（advisory）。 */
  writeScopeWarnings: string[]
  /** 声明写范围与实际未提交改动的交集——越界/重叠预警的原料。 */
  scopeHits: string[]
  /** owner 此刻所在的仓库根 / 分支 / 未提交改动文件数。 */
  repo: string | null
  branch: string | null
  changedFiles: number
  /** 该任务派生的 worktree（没有则为 null）。 */
  worktree: TeamTaskWorktree | null
  /** owner 是否仍在线（未释放）。 */
  live: boolean
}

/** 任务级 worktree 现状。 */
export interface TeamTaskWorktree {
  path: string
  /** 派生时创建的分支（台账）。 */
  branch: string
  /** 目录是否还在。 */
  exists: boolean
  /** worktree 当前检出的分支（漂移时与 branch 不同）。 */
  current: string | null
  changedFiles: number
}

/** 团队成员（根会话树里的在线 agent）。 */
export interface TeamMemberRow {
  id: string
  /** 该成员在任务板上被记录的名字（若认领过任务）。 */
  name?: string
  cwd: string | null
  repo: string | null
  branch: string | null
  changedFiles: number
  /** 是否为这棵树的根（Team Lead）。 */
  root: boolean
}

/** 一个 Team 根会话的完整切片。 */
export interface TeamBoard {
  rootId: string
  cwd: string | null
  repo: string | null
  branch: string | null
  enabled: boolean
  tasks: TeamTaskRow[]
  members: TeamMemberRow[]
  /** 任务板投影故障（任务读取被拒时官方的 failure 文案）。 */
  failure?: string
}

/** 跨任务的实际改动冲突：同一文件被多个进行中任务的成员碰到。 */
export interface TeamOverlap {
  file: string
  tasks: string[]
}

export interface TeamView {
  /** 宿主是否装配了 agentTeams / agents 服务。 */
  available: boolean
  /** 是否至少有一个会话开着 Team 模式。 */
  anyEnabled: boolean
  boards: TeamBoard[]
  overlaps: TeamOverlap[]
  /** 面板当前路径的兜底上下文（没有 Team 时也有东西可看）。 */
  focus: { path: string; repo: string | null; branch: string | null; changedFiles: number } | null
  /** 采集耗时（毫秒），面板用来提示轮询压力。 */
  ms: number
}

/** `ctx.agentTeams` 我们真正用到的那一点。 */
interface TeamServiceLike {
  isEnabled(caller: unknown): boolean
  listTasks(caller: unknown): TeamTaskViewLike[]
}

interface TeamTaskViewLike {
  id: string
  revision: number
  subject: string
  description: string
  status: TeamTaskRow['status']
  blockedBy: string[]
  writeScopes: string[]
  ownerId?: string
  ownerName?: string
  ready: boolean
  writeScopeWarnings: string[]
}

interface LiveAgentLike {
  id: string
  session: { header: { id: string; cwd?: string; origin?: string } }
}

interface AgentsLike {
  list(): LiveAgentLike[]
}

interface SubagentsLike {
  rootOf(caller: unknown): unknown
}

/** 一次文件探测结果（仓库根 + 分支 + 未提交改动文件）。 */
interface Probe {
  repo: string | null
  branch: string | null
  files: string[]
}

/** 探测缓存时间：面板轮询时避免每个成员都反复 spawn git。 */
const PROBE_TTL_MS = 3000
const probeCache = new Map<string, { at: number; value: Probe }>()

/** 规范化成 posix 相对路径，供写范围匹配。 */
function norm(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '')
}

/** 声明写范围是否覆盖某个改动文件（目录范围按前缀认，`*` 之前按字面前缀）。 */
function scopeCovers(scope: string, file: string): boolean {
  const s = norm(scope).replace(/\/+$/, '')
  const f = norm(file)
  if (s === '' || s === '.') return true
  if (s === f) return true
  if (f.startsWith(`${s}/`)) return true
  const star = s.indexOf('*')
  return star > 0 && f.startsWith(s.slice(0, star))
}

async function probe(service: GitService, dir: string | null): Promise<Probe> {
  if (dir === null) return { repo: null, branch: null, files: [] }
  const cacheKey = dir.toLowerCase()
  const hit = probeCache.get(cacheKey)
  if (hit !== undefined && Date.now() - hit.at < PROBE_TTL_MS) return hit.value
  const repo = gitRootOf(dir)
  let value: Probe = { repo, branch: null, files: [] }
  if (repo !== null) {
    try {
      const changes = await service.probeChanges(dir)
      value = { repo, branch: changes.branch === '' ? null : changes.branch, files: changes.files }
    } catch { /* 探测失败就当没有改动，不打断采集 */ }
  }
  probeCache.set(cacheKey, { at: Date.now(), value })
  return value
}

function safeAgents(agents: AgentsLike): LiveAgentLike[] {
  try { return agents.list() } catch { return [] }
}

/**
 * 采集一次团队视图。
 * @param ctx - 宿主上下文（服务按需 `ctx.get`，没装配也不报错）
 * @param service - git 服务（复用托管子进程，不再另起 git 调用）
 * @param focusPath - 面板当前路径，用它的仓库/分支兜底
 */
export async function collectTeam(ctx: Context, service: GitService, focusPath: string | null): Promise<TeamView> {
  const started = Date.now()
  const teamSvc = ctx.get('agentTeams') as TeamServiceLike | undefined
  const agents = ctx.get('agents') as AgentsLike | undefined
  const subagents = ctx.get('subagents') as SubagentsLike | undefined

  const focusProbe = await probe(service, focusPath)
  const focus: TeamView['focus'] = focusPath === null
    ? null
    : { path: focusPath, repo: focusProbe.repo, branch: focusProbe.branch, changedFiles: focusProbe.files.length }

  if (teamSvc === undefined || agents === undefined) {
    return { available: false, anyEnabled: false, boards: [], overlaps: [], focus, ms: Date.now() - started }
  }

  // 按根会话分组在线 agent。rootOf 缺失时把自己当根。
  const groups = new Map<string, { root: LiveAgentLike; members: LiveAgentLike[] }>()
  for (const agent of safeAgents(agents)) {
    let root: LiveAgentLike = agent
    try {
      const resolved = subagents?.rootOf(agent) as LiveAgentLike | undefined
      if (resolved !== undefined && resolved !== null && typeof resolved.id === 'string') root = resolved
    } catch { /* 解析失败按自身为根 */ }
    const bucket = groups.get(root.id)
    if (bucket === undefined) groups.set(root.id, { root, members: [agent] })
    else bucket.members.push(agent)
  }

  const boards: TeamBoard[] = []
  /** 成员 → 探测结果，跨板共用于改动冲突统计。 */
  const probeByAgent = new Map<string, Probe>()

  for (const { root, members } of groups.values()) {
    let enabled = false
    try { enabled = teamSvc.isEnabled(root) } catch { enabled = false }
    if (!enabled) continue

    let rawTasks: TeamTaskViewLike[] = []
    let failure: string | undefined
    try {
      rawTasks = teamSvc.listTasks(root)
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      rawTasks = []
    }

    const rootCwd = root.session.header.cwd ?? null
    const rootProbe = await probe(service, rootCwd)

    const memberRows: TeamMemberRow[] = []
    for (const agent of members) {
      const cwd = agent.session.header.cwd ?? null
      const p = await probe(service, cwd)
      probeByAgent.set(agent.id, p)
      const named = rawTasks.find((task) => task.ownerId === agent.id)?.ownerName
      memberRows.push({
        id: agent.id,
        ...(named === undefined ? {} : { name: named }),
        cwd,
        repo: p.repo,
        branch: p.branch,
        changedFiles: p.files.length,
        root: agent.id === root.id,
      })
    }

    const tasks: TeamTaskRow[] = rawTasks.map((task) => {
      const p = task.ownerId === undefined ? undefined : probeByAgent.get(task.ownerId)
      const files = p?.files ?? []
      const scopeHits = task.writeScopes.length === 0
        ? []
        : files.filter((file) => task.writeScopes.some((scope) => scopeCovers(scope, file)))
      return {
        id: task.id,
        subject: task.subject,
        description: task.description,
        status: task.status,
        ...(task.ownerId === undefined ? {} : { ownerId: task.ownerId }),
        ...(task.ownerName === undefined ? {} : { ownerName: task.ownerName }),
        blockedBy: task.blockedBy,
        writeScopes: task.writeScopes,
        ready: task.ready,
        writeScopeWarnings: task.writeScopeWarnings,
        scopeHits,
        repo: p?.repo ?? null,
        branch: p?.branch ?? null,
        changedFiles: files.length,
        worktree: null,
        live: task.ownerId !== undefined && members.some((agent) => agent.id === task.ownerId),
      }
    })

    // 任务级隔离：把派生过的 worktree 现状拼到任务行上（台账 + 磁盘实测）。
    for (const task of tasks) {
      const entry = findWorktree(task.id, root.id)
      if (entry === undefined) continue
      const exists = existsSync(entry.path)
      let changedFiles = 0
      let current: string | null = null
      if (exists) {
        const p = await probe(service, entry.path)
        changedFiles = p.files.length
        current = p.branch
      }
      task.worktree = { path: entry.path, branch: entry.branch, exists, current, changedFiles }
    }

    boards.push({
      rootId: root.id,
      cwd: rootCwd,
      repo: rootProbe.repo,
      branch: rootProbe.branch,
      enabled,
      tasks,
      members: memberRows,
      ...(failure === undefined ? {} : { failure }),
    })
  }

  // 实际改动冲突：同一仓库的同一文件被多个进行中任务的成员改到（官方写范围只是
  // 提示，真正会互相覆盖的是这里的交集）。
  const fileOwners = new Map<string, { repo: string; tasks: string[]; names: string[] }>()
  for (const board of boards) {
    for (const task of board.tasks) {
      if (task.status !== 'in_progress' && task.status !== 'pending') continue
      if (task.ownerId === undefined) continue
      const p = probeByAgent.get(task.ownerId)
      if (p === undefined || p.repo === null) continue
      for (const file of p.files) {
        if (task.scopeHits.length > 0 && !task.scopeHits.includes(file)) continue
        const key = `${p.repo.toLowerCase()}|${norm(file)}`
        const entry = fileOwners.get(key)
        const label = task.ownerName ?? task.id
        if (entry === undefined) fileOwners.set(key, { repo: p.repo, tasks: [task.id], names: [label] })
        else if (!entry.tasks.includes(task.id)) { entry.tasks.push(task.id); entry.names.push(label) }
      }
    }
  }
  const overlaps: TeamOverlap[] = []
  for (const [key, entry] of fileOwners) {
    if (entry.tasks.length < 2) continue
    overlaps.push({ file: `${entry.repo.replace(/\\/g, '/')}/${key.split('|')[1]}`, tasks: entry.names })
  }

  return {
    available: true,
    anyEnabled: boards.length > 0,
    boards,
    overlaps,
    focus,
    ms: Date.now() - started,
  }
}
