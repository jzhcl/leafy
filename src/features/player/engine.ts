import { toPlayableUrl } from '@renderer/lib/utils'
import { motionEnabled } from '@renderer/lib/motion'
import { clampToTrial, trialRangeSec } from './trial'


/**
 * 音频引擎：包一个 `<audio>` 元素，对外只出状态迁移与事件回调，零业务依赖。
 *
 * 三条不变量：
 *  - 状态只能经 `transition()` 改，保证 store 写入与 `PLAY.STATE` 同步
 *  - 装载走代际（`beginLoad` / `commitLoad` / `abortLoad`），过期的异步取链回来一律丢弃
 *  - 失败只上报一次（`failureReported`），避免同一个故障弹两条消息
 *
 * 试听窗口（`LoadedSource.trial`）：
 *  - 对外（store / 宿主 / UI / 歌词）的时间一律是原曲坐标；`<audio>` 内部是片段坐标，
 *    换算只发生在本文件：`songTime = startMs/1000 + clipTime`（`startMs = 0` 时无偏移）。
 *  - 片段比窗口长时，播到窗口尾按「自然播完」处理（暂停并上报 `onEnded`）；
 *    片段比窗口短时，`ended` 事件走同一个出口 —— 试听就是一首歌，没有额外语义。
 */

/** 对外状态沿用既有四态 */
type EngineState = PlayState

/** 用户暂停的淡出时长（ms） */
const FADE_OUT_MS = 300
/** 暂停后恢复的淡入时长（ms）；比淡出短，起播要跟手。新曲起播不加淡入 */
const FADE_IN_MS = 80
/** rAF 定时器兜底的宽限（ms）：窗口隐藏时 rAF 会停摆，靠 setTimeout 保证斜坡收尾 */
const FADE_TIMEOUT_SLACK_MS = 50

/** 已装载的那条源 */
interface LoadedSource {
    /** `${songId}:${quality}` —— 认得出「装的是哪首歌的哪一档」 */
    key: string
    quality: Quality
    url: string
    /** 试听窗口（原曲时间轴，毫秒）；完整链接省略 */
    trial?: TrialWindow
    /** 原曲时长（秒）；试听时 duration 用它，而不是片段自身的 duration */
    fullDuration?: number
}

/** 引擎 → 宿主 的回调 */
interface EngineSink {
    /** 一次 store 原子写入（对应原来散落的 `usePlayerStore.setState`） */
    patch(p: {
        state?: EngineState
        currentTime?: number
        duration?: number
        currentPlaybackQuality?: Quality | null
        /** 当前装载源的试听窗口；null = 非试听 */
        currentTrial?: TrialWindow | null
    }): void
    /** 跨窗 / 托盘用的 `PLAY.STATE` */
    emitPlayState(state: EngineState): void
    /** `PLAY.PROGRESS` */
    emitProgress(time: number): void
    /** 起播成功（`audio.play()` 已 resolve）→ 宿主发 `SONG_STARTED` */
    onStarted(): void
    /** 自然播完 */
    onEnded(): void
    /** `<audio>` 的 error 事件：引擎已置 stopped 并 emit PLAY.STATE；宿主负责剔除缓存 + 发 `PLAYER.ERROR` */
    onMediaError(error: MediaError | null): void
    /** `audio.play()` 被拒：引擎已置 stopped；宿主负责发 `PLAYER.ERROR` */
    onPlayRejected(error: unknown): void
}

let sink: EngineSink | null = null
let audio: HTMLAudioElement | null = null

// ---- 引擎内部状态 ----
let state: EngineState = 'stopped'
let loaded: LoadedSource | null = null
/** 用户指定的起播位置（原曲坐标，秒）：流未加载时落在这里，src 就绪后兑现一次；已加载时恒为 null。 */
let pendingSeek: number | null = null
/** 代际：每次「作废 / 开始装载」+1；异步取链回来时代际不符 → 整条丢弃，绝不回写 */
let generation = 0
/**
 * 本代际的失败是否已经上报过。
 *
 * 一次装载失败会同时走到两条路：`<audio>` 的 `error` 事件（带真正的 `MediaError`）和
 * `play()` 的 reject（`NotSupportedError`，DOMException 的 code 是 9）。
 * 两条都上报就是同一件事弹两条消息，且后一条的文案是毫无意义的「媒体错误（code 9）」。
 * 谁先到谁上报，另一个只管收状态。
 */
