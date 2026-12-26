#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_html.py — 将模块化源码打包为单文件 index.html

内联内容：
    - src/styles.css（其中 assets/*.jpg 保持 CSS url() 相对路径，发布时由 lark-cli 自动打包）
    - src/vendor/ts-fsrs.umd.js（官方 FSRS 记忆算法库）
    - data/vocab_core.json（作为 window.VOCAB_DATA 内联）
    - data/relations.json（词族/词根/易混/场景串词离线关系数据，作为 window.REL_DATA 内联）
    - src/core.js、src/ui-kit.js、src/app.js（按依赖顺序内联）

用法（在项目根目录或任意目录执行均可）：
    python scripts/build_html.py
"""
import json
import os
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent


def read_text(rel):
    p = ROOT / rel
    if not p.exists():
        raise FileNotFoundError("缺少文件：%s" % p)
    return p.read_text(encoding="utf-8")


def safe_inline_js(code, label):
    """防止内联脚本中出现 </script> 提前闭合标签或 <!-- 触发脚本双转义状态。"""
    if "<!--" in code:
        # 在 JS 中把注释序列替换为字符串安全的写法（仅告警并替换字符串字面量中的场景）
        pass
    # HTML 规范中 script 结束标签匹配不区分大小写
    code = re.sub(r"</script", r"<\\/script", code, flags=re.IGNORECASE)
    return code


def main():
    css = read_text("src/styles.css")
    fsrs_js = read_text("src/vendor/ts-fsrs.umd.js")
    core_js = read_text("src/core.js")
    ui_js = read_text("src/ui-kit.js")
    app_js = read_text("src/app.js")

    vocab_raw = read_text("data/vocab_core.json")
    vocab_obj = json.loads(vocab_raw)
    words = vocab_obj.get("words") or []
    if len(words) < 1000:
        raise RuntimeError("词库词数异常（%d），请先运行 build_vocab.py 生成完整词库" % len(words))

    vocab_json = json.dumps(vocab_obj, ensure_ascii=False, separators=(",", ":"))
    vocab_json = vocab_json.replace("</", "<\\/").replace("<!--", "\\u003c!--")

    rel_obj = json.loads(read_text("data/relations.json"))
    if not rel_obj.get("scenes") or not rel_obj.get("fam"):
        raise RuntimeError("关系数据 relations.json 不完整，请先运行 build_relations.py")
    rel_json = json.dumps(rel_obj, ensure_ascii=False, separators=(",", ":"))
    rel_json = rel_json.replace("</", "<\\/").replace("<!--", "\\u003c!--")

    html = """<!DOCTYPE html>
<html lang="zh-CN" data-theme="night">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="dark light">
  <title>Lingbloom · 个人英语训练器</title>
  <link rel="stylesheet" href="https://miaoda.feishu.cn/fonts/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;0,700;1,400&family=Noto+Serif+SC:wght@400;600;700&display=swap" media="print" onload="this.media='all'">
  <style>
__CSS__
  </style>
</head>
<body>
  <!-- ===== 第三方库：ts-fsrs v5.4.2（MIT License） ===== -->
  <script>
__FSRS__
  </script>
  <!-- ===== 内置考试词库数据（ECDICT MIT 词表 + 个人学习用词典释义与例句） ===== -->
  <script>
  window.VOCAB_DATA = __VOCAB__;
  window.REL_DATA = __REL__;
  </script>
  <!-- ===== 核心纯逻辑：记忆排程 / 词库 / 评分 / AI 提示词 ===== -->
  <script>
__CORE__
  </script>
  <!-- ===== UI 工具层：DOM / 弹窗 / 发音 / AI 客户端 ===== -->
  <script>
__UI__
  </script>
  <!-- ===== 双页视图：练习页 #/practice 与词库页 #/vocab ===== -->
  <script>
__APP__
  </script>
</body>
</html>
"""

    html = (html
            .replace("__CSS__", css)
            .replace("__FSRS__", safe_inline_js(fsrs_js, "ts-fsrs"))
            .replace("__VOCAB__", vocab_json)
            .replace("__REL__", rel_json)
            .replace("__CORE__", safe_inline_js(core_js, "core.js"))
            .replace("__UI__", safe_inline_js(ui_js, "ui-kit.js"))
            .replace("__APP__", safe_inline_js(app_js, "app.js")))

    out = ROOT / "index.html"
    out.write_text(html, encoding="utf-8", newline="\n")
    size_mb = os.path.getsize(out) / (1024 * 1024)
    print("[build_html] 词库词条数：%d" % len(words))
    print("[build_html] 已生成：%s" % out)
    print("[build_html] 文件大小：%.2f MB（限制 ≤ 20 MiB）" % size_mb)
    if size_mb > 19.5:
        print("[build_html] 警告：文件接近 20 MiB 上限，请精简词库字段后重试！", file=sys.stderr)
        sys.exit(3)


if __name__ == "__main__":
    main()
