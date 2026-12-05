// Android 出票 —— 直接用 bun:ffi 调 Marvis APK 里的 libqimei.so
//
// libqimei.so 以 gzip+base64 内嵌在 qimei-lib.mjs，首次运行解压到插件 native/。
// 诊断通过累积 error 字符串带进报错文案（app 无存储权限，写不了 /sdcard）。

import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { existsSync, statSync } from "node:fs"
import { materializeQimeiSo } from "./qimei-lib.mjs"
import { scanForIdentity } from "./identity-scan.mjs"

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))
const NATIVE_DIR = process.env.MARVIS_NATIVE_DIR || join(HERE, "..", "..", "native")

let lib = null
let inst = null
let initOk = false
let initKey = ""
let diagParts = []

function diag(s) {
  diagParts.push(String(s))
  if (diagParts.length > 30) diagParts.shift()
}

export function androidAvailable() {
  diag(`platform=${process.platform} bun=${!!process.versions?.bun}`)
  return true
}

function load() {
  if (lib) { return lib }
  if (!process.versions?.bun) { diag("NO_BUN:ffi"); return null }
  try {
    const soPath = join(NATIVE_DIR, "libqimei.so")
    diag(`soPath=${soPath}`)
    materializeQimeiSo(soPath)
    diag(`so exists=${existsSync(soPath)} size=${existsSync(soPath) ? statSync(soPath).size : -1}`)
    const { dlopen, FFIType } = require("bun:ffi")
    lib = dlopen(soPath, {
      UKInstanceGetDefault: { args: [], returns: FFIType.ptr },
      UKInstanceInit: { args: [FFIType.ptr, FFIType.cstring, FFIType.cstring], returns: FFIType.int },
      UKInstanceGetUSkey: {
        args: [FFIType.ptr, FFIType.cstring, FFIType.cstring, FFIType.cstring],
        returns: FFIType.ptr,
      },
      UKInstanceFreeUskey: { args: [FFIType.ptr], returns: FFIType.void },
    })
    diag("dlopen OK")
    return lib
  } catch (e) {
    diag(`loadErr ${e?.name ?? "Error"}:${e?.message ?? e}`)
    return null
  }
}

export async function androidInit(appKey, appVer) {
  const l = load()
  if (!l) { diag("init:no lib"); return false }
  const key = `${appKey}@${appVer}`
  if (initOk && initKey === key) { return true }
  try {
    inst = l.symbols.UKInstanceGetDefault()
    diag(`inst=${inst ? "ok" : "null"}`)
    if (!inst) return false
    const rc = l.symbols.UKInstanceInit(
      inst,
      Buffer.from(`${appKey}\0`),
      Buffer.from(`${appVer}\0`)
    )
    diag(`init rc=${rc}`)
    if (rc !== 0) return false
    initOk = true
    initKey = key
    return true
  } catch (e) {
    diag(`initErr ${e?.name ?? "Error"}:${e?.message ?? e}`)
    return false
  }
}

// base64 解码后的魔数（前6字节 hex），用来判断票格式
function magicOf(s) {
  try {
    const raw = Buffer.from(s + "=".repeat((4 - (s.length % 4)) % 4), "base64")
    return `${raw.length}B:${raw.subarray(0, 6).toString("hex")}`
  } catch { return "?" }
}

export function androidUskey(busInfo) {
  if (!lib || !initOk) { diag("uskey:not ready"); return "" }
  let CString
  try { CString = require("bun:ffi").CString } catch (e) { diag(`CStringErr ${e?.message ?? e}`) }

  const bus = Buffer.from(`${busInfo}\0`)
  const biz = Buffer.from("marvis\0")
  const client = Buffer.from("marvis_client\0")
  const one = Buffer.from("1\0")
  const two = Buffer.from("2\0")
  const empty = Buffer.from("\0")

  // Marvis-proxy 实测的正确顺序：get(ctx, "marvis", bus_info, "") → 248字节/332字符
  // 手机端正确票 magic=0820d50c2111；把这些组合全部试完，挑正确的那个
  const combos = [
    [biz, bus, empty],           // 1) (marvis, bus_info, "")  ← 项目实测
    [client, bus, empty],        // 2) (marvis_client, bus_info, "")
    [bus, empty, empty],         // 3) (bus_info, "", "")      ← 之前的错误组合
    [biz, bus, one],             // 4) (marvis, bus_info, "1")
    [biz, bus, two],             // 5) (marvis, bus_info, "2")
    [client, bus, one],          // 6) (marvis_client, bus_info, "1")
  ]

  let best = ""
  let bestMagic = ""
  let ci = 0
  for (const args of combos) {
    ci++
    try {
      const p = lib.symbols.UKInstanceGetUSkey(inst, ...args)
      if (!p) { diag(`c${ci} p=null`); continue }
      const s = CString ? new CString(p).toString() : ""
      const mg = s ? magicOf(s) : "empty"
      diag(`c${ci} len=${s.length} ${mg}`)
      lib.symbols.UKInstanceFreeUskey(p)
      if (!s) continue
      // 优先 248 字节（magic 0820d50c2111）；否则记住第一个非空的兜底
      if (mg.startsWith("248B")) return s
      if (!best) { best = s; bestMagic = mg }
    } catch (e) {
      diag(`c${ci}Err ${e?.name ?? "Error"}:${e?.message ?? e}`)
    }
  }
  diag(`best=${best.length}B ${bestMagic}`)
  // 扫描 magpie 私有目录找账号里的 qimei36/guid（诊断用）
  try {
    const id = scanForIdentity()
    diag(`q36cands=${JSON.stringify(id.qimei36Candidates)}`)
    diag(`keyhits=${JSON.stringify(id.keyHits).slice(0, 400)}`)
    diag(`scanroots=${JSON.stringify(id.roots)}`)
  } catch (e) { diag(`scanErr ${e?.message ?? e}`) }
  return best
}

export function androidErrorText() {
  return diagParts.join(" | ")
}

export function usingAndroidFingerprint() {
  return initOk
}
