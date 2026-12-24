import type { RecommendSectionDef } from './recommendService'

/**
 * 推荐页骨架屏占位。
 */

const SKELETON_COUNT = { songs: 8, cards: 6, tracks: 8 } as const

export function RecommendSectionSkeleton({ kind }: { kind: RecommendSectionDef['kind'] }) {
    if (kind === 'songs') {
        return (
            <div className="recommend-song-grid recommend-skeleton-grid" role="status" aria-label="加载中">
                {Array.from({ length: SKELETON_COUNT.songs }, (_, i) => (
                    <div className="recommend-skeleton-song" key={i} aria-hidden="true">
                        <span className="recommend-skeleton recommend-skeleton-song-cover"/>
                        <span className="recommend-skeleton-song-info">
                            <span className="recommend-skeleton recommend-skeleton-line recommend-skeleton-line--title"/>
                            <span className="recommend-skeleton recommend-skeleton-line recommend-skeleton-line--sub"/>
                        </span>
                    </div>
                ))}
            </div>
        )
    }
    return (
        <div className="recommend-card-grid" role="status" aria-label="加载中">
            {Array.from({ length: SKELETON_COUNT.cards }, (_, i) => (
                <div className="recommend-skeleton-card" key={i} aria-hidden="true">
                    <span className="recommend-skeleton recommend-skeleton-card-cover"/>
                    <span className="recommend-skeleton recommend-skeleton-line recommend-skeleton-line--title"/>
                    <span className="recommend-skeleton recommend-skeleton-line recommend-skeleton-line--sub"/>
                </div>
            ))}
        </div>
    )
}

export function RecommendDetailSkeleton() {
    return (
        <div className="recommend-detail-skeleton" role="status" aria-label="加载中">
            <div className="playlist-header recommend-detail-header" aria-hidden="true">
                <span className="recommend-skeleton recommend-skeleton-detail-cover"/>
                <div className="playlist-header-right">
                    <div className="playlist-header-info">
                        <span className="recommend-skeleton recommend-skeleton-line recommend-skeleton-line--detail-title"/>
                        <span className="recommend-skeleton recommend-skeleton-line recommend-skeleton-line--meta"/>
                        <span className="recommend-skeleton recommend-skeleton-line recommend-skeleton-line--desc"/>
                        <span className="recommend-skeleton recommend-skeleton-line recommend-skeleton-line--desc recommend-skeleton-line--short"/>
                    </div>
                    <div className="playlist-header-actions">
                        <span className="recommend-skeleton recommend-skeleton-pill"/>
                    </div>
                </div>
            </div>
            <div className="recommend-skeleton-tracks" aria-hidden="true">
                {Array.from({ length: SKELETON_COUNT.tracks }, (_, i) => (
                    <div className="recommend-skeleton-track" key={i}>
                        <span className="recommend-skeleton recommend-skeleton-track-index"/>
                        <span className="recommend-skeleton recommend-skeleton-track-pic"/>
                        <span className="recommend-skeleton recommend-skeleton-track-line"/>
                        <span className="recommend-skeleton recommend-skeleton-track-line recommend-skeleton-track-line--short"/>
                    </div>
                ))}
            </div>
        </div>
    )
}
