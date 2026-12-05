// macOS 出票通道 —— 复用用户本机 Marvis 客户端自带的 beacon_napi.node
//
// 为什么单独一个文件：
//   Windows 客户端只带 `beacon_wrapper.dll`（未导出 Client 单例 getter，需要 C 桥
//   + 每次升级重探偏移，见 beacon-shim.mjs）。macOS 客户端不一样——它直接带一个
//   **N-API 插件** `beacon_napi.node`，导出 `init / getQimei / getUskey` 三个稳定入口，
//   不需要 C 桥，也不需要猜偏移。
//
// 依赖怎么解决（这是本文件存在的主要理由）：
//   `beacon_napi.node` 依赖 `@rpath/BeaconAPI_Base.framework/Versions/A/BeaconAPI_Base`。
//   客户端的 framework 放在
//     ~/Library/Application Support/com.tencent.mac.marvis/services/
//   而 DYLD_FRAMEWORK_PATH 必须在进程启动前设置——插件跑在 magpie 宿主进程里，
//   用户几乎不可能做到。
//
//   但那个 .node 的 LC_RPATH 里有 `@loader_path`。所以只要把
//   `BeaconAPI_Base.framework` **复制到 .node 旁边**，动态链接器自己就能找到，
//   不需要任何环境变量。`ensureNativeDir()` 做的就是这件事。
//
// @delete-when: 当 magpie 插件宿主支持在加载前注入 DYLD_* 环境变量，或
//               腾讯把 framework 放进客户端标准 Frameworks 目录时，可去掉复制逻辑。

import { createRequire } from "node:module"
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))

/** 插件根目录下自包含的 native 目录；可用 MARVIS_NATIVE_DIR 覆盖 */
export const NATIVE_DIR = process.env.MARVIS_NATIVE_DIR || join(HERE, "..", "..", "native")

const NODE_MOD = "beacon_napi.node"
const FRAMEWORK = "BeaconAPI_Base.framework"

/** 客户端资源目录（.node 与 framework 的原始位置） */
const APP_RESOURCES = "/Applications/Marvis.app/Contents/Resources/native/beacon"
const APP_SERVICES = join(
  process.env.HOME || "",
  "Library/Application Support/com.tencent.mac.marvis/services",
)

let state = { tried: false, ok: false, err: "", dir: "" }
let mod = null
let initedKey = ""

/** macOS 是否具备出票条件（装了客户端、找得到 .node 与 framework） */
export function macAvailable() {
  if (process.platform !== "darwin") return false
  return existsSync(join(APP_RESOURCES, NODE_MOD)) && existsSync(join(APP_SERVICES, FRAMEWORK))
}

/** 最近一次失败原因（诊断用） */
export function macErrorText() {
  return state.err
}

/** 自包含目录是否已就绪 */
export function macNativeDir() {
  return state.dir || NATIVE_DIR
}

/**
 * 把 `.node` 和 framework 复制进插件的 native/，让 @loader_path 能解析依赖。
 *
 * 只在缺失或版本变化时复制；复制失败不抛，留给调用方回落。
 * @returns {{ ok: boolean, dir: string, err: string }}
 */
export function ensureNativeDir() {
  if (state.tried) return { ok: state.ok, dir: state.dir, err: state.err }
  state.tried = true
  state.dir = NATIVE_DIR

  if (process.platform !== "darwin") {
    state.err = `非 macOS（${process.platform}），本通道不适用`
    return { ok: false, dir: state.dir, err: state.err }
  }
  if (!existsSync(join(APP_RESOURCES, NODE_MOD))) {
    state.err = `没找到 Marvis 客户端：${join(APP_RESOURCES, NODE_MOD)}`
    return { ok: false, dir: state.dir, err: state.err }
  }

  const dstMod = join(NATIVE_DIR, NODE_MOD)
  const dstFw = join(NATIVE_DIR, FRAMEWORK)
  const srcFw = join(APP_SERVICES, FRAMEWORK)

  try {
    mkdirSync(NATIVE_DIR, { recursive: true })

    // .node：按大小+mtime 判断是否需要重拷（客户端升级会换）
    const srcMod = join(APP_RESOURCES, NODE_MOD)
    if (needsCopy(srcMod, dstMod)) cpSync(srcMod, dstMod)

    // framework：目录级同步，同样按主二进制的 mtime 判断
    if (existsSync(srcFw)) {
      const srcBin = join(srcFw, "Versions/A/BeaconAPI_Base")
      const dstBin = join(dstFw, "Versions/A/BeaconAPI_Base")
      if (needsCopy(srcBin, dstBin)) {
        rmSync(dstFw, { recursive: true, force: true })
        cpSync(srcFw, dstFw, { recursive: true, dereference: true })
      }
    } else {
      state.err = `客户端里没有 ${FRAMEWORK}（${srcFw}）`
      return { ok: false, dir: state.dir, err: state.err }
    }

    state.ok = true
    state.err = ""
    return { ok: true, dir: state.dir, err: "" }
  } catch (e) {
    state.err = `准备 native 目录失败：${e?.message ?? e}`
    return { ok: false, dir: state.dir, err: state.err }
  }
}

/** 源比目标新、或目标不存在 → 需要复制 */
function needsCopy(src, dst) {
  try {
    if (!existsSync(dst)) return true
    return statSync(src).mtimeMs > statSync(dst).mtimeMs
  } catch {
    return true
  }
}

/**
 * 加载并 init。失败返回 false，不抛。
 * @param {string} appKey
 * @param {string} appVer
 * @returns {Promise<boolean>}
 */
export async function macInit(appKey, appVer) {
  const ready = ensureNativeDir()
  if (!ready.ok) return false

  const key = `${appKey}@${appVer}`
  if (mod && initedKey === key) return true

  try {
    if (!mod) {
      mod = require(join(ready.dir, NODE_MOD))
    }
    // 客户端这个 N-API 同时接受位置参数与对象参数（实测两种都返回 0）
    const rc = mod.init(appKey, appVer)
    if (rc !== 0 && rc !== undefined) {
      state.err = `init 返回 ${rc}`
      return false
    }
    initedKey = key
    return true
  } catch (e) {
    state.err = `${e?.name ?? "Error"}: ${e?.message ?? e}`
    mod = null
    return false
  }
}

/**
 * 按 bus_info 现签一张 uskey。失败返回空串。
 * @param {string} busInfo
 * @param {string} [businessId]
 * @returns {string}
 */
export function macUskey(busInfo, businessId = "marvis") {
  if (!mod || !busInfo) return ""
  try {
    const out = mod.getUskey(businessId, busInfo)
    const s = out == null ? "" : String(out)
    return s && s !== "null" ? s : ""
  } catch {
    return ""
  }
}

/**
 * 设备 qimei36（36 位）。失败返回空串。
 * @returns {string}
 */
export function macQimei() {
  if (!mod) return ""
  try {
    const v = mod.getQimei()
    return v == null ? "" : String(v).trim()
  } catch {
    return ""
  }
}

/** 清掉复制出来的 native 目录（卸载/排障用） */
export function clearNativeDir() {
  try {
    for (const name of [NODE_MOD, FRAMEWORK]) {
      const p = join(NATIVE_DIR, name)
      if (existsSync(p)) rmSync(p, { recursive: true, force: true })
    }
    state = { tried: false, ok: false, err: "", dir: "" }
    mod = null
    initedKey = ""
    return true
  } catch {
    return false
  }
}

/** 列出 native 目录现状（诊断用） */
export function nativeDirListing() {
  try {
    return readdirSync(NATIVE_DIR)
  } catch {
    return []
  }
}
