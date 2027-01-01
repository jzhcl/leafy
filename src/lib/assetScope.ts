import { getAllSongs } from './db'
import { allowAssetPaths, dirOf, markAssetDirsAllowed } from './file'
import { rlog } from './log'
import { isOk } from '@shared/result'
import { useSettingsStore } from '@renderer/store'

/**
 * asset 协议的启动补授权。
 *
 * Tauri 的 asset scope 是「显式放行」模型：静态配置只放应用数据目录，用户音乐目录、
 * 缓存封面、自定义主题样式都必须运行时授权。而 scope 的放行结果不持久化 ——
 * 每次启动都要重新放行一遍，否则重启后本地歌失声、封面与主题样式裂成占位。
 *
 * 本地文件不只有 `plugin_id='local'` 的歌曲：插件歌曲的下载文件在 `downloadQualities[].path`，
 * 下载目录（`path.downloadDir`）也要放行。运行期新增/变更的目录由取源探测时的
 * `ensureAssetDirAllowed` 兜底。
 *
 * 放在「渲染后」阶段：它是纯后台补齐，不参与首帧。
 */
export async function authorizeStartupAssets(): Promise<void> {
    const { settings } = useSettingsStore.getState()
    const dirs = new Set<string>()
    for (const dir of [settings['path.cacheDir'], settings['path.themesDir'], settings['path.downloadDir']]) {
        if (dir) dirs.add(dir)
    }

    const songs = await getAllSongs()
    if (!isOk(songs)) {
        rlog.warn(`[asset] 启动授权跳过歌曲目录：读不到歌曲列表（${songs.error}）`)
    } else {
        for (const s of songs.value) {
            if (s.pluginId === 'local' && s.pluginSongId) addDir(dirs, s.pluginSongId)
            for (const q of s.downloadQualities ?? []) addDir(dirs, q.path)
        }
    }

    const ok = await allowAssetPaths([...dirs])
    if (ok) markAssetDirsAllowed(dirs)
    rlog.debug(`[asset] 启动授权 ${dirs.size} 个目录${ok ? '' : '（失败，播放时按需重试）'}`)
}

function addDir(dirs: Set<string>, path: string | undefined): void {
    const dir = path ? dirOf(path) : ''
    if (dir) dirs.add(dir)
}
