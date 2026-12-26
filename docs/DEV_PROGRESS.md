# 开发与验收记录（最终版）

> 本文件早期用于记录中途开发进度，现已更新为最终交付时的真实状态与验收清单。

## 一、交付状态

- 产物入口：`index.html`（由 `python scripts/build_html.py` 从 `src/`、`data/vocab_core.json`、`data/relations.json`、`src/vendor/ts-fsrs.umd.js` 内联打包生成）。
- 体积：约 13.57 MB（远低于单文件 ≤ 20 MiB 的发布上限）。
- 背景素材：`assets/bg-night.jpg`（星夜遗迹·深群青水彩）、`assets/bg-parchment.jpg`（晨曦卷轴·浅色水彩），均为原创 AI 绘制素材，通过 CSS `url("assets/...")` 相对引用；既可在本地 `file://` 直接打开时正常显示，也支持 `lark-cli apps +deploy` 自动爬取打包上线，CSS 内另附纯渐变兜底。
- 内置词库：6,158 词（四级、六级、考研并集），位置数组紧凑编码。
  - 音标覆盖率：100%（6,158 / 6,158）
  - 含例句词条：99.66%（6,137 / 6,158）
  - 含双语例句词条：98.23%（6,049 / 6,158）
  - 含考试真题参考例句词条：4,410；含常用搭配词条：4,616（平均约 3.28 个搭配）
  - 数据来源与许可详见 `THIRD_PARTY_NOTICES.md`；词典释义与搭配仅供本人个人学习使用。

## 二、视觉与架构约束落实

- 严格只有两个页面：`#/practice`（练习）与 `#/vocab`（词库），hash 守卫自动将其他 hash 归位。
- 设置、词条详情、添加/导入/导出、快捷键帮助均通过弹窗打开，不改变路由 hash，支持 `Esc` 与遮罩点击关闭。
- AI 仅三种就地能力：生成例句（一键加入词库持久化）、批改句子（评分/错因/地道改写/建议自评）、解释疑问（预设问题 + 自由提问），无独立 AI 聊天页。
- 无打卡、等级、成就、排行榜或独立统计页；FSRS 记忆调度、收藏、自定义词表、词条修正与学习记录全部保存在浏览器 `localStorage`（`englishTrainer.v1`）。
- 视觉采用天野喜孝水彩薄染与留白气质的原创水彩底图，叠加经典 FF 菜单深蓝渐变面板、银白双细线、内描边、菱形光标与衬线标题；未使用任何官方原画扫描、角色立绘、Logo 或游戏音频。

## 三、最终测试结论（全部通过）

1. `node --test tests/core.test.js`：**27 / 27 通过**。
2. `tests/e2e.mjs`（Playwright Core + 本机 Edge，13 组端到端场景）：**13 / 13 通过**，全程未捕获 JS 异常（`pageerror`）为 **0**。
   - 场景 1：双页路由、历史前进后退、非法 hash 归位、设置弹窗化与 Esc 关闭。
   - 场景 2：6 种练习模式逐一手动作答与评级；同一词不同能力独立记录 `skills` 熟练度；听音辨义未翻面不露拼写；键盘快捷键验证。
   - 场景 3：AI 直连 Mock 接口测试连接成功，默认会话级 Key 不写入 `localStorage`；401 响应给出中文错误说明。
   - 场景 4：详情弹窗 6 行能力表、自定义标签、AI 生成例句「加入词库」按钮态与持久化、AI 批改渲染、AI 答疑预设 chip 与对比速览。
   - 场景 5：真实启动 `scripts/ai_proxy.py` 转发浏览器跨域请求（含 OPTIONS 预检与 `--key` 鉴权注入）。
   - 场景 6：详情页单项能力「专练」跳转、当前词排首题、退出专练恢复原先混合模式与范围栏同步刷新。
   - 场景 7：词库六个标签页、表头结构、搜索与「/」快捷键、星标收藏与收藏页、手动添加同名不同大小写自动合并去重并合并释义。
   - 场景 8：批量导入自动合并重复行与跳过异常行、新建并归入自定义词表、词表筛选与「▶」一键练习、多选批量收藏。
   - 场景 9：导出 CSV（验证 UTF-8 BOM 与当前筛选词条）与完整备份 JSON（验证默认不含 API Key）。
   - 场景 10：页面刷新后 FSRS 进度、收藏、自定义词表、合并词条完整保留。
   - 场景 11：`file://` 协议直接打开 `index.html` 正常加载 6,158 词并完成翻面作答。
   - 场景 12：深夜蓝与晨曦羊皮纸双主题截图、桌面与 390px 手机视口无页面级横向溢出（截图保存在 `docs/screenshots/`）。
   - 场景 13：全流程 `pageerror` 为 0。

