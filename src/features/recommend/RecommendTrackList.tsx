import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isOk } from '@shared/result'
import { LP_EVENT } from '@shared/event'
import { ListView, type ListMenuArg, type ListRowContext } from '@renderer/components/ListView'
import { ScrollArea } from '@renderer/components/ui/ScrollArea'
import { useEvent } from '@renderer/hooks/useEvent'
import { useSongListPlayback } from '@renderer/hooks/useSongList'
import { useExistingBackfill } from '@renderer/features/search/useExistingBackfill'
import { songKey, type QueueEntry } from '@renderer/features/song/songKey'
import { ensureSong } from '@renderer/features/song/songIngest'
import { toggleSongLike } from '@renderer/features/song/songActions'
import { RecommendSongMenu, stripRecommendExtras } from './RecommendSongMenu'
import {
    ActionsColumn,
    AlbumColumn,
    Column,
    DurationColumn,
    IndexColumn,
    LikeButton,
    PicColumn,
    SongTitleCell,
    makeSongRowProps,
} from '@renderer/features/song/row'

/**
 * 推荐详情子页的完整曲目表格（歌单子页 / 榜单子页共用）。
 *
 * 与搜索页同一套完整歌曲行（序号 / 封面 / 歌名歌手 / 操作 / 专辑 / 时长），
 * 差异只是数据来源：详情命令返回的曲目未入库，喜欢 / 加歌单 / 下载前先 ensureSong。
 */
export interface RecommendTrackListProps {
    pluginId: string
    /** 详情命令返回的曲目（可能未带 pluginId，这里按入参 pluginId 补齐） */
    songs: readonly leafy.Plugin.Song[]
    /** 回填缓存 / 选区的重置键 */
    resetKey: string
}

interface TrackRow {
    song: leafy.Plugin.Song
    isLiked: boolean
    /** 库内 id（已入库时才有） */
    id?: string
}

const asEntry = (song: leafy.Plugin.Song): QueueEntry => song

export function RecommendTrackList({ pluginId, songs, resetKey }: RecommendTrackListProps) {
    const items = useMemo(
        () => songs.map((song) => (song.pluginId ? song : { ...song, pluginId })),
        [songs, pluginId],
    )
    const { map, patchLikeById } = useExistingBackfill(items, resetKey)

    useEvent(LP_EVENT['SONG.LIKED'], (payload) => {
        const id = (payload as { id?: string } | undefined)?.id
        if (id) patchLikeById(id, true)
    })
    useEvent(LP_EVENT['SONG.UNLIKED'], (payload) => {
        const id = (payload as { id?: string } | undefined)?.id
        if (id) patchLikeById(id, false)
    })

    const [selection, setSelection] = useState<Set<string>>(new Set())
    useEffect(() => {
        setSelection(new Set())
    }, [resetKey])

    const songsRef = useRef(items)
    songsRef.current = items

    const { playFromRow } = useSongListPlayback({ listRef: songsRef, toEntry: asEntry })

    const rows = useMemo<TrackRow[]>(
        () =>
            items.map((song) => {
                const key = songKey(song.pluginId ?? '', song.pluginSongId)
                const existing = map.get(key)
                return {
                    song,
                    isLiked: existing?.isLiked ?? false,
                    id: existing?.id,
                }
            }),
        [items, map],
    )

    const toggleLike = useCallback(async (row: TrackRow) => {
        const r = await ensureSong(stripRecommendExtras(row.song), row.id)
        if (!isOk(r)) return
        await toggleSongLike(r.value)
    }, [])

    const getRowKey = useCallback(
        (row: TrackRow) => songKey(row.song.pluginId ?? '', row.song.pluginSongId),
        [],
    )
    const rowProps = useMemo(
        () => makeSongRowProps<TrackRow>((r) => `${r.song.name} - ${r.song.singer}`),
        [],
    )
    const handleSelectionChange = useCallback((keys: Set<string>) => setSelection(keys), [])

    const renderRow = useCallback(
        (row: TrackRow, ctx: ListRowContext) => {
            const { song } = row
            return (
                <>
                    <IndexColumn
                        pluginId={song.pluginId ?? ''}
                        pluginSongId={song.pluginSongId}
                        index={ctx.index}
                        onPlay={playFromRow}
                    />
                    <PicColumn pic={song.pic}/>
                    <Column className="song-col--title">
                        <SongTitleCell name={song.name} singer={song.singer} meta={song.meta}/>
                    </Column>
                    <ActionsColumn>
                        <LikeButton row={row} isLiked={row.isLiked} onToggle={toggleLike}/>
                    </ActionsColumn>
                    <AlbumColumn album={song.album}/>
                    <DurationColumn duration={song.duration}/>
                </>
            )
        },
        [playFromRow, toggleLike],
    )

    const renderMenu = useCallback(
        ({ selection: sel }: ListMenuArg<TrackRow>): ReactNode => (
            <RecommendSongMenu songs={sel.rows.map((row) => row.song)}/>
        ),
        [],
    )

    if (rows.length === 0) {
        return (
            <div className="content-list-wrap">
                <div className="content-empty center">
                    <span>暂无歌曲</span>
                </div>
            </div>
        )
    }

    return (
        <div className="content-list-wrap">
            <div className="song-head song-grid">
                <Column className="song-col--index">#</Column>
                <Column className="song-col--pic"/>
                <Column className="song-col--title">歌曲</Column>
                <Column className="song-col--actions"/>
                <Column className="song-col--album">专辑</Column>
                <Column className="song-col--duration">时长</Column>
            </div>
            <ScrollArea
                className="song-scroll"
                scrollClassName="song-scroll-view"
                thumbClassName="song-scroll-thumb"
                trigger="hover"
                autoHide
                deps={[rows]}
            >
                <ListView
                    className="song-rows"
                    items={rows}
                    getKey={getRowKey}
                    rowProps={rowProps}
                    selectionMode="multi"
                    selection={selection}
                    onSelectionChange={handleSelectionChange}
                    onActivate={(_row, index) => playFromRow(index)}
                    renderContextMenu={renderMenu}
                    menuClassName="recommend-menu"
                    renderRow={renderRow}
                />
            </ScrollArea>
        </div>
    )
}
