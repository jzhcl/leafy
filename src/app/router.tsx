import { lazy } from 'react'
import { createHashRouter, Navigate } from 'react-router-dom'
import { App } from './App'
import { Settings } from '@renderer/features/settings/Settings'
import { SearchPage } from '@renderer/features/search/SearchPage'
import { LikedPage } from '@renderer/features/liked/LikedPage'
import { PlaylistPage } from '@renderer/features/playlist/PlaylistPage'
import { LocalDownloadPage } from '@renderer/features/local/LocalDownloadPage'
import { RecentPage } from '@renderer/features/recent/RecentPage'
import { RecommendPage } from '@renderer/features/recommend/RecommendPage'
import { RecommendPlaylistPage } from '@renderer/features/recommend/RecommendPlaylistPage'
import { RecommendTopListPage } from '@renderer/features/recommend/RecommendTopListPage'

// 设置子页按需懒加载
const GeneralSetting = lazy(() => import('@renderer/features/settings/GeneralSetting').then((m) => ({ default: m.GeneralSetting })))
const AppearanceSetting = lazy(() => import('@renderer/features/settings/AppearanceSetting').then((m) => ({ default: m.AppearanceSetting })))
const DesktopLyricSetting = lazy(() => import('@renderer/features/settings/DesktopLyricSetting').then((m) => ({ default: m.DesktopLyricSetting })))
const LocalDownloadSetting = lazy(() => import('@renderer/features/settings/LocalDownloadSetting').then((m) => ({ default: m.LocalDownloadSetting })))
const HotkeySetting = lazy(() => import('@renderer/features/settings/HotkeySetting').then((m) => ({ default: m.HotkeySetting })))
const PluginSetting = lazy(() => import('@renderer/features/settings/PluginSetting').then((m) => ({ default: m.PluginSetting })))
const PluginDetail = lazy(() => import('@renderer/features/settings/PluginDetail').then((m) => ({ default: m.PluginDetail })))
const AboutSetting = lazy(() => import('@renderer/features/settings/AboutSetting').then((m) => ({ default: m.AboutSetting })))

// 路由表
export const router = createHashRouter([
    {
        path: '/',
        element: <App />,
        children: [
            { index: true, element: <Navigate to="/recommend" replace /> },
            { path: 'recommend', element: <RecommendPage /> },
            { path: 'recommend/playlist/:pluginId/:playlistId', element: <RecommendPlaylistPage /> },
            { path: 'recommend/toplist/:pluginId/:topListId', element: <RecommendTopListPage /> },
            { path: 'recent', element: <RecentPage /> },
            { path: 'liked', element: <LikedPage /> },
            { path: 'local-download', element: <LocalDownloadPage /> },
            { path: 'playlist/:id', element: <PlaylistPage /> },
            { path: 'search', element: <SearchPage /> },
            {
                path: 'settings',
                element: <Settings />,
                children: [
                    { index: true, element: <Navigate to="/settings/general" replace /> },
                    { path: 'general', element: <GeneralSetting /> },
                    { path: 'appearance', element: <AppearanceSetting /> },
                    { path: 'desktopLyric', element: <DesktopLyricSetting /> },
                    { path: 'local-download', element: <LocalDownloadSetting /> },
                    { path: 'hotkey', element: <HotkeySetting /> },
                    { path: 'plugin', element: <PluginSetting /> },
                    { path: 'plugin/:id', element: <PluginDetail /> },
                    { path: 'about', element: <AboutSetting /> },
                ],
            },
        ],
    },
])
