/**
 * 插件业务契约（插件命令的入参 / 返回值，机器可读定义）。
 *
 * 全局脚本：顶层不能有 import / export，靠 tsconfig.json 的 include 自动发现；
 * 渲染端直接写 leafy.Plugin.Song，不需要（也不应该）import。
 * 这里只放插件业务契约（Song / SongLyric / SearchResult / SongLink）；
 * __list 的返回形状在 src/shared/types/plugin.d.ts。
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
    }
}