## 四、测试中发现并已修复的关键问题

- 词典接口反爬投毒数据（头词被替换为其他生僻词、嵌套无 `tran` 字段结构、反爬水印标记）：已建立严格校验函数并隔离 370 个异常缓存，最终 JSON 零残留。
- `highlightTarget` 未从 `UIKit` 解构导致翻面渲染抛错：已补齐解构，并做全 AST 未声明标识符静态扫描确认 0 残留。
- 练习栏（`backdrop-filter` 层叠上下文）内下拉菜单被下方闪卡遮挡：为 `.practice-bar` 增加 `z-index: 40`。
- 弹窗 40ms 定时自动聚焦会抢占已聚焦的输入框：改为「焦点不在弹窗内才聚焦」并在关弹窗时清除定时器。
- 详情页 AI 例句点击「加入词库」后全量 `rerender` 导致按钮「已加入词库 ✓」状态被销毁：改为只局部刷新上方例句列表。
- 未配 Key 点 AI 批改时本地对照备用按钮被异步错误面板覆盖：改为直接常驻渲染本地对照与前往设置双按钮。
- 练习栏模式下拉与锁定范围标签在「专练 / 退出专练 / 恢复按词库练习」后显示滞后：改为原位同步标签、勾选框与范围胶囊，不替换模式下拉节点以免收起下拉。


---

## 五、v2 增量：关联记忆、关联选词与场景串词（本轮交付）

### 1. 交付内容

