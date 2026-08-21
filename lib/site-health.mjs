// lib/site-health.mjs — dsh-bundle-dedup-guard 站点级体检（2026-08-21 事故防线）
//
// 在 profile 清单检查（lib/check.mjs）之外，对整机插件环境做只读体检，覆盖
// 2026-08-21 事故总结出的红线：
//   1. 已知冲突对：聚合包与它的子插件被同时列入 bundles
//      （@linxin666/dsh-web-ui-all + dsh-better-sidebar → 同一份 lib/index.js 被两个
//      入口执行，/sidebar/api 重复注册 → apply 阶段 duplicate prefix route 崩溃）；
//   2. vendor 依赖树完整性：@deepseek-ai/* 包 vs .package-lock.json（缺失 / 空目录 /
//      package.json name 不符（内容装错）/ 版本不符），以及 .名字-* 临时目录残留
//      （npm 顺 junction 跑进 vendor 的事故特征）；
//   3. 插件 @deepseek-ai junction：缺失（更新/安装流程清空 node_modules 后最常见，
//      直接导致 Cannot find package 崩溃）、被 npm 换成真实目录、指向错误目标、
//      .npmbak 残留（在含 junction 目录跑过 npm install 的痕迹）；
//   4. $DSH_HOME/incidents/<日期>/README.md 自修复手册指针。
//
// 零第三方依赖（仅 node 内置模块），纯只读：绝不修改任何文件。
// 独立运行：node bin/check.mjs（含 --json）；库函数可被 node --test 直接测试。

import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// 路径解析
// ---------------------------------------------------------------------------

/** DSH_HOME 解析：$DSH_HOME（空白视为未设置）→ ~/.dsh，与 @deepseek-ai/dsh-home-paths 一致。 */
export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (fromEnv !== undefined && fromEnv.trim().length > 0) return resolve(fromEnv)
  return join(homedir(), '.dsh')
}

/** 路径相等比较（Windows 忽略大小写）。 */
export function samePath(a, b) {
  const pa = resolve(a)
  const pb = resolve(b)
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb
}

/**
 * 定位应用安装目录（vendor 树在 <appRoot>/resources/vendor/dsh/node_modules）。
 * 候选（按序尝试，命中特征 = vendor lockfile 存在）：
 *   1. $DSH_HOME/profiles/node_modules/@deepseek-ai junction → realpath 后上溯 4 层
 *      （junction 指向 <appRoot>/resources/vendor/dsh/node_modules/@deepseek-ai）；
 *   2. 本文件位于 <appRoot>/plugins/dsh-bundle-dedup-guard/package/lib/ → 上溯 5 层。
 * 全部失败返回 null（体检降级为只报 app-root-unresolvable，绝不抛错）。
 */
