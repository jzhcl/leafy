import type { CSSProperties } from 'react'
import { ModalShell } from '@renderer/components/ui/Modal'
import { toMediaUrl } from '@renderer/lib/utils'
import { usePluginStore } from '@renderer/store/pluginStore'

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
                    className="plugin-view-frame"
                    src={toMediaUrl(pagePath)}
                    sandbox="allow-scripts"
                    title={plugin?.name}
                />
            )}
        </ModalShell>
    )
}
