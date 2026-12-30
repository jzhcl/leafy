import { useCallback } from 'react'
import { useRouteNavigation } from '@renderer/hooks/useRouteNavigation'
import { useWindowControls } from '@renderer/hooks/useWindowControls'
import { Icon } from '@renderer/components/Icon'
import { useSettingsStore } from '@renderer/store'
import { invoke } from '@renderer/lib/ipc'
import { NAVBAR_EXPAND_THRESHOLD } from '@renderer/lib/constants'
import LogoMark from '@assets/logo-mark.svg?react'
import { PlayerDock } from './PlayerDock'
import { ClassicTitlebarCenter } from './ClassicTitlebarCenter'
import { IS_CLASSIC_UI } from '@renderer/lib/uiMode'

// 路由前进/后退按钮
function HistoryButtons() {
    const { canGoBack, canGoForward, back, forward } = useRouteNavigation()
    return (
        <div className="titlebar-history h-center">
            <button
                className={`icon-button no-draggable center${canGoBack ? '' : ' disabled'}`}
                title="后退"
                aria-label="后退"
                disabled={!canGoBack}
                onClick={back}
            >
                <Icon name="chevron-left"/>
            </button>
            <button
                className={`icon-button no-draggable center${canGoForward ? '' : ' disabled'}`}
                title="前进"
                aria-label="前进"
                disabled={!canGoForward}
                onClick={forward}
            >
                <Icon name="chevron-right"/>
            </button>
        </div>
    )
}

// 标题栏：左=折叠钮 + 品牌 + 程序名 + 路由前进后退，中=播放坞（含搜索），右=窗口控制
// macOS 左段只留前进后退（红绿灯占位靠 CSS 的 padding 让开）。
export function Titlebar() {
    const { minimize, close } = useWindowControls()
    // macOS 用原生红绿灯
    const isMac = window.env.platform === 'darwin'

    const expanded = useSettingsStore((s) => s.settings['ui.navbarExpanded'])
    const setSetting = useSettingsStore((s) => s.setSetting)

    /**
     * 展开导航栏时窗口过窄会与 App 的「窄窗自动收起」effect 打架：
     * 先请求把窗口调宽到阈值，等 resize 落地后再写设置，避免刚展开就被收回去。
     */
    const toggleNavbar = useCallback(() => {
        const next = !expanded
        if (next && window.innerWidth < NAVBAR_EXPAND_THRESHOLD) {
            const apply = () => setSetting('ui.navbarExpanded', true)
            const onResize = () => {
                window.removeEventListener('resize', onResize)
                apply()
            }
            window.addEventListener('resize', onResize)
            window.setTimeout(() => {
                window.removeEventListener('resize', onResize)
                apply()
            }, 300)
            void invoke('mainWindow:setWindowSize', { width: NAVBAR_EXPAND_THRESHOLD })
        } else {
            setSetting('ui.navbarExpanded', next)
        }
    }, [expanded, setSetting])

    return (
        <div className={'titlebar draggable h-center' + (isMac ? ' titlebar--mac' : '')}>
            <div className="titlebar-left h-center">
                {/* 折叠/展开导航栏：占住最左一格，图标与导航项图标同一条竖线 */}
                {!isMac && (
                    <button
                        type="button"
                        className="icon-button titlebar-fold no-draggable center"
                        title={expanded ? '收起导航栏' : '展开导航栏'}
                        aria-label={expanded ? '收起导航栏' : '展开导航栏'}
                        onClick={toggleNavbar}
                    >
                        <svg className="titlebar-fold-icon" viewBox="0 0 16 16" data-expanded={expanded} aria-hidden="true">
                            <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4"/>
                            <rect className="titlebar-fold-bar" x="4" y="4.75" width="4" height="6.5" rx="1" fill="currentColor"/>
                        </svg>
                    </button>
                )}
                {/* 品牌印章（悬停播放生长/摇摆）+ 程序名 */}
                {!isMac && (
                    <>
                        <LogoMark className="titlebar-brand" aria-hidden="true"/>
                        <span className="titlebar-app-name">leafy</span>
                    </>
                )}
                <HistoryButtons />
            </div>

            {/* 中央：新版 = 播放坞（播放控制 + 歌曲信息 + 搜索）；经典界面 = 旧搜索区 + 歌曲状态 */}
            {IS_CLASSIC_UI ? (
                <ClassicTitlebarCenter/>
            ) : (
                <div className="titlebar-center h-center">
                    <PlayerDock/>
                </div>
            )}

            {!isMac && (
                <div className="titlebar-right h-center">
                    <button
                        className="icon-button no-draggable center"
                        title="最小化"
                        aria-label="最小化"
                        onClick={minimize}
                    >
                        <Icon name="dash"/>
                    </button>
                    <button
                        className="icon-button icon-button--danger no-draggable center"
                        title="关闭"
                        aria-label="关闭窗口"
                        onClick={close}
                    >
                        <Icon name="x"/>
                    </button>
                </div>
            )}
        </div>
    )
}
