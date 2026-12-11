/**
 * 演绎版本。归不了类时保留 label 原文、kind 记 'unknown'。
 * 判定顺序：显式字段 → 名称/别名关键词 → 回退。
 */
type VersionKind =
    | 'original'      // 原版：仅当源站显式标注 Original Mix / 原版；无标注则整个 version 省略
    | 'live'          // 现场：关键词「Live」「现场」「演唱会」
    | 'remix'         // 混音：关键词「Remix」「Mix」「混音」
    | 'dj'            // DJ 版：关键词「DJ版」
    | 'instrumental'  // 伴奏 / 纯音乐：关键词「伴奏」「Instrumental」「纯音乐」「Off Vocal」
    | 'acoustic'      // 不插电：关键词「Acoustic」「不插电」
    | 'cover'         // 翻唱：关键词「翻自」「Cover」「原唱」
    | 'medley'        // 串烧：关键词「串烧」「Medley」，或 name 由多个「+」段连接
    | 'edit'          // 剪辑 / 短版：关键词「Edit」「短版」「片段」
    | 'clean'         // 净化版：源站标注 Clean / Edited，与 explicit 版互为版本
    | 'unknown'       // 有版本标注但归不了类

/**
 * 作品类型：这首歌被用在哪里。
 * `《头文字D》电影插曲`→movie；`单元剧《上班女郎》主题曲`→tv；
 * `《幻城凡世》网络剧片尾曲`→web；`导师开场歌`→show。
 */
type WorkKind =
    | 'movie'  // 「电影」「影片」
    | 'tv'     // 「电视剧」「单元剧」「剧」
    | 'web'    // 「网络剧」「网剧」
    | 'anime'  // 「动画」「动漫」「番剧」
    | 'game'   // 「游戏」
    | 'show'   // 「节目」「综艺」「导师」「舞台」
    | 'other'  // 只有作品名、看不出类型

/** 曲目在作品中的用途 */
type WorkUsage =
    | 'theme'    // 主题曲（含「全球主题曲」「宣传主题曲」）
    | 'opening'  // 片头曲 / OP / 开场
    | 'ending'   // 片尾曲 / ED
    | 'insert'   // 插曲
    | 'promo'    // 推广曲 / 宣传曲
    | 'other'    // 归不了类

/** 作品引用 */
interface WorkRef {
    /** 作品名，不含书名号。`《幻城》电视剧片头曲` → "幻城" */
    title: string
    /** 作品类型，判定见 WorkKind */
    kind: WorkKind
    /** 曲目用途，判定见 WorkUsage */
    usage: WorkUsage
    /**
     * 源站原文（`中视剧场《红颜花》主题曲`）。
     *
     * UI 显示**优先用它**，而不是拿 `kind`/`usage` 重建：
     * 原文保得住「中视剧场」「TV动画」「原生歌曲」这类归不了类的细节，重建会丢
     * （`中视剧场《红颜花》主题曲` 重建后只剩 `《红颜花》主题曲`）。
     * 老数据没有这个字段，读侧仍要能退回重建文案。
     */
    sourceText?: string
}

/** 歌手引用 */
interface ArtistRef {
    /**
     * 歌手 ID（字符串）。
     * 缺失含义：网易网络翻唱常见 `id = 0`（无歌手库条目）→ 必须省略该字段，
     * 不要存 "0"，也不能拿 0 当「未知歌手」的占位主键。
     */
    id?: string
    /** 歌手名。必填，即便 id 缺失 */
    name: string
    /**
     * 歌手别名 + 译名（合并）。
     * 取值：网易 ar[].alias[] + ar[].alia[]（同数据发了两键，内容相同）+ ar[].tns[]（译名）。
     * 实测：J.Fla → alias ["김정화"]、tns ["제이플라"]。QQ 无 → 省略。
     */
    alias?: string[]
}

/**
 * 单个音质档的数值事实。
 * 与 Song.supportQualities 并存的原因：那里 `size` 是 "5.2 MB" 展示串，
 * 丢失了码率/字节/采样率等信息；这里存原始数值，供以后扩展。
 * 不要从 size 字符串 parse 出 bytes。
 */
