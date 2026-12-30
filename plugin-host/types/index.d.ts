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

        /**
         * 评论附图（源站支持图片评论且本条带图时才有）。
         * 普通配图（无 sticker）宿主显示方形缩略图并可点击放大；贴图/表情仅小尺寸原样展示。
         */
        interface SongCommentImage {
            /** 图片地址（http(s)） */
            url: string
            /** 表情 / 贴图 */
            sticker?: boolean
        }

        /** 被回复对象：评论在源站的主键 + 昵称 */
        interface SongCommentReplyTo {
            /** 被回复评论在源站的主键（楼主的顶层评论 id，或同楼里另一条回复的 id） */
            id: string
            /** 被回复者昵称 */
            nickname: string
        }

        /** 一条歌曲评论：顶层评论与回复共用同一形状，靠 replyTo 区分 */
        interface SongComment {
            /** 评论在源站的主键 */
            id: string
            /** 评论正文 */
            content: string
            /** 评论者展示信息 */
            user: {
                /** 昵称 */
                nickname: string
                /** 头像地址（http(s)）；无则省略 */
                avatar?: string
            }
            /** 发表时间（毫秒时间戳） */
            createdAt: number
            /** 点赞数；源站不提供时省略 */
            likedCount?: number
            /**
             * 本条是回复时给出：被回复的评论 id 与昵称；省略 = 顶层评论。
             * 顶层列表（getSongComments 的 items / hot / recentHot）里不应出现带 replyTo 的条目，
             * 回复只在 getSongCommentReplies 的结果里返回，由宿主嵌套展示在所属顶层评论下。
             */
            replyTo?: SongCommentReplyTo
            /**
             * 回复数：仅顶层评论有，无回复或源站不提供时省略。
             * 宿主据此显示「查看 N 条回复」，展开时调用 getSongCommentReplies。
             */
            replyCount?: number
            /** 附图；无图或源站不支持时省略 */
            images?: SongCommentImage[]
        }

        /**
         * 评论列表统一的分页返回，四条列表命令共用：
         *  - `getSongComments`：全部评论（顶层评论，按时间倒序，最新在前）；
         *  - `getSongHotComments`：精彩评论（顶层评论，按源站热度 / 精选排序）；
         *  - `getSongRecentHotComments`：近期热评（顶层评论，个别平台特有）；
         *  - `getSongCommentReplies`：某条顶层评论下的回复（按源站顺序，通常时间正序）。
         *
         * 入参固定为 `{ song, page, pageSize }`（回复另带 `commentId`），`page` 从 1 开始；
         * 除回复列表外，`items` 只放顶层评论（不带 replyTo），回复不混入顶层列表。
         * 平台没有某个分类时，只要不声明对应命令即可；宿主按声明决定是否出现该页签。
         */
        interface SongCommentPage {
            /** 当前页条目；顶层评论列表里不含回复 */
            items: SongComment[]
            /** 是否已到最后一页；当前页没有数据时必须为 true */
            isEnd: boolean
            /** 该列表的条目总数（如全部评论总数）；拿不到时省略 */
            total?: number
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

        /**
         * 内容区命令统一的分页返回。
         *
         * 入参固定为 `{ page, pageSize }`：`page` 从 1 开始，`pageSize` 由宿主传入
         */
        interface PagedResult<T> {
            /** 当前页条目，最多 pageSize 条；顺序即展示顺序，没有数据时为空数组 */
            items: T[]
            /**
             * 是否已到最后一页。
             * 当前页没有数据时必须为 true。
             */
            isEnd: boolean
        }

        /** 推荐歌曲条目 */
        interface RecommendSongItem extends Song {
            /**
             * 扩展元数据：源站能提供的字段尽量填齐（如 singers / albumId / albumTrack /
             * releaseDate / qualityInfo / access / plugin），源没有的子字段省略。
             */
            meta: SongMeta
            /** 推荐理由文案；没有就省略 */
            reason?: string
            /** 条目标签 / 角标文案，可多个；没有就省略 */
            tags?: string[]
        }

        /** 推荐歌单摘要 */
        interface RecommendPlaylistSummary {
            /** 源站歌单主键，字符串形式；用于列表 key 与详情定位 */
            pluginPlaylistId: string
            /** 歌单名称 */
            name: string
            /** 封面图片地址；无封面时省略 */
            pic?: string
            /** 歌单简介；列表接口拿不到时省略，详情可补 */
            description?: string
            /** 创建者昵称；拿不到时省略 */
            creator?: string
            /** 创建者头像地址；拿不到时省略 */
            creatorAvatar?: string
            /** 曲目数量；未知时省略 */
            trackCount?: number
            /** 播放量；未知或只有展示文案时省略 */
            playCount?: number
            /** 标签名列表；无标签时省略 */
            tags?: string[]
            /** 插件私有数据 */
            meta?: { [property: string]: unknown }
        }

        /** 推荐歌单详情 */
        interface RecommendPlaylistDetail extends RecommendPlaylistSummary {
            /** 完整曲目列表 */
            songs: Song[]
        }

        /** 榜单前几名歌曲的预览（用于榜单卡片的封面拼贴） */
        interface TopListSongPreview {
            /** 源站歌曲主键 */
            pluginSongId: string
            /** 歌曲名称 */
            name: string
            /** 歌手名（多歌手按源站顺序用「 & 」连接）；平台不提供时省略 */
            singer?: string
            /** 歌曲封面（通常为专辑封面）地址；无则省略 */
            pic?: string
        }

        /** 排行榜摘要 */
        interface TopListSummary {
            /** 源站榜单主键 */
            pluginTopListId: string
            /** 榜单名称 */
            name: string
            /** 封面图片地址；无封面时省略 */
            pic?: string
            /** 榜单简介；无则省略 */
            description?: string
            /** 更新频率的可读文案；平台没有就省略 */
            updateFrequency?: string
            /** 榜单分组名；平台没有就省略 */
            group?: string
            /** 榜单曲目数量；未知时省略 */
            trackCount?: number
            /**
             * 榜单前几名歌曲的预览（通常 3 首，按排名顺序）。
             * 用于榜单卡片用歌曲封面拼贴展示；平台不提供时省略，此时卡片退回用 pic。
             */
            topSongs?: TopListSongPreview[]
            /** 插件私有数据 */
            meta?: { [property: string]: unknown }
        }

        /** 榜单详情 */
        interface TopListDetail extends TopListSummary {
            /** 完整曲目列表 */
            songs: Song[]
        }

        /** getSongLink 成功时插件返回的业务数据 */
        interface SongLink {
            /**
             * 链接是否为试听片段。
             * 为 true 时 trial 应给出区间；
             * 进度条/歌词限制范围等 UI 以后依赖 trial。
             */
            isTrial: boolean
            /**
             * 试听片段在原曲内的区间（毫秒，从 0 起算）。
             * 仅 isTrial:true 时存在。
             */
            trial?: {
                /** 试听起始时间（毫秒，相对原曲开头） */
                startMs: number
                /** 试听结束时间（毫秒，相对原曲开头） */
                endMs: number
            }
            /**
             * 实际交付音质。
             * 例如请求 SQ 但上游降级返回 128k，则应写 'Standard'。
             */
            quality: Quality
            /**
             * 链接有效期（秒，从本次响应生成时刻起算）。
             * 缺省 = 宿主不缓存该链接；宿主按此设置缓存 TTL。
             */
            expiresIn?: number
            /** 可直接播放的 http(s) 绝对地址（不允许本地路径） */
            url: string
        }

        /**
         * 契约命令（search / searchSuggest / hotSearch / getSongLink / getSongLyric /
         * getSongCommentCount / getSongComments / getSongHotComments / getSongRecentHotComments /
         * getSongCommentReplies / getRecommendDaily / getRecommendPlaylists /
         * getRecommendPlaylistDetail / getRecommendNewSongs / getTopLists / getTopListDetail）
         * 的插件进程响应信封。`__` 前缀内置命令不使用此形状（仍为 { code, msg, data }）。
         * `getSongCommentCount` 成功时 value 为评论总数（number），其余命令见各自类型注释。
         *
         * 链式与聚合：
         *  - 每条契约命令对「某个插件身份」都按链执行：provider 增强与 target 自身按 priority 降序
         *    （同 priority 时 provider 先于 target，再按 pluginId 升序）；provider 优先级由用户在宿主侧编排；
         *  - 链上每项独立开关：自身命令或某个增强被禁用只让该项 skipped，只要还有启用项该身份仍可服务；
         *  - 聚合命令（search / searchSuggest / hotSearch / getRecommendDaily /
         *    getRecommendPlaylists / getRecommendNewSongs / getTopLists）对每个可服务的插件身份
         *    各跑一条链，results 每项对应一个身份（顺序按 pluginId 升序）；
         *  - 指名命令（getSongLink / getSongLyric / getSongCommentCount / getSongComments /
         *    getSongHotComments / getSongRecentHotComments / getSongCommentReplies /
         *    getRecommendPlaylistDetail / getTopListDetail）只对一个身份执行，results 长度为 1；
         *  - 请求级失败（未知方法 / 没有可用插件 / 没有能处理此命令的插件）code=400 且 results=[]。
         */
        interface CommandResponse<T = unknown> {
            /** 200 = 已分发执行（单个插件身份失败仍为 200，体现在 CommandResult.success）；400 = 请求级失败 */
            code: 200 | 400
            /** 响应消息：200 固定为 'Success'；400 为失败原因 */
            msg: string
            /** 每个可服务的插件身份一项；200 时为数组（可能每项 success:false），400 时为空数组 */
            results: CommandResult<T>[]
        }

        /**
         * 某个插件身份 × 某条契约命令 的最终结果（CommandResponse.results 的一项）。
         * pluginId 是命令归属的插件身份（宿主分配到的那个），不一定实际应答；
         * 实际执行方见 trace.attempts[trace.picked].pluginId。
         */
        interface CommandResult<T = unknown> {
            /** 命令归属的插件 id（聚合时即该插件身份；不一定是实际应答方） */
            pluginId: string
            /** 是否得到可用结果，恒等于 trace.picked !== null */
            success: boolean
            /** 仅 success:true 时存在：被采纳尝试（trace.picked）的原始返回值 */
            value?: T
            /**
             * 仅 success:false 时存在：失败依据尝试的错误。
             * 失败依据 = 按计划顺序最后一个被实际执行且未成功的 attempt（target 存在时通常就是它）。
             */
            error?: CommandError
            /**
             * 本次命令的执行链：计划全集（含 skipped / not-attempted）+ 最终采纳下标。
             *
             * 插件进程据此生成路由记录（路由页展示执行过程）；必须保留并随响应返回，
             * 不要按「渲染端暂不消费」清理。
             */
            trace: CommandTrace
        }

        /** 一次插件命令执行的完整链路（计划中的全部企图 + 最终采纳项） */
        interface CommandTrace {
            /**
             * 计划中的全部企图（不是只记录实际试过的）：
             *  - 短路后未轮到的项保留为 not-attempted；
             *  - 执行前即可确定不可用的项保留为 skipped。
             *
             * 顺序：priority 降序 → 同 priority 时 provider 先于 target → 同为 provider 按 pluginId 升序。
             */
            attempts: CommandAttempt[]
            /**
             * 最终采纳项在 attempts 中的下标；无可用结果时为 null。
             * 非 null 时必指向 status:'success' 的项；对应值即 CommandResult.value。
             */
            picked: number | null
        }

        /**
         * 计划中的一次企图（某插件身份的一条命令，实际可能由 provider 或 target 执行）。
         *
         * status 判定：
         *  - success       handler 正常返回（结果可用；不代表被采纳，看 trace.picked）
         *  - failure       插件 handler 主动 throw（普通 Error 或带 code 标注的错误）
         *  - error         调用层错误：超时、激活失败、provider 未注册 handler 等
         *  - skipped       按配置/状态有意不调用（提供者插件被禁用、增强开关关闭、自身命令被禁用等）
         *  - not-attempted 本来可参与，但前序已短路，未轮到
         *
         * 自身命令被禁用只会让 target 这一项记为 skipped，不代表整个身份不可服务：
         * 只要链上还有启用的增强，该身份仍在 results 里。
         */
        interface CommandAttempt {
            /** 该企图实际执行的插件 id（provider 是提供者插件 id；target 是归属插件 id） */
            pluginId: string
            /** provider = 外派增强；target = 归属插件自己处理 */
            kind: 'provider' | 'target'
            /** 优先级（越大越先）；provider 由用户编排（缺省 0），target 固定 0 锚点 */
            priority: number
            /** 该企图的状态（见接口注释） */
            status: 'success' | 'failure' | 'error' | 'skipped' | 'not-attempted'
            /**
             * 仅 skipped / not-attempted 存在：跳过或未轮到的原因。
             * 例如「该增强已被禁用」「提供者插件已被禁用」「自身命令已被禁用」「前序已短路」。
             */
            detail?: string
            /** 仅 failure / error 存在：错误标注 + 信息 */
            error?: CommandError
            /** 实际调用耗时（毫秒）；skipped / not-attempted 不存在 */
            durationMs?: number
            /** 仅 success 存在：该次调用 handler 的原始返回值 */
            result?: unknown
        }

        /**
         * 错误对象（插件进程统一生成）。
         *
         * - failure：来自插件 handler throw。code 是可选标注（预置错误类通过 ctx.sdk.errors
         *   提供：bad-request / unavailable / login-required / vip-required / network；
         *   普通 Error 无 code），message 直接作为用户提示文案。
         * - error：调用层生成。code 为 'timeout' | 'internal'，message 为诊断信息。
         */
        interface CommandError {
            /** 错误类型标注（可选）；普通 Error 或无法标注时省略该字段 */
            code?: string
            /** 用户可读文案（failure）或诊断信息（error） */
            message: string
        }

        /** 命令链候选（ChainInfo.candidates 的一项） */
        interface ChainCandidate {
            /** provider 是提供增强的插件 id；target 是该身份自己 */
            pluginId: string
            kind: 'provider' | 'target'
            /** 候选显示名：provider 取增强声明的 title，target 取命令声明的 title */
            title: string
            /** 链内排序优先级（越大越先）；target 固定 0 锚点，provider 缺省 0 */
            priority: number
            /** 该项开关：provider 为增强开关，target 为自身命令开关 */
            enable: boolean
        }

        /**
         * 一个插件身份 × 一条命令的链快照（宿主按真实计划顺序算好，渲染端只渲染）。
         * 包含被禁用的候选与暂无效的能力（enable:false），供插件详情编排与恢复。
         */
        interface ChainInfo {
            /** 命令归属的插件身份 */
            receiverId: string
            command: string
            /** 命令显示名：优先自身声明 title，否则取增强声明 title */
            title: string
            /** 该身份是否声明了此命令（不论是否启用） */
            own: boolean
            /** 当前是否可服务 */
            enable: boolean
            /** 全部候选，顺序即执行顺序；含 target（若自身有声明） */
            candidates: ChainCandidate[]
        }

        /** 路由记录中单个 attempt（剥掉原始 result，只保留命令自身给出的 resultSummary） */
        interface RouteAttemptRecord {
            pluginId: string
            kind: 'provider' | 'target'
            priority: number
            status: 'success' | 'failure' | 'error' | 'skipped' | 'not-attempted'
            detail?: string
            error?: CommandError
            durationMs?: number
            /** 仅成功尝试且该命令提供了摘要时存在；字段由各命令自行决定 */
            resultSummary?: unknown
        }

        /** 路由记录中某个插件身份的一条链 */
        interface RouteChainRecord {
            receiverId: string
            success: boolean
            error?: CommandError
            /** 该链耗时（毫秒；含该链首个 attempt 触发的插件激活时间） */
            durationMs: number
            picked: number | null
            attempts: RouteAttemptRecord[]
        }

        /** 一条已完成的路由记录（一次契约命令调用；聚合命令含多条链） */
        interface RouteRecord {
            /** 路由 id（完成时刻 + 进程内序号，供列表分页与选中） */
            id: string
            /** 完成时间（毫秒时间戳） */
            at: number
            command: string
            /** 路由名称 */
            title?: string
            /** true = 聚合命令（多条 chain）；false = 指名命令（一条） */
            aggregate: boolean
            /** 整条路由总耗时（毫秒；聚合为并发墙钟耗时） */
            durationMs: number
            /** 指名命令的请求目标插件 id；请求级失败（无链路）时同样保留 */
            receiverId?: string
            /** 请求级失败原因（无可用插件 / 没有能处理此命令的身份）；有链路时不存在 */
            error?: string
            /** 请求参数摘要（可识别字段；不含整首歌等大对象） */
            request?: Record<string, unknown>
            /** 实际执行的链；请求级失败时为空数组 */
            chains: RouteChainRecord[]
        }

        /** __routes 的返回 */
        interface RouteListResult {
            /** 磁盘上有的日期列表（新→旧） */
            days: string[]
            /** 本次返回对应的日期（YYYY-MM-DD） */
            day: string
            /** 该日路由记录（新→旧） */
            records: RouteRecord[]
            /** 该日路由总条数（用于分页） */
            total: number
            /** 本次返回的起始偏移 */
            offset: number
            /** 本页之后还有记录 */
            hasMore: boolean
        }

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
            /** 作者 */
            author: string | null
        }

        /** 已安装插件的同步摘要（host:snapshot 的 installed[]） */
        interface Info {
            id: string
            name: string
            /** 歌曲展示「所属插件」时的标签；缺省回落到 name（过长时渲染端截断） */
            alias?: string
            /** 当前版本 */
            version: string
            /** 安装时间（ISO 时间；更新不改变） */
            installedAt?: string
            /** 插件目录下存在 page.html 时，其绝对路径（插件页面弹窗入口） */
            pagePath?: string
            state: State
            error?: string
        }

        /** 一个当前可服务的能力（host:snapshot 的 capabilities[]） */
        interface CapabilityInfo {
            pluginId: string
            command: string
        }

        /** 插件详情展示字段（__pluginDetail 的 info）：进入详情 / 设置时按需读取 */
        interface PluginDetailInfo {
            description: string
            /** 作者 */
            author?: string
            home_url: string
            /** 图标地址：包内图标为本地绝对路径（渲染端走 asset 协议），否则为市场索引的远端地址 */
            icon?: string | null
            /** 是否随索引刷新自动更新（清单缺省视为开启） */
            autoUpdate: boolean
            /** 当前安装版本在 CHANGELOG.md 中的发布日期（YYYY-MM-DD）；缺失时为 null */
            versionPublishedAt: string | null
        }

        /** __pluginDetail 的返回：详情展示字段 + 该插件相关的命令链 */
        interface PluginDetailResult {
            id: string
            info: PluginDetailInfo
            /** 该插件作为 receiver 的链 ∪ 它作为 provider 涉及的链；顺序同全量链 */
            chains: ChainInfo[]
        }

        /** host:snapshot 的载荷 */
        interface HostSnapshot {
            /** 快照版本：每次推送递增，用于缓存失效与按需详情重取 */
            rev: number
            /** node 来源：system = 全局 Node，bundled = 内置 Node */
            runtimeKind: 'system' | 'bundled' | 'unknown'
            /** 插件进程实际运行的 Node 版本，如 v22.14.0 */
            nodeVersion: string
            /** 已安装插件全量摘要 */
            installed: Info[]
            /** 当前可服务的能力索引：只含 canServeCommand 为真的 (身份, 命令) */
            capabilities: CapabilityInfo[]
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

        /** __readme 的返回 */
        interface ReadmeResult {
            id: string
            /** ok = 有内容；empty = 插件没提供 Readme；unavailable = 拿不到 */
            status: 'ok' | 'empty' | 'unavailable'
            /** status 为 ok 时的 Markdown 原文 */
            content: string
            /** status 为 unavailable 时的原因 */
            reason?: string
        }

    }
}
