import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { isOk } from '@shared/result'
import { generateId } from '@shared/utils'
import { Icon } from '@renderer/components/Icon'
import { Cover } from '@renderer/components/ui/Cover'
import { useNavigateTo } from '@renderer/hooks/useNavigateTo'
import { useRouteNavigation } from '@renderer/hooks/useRouteNavigation'
import { useSettingsStore } from '@renderer/store'
import { message } from '@renderer/lib/message'
import { player } from '@renderer/features/player/player'
import { ensureSong } from '@renderer/features/song/songIngest'
import { createPlaylist, addSongsToPlaylist } from '@renderer/features/playlist/playlistService'
import { fetchRecommendPlaylistDetail, peekRecommendPlaylistDetail } from './recommendService'
import { getRememberedPlaylistSummary } from './recommendNavigation'
import { RecommendTrackList } from './RecommendTrackList'
import { RecommendDetailSkeleton } from './RecommendSkeleton'
import { stripRecommendExtras } from './RecommendSongMenu'
import { formatCount } from './recommendFormat'

/**
 * 推荐歌单详情子页（路由 /recommend/playlist/:pluginId/:playlistId）。
 *
 * 入参摘要来自推荐页点击时记住的 RecommendPlaylistSummary（含 meta）原样回传给
 * getRecommendPlaylistDetail；直接深链进入缓存缺失时用最小摘要兜底。
 */
export function RecommendPlaylistPage() {
    const params = useParams()
    const pluginId = params.pluginId ?? ''
    const playlistId = params.playlistId ?? ''
    const navigateTo = useNavigateTo()
    const { canGoBack, back } = useRouteNavigation()

    const summary = useMemo<leafy.Plugin.RecommendPlaylistSummary>(() => {
        const remembered = getRememberedPlaylistSummary(pluginId, playlistId)
        return remembered ?? { pluginPlaylistId: playlistId, name: '' }
    }, [pluginId, playlistId])

    const [detail, setDetail] = useState<leafy.Plugin.RecommendPlaylistDetail | null>(() => {
        const cached = peekRecommendPlaylistDetail(pluginId, summary)
        return cached?.success && cached.value ? cached.value : null
    })
    const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(() => {
        const cached = peekRecommendPlaylistDetail(pluginId, summary)
        return cached?.success && cached.value ? 'ready' : 'loading'
    })
    const [error, setError] = useState('')
    const [importing, setImporting] = useState(false)
    const seqRef = useRef(0)

    const load = useCallback(async () => {
        const seq = ++seqRef.current
        setError('')
        if (!pluginId || !playlistId) {
            setDetail(null)
            setError('缺少歌单信息')
            setPhase('error')
            return
        }
        const cached = peekRecommendPlaylistDetail(pluginId, summary)
        if (cached?.success && cached.value) {
            setDetail(cached.value)
            setPhase('ready')
            return
        }
        setPhase('loading')
        const res = await fetchRecommendPlaylistDetail(pluginId, summary)
        if (seq !== seqRef.current) return
        if (res.success && res.value) {
            setDetail(res.value)
            setPhase('ready')
        } else {
            setDetail(null)
            setError(res.error ?? '获取歌单详情失败')
            setPhase('error')
        }
    }, [pluginId, playlistId, summary])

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

    const importPlaylist = async () => {
        if (!detail || importing) return
        setImporting(true)
        try {
            const newId = generateId('playlist')
            const created = await createPlaylist({
                id: newId,
                pluginId,
                pluginPlaylistId: detail.pluginPlaylistId,
                name: detail.name || '推荐歌单',
                ...(detail.description ? { description: detail.description } : {}),
                ...(detail.pic ? { pic: detail.pic } : {}),
            })
            if (!isOk(created)) {
                message.error(`创建歌单失败：${created.error}`)
                return
            }
            const order = useSettingsStore.getState().settings['playlist.order']
            useSettingsStore.getState().setSetting('playlist.order', [...order, newId])

            const songIds: string[] = []
            let failed = 0
            for (const song of detail.songs) {
                const r = await ensureSong(stripRecommendExtras(song))
                if (isOk(r)) songIds.push(r.value.id)
                else failed++
            }
            if (songIds.length > 0) {
                const added = await addSongsToPlaylist(newId, songIds)
                if (!isOk(added)) {
                    message.error(`导入歌曲失败：${added.error}`)
                    return
                }
            }
            if (failed > 0) message.warn(`已导入 ${songIds.length} 首，${failed} 首失败`)
            else message.success(`已导入 ${songIds.length} 首到歌单「${detail.name}」`)
        } finally {
            setImporting(false)
        }
    }

    const metaItems = detail
        ? [
            detail.creator ? <span className="playlist-meta-item" key="creator">
                {detail.creatorAvatar ? (
                    <Cover pic={detail.creatorAvatar} className="recommend-creator-avatar" placeholder="skeleton"/>
                ) : (
                    <Icon name="music-note" size={14}/>
                )}
                <span>{detail.creator}</span>
            </span> : null,
            detail.trackCount && detail.trackCount > 0 ? (
                <span className="playlist-meta-item" key="count">
                    <Icon name="music-note-list" size={14}/>
                    <span>{detail.trackCount} 首</span>
                </span>
            ) : null,
            detail.playCount && detail.playCount > 0 ? (
                <span className="playlist-meta-item" key="play">
                    <Icon name="play" size={14}/>
                    <span>{formatCount(detail.playCount)} 播放</span>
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
                    <span>{error || '获取歌单详情失败'}</span>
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
                                {detail.tags && detail.tags.length > 0 && (
                                    <div className="recommend-tags">
                                        {detail.tags.map((tag) => (
                                            <span className="recommend-tag" key={tag}>{tag}</span>
                                        ))}
                                    </div>
                                )}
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
                                <button
                                    type="button"
                                    className="content-add-btn"
                                    title="导入到我的歌单"
                                    disabled={importing || detail.songs.length === 0}
                                    onClick={() => void importPlaylist()}
                                >
                                    <Icon name="download" size={16}/>
                                    <span>{importing ? '导入中…' : '导入到我的歌单'}</span>
                                </button>
                            </div>
                        </div>
                    </div>
                    <RecommendTrackList
                        pluginId={pluginId}
                        songs={detail.songs}
                        resetKey={`recommend-playlist:${pluginId}:${detail.pluginPlaylistId}`}
                    />
                </>
            )}
        </div>
    )
}
