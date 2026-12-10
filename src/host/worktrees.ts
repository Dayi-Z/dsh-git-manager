/**
 * dsh-git-manager — Agent Team 的 worktree 隔离层。
 *
 * 官方 Team 任务板没有任何磁盘隔离：多个成员同一个仓库、同一个分支，改同一批
 * 文件时只能靠 writeScope 提示调和。这里为「一个任务」派生一份独立的
 * `git worktree` + 独立分支，让成员在各自目录里改，互不覆盖；任务完成后由
 * Lead 决定合并（走 git 本身的 merge / PR 流程）。
 *
 * 目录放在 `<repo>/.agents/worktrees/task-<seq>`——在仓库内部，DSH 的 workspace
 * 边界内文件工具与 git 都能正常访问；同时把 `.agents/` 写进
 * `.git/info/exclude`（本地排除，不改动被跟踪的 .gitignore），主工作区的
 * `git status` 不会被这些派生目录污染。
 *
 * 台账：~/.dsh/storages/dsh-git-manager/worktrees.json（不写项目源码目录）。
 * @module dsh-git-manager/host/worktrees
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { GitService } from './git-service.ts'
import { gitRootOf } from './git-root.ts'
import type { GitError } from '../core/types.ts'

/** 台账里的一条任务 worktree。 */
export interface StoredWorktree {
  taskId: string
  /** 所属 Team 根会话（解析 <repo>/<taskId> 时优先按它匹配）。 */
  rootId: string | null
  /** 主仓库根（worktree 是由它派生的）。 */
  repo: string
  /** worktree 的绝对路径。 */
  path: string
  branch: string
  subject: string
  /** 派生基线（分支名或提交 sha）。 */
  base: string
  /** 同一仓库内的序号，用于目录/分支命名。 */
  seq: number
  createdAt: number
}

/** 对外视图：台账条目 + 磁盘现状。 */
export interface WorktreeView extends StoredWorktree {
  /** 目录还在（可能被手动删过）。 */
  exists: boolean
  /** 未提交改动文件数（目录不存在时为 null）。 */
  changedFiles: number | null
  /** 该 worktree 当前所在分支（与台账不一致时提示漂移）。 */
  current: string | null
}

export interface CreateWorktreeOptions {
  /** 仓库内任意路径（仓库根或子目录）。 */
  path: string
  taskId: string
  subject?: string
  /** 基线分支/sha，缺省取仓库当前分支。 */
  base?: string
  rootId?: string | null
}

export interface RemoveWorktreeOptions {
  /** 目录有未提交改动时也强删。 */
  force?: boolean
  /** 顺手删掉派生分支（只在该分支未被别处检出时生效）。 */
  deleteBranch?: boolean
}

const STORAGE_DIR = join(homedir(), '.dsh', 'storages', 'dsh-git-manager')
const STORE_FILE = join(STORAGE_DIR, 'worktrees.json')
/** 派生目录相对仓库根的位置。 */
const WORKTREE_DIR = join('.agents', 'worktrees')

let cache: StoredWorktree[] | null = null

function readStore(): StoredWorktree[] {
  if (cache !== null) return cache
  try {
    if (!existsSync(STORE_FILE)) { cache = []; return cache }
    const text = readFileSync(STORE_FILE, 'utf8').replace(/^\uFEFF/, '')
    const raw = JSON.parse(text) as unknown
    cache = Array.isArray(raw)
      ? (raw as Array<Record<string, unknown>>)
          .filter((r) => typeof r.taskId === 'string' && typeof r.repo === 'string' && typeof r.path === 'string' && typeof r.branch === 'string')
          .map((r) => ({
            taskId: r.taskId as string,
            rootId: typeof r.rootId === 'string' ? r.rootId : null,
            repo: r.repo as string,
            path: r.path as string,
            branch: r.branch as string,
            subject: typeof r.subject === 'string' ? r.subject : '',
            base: typeof r.base === 'string' ? r.base : '',
            seq: typeof r.seq === 'number' ? r.seq : 1,
            createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
          }))
      : []
  } catch {
    cache = []
  }
  return cache!
}

