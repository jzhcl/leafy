import { createSong, dbFind, getSongById } from '@renderer/lib/db'
import { formatDate, formatQuality, formatSize } from '@shared/format'
import { eventBus, LP_EVENT } from '@renderer/lib/eventBus'
import { fail, isOk, ok } from '@shared/result'
import { clone, generateId } from '@shared/utils'
import { getFileInfo } from '@renderer/lib/file'
import { parseAudioMetadata, parseDurationWithAudio } from '@renderer/lib/audio'
import { deriveLocalSongFields } from '@renderer/lib/fileNameFormat'
import {
    buildLocalSongFields,
    deriveSupportQualities,
    pendingPic,
    py,
    shouldRefreshPic,
} from './songFields'
import { updateSong } from './songWrite'
import { enqueueCover } from './coverPipeline'

/**
 * 歌曲入库：把「插件返回的歌曲」或「本地音频文件」变成库里的行。
 *
 *  - 按自然键查重（插件 = pluginId + pluginSongId；本地 = 'local' + 文件路径），
 *    已存在就走更新
 *  - 创建路径零封面 IO：只写「待物化」状态，落盘交给封面管道
 *  - 插入新歌发 `SONG.CREATED`（列表页靠它插行）；已存在的歌走 `SONG.UPDATED`
 */

/**
 * 从插件返回的歌曲数据创建 `leafy.Song` 并入库。
 * 已存在同一自然键的歌 → 刷新字段后返回。
 */
export async function createSongFromPlugin(
    pluginSong: leafy.Plugin.Song,
): Promise<Result<leafy.Song>> {
    // 插件返回的歌曲按约定不带 pluginId，须由宿主（聚合处）注入；
    // 缺失时直接失败，避免把 NULL 透到 DB 触发 NOT NULL 约束崩溃。
    if (!pluginSong.pluginId) return fail('歌曲缺少来源插件标识（pluginId）')
    if (!pluginSong.pluginSongId) return fail('歌曲缺少插件侧 ID')

    // 显式挑出可落库字段：插件歌曲上可能挂着展示态扩展字段（如推荐条的 reason / tags、
    // 搜索条的 lyricSnippet），它们不是 songs 表的列，直接展开会让 INSERT 拼出不存在的列名。
    const {
        pluginId,
        pluginSongId,
        name,
        album,
        singer,
        duration,
        namePinyin,
        albumPinyin,
        singerPinyin,
        pic: incomingPic,
        meta: incomingMeta,
    } = pluginSong
    const fields = { pluginId, pluginSongId, name, album, singer, duration, namePinyin, albumPinyin, singerPinyin }

    const existing = await dbFind('songs', {
        pluginId: pluginSong.pluginId,
        pluginSongId: pluginSong.pluginSongId,
    })
    if (!isOk(existing)) return fail(existing.error)

    if (existing.value) {
        const songId = existing.value.id as string
        const currentR = await getSongById(songId)
        if (!isOk(currentR)) return fail(currentR.error)
        if (!currentR.value) return fail('更新前未找到歌曲')
        const current = currentR.value

        // TODO(更新设计)：目前仍是整体替换 meta，宿主回填的 meta 字段会被这次快照覆盖。
        //  待「歌曲数据更新」单独设计时改为浅合并（外层合并、plugin[pluginId] 整块替换）。
        const patch: Partial<leafy.Song> = {
            ...fields,
            pluginId: pluginSong.pluginId,
            namePinyin: pluginSong.namePinyin || py(pluginSong.name),
            albumPinyin: pluginSong.albumPinyin || py(pluginSong.album),
            singerPinyin: pluginSong.singerPinyin || py(pluginSong.singer),
            duration: Math.round(pluginSong.duration),
            supportQualities: deriveSupportQualities(incomingMeta?.qualityInfo),
            meta: clone(incomingMeta ?? {}),
        }
        if (shouldRefreshPic(incomingPic, current.pic)) {
            patch.pic = pendingPic(incomingPic)
        }

        const upd = await updateSong(songId, patch)
        if (!isOk(upd)) return fail(upd.error)
        // 本次只改 patch 内的字段，其余仍是读到的值 → 直接合并返回
        const merged = { ...current, ...patch }
        enqueueCover(merged)
        return ok(merged)
    }

    const song: leafy.Song = {
        ...fields,
        id: generateId('song'),
        pluginId: pluginSong.pluginId,
        pluginSongId: pluginSong.pluginSongId,
        namePinyin: pluginSong.namePinyin || py(pluginSong.name),
        albumPinyin: pluginSong.albumPinyin || py(pluginSong.album),
        singerPinyin: pluginSong.singerPinyin || py(pluginSong.singer),
        duration: Math.round(pluginSong.duration),
        isLiked: false,
        supportQualities: deriveSupportQualities(incomingMeta?.qualityInfo),
        downloadQualities: [],
        meta: clone(incomingMeta ?? {}),
        pic: pendingPic(incomingPic),
        createdAt: formatDate(),
        updatedAt: formatDate(),
    }

    const r = await createSong(song as Omit<leafy.Song, 'createdAt' | 'updatedAt'>)
    if (!isOk(r)) return fail(r.error)
    eventBus.emit(LP_EVENT['SONG.CREATED'], song)
    enqueueCover(song)
    return ok(song)
}

