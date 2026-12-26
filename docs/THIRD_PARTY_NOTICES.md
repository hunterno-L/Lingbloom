# 第三方数据、代码与素材许可说明

本项目仅供**个人学习与课程练习使用**。发布在线页面时请保持默认的「仅创建者可见」范围，请勿公开分发内置词库数据或将含商业词典释义的数据用于商业用途。

## 1. ECDICT（MIT License）

- 项目：`skywind3000/ECDICT` —— https://github.com/skywind3000/ECDICT
- 用途：四级（cet4）、六级（cet6）、考研（ky）考试词表主干及去重并集（共 6,158 词）、基础音标兜底、词形变化（过去式/过去分词/现在分词/三单/复数/比较级/最高级）、牛津/柯林斯/词频标记、英英释义兜底。
- v2 离线关系数据（`data/relations.json`）亦基于本地 ECDICT CSV 离线整理生成（`scripts/build_relations.py`）：
  - 派生扩展词 `extra` 12,687 词（如 `develop`、`decide`、`possible` 等在 ECDICT 中未标四六级考试标签但属于其常见词根词族的词），用于关联跳转、词库搜索与熟词支点推荐。
  - 词族派生关系（13,441 词，标母词）、构词拆解（基于 ECDICT 词根词缀字段与清洗规则）与 143 个词根词簇、近义词与反义词对。
  - 词根/词缀英文标签及 ECDICT `exchange`/`roots` 词根词缀释义；词族归属经过中文释义交集与语义偏移过滤（避免把 `portion` 误挂到 `port（港口）`、`consider` 与 `considerate` 混作同义派生等）。
- 许可：MIT License，全文见 `docs/LICENSE-ECDICT.txt`。

## 1.1 易混辨析说明与场景模板（本项目原创整理）

- 「易混」88 组词对的中英文对比：词对关系参考常见英语词汇教学易混清单，一句话中文辨析与对比提示为本项目归纳撰写；部分对比英文例句来自上文词典/真题例句库（来源见页面例句署名）。
- 「场景串词」的 10 个场景定义、语义角色槽位划分、模板句式、角色中文义映射与桥接句库均为本项目原创编写（`scripts/scene_defs.py`），不涉及第三方模板版权。

## 2. 词典参考释义与搭配（有道公开 Web 词典 JSON，仅限个人学习）

- 来源：`https://dict.youdao.com/jsonapi_s` 公开网页词典接口返回的精简字段（精简释义、英美音标、常用搭配、四六级/考研真题例句及其试卷年份来源、词族、助记与近义词辨析参考）。
- 权利归属：词典释义、搭配整理与真题解析版权归原词典编纂方及出题机构所有。
- 使用范围：**仅供用户本人本地个人学习使用**。本项目不得将该部分数据单独打包公开分发、转售或用于商业用途。
- 数据质量处理说明：抓取管线（`scripts/build_vocab.py`）对原始响应做了严格的词目一致性校验与释义结构校验（拦截了接口反爬返回的张冠李戴词条与骨架响应）。未通过校验的词目回退到纯 ECDICT（MIT）与 Tatoeba（CC BY）离线干净数据。

## 3. Tatoeba 句对（CC BY 2.0 FR / CC BY 2.0）

- 项目：Tatoeba —— https://tatoeba.org/ （导出页：https://tatoeba.org/en/downloads ）
- 使用内容：
  1. ManyThings 整理的 Tatoeba 中英精选句对 `cmn-eng.zip`（CC BY 2.0 FR）。
  2. Tatoeba 官方导出 `eng_sentences_detailed.tsv.bz2`、`cmn_sentences_detailed.tsv.bz2`、`eng-cmn_links.tsv.bz2` 中抽取的英中对照句与纯英文原句。
- 署名方式：页面内每条 Tatoeba 例句均显示 `Tatoeba · CC BY 2.0` 来源标识、原作者署名（`cr` 字段，含原句/译句编号与作者昵称）以及指向 `https://tatoeba.org/en/sentences/show/<id>` 的原句链接。
- 许可：Creative Commons Attribution 2.0 France（CC BY 2.0 FR）—— https://creativecommons.org/licenses/by/2.0/fr/

## 4. ts-fsrs（MIT License）

- 项目：Open Spaced Repetition 官方 JavaScript 实现 `ts-fsrs` v5.4.2 —— https://github.com/open-spaced-repetition/ts-fsrs
- 用途：间隔重复记忆调度算法（FSRS），「不认识 / 模糊 / 认识」分别映射官方 `Rating.Again / Hard / Good`。
- 内联文件：`src/vendor/ts-fsrs.umd.js`（浏览器端官方构建原文件），未修改源码。
- 许可：MIT License，全文见 `docs/LICENSE-TS-FSRS.txt`。

## 5. 发音音频

- 单词与句子朗读优先请求在线词典发音接口 `https://dict.youdao.com/dictvoice`（仅播放音频流，不下载、不打包、不分发音频文件）。
- 离线或接口不可用时，自动回退到浏览器内置 Web Speech API（`speechSynthesis`）本机语音合成。
- 评分反馈提示音由 Web Audio API 使用正弦波实时合成，无外部音频素材。

## 6. 视觉与美术素材（原创声明）

- 界面视觉语言参考《Final Fantasy》系列原画的审美特征（水彩薄染、精细墨线/银尖笔线条、大面积留白、水晶与冷暖金点缀）及经典 FF 菜单 UI（深夜蓝渐变面板、银白双细线边框、衬线英文标题、菱形光标）。
- **未使用任何 Square Enix 官方原画扫描、角色立绘、Logo、字体文件或游戏音频。** 两张背景卷轴画（`assets/bg-parchment.jpg` 与 `assets/bg-night.jpg`）为本项目原创 AI 绘制后压缩为 JPG；界面图标与纹章全部为手写内联 SVG，纹样由 CSS 绘制。
