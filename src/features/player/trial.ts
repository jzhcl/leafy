/**
 * 试听窗口（原曲时间轴）相关
 */

/** 窗口换算成秒（与播放器时间读数同单位） */
export function trialRangeSec(trial: TrialWindow): { start: number; end: number } {
    return { start: trial.startMs / 1000, end: trial.endMs / 1000 }
}

/** 把原曲时间（秒）夹进试听窗口；非试听原样返回 */
export function clampToTrial(sec: number, trial: TrialWindow | null): number {
    if (!trial) return sec
    const { start, end } = trialRangeSec(trial)
    return Math.min(end, Math.max(start, sec))
}
