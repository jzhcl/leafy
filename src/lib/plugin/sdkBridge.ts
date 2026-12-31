import { fail, isOk, ok } from '@shared/result'
import { generateId } from '@shared/utils'
import { formatDate } from '@shared/format'
import {
    dbFind,
    createSongLyric,
    getSongsByIds,
    getSongsByPluginSongs,
    getAllPlaylists as dbGetAllPlaylists,
    getPlaylistById as dbGetPlaylistById,
    getPlaylistSongs as dbGetPlaylistSongs,
    updateSong as dbUpdateSong,
    updateSongLyric as dbUpdateSongLyric,
} from '@renderer/lib/db'
import { createSongFromPlugin } from '@renderer/features/song/songIngest'
import {
    createPlaylist as serviceCreatePlaylist,
    addSongsToPlaylist as serviceAddSongsToPlaylist,
} from '@renderer/features/playlist/playlistService'

type Method =
    | 'createSong'
    | 'createPlaylist'
    | 'addSongsToPlaylist'
    | 'getAllPlaylists'
    | 'getPlaylistSongs'
    | 'getSongIds'
    | 'getSongs'
    | 'updateSong'
    | 'updateSongLyric'

/** 插件自填的 pluginId：local 是宿主内部来源，禁止插件冒充 */
function resolvePluginId(input: string | undefined): Result<string> {
    if (typeof input !== 'string' || !input) return fail('缺少插件来源标识（pluginId）')
    if (input === 'local') return fail('pluginId 不能为 local')
    return ok(input)
}

async function createSong(song: leafy.Plugin.Song): Promise<Result<string>> {
    if (!song || typeof song !== 'object') return fail('歌曲数据无效')
    const source = resolvePluginId(song.pluginId)
    if (!isOk(source)) return fail(source.error)
    const r = await createSongFromPlugin({ ...song, pluginId: source.value })
    if (!isOk(r)) return fail(r.error)
    return ok(r.value.id)
}

async function createPlaylist(playlist: leafy.Plugin.Playlist): Promise<Result<string>> {
    if (!playlist || typeof playlist !== 'object') return fail('歌单数据无效')
    const source = resolvePluginId(playlist.pluginId)
    if (!isOk(source)) return fail(source.error)
    if (typeof playlist.name !== 'string' || !playlist.name) return fail('歌单名称不能为空')

    const id = generateId('playlist')
    const now = formatDate()
    const row: leafy.Playlist = {
        id,
        pluginId: source.value,
        name: playlist.name,
        createdAt: now,
        updatedAt: now,
        ...(playlist.description ? { description: playlist.description } : {}),
        ...(playlist.pic ? { pic: playlist.pic } : {}),
    }
    // 走 service：写 DB + upsert 歌单 store，避免列表页看不到新建的歌单
    const r = await serviceCreatePlaylist(row)
    if (!isOk(r)) return fail(r.error)
    return ok(r.value)
}

async function addSongsToPlaylist(playlistId: string, songIds: string[]): Promise<Result<boolean>> {
    if (typeof playlistId !== 'string' || !playlistId) return fail('缺少歌单 ID')
    if (!Array.isArray(songIds)) return fail('歌曲 ID 列表无效')
    const r = await serviceAddSongsToPlaylist(playlistId, songIds)
    if (!isOk(r)) return fail(r.error)
    return ok(true)
}

async function getAllPlaylists(): Promise<Result<leafy.Playlist[]>> {
    const r = await dbGetAllPlaylists()
    if (!isOk(r)) return fail(r.error)
    return ok(r.value)
}