let failureReported = false
/** 试听窗口尾是否已收尾上报过（`timeupdate` 与 `ended` 两条路径共用，避免重复切歌） */
let trialEndReported = false

// ---- 宿主推进来的配置 ----
let volume = 1
let rate = 1
/** 淡入/淡出系数（0..1）；元素实际音量 = volume * fadeFactor */
let fadeFactor = 1
/** 音量斜坡的 rAF / 兜底定时器、代际与完成回调 */
let fadeRaf: number | null = null
let fadeTimer: number | null = null
let fadeToken = 0
let fadeResolve: ((completed: boolean) => void) | null = null
/** 淡出进行中（状态尚未落到 paused）：togglePlay 据此把下一次点击识别为「撤销暂停」 */
let fadingOut = false

/** 把「用户音量 × 淡出系数」写到元素；音量条 / 设置同步走这里，斜坡不会被打断 */
function applyVolume(): void {
    if (audio) audio.volume = Math.min(1, Math.max(0, volume * fadeFactor))
}

/** 取消进行中的斜坡并复位满增益；装载 / 跳转 / 停止等瞬时路径必须先调它 */
export function cancelFade(): void {
    fadeToken++
    if (fadeRaf !== null) {
        cancelAnimationFrame(fadeRaf)
        fadeRaf = null
    }
    if (fadeTimer !== null) {
        window.clearTimeout(fadeTimer)
        fadeTimer = null
    }
    const resolve = fadeResolve
    fadeResolve = null
    resolve?.(false)
    fadingOut = false
    fadeFactor = 1
    applyVolume()
}

/** 淡出是否正在进行（尚未真正 pause） */
export function isFadingOut(): boolean {
    return fadingOut
}

/**
 * 余弦斜坡（两端导数为 0）；被取消时 resolve false。
 * 正常由 rAF 逐帧驱动；窗口隐藏 / 最小化时 rAF 会停摆，另挂一条 setTimeout 在
 * `durationMs + 宽限` 后强制收尾，保证「全局快捷键 / 托盘暂停」也能真正落到 audio.pause()。
 */
function rampVolume(from: number, to: number, durationMs: number): Promise<boolean> {
    if (durationMs <= 0 || from === to) return Promise.resolve(true)
    const token = ++fadeToken
    const startedAt = performance.now()
    return new Promise<boolean>((resolve) => {
        fadeResolve = resolve
        const finish = (completed: boolean, force = false) => {
            if (token !== fadeToken) return resolve(false)
            if (fadeRaf !== null) {
                cancelAnimationFrame(fadeRaf)
                fadeRaf = null
            }
            if (fadeTimer !== null) {
                window.clearTimeout(fadeTimer)
                fadeTimer = null
            }
            fadeResolve = null
            if (force) {
                fadeFactor = to
                applyVolume()
            }
            resolve(completed)
        }
        const step = (now: number) => {
            if (token !== fadeToken) return resolve(false)
            const t = Math.min(1, (now - startedAt) / durationMs)
            fadeFactor = from + (to - from) * (0.5 - 0.5 * Math.cos(Math.PI * t))
            applyVolume()
            if (t < 1) {
                fadeRaf = requestAnimationFrame(step)
                return
            }
            finish(true)
        }
        fadeRaf = requestAnimationFrame(step)
        fadeTimer = window.setTimeout(() => finish(true, true), durationMs + FADE_TIMEOUT_SLACK_MS)
    })
}

function requireSink(): EngineSink {
    if (!sink) throw new Error('引擎未接线：宿主必须先调用 initEngine(sink)')
    return sink
}

/** 接线。宿主（`player.ts`）在模块加载时调用一次。 */
export function initEngine(s: EngineSink): void {
    sink = s
}

/** 推音量 / 倍速（只给的部分才覆盖）。元素已建则同步，未建则留到创建时应用。 */
export function configureAudio(next: { volume?: number; rate?: number }): void {
    if (next.volume !== undefined) volume = next.volume
    if (next.rate !== undefined) rate = next.rate
    if (audio) {
        applyVolume()
        audio.playbackRate = rate
    }
}

