// lib/check.mjs — dsh-bundle-dedup-guard 核心检查（零第三方依赖，仅 node 内置模块）
//
// 背景（2026-08-18 事故，见 docs/KNOWN-ISSUE-bundle-duplicate.md）：
//   profile 的 dsh.profile.bundles 列表里同时列出聚合包（如 @linxin666/dsh-web-ui-all，
//   其 cordis.patch.yml 一次性 insert 全部子插件条目）和它的子插件（每个子插件自带
//   cordis.patch.yml 再 insert 同一 id）时，loader 组装插件树会对同一 loader 条目 id
//   收到两次 insert：cordis-plugin-include 的 applyEntryPatches 只平铺累加不去重，
//   cordis-plugin-loader 的 EntryGroup.update 按 id 去重、见重复直接抛
//   `duplicate loader entry id: <id>` → 启动崩溃（报错的是第一个被撞上的 id，
//   实际后面还有一串）。
//
// 本模块复刻这套“平铺累加 + 按 id 去重”的语义，逐 bundle 解析其 cordis.patch.yml 的
// insert id，报告重复来源与修复指引。只读诊断：绝不修改任何 profile / bundle 文件。

import { readFileSync, readdirSync, statSync, watch } from 'node:fs'
import { readFile, readdir, stat, mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkSiteHealth } from './site-health.mjs'

// ---------------------------------------------------------------------------
// 路径与清单读取
// ---------------------------------------------------------------------------

/** DSH_HOME 解析：$DSH_HOME（空白视为未设置）→ ~/.dsh，与 @deepseek-ai/dsh-home-paths 一致。 */
export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (fromEnv !== undefined && fromEnv.trim().length > 0) return resolve(fromEnv)
  return join(homedir(), '.dsh')
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

/**
 * 枚举 $DSH_HOME/profiles 下带 dsh.profile 段的 profile 目录名（如 'web'）。
 */
export async function listProfiles(home) {
  const root = join(home, 'profiles')
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const names = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const manifest = await readJson(join(root, entry.name, 'package.json'))
      if (manifest?.dsh?.profile) names.push(entry.name)
    } catch {
      // 无 package.json 或损坏：跳过（不误报）
    }
  }
  return names.sort()
}

/** 同步版 profile 目录枚举（供文件监听用）。 */
export function listProfilesSync(home) {
  const root = join(home, 'profiles')
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const names = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const manifest = JSON.parse(readFileSync(join(root, entry.name, 'package.json'), 'utf8'))
      if (manifest?.dsh?.profile) names.push(entry.name)
    } catch {
      // 跳过
    }
  }
  return names.sort()
}

/**
 * 解析一个 bundle 包目录，模拟 loader 的双锚点解析：
 *   1. profileDir/node_modules/<name>（pnpm 为 link:/npm 依赖创建的符号链接/真实目录）
 *   2. $DSH_HOME/profiles/node_modules/<name>（扁平回退，junction 到 dsh 安装内的包）
 *   3. 以 profile 目录为 base 的 Node 标准解析（覆盖安装锚点的其余可达包）
 * 返回包目录绝对路径，解析不到返回 null。
 */
export function resolveBundleDir(profileDir, home, name) {
  const candidates = [
    join(profileDir, 'node_modules', name),
    join(home, 'profiles', 'node_modules', name),
  ]
  for (const dir of candidates) {
    try {
      if (statSync(join(dir, 'package.json')).isFile()) return dir
    } catch {
      // 继续下一个锚点
    }
  }
  try {
    const req = createRequire(pathToFileURL(join(profileDir, 'package.json')).href)
    for (const spec of [`${name}/package.json`, name]) {
      try {
        return dirname(req.resolve(spec))
      } catch {
        // 尝试下一个 spec
      }
    }
  } catch {
    // 忽略
  }
  return null
}

// ---------------------------------------------------------------------------
// cordis.patch.yml 的 insert id 提取（YAML 子集解析）
// ---------------------------------------------------------------------------

