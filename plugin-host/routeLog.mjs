/**
 * 路由记录：每次契约命令调用完成后的日志 + 插件进程内存缓存。
 *
 * 只记已完成的调用（没有在途记录，也不推送）；渲染端进入「路由」页时经 api.js 的
 * __routes 读取。磁盘按天一行一条 JSON（routes-YYYY-MM-DD.ndjson，保留 30 天）；
 * 内存里缓存最近查看过的若干天，避免每次打开页面都重读文件。
 */
import { appendFile, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const FILE_RE = /^routes-(\d{4}-\d{2}-\d{2})\.ndjson$/
const RETENTION_DAYS = 30
const CACHE_DAYS = 5
const MAX_LIMIT = 200

let routeDir = ''
let logger = null
/** day -> 记录数组（旧 → 新，与写入顺序一致） */
const dayCache = new Map()
let writeQueue = Promise.resolve()
let cleanedDay = ''

const pad2 = (n) => String(n).padStart(2, '0')

/** 本地日期段 YYYY-MM-DD */
const localDay = (ms) => {
    const d = new Date(ms)
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

const dayFile = (day) => join(routeDir, `routes-${day}.ndjson`)

/** 初始化路由日志目录并清理过期文件；由 host.mjs 调用，探针可用独立目录重复初始化 */
export async function initRouteLog({ dir, log = null }) {
    routeDir = resolve(dir)
    logger = log
    dayCache.clear()
    writeQueue = Promise.resolve()
    cleanedDay = ''
    await mkdir(routeDir, { recursive: true })
    await pruneOldFiles(Date.now())
}

async function listDays() {
    let names
    try {
        names = await readdir(routeDir)
    } catch {
        return []
    }
    const days = []
    for (const name of names) {
        const m = FILE_RE.exec(name)
        if (m) days.push(m[1])
    }
    return days.sort((a, b) => b.localeCompare(a))
}

async function pruneOldFiles(now) {
    const days = await listDays()
    const cutoff = new Date(now)
    cutoff.setHours(0, 0, 0, 0)
    cutoff.setDate(cutoff.getDate() - (RETENTION_DAYS - 1))
    const cutoffDay = localDay(cutoff.getTime())
    for (const day of days) {
        if (day >= cutoffDay) continue
        try {
            await rm(dayFile(day), { force: true })
        } catch (err) {
            logger?.warn?.(`清理过期路由日志失败：${day}`, err)
        }
    }
    for (const day of [...dayCache.keys()]) {
        if (day < cutoffDay) dayCache.delete(day)
    }
    cleanedDay = localDay(now)
}

async function maybePrune(now) {
    if (localDay(now) !== cleanedDay) await pruneOldFiles(now)
}

/** 把某天挪到缓存队尾（最近使用），超出天数上限时淘汰最久未用的 */
function touchDay(day) {
    const records = dayCache.get(day)
    if (!records) return
    dayCache.delete(day)
    dayCache.set(day, records)
    while (dayCache.size > CACHE_DAYS) {
        const oldest = dayCache.keys().next().value
        dayCache.delete(oldest)
    }
}

async function loadDay(day) {
    const cached = dayCache.get(day)
    if (cached) {
        touchDay(day)
        return cached
    }
    let raw = ''
    try {
        raw = await readFile(dayFile(day), 'utf8')
    } catch (err) {
        if (err?.code !== 'ENOENT') logger?.warn?.(`读取路由日志失败：${day}`, err)
    }
    const records = []
    for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
            const record = JSON.parse(line)
            if (record && typeof record === 'object' && typeof record.id === 'string' && Array.isArray(record.chains)) {
                records.push(record)
            }
        } catch {
            // 单行损坏只跳过该行，不让整份日志失效
        }
    }
    dayCache.set(day, records)
    while (dayCache.size > CACHE_DAYS) {
        const oldest = dayCache.keys().next().value
        dayCache.delete(oldest)
    }
    return records
}

/**
 * 追加一条已完成的路由记录。
 * 落盘成功后才进内存缓存；写盘失败向调用方抛出，由调用方决定只记日志。
 */
export async function recordRoute(record) {
    if (!routeDir) throw new Error('路由日志尚未初始化')
    const at = Number(record.at) || Date.now()
    const day = localDay(at)
    await maybePrune(at)
    const line = JSON.stringify(record) + '\n'
    const task = writeQueue.then(async () => {
        await mkdir(routeDir, { recursive: true })
        await appendFile(dayFile(day), line, 'utf8')
    })
    writeQueue = task.catch(() => {})
    await task
    if (dayCache.has(day)) {
        const list = dayCache.get(day)
        if (!list.some((r) => r.id === record.id)) list.push(record)
        touchDay(day)
    }
}

/**
 * 读取已完成的路由记录（新 → 旧）。
 * day 缺省为最新一天；before 为已取到的最旧一条 id（游标向后取），offset 为跳过的条数（分页）。
 * limit 默认 100，上限 200。返回 { days, day, records, total, offset, hasMore }。
 */
export async function listRoutes({ day = '', before = '', limit = 100, offset = 0 } = {}) {
    if (!routeDir) return { days: [], day: '', records: [], total: 0, offset: 0, hasMore: false }
    const now = Date.now()
    await maybePrune(now)
    const days = await listDays()
    const wanted = typeof day === 'string' ? day.trim() : ''
    const targetDay = wanted || days[0] || localDay(now)
    const records = await loadDay(targetDay)
    const ordered = records.slice().reverse()
    let start = 0
    if (typeof before === 'string' && before) {
        const index = ordered.findIndex((r) => r.id === before)
        if (index >= 0) start = index + 1
    } else {
        start = Math.max(0, Math.floor(Number(offset) || 0))
    }
    const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 100)), MAX_LIMIT)
    const page = ordered.slice(start, start + safeLimit)
    return {
        days,
        day: targetDay,
        records: page,
        total: ordered.length,
        offset: start,
        hasMore: start + page.length < ordered.length,
    }
}