export function getState(): EngineState {
    return state
}

/** 是否已装载了「当前歌曲」的流 */
export function isLoaded(): boolean {
    return loaded !== null
}

/**
 * 当前播放位置（原曲坐标，秒）。流未加载时返回 null
 */
export function position(): number | null {
    return loaded && audio ? toSongTime(audio.currentTime) : null
}

/** 片段坐标（秒）→ 原曲坐标（秒） */
function toSongTime(clipSec: number): number {
    return loaded?.trial ? loaded.trial.startMs / 1000 + clipSec : clipSec
}

/** 状态迁移。`extra` 用于「一次写入多个字段」的收尾（如 stop 同时归零时间） */
function transition(next: EngineState, emit: boolean, extra?: { currentTime?: number; duration?: number }): void {
    state = next
    requireSink().patch({ state: next, ...extra })
    if (emit) requireSink().emitPlayState(next)
}

/**
 * 由宿主直接落一个状态（不 emit）。
 * 用于宿主自己发现「没得播」而收尾的场景（如队列项解析失败）。
 */
export function setState(next: EngineState): void {
    transition(next, false)
}

/**
 * 作废当前流（切歌 / 停止 / 清空队列）：代际 +1，装载信息与挂起位置清空。
 * 一并把 `currentPlaybackQuality` / `currentTrial` 归 `null`
 */
export function invalidate(): void {
    cancelFade()
    generation++
    loaded = null
    pendingSeek = null
    failureReported = false
    trialEndReported = false
    requireSink().patch({ currentPlaybackQuality: null, currentTrial: null })
}

/**
 * 开始装载：置 loading、停掉旧流、清时长；返回本次代际号。
 *
 * ⚠️ 不清 `pendingSeek` —— 用户指定的起点要等到装载完成时才兑现。
 * ⚠️ 不 emit `PLAY.STATE`（与现行一致：只有真正换了播放态才发）。
 */
export function beginLoad(): number {
    cancelFade()
    const a = ensureAudio()
    generation++
    failureReported = false
    trialEndReported = false
    transition('loading', false)
    a.pause()
    requireSink().patch({ duration: 0, currentTrial: null })
    return generation
}

/**
 * 认领「这一次装载的失败」。
 * @returns true = 本次由你上报；false = 同一代际下已经报过，别重复弹
 */
function claimFailure(): boolean {
    if (failureReported) return false
    failureReported = true
    return true
}

/**
 * 装载成功：记音质、赋 src、兑现挂起位置、记下已装载的源。
 * @returns false = 代际已过期（用户在取链途中切了歌 / 换了档），整条丢弃
 */
export function commitLoad(gen: number, source: LoadedSource): boolean {
    if (gen !== generation) return false

    const a = ensureAudio()
    // 实际解析出的音质记录到 store（可能已因兜底替换）；链接校验在取源层完成，此处不再重复。
    requireSink().patch({ currentPlaybackQuality: source.quality })
    a.src = toPlayableUrl(source.url)

    if (source.trial) {
        const trial = source.trial
        const { start, end } = trialRangeSec(trial)
        // 起播位置（原曲坐标）→ 片段坐标。挂起位置落在窗口外（换档/重取链留下的旧进度）
        // 就从窗口起点起播：跳到窗口尾再立刻播完切歌是最差的结果。
        const wanted = pendingSeek
        const songPos = wanted !== null && wanted >= start && wanted < end ? wanted : start
        a.currentTime = songPos - start
        pendingSeek = null
        loaded = source
        requireSink().patch({
            currentTrial: trial,
            // 试听片段自己的 duration 是片段长度，对外的时长必须是原曲时长
            duration: source.fullDuration && source.fullDuration > 0 ? source.fullDuration : end,
            currentTime: songPos,
        })
        return true
    }

    // 起播位置
    a.currentTime = pendingSeek ?? 0
    pendingSeek = null
    loaded = source
    return true
}

/**
 * 装载失败：置 stopped。
 * 不清 `pendingSeek` —— 用户重试时他指定的起点还在。代际过期则整个忽略。
 */