function unquote(value) {
  return value.trim().replace(/^['"]|['"]$/g, '')
}

/**
 * 从 patch 文本提取所有 insert 块里的条目 id。
 * patch 文件是机器生成的严格 YAML 子集，形态为顶层列表项 `- insert:` 后跟
 * 缩进的 `- id: X` / `  name: Y`；也可能存在 group/delete/replace 等其它操作，
 * 本函数只关心 insert 的 id（重复崩溃的来源就是同一 id 被多次 insert）。
 * 返回 { ids, parseWarning }；遇到未知形态不抛错，只记 parseWarning。
 */
export function extractInsertIds(patchText) {
  const ids = []
  let parseWarning = null
  let inInsert = false
  let insertIndent = -1
  let sawList = false
  for (const line of patchText.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    const item = /^-\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed)
    if (!item) continue
    sawList = true
    const key = item[1]
    const value = item[2]
    if (key === 'insert') {
      inInsert = true
      insertIndent = indent
      continue
    }
    // 同一/更浅缩进处出现其它条目（顶层行补丁，如 replace/disable 的 `- id: X`、
    // delete/replace/group/config…）先结束当前 insert 块——顶层 `- id: X` 是
    // “按 id 覆盖已有行”的补丁，不是 insert，收集它会误报重复
    if (inInsert && indent <= insertIndent) inInsert = false
    if (inInsert && key === 'id') {
      ids.push(unquote(value))
    }
  }
  if (!sawList) parseWarning = 'patch 文件里没有识别到任何列表项，格式可能超出本插件支持的子集'
  return { ids, parseWarning }
}

// ---------------------------------------------------------------------------
// 核心检查
// ---------------------------------------------------------------------------

/**
 * 收集一个 profile 的全部 insert id 来源，并找出重复。
 * 复刻 loader 语义：按 bundles 顺序平铺累加各 bundle patch 的 insert id，
 * 最后追加 profile 自己的 cordis.patch.yml 用户层；同一 id 出现 >1 次即重复
 * （EntryGroup.update 会在启动时对它抛 `duplicate loader entry id`）。
 */
export async function checkProfile({ home, profileDir, manifestOverridePath }) {
  const manifestPath = manifestOverridePath ?? join(profileDir, 'package.json')
  const manifest = await readJson(manifestPath)
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) {
    throw new Error(`${manifestPath} 缺少 dsh.profile.bundles 数组，不是有效的 profile 清单`)
  }

  const resolvedBundles = []
  const unresolvedBundles = []
  const bundlesWithoutPatch = []
  const sources = new Map() // id -> [{ kind, name, patchPath }]

  const addSource = (id, source) => {
    const list = sources.get(id) ?? []
    list.push(source)
    sources.set(id, list)
  }

  for (const name of bundles) {
    const pkgDir = resolveBundleDir(profileDir, home, name)
    if (!pkgDir) {
      unresolvedBundles.push(name)
      continue
    }
    let pkg
    try {
      pkg = await readJson(join(pkgDir, 'package.json'))
    } catch {
      unresolvedBundles.push(name)
      continue
    }
    const patchRel = pkg?.dsh?.bundle?.patch
    if (!patchRel) {
      bundlesWithoutPatch.push(name)
      continue
    }
    const patchPath = join(pkgDir, patchRel)
    let text
    try {
      text = await readFile(patchPath, 'utf8')
    } catch {
      unresolvedBundles.push(name)
      continue
    }
    const { ids, parseWarning } = extractInsertIds(text)
    resolvedBundles.push({ name, packageDir: pkgDir, patchPath, insertIds: ids, parseWarning })
    for (const id of ids) addSource(id, { kind: 'bundle', name, patchPath })
  }

  // 用户自己的 patch 层（profile 目录下的 cordis.patch.yml），loader 最后应用
  const userPatchPath = join(profileDir, 'cordis.patch.yml')
  const userPatchIds = []
  try {
    if ((await stat(userPatchPath)).isFile()) {
      const text = await readFile(userPatchPath, 'utf8')
      const { ids } = extractInsertIds(text)
      userPatchIds.push(...ids)
      for (const id of ids) addSource(id, { kind: 'user-patch', name: '<profile cordis.patch.yml>', patchPath: userPatchPath })
    }
  } catch {
    // 用户层不存在 → 正常（空层）
  }

  const duplicates = [...sources.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([id, list]) => ({ id, sources: list }))

  const warnings = []
  // 预测性检查：dependencies 里声明了 dsh.bundle 但不在 bundles 列表的包。
  // `dsh plugin` 的 reconcilePlugins 会在每次成功的 pnpm 操作后把这些包按依赖顺序
  // 追加进 dsh.profile.bundles（见 vendor @deepseek-ai/dsh/lib/plugin-*.js）——
  // 若它是聚合包已覆盖的子插件，下一次装/更新插件就会把 duplicate 重新写回清单，
  // 导致重启崩溃（2026-08-18 复发根因）。这里提前警告。
  const pendingDependencyBundles = []
  for (const packageName of Object.keys(manifest.dependencies ?? {})) {
    if (bundles.includes(packageName)) continue
    const pkgDir = resolveBundleDir(profileDir, home, packageName)
    if (!pkgDir) continue
    let pkg
    try {
      pkg = await readJson(join(pkgDir, 'package.json'))
    } catch {
      continue
    }
    if (!pkg?.dsh?.bundle?.patch) continue
    const coveredByExisting = sources.has(packageName) // 极端情况：包名恰为某 id
    const coveredIds = []
    let patchText = null
    try {
      patchText = await readFile(join(pkgDir, pkg.dsh.bundle.patch), 'utf8')
    } catch {
      // 读不到 patch 也照实记录
    }
    if (patchText !== null) {
      for (const id of extractInsertIds(patchText).ids) {
        if (sources.has(id)) coveredIds.push(id)
      }
    }
    pendingDependencyBundles.push({ name: packageName, coveredByExisting, coveredIds })
  }
  if (pendingDependencyBundles.length > 0) {
    for (const pending of pendingDependencyBundles) {
      const covered = pending.coveredIds.length > 0 ? `，其中 ${pending.coveredIds.length} 个 id（${pending.coveredIds.slice(0, 5).join(', ')}…）已被其它 bundle 插入` : ''
      warnings.push(`dependencies 里的 "${pending.name}" 声明了 dsh.bundle 但不在 bundles 列表${covered}——dsh plugin 的 reconcile 会在下次安装/更新插件时把它追加进 bundles；若它由聚合包覆盖，将重新造成 duplicate loader entry 崩溃。处理：把它移入 devDependencies（reconcile 只读 dependencies）或显式加进 bundles 并移除聚合覆盖。`)
    }
  }
  for (const name of unresolvedBundles) {
    warnings.push(`bundles 里列出的 "${name}" 无法解析到包目录（loader 同样会 loud fail：cannot resolve profile bundle）。请检查该条目拼写或依赖安装。`)
  }
  for (const name of bundlesWithoutPatch) {
    warnings.push(`bundles 里列出的 "${name}" 没有 dsh.bundle.patch 段（loader 对无 patch 的 bundle 会 loud fail：命名一个 bundle-less 包作为层是配置错误）。若是纯依赖无需列出，请从 dsh.profile.bundles 删除。`)
  }

  return {
    name: manifestOverridePath ? `@manifest:${manifestPath}` : basename(profileDir),
    dir: profileDir,
    manifestPath,
    bundles,
    resolvedBundles,
    unresolvedBundles,
    bundlesWithoutPatch,
    userPatchIds,
    duplicates,
    pendingDependencyBundles,
    warnings,
    ok: duplicates.length === 0 && unresolvedBundles.length === 0 && bundlesWithoutPatch.length === 0,
  }
}

