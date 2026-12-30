import { useEffect, useState } from 'react'
import { pluginClient } from '@renderer/lib/plugin-client'

/**
 * 插件文档（Readme / 更新日志）取数与缓存。
 *
 * 发现页与已安装页共用：同一插件（主页 + 版本一致）只拉一次。
 * unavailable 不落缓存 —— 多半是网络问题，下次进页面再试。
 */

export type DocState<T> =
    | { status: 'loading' }
    | { status: 'ready'; data: T }
    | { status: 'failed'; reason: string }

const readmeCache = new Map<string, leafy.Plugin.ReadmeResult>()
const readmeInflight = new Map<string, Promise<leafy.Plugin.ReadmeResult>>()
const changelogCache = new Map<string, leafy.Plugin.ChangelogResult>()
const changelogInflight = new Map<string, Promise<leafy.Plugin.ChangelogResult>>()

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** 缓存键：主页 + 版本（插件更新后重新拉；未安装的发现页条目同样适用） */
const docKey = (pluginId: string, homeUrl: string, version: string | null | undefined): string =>
    `${homeUrl || pluginId}@${version ?? ''}`

function useDoc<T>(
    cache: Map<string, T>,
    inflight: Map<string, Promise<T>>,
    key: string,
    enabled: boolean,
    request: () => Promise<T>,
    cacheable: (result: T) => boolean,
): DocState<T> {
    const [entry, setEntry] = useState<{ key: string; state: DocState<T> } | null>(null)

    useEffect(() => {
        if (!enabled || !key) return
        const cached = cache.get(key)
        if (cached) {
            setEntry({ key, state: { status: 'ready', data: cached } })
            return
        }
        let cancelled = false
        setEntry({ key, state: { status: 'loading' } })
        let pending = inflight.get(key)
        if (!pending) {
            pending = request()
                .then((result) => {
                    if (cacheable(result)) cache.set(key, result)
                    return result
                })
                .finally(() => { inflight.delete(key) })
            inflight.set(key, pending)
        }
        void pending
            .then((result) => {
                if (!cancelled) setEntry({ key, state: { status: 'ready', data: result } })
            })
            .catch((err) => {
                if (!cancelled) setEntry({ key, state: { status: 'failed', reason: errorText(err) } })
            })
        return () => { cancelled = true }
        // key 已包含 pluginId / homeUrl / version 三个取数维度
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key, enabled])

    if (!enabled || !key) return { status: 'loading' }
    const cached = cache.get(key)
    if (cached) return { status: 'ready', data: cached }
    return entry && entry.key === key ? entry.state : { status: 'loading' }
}

/** 读 <home_url>/README.md；未安装的发现页条目传 homeUrl 即可 */
export function usePluginReadme(
    pluginId: string,
    homeUrl: string,
    version: string | null | undefined,
    enabled = true,
): DocState<leafy.Plugin.ReadmeResult> {
    const key = docKey(pluginId, homeUrl, version)
    return useDoc(
        readmeCache,
        readmeInflight,
        key,
        enabled,
        () => pluginClient.request<leafy.Plugin.ReadmeResult>('__readme', { pluginId, homeUrl }),
        (r) => r.status !== 'unavailable',
    )
}

/** 读 <home_url>/CHANGELOG.md；未安装的发现页条目传 homeUrl 即可 */
export function usePluginChangelog(
    pluginId: string,
    homeUrl: string,
    version: string | null | undefined,
    enabled = true,
): DocState<leafy.Plugin.ChangelogResult> {
    const key = docKey(pluginId, homeUrl, version)
    return useDoc(
        changelogCache,
        changelogInflight,
        key,
        enabled,
        () => pluginClient.request<leafy.Plugin.ChangelogResult>('__changelog', { pluginId, homeUrl }),
        (r) => r.status !== 'unavailable',
    )
}
