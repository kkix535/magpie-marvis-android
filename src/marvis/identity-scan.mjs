// Android 出票诊断辅助 —— dump magpie 私有目录里账号对象的全部字段（敏感字段打码）
// 插件跑在 magpie 进程内，能读它自己的配置目录（shell 读不到）
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const SECRET = /token|secret|password|cookie|key|sign|auth/i
const HEX36 = /^[0-9a-f]{36}$/i

function mask(v) {
  const s = String(v)
  return s.length > 12 ? s.slice(0, 6) + "…" + s.slice(-4) : "***"
}

// 递归遍历对象，把每个叶子字段 路径=值 收进 out
function flatten(obj, prefix, out, depth) {
  if (depth > 6 || out.length > 120) return
  if (obj == null || typeof obj !== "object") return
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === "object" && !Array.isArray(v)) {
      flatten(v, path, out, depth + 1)
    } else if (Array.isArray(v)) {
      out.push(`${path}=[${v.length} items]`)
      if (v.length && typeof v[0] === "object") flatten(v[0], `${path}[0]`, out, depth + 1)
    } else {
      const isSecret = SECRET.test(k)
      let val = isSecret ? mask(v) : String(v)
      if (val.length > 100) val = val.slice(0, 100) + "…"
      const tag = HEX36.test(String(v)) ? " <<<HEX36" : ""
      out.push(`${path}=${val}${tag}`)
    }
  }
}

export function scanForIdentity() {
  const lines = []
  const q36 = new Set()
  const roots = [
    process.env.HOME,
    process.env.XDG_CONFIG_HOME && join(process.env.XDG_CONFIG_HOME, "magpie"),
    "/data/user/0/com.yetone.magpie/files/magpie/home",
  ].filter(Boolean)

  const seen = new Set()
  function walk(dir, depth) {
    if (depth > 5 || seen.has(dir)) return
    seen.add(dir)
    try {
      for (const e of readdirSync(dir)) {
        const p = join(dir, e)
        let st
        try { st = statSync(p) } catch { continue }
        if (st.isDirectory()) {
          if (/node_modules|\.cache|runtimes|bun|logs?$/i.test(e)) continue
          walk(p, depth + 1)
        } else if (/plugin-auth|auth\.json|account|\.json$/i.test(e) && st.size < 2 * 1024 * 1024) {
          try {
            const text = readFileSync(p, "utf8")
            // 找所有 36 位 hex（即使嵌在字符串里）
            const m = text.match(/\b[0-9a-f]{36}\b/gi)
            if (m) for (const v of m) q36.add(v.toLowerCase())
            // 解析 JSON，dump 结构
            let obj
            try { obj = JSON.parse(text) } catch { continue }
            const flat = []
            flatten(obj, "", flat, 0)
            // 只保留 marvis 相关或含 guid/qimei/device 的行
            const rel = flat.filter((l) => /marvis|guid|qimei|device|fingerprint|uskey|nickname|loginType|openid/i.test(l))
            if (rel.length) {
              lines.push(`### ${p.split("/").slice(-1)[0]} (${st.size}B)`)
              for (const l of rel.slice(0, 60)) lines.push(l)
            }
          } catch {}
        }
      }
    } catch {}
  }
  for (const r of roots) walk(r, 0)

  return { lines: lines.slice(0, 100), q36: [...q36].slice(0, 10), roots: roots.filter((r) => seen.has(r)) }
}
