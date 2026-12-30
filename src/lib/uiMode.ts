import { useSettingsStore } from '@renderer/store'

/** 界面模式：'dock' 新版标题栏播放坞；'classic' 经典界面（底部控制栏 + 标题栏搜索区） */
export type UiMode = 'dock' | 'classic'

/** 启动时读一次的界面模式 */
export const UI_MODE: UiMode =
    useSettingsStore.getState().settings['appearance.uiMode'] === 'classic' ? 'classic' : 'dock'

/** 是否经典界面 */
export const IS_CLASSIC_UI = UI_MODE === 'classic'

/**
 * 把界面模式写进 `<html data-ui>`：两套 CSS 以 `html[data-ui='dock']` / `html[data-ui='classic']`
 * 区分作用域（main.tsx 在渲染前调用）。
 */
export function applyUiModeAttr(): void {
    document.documentElement.dataset.ui = UI_MODE
}
