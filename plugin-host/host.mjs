#!/usr/bin/env node
/**
 * leafy 插件进程入口 —— 组合根：装配模块、管理进程生死。
 *
 * 顺序：初始化插件注册表 → 加载 api.js（模块加载即自注册能力）→ 起 server → 握手 → 退出清理。
 * 传输：本地 HTTP + JSON-RPC 风格一问一答（POST /rpc），零依赖。
 * 响应：api.js 构造 { code: 200, msg, data } / { code: 400, msg }，rpc 只透传。
 * 握手：监听成功后 stdout 第一行输出 {ready, port, token, pid, protocol}；
 * 之后 stdout 不写任何东西，所有日志走 stderr 并由 Rust 转进按天日志。
 *
 * 用法：node host.mjs --plugins-dir <dir> --token <t> [--port 0]
 */

import process from 'node:process'
import { join, resolve } from 'node:path'
import { Logger } from './Context.mjs'
import { plugins } from './plugins.mjs'
import { Server, PROTOCOL } from './server.mjs'
import { startCatalogSync } from './catalog.mjs'

function argOf(name, fallback = '') {
    const i = process.argv.indexOf(`--${name}`)
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const pluginsDir = resolve(argOf('plugins-dir'))
const token = argOf('token')
const portArg = Number(argOf('port', '0'))

if (!pluginsDir) {
    console.error('[ERROR] [PluginHost] 缺少 --plugins-dir')
    process.exit(2)
}

const logger = new Logger()

// ① 注册表先就位：handler 在请求到来时读取该单例
plugins.init({ pluginsDir, dataDir: join(pluginsDir, '.data'), logger })
logger.info(`插件目录 ${pluginsDir}`)

// ①.5 清理崩溃残留的孤儿版本目录（新目录已落盘、清单未切换的 <id>@<version>）
try {
    await plugins.gcOrphanDirs()
} catch (err) {
    logger.warn('孤儿插件目录清理失败', err)
}

// ② 加载 api.js 触发 handle() 自注册，须在 new Server 之前完成
const { errorResponse, catalogCache } = await import('./api.js')
const { runAutoUpdateSweep } = await import('./autoUpdate.mjs')
// 后台刷新索引与每个插件的元数据（6 小时一次；读上次刷新时间安排，重启不重拉）。
startCatalogSync({
    cacheFile: catalogCache(),
    logger,
    // 只信 remote 来源 —— 每次拿到新鲜远端索引后做一轮自动更新扫描
    onRemoteRefresh: (c) => void runAutoUpdateSweep(c),
})

// ③ server 的失败响应由 api 的 errorResponse 格式化
const server = new Server({ token, logger, formatError: errorResponse })

let stopping = false
async function shutdown(reason) {
    if (stopping) return
    stopping = true
    logger.info(`退出：${reason}`)
    try {
        await server.stop()
        await plugins.disposeAll()
    } catch (err) {
        logger.warn('退出时清理失败', err)
    }
    process.exit(0)
}

process.on('uncaughtException', (err) => logger.error('未捕获异常', err))
process.on('unhandledRejection', (err) => logger.error('未处理的 rejection', err))
process.stdin.resume()
process.stdin.on('end', () => shutdown('stdin 关闭'))
process.stdin.on('close', () => shutdown('stdin 关闭'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

try {
    const port = await server.start(portArg)
    process.stdout.write(
        JSON.stringify({ ready: true, protocol: PROTOCOL, port, token, pid: process.pid }) + '\n',
    )
} catch (err) {
    logger.error('启动失败', err)
    process.exit(3)
}
