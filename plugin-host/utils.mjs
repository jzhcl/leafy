/** 版本比较：三段数字，与渲染端 compareVersion 同规则 */
export function compareVersions(a, b) {
    const pa = String(a).split('.')
    const pb = String(b).split('.')
    for (let i = 0; i < 3; i++) {
        const d = (Number(pa[i]) || 0) - (Number(pb[i]) || 0)
        if (d !== 0) return d
    }
    return 0
}
