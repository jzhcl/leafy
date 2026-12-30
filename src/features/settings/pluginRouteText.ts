/**
 * 插件路由 / 命令链的展示文案与纯函数：
 *  - 策略徽章与说明（宿主 api.js 里 command 对应的 policy）
 *  - 请求摘要、单次 attempt 的摘要/状态文案
 *  - 路由叙述（「这次请求是怎么链的」）由结构化 RouteRecord 生成，不做二次业务推断
 */

/** 契约命令的兜底中文名：链快照还没到（或链已不存在）时使用 */
const COMMAND_TITLES: Record<string, string> = {
    search: '搜索歌曲',
    searchSuggest: '搜索建议',
    hotSearch: '热门搜索',
    getSongLink: '获取播放链接',
    getSongLyric: '获取歌词',
    getSongCommentCount: '获取评论数',
    getSongComments: '获取评论',
    getSongHotComments: '获取精彩评论',
    getSongRecentHotComments: '获取近期热评',
    getSongCommentReplies: '获取评论回复',
    getRecommendDaily: '每日推荐',
    getRecommendPlaylists: '推荐歌单',
    getRecommendPlaylistDetail: '推荐歌单详情',
    getRecommendNewSongs: '新歌推荐',
    getTopLists: '排行榜',
    getTopListDetail: '榜单详情',
}

export interface RoutePolicy {
    badge: string
    desc: string
}

/** 命令的执行策略：宿主按命令分发，这里只做展示映射 */
export function policyOf(command: string): RoutePolicy {
    if (command === 'getSongLink') {
        return { badge: '选档', desc: '完整优先于试听 · 音质高者优先 · 达标即停' }
    }
    return { badge: '首成功', desc: '按顺序尝试，首个成功即采纳并停止' }
}

/** 命令显示名：优先取该身份的命令链标题，其次静态映射，最后命令 id */
export function commandTitleOf(
    command: string,
    chains: readonly leafy.Plugin.ChainInfo[],
    receiverId?: string,
): string {
    const hit = chains.find(
        (c) => c.command === command && (receiverId === undefined || c.receiverId === receiverId),
    )
    return hit?.title || COMMAND_TITLES[command] || command
}

export function pluginNameOf(installed: readonly leafy.Plugin.Info[], id: string): string {
    if (!id) return ''
    return installed.find((p) => p.id === id)?.name ?? id
}

const clip = (value: string, max = 24): string =>
    value.length > max ? `${value.slice(0, max)}…` : value

const asRecord = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null

