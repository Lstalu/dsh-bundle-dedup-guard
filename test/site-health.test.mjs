// tests/site-health.test.mjs — 站点级体检（lib/site-health.mjs）单元测试
//
// 运行：npm test（node --test）或 node --test tests/
// 覆盖：vendor 完整性审计、插件 junction 审计、已知冲突对、checkSiteHealth 汇总。
// 全部使用 os.tmpdir() 下的合成 fixture，绝不触碰真实环境。

import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  auditVendor,
  auditPluginJunctions,
  checkKnownConflicts,
  checkSiteHealth,
  KNOWN_CONFLICTS,
  scanSourceForDshImports,
} from '../lib/site-health.mjs'

const tmpRoots = []
async function makeTmp(prefix) {
  const dir = await mkdtemp(join(tmpdir(), `ddg-${prefix}-`))
  tmpRoots.push(dir)
  return dir
}
after(async () => {
  await Promise.all(tmpRoots.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function writeJson(file, value) {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, JSON.stringify(value, null, 2), 'utf8')
}

/** 构造一个健康的 vendor fixture：lockfile + 两个 name/version 完全一致的包。 */
async function makeVendorFixture() {
  const root = await makeTmp('vendor')
  const nm = join(root, 'node_modules')
  const lock = {
    packages: {
      'node_modules/@deepseek-ai/alpha': { version: '1.0.0' },
      'node_modules/@deepseek-ai/beta': { version: '2.0.0' },
    },
  }
  await writeJson(join(nm, '.package-lock.json'), lock)
  await writeJson(join(nm, '@deepseek-ai', 'alpha', 'package.json'), { name: '@deepseek-ai/alpha', version: '1.0.0' })
  await writeJson(join(nm, '@deepseek-ai', 'beta', 'package.json'), { name: '@deepseek-ai/beta', version: '2.0.0' })
  return { root, nm }
}

// ---------------------------------------------------------------------------
// auditVendor
// ---------------------------------------------------------------------------

describe('auditVendor', () => {
  test('健康 fixture：全部一致，无问题', async () => {
    const { nm } = await makeVendorFixture()
    const result = await auditVendor(nm)
    assert.equal(result.found, true)
    assert.equal(result.lockCount, 2)
    assert.equal(result.checked, 2)
    assert.equal(result.problems.length, 0)
    assert.equal(result.warnings.length, 0)
  })

  test('lockfile 缺失 → vendor-lockfile-missing', async () => {
    const root = await makeTmp('nolock')
    const nm = join(root, 'node_modules')
    await mkdir(nm, { recursive: true })
    const result = await auditVendor(nm)
    assert.equal(result.found, false)
    assert.ok(result.problems.some((p) => p.kind === 'vendor-lockfile-missing'))
  })

  test('缺包 → vendor-package-missing', async () => {
    const { root, nm } = await makeVendorFixture()
    await rm(join(nm, '@deepseek-ai', 'beta'), { recursive: true, force: true })
    const result = await auditVendor(nm)
    assert.ok(result.problems.some((p) => p.kind === 'vendor-package-missing' && p.target.includes('beta')))
  })

  test('内容装错（name 不符）→ vendor-package-name-mismatch', async () => {
    const { root, nm } = await makeVendorFixture()
    await writeJson(join(nm, '@deepseek-ai', 'alpha', 'package.json'), { name: '@deepseek-ai/wrong', version: '1.0.0' })
    const result = await auditVendor(nm)
    assert.ok(result.problems.some((p) => p.kind === 'vendor-package-name-mismatch' && p.target.includes('alpha')))
  })

  test('版本不符 → vendor-package-version-mismatch', async () => {
    const { root, nm } = await makeVendorFixture()
    await writeJson(join(nm, '@deepseek-ai', 'alpha', 'package.json'), { name: '@deepseek-ai/alpha', version: '9.9.9' })
    const result = await auditVendor(nm)
    assert.ok(result.problems.some((p) => p.kind === 'vendor-package-version-mismatch' && p.target.includes('alpha')))
  })

  test('.名字-* 临时目录残留 → 只提示不判错', async () => {
    const { root, nm } = await makeVendorFixture()
    await mkdir(join(nm, '@deepseek-ai', '.foo-abc123'), { recursive: true })
    const result = await auditVendor(nm)
    assert.equal(result.problems.length, 0)
    assert.ok(result.warnings.some((w) => w.kind === 'vendor-temp-dir'))
    assert.ok(result.tempDirs.includes('.foo-abc123'))
  })
})

// ---------------------------------------------------------------------------
// scanSourceForDshImports / auditPluginJunctions
// ---------------------------------------------------------------------------

describe('scanSourceForDshImports', () => {
  test('识别 from / import() / require 的 @deepseek-ai 引用，排除 node_modules / tests / .map', async () => {
    const pkg = await makeTmp('scan')
    const lib = join(pkg, 'lib')
    await mkdir(lib, { recursive: true })
    await writeFile(join(pkg, 'index.mjs'), "import { x } from '@deepseek-ai/dsh-tools'\nconst y = await import('@deepseek-ai/dsh-llm')\n")
    await writeFile(join(lib, 'a.js'), "const z = require('@deepseek-ai/cordis')\n// import '@deepseek-ai/ignored' 注释不算\n")
    await writeFile(join(pkg, 'lib', 'a.js.map'), JSON.stringify({ sourcesContent: ["import '@deepseek-ai/from-map'"] }))
    await mkdir(join(pkg, 'tests', 'fixture'), { recursive: true })
    await writeFile(join(pkg, 'tests', 'fixture', 'x.mjs'), "import q from '@deepseek-ai/from-tests'\n")
    await mkdir(join(pkg, 'node_modules', '@deepseek-ai', 'x'), { recursive: true })
    await writeFile(join(pkg, 'node_modules', '@deepseek-ai', 'x', 'index.js'), "import q from '@deepseek-ai/dsh-tools'")
    const found = await scanSourceForDshImports(pkg)
    assert.deepEqual([...found].sort(), ['@deepseek-ai/cordis', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools'])
  })
})

describe('auditPluginJunctions', () => {
  async function makePlugin(appRoot, name, { source, hasJunction = false, realScope = false, npmbak = false }) {
    const pkgDir = join(appRoot, 'plugins', name, 'package')
    await mkdir(join(pkgDir, 'lib'), { recursive: true })
    await writeJson(join(pkgDir, 'package.json'), { name })
    await writeFile(join(pkgDir, 'lib', 'index.js'), source)
    if (hasJunction || realScope || npmbak) {
      await mkdir(join(pkgDir, 'node_modules'), { recursive: true })
    }
    if (npmbak) {
      await mkdir(join(pkgDir, 'node_modules', '.npmbak-xyz'), { recursive: true })
    }
    return pkgDir
  }

  test('import 了 @deepseek-ai 但 junction 缺失 → plugin-junction-missing', async () => {
    const appRoot = await makeTmp('junc')
    await makePlugin(appRoot, 'broken', { source: "import x from '@deepseek-ai/alpha'\n" })
    const result = await auditPluginJunctions({ appRoot, vendorNodeModules: join(appRoot, 'vendor-nm') })
    assert.ok(result.problems.some((p) => p.kind === 'plugin-junction-missing' && p.target.includes('broken')))
  })

  test('真实目录替代 junction → 只提示不判错（dsh-browser 同款）', async () => {
    const appRoot = await makeTmp('real')
    const pkgDir = await makePlugin(appRoot, 'realcopy', { source: "import x from '@deepseek-ai/alpha'\n", realScope: true })
    await mkdir(join(pkgDir, 'node_modules', '@deepseek-ai', 'alpha'), { recursive: true })
    const result = await auditPluginJunctions({ appRoot, vendorNodeModules: join(appRoot, 'vendor-nm') })
    assert.equal(result.problems.length, 0)
    assert.ok(result.warnings.some((w) => w.kind === 'plugin-scope-real-dir'))
  })

  test('正确 junction → 无问题；.npmbak 残留 → 提示', async (t) => {
    const appRoot = await makeTmp('ok')
    const nm = join(appRoot, 'vendor-nm')
    await mkdir(join(nm, '@deepseek-ai'), { recursive: true })
    const pkgDir = await makePlugin(appRoot, 'good', { source: "import x from '@deepseek-ai/alpha'\n", npmbak: true })
    const scope = join(pkgDir, 'node_modules', '@deepseek-ai')
    try {
      await symlink(join(nm, '@deepseek-ai'), scope, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      t.skip('当前环境无法创建 junction/symlink')
      return
    }
    const result = await auditPluginJunctions({ appRoot, vendorNodeModules: nm })
    assert.equal(result.problems.length, 0)
    assert.ok(result.warnings.some((w) => w.kind === 'plugin-npmbak-leftover'))
  })

  test('不 import @deepseek-ai 的插件 → 跳过（无 node_modules 也不误报）', async () => {
    const appRoot = await makeTmp('skip')
    await makePlugin(appRoot, 'quiet', { source: "import x from 'ws'\n" })
    const result = await auditPluginJunctions({ appRoot, vendorNodeModules: join(appRoot, 'vendor-nm') })
    assert.equal(result.problems.length, 0)
    assert.equal(result.warnings.length, 0)
  })

  test('未激活插件（不在 activeBundleNames）→ 跳过（dormant 目录不误报）', async () => {
    const appRoot = await makeTmp('dormant')
    await makePlugin(appRoot, 'dormant', { source: "import x from '@deepseek-ai/alpha'\n" })
    const result = await auditPluginJunctions({
      appRoot,
      vendorNodeModules: join(appRoot, 'vendor-nm'),
      activeBundleNames: ['another-plugin'],
    })
    assert.equal(result.problems.length, 0)
  })

  test('激活插件按包名匹配（目录名 ≠ 包名）→ 仍被审计', async () => {
    const appRoot = await makeTmp('scoped')
    const pkgDir = await makePlugin(appRoot, 'dir-a', { source: "import x from '@deepseek-ai/alpha'\n" })
    await writeJson(join(pkgDir, 'package.json'), { name: '@scope/dir-a' })
    const result = await auditPluginJunctions({
      appRoot,
      vendorNodeModules: join(appRoot, 'vendor-nm'),
      activeBundleNames: ['@scope/dir-a'],
    })
    assert.ok(result.problems.some((p) => p.kind === 'plugin-junction-missing'))
  })

  test('无 package.json 的目录（_tarballs 等）→ 跳过', async () => {
    const appRoot = await makeTmp('nopkg')
    await mkdir(join(appRoot, 'plugins', '_tarballs'), { recursive: true })
    const result = await auditPluginJunctions({ appRoot, vendorNodeModules: join(appRoot, 'vendor-nm') })
    assert.equal(result.problems.length, 0)
  })
})

// ---------------------------------------------------------------------------
// checkKnownConflicts / checkSiteHealth
// ---------------------------------------------------------------------------

describe('checkKnownConflicts', () => {
  async function makeProfileHome(bundles) {
    const home = await makeTmp('home')
    await writeJson(join(home, 'profiles', 'web', 'package.json'), { name: 'web-profile', dsh: { profile: { bundles } } })
    return home
  }

  test('web-ui-all + dsh-better-sidebar 同列 → known-conflict', async () => {
    const home = await makeProfileHome(['@linxin666/dsh-web-ui-all', 'dsh-better-sidebar'])
    const problems = await checkKnownConflicts({ home })
    assert.equal(problems.length, 1)
    assert.equal(problems[0].kind, 'known-conflict')
    assert.equal(problems[0].conflictId, 'web-ui-all-vs-better-sidebar')
  })

  test('只有聚合包 → 无冲突', async () => {
    const home = await makeProfileHome(['@linxin666/dsh-web-ui-all'])
    const problems = await checkKnownConflicts({ home })
    assert.equal(problems.length, 0)
  })

  test('只有独立子插件（无聚合包）→ 无冲突', async () => {
    const home = await makeProfileHome(['dsh-better-sidebar'])
    const problems = await checkKnownConflicts({ home })
    assert.equal(problems.length, 0)
  })

  test('KNOWN_CONFLICTS 表结构合法', () => {
    for (const conflict of KNOWN_CONFLICTS) {
      assert.ok(conflict.id && conflict.aggregate && conflict.standalone && conflict.reason && conflict.fix)
    }
  })
})

describe('checkSiteHealth', () => {
  test('健康 fixture（vendor 完好 + 无冲突 + 无问题插件）→ ok', async () => {
    const home = await makeTmp('site-ok')
    await writeJson(join(home, 'profiles', 'web', 'package.json'), {
      name: 'web-profile',
      dsh: { profile: { bundles: ['@linxin666/dsh-web-ui-all'] } },
    })
    const appRoot = await makeTmp('site-app')
    await makeVendorFixtureAt(join(appRoot, 'resources', 'vendor', 'dsh', 'node_modules'))
    const site = await checkSiteHealth({ home, appRootOverride: appRoot })
    assert.equal(site.ok, true, JSON.stringify(site.problems))
    assert.equal(site.vendor.checked, 2)
  })

  test('bundles 含冲突对 → ok=false 且列出 known-conflict', async () => {
    const home = await makeTmp('site-conf')
    await writeJson(join(home, 'profiles', 'web', 'package.json'), {
      name: 'web-profile',
      dsh: { profile: { bundles: ['@linxin666/dsh-web-ui-all', 'dsh-better-sidebar'] } },
    })
    const appRoot = await makeTmp('site-app2')
    const site = await checkSiteHealth({ home, appRootOverride: appRoot })
    assert.equal(site.ok, false)
    assert.ok(site.problems.some((p) => p.kind === 'known-conflict'))
  })

  test('插件 junction 缺失 → ok=false', async () => {
    const home = await makeTmp('site-junc')
    await mkdir(join(home, 'profiles', 'web'), { recursive: true })
    await writeJson(join(home, 'profiles', 'web', 'package.json'), {
      name: 'web-profile',
      dsh: { profile: { bundles: ['broken'] } },
    })
    const appRoot = await makeTmp('site-app3')
    await mkdir(join(appRoot, 'plugins', 'broken', 'package', 'lib'), { recursive: true })
    await writeJson(join(appRoot, 'plugins', 'broken', 'package', 'package.json'), { name: 'broken' })
    await writeFile(join(appRoot, 'plugins', 'broken', 'package', 'lib', 'index.js'), "import x from '@deepseek-ai/alpha'\n")
    const site = await checkSiteHealth({ home, appRootOverride: appRoot })
    assert.equal(site.ok, false)
    assert.ok(site.problems.some((p) => p.kind === 'plugin-junction-missing'))
  })
})

// 工具：在指定 node_modules 位置构造健康 vendor fixture
async function makeVendorFixtureAt(nm) {
  const lock = {
    packages: {
      'node_modules/@deepseek-ai/alpha': { version: '1.0.0' },
      'node_modules/@deepseek-ai/beta': { version: '2.0.0' },
    },
  }
  await writeJson(join(nm, '.package-lock.json'), lock)
  await writeJson(join(nm, '@deepseek-ai', 'alpha', 'package.json'), { name: '@deepseek-ai/alpha', version: '1.0.0' })
  await writeJson(join(nm, '@deepseek-ai', 'beta', 'package.json'), { name: '@deepseek-ai/beta', version: '2.0.0' })
}
