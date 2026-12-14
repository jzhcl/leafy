import {
    addSongToPlaylist as dbAddSongToPlaylist,
    dbExecute,
    dbQuery,
    createPlaylist as dbCreatePlaylist,
    deletePlaylist as dbDeletePlaylist,
    getAllPlaylists,
    getPlaylistById,
    getPlaylistSongs as dbGetPlaylistSongs,
    removeSongFromPlaylist as dbRemoveSongFromPlaylist,
    shufflePlaylistSongs as dbShufflePlaylistSongs,
    updatePlaylist as dbUpdatePlaylist,
    updatePlaylistSongPositions as dbUpdatePlaylistSongPositions,
} from '@renderer/lib/db'
import { LIKED_PLAYLIST_ID } from '@renderer/lib/constants'
import { eventBus, LP_EVENT } from '@renderer/lib/eventBus'
import { cleanupSongIfUnreachable } from '@renderer/features/song/songLifecycle'
import { usePlaylistStore, useSettingsStore } from '@renderer/store'
import { rlog } from '@renderer/lib/log'
import { ok, isOk, fail } from '@shared/result'


/**
 * 按用户保存的 playlist.order 排序；order 中缺失的新歌单追加到末尾。
 */
function applyPlaylistOrder(list: leafy.Playlist[], order: string[]): leafy.Playlist[] {
    if (!order?.length) return list
    const map = new Map(list.map((p) => [p.id, p]))
    const ordered: leafy.Playlist[] = []
    for (const id of order) {
        const p = map.get(id)
        if (p) {
            ordered.push(p)
            map.delete(id)
        }
    }
    for (const p of map.values()) ordered.push(p)
    return ordered
}

/**
 * 生成不重复的默认歌单名：新建歌单1 / 新建歌单2 ...
 */
export function getNextPlaylistName(existing: Set<string>): string {
    let i = 1
    let name = `新建歌单${i}`
    while (existing.has(name)) {
        i++
        name = `新建歌单${i}`
    }
    return name
}

/**
 * 加载全部歌单到 store 并按 playlist.order 排序，返回歌单个数。
 *
 * 「我喜欢」不在结果里：它是只存在于 `playlist_songs` 的虚拟歌单，`playlists` 表没有对应行。
 */
export async function loadAllPlaylists(): Promise<number> {
    const list = await getAllPlaylists()
    if (!isOk(list)) {
        rlog.error(`[playlist] 加载歌单失败：${list.error}`)
        return 0
    }
    const order = useSettingsStore.getState().settings['playlist.order']
    const playlists = applyPlaylistOrder(list.value, order)
    usePlaylistStore.getState().setPlaylists(playlists)
    return usePlaylistStore.getState().playlists.length
}

/**
 * 新建歌单：写 DB + 更新 store
 */
export async function createPlaylist(
    data: Omit<leafy.Playlist, 'createdAt' | 'updatedAt'>,
): Promise<Result<string>> {
    const r = await dbCreatePlaylist(data)
    if (!isOk(r)) return r
    const created = await getPlaylistById(data.id)
    if (isOk(created) && created.value) usePlaylistStore.getState().upsertPlaylist(created.value)
    else usePlaylistStore.getState().upsertPlaylist(data as leafy.Playlist)
    rlog.info(`[playlist] 创建歌单「${data.name}」(${data.id})`)
    return ok(data.id)
}

/** 日志用：把字段值转成可读文本（空串 / undefined / 对象分开处理） */
const fmt = (v: unknown): string => {
    if (v === undefined) return '(无)'
    if (v === null) return '(null)'
    if (typeof v === 'string') return v === '' ? '(空)' : v
    if (typeof v === 'object') return JSON.stringify(v)
    return String(v)
}

/**
 * 更新歌单：写 DB + 更新 store
 */
export async function updatePlaylist(playlistId: string, patch: Partial<leafy.Playlist>): Promise<Result<true>> {
    const found = usePlaylistStore.getState().playlists.find((p) => p.id === playlistId)
    const before = found ? { ...found } : undefined
    const r = await dbUpdatePlaylist(playlistId, patch)
    if (!isOk(r)) return r
    usePlaylistStore.getState().patchPlaylist(playlistId, patch)
    const after = usePlaylistStore.getState().playlists.find((p) => p.id === playlistId)
    const changes = Object.entries(patch)
        .map(
            ([key, next]) =>
                `  ${key}: ${fmt((before as Record<string, unknown> | undefined)?.[key])} → ${fmt(next)}`,
        )
        .join('\n')
    rlog.info(`[playlist] 更新歌单「${after?.name ?? playlistId}」(${playlistId})\n${changes}`)
    return ok(true)
}

/**
 * 删除歌单：
 *  1. 先取得歌单内歌曲 ID；
 *  2. 删掉歌单本身及其歌曲引用（`dbDeletePlaylist` 一次做完）；
 *  3. 对每首歌曲异步回收；
 *  4. 更新 usePlaylistStore。
 */
