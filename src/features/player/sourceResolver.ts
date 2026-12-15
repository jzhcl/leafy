import { resolveQuality } from './resolveQuality'
import { getCachedLink, setCachedLink } from './linkCache'
import { probeLocalFallback, probeLocalFile, requestPluginLink, type PickedLink, type ProbeSink } from './linkProviders'
import { isOk } from '@shared/result'


/**
 * 取源编排层：把「音质策略 + 各 provider」按序串起来，返回结构化结果。
 *
 * - 不读设置：偏好（首选音质）以 `ctx.preferred` 值入参；
 * - 不写提示层：本地探测结果经 `ctx.onProbe` 回调出去，由唯一消费点施加；
 * - 不认识播放引擎：谁拿这条源去播由调用方决定 —— 所以下载器也能复用它。
 *
 * 顺序：
 *  ① 本地文件（目标音质对应的那份存在即用）
 *  ② 内存链接缓存（完整链接，TTL 来自插件 expiresIn，见 `linkCache`）
 *  ③ 插件（完整链接直接采用；试听链接先暂存、不立即返回、也不进缓存）
 *  ④ 本地兜底（本地其它音质的文件优先于③暂存的试听链接；本地也没有才回退用试听）
 */

/** 这条源是从哪一支拿到的（诊断用，也是「该不该清缺失标记」的判据） */
export type SourceOrigin = 'local' | 'cache' | 'plugin' | 'fallback'

export interface ResolvedSource {
    quality: Quality
    url: string
    from: SourceOrigin
    /** 是否为试听片段（本地 / 缓存恒为 false） */
    isTrial: boolean
    /** 试听片段在原曲内的区间（毫秒）；仅 isTrial 时存在 */
    trial?: { startMs: number; endMs: number }
    /** 在线链接有效期（秒）；仅在线来源透传，缺省表示未知/不缓存 */
    expiresIn?: number
}

export interface ResolveFailure {
    reason: 'no-quality' | 'local-missing' | 'local-denied' | 'provider-unavailable'
    /** 已经是给用户看的中文，调用方直接透传给 `PLAYER.ERROR` / toast */
    message: string
}

export type ResolveOutcome =
    | { kind: 'ok'; source: ResolvedSource }
    | { kind: 'fail'; failure: ResolveFailure }

export interface ResolveContext {
    /** 用户偏好的档位 */
    preferred: Quality
    /** 本地探测出口（提示层由调用方施加）。省略 = 不关心 */
    onProbe?: ProbeSink
}

const ok = (source: ResolvedSource): ResolveOutcome => ({ kind: 'ok', source })
const fail = (reason: ResolveFailure['reason'], message: string): ResolveOutcome => ({
    kind: 'fail',
    failure: { reason, message },
})

/** 「没权限读本地文件」的固定前缀 */
const LOCAL_DENIED_PREFIX = '没有权限读取本地文件'

export function isLocalDeniedFailure(message: string): boolean {
    return message.startsWith(LOCAL_DENIED_PREFIX)
}

/**
 * 读不了的本地文件，文案要说清「是没授权，不是文件丢了、更不是格式不支持」。
 *
 * macOS 上这类目录（下载 / 桌面 / 文稿）由 TCC 管，用户只能去系统设置里放行；
 * 其他平台多半是权限位问题。
 */
function deniedMessage(path: string): string {
    const how = window.env.platform === 'darwin'
        ? '到「系统设置 → 隐私与安全性 → 文件与文件夹」中允许 leafy 访问后重试'
        : '请检查该文件的权限后重试'
    return `${LOCAL_DENIED_PREFIX}：${path}。${how}`
}

/** 试听链接的 ResolvedSource 形态 */
function trialSource(picked: PickedLink): ResolvedSource {
    return {
        quality: picked.quality,
        url: picked.url,
        from: 'plugin',
        isTrial: true,
        ...(picked.trial ? { trial: picked.trial } : {}),
        ...(picked.expiresIn !== undefined ? { expiresIn: picked.expiresIn } : {}),
    }
}

export async function resolveSource(
    song: leafy.Song,
    requested: Quality | undefined,
    ctx: ResolveContext,
): Promise<ResolveOutcome> {
    const qR = resolveQuality(song, requested, ctx.preferred)
    if (!isOk(qR)) return fail('no-quality', qR.error)
    const targetQuality = qR.value

    // ① 本地文件：由 provider 探测，能读即用
    const local = await probeLocalFile(song, targetQuality, ctx.onProbe)
    if (local.picked) return ok({ ...local.picked, from: 'local' })

    // 纯本地身份：这份文件就代表这首歌，读不了 / 不在都到此为止，不再往下找在线
    if (song.pluginId === 'local') {
        return fail(
            local.deniedPath ? 'local-denied' : 'local-missing',
            local.deniedPath ? deniedMessage(local.deniedPath) : `本地文件已丢失：${song.name}`,
        )
    }

    // ② 内存链接缓存
    const cached = getCachedLink(song.id, targetQuality)
    if (cached) return ok({ quality: cached.quality, url: cached.url, isTrial: false, from: 'cache' })

    // ③ 插件：完整链接直接采用并缓存；试听链接先暂存，交给 ④ 判断本地能否胜过它
    let providerError: string | null = null
    let heldTrial: PickedLink | null = null
    if (song.pluginId) {
        const { picked, error } = await requestPluginLink(song, targetQuality)
        if (picked) {
            if (picked.isTrial) {
                heldTrial = picked
            } else {
                setCachedLink(song.id, targetQuality, {
                    quality: picked.quality,
                    url: picked.url,
                    expiresIn: picked.expiresIn,
                })
                return ok({
                    quality: picked.quality,
                    url: picked.url,
                    from: 'plugin',
                    isTrial: false,
                    ...(picked.expiresIn !== undefined ? { expiresIn: picked.expiresIn } : {}),
                })
            }
        } else {
            providerError = error
        }
    }

    // ④ 本地兜底：本地文件（其它音质）优先于试听链接
    const fallback = await probeLocalFallback(song, targetQuality, ctx.onProbe)
    if (fallback.picked) return ok({ ...fallback.picked, from: 'fallback' })
    if (heldTrial) return ok(trialSource(heldTrial))

    // 在线也拿不到，而本地那份是「读不了」而非「不在」→ 权限才是要用户动手的那一条
    const deniedPath = local.deniedPath ?? fallback.deniedPath
    if (deniedPath) return fail('local-denied', deniedMessage(deniedPath))

    return fail('provider-unavailable', providerError ?? '当前歌曲无可用播放链接')
}
