#!/usr/bin/env node
// bin/check.mjs — dsh-bundle-dedup-guard 独立诊断 CLI
//
// 用法：
//   node bin/check.mjs                      # 检查全部 profile + 站点体检
//   node bin/check.mjs --profile web        # 只查 web profile
//   node bin/check.mjs --manifest <path>    # 用指定清单文件检查（如事故前的备份
//                                           #   package.json.bak-20260818，纯测试用）
//   node bin/check.mjs --json               # 只输出 JSON 报告（机器可读）
//   node bin/check.mjs --no-write           # 不落盘报告
//   node bin/check.mjs --no-site            # 跳过站点级体检（vendor/junction/冲突对）
//
// 退出码：0 = 全部健康；1 = 发现重复 / 未解析 bundle / 无 patch bundle / 站点体检问题。
// 不依赖 loader，纯读盘——即使启动已因 duplicate loader entry id 崩溃也能运行。
//
// 环境变量：DSH_HOME（缺省 ~/.dsh）。

import { parseArgs } from 'node:util'
import { runCheckOnProfiles } from '../lib/check.mjs'

const { values } = parseArgs({
  options: {
    profile: { type: 'string' },
    manifest: { type: 'string' },
    json: { type: 'boolean', default: false },
    'no-write': { type: 'boolean', default: false },
    'no-site': { type: 'boolean', default: false },
  },
})

const logger = values.json
  ? { info: () => {}, warn: () => {}, error: () => {} }
  : {
      info: (msg) => console.log(msg),
      warn: (msg) => console.warn(msg),
      error: (msg) => console.error(msg),
    }

const profileNames = values.profile ? values.profile.split(',').map((s) => s.trim()).filter(Boolean) : undefined

const { reports } = await runCheckOnProfiles({
  logger,
  reason: 'manual',
  profileNames,
  manifestOverridePath: values.manifest,
  writeReport: !values['no-write'],
  writeSite: !values['no-site'],
})

if (values.json) {
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), reports }, null, 2))
}

const bad = reports.some((report) => !report.ok)
process.exitCode = bad ? 1 : 0
