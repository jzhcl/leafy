/**
 * leafy 插件模板 —— 音乐源插件入口。
 *
 * 契约：在 setup(ctx) 里用 ctx.registerCommand 注册命令；宿主按 plugin.json 的声明取用。
 * 命令 handler 统一收一个 args 对象，provider handler 也是同一个形状。
 *
 *   search({ keyword, page, pageSize }) → { songs: Song[], total, isEnd }
 *   searchSuggest({ keyword })          → { items: string[] }
 *   hotSearch({})                       → { items: string[] }
 *   getSongLink({ meta, quality })      → string URL | { [quality]: string }
 *   getSongLyric({ meta })              → { lyric, tlyric?, klyric?, rlyric? }
 */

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
 * 插件入口：只调一次，能力全部从 ctx 拿。
 * 返回的对象可提供 dispose()，停用或宿主关闭时调用，用于清理定时器 / 连接。
 */
export function setup(ctx) {
    ctx.registerCommand('search', ({ keyword = '', page = 1, pageSize = 20 }) => {
        const kw = String(keyword).trim().toLowerCase()
        const hits = CATALOG.filter(
            (s) => s.name.toLowerCase().includes(kw) || s.singer[0]?.name.includes(kw),
        )
        const start = (page - 1) * pageSize
        return {
            songs: hits.slice(start, start + pageSize),
            total: hits.length,
            isEnd: start + pageSize >= hits.length,
        }
    })

    ctx.registerCommand('searchSuggest', ({ keyword = '' }) => {
        const kw = String(keyword).trim().toLowerCase()
        return { items: CATALOG.filter((s) => s.name.toLowerCase().includes(kw)).map((s) => s.name) }
    })

    ctx.registerCommand('hotSearch', () => ({ items: CATALOG.map((s) => s.name) }))

    ctx.registerCommand('getSongLink', ({ meta = {}, quality = 'Standard' }) => {
        const id = meta.id ?? meta.songId
        if (!id) return null
        return `https://example.invalid/audio/${encodeURIComponent(String(id))}?q=${encodeURIComponent(quality)}`
    })

    ctx.registerCommand('getSongLyric', ({ meta = {} }) => {
        if (!meta.id) return { success: false }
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
 *       handler: ({ meta, quality }) => `https://example.invalid/upstream/${meta.id}`,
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
