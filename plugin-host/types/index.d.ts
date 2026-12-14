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

        /**
         * 创建歌单时提交的数据。
         * 与宿主 `leafy.Playlist` 同构，但只含插件可写的字段；
         * `id` / 时间戳由宿主生成。
         */
        interface Playlist {
            name: string
            description?: string
            pic?: string
            /** 来源插件标识（排除 local）；不填由插件进程补 */
            pluginId?: string
            /** 源站歌单主键 */
            pluginPlaylistId?: string
            meta?: { [property: string]: unknown }
        }

        /** getSongLink 的结果：直链、无结果、或 音质→链接 映射 */
        type SongLink = string | null | { [quality: string]: string }

        /** searchSuggest / hotSearch 的响应 */
        interface SuggestResult {
            items: string[]
        }

        /** 插件运行状态：启用 / 禁用 / 异常（安装后默认启用） */
        type State = 'enabled' | 'disabled' | 'error'

        /** 可安装的一个插件（__list 返回的数组元素） */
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

        /** 已安装的一个插件（host:snapshot 的 installed[]） */
        interface Info {
            id: string
            name: string
            /** 歌曲展示「所属插件」时的标签；缺省回落到 name（过长时渲染端截断） */
            alias?: string
            /** 当前版本 */
            version: string
            /** 版本发布时间；暂不接数据源，恒为 null */
            versionPublishedAt: string | null
            /** 安装时间 */
            installedAt?: string
            description: string
            home_url: string
            /** 图标地址：包内图标为本地绝对路径（渲染端走 asset 协议），否则为市场索引的远端地址 */
            icon?: string | null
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

        /** host:snapshot 的载荷 */
        interface HostSnapshot {
            /** node 来源：system = 主机自带，bundled = 应用自行安装 */
            runtimeKind: 'system' | 'bundled' | 'unknown'
            /** 插件进程实际运行的 Node 版本，如 v22.14.0 */
            nodeVersion: string
            /** 已安装插件全量列表 */
            installed: Info[]
        }

        /** __checkUpdate 的单项结果 */
        interface UpdateCheckItem {
            id: string
            /** 检查时的本地版本；渲染侧据此判断结论是否已过期 */
            local: string
            /** 远端最新版本；拿不到时为 null */
            latest: string | null
            /** 最新版本发布时间；暂不接数据源，恒为 null */
            latestPublishedAt: string | null
            hasUpdate: boolean
            /** 检查失败原因（缺主页地址 / 网络失败 / 远端没给版本号）；成功时为 null */
            error: string | null
        }

        /** 一次自动更新成功的记录 */
        interface AutoUpdateRecord {
            pluginId: string
            fromVersion: string
            toVersion: string
            /** 更新时间 */
            updatedAt: string
            /** 标注为自动更新 */
            auto: true
        }

        /** 检查更新结果：host:updateCheck 推送与 __checkUpdate 返回共用同一形状 */
        interface UpdateCheckResult {
            /** 检查时间 */
            checkedAt: string
            results: UpdateCheckItem[]
            /** 只在 6 小时自动推送时有值；主动检查返回不带此字段 */
            autoUpdates?: AutoUpdateRecord[]
        }

        /** 更新日志的一个版本块 */
        interface ChangelogEntry {
            version: string
            /** 标题里的 YYYY-MM-DD；没写日期时为 null */
            date: string | null
            /** 该版本的正文（原文，未渲染） */
            body: string
        }

        /** __changelog 的返回 */
        interface ChangelogResult {
            id: string
            /** ok = 有内容；empty = 插件没写更新日志；unavailable = 拿不到 */
            status: 'ok' | 'empty' | 'unavailable'
            /** 按原文顺序，最新版本在前是约定 */
            entries: ChangelogEntry[]
            /** status 为 unavailable 时的原因 */
            reason?: string
        }

    }
}
