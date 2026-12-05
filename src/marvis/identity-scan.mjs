// Android 出票诊断辅助 —— 扫描 magpie 私有目录，找账号里的 qimei36 / guid
// 插件跑在 magpie 进程内，能读它自己的配置目录（shell 读不到）
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

export function scanForIdentity() {
  const out = []
  const roots = [
    process.env.HOME,
    process.env.XDG_CONFIG_HOME && join(process.env.XDG_CONFIG_HOME, "magpie"),
    "/data/user/0/com.yetone.magpie",
    "/data/data/com.yetone.magpie",
  ].filter(Boolean)
  const seen = new Set()
  const hex36 = /\b[0-9a-f]{36}\b/gi
  const hits = new Map()

  function scanFile(p) {
    try {
      const st = statSync(p)
      if (!st.isFile() || st.size > 4 * 1024 * 1024) return
      const buf = readFileSync(p)
      const text = buf.toString("utf8")
      // 找 qimei36
      const m = text.match(hex36)
      if (m) for (const v of m) hits.set(v.toLowerCase(), (hits.get(v.toLowerCase()) || 0) + 1)
      // 找 qimei/guid 关键字附近
      for (const key of ["qimei36", "qimei", "\"guid\"", "deviceId", "uskey"]) {
        const idx = text.toLowerCase().indexOf(key.toLowerCase())
        if (idx >= 0) out.push(`${p.split("/").pop()}:${key}@${idx}=${text.slice(idx, idx + 90).replace(/\s+/g, " ")}`)
      }
    } catch {}
  }

  function walk(dir, depth) {
    if (depth > 4 || seen.has(dir)) return
    seen.add(dir)
    try {
      for (const e of readdirSync(dir)) {
        const p = join(dir, e)
        try {
          const st = statSync(p)
          if (st.isDirectory()) {
            if (/node_modules|\.cache|runtimes|bun/.test(e)) continue
            walk(p, depth + 1)
          } else if (/\.json$|auth|account|config|profiles?$/i.test(e)) {
            scanFile(p)
          }
        } catch {}
      }
    } catch {}
  }

  for (const r of roots) walk(r, 0)

  const q36s = [...hits.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
  return {
    qimei36Candidates: q36s.map(([v, c]) => `${v}(x${c})`),
    keyHits: out.slice(0, 10),
    roots: roots.filter((r) => seen.has(r)),
  }
}
