/**
 * 插件自动更新扫描。
 */
import { plugins } from './plugins.mjs'
import { compareVersions } from './utils.mjs'
import { updatePlugin } from './api.js'

let sweepRunning = false

/**
 * 自动更新扫描：只在拿到新鲜远端索引后跑（origin === 'remote'）。
 * 插件逐个串行处理，互斥由 withLock 保证；整个扫描重入安全（进行中直接跳过）。
 * 禁用的插件不打扰（用户关掉了它），手动更新仍然可用。
 */
export async function runAutoUpdateSweep(catalog) {
    if (!catalog || catalog.origin !== 'remote' || sweepRunning) return
    sweepRunning = true
    try {
        const { plugins: installed } = await plugins.catalog.load()
        for (const entry of installed) {
            if (entry.autoUpdate === false) continue
            if (entry.enabled === false) continue
            const latest = catalog.plugins.find((p) => p.id === entry.id)?.version
            if (!latest || compareVersions(latest, entry.version) <= 0) continue
            // D3：该版本激活失败过就不再自动重试，等出下个版本
            if (entry.lastFailedVersion === latest) continue
            try {
                const r = await updatePlugin(entry.id, { auto: true })
                if (r?.deferred) {
                    plugins.logger.info(`自动更新 ${entry.id} 推迟：用户正在使用，下轮索引刷新再试`)
                }
            } catch (err) {
                plugins.logger.warn(`自动更新 ${entry.id} 失败`, err)
            }
        }
    } finally {
        sweepRunning = false
    }
}
