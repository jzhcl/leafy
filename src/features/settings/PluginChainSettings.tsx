import { useEffect, useRef, useState } from 'react'
import {
    closestCenter,
    DndContext,
    PointerSensor,
    useSensor,
    useSensors,
    type DragEndEvent,
    type PointerSensorOptions,
} from '@dnd-kit/core'
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Switch } from '@renderer/components/ui/Switch'
import { pluginClient } from '@renderer/lib/plugin-client'
import { message } from '@renderer/lib/message'
import { commandTitleOf, pluginNameOf, policyOf } from './pluginRouteText'

/**
 * 插件详情「设置」里的命令编排与提供者面板。
 *
 * - 命令链：按宿主给出的真实顺序渲染候选（provider 增强 + 自身），顺序即优先级；
 *   拖拽排序写 __setChainOrder，每项开关分别写 __setProviderEnable / __setCommandEnable。
 * - 提供者面板：只列「我为别的插件增强」，只做开关与跳转到目标插件的命令分组；
 *   开关与目标命令链里的同一项共用一份宿主状态（host:snapshot 刷新）。
 */

const POINTER_SENSOR_OPTIONS: PointerSensorOptions = { activationConstraint: { distance: 5 } }

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** 候选的稳定 key：同名插件可能同时以 provider（自增强）与 target 出现，必须带 kind */
const candidateId = (candidate: leafy.Plugin.ChainCandidate): string =>
    `${candidate.kind}:${candidate.pluginId}`

export interface ChainFocus {
    command: string
    nonce: number
}

interface PluginChainSettingsProps {
    plugin: leafy.Plugin.Info
    installed: readonly leafy.Plugin.Info[]
    chains: readonly leafy.Plugin.ChainInfo[]
    onOpenChain?: (receiverId: string, command: string) => void
    focus?: ChainFocus | null
}

interface CandidateRowProps {
    candidate: leafy.Plugin.ChainCandidate
    index: number
    sortable: boolean
    pluginName: string
    providerDisabled: boolean
    pending: boolean
    commandTitle: string
    onToggle: (candidate: leafy.Plugin.ChainCandidate, enabled: boolean) => void
}

function ChainCandidateRow({
    candidate,
    index,
    sortable,
    pluginName,
    providerDisabled,
    pending,
    commandTitle,
    onToggle,
}: CandidateRowProps) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
        id: candidateId(candidate),
        disabled: !sortable || pending,
    })
    const style = {
        transform: CSS.Transform.toString(transform),
        transition,
    }
    const role = candidate.kind === 'provider' ? '增强' : '自身'
    const switchLabel = `切换 ${pluginName} 对「${commandTitle}」的${role}`

    return (
        <div
            ref={setNodeRef}
            style={style}
            className={`chain-item${isDragging ? ' is-dragging' : ''}${candidate.enable ? '' : ' is-off'}`}
        >
            {sortable ? (
                <button
                    type="button"
                    className="chain-handle"
                    aria-label={`拖动调整 ${pluginName} 的顺序`}
                    {...attributes}
                    {...listeners}
                >
                    <span className="chain-grip" aria-hidden="true"/>
                </button>
            ) : (
                <span className="chain-handle chain-handle--empty" aria-hidden="true"/>
            )}
            <span className="chain-index" aria-hidden="true">{index + 1}</span>
            <div className="chain-item-main">
                <span className="chain-item-name">{pluginName}</span>
                {providerDisabled && (
                    <span className="chain-item-note">提供者插件已禁用</span>
                )}
            </div>
            <Switch
                checked={candidate.enable}
                disabled={pending}
                ariaLabel={switchLabel}
                onChange={(checked) => onToggle(candidate, checked)}
            />
        </div>
    )
}

interface CommandChainCardProps {
    plugin: leafy.Plugin.Info
    chain: leafy.Plugin.ChainInfo
    installed: readonly leafy.Plugin.Info[]
    pending: ReadonlySet<string>
    focused: boolean
    onToggleCandidate: (candidate: leafy.Plugin.ChainCandidate, enabled: boolean) => void
    onReorder: (next: leafy.Plugin.ChainCandidate[]) => void
    onReset: () => void
}

