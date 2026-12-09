import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import svgr from 'vite-plugin-svgr'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

// 渲染端别名：@renderer 指向 src 本身，@shared / @assets 指向 src 下的共享目录。
const alias = {
    '@renderer': fileURLToPath(new URL('./src', import.meta.url)),
    '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
    '@assets': fileURLToPath(new URL('./src/shared/assets', import.meta.url)),
}

// Tauri 在 Windows 用 MSVC 控制台启动 dev；清屏序列需放行，否则日志被吞。
const clearScreen = process.env.TAURI_ENV_PLATFORM === 'windows' ? false : true

// ============================================================
// 构建信息注入（关于页显示「代码版本 / 提交日期」）。
// 打包后的应用里没有 .git，只能在构建期把值烤进产物。
// ============================================================

const ROOT = dirname(fileURLToPath(import.meta.url))

function viaGit(args: string[]): string | null {
    try {
        return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim() || null
    } catch {
        return null
    }
}

/** 退化路径：解析 .git/logs/HEAD 的 reflog 末行（受限环境里 child_process 可能不可用） */
function viaReflog(): { commit: string; date: string } | null {
    const file = join(ROOT, '.git', 'logs', 'HEAD')
    if (!existsSync(file)) return null

    const lines = readFileSync(file, 'utf8').trim().split(/\r?\n/)
    const parts = (lines[lines.length - 1] ?? '').split('\t')[0].trim().split(' ')
    const tz = parts.pop()
    const ts = parts.pop()
    const hash = parts[1]

    if (!hash || !ts || !/^\d+$/.test(ts)) return null
    return { commit: hash, date: new Date(Number(ts) * 1000).toISOString() }
}

function readGitInfo(): { commit: string; date: string } {
    const commit = viaGit(['rev-parse', 'HEAD'])
    const date = viaGit(['log', '-1', '--format=%cI'])
    if (commit) return { commit, date: date ?? '' }
    return viaReflog() ?? { commit: 'unknown', date: '' }
}

const git = readGitInfo()

// 仓库就位后在此填入 owner/repo（关于页用它拼 releases/issues 链接）。
// 注意：AboutSetting 目前没有空值兜底，这里留空会渲染出 https://github.com// 这种坏链接，
// 所以必须填。
const buildDefines = {
    __APP_COMMIT__: JSON.stringify(git.commit),
    __APP_COMMIT_DATE__: JSON.stringify(git.date),
    __APP_REPO_OWNER__: JSON.stringify('jzhcl'),
    __APP_REPO_NAME__: JSON.stringify('leafy'),
}

export default defineConfig({
    clearScreen,
    resolve: { alias },
    define: buildDefines,
    plugins: [
        react({ compiler: true }),
        svgr(),
    ],
    // Tauri 用固定端口，避免 HMR 端口漂移导致 WebView 连不上。
    server: {
        strictPort: true,
        port: 1420,
        host: '127.0.0.1',
        hmr: { protocol: 'ws', host: '127.0.0.1', port: 1421 },
        // 探针脚本与构建备份都落在 .verify/，不进模块图，别让 watcher 每写一个文件就 reload
        watch: { ignored: ['**/src-tauri/**', '**/.verify/**'] },
    },
    build: {
        target: 'es2022',
        // 三个窗口各有自己的 HTML 入口；Tauri 用 WebviewUrl::App("<name>.html") 定位。
        rollupOptions: {
            input: {
                main: fileURLToPath(new URL('./index.html', import.meta.url)),
                lyric: fileURLToPath(new URL('./lyric.html', import.meta.url)),
                trayMenu: fileURLToPath(new URL('./tray-menu.html', import.meta.url)),
            },
        },
    },
})
