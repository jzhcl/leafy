import { ensureAssetDirAllowed, probeFileAccess } from '@renderer/lib/file'
import { pluginClient } from '@renderer/lib/plugin-client'
import type { FileAccess } from '@shared/types/file'
import { nearestFirst } from './resolveQuality'


/**
 * 取源的两个 provider：本地文件 / 插件。
 *
 * - 不做副作用。本地探测出的结论只通过 `ProbeSink` 回调交给调用方。
 * - 不读设置。偏好（首选音质）以具体档位传进来的。
 * - 只回答「有没有、是什么」，不决定「用不用」（那是编排层的事）。
 */

/**
 * 本地探测的出口：每次探测后立刻回调，调用方据此维护「文件缺失」提示层。
 * 立刻回调（而不是事后批量）是为了保持时序 ——
 * 否则提示层的写入会推迟到一次插件网络往返之后。
 *
 * `access` 有三态，`denied`（在磁盘上但没权限读）不能被当成缺失：
 * 标成缺失会让列表把它灰成「文件已丢失」，用户会去别处找文件。
 */
export type ProbeSink = (path: string, access: FileAccess) => void

/** 一条已定档的可用链接 */
export interface PickedLink {
    /** 实际交付音质 */
    quality: Quality
    /** 本地路径或在线 http(s) 地址 */
    url: string
    /** 是否为试听片段（本地文件恒为 false） */
    isTrial: boolean
    /** 试听片段在原曲内的区间（毫秒）；仅 isTrial:true 时存在 */
    trial?: { startMs: number; endMs: number }
    /** 在线链接有效期（秒）；缺省 = 宿主不缓存 */
    expiresIn?: number
}

/**
 * 本地探测结果。
 *
 * `deniedPath` 与 `picked` 互斥：记录里有这份文件、但它读不了（无权限）。
 */
export interface LocalProbe {
    picked: PickedLink | null
    deniedPath: string | null
}

/** 默认的探测出口：不关心（下载器等消费方不需要提示层） */
const NOOP_SINK: ProbeSink = () => {
}

const NOTHING: LocalProbe = { picked: null, deniedPath: null }

/**
 * 步骤①：目标音质对应的那份本地文件。
 * @returns 命中则 `picked`；文件在记录里但读不了 → 回调 `denied` 并给出 `deniedPath`
 */
export async function probeLocalFile(
    song: leafy.Song,
    targetQuality: Quality,
    onProbe: ProbeSink = NOOP_SINK,
): Promise<LocalProbe> {
    const local = song.downloadQualities?.find((q) => q.type === targetQuality)
    if (!local?.path) return NOTHING

    const access = await probeFileAccess(local.path)
    onProbe(local.path, access)
    if (access === 'ok') {
        // 文件可读但所在目录未必在 asset 白名单里（启动后新下载 / 改了下载目录）→ 先按需放行再交出去
        await ensureAssetDirAllowed(local.path)
        return { picked: { quality: targetQuality, url: local.path, isTrial: false }, deniedPath: null }
    }
    return access === 'denied' ? { picked: null, deniedPath: local.path } : NOTHING
}

/**
 * 步骤④：本地兜底 —— 从这首歌已下载的本地文件里按「最接近目标音质」挑一个能读的。
 * 在线路径失败、或插件只给到试听链接时使用（本地文件优先于试听）。
 */
export async function probeLocalFallback(
    song: leafy.Song,
    targetQuality: Quality,
    onProbe: ProbeSink = NOOP_SINK,
): Promise<LocalProbe> {
    const downloaded = song.downloadQualities ?? []
    if (!downloaded.length) return NOTHING

    let deniedPath: string | null = null
    for (const q of nearestFirst(targetQuality)) {
        const hit = downloaded.find((d) => d.type === q && d.path)
        if (!hit?.path) continue
        const access = await probeFileAccess(hit.path)
        onProbe(hit.path, access)
        if (access === 'ok') {
            await ensureAssetDirAllowed(hit.path)
            return { picked: { quality: q, url: hit.path, isTrial: false }, deniedPath: null }
        }
        // 记下第一个读不了的：全部失败时要拿它出「没权限」的文案，而不是「没链接」
        deniedPath ??= access === 'denied' ? hit.path : null
    }
    return { picked: null, deniedPath }
}

/**
 * 步骤③：向插件请求链接。
 *
 * @returns 命中的链接（`picked`）或给用户看的中文失败原因（`error`）
 */
export async function requestPluginLink(
    song: leafy.Song,
    targetQuality: Quality,
): Promise<{ picked: PickedLink | null; error: string | null }> {
    let results: leafy.Plugin.CommandResult<leafy.Plugin.SongLink>[]
    try {
        results = await pluginClient.request<leafy.Plugin.CommandResult<leafy.Plugin.SongLink>[]>('getSongLink', {
            song,
            quality: targetQuality,
        })
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        return { picked: null, error: `通过插件【${song.pluginId}】获取链接失败：${reason}` }
    }

    const item = Array.isArray(results)
        ? (results.find((r) => r.pluginId === song.pluginId) ?? results[0])
        : undefined
    if (!item) return { picked: null, error: `插件【${song.pluginId}】未返回链接数据` }
    if (!item.success) {
        return { picked: null, error: item.error?.message ?? `插件【${song.pluginId}】未返回可用的播放链接` }
    }

    const value = item.value
    if (!value || typeof value.url !== 'string' || !value.url) {
        return { picked: null, error: `插件【${song.pluginId}】返回的链接数据格式无法识别` }
    }

    return {
        picked: {
            quality: value.quality,
            url: value.url,
            isTrial: Boolean(value.isTrial),
            ...(value.trial ? { trial: value.trial } : {}),
            ...(value.expiresIn !== undefined ? { expiresIn: value.expiresIn } : {}),
        },
        error: null,
    }
}