async function getPlaylistSongs(playlistId: string): Promise<Result<leafy.Song[]>> {
    if (typeof playlistId !== 'string' || !playlistId) return fail('缺少歌单 ID')
    const found = await dbGetPlaylistById(playlistId)
    if (!isOk(found)) return fail(found.error)
    if (!found.value) return fail('歌单不存在')
    const ids = await dbGetPlaylistSongs(playlistId)
    if (!isOk(ids)) return fail(ids.error)
    if (ids.value.length === 0) return ok([])
    const songs = await getSongsByIds(ids.value)
    if (!isOk(songs)) return fail(songs.error)
    return ok(songs.value)
}

/** 按 (pluginId, pluginSongId) 查 songs 表：返回与入参等长的数组，按位给出宿主歌曲 id；未入库为 undefined */
async function getSongIds(pluginId: string, pluginSongIds: string[]): Promise<Result<(string | undefined)[]>> {
    if (typeof pluginId !== 'string' || !pluginId) return fail('缺少插件来源标识（pluginId）')
    if (!Array.isArray(pluginSongIds)) return fail('歌曲 ID 列表无效')
    if (pluginSongIds.length === 0) return ok([])
    // db 层不保证返回顺序（song.ts 注释），按 pluginSongId 建 Map 后按入参序映射
    const r = await getSongsByPluginSongs(pluginId, pluginSongIds.map(String))
    if (!isOk(r)) return fail(r.error)
    const byPluginSongId = new Map(r.value.map((s) => [s.pluginSongId, s.id]))
    return ok(pluginSongIds.map((id) => byPluginSongId.get(String(id))))
}

async function getSongs(songIds: string[]): Promise<Result<leafy.Song[]>> {
    if (!Array.isArray(songIds)) return fail('歌曲 ID 列表无效')
    if (songIds.length === 0) return ok([])
    const r = await getSongsByIds(songIds.map(String))
    if (!isOk(r)) return fail(r.error)
    return ok(r.value)
}

async function updateSong(songId: string, patch: Partial<leafy.Plugin.Song>): Promise<Result<boolean>> {
    if (typeof songId !== 'string' || !songId) return fail('缺少歌曲 ID')
    if (!patch || typeof patch !== 'object') return fail('更新内容无效')
    const r = await dbUpdateSong(songId, patch as Partial<leafy.Song>)
    if (!isOk(r)) return fail(r.error)
    return ok(true)
}

async function updateSongLyric(songId: string, patch: Partial<leafy.SongLyric>): Promise<Result<boolean>> {
    if (typeof songId !== 'string' || !songId) return fail('缺少歌曲 ID')
    if (!patch || typeof patch !== 'object') return fail('歌词内容无效')
    if (typeof patch.lyric !== 'string') return fail('歌词文本不能为空')

    // 先按 songId 查存在性，再决定建/更；dbUpdate 的 boolean 只表示操作成功，不表示命中行。
    const found = await dbFind<leafy.SongLyric>('song_lyrics', { songId })
    if (!isOk(found)) return fail(found.error)
    if (found.value) {
        const r = await dbUpdateSongLyric(songId, patch)
        if (!isOk(r)) return fail(r.error)
        return ok(true)
    }

    const created = await createSongLyric({
        songId,
        lyric: patch.lyric,
        tlyric: patch.tlyric,
        klyric: patch.klyric,
        rlyric: patch.rlyric,
    } as Omit<leafy.SongLyric, 'createdAt' | 'updatedAt'>)
    if (!isOk(created)) return fail(created.error)
    return ok(true)
}

const handlers: Record<Method, (...args: any[]) => Promise<Result<any>>> = {
    createSong,
    createPlaylist,
    addSongsToPlaylist,
    getAllPlaylists,
    getPlaylistSongs,
    getSongIds,
    getSongs,
    updateSong,
    updateSongLyric,
}

/** sdk:invoke 的入口 */
export async function invokeSdk(method: string, args: unknown[]): Promise<Result<unknown>> {
    const handler = handlers[method as Method]
    if (!handler) return fail(`未知的 SDK 方法：${method}`)
    try {
        return await handler(...(Array.isArray(args) ? args : []))
    } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
    }
}