- **P0 关联记忆**：练习卡翻面区与词条详情弹窗新增可折叠「关联记忆」组件（`▶ 关联记忆` / `▼ 关联记忆`），行含构词（箭头后取词条真实中文义）、词族（标「母词」金标、母词优先）、同词根（标词根与中文义，不与词族重复堆砌）、近义/辨析（「辨析」角标 + 可展开词典辨析原文）、反义、易混（一句话辨析 + 对比例句 + 「练这组」按钮）、场景标签（点击直达对应场景的场景串词弹窗）。已掌握熟词显示绿点 `.is-anchor` 支点标记；关联词点击叠加详情弹窗，`Esc` 逐层返回，绝不自动塞入当前练习队列。翻面区原「词形与近义词」改为「词形与助记」，近义词统一归入关联记忆区避免重复。
- **P0 关联选词**：练习栏新增「关联选词：开/关」开关与「支点管理」弹窗（搜索勾选 / 批量粘贴 / 收藏词一键加入 / 自动识别熟词预览 / 「按支点换一组」）。`Core.computeAnchorSet` 从 `recog` 熟练度与综合熟练度 + `knownAnchors` 计算支点集合。`planSession` 只在 `tier 2` 新词层按 `assocMap` 加权、扩充强关联新词候选窗、限制同词根最多 3 次扎堆，并对陌生近义词在最近 4 个题位窗口内分散；`tier 0/1` 复习层完全不受影响。`startSession` 对标准考试词库少量补入与支点强关联（分数 ≥6、词频 ≤8000）的扩展派生词（如认识 `develop` 带出 `development`/`developer`）。`shouldShowAnchorHint` 仅在 `reviews === 0` 且开关开启时显示：`recog` 直显「支点联想：借你已认识的 xxx 来记」，其它模式给可点开小按钮防剧透；`reviews > 0` 复习题无提示。扩展词（12,687 个）只进 `store.byKey`，不进默认 `store.all`；在词库页被搜索命中、收藏、练过或属于当前自定义词表时可检索展示，词库页搜索 `develop` 可直接查看与标支点。
- **P1 场景串词**：练习栏「场景串词」弹窗（非路由页），10 个场景、30 个模板骨架，每模板 4–5 个纯语义角色槽位 + 角色专属中文义映射，多出的目标词用词性匹配的原创桥接句自然织入，共生成 5–8 个目标词连贯英文短文 + 中文翻译。打开即离线即时生成，无需 Key 不报错；`AI 润色成短文` 仅复用 `AIClient.call('example', { sceneWords, sceneName, ... })` 通道（复用现有 JSON 解析），无 Key 时温和提示并保留离线短文。三种就地训练：朗读短文（整段队列定时推进 + 当前句高亮 + 停止 / 单句朗读 / 慢速）、听音填词（按 `sentWords` 逐句精确挖空，避免误挖桥接词 `built` 等；核对、英美变体兼容、数字键不误触全局快捷键）、中译英复述（看中文 + 可选目标词提示 + 相似度/diff + 原文对照 + 自评 1/2/3 写入全部目标词 `produce` FSRS 排程）。「把这批词带去独立练」锁定目标词跳回 `#/practice` 打乱独立练（`P.pinnedKeys` 非空时强制关闭关联选词与支点提示）。

### 2. 数据管线（纯离线）

- 本地 ECDICT CSV 生成 `data/relations.json`（3.41 MB）：`extra` 12,687 词、`morph` 3,245 词构词条目、`roots` 143 簇、`fam` 13,441 词（`kind=1` 母词）、`syn`/`disc`/`ant`（387 对）/`conf`（88 组，全部带一句话辨析 `tip`）、`scenes`（10 场景 30 模板）、`sceneOf`、`wf`（`[ing, ed, pl]`）、`rolePos` 与 `bridges`。
- 清洗与硬断言：ECDICT 释义里字面两字符 `\n` 统一清洗；`PURE_PREFIXES` 拦截 `con/com/pre` 等纯前缀当母词；`BAD_AUTO_FAM` 过滤 `consider↔considerate`、`act→actual` 等语义偏移词对；`mn` 推导母词须与实际词条中文释义无冲突（`portion` 不再错认 `port（港口）` 为母词，只保留构词展示 `port（部分，比率） + ion → ...`）；每个场景模板的槽位角色不重复、`{i}` 与 `{i:词形}` 在 `en` 中各恰好一次、`{i}` 在 `zh` 中恰好一次，写文件前全部通过断言。

### 3. 本轮测试结论（全部通过）

