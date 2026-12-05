import { copyFile, deleteFile, ensureDir, listDir } from '@renderer/lib/file'
import { downloadImage, imageExtFromUrl } from '@renderer/lib/download'
import { getAllPlaylists } from '@renderer/lib/db'
import { useSettingsStore } from '@renderer/store'
import { generateId, join, normalizePath } from '@shared/utils'
import { fromFileUrl, isNetworkUrl, toFileUrl } from '@renderer/lib/utils'
import { isOk } from '@shared/result'


/**
 * 歌单封面统一落盘的目录：`<cacheDir>/PlaylistPic/`。
 *
 * 歌单封面永远持有一份自己的副本 —— 手动选图与程序自动挑图都先复制进这里，
 * 既不像歌曲封面那样按值引用缓存文件，也不长期指向用户选图时的原路径。
 *
 *  - 换封面留下的旧图不必立刻删，它会成为「未使用」的文件，由「清除缓存」
 *    统一回收。
 */
export function playlistPicDir(): string {
    const cacheDir = useSettingsStore.getState().settings['path.cacheDir']
    return cacheDir ? join(cacheDir, 'PlaylistPic') : ''
}

/** 这张封面是否已由我们托管（位于歌单图片目录内）。入参是 `file://` 地址。 */
export function isPlaylistPicPath(url?: string): boolean {
    const dir = playlistPicDir()
    const local = fromFileUrl(url)
    return Boolean(dir && local && local.startsWith(`${dir}/`))
}

/** 从路径取扩展名（不含点），无扩展名回退 jpg。 */
function extOf(path: string): string {
    const m = path.match(/\.([^./\\]+)$/)
    return m ? m[1].toLowerCase() : 'jpg'
}

/**
 * 首个「有封面」歌曲的封面 —— 刻意跳过没图的歌，而不是取 `songs[0]`。
 *
 * `songs.pic` 与 `playlists.pic` 同形（都是可直接渲染的地址字符串），所以这里是纯取值，
 * 不做任何形态转换。
 */
export function firstSongPic(list: leafy.Song[]): string | undefined {
    for (const s of list) {
        if (s.pic) return s.pic
    }
    return undefined
}

/**
 * 把一张封面复制进歌单图片目录，返回可直接写库的 `file://` 地址。
 *
 * 幂等：入参已在目录内 → 原样返回，不重复复制。
 * 源既可以是用户手选的本地文件（`file://`），也可以是在线地址（`http(s)`）。
 * 复制与下载都不通 → 返回 undefined，调用方保持原封面不动。
 */
export async function ensurePlaylistPic(pic?: string): Promise<string | undefined> {
    if (!pic) return undefined
    if (isPlaylistPicPath(pic)) return pic

    const dir = playlistPicDir()
    if (!dir) return undefined

    const ready = await ensureDir(dir)
    if (!isOk(ready)) return undefined

    // 本地文件：复制一份，原图后续被移动/删除也不影响歌单封面
    const local = fromFileUrl(pic)
    if (local) {
        const dest = join(dir, `${generateId('playlistPic')}.${extOf(local)}`)
        const r = await copyFile(local, dest)
        return isOk(r) ? toFileUrl(dest) : undefined
    }

    // 在线地址：下载一份
    if (!isNetworkUrl(pic)) return undefined
    const dest = join(dir, `${generateId('playlistPic')}.${imageExtFromUrl(pic)}`)
    const r = await downloadImage(pic, dest)
    return isOk(r) && r.value ? toFileUrl(dest) : undefined
}

/**
 * 清理歌单图片目录里未被任何歌单引用的文件。
 *
 * 判据 = 文件的归一化路径是否出现在某个歌单当前的 `pic` 里。所以歌单换了
 * 封面（pic1 → pic2）之后，pic1 落进未使用集合被回收、pic2 原样留着。
 */
export async function clearUnusedPlaylistPics(): Promise<{ deleted: number; failed: number }> {
    const out = { deleted: 0, failed: 0 }
    const dir = playlistPicDir()
    if (!dir) return out

    const list = await getAllPlaylists()
    if (!isOk(list)) return out
    const used = new Set<string>()
    for (const p of list.value) {
        const norm = normalizePath(fromFileUrl(p.pic) ?? undefined)
        if (norm) used.add(norm)
    }

    const entries = await listDir(dir)
    if (!isOk(entries)) return out
    for (const f of entries.value) {
        if (f.type !== 'file') continue
        if (used.has(normalizePath(f.path))) continue
        const del = await deleteFile(f.path)
        if (isOk(del)) out.deleted++
        else out.failed++
    }
    return out
}