interface QualityInfo {
    /** 档位 */
    type: Quality
    /** 码率 bps。源站不提供码率时省略（如 QQ 无损档只有字节数）；不要用 320000 之类的常量顶替 */
    br?: number
    /**
     * 文件字节数。
     * 恒 > 0（0 表示该档无文件，此时整条 QualityInfo 省略，不要填 0）。
     */
    bytes: number
    /* 采样率 Hz */
    sr?: number
}

declare namespace leafy {
    /**
     * songs 表
     */
    interface Song {
        /** 歌曲在 leafy 中的唯一 ID，由 leafy 生成 */
        id: string
        /** 歌曲所属插件 ID；本地歌曲固定为 'local' */
        pluginId: string
        /** 歌曲在插件内的唯一 ID，由插件生成，本地歌曲的插件 ID 为歌曲的文件路径 */
        pluginSongId: string
        /** 歌曲名。版本/别名/作品标注走 meta 解析 */
        name: string
        /** 专辑名（纯字符串）。专辑 ID 等结构信息进 meta */
        album: string
        /**
         * 歌手名（纯字符串）。多歌手按源站顺序用「 & 」连接。
         * 完整歌手列表（带 ID / 别名 / 译名）进 meta.singers。
         */
        singer: string

        /** 歌名拼音，搜索与排序用（pinyin-pro 生成，若插件提供则使用插件提供的拼音） */
        namePinyin: string
        /** 专辑名拼音 */
        albumPinyin: string
        /** 歌手名拼音 */
        singerPinyin: string

        /**
         * 封面图片地址。
         * 本地歌曲的封面图片地址为文件路径（可能是从音频文件中抽出的音频内嵌图数据）；
         * 插件歌曲的封面图片地址为网络图片地址。
         *
         * 三态（封面管道依赖这个区分，不能塌成单一 string）：
         *  - `undefined`：还没尝试物化（本地歌刚入库）
         *  - `''`：已确认没有封面，不再重试
         *  - 非空字符串：可用地址（`file://` 或 http）
         */
        pic?: string

        /** 时长，单位 秒，四舍五入取整 */
        duration: number
        /** 是否已喜欢 */
        isLiked: boolean
        /**
         * 歌曲可提供的音质档位（宿主由 meta.qualityInfo 派生）。
         * 只列实际有文件的档位，缺档不占位。
         */
        supportQualities: {
            type: Quality
            /* 音质对应的音频文件大小，展示串，如 "5.2 MB" */
            size: string
        }[]
        /** 已下载到本地的音质；本地歌曲至少有源文件那一档 */
        downloadQualities: {
            type: Quality
            /* 音质对应的音频文件大小，展示串，如 "5.2 MB" */
            size: string
            /* 音质对应的音频文件路径 */
            path: string
        }[]

        /** 扩展元数据：来源事实 + 插件私有数据 */
        meta: SongMeta

        /** 创建时间，"YYYY-MM-DD HH:mm:ss" */
        createdAt: string
        /** 更新时间，"YYYY-MM-DD HH:mm:ss" */
        updatedAt: string
    }

    interface SongMeta {
        // ==================== 标题体系 ====================
        /** 又名 / 俗称。不放作品名与版本词（它们进 works / version）。无 → 省略 */
        alias?: string[]

        /** 演绎版本。无任何版本标注时省略（省略即原版；仅当源站显式标注 Original Mix 时才写 kind:'original'） */
        version?: {
            kind: VersionKind
            /** 源站原文标签（「DJ版」「Live」），归一成功也保留，便于回查 */
            label?: string
        }

        /**
         * 所属作品（影视剧 / 综艺 / 游戏）。
         * 一个歌可挂多部。只有作品名看不出类型 → kind:'other'。
         * 解析成功则不要再写 subtitle（避免 UI 重复展示）。
         */
        works?: WorkRef[]

        /** 副标题原文兜底。仅当 works 与 version 都解析失败、或源站只给自由文本时填写。无 → 省略 */
        subtitle?: string

