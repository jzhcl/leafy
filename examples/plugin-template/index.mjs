/**
 * leafy 插件模板 —— 音乐源插件入口。
 *
 * 契约：在 setup(ctx) 里用 ctx.registerCommand 注册命令；宿主按 plugin.json 的声明取用。
 * 命令 handler 统一收一个 args 对象，provider handler 也是同一个形状。
 *
 *   search({ keyword, type, page, pageSize })      → { items: Song[], total, isEnd }
 *   searchSuggest({ keyword })                     → { items: string[] }
 *   hotSearch({})                                  → { items: string[] }
 *   getSongLink({ pluginSongId, meta, quality })   → string URL | { [quality]: string }
 *   getSongLyric({ pluginSongId, meta })           → { lyric, tlyric?, klyric?, rlyric? }
 *
 * `Song` 就是 `leafy.Plugin.Song`：与 `leafy.Song` 同构，只去掉宿主字段
 * （id / isLiked / downloadQualities / createdAt / updatedAt / supportQualities / 拼音）。
 * 插件私有字段放 `meta.plugin[自己的 pluginId]`，宿主不解释、取链取词时原样回传。
 */

/** 示例数据：真实插件在这里请求音源 API。 */
const CATALOG = [
    {
        pluginSongId: 'demo-1',
        name: '示例歌曲一',
        album: '示例专辑',
        singer: '示例歌手',
        duration: 214,
        meta: {
            // 音质只给数值事实，展示串（"5.2 MB"）由宿主派生
            qualityInfo: [
                { type: 'Standard', br: 128000, bytes: 3400000, sr: 44100 },
                { type: 'HQ', br: 320000, bytes: 8600000, sr: 44100 },
            ],
        },
    },
    {
        pluginSongId: 'demo-2',
        name: '示例歌曲二',
        album: '示例专辑',
        singer: '示例歌手',
        duration: 186,
        meta: {
            qualityInfo: [{ type: 'Standard', br: 128000, bytes: 2900000, sr: 44100 }],
        },
    },
]

/**
 * 插件入口：只调一次，能力全部从 ctx 拿。
 * 返回的对象可提供 dispose()，停用或宿主关闭时调用，用于清理定时器 / 连接。
 */
export function setup(ctx) {
    /** 插件私有数据：宿主原样存进 meta.plugin[pluginId]，取链取词时原样回传 */
    const privateOf = (meta) => meta?.plugin?.[ctx.pluginId] ?? {}

    ctx.registerCommand('search', ({ keyword = '', type = 'song', page = 1, pageSize = 20 }) => {
        // type 目前只会是 'song'（宿主拦截其它值），保留形参供后续扩展
        const kw = String(keyword).trim().toLowerCase()
        const hits = CATALOG.filter(
            (s) => s.name.toLowerCase().includes(kw) || s.singer.toLowerCase().includes(kw),
        )
        const start = (page - 1) * pageSize
        return {
            items: hits.slice(start, start + pageSize),
            total: hits.length,
            isEnd: start + pageSize >= hits.length,
        }
    })

    ctx.registerCommand('searchSuggest', ({ keyword = '' }) => {
        const kw = String(keyword).trim().toLowerCase()
        return { items: CATALOG.filter((s) => s.name.toLowerCase().includes(kw)).map((s) => s.name) }
    })

    ctx.registerCommand('hotSearch', () => ({ items: CATALOG.map((s) => s.name) }))

    ctx.registerCommand('getSongLink', ({ pluginSongId, meta = {}, quality = 'Standard' }) => {
        // 主键在 pluginSongId 上；插件自己的 mid / file 这类字段在 meta.plugin[pluginId] 里
        const { mid, file } = privateOf(meta)
        if (!pluginSongId) return null
        const id = file ?? mid ?? pluginSongId
        return `https://example.invalid/audio/${encodeURIComponent(String(id))}?q=${encodeURIComponent(quality)}`
    })

    ctx.registerCommand('getSongLyric', ({ pluginSongId, meta = {} }) => {
        const { mid } = privateOf(meta)
        if (!pluginSongId && !mid) return { success: false }
        return { lyric: '[00:00.00]示例歌词\n[00:03.00]由插件模板提供' }
    })

    ctx.logger.info(`插件 ${ctx.pluginId} 已初始化，数据目录 ${ctx.paths.dataDir}`)

    return {
        dispose() {
            // 清理资源；没有需要清理的东西时可以省略 dispose。
        },
    }
}

/**
 * provider 写法示意（需在 plugin.json 的 contributions.providers 里先声明）：
 *
 *   ctx.registerProvider('qq-music', 'getSongLink', {
 *       priority: 10,
 *       handler: ({ pluginSongId, meta, quality }) =>
 *           `https://example.invalid/upstream/${encodeURIComponent(pluginSongId)}`,
 *   })
 *
 * 链解析由插件进程按 priority 降序尝试，失败或禁用后回退到原插件。
 */

/** SDK 本地能力示意：storage 按插件隔离，写在 ctx.paths.dataDir 下。 */
export async function demoStorageUsage(ctx) {
    const count = Number((await ctx.sdk.storage.get('count')) ?? 0) + 1
    await ctx.sdk.storage.set('count', count)
    return count
}
