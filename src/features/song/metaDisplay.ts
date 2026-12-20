/**
 * `meta` → 列表行的展示片段 —— **唯一决策点**。
 *
 * 组件只负责把这里返回的东西画出来，不再自己判断 `meta` 结构；
 * 想调观感（换文案、改优先级、某类不显示）**只改这个文件**。
 *
 * 规则（改之前先看 `SongMeta` 类型注释）：
 *  1. `version.kind === 'original'` 不显示 —— 省略即原版，满屏「原版」是噪声；
 *  2. `works` 解析成功时不再显示 `subtitle`，否则同一条作品信息出现两遍；
 *  3. 列表行最多三行：歌名 / 歌手 / 副信息，副信息没有就省略该行；
 *  4. **版本用中文括注不用徽章** —— 徽章在小行高里是视觉污染，文字括注更接近源站观感。
 *     但括注要防重：名字里已经带了这串（`无羁竹笛版`）就不再补，label 自带括号也不再包一层。
 */

import { QUALITY_BY_BITRATE } from '@renderer/lib/constants'

/** 版本 label 缺省时的兜底词（源站只给了 kind 没给原文时用） */
const VERSION_FALLBACK: Partial<Record<VersionKind, string>> = {
    live: '现场版',
    dj: 'DJ版',
    remix: '混音版',
    instrumental: '伴奏',
    acoustic: '不插电',
    cover: '翻唱',
    medley: '串烧',
    edit: '剪辑版',
    clean: '净化版',
}

/** 作品用途文案；空串只显示书名号作品名（`other` 归不了类） */
const USAGE_TEXT: Record<WorkUsage, string> = {
    theme: '主题曲',
    opening: '片头曲',
    ending: '片尾曲',
    insert: '插曲',
    promo: '推广曲',
    other: '',
}

/** 歌词片段的一段：`hit` 为源站用 `<b>` 标出的命中部分 */
export interface LyricSegment {
    text: string
    hit: boolean
}

export interface MetaDisplay {
    /** 显示用歌名：干净名 + 版本括注（`天下（DJ版）`） */
    title: string
    /** 第二行歌手的「原唱」标签 */
    originalArtist: boolean
    /** 第二行最左的「VIP」标签（会员曲） */
    paidOnly: boolean
    /** 第三行副信息；省略 = 不显示该行 */
    aside?: string
    /** 完整歌手列表；空数组时调用方退回 `song.singer` 字符串 */
    singers: ArtistRef[]
    /** hover 补充信息（全部又名 / 副标题 / 多部作品），无则空串 */
    hover: string
}

// ==================== 歌名与版本括注 ====================

/** 剥掉 label 外层括号，用于判断「名字里是不是已经有这串」 */
const stripParens = (s: string): string => s.replace(/^[（(]+/, '').replace(/[）)]+$/, '').trim()

/**
 * 歌名 + 版本括注。
 *
 * 两道防重：
 *  - 名字里已含 label 正文（插件没拆干净时）→ 不再补，否则出现 `无羁竹笛版（竹笛版）`；
 *  - label 自己带括号（源站原文 `(Live)`）→ 原样追加，不包两层。
 */
function displayTitle(name: string, version: leafy.SongMeta['version']): string {
    if (!version || version.kind === 'original') return name
    const label = version.label?.trim() || VERSION_FALLBACK[version.kind] || ''
    if (!label) return name
    if (name.includes(stripParens(label))) return name
    const wrapped = /^[（(].*[）)]$/.test(label) ? label : `（${label}）`
    return `${name}${wrapped}`
}

// ==================== 第三行副信息 ====================

/**
 * 副信息只出一条，其余进 hover。
 *
 * 优先级：作品出处 > 原曲 > 又名。
 * 为什么不拼接：第三行只有一行宽，拼两条必然互相挤压；源站 `alia` 通常也只有一条。
 */
function describeAside(meta: leafy.SongMeta | undefined, songName: string): string | undefined {
    const work = meta?.works?.[0]
    if (work?.title) {
        // 优先源站原文：重建会丢掉 `中视剧场` / `TV动画` / `原生歌曲` 这些归不了类的细节
        return work.sourceText || `《${work.title}》${USAGE_TEXT[work.usage] ?? ''}`
    }

    const cover = meta?.coverOf
    if (cover) {
        const artists = cover.artists.map((a) => a.name).filter(Boolean).join(' & ')
        // 原曲与本曲同名 → 只有「翻自谁」有意义，别再重复歌名
        if (cover.name && cover.name !== songName) {
            return `原曲：《${cover.name}》${artists ? `— ${artists}` : ''}`
        }
        if (artists) return `原曲：${artists}`
    }

    if (meta?.alias?.length) return meta.alias[0]
    return undefined
}

// ==================== hover ====================

function describeHover(meta: leafy.SongMeta | undefined, works: WorkRef[]): string {
    if (!meta) return ''
    const parts: string[] = []

    if (meta.alias?.length) parts.push(`又名：${meta.alias.join(' / ')}`)
    if (meta.subtitle) parts.push(meta.subtitle)
    if (meta.coverOf) {
        const artists = meta.coverOf.artists.map((a) => a.name).filter(Boolean).join(' & ')
        parts.push(`原曲：${meta.coverOf.name}${artists ? ` — ${artists}` : ''}`)
    }
    // 副信息只显示第一条，其余的在这里补全（同样优先源站原文）
    if (works.length > 1) {
        parts.push(
            `作品：${works.map((w) => w.sourceText || `《${w.title}》${USAGE_TEXT[w.usage] ?? ''}`).join('；')}`,
        )
    }

    return parts.join('\n')
}

