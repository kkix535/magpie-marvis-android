// macOS：从本机 Marvis 客户端导入登录态
//
// Windows 版走「读进程内存」（desktop.mjs）——因为那边 token 是 AES-256 + 运行期
// 派生密钥，磁盘上解不开，只能趁客户端跑着从内存里捞。
//
// macOS 不一样：客户端是 Electron，token 落在 Chromium 的 Cookies SQLite 里，
// 用 macOS 的 Safe Storage（Keychain）加密。Keychain 里的密钥我们能拿到，所以
// **不需要读内存、不需要客户端在跑**，解盘上那份就够了。
//
// 两条来源：
//   token    ~/Library/Application Support/com.tencent.mac.marvis/Cookies
//    qimei36  ~/Library/Logs/com.tencent.mac.marvis/*beacon*.log（明文）
//
// ⚠ 首次解密会弹 Keychain 授权框，用户点一次「始终允许」即可。这是 macOS 的
//   设计，绕不过去；脚本侧只能给清楚提示，不能代点。
//
// @delete-when: 当 Marvis 把 token 改存到可公开读取的位置（如明文配置）时，
//               本文件可并入 desktop.mjs 的通用分支。

import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDecipheriv, pbkdf2Sync } from "node:crypto"

const CLIENT_DIR = join(
  process.env.HOME || "",
  "Library/Application Support/com.tencent.mac.marvis",
)
const COOKIES_DB = join(CLIENT_DIR, "Cookies")
const LOG_DIR = join(process.env.HOME || "", "Library/Logs/com.tencent.mac.marvis")
const KEYCHAIN_SERVICE = "Marvis Safe Storage"

const COOKIE_NAMES = [
  "accesstoken",
  "openid",
  "refreshtoken",
  "logintype",
  "appid",
  "scope",
  "access_token_expire_time",
]

/** macOS 上是否有可导入的客户端 */
export async function macDesktopAvailable() {
  if (process.platform !== "darwin") return false
  return existsSync(COOKIES_DB)
}

/** 从 Keychain 取 Chromium 的 Safe Storage 密钥 */
function safeStorageKey() {
  const pw = execFileSync(
    "security",
    ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
    { encoding: "utf8", timeout: 20_000 },
  ).trim()
  // Chromium macOS：PBKDF2(password, "saltysalt", 1003 iterations, 16 bytes)
  return pbkdf2Sync(pw, "saltysalt", 1003, 16, "sha1")
}

/** 解 Chromium v10 cookie（AES-128-CBC，IV = 16 个空格） */
function decryptV10(enc, key) {
  if (!enc || enc.length < 4) return ""
  const head = enc.subarray(0, 3).toString("latin1")
  if (head !== "v10") return ""
  const body = enc.subarray(3)
  try {
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20))
    let out = Buffer.concat([d.update(body), d.final()])
    // 去 PKCS7 padding
    const pad = out[out.length - 1]
    if (pad >= 1 && pad <= 16 && out.subarray(-pad).every((b) => b === pad)) {
      out = out.subarray(0, out.length - pad)
    }
    // 新版 Chromium 在明文前加 32 字节 domain hash
    if (out.length > 32) {
      const s = out.toString("utf8")
      if (s.includes("�")) out = out.subarray(32)
    }
    return out.toString("utf8")
  } catch {
    return ""
  }
}

/**
 * 读 Cookies 表。客户端可能在跑，复制一份再读，避免锁库。
 * @returns {Record<string, string>}
 */
function readCookies() {
  const dir = mkdtempSync(join(tmpdir(), "magpie-marvis-ck-"))
  const dst = join(dir, "Cookies")
  try {
    copyFileSync(COOKIES_DB, dst)
    // 用 node 内置的 sqlite（Node 22+）或退回到 sqlite3 命令行
    const rows = readCookieRows(dst)
    const key = safeStorageKey()
    const out = {}
    for (const { name, value, encrypted } of rows) {
      const v = value || (encrypted ? decryptV10(encrypted, key) : "")
      if (v) out[name] = v
    }
    return out
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 临时目录删不掉不影响主流程 */
    }
  }
}