export function abortLoad(gen: number): void {
    if (gen !== generation) return
    transition('stopped', false)
}

/** `play()` 被「新的装载」顶掉、或被 `pause()` 打断时的拒绝名 —— 不是「播不了」 */
function isPlayAborted(e: unknown): boolean {
    return (e as { name?: unknown } | null | undefined)?.name === 'AbortError'
}

/**
 * 起播（含失败兜底）。
 *
 * ⚠️ 两条不上报的路径 —— 都是为了不把「正常的打断」谎报成播放失败
 * （症状：快速切歌时弹一条假「播放失败」）：
 *  - `AbortError`：`play()` 被新的装载顶掉，或被 `pause()` 打断。代际未变 ⇒ 是本轮自己
 *    被打断（用户按了暂停）→ 补一个 `paused` 收尾，否则状态会卡在 `loading`。
 *  - 代际已过期 ⇒ 这次失败属于上一轮装载（用户在异步途中切了歌），与新流程无关 →
 *    既不上报、也不改状态（否则会把新流程刚落的 `loading` 打回 `stopped`）。
 */
export async function start(): Promise<void> {
    cancelFade() // 淡出中途反悔起播：立刻恢复增益
    const gen = generation
    // 暂停后恢复才淡入；起播前就把增益压到 0，避免缓冲完成的头几帧漏出满音量
    const fadeIn = state === 'paused' && motionEnabled() && volume > 0
    if (fadeIn) {
        fadeFactor = 0
        applyVolume()
    }
    try {
        const a = ensureAudio()
        // 试听：停在窗口尾（已播完）再按播放 → 片段从头重来
        const trial = loaded?.trial
        if (trial) {
            const { start: s, end: e } = trialRangeSec(trial)
            if (a.currentTime >= e - s - 0.05) {
                a.currentTime = 0
                trialEndReported = false
            }
        }
        await a.play()
        if (fadeIn && gen === generation) void rampVolume(0, 1, FADE_IN_MS)
        requireSink().onStarted()
    } catch (e) {
        cancelFade() // 起播失败：别把增益留在 0
        if (isPlayAborted(e)) {
            if (gen === generation) settlePaused()
            return
        }
        if (gen !== generation) return
        transition('stopped', false)
        // 同一代际的失败只报一次。`play()` 被拒往往只是「装载失败」的另一个回声 ——
        // 元素上已经有真正的 MediaError 就用它解释原因，别把 DOMException 的 code 9 抛给用户
        if (!claimFailure()) return
        const mediaError = ensureAudio().error
        if (mediaError) requireSink().onMediaError(mediaError)
        else requireSink().onPlayRejected(e)
    }
}

/** 归零重播 */
export function replay(): void {
    cancelFade()
    const a = ensureAudio()
    trialEndReported = false
    a.currentTime = 0
    // 试听：片段 0 对应原曲窗口起点；立刻写进 store，不等下一次 timeupdate
    if (loaded?.trial) requireSink().patch({ currentTime: loaded.trial.startMs / 1000 })
    void a.play()
    requireSink().onStarted()
}

/** 暂停：先做短淡出消除爆音，再真正 pause；状态仍由 <audio> 的 pause 事件收敛 */
export async function pause(): Promise<void> {
    const a = audio
    if (!a || a.paused || volume <= 0 || !motionEnabled()) {
        cancelFade()
        a?.pause()
        return
    }
    // 淡出中重复按暂停：沿用进行中的斜坡，不重启、不提前 pause
    if (fadingOut) return
    fadingOut = true
    // 若正在淡入，从当前增益接着淡出，避免音量跳变
    const from = fadeFactor
    const completed = await rampVolume(from, 0, FADE_OUT_MS * from)
    fadingOut = false
    if (!completed) return // 被新动作取消，别按死新播放
    a.pause()
}

/** 停止并落到 paused —— 供「原本就没在播」的换档收尾。 */
export function settlePaused(): void {
    cancelFade()
    audio?.pause()
    transition('paused', true)
}

/**
 * 停止：归零 + 作废流
 */