/**
 * 确保歌曲已入库并返回 `leafy.Song`。
 * - 已入库 → 直接读库返回；
 * - 未入库 → `createSongFromPlugin` 落库。
 */
export async function ensureSong(
    pluginSong: leafy.Plugin.Song,
    knownId?: string,
): Promise<Result<leafy.Song>> {
    if (knownId) {
        const r = await getSongById(knownId)
        if (isOk(r) && r.value) return ok(r.value)
    }
    return createSongFromPlugin(pluginSong)
}

/**
 * 从本地音频文件创建歌曲。
 * 本地歌曲标识：`pluginId='local'`，`pluginSongId` = 文件路径（也就是播放路径）。
 */
export async function createSongFromLocalFile(filePath: string): Promise<Result<leafy.Song>> {
    // 1. 查重：本地歌曲以 plugin_id='local' + pluginSongId=文件路径 为自然键
    const existing = await dbFind('songs', { pluginId: 'local', pluginSongId: filePath })
    if (!isOk(existing)) return fail(existing.error)
    if (existing.value) {
        const song = await getSongById(existing.value.id as string)
        if (isOk(song) && song.value) return ok(song.value)
    }

    // 2. 解析元数据 + 文件信息
    const metaR = await parseAudioMetadata(filePath)
    if (!isOk(metaR)) return fail(metaR.error)
    const meta = metaR.value
    const info = await getFileInfo(filePath)
    const size = info?.size ?? 0

    // 2.5 时长兜底：music-metadata 取不到（0）或明显偏小（<10s）时，再用 <audio> 的 duration 二次解析。
    //     探针返回 0 表示解析失败 → 保留原值（哪怕原值偏小也比 0 好）。
    const metaDuration = Number(meta.format.duration ?? 0)
    let duration = Number.isFinite(metaDuration) ? Math.floor(metaDuration) : 0
    if (duration < 10) {
        const probed = await parseDurationWithAudio(filePath)
        if (probed > 0) duration = probed
    }

    // 3. 文件名解析（歌名-歌手 / 歌手-歌名），失败回退到元数据
    const fileName = (info?.name ?? filePath).replace(/\.[^/.]+$/, '')
    const fields = deriveLocalSongFields(fileName, meta)

    // 4. 封面：这次解析只告诉该歌曲「有几张内嵌图」，图片字节不出主进程。
    //    有图 → 留空（`undefined` = 还没试过），由封面管道抽取落盘；
    //    没图 → `''` 明确「没有封面」，管道不再重试
    const pic: leafy.Song['pic'] = meta.common.pictureCount ? undefined : ''

    // 5. 音质与大小
    const qualityType = formatQuality({
        br: meta.format.bitrate ?? 0,
        sr: meta.format.sampleRate ?? 0,
        bd: meta.format.bitsPerSample ?? 0,
        codec: meta.format.codec ?? '',
        format: meta.format.container ?? '',
    })
    const supportQualities = [{ type: qualityType, size: formatSize(size) }]
    const downloadQualities = [{ type: qualityType, size: formatSize(size), path: filePath }]

    const song: leafy.Song = {
        id: generateId('song'),
        pluginId: 'local',
        pluginSongId: filePath,
        ...buildLocalSongFields(fields),
        pic,
        duration,
        isLiked: false,
        downloadQualities,
        supportQualities,
        meta: {},
        createdAt: formatDate(),
        updatedAt: formatDate(),
    }

    const r = await createSong(song as Omit<leafy.Song, 'createdAt' | 'updatedAt'>)
    if (!isOk(r)) return fail(r.error)
    eventBus.emit(LP_EVENT['SONG.CREATED'], song)
    enqueueCover(song)
    return ok(song)
}