export async function resolveAppRoot({ home } = {}) {
  const homeDir = home ?? resolveDshHome()
  const candidates = [
    async () => {
      const anchor = join(homeDir, 'profiles', 'node_modules', '@deepseek-ai')
      const real = await realpath(anchor)
      return dirname(dirname(dirname(dirname(real))))
    },
    async () => {
      const here = fileURLToPath(import.meta.url)
      return dirname(dirname(dirname(dirname(dirname(here)))))
    },
  ]
  for (const get of candidates) {
    try {
      const root = await get()
      const lock = join(root, 'resources', 'vendor', 'dsh', 'node_modules', '.package-lock.json')
      if ((await stat(lock)).isFile()) return root
    } catch {
      // 换下一个候选
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// 检查 1：vendor 依赖树完整性（红线 1/3 的后果检测）
// ---------------------------------------------------------------------------

/**
 * 对照 vendor node_modules/.package-lock.json 审计全部 @deepseek-ai/* 包：
 * 目录存在、package.json 可读、name == @deepseek-ai/<名>（防内容装错）、
 * version == lockfile（精确版本基线）。顺带盘点 .名字-* 临时目录残留（无害，仅提示）。
 * 纯只读。返回 { found, lockCount, checked, tempDirs, problems, warnings }。
 */
export async function auditVendor(nodeModulesDir) {
  const problems = []
  const warnings = []
  const lockPath = join(nodeModulesDir, '.package-lock.json')
  let lock = null
  try {
    lock = JSON.parse(await readFile(lockPath, 'utf8'))
  } catch {
    problems.push({
      kind: 'vendor-lockfile-missing',
      target: lockPath,
      message: `vendor lockfile 缺失或不可读（${lockPath}）——无法核对 @deepseek-ai 包版本`,
      fix: '不要自行 npm 修复；按 incidents README 用 audit-vendor.ps1 / repair-vendor.ps1 处理',
    })
    return { found: false, lockCount: 0, checked: 0, tempDirs: [], problems, warnings }
  }

  const prefix = 'node_modules/@deepseek-ai/'
  const entries = Object.keys(lock.packages ?? {})
    .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
    .sort()
  const scopeDir = join(nodeModulesDir, '@deepseek-ai')
  let checked = 0
  for (const key of entries) {
    const name = key.slice(prefix.length)
    const expected = lock.packages[key]?.version
    const dir = join(scopeDir, name)
    let st
    try {
      st = await stat(dir)
    } catch {
      problems.push({
        kind: 'vendor-package-missing',
        target: dir,
        message: `vendor 缺包 @deepseek-ai/${name}（lockfile 要求 ${expected ?? '?'}）——插件加载将报 Cannot find package`,
        fix: '运行 repair-vendor.ps1（按 lockfile 精确版本恢复）；恢复时禁止前缀 glob 匹配临时目录',
      })
      continue
    }
    if (!st.isDirectory()) {
      problems.push({
        kind: 'vendor-package-not-dir',
        target: dir,
        message: `vendor 条目 @deepseek-ai/${name} 不是目录`,
        fix: '运行 repair-vendor.ps1',
      })
      continue
    }
    checked += 1
    let pkg = null
    try {
      pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    } catch {
      problems.push({
        kind: 'vendor-package-json-unreadable',
        target: join(dir, 'package.json'),
        message: `@deepseek-ai/${name} 的 package.json 缺失或不可读（空目录？）`,
        fix: '运行 repair-vendor.ps1',
      })
      continue
    }
    if (pkg.name !== `@deepseek-ai/${name}`) {
      problems.push({
        kind: 'vendor-package-name-mismatch',
        target: dir,
        message: `@deepseek-ai/${name} 目录内容装错：package.json name 是 "${pkg.name}"（08-21 前缀碰撞事故同类，15 个包曾被装错内容）`,
        fix: '运行 repair-vendor.ps1（用 package.json name 字段精确匹配，禁止前缀 glob）',
      })
    } else if (pkg.version !== expected) {
      problems.push({
        kind: 'vendor-package-version-mismatch',
        target: dir,
        message: `@deepseek-ai/${name} 版本不符：目录 ${pkg.version} ≠ lockfile ${expected}`,
        fix: '运行 repair-vendor.ps1',
      })
    }
  }

  const tempDirs = []
  try {
    for (const entry of await readdir(scopeDir)) {
      if (entry.startsWith('.')) tempDirs.push(entry)
    }
  } catch {
    // scope 目录不可读 → 上面已按缺包上报
  }
  for (const name of tempDirs) {
    warnings.push({
      kind: 'vendor-temp-dir',
      target: join(scopeDir, name),
      message: `vendor 残留临时目录 ${name}（npm 顺 junction 事故的特征残留；不参与解析，无害）`,
      fix: '可保留（repair-vendor.ps1 会优先复用）或确认 vendor 完好后手动删除',
    })
  }
  return { found: true, lockCount: entries.length, checked, tempDirs, problems, warnings }
}

// ---------------------------------------------------------------------------
// 检查 2：插件 @deepseek-ai junction 完整性（红线 1 的后果检测）
// ---------------------------------------------------------------------------

const RUNTIME_IMPORT_RE = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](@deepseek-ai\/[A-Za-z0-9_.-]+)['"]/g

/**
 * 扫描插件 package 目录（排除 node_modules / dist / tests / test / .git / .map）里
 * 运行时 import/require 的 @deepseek-ai/* 包名。只统计真实运行时代码引用，
 * 避免对「只在 package.json 声明、实际不 import」的插件误报（如 dsh-web-ui-all），
 * 也避免测试 fixture 里的 import 字符串被当成运行时代码。
 */
export async function scanSourceForDshImports(pkgDir) {
  const found = new Set()
  const walk = async (dir) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === 'tests' || entry.name === 'test') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!/\.(m?js|cjs)$/.test(entry.name) || entry.name.endsWith('.map')) continue
      try {
        const text = await readFile(full, 'utf8')
        for (const match of text.matchAll(RUNTIME_IMPORT_RE)) found.add(match[1])
      } catch {
        // 单个文件读取失败忽略
      }
    }
  }
  await walk(pkgDir)
  return [...found]
}

