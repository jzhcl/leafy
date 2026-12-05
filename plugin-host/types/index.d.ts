/**
 * 插件 ↔ 渲染端的数据契约（唯一机器可读定义）。
 *
 * 全局脚本：顶层不能有 import / export，靠 tsconfig.json 的 include 自动发现；
 * 渲染端直接写 leafy.Plugin.Song，不需要（也不应该）import。
 * api.js 的注释只引用这里的名字，不重复定义字段。
 * 运行时类型（PlayMode / PlayState / Quality / KrcLine / QueueRef …）不在这里，也不加命名空间。
 */
declare namespace leafy {
    namespace Plugin {
        /** 插件返回的歌曲（渲染端按来源回填 pluginId） */
        interface Song {
            id: string
            name: string
            album: { id?: string; name: string; [property: string]: unknown }
            singer: { id?: string; name: string; [property: string]: unknown }[]
            /** 秒 */
            duration: number
            pic?: string
            supportQualities: { type: Quality; size?: string | number; [property: string]: unknown }[]
            pluginId: string
            /** 插件私有扩展（取链用的 meta 随 song 原样回传） */
            [property: string]: unknown
        }

        /** 插件返回的歌词；无歌词时用 { success: false } */
        interface SongLyric {
            lyric: string
            tlyric?: string
            klyric?: KrcLine[]
            rlyric?: string | KrcLine[]
            [property: string]: unknown
        }

        /** search 的结果；插件也允许直接返回 Song[] */
        interface SearchResult {
            songs: Song[]
            total?: number
            isEnd?: boolean
        }

        /** getSongLink 的结果：直链、无结果、或 音质→链接 映射 */
        type SongLink = string | null | { [quality: string]: string }

        /** __list 返回的插件信息（按 plugins.mjs 实际输出，不是旧声明的形状） */
        interface PluginInfo {
            id: string
            name: string
            version: string
            label?: string
            description?: string
            author?: string
            homePage?: string
            enabled: boolean
            state: 'installed' | 'active' | 'error'
            error?: string
            dirPath: string
            pagePath?: string
            menus: object[]
            commands: (string | { command: string; title?: string })[]
            providers: { targetPlugin?: string; command: string; title?: string }[]
            config: {
                commands: { [command: string]: { enabled: boolean } }
                providers: { [key: string]: { enabled: boolean } }
            }
        }

        /** 索引里的一条插件（尚未安装，供安装列表与安装流程用） */
        interface CatalogEntry {
            id: string
            name: string
            version: string
            /** 在插件仓库里的相对目录 */
            path: string
            description?: string
            author?: string
            /** 除 id / name 外可用来指代该插件的短名 */
            aliases: string[]
            /** 安装时要装进插件目录的依赖（包名 → 版本） */
            dependencies: { [name: string]: string }
        }

        /** __catalog() 的返回 */
        interface Catalog {
            /** 取自哪一层：远端 / 磁盘缓存 / 内嵌快照 */
            origin: 'remote' | 'cache' | 'builtin'
            source: string
            version: number
            plugins: CatalogEntry[]
            /** 拿不到新鲜远端索引时的原因；origin 为 remote 时为 null */
            error: string | null
        }
    }
}
