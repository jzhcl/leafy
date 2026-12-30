export interface SwitchProps {
    checked: boolean
    onChange: (checked: boolean) => void
    disabled?: boolean
    className?: string
    id?: string
    /** 读屏名称 */
    ariaLabel?: string
}

/** 开关：受控，role="switch"，只管状态切换（不吞事件，列表行自行 stopPropagation） */
export function Switch({ checked, onChange, disabled = false, className, id, ariaLabel }: SwitchProps) {
    return (
        <button
            type="button"
            id={id}
            role="switch"
            aria-checked={checked}
            aria-label={ariaLabel}
            disabled={disabled}
            className={`switch${checked ? ' is-checked' : ''}${className ? ` ${className}` : ''}`}
            onClick={() => onChange(!checked)}
        >
            <span className="switch-thumb" aria-hidden="true"/>
        </button>
    )
}
