// Android 出票 —— 直接用 bun:ffi 调 Marvis APK 里的 libqimei.so
//
// libqimei.so 以 gzip+base64 内嵌在 qimei-lib.mjs，首次运行解压到插件 native/。
// 诊断通过累积 error 字符串带进报错文案（app 无存储权限，写不了 /sdcard）。

import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { existsSync, statSync } from "node:fs"
import { materializeQimeiSo } from "./qimei-lib.mjs"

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
  if (diagParts.length > 20) diagParts.shift()
}

export function androidAvailable() {
  diag(`platform=${process.platform} bun=${!!process.versions?.bun}`)
  return true
}

function load() {
  if (lib) { diag("lib cached"); return lib }
  if (!process.versions?.bun) {
    diag("NO_BUN:ffi")
    return null
  }
  try {
    const soPath = join(NATIVE_DIR, "libqimei.so")
    diag(`soPath=${soPath}`)
    materializeQimeiSo(soPath)
    diag(`so exists=${existsSync(soPath)} size=${existsSync(soPath) ? statSync(soPath).size : -1}`)
    const { dlopen, FFIType } = require("bun:ffi")
    diag("ffi imported")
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
  if (initOk && initKey === key) { diag("init cached"); return true }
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

export function androidUskey(busInfo) {
  if (!lib || !initOk) { diag("uskey:not ready"); return "" }
  let CString
  try {
    CString = require("bun:ffi").CString
    diag(`CString=${typeof CString}`)
  } catch (e) {
    diag(`CStringErr ${e?.message ?? e}`)
  }
  const bus = Buffer.from(`${busInfo}\0`)
  const biz = Buffer.from("marvis\0")
  const client = Buffer.from("marvis_client\0")
  const one = Buffer.from("1\0")
  const empty = Buffer.from("\0")

  const combos = [
    [bus, empty, empty],
    [biz, bus, empty],
    [client, bus, one],
    [bus, null, null],
  ]
  let ci = 0
  for (const args of combos) {
    ci++
    try {
      const p = lib.symbols.UKInstanceGetUSkey(inst, ...args)
      diag(`combo${ci} p=${p ? "ok" : "null"}`)
      if (!p) continue
      const s = CString ? new CString(p).toString() : ""
      diag(`combo${ci} len=${s.length}`)
      lib.symbols.UKInstanceFreeUskey(p)
      if (s) return s
    } catch (e) {
      diag(`combo${ci}Err ${e?.name ?? "Error"}:${e?.message ?? e}`)
    }
  }
  diag("uskey empty")
  return ""
}

export function androidErrorText() {
  return diagParts.join(" | ")
}

export function usingAndroidFingerprint() {
  return initOk
}
