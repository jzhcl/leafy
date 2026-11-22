import { getAllSongs } from './db'
import { allowAssetPaths } from './file'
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
 * 放在「渲染后」阶段：它是纯后台补齐，不参与首帧。
 */
export async function authorizeStartupAssets(): Promise<void> {
    const { settings } = useSettingsStore.getState()
    const dirs = new Set<string>()
    for (const dir of [settings['path.cacheDir'], settings['path.themesDir']]) {
        if (dir) dirs.add(dir)
    }

    const songs = await getAllSongs()
    if (!isOk(songs)) {
        rlog.warn(`[asset] 启动授权跳过歌曲目录：读不到歌曲列表（${songs.error}）`)
    } else {
        for (const s of songs.value) {
            // 只有本地歌的 pluginSongId 才是文件路径；插件歌的地址是网络 URL，不需要放行
            if (s.pluginId !== 'local' || !s.pluginSongId) continue
            const dir = dirOf(s.pluginSongId)
            if (dir) dirs.add(dir)
        }
    }

    await allowAssetPaths([...dirs])
    rlog.debug(`[asset] 启动授权 ${dirs.size} 个目录`)
}

/** 取路径的父目录；无分隔符时返回空串。盘符根（`C:/a.mp3`）返回 `C:/`。 */
function dirOf(path: string): string {
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    if (cut <= 0) return ''
    if (cut === 2 && path[1] === ':') return path.slice(0, 3)
    return path.slice(0, cut)
}
