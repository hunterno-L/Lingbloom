/* ==========================================================================
 * Aether English Trainer — Core Pure Logic
 * 纯逻辑层（无 DOM 依赖）：词目编码、去重合并、导入导出、FSRS 分能力排程、
 * 拼写/听写评分、AI 提示词构建与 JSON 容错解析、本地备份迁移。
 * 兼容 Node 单元测试与浏览器内联运行。
 * ========================================================================== */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./vendor/ts-fsrs.cjs'));
  } else {
    root.TrainerCore = factory(root.FSRS);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (FSRS) {
  'use strict';

  const MODES = [
    { key: 'recog', label: '看词释义', short: '看词释义', skillLabel: '看词识义', group: '看词识义', desc: '看英文，回忆中文' },
    { key: 'listen', label: '听音辨义', short: '听音辨义', skillLabel: '听音辨义', group: '听音辨义', desc: '听发音，回忆意思' },
    { key: 'zh2en', label: '中译英', short: '中译英', skillLabel: '主动回忆', group: '主动回忆', desc: '看中文，回忆英文' },
    { key: 'spell', label: '单词听写', short: '单词听写', skillLabel: '拼写', group: '拼写', desc: '听发音，拼写单词' },
    { key: 'sentListen', label: '例句听写', short: '例句听写', skillLabel: '例句听写', group: '综合听力', desc: '听完整句子并写下来' },
    { key: 'produce', label: '翻译造句', short: '翻译造句', skillLabel: '造句', group: '造句', desc: '使用学过的单词翻译句子' },
  ];
  const MODE_MAP = {};
  MODES.forEach(m => { MODE_MAP[m.key] = m; });

  const TAG_LABELS = { cet4: '四级', cet6: '六级', ky: '考研' };
  const TAG_KEYS = ['cet4', 'cet6', 'ky'];
  const TAG_MASKS = { cet4: 1, cet6: 2, ky: 4 };

  const AI_PROVIDERS = [
    { id: 'deepseek', name: 'DeepSeek（深度求索）', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { id: 'ark', name: '火山方舟 · 豆包', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-250615' },
    { id: 'qwen', name: '阿里云百炼 · 通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    { id: 'moonshot', name: 'Moonshot · Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    { id: 'localproxy', name: '本地代理（scripts/ai_proxy.py，防浏览器跨域）', baseUrl: 'http://127.0.0.1:8787/v1', model: 'deepseek-chat' },
    { id: 'custom', name: '自定义 OpenAI 兼容接口', baseUrl: '', model: '' },
  ];

  function clamp(n, lo, hi) {
    n = Number(n);
    if (!Number.isFinite(n)) return lo;
    return Math.min(hi, Math.max(lo, n));
  }

  function normalizeKey(w) {
    return String(w || '')
      .replace(/[’‘]/g, "'")
      .replace(/[“”]/g, '"')
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase();
  }

  function tagsToMask(tags) {
    return (tags || []).reduce((m, t) => m | (TAG_MASKS[t] || 0), 0);
  }

  function maskToTags(mask) {
    const out = [];
    if (mask & 1) out.push('cet4');
    if (mask & 2) out.push('cet6');
    if (mask & 4) out.push('ky');
    return out;
  }

  function normTagToken(t) {
    const s = String(t || '').trim().toLowerCase();
    if (!s) return null;
    if (s === 'cet4' || s === 'cet-4' || s === '四级' || s === '4级') return 'cet4';
    if (s === 'cet6' || s === 'cet-6' || s === '六级' || s === '6级') return 'cet6';
    if (s === 'ky' || s === '考研' || s === '考研英语') return 'ky';
    return null;
  }

  function parseTagList(raw) {
    if (raw == null) return { tags: [], customTags: [] };
    const arr = Array.isArray(raw) ? raw : String(raw).split(/[\s,，、;；|/]+/);
    const tags = new Set();
    const customTags = new Set();
    for (const item of arr) {
      const s = String(item || '').trim();
      if (!s) continue;
      const std = normTagToken(s);
      if (std) tags.add(std);
      else customTags.add(s);
    }
    return { tags: TAG_KEYS.filter(k => tags.has(k)), customTags: Array.from(customTags) };
  }

  function uniqStrings(arr) {
    const out = [];
    const seen = new Set();
    for (const x of arr || []) {
      const s = String(x == null ? '' : x).trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out;
  }

  function parseCollocationInput(raw) {
    if (!raw) return [];
    let items = [];
    if (Array.isArray(raw)) {
      items = raw.map(it => {
        if (Array.isArray(it)) return [String(it[0] || '').trim(), String(it[1] || '').trim()];
        if (it && typeof it === 'object') {
          const en = it.en || it.phrase || it.headword || it.text || '';
          const zh = it.zh || it.translation || it.cn || '';
          return [String(en).trim(), String(zh).trim()];
        }
        return splitPairLine(String(it || ''));
      });
    } else {
      items = String(raw).split(/\r?\n/).map(l => splitPairLine(l)).filter(p => p[0]);
    }
    const out = [];
    const seen = new Set();
    for (const p of items) {
      const en = String((p && p[0]) || '').trim();
      const zh = String((p && p[1]) || '').trim();
      if (!en) continue;
      const k = en.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push([en, zh]);
    }
    return out;
  }

  function splitPairLine(line) {
    const s = String(line || '').trim();
    if (!s) return ['', ''];
    for (const sep of [' = ', ' =', '= ', '=', ' ｜ ', '｜', ' | ', '|', ' - ', '\t']) {
      const idx = s.indexOf(sep);
      if (idx > 0) return [s.slice(0, idx).trim(), s.slice(idx + sep.length).trim()];
    }
    return [s, ''];
  }

  function parseExampleInput(raw) {
    if (!raw) return [];
    const list = Array.isArray(raw) ? raw : String(raw).split(/\r?\n/);
    const out = [];
    const seen = new Set();
    for (const it of list) {
      let en = '', zh = '', src = '';
      if (Array.isArray(it)) {
        en = String(it[0] || '').trim(); zh = String(it[1] || '').trim();
      } else if (it && typeof it === 'object') {
        en = String(it.en || it.sentence || it.example || it.eng || '').trim();
        zh = String(it.zh || it.translation || it.ch || it.cn || '').trim();
        src = String(it.src || it.source || '').trim();
      } else {
        const p = splitPairLine(it);
        en = p[0]; zh = p[1];
      }
      en = en.replace(/<\/?b>/gi, '').replace(/\s+/g, ' ').trim();
      if (!en) continue;
      const k = en.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ en, zh, src: src || '自定义' });
    }
    return out;
  }

  function packEntry(w) {
    return [
      w.w, w.ph || '', w.uk || '', w.us || '', w.tr || [], w.c || [], w.e || [],
      tagsToMask(w.tags || []), w.forms || {}, w.en || [], w.syn || [], w.fam || [],
      w.mn || '', w.disc || '', w.co || 0, w.ox || 0, w.frq == null ? 999999 : w.frq,
    ];
  }

  function unpackEntry(a) {
    if (a && !Array.isArray(a) && typeof a === 'object' && a.w) {
      return Object.assign({ key: normalizeKey(a.w), uk: '', us: '', forms: {}, en: [], syn: [], fam: [], mn: '', disc: '', co: 0, ox: 0, frq: 999999, c: [], e: [], tr: [], tags: [], customTags: [] }, a, { key: normalizeKey(a.w) });
    }
    return {
      w: a[0], key: normalizeKey(a[0]), ph: a[1] || '', uk: a[2] || '', us: a[3] || '',
      tr: a[4] || [], c: a[5] || [], e: a[6] || [], tags: maskToTags(a[7] || 0),
      forms: a[8] || {}, en: a[9] || [], syn: a[10] || [], fam: a[11] || [],
      mn: a[12] || '', disc: a[13] || '', co: a[14] || 0, ox: a[15] || 0, frq: a[16] == null ? 999999 : a[16],
      customTags: [], customListIds: [], custom: false,
    };
  }

  function mergeExamples(a, b) {
    const out = [];
    const seen = new Set();
    for (const e of [...(a || []), ...(b || [])]) {
      if (!e || !e.en) continue;
      const k = String(e.en).toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
    return out.slice(0, 12);
  }

  function mergeCollocs(a, b) {
    const out = [];
    const seen = new Set();
    for (const c of [...(a || []), ...(b || [])]) {
      const en = Array.isArray(c) ? c[0] : (c && c.en);
      const zh = Array.isArray(c) ? (c[1] || '') : ((c && c.zh) || '');
      if (!en) continue;
      const k = String(en).toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push([String(en), String(zh)]);
    }
    return out.slice(0, 16);
  }

  function buildWordIndexFromEntries(builtinEntries, overrides, customWords, hidden) {
    const map = new Map();
    const overrideMap = overrides || {};
    const hiddenSet = new Set((hidden || []).map(normalizeKey));

    for (const raw of builtinEntries || []) {
      const e = Array.isArray(raw) ? unpackEntry(raw) : Object.assign({ customTags: [], customListIds: [] }, raw);
      const key = normalizeKey(e.w || e.key);
      if (!key) continue;
      e.key = key;
      if (!map.has(key)) {
        map.set(key, Object.assign({ customTags: [], customListIds: [] }, e));
      } else {
        const prev = map.get(key);
        prev.tags = TAG_KEYS.filter(t => prev.tags.includes(t) || (e.tags || []).includes(t));
        prev.tr = prev.tr && prev.tr.length ? prev.tr : (e.tr || []);
        prev.c = mergeCollocs(prev.c, e.c);
        prev.e = mergeExamples(prev.e, e.e);
      }
    }

    // 先合入自定义词表（同名已有词条不覆盖已有释义，只补充缺失字段与标签/自定义归属）
    const customArr = Array.isArray(customWords)
      ? customWords
      : Object.keys(customWords || {}).map(k => customWords[k]);
    for (const raw of customArr) {
      if (!raw || !raw.w) continue;
      const key = normalizeKey(raw.w);
      const parsedTags = parseTagList(raw.tags || []);
      const customTags = uniqStrings([...(raw.customTags || []), ...parsedTags.customTags]);
      if (!map.has(key)) {
        map.set(key, {
          w: String(raw.w).trim(), key,
          ph: String(raw.ph || raw.phonetic || '').replace(/^\//, '').replace(/\/$/, ''),
          uk: raw.uk || '', us: raw.us || '',
          tr: Array.isArray(raw.tr) ? raw.tr.slice() : (raw.tr ? [String(raw.tr)] : []),
          c: parseCollocationInput(raw.c || raw.collocations || []),
          e: parseExampleInput(raw.e || raw.examples || []),
          tags: parsedTags.tags,
          forms: raw.forms || {}, en: raw.en || [], syn: raw.syn || [], fam: raw.fam || [],
          mn: raw.mn || '', disc: raw.disc || '', co: raw.co || 0, ox: 0, frq: 999999,
          customTags, customListIds: (raw.customListIds || []).slice(), custom: true,
          createdAt: raw.createdAt || 0,
        });
      } else {
        const prev = map.get(key);
        if (!prev.ph && (raw.ph || raw.phonetic)) prev.ph = String(raw.ph || raw.phonetic).replace(/^\//, '').replace(/\/$/, '');
        prev.tr = prev.tr && prev.tr.length ? prev.tr : (Array.isArray(raw.tr) ? raw.tr : (raw.tr ? [raw.tr] : []));
        prev.c = mergeCollocs(prev.c, parseCollocationInput(raw.c || raw.collocations || []));
        prev.e = mergeExamples(prev.e, parseExampleInput(raw.e || raw.examples || []));
        prev.tags = TAG_KEYS.filter(t => prev.tags.includes(t) || parsedTags.tags.includes(t));
        prev.customTags = uniqStrings([...(prev.customTags || []), ...customTags]);
        prev.customListIds = uniqStrings([...(prev.customListIds || []), ...(raw.customListIds || [])]);
        prev.forms = Object.assign({}, raw.forms || {}, prev.forms || {});
        prev.hasCustomInfo = true;
      }
    }

    // 最后应用用户覆盖（释义修正、AI 保存的新例句、自定义标签、词表归属）——优先级最高
    for (const key of Object.keys(overrideMap)) {
      const o = overrideMap[key] || {};
      const k = normalizeKey(key);
      if (!map.has(k)) continue;
      const prev = map.get(k);
      if (Array.isArray(o.tr) && o.tr.length) prev.tr = o.tr.slice();
      if (o.ph) prev.ph = String(o.ph).replace(/^\//, '').replace(/\/$/, '');
      if (o.uk) prev.uk = o.uk;
      if (o.us) prev.us = o.us;
      prev.c = mergeCollocs(prev.c, parseCollocationInput(o.c || o.extraCollocations || []));
      prev.e = mergeExamples(o.extraExamples || [], prev.e);
      const ot = parseTagList(o.tags || []);
      prev.tags = TAG_KEYS.filter(t => prev.tags.includes(t) || ot.tags.includes(t));
      prev.customTags = uniqStrings([...(prev.customTags || []), ...(o.customTags || []), ...ot.customTags]);
      prev.customListIds = uniqStrings([...(prev.customListIds || []), ...(o.customListIds || [])]);
      if (o.note) prev.note = o.note;
    }

    return Array.from(map.values()).filter(e => !hiddenSet.has(e.key));
  }

  /* --------------------------- CSV / Import / Export --------------------------- */

  function parseCSVText(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQ = false;
    let i = 0;
    const s = String(text || '').replace(/^\uFEFF/, '');
    while (i < s.length) {
      const ch = s[i];
      if (inQ) {
        if (ch === '"') {
          if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
          inQ = false; i++; continue;
        }
        field += ch; i++; continue;
      }
      if (ch === '"' && field.trim() === '') { inQ = true; field = ''; i++; continue; }
      if (ch === ',') { row.push(field.trim()); field = ''; i++; continue; }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && s[i + 1] === '\n') i++;
        row.push(field.trim()); rows.push(row); row = []; field = ''; i++; continue;
      }
      field += ch; i++;
    }
    if (field.length || row.length) { row.push(field.trim()); rows.push(row); }
    return rows.filter(r => r.some(c => c !== ''));
  }

  const HEADER_MAP = {
    w: ['word', '单词', '词汇', 'headword', '英文', '词条'],
    ph: ['phonetic', 'ph', '音标', '音標'],
    tr: ['translation', 'tr', 'meaning', '释义', '中文', '翻译', '词义'],
    c: ['collocations', 'collocation', 'phrases', 'phrase', 'c', '搭配', '短语', '常用搭配'],
    e: ['examples', 'example', 'e', '例句', '例句英文'],
    tags: ['tags', 'tag', '标签', '词库', '词表'],
  };

  function matchHeaderCell(cell) {
    const s = String(cell || '').trim().toLowerCase();
    for (const k of Object.keys(HEADER_MAP)) {
      if (HEADER_MAP[k].some(h => h.toLowerCase() === s)) return k;
    }
    return null;
  }

  function normTrList(raw) {
    if (!raw) return [];
    if (Array.isArray(raw)) {
      return uniqStrings(raw.map(x => {
        if (typeof x === 'string') return cleanTrText(x);
        if (x && typeof x === 'object') return cleanTrText(`${x.pos || x.type || ''} ${x.tran || x.translation || ''}`);
        return '';
      }));
    }
    return String(raw).split(/\r?\n/).map(cleanTrText).filter(Boolean);
  }

  function cleanTrText(s) {
    return String(s || '')
      .replace(/<\/?b>/gi, '')
      .replace(/^\s*([a-z]+\.)\s*/i, '$1 ')
      .trim();
  }

  function entryFromFields(f, lineNo, errors) {
    const wRaw = String(f.w || '').trim().replace(/^[·•\-—*]\s*/, '');
    const w = wRaw;
    const key = normalizeKey(w);
    if (!key || !/^[A-Za-z][A-Za-z' -]*$/.test(w) || w.split(/\s+/).length > 5) {
      if (errors) errors.push({ line: lineNo || 0, reason: `无法识别的词条「${(wRaw || f.rawPreview || '').slice(0, 24)}」` });
      return null;
    }
    const tr = normTrList(f.tr);
    const { tags, customTags } = parseTagList(f.tagsRaw != null ? f.tagsRaw : f.tags);
    const customTagsAll = uniqStrings([...(f.customTags || []), ...customTags]);
    const c = parseCollocationInput(f.c);
    const e = parseExampleInput(f.e);
    return {
      w: w.toLowerCase(), key, ph: String(f.ph || '').trim().replace(/^\//, '').replace(/\/$/, ''),
      tr, c, e, tags, customTags: customTagsAll,
      forms: f.forms || {}, customListIds: f.customListIds || [],
    };
  }

  function parseWordImport(text, options) {
    options = options || {};
    const errors = [];
    const rawEntries = [];
    const s = String(text || '').replace(/^\uFEFF/, '').trim();
    if (!s) return { entries: [], stats: { rows: 0, valid: 0, duplicatesInFile: 0 }, errors: [{ line: 0, reason: '导入内容为空' }] };

    if (options.format === 'json' || s.startsWith('[') || s.startsWith('{')) {
      try {
        let data = JSON.parse(s);
        if (data && !Array.isArray(data) && Array.isArray(data.words)) data = data.words;
        if (!Array.isArray(data)) throw new Error('JSON 顶层需要是词条数组');
        data.forEach((it, idx) => {
          if (!it || typeof it !== 'object') { errors.push({ line: idx + 1, reason: '非对象条目' }); return; }
          const trRaw = it.tr != null ? it.tr : (it.translation != null ? it.translation : (it.meaning != null ? it.meaning : it['释义']));
          const f = {
            w: it.w || it.word || it.headword || it['单词'],
            ph: it.ph || it.phonetic || it['音标'],
            tr: trRaw,
            c: it.c || it.collocations || it.collocation || it.phrases || it['搭配'] || it['短语'],
            e: it.e || it.examples || it.example || it['例句'],
            tagsRaw: it.tags != null ? it.tags : (it.tag != null ? it.tag : it['标签']),
            customListIds: it.customListIds || [],
          };
          const ent = entryFromFields(f, idx + 1, errors);
          if (ent) rawEntries.push(ent);
        });
      } catch (e) {
        errors.push({ line: 0, reason: 'JSON 解析失败：' + (e.message || e) });
      }
    } else {
      // 判断是否 CSV（含引号包裹逗号或表头行）
      const firstLine = s.split(/\r?\n/)[0] || '';
      const looksCSV = firstLine.includes(',') && (firstLine.split(',').length >= 2) &&
        (matchHeaderCell(firstLine.split(',')[0]) === 'w' || /,".*,.*"/.test(s) || options.format === 'csv');
      if (looksCSV || (options.format === 'csv')) {
        const rows = parseCSVText(s);
        if (rows.length) {
          const hdr = rows[0].map(matchHeaderCell);
          const hasHeader = hdr.some(Boolean);
          if (hasHeader) {
            for (let r = 1; r < rows.length; r++) {
              const row = rows[r];
              const f = { rawPreview: row.join(' ') };
              hdr.forEach((colKey, ci) => { if (colKey && f[colKey] == null) f[colKey] = row[ci]; });
              if (f.tags != null) f.tagsRaw = f.tags;
              const ent = entryFromFields(f, r + 1, errors);
              if (ent) rawEntries.push(ent);
            }
          } else {
            rows.forEach((row, r) => {
              const f = fieldsByPosition(row);
              const ent = entryFromFields(f, r + 1, errors);
              if (ent) rawEntries.push(ent);
            });
          }
        }
      } else {
        s.split(/\r?\n/).forEach((line, idx) => {
          const original = line;
          if (!original.trim() || original.trim().startsWith('#')) return;
          let rest = original.replace(/^\s*\d{1,4}[.、)]?\s+(?=[A-Za-z])/, '');
          const f = { rawPreview: original.trim() };
          let wPart = '', rem = '';
          if (rest.includes('\t')) {
            const parts = rest.split('\t');
            wPart = parts[0]; rem = parts.slice(1).join('\t');
          } else if (/[|｜]/.test(rest)) {
            const parts = rest.split(/\s*[|｜]\s*/);
            wPart = parts[0]; rem = parts.slice(1).join(' | ');
          } else if (/\s+-\s+/.test(rest)) {
            const parts = rest.split(/\s+-\s+/);
            wPart = parts[0]; rem = parts.slice(1).join(' - ');
          } else if (/^\s*[A-Za-z][A-Za-z' -]*?\s+[一-鿿]/.test(rest)) {
            const m = rest.match(/^\s*([A-Za-z][A-Za-z' -]*?)\s+([一-鿿].*)$/);
            wPart = m ? m[1] : ''; rem = m ? m[2] : '';
          } else {
            const parts = rest.trim().split(/\s+/);
            wPart = parts.shift() || '';
            rem = parts.join(' ');
          }
          f.w = wPart;
          // 若 rem 首段像音标，拆出音标
          const phMatch = rem.match(/^(\/[^^\/]{1,50}\/|\[[^\]\n]{1,50}\]|[əɪʊɔɑæʌθðʃʒŋˈˌ][^\s,，;；]{1,30})\s+(.*)$/);
          if (phMatch && !/[一-鿿]/.test(phMatch[1])) {
            f.ph = phMatch[1]; f.tr = phMatch[2];
          } else {
            f.tr = rem;
          }
          const ent = entryFromFields(f, idx + 1, errors);
          if (ent) rawEntries.push(ent);
        });
      }
    }

    // 批次内按 key 去重并合并信息
    const byKey = new Map();
    let dup = 0;
    for (const e of rawEntries) {
      if (byKey.has(e.key)) {
        dup++;
        const prev = byKey.get(e.key);
        prev.tags = TAG_KEYS.filter(t => prev.tags.includes(t) || e.tags.includes(t));
        prev.customTags = uniqStrings([...prev.customTags, ...e.customTags]);
        prev.tr = prev.tr.length ? prev.tr : e.tr;
        prev.ph = prev.ph || e.ph;
        prev.c = mergeCollocs(prev.c, e.c);
        prev.e = mergeExamples(prev.e, e.e);
      } else {
        byKey.set(e.key, Object.assign({}, e));
      }
    }
    const entries = Array.from(byKey.values());
    return { entries, stats: { rows: rawEntries.length, valid: entries.length, duplicatesInFile: dup }, errors };
  }

  function fieldsByPosition(row) {
    const f = { w: row[0] || '', rawPreview: row.join(' ') };
    const trParts = [];
    for (let i = 1; i < row.length; i++) {
      const c = String(row[i] || '').trim();
      if (!c) continue;
      if (!f.ph && (/\/.+\/|^\[.*\]|[əɪʊɔɑæʌθðʃʒŋːˈˌә]/.test(c)) && !/[一-鿿]/.test(c)) { f.ph = c; continue; }
      if (/(四级|六级|考研|cet4|cet6|\bky\b)/i.test(c) && c.length < 40) { f.tagsRaw = (f.tagsRaw ? f.tagsRaw + ' ' : '') + c; continue; }
      if (/[=｜]/.test(c) && !/[一-鿿].*[=｜]/.test(c)) { f.c = (f.c ? f.c + '\n' : '') + c; continue; }
      if (trParts.length === 0 && /[一-鿿]/.test(c)) { trParts.push(c); continue; }
      if (!f.e && /[.!?]$/.test(c)) { f.e = c; continue; }
      trParts.push(c);
    }
    f.tr = trParts.join('；');
    return f;
  }

  function csvCell(v) {
    const s = String(v == null ? '' : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function toCSV(words) {
    const rows = [['单词', '音标', '释义', '搭配', '例句', '标签']];
    for (const raw of words || []) {
      const w = Array.isArray(raw) ? unpackEntry(raw) : raw;
      rows.push([
        w.w || '',
        w.ph || '',
        (w.tr || []).join('\n'),
        (w.c || []).map(p => `${p[0]} = ${p[1] || ''}`).join('\n'),
        (w.e || []).map(e => e.zh ? `${e.en} | ${e.zh}` : e.en).join('\n'),
        [...(w.tags || []).map(t => TAG_LABELS[t] || t), ...(w.customTags || [])].join(';'),
      ]);
    }
    return '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
  }

  function toTXT(words) {
    return (words || []).map(raw => {
      const w = Array.isArray(raw) ? unpackEntry(raw) : raw;
      return `${w.w}\t${(w.tr || []).join('；')}`;
    }).join('\n');
  }

  /* --------------------------- FSRS Scheduling --------------------------- */

  const fsrsCache = new Map();
  function getFsrs(opts) {
    opts = opts || {};
    const key = JSON.stringify([
      clamp(opts.requestRetention == null ? 0.9 : opts.requestRetention, 0.7, 0.97),
      opts.maximumInterval || 365,
      opts.enableFuzz === true,
    ]);
    if (!fsrsCache.has(key)) {
      fsrsCache.set(key, FSRS.fsrs({
        request_retention: clamp(opts.requestRetention == null ? 0.9 : opts.requestRetention, 0.7, 0.97),
        maximum_interval: opts.maximumInterval || 365,
        enable_fuzz: opts.enableFuzz === true,
      }));
    }
    return fsrsCache.get(key);
  }

  function toISO(d) {
    const dt = d instanceof Date ? d : new Date(d);
    return isNaN(dt.getTime()) ? new Date().toISOString() : dt.toISOString();
  }

  function plainCard(card) {
    const c = Object.assign({}, card);
    c.due = toISO(card.due);
    if (card.last_review) c.last_review = toISO(card.last_review);
    if (typeof c.learning_steps !== 'number') c.learning_steps = 0;
    return c;
  }

  function hydrateCard(sc) {
    const c = Object.assign({}, sc);
    c.due = new Date(c.due);
    if (c.last_review) c.last_review = new Date(c.last_review);
    if (typeof c.learning_steps !== 'number') c.learning_steps = 0;
    return c;
  }

  function initialSkillState(nowMs) {
    nowMs = nowMs == null ? Date.now() : nowMs;
    return {
      card: plainCard(FSRS.createEmptyCard(new Date(nowMs))),
      mastery: 0,
      reviews: 0,
      lastReview: 0,
      lastRating: 0,
    };
  }

  function applyRating(skillState, rating, nowMs, opts) {
    opts = opts || {};
    nowMs = nowMs == null ? Date.now() : nowMs;
    rating = Math.round(clamp(rating, 1, 4));
    const st = skillState || initialSkillState(nowMs);
    const oldMastery = clamp(st.mastery || 0, 0, 100);
    const inst = getFsrs(opts);
    const card = st.card ? hydrateCard(st.card) : FSRS.createEmptyCard(new Date(nowMs));
    const out = inst.next(card, new Date(nowMs), rating);
    const nc = plainCard(out.card);

    const stabScore = nc.stability > 0 ? Math.min(1, Math.log2(1 + nc.stability) / Math.log2(15)) : 0;
    const gradeScore = rating === 1 ? 0 : (rating === 2 ? 0.45 : 1);
    const raw = 0.5 * gradeScore + 0.5 * stabScore;
    const reviews = (st.reviews || 0) + 1;
    const newMastery = Math.round(clamp(
      (st.reviews || 0) === 0 ? raw * 100 : (0.3 * oldMastery + 0.7 * raw * 100),
      0, 100
    ));
    return {
      card: nc,
      due: nc.due,
      stability: nc.stability || 0,
      difficulty: nc.difficulty || 0,
      state: nc.state || 0,
      mastery: newMastery,
      reviews,
      lastReview: nowMs,
      lastRating: rating,
      scheduledDays: nc.scheduled_days || 0,
    };
  }

  function retrievability(skillState, atMs) {
    if (!skillState || !skillState.card) return 1;
    const st = Number(skillState.card.stability || 0);
    if (st <= 0) return skillState.reviews ? 0.5 : 1;
    atMs = atMs == null ? Date.now() : atMs;
    const inst = getFsrs({ enableFuzz: false });
    let val = inst.get_retrievability(hydrateCard(skillState.card), new Date(atMs));
    if (typeof val === 'string') {
      val = parseFloat(val.replace('%', ''));
      if (val > 1) val = val / 100;
    } else if (val > 1) {
      val = val / 100;
    }
    return clamp(val, 0, 1);
  }

  function masteryDots(m) {
    return clamp(Math.round((m || 0) / 20), 0, 5);
  }

  function abilityStatus(skillState) {
    if (!skillState || !skillState.reviews) return { level: 'new', label: '未练习', color: 'grey', dots: 0 };
    const m = skillState.mastery || 0;
    const s = (skillState.card && skillState.card.stability) || 0;
    if (m >= 70 && s >= 2.5 && skillState.lastRating !== 1) {
      return { level: 'mastered', label: '已掌握', color: 'green', dots: masteryDots(m) };
    }
    if (skillState.lastRating === 1 && m < 45) {
      return { level: 'weak', label: '未掌握', color: 'red', dots: masteryDots(m) };
    }
    return { level: 'shaky', label: '不熟练', color: 'yellow', dots: masteryDots(m) };
  }

  function wordOverallMastery(wordProgress) {
    const skills = (wordProgress && wordProgress.skills) || {};
    const states = Object.keys(skills).map(k => skills[k]).filter(s => s && s.reviews > 0);
    if (!states.length) return 0;
    const practicedAvg = states.reduce((a, s) => a + (s.mastery || 0), 0) / states.length;
    const allAvg = MODES.reduce((a, m) => a + ((skills[m.key] && skills[m.key].mastery) || 0), 0) / MODES.length;
    return Math.round(0.7 * practicedAvg + 0.3 * allAvg);
  }

  function mulberry32(seed) {
    let a = (seed == null ? 1 : seed) >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * 组卷逻辑：
   *  1. 优先当前已到期复习（tier 0），其次 30 分钟内即将到期（tier 1）；
   *  2. 没有到期项时优先未练过的能力（tier 2-new，品牌新词受每日新词上限约束）；
   *  3. 都没有时从未到期的复习项里挑最薄弱/最接近到期的（tier 3）；
   *  4. 同一词在混合练习中按能力掌握度分配权重：掌握越差，被抽中概率越高。
   */
  function planSession(params) {
    const words = (params.words || []).filter(Boolean);
    const goal = Math.round(clamp(params.goal || 30, 1, 500));
    if (!words.length) return [];
    const validModes = (params.modes || []).filter(m => MODE_MAP[m]);
    const modes = validModes.length ? validModes : ['recog'];
    const nowMs = params.nowMs == null ? Date.now() : params.nowMs;
    const progress = params.progress || {};
    const newPerDayLimit = params.newPerDayLimit == null ? 30 : Math.max(0, params.newPerDayLimit);
    const newTodayCount = Math.max(0, params.newTodayCount || 0);
    const newBudget = Math.max(0, newPerDayLimit - newTodayCount);
    const rng = mulberry32(params.seed == null ? 42 : params.seed);

    const poolAll = [];
    const anyExampleInWords = words.some(w => Array.isArray(w.e) && w.e.length > 0);
    for (const w of words) {
      const hasExamples = Array.isArray(w.e) && w.e.length > 0;
      const key = w.key || normalizeKey(w.w);
      const wp = progress[key] || {};
      const skills = wp.skills || {};
      let totalRevs = 0;
      for (const m of MODES) totalRevs += (skills[m.key] && skills[m.key].reviews) || 0;
      const wordIsNew = totalRevs === 0;
      for (const m of modes) {
        // 例句听写与中译造句优先选择有例句的词；只有当整个范围都没有例句时才兜底放开
        if (anyExampleInWords && (m === 'sentListen' || m === 'produce') && !hasExamples) continue;
        const st = skills[m] || null;
        const reviews = (st && st.reviews) || 0;
        const mastery = (st && st.mastery) || 0;
        const dueMs = st && st.card && st.card.due ? Date.parse(st.card.due) : 0;
        let tier = 3;
        if (reviews > 0 && dueMs <= nowMs) tier = 0;
        else if (reviews > 0 && dueMs <= nowMs + 30 * 60000) tier = 1;
        else if (reviews === 0) tier = 2;
        const frq = w.frq || 999999;
        poolAll.push({ key, w: w.w, mode: m, tier, reviews, mastery, dueMs, frq, wordIsNew });
      }
    }

    const chosen = [];
    const selectedNewWords = new Set();
    const chosenNewKeys = [];
    const rootUseCount = Object.create(null);
    const clashCache = new Map();
    const assocPick = params.assocPick === true;
    const relIndex = params.relIndex || null;
    const assocMap = params.assocMap || null;

    const assocScoreOf = (key) => {
      if (!assocMap) return 0;
      const info = assocMap instanceof Map ? assocMap.get(key) : assocMap[key];
      return info && typeof info.score === 'number' ? info.score : 0;
    };
    const rootIdsOfKey = (key) => {
      if (!relIndex || typeof relIndex.rootIdsOf !== 'function') return [];
      return relIndex.rootIdsOf(key) || [];
    };
    const hasNewSynClash = (key, newKeys) => {
      if (!relIndex || !newKeys.length) return false;
      let set = clashCache.get(key);
      if (!set) {
        const arr = [];
        if (typeof relIndex.synOf === 'function') arr.push(...(relIndex.synOf(key) || []).slice(0, 8));
        if (typeof relIndex.confOf === 'function') {
          for (const c of (relIndex.confOf(key) || [])) arr.push(...(c.others || []));
        }
        set = new Set(arr);
        clashCache.set(key, set);
      }
      for (const k of newKeys) if (set.has(k)) return true;
      return false;
    };

    let guard = 0;
    while (chosen.length < goal && guard++ < goal * 100) {
      const last = chosen[chosen.length - 1];
      const lastPair = last ? last.w + '|' + last.mode : null;
      const prevPair = chosen.length > 1 ? chosen[chosen.length - 2].w + '|' + chosen[chosen.length - 2].mode : null;
      const lastWord = last ? last.key : null;

      // 预算过滤
      const budgeted = poolAll.filter(p => {
        if (!p.wordIsNew) return true;
        return selectedNewWords.has(p.key) || selectedNewWords.size < newBudget;
      });
      if (!budgeted.length) break;

      // 优先层级选择
      const has0 = budgeted.some(p => p.tier === 0);
      const has1 = budgeted.some(p => p.tier === 1);
      const has2 = budgeted.some(p => p.tier === 2);
      let tierPool = budgeted.filter(p => has0 ? p.tier === 0 : (has1 ? p.tier === 1 : (has2 ? p.tier === 2 : true)));

      // 新词层内按词频优先（高频词先学），并给一点随机扰动避免死板的字母序
      if (!has0 && !has1 && has2) {
        const minFrq = Math.min.apply(null, tierPool.map(p => p.frq));
        // 以最高频的一批新词作为优先教学窗口（频率排名越小越常用）
        const cutoff = Math.max(1500, minFrq * 2.5);
        const freqWindow = tierPool.filter(p => p.frq <= cutoff);
        if (freqWindow.length >= Math.min(4, modes.length)) {
          tierPool = freqWindow;
          // 关联选词开启时，允许有强熟词支点（非冷僻词）的优质派生/同根新词进入候选窗
          if (assocPick && assocMap) {
            const extraAnchored = poolAll.filter(p => p.tier === 2 && !freqWindow.includes(p) && assocScoreOf(p.key) >= 3 && p.frq <= 60000);
            if (extraAnchored.length) tierPool = freqWindow.concat(extraAnchored.slice(0, 12));
          }
        }
      }

      // 排除最近 2 次出现过的相同 (词, 模式)，若还有其它候选
      let candidates = tierPool.filter(p => {
        const pair = p.w + '|' + p.mode;
        return pair !== lastPair && pair !== prevPair;
      });
      if (!candidates.length) {
        candidates = tierPool.filter(p => (p.w + '|' + p.mode) !== lastPair);
      }
      if (!candidates.length) candidates = tierPool;

      // 尽量不让同一个单词紧挨着出现（除非整个池子只剩这一个词）
      const diffWord = candidates.filter(p => p.key !== lastWord);
      if (diffWord.length) candidates = diffWord;

      // 关联选词只作用于「初次学习」新词层；复习层完全脱离关联独立回忆
      if (assocPick && !has0 && !has1 && has2 && chosen.length) {
        // 陌生近义词只在初学相邻窗口内分散（最近 4 个题位内不同出），避免同组扎堆但绝不整组屏蔽
        const recentWindowKeys = chosen.slice(-4).map(x => x.key);
        const noSynClash = candidates.filter(p => !hasNewSynClash(p.key, recentWindowKeys));
        if (noSynClash.length) candidates = noSynClash;
        const noRootFlood = candidates.filter(p => !rootIdsOfKey(p.key).some(rid => (rootUseCount[rid] || 0) >= 3));
        if (noRootFlood.length) candidates = noRootFlood;
      }

      // 加权抽样：弱能力权重更高，tier 0 到期项略优先
      const weighted = candidates.map(p => {
        const weakBoost = 0.35 + (100 - p.mastery) / 100;
        const tierBoost = p.tier === 0 ? 1.8 : (p.tier === 1 ? 1.2 : 1);
        const freqPenalty = tierPool.every(x => x.tier === 2) ? (p.frq > 60000 ? 0.6 : 1) : 1;
        let wgt = Math.max(0.05, weakBoost * tierBoost * freqPenalty);
        if (assocPick && p.tier === 2) {
          const aScore = assocScoreOf(p.key);
          if (aScore > 0) wgt *= (1 + Math.min(8, aScore) * 1.6);
        }
        return { p, wgt };
      });
      const totalW = weighted.reduce((s, x) => s + x.wgt, 0);
      let r = rng() * totalW;
      let pick = weighted[weighted.length - 1].p;
      for (const x of weighted) { r -= x.wgt; if (r <= 0) { pick = x.p; break; } }

      chosen.push({ key: pick.key, w: pick.w, mode: pick.mode });
      if (pick.wordIsNew) selectedNewWords.add(pick.key);
      if (pick.tier === 2) {
        if (!chosenNewKeys.includes(pick.key)) {
          chosenNewKeys.push(pick.key);
          for (const rid of rootIdsOfKey(pick.key)) rootUseCount[rid] = (rootUseCount[rid] || 0) + 1;
        }
      }
    }
    return chosen;
  }

  /* --------------------------- Answer Grading --------------------------- */

  const UK_US_SPECIAL = [
    ['color', 'colour'], ['harbor', 'harbour'], ['behavior', 'behaviour'], ['labor', 'labour'],
    ['favor', 'favour'], ['favorite', 'favourite'], ['flavor', 'flavour'], ['honor', 'honour'],
    ['humor', 'humour'], ['neighbor', 'neighbour'], ['rumor', 'rumour'], ['vapor', 'vapour'],
    ['vigor', 'vigour'], ['odour', 'odor'], ['centre', 'center'], ['metre', 'meter'], ['litre', 'liter'],
    ['theatre', 'theater'], ['fibre', 'fiber'], ['labelled', 'labeled'], ['travelling', 'traveling'],
    ['cancelled', 'canceled'], ['counselling', 'counseling'], ['modelling', 'modeling'], ['programme', 'program'],
  ];

  function ukUsVariants(word) {
    const w = String(word || '').toLowerCase().trim();
    const out = new Set();
    const rules = [
      [/isation$/, 'ization'], [/ization$/, 'isation'],
      [/ising$/, 'izing'], [/izing$/, 'ising'],
      [/ised$/, 'ized'], [/ized$/, 'ised'],
      [/ise$/, 'ize'], [/ize$/, 'ise'],
      [/our$/, 'or'], [/our\(s\)$/, 'ors'], [/ours$/, 'ors'], [/oured$/, 'ored'], [/ouring$/, 'oring'], [/ourable$/, 'orable'],
    ];
    const exemptOur = new Set(['tour', 'hour', 'pour', 'flour', 'sour', 'detour', 'contour', 'tours', 'hours', 'pours']);
    for (const [re, rep] of rules) {
      if (re.test(w)) {
        const cand = w.replace(re, rep);
        if (rep.startsWith('or') && re.source === 'our$' && exemptOur.has(w)) continue;
        if (cand !== w) out.add(cand);
      }
    }
    for (const [a, b] of UK_US_SPECIAL) {
      if (w === a) out.add(b);
      if (w === b) out.add(a);
    }
    out.delete(w);
    return Array.from(out);
  }

  function cleanSingleWordInput(s) {
    return String(s || '').toLowerCase().replace(/[’‘]/g, "'").trim()
      .replace(/[.。!！,，;；?？]+$/, '').replace(/\s+/g, ' ');
  }

  function diffChars(input, target) {
    const a = Array.from(input), b = Array.from(target);
    const n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 0; i <= n; i++) dp[i][0] = i;
    for (let j = 0; j <= m; j++) dp[0][j] = j;
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]) + 1;
      }
    }
    const out = [];
    let i = n, j = m;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) { out.push({ ch: b[j - 1], inputCh: a[i - 1], status: 'same' }); i--; j--; }
      else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) { out.push({ ch: b[j - 1], inputCh: a[i - 1], status: 'wrong' }); i--; j--; }
      else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) { out.push({ ch: '', inputCh: a[i - 1], status: 'extra' }); i--; }
      else { out.push({ ch: b[j - 1], inputCh: '', status: 'missing' }); j--; }
    }
    return out.reverse();
  }

  function gradeSpelling(input, answer, extraAccepted) {
    const normIn = cleanSingleWordInput(input);
    const normAns = cleanSingleWordInput(answer);
    const accepted = new Set([normAns, ...ukUsVariants(normAns)]);
    for (const x of extraAccepted || []) accepted.add(cleanSingleWordInput(x));
    const ok = accepted.has(normIn);
    return {
      ok,
      input: normIn,
      answer: answer,
      charDiff: diffChars(normIn, normAns),
      message: ok ? '拼写正确' : '拼写不一致，对照下方修正',
    };
  }

  function tokenizeWords(s) {
    return String(s || '').toLowerCase()
      .replace(/[’‘]/g, "'")
      .replace(/[^a-z0-9'\s]/g, ' ')
      .replace(/'/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter(Boolean);
  }

  function gradeSentenceDictation(input, target) {
    const a = tokenizeWords(input);
    const b = tokenizeWords(target);
    const n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 0; i <= n; i++) dp[i][0] = i;
    for (let j = 0; j <= m; j++) dp[0][j] = j;
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]) + 1;
      }
    }
    const ops = [];
    let i = n, j = m, dist = dp[n][m];
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) { ops.push({ type: 'same', a: a[i - 1], b: b[j - 1] }); i--; j--; }
      else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) { ops.push({ type: 'sub', a: a[i - 1], b: b[j - 1] }); i--; j--; }
      else if (j > 0) { ops.push({ type: 'del', a: '', b: b[j - 1] }); j--; }
      else { ops.push({ type: 'ins', a: a[i - 1], b: '' }); i--; }
    }
    ops.reverse();
    const denom = Math.max(n, m, 1);
    const similarity = n === 0 && m === 0 ? 1 : Math.max(0, 1 - dist / denom);
    const exact = (a.join(' ') === b.join(' '));
    const suggestedRating = (exact || similarity >= 0.96) ? 3 : (similarity >= 0.78 ? 2 : 1);
    return { similarity, exact, suggestedRating, ops, userTokens: n, targetTokens: m };
  }

  /* --------------------------- Association & Scene Engine (纯逻辑) --------------------------- */

  function unpackExtra(a) {
    const key = normalizeKey(a[0]);
    const ph = a[1] || '';
    const trStr = String(a[2] || '').replace(/\\n/g, ' ').replace(/\s*\n\s*/g, ' ');
    const frqNum = Number(a[3]);
    const frq = frqNum > 0 ? frqNum : 45000;
    const mask = a[4] || 0;
    return {
      w: key, key, ph, uk: ph, us: ph,
      tr: trStr.split(/\s+\/\s+/).map(s => s.trim()).filter(Boolean),
      c: [], e: [], tags: maskToTags(mask & 7), forms: {}, en: [],
      syn: [], fam: [], mn: '', disc: '', co: 0, ox: 0, frq,
      customTags: [], customListIds: [], ext: true,
      funcWord: Boolean(mask & 8),
    };
  }

  function createRelationIndex(rawRel, existingKeys) {
    const raw = rawRel || {};
    const extraEntries = new Map();
    for (const a of (raw.extra || [])) {
      const ent = unpackExtra(a);
      if (!ent.key || ent.key === 'undefined') continue;
      if (existingKeys && existingKeys.has(ent.key)) continue;
      extraEntries.set(ent.key, ent);
    }
    const roots = (raw.roots || []).map((r, id) => ({ id, m: r.m, g: r.g, ws: r.ws || [] }));

    const antMap = new Map();
    for (const pair of (raw.ant || [])) {
      const a = normalizeKey(pair[0]), b = normalizeKey(pair[1]);
      if (!a || !b) continue;
      if (!antMap.has(a)) antMap.set(a, new Set());
      if (!antMap.has(b)) antMap.set(b, new Set());
      antMap.get(a).add(b);
      antMap.get(b).add(a);
    }

    const confMap = new Map();
    for (const item of (raw.conf || [])) {
      const grp = (item[0] || []).map(normalizeKey).filter(Boolean);
      if (grp.length < 2) continue;
      const tip = item[1] || '', en = item[2] || '', zh = item[3] || '';
      for (const k of grp) {
        if (!confMap.has(k)) confMap.set(k, []);
        const list = confMap.get(k);
        if (list.length < 4) list.push({ keys: grp.slice(), others: grp.filter(x => x !== k), tip, en, zh });
      }
    }

    return {
      raw,
      extraEntries,
      scenes: raw.scenes || [],
      morphOf(key) {
        const k = normalizeKey(key);
        const m = raw.morph && raw.morph[k];
        if (!m) return null;
        const ids = (m[1] || []);
        return { disp: m[0] || '', rootIds: ids.slice(), roots: ids.map(id => roots[id]).filter(Boolean) };
      },
      rootIdsOf(key) {
        const k = normalizeKey(key);
        return ((raw.morph && raw.morph[k]) ? (raw.morph[k][1] || []) : []).slice();
      },
      rootsOf(key) {
        return this.rootIdsOf(key).map(id => roots[id]).filter(Boolean);
      },
      famOf(key) {
        const k = normalizeKey(key);
        const list = (raw.fam && raw.fam[k]) || [];
        return list.map(x => ({ w: x[0], pos: x[1] || '', gloss: x[2] || '', isBase: x[3] === 1 }));
      },
      synOf(key) {
        const k = normalizeKey(key);
        return ((raw.syn && raw.syn[k]) || []).slice();
      },
      discOf(key) {
        const k = normalizeKey(key);
        return ((raw.disc && raw.disc[k]) || []).slice();
      },
      antOf(key) {
        const k = normalizeKey(key);
        return Array.from(antMap.get(k) || []);
      },
      confOf(key) {
        const k = normalizeKey(key);
        return (confMap.get(k) || []).map(g => ({ keys: g.keys.slice(), others: g.others.slice(), tip: g.tip, en: g.en, zh: g.zh }));
      },
      scenesOf(key) {
        const k = normalizeKey(key);
        const idxs = (raw.sceneOf && raw.sceneOf[k]) || [];
        return idxs.map(i => {
          const s = (raw.scenes || [])[i];
          return s ? { index: i, id: s.id, name: s.name, desc: s.desc || '' } : null;
        }).filter(Boolean);
      },
      sceneById(id) {
        return (raw.scenes || []).find(s => s.id === id) || null;
      },
    };
  }

  function computeAnchorSet(progress, knownAnchors) {
    const set = new Set();
    for (const key of Object.keys(progress || {})) {
      const wp = progress[key];
      if (!wp || typeof wp !== 'object') continue;
      const rec = wp.skills && wp.skills.recog;
      if ((rec && rec.reviews > 0 && (rec.mastery || 0) >= 55) || wordOverallMastery(wp) >= 60) {
        set.add(normalizeKey(key));
      }
    }
    for (const k of (knownAnchors || [])) {
      const nk = normalizeKey(k);
      if (nk) set.add(nk);
    }
    return set;
  }

  function scoreAssociationTarget(key, ctx) {
    ctx = ctx || {};
    const R = ctx.rel;
    const k = normalizeKey(key);
    const anchorSet = ctx.anchorSet || new Set();
    const empty = { score: 0, anchors: [] };
    if (!R || !anchorSet || !anchorSet.size) return empty;

    const contrib = new Map();
    const addAnc = (ak, wgt) => {
      if (!ak || ak === k || !anchorSet.has(ak)) return;
      contrib.set(ak, Math.max(contrib.get(ak) || 0, wgt));
    };

    // 1) 词族（母词权重最高；限制单一方向堆叠数量）
    let famCnt = 0;
    for (const f of R.famOf(k)) {
      if (famCnt >= 3) break;
      if (anchorSet.has(f.w)) {
        addAnc(f.w, f.isBase ? 5.0 : 3.5);
        famCnt++;
      }
    }
    // 2) 同词根
    for (const r of R.rootsOf(k)) {
      let c = 0;
      for (const wk of (r.ws || [])) {
        if (c >= 3) break;
        if (anchorSet.has(wk) && wk !== k) { addAnc(wk, 2.2); c++; }
      }
    }
    // 3) 辨析近义 / 普通近义 / 反义
    for (const dk of R.discOf(k)) addAnc(dk, 2.5);
    for (const sk of R.synOf(k).slice(0, 8)) addAnc(sk, 1.8);
    for (const ak of R.antOf(k).slice(0, 6)) addAnc(ak, 1.2);

    if (!contrib.size) return empty;

    let relScore = 0;
    const sortedAnc = Array.from(contrib.entries()).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
    for (const [, w] of sortedAnc) relScore += w;

    const frqNum = Number(ctx.frq);
    const f = frqNum > 0 ? frqNum : 45000;
    const freqBonus = f <= 5000 ? 2.5 : (f <= 15000 ? 1.5 : (f <= 30000 ? 0.5 : (f >= 60000 ? -3.5 : -1.5)));
    const tags = ctx.tags || [];
    const tagBonus = (tags.includes('ky') ? 2 : 0) + (tags.includes('cet4') || tags.includes('cet6') ? 1 : 0);

    const score = Math.max(0.5, Math.round((relScore + freqBonus + tagBonus) * 100) / 100);
    return { score, anchors: sortedAnc.slice(0, 3).map(x => x[0]) };
  }

  function recommendAssociationTargets(poolWords, opts) {
    opts = opts || {};
    const R = opts.rel;
    if (!R) return [];
    const anchorSet = opts.anchorSet || new Set();
    const limit = Math.max(1, opts.limit || 20);
    const maxPerRoot = Math.max(1, opts.maxPerRoot || 3);

    const scored = [];
    for (const w of (poolWords || [])) {
      if (!w) continue;
      const key = w.key || normalizeKey(w.w);
      if (!key || w.funcWord) continue;
      const s = scoreAssociationTarget(key, { rel: R, anchorSet, frq: w.frq, tags: w.tags });
      if (s.score > 0) scored.push({ key, w: w.w || key, score: s.score, anchors: s.anchors, frq: Number(w.frq) > 0 ? Number(w.frq) : 45000 });
    }
    scored.sort((a, b) => (b.score - a.score) || (a.frq - b.frq) || a.key.localeCompare(b.key));

    const rootUse = new Map();
    const out = [];
    for (const item of scored) {
      if (out.length >= limit) break;
      const rids = R.rootIdsOf(item.key) || [];
      if (rids.some(rid => (rootUse.get(rid) || 0) >= maxPerRoot)) continue;
      out.push(item);
      for (const rid of rids) rootUse.set(rid, (rootUse.get(rid) || 0) + 1);
    }
    return out;
  }

  function shouldShowAnchorHint(itemSt, assocPick) {
    return Boolean(assocPick && (!itemSt || (itemSt.reviews || 0) === 0));
  }

  function fixArticle(text) {
    return String(text || '').replace(/\b(an|a)\s+([A-Za-z]+)/gi, (m, art, word) => {
      const low = word.toLowerCase();
      let useAn = low.charAt(0) >= 'a' && low.charAt(0) <= 'z' && 'aeiou'.includes(low.charAt(0));
      if (low.startsWith('univ') || low.startsWith('unit') || low.startsWith('uniform') || low.startsWith('union') || low.startsWith('uniq') ||
          low.startsWith('use') || low.startsWith('usu') || low.startsWith('util') || low.startsWith('one')) {
        useAn = false;
      }
      if (low.startsWith('hour') || low.startsWith('honest') || low.startsWith('honor') || low.startsWith('honour') || low.startsWith('heir')) {
        useAn = true;
      }
      const cap = art.charAt(0) === 'A';
      const next = useAn ? 'an' : 'a';
      return (cap ? next.charAt(0).toUpperCase() + next.slice(1) : next) + ' ' + word;
    });
  }

  function sceneWf(rel) {
    const raw = (rel && rel.raw) ? rel.raw : (rel || {});
    return raw.wf || {};
  }

  function rolePosOf(roleKey, rel) {
    const raw = (rel && rel.raw) ? rel.raw : (rel || {});
    const rp = raw.rolePos || {};
    return rp[roleKey] || 'n';
  }

  function fillBridgeLine(enTpl, zhTpl, key, zhCore, wf) {
    const f = wf[key] || [(key.endsWith('e') ? key.slice(0, -1) : key) + 'ing', key + 'ed', key + 's'];
    let en = enTpl.replace(/\{w(?::(ing|ed|pl))?\}/g, (m, form) => {
      if (form === 'ing') return f[0] || (key + 'ing');
      if (form === 'ed') return f[1] || (key + 'ed');
      if (form === 'pl') return f[2] || (key + 's');
      return key;
    });
    en = fixArticle(en);
    en = en.charAt(0).toUpperCase() + en.slice(1);
    const zh = zhTpl.replace(/\{w:zh\}/g, zhCore || key);
    return { en, zh };
  }

  function renderLocalScenePassage(scene, tplIndex, slotWords, rel, extraWords) {
    const templates = scene.templates || [];
    const ti = Math.max(0, Math.min(templates.length - 1, tplIndex || 0));
    const tpl = templates[ti] || { roles: [], en: [], zh: [] };
    const n = tpl.roles.length;
    const wf = sceneWf(rel);
    const slotList = (slotWords || []).slice(0, n);

    const zhFor = (roleKey, wKey) => {
      const rm = scene.roles && scene.roles[roleKey];
      return (rm && rm[wKey]) || wKey;
    };
    const enForm = (wKey, form) => {
      const f = wf[wKey];
      if (!f) return wKey;
      if (form === 'ed') return f[1] || wKey;
      if (form === 'ing') return f[0] || wKey;
      if (form === 'pl') return f[2] || wKey;
      return wKey;
    };

    const sentences = [];
    const sentWords = [];
    for (let i = 0; i < tpl.en.length; i++) {
      const rawEn = tpl.en[i];
      const slotIdxs = [];
      const idxRe = /\{(\d+)(?::[a-z]+)?\}/g;
      let im;
      while ((im = idxRe.exec(rawEn)) !== null) {
        const idx = Number(im[1]);
        if (!slotIdxs.includes(idx)) slotIdxs.push(idx);
      }
      sentWords.push(slotIdxs.map(idx => slotList[idx]).filter(Boolean));
      let en = rawEn.replace(/\{(\d+)(?::([a-z]+))?\}/g, (m, idxS, form) => {
        const idx = Number(idxS);
        const wKey = slotList[idx];
        return wKey ? enForm(wKey, form || '') : m;
      });
      en = fixArticle(en);
      en = en.charAt(0).toUpperCase() + en.slice(1);
      let zh = (tpl.zh[i] || '').replace(/\{(\d+)\}/g, (m, idxS) => {
        const idx = Number(idxS);
        const wKey = slotList[idx];
        return wKey ? zhFor(tpl.roles[idx], wKey) : m;
      });
      sentences.push({ en, zh });
    }

    const wordsInfo = slotList.map((k, i) => ({ key: k, role: tpl.roles[i], zh: zhFor(tpl.roles[i], k), pos: rolePosOf(tpl.roles[i], rel) }));
    const words = slotList.slice();
    const extras = extraWords || [];
    const bridgeSet = (sceneWfBridges(rel)[scene.id]) || {};
    for (let bi = 0; bi < extras.length; bi++) {
      const ex = extras[bi];
      if (!ex || !ex.key) continue;
      const pos = ex.pos || rolePosOf(ex.role, rel);
      const list = bridgeSet[pos] || bridgeSet.n || [];
      if (list.length) {
        const pat = list[(bi + n) % list.length];
        const zc = zhFor(ex.role, ex.key);
        sentences.push(fillBridgeLine(pat[0], pat[1], ex.key, zc, wf));
      }
      words.push(ex.key);
      sentWords.push([ex.key]);
      wordsInfo.push({ key: ex.key, role: ex.role, zh: zhFor(ex.role, ex.key), pos });
    }

    const forms = {};
    for (const k of words) {
      const f = wf[k];
      forms[k] = [k, (f && f[0]) || (k + 'ing'), (f && f[1]) || (k + 'ed'), (f && f[2]) || (k + 's')];
    }

    return {
      sceneId: scene.id,
      sceneName: scene.name,
      sceneDesc: scene.desc || '',
      templateIndex: ti,
      words,
      slotRoles: tpl.roles.slice(),
      wordsInfo,
      forms,
      sentences,
      sentWords,
      fullEn: sentences.map(s => s.en).join(' '),
      fullZh: sentences.map(s => s.zh).join(' '),
    };
  }

  function sceneWfBridges(rel) {
    const raw = (rel && rel.raw) ? rel.raw : (rel || {});
    return raw.bridges || {};
  }

  function planScenePassage(opts) {
    opts = opts || {};
    const R = opts.rel;
    if (!R) throw new Error('缺少关系数据 rel');
    const scenes = R.scenes || [];
    if (!scenes.length) throw new Error('场景数据为空');
    const count = Math.round(clamp(opts.targetCount == null ? 6 : opts.targetCount, 5, 8));
    const rng = mulberry32(opts.seed == null ? 1 : opts.seed);
    const progress = opts.progress || {};
    const anchorSet = computeAnchorSet(progress, opts.knownAnchors || []);

    const poolMap = new Map();
    const poolKeys = new Set();
    for (const w of (opts.poolWords || [])) {
      if (!w) continue;
      const k = w.key || normalizeKey(w.w || w);
      if (!k) continue;
      poolKeys.add(k);
      if (typeof w === 'object' && w.w) poolMap.set(k, w);
    }
    const isUnmastered = (k) => {
      const wp = progress[k];
      if (!wp || !wp.skills) return true;
      let revs = 0;
      for (const m of MODES) revs += (wp.skills[m.key] && wp.skills[m.key].reviews) || 0;
      if (revs === 0) return true;
      return wordOverallMastery(wp) < 65;
    };
    const frqOfKey = (k) => {
      const e = poolMap.get(k) || (R.extraEntries && R.extraEntries.get(k));
      return (e && Number(e.frq) > 0) ? Number(e.frq) : 25000;
    };

    // 1) 选场景：优先用户指定；否则选「待学生词在该场景各角色槽位里命中最多」的场景
    let scene = null;
    if (opts.preferredSceneId && opts.preferredSceneId !== 'auto') {
      scene = R.sceneById(opts.preferredSceneId);
    }
    if (!scene) {
      let bestScore = -1, best = scenes[0];
      for (const s of scenes) {
        let roleHits = 0, unmasteredHits = 0, anyHits = 0;
        const roleNames = Object.keys(s.roles || {});
        for (const r of roleNames) {
          const rmap = s.roles[r] || {};
          let hasUnm = false;
          for (const pk of poolKeys) {
            if (Object.prototype.hasOwnProperty.call(rmap, pk)) {
              anyHits++;
              if (isUnmastered(pk)) { unmasteredHits++; hasUnm = true; }
            }
          }
          if (hasUnm) roleHits++;
        }
        const sc = roleHits * 5 + unmasteredHits * 1.5 + (anyHits > 0 ? 1 : 0) + rng() * 0.4;
        if (sc > bestScore) { bestScore = sc; best = s; }
      }
      scene = best;
    }

    // 2) 选模板骨架
    let ti = Math.floor(rng() * (scene.templates.length || 1));
    if (scene.templates.length > 1 && opts.avoidTemplateKey === (scene.id + ':' + ti)) {
      ti = (ti + 1) % scene.templates.length;
    }
    const tpl = scene.templates[ti];

    // 3) 按角色槽位挑词：A 待学未掌握词（其中熟词支点关联强的优先）> B 有熟词支点支撑的生词 > C 已掌握熟词/高频词补位
    const usedKeys = new Set();
    const pickWordForRole = (roleKey) => {
      const rmap = scene.roles[roleKey] || {};
      const all = Object.keys(rmap).filter(k => !usedKeys.has(k));
      const bucketA = [], bucketB = [], bucketC = [];
      for (const k of all) {
        const inPool = poolKeys.has(k);
        const unm = isUnmastered(k);
        const aScore = scoreAssociationTarget(k, { rel: R, anchorSet, frq: frqOfKey(k), tags: (poolMap.get(k) || {}).tags || [] }).score;
        if (inPool && unm) bucketA.push({ k, score: aScore });
        else if (!anchorSet.has(k) && aScore > 0) bucketB.push({ k, score: aScore });
        else bucketC.push({ k, score: aScore });
      }
      const sortFn = (a, b) => (b.score - a.score) || (frqOfKey(a.k) - frqOfKey(b.k)) || a.k.localeCompare(b.k);
      bucketA.sort(sortFn);
      bucketB.sort(sortFn);
      // bucket C 里熟词支点略优先，其次按常见度
      bucketC.sort((a, b) => ((anchorSet.has(b.k) ? 1 : 0) - (anchorSet.has(a.k) ? 1 : 0)) || (frqOfKey(a.k) - frqOfKey(b.k)) || a.k.localeCompare(b.k));
      const chosenBucket = bucketA.length ? bucketA : (bucketB.length ? bucketB : bucketC);
      if (!chosenBucket.length) return null;
      const span = Math.min(chosenBucket.length, bucketA.length ? 2 : 3);
      const idx = Math.floor(rng() * span);
      const picked = chosenBucket[idx].k;
      usedKeys.add(picked);
      return picked;
    };

    const slotWords = [];
    for (const roleKey of tpl.roles) {
      const pk = pickWordForRole(roleKey);
      if (pk) slotWords.push(pk);
    }

    // 4) 若目标词数多于骨架槽位数，从同场景其它角色挑补充词，用桥接句自然织入
    const extraWords = [];
    const extraNeeded = Math.max(0, count - slotWords.length);
    if (extraNeeded > 0) {
      const roleNames = Object.keys(scene.roles || {});
      const startR = Math.floor(rng() * roleNames.length);
      let guard = 0;
      while (extraWords.length < extraNeeded && guard++ < 80) {
        const roleKey = roleNames[(startR + extraWords.length) % roleNames.length];
        const k = pickWordForRole(roleKey);
        if (!k) continue;
        extraWords.push({ key: k, role: roleKey, pos: rolePosOf(roleKey, R) });
      }
    }

    return renderLocalScenePassage(scene, ti, slotWords, R, extraWords);
  }

  /* --------------------------- AI Prompts & Parsing --------------------------- */

  function aiEndpoint(baseUrl) {
    const raw = String(baseUrl || '').trim();
    let u;
    try { u = new URL(raw); } catch (e) { throw new Error('接口地址（Base URL）格式不正确，请检查是否为完整 URL'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('接口地址仅支持 http 或 https');
    const clean = raw.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(clean)) return clean;
    if (u.pathname === '' || u.pathname === '/') return clean + '/v1/chat/completions';
    return clean + '/chat/completions';
  }

  function buildAIRequest(kind, ctx) {
    ctx = ctx || {};
    const w = ctx.word || {};
    const wordText = w.w || w.word || '';
    const level = ctx.levelLabel || '四级';
    if (kind === 'example') {
      const system = '你是一位严谨的英语词汇教练。只输出合法 JSON 对象，不要 Markdown 代码围栏，不要输出 JSON 之外的任何文字。';
      if (Array.isArray(ctx.sceneWords) && ctx.sceneWords.length) {
        const list = ctx.sceneWords.map(w => normalizeKey(w && w.w ? w.w : w)).filter(Boolean);
        const theme = ctx.sceneName || '日常生活与思考';
        const nSent = Math.round(clamp(ctx.count || Math.max(6, Math.min(8, list.length)), 5, 8));
        const user = [
          `请围绕主题「${theme}」创作一篇由 ${nSent} 个自然连贯英文句子组成的小短文（同一个故事情节或场景，前后呼应、衔接自然），适合"${level}"词汇水平学习者。`,
          `必须把以下 ${list.length} 个目标词全部自然地写进短文里（每个至少出现一次，可使用其正确词形变化，不要生硬罗列）：${list.join(', ')}。`,
          '每句 8–22 个单词，其余连接词汇尽量简单常用，情节具体有画面感，语法地道准确。',
          '严格按句子顺序输出 JSON：{"examples":[{"en":"第1句英文","zh":"第1句自然中文翻译","note":"本句包含的目标词，英文逗号分隔"}]}，examples 数组长度等于句子数。',
        ].join('\n');
        return { system, user };
      }
      const known = (ctx.knownWords || []).slice(0, 40).join(', ');
      const user = [
        `请为单词 "${wordText}" 生成 ${ctx.count || 3} 个自然、地道、适合"${level}"词汇水平学习者的新例句。`,
        `该词释义参考：${(w.tr || []).join('；')}`,
        `优先使用学习者的已有词汇（例如：${known || '基础常用词'}），句长控制在 7–20 个单词，语境真实多样（学习、工作、生活或科技）。`,
        '每个例句必须真正使用目标词（可使用其正确变形，但避免完全不相关）。',
        '严格输出 JSON 结构：{"examples":[{"en":"英文例句","zh":"自然中文翻译","note":"一句极简搭配或语法提示"}]}',
      ].join('\n');
      return { system, user };
    }
    if (kind === 'grade') {
      const system = '你是一位鼓励型、专业且严格的英语写作批改老师（批改句子）。只输出合法 JSON 对象，不要 Markdown 代码围栏。客观区分错误与合理的不同表达，学生用正确的替代表达且用对目标词时不得误判为错。';
      const promptPart = ctx.promptZh ? `题目要求翻译的中文句子：${ctx.promptZh}\n` : '学生自主造句（无固定中文题面）。\n';
      const user = [
        promptPart,
        `目标单词：${wordText}（含义：${(w.tr || []).join('；')}）`,
        `学生写的英文句子：${ctx.sentence || ''}`,
        `参考表达：${ctx.referenceEn || ''}`,
        '请检查语法、拼写、搭配、句意以及目标词用法。若目标词未使用或拼错需明确指出；若句子本身自然但不同于参考句，也应认可。',
        '严格输出 JSON：{"score":0到100整数,"overall":"一句话总体评价（中文）","targetWordUsed":true或false,"errors":[{"part":"出错片段","correction":"修改后","type":"语法|拼写|用词|搭配|句意","why":"中文简明原因"}],"corrected":"最小修改后的正确英文句子","natural":"更自然地道的英文表达","naturalZh":"地道表达的中文意思","suggestedRating":1或2或3}。suggestedRating 含义：1=不认识/完全不会，2=模糊/小错，3=认识/基本正确；没有错时 errors 返回空数组。',
      ].join('\n');
      return { system, user };
    }
    // kind === 'ask'（解释疑问：词义区别、语法、搭配、长难句）
    const system = '你是英语词汇与语法答疑专家。回答要精炼、零基础友好、直接解决问题，不绕弯子。只输出合法 JSON 对象，不要 Markdown 代码围栏。';
    const compactCtx = {
      word: wordText, uk: w.uk || w.ph || '', us: w.us || w.ph || '',
      meanings: w.tr || [], collocations: (w.c || []).slice(0, 5),
      example: w.e && w.e[0] ? { en: w.e[0].en, zh: w.e[0].zh } : null,
      builtinDiscrimination: (w.disc || '').slice(0, 600),
    };
    const user = [
      `当前语境单词：${JSON.stringify(compactCtx)}`,
      `学习者词汇水平参考：${level}`,
      `学习者的疑问：${ctx.question || '请讲解这个单词的用法'}`,
      '若问词义区别，请对比核心差异并各给一句短例句；若问长难句或例句语法，请先给出整句中文意思，再按意群拆解主谓宾/从句结构并解释关键语法点。',
      '严格输出 JSON：{"answer":"中文解答正文，分段清晰，可用 - 列表","compare":[{"word":"对比词","diff":"一句话核心区别"}],"examples":[{"en":"补充英文例句","zh":"中文翻译"}]}。compare 和 examples 不需要时给空数组 []。',
    ].join('\n');
    return { system, user };
  }

  function parseAIJson(raw) {
    const s = String(raw || '').trim();
    if (!s) throw new Error('AI 返回内容为空');
    const unwrapped = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const start = unwrapped.indexOf('{');
    if (start < 0) throw new Error('AI 返回内容中未找到 JSON 对象，请重试');
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < unwrapped.length; i++) {
      const ch = unwrapped[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const slice = unwrapped.slice(start, i + 1);
          try { return JSON.parse(slice); }
          catch (e) { throw new Error('AI 返回的 JSON 格式不完整，请重试（' + e.message + '）'); }
        }
      }
    }
    throw new Error('AI 返回的 JSON 未闭合，请重试');
  }

  /* --------------------------- State & Backup --------------------------- */

  function defaultState() {
    return {
      version: 1,
      progress: {},
      customWords: {},
      overrides: {},
      customLists: [],
      hidden: [],
      favorites: [],
      knownAnchors: [],
      recentReviews: [],
      daily: {},
      sessionSnap: null,
      _savedAt: 0,
      _resetAt: 0,
      settings: {
        goal: 30,
        newPerDayLimit: 40,
        requestRetention: 0.9,
        accent: 'us',
        speechRate: 0.92,
        voicePref: 'online',
        sound: true,
        theme: 'night',
        levelLabel: '考研',
        defaultLibrary: 'ky',
        defaultMode: 'mixed',
        selectedModes: MODES.map(m => m.key),
        clozeHint: false,
        assocPick: true,
        autoPlay: true,
        aiProvider: 'deepseek',
        aiBaseUrl: 'https://api.deepseek.com/v1',
        aiModel: 'deepseek-chat',
        sessionOnlyKey: true,
      },
    };
  }

  function migrateState(raw) {
    const base = defaultState();
    const r = (raw && typeof raw === 'object') ? raw : {};
    const out = Object.assign({}, base, r);
    out.progress = (r.progress && typeof r.progress === 'object' && !Array.isArray(r.progress)) ? r.progress : {};
    out.customWords = (r.customWords && typeof r.customWords === 'object' && !Array.isArray(r.customWords)) ? r.customWords : {};
    out.overrides = (r.overrides && typeof r.overrides === 'object' && !Array.isArray(r.overrides)) ? r.overrides : {};
    out.customLists = Array.isArray(r.customLists) ? r.customLists.filter(l => l && l.id && l.name).map(l => ({ id: String(l.id), name: String(l.name), words: Array.isArray(l.words) ? l.words : [] })) : [];
    out.hidden = Array.isArray(r.hidden) ? r.hidden.map(String) : [];
    out.favorites = Array.isArray(r.favorites) ? Array.from(new Set(r.favorites.map(String))) : [];
    out.knownAnchors = Array.isArray(r.knownAnchors) ? uniqStrings(r.knownAnchors.map(normalizeKey).filter(Boolean)) : [];
    out.recentReviews = Array.isArray(r.recentReviews) ? r.recentReviews.filter(x => x && x.key && x.at).slice(-500) : [];
    out.daily = (r.daily && typeof r.daily === 'object' && !Array.isArray(r.daily)) ? r.daily : {};
    out.sessionSnap = (r.sessionSnap && typeof r.sessionSnap === 'object' && Array.isArray(r.sessionSnap.queue) && r.sessionSnap.queue.length)
      ? Object.assign({}, r.sessionSnap) : null;
    out._savedAt = Number(r._savedAt) || 0;
    out._resetAt = Number(r._resetAt) || 0;
    out.settings = Object.assign({}, base.settings, (r.settings && typeof r.settings === 'object') ? r.settings : {});
    out.settings.assocPick = out.settings.assocPick !== false;
    out.settings.goal = Math.round(clamp(out.settings.goal, 1, 500));
    out.settings.newPerDayLimit = Math.round(clamp(out.settings.newPerDayLimit, 0, 500));
    out.settings.requestRetention = clamp(out.settings.requestRetention, 0.7, 0.97);
    out.settings.speechRate = clamp(out.settings.speechRate, 0.4, 1.6);
    return out;
  }

  function serializeBackup(state, opts) {
    opts = opts || {};
    const data = JSON.parse(JSON.stringify(state || defaultState()));
    if (!opts.includeApiKey) {
      delete data.apiKey;
      if (data.settings) { delete data.settings.apiKey; delete data.settings.aiKey; }
    } else {
      if (!data.apiKey && data.settings && data.settings.apiKey) data.apiKey = data.settings.apiKey;
    }
    return JSON.stringify({ app: 'english-trainer', version: 1, exportedAt: new Date().toISOString(), data }, null, 2);
  }

  // 合并两份学习状态：按技能取最新复习记录，避免旧标签页覆盖新进度；重置纪元之后的记录优先保留
  function mergeSkillMaps(skA, skB, resetAt) {
    const out = {};
    const keys = new Set([...Object.keys(skA || {}), ...Object.keys(skB || {})]);
    for (const m of keys) {
      const a = skA && skA[m];
      const b = skB && skB[m];
      const ok = (s) => {
        if (!s || typeof s !== 'object') return null;
        if (resetAt > 0 && (s.reviews || 0) > 0 && (s.lastReview || 0) < resetAt) return null;
        if (resetAt > 0 && (s.reviews || 0) === 0) return null;
        return s;
      };
      const ca = ok(a);
      const cb = ok(b);
      let pick = ca || cb;
      if (ca && cb) {
        const la = ca.lastReview || 0, lb = cb.lastReview || 0;
        if (lb > la || (lb === la && (cb.reviews || 0) > (ca.reviews || 0))) pick = cb;
      }
      if (pick) out[m] = Object.assign({}, pick);
    }
    return out;
  }

  function localDateKeyOf(ms) {
    const d = new Date(ms);
    const p = (n) => (n < 10 ? '0' + n : '' + n);
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function mergeDailyEntry(a, b) {
    const ra = a && typeof a === 'object' ? a : {};
    const rb = b && typeof b === 'object' ? b : {};
    const newKeys = Array.from(new Set([...(Array.isArray(ra.newKeys) ? ra.newKeys : []), ...(Array.isArray(rb.newKeys) ? rb.newKeys : [])]));
    const ratings = {};
    for (const k of [1, 2, 3]) ratings[k] = Math.max((ra.ratings && ra.ratings[k]) || 0, (rb.ratings && rb.ratings[k]) || 0);
    return { reviews: Math.max(ra.reviews || 0, rb.reviews || 0), newKeys, ratings };
  }

  function mergeStudyRecords(a, b) {
    const sa = a && typeof a === 'object' ? a : {};
    const sb = b && typeof b === 'object' ? b : {};
    const out = Object.assign({}, sa);
    const ra = Number(sa._resetAt) || 0, rb = Number(sb._resetAt) || 0;
    const resetAt = Math.max(ra, rb);
    const pa = sa.progress || {}, pb = sb.progress || {};

    const allWords = new Set([...Object.keys(pa), ...Object.keys(pb)]);
    const progress = {};
    for (const k of allWords) {
      const wa = pa[k], wb = pb[k];
      const skills = mergeSkillMaps(wa && wa.skills, wb && wb.skills, resetAt);
      const lastTouched = Math.max((wa && wa.lastTouched) || 0, (wb && wb.lastTouched) || 0);
      if (Object.keys(skills).length || lastTouched >= resetAt) {
        progress[k] = Object.assign({}, wa || wb || {}, { skills });
        if (lastTouched) progress[k].lastTouched = lastTouched;
      }
    }
    out.progress = progress;

    const daily = {};
    const da = sa.daily || {}, db = sb.daily || {};
    const resetDay = resetAt > 0 ? localDateKeyOf(resetAt) : '';
    for (const dk of new Set([...Object.keys(da), ...Object.keys(db)])) {
      if (resetAt > 0 && ra !== rb && dk < resetDay) {
        // 重置纪元不同：早于重置日的历史只采用重置方当日之后的新数据
        continue;
      }
      daily[dk] = mergeDailyEntry(da[dk], db[dk]);
    }
    out.daily = daily;

    const seen = new Set();
    const reviews = [...(Array.isArray(sa.recentReviews) ? sa.recentReviews : []), ...(Array.isArray(sb.recentReviews) ? sb.recentReviews : [])]
      .filter(r => {
        if (!r || !r.key || !r.at) return false;
        if (resetAt > 0 && r.at < resetAt) return false;
        const id = r.key + '|' + (r.mode || '') + '|' + (r.rating || '') + '|' + r.at;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .sort((x, y) => x.at - y.at)
      .slice(-500);
    out.recentReviews = reviews;
    out._resetAt = resetAt;
    out._savedAt = Math.max(Number(sa._savedAt) || 0, Number(sb._savedAt) || 0);

    // 断点快照：取 savedAt 更新的一份
    const sna = sa.sessionSnap, snb = sb.sessionSnap;
    if (sna && snb) out.sessionSnap = ((snb.savedAt || 0) >= (sna.savedAt || 0)) ? snb : sna;
    else out.sessionSnap = snb || sna || null;
    return out;
  }

  return {
    MODES, MODE_MAP, TAG_LABELS, TAG_KEYS, AI_PROVIDERS,
    clamp, normalizeKey, tagsToMask, maskToTags, normTagToken, parseTagList,
    packEntry, unpackEntry, parseCollocationInput, parseExampleInput, normTrList,
    buildWordIndexFromEntries, parseWordImport, parseCSVText, toCSV, toTXT,
    initialSkillState, applyRating, retrievability, abilityStatus, masteryDots, wordOverallMastery, planSession,
    ukUsVariants, gradeSpelling, gradeSentenceDictation,
    aiEndpoint, buildAIRequest, parseAIJson,
    defaultState, migrateState, serializeBackup, mergeStudyRecords,
    unpackExtra, createRelationIndex, computeAnchorSet, scoreAssociationTarget, recommendAssociationTargets,
    shouldShowAnchorHint, fixArticle, renderLocalScenePassage, planScenePassage,
  };
});
