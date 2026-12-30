#!/usr/bin/env node
/**
 * leafy 插件进程入口 —— 组合根：装配模块、管理进程生死。
 *
 * 传输：stdio 自定义协议，一行一条 JSON。
 *   stdin = 宿主写 req/ack/exit；stdout = 插件写 ready/res/push；stderr = 崩溃兜底。
 * 顺序：日志出口 → 插件注册表 → api.js 自注册能力 → dispatch → transport → ready → 退出清理。
 * 日志：业务/请求日志由本进程自己落 <log-dir>/plugin-YYYY-MM-DD.log，与宿主日志分开；
 *   stdout 是协议专用道，第三方代码往 stdout 打印会污染协议，故早期把 console.log/info/debug 转 stderr。
 *
 * 用法：node host.mjs --plugins-dir <dir> --log-dir <dir>
 */

import process from 'node:process'
import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Logger } from './Context.mjs'
import { plugins } from './plugins.mjs'
import { createDispatcher } from './server.mjs'
import { createTransport, bindPushEmitter } from './transport.mjs'
import { initRouteLog } from './routeLog.mjs'

function argOf(name, fallback = '') {
    const i = process.argv.indexOf(`--${name}`)
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const pluginsDir = resolve(argOf('plugins-dir'))
const logDir = resolve(argOf('log-dir'))

if (!pluginsDir || !logDir) {
    console.error('[ERROR] [PluginHost] 缺少 --plugins-dir / --log-dir')
    process.exit(2)
}

/** 路由日志目录：与宿主日志目录同级（<app_data>/routes），按天保留 30 天 */
const routeDir = resolve(logDir, '..', 'routes')

// stdout 是协议专用道：任何代码直接 console.log 都会插入非法帧，一律转 stderr
console.log = (...args) => console.error(...args)
console.info = (...args) => console.error(...args)
console.debug = (...args) => console.error(...args)

const pad2 = (n) => String(n).padStart(2, '0')

/** 本地日期段 YYYY-MM-DD */
function localDate(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 本地时间戳 HH:mm:ss.SSS */
function localStamp(d) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

/** 按天日志文件 */
function dailyLogFile(date) {
    return join(logDir, `plugin-${date}.log`)
}

/** 插件日志保留天数，超过保留期的旧文件在启动 / 跨天时清掉 */
const LOG_RETENTION_DAYS = 7

function pruneOldLogs() {
    try {
        const cutoff = new Date()
        cutoff.setHours(0, 0, 0, 0)
        cutoff.setDate(cutoff.getDate() - (LOG_RETENTION_DAYS - 1))
        for (const name of readdirSync(logDir)) {
            const m = /^plugin-(\d{4}-\d{2}-\d{2})\.log$/.exec(name)
            if (!m) continue
            const day = new Date(`${m[1]}T00:00:00`)
            if (!Number.isNaN(day.getTime()) && day < cutoff) {
                try {
                    rmSync(join(logDir, name), { force: true })
                } catch {
                    // 单个旧文件删不掉不影响写日志
                }
            }
        }
    } catch {
        // 目录不可读时静默跳过
    }
}

let logReady = false
try {
    mkdirSync(logDir, { recursive: true })
    logReady = true
    pruneOldLogs()
} catch (err) {
    console.error(`[ERROR] [PluginHost] 日志目录不可用：${err}`)
}

let logDate = ''

const sink = (line) => {
    const now = new Date()
    const text = `[${localStamp(now)}] ${line}\n`
    if (!logReady) {
        console.error(text.trimEnd())
        return
    }
    // 进程跨天不重启时也要切到新一天的日志文件，并顺手清理过期日志
    const date = localDate(now)
    if (date !== logDate) {
        logDate = date
        pruneOldLogs()
    }
    try {
        appendFileSync(dailyLogFile(date), text)
    } catch {
        console.error(text.trimEnd())
    }
}

const logger = new Logger('', sink)

// ① 注册表先就位：handler 在请求到来时读取该单例
plugins.init({ pluginsDir, dataDir: join(pluginsDir, '.data'), logger })
logger.info(`插件目录 ${pluginsDir}`)

// ①.1 路由日志：与宿主日志同级的 routes/ 目录（按天、保留 30 天）
try {
    await initRouteLog({ dir: routeDir, log: logger })
} catch (err) {
    logger.warn('路由日志初始化失败，路由记录将不可用', err)
}

// ①.5 清理崩溃残留的孤儿版本目录（新目录已落盘、清单未切换的 <id>@<version>）
try {
    await plugins.gcOrphanDirs()
} catch (err) {
    logger.warn('孤儿插件目录清理失败', err)
}

// ② 加载 api.js 触发 handle() 自注册，须在 createDispatcher / transport 之前完成
const { errorResponse, stateFile, pushSnapshot } = await import('./api.js')
const { startCheckScheduler } = await import('./autoUpdate.mjs')
const stopScheduler = startCheckScheduler({ stateFile: stateFile(), logger })

const dispatch = createDispatcher({ formatError: errorResponse, logger })
const transport = createTransport({ logger, dispatch })
bindPushEmitter(transport)

let stopping = false
async function shutdown(reason) {
    if (stopping) return
    stopping = true
    logger.info(`退出：${reason}`)
    try {
        stopScheduler()
        await plugins.disposeAll()
    } catch (err) {
        logger.warn('退出时清理失败', err)
    }
    transport.close()
    process.exit(0)
}

process.on('uncaughtException', (err) => logger.error('未捕获异常', err))
process.on('unhandledRejection', (err) => logger.error('未处理的 rejection', err))
process.on('leafy:exit', (reason) => void shutdown(reason))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

try {
    // 能力表与 transport 都已就位，此刻起可以接 req
    transport.ready(process.pid)
    logger.info('已装配，stdin/stdout 协议就绪（stdout 首行已写）')
    // 启动后激活 enabled 插件
    try {
        const { activated, failed } = await plugins.activateEnabled()
        if (activated.length) logger.info(`启动激活插件：${activated.join(', ')}`)
        if (failed.length) logger.warn(`启动激活失败：${failed.map((f) => f.id).join(', ')}`)
    } catch (err) {
        logger.error('启动激活插件阶段出错', err)
    }
    await pushSnapshot()
} catch (err) {
    logger.error('启动失败', err)
    process.exit(3)
}
