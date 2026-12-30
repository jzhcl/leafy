import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from '@renderer/components/Icon'
import { ScrollArea } from '@renderer/components/ui/ScrollArea'
import { Select } from '@renderer/components/ui/Select'
import { pluginClient } from '@renderer/lib/plugin-client'
import { usePluginStore } from '@renderer/store/pluginStore'
import {
    attemptSecondaryText,
    attemptStatusText,
    buildRouteStory,
    commandTitleOf,
    formatRouteDuration,
    formatRouteTime,
    pluginNameOf,
    policyOf,
    requestBrief,
    routeHeadline,
    routeLight,
    routeLightText,
    routeTargetText,
} from './pluginRouteText'

/**
 * 插件设置顶层「路由」Tab：只读的已完成路由记录。
 *
 * - 路由记录由插件进程在每次契约命令完成后落盘/缓存（含请求级失败），进入本页时拉取一次
 *   （不推送、无在途记录）；
 * - 左侧最近路由列表（按日期选择 + 每页 30 条分页），默认选中最新一条；
 *   列表只显示路由名 / 参数摘要 / 时间 / 耗时 / 红绿灯 / 请求对象，不显示最终采纳项；
 * - 右侧是选中路由的舞台与叙述；所有操作按钮只做跳转（去编排）。
 */

const PAGE_SIZE = 30

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

interface RoutesTabProps {
    onOpenChain?: (receiverId: string, command: string) => void
}

interface RouteDetailProps {
    record: leafy.Plugin.RouteRecord
    installed: readonly leafy.Plugin.Info[]
    chains: readonly leafy.Plugin.ChainInfo[]
    onOpenChain?: (receiverId: string, command: string) => void
}

/** 路由列表加载骨架 */
function RouteListSkeleton() {
    return (
        <div className="plugin-list-skeleton route-list-skeleton" aria-hidden="true">
            {Array.from({ length: 6 }, (_, i) => (
                <div className="route-skel-row" key={i}>
                    <span className="plugin-skel route-skel-dot"/>
                    <div className="route-skel-main">
                        <div className="route-skel-top">
                            <span className="plugin-skel route-skel-title"/>
                            <span className="plugin-skel route-skel-time"/>
                        </div>
                        <span className="plugin-skel route-skel-brief"/>
                        <div className="route-skel-meta">
                            <span className="plugin-skel route-skel-target"/>
                            <span className="plugin-skel route-skel-dur"/>
                        </div>
                    </div>
                </div>
            ))}
        </div>
    )
}

/** 路由详情加载骨架：与舞台 / 结论 / 叙述三段结构对应 */
function RouteDetailSkeleton() {
    return (
        <div className="route-detail-skeleton" aria-hidden="true">
            <div className="route-skel-card">
                <div className="route-skel-card-head">
                    <span className="plugin-skel route-skel-title route-skel-title--lg"/>
                    <span className="plugin-skel route-skel-badge"/>
                </div>
                <div className="route-skel-stage">
                    <span className="plugin-skel route-skel-node"/>
                    <span className="route-skel-wire"/>
                    <span className="plugin-skel route-skel-node route-skel-node--hub"/>
                    <span className="route-skel-wire"/>
                    <div className="route-skel-attempts">
                        <span className="plugin-skel route-skel-attempt"/>
                        <span className="plugin-skel route-skel-attempt"/>
                        <span className="plugin-skel route-skel-attempt"/>
                    </div>
                </div>
                <div className="route-skel-foot">
                    <span className="plugin-skel route-skel-headline"/>
                    <span className="plugin-skel route-skel-stat"/>
                </div>
                <div className="route-skel-story">
                    <span className="plugin-skel route-skel-line route-skel-line--40"/>
                    <span className="plugin-skel route-skel-line route-skel-line--85"/>
                    <span className="plugin-skel route-skel-line route-skel-line--70"/>
                    <span className="plugin-skel route-skel-line route-skel-line--55"/>
                </div>
            </div>
        </div>
    )
}