export function halt(): void {
    cancelFade()
    if (audio) {
        audio.pause()
        audio.currentTime = 0
    }
    invalidate()
    // duration 必须一起归零：宿主只在「当前曲消失」时调它，后面不接 switchTo，没人替它清
    transition('stopped', true, { currentTime: 0, duration: 0 })
}

/**
 * 跳转（入参是原曲坐标，秒）。流未加载时位置挂起，由 `commitLoad` 兑现；
 * 已加载时换算成片段坐标写入元素，并丢弃之前挂起的值。试听窗口外夹到最近边界。
 */
export function applySeek(time: number): void {
    cancelFade()
    if (loaded && audio) {
        const trial = loaded.trial
        const target = trial ? clampToTrial(time, trial) : time
        audio.currentTime = trial ? target - trial.startMs / 1000 : target
        pendingSeek = null
        // 试听窗口尾：落到边界等同播完（点窗口后的歌词行会夹到这里）。
        // 延后一拍收尾 —— 调用方在 applySeek 返回后还要把 currentTime 写进 store，
        // 同步触发 onEnded 会让切歌后的新状态被这次写入覆盖。
        if (trial && state === 'playing') {
            const { end } = trialRangeSec(trial)
            if (target >= end) {
                queueMicrotask(() => {
                    if (loaded?.trial === trial && state === 'playing' && audio) finishTrial()
                })
            }
        }
    } else {
        pendingSeek = time
    }
}

/** 直接挂起一个起播位置（原曲坐标，供「保持进度的换档」用，调用方保证顺序：先 invalidate 再挂） */
export function suspendSeek(time: number): void {
    pendingSeek = time
}

/**
 * 试听窗口尾收尾：暂停在窗口内最后一刻，按「自然播完」上报（与普通歌 `ended` 同一个出口）。
 */
function finishTrial(): void {
    cancelFade()
    if (trialEndReported) return
    const trial = loaded?.trial
    if (!trial) return
    trialEndReported = true
    const a = ensureAudio()
    const { start, end } = trialRangeSec(trial)
    // 片段播到了自己的尾巴（片段不短于窗口）→ 位置落到窗口尾；
    // 片段比窗口短就提前结束 → 停在真实到达的位置（不是窗口尾）
    const reachedEnd = a.currentTime >= end - start - 0.05
    const pos = reachedEnd ? end : Math.min(toSongTime(a.currentTime), end)
    a.pause()
    requireSink().patch({ currentTime: pos })
    requireSink().emitProgress(pos)
    requireSink().onEnded()
}

function ensureAudio(): HTMLAudioElement {
    if (!audio) {
        audio = new Audio()
        applyVolume()
        audio.playbackRate = rate

        audio.addEventListener('play', () => {
            transition('playing', true)
        })
        audio.addEventListener('pause', () => {
            cancelFade() // 真正停住后复位增益，供下次起播
            // 仅当处于 playing 时补 paused；src 切换触发的暂停不覆盖 loading/stopped。
            if (state === 'playing') transition('paused', true)
        })
        audio.addEventListener('timeupdate', () => {
            const a = audio!
            const trial = loaded?.trial
            if (trial && !a.paused) {
                const { start, end } = trialRangeSec(trial)
                // 片段比窗口长：播到窗口尾就当自然播完（停住，不再越过锁线）
                if (a.currentTime >= end - start - 0.05) {
                    finishTrial()
                    return
                }
            }
            const t = toSongTime(a.currentTime)
            requireSink().patch({ currentTime: t })
            requireSink().emitProgress(t)
        })
        audio.addEventListener('durationchange', () => {
            // 试听：对外时长是原曲时长，不能被片段自身的 duration 覆盖
            if (loaded?.trial) return
            if (Number.isFinite(audio!.duration) && audio!.duration > 0) {
                requireSink().patch({ duration: audio!.duration })
            }
        })
        audio.addEventListener('ended', () => {
            if (loaded?.trial) {
                finishTrial()
                return
            }
            requireSink().onEnded()
        })
        audio.addEventListener('error', () => {
            transition('stopped', true)
            // 同一次装载的两条失败路径二选一上报，见 `claimFailure`
            if (!claimFailure()) return
            requireSink().onMediaError(audio!.error)
        })

    }
    return audio
}
