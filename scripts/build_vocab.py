#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
词库数据管线（可复现）
- 主词表与考试标签：ECDICT (MIT License, https://github.com/skywind3000/ECDICT)
- 精简释义、英美音标、常用搭配、真题/双语例句、词族、助记与近义词辨析：有道词典公开 Web JSON（仅个人学习使用）
- 兜底双语例句：Tatoeba / ManyThings 精选中英句对 (CC-BY 2.0 FR，逐句保留署名)
- 发音：在线音频 URL（英美真人发音）+ 运行时 Web Speech API 本地合成兜底（不打包他人音频文件）

用法：
  python scripts/build_vocab.py fetch --cache-dir <缓存目录> [--workers 8]
  python scripts/build_vocab.py build --cache-dir <缓存目录> --ecdict-csv <ecdict.csv路径>
  python scripts/build_vocab.py all --cache-dir <缓存目录> --ecdict-csv <ecdict.csv路径>
"""
import argparse
import bz2
import csv
import html as htmlmod
import json
import math
import os
import pathlib
import random
import re
import sys
import threading
import time
import urllib.parse
import urllib.request
import zipfile
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


def safe_dict(x):
    return x if isinstance(x, dict) else {}


def safe_list(x):
    return x if isinstance(x, list) else []


def norm_ec_word(raw):
    """有道 ec.word 在有多条词头（同形异音/多词性）时可能返回 list。"""
    if isinstance(raw, dict):
        return raw
    merged = {"trs": [], "wfs": []}
    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, dict):
                continue
            if item.get("usphone") and not merged.get("usphone"):
                merged["usphone"] = item["usphone"]
            if item.get("ukphone") and not merged.get("ukphone"):
                merged["ukphone"] = item["ukphone"]
            if isinstance(item.get("trs"), list):
                merged["trs"].extend(item["trs"])
            if isinstance(item.get("wfs"), list):
                merged["wfs"].extend(item["wfs"])
    return merged


EXAM_TAGS = {"cet4", "cet6", "ky"}
WORD_RE = re.compile(r"^[a-z][a-z-]{0,24}$")
TAG_RE = re.compile(r"<[^>]+>")
TOK_RE = re.compile(r"[a-zA-Z]+(?:'[a-zA-Z]+)?")


def clean_html(s):
    if not s:
        return ""
    s = htmlmod.unescape(str(s))
    s = TAG_RE.sub("", s)
    s = s.replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    s = re.sub(r"\s+", " ", s).strip()
    return s


def norm_phonetic(p):
    if not p:
        return ""
    p = clean_html(p).strip().strip("/[]")
    p = p.replace("ә", "ə").replace(":", "ː")
    # ECDICT 旧式重音符号 ' 与 , 转为 IPA 符号
    p = p.replace("'", "ˈ")
    p = re.sub(r",(?=[a-zɑɔəɛɪʊʌæθðʃʒŋɒ])", "ˌ", p)
    if p.startswith(","):
        p = "ˌ" + p[1:]
    return p


def clean_tran_line(s):
    s = clean_html(s).replace("\\n", "；")
    # 去掉 [经]/[医] 等领域标记与尖括号旧式标记，保留实义内容
    s = re.sub(r"\[[^\]\n]{1,6}\]\s*", "", s)
    s = re.sub(r"<[^>]{1,4}>", "", s)
    s = re.sub(r"\s*[,，]\s*", "；", s)
    s = re.sub(r"；{2,}", "；", s).strip("； ")
    return s


def parse_ecdict(csv_path):
    """单次扫描 ECDICT：提取考试词、音标、词形映射与兜底释义。"""
    exam = {}
    form_to_lemmas = defaultdict(set)
    lemma_forms = defaultdict(set)
    with open(csv_path, "r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            w = (row.get("word") or "").strip()
            if not w:
                continue
            wl = w.lower()
            tags = set((row.get("tag") or "").split())
            ex = row.get("exchange") or ""
            forms = {}
            for part in ex.split("/"):
                if ":" not in part:
                    continue
                k, v = part.split(":", 1)
                if not v:
                    continue
                if k == "0":
                    form_to_lemmas[wl].add(v.lower())
                elif k in ("p", "d", "i", "3", "r", "t", "s"):
                    vals = [x.strip().lower() for x in v.split(",") if x.strip()]
                    if vals:
                        label_map = {"p": "过去式", "d": "过去分词", "i": "现在分词",
                                     "3": "第三人称单数", "r": "比较级", "t": "最高级", "s": "复数"}
                        forms[label_map[k]] = vals[0]
                        for vv in vals:
                            form_to_lemmas[vv].add(wl)
                            lemma_forms[wl].add(vv)
            if set(tags) & EXAM_TAGS and WORD_RE.match(wl):
                # ECDICT CSV 使用字面反斜杠 n 表示换行，需同时兼容字面 \n 与真实换行符
                raw_tr = (row.get("translation") or "").replace("\\r\\n", "\\n").replace("\\n", "\n")
                raw_en = (row.get("definition") or "").replace("\\r\\n", "\\n").replace("\\n", "\n")
                tr_lines = []
                for x in raw_tr.split("\n"):
                    cx = clean_tran_line(x)
                    if cx and cx not in tr_lines:
                        tr_lines.append(cx)
                tr_lines = tr_lines[:4]
                en_lines = []
                for x in raw_en.split("\n"):
                    cx = clean_html(x)
                    if cx and cx not in en_lines:
                        en_lines.append(cx)
                en_lines = en_lines[:2]
                frq = int(row["frq"]) if (row.get("frq") or "").isdigit() else 999999
                bnc = int(row["bnc"]) if (row.get("bnc") or "").isdigit() else 999999
                exam[wl] = {
                    "w": wl,
                    "ph_ec": norm_phonetic(row.get("phonetic")),
                    "tr_ec": tr_lines,
                    "enDef": en_lines,
                    "tags_ec": sorted(tags & EXAM_TAGS),
                    "collins": int(row["collins"]) if (row.get("collins") or "").isdigit() else 0,
                    "oxford": 1 if row.get("oxford") == "1" else 0,
                    "frq": frq,
                    "bnc": bnc,
                    "forms": forms,
                }
    # 为极少数 ECDICT 音标缺失词做通用兜底：先去非字母字符匹配（如 uptodate -> up-to-date），再做单次相邻字符转置匹配（如 reservior -> reservoir）
    alnum_ph = {}
    for k, v in exam.items():
        if v.get("ph_ec"):
            alnum_ph.setdefault(re.sub(r"[^a-z]", "", k), v["ph_ec"])
    # 同时收集全 ECDICT 词表中带音标的词用于转置纠错（限定同前缀长度差<=2）
    prefix_index = defaultdict(list)
    with open(csv_path, "r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            rw = (row.get("word") or "").strip().lower()
            rp = norm_phonetic(row.get("phonetic"))
            if rw.isalpha() and len(rw) >= 5 and rp and len(prefix_index[rw[:4]]) < 300:
                prefix_index[rw[:4]].append((rw, rp))

    def damerau1(a, b):
        if abs(len(a) - len(b)) > 1:
            return False
        if a == b:
            return True
        if len(a) == len(b):
            diffs = [i for i in range(len(a)) if a[i] != b[i]]
            if len(diffs) == 1:
                return True
            if len(diffs) == 2 and diffs[1] == diffs[0] + 1 and a[diffs[0]] == b[diffs[1]] and a[diffs[1]] == b[diffs[0]]:
                return True
            return False
        if len(a) > len(b):
            a, b = b, a
        i = 0
        while i < len(a) and a[i] == b[i]:
            i += 1
        return a[i:] == b[i + 1:]

    for wl, entry in exam.items():
        if entry["ph_ec"]:
            continue
        ak = re.sub(r"[^a-z]", "", wl)
        cand_ph = alnum_ph.get(ak, "")
        if not cand_ph and wl.isalpha():
            matches = [rp for (rw, rp) in prefix_index.get(wl[:4], []) if damerau1(wl, rw)]
            if matches:
                cand_ph = matches[0]
        entry["ph_ec"] = cand_ph
    return exam, form_to_lemmas, lemma_forms


def _iter_bz2_lines(path):
    """流式读取 bz2 文本行，容忍上游下载截断导致的尾部 EOFError。"""
    try:
        with bz2.open(path, "rt", encoding="utf-8", errors="replace") as f:
            while True:
                try:
                    line = f.readline()
                except EOFError:
                    break
                if not line:
                    break
                yield line
    except Exception:
        return


def load_tatoeba(zip_path, exam_words, form_to_lemmas):
    """离线 CC-BY 句对库：返回 (双语句对 map, 纯英文句对 map)，逐句附 ID/链接/作者署名。"""
    bi_map = defaultdict(list)
    en_map = defaultdict(list)
    form_index = defaultdict(set)
    for w in exam_words:
        form_index[w].add(w)
    # form_to_lemmas 的方向是「变形词 -> 原型集合」，直接建立 token -> 考试原型词 索引
    for form, lemmas in (form_to_lemmas or {}).items():
        fl = form.lower()
        for lem in (lemmas or ()):
            ll = str(lem).lower()
            if ll in exam_words and fl:
                form_index[fl].add(ll)

    seen_bi = set()

    def push_bi(en, zh, url, credit):
        en = clean_html(en)
        zh = clean_html(zh)
        if not en or not zh or not (5 <= len(en.split()) <= 24):
            return
        k = en.lower()
        if k in seen_bi:
            return
        seen_bi.add(k)
        toks = {t.lower() for t in TOK_RE.findall(en)}
        matched = set()
        for t in toks:
            matched.update(form_index.get(t, ()))
        obj = {"en": en, "zh": zh, "src": "Tatoeba · CC BY 2.0", "u": url, "cr": credit}
        for m in matched:
            if len(bi_map[m]) < 18:
                bi_map[m].append(obj)

    # 1) ManyThings 精选中英句对（自带 Tatoeba #ID 与作者署名）
    if zip_path and os.path.exists(zip_path):
        with zipfile.ZipFile(zip_path) as z:
            names = [n for n in z.namelist() if n.endswith(".txt") and not n.startswith("_")]
            lines = z.read(names[0]).decode("utf-8").splitlines()
        for line in lines:
            parts = line.split("\t")
            if len(parts) < 2:
                continue
            en, zh = clean_html(parts[0]), parts[1].strip()
            attr = parts[2].strip() if len(parts) > 2 else ""
            ids = re.findall(r"#(\d+)", attr)
            src_url = f"https://tatoeba.org/en/sentences/show/{ids[0]}" if ids else "https://tatoeba.org/"
            credit = f"CC BY 2.0 FR · Tatoeba {attr.replace('CC-BY 2.0 (France) Attribution: tatoeba.org', '').strip()[:100]}"
            push_bi(en, zh, src_url, credit)

    # 2) 若同目录下有官方 Tatoeba eng 句表 / 链接表 / cmn 中文句表，则拼出带精确 ID 的英中句对
    base_dir = pathlib.Path(zip_path).resolve().parent if zip_path else None
    eng_bz = base_dir / "eng_sentences_detailed.tsv.bz2" if base_dir else None
    links_bz = base_dir / "eng-cmn_links.tsv.bz2" if base_dir else None
    cmn_bz = base_dir / "cmn_sentences_detailed.tsv.bz2" if base_dir else None
    if eng_bz and eng_bz.exists() and links_bz and links_bz.exists() and cmn_bz and cmn_bz.exists():
        cmn_map = {}
        for line in _iter_bz2_lines(cmn_bz):
            p = line.rstrip("\n").split("\t")
            if len(p) >= 3 and p[1] == "cmn":
                cmn_map[p[0]] = (p[2].strip(), p[3].strip() if len(p) > 3 else "")
        eng_to_cmn = {}
        for line in _iter_bz2_lines(links_bz):
            p = line.split()
            if len(p) >= 2 and p[1] in cmn_map and p[0] not in cmn_map:
                eng_to_cmn[p[0]] = p[1]
        print(f"[tatoeba] official links usable={len(eng_to_cmn)}, cmn loaded={len(cmn_map)}", flush=True)
        for line in _iter_bz2_lines(eng_bz):
            p = line.rstrip("\n").split("\t")
            if len(p) < 4 or p[1] != "eng":
                continue
            eng_id, en, author = p[0], clean_html(p[2]), p[3].strip()
            nw = len(en.split())
            if not (5 <= nw <= 24) or len(en) > 200 or not en.endswith((".", "!", "?")):
                continue
            cid = eng_to_cmn.get(eng_id)
            if cid and cid in cmn_map:
                zhtext, zauthor = cmn_map[cid]
                credit = f"CC BY 2.0 FR · Tatoeba #{eng_id} ({author or 'anon'}) & #{cid} ({zauthor or 'anon'})"
                push_bi(en, zhtext, f"https://tatoeba.org/en/sentences/show/{eng_id}", credit)
            else:
                # 纯英文例句兜底（供缺少双语句的词补足英文例句，同样附 ID 链接与作者）
                toks = {t.lower() for t in TOK_RE.findall(en)}
                matched = set()
                for t in toks:
                    matched.update(form_index.get(t, ()))
                if not matched:
                    continue
                url = f"https://tatoeba.org/en/sentences/show/{eng_id}"
                credit = f"CC BY 2.0 FR · Tatoeba #{eng_id} ({author or 'anon'})"
                obj = {"en": en, "zh": "", "src": "Tatoeba · CC BY 2.0", "u": url, "cr": credit}
                for m in matched:
                    if len(en_map[m]) < 10:
                        en_map[m].append(obj)

    # 按句长接近 13 词排序，优先简短实用句
    for mp in (bi_map, en_map):
        for w in mp:
            mp[w].sort(key=lambda e: (abs(len(e["en"].split()) - 13), len(e["en"])))
    return bi_map, en_map


def _norm_hw(s):
    return "".join(ch for ch in str(s or "").lower() if ch.isalnum())


def _extract_rp(v):
    if isinstance(v, str):
        return v
    if isinstance(v, dict):
        l = v.get("l")
        if isinstance(l, dict):
            return l.get("i")
        if isinstance(l, str):
            return l
    return ""


def is_valid_slim_dict(j, w=None):
    """严格校验精简缓存：真实释义格式 + 无反爬标记 + 词目头词一致，排除投毒与骨架响应。"""
    if not isinstance(j, dict) or not j.get("ok"):
        return False
    ind = safe_dict(j.get("individual"))
    ecw = norm_ec_word(safe_dict(j.get("ec")).get("word"))
    tr_src = ind.get("trs") or ecw.get("trs") or []
    if not (isinstance(tr_src, list) and tr_src):
        return False
    good_tr = any(isinstance(it, dict) and isinstance(it.get("tran"), str) and it["tran"].strip() for it in tr_src)
    if not good_tr:
        return False

    # 词目一致性检查：simple.return-phrase（缺失时用 ee/collins 兜底）
    rp_simple = ""
    sw = safe_dict(j.get("simple"))
    wl = sw.get("word")
    if isinstance(wl, list) and wl and isinstance(wl[0], dict):
        rp_simple = _extract_rp(wl[0].get("return-phrase"))
    if rp_simple and "wearepirates" in str(rp_simple).lower():
        return False
    if w:
        nw = _norm_hw(w)
        if rp_simple and _norm_hw(rp_simple) != nw:
            return False
        if not rp_simple:
            rp_other = ""
            ew = safe_dict(j.get("ee")).get("word")
            if isinstance(ew, list) and ew:
                ew = ew[0]
            if isinstance(ew, dict):
                rp_other = _extract_rp(ew.get("return-phrase")) or ew.get("speech") or ""
            ce = safe_dict(j.get("collins")).get("collins_entries")
            if not rp_other and isinstance(ce, list) and ce and isinstance(ce[0], dict):
                rp_other = ce[0].get("headword") or ""
            if rp_other and _norm_hw(rp_other) != nw:
                return False
    return True


def is_cache_good(path):
    try:
        p = pathlib.Path(path)
        if not p.exists():
            return False
        with open(p, "r", encoding="utf-8") as f:
            d = json.load(f)
        return is_valid_slim_dict(d, p.stem)
    except Exception:
        return False


def fetch_one(w, cache_dir, timeout=12):
    out = pathlib.Path(cache_dir) / f"{w}.json"
    if is_cache_good(out):
        return w, True, "cached"
    url = "https://dict.youdao.com/jsonapi_s?doctype=json&jsonversion=4&q=" + urllib.parse.quote(w)
    hdrs = {"User-Agent": UA, "Accept": "application/json", "Referer": f"https://dict.youdao.com/result?word={w}&lang=en"}
    last_err = ""
    for attempt in range(5):
        try:
            req = urllib.request.Request(url, headers=hdrs)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
            d = json.loads(raw.decode("utf-8", "replace"))
            if isinstance(d, dict) and (d.get("ec") or d.get("simple") or d.get("individual") or d.get("ee")):
                ec_obj = safe_dict(d.get("ec"))
                # 只缓存需要的精简子树，控制磁盘体积
                slim = {
                    "ok": True,
                    "simple": d.get("simple"),
                    "ec": {"exam_type": ec_obj.get("exam_type"), "word": norm_ec_word(ec_obj.get("word"))},
                    "phrs": d.get("phrs"),
                    "blng": d.get("blng_sents_part"),
                    "expand": d.get("expand_ec"),
                    "collins": d.get("collins"),
                    "ee": d.get("ee"),
                    "individual": {k: v for k, v in safe_dict(d.get("individual")).items()
                                   if k in ("trs", "pastExamSents", "derivative", "idiomatic", "mnemonic", "discriminate", "antonym", "synonym")},
                    "syno": d.get("syno"),
                    "rel_word": d.get("rel_word"),
                }
                if not is_valid_slim_dict(slim):
                    last_err = "skeleton response without trs"
                    time.sleep(0.5 * (attempt + 1) + random.random() * 0.5)
                    continue
                tmp = out.with_suffix(".tmp")
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(slim, f, ensure_ascii=False, separators=(",", ":"))
                os.replace(tmp, out)
                time.sleep(random.uniform(0.06, 0.14))
                return w, True, "ok"
            last_err = "empty structure"
        except Exception as e:
            last_err = f"{type(e).__name__}: {str(e)[:80]}"
        time.sleep(min(8, (2 ** attempt) + random.random()))
    return w, False, last_err


def run_fetch(words, cache_dir, workers=8):
    pathlib.Path(cache_dir).mkdir(parents=True, exist_ok=True)
    todo = []
    for w in words:
        if not is_cache_good(pathlib.Path(cache_dir) / f"{w}.json"):
            todo.append(w)
    total_all = len(words)
    print(f"[fetch] target={total_all}, already_cached={total_all - len(todo)}, todo={len(todo)}", flush=True)
    done_new = 0
    fail_new = 0
    t0 = time.time()
    # 分批提交，避免 6000 个 future 堆积与超时失控
    with ThreadPoolExecutor(max_workers=workers) as ex:
        pending = set()
        it = iter(todo)
        exhausted = False
        while True:
            while not exhausted and len(pending) < workers * 2:
                try:
                    w = next(it)
                    pending.add(ex.submit(fetch_one, w, cache_dir))
                except StopIteration:
                    exhausted = True
            if not pending:
                break
            done, pending = wait(pending, timeout=30, return_when=FIRST_COMPLETED)
            if not done:
                # 若有卡死任务超过 30s 没有完成，继续等（底层 socket 12s 超时会自行结束）
                continue
            for f in done:
                try:
                    w, ok, msg = f.result()
                    if ok:
                        done_new += 1
                    else:
                        fail_new += 1
                        print(f"[fetch] FAIL {w}: {msg}", flush=True)
                except Exception as e:
                    fail_new += 1
                    print(f"[fetch] EXC {e}", flush=True)
            processed = done_new + fail_new
            if processed % 100 == 0 or not pending:
                rate = processed / max(1, time.time() - t0)
                print(f"[fetch] new_done={done_new} fail={fail_new} total_cached≈{total_all - len(todo) + done_new}/{total_all} "
                      f"rate={rate:.1f}/s elapsed={time.time() - t0:.0f}s", flush=True)
    # 对失败项做一轮低并发补抓
    missing = []
    for w in words:
        if not is_cache_good(pathlib.Path(cache_dir) / f"{w}.json"):
            missing.append(w)
    if missing:
        print(f"[fetch] retry pass on {len(missing)} missing words (2 workers)...", flush=True)
        for i in range(0, len(missing), 20):
            batch = missing[i:i+20]
            with ThreadPoolExecutor(max_workers=2) as ex:
                futs = [ex.submit(fetch_one, w, cache_dir, 20) for w in batch]
                for f in futs:
                    try:
                        w, ok, msg = f.result()
                        if not ok:
                            print(f"[fetch] STILL_FAIL {w}: {msg}", flush=True)
                    except Exception as e:
                        print(f"[fetch] STILL_FAIL exc {e}", flush=True)
    cached = sum(1 for w in words if is_cache_good(pathlib.Path(cache_dir) / f"{w}.json"))
    print(f"[fetch] COMPLETE cached={cached}/{len(words)} total_elapsed={time.time()-t0:.0f}s", flush=True)
    with open(pathlib.Path(cache_dir) / "_FETCH_DONE", "w", encoding="utf-8") as f:
        f.write(f"{cached}/{len(words)}\n")


def inflection_forms(w):
    """生成常见英语屈折变化（复数、时态、进行时、比较级等），用于校验例句是否确实包含目标词。"""
    out = {w}
    if "-" in w:
        # 复合词按整体与核心词各生成一份
        parts = w.split("-")
        for p in inflection_forms(parts[0]):
            out.add("-".join([p] + parts[1:]))
        for p in inflection_forms(parts[-1]):
            out.add("-".join(parts[:-1] + [p]))
    if not w.isalpha():
        return out
    out.update({w + "s", w + "es", w + "d", w + "ed", w + "ing"})
    if w.endswith("e"):
        out.add(w[:-1] + "ing")
    if w.endswith("y") and len(w) > 2 and w[-2] not in "aeiou":
        out.update({w[:-1] + "ies", w[:-1] + "ied"})
    if len(w) >= 3 and w[-1] not in "wxy" and w[-2] in "aeiou" and w[-3] not in "aeiou":
        out.update({w + w[-1] + "ed", w + w[-1] + "ing", w + w[-1] + "er", w + w[-1] + "est"})
    if w.endswith("e"):
        out.update({w + "r", w + "st"})
    if w.endswith("y") and len(w) > 2 and w[-2] not in "aeiou":
        out.update({w[:-1] + "ier", w[:-1] + "iest"})
    return {x for x in out if x}


def contains_lemma_sentence(en, w, forms):
    toks = {t.lower() for t in TOK_RE.findall(en)}
    accepted = inflection_forms(w.lower())
    for v in (forms or {}).values():
        for piece in str(v or "").lower().split(","):
            piece = piece.strip()
            if piece:
                accepted.update(inflection_forms(piece))
    return bool(toks & accepted)


def build_word(w, ec, yd, tb_bi, tb_en=None):
    tb_en = tb_en or []
    # 构建层再兜底一次头词校验，任何张冠李戴或残缺缓存直接弃用，回退纯 ECDICT 干净数据
    if yd is not None and not is_valid_slim_dict(yd, w):
        yd = None
    yd = safe_dict(yd)
    simple = safe_list(safe_dict(yd.get("simple")).get("word")) or [{}]
    simple0 = safe_dict(simple[0])
    ecw = norm_ec_word(safe_dict(yd.get("ec")).get("word"))
    ind = safe_dict(yd.get("individual"))

    uk = norm_phonetic(ecw.get("ukphone") or simple0.get("ukphone") or "")
    us = norm_phonetic(ecw.get("usphone") or simple0.get("usphone") or "")
    ph = us or uk or ec.get("ph_ec", "")

    # 精简释义：优先 individual.trs，其次 ec.word.trs，最后 ECDICT
    tr = []
    tr_src = ind.get("trs") or ecw.get("trs") or []
    for item in tr_src:
        if not isinstance(item, dict):
            continue
        t = clean_tran_line(item.get("tran") or "")
        p = clean_html(item.get("pos") or "")
        if not t:
            continue
        line = f"{p} {t}".strip()
        if line not in tr:
            tr.append(line)
        if len(tr) >= 4:
            break
    if not tr:
        tr = ec.get("tr_ec", [])[:3]

    # 搭配合并：idiomatic 优先，其次 phrs
    collocs = []
    seen_c = set()
    idioms = []
    idiom_sents = []
    for it in safe_list(ind.get("idiomatic")):
        it = safe_dict(it)
        c = safe_dict(it.get("colloc"))
        en, zh = clean_html(c.get("en")), clean_html(c.get("zh"))
        if en and zh:
            idioms.append((en, zh))
        for s in safe_list(it.get("sents")):
            s = safe_dict(s)
            if s.get("en") and s.get("zh"):
                idiom_sents.append((s.get("en"), s.get("zh")))
    for it in safe_list(safe_dict(yd.get("phrs")).get("phrs")):
        it = safe_dict(it)
        en, zh = clean_html(it.get("headword")), clean_tran_line(it.get("translation"))
        if en and zh:
            idioms.append((en, zh))
    for en, zh in idioms:
        en_l = en.lower().strip()
        zh_c = zh.strip("； ")
        if not (2 <= len(en_l.split()) <= 6) or len(en_l) > 52 or len(zh_c) > 40:
            continue
        if en_l in seen_c:
            continue
        if not contains_lemma_sentence(en_l, w, ec.get("forms")):
            continue
        seen_c.add(en_l)
        collocs.append([en, zh_c])
        if len(collocs) >= 6:
            break

    # 例句收集：词性细分真题 (expand) + 真题汇总 + 双语权威例句 + Tatoeba 兜底
    ex_pool = []
    seen_e = set()

    def add_ex(en, zh, src, typ=None, prio=5, url=""):
        en = clean_html(en)
        zh = clean_html(zh) if zh else ""
        if not en or not zh:
            return
        nw = len(en.split())
        if nw < 4 or nw > 34 or len(en) > 240 or len(zh) > 180:
            return
        key = en.lower()
        if key in seen_e:
            return
        if not contains_lemma_sentence(en, w, ec.get("forms")):
            return
        seen_e.add(key)
        ex_pool.append((prio, nw, {"en": en, "zh": zh, "src": src or "", **({"ty": typ} if typ else {}), **({"u": url} if url else {})}))

    for wobj in safe_list(safe_dict(yd.get("expand")).get("word")):
        for tl in safe_list(safe_dict(wobj).get("transList")):
            content = safe_dict(safe_dict(tl).get("content"))
            for s in safe_list(content.get("sents")):
                s = safe_dict(s)
                typ = (s.get("type") or "").lower()
                if typ not in EXAM_TAGS:
                    tys = (s.get("type") or "")
                    typ = "cet4" if "CET4" in tys else ("cet6" if "CET6" in tys else ("ky" if "考研" in tys else ""))
                src = clean_html(s.get("source") or "")
                prio = 1 if s.get("sourceType") == "真题" else 3
                add_ex(s.get("sentOrig"), s.get("sentTrans"), src, typ if typ in EXAM_TAGS else None, prio)

    for s in safe_list(ind.get("pastExamSents")):
        s = safe_dict(s)
        src = clean_html(s.get("source") or "真题")
        typ = "ky" if ("考研" in src) else ("cet4" if ("CET4" in src or "四级" in src) else ("cet6" if ("CET6" in src or "六级" in src) else None))
        add_ex(s.get("en"), s.get("zh"), src, typ, 2 if nw_ok(s.get("en")) else 5)

    for s in safe_list(safe_dict(yd.get("blng")).get("sentence-pair")):
        s = safe_dict(s)
        add_ex(s.get("sentence"), s.get("sentence-translation"), clean_html(s.get("source") or "双语例句"), None, 3)
    for en_s, zh_s in idiom_sents:
        add_ex(en_s, zh_s, "惯用语例句", None, 3)

    # 优先真题短句 + 日常双语句：先按优先级与句长排序
    ex_pool.sort(key=lambda x: (x[0], abs(x[1] - 14), x[1]))
    examples = [x[2] for x in ex_pool[:4]]

    # 确保例句听写有一句 5-22 词的短句
    short_ok = any(5 <= len(e["en"].split()) <= 22 for e in examples)
    if not short_ok:
        for p, nw, obj in ex_pool:
            if 5 <= nw <= 22 and obj not in examples:
                examples.insert(0, obj)
                examples = examples[:4]
                break

    # 用 Tatoeba 双语句对补充（尤其补足真题缓存未覆盖的词），上限 4 句
    cur_keys = {x["en"].lower() for x in examples}
    for obj in tb_bi or []:
        if len(examples) >= 4:
            break
        k = obj["en"].lower()
        if k in cur_keys or not contains_lemma_sentence(obj["en"], w, ec.get("forms")):
            continue
        # 词数与长度已在上游过滤，避免重复且只保留含目标词变形的句子
        cur_keys.add(k)
        examples.append({kk: vv for kk, vv in obj.items() if vv})

    # 若仍不足 2 句英文例句，用带精确署名链接的 Tatoeba 纯英文原句兜底
    for obj in tb_en:
        if len(examples) >= 2:
            break
        k = obj["en"].lower()
        if k in cur_keys or not contains_lemma_sentence(obj["en"], w, ec.get("forms")):
            continue
        cur_keys.add(k)
        examples.append({kk: vv for kk, vv in obj.items() if vv})

    # 排序：真题来源优先，其次带中文翻译的句（方便中译英与翻译造句出题），英文兜底句在后
    examples.sort(key=lambda e: (0 if e.get("ty") else (1 if e.get("zh") else 2)))
    examples = examples[:4]

    # 真题标签交叉补充（ec.exam_type + 例句中出现的考试类型）
    tags = set(ec.get("tags_ec", []))
    for et in safe_list(safe_dict(yd.get("ec")).get("exam_type")):
        etu = str(et).upper()
        if etu in ("CET4", "四级"):
            tags.add("cet4")
        elif etu in ("CET6", "六级"):
            tags.add("cet6")
        elif "考研" in str(et):
            tags.add("ky")
    for e in examples:
        if e.get("ty") in EXAM_TAGS:
            tags.add(e["ty"])

    # 词形：优先 ECDICT 规范编码，补充有道中文标签
    forms = dict(ec.get("forms") or {})
    for wf_item in safe_list(ecw.get("wfs")):
        wf = safe_dict(safe_dict(wf_item).get("wf"))
        nm, val = clean_html(wf.get("name")), clean_html(wf.get("value"))
        if nm and val and nm not in forms:
            forms[nm] = val
    forms = dict(list(forms.items())[:6])

    # 同义词与词族
    syns = []
    for s in safe_list(safe_dict(yd.get("syno")).get("synos")):
        for x in safe_list(safe_dict(s).get("ws")):
            x = clean_html(x).lower()
            if x and x != w and WORD_RE.match(x) and x not in syns:
                syns.append(x)
            if len(syns) >= 8:
                break
        if len(syns) >= 8:
            break

    fam = []
    for r in safe_list(safe_dict(yd.get("rel_word")).get("rels")):
        rel = safe_dict(safe_dict(r).get("rel"))
        pos = clean_html(rel.get("pos") or "")
        for wd in safe_list(rel.get("words"))[:3]:
            wd = safe_dict(wd)
            ww, tt = clean_html(wd.get("word")), clean_tran_line(wd.get("tran"))
            if ww and tt and ww.lower() != w:
                fam.append({"w": ww, "p": pos, "t": tt})
            if len(fam) >= 6:
                break
        if len(fam) >= 6:
            break

    mn = clean_html(safe_dict(ind.get("mnemonic")).get("method") or "")
    if len(mn) > 120:
        mn = mn[:120]
    disc = safe_dict(ind.get("discriminate")).get("content") or ""
    disc = str(disc).strip()
    if len(disc) > 1400:
        disc = disc[:1400]

    collins = 0
    for ce in safe_list(safe_dict(yd.get("collins")).get("collins_entries")):
        st = safe_dict(ce).get("star")
        if str(st).isdigit():
            collins = max(collins, int(st))
    if not collins:
        collins = ec.get("collins", 0)

    return {
        "w": w,
        "ph": ph,
        "uk": uk,
        "us": us,
        "tr": tr,
        "c": collocs,
        "e": examples,
        "tags": sorted(tags),
        "forms": forms,
        "en": (ec.get("enDef") or [])[:2],
        "syn": syns,
        "fam": fam,
        "mn": mn,
        "disc": disc,
        "co": collins,
        "ox": ec.get("oxford", 0),
        "frq": ec.get("frq", 999999),
    }


def nw_ok(s):
    return 6 <= len((s or "").split()) <= 26


def compact_entry(d):
    """紧凑位置数组编码，显著减小 HTML 体积。
    索引说明见 src/core.js 的 unpackEntry：
    0:w 1:ph 2:uk 3:us 4:tr[] 5:c[[en,zh]] 6:e[{...}] 7:tags(位掩码 1=cet4,2=cet6,4=ky)
       8:forms{} 9:en[] 10:syn[] 11:fam[{w,p,t}] 12:mn 13:disc 14:co 15:ox 16:frq
    """
    mask = (1 if "cet4" in d["tags"] else 0) | (2 if "cet6" in d["tags"] else 0) | (4 if "ky" in d["tags"] else 0)
    return [d["w"], d["ph"], d["uk"], d["us"], d["tr"], d["c"], d["e"], mask,
            d["forms"], d["en"], d["syn"], d["fam"], d["mn"], d["disc"], d["co"], d["ox"], d["frq"]]


def run_build(cache_dir, ecdict_csv, out_json, tatoeba_zip="", manifest_path=""):
    exam, form_to_lemmas, lemma_forms = parse_ecdict(ecdict_csv)
    print(f"[build] ECDICT exam base words: {len(exam)}", flush=True)
    tb_bi, tb_en = load_tatoeba(tatoeba_zip, set(exam.keys()), form_to_lemmas)
    items = []
    no_colloc = 0
    no_ex = 0
    no_bi_ex = 0
    no_ph = 0
    clean_yd_used = 0
    for w in sorted(exam.keys()):
        yd = None
        p = pathlib.Path(cache_dir) / f"{w}.json"
        # 只加载通过严格词目/释义校验的干净缓存；投毒或骨架缓存一律不用
        if is_cache_good(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    yd = json.load(f)
            except Exception:
                yd = None
        if yd:
            clean_yd_used += 1
        d = build_word(w, exam[w], yd, tb_bi.get(w, []), tb_en.get(w, []))
        if not d["c"]:
            no_colloc += 1
        if not d["e"]:
            no_ex += 1
        if not any(e.get("zh") for e in d["e"]):
            no_bi_ex += 1
        if not d["ph"]:
            no_ph += 1
        items.append(compact_entry(d))
    print(f"[build] clean Youdao caches used: {clean_yd_used}/{len(items)}", flush=True)

    payload = {
        "meta": {
            "version": 1,
            "count": len(items),
            "generatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
            "sources": ["ECDICT (MIT)", "Youdao public dictionary web JSON (personal study only)", "Tatoeba CC-BY 2.0 FR (fallback examples with attribution)"],
        },
        "words": items,
    }
    pathlib.Path(out_json).parent.mkdir(parents=True, exist_ok=True)
    with open(out_json, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))

    counts = {
        "total": len(items),
        "cet4": sum(1 for d in items if d[7] & 1),
        "cet6": sum(1 for d in items if d[7] & 2),
        "ky": sum(1 for d in items if d[7] & 4),
        "withPhonetic": sum(1 for d in items if d[1]),
        "withCollocations": sum(1 for d in items if d[5]),
        "withExamples": sum(1 for d in items if d[6]),
        "withExamExample": sum(1 for d in items if any(e.get("ty") for e in d[6])),
        "withBilingualExample": sum(1 for d in items if any(e.get("zh") for e in d[6])),
        "avgCollocations": round(sum(len(d[5]) for d in items) / max(1, len(items)), 2),
        "avgExamples": round(sum(len(d[6]) for d in items) / max(1, len(items)), 2),
    }
    print("[build] STATS " + json.dumps(counts, ensure_ascii=False), flush=True)
    print(f"[build] missing colloc={no_colloc}, missing ex={no_ex}, missing ph={no_ph}, size={os.path.getsize(out_json)/1024/1024:.2f} MB", flush=True)
    if manifest_path:
        with open(manifest_path, "w", encoding="utf-8") as f:
            json.dump({"stats": counts, "generatedAt": payload["meta"]["generatedAt"]}, f, ensure_ascii=False, indent=2)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["fetch", "build", "all"])
    ap.add_argument("--cache-dir", required=True)
    ap.add_argument("--ecdict-csv", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--tatoeba-zip", default="")
    ap.add_argument("--manifest", default="")
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()

    exam, _, _ = parse_ecdict(args.ecdict_csv)
    words = sorted(exam.keys())
    if args.mode in ("fetch", "all"):
        run_fetch(words, args.cache_dir, args.workers)
    if args.mode in ("build", "all"):
        out = args.out or str(pathlib.Path(__file__).resolve().parent.parent / "data" / "vocab_core.json")
        manifest = args.manifest or str(pathlib.Path(out).parent / "manifest.json")
        run_build(args.cache_dir, args.ecdict_csv, out, args.tatoeba_zip, manifest)


if __name__ == "__main__":
    main()
