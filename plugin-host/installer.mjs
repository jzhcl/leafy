import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { unzipSync } from './vendor/fflate.mjs'
import { PluginError, ErrorCode, withTimeout } from './errors.mjs'

const DOWNLOAD_TIMEOUT = 60_000
const NPM_TIMEOUT = 180_000
const MAX_ZIP_BYTES = 100 * 1024 * 1024
const ENTRY_EXTS = ['ts', 'mts', 'js', 'mjs']

const str = (v) => (typeof v === 'string' ? v.trim() : '')

/** 下载 zip 字节；只认 https，带超时与体积上限 */
async function fetchZip(url) {
    if (!/^https:\/\//i.test(url)) {
        throw new PluginError(ErrorCode.Internal, '下载地址必须是 https')
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) })
    if (!res.ok) throw new PluginError(ErrorCode.Internal, `下载失败：HTTP ${res.status}`)
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength > MAX_ZIP_BYTES) {
        throw new PluginError(ErrorCode.Internal, '插件包超过 100MB')
    }
    return bytes
}

/** 校验 zip 条目安全：拒绝绝对路径、盘符、反斜杠与 .. 段 */
function safeEntry(name) {
    if (!name || name.includes('\\') || name.startsWith('/') || /^[a-z]:/i.test(name)) return false
    return !name.split('/').some((seg) => seg === '..')
}

/** 解压到目标目录；只写普通文件，目录由路径自动创建 */
async function extractZip(bytes, target) {
    let files
    try {
        files = unzipSync(bytes)
    } catch (err) {
        throw new PluginError(ErrorCode.Internal, `插件包解压失败：${err?.message ?? err}`)
    }
    for (const [name, data] of Object.entries(files)) {
        if (!safeEntry(name)) {
            throw new PluginError(ErrorCode.Internal, `插件包含非法路径：${name}`)
        }
        // 丢弃压缩包顶层的空目录条目
        if (name.endsWith('/')) continue
        const file = resolve(target, name)
        if (!file.startsWith(resolve(target) + sep)) {
            throw new PluginError(ErrorCode.Internal, `插件包路径越界：${name}`)
        }
        await mkdir(resolve(file, '..'), { recursive: true })
        await writeFile(file, data)
    }
}

/** 递归找含 plugin.json 且 id 匹配的目录 */
async function findPluginDir(root, id) {
    const found = []
    const walk = async (dir, depth) => {
        if (depth > 5 || found.length > 1) return
        let entries
        try {
            entries = await readdir(dir, { withFileTypes: true })
        } catch {
            return
        }
        const manifest = entries.find((e) => e.isFile() && e.name === 'plugin.json')
        if (manifest) {
            try {
                const m = JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8'))
                if (str(m?.id) === id) {
                    found.push(dir)
                    return
                }
            } catch {
                // 清单坏了就继续往子目录找
            }
        }
        for (const e of entries) {
            if (e.isDirectory()) await walk(join(dir, e.name), depth + 1)
        }
    }
    await walk(root, 0)
    return found[0] ?? null
}

/** 读包清单：id / name / description / version / main / contributions */
async function readManifest(dir) {
    let m
    try {
        m = JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8'))
    } catch (err) {
        throw new PluginError(ErrorCode.Internal, `plugin.json 读取失败：${err?.message ?? err}`)
    }
    const id = str(m?.id)
    const main = str(m?.main)
    if (!id) throw new PluginError(ErrorCode.Internal, 'plugin.json 缺少 id')
    if (!main) throw new PluginError(ErrorCode.Internal, 'plugin.json 缺少 main')
    const ext = main.split('.').pop()?.toLowerCase()
    if (!ENTRY_EXTS.includes(ext)) {
        throw new PluginError(ErrorCode.Internal, `main 必须是 ${ENTRY_EXTS.join('/')} 文件`)
    }
    const contributions = m.contributions && typeof m.contributions === 'object' ? m.contributions : {}
    return {
        id,
        name: str(m.name) || id,
        alias: str(m.alias ?? m.label) || undefined,
        description: str(m.description),
        version: str(m.version) || '0.0.0',
        main,
        commands: Array.isArray(contributions.commands) ? contributions.commands : [],
        providers: Array.isArray(contributions.providers) ? contributions.providers : [],
        // 只有显式声明 page: true 才算提供设置页；缺省与 false 都视为没有
        page: m.page === true,
        // 图标相对路径：安装/更新时探测文件是否真在包内，在才记进清单（见 iconOf）
        icon: str(m.icon),
        // 作者：详情页主页链接展示为「作者/插件ID」；未标注时缺省
        author: str(m.author) || undefined,
    }
}