- `node --test tests/core.test.js`：**39 / 39 通过**（27 旧 + 12 新）。
- AST 未声明标识符扫描：`app.js` **0 处未声明引用**（`core.js` 仅 UMD `module/require` 条件分支提示，与 v1 相同）。
- `node tests/e2e.mjs`：**20 / 20 通过**，全程 `pageerror = 0`。新增通过场景：
  - 场景 11：翻面与详情关联记忆折叠展开、`prediction` 词族 `predict` 母词标、点击叠加第二层弹窗 Esc 只关最上层、`affect` 易混「练这组」锁定范围练习。
  - 场景 12：支点管理弹窗粘贴与搜索加支点、`knownAnchors` 立即落 `localStorage`、详情支点按钮切换、已掌握支点词 `.is-anchor` 绿标。
  - 场景 13：关联选词开关文本与 `localStorage` 双向持久化、`develop` 在 `store.byKey` 且为 `ext` 但不进 `store.all`、有/无支点打分差异、词库页搜索 `develop` 打开详情看词族。
  - 场景 14：支点提示只在初次学习出现——`recog` 直显文字无按钮、`zh2en` 点击按钮才展开防剧透、`reviews = 2` 复习题完全无提示。
  - 场景 15：场景串词离线弹窗即开即出（5–8 词、无 `{` 残留、带中文）、切换场景与换一组、整段朗读高亮与停止、听音填词全错→全对核对、输入框内按 `3` 不触发全局自评。
  - 场景 16：无 Key 点 AI 润色显示提示且保留离线短文、中译英复述对照与自评 `3` 写入本批全部词 `produce.reviews`、「带去独立练」跳转 `#/practice` 且无支点提示；配置直连 Mock AI 后 `scene-ai-btn` 通过 `example` 通道发出含「软件开发」与目标词的小短文请求并渲染 `AI 润色版`，可一键恢复离线版。
  - 场景 19：新功能深色/浅色截图（`09-assoc-memory-night.png` 至 `12-scene-listen-night.png`），弹窗内部与 390px 手机端均无横向溢出。

### 4. v2 测试中揪出并已修复的问题

- `fixArticle` 正则漏加 `i` 标志，句首大写 `A hour` 未修正 → 改为 `/gi` 并按首字母大小写回写冠词大小写（单测拦截）。
- 陌生近义词初版按「整组已选新词」排除，导致先抽到 `effective` 后 `efficient` 在整场被永久屏蔽 → 改为「最近 4 个题位窗口内不扎堆」，两者都能学到且间隔分散（单测拦截）。
- `planSession` 关联候选窗中先执行了 `tierPool = freqWindow` 再从 `tierPool` 过滤 `!freqWindow.includes(...)`，导致恒为空 → 改为从 `poolAll` 的 `tier === 2` 过滤强支点补充词。
- `openScenePassageModal` 外层 `onClose` 引用了内层 `render` 的 `stopPlayback` → AST 静态扫描立即报未声明，提升 `let stopPlayback` 到外层闭包并赋值。
- `anchorSetCache` 在直接改 `knownAnchors` 或正常答题 `rateCurrent` 后未失效 → 缓存签名绑定 `knownAnchors.join(',')` 并在 `rateCurrent` 评分后主动 `invalidateAnchorCache()`。
- 桥接句普通词（如 `built through practice`）被当作其它槽位目标词 `build` 的变形误高亮/误挖空 → `renderLocalScenePassage` 新增按句精确的 `sentWords`，前端按句高亮与挖空，同时把该桥接句打磨为 `{w:ing} became much easier with steady practice`。
- 构词条目 `m.disp` 末尾 `→` 后中文义为词根直推（如 `prediction` 显示「预先说」）→ 展示时替换为词条真实释义首义项（「预言」）。


---

## v2.1  Lingbloom 品牌更名 + 学习记录持久化根治（2026-12-26）

### 需求与根因
- 用户反馈「无法记录我的学习情况」，随后要求项目名改为 **Lingbloom**。
- 取证定位的根因（单机普通浏览器刷新持久化原本正常，问题来自多环境叠加）：
  1. `saveState()` 默认 150ms 防抖，移动端评分后立刻切后台/锁屏/关闭页面时，WebView 定时器被暂停或进程被杀，最后几次评分未落盘；生命周期只监听了 `beforeunload`（移动端极不可靠）。
  2. 多标签页/多入口同时打开时，旧标签页改个设置就把内存旧 `state` 整包覆盖 `localStorage`，抹掉新页面刚练的进度。
  3. `catch {}` 静默吞错，且所有存储异常统一提示「空间不足」，掩盖了沙箱 iframe / 隐私模式 `SecurityError` 禁用存储的情况。
  4. `daily` / `recentReviews` 有写数据却界面不可见（`daily` 仅 14 天、`recentReviews` 200 条），场景复述自评不写 `recentReviews`，练到一半的组刷新后无续学入口。
  5. `ui-kit.js` `confirmDialog` 先 `mh.close()` 后 `resolve(true)`，`onClose` 先执行 `resolve(false)` 把 Promise 消费掉，导致确认清空等操作实际返回 `false`。

