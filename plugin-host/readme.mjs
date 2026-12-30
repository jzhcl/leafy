/**
 * 插件说明：读 <home_url>/README.md 原文，交给渲染端按禁用原始 HTML 的 Markdown 渲染。
 *
 * 三态：ok（有内容）/ empty（文件不存在或全空白）/ unavailable（网络失败、超时、超出体积上限）。
 */
import { readDocFile } from './docFile.mjs'

const README_FILE = 'README.md'

export async function fetchReadme(homeUrl) {
    const base = String(homeUrl ?? '').trim().replace(/\/+$/, '')
    if (!base) return { status: 'empty', content: '' }

    let text
    try {
        text = await readDocFile(base, README_FILE, { label: 'Readme' })
    } catch (err) {
        return { status: 'unavailable', content: '', reason: String(err?.message ?? err).slice(0, 200) }
    }
    if (text === null || !text.trim()) return { status: 'empty', content: '' }
    return { status: 'ok', content: text }
}