/**
 * 本地图标：manifest.icon 是相对路径且文件确实在插件目录里，才返回该相对路径
 * （存进清单，展示时由 descriptorFor 拼绝对路径）。远端 http(s) 或文件不存在 → null。
 */
export async function iconOf(manifestIcon, dirPath) {
    const value = str(manifestIcon)
    if (!value || /^https?:\/\//i.test(value)) return null
    // 防越界：只接受包内相对路径
    const rel = value.replace(/^\.?[/\\]+/, '')
    if (!rel || rel.includes('..')) return null
    try {
        const s = await stat(join(dirPath, rel))
        return s.isFile() ? rel : null
    } catch {
        return null
    }
}

/** 在插件目录里装依赖。没有 dependencies 就跳过；用 npm --omit=dev 且跳过安装脚本。 */
async function installDeps(dir, logger) {
    const pj = join(dir, 'package.json')
    let hasDeps = false
    try {
        const pkg = JSON.parse(await readFile(pj, 'utf8'))
        hasDeps = !!(pkg.dependencies && Object.keys(pkg.dependencies).length > 0)
    } catch {
        // 没有 package.json 或解析失败都当作无依赖
    }
    if (!hasDeps) return
    logger?.info(`安装插件依赖：${dir}`)
    const { spawn } = await import('node:child_process')
    await new Promise((resolveP, rejectP) => {
        const child = spawn('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
            cwd: dir,
            stdio: 'ignore',
            shell: process.platform === 'win32',
        })
        let done = false
        const timer = setTimeout(() => {
            if (done) return
            done = true
            child.kill()
            rejectP(new PluginError(ErrorCode.Timeout, '依赖安装超时'))
        }, NPM_TIMEOUT)
        child.on('error', (err) => {
            if (done) return
            done = true
            clearTimeout(timer)
            rejectP(new PluginError(ErrorCode.Internal, `依赖安装失败：${err.message}`))
        })
        child.on('close', (code) => {
            if (done) return
            done = true
            clearTimeout(timer)
            if (code === 0) resolveP()
            else rejectP(new PluginError(ErrorCode.Internal, `依赖安装失败：退出码 ${code}`))
        })
    })
}

/**
 * 下载并准备一个插件：解压到临时目录 → 校验清单 → 装依赖 → 返回待安装条目与暂存目录。
 * 调用方负责把它原子移到 pluginsDir/<dir> 并写入清单。
 */
export async function preparePlugin(entry, logger) {
    const bytes = await withTimeout(fetchZip(entry.download_url), DOWNLOAD_TIMEOUT, '下载插件包')
    const staging = await mkdtemp(join(tmpdir(), 'leafy-plugin-'))
    try {
        await extractZip(bytes, staging)
        const source = await findPluginDir(staging, entry.id)
        if (!source) {
            throw new PluginError(ErrorCode.Internal, `压缩包里找不到 id 为 ${entry.id} 的插件`)
        }
        const manifest = await readManifest(source)
        // 版本与名称以包内清单为准，索引只提供 id 与地址
        await installDeps(source, logger)
        return { manifest, source, staging }
    } catch (err) {
        await rm(staging, { recursive: true, force: true }).catch(() => {})
        throw err
    }
}

/** 把暂存目录原子移入插件目录；目标已存在时先备份再移，失败可回滚 */
export async function commitPlugin(source, target, logger) {
    const backup = `${target}.bak-${process.pid}`
    const hadTarget = await stat(target).then(() => true, () => false)
    if (hadTarget) {
        await rm(backup, { recursive: true, force: true }).catch(() => {})
        await rename(target, backup)
    }
    try {
        await mkdir(resolve(target, '..'), { recursive: true })
        await rename(source, target)
        if (hadTarget) await rm(backup, { recursive: true, force: true }).catch(() => {})
    } catch (err) {
        if (hadTarget) await rename(backup, target).catch(() => {})
        throw err
    }
}

/** 读远端包清单：主页地址拼 /plugin.json，支持 https 与本地目录（开发期） */
export async function readRemoteManifest(homeUrl) {
    let raw
    if (/^https?:\/\//i.test(homeUrl)) {
        const url = homeUrl.replace(/\/$/, '') + '/plugin.json'
        const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
        if (!res.ok) throw new PluginError(ErrorCode.Internal, `读取插件清单失败：HTTP ${res.status}`)
        raw = await res.text()
    } else if (homeUrl.startsWith('file:')) {
        const { fileURLToPath } = await import('node:url')
        raw = await readFile(join(fileURLToPath(homeUrl), 'plugin.json'), 'utf8')
    } else {
        raw = await readFile(join(homeUrl, 'plugin.json'), 'utf8')
    }
    const m = JSON.parse(raw)
    return { version: str(m?.version) || '0.0.0', name: str(m?.name), description: str(m?.description) }
}
