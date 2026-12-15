import { LRUCache } from 'lru-cache'

/**
 * 在线播放链接的内存缓存。
 *
 * 取向：
 * - 键 `${songId}:${请求时目标音质}`，值记录实际交付的 `{ quality, url }`。
 *   插件按目标档位就近选档、实际档位可能不同，所以键与值里的 quality 分开存。
 * - TTL 按插件返回的 `expiresIn`（秒）设置并预留 30 秒安全余量；
 *   `expiresIn` 缺省 / 非正数 / 扣掉余量后 ≤ 0 则不入缓存。
 * - 试听链接不入缓存（由调用方保证不传进来）。
 * - 链接提前失效时由 `invalidateLink()` 剔除，下次重取。
 */
const CACHE_SAFETY_MS = 30_000

interface CacheEntry {
    /** 实际交付音质 */
    quality: Quality
    url: string
}

/** 缓存条目对外暴露的形态 */
export interface CachedLink {
    quality: Quality
    url: string
}

const cache = new LRUCache<string, CacheEntry>({ max: 500 })

const key = (songId: string, quality: Quality): string => `${songId}:${quality}`

/** expiresIn（秒）→ 缓存毫秒；不可用返回 0 */
function ttlMs(expiresIn: number | undefined): number {
    if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) return 0
    const ms = expiresIn * 1000 - CACHE_SAFETY_MS
    return ms > 0 ? ms : 0
}

/** 取缓存的播放链接（过期/未命中返回 undefined）。 */
export function getCachedLink(songId: string, quality: Quality): CachedLink | undefined {
    const hit = cache.get(key(songId, quality))
    return hit ? { ...hit } : undefined
}

/**
 * 记下刚取到的有效播放链接。
 * @param targetQuality 本次请求的目标音质（缓存键）
 * @param link 插件返回的实际链接；`expiresIn` 缺省则不缓存
 */
export function setCachedLink(
    songId: string,
    targetQuality: Quality,
    link: { quality: Quality; url: string; expiresIn?: number },
): void {
    const ttl = ttlMs(link.expiresIn)
    if (ttl <= 0) return
    cache.set(key(songId, targetQuality), { quality: link.quality, url: link.url }, { ttl })
}

/**
 * 剔除缓存：给了 `quality`（实际播放音质）则删命中该实际音质或键为该音质的条目；
 * 不给则删该歌曲的所有条目。
 * 两个调用点：播放失败（链接提前失效）、删除歌曲（不留无用条目）。
 */
export function invalidateLink(songId: string, quality?: Quality): void {
    const prefix = `${songId}:`
    if (quality) {
        for (const k of cache.keys()) {
            if (!k.startsWith(prefix)) continue
            const hit = cache.peek(k)
            if (k === key(songId, quality) || hit?.quality === quality) cache.delete(k)
        }
        return
    }
    for (const k of cache.keys()) {
        if (k.startsWith(prefix)) cache.delete(k)
    }
}