// ==================== 歌手 ====================

/**
 * 歌手折叠：超过 `SINGER_FOLD_OVER` 个就折叠，保留 `SINGER_KEEP` 个 + 「等 N 人」。
 *
 * 必须设上限：源站真实存在 20 个署名歌手的翻唱（`你我（DJ热播版）` 的 `ar` 长度就是 20）。
 * 每个歌手都是独立的 flex 子项，20 项平分列宽后每项只剩 1~2 个字符，
 * 整行会变成一串「H & 拼 & 古 …」的乱码 —— 既读不出是谁，也破坏了行结构。
 */
const SINGER_FOLD_OVER = 4
const SINGER_KEEP = 3

export interface SingerList {
    /** 逐项渲染（可点）的歌手 */
    shown: ArtistRef[]
    /** 折叠掉的个数；0 表示全部显示 */
    more: number
}

export function pickSingers(singers: ArtistRef[]): SingerList {
    if (singers.length <= SINGER_FOLD_OVER) return { shown: singers, more: 0 }
    return { shown: singers.slice(0, SINGER_KEEP), more: singers.length - SINGER_KEEP }
}

// ==================== 入口 ====================

/** 歌手行（第二行）的标签与歌手列表：标题格与推荐紧凑卡共用 */
export interface SingerLineDisplay {
    /** 原唱标签 */
    originalArtist: boolean
    /** VIP 标签（会员曲） */
    paidOnly: boolean
    /** 完整歌手列表；空数组时调用方退回 `song.singer` 字符串 */
    singers: ArtistRef[]
}

/** 把 meta 收敛成歌手行要用的片段。纯函数，无 IO。 */
export function describeSingerLine(meta?: leafy.SongMeta): SingerLineDisplay {
    return {
        originalArtist: meta?.originalArtist === true,
        paidOnly: meta?.access?.paidOnly === true,
        singers: meta?.singers?.length ? meta.singers : [],
    }
}

/**
 * 音质标签文案：取最高非标准档位；没有音质信息或只有标准档返回 undefined。
 * 优先用 `meta.qualityInfo`；库里老数据可能只有 `supportQualities` 列（如本地歌），也接受它兜底。
 * 是否展示由调用方再看 `playlist.showQualityTag` 设置。
 */
export function topQualityLabel(
    meta?: leafy.SongMeta,
    supportQualities?: readonly { type: Quality }[],
): string | undefined {
    const info = meta?.qualityInfo
    const types = info?.length
        ? info.map((q) => q.type)
        : (supportQualities ?? []).map((q) => q.type)
    if (!types.length) return undefined
    return QUALITY_BY_BITRATE.find((t) => t !== 'Standard' && types.includes(t))
}

/** 把 meta 收敛成列表行要用的片段。纯函数，无 IO。 */
export function describeMeta(name: string, meta?: leafy.SongMeta): MetaDisplay {
    const works = meta?.works ?? []
    return {
        title: displayTitle(name, meta?.version),
        originalArtist: meta?.originalArtist === true,
        // `VIP` 声称的是「源站标记为会员曲」，不声称「你听不了」—— 后者取决于登录态与版权
        paidOnly: meta?.access?.paidOnly === true,
        aside: describeAside(meta, name),
        singers: meta?.singers?.length ? meta.singers : [],
        hover: describeHover(meta, works),
    }
}

/** 行内 `title` 属性：歌名 / 歌手 / 补充信息换行拼起来。留空则不设 title。 */
export function metaHoverText(display: MetaDisplay, singer: string): string | undefined {
    if (!display.hover) return undefined
    const names = display.singers.length ? display.singers.map((s) => s.name).join(' & ') : singer
    return [display.title, names, display.hover].filter(Boolean).join('\n')
}

// ==================== 歌词片段 ====================

/** 除 `<b>` 之外的行内标签一律当噪声去掉（避免把源站标签当文本显示） */
const OTHER_TAG_RE = /<(?!\/?b>)[^>]+>/gi
const HIGHLIGHT_RE = /<b>(.*?)<\/b>/gi

/**
 * 歌词命中片段 → 安全的高亮分段。
 *
 * 为什么不用 `dangerouslySetInnerHTML`：内容来自第三方接口，即便只放行 `<b>`
 * 也不该把「解析 HTML」这件事交给浏览器。这里切成 `{text, hit}` 数组，组件按需渲染。
 *
 * 取前 3 段拼接：源站给的就是 2~3 行摘要，第一行常常只有命中词，拼起来才有上下文。
 */
export function parseLyricSnippet(lines?: string[]): LyricSegment[] {
    if (!lines?.length) return []
    const text = lines
        .slice(0, 3)
        .map((s) => String(s).replace(OTHER_TAG_RE, '').trim())
        .filter(Boolean)
        .join(' ')
    if (!text) return []

    const out: LyricSegment[] = []
    let last = 0
    for (const m of text.matchAll(HIGHLIGHT_RE)) {
        const at = m.index ?? 0
        if (at > last) out.push({ text: text.slice(last, at), hit: false })
        if (m[1]) out.push({ text: m[1], hit: true })
        last = at + m[0].length
    }
    if (last < text.length) out.push({ text: text.slice(last), hit: false })
    return out
}
