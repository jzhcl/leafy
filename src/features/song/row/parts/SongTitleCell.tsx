import { Fragment, type ReactNode } from 'react'
import { describeMeta, metaHoverText, parseLyricSnippet, pickSingers } from '@renderer/features/song/metaDisplay'

/**
 * 歌曲列表行的「歌名 + 歌手 + 副信息」格 —— 全部页面共用。
 *
 * 结构最多三行，副信息没有时省略该行（行高随内容自适应，两行 / 三行混排）：
 *
 * ```
 * 歌名（版本括注）
 * [VIP] [原唱] 歌手1 & 歌手2
 * [词] 副信息：歌词命中片段 / 作品出处 / 原曲 / 又名
 * ```
 *
 * 只做渲染：显示什么由 `metaDisplay.describeMeta` 决定（要调观感去改那个文件）。
 */
interface SongTitleCellProps {
    name: string
    singer: string
    meta?: leafy.SongMeta
    /**
     * 搜索期歌词命中片段（可含 `<b>`）。
     * 只有搜索页会传 —— 它随关键词变化，宿主不会落库。
     */
    lyricSnippet?: string[]
    /** 歌名后的附加元素（本地标记等），由页面注入 */
    extra?: ReactNode
    /** 给了才把歌手渲染成可点按钮；不给就是纯文本（如本地歌没有可跳转的歌手页） */
    onSingerClick?: (name: string) => void
}

export function SongTitleCell({ name, singer, meta, lyricSnippet, extra, onSingerClick }: SongTitleCellProps) {
    const display = describeMeta(name, meta)
    // meta.singers 是完整列表；缺省退回整串（不做字符串拆分，`&` 不一定是分隔符）
    const allSingers: ArtistRef[] = display.singers.length ? display.singers : singer ? [{ name: singer }] : []
    // 歌手过多时折叠：真实数据里有 20 个署名的翻唱，逐个渲染会把整行压成 `H & 拼 & 古 …`
    const { shown: singers, more: moreSingers } = pickSingers(allSingers)
    const lyric = parseLyricSnippet(lyricSnippet)
    // 第三行优先歌词（用户就是按歌词搜到的），没有歌词才退回作品/原曲/又名
    const asideText = lyric.length ? undefined : display.aside
    const hasThird = lyric.length > 0 || !!asideText
    const hasSecond = allSingers.length > 0
    // 只有「有歌手、没副信息」这一种两行形态：把行距撑开，视觉密度才接近三行
    const isPair = hasSecond && !hasThird

    return (
        <span
            className={isPair ? 'song-title song-title--pair' : 'song-title'}
            title={metaHoverText(display, singer)}
        >
            <span className="song-title-main">
                <span className="song-name ellipsis">{display.title}</span>
                {extra}
            </span>

            {hasSecond ? (
                <span className="song-singers">
                    {/* 顺序按源站：VIP 在最左，其后原唱，再才是歌手名 */}
                    {display.paidOnly ? <span className="song-tag-vip">VIP</span> : null}
                    {display.originalArtist ? <span className="song-tag-original">原唱</span> : null}
                    {singers.map((s, i) => (
                        <Fragment key={`${s.name}-${i}`}>
                            {i > 0 ? <span className="song-singers-sep"> & </span> : null}
                            {onSingerClick ? (
                                <button
                                    className="song-singers-link ellipsis"
                                    type="button"
                                    title={`搜索 ${s.name}`}
                                    onClick={(e) => {
                                        e.stopPropagation()
                                        onSingerClick(s.name)
                                    }}
                                    onDoubleClick={(e) => e.stopPropagation()}
                                >
                                    {s.name}
                                </button>
                            ) : (
                                <span className="song-singers-text ellipsis">{s.name}</span>
                            )}
                        </Fragment>
                    ))}
                    {moreSingers > 0 ? (
                        <span className="song-singers-more">等 {moreSingers + singers.length} 人</span>
                    ) : null}
                </span>
            ) : null}

            {hasThird ? (
                <span
                    className="song-aside ellipsis"
                    // 只有歌词需要 title：它被 ellipsis 截断的次数多；副信息就是自身文本
                    title={lyric.length ? lyric.map((s) => s.text).join('') : undefined}
                >
                    {lyric.length ? (
                        <>
                            {/* 用文字方块而不是 svg 图标：要精确控制底色/尺寸/垂直居中，
                                `.icon` 是 display:block 且尺寸固定，做不出「白字主色底」的观感 */}
                            <span className="song-aside-mark">词</span>
                            {lyric.map((seg, i) => (
                                <span key={i} className={seg.hit ? 'song-aside-hit' : undefined}>
                                    {seg.text}
                                </span>
                            ))}
                        </>
                    ) : (
                        asideText
                    )}
                </span>
            ) : null}
        </span>
    )
}
