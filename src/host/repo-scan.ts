/**
 * dsh-git-manager — 本地仓库扫描：把**容器目录**里的 git 仓库一次性找出来。
 *
 * 分工：git-root 回答"这条路径属于哪个仓库"（向上找 .git），这里回答"这个
 * 目录下面有哪些仓库"（向下扫）。会话 cwd 常常是容器（D:\Harness 里并排放着
 * 十几个独立仓库），只看向上关系时下拉框里永远只有一个容器，看不见真正在改的
 * 那些仓库。上限（深度 / 目录数 / 仓库数）保证扫描不会卡住宿主。
 * @module dsh-git-manager/host/repo-scan
 */

import { existsSync, readdirSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'

/** 默认向下扫几层：够到 monorepo 子仓库，又不至于翻整个磁盘。 */
export const SCAN_DEPTH = 3
/** 目录访问上限（超大目录树时提前收工）。 */
const MAX_DIRS = 6000
/** 单次扫描收录的仓库上限。 */
const MAX_REPOS = 300

/** 永远不进入的目录名（依赖 / 构建产物 / 系统目录），全小写比较。 */
const SKIP = new Set([
  'node_modules', 'bower_components', 'vendor', 'dist', 'build', 'out', 'target',
  'coverage', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache',
  'venv', '.venv', 'env', '__pycache__', '.mypy_cache', '.pytest_cache', '.tox',
  'bin', 'obj', 'packages', 'windows', 'program files', 'program files (x86)',
  'programdata', 'appdata', '$recycle.bin', 'system volume information',
])

/**
 * 扫描 `root` 下（含 `root` 自身）的 git 仓库根，最多 `depth` 层。
 *
 * 命中仓库后仍然继续下探：`D:\Harness` 自己是仓库，同时又是十几个独立仓库的
 * 父目录——在第一个 .git 处停下会把它们全挡在门外。
 */
export function scanRepos(root: string, depth = SCAN_DEPTH): string[] {
  const found: string[] = []
  let visited = 0

  const walk = (dir: string, level: number): void => {
    if (visited >= MAX_DIRS || found.length >= MAX_REPOS) return
    visited += 1
    if (existsSync(join(dir, '.git'))) found.push(dir)
    if (level >= depth) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as Dirent[]
    } catch {
      return // 权限不足 / 目录消失：跳过即可
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = entry.name
      // 隐藏目录（.git / .venv / .dsh …）与已知重目录一律不进。
      if (name.startsWith('.') || SKIP.has(name.toLowerCase())) continue
      walk(join(dir, name), level + 1)
    }
  }

  if (existsSync(root)) walk(root, 0)
  return found
}