function persist(): void {
  try {
    mkdirSync(STORAGE_DIR, { recursive: true })
    const tmp = STORE_FILE + '.tmp'
    writeFileSync(tmp, JSON.stringify(readStore(), null, 2), 'utf8')
    renameSync(tmp, STORE_FILE)
  } catch { /* best effort */ }
}

function samePath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase()
}

function gitFailure(message: string): Error {
  const error: GitError = { code: 'worktree-failed', message }
  return Object.assign(new Error(message), { gitError: error })
}

/** 分支名用的 slug：小写、非字母数字折成 `-`、最长 28 字符。 */
function slugOf(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
    .replace(/-+$/g, '')
  return slug === '' ? 'task' : slug
}

export function listWorktrees(): StoredWorktree[] {
  return readStore().map((entry) => ({ ...entry }))
}

/** 按任务找台账条目；给了 rootId 时优先精确匹配。 */
export function findWorktree(taskId: string, rootId?: string | null): StoredWorktree | undefined {
  const entries = readStore()
  if (rootId !== undefined && rootId !== null) {
    const exact = entries.find((e) => e.taskId === taskId && e.rootId === rootId)
    if (exact !== undefined) return { ...exact }
  }
  const loose = entries.find((e) => e.taskId === taskId)
  return loose === undefined ? undefined : { ...loose }
}

/** 补齐磁盘现状（目录是否还在 / 未提交改动数 / 当前分支）。 */
export async function worktreeView(service: GitService, entry: StoredWorktree): Promise<WorktreeView> {
  if (!existsSync(entry.path)) return { ...entry, exists: false, changedFiles: null, current: null }
  let changedFiles: number | null = null
  let current: string | null = null
  try {
    const probe = await service.probeChanges(entry.path)
    changedFiles = probe.files.length
    current = probe.branch === '' ? null : probe.branch
  } catch { /* 探测失败不打断列表 */ }
  return { ...entry, exists: true, changedFiles, current }
}

export async function listWorktreeViews(service: GitService, filter?: { repo?: string; rootId?: string }): Promise<WorktreeView[]> {
  const entries = readStore().filter((entry) => {
    if (filter?.repo !== undefined && !samePath(entry.repo, filter.repo)) return false
    if (filter?.rootId !== undefined && entry.rootId !== filter.rootId) return false
    return true
  })
  return await Promise.all(entries.map(async (entry) => await worktreeView(service, entry)))
}

/** 把 `.agents/` 写进仓库本地的 info/exclude（幂等、失败不影响派生）。 */
async function ensureExcluded(service: GitService, repo: string): Promise<void> {
  try {
    const run = await service.runRaw(['rev-parse', '--git-path', 'info/exclude'], repo)
    if (run.exitCode !== 0) return
    const target = resolve(repo, run.stdout.trim())
    mkdirSync(dirname(target), { recursive: true })
    const existing = existsSync(target) ? readFileSync(target, 'utf8') : ''
    if (/^\.agents\/?$/m.test(existing)) return
    const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'
    writeFileSync(target, `${existing}${separator}.agents/\n`, 'utf8')
  } catch { /* 排除信息只是卫生项，失败不阻塞 */ }
}

/**
 * 为一个任务派生 worktree + 分支。已存在（目录和台账都在）时直接返回现状。
 */