function RouteDetail({ record, installed, chains, onOpenChain }: RouteDetailProps) {
    const policy = policyOf(record.command)
    const firstChain = record.chains[0]
    const targetId = record.receiverId ?? firstChain?.receiverId ?? ''
    const title = commandTitleOf(record.command, chains, targetId || undefined)
    const brief = requestBrief(record, installed)
    const story = buildRouteStory(record, installed, chains)
    const light = routeLight(record)
    const lightText = routeLightText(record)
    const executedCount = record.chains.reduce(
        (sum, chain) => sum + chain.attempts.filter(
            (a) => a.status === 'success' || a.status === 'failure' || a.status === 'error',
        ).length,
        0,
    )
    const failedCount = record.chains.reduce(
        (sum, chain) => sum + chain.attempts.filter(
            (a) => a.status === 'failure' || a.status === 'error',
        ).length,
        0,
    )
    // 失败路由没有链路时也允许去编排：指名命令用 receiverId；聚合且按单插件 scope 失败时用 scope
    const editReceiver = !record.aggregate
        ? targetId
        : (record.chains.length === 0 && typeof record.request?.scope === 'string' && record.request.scope !== 'all'
            ? record.request.scope
            : '')
    const canEdit = Boolean(onOpenChain && editReceiver && installed.some((p) => p.id === editReceiver))

    return (
        <article className="route-detail">
            <div className="route-stage-card">
                <div className="route-stage-head">
                    <div className="route-stage-ctx">
                        <span className={`route-light is-${light}`} title={lightText} aria-label={lightText}/>
                        <span className="route-stage-title">{title}</span>
                        <span className="route-stage-sub">
                            · {record.aggregate
                                ? `聚合路由 · ${record.chains.length} 条链`
                                : `${pluginNameOf(installed, targetId)} 的调用链`}
                        </span>
                    </div>
                    <span className="route-stage-policy" title={policy.desc}>
                        策略：{policy.desc}
                    </span>
                </div>
                <div className="route-stage">
                    <div className="route-node route-node--req">
                        <span className="route-node-cap">请求</span>
                        <span className="route-node-title">{title}</span>
                        {brief && <span className="route-node-sub">{brief}</span>}
                    </div>
                    <span className="route-wire" aria-hidden="true"/>
                    <div className="route-node route-node--hub">
                        <span className="route-node-brand">leafy</span>
                        <span className="route-node-sub">插件进程</span>
                        <span className="route-policy-badge">{policy.badge}</span>
                    </div>
                    <span className="route-wire" aria-hidden="true"/>
                    <div className="route-chains">
                        {record.chains.length === 0 ? (
                            <div className="route-chain route-chain--fail">
                                <div className="route-chain-head">
                                    <span className="route-chain-name">未进入执行链</span>
                                    <span className="route-chain-outcome is-bad">
                                        {record.error ?? '请求失败'}
                                    </span>
                                </div>
                            </div>
                        ) : record.chains.map((chain) => {
                            const canEditChain = Boolean(
                                onOpenChain && installed.some((p) => p.id === chain.receiverId),
                            )
                            return (
                                <div className="route-chain" key={chain.receiverId}>
                                    {record.aggregate && (
                                        <div className="route-chain-head">
                                            <span className="route-chain-name">
                                                {pluginNameOf(installed, chain.receiverId)}
                                            </span>
                                            <span className={`route-chain-outcome${chain.success ? ' is-ok' : ' is-bad'}`}>
                                                {chain.success ? '成功' : '失败'} · {formatRouteDuration(chain.durationMs)}
                                            </span>
                                            {canEditChain && (
                                                <button
                                                    type="button"
                                                    className="route-chain-edit"
                                                    onClick={() => onOpenChain?.(chain.receiverId, record.command)}
                                                >
                                                    编排 ›
                                                </button>
                                            )}
                                        </div>
                                    )}
                                    <ol className="route-chain-items">
                                        {chain.attempts.map((attempt, index) => {
                                            const picked = chain.picked === index
                                            const tone = attempt.status === 'success'
                                                ? (picked ? 'is-picked' : 'is-success')
                                                : attempt.status === 'failure' || attempt.status === 'error'
                                                    ? 'is-bad'
                                                    : 'is-muted'
                                            const secondary = attemptSecondaryText(record.command, attempt)
                                            const duration = typeof attempt.durationMs === 'number'
                                                ? formatRouteDuration(attempt.durationMs)
                                                : ''
                                            return (
                                                <li
                                                    key={`${attempt.pluginId}:${attempt.kind}:${index}`}
                                                    className={`route-attempt ${tone}`}
                                                >
                                                    <span className="route-attempt-number" aria-hidden="true">
                                                        {index + 1}
                                                    </span>
                                                    <span className="route-attempt-dot" aria-hidden="true"/>
                                                    <div className="route-attempt-main">
                                                        <div className="route-attempt-line">
                                                            <span className="route-attempt-name">
                                                                {pluginNameOf(installed, attempt.pluginId)}
                                                            </span>
                                                            <span className={`route-attempt-role${attempt.kind === 'provider' ? ' is-provider' : ''}`}>
                                                                {attempt.kind === 'provider' ? '增强' : '自身'}
                                                            </span>
                                                            <span className="route-attempt-status">
                                                                {attemptStatusText(attempt, picked)}
                                                                {duration ? ` · ${duration}` : ''}
                                                            </span>
                                                        </div>
                                                        {secondary && (
                                                            <div className="route-attempt-secondary">{secondary}</div>
                                                        )}
                                                    </div>
                                                </li>
                                            )
                                        })}
                                    </ol>
                                </div>
                            )
                        })}
                    </div>
                </div>
                <div className="route-stage-foot">
                    <div className="route-headline">{routeHeadline(record, installed)}</div>
                    <div className="route-stats">
                        <div><b>{formatRouteDuration(record.durationMs)}</b><span>总耗时</span></div>
                        <div><b>{executedCount}</b><span>实际尝试</span></div>
                        <div><b>{failedCount}</b><span>失败</span></div>
                    </div>
                </div>
                <div className="route-story">
                    <div className="route-story-title">这次请求是怎么链的</div>
                    <div className="route-story-intro">{story.intro}</div>
                    {story.chains.map((chain) => (
                        <div className="route-story-chain" key={chain.receiverId}>
                            {record.aggregate && (
                                <div className="route-story-chain-name">{chain.receiverName}</div>
                            )}
                            <div className="route-story-lines">
                                {chain.lines.map((line, index) => (
                                    <div className={`route-story-line is-${line.tone}`} key={index}>
                                        <span className="route-story-dot" aria-hidden="true"/>
                                        <span>{line.text}</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    ))}
                </div>
            </div>
            {canEdit && (
                <div className="route-detail-actions">
                    <button
                        type="button"
                        className="route-edit-link"
                        onClick={() => onOpenChain?.(editReceiver, record.command)}
                    >
                        去编排「{pluginNameOf(installed, editReceiver)}」的{title} ›
                    </button>
                </div>
            )}
        </article>
    )
}

export function RoutesTab({ onOpenChain }: RoutesTabProps) {
    const installed = usePluginStore((s) => s.installed)
    const chains = usePluginStore((s) => s.chains)

    const [days, setDays] = useState<string[]>([])
    const [day, setDay] = useState('')
    const [page, setPage] = useState(1)
    const [total, setTotal] = useState(0)
    const [records, setRecords] = useState<leafy.Plugin.RouteRecord[]>([])
    const [selectedId, setSelectedId] = useState<string | null>(null)
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)
    const reqSeq = useRef(0)

    const loadPage = useCallback(async (dayArg: string, pageArg: number) => {
        const seq = ++reqSeq.current
        let targetDay = dayArg
        let targetPage = Math.max(1, Math.floor(pageArg) || 1)
        setLoading(true)
        setError(null)
        try {
            // 最多两轮：第 1 轮发现目标页越界（刷新后记录变少）时回落到最后一页再取一次
            for (let attempt = 0; attempt < 2; attempt++) {
                const data = await pluginClient.request<leafy.Plugin.RouteListResult>('__routes', {
                    day: targetDay,
                    limit: PAGE_SIZE,
                    offset: (targetPage - 1) * PAGE_SIZE,
                })
                if (seq !== reqSeq.current) return
                const nextRecords = Array.isArray(data.records) ? data.records : []
                const nextTotal = typeof data.total === 'number' ? data.total : nextRecords.length
                const maxPage = Math.max(1, Math.ceil(nextTotal / PAGE_SIZE))
                const resolvedDay = data.day ?? targetDay
                if (attempt === 0 && targetPage > maxPage) {
                    targetPage = maxPage
                    targetDay = resolvedDay
                    continue
                }
                setDays(Array.isArray(data.days) ? data.days : [])
                setDay(resolvedDay)
                setTotal(nextTotal)
                setRecords(nextRecords)
                setPage(targetPage)
                setSelectedId((prev) => (
                    prev && nextRecords.some((r) => r.id === prev) ? prev : (nextRecords[0]?.id ?? null)
                ))
                return
            }
        } catch (err) {
            if (seq !== reqSeq.current) return
            setError(errorText(err))
            setRecords([])
            setTotal(0)
            setSelectedId(null)
        } finally {
            if (seq === reqSeq.current) setLoading(false)
        }
    }, [])

    useEffect(() => {
        void loadPage('', 1)
    }, [loadPage])

    const selected = records.find((r) => r.id === selectedId) ?? records[0] ?? null
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
    const dayOptions = (days.length > 0 ? days : (day ? [day] : [])).map((d) => ({ value: d, label: d }))

    return (
        <>
            <aside className="plugin-pane plugin-pane--list route-pane-list">
                <div className="route-list-head">
                    <div className="route-list-head-main">
                        <span className="route-list-title">路由记录</span>
                    </div>
                    <div className="route-list-tools">
                        {dayOptions.length > 0 && (
                            <Select<string>
                                value={day}
                                options={dayOptions}
                                onChange={(nextDay) => {
                                    if (nextDay !== day) void loadPage(nextDay, 1)
                                }}
                                className="route-day-select"
                                contentClassName="route-day-menu"
                                title="按日期查看路由"
                            />
                        )}
                        <button
                            type="button"
                            className="icon-button center icon-button--sm"
                            title="重新读取路由记录"
                            disabled={loading}
                            onClick={() => void loadPage(day, page)}
                        >
                            <Icon name="refresh" size={14} className={loading ? 'spin' : undefined}/>
                        </button>
                    </div>
                </div>
                <ScrollArea
                    className="plugin-pane-scroll"
                    scrollClassName="plugin-pane-scroll-view plugin-list-scroll-view"
                    deps={[records.length, selected?.id ?? '', day, page, loading, error ?? '', total]}
                >
                    {error ? (
                        <div className="route-empty">
                            <span className="route-empty-title">读取路由记录失败</span>
                            <span className="route-empty-text">{error}</span>
                            <button
                                type="button"
                                className="settings-btn settings-btn--sm"
                                onClick={() => void loadPage(day, page)}
                            >
                                重试
                            </button>
                        </div>
                    ) : loading ? (
                        <RouteListSkeleton/>
                    ) : records.length === 0 ? (
                        <div className="route-empty">
                            <span className="route-empty-title">暂无路由记录</span>
                            <span className="route-empty-text">
                                使用插件功能后，已完成的调用会记录在这里；点击右上角刷新可重新读取。
                            </span>
                        </div>
                    ) : (
                        <div className="plugin-list route-list">
                            {records.map((r) => {
                                const active = selected?.id === r.id
                                const light = routeLight(r)
                                const lightText = routeLightText(r)
                                const brief = requestBrief(r, installed)
                                const title = commandTitleOf(
                                    r.command,
                                    chains,
                                    r.receiverId ?? r.chains[0]?.receiverId,
                                )
                                return (
                                    <div
                                        key={r.id}
                                        className={`plugin-item route-item${active ? ' is-active' : ''}`}
                                    >
                                        <button
                                            type="button"
                                            className="plugin-item-main-btn"
                                            onClick={() => setSelectedId(r.id)}
                                        >
                                            <span className="plugin-item-main route-item-main">
                                                <span className="route-item-top">
                                                    <span
                                                        className={`route-light is-${light}`}
                                                        title={lightText}
                                                        aria-label={lightText}
                                                    />
                                                    <span className="route-item-title">{title}</span>
                                                    <span className="route-item-time">
                                                        {formatRouteTime(r.at)}
                                                    </span>
                                                </span>
                                                {brief && <span className="route-item-brief">{brief}</span>}
                                                <span className="route-item-meta">
                                                    <span className="route-item-target">
                                                        {routeTargetText(r, installed)}
                                                    </span>
                                                    <span className="route-item-duration">
                                                        {formatRouteDuration(r.durationMs)}
                                                    </span>
                                                </span>
                                            </span>
                                        </button>
                                    </div>
                                )
                            })}
                        </div>
                    )}
                </ScrollArea>
                {!error && total > 0 && (
                    <div className="route-list-foot route-pager">
                        <button
                            type="button"
                            className="route-page-btn"
                            aria-label="上一页"
                            title="上一页"
                            disabled={loading || page <= 1}
                            onClick={() => void loadPage(day, page - 1)}
                        >
                            <Icon name="chevron-left" size={14}/>
                        </button>
                        <span className="route-page-info">
                            第 {page} / {totalPages} 页 · 共 {total} 条
                        </span>
                        <button
                            type="button"
                            className="route-page-btn"
                            aria-label="下一页"
                            title="下一页"
                            disabled={loading || page >= totalPages}
                            onClick={() => void loadPage(day, page + 1)}
                        >
                            <Icon name="chevron-right" size={14}/>
                        </button>
                    </div>
                )}
            </aside>
            <section className="plugin-pane plugin-pane--detail route-pane-detail">
                {loading ? (
                    <RouteDetailSkeleton/>
                ) : selected ? (
                    <ScrollArea
                        className="plugin-doc-scroll route-detail-scroll"
                        scrollClassName="plugin-doc-scroll-view route-detail-scroll-view"
                        deps={[selected.id, chains.length, installed.length]}
                    >
                        <RouteDetail
                            record={selected}
                            installed={installed}
                            chains={chains}
                            onOpenChain={onOpenChain}
                        />
                    </ScrollArea>
                ) : (
                    <div className="plugin-empty plugin-empty--fill">
                        <Icon name="info-circle" size={28}/>
                        <span className="plugin-empty-text">
                            {error ? '无法读取路由记录' : '暂无路由记录'}
                        </span>
                        <p className="plugin-empty-hint">
                            {error ?? '完成一次插件调用后，在这里查看它的执行链路与决策过程。'}
                        </p>
                    </div>
                )}
            </section>
        </>
    )
}
