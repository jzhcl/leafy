import type { ReactNode } from 'react'
import MarkdownToJsx, { type MarkdownToJSX } from 'markdown-to-jsx'
import type { CheckState } from '@renderer/store/pluginStore'
import { toMediaUrl } from '@renderer/lib/utils'
import { openExternal } from '@renderer/lib/system'

/**
 * 插件页共享小件：图标、更新标签、骨架屏、Markdown 渲染（markdown-to-jsx）。
 */

/** 插件图标：有图标才渲染；没有（或加载失败）就什么都不显示 */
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
        return <span className="plugin-tag plugin-tag--update">有新版本 {state.latest}</span>
    }
    return <span className="plugin-tag plugin-tag--ok">已是最新</span>
}

// ---------------------------------------------------------------- 骨架屏

/** 左侧插件列表加载中的骨架：发现（无开关）与已安装（带开关）共用 */
export function PluginListSkeleton({ rows = 4, withSwitch = false }: { rows?: number; withSwitch?: boolean }) {
    return (
        <div className="plugin-list-skeleton" aria-hidden="true">
            {Array.from({ length: rows }, (_, i) => (
                <div className="plugin-skel-row" key={i}>
                    <div className="plugin-skel-main">
                        <div className="plugin-skel-title">
                            <span className="plugin-skel plugin-skel--name"/>
                            <span className="plugin-skel plugin-skel--version"/>
                        </div>
                        <span className="plugin-skel plugin-skel--desc"/>
                        {!withSwitch && <span className="plugin-skel plugin-skel--author"/>}
                    </div>
                    {withSwitch && <span className="plugin-skel plugin-skel--switch"/>}
                </div>
            ))}
        </div>
    )
}

/** 文档正文骨架（Readme / 更新日志 / 详情加载中） */
export function DocSkeleton() {
    return (
        <div className="plugin-doc-skeleton" aria-hidden="true">
            <span className="plugin-skel plugin-skel--heading"/>
            <span className="plugin-skel plugin-skel--line"/>
            <span className="plugin-skel plugin-skel--line plugin-skel--line-88"/>
            <span className="plugin-skel plugin-skel--line"/>
            <span className="plugin-skel plugin-skel--line plugin-skel--line-60"/>
            <span className="plugin-skel plugin-skel--sub"/>
            <span className="plugin-skel plugin-skel--line"/>
            <span className="plugin-skel plugin-skel--line plugin-skel--line-80"/>
            <span className="plugin-skel plugin-skel--line plugin-skel--line-50"/>
        </div>
    )
}

/** 更新日志骨架 */
export function ChangelogSkeleton() {
    return (
        <div className="plugin-log-skeleton" aria-hidden="true">
            <div className="plugin-log-skel-head">
                <span className="plugin-skel plugin-skel--log-version"/>
                <span className="plugin-skel plugin-skel--log-date"/>
            </div>
            <span className="plugin-skel plugin-skel--line"/>
            <span className="plugin-skel plugin-skel--line plugin-skel--line-80"/>
            <span className="plugin-skel plugin-skel--line plugin-skel--line-60"/>
            <div className="plugin-log-skel-head plugin-log-skel-head--gap">
                <span className="plugin-skel plugin-skel--log-version"/>
                <span className="plugin-skel plugin-skel--log-date"/>
            </div>
            <span className="plugin-skel plugin-skel--line plugin-skel--line-88"/>
            <span className="plugin-skel plugin-skel--line plugin-skel--line-50"/>
        </div>
    )
}

/** 右侧插件详情整块加载中的骨架（头部 + 可选子 Tab + 正文） */
export function PluginDetailSkeleton({ withTabs = false }: { withTabs?: boolean }) {
    return (
        <div className="plugin-detail-skeleton" aria-hidden="true">
            <div className="plugin-detail-skeleton-head">
                <div className="plugin-detail-top">
                    <span className="plugin-skel plugin-skel--avatar"/>
                    <div className="plugin-detail-main">
                        <span className="plugin-skel plugin-skel--title"/>
                        <span className="plugin-skel plugin-skel--meta"/>
                    </div>
                </div>
                <div className="plugin-detail-row3">
                    <span className="plugin-skel plugin-skel--desc-long"/>
                    <span className="plugin-skel plugin-skel--btn"/>
                </div>
            </div>
            {withTabs && (
                <div className="plugin-skel-tabs">
                    <span className="plugin-skel plugin-skel--tab"/>
                    <span className="plugin-skel plugin-skel--tab"/>
                    <span className="plugin-skel plugin-skel--tab"/>
                </div>
            )}
            <div className="plugin-skel-body">
                <DocSkeleton/>
            </div>
        </div>
    )
}

/** 去掉 Markdown 开头的 `# 标题`：页面头部已展示插件名，Readme 不必再重复一遍 */
export function stripLeadingTitle(markdown: string): string {
    return markdown.replace(/^\s*#\s+[^\n]*(?:\n+|$)/, '')
}

// ---------------------------------------------------------------- Markdown

interface MarkdownLinkProps {
    href?: string
    title?: string
    children?: ReactNode
}

/** 插件文档里的链接：只放行 http(s)，点击交给宿主 openExternal 打开浏览器 */
function MarkdownLink({ href, title, children }: MarkdownLinkProps) {
    if (!href || !/^https?:\/\//i.test(href)) return <>{children}</>
    return (
        <a
            className="plugin-md-link"
            href={href}
            title={title || href}
            onClick={(e) => {
                e.preventDefault()
                void openExternal(href)
            }}
        >
            {children}
        </a>
    )
}

/** markdown-to-jsx 配置：禁原始 HTML，类名对齐现有样式 */
const MARKDOWN_OPTIONS: MarkdownToJSX.Options = {
    disableParsingRawHTML: true,
    forceBlock: true,
    forceWrapper: true,
    overrides: {
        a: { component: MarkdownLink },
        h1: { props: { className: 'plugin-md-heading plugin-md-h1' } },
        h2: { props: { className: 'plugin-md-heading plugin-md-h2' } },
        h3: { props: { className: 'plugin-md-heading plugin-md-h3' } },
        h4: { props: { className: 'plugin-md-heading plugin-md-h4' } },
        p: { props: { className: 'plugin-md-p' } },
        ul: { props: { className: 'plugin-md-list' } },
        ol: { props: { className: 'plugin-md-list' } },
        pre: { props: { className: 'plugin-md-code' } },
        hr: { props: { className: 'plugin-md-hr' } },
        blockquote: { props: { className: 'plugin-md-quote' } },
        table: { props: { className: 'plugin-md-table' } },
        th: { props: { className: 'plugin-md-th' } },
        td: { props: { className: 'plugin-md-td' } },
        img: { props: { className: 'plugin-md-img' } },
    },
}

/** Readme / 更新日志共用：markdown-to-jsx 渲染（关闭原始 HTML） */
export function Markdown({ content, className }: { content: string; className?: string }) {
    return (
        <MarkdownToJsx
            className={className ? `plugin-md ${className}` : 'plugin-md'}
            options={MARKDOWN_OPTIONS}
        >
            {content}
        </MarkdownToJsx>
    )
}
