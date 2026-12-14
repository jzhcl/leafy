import { convertFileSrc } from '@tauri-apps/api/core'
import { isFileExists } from '@renderer/lib/file'

/** 供 iframe 文档用的 asset URL：逐段编码、保留目录分隔符 */
export function toAssetPageUrl(path: string): string {
    const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '')
    const encoded = normalized.split('/').map((seg) => encodeURIComponent(seg)).join('/')
    return `http://asset.localhost/${encoded}`
}

/** Fisher–Yates 洗牌，返回新数组。 */
export function shuffle<T>(arr: readonly T[]): T[] {
    const a = arr.slice()
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[a[i], a[j]] = [a[j], a[i]]
    }
    return a
}

/**
 * 验证播放链接是否可用：
 * - 本地路径：检查文件是否存在。
 * - 在线链接：发起 HEAD 请求，以实际响应状态过滤 403/404 等不可用链接；
 *   若服务器不支持 HEAD（405），退化为带 Range 的 GET（仅取状态码，不下载 body）。
 *   任意网络层失败或超时均视为不可用。
 * @returns 链接可用返回 true，否则 false。
 */
/** 判断是否为 http(s) 在线链接（与本地文件路径区分）。 */
export function isNetworkUrl(url: string): boolean {
    return /^https?:\/\//i.test(url)
}

/**
 * 本地绝对路径 → file:// URL。
 * Windows 盘符路径需要三段斜杠（file:///C:/...），POSIX 路径两段即可。
 * 内部对路径做 encodeURI，使含中文/空格等非 ASCII 字符的路径也能被浏览器正确解析。
 */
export function toFileUrl(path: string): string {
    const norm = path.replace(/\\/g, '/')
    const prefix = /^[a-zA-Z]:/.test(norm) ? 'file:///' : 'file://'
    return prefix + encodeURI(norm)
}

/** asset 协议 URL：`http://asset.localhost/<encodeURIComponent(路径)>`。 */
const ASSET_URL = /^https?:\/\/asset\.localhost\/?/i

/**
 * 渲染格式：把存储值（`file://` 或裸路径）转成 DOM 可直接加载的地址。
 *
 * Tauri 下 dev 源是 `http://127.0.0.1:1420`、正式包是 `tauri://localhost`，WebView2 对
 * 非 file 源加载 `file://` 子资源一律拒绝（报 `Not allowed to load local resource`）——
 * 本地资源只能走 asset 协议。
 *
 * 存储格式与渲染格式分离：写 DB / 设置的仍是 `file://` 或裸路径，只在喂给 DOM 时转一次。
 * 空串、`blob:`/`data:`、已是 asset 形态、远程 `http(s)` 原样返回；`file://` 先反解成裸路径。
 * 返回值可直接追加 `?v=` 等 query。
 */
export function toMediaUrl(value: string): string {
    if (!value) return value
    if (/^(blob|data):/i.test(value)) return value
    if (ASSET_URL.test(value)) return value
    if (/^https?:\/\//i.test(value)) return value
    if (/^file:\/\//i.test(value)) {
        const path = fromFileUrl(value)
        return path ? convertFileSrc(path) : value
    }
    return convertFileSrc(value.replace(/\\/g, '/'))
}

/**
 * 播放地址归一化：本地值（`file://` 或裸路径）转成 DOM 可加载的 asset 地址；
 * 在线 / blob / data 原样返回。
 */
export function toPlayableUrl(url: string): string {
    if (!url) return url
    if (isNetworkUrl(url) || /^(blob|data):/i.test(url)) return url
    return toMediaUrl(url)
}

/** 是否是本地文件的 file:// 地址 */
function isFileUrl(url?: string): boolean {
    return !!url && /^file:\/\//i.test(url)
}

/**
 * file:// URL → 本地绝对路径。不是 file:// 或不合法时返回 null。
 * 与 `toFileUrl` 互逆（编码/斜杠差异都在这里吃掉）。
 */
export function fromFileUrl(url?: string): string | null {
    if (!isFileUrl(url)) return null
    const rest = (url as string).slice('file://'.length)
    let path: string
    try {
        path = decodeURI(rest)
    } catch {
        return null
    }
    // file:///C:/a.jpg → /C:/a.jpg：Windows 盘符前那一根斜杠要去掉
    if (/^\/[a-zA-Z]:/.test(path)) path = path.slice(1)
    return path || null
}

export async function validateLink(link: string, timeoutMs = 8000): Promise<boolean> {
    if (!link) return false
    if (!isNetworkUrl(link)) return await isFileExists(link)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        const res = await fetch(link, { method: 'HEAD', signal: controller.signal })
        if (res.ok) return true
        // 405 表示服务器不支持 HEAD，改用带 Range 的 GET（只取状态码，不读取 body）。
        if (res.status === 405) {
            const r2 = await fetch(link, {
                method: 'GET',
                headers: { Range: 'bytes=0-0' },
                signal: controller.signal,
            })
            return r2.status === 200 || r2.status === 206
        }
        return false
    } catch {
        return false
    } finally {
        clearTimeout(timer)
    }
}
