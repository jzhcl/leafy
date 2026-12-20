import { usePlaylistStore } from '@renderer/store'
import { ContextMenu } from '@renderer/components/ContextMenu'
import { AddToSubMenu, AddToQueueItem, DownloadItem, PlayItem } from '@renderer/features/song/songMenu'
import { addSongsTo, type AddTarget } from '@renderer/features/song/songActions'
import { ensureSong } from '@renderer/features/song/songIngest'
import { deriveSupportQualities } from '@renderer/features/song/songFields'
import { downloadSongs } from '@renderer/features/download/downloadService'
import { isOk } from '@shared/result'
import type { QueueEntry } from '@renderer/features/song/songKey'

/**
 * 推荐歌曲右键菜单内容（主推荐页的紧凑卡片 + 两个详情子页的列表共用）。
 *
 * 推荐歌曲是 `leafy.Plugin.Song`（未入库），菜单动作与搜索页一致：
 *  - 播放 / 添加到队列：直接用推荐歌曲对象当队列项；
 *  - 添加到歌单 / 我喜欢 / 下载：先 ensureSong 落库，再走库内歌曲业务流程。
 */

/** 剥掉推荐态补充字段（reason / tags），得到可入库的 `Plugin.Song` */
export function stripRecommendExtras(song: leafy.Plugin.Song): leafy.Plugin.Song {
    const copy = { ...(song as unknown as Record<string, unknown>) }
    delete copy.reason
    delete copy.tags
    return copy as unknown as leafy.Plugin.Song
}

export function RecommendSongMenu({ songs }: { songs: readonly leafy.Plugin.Song[] }) {
    const playlists = usePlaylistStore((s) => s.playlists)

    // 推荐条目可能带 reason / tags（RecommendSongItem 扩展字段），进队列前必须剥掉，
    // 否则队列项落库时会把未知键拼进 INSERT 列名导致入库失败。
    const entries: QueueEntry[] = songs.map((s) => stripRecommendExtras(s))
    const qualitiesOf = (song: leafy.Plugin.Song) => deriveSupportQualities(song.meta?.qualityInfo)
    const downloadable = songs.some((song) => qualitiesOf(song).length > 0)
    // 单选且多音质 →「下载」展开音质子菜单（与搜索页一致）
    const singleQuality = songs.length === 1 ? qualitiesOf(songs[0]) : undefined

    const addTo = (target: AddTarget) => {
        void addSongsTo(songs, target, (song) => ensureSong(stripRecommendExtras(song)))
    }

    const handleDownload = async (quality?: Quality) => {
        const list: leafy.Song[] = []
        for (const song of songs) {
            const r = await ensureSong(stripRecommendExtras(song))
            if (isOk(r)) list.push(r.value)
        }
        if (list.length) void downloadSongs(list, quality)
    }

    return (
        <>
            <PlayItem entries={entries}/>
            <AddToQueueItem entries={entries}/>
            <ContextMenu.Separator/>
            <AddToSubMenu
                playlists={playlists}
                includeLiked
                onPickLiked={() => addTo({ kind: 'liked' })}
                onPickPlaylist={(p) => addTo({ kind: 'playlist', playlist: p })}
            />
            <DownloadItem
                disabled={!downloadable}
                qualityOptions={singleQuality}
                onSelect={(q) => void handleDownload(q)}
            />
        </>
    )
}