### 修复与新增（不改动双页 + 弹窗架构与 6 个模式 key）
- `core.js`：新增纯函数 `mergeStudyRecords`（按 skill 取最新 `lastReview`/`reviews`、`_resetAt` 重置纪元过滤旧进度、`daily` 同日取 max + `newKeys` 并集、`recentReviews` 去重按时间取末 500、`sessionSnap` 取 `savedAt` 新者）；`defaultState`/`migrateState` 支持 `sessionSnap`、`_savedAt`、`_resetAt` 与 500 条明细。
- `app.js` 存储层：启动真实写删探测区分 `SecurityError` 与配额满；`writeNow` 写前合并磁盘进度与非破坏并集收藏/词表；`storage` 事件实时合并到本页内存且不打断作答；监听 `pagehide`/`beforeunload`/`visibilitychange(hidden)`/`freeze` 立即 flush；`localStorage` + IndexedDB 镜像 + 原生私有文件镜像三重写入，`localStorage` 缺失且镜像存在时自动恢复。维护 `storageStatus` 并暴露只读入口 `window.TrainerStorage`。
- 练习页新增「学习记录」按钮与弹窗：存储状态卡（含受限真实原因与一键导出/恢复备份）、今日概览、近 14 天有记录日期表（日统计保留 90 天）、最近 40 条评分明细（可叠开单词详情，`recentReviews` 支持场景复述自评）；场景自评同步补写 `recentReviews`。
- 断点续练：评分后快照存下一题位置，刷新默认仍开新组，进度条上方出现可关闭的「继续上次练习」条；「换一组」/完成整组/清空进度自动清理快照。
- `ui-kit.js` `confirmDialog` 改为先 `resolve` 再 `mh.close()`，修复确认框永远返回 false 的 bug；清空进度设置 `_resetAt` 并 `replace` 直写。
- Lingbloom 品牌：顶栏 `Lingbloom` / `VOCABULARY`、HTML `<title>Lingbloom · 个人英语训练器</title>`、Android `app_name=Lingbloom`、APK 产物改为 `Lingbloom.apk`（`versionCode=3`、`versionName=2.1.0`）、导出目录改为 `下载/Lingbloom/`。保持包名 `com.lexicon.trainer`、keystore 与 `englishTrainer.v1` 不变以兼容覆盖安装和历史数据。
- Android 原生桥新增 `AndroidFile.saveStateBackup(json)` / `readStateBackup()`（JavaBridge 线程 `.tmp` 写入 + `sync` + `rename` 原子替换私有文件 `lingbloom_state_backup.json`）；`MainActivity.onPause()` 先 `evaluateJavascript` 调 `TrainerStorage.flush()` 再 `webView.onPause()`。

### 验证结果
- 静态未声明标识符扫描：`app.js` 0 处、`ui-kit.js` 0 处。
- 单元测试 `node --test tests/core.test.js`：**43 / 43 通过**。
- E2E `node tests/e2e.mjs`：**28 / 28 通过**，`pageerror = 0`，手机 390 宽度学习记录弹窗与练习页无横向溢出（截图 `docs/screenshots/14-study-record-mobile.png`）。
- APK：`Lingbloom.apk` 6.58 MB，`aapt dump badging` 确认 `package=com.lexicon.trainer versionCode=3 versionName=2.1.0`、`app_name=Lingbloom`；`apksigner` v2/v3 签名验证通过、`zipalign -c` 通过；`android/verify_bridge.mjs` 全过（含原生备份写入、localStorage 清空后从原生文件镜像恢复、学习记录弹窗返回键关闭、Lingbloom 标题与品牌断言）。