function CommandChainCard({
    plugin,
    chain,
    installed,
    pending,
    focused,
    onToggleCandidate,
    onReorder,
    onReset,
}: CommandChainCardProps) {
    const sensors = useSensors(useSensor(PointerSensor, POINTER_SENSOR_OPTIONS))
    const policy = policyOf(chain.command)
    const title = chain.title || chain.command
    const items = chain.candidates
    const ids = items.map(candidateId)
    const sortable = items.length > 1
    const orderPending = pending.has(`order:${chain.command}`)
    const hasCustomOrder = items.some((c) => c.kind === 'provider' && c.priority !== 0)

    const handleDragEnd = (event: DragEndEvent) => {
        const { active, over } = event
        if (!over || active.id === over.id) return
        const from = ids.indexOf(String(active.id))
        const to = ids.indexOf(String(over.id))
        if (from < 0 || to < 0) return
        onReorder(arrayMove(items, from, to))
    }

    let note = ''
    if (plugin.state === 'disabled') note = '插件已被禁用，该能力整体不可用'
    else if (!chain.own) note = '该插件未声明此命令，由增强补为有效能力'
    else if (!chain.enable) note = '所有项都已关闭，该能力当前不可用'

    return (
        <section
            className={`chain-card${focused ? ' is-focus' : ''}`}
            data-chain-command={chain.command}
        >
            <header className="chain-card-head">
                <div className="chain-card-title">
                    <span className="chain-title-text">{title}</span>
                    <span className="chain-policy" title={policy.desc}>{policy.badge}</span>
                    {!chain.own && <span className="chain-badge">仅增强</span>}
                </div>
                {hasCustomOrder && (
                    <button
                        type="button"
                        className="chain-reset"
                        disabled={orderPending}
                        onClick={onReset}
                    >
                        恢复默认顺序
                    </button>
                )}
            </header>
            {items.length > 0 ? (
                <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                    <SortableContext items={ids} strategy={verticalListSortingStrategy}>
                        <div className="chain-items">
                            {items.map((candidate, index) => {
                                const pluginName = candidate.kind === 'provider'
                                    ? pluginNameOf(installed, candidate.pluginId)
                                    : plugin.name
                                const providerDisabled = candidate.kind === 'provider' &&
                                    installed.find((p) => p.id === candidate.pluginId)?.state === 'disabled'
                                return (
                                    <ChainCandidateRow
                                        key={candidateId(candidate)}
                                        candidate={candidate}
                                        index={index}
                                        sortable={sortable && !orderPending}
                                        pluginName={pluginName}
                                        providerDisabled={Boolean(providerDisabled)}
                                        pending={pending.has(`item:${candidateId(candidate)}`)}
                                        commandTitle={title}
                                        onToggle={onToggleCandidate}
                                    />
                                )
                            })}
                        </div>
                    </SortableContext>
                </DndContext>
            ) : (
                <p className="plugin-doc-hint">这条命令链没有候选</p>
            )}
            {note && <p className={`chain-note${chain.enable ? '' : ' is-off'}`}>{note}</p>}
        </section>
    )
}

