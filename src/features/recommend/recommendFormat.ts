/** 播放量等大数字 → 展示用短文案（1.2万 / 3.4亿）；非法或 <=0 返回空串 */
export function formatCount(value?: number): string {
    if (value === undefined || !Number.isFinite(value) || value <= 0) return ''
    if (value >= 100_000_000) return `${(value / 100_000_000).toFixed(1).replace(/\.0$/, '')}亿`
    if (value >= 10_000) return `${(value / 10_000).toFixed(1).replace(/\.0$/, '')}万`
    return String(Math.round(value))
}
