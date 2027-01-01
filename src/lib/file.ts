import { invoke, invokeResult } from './ipc'
import { rlog } from './log'
import { isOk } from '@shared/result'
import type { FileAccess, FileEncoding, FileInfo, FileSelectionOptions } from '@shared/types/file'


/** 读文件。`encoding` 传 `'base64'` 时返回 base64 字符串 */
export async function readFile(path: string, encoding?: FileEncoding): Promise<Result<string>> {
    return invokeResult<string>('file:read', path, encoding)
}

export async function writeFile(
    path: string,
    content: string | Uint8Array,
    encoding?: FileEncoding,
): Promise<Result<boolean>> {
    return invokeResult<boolean>('file:write', path, content, encoding)
}

export async function deleteFile(path: string): Promise<Result<boolean>> {
    return invokeResult<boolean>('file:delete', path)
}

/** 递归删除目录（含内容） */
export async function deleteDirectory(dir: string): Promise<Result<boolean>> {
    return invokeResult<boolean>('file:deleteDirectory', dir)
}

export async function copyFile(src: string, dest: string): Promise<Result<boolean>> {
    return invokeResult<boolean>('file:copy', src, dest)
}

export async function ensureDir(dir: string): Promise<Result<boolean>> {
    return invokeResult<boolean>('file:ensureDir', dir)
}

/** 列出目录下的一层文件/目录信息（目录无效时返回失败） */
export async function listDir(dir: string): Promise<Result<FileInfo[]>> {
    return invokeResult<FileInfo[]>('file:listDir', dir)
}

export async function isFileExists(path: string): Promise<boolean> {
    return invoke<boolean>('file:exists', path)
}

/** 能不能读这份文件 */
export async function probeFileAccess(path: string): Promise<FileAccess> {
    const r = await invokeResult<FileAccess>('file:access', path)
    return isOk(r) ? r.value : 'denied'
}

/** 批量存在性探测，返回数组与入参一一对应 */
export async function existsMany(paths: string[]): Promise<boolean[]> {
    return invoke<boolean[]>('file:existsMany', paths)
}

/** 查询单个文件/目录信息，路径无效返回 null */
export async function getFileInfo(path: string): Promise<FileInfo | null> {
    return invoke<FileInfo | null>('file:getInfo', path)
}

/** 弹窗选择单个文件，取消返回 null */
export async function selectFile(options?: FileSelectionOptions): Promise<string | null> {
    return invoke<string | null>('file:selectFile', options)
}

/** 弹窗选择多个文件，取消返回 [] */
export async function selectFiles(options?: FileSelectionOptions): Promise<string[]> {
    return invoke<string[]>('file:selectFiles', options)
}

/** 弹窗选择目录，取消返回 null */
export async function selectDirectory(options?: FileSelectionOptions): Promise<string | null> {
    return invoke<string | null>('file:selectDirectory', options)
}

/** 在资源管理器中定位显示文件/目录 */
export async function showItemInFolder(itemPath: string): Promise<void> {
    return invoke<void>('file:showItemInFolder', itemPath)
}

/** 在资源管理器中打开目录，返回 '' 表示成功，非空为错误信息 */
export async function openDirInExplorer(dir: string): Promise<string> {
    return invoke<string>('file:openDirInExplorer', dir)
}

/** 本次会话内已被运行时放行的目录 */
const allowedDirs = new Set<string>()
/** 进行中的按目录授权 */
const pendingDirAllows = new Map<string, Promise<boolean>>()

/** 取路径的父目录；无分隔符时返回空串 */
export function dirOf(path: string): string {
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    if (cut <= 0) return ''
    if (cut === 2 && path[1] === ':') return path.slice(0, 3)
    return path.slice(0, cut)
}

/**
 * 把本地路径加入 asset 协议白名单，供 `<img>` / `<audio>` / `<link>` 加载。
 *
 * Tauri 的 asset 协议不是「什么路径都能读」：静态 scope 只覆盖应用数据目录，
 * 用户的音乐/图片目录必须运行时放行，否则 asset URL 直接被拒（403）。
 * 传目录即递归放行。失败只记日志，不影响调用方主流程；返回是否放行成功。
 */
export async function allowAssetPaths(paths: string[]): Promise<boolean> {
    if (paths.length === 0) return true
    try {
        await invoke<boolean>('app:allowAssetPaths', paths)
        return true
    } catch (err) {
        rlog.warn(`[asset] 授权失败 ${paths.length} 个路径：${String(err)}`)
        return false
    }
}

/** 登记启动时已放行的目录，避免随后按需放行重复发 IPC */
export function markAssetDirsAllowed(dirs: Iterable<string>): void {
    for (const dir of dirs) if (dir) allowedDirs.add(dir)
}

/** 按需放行本地文件所在目录 */
export async function ensureAssetDirAllowed(filePath: string): Promise<void> {
    const dir = dirOf(filePath)
    if (!dir || allowedDirs.has(dir)) return
    let pending = pendingDirAllows.get(dir)
    if (!pending) {
        pending = allowAssetPaths([dir])
            .then((ok) => {
                if (ok) allowedDirs.add(dir)
                return ok
            })
            .finally(() => pendingDirAllows.delete(dir))
        pendingDirAllows.set(dir, pending)
    }
    await pending
}