// ---------------------------------------------------------------------------
// 报告输出与持久化
// ---------------------------------------------------------------------------

function summarize(report) {
  const totalIds = report.resolvedBundles.reduce((n, b) => n + b.insertIds.length, 0) + report.userPatchIds.length
  const lines = []
  if (report.duplicates.length === 0) {
    lines.push(`✓ profile "${report.name}"：${report.bundles.length} 个 bundle、${totalIds} 个 loader 条目 id，无重复，无未解析 bundle`)
  } else {
    lines.push(`✗ profile "${report.name}"：发现 ${report.duplicates.length} 个重复 loader 条目 id（启动时 EntryGroup.update 将抛 duplicate loader entry id 崩溃）`)
    for (const dup of report.duplicates) {
      const sources = dup.sources.map((s) => (s.kind === 'bundle' ? s.name : s.patchPath)).join('  ←  ')
      lines.push(`    - ${dup.id}：${sources}`)
    }
    lines.push('  修复：编辑 dsh.profile.bundles，同一 id 只保留一个来源（通常是保留聚合包、删除单独列出的子包条目；见 docs/KNOWN-ISSUE-bundle-duplicate.md）')
  }
  for (const warning of report.warnings) lines.push(`  ! ${warning}`)
  return lines.join('\n')
}

