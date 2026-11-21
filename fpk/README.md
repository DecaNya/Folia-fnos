# Folia NAS 版（fpk 工程）

把 [Folia](https://github.com/chthollyphile/folia-major) 打包成飞牛 OS 可直接安装的 FPK，走飞牛网关，所有资源在 NAS 端加载。

产物：`../release/folia.fpk`（约 35 MB）

## 应用形态

| 项 | 值 |
|---|---|
| appname | `folia`（开发者 folia / 发布者 拾年） |
| 显示名 | Folia |
| 版本 | 1.3.17（内置前端 v0.7.21） |
| 网关前缀 | `/app/folia` |
| socket | `/vol1/@appcenter/folia/app.sock` |
| 安装目录 | `/vol1/@appcenter/folia` |
| 数据目录 | `/vol1/@appdata/folia` |
| 依赖 | `nodejs_v24` |

两个桌面图标：

- **Folia** → `/app/folia/webui/`，内嵌播放器
- **Folia 管理器** → `/app/folia/`，左侧导航分页（概览 / 音源与登录 / 更新与构建 / 运行日志 / 应用设置），
  概览页有应用卡片 + 五项运行状态（运行状态 / 运行时间 / PID / CPU / 内存）+ 运行控制；「进入 Folia」在新标签页打开播放器

## 字体

管理器自带字体，不依赖客户端装了什么：

| 字体 | 用途 | 体积 | 许可 |
|---|---|---|---|
| Inter（可变字重） | 拉丁字母、数字 | 46 KB | OFL |
| Noto Sans SC 子集 | 中文（GB2312 一级 + 界面上出现的字，共 3896 个） | 965 KB | OFL |

日志框仍用系统等宽字体（`ui-monospace`），因为要按列对齐。字体文件在 `app/server/public/fonts/`，
用户内容里出现生僻字会自动回退到系统字体。

选型时对比过 MiSans（子集 1.4 MB，几何硬朗）与 HarmonyOS Sans SC（3 字重 1.5 MB，标题更有力），
最终保持 Noto Sans SC：体积最小、OFL 许可最干净、小字最稳。对比截图留在 `previews/font-3way.png`。

## 架构

```
浏览器 / 飞牛桌面 iframe
        │  HTTPS 5667 · /app/folia/*
        ▼
fnOS trim_http_cgi（鉴权、注入登录态）
        │  unix socket
        ▼
app.sock ── server/index.mjs（Node 24，单进程）
             ├── /                 管理器页面（public/）
             ├── /webui/*          Folia 前端（内置或 NAS 上构建的版本）
             ├── /api/manager/*    管理器 API（密码、状态、更新、登录、AI、日志）
             ├── /api/*            官方 Vercel 处理函数（主题生成 / 分词 / 歌词代理）
             ├── /proxy/media     封面与音频经 NAS 转发（白名单 + Range + 磁盘缓存）
             ├── /netease/*  ─┐
             ├── /kugou/*     ├─ 反代到本机子进程（127.0.0.1:391xx），注入全局 cookie
             └── /qq/*      ─┘
```

三个音源后端由 `lib/sources.mjs` 拉起子进程，随机挑一个空闲回环端口，只监听 `127.0.0.1`：

| 音源 | 包 | 登录态存放 |
|---|---|---|
| 网易云 | `@neteasecloudmusicapienhanced/api` 4.41.1 | `netease_cookie.txt`（由网关注入每个请求） |
| 酷狗 | `kugoumusicapi` 1.6.0 | `kugou_cookie.txt` |
| QQ 音乐 | `@yakult-green-tea/qq-music-api` 3.3.3 | `qq_cookie.txt` + `qq-session.enc` |

`upstream.mjs` 会把响应里 `*.music.126.net`、`*.gtimg.cn`、`*.kugou.com` 等 CDN 直链改写成 `/app/folia/proxy/media?url=…`，浏览器只连 NAS。

## 安装

应用中心 → 手动安装 → 选 `Folia-fnos/release/folia.fpk`；或：

```bash
appcenter-cli install-fpk Folia-fnos/release/folia.fpk -v 1
```

首次安装会自动从旧「Folia 网关」（`/vol1/@appdata/foliagateway`）迁移网易云 Cookie 和 AI 配置（只补缺，不覆盖已有设置）。

> CLI 的 `install-fpk` 对已安装的同名应用会直接跳过（「is installed」）。升级先 `appcenter-cli uninstall folia` 再装，数据目录 `/vol1/@appdata/folia` 会被保留；应用中心界面里升级则走正常 upgrade 流程。

## 换一台 NAS 安装

安装包里**只有程序**（网关、前端、三个音源模块、图标），没有任何账号或密钥：

- 登录态（网易云 / QQ / 酷狗 cookie）、AI Key、管理密码、构建出的前端、日志与缓存，全部在运行期写进
  `/vol1/@appdata/folia`，不进 FPK。
- 唯一会自动搬运的场景：目标机器上存在旧应用 `/vol1/@appdata/foliagateway` 时，`install_callback` 会把它的
  网易云 cookie 和 AI 配置迁过来（没有就跳过）。
- 想把配置带过去：旧机「应用设置 → 导出配置」，新机导入。注意这个 JSON **包含登录态与 AI Key**，不要外传。
- 新机首次进入是干净的：需要重新扫码登录音源、重新填 AI 接口；前端用包里内置的 v0.7.21，想升级在管理器里构建。

## 首次使用

1. 打开「Folia 管理器」。默认**没有管理密码**（飞牛网关本身已要求登录）；需要时在「应用设置 → 数据与安全」里勾选「启用管理密码」。
2. **音源登录**：网易云 / QQ / 酷狗分别扫码。登录态存在 NAS 上，所有浏览器、所有设备共享。
   - 网易云被风控时，可用「用 Cookie 登录」直接粘贴 `MUSIC_U=…`。
3. **AI 配置**：填 OpenAI 兼容地址、模型、Key（温度、调用代理可选）。点「测试连接」验证；保存后立即生效，不用重建前端。
4. **网络**：构建时代理与 npm 源。NAS 直连 GitHub 慢时填代理（如 `http://10.31.0.3:7897`）。

## 更新前端

管理器 → 更新与构建 → 检查更新（GitHub tag 列表）→ 选版本 → 开始构建。

流程：下载源码（代理 → 直连 → `gh-proxy.com` 镜像依次尝试）→ 解包 → `npm install`（依赖目录跨版本复用）→ `vite build --base=/app/folia/webui/` → 校验产物里的资源前缀 → 装进 `frontend/versions/<tag>-<时间>/` → 原子切换。

- 首次构建实测约 2 分钟（16 核机器），之后走缓存明显更快。
- 保留最近 3 个版本，可一键回滚。
- 构建只换前端；三个音源 API 和后端处理函数随 FPK，换它们要重打包。

## 目录

```
folia/
├── app/                     打包进 app.tgz 的负载
│   ├── server/              网关（index.mjs + lib/*.mjs + public/ 管理器页面）
│   ├── api/ shared/         仓库自带的 Vercel 处理函数与依赖
│   ├── webui/               内置前端（v0.7.21，base=/app/folia/webui/）
│   ├── node_modules/        三个音源 API + express（--omit=dev）
│   └── ui/                  桌面图标资源（打包时从 fpk 根目录复制）
├── cmd/                     生命周期脚本（common 里是全部逻辑）
├── config/                  privilege（root）、resource
├── ui/                      两个桌面入口定义、图标
├── manifest
├── build-fpk.sh
└── build/runtime/           运行时的独立依赖工程（npm install --omit=dev）
```

## 排错

| 现象 | 处理 |
|---|---|
| 图标点了空白 | 看 `/vol1/@appdata/folia/info.log`；确认 `app.sock` 存在、`appcenter-cli status folia` 是 running |
| 某个音源不可用 | 管理器 → 概览 → 音源进程「重启」；日志里看该音源子进程输出 |
| 忘记管理密码 | 删 `/vol1/@appdata/folia/auth.json`，重启应用，重新设置（或先关掉密码保护） |
| 更新构建失败 | 管理器 → 运行日志（筛选 error）；常见原因是 GitHub/npm 不通，去「网络」填代理 |
| 想退回内置前端 | 管理器 → 更新与构建 → 回滚；或删 `/vol1/@appdata/folia/frontend/index.json` 后重启 |

## 安全

- 管理密码默认关闭；开启后用 scrypt 存 `auth.json`（600），会话是 HMAC 签名的时间戳，默认 30 天。
- 音源登录态存在 `netease_cookie.txt` / `qq_cookie.txt` / `kugou_cookie.txt` / `qq-session.enc`，权限 600。
- 日志落盘前统一脱敏：`cookie=`、`MUSIC_U`、`qqmusic_*`、`token`、`sk-*` 等一律替换成 `***`。
- 媒体代理有域名白名单（只放行网易云 / QQ / 酷狗的 CDN 后缀），不做任意 URL 转发。
- 媒体按文件头嗅探真实类型再回 `Content-Type`，并带 `Access-Control-Allow-Origin: *`；静态资源才加 `nosniff`，
  否则上游把 PNG 标成 jpeg 时封面会被浏览器拒渲染。

## 已知限制

- 内置前端固定 v0.7.21；上游接口大改时需要重打包后端。
- 本地音乐仍是浏览器选目录（File System Access API），内嵌窗口里可能被拦，点管理器里的「进入 Folia」在新标签页用。
- Spotify / YouTube Music 未内置（需要各自 OAuth/Cookie，工作量和稳定性都不划算）。
- AGPL-3.0：Folia 本身是 AGPL，二次分发要遵守。
