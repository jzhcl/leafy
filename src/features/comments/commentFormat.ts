import { formatDate } from '@shared/format'

/** 一天的毫秒数（用于自然日差值；DST 日 23/25h 会由四舍五入吃掉） */
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 评论入口徽标文案（图标右上角的数字）：
 *  - < 999：具体数字（含 0）
 *  - 999 ~ 9999：`999+`
 *  - 1w ~ 9.9w：`1w+`
 *  - ≥ 10w：`10w+`
 * 非法值返回空串（不显示徽标）。
 */
export function formatCommentBadge(count: number): string {
    if (!Number.isFinite(count) || count < 0) return ''
    if (count < 999) return String(Math.round(count))
    if (count < 10_000) return '999+'
    if (count < 100_000) return '1w+'
    return '10w+'
}

/** 本地自然日 0 点的时间戳 */
function startOfLocalDay(ms: number): number {
    const d = new Date(ms)
    d.setHours(0, 0, 0, 0)
    return d.getTime()
}

/**
 * 评论时间文案（按本地自然日比较）：
 *  - 今天（含时钟偏差导致的未来时间）：`HH:mm`，如 12:09
 *  - 昨天：`昨天HH:mm`，如 昨天09:35
 *  - 2~7 天前：`n天前`，如 2天前
 *  - 更早：今年 `MM-DD`（如 12-17）；跨年 `YYYY-MM-DD`（如 2025-12-31）
 * `now` 可注入用于测试；非法时间返回空串。
 */
export function formatCommentTime(ms: number, now: number = Date.now()): string {
    if (!Number.isFinite(ms) || ms <= 0) return ''
    const diffDays = Math.round((startOfLocalDay(now) - startOfLocalDay(ms)) / DAY_MS)
    if (diffDays <= 0) return formatDate(ms, 'HH:mm')
    if (diffDays === 1) return `昨天${formatDate(ms, 'HH:mm')}`
    if (diffDays <= 7) return `${diffDays}天前`
    if (new Date(ms).getFullYear() === new Date(now).getFullYear()) return formatDate(ms, 'MM-DD')
    return formatDate(ms, 'YYYY-MM-DD')
}
