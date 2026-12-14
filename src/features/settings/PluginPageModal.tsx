import { useCallback, useEffect, useRef } from 'react'
import type { CSSProperties } from 'react'
import { ModalShell } from '@renderer/components/ui/Modal'
import { toAssetPageUrl } from '@renderer/lib/utils'
import { usePluginStore } from '@renderer/store/pluginStore'
import {
    findPluginBySource,
    registerViewFrame,
    unregisterViewFrame,
    handleViewMessage,
    sendThemeToFrame,
} from '@renderer/lib/plugin/viewBridge'

/**
 * 插件自定义页弹窗。
 *
 * 宿主不渲染任何内容：ModalShell 的外壳盒里只有 iframe，宽高 100%。
 * iframe 用 sandbox="allow-scripts" 保持 opaque origin，与宿主 DOM 隔离。
 * 尺寸交给插件页面：外壳盒给一个自适应上限，窗口 resize 时自动跟随；
 * 页面自己的排版由 page.html 负责。
 *
 * 关闭只能靠 ESC / 点蒙层。
 */
const PAGE_SIZE: CSSProperties = {
    width: 'min(960px, calc(100vw - 80px))',
    height: 'min(680px, calc(100vh - 80px))',
}

export function PluginPageModal() {
    const pagePluginId = usePluginStore((s) => s.pagePluginId)
    const closePage = usePluginStore((s) => s.closePage)
    const plugin = usePluginStore((s) =>
        pagePluginId ? s.installed.find((p) => p.id === pagePluginId) : undefined,
    )
    const frameRef = useRef<HTMLIFrameElement | null>(null)
    const pluginIdRef = useRef<string | null>(null)

    const setFrameRef = useCallback((el: HTMLIFrameElement | null) => {
        frameRef.current = el
        const id = pluginIdRef.current
        if (el && id) registerViewFrame(id, el)
        else if (id) unregisterViewFrame(id)
    }, [])

    // iframe 挂载/卸载时按当前 pagePluginId 注册。key 随 pluginId 变，回调会重跑。
    useEffect(() => {
        pluginIdRef.current = pagePluginId
        const el = frameRef.current
        if (pagePluginId && el) registerViewFrame(pagePluginId, el)
        return () => { if (pagePluginId) unregisterViewFrame(pagePluginId) }
    }, [pagePluginId])

    // 页面 → 宿主：message 监听。来源用 event.source 反查，不信 payload。
    useEffect(() => {
        const onMessage = (event: MessageEvent) => {
            const sourcePluginId = findPluginBySource(event.source)
            if (!sourcePluginId) return
            void handleViewMessage(sourcePluginId, event.data)
        }
        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
    }, [])

    // iframe 文档加载完成：此刻脚本已执行完，注入宿主主题变量供页面适配。
    const onIframeLoad = () => {
        if (pagePluginId) sendThemeToFrame(pagePluginId)
    }

    const pagePath = plugin?.pagePath
    return (
        <ModalShell
            open={Boolean(pagePluginId && pagePath)}
            onOpenChange={(open) => { if (!open) closePage() }}
            className="modal--plugin-view"
            contentStyle={PAGE_SIZE}
            contentLabel={plugin ? `${plugin.name} 插件页面` : '插件页面'}
            maskClosable
            escClosable
            depth={0}
        >
            {pagePath && (
                <iframe
                    ref={setFrameRef}
                    className="plugin-view-frame"
                    src={toAssetPageUrl(pagePath)}
                    sandbox="allow-scripts"
                    onLoad={onIframeLoad}
                    title={plugin?.name}
                />
            )}
        </ModalShell>
    )
}
