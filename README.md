# Lingbloom

> **Lingbloom · 个人英语训练器**
> 在《最终幻想》原画美学（天野喜孝水彩 × 深蓝银边菜单）的静谧星夜里，让词汇生根绽放。

![Platform](https://img.shields.io/badge/platform-Web%20%7C%20Android%207.0%2B-1a2352)
![FSRS](https://img.shields.io/badge/FSRS-ts--fsrs%20v5.4.2-5b7cfa)
![Vocab](https://img.shields.io/badge/core%20vocab-6%2C158-d4a359)
![Tests](https://img.shields.io/badge/tests-43%20unit%20%2B%2028%20e2e-8fbf9f)
![License](https://img.shields.io/badge/code%20license-MIT-blue)

Lingbloom 是一款**本地优先、单文件即可离线运行**的英语词汇与语言运用训练工具。它将 6,158 个核心考试词（四级 / 六级 / 考研）、词族词根与易混关系网络、FSRS v5.4.2 间隔重复算法、离线场景串词以及可选的 AI 批改/润色/答疑整合在一起，并提供纯 Web 页面与独立 Android APK 两种形态。

- **在线体验（网页版，无需安装）**：https://scntpnhagoq3.doubao.link/app/app_17mps728aka
- **安卓安装包**：仓库根目录 [`Lingbloom.apk`](./Lingbloom.apk)（Android 7.0 及以上）
- **单文件离线版**：仓库根目录 [`index.html`](./index.html)

---

## 界面预览

> 所有水彩夜景背景、卷轴浅金背景与应用图标均为本项目原创绘制素材（AI 辅助生成后本地化），UI 采用深蓝银边菜单与衬线大标题视觉语言；**不使用 Square Enix 官方图片或商标素材**。

| 深夜群青 · 练习主界面 | 关联记忆 · 词族 / 词根 / 易混 |
| :---: | :---: |
| ![练习主界面](docs/screenshots/01-practice-night.png) | ![关联记忆](docs/screenshots/09-assoc-memory-night.png) |

| 场景串词 · 离线短文生成 | Android 手机端 · 学习记录弹窗 |
| :---: | :---: |
| ![场景串词](docs/screenshots/11-scene-modal-night.png) | ![学习记录](docs/screenshots/14-study-record-mobile.png) |

更多截图（晨祷浅金主题、词库双布局、词条详情、听音场景、手机练习与词库视图）见 [`docs/screenshots/`](./docs/screenshots)。

---

## 目录

- [快速开始](#快速开始)
- [核心功能](#核心功能)
- [数据可靠性与学习记录（v2.1）](#数据可靠性与学习记录v21)
- [AI 功能（可选，默认关闭）](#ai-功能可选默认关闭)
- [本地开发与重新构建](#本地开发与重新构建)
- [Android APK 打包（无 Gradle）](#android-apk-打包无-gradle)
- [测试与质量验证](#测试与质量验证)
- [项目结构](#项目结构)
- [版权、许可与数据边界](#版权许可与数据边界)

---

## 快速开始

Lingbloom 支持三种使用方式，**三端的学习记录各自独立保存在本机**（详见下方「数据同步说明」）：

### 方式一：直接用浏览器打开网页版

直接访问上面的在线体验链接即可使用。所有学习进度只保存在你自己的浏览器本地，不上传到任何服务器。

- 同一浏览器、同一网址再次打开会自动恢复进度。
- **不同设备、不同浏览器、以及「本地文件」与「线上网址」之间的进度不会自动互通**。换设备前，请在练习页点击「学习记录」→「导出备份」保存 JSON 文件，再到新设备点「导入备份」恢复。

### 方式二：本地离线单文件 `index.html`

```bash
git clone https://github.com/hunterno-L/Lingbloom.git
cd Lingbloom
# 直接双击 index.html 用现代浏览器打开，或起一个静态服务器：
python -m http.server 8000
```

- 仓库已内置打包好的单文件 `index.html`（约 13.6 MB），**完整内联了全部 JS、CSS、FSRS 算法与词库/关系数据**，不依赖任何后端即可运行。
- 建议 **clone 完整仓库或下载 ZIP 后保留 `assets/` 目录**：两张水彩背景图通过 `assets/bg-night.jpg`、`assets/bg-parchment.jpg` 相对路径加载。
- 如果**只单独下载 `index.html`**（没有旁边的 `assets/` 文件夹），功能也完全不受影响，只是背景会自动优雅降级为纯色深夜群青渐变。
- 离线状态下：练习、词库、关联记忆、场景串词（离线模板）、拼写/听写/造句本地判定、TTS 语音合成（取决于系统自带语音包）全部可用；在线真人发音音频与 AI 接口需要联网。

### 方式三：安卓手机安装 `Lingbloom.apk`

1. 下载仓库根目录的 `Lingbloom.apk`（约 6.58 MB），发送到安卓手机并安装（要求 **Android 7.0 / API 24 及以上**，系统提示时允许「安装未知来源应用」）。
2. APK 内部已打包 `index.html`、两张背景图和原生桥接脚本，**完全离线可用**，无需联网加载网页。
3. 学习记录除了写入 `localStorage` 和 IndexedDB 外，还会**通过原生 Java 桥原子写入 App 私有目录备份文件**；即使 WebView 的网页存储被系统清理，下次冷启动也能自动恢复。
4. 数据导出会保存到系统的 `下载/Lingbloom/` 目录；也可以在系统分享面板直接分享备份 JSON。

> **关于覆盖安装与签名（重要）**
> - 从本仓库下载的 `Lingbloom.apk` 由作者的固定签名密钥签发；覆盖安装同签名的后续新版本（`versionCode` 更高）不会丢失学习数据。
> - **你自己 clone 源码后用 `android/build_apk.py` 编译出的 APK，会自动生成你自己的新签名密钥**，与本仓库提供的 `Lingbloom.apk` 签名不同。
> - 如果手机上已经装了本仓库发布的 `Lingbloom.apk`，直接安装自编译版会提示「签名冲突」。正确做法：先在 App 的「学习记录」里**导出备份 JSON** → 卸载旧 App（卸载会清空应用本地数据）→ 安装自编译 APK → 在「学习记录」里**导入备份**。
> - Android 包名保持为 `com.lexicon.trainer`（品牌名 Lingbloom 仅改显示名称），WebView 内的存储键为 `englishTrainer.v1`，以保证老版本平滑升级。

---

## 核心功能

采用 `index.html#/practice`（练习）与 `index.html#/vocab`（词库）**双页哈希架构**：词条详情、关联记忆、场景串词、学习记录等统一以弹窗层呈现，不抢占两个主页面，返回练习时原位恢复。

### 1. 词库与词义数据

| 指标 | 数量 | 说明 |
| --- | ---: | --- |
| 核心考试词总数 | **6,158** | 四级 4,858 / 六级 6,030 / 考研 4,900（三库交叉收录） |
| 英美音标 | 6,158（100%） | 英式 + 美式音标与发音入口 |
| 常用搭配 | 4,616 词（平均 3.28 条/词） | 附中文释义 |
| 真题例句 | 4,410 词 | 标注考试来源年份/卷别（如有） |
| 双语例句 | 6,049 词（平均 3.87 条/词） | 含 Tatoeba / ManyThings 精选 CC BY 句对 |
| 离线关系数据 | `data/relations.json` | 词根词缀构词、派生词族、同词根簇、近义与词典辨析、反义、易混词组、词形变化与场景槽位 |

### 2. 六种练习模式 × 六项独立能力（FSRS v5.4.2）

- **六项能力独立建卡调度**：看词识义、听音辨义、主动回忆、拼写、例句听写、造句。每张能力卡拥有独立的记忆稳定度（stability）、难度（difficulty）、下次到期时间（due）与复习次数。
- **六种练习模式**：
  1. **看词释义**：正面看英文、拼写自评或看英文例句遮挡释义回忆。
  2. **听音辨义**：听英美真人发音或本地语音合成，辨义后看词核对。
  3. **中译英回忆（主动回忆）**：看中文释义与搭配提示，主动回忆英文词。
  4. **拼写训练**：给出释义与音标提示输入拼写，支持逐字符/整体判定与错拼重练。
  5. **例句听写**：听例句音频，输入听到的句子或目标词。
  6. **造句练习**：根据目标词与提示用英文造句，支持本地规则初检 + 可选 AI 精细批改（详见 AI 章节）。
- **科学复习队列**：到期复习优先，新词按组（默认每组 30 项）推进；三档自评「不认识 / 模糊 / 认识」对应 FSRS 评分，支持快捷键（空格显示答案、`1/2/3` 评分、`P` 发音、`L` 例句朗读）。
- **滑卡复习**：可切换滑卡交互快速刷词。

### 3. 词库页（`#/vocab`）

- 列表 / 网格双视图，按范围（四级/六级/考研/全部）、掌握状态、收藏、拼写首字母等多维筛选与排序。
- 词条详情弹窗：完整档案（多词性释义、词形变化、搭配、真题/双语例句、助记与辨析），支持在线查词与手动编辑词条备注、标记「已掌握」或「收藏」。
- 支持从词库筛选结果直接发起专项练习，退出后回到词库原滚动位置。

### 4. 关联记忆与关联选词

- **关联记忆区**：翻开答案即可看到该词的构词拆解（词根/前缀/后缀）、母词与派生词族、同词根词簇、近义词、词典近义辨析组、反义词与易混词组，点击任意关联词即可弹出它的详情。
- **关联选词模式**：开启后系统围绕「支点词」（基础高频词或你当前选中的词）动态扩展出同族、同根、近义候选词组成专项小组，顶部实时显示已积累的「支点」数量与当前练习范围（可一键清除范围回到常规队列）。

### 5. 场景串词

- 覆盖软件开发、学术、出行、商业、日常生活等多类场景，由 `scripts/scene_defs.py` 维护角色槽位与句法模板。
- **离线即时生成连贯短文**：根据当前目标词（4–8 个）自动匹配槽位与英文词形变化（`ing` / `ed` / 复数形式来自 ECDICT 真实词形表），生成带中文对照的场景短文，不联网也能用。
- 支持：整段/逐句朗读、慢速朗读、**听音填词**、**中译英复述**（含中文提示与关键词检查）、逐句/整体自评（自评结果计入学习记录明细）。
- 一键「练同场景词」或「把这批词带去独立练」，无缝衔接 FSRS 队列；配置 AI 后可一键「AI 润色成短文」把生硬的模板句改写成自然连贯的段落。

---

## 数据可靠性与学习记录（v2.1）

v2.1（品牌升级为 Lingbloom）针对「手机切后台 / 锁屏 / 多标签页导致学习记录丢失」的问题重做了持久化层：

- **即时落盘与生命周期 flush**：评分后立即触发保存；同时监听 `pagehide`、`beforeunload`、`visibilitychange(hidden)` 与 `freeze`，在手机锁屏或 App 退到后台的瞬间强制写入，不依赖可能被系统冻结的防抖定时器。
- **三重存储镜像**：`localStorage`（主）+ IndexedDB（镜像）+ Android 原生私有文件 `AndroidFile.saveStateBackup`（镜像）。启动时会先做写入探测；若 `localStorage` 不可用（如隐私模式或配额异常），会自动回退到 IndexedDB 或原生备份恢复。
- **多标签页安全合并**：写入前先读取磁盘最新状态合并。按每张卡的 `lastReview` / 复习次数取新，`daily` 计数取当日最大值而非累加，`recentReviews` 按 ID 去重；通过 `_resetAt` 重置纪元（epoch）确保用户主动「清空学习进度」后，其它旧标签页不会把已删除进度复活写回。
- **错误可见**：存储写入失败不再静默吞错或笼统报「空间不足」，而是区分 `SecurityError`（浏览器/隐私策略阻止）、`QuotaExceededError`（空间满）等给出明确提示。
- **学习记录面板**（练习工具栏「学习记录」按钮）：
  - 今日概览：今日练习词数/人次、正确率、当前待复习数、连续学习天数。
  - 近 7 天 / 30 天练习柱状图与三档评分分布。
  - 最近复习明细（最多保留最近 500 条，支持按词查看）。
  - 数据管理：JSON 备份导出/导入（支持合并或覆盖策略）、重置学习进度（带**修复后的二次确认弹窗**，确认/取消均准确返回）。
  - 统计窗口：`daily` 日统计保留最近 90 天。
- **断点快照与继续上次练习**：中途退出时自动保存当前小组进度快照 `sessionSnap`，下次进入练习页顶部出现可关闭的「继续上次练习」提示条（默认仍开启新组，不强制打断新计划）。
- 确认弹窗 Bug 修复：`ui-kit.js` 的 `confirmDialog` 原先先触发 `close()` 再 `resolve(true)`，导致 `onClose` 回调先执行并把 Promise 解析成 `false`；现已改为先 `resolve` 再 `close`。

---

## AI 功能（可选，默认关闭）

不配置任何 API Key 也能完整使用所有核心功能。若需要 AI 批改造句、润色场景短文或答疑词条：

1. 点击右上角 **齿轮（设置）→ AI 接口**。
2. 选择服务商预设（支持任意 **OpenAI 兼容 `/v1/chat/completions` 接口**，如 DeepSeek、OpenAI、通义千问兼容模式等），填写 `Base URL`、模型名 `Model` 与 `API Key`。
3. 在造句、场景串词或词条详情中点击对应 AI 按钮。

- **Key 安全**：默认策略为「仅本次会话有效」——API Key 只保存在当前页面内存中，刷新页面即清空，不写入磁盘。AI 请求只在你主动点击按钮时发出，发送内容仅为你当前练习的单词/例句/你写的句子。
- **浏览器跨域（CORS）问题**：部分模型服务商不允许浏览器直接跨域请求。仓库内置了**纯 Python 标准库、零第三方依赖**的本地转发代理：

```bash
# 方式 A：不固定 Key，直接透传浏览器请求头里带的 Key（只监听 127.0.0.1，外网/局域网不可访问）
python scripts/ai_proxy.py --upstream https://api.deepseek.com/v1

# 方式 B：在本地代理侧固定 Key（此时网页里 Key 随便填，如 local）
python scripts/ai_proxy.py --upstream https://api.deepseek.com/v1 --key sk-你的Key
```

然后在设置的「AI 接口」中选择「本地代理（防浏览器跨域）」预设（`Base URL: http://127.0.0.1:8787/v1`）即可。Android APK 端若无法直接跨域，可在设置里填写局域网可达的自建兼容接口地址。

---

## 本地开发与重新构建

### 运行环境要求

- **Python 3.10+**（仅标准库即可打包与运行代理；词库重建需本地 `ecdict.csv`）
- **Node.js 18+**（运行核心逻辑单元测试与 E2E 测试，无需 npm install 任何运行时依赖）

### 修改源码后重新打包 `index.html`

源码位于 `src/`（原生 ES2017+ JS，无框架、无打包器依赖），词库与关系数据在 `data/`。修改后只需一条命令即可离线生成单文件：

```bash
python scripts/build_html.py
```

`build_html.py` 会依次内联：

1. `src/styles.css`
2. `src/vendor/ts-fsrs.umd.js`（官方 FSRS 库 v5.4.2，UMD 版）
3. `data/vocab_core.json` → `window.VOCAB_DATA`
4. `data/relations.json` → `window.REL_DATA`
5. `src/core.js` → `src/ui-kit.js` → `src/app.js`

### 重新生成词库与关系数据（可选，离线构建不需要此步）

仓库已经包含生成好的 `data/vocab_core.json` 和 `data/relations.json`。只有当你想更新词表或扩充场景模板时才需要重跑数据管线：

```bash
# 1. 从 ECDICT CSV 与公开词典接口生成 6,158 词库（含缓存，支持断点续跑）
python scripts/build_vocab.py all --cache-dir ./.cache_vocab --ecdict-csv /path/to/ecdict.csv

# 2. 离线构建词族 / 词根 / 易混 / 场景串词关系数据
python scripts/build_relations.py --ecdict-csv /path/to/ecdict.csv

# 3. 重新打包进 index.html
python scripts/build_html.py
```

> 提示：上面的 `.cache_vocab` 临时缓存目录请勿提交进仓库（可在运行后手动删除）。

---

## Android APK 打包（无 Gradle）

为了摆脱沉重的 Gradle 依赖并支持 **Windows 中文路径**（`aapt2` / `zipalign` 在中文命令行参数路径下会报错），项目使用 `android/build_apk.py` 直接驱动 Android SDK build-tools 完成构建。

### 前置依赖

1. **JDK 17 或更高版本**（已在 JDK 21 验证；需包含 `javac` 与 `keytool`）。
2. **Android SDK**：
   - `platforms;android-34`（提供 `android.jar`）
   - `build-tools;34.0.0` 或更高（提供 `aapt` / `aapt2` / `zipalign` / `lib/apksigner.jar`）
   - 可用 Android Studio 的 SDK Manager 安装，或用命令行 `sdkmanager` 安装。
3. **R8 8.3.37**：脚本会自动检测本地缓存（或从 Google Maven `dl.google.com` 下载官方 `r8-8.3.37.jar` 到 ASCII 缓存目录）。之所以不用 build-tools 34 自带的 R8 8.2，是因为它处理 JDK 21 编译出的 `MethodParameters(name_index=0)` 时会触发空指针异常（NPE）。

### 签名密钥与密码（安全设计）

**仓库不包含任何私钥（`.keystore`）或明文密码**，两者都已在 `.gitignore` 中被忽略。

密码解析优先级如下：

1. **环境变量**：`LEXICON_STORE_PASS`、`LEXICON_KEY_PASS`（可选，默认同 `storePassword`）、`LEXICON_KEY_ALIAS`（可选，默认 `lexicon`）。
2. **本地未跟踪配置文件** `android/keystore/keystore.local.json`：
   参考仓库内的模板 [`android/keystore/keystore.local.example.json`](./android/keystore/keystore.local.example.json)，复制一份改名为 `keystore.local.json` 并填入你自己的密码。
3. **首次自动初始化（最省心）**：
   在干净的 clone 目录里直接运行打包脚本时，如果既没配密码也没有 keystore 文件，脚本会**自动生成一个强随机密码**，写入本地 `android/keystore/keystore.local.json`，并用 `keytool` 生成新的 `android/keystore/lexicon.keystore`。之后每次重打包都会复用它们，保证你自己后续升级覆盖安装签名稳定。

> **请妥善保管你自己电脑上的 `android/keystore/` 目录！** 一旦丢失 `lexicon.keystore` 或忘记 `keystore.local.json` 里的密码，以后新编译的 APK 将无法直接覆盖你手机上已安装的旧版（需按上文「导出备份 → 卸载 → 安装新版 → 导入备份」迁移数据）。

### 一键打包

```bash
# 1. 先确保 index.html 是最新的
python scripts/build_html.py

# 2. 打包并签名 Lingbloom.apk（输出到项目根目录）
python android/build_apk.py
```

可选环境变量：

| 变量 | 默认值 / 回退 | 说明 |
| --- | --- | --- |
| `LEXICON_ANDROID_SDK` | `ANDROID_SDK_ROOT` / `ANDROID_HOME` / 常见默认安装目录 | Android SDK 根目录 |
| `JAVA_HOME` | 系统 `JAVA_HOME` 或 `~/.jdks/ms-21.0.10` 或 `PATH` 上的 `javac` | JDK 根目录 |
| `LEXICON_KEYSTORE` | `android/keystore/lexicon.keystore` | 自定义 keystore 文件路径 |
| `LEXICON_APK_STAGE` | 系统临时目录下的 `lexicon_apk_build`（纯 ASCII 路径） | 原生工具链中间文件暂存目录 |

构建流程：在纯 ASCII 暂存目录里完成 `aapt2 compile` → `aapt2 link` → `javac --release 8`（Java 源码也复制到 ASCII 目录编译）→ 官方 R8 8.3.37 `D8` dex → `aapt add` 注入 `classes.dex` → `zipalign -p 4` → `apksigner`（v2 + v3 签名方案）→ 签名校验与对齐校验 → 复制回根目录 `Lingbloom.apk`。

Android 原生壳与桥接亮点（源码位于 `android/app/src/main/`）：

- 深色全屏沉浸式 WebView（延续深夜群青视觉，无浏览器地址栏与滚动条）。
- `AndroidFile` 桥：`saveStateBackup` 先写 `.tmp` 再原子重命名替换正式备份文件，`readStateBackup` 读取备份；`onPause` 生命周期触发时通知 JS 立即 flush 学习状态。
- 原生导出备份 JSON 到公共下载目录 `下载/Lingbloom/` 并支持系统分享。
- TTS 桥优先调用系统原生语音引擎，不支持时回退 Web Speech API。

---

## 测试与质量验证

```bash
# 1. 核心逻辑单元测试（Node 内置 test runner，零外部依赖，43 个测试）
node --test tests/core.test.js

# 2. 端到端测试（28 组场景，含持久化/合并/断点/多标签页/AI Mock 等）
# 需要先安装 playwright-core（例如 npm install --no-save playwright-core）
# 默认使用 Windows Edge，可通过环境变量 EDGE_PATH 指定浏览器可执行文件路径
node tests/e2e.mjs

# 3. APK 原生桥接契约测试：直接从签名后的 Lingbloom.apk 解包 assets/index.html 与桥接脚本
# 用 Playwright + 模拟 @JavascriptInterface 验证桥接口、私有备份读写与恢复
# 同样需安装 playwright-core 与 Python（用 zipfile 解包）
node android/verify_bridge.mjs
```

可选环境变量：

- `PLAYWRIGHT_CORE_PATH`：当 `playwright-core` 不在默认 `node_modules` 解析路径时，指定其模块绝对路径。
- `EDGE_PATH`：指定 Chromium 系浏览器可执行文件路径（默认 Windows 的 Microsoft Edge）。
- `PYTHON_EXE`：指定 Python 可执行文件路径（默认 `python`）。

测试不依赖任何真实 AI API Key：E2E 内置本地 OpenAI 兼容 Mock 服务，并真实启动 `scripts/ai_proxy.py` 验证 CORS 头、鉴权头透传与前端渲染链路。运行 E2E 会顺带刷新 `docs/screenshots/` 下的界面截图。

---

## 项目结构

```text
Lingbloom/
├── index.html                 # 单文件离线版（由 build_html.py 生成，内联全部代码与词库）
├── Lingbloom.apk              # 已签名的 Android 安装包（label: Lingbloom, v2.1.0）
├── README.md                  # 本文件
├── LICENSE                    # 原创代码 MIT 许可证（含适用范围说明）
├── assets/                    # 原创水彩背景图（深夜群青 / 晨祷羊皮卷）
│   ├── bg-night.jpg
│   └── bg-parchment.jpg
├── src/                       # 模块化前端源码（无框架原生 JS）
│   ├── core.js                # FSRS 调度、词库状态、关联选词引擎、场景生成与统计合并核心
│   ├── ui-kit.js              # 弹窗、Toast、确认对话框等基础 UI 组件
│   ├── app.js                 # 页面路由、练习/词库/场景/学习记录视图、持久化与 AI 调用
│   ├── styles.css             # 深夜群青 / 晨祷浅金双主题与响应式样式
│   └── vendor/                # ts-fsrs 官方 UMD 库
├── data/
│   ├── vocab_core.json        # 6,158 核心词库数据
│   ├── relations.json         # 词族/词根/辨析/易混/场景离线关系数据
│   └── manifest.json          # 词库字段覆盖统计清单
├── scripts/
│   ├── build_html.py          # 将 src/ 与 data/ 离线打包为单文件 index.html
│   ├── build_vocab.py         # 可复现词库抓取与整理管线（ECDICT + 词典 + Tatoeba）
│   ├── build_relations.py     # 离线词族/词根/易混关系构建
│   ├── scene_defs.py          # 场景串词角色槽位与句法模板定义
│   └── ai_proxy.py            # 零依赖本地 CORS 转发代理（仅监听 127.0.0.1）
├── tests/
│   ├── core.test.js           # 43 项核心单元测试
│   └── e2e.mjs                # 28 组 Playwright 端到端测试
├── android/                   # 无 Gradle 原生 WebView 壳与打包工具链
│   ├── build_apk.py           # 直接调用 build-tools 打包签名（ASCII 暂存）
│   ├── verify_bridge.mjs      # APK 解包与原生桥契约验证
│   ├── icon-src.png           # 应用图标原创原图
│   ├── keystore/
│   │   └── keystore.local.example.json  # 签名密码配置模板（真实密码文件不入库）
│   └── app/src/main/
│       ├── AndroidManifest.xml
│       ├── java/com/lexicon/trainer/...  # MainActivity、AndroidFile 原生桥
│       ├── assets/android-bridge.js      # 注入到 WebView 的原生能力适配层
│       └── res/                          # 图标资源、mipmap 与 strings.xml（app_name=Lingbloom）
└── docs/
    ├── DEV_PROGRESS.md        # 开发历程与版本变更记录
    ├── THIRD_PARTY_NOTICES.md # 第三方组件与数据版权/来源声明
    ├── LICENSE-ECDICT.txt
    ├── LICENSE-TS-FSRS.txt
    └── screenshots/           # 各功能与移动端验收截图
```

---

## 版权、许可与数据边界

请务必区分**代码授权**与**词典数据版权**：

1. **原创代码**：本项目的应用源码（`src/`、`scripts/`、`android/`、`tests/` 中的应用逻辑与测试代码）采用 [MIT License](./LICENSE) 开源。
2. **第三方开源组件与基础数据**：
   - **ECDICT**（`ecdict.csv` 主词表与考试标签）：MIT License（见 `docs/LICENSE-ECDICT.txt`）。
   - **ts-fsrs**（FSRS 记忆算法实现，v5.4.2）：MIT License（见 `docs/LICENSE-TS-FSRS.txt`）。
   - **Tatoeba / ManyThings 句对**：CC BY 2.0 FR，数据中逐句保留原作者/来源署名信息。
   - 完整声明见 [`docs/THIRD_PARTY_NOTICES.md`](./docs/THIRD_PARTY_NOTICES.md)。
3. **商业词典释义、搭配与例句**：词库中的精简中文释义、搭配与部分真题/词典例句整理自公开词典接口（如有道词典 Web JSON），**相关释义文本的版权归原词典平台所有**，不随本仓库的 MIT 许可证授权。本仓库中包含词库数据的文件（`data/vocab_core.json`、`index.html`、`Lingbloom.apk`）**仅供个人学习、研究与技术交流使用，请勿用于商业用途，也不要直接打包进商业产品或付费课程中分发**。如果你要基于此框架开发商业产品，请使用纯 ECDICT（MIT）等开放授权数据源重新生成词库。
4. **视觉与商标声明**：Lingbloom 的背景水彩画、晶石图标与界面代码均为本项目原创，灵感来源于经典 JRPG 美术风格，与 Square Enix、《最终幻想》（Final Fantasy）官方无任何隶属或授权关系。
5. **隐私声明**：所有学习进度默认仅保存在你的浏览器或 Android App 私有目录中；作者没有任何远程服务器收集你的学习记录。只有当你主动配置并点击 AI 功能时，相关单词与句子才会发送给你自己填写的第三方模型接口。