export async function deletePlaylist(playlistId: string): Promise<Result<true>> {
    // 删除前先取名字：删完 store 里就没有了，日志里只剩一个 id 无从辨认
    const name = usePlaylistStore.getState().playlists.find((p) => p.id === playlistId)?.name
    // 1. 先取得歌单内歌曲 ID
    const songIds = await getPlaylistSongs(playlistId)

    // 2. 删除歌单与歌曲的引用
    const cleared = await dbDeletePlaylist(playlistId)
    if (!isOk(cleared)) return cleared

    // 3. 对每首歌曲异步回收
    if (isOk(songIds)) {
        for (const songId of songIds.value) {
            void cleanupSongIfUnreachable(songId)
        }
    }

    // 4. 更新 store
    usePlaylistStore.getState().removePlaylist(playlistId)
    rlog.info(`[playlist] 删除歌单「${name ?? playlistId}」(${playlistId})`)
    return ok(true)
}

/** 读取某歌单的歌曲 ID 列表。 */
export async function getPlaylistSongs(playlistId: string) {
    return dbGetPlaylistSongs(playlistId)
}

/**
 * 向歌单加入歌曲：写 DB 后 emit PLAYLIST.SONG_ADDED
 *
 * out 可选出参：回传本次是否真的新增（歌中已有该曲时为 false）。
 *   注意「已存在」仍走成功分支、依然 emit。
 */
export async function addSongToPlaylist(
    playlistId: string,
    songId: string,
    position?: number,
    out?: { inserted: boolean },
) {
    const r = await dbAddSongToPlaylist(playlistId, songId, position, out)
    if (!isOk(r)) return r
    eventBus.emit(LP_EVENT['PLAYLIST.SONG_ADDED'], { playlistId, songId })
    return r
}

/** 批量向歌单首部插入歌曲（保持给定顺序）*/
export async function addSongsToPlaylist(
    playlistId: string,
    songIds: string[],
): Promise<Result<boolean>> {
    const ids = [...new Set(songIds.map((s) => String(s)).filter(Boolean))]
    if (ids.length === 0) return ok(true)

    // 先剔除歌单里已有的：它们不占位，避免 position 出现空洞
    const placeholders = ids.map(() => '?').join(',')
    const existing = await dbQuery<{ song_id: string }>(
        `SELECT song_id FROM playlist_songs WHERE playlist_id = ? AND song_id IN (${placeholders})`,
        [playlistId, ...ids],
    )
    if (!isOk(existing)) return existing
    const inPlaylist = new Set(existing.value.map((r) => r.song_id))
    const fresh = ids.filter((id) => !inPlaylist.has(id))
    if (fresh.length === 0) return ok(true)

    // 现有歌曲整体后移 fresh.length 个位置，给新歌腾出首部
    const shifted = await dbExecute(
        'UPDATE playlist_songs SET position = position + ? WHERE playlist_id = ?',
        [fresh.length, playlistId],
    )
    if (!isOk(shifted)) return shifted

    // 一行 INSERT ... SELECT：UNION ALL 构造 (song_id, ord)，ord 0..N-1 落到首部，保持正序
    const selects = fresh.map(() => 'SELECT ? AS song_id, ? AS ord').join(' UNION ALL ')
    const sql = `INSERT INTO playlist_songs (playlist_id, song_id, position)
        SELECT ?, s.song_id, s.ord FROM (${selects}) s`
    const params: unknown[] = [playlistId]
    for (let i = 0; i < fresh.length; i++) params.push(fresh[i], i)

    const r = await dbExecute(sql, params)
    if (!isOk(r)) return fail(r.error)
    // 逐首 emit：列表页按 PLAYLIST.SONG_ADDED 插行，缺了就不刷新
    for (const songId of fresh) {
        eventBus.emit(LP_EVENT['PLAYLIST.SONG_ADDED'], { playlistId, songId })
    }
    return ok(true)
}

/**
 * 从歌单移除歌曲：写 DB 后 emit PLAYLIST.SONG_REMOVED
 */
export async function removeSongFromPlaylist(playlistId: string, songId: string) {
    const r = await dbRemoveSongFromPlaylist(playlistId, songId)
    if (!isOk(r)) return r
    eventBus.emit(LP_EVENT['PLAYLIST.SONG_REMOVED'], { playlistId, songId })
    return r
}

/**
 * 拖拽重排歌单内歌曲：`songIds` 的顺序即新的 position，写库后 emit
 * PLAYLIST.SONG_POSITIONS_UPDATED
 */
export async function updatePlaylistSongPositions(
    playlistId: string,
    songIds: string[],
    range?: { from: number; to: number },
) {
    const r = await dbUpdatePlaylistSongPositions(playlistId, songIds, range)
    if (!isOk(r)) return r
    eventBus.emit(LP_EVENT['PLAYLIST.SONG_POSITIONS_UPDATED'], { playlistId, songIds })
    return r
}

/** 日志用：歌单显示名（「我喜欢」不在 store 里，单独标注） */
function playlistLabel(playlistId: string): string {
    if (playlistId === LIKED_PLAYLIST_ID) return '我喜欢'
    return usePlaylistStore.getState().playlists.find((p) => p.id === playlistId)?.name ?? '(未知歌单)'
}

/**
 * 打乱歌单内歌曲顺序
 *
 * 调用方自行 reload；这里不 emit `PLAYLIST.SONG_POSITIONS_UPDATED`。
 */
export async function shufflePlaylistSongs(playlistId: string) {
    const r = await dbShufflePlaylistSongs(playlistId)
    const label = playlistLabel(playlistId)
    if (!isOk(r)) {
        rlog.error(`[playlist] 打乱歌单「${label}」(${playlistId}) 失败：${r.error}`)
        return r
    }
    rlog.info(`[playlist] 打乱歌单「${label}」(${playlistId})：重排 ${r.value.length} 首`)
    return r
}