/** 用 sqlite3 CLI 读 cookie 行（避免依赖 node:sqlite 的版本差异） */
function readCookieRows(dbPath) {
  const sql =
    `select name, value, hex(encrypted_value) from cookies where name in (` +
    COOKIE_NAMES.map((n) => `'${n}'`).join(",") +
    `)`
  let out = ""
  try {
    out = execFileSync("sqlite3", ["-json", dbPath, sql], {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    })
  } catch (e) {
    throw new Error(`读 Cookies 失败（需要 sqlite3 命令）：${e?.message ?? e}`)
  }
  let parsed
  try {
    parsed = JSON.parse(out || "[]")
  } catch {
    return []
  }
  return parsed.map((r) => ({
    name: r.name,
    value: r.value || "",
    encrypted: r["hex(encrypted_value)"] ? Buffer.from(r["hex(encrypted_value)"], "hex") : null,
  }))
}

/**
 * 从客户端 beacon 日志里取 qimei36。
 * 出现次数最多的 36 位十六进制即为真值（设备级常量）。
 * @returns {string}
 */
export function readQimei36FromLogs() {
  if (!existsSync(LOG_DIR)) return ""
  const rx = /qimei36\W{0,4}([0-9a-f]{36})\b/gi
  const hits = new Map()
  let files = []
  try {
    files = readdirSync(LOG_DIR).filter((f) => f.endsWith(".log") && /beacon/i.test(f))
  } catch {
    return ""
  }
  for (const f of files) {
    const p = join(LOG_DIR, f)
    try {
      if (statSync(p).size > 40 * 1024 * 1024) continue
      // 只读尾部 2MB：qimei36 是设备常量，最近的日志里一定有
      const text = readFileSync(p, "utf8")
      const tail = text.length > 2_000_000 ? text.slice(-2_000_000) : text
      for (const m of tail.matchAll(rx)) {
        const v = m[1].toLowerCase()
        hits.set(v, (hits.get(v) || 0) + 1)
      }
    } catch {
      /* 单文件读失败不影响其它 */
    }
  }
  if (!hits.size) return ""
  return [...hits.entries()].sort((a, b) => b[1] - a[1])[0][0]
}

/**
 * 导入登录态。返回形状与 Windows 版一致：
 * `{ openid, accessToken, refreshToken?, loginType, guid, expiresAt }`
 */
export async function importFromMacDesktop() {
  if (process.platform !== "darwin") {
    throw new Error("不是 macOS，本通道不适用")
  }
  if (!existsSync(COOKIES_DB)) {
    throw new Error("没找到 Marvis 客户端。请先安装并登录 Marvis.app，或改用 QQ / 微信 登录。")
  }

  let cookies
  try {
    cookies = readCookies()
  } catch (e) {
    const msg = String(e?.message ?? e)
    if (/authoriz|denied|User interaction/i.test(msg)) {
      throw new Error(
        "读取 Keychain 需要授权。屏幕上应有一个「security 想要使用钥匙串」的弹窗，" +
          "请点「始终允许」后重试。（" + msg.slice(0, 120) + "）",
      )
    }
    throw new Error(`读取 Marvis 登录态失败：${msg.slice(0, 200)}`)
  }

  const openid = cookies.openid || ""
  const accessToken = cookies.accesstoken || ""
  if (!openid || !accessToken) {
    throw new Error("Cookies 里没有 openid / accesstoken。请在 Marvis 客户端里登录一次再试。")
  }

  // ⚠ guid 必须用 36 位 qimei36 全值 —— 用 32 位会稳定 401 4100403
  //   （看起来像 token 失效，实际是设备标识与 token 绑定的上下文不匹配）
  const qimei = readQimei36FromLogs()
  const guid = qimei || openid

  const logintype = (cookies.logintype || "").toUpperCase()
  const expireSec = Number(cookies.access_token_expire_time || 0)

  return {
    openid,
    accessToken,
    refreshToken: cookies.refreshtoken || undefined,
    loginType: logintype === "WX" ? "2" : "1",
    guid,
    expiresAt: expireSec ? expireSec * 1000 : Date.now() + 30 * 24 * 3600 * 1000,
  }
}
