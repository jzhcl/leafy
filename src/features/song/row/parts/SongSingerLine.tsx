import { Fragment } from 'react'
import { useSettingsStore } from '@renderer/store'
import { describeSingerLine, pickSingers, topQualityLabel } from '@renderer/features/song/metaDisplay'

/**
 * 歌手行（歌名下一行）的共用渲染：音质标签 → VIP → 原唱 → 歌手名。
 *
 * 标签顺序固定：音质在最左，其后 VIP，再原唱，最后歌手名；
 * 标签宽度随内容自适应（`inline-flex` + 少量内边距），不预留固定槽位。
 * 标题格（SongTitleCell）与推荐页紧凑卡片（RecommendSongGrid）共用，避免两处漂移。
 */
interface SongSingerLineProps {
    /** 歌曲自带的歌手字符串（meta.singers 缺失时的兜底） */
    singer: string
    meta?: leafy.SongMeta
    /** 库内音质列（老数据 meta.qualityInfo 可能缺失，用它兜底音质标签） */
    supportQualities?: readonly { type: Quality }[]
    /** 是否显示音质标签（跟随设置）；推荐紧凑卡传 false 不显示 */
    showQuality?: boolean
    /** 给了才把歌手渲染成可点按钮；不给就是纯文本 */
    onSingerClick?: (name: string) => void
    /** 外层类名；默认 `.song-singers` */
    className?: string
    /** 无歌手时的占位文案（推荐紧凑卡用「未知歌手」）；不传则无歌手时不渲染歌手名 */
    emptySingerText?: string
}

export function SongSingerLine({
    singer,
    meta,
    supportQualities,
    showQuality = true,
    onSingerClick,
    className = 'song-singers',
    emptySingerText,
}: SongSingerLineProps) {
    const qualityTagEnabled = useSettingsStore((s) => s.settings['playlist.showQualityTag'])
    const display = describeSingerLine(meta)
    const quality = showQuality && qualityTagEnabled ? topQualityLabel(meta, supportQualities) : undefined

    // meta.singers 是完整列表；缺省退回整串（不做字符串拆分，`&` 不一定是分隔符）
    const fallback = singer || emptySingerText || ''
    const allSingers: ArtistRef[] = display.singers.length ? display.singers : fallback ? [{ name: fallback }] : []
    if (!allSingers.length && !quality && !display.paidOnly && !display.originalArtist) return null

    // 歌手过多时折叠：真实数据里有 20 个署名的翻唱，逐个渲染会把整行压成 `H & 拼 & 古 …`
    const { shown: singers, more: moreSingers } = pickSingers(allSingers)
    const moreText = `等 ${moreSingers + singers.length} 人`

    return (
        <span className={className}>
            {quality ? <span className="song-tag-quality">{quality}</span> : null}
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
            {moreSingers > 0 ? <span className="song-singers-more">{moreText}</span> : null}
        </span>
    )
}