export function PluginChainSettings({
    plugin,
    installed,
    chains,
    onOpenChain,
    focus = null,
}: PluginChainSettingsProps) {
    const [pending, setPending] = useState<Set<string>>(() => new Set())
    const [flash, setFlash] = useState<string | null>(null)
    const rootRef = useRef<HTMLDivElement | null>(null)

    useEffect(() => {
        if (!focus) return
        setFlash(focus.command)
        const timer = window.setTimeout(() => setFlash(null), 2200)
        const raf = requestAnimationFrame(() => {
            const el = rootRef.current?.querySelector<HTMLElement>(
                `[data-chain-command="${focus.command}"]`,
            )
            el?.scrollIntoView({ block: 'start', behavior: 'smooth' })
        })
        return () => {
            cancelAnimationFrame(raf)
            window.clearTimeout(timer)
        }
    }, [focus])

    const run = async (key: string, api: string, params: unknown, what: string) => {
        setPending((prev) => new Set(prev).add(key))
        try {
            await pluginClient.request(api, params)
        } catch (err) {
            message.error(`${what}失败：${errorText(err)}`)
        } finally {
            setPending((prev) => {
                const next = new Set(prev)
                next.delete(key)
                return next
            })
        }
    }

    const myChains = chains
        .filter((c) => c.receiverId === plugin.id)
        .slice()
        .sort((a, b) => a.command.localeCompare(b.command))

    const toggleCandidate = (
        chain: leafy.Plugin.ChainInfo,
        candidate: leafy.Plugin.ChainCandidate,
        enabled: boolean,
    ) => {
        const title = chain.title || chain.command
        if (candidate.kind === 'provider') {
            void run(
                `item:${candidateId(candidate)}`,
                '__setProviderEnable',
                {
                    providerPluginId: candidate.pluginId,
                    targetPluginId: plugin.id,
                    command: chain.command,
                    enable: enabled,
                },
                `切换增强「${pluginNameOf(installed, candidate.pluginId)} · ${title}」`,
            )
        } else {
            void run(
                `item:${candidateId(candidate)}`,
                '__setCommandEnable',
                { pluginId: plugin.id, command: chain.command, enable: enabled },
                `切换命令「${title}」`,
            )
        }
    }

    const reorderChain = (chain: leafy.Plugin.ChainInfo, next: leafy.Plugin.ChainCandidate[]) => {
        void run(
            `order:${chain.command}`,
            '__setChainOrder',
            {
                receiverPluginId: plugin.id,
                command: chain.command,
                order: next.map((c) => (c.kind === 'target' ? null : c.pluginId)),
            },
            `调整「${chain.title || chain.command}」顺序`,
        )
    }

    const resetChain = (chain: leafy.Plugin.ChainInfo) => {
        void run(
            `order:${chain.command}`,
            '__resetChainOrder',
            { receiverPluginId: plugin.id, command: chain.command },
            `恢复「${chain.title || chain.command}」默认顺序`,
        )
    }

    const hasAnySetting = myChains.length > 0 || plugin.providers.length > 0

    return (
        <div className="plugin-chain-settings" ref={rootRef}>
            {myChains.length > 0 && (
                <section className="plugin-prefs-section">
                    <h3 className="plugin-prefs-title">命令编排</h3>
                    <p className="plugin-prefs-hint">
                        列表从上到下即尝试顺序；每个开关只决定这一项参不参与，关闭自身或某个增强不影响其它项。
                    </p>
                    <div className="chain-cards">
                        {myChains.map((chain) => (
                            <CommandChainCard
                                key={chain.command}
                                plugin={plugin}
                                chain={chain}
                                installed={installed}
                                pending={pending}
                                focused={flash === chain.command}
                                onToggleCandidate={(candidate, enabled) => toggleCandidate(chain, candidate, enabled)}
                                onReorder={(next) => reorderChain(chain, next)}
                                onReset={() => resetChain(chain)}
                            />
                        ))}
                    </div>
                </section>
            )}

            {plugin.providers.length > 0 && (
                <section className="plugin-prefs-section">
                    <h3 className="plugin-prefs-title">提供者</h3>
                    <p className="plugin-prefs-hint">
                        我为其它插件增强的能力；开关与目标插件命令链里的对应项共用，排序只在对方的命令链里调整。
                    </p>
                    <div className="provider-rows">
                        {plugin.providers.map((pr) => {
                            const targetName = pluginNameOf(installed, pr.toPluginId)
                            const target = installed.find((p) => p.id === pr.toPluginId)
                            const chain = chains.find(
                                (c) => c.receiverId === pr.toPluginId && c.command === pr.command,
                            )
                            const pos = chain?.candidates.findIndex(
                                (c) => c.kind === 'provider' && c.pluginId === plugin.id,
                            ) ?? -1
                            const title = chain?.title || commandTitleOf(pr.command, chains, pr.toPluginId)
                            const pendingKey = `provider:${pr.toPluginId}:${pr.command}`
                            const hintParts: string[] = []
                            if (pos >= 0) hintParts.push(`在对方链中排第 ${pos + 1}`)
                            if (!target) hintParts.push('目标插件未安装')
                            else if (target.state === 'disabled') hintParts.push('目标插件已禁用')
                            const hint = hintParts.join(' · ')
                            return (
                                <div className="provider-row" key={`${pr.toPluginId}:${pr.command}`}>
                                    <div className="plugin-toggle-text">
                                        <span className="plugin-toggle-name">
                                            增强「{targetName}」的{title}
                                        </span>
                                        {hint && <span className="plugin-toggle-hint">{hint}</span>}
                                    </div>
                                    {target && onOpenChain && (
                                        <button
                                            type="button"
                                            className="plugin-link-btn"
                                            onClick={() => onOpenChain(pr.toPluginId, pr.command)}
                                        >
                                            查看链路
                                        </button>
                                    )}
                                    <Switch
                                        checked={pr.enable !== false}
                                        disabled={pending.has(pendingKey)}
                                        ariaLabel={`切换增强「${targetName} · ${title}」`}
                                        onChange={(checked) => {
                                            void run(
                                                pendingKey,
                                                '__setProviderEnable',
                                                {
                                                    providerPluginId: plugin.id,
                                                    targetPluginId: pr.toPluginId,
                                                    command: pr.command,
                                                    enable: checked,
                                                },
                                                `切换增强「${targetName} · ${title}」`,
                                            )
                                        }}
                                    />
                                </div>
                            )
                        })}
                    </div>
                </section>
            )}

            {!hasAnySetting && (
                <p className="plugin-doc-hint">该插件没有声明命令，也没有提供增强</p>
            )}
        </div>
    )
}
