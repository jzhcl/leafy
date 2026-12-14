import { Fragment, type ReactNode } from 'react'
import type { CheckState } from '@renderer/store/pluginStore'
import { toMediaUrl } from '@renderer/lib/utils'

/**
 * 插件页共享小件：图标、启停按钮、更新标签、更新日志正文。
 * 总览列表与详情页都要用，单独放这里避免两处各写一份。
 */

/**
 * 启用/禁用按钮。
 */
export function PluginEnableButton({
    enabled,
    name,
    onToggle,
}: {
    enabled: boolean
    name: string
    onToggle: (enabled: boolean) => void
}) {
    return (
        <button
            type="button"
            className={`plugin-enable-btn${enabled ? ' plugin-enable-btn--on' : ' plugin-enable-btn--off'}`}
            aria-label={`${enabled ? '禁用' : '启用'} ${name}`}
            onClick={(e) => {
                e.stopPropagation()
                onToggle(!enabled)
            }}
        >
            {enabled ? '禁用' : '启用'}
        </button>
    )
}

/** 插件图标：图片或 svg 直接 img 渲染；加载失败静默隐藏 */
export function PluginIcon({ icon, className }: { icon?: string | null; className?: string }) {
    if (!icon) return null
    return (
        <img
            src={toMediaUrl(icon)}
            className={className}
            alt=""
            loading="lazy"
            onError={(e) => { e.currentTarget.style.display = 'none' }}
        />
    )
}

/**
 * 更新结论标签。常态不渲染：只有用户点过「检查更新」且结论未过期时才有内容。
 * 「无法检查更新」用中性色而不是错误色 —— 多半是网络问题，不是插件坏了。
 */
export function PluginCheckTag({ state }: { state: CheckState }) {
    if (state.kind === 'unknown') return null
    if (state.kind === 'failed') {
        return (
            <span className="plugin-tag plugin-tag--failed" title={state.reason}>
                无法检查更新
            </span>
        )
    }
    if (state.kind === 'update') {
        return <span className="plugin-tag plugin-tag--update">有新版本 v{state.latest}</span>
    }
    return <span className="plugin-tag plugin-tag--ok">已是最新</span>
}

/** ISO 时间 → 本地 YYYY-MM-DD；拿不到或非法时返回 null（不编造日期） */
export function formatDate(iso?: string | null): string | null {
    if (!iso) return null
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return null
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 行内标记：只认 **加粗** 与 `代码`，不解析任何 HTML */
function renderInline(text: string): ReactNode[] {
    return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean).map((part, i) => {
        if (part.startsWith('**') && part.endsWith('**')) return <strong key={i}>{part.slice(2, -2)}</strong>
        if (part.startsWith('`') && part.endsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>
        return <Fragment key={i}>{part}</Fragment>
    })
}

type Block =
    | { type: 'sub'; text: string }
    | { type: 'list'; items: string[] }
    | { type: 'p'; text: string }

/** 极简分块：`###` 小标题 / `-` 列表 / 其余按段落；空行只用来断段 */
function parseBlocks(body: string): Block[] {
    const blocks: Block[] = []
    let list: string[] | null = null
    const flush = () => {
        if (list) blocks.push({ type: 'list', items: list })
        list = null
    }
    for (const raw of body.split(/\r?\n/)) {
        const line = raw.trim()
        if (!line) { flush(); continue }
        const sub = /^###\s+(.+)$/.exec(line)
        if (sub) { flush(); blocks.push({ type: 'sub', text: sub[1].trim() }); continue }
        const item = /^[-*]\s+(.+)$/.exec(line)
        if (item) { (list ??= []).push(item[1].trim()); continue }
        flush()
        blocks.push({ type: 'p', text: line })
    }
    flush()
    return blocks
}

/** 一个版本块的正文。原文来自插件仓库，这里只做安全子集渲染 */
export function ChangelogBody({ body }: { body: string }) {
    const blocks = parseBlocks(body)
    if (blocks.length === 0) return <p className="plugin-changelog-empty">（该版本没有写内容）</p>
    return (
        <div className="plugin-changelog-body">
            {blocks.map((b, i) => {
                if (b.type === 'sub') {
                    return <div className="plugin-changelog-sub" key={i}>{renderInline(b.text)}</div>
                }
                if (b.type === 'list') {
                    return (
                        <ul className="plugin-changelog-list" key={i}>
                            {b.items.map((t, j) => <li key={j}>{renderInline(t)}</li>)}
                        </ul>
                    )
                }
                return <p className="plugin-changelog-p" key={i}>{renderInline(b.text)}</p>
            })}
        </div>
    )
}
