// index.mjs — dsh-bundle-dedup-guard 插件入口
//
// 在三个时机自动检查（每次装载/新增插件都覆盖到）：
//   1. apply 时（每次启动、每次插件树装载）：立即体检一次；
//   2. loader 条目装载/卸载事件（loader/entry-init、loader/partial-dispose）：
//      运行时热装载新插件 / 用户 patch 热更新后防抖复查；
//   3. profile 清单文件变化（package.json、cordis.patch.yml）：
//      `dsh plugin add`、手动编辑清单的瞬间立刻提示——即使下次重启才会真正
//      应用，也能在崩溃前拿到诊断。
//
// 体检内容：profile 清单的重复 loader 条目 id（2026-08-18 事故）+ 站点级体检
// （2026-08-21 事故防线：已知冲突对 / vendor 依赖树完整性 / 插件 @deepseek-ai
// junction 完整性，见 lib/site-health.mjs）。
//
// 注意：loader 在创建任何插件条目之前就做 id 去重（EntryGroup.update 开头的
// `duplicate loader entry id` 检查），所以“启动即崩溃”的场景下本插件进程内无法
// 运行——此时请用 `node <本包>/bin/check.mjs` 手动诊断（不依赖 loader，纯读盘）。
//
// 本插件只读诊断：绝不修改任何 profile / bundle 文件。

import { runCheckOnProfiles, watchProfileManifests } from './lib/check.mjs'

export const name = 'bundle-dedup-guard'
export const inject = []

export function apply(ctx) {
  const logger = ctx.logger ?? console
  const timers = new Set()
  const disposers = []

  const later = (fn, ms) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      try {
        fn()
      } catch {
        // 检查过程自身失败绝不拖垮插件树
      }
    }, ms)
    timers.add(timer)
    return timer
  }

  const safeRun = (reason) =>
    runCheckOnProfiles({ logger, reason }).catch((error) => {
      logger.error?.(`[bundle-dedup-guard] ${reason} 检查失败：${error?.message ?? error}`)
    })

  // 1) apply 时体检（健康启动 = 绿灯；若清单已有重复，会在日志里提前给出诊断）
  later(() => safeRun('apply'), 0)

  // 2) loader 条目装载/卸载 → 防抖复查
  let pending = null
  const recheck = () => {
    if (pending) clearTimeout(pending)
    pending = setTimeout(() => {
      pending = null
      safeRun('loader-event')
    }, 800)
    timers.add(pending)
  }
  ctx.on('loader/entry-init', recheck)
  ctx.on('loader/partial-dispose', recheck)
  disposers.push(() => {
    try {
      ctx.off('loader/entry-init', recheck)
      ctx.off('loader/partial-dispose', recheck)
    } catch {
      // 忽略
    }
  })

  // 3) profile 清单文件变化 → 防抖复查（“每次装载新插件时检查”的主路径）
  disposers.push(
    watchProfileManifests({
      onCheck: recheck,
    }),
  )

  ctx.on('dispose', () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 忽略
      }
    }
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  })
}
