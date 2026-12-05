# magpie-marvis 安卓版（libqimei.so 出票）

基于 [jixing475/magpie-marvis](https://github.com/jixing475/magpie-marvis) 0.3.2（0.3.3 改），加 Android 出票通道：`uskeyOf()` 在 Android 上直接用 bun:ffi 调 Marvis APK 里的 `libqimei.so`（`UKInstanceGetDefault/Init/GetUSkey/FreeUskey`），不再发随机 uskey，解决 4100404 风控。

## 与上游的差异

- `src/marvis/qimei-lib.mjs` —— libqimei.so 的 gzip+base64 内嵌（来自 com.tencent.android.marvis 1.4.0，arm64），首次运行解压到插件 `native/libqimei.so`
- `src/marvis/beacon-android.mjs` —— bun:ffi 直连 UKInstance* 四个导出；诊断日志写 `/sdcard/Android/data/com.yetone.magpie/qimei.log`
- `src/marvis/fingerprint.mjs` —— `uskeyOf()` 加 Android 分支（macOS 之前）
- `src/hooks/loader.mjs` —— risk_blocked 报错附带 Android 诊断信息

## 诊断

出票失败时看日志：

```
cat /sdcard/Android/data/com.yetone.magpie/qimei.log
```

关键行：`dlopen ok` / `init rc=0` / `uskey ok len=N`。
报错也带 `（Android 出票诊断：…）` 后缀。

## 已知边界

- `UKInstanceGetUSkey` 参数无公开文档，`beacon-android.mjs` 里按 4 种组合试，崩了删对应行
- QIMEI init 是异步的，第一次取票可能为空
- appKey 沿用上游 Windows 版的 `0WIN06Y06DKV1IUQ`；不行换 dex 里的安卓候选 `0AND06Y3ZQ1G2QP2`
- 上游校验规则随官方客户端变化，随时可能再失效
