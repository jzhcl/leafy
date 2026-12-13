/**
 * 6 小时「检查更新 + 自动更新」调度。
 *
 * 与 __list 的内存缓存是两条独立的线：这里拉远端索引只为拿最新版本号和下载地址，
 * 不写 catalog 的内存缓存。启动后按「上次检查时间」安排下一次。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { plugins } from './plugins.mjs'
import { compareVersions } from './utils.mjs'
import { updatePlugin, buildCheckResult, pushSnapshot, pushUpdateCheck } from './api.js'
import { readCatalog } from './catalog.mjs'

/** 检查间隔：6 小时 */
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
/** 本轮失败后的补检退避：30 分钟 */
const FAIL_RETRY_MS = 30 * 60 * 1000
/** 已超期时稍等几秒再补检，避开启动期网络与其它流程 */
const OVERDUE_DELAY_MS = 3_000

let sweepRunning = false

/**
 * 自动更新扫描：逐个串行处理，互斥由 withLock 保证。
 * @returns 本轮真正更新成功的记录（用于 host:updateCheck.autoUpdates）
 */
export async function runAutoUpdateSweep(catalog) {
    if (!catalog || catalog.origin !== 'remote' || sweepRunning) return []
    sweepRunning = true
    const autoUpdates = []
    try {
        const { plugins: installed } = await plugins.catalog.load()
        for (const entry of installed) {
            if (entry.autoUpdate === false) continue
            if (entry.enabled === false) continue
            const latest = catalog.plugins.find((p) => p.id === entry.id)?.version
            if (!latest || compareVersions(latest, entry.version) <= 0) continue
            // 该版本激活失败过就不再自动重试，等出下个版本
            if (entry.lastFailedVersion === latest) continue
            try {
                const r = await updatePlugin(entry.id, { auto: true, catalog })
                if (r?.deferred) {
                    plugins.logger.info(`自动更新 ${entry.id} 推迟：用户正在使用，下轮检查再试`)
                    continue
                }
                if (r?.entry) {
                    autoUpdates.push({
                        pluginId: entry.id,
                        fromVersion: r.fromVersion ?? entry.version,
                        toVersion: r.entry.version,
                        updatedAt: new Date().toISOString(),
                        auto: true,
                    })
                }
            } catch (err) {
                plugins.logger.warn(`自动更新 ${entry.id} 失败`, err)
            }
        }
    } finally {
        sweepRunning = false
    }
    return autoUpdates
}

/** 上次检查时间落在一个轻量状态文件里，进程重启后仍可排期 */
async function readCheckedAt(stateFile) {
    try {
        const raw = JSON.parse(await readFile(stateFile, 'utf8'))
        return Number(raw?.lastCheckedAt) || 0
    } catch {
        return 0
    }
}

async function writeCheckedAt(stateFile, at) {
    try {
        await mkdir(dirname(stateFile), { recursive: true })
        await writeFile(stateFile, JSON.stringify({ lastCheckedAt: at }) + '\n', 'utf8')
    } catch (err) {
        plugins.logger.warn('写入检查更新时间失败', err)
    }
}

/** 一轮检查：拉远端 → 自动更新 → 推全量 → 推检查更新结果 */
export async function runCheckSweep({ stateFile, logger = null }) {
    let catalog
    try {
        catalog = await readCatalog()
    } catch (err) {
        logger?.warn('自动检查更新：远端索引不可用', err)
        return null
    }
    const autoUpdates = await runAutoUpdateSweep(catalog)
    if (autoUpdates.length > 0) await pushSnapshot()
    // 结果在自动更新之后生成，results 反映更新后的当前版本
    const result = await buildCheckResult()
    result.autoUpdates = autoUpdates
    await pushUpdateCheck(result)
    await writeCheckedAt(stateFile, Date.parse(result.checkedAt) || Date.now())
    return result
}

/** 启动后按上次检查时间安排下一次；retryMs 用于本轮失败后的退避 */
export function startCheckScheduler({ stateFile, logger = null }) {
    let timer = null
    let stopped = false

    const schedule = async (retryMs = 0) => {
        if (stopped) return
        const last = await readCheckedAt(stateFile)
        let delay
        if (retryMs > 0) {
            delay = retryMs
        } else if (last <= 0) {
            delay = CHECK_INTERVAL_MS // 从未检查过：启动后满 6h，不做启动即检查
        } else {
            const due = last + CHECK_INTERVAL_MS
            const wait = due - Date.now()
            delay = wait > 0 ? wait : OVERDUE_DELAY_MS
        }
        logger?.info(`下次自动检查更新：${Math.round(delay / 1000)}s 后`)
        timer = setTimeout(async () => {
            if (stopped) return
            let ok = false
            try {
                ok = (await runCheckSweep({ stateFile, logger })) !== null
            } catch (err) {
                logger?.warn('自动检查更新失败', err)
            }
            void schedule(ok ? 0 : FAIL_RETRY_MS)
        }, delay)
        timer.unref?.()
    }

    void schedule()
    return () => {
        stopped = true
        if (timer) clearTimeout(timer)
    }
}
