/**
 * 插件业务契约（插件命令的入参 / 返回值，机器可读定义）。
 *
 * 全局脚本：顶层不能有 import / export，靠 tsconfig.json 的 include 自动发现；
 * 渲染端直接写 leafy.Plugin.Song，不需要（也不应该）import。
 * 运行时类型（PlayMode / PlayState / Quality / KrcLine / QueueRef …）不在这里，也不加命名空间。
 */
declare namespace leafy {
    namespace Plugin {
        /** 插件返回 / 宿主传给插件 的歌曲数据 */
        type Song = Omit<
            leafy.Song,
            | 'id'
            | 'pluginId'
            | 'isLiked'
            | 'downloadQualities'
            | 'createdAt'
            | 'updatedAt'
            | 'supportQualities'
            | 'namePinyin'
            | 'albumPinyin'
            | 'singerPinyin'
        > & {
            /** 来源插件 ID。插件通常不填，由宿主在聚合处注入（`searchService` / `createSongFromPlugin`） */
            pluginId?: string
            /** 插件可自带拼音；缺省或空串时宿主用 pinyin-pro 生成 */
            namePinyin?: string
            albumPinyin?: string
            singerPinyin?: string
            /** 扩展元数据；插件不提供时宿主按 `{}` 落库 */
            meta?: leafy.SongMeta
        }

        /**
         * 搜索结果项：一首歌 + 本次搜索的补充信息。
         *
         * 与 `Song` 分开是因为两者表达的不是同一件事：
         * `Song` 描述「插件向宿主添加的这首歌」，是歌曲的必要信息，会落库；
         * `SearchItem` 描述「这次搜索返回的这一项」，只在搜索页内存里活一轮。
         * 后续的热度（排序依据）、命中位置等都归这里，不要往 `Song` 上加。
         */
        interface SearchItem extends Song {
            /**
             * 歌词命中片段。源站在「按歌词搜」时返回的 2~3 行摘要，可含 `<b>` 高亮标记。
             * 原样返回，由渲染层切成安全片段再上屏，插件不要自己剥标签。
             */
            lyricSnippet?: string[]
        }

        /** 插件返回的歌词；无歌词时用 { success: false } */
        interface SongLyric {
            lyric: string
            tlyric?: string
            klyric?: KrcLine[]
            rlyric?: string | KrcLine[]
            [property: string]: unknown
        }

        /** search 的结果；插件也允许直接返回 `SearchItem[]`。`items` 与宿主响应的字段名保持一致 */
        interface SearchResult {
            items: SearchItem[]
            total?: number
            isEnd?: boolean
        }

        /** getSongLink 的结果：直链、无结果、或 音质→链接 映射 */
        type SongLink = string | null | { [quality: string]: string }

        /** searchSuggest / hotSearch 的响应 */
        interface SuggestResult {
            items: string[]
        }

        /** 插件运行状态：启用 / 禁用 / 异常（安装后默认启用） */
        type State = 'enabled' | 'disabled' | 'error'

        /** 可安装的一个插件（__list 的 plugins[]） */
        interface CatalogEntry {
            id: string
            name: string
            /** 最新版本（来自插件包 plugin.json；拉取失败时为 null） */
            version: string | null
            description: string
            home_url: string
            /** 图标地址；无图标时为 null */
            icon: string | null
        }

        /** 已安装的一个插件（__list 的 installed_plugins[]） */
        interface Info {
            id: string
            name: string
            /** 插件标识，界面显示优先用 label || name */
            label?: string
            /** 当前版本 */
            version: string
            description: string
            home_url: string
            /** 图标地址；暂用远端地址，无图标时为 null */
            icon: string | null
            /** 安装目录绝对路径 */
            dirPath: string
            /** 是否随索引刷新自动更新（清单缺省视为开启） */
            autoUpdate: boolean
            /** 插件目录下存在 page.html 时，其绝对路径 */
            pagePath?: string
            state: State
            error?: string
            /** 命令及其开关 */
            commands: { command: string; title: string; enable: boolean }[]
            /** 提供者及其开关 */
            providers: { toPluginId: string; command: string; title: string; enable: boolean }[]
        }

        /** __list 的返回 */
        interface ListResult {
            /** 可安装列表（索引缓存，零外网请求） */
            plugins: CatalogEntry[]
            /** 已安装列表 */
            installed_plugins: Info[]
        }
    }
}
