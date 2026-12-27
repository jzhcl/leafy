export interface LinearProgressProps {
    /** 附加类名：尺寸（高 / 宽）与位置由调用方给 */
    className?: string
    /** 读屏名称 */
    label?: string
}

/**
 * 线性不确定进度条。
 *
 * 长度未知时不能画「已完成的百分比」—— 用两根长短不一的进度段（一慢一快、错开半程）以不同曲线穿过同一条轨道，
 * 看起来一直在推进，又不会读出重复的循环节奏。
 */
export function LinearProgress({ className, label = '加载中' }: LinearProgressProps) {
    return (
        <span
            className={`linear-progress${className ? ` ${className}` : ''}`}
            role="progressbar"
            aria-label={label}
        >
            <i/>
            <i/>
        </span>
    )
}
