import type { ComponentType } from 'react'
import type { UiMode } from '@renderer/lib/uiMode'

/** 一套界面布局对外的组件（标题栏中段 + 可选底部栏） */
export interface LayoutModule {
    /** 标题栏中段（绝对定位居中槽） */
    TitlebarCenter: ComponentType
    /** 内容区下方的底部栏（新版没有） */
    BottomBar?: ComponentType
}

let current: LayoutModule | null = null

/**
 * 启动时按界面模式只加载对应布局模块。
 */
export async function loadLayout(mode: UiMode): Promise<LayoutModule> {
    if (current) return current
    current = mode === 'classic'
        ? await import('./layouts/ClassicLayout')
        : await import('./layouts/DockLayout')
    return current
}

/** 取已加载的布局模块（main.tsx 在 render 前 await loadLayout，组件渲染时一定已就绪） */
export function getLayout(): LayoutModule {
    if (!current) throw new Error('布局模块尚未加载：应在 boot() 渲染前 await loadLayout(UI_MODE)')
    return current
}
