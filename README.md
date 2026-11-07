# Folia-fnos

把 [Folia](https://github.com/chthollyphile/folia-major)（AGPL-3.0，全屏歌词音乐播放器）打包成**飞牛 OS（fnOS）可直接安装的 FPK**。
本仓库只放打包工程和 CI：前端在 GitHub Actions 里编译，安装包也在 Actions 里产出，NAS 只负责安装和运行。

---

## 目录

```
.
├── .github/workflows/build.yml   一次跑完：编译前端 → 发 Release → 打 FPK → 发 Release
└── fpk/                          FPK 工程（飞牛应用源码）
    ├── manifest                  应用清单：appname=folia、版本、依赖 nodejs_v24
    ├── cmd/                      生命周期脚本（main / install / upgrade / uninstall）
    ├── config/                   privilege（root 运行）/ resource
    ├── ui/config                 两个桌面入口（播放器 + 管理器），gatewaySocket 指向 app.sock
    ├── ICON.PNG / ICON_256.PNG   应用图标
    ├── build-fpk.sh              打包脚本：app.tgz → checksum → folia.fpk
    └── app/
        ├── server/               网关：路由 / 反代 / 媒体代理 / 管理器 API
        ├── api/  shared/         官方 AI 与歌词分词处理函数
        └── package.json          三个音源 API 模块依赖（CI 装到 app/node_modules）
```

不提交的构建产物：`app/node_modules`、`app/webui`、`app.tgz`、`release/` —— 全部由 CI 生成。

---

## 用 GitHub Actions 出包

`Actions → build-folia → Run workflow`：

| 输入 | 说明 | 默认 |
|---|---|---|
| `tag` | 上游 tag，如 `v0.7.26` | `v0.7.26` |
| `base` | 前端资源前缀 | `/app/folia/webui/` |
| `build_fpk` | 同时打 FPK 安装包 | ✅ |

流程：

1. **job webui** —— 下载上游源码 → `npm install`（带 `--allow-remote=all`，上游 `.npmrc` 把 GitHub tarball 依赖禁了）→ `vite build` → 产出 `folia-webui-<tag>.tar.gz` + `.sha256` → Release **`Folia-<tag>`**
2. **job fpk** —— 把上一步的 dist 塞进 `fpk/app/webui` → 装音源依赖 → `build-fpk.sh` → Release **`folia-<版本>`**（版本取自 `fpk/manifest`）

跑一次约 2~3 分钟。

## Releases 约定

| Tag | 资产 | 用途 |
|---|---|---|
| `Folia-<上游 tag>` | `folia-webui-<tag>.tar.gz`（约 12 MB）+ `.sha256` | NAS 管理器「GitHub 预构建 → 下载并切换」，只换前端，不重装应用 |
| `folia-<应用版本>` | `folia.fpk` + `.sha256` | 飞牛安装包，应用中心手动安装 / `appcenter-cli install-fpk` |

---

## 在飞牛 NAS 上使用

### 安装 FPK

应用中心 → 手动安装 → 选 `folia.fpk`；或命令行：

```bash
appcenter-cli uninstall folia            # 升级时数据目录 /vol1/@appdata/folia 会保留
appcenter-cli install-fpk folia.fpk -v 1
```

装好后桌面出现两个图标：

- **Folia** → `/app/folia/webui/`，内嵌播放器
- **Folia 管理器** → `/app/folia/`，概览 / 音源与登录 / 更新与构建 / 运行日志 / 应用设置

### 让管理器直接从本仓库更新前端

1. 建一个 PAT（classic，勾 `repo`；仓库公开则不需要）
2. 管理器 → 应用设置 → **GitHub 预构建**：填 `Full-Sui/Folia-fnos` + token
3. 更新与构建 → 选 `Folia-v0.7.26` → **下载并切换**

下载会校验 sha256 和资源前缀，切换后可随时回滚到历史版本。

---

## 本地构建

```bash
cd fpk
./build-fpk.sh          # 产物：../release/folia.fpk
```

需要 Node.js 24（`nodejs_v24`）。首次要先准备负载：

```bash
cp -a /path/to/built/webui fpk/app/webui
cd fpk/app && npm install --omit=dev --allow-remote=all
```

## 版本号规则

应用版本在 `fpk/manifest`，小版本号最大 99：

```
1.2.81 → 1.2.82 → … → 1.2.99 → 1.3.0 → 1.3.1 → …
```

改完版本号直接跑 workflow，Release tag 会自动变成 `folia-<新版本>`。

---

## 运行期说明

| 项 | 位置 |
|---|---|
| 网关前缀 | `/app/folia`（飞牛 nginx → unix socket `app.sock`） |
| 安装目录 | `/vol1/@appcenter/folia` |
| 数据目录 | `/vol1/@appdata/folia`：cookie、`config.json`、`frontend/`、`cache/`、`logs/` |
| 依赖应用 | `nodejs_v24` |

FPK 内不含任何账号或密钥，换机器安装是干净状态；登录态与 AI 配置只在数据目录里，手册里有导出/导入。

## 许可

本仓库的打包工程由 [Folia](https://github.com/chthollyphile/folia-major)（AGPL-3.0）派生，遵循 AGPL-3.0。
上游代码版权归 Folia 作者所有。