        /**
         * 合作艺人，从名称抽出来独立可点。
         * 规则：不在 singers 中的合作者同时补进 singers（追加到末尾），
         * 保证 Song.singer 对同一合作模式一致；已在 singers 中的不重复追加。
         */
        featuring?: ArtistRef[]

        // ==================== 人与专辑 ====================
        /** 完整歌手列表（Song.singer 是连接后的字符串） */
        singers?: ArtistRef[]
        /** 专辑 ID（源站主键，字符串）。没有时省略，不要存 "0" */
        albumId?: string
        /**
         * 专辑内位置。
         * track 是该碟内的曲序（从 1 开始，跨碟不连续）；disc 是碟号（从 1 开始）。
         * 单碟专辑省略 disc（读侧默认 1），不要写 disc:1 制造噪声。
         * 有 track 才有意义，所以 albumTrack 存在时 track 必填。
         */
        albumTrack?: {
            /** 碟号，从 1 开始。省略 = 单碟 */
            disc?: number
            /** 碟内曲序，从 1 开始。跨碟不连续 */
            track: number
        }

        // ==================== 时间 ====================
        /** 发行日期 "YYYY-MM-DD"，按 +08:00 格式化。未知或空串 → 省略 */
        releaseDate?: string

        // ==================== 音质与权限 ====================
        /**
         * 各档音质数值事实，与 supportQualities 互补。
         * 只列实际有文件的档位（bytes>0）。
         */
        qualityInfo?: QualityInfo[]

        /* 权限 */
        access?: {
            /** 非免费（需某种付费权限才能完整播放）。缺失 = 未知或免费 */
            paidOnly?: boolean
            /** 试听窗口（毫秒，相对歌曲开头）。无 → 省略 */
            trial?: { startMs: number; endMs: number }
        }

        // ==================== 音频特征 ====================
        /**
         * 响度，用于切歌响度均衡。语义通用，但目前仅部分平台提供 → 省略。
         * gain 单位 dBFS（如 -7.603）、lra 单位 LU（如 3.712）、peak 为线性峰值（0–1，1 = 满刻度）。
         */
        loudness?: { gain: number; lra?: number; peak?: number }
        /** BPM。0 表示未知 → 省略 */
        bpm?: number

        // ==================== 关联 ====================
        /**
         * 翻唱溯源：这首歌翻自哪首。
         * 原曲在同一插件曲库时才填 pluginSongId，否则只存名字。
         */
        coverOf?: { pluginSongId?: string; name: string; artists: ArtistRef[] }

        /**
         * 同曲其它版本（本插件内 pluginSongId 列表）。
         * 用途：搜索/列表折成一条，避免 10 条「晴天」刷屏。
         * 无 → 省略。
         */
        versionsOf?: string[]

        // ==================== 分类与描述 ====================
        /**
         * 曲风 / 流派，存源站可读名称（"Pop" / "流行" / "摇滚"）。
         * 无 → 省略。
         */
        genre?: string

        /**
         * 语种，存可读名称（"国语" / "粤语" / "英语" / "纯音乐"）。
         * 无法判断 → 省略，不要填 "其他"。
         */
        language?: string

        /** 歌曲简介。无 → 省略 */
        intro?: string

        /**
         * 脏标：歌词或内容含脏话、暴力、性暗示、毒品等。UI 显示 E 标，可被家长控制过滤。
         * 省略 = 源站未标注，不等于 clean（clean 版是另一条独立曲目，用 versionsOf 关联）。
         */
        explicit?: boolean

        /**
         * 是否「原唱」版本（相对各种翻唱而言）。
         *
         * 由各插件按自己的判据填：网易云是 `originCoverType === 1`。
         * 只在**明确为原唱**时写 true；翻唱、未知、源站没标 一律省略 ——
         * 省略不等于「翻唱」，只是「没证据」，不要用 false 表达。
         */
        originalArtist?: boolean

        /** 插件私有数据。键必须是自己的 pluginId，避免互相覆盖 */
        plugin?: { [pluginId: string]: Record<string, unknown> }
    }
}