export async function createWorktree(service: GitService, options: CreateWorktreeOptions): Promise<WorktreeView> {
  const taskId = options.taskId.trim()
  if (taskId === '') throw gitFailure('taskId is required')
  const repo = gitRootOf(options.path)
  if (repo === null) throw gitFailure(`not a git repository: ${options.path}`)

  const existing = findWorktree(taskId, options.rootId ?? null)
  if (existing !== undefined && samePath(existing.repo, repo) && existsSync(existing.path)) {
    return await worktreeView(service, existing)
  }

  const requestedBase = (options.base ?? '').trim()
  const base = requestedBase !== '' ? requestedBase : (await service.currentBranch(repo)) || 'HEAD'
  const subject = (options.subject ?? '').trim()
  const slug = slugOf(subject)

  const siblings = readStore().filter((entry) => samePath(entry.repo, repo))
  let seq = siblings.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1
  let branch = ''
  let dir = ''
  // 目录被占 / 分支已存在时顺延序号，最多试 30 次。
  for (let attempt = 0; attempt < 30; attempt++) {
    branch = `team/task-${seq}-${slug}`
    dir = join(repo, WORKTREE_DIR, `task-${seq}`)
    const takenDir = existsSync(dir)
    const takenBranch = (await service.runRaw(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repo)).exitCode === 0
    if (!takenDir && !takenBranch) break
    seq += 1
  }

  mkdirSync(dirname(dir), { recursive: true })
  await ensureExcluded(service, repo)
  const add = await service.runRaw(['worktree', 'add', '-b', branch, dir, base], repo)
  if (add.exitCode !== 0) {
    const detail = (add.stderr || add.stdout).trim() || `git worktree add exited with ${add.exitCode}`
    throw gitFailure(detail)
  }

  const entry: StoredWorktree = {
    taskId,
    rootId: options.rootId ?? null,
    repo,
    path: dir,
    branch,
    subject,
    base,
    seq,
    createdAt: Date.now(),
  }
  cache = [...readStore().filter((e) => !(e.taskId === taskId && e.rootId === entry.rootId)), entry]
  persist()
  return await worktreeView(service, entry)
}

/**
 * 移除任务 worktree（先普通删除，失败且 force 时强删），可选删派生分支。
 * 台账条目无论磁盘是否还在都会被清掉。
 */
export async function removeWorktree(
  service: GitService,
  ref: { taskId: string; rootId?: string | null },
  options?: RemoveWorktreeOptions,
): Promise<{ removed: boolean; branchDeleted: boolean; path: string }> {
  const entry = findWorktree(ref.taskId, ref.rootId ?? null)
  if (entry === undefined) throw gitFailure(`no worktree is registered for task ${ref.taskId}`)

  if (existsSync(entry.path)) {
    let run = await service.runRaw(['worktree', 'remove', entry.path], entry.repo)
    if (run.exitCode !== 0 && options?.force === true) {
      run = await service.runRaw(['worktree', 'remove', '--force', entry.path], entry.repo)
    }
    if (run.exitCode !== 0) {
      const detail = (run.stderr || run.stdout).trim() || `git worktree remove exited with ${run.exitCode}`
      throw gitFailure(detail)
    }
  }
  await service.runRaw(['worktree', 'prune'], entry.repo)

  // 顺手收掉空的 <repo>/.agents/worktrees 与 .agents（非空会抛错，忽略）。
  try {
    const parent = dirname(entry.path)
    rmdirSync(parent)
    rmdirSync(dirname(parent))
  } catch { /* 还有别的任务在用，留着 */ }

  let branchDeleted = false
  if (options?.deleteBranch === true) {
    const del = await service.runRaw(['branch', '-D', entry.branch], entry.repo)
    branchDeleted = del.exitCode === 0
  }

  cache = readStore().filter((e) => !(e.taskId === entry.taskId && e.rootId === entry.rootId && samePath(e.path, entry.path)))
  persist()
  return { removed: true, branchDeleted, path: entry.path }
}

/** 直接按路径删除（面板手动清理残留目录时用；找不到台账就只 prune）。 */
export async function removeWorktreeByPath(service: GitService, path: string, options?: RemoveWorktreeOptions): Promise<boolean> {
  const entry = readStore().find((e) => samePath(e.path, path))
  if (entry === undefined) return false
  await removeWorktree(service, { taskId: entry.taskId, rootId: entry.rootId }, options)
  return true
}