/** HH:mm:ss（本地时区） */
export function formatRouteTime(at: number): string {
    const d = new Date(at)
    if (Number.isNaN(d.getTime())) return ''
    const p = (n: number) => String(n).padStart(2, '0')
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function formatRouteDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return '-'
    if (ms < 1000) return `${Math.round(ms)}ms`
    if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`
    return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

const QUALITY_ORDER = ['Standard', 'HQ', 'SQ', 'Hi-Res']
const qualityRank = (quality: unknown): number =>
    typeof quality === 'string' ? QUALITY_ORDER.indexOf(quality) : -1

/** 请求参数摘要 → 一句短文案（路由舞台左节点的副标题） */
export function requestBrief(record: leafy.Plugin.RouteRecord, installed: readonly leafy.Plugin.Info[]): string {
    const req = record.request
    if (!req) return ''
    const parts: string[] = []

    const song = asRecord(req.song)
    if (song) {
        const label = [song.name, song.singer]
            .filter((v): v is string => typeof v === 'string' && v.length > 0)
            .join(' · ')
        if (label) parts.push(clip(label, 28))
        else if (typeof song.pluginSongId === 'string') parts.push(clip(song.pluginSongId, 22))
    }
    const playlist = asRecord(req.playlist)
    if (playlist && typeof playlist.name === 'string' && playlist.name) parts.push(clip(playlist.name, 24))
    const topList = asRecord(req.topList)
    if (topList && typeof topList.name === 'string' && topList.name) parts.push(clip(topList.name, 24))
    if (typeof req.keyword === 'string' && req.keyword) parts.push(`“${clip(req.keyword, 18)}”`)
    if (typeof req.quality === 'string' && req.quality) parts.push(`音质 ${req.quality}`)
    if (typeof req.commentId === 'string' && req.commentId) parts.push(`评论 ${clip(req.commentId, 14)}`)
    if (typeof req.scope === 'string' && req.scope !== 'all') parts.push(`仅 ${pluginNameOf(installed, req.scope)}`)
    if (typeof req.page === 'number' && req.page > 1) parts.push(`第 ${req.page} 页`)
    return parts.slice(0, 3).join(' · ')
}

/** 单条成功 attempt 的 resultSummary → 短语（各命令的摘要由宿主命令自己给，这里只管展示） */
export function summaryText(command: string, summary: unknown): string {
    if (summary === undefined || summary === null) return ''
    const rec = asRecord(summary)
    if (command === 'search' && rec && typeof rec.count === 'number') {
        const count = rec.count
        const total = typeof rec.total === 'number' ? rec.total : null
        return total !== null && total !== count ? `结果 ${count} 条（共 ${total} 条）` : `结果 ${count} 条`
    }
    if (command === 'getSongLink' && rec) {
        const quality = typeof rec.quality === 'string' ? rec.quality : ''
        const mode = rec.isTrial === true ? '试听' : '完整'
        return quality ? `${mode} ${quality}` : mode
    }
    try {
        const text = JSON.stringify(summary)
        if (!text) return ''
        return clip(text, 80)
    } catch {
        return ''
    }
}

/** attempt 的第二行：错误信息 > 跳过/未轮到原因 > 结果摘要 */
export function attemptSecondaryText(
    command: string,
    attempt: leafy.Plugin.RouteAttemptRecord,
): string {
    if (attempt.error) {
        const code = attempt.error.code ? `${attempt.error.code} · ` : ''
        return `${code}${attempt.error.message}`
    }
    if (attempt.detail) return attempt.detail
    if (attempt.status === 'success') return summaryText(command, attempt.resultSummary)
    return ''
}

export function attemptStatusText(
    attempt: leafy.Plugin.RouteAttemptRecord,
    picked: boolean,
): string {
    switch (attempt.status) {
        case 'success':
            return picked ? '已采纳' : '成功'
        case 'failure':
            return attempt.error?.code ? `失败 · ${attempt.error.code}` : '失败'
        case 'error':
            return attempt.error?.code ? `调用错误 · ${attempt.error.code}` : '调用错误'
        case 'skipped':
            return '跳过'
        case 'not-attempted':
            return '未轮到'
    }
}

// ---------------------------------------------------------------- 路由叙述

export type StoryTone = 'muted' | 'info' | 'success' | 'danger' | 'warning'

export interface StoryLine {
    tone: StoryTone
    text: string
}

export interface RouteChainStory {
    receiverId: string
    receiverName: string
    success: boolean
    durationMs: number
    lines: StoryLine[]
}

export interface RouteStory {
    intro: string
    chains: RouteChainStory[]
}

const roleOf = (kind: 'provider' | 'target'): string => (kind === 'provider' ? '增强' : '自身')

/**
 * 由记录里每一条 attempt 的终态生成叙述。
 * 用词只依赖 RouteRecord 中已有的字段（状态/错误/耗时/摘要/请求参数），不重新执行任何决策。
 */
export function buildRouteStory(
    record: leafy.Plugin.RouteRecord,
    installed: readonly leafy.Plugin.Info[],
    chains: readonly leafy.Plugin.ChainInfo[],
): RouteStory {
    const firstReceiver = record.receiverId ?? record.chains[0]?.receiverId ?? ''
    const title = commandTitleOf(record.command, chains, firstReceiver || undefined)
    const brief = requestBrief(record, installed)
    const requestedQuality = typeof record.request?.quality === 'string' ? record.request.quality : ''

    let intro: string
    if (record.chains.length === 0) {
        intro = `请求「${title}」${brief ? `（${brief}）` : ''}未进入执行链：${record.error ?? '没有可用插件'}。`
    } else if (record.aggregate) {
        intro = `聚合请求「${title}」${brief ? `（${brief}）` : ''}：对 ${record.chains.length} 个可服务身份各跑一条链。`
    } else {
        intro = `请求了 ${pluginNameOf(installed, firstReceiver)} 的「${title}」${brief ? `（${brief}）` : ''}。`
    }

    const chainStories: RouteChainStory[] = record.chains.map((chain) => {
        const lines: StoryLine[] = []
        chain.attempts.forEach((attempt, index) => {
            const who = `${pluginNameOf(installed, attempt.pluginId)}（${roleOf(attempt.kind)}）`
            const base = `第 ${index + 1} 位 ${who}`

            if (attempt.status === 'skipped') {
                lines.push({
                    tone: 'muted',
                    text: `${base}：跳过${attempt.detail ? `（${attempt.detail}）` : ''}`,
                })
                return
            }
            if (attempt.status === 'not-attempted') {
                lines.push({
                    tone: 'muted',
                    text: `${base}：未轮到${attempt.detail ? `（${attempt.detail}）` : ''}`,
                })
                return
            }
            if (attempt.status === 'failure' || attempt.status === 'error') {
                const code = attempt.error?.code ? ` ${attempt.error.code}` : ''
                const message = attempt.error?.message ? `「${attempt.error.message}」` : ''
                const label = attempt.status === 'failure' ? '失败' : '调用错误'
                lines.push({
                    tone: 'danger',
                    text: `${base}：${label}${code}${message}，继续下一位`,
                })
                return
            }

            const picked = chain.picked === index
            if (record.command === 'getSongLink') {
                const summary = asRecord(attempt.resultSummary)
                const isTrial = summary?.isTrial === true
                const quality = typeof summary?.quality === 'string' ? summary.quality : ''
                const qText = `${isTrial ? '试听' : '完整'}${quality ? ` ${quality}` : ''}`
                if (picked) {
                    const asked = requestedQuality
                    const meets = !isTrial && asked !== '' && qualityRank(quality) >= qualityRank(asked)
                    if (isTrial) {
                        lines.push({ tone: 'success', text: `${base}：返回${qText}，无更优完整链接，采纳` })
                    } else if (meets || asked === '') {
                        lines.push({ tone: 'success', text: `${base}：返回${qText}，达标，采纳并停止` })
                    } else {
                        lines.push({
                            tone: 'success',
                            text: `${base}：返回${qText}（低于请求音质 ${asked}），作为最优可用链接采纳`,
                        })
                    }
                } else if (isTrial) {
                    lines.push({ tone: 'info', text: `${base}：返回${qText}，不达标，保留待比` })
                } else {
                    lines.push({ tone: 'info', text: `${base}：返回${qText}，保留待比` })
                }
                return
            }

            const said = summaryText(record.command, attempt.resultSummary)
            if (picked) {
                lines.push({
                    tone: 'success',
                    text: `${base}：${said ? `${said}，` : ''}采纳并停止`,
                })
            } else {
                lines.push({
                    tone: 'info',
                    text: `${base}：${said ? `${said}，` : ''}返回成功，未采纳`,
                })
            }
        })

        if (chain.picked === null) {
            lines.push({
                tone: 'danger',
                text: chain.error?.message
                    ? `这一身份没有可用结果：${chain.error.message}`
                    : '这一身份没有可用结果。',
            })
        }

        return {
            receiverId: chain.receiverId,
            receiverName: pluginNameOf(installed, chain.receiverId),
            success: chain.success,
            durationMs: chain.durationMs,
            lines,
        }
    })

    return { intro, chains: chainStories }
}

/** 路由详情底部的一句话结论 */
export function routeHeadline(
    record: leafy.Plugin.RouteRecord,
    installed: readonly leafy.Plugin.Info[],
): string {
    if (record.chains.length === 0) {
        return record.error ? `请求失败：${record.error}` : '没有执行链'
    }
    if (record.aggregate) {
        const ok = record.chains.filter((c) => c.success).length
        const failed = record.chains.length - ok
        return failed === 0
            ? `聚合路由：${ok} 个身份全部成功`
            : `聚合路由：${ok} 个身份成功，${failed} 个失败`
    }
    const chain = record.chains[0]
    if (chain.success && chain.picked !== null) {
        const attempt = chain.attempts[chain.picked]
        if (!attempt) return '已得到可用结果'
        return `第 ${chain.picked + 1} 位 ${pluginNameOf(installed, attempt.pluginId)}（${roleOf(attempt.kind)}）被采纳`
    }
    return '没有可用结果'
}

/** 路由红绿灯：绿=成功，黄=部分成功 / 过程中有报错或超时，红=失败（含未进入任何执行链） */
export type RouteLight = 'ok' | 'warn' | 'bad'

export function routeLight(record: leafy.Plugin.RouteRecord): RouteLight {
    const chains = record.chains
    if (chains.length === 0) return 'bad'
    const ok = chains.filter((c) => c.success).length
    if (ok === 0) return 'bad'
    if (ok < chains.length) return 'warn'
    const hadIssue = chains.some((c) =>
        c.attempts.some((a) => a.status === 'failure' || a.status === 'error'),
    )
    return hadIssue ? 'warn' : 'ok'
}

/** 红绿灯的可读文案（tooltip / aria-label） */
export function routeLightText(record: leafy.Plugin.RouteRecord): string {
    const light = routeLight(record)
    if (light === 'ok') return '成功'
    if (light === 'bad') return record.error ? `失败：${record.error}` : '失败'
    const ok = record.chains.filter((c) => c.success).length
    if (record.chains.length > 1 && ok < record.chains.length) {
        return `部分成功（${ok}/${record.chains.length}）`
    }
    return '成功，但过程中有报错或超时'
}

/** 路由列表的请求对象：指名命令显示目标插件；聚合显示聚合了多少个插件 */
export function routeTargetText(
    record: leafy.Plugin.RouteRecord,
    installed: readonly leafy.Plugin.Info[],
): string {
    if (record.aggregate) {
        if (record.chains.length > 0) return `聚合 ${record.chains.length} 个插件`
        const scope = typeof record.request?.scope === 'string' ? record.request.scope : ''
        return scope && scope !== 'all' ? `聚合 · 仅 ${pluginNameOf(installed, scope)}` : '聚合'
    }
    const id = record.receiverId ?? record.chains[0]?.receiverId ?? ''
    return id ? pluginNameOf(installed, id) : '未知插件'
}