/** 站点体检结果的可读摘要（问题明细最多展示 20 条，其余指向落盘报告）。 */
function summarizeSite(site) {
  const lines = []
  const vendor = site.vendor
  if (site.problems.length === 0) {
    lines.push(
      `✓ 站点体检（appRoot=${site.appRoot ?? '?'}）：无问题` +
        (vendor?.found ? `（vendor ${vendor.checked}/${vendor.lockCount} 包与 lockfile 一致，临时目录残留 ${vendor.tempDirs} 个）` : ''),
    )
  } else {
    lines.push(`✗ 站点体检（appRoot=${site.appRoot ?? '?'}）：发现 ${site.problems.length} 个问题（见落盘报告逐条清单）`)
    for (const problem of site.problems.slice(0, 20)) {
      const where = problem.profile ? ` profile=${problem.profile}` : ''
      lines.push(`    - [${problem.kind}]${where} ${problem.message} → ${problem.fix}`)
    }
    if (site.problems.length > 20) lines.push(`    - …还有 ${site.problems.length - 20} 条`)
  }
  for (const warning of site.warnings) lines.push(`  i ${warning.message}`)
  return lines
}

async function persistReport(home, report, reason) {
  const dir = join(home, 'dsh-bundle-dedup-guard', 'reports')
  await mkdir(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const safeName = report.name.replace(/[^A-Za-z0-9_-]/g, '_')
  const body = {
    schema: 1,
    checkedAt: new Date().toISOString(),
    reason,
    profile: report,
  }
  const file = join(dir, `${safeName}-${stamp}.json`)
  await writeFile(file, JSON.stringify(body, null, 2), 'utf8')
  await writeFile(join(dir, `${safeName}.latest.json`), JSON.stringify(body, null, 2), 'utf8')
  return file
}

/**
 * 对全部（或指定）profile 执行检查并输出。
 * @param {object} options
 * @param {object} [options.logger] - 需含 info/warn/error（缺省 console）
 * @param {string} [options.reason] - 触发原因（apply / loader-event / manifest-change / manual）
 * @param {string[]} [options.profileNames] - 只查这些 profile；缺省查全部
 * @param {string} [options.manifestOverridePath] - 用这个清单文件替代 <profile>/package.json（诊断/测试用）
 * @param {boolean} [options.writeReport] - 是否落盘报告（缺省 true）
 * @param {boolean} [options.writeSite] - 是否执行站点级体检（缺省 true；manifestOverridePath 模式下自动跳过）
 * @returns {Promise<{home: string, reports: Array}>}
 */
export async function runCheckOnProfiles({ logger, reason = 'unknown', profileNames, manifestOverridePath, writeReport = true, writeSite = true }) {
  const log = logger ?? console
  const home = resolveDshHome()
  const reports = []
  const names = manifestOverridePath
    ? ['@manifest']
    : profileNames && profileNames.length > 0
      ? profileNames
      : await listProfiles(home)

  for (const name of names) {
    const profileDir = manifestOverridePath ? dirname(manifestOverridePath) : join(home, 'profiles', name)
    try {
      const report = await checkProfile({ home, profileDir, manifestOverridePath })
      reports.push(report)
      const text = summarize(report)
      if (report.ok) {
        log.info(`[bundle-dedup-guard] ${text}`)
      } else {
        log.warn(`[bundle-dedup-guard] ${text.split('\n')[0]}`)
        log.warn(`[bundle-dedup-guard] ${text.split('\n').slice(1).join('\n[bundle-dedup-guard] ')}`)
      }
      if (writeReport) {
        const file = await persistReport(home, report, reason)
        if (!report.ok) log.warn(`[bundle-dedup-guard] 报告已写入 ${file}`)
      }
    } catch (error) {
      // 单个 profile 检查失败绝不影响其它 profile 与插件存活
      log.error(`[bundle-dedup-guard] 检查 profile "${name}" 失败：${error?.message ?? error}`)
      reports.push({ name, ok: false, error: String(error?.message ?? error) })
    }
  }

  // 站点级体检（2026-08-21 事故防线）：已知冲突对 + vendor 完整性 + 插件 junction 完整性。
  // 与 profile 循环解耦：失败只降级记录，绝不拖垮插件树。
  if (writeSite && !manifestOverridePath) {
    try {
      const site = await checkSiteHealth({ home, profileNames: names.length > 0 ? names : undefined })
      reports.push(site)
      const lines = summarizeSite(site)
      const joined = lines.join('\n[bundle-dedup-guard] ')
      if (site.problems.length === 0) {
        log.info(`[bundle-dedup-guard] ${joined}`)
      } else {
        log.warn(`[bundle-dedup-guard] ${joined}`)
      }
      if (writeReport) {
        const file = await persistReport(home, site, reason)
        if (!site.ok) log.warn(`[bundle-dedup-guard] 站点体检报告已写入 ${file}`)
      }
    } catch (error) {
      log.error(`[bundle-dedup-guard] 站点体检失败：${error?.message ?? error}`)
      reports.push({ name: '@site', ok: false, error: String(error?.message ?? error) })
    }
  }

  return { home, reports }
}

// ---------------------------------------------------------------------------
// 文件监听：profile 清单 / 用户 patch 变化即复查（“每次装载新插件时检查”的主路径）
// ---------------------------------------------------------------------------

/**
 * 监听所有 profile 目录里的 package.json 与 cordis.patch.yml 变化。
 * `dsh plugin add` / 手动编辑清单的瞬间就触发 onCheck（调用方需自行防抖）。
 * 返回解除监听的函数；任何平台限制都静默降级，绝不抛错。
 */
export function watchProfileManifests({ home, onCheck }) {
  const disposers = []
  const homeDir = home ?? resolveDshHome()
  let names
  try {
    names = listProfilesSync(homeDir)
  } catch {
    return () => {}
  }
  for (const name of names) {
    const dir = join(homeDir, 'profiles', name)
    try {
      const watcher = watch(dir, { persistent: true })
      watcher.on('change', (_eventType, filename) => {
        const file = typeof filename === 'string' ? filename : String(filename ?? '')
        if (file === 'package.json' || file === 'cordis.patch.yml') {
          try {
            onCheck?.()
          } catch {
            // 回调异常不中断 watcher
          }
        }
      })
      watcher.on('error', () => {})
      disposers.push(() => {
        try {
          watcher.close()
        } catch {
          // 忽略
        }
      })
    } catch {
      // 平台不支持 watch → 静默降级
    }
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 忽略
      }
    }
  }
}