/**
 * 对 <appRoot>/plugins 下每个插件体检 @deepseek-ai junction：
 * 运行时代码 import 了 @deepseek-ai 的插件，其 package/node_modules/@deepseek-ai
 * 应是 → vendor 的 junction；缺失 = 08-21 崩溃同款；被 npm 换成真实目录 = 可用的
 * 旧式副本（提示，不判错）；目标错误/悬空 = 判错。.npmbak 残留 = npm 事故痕迹（提示）。
 *
 * activeBundleNames：当前在各 profile 的 dsh.profile.bundles 里激活的包名集合。
 * 不在任何 bundles 里的插件目录（dormant，如 dsh-workflow）不会在启动时被装载，
 * 缺 junction 也不影响运行——跳过它们，避免噪音；一旦被 `dsh plugin add` 激活，
 * reconcile 把它写进 bundles 后本检查即会覆盖它。
 *
 * 纯只读。返回 { found, problems, warnings }。
 */
export async function auditPluginJunctions({ appRoot, vendorNodeModules, activeBundleNames }) {
  const problems = []
  const warnings = []
  const pluginsRoot = join(appRoot, 'plugins')
  let pluginNames = []
  try {
    pluginNames = (await readdir(pluginsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return { found: false, problems, warnings }
  }

  let vendorReal = null
  try {
    vendorReal = await realpath(join(vendorNodeModules, '@deepseek-ai'))
  } catch {
    // vendor 缺失由 auditVendor 上报，这里只做相对比较
  }

  for (const name of pluginNames) {
    const pkgDir = join(pluginsRoot, name, 'package')
    let pkg = null
    try {
      pkg = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'))
    } catch {
      continue // 无 package.json 的目录（_tarballs 等）跳过
    }
    if (Array.isArray(activeBundleNames) && !activeBundleNames.includes(pkg.name)) continue // 未激活的插件目录
    const imports = await scanSourceForDshImports(pkgDir)
    if (imports.length === 0) continue

    const nmDir = join(pkgDir, 'node_modules')
    const scope = join(nmDir, '@deepseek-ai')
    let lst = null
    try {
      lst = await lstat(scope)
    } catch {
      problems.push({
        kind: 'plugin-junction-missing',
        target: scope,
        message: `插件 ${name} 运行时代码 import ${imports.slice(0, 3).join(', ')}${imports.length > 3 ? '…' : ''}，但 package/node_modules/@deepseek-ai 缺失（08-21 崩溃同款：Cannot find package）`,
        fix: `修复 1：先确保 node_modules 存在（New-Item -ItemType Directory -Path "${nmDir}"），再建 junction：New-Item -ItemType Junction -Path "${scope}" -Value "${join(vendorNodeModules, '@deepseek-ai')}"；建完跑 audit-vendor.ps1 确认 vendor 未被动过`,
      })
      continue
    }
    if (lst.isSymbolicLink()) {
      if (vendorReal) {
        try {
          const target = await realpath(scope)
          if (!samePath(target, vendorReal)) {
            problems.push({
              kind: 'plugin-junction-wrong-target',
              target: scope,
              message: `插件 ${name} 的 @deepseek-ai junction 指向 ${target}，应为 ${vendorReal}`,
              fix: `删除后重建：Remove-Item "${scope}" -Force；New-Item -ItemType Junction -Path "${scope}" -Value "${join(vendorNodeModules, '@deepseek-ai')}"`,
            })
          }
        } catch {
          problems.push({
            kind: 'plugin-junction-dangling',
            target: scope,
            message: `插件 ${name} 的 @deepseek-ai junction 目标不可达（悬空 junction）`,
            fix: `删除后重建（同 plugin-junction-wrong-target 的修法）`,
          })
        }
      }
    } else {
      warnings.push({
        kind: 'plugin-scope-real-dir',
        target: scope,
        message: `插件 ${name} 的 @deepseek-ai 是真实目录而非 junction（旧式完整副本，如 dsh-browser；当前可用，但更新流程清理 node_modules 后不会自动恢复）`,
        fix: '可保留；如需统一，确认内容与 vendor 一致后改回 junction',
      })
    }

    // npm 事故残留（在含 junction 目录跑过 npm install 的痕迹）
    try {
      for (const entry of await readdir(nmDir)) {
        if (entry.startsWith('.npmbak')) {
          warnings.push({
            kind: 'plugin-npmbak-leftover',
            target: join(nmDir, entry),
            message: `插件 ${name} 残留 ${entry}（在含 junction 目录跑过 npm install 的痕迹）`,
            fix: '先跑 audit-vendor.ps1 确认 vendor 完好，再删除该残留',
          })
        }
      }
    } catch {
      // node_modules 不可读 → 忽略
    }
  }
  return { found: true, problems, warnings }
}

// ---------------------------------------------------------------------------
// 检查 3：已知冲突对（红线 2 的直接检测）
// ---------------------------------------------------------------------------

/**
 * 已知「聚合包 + 子插件同时列入 bundles」冲突对。这类冲突的 id 各不相同
 * （聚合入口 web-ui-better-sidebar vs 独立条目 better-sidebar），不会被
 * duplicate loader entry id 检查抓到，但会在 apply 阶段因重复注册路由崩溃。
 */
export const KNOWN_CONFLICTS = [
  {
    id: 'web-ui-all-vs-better-sidebar',
    aggregate: '@linxin666/dsh-web-ui-all',
    standalone: 'dsh-better-sidebar',
    reason:
      'bundles 同时列出聚合包 @linxin666/dsh-web-ui-all 与独立插件 dsh-better-sidebar：聚合入口 web-ui-better-sidebar 与独立条目 better-sidebar 各执行一次同一份 lib/index.js，都注册 webserver prefix route /sidebar/api → apply 阶段 duplicate prefix route 崩溃（2026-08-21）',
    fix: '从 dsh.profile.bundles 删除 dsh-better-sidebar（sidebar 由 web-ui-all 聚合独占）；不要单独加回（红线 2）',
  },
]

/**
 * 扫描每个 profile 的 dsh.profile.bundles，报告命中 KNOWN_CONFLICTS 的对。
 * 纯只读。返回 problems 数组。
 */
export async function checkKnownConflicts({ home, profileNames } = {}) {
  const problems = []
  const homeDir = home ?? resolveDshHome()
  let names = profileNames
  if (!names || names.length === 0) {
    try {
      names = (await readdir(join(homeDir, 'profiles'), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    } catch {
      names = []
    }
  }
  for (const name of names) {
    let manifest = null
    try {
      manifest = JSON.parse(await readFile(join(homeDir, 'profiles', name, 'package.json'), 'utf8'))
    } catch {
      continue
    }
    const bundles = manifest?.dsh?.profile?.bundles
    if (!Array.isArray(bundles)) continue
    for (const conflict of KNOWN_CONFLICTS) {
      if (bundles.includes(conflict.aggregate) && bundles.includes(conflict.standalone)) {
        problems.push({
          kind: 'known-conflict',
          conflictId: conflict.id,
          profile: name,
          target: `${conflict.aggregate} + ${conflict.standalone}`,
          message: conflict.reason,
          fix: conflict.fix,
        })
      }
    }
  }
  return problems
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

/**
 * 站点级体检入口：已知冲突对 + vendor 完整性 + 插件 junction 完整性
 * + incidents 自修复手册指针。纯只读，任何一步失败都降级为问题记录，绝不抛错。
 * @param {object} options
 * @param {string} [options.home] - DSH_HOME（缺省按 resolveDshHome 解析）
 * @param {string[]} [options.profileNames] - 只查这些 profile 的冲突对；缺省查全部
 * @param {string} [options.appRootOverride] - 应用安装目录（测试用）
 * @returns {Promise<{name:'@site', home, appRoot, vendor, problems, warnings, ok}>}
 */
export async function checkSiteHealth({ home, profileNames, appRootOverride } = {}) {
  const homeDir = home ?? resolveDshHome()
  const problems = []
  const warnings = []

  // 收集各 profile 当前激活的 bundle 包名（供 junction 体检判定插件是否激活）
  let names = profileNames
  if (!names || names.length === 0) {
    try {
      names = (await readdir(join(homeDir, 'profiles'), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    } catch {
      names = []
    }
  }
  const activeBundleNames = new Set()
  for (const name of names) {
    try {
      const manifest = JSON.parse(await readFile(join(homeDir, 'profiles', name, 'package.json'), 'utf8'))
      for (const bundle of manifest?.dsh?.profile?.bundles ?? []) activeBundleNames.add(bundle)
    } catch {
      // 单个 profile 清单不可读 → 跳过
    }
  }

  problems.push(...(await checkKnownConflicts({ home: homeDir, profileNames: names })))

  const appRoot = appRootOverride ?? (await resolveAppRoot({ home: homeDir }))
  let vendor = null
  if (!appRoot) {
    problems.push({
      kind: 'app-root-unresolvable',
      target: homeDir,
      message: '无法定位应用安装目录（profiles/node_modules/@deepseek-ai junction 与插件目录布局都不可用）',
      fix: '检查 $DSH_HOME 是否指向正确目录；启动/重启时显式设置 $env:DSH_HOME（见 incidents README 修复后重启）',
    })
  } else {
    const vendorNodeModules = join(appRoot, 'resources', 'vendor', 'dsh', 'node_modules')
    vendor = await auditVendor(vendorNodeModules)
    problems.push(...vendor.problems)
    warnings.push(...vendor.warnings)
    const junctions = await auditPluginJunctions({ appRoot, vendorNodeModules, activeBundleNames: [...activeBundleNames] })
    problems.push(...junctions.problems)
    warnings.push(...junctions.warnings)
  }

  // 自修复手册指针：$DSH_HOME/incidents/<最新日期>/README.md
  try {
    const incidentsRoot = join(homeDir, 'incidents')
    const dates = (await readdir(incidentsRoot)).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort().reverse()
    if (dates.length > 0) {
      const readme = join(incidentsRoot, dates[0], 'README.md')
      try {
        if ((await stat(readme)).isFile()) {
          warnings.push({ kind: 'incident-readme', target: readme, message: `自修复手册：${readme}` })
        }
      } catch {
        // 无 README → 不加指针
      }
    }
  } catch {
    // incidents 目录不存在 → 正常
  }

  return {
    name: '@site',
    home: homeDir,
    appRoot,
    vendor: vendor ? { found: vendor.found, lockCount: vendor.lockCount, checked: vendor.checked, tempDirs: vendor.tempDirs.length } : null,
    problems,
    warnings,
    ok: problems.length === 0,
  }
}
