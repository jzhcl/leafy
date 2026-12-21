/**
 * 试听窗口（原曲时间轴，毫秒）。
 * 无窗口 = 非试听；`startMs = 0` 是「从原曲开头开始试听」的自然特例（无偏移）。
 */
interface TrialWindow {
    startMs: number
    endMs: number
}
