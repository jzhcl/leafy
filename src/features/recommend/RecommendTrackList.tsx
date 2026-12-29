import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ListView, type ListMenuArg, type ListRowContext } from '@renderer/components/ListView'
import { ScrollArea } from '@renderer/components/ui/ScrollArea'
import { useSongListPlayback } from '@renderer/hooks/useSongList'
import { songKey, type QueueEntry } from '@renderer/features/song/songKey'
import { RecommendSongMenu } from './RecommendSongMenu'
import {
    ActionsColumn,
    AlbumColumn,
    Column,
    DurationColumn,
    IndexColumn,
    PicColumn,
    QueueActions,
    SongTitleCell,
    makeSongRowProps,
} from '@renderer/features/song/row'

/**
 * 推荐详情子页的完整曲目表格（歌单子页 / 榜单子页共用）。
 *
 * 与搜索页同一套完整歌曲行（序号 / 封面 / 歌名歌手 / 操作 / 专辑 / 时长），
 * 差异只是数据来源：详情命令返回的曲目未入库，右键菜单里的加歌单 / 喜欢 / 下载
 * 由菜单自己先 ensureSong。
 */
export interface RecommendTrackListProps {
    pluginId: string
    /** 详情命令返回的曲目（可能未带 pluginId，这里按入参 pluginId 补齐） */
    songs: readonly leafy.Plugin.Song[]
    /** 选区的重置键 */
    resetKey: string
}

const asEntry = (song: leafy.Plugin.Song): QueueEntry => song

export function RecommendTrackList({ pluginId, songs, resetKey }: RecommendTrackListProps) {
    const items = useMemo(
        () => songs.map((song) => (song.pluginId ? song : { ...song, pluginId })),
        [songs, pluginId],
    )

    const [selection, setSelection] = useState<Set<string>>(new Set())
    useEffect(() => {
        setSelection(new Set())
    }, [resetKey])

    const songsRef = useRef(items)
    songsRef.current = items

    const { playFromRow } = useSongListPlayback({ listRef: songsRef, toEntry: asEntry })

    const getRowKey = useCallback(
        (song: leafy.Plugin.Song) => songKey(song.pluginId ?? '', song.pluginSongId),
        [],
    )
    const rowProps = useMemo(
        () => makeSongRowProps<leafy.Plugin.Song>((s) => `${s.name} - ${s.singer}`),
        [],
    )
    const handleSelectionChange = useCallback((keys: Set<string>) => setSelection(keys), [])

    const renderRow = useCallback(
        (song: leafy.Plugin.Song, ctx: ListRowContext) => (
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
                    <QueueActions entry={asEntry(song)}/>
                </ActionsColumn>
                <AlbumColumn album={song.album}/>
                <DurationColumn duration={song.duration}/>
            </>
        ),
        [playFromRow],
    )

    const renderMenu = useCallback(
        ({ selection: sel }: ListMenuArg<leafy.Plugin.Song>): ReactNode => (
            <RecommendSongMenu songs={sel.rows}/>
        ),
        [],
    )

    if (items.length === 0) {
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
                deps={[items]}
            >
                <ListView
                    className="song-rows"
                    items={items}
                    getKey={getRowKey}
                    rowProps={rowProps}
                    selectionMode="multi"
                    selection={selection}
                    onSelectionChange={handleSelectionChange}
                    onActivate={(_song, index) => playFromRow(index)}
                    renderContextMenu={renderMenu}
                    menuClassName="recommend-menu"
                    renderRow={renderRow}
                />
            </ScrollArea>
        </div>
    )
}
