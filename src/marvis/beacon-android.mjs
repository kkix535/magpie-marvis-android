// Android 出票 —— 直接用 bun:ffi 调 Marvis APK 里的 libqimei.so
//
// libqimei.so 以 gzip+base64 内嵌在 qimei-lib.mjs，首次运行时解压到插件 native/，
// 不需要重新打包 APK、不需要手动拷 .so。
//
// 诊断日志写到 /sdcard/Android/data/com.yetone.magpie/qimei.log（app 自己的外部目录）。

import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { existsSync, appendFileSync, mkdirSync, statSync } from "node:fs"
import { materializeQimeiSo } from "./qimei-lib.mjs"

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))
const NATIVE_DIR = process.env.MARVIS_NATIVE_DIR || join(HERE, "..", "..", "native")

const LOG_PATH = "/sdcard/Android/data/com.yetone.magpie/qimei.log"

let lib = null
let inst = null
let initOk = false
let initKey = ""
let error = ""

function log(msg) {
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true })
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${msg}\n`)
  } catch {}
}

export function androidAvailable() {
  // magpie 用嵌入式 libbun.so，process.platform 可能是 linux、/system/build.prop 也可能读不到，
  // 平台判定不可靠。本模块只在 fingerprint.mjs 的 Android 分支被调用，直接信任调用点。
  error = `probe platform=${process.platform} bun=${!!process.versions?.bun}`
  return true
}

function load() {
  if (lib) return lib
  if (!process.versions?.bun) {
    error = "bun:ffi 只在 Bun 运行时可用"
    log(`load skip: ${error}`)
    return null
  }
  try {
    const soPath = materializeQimeiSo(join(NATIVE_DIR, "libqimei.so"))
    log(`materialized ${soPath} exists=${existsSync(soPath)} size=${existsSync(soPath) ? statSync(soPath).size : -1}`)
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
    log("dlopen ok")
    return lib
  } catch (e) {
    error = `${e?.name ?? "Error"}: ${e?.message ?? e}`
    log(`load fail: ${error}`)
    return null
  }
}

export async function androidInit(appKey, appVer) {
  const l = load()
  if (!l) return false
  const key = `${appKey}@${appVer}`
  if (initOk && initKey === key) return true
  try {
    inst = l.symbols.UKInstanceGetDefault()
    log(`instance=${inst}`)
    if (!inst) {
      error = "no instance"
      return false
    }
    const rc = l.symbols.UKInstanceInit(
      inst,
      Buffer.from(`${appKey}\0`),
      Buffer.from(`${appVer}\0`)
    )
    log(`init rc=${rc}`)
    if (rc !== 0) {
      error = `init rc=${rc}`
      return false
    }
    initOk = true
    initKey = key
    error = ""
    return true
  } catch (e) {
    error = `${e?.name ?? "Error"}: ${e?.message ?? e}`
    log(`init fail: ${error}`)
    return false
  }
}

export function androidUskey(busInfo) {
  if (!lib || !initOk) return ""
  const { CString } = require("bun:ffi")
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

  for (const args of combos) {
    try {
      const p = lib.symbols.UKInstanceGetUSkey(inst, ...args)
      if (!p) continue
      const s = new CString(p).toString()
      lib.symbols.UKInstanceFreeUskey(p)
      log(`uskey ok len=${s.length}`)
      if (s) return s
    } catch (e) {
      error = `${e?.name ?? "Error"}: ${e?.message ?? e}`
      log(`uskey fail: ${error}`)
    }
  }
  log("uskey empty")
  return ""
}

export function androidErrorText() {
  return error
}

export function usingAndroidFingerprint() {
  return initOk
}
