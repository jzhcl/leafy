import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Icon } from '@renderer/components/Icon'
import { Cover } from '@renderer/components/ui/Cover'
import { useNavigateTo } from '@renderer/hooks/useNavigateTo'
import { useRouteNavigation } from '@renderer/hooks/useRouteNavigation'
import { player } from '@renderer/features/player/player'
import { fetchTopListDetail, peekTopListDetail } from './recommendService'
import { getRememberedTopListSummary } from './recommendNavigation'
import { RecommendTrackList } from './RecommendTrackList'
import { RecommendDetailSkeleton } from './RecommendSkeleton'

/**
 * 榜单详情子页（路由 /recommend/toplist/:pluginId/:topListId）。
 *
 * 摘要来自推荐页点击时记住的 TopListSummary（含 meta / group / updateFrequency）原样回传；
 * 与歌单详情同构：封面 + 榜名 + 元信息 + 播放全部 + 完整曲目列表。
 */
export function RecommendTopListPage() {
    const params = useParams()
    const pluginId = params.pluginId ?? ''
    const topListId = params.topListId ?? ''
    const navigateTo = useNavigateTo()
    const { canGoBack, back } = useRouteNavigation()

    const summary = useMemo<leafy.Plugin.TopListSummary>(() => {
        const remembered = getRememberedTopListSummary(pluginId, topListId)
        return remembered ?? { pluginTopListId: topListId, name: '' }
    }, [pluginId, topListId])

    const [detail, setDetail] = useState<leafy.Plugin.TopListDetail | null>(() => {
        const cached = peekTopListDetail(pluginId, summary)
        return cached?.success && cached.value ? cached.value : null
    })
    const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(() => {
        const cached = peekTopListDetail(pluginId, summary)
        return cached?.success && cached.value ? 'ready' : 'loading'
    })
    const [error, setError] = useState('')
    const seqRef = useRef(0)

    const load = useCallback(async () => {
        const seq = ++seqRef.current
        setError('')
        if (!pluginId || !topListId) {
            setDetail(null)
            setError('缺少榜单信息')
            setPhase('error')
            return
        }
        const cached = peekTopListDetail(pluginId, summary)
        if (cached?.success && cached.value) {
            setDetail(cached.value)
            setPhase('ready')
            return
        }
        setPhase('loading')
        const res = await fetchTopListDetail(pluginId, summary)
        if (seq !== seqRef.current) return
        if (res.success && res.value) {
            setDetail(res.value)
            setPhase('ready')
        } else {
            setDetail(null)
            setError(res.error ?? '获取榜单详情失败')
            setPhase('error')
        }
    }, [pluginId, topListId, summary])

    useEffect(() => {
        void load()
        return () => {
            seqRef.current++
        }
    }, [load])

    const goBack = () => {
        if (canGoBack) back()
        else navigateTo('/recommend')
    }

    const playAll = () => {
        const songs = detail?.songs
        if (!songs || songs.length === 0) return
        player.setQueue([...songs])
        void player.play()
    }

    const metaItems = detail
        ? [
            detail.updateFrequency ? (
                <span className="playlist-meta-item" key="freq">
                    <Icon name="clock" size={14}/>
                    <span>{detail.updateFrequency}</span>
                </span>
            ) : null,
            detail.trackCount && detail.trackCount > 0 ? (
                <span className="playlist-meta-item" key="count">
                    <Icon name="music-note-list" size={14}/>
                    <span>{detail.trackCount} 首</span>
                </span>
            ) : null,
        ].filter(Boolean)
        : []

    return (
        <div className="content-page recommend-detail-page">
            <div className="recommend-detail-top">
                <button type="button" className="recommend-back-btn" title="返回推荐" onClick={goBack}>
                    <Icon name="chevron-left" size={16}/>
                    <span>返回推荐</span>
                </button>
            </div>

            {phase === 'loading' ? (
                <RecommendDetailSkeleton/>
            ) : phase === 'error' || !detail ? (
                <div className="recommend-detail-state center">
                    <span>{error || '获取榜单详情失败'}</span>
                    <button type="button" className="content-retry" onClick={() => void load()}>
                        重试
                    </button>
                </div>
            ) : (
                <>
                    <div className="playlist-header recommend-detail-header">
                        <div className="playlist-cover">
                            <Cover pic={detail.pic} className="playlist-cover-img" placeholder="skeleton"/>
                        </div>
                        <div className="playlist-header-right">
                            <div className="playlist-header-info">
                                <h1 className="content-title ellipsis recommend-detail-title" title={detail.name}>
                                    {detail.name}
                                </h1>
                                {metaItems.length > 0 && (
                                    <div className="playlist-meta recommend-detail-meta">{metaItems}</div>
                                )}
                                {detail.group ? (
                                    <div className="recommend-tags">
                                        <span className="recommend-tag">{detail.group}</span>
                                    </div>
                                ) : null}
                                {detail.description && (
                                    <p className="playlist-desc recommend-detail-desc">{detail.description}</p>
                                )}
                            </div>
                            <div className="playlist-header-actions">
                                <button
                                    type="button"
                                    className="content-play-btn"
                                    title="播放全部"
                                    disabled={detail.songs.length === 0}
                                    onClick={playAll}
                                >
                                    <Icon name="play" size={16}/>
                                    <span>播放全部</span>
                                </button>
                            </div>
                        </div>
                    </div>
                    <RecommendTrackList
                        pluginId={pluginId}
                        songs={detail.songs}
                        resetKey={`recommend-toplist:${pluginId}:${detail.pluginTopListId}`}
                    />
                </>
            )}
        </div>
    )
}
