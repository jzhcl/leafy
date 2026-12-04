/**
 * leafy 插件模板 —— 音乐源插件入口。
 *
 * 契约说明（渲染端真正消费的形状，见 src/features/search/searchService.ts 等）：
 *   search(query, { page, pageSize }) → { songs: LP.Plugin.Song[], total, isEnd }
 *   searchSuggest(keyword)           → { items: string[] }
 *   hotSearch()                      → { items: string[] }
 *   getSongLink(meta, { quality })   → string URL | { [quality]: string }
 *   getSongLyric(meta)               → { lyric, tlyric?, klyric?, rlyric? }
 *
 * 导出形态约定（宿主尚未实现加载，按 magpie 的 hook 约定设计）：
 *   每个命令 = 一个具名导出函数；宿主按 `commands[action]` 取，缺失即报错。
 *
 * ⚠️ 当前状态：host.mjs 只做「发现」，不会 import main、不会调用这些函数，
 *    也不会注入 lp。本文件是契约的参考实现，等宿主实现加载层后即可直接运行。
 */

/** 注入的宿主 SDK（见 lp.d.ts）。宿主未实现前恒为 undefined，故全部可选调用。 */
let lp

/**
 * 激活入口（约定）：宿主加载模块后调用一次，传入 SDK。
 * 签名是设计建议，宿主侧未落地；插件不应假设它一定被调用。
 */
export function activate(sdk) {
    lp = sdk
}

/** 示例数据：真实插件在这里请求音源 API。 */
const CATALOG = [
    {
        id: 'demo-1',
        name: '示例歌曲一',
        album: { name: '示例专辑' },
        singer: [{ name: '示例歌手' }],
        duration: 214,
        supportQualities: [{ type: 'Standard' }, { type: 'HQ' }],
    },
    {
        id: 'demo-2',
        name: '示例歌曲二',
        album: { name: '示例专辑' },
        singer: [{ name: '示例歌手' }],
        duration: 186,
        supportQualities: [{ type: 'Standard' }],
    },
]

/**
 * 搜索。`pluginId` 不要自己填 —— 渲染端 normalizePluginResult 会按来源插件回填。
 * 返回 { songs, total, isEnd }；也可直接返回数组（渲染端兼容，但分页信息会丢）。
 */
export function search(query, { page = 1, pageSize = 20 } = {}) {
    const kw = String(query ?? '').trim().toLowerCase()
    const hits = CATALOG.filter(
        (s) => s.name.toLowerCase().includes(kw) || s.singer[0]?.name.includes(kw),
    )
    const start = (page - 1) * pageSize
    return {
        songs: hits.slice(start, start + pageSize),
        total: hits.length,
        isEnd: start + pageSize >= hits.length,
    }
}

/** 搜索建议：只返回纯文本词条，渲染端拿去当搜索关键词。 */
export function searchSuggest(keyword) {
    const kw = String(keyword ?? '').trim().toLowerCase()
    return { items: CATALOG.filter((s) => s.name.toLowerCase().includes(kw)).map((s) => s.name) }
}

/** 热门搜索：无参数，同样只返回纯文本词条。 */
export function hotSearch() {
    return { items: CATALOG.map((s) => s.name) }
}

/**
 * 取播放链接。参数 `meta` 是歌曲落库时插件自己塞的任意数据（见 LP.Song.meta），
 * 宿主原样传回。`quality` 是用户偏好，插件可降级并如实返回实际音质。
 * 两种返回都被接受：字符串 URL，或 { Standard: url, HQ: url } 映射。
 */
export function getSongLink(meta = {}, { quality = 'Standard' } = {}) {
    const id = meta.id ?? meta.songId
    if (!id) return null
    return `https://example.invalid/audio/${encodeURIComponent(String(id))}?q=${encodeURIComponent(quality)}`
}

/**
 * 取歌词。`success: false` 表示「这首歌没有歌词」，渲染端当作无歌词而非失败。
 * 逐字歌词 `klyric` 的形状见 LP.Plugin.SongLyric。
 */
export function getSongLyric(meta = {}) {
    if (!meta.id) return { success: false }
    return { lyric: '[00:00.00]示例歌词\n[00:03.00]由插件模板提供' }
}

/** SDK 用法示例（宿主接通后才能用，所以是可选调用） */
export function demoSdkUsage() {
    lp?.ui?.showView?.('template.settings', { data: { from: 'demo' } })
    lp?.message?.('info', '插件模板被加载了')
}
