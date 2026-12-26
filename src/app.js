/* ==========================================================================
 * app.js — 双页英语训练器主逻辑（练习页 + 词库页；设置与详情仅为弹窗）
 * 路由仅使用 #/practice 与 #/vocab；无登录、无服务器、localStorage 本地保存。
 * ========================================================================== */
(function () {
  'use strict';

  const Core = window.TrainerCore;
  const U = window.UIKit;
  const { h, icon, clearEl, toast, AudioEngine, AIClient, highlightTarget } = U;
  const MODES = Core.MODES;
  const MODE_MAP = Core.MODE_MAP;
  const TAG_LABELS = Core.TAG_LABELS;

  const LS_KEY = 'englishTrainer.v1';
  const LS_PROBE_KEY = 'englishTrainer.storageProbe';
  const IDB_NAME = 'englishTrainerMirror';
  const IDB_STORE = 'kv';
  const IDB_KEY = 'mainState';

  const storageStatus = {
    ok: true,
    mode: 'localStorage',
    lastSavedAt: 0,
    lastError: '',
    errorKind: '',
    bytes: 0,
    mirrors: { indexedDB: false, native: false },
  };

  function isQuotaError(e) {
    return Boolean(e && (e.name === 'QuotaExceededError' || e.code === 22 || e.code === 1014));
  }

  function describeStorageError(e) {
    if (isQuotaError(e)) {
      return '浏览器本地存储空间已满：学习记录仍会尽量写入备用镜像，请尽快导出备份并清理浏览器存储空间。';
    }
    if (e && (e.name === 'SecurityError' || e.name === 'InvalidStateError' || e.code === 18)) {
      return '当前环境禁止访问浏览器本地存储（隐私模式、内嵌预览沙箱或禁用了站点数据/Cookie）：刷新或关闭页面后进度可能丢失，请换独立浏览器窗口打开，或及时导出备份。';
    }
    return '浏览器本地存储写入失败（' + ((e && e.name) || '未知错误') + '）：已尝试启用备用镜像保存，建议导出备份以防丢失。';
  }

  function noteStorageError(e) {
    storageStatus.ok = false;
    storageStatus.mode = 'memory';
    storageStatus.errorKind = isQuotaError(e) ? 'quota' : (e && (e.name === 'SecurityError' || e.name === 'InvalidStateError' || e.code === 18) ? 'security' : 'unknown');
    storageStatus.lastError = describeStorageError(e);
  }

  function noteStorageSuccess(bytes) {
    storageStatus.ok = true;
    storageStatus.mode = 'localStorage';
    storageStatus.lastError = '';
    storageStatus.errorKind = '';
    storageStatus.lastSavedAt = Date.now();
    if (typeof bytes === 'number') storageStatus.bytes = bytes;
  }

  // 启动即做真实写删探测，提前发现沙箱 iframe / 隐私模式禁用 localStorage 的情况
  try {
    localStorage.setItem(LS_PROBE_KEY, '1');
    localStorage.removeItem(LS_PROBE_KEY);
  } catch (e) {
    noteStorageError(e);
  }

  function loadState() {
    let parsed = null;
    let raw = null;
    try {
      raw = localStorage.getItem(LS_KEY);
      if (raw) parsed = JSON.parse(raw);
    } catch (e) {
      if (raw) {
        // 能读到字符串但 JSON 解析失败：备份原始内容，稍后由备用镜像尝试恢复
        storageStatus.lastError = '检测到本地存档格式异常，正在尝试从备用镜像恢复学习记录。';
        storageStatus.errorKind = 'parse';
        try { localStorage.setItem(LS_KEY + '.corrupted.' + Date.now(), String(raw).slice(0, 500000)); } catch (_) {}
      } else {
        noteStorageError(e);
      }
    }
    const st = Core.migrateState(parsed);
    if (!Array.isArray(st.favorites)) st.favorites = [];
    if (!st.settings.selectedModes || !st.settings.selectedModes.length) st.settings.selectedModes = MODES.map(m => m.key);
    st.settings.selectedModes = st.settings.selectedModes.filter(m => MODE_MAP[m]);
    if (!st.settings.selectedModes.length) st.settings.selectedModes = MODES.map(m => m.key);
    if (st.settings.sessionOnlyKey === false && st.settings.aiKey) AIClient.runtimeKey = st.settings.aiKey;
    return st;
  }

  let state = loadState();
  let saveTimer = null;
  let mirrorTimer = null;
  let idbTimer = null;
  let quotaWarned = false; // 保留兼容变量
  let lastStorageWarnAt = 0;
  let lastStorageWarnKind = '';
  let lastWriteTs = 0;
  let onExternalStateSync = null; // 由练习页注册：跨标签同步或镜像恢复后刷新计数与续练条

  /* ---- IndexedDB 备用镜像（异步、静默容错，绝不因不支持而抛未处理异常） ---- */
  let idbPromise = null;
  function openIdb() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve) => {
      try {
        if (!window.indexedDB) { resolve(null); return; }
        const req = window.indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          try {
            const db = req.result;
            if (db && !db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
          } catch (_) {}
        };
        req.onsuccess = () => {
          const db = req.result;
          try { db.onversionchange = () => { try { db.close(); } catch (_) {} }; } catch (_) {}
          resolve(db || null);
        };
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch (_) { resolve(null); }
    });
    return idbPromise;
  }

  function idbWriteMirror(json) {
    return openIdb().then(db => new Promise((resolve) => {
      if (!db) { resolve(false); return; }
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(json, IDB_KEY);
        tx.oncomplete = () => { storageStatus.mirrors.indexedDB = true; resolve(true); };
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch (_) { resolve(false); }
    }));
  }

  function idbReadMirror() {
    return openIdb().then(db => new Promise((resolve) => {
      if (!db) { resolve(null); return; }
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const rq = tx.objectStore(IDB_STORE).get(IDB_KEY);
        rq.onsuccess = () => resolve(typeof rq.result === 'string' && rq.result ? rq.result : null);
        rq.onerror = () => resolve(null);
      } catch (_) { resolve(null); }
    }));
  }

  /* ---- 安卓 APK 原生私有文件镜像（WebView 存储被系统清理时仍可恢复） ---- */
  function hasNativeStateBridge() {
    try {
      return typeof window.AndroidFile !== 'undefined'
        && typeof window.AndroidFile.saveStateBackup === 'function'
        && typeof window.AndroidFile.readStateBackup === 'function';
    } catch (_) { return false; }
  }

  function nativeWriteMirror(json) {
    if (!hasNativeStateBridge()) return false;
    try {
      const res = window.AndroidFile.saveStateBackup(json);
      const ok = typeof res === 'string' && res.indexOf('ok') === 0;
      storageStatus.mirrors.native = storageStatus.mirrors.native || ok;
      return ok;
    } catch (_) { return false; }
  }

  function nativeReadMirror() {
    if (!hasNativeStateBridge()) return null;
    try {
      const s = window.AndroidFile.readStateBackup();
      return typeof s === 'string' && s.trim() ? s : null;
    } catch (_) { return null; }
  }

  function scheduleMirrorWrite(json, immediateMirror) {
    if (immediateMirror) {
      if (mirrorTimer) { clearTimeout(mirrorTimer); mirrorTimer = null; }
      nativeWriteMirror(json);
      idbWriteMirror(json);
      return;
    }
    if (idbTimer) clearTimeout(idbTimer);
    idbTimer = setTimeout(() => { idbTimer = null; idbWriteMirror(json); }, 350);
    if (mirrorTimer) clearTimeout(mirrorTimer);
    mirrorTimer = setTimeout(() => { mirrorTimer = null; nativeWriteMirror(json); }, 1200);
  }

  function buildPersistPayload() {
    const toStore = JSON.parse(JSON.stringify(state));
    delete toStore.apiKey;
    if (toStore.settings) {
      if (toStore.settings.sessionOnlyKey !== false) delete toStore.settings.aiKey;
      else toStore.settings.aiKey = AIClient.runtimeKey || toStore.settings.aiKey || '';
    }
    return toStore;
  }

  function readDiskState() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw);
      return p && typeof p === 'object' ? Core.migrateState(p) : null;
    } catch (_) { return null; }
  }

  function writeNow(opts) {
    opts = opts || {};
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (idbTimer) { clearTimeout(idbTimer); idbTimer = null; }
    if (mirrorTimer) { clearTimeout(mirrorTimer); mirrorTimer = null; }

    // 写前合并：把其它标签页刚落盘的学习记录并入内存，杜绝旧标签页整包回写覆盖新进度
    if (!opts.replace) {
      const disk = readDiskState();
      if (disk) {
        const merged = Core.mergeStudyRecords(state, disk);
        state.progress = merged.progress;
        state.daily = merged.daily;
        state.recentReviews = merged.recentReviews;
        state._resetAt = merged._resetAt;
        // 收藏/支点/词表等非进度数据也做非破坏并集，避免并发丢收藏
        state.favorites = Array.from(new Set([...(state.favorites || []), ...(disk.favorites || [])]));
        state.knownAnchors = Array.from(new Set([...(state.knownAnchors || []), ...(disk.knownAnchors || [])]));
        state.hidden = Array.from(new Set([...(state.hidden || []), ...(disk.hidden || [])]));
        for (const k of Object.keys(disk.customWords || {})) if (!state.customWords[k]) state.customWords[k] = disk.customWords[k];
        for (const l of (disk.customLists || [])) {
          const ex = state.customLists.find(x => x.id === l.id || x.name === l.name);
          if (ex) ex.words = Array.from(new Set([...(ex.words || []), ...(l.words || [])]));
          else state.customLists.push(l);
        }
      }
    }

    const now = Date.now();
    state._savedAt = Math.max(now, (state._savedAt || 0) + 1, lastWriteTs + 1);
    lastWriteTs = state._savedAt;

    let json = '';
    try { json = JSON.stringify(buildPersistPayload()); } catch (e) {
      storageStatus.lastError = '数据序列化失败：' + ((e && e.message) || e);
      return false;
    }

    let wroteLS = false;
    try {
      localStorage.setItem(LS_KEY, json);
      noteStorageSuccess(json.length);
      wroteLS = true;
    } catch (e) {
      noteStorageError(e);
      const kind = storageStatus.errorKind || 'unknown';
      if (kind !== lastStorageWarnKind || Date.now() - lastStorageWarnAt > 30000) {
        lastStorageWarnKind = kind;
        lastStorageWarnAt = Date.now();
        toast(storageStatus.lastError, 6200);
      }
    }

    // 本地存储受限时每次都立刻写镜像；正常时随立即保存同步写原生镜像并防抖写 IndexedDB
    scheduleMirrorWrite(json, immediateMirrorFlag(opts, wroteLS));
    if (!wroteLS) {
      storageStatus.lastSavedAt = Date.now();
      if (onExternalStateSync) { try { onExternalStateSync(); } catch (_) {} }
    }
    return wroteLS;
  }

  function immediateMirrorFlag(opts, wroteLS) {
    return !wroteLS || Boolean(opts.immediateMirror);
  }

  function saveState(immediate, opts) {
    opts = opts || {};
    if (immediate) {
      opts.immediateMirror = true;
      writeNow(opts);
      return;
    }
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = null; writeNow(opts); }, 120);
  }

  function flushState() {
    saveState(true, { immediateMirror: true });
  }

  window.addEventListener('beforeunload', flushState);
  window.addEventListener('pagehide', flushState);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushState();
  });
  window.addEventListener('freeze', flushState);

  // 其它标签页写入时：实时把新学习记录合并进本页内存（不回写磁盘，避免死循环；不打断正在作答的题卡）
  window.addEventListener('storage', (e) => {
    if (e.key !== LS_KEY || !e.newValue) return;
    try {
      const prevResetAt = state._resetAt || 0;
      const other = Core.migrateState(JSON.parse(e.newValue));
      const merged = Core.mergeStudyRecords(state, other);
      state.progress = merged.progress;
      state.daily = merged.daily;
      state.recentReviews = merged.recentReviews;
      state._resetAt = merged._resetAt;
      state._savedAt = Math.max(state._savedAt || 0, other._savedAt || 0);
      state.favorites = Array.from(new Set([...(state.favorites || []), ...(other.favorites || [])]));
      state.knownAnchors = Array.from(new Set([...(state.knownAnchors || []), ...(other.knownAnchors || [])]));
      state.hidden = Array.from(new Set([...(state.hidden || []), ...(other.hidden || [])]));
      for (const k of Object.keys(other.customWords || {})) if (!state.customWords[k]) state.customWords[k] = other.customWords[k];
      for (const l of (other.customLists || [])) {
        const ex = state.customLists.find(x => x.id === l.id || x.name === l.name);
        if (ex) ex.words = Array.from(new Set([...(ex.words || []), ...(l.words || [])]));
        else state.customLists.push(l);
      }
      // 仅当另一页执行了进度清空（更新重置纪元）时同步清掉本页的旧续练快照；平时不打断本页正在进行的练习
      if ((other._resetAt || 0) > prevResetAt) state.sessionSnap = other.sessionSnap || null;
      invalidateAnchorCache();
      rebuildStore();
      if (onExternalStateSync) onExternalStateSync();
      if (refreshRecordModalFn) { try { refreshRecordModalFn(); } catch (_) {} }
    } catch (_) {}
  });

  // 启动后异步检查 IndexedDB / 原生文件镜像：仅在本地存储不可用或本地为空时恢复，绝不用旧镜像覆盖更新的本地数据
  function recoverFromMirrorsIfNeeded() {
    const nativeJson = nativeReadMirror();
    const candidates = [];
    if (nativeJson) { try { candidates.push(Core.migrateState(JSON.parse(nativeJson))); } catch (_) {} }

    idbReadMirror().then(idbJson => {
      if (idbJson) { try { candidates.push(Core.migrateState(JSON.parse(idbJson))); } catch (_) {} }
      if (!candidates.length) {
        // 本地存储正常且镜像尚未生成时，立即补建一次镜像，保证之后任何时刻都有兜底副本
        saveState(true, { immediateMirror: true });
        return;
      }

      const diskNow = readDiskState();
      const diskCount = diskNow ? Object.keys(diskNow.progress || {}).length : 0;
      const localCount = Object.keys(state.progress || {}).length;
      const bestCandidate = candidates.reduce((acc, c) => {
        if (!acc) return c;
        return Core.mergeStudyRecords(acc, c);
      }, null);

      const shouldRestore = !diskNow && bestCandidate && Object.keys(bestCandidate.progress || {}).length > 0;

      if (shouldRestore && bestCandidate && Object.keys(bestCandidate.progress || {}).length) {
        // 合并收藏与自定义词表，保留当前运行期 Key
        const mergedAll = Core.mergeStudyRecords(state, bestCandidate);
        state.progress = mergedAll.progress;
        state.daily = mergedAll.daily;
        state.recentReviews = mergedAll.recentReviews;
        state.favorites = Array.from(new Set([...(state.favorites || []), ...(bestCandidate.favorites || [])]));
        state.knownAnchors = Array.from(new Set([...(state.knownAnchors || []), ...(bestCandidate.knownAnchors || [])]));
        for (const k of Object.keys(bestCandidate.customWords || {})) if (!state.customWords[k]) state.customWords[k] = bestCandidate.customWords[k];
        if (!state.sessionSnap && bestCandidate.sessionSnap) state.sessionSnap = bestCandidate.sessionSnap;
        applyTheme();
        saveState(true, { immediateMirror: true });
        rebuildStore();
        toast(`已从备用存储恢复 ${Object.keys(state.progress).length} 个单词的学习记录`, 5200);
        if (typeof onRouteChange === 'function') onRouteChange(true);
      } else {
        // 本地数据更新或已存在：把本地最新状态刷进镜像，确保镜像与本地一致
        saveState(true, { immediateMirror: true });
      }
      if (onExternalStateSync) { try { onExternalStateSync(); } catch (_) {} }
    });
  }

  window.TrainerStorage = {
    status: storageStatus,
    flush: flushState,
    key: LS_KEY,
  };

  /* ============================ Word Store ============================ */
  const rawVocab = (window.VOCAB_DATA && Array.isArray(window.VOCAB_DATA.words)) ? window.VOCAB_DATA.words : [];
  const store = { all: [], byKey: new Map() };
  const builtinKeysForRel = new Set(rawVocab.map(a => Core.normalizeKey(Array.isArray(a) ? a[0] : a.w)));
  const REL = Core.createRelationIndex(window.REL_DATA || null, builtinKeysForRel);
  let anchorSetCache = null;
  let anchorSetSig = null;

  function invalidateAnchorCache() { anchorSetCache = null; anchorSetSig = null; }
  function getAnchorSet() {
    const sig = (state.knownAnchors || []).join(',');
    if (!anchorSetCache || anchorSetSig !== sig) {
      anchorSetCache = Core.computeAnchorSet(state.progress, state.knownAnchors);
      anchorSetSig = sig;
    }
    return anchorSetCache;
  }
  function isManualAnchor(key) { return state.knownAnchors.includes(key); }
  function toggleManualAnchor(key) {
    const k = Core.normalizeKey(key);
    if (!k) return false;
    if (state.knownAnchors.includes(k)) state.knownAnchors = state.knownAnchors.filter(x => x !== k);
    else state.knownAnchors.push(k);
    invalidateAnchorCache();
    saveState();
    return state.knownAnchors.includes(k);
  }

  function rebuildStore() {
    const customArr = Object.keys(state.customWords).map(k => state.customWords[k]);
    const all = Core.buildWordIndexFromEntries(rawVocab, state.overrides, customArr, state.hidden);
    const applyRemoved = (w) => {
      const ov = state.overrides[w.key];
      if (ov && Array.isArray(ov.removedExamples) && ov.removedExamples.length) {
        const rm = new Set(ov.removedExamples.map(s => String(s).toLowerCase()));
        w.e = (w.e || []).filter(e => !rm.has(String(e.en).toLowerCase()));
      }
      if (ov && Array.isArray(ov.removedCustomTags) && ov.removedCustomTags.length) {
        const rmT = new Set(ov.removedCustomTags);
        w.customTags = (w.customTags || []).filter(t => !rmT.has(t));
      }
    };
    for (const w of all) applyRemoved(w);
    all.sort((a, b) => (a.frq || 999999) - (b.frq || 999999));
    store.all = all;
    const byKey = new Map(all.map(w => [w.key, w]));

    // 扩展派生/助记母词（如 develop / decide）仅进入 byKey 供查词、关联跳转与支点提示使用，不混入默认考试词库
    const hiddenSet = new Set(state.hidden || []);
    for (const [k, extEntry] of REL.extraEntries) {
      if (byKey.has(k) || hiddenSet.has(k)) continue;
      const w = Object.assign({}, extEntry, {
        tr: (extEntry.tr || []).slice(),
        e: (extEntry.e || []).map(x => Object.assign({}, x)),
        customTags: [],
        tags: (extEntry.tags || []).slice(),
        ext: true,
      });
      const ov = state.overrides[k];
      if (ov) {
        if (Array.isArray(ov.tr) && ov.tr.length) w.tr = ov.tr.slice();
        if (ov.ph) { w.ph = ov.ph; w.uk = ov.ph; w.us = ov.ph; }
        if (Array.isArray(ov.customTags)) w.customTags = ov.customTags.slice();
        if (Array.isArray(ov.extraExamples) && ov.extraExamples.length) {
          w.e = ov.extraExamples.map(x => Object.assign({}, x)).concat(w.e);
        }
      }
      applyRemoved(w);
      byKey.set(k, w);
    }
    store.byKey = byKey;
    invalidateAnchorCache();
  }
  rebuildStore();

  const builtinKeySet = new Set(rawVocab.map(a => Core.normalizeKey(Array.isArray(a) ? a[0] : a.w)));

  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function countTodayNew() {
    const d = state.daily[todayKey()];
    return d && Array.isArray(d.newKeys) ? d.newKeys.length : 0;
  }

  function totalWordReviews(key) {
    const sk = (state.progress[key] && state.progress[key].skills) || {};
    let n = 0;
    for (const m of MODES) n += (sk[m.key] && sk[m.key].reviews) || 0;
    return n;
  }

  function lastReviewAt(key) {
    const sk = (state.progress[key] && state.progress[key].skills) || {};
    let m = 0;
    for (const k of Object.keys(sk)) m = Math.max(m, (sk[k] && sk[k].lastReview) || 0);
    return m;
  }

  function isFav(key) { return state.favorites.includes(key); }

  function toggleFav(key) {
    if (isFav(key)) state.favorites = state.favorites.filter(k => k !== key);
    else state.favorites.push(key);
    saveState();
  }

  function ensureOverride(key) {
    if (!state.overrides[key]) state.overrides[key] = {};
    return state.overrides[key];
  }

  function addExtraExample(key, ex) {
    const ov = ensureOverride(key);
    if (!Array.isArray(ov.extraExamples)) ov.extraExamples = [];
    ov.extraExamples.unshift({ en: ex.en, zh: ex.zh || '', src: ex.src || 'AI 生成', note: ex.note || '' });
    ov.extraExamples = ov.extraExamples.slice(0, 12);
    saveState();
    rebuildStore();
  }

  function removeCustomExample(key, en) {
    const ov = ensureOverride(key);
    const rm = (ov.removedExamples || []).map(s => s.toLowerCase());
    const low = en.toLowerCase();
    if (!rm.includes(low)) rm.push(low);
    ov.removedExamples = rm;
    if (Array.isArray(ov.extraExamples)) ov.extraExamples = ov.extraExamples.filter(e => e.en.toLowerCase() !== low);
    saveState();
    rebuildStore();
  }

  function addWordsToList(listId, keys) {
    const list = state.customLists.find(l => l.id === listId);
    if (!list) return false;
    const set = new Set(list.words.map(Core.normalizeKey));
    for (const k of keys) set.add(Core.normalizeKey(k));
    list.words = Array.from(set);
    for (const key of set) {
      if (state.customWords[key]) {
        const ids = state.customWords[key].customListIds || [];
        if (!ids.includes(listId)) state.customWords[key].customListIds = [...ids, listId];
      }
    }
    saveState();
    return true;
  }

  function removeWordsFromList(listId, keys) {
    const list = state.customLists.find(l => l.id === listId);
    if (!list) return;
    const rm = new Set(keys);
    list.words = list.words.filter(k => !rm.has(k));
    saveState();
  }

  function createCustomList(name, keys) {
    const clean = String(name || '').trim();
    if (!clean) return null;
    const existing = state.customLists.find(l => l.name === clean);
    if (existing) { if (keys && keys.length) addWordsToList(existing.id, keys); return existing; }
    const list = { id: 'list_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: clean, words: [] };
    state.customLists.push(list);
    if (keys && keys.length) addWordsToList(list.id, keys);
    saveState(true);
    return list;
  }

  function removeFromWordLibrary(key) {
    if (state.customWords[key]) {
      delete state.customWords[key];
    }
    if (!builtinKeySet.has(key)) {
      // 纯自定义词直接删除即可
    } else if (!state.hidden.includes(key)) {
      state.hidden.push(key);
    }
    state.customLists.forEach(l => { l.words = l.words.filter(k => k !== key); });
    saveState(true);
    rebuildStore();
  }

  /* ============================ Shared Small UI ============================ */
  function speakOpts(over) {
    return Object.assign({ settings: state.settings, accent: state.settings.accent, rate: state.settings.speechRate }, over || {});
  }

  function speakerButton(text, cls, title) {
    return h('button', {
      class: cls || 'speaker-btn',
      type: 'button',
      title: title || '播放发音 (P)',
      'aria-label': title || '播放发音',
      onClick: (e) => {
        e.stopPropagation();
        AudioEngine.speak(typeof text === 'function' ? text() : text, speakOpts({ btn: e.currentTarget }));
      },
    }, icon('speaker'));
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.settings.theme === 'dawn' ? 'dawn' : 'night');
  }

  function formatDue(st) {
    if (!st || !st.reviews || !st.card || !st.card.due) return '未安排';
    const diff = Date.parse(st.card.due) - Date.now();
    if (diff <= 0) return '现在可复习';
    const min = diff / 60000;
    if (min < 60) return `${Math.max(1, Math.round(min))} 分钟后`;
    const hr = diff / 3600000;
    if (hr < 24) return `${hr.toFixed(hr < 3 ? 1 : 0)} 小时后`;
    const day = diff / 86400000;
    if (day < 30) return `${day < 10 ? day.toFixed(1) : Math.round(day)} 天后`;
    const d = new Date(Date.parse(st.card.due));
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }

  function fmtIntervalDays(days) {
    if (days == null || !isFinite(days)) return '—';
    if (days < 1 / 24) return `${Math.max(1, Math.round(days * 1440))} 分钟`;
    if (days < 1) return `${(days * 24).toFixed(1)} 小时`;
    if (days < 30) return `${days.toFixed(days < 10 ? 1 : 0)} 天`;
    return `${(days / 30).toFixed(1)} 月`;
  }

  function isInputMode(modeKey) { return modeKey === 'zh2en' || modeKey === 'spell' || modeKey === 'sentListen' || modeKey === 'produce'; }

  function pickSentenceExample(w, seed) {
    const pool = (w.e || []).filter(e => {
      const n = e.en.split(/\s+/).length;
      return n >= 4 && n <= 28;
    });
    const poolBi = pool.filter(e => e.zh);
    const src = poolBi.length ? poolBi : (pool.length ? pool : (w.e || []));
    if (!src.length) return null;
    let idx = 0;
    for (let i = 0; i < w.key.length; i++) idx = (idx * 31 + w.key.charCodeAt(i)) >>> 0;
    idx = (idx + (seed || 0) * 7) % src.length;
    const sorted = src.slice().sort((a, b) => Math.abs(a.en.split(/\s+/).length - 12) - Math.abs(b.en.split(/\s+/).length - 12));
    return sorted[idx % Math.min(sorted.length, 3)] || sorted[0];
  }

  /* FF 下拉选择组件 */
  function ffSelect(getLabel, getOptions, onPick, opts) {
    opts = opts || {};
    const wrap = h('div', { class: 'ff-select', dataset: { testid: opts.testid || '' } });
    const menu = h('div', { class: 'ff-select-menu', role: 'listbox' });
    const labelSpan = h('span', null, getLabel());
    const trigger = h('button', { type: 'button', class: 'ff-select-trigger' }, labelSpan, h('span', { class: 'caret' }, '▾'));
    function close() { wrap.classList.remove('open'); document.removeEventListener('mousedown', onDocDown, true); }
    function onDocDown(e) { if (!wrap.contains(e.target)) close(); }
    function rebuild() {
      labelSpan.textContent = getLabel();
      clearEl(menu);
      for (const opt of getOptions()) {
        if (opt.header) { menu.appendChild(h('div', { class: 'sec-title', style: { padding: '8px 10px 2px', margin: 0 } }, opt.header)); continue; }
        const item = h('button', {
          type: 'button',
          class: 'ff-opt' + (opt.value === opts.getValue?.() ? ' selected' : ''),
          role: 'option',
          onClick: () => { close(); onPick(opt.value); labelSpan.textContent = getLabel(); },
        },
          h('span', null, opt.label),
          opt.sub ? h('span', { class: 'ff-opt-sub' }, opt.sub) : null
        );
        menu.appendChild(item);
      }
    }
    trigger.addEventListener('click', () => {
      const willOpen = !wrap.classList.contains('open');
      document.querySelectorAll('.ff-select.open, .mode-pop.open').forEach(n => n.classList.remove('open'));
      if (willOpen) { rebuild(); wrap.classList.add('open'); document.addEventListener('mousedown', onDocDown, true); }
    });
    wrap.appendChild(trigger);
    wrap.appendChild(menu);
    wrap._rebuildLabel = () => { labelSpan.textContent = getLabel(); };
    wrap._close = close;
    return wrap;
  }

  /* ============================ Router & Shell ============================ */
  let currentRoute = 'practice';
  const pageRoot = h('div', { id: 'page-root' });
  const navPractice = h('button', { class: 'nav-tab', type: 'button', 'data-testid': 'nav-practice', onClick: () => goRoute('practice') }, '练习');
  const navVocab = h('button', { class: 'nav-tab', type: 'button', 'data-testid': 'nav-vocab', onClick: () => goRoute('vocab') }, '词库');
  const themeBtn = h('button', { class: 'icon-btn', type: 'button', title: '切换星夜 / 晨曦主题', 'aria-label': '切换主题', onClick: () => {
    state.settings.theme = state.settings.theme === 'dawn' ? 'night' : 'dawn';
    applyTheme(); saveState(); renderThemeBtn();
  } });
  function renderThemeBtn() { clearEl(themeBtn); themeBtn.appendChild(icon(state.settings.theme === 'dawn' ? 'moon' : 'sun')); themeBtn.title = state.settings.theme === 'dawn' ? '切换为星夜水彩主题' : '切换为晨曦卷轴主题'; }

  function initShell() {
    applyTheme(); renderThemeBtn();
    AudioEngine.init();
    const bg = h('div', { class: 'bg-stage' });
    const veil = h('div', { class: 'bg-veil' });
    const topbar = h('header', { class: 'topbar ff-panel' },
      h('a', { class: 'brand', href: '#/practice', onClick: (e) => { e.preventDefault(); goRoute('practice'); } },
        h('span', { class: 'brand-name' }, 'Lingbloom'),
        h('span', { class: 'brand-sub' }, 'Vocabulary')
      ),
      h('nav', { class: 'nav-tabs' }, navPractice, navVocab),
      h('div', { class: 'top-actions' },
        themeBtn,
        h('button', { class: 'icon-btn', type: 'button', title: '设置（含 AI 接口与数据备份）', 'aria-label': '设置', 'data-testid': 'open-settings', onClick: () => openSettings('study') }, icon('gear'))
      )
    );
    const shell = h('div', { class: 'app-shell' }, topbar, pageRoot);
    document.body.appendChild(bg);
    document.body.appendChild(veil);
    document.body.appendChild(shell);
  }

  function goRoute(r) {
    const target = r === 'vocab' ? '#/vocab' : '#/practice';
    if (location.hash !== target) history.pushState(null, '', target);
    onRouteChange(true);
  }

  function currentHashRoute() {
    return location.hash === '#/vocab' ? 'vocab' : 'practice';
  }

  function onRouteChange(force) {
    const next = currentHashRoute();
    if (!force && next === currentRoute && pageRoot.dataset.rendered === next) return;
    while (U.closeTopModal()) {}
    if (location.hash !== '#/practice' && location.hash !== '#/vocab') {
      history.replaceState(null, '', next === 'vocab' ? '#/vocab' : '#/practice');
    }
    currentRoute = next;
    navPractice.classList.toggle('active', next === 'practice');
    navVocab.classList.toggle('active', next === 'vocab');
    AudioEngine.stop();
    clearEl(pageRoot);
    if (next === 'practice') renderPracticePage(pageRoot);
    else renderVocabPage(pageRoot);
    pageRoot.dataset.rendered = next;
  }

  window.addEventListener('hashchange', () => onRouteChange(false));
  window.addEventListener('popstate', () => onRouteChange(false));

  /* ============================ PRACTICE ============================ */
  const P = {
    library: state.settings.defaultLibrary || 'ky',
    selectedModes: state.settings.selectedModes.slice(),
    pinnedKeys: null,
    pinnedLabel: '',
    queue: [],
    idx: 0,
    goal: state.settings.goal || 30,
    completed: 0,
    revealed: false,
    feedback: null,
    recommendedRating: null,
    ratingLock: false,
    stats: null,
    stageEl: null,
    progressFillEl: null,
    progressTextEl: null,
    exampleCache: new Map(),
    localAIResults: new Map(),
  };

  function freshSessionStats() {
    return { ratings: { 1: 0, 2: 0, 3: 0 }, weakKeys: new Set(), touchedKeys: new Set(), startMastery: new Map(), modesUsed: new Set() };
  }
  P.stats = freshSessionStats();

  function libraryLabel(libVal) {
    const map = { ky: '考研词汇', cet4: '四级词汇', cet6: '六级词汇', all: '全部考试词库', fav: '收藏词汇', weak: '生词强化', unpracticed: '未练习词汇' };
    if (map[libVal]) return map[libVal];
    if (libVal.startsWith('list:')) {
      const id = libVal.slice(5);
      const l = state.customLists.find(x => x.id === id);
      return l ? `词表：${l.name}` : '自定义词表';
    }
    return '考研词汇';
  }

  function computePracticePool() {
    if (P.pinnedKeys) {
      const out = [];
      P.pinnedKeys.forEach(k => { const w = store.byKey.get(k); if (w) out.push(w); });
      return out;
    }
    const lib = P.library;
    let arr = store.all;
    if (lib === 'cet4' || lib === 'cet6' || lib === 'ky') arr = arr.filter(w => (w.tags || []).includes(lib));
    else if (lib === 'fav') arr = arr.filter(w => isFav(w.key));
    else if (lib === 'weak') arr = arr.filter(w => { const r = totalWordReviews(w.key); return r > 0 && Core.wordOverallMastery(state.progress[w.key]) < 75; });
    else if (lib === 'unpracticed') arr = arr.filter(w => totalWordReviews(w.key) === 0);
    else if (lib.startsWith('list:')) {
      const l = state.customLists.find(x => x.id === lib.slice(5));
      const set = new Set(l ? l.words.map(Core.normalizeKey) : []);
      arr = arr.filter(w => set.has(w.key));
    }
    return arr;
  }

  function countDueSkillsInPool(pool) {
    const now = Date.now();
    let n = 0;
    for (const w of pool) {
      const sk = (state.progress[w.key] && state.progress[w.key].skills) || {};
      for (const m of MODES) {
        const st = sk[m.key];
        if (st && st.reviews > 0 && st.card && Date.parse(st.card.due) <= now) n++;
      }
    }
    return n;
  }

  function modeSelectorLabel() {
    if (P.selectedModes.length === 1) return MODE_MAP[P.selectedModes[0]].label;
    if (P.selectedModes.length === MODES.length) return '混合练习';
    return `混合练习 (${P.selectedModes.length})`;
  }

  function modeSelectorPopover() {
    const wrap = h('div', { class: 'ff-select', dataset: { testid: 'mode-select' } });
    const labelSpan = h('span', null, modeSelectorLabel());
    const trigger = h('button', { type: 'button', class: 'ff-select-trigger' }, labelSpan, h('span', { class: 'caret' }, '▾'));
    const pop = h('div', { class: 'mode-pop' });
    const grid = h('div', { class: 'mode-pop-grid' });

    function syncChecks() {
      clearEl(grid);
      MODES.forEach(m => {
        const cb = h('input', { type: 'checkbox', checked: P.selectedModes.includes(m.key), 'data-mode': m.key });
        cb.addEventListener('change', () => {
          if (cb.checked) {
            if (!P.selectedModes.includes(m.key)) P.selectedModes.push(m.key);
          } else {
            if (P.selectedModes.length === 1 && P.selectedModes[0] === m.key) { cb.checked = true; toast('至少保留一种练习模式'); return; }
            P.selectedModes = P.selectedModes.filter(x => x !== m.key);
          }
          // 按 MODES 顺序排列保持整洁
          P.selectedModes = MODES.filter(x => P.selectedModes.includes(x.key)).map(x => x.key);
          state.settings.selectedModes = P.selectedModes.slice();
          saveState();
          labelSpan.textContent = modeSelectorLabel();
          startSession(true);
          syncChecks();
        });
        grid.appendChild(h('label', { class: 'checkbox-row', title: m.desc }, cb, m.label));
      });
    }
    syncChecks();

    const close = () => { pop.classList.remove('open'); document.removeEventListener('mousedown', docDown, true); };
    const docDown = (e) => { if (!wrap.contains(e.target)) close(); };
    trigger.addEventListener('click', () => {
      const willOpen = !pop.classList.contains('open');
      document.querySelectorAll('.ff-select.open, .mode-pop.open').forEach(n => n.classList.remove('open'));
      if (willOpen) { pop.classList.add('open'); document.addEventListener('mousedown', docDown, true); }
    });

    const presetBtn = (txt, modes) => h('button', { class: 'btn btn-sm', type: 'button', onClick: () => {
      P.selectedModes = modes.slice();
      state.settings.selectedModes = P.selectedModes.slice();
      saveState();
      labelSpan.textContent = modeSelectorLabel();
      startSession(true);
      syncChecks();
    } }, txt);

    pop.appendChild(h('div', { class: 'flex between' }, h('span', { class: 'dim', style: { fontSize: '12.5px' } }, '勾选多种即混合练习，单选即专项训练')));
    pop.appendChild(grid);
    pop.appendChild(h('div', { class: 'flex mb8' },
      presetBtn('全部混合', MODES.map(m => m.key)),
      presetBtn('听力专项', ['listen', 'sentListen']),
      presetBtn('输出强化', ['zh2en', 'spell', 'produce'])
    ));
    pop.appendChild(h('div', { class: 'mode-pop-foot' },
      h('span', { class: 'muted', style: { fontSize: '11.5px' } }, '切换后立即开始新一轮'),
      h('button', { class: 'btn btn-sm btn-gold', type: 'button', onClick: close }, '完成')
    ));
    wrap._sync = () => { labelSpan.textContent = modeSelectorLabel(); syncChecks(); };
    wrap.appendChild(trigger);
    wrap.appendChild(pop);
    return wrap;
  }

  function buildAssocPlanMaps(pool, useAssoc) {
    const assocMap = {};
    if (!useAssoc) return { words: pool, assocMap };
    const anchorSet = getAnchorSet();
    if (!anchorSet.size) return { words: pool, assocMap };
    for (const w of pool) {
      const sc = Core.scoreAssociationTarget(w.key, { rel: REL, anchorSet, frq: w.frq, tags: w.tags });
      if (sc.score > 0) assocMap[w.key] = { score: sc.score, anchors: sc.anchors };
    }
    // 在标准考试词库下，少量补入「与支点强关联的高频派生词」（如已会 develop 补入 development / developer）
    let planWords = pool;
    if (P.library === 'ky' || P.library === 'cet4' || P.library === 'cet6' || P.library === 'all') {
      const inPool = new Set(pool.map(w => w.key));
      const extraCands = [];
      for (const w of REL.extraEntries.values()) {
        if (inPool.has(w.key) || w.funcWord) continue;
        const wp = state.progress[w.key];
        if (wp && Core.wordOverallMastery(wp) >= 70) continue;
        if ((w.frq || 45000) > 8000) continue;
        const sc = Core.scoreAssociationTarget(w.key, { rel: REL, anchorSet, frq: w.frq, tags: w.tags });
        if (sc.score >= 6) extraCands.push({ w, score: sc.score, anchors: sc.anchors });
      }
      extraCands.sort((a, b) => (b.score - a.score) || (a.w.frq - b.w.frq) || a.w.key.localeCompare(b.w.key));
      if (extraCands.length) {
        planWords = pool.slice();
        extraCands.slice(0, 12).forEach(x => {
          planWords.push(x.w);
          assocMap[x.w.key] = { score: x.score, anchors: x.anchors };
        });
      }
    }
    return { words: planWords, assocMap };
  }

  function snapshotFromP() {
    if (!Array.isArray(P.queue) || !P.queue.length || P.idx >= P.queue.length) return null;
    return {
      queue: P.queue.map(it => ({
        key: it.key, w: it.w, mode: it.mode, tier: it.tier, reviews: it.reviews, mastery: it.mastery,
        dueMs: it.dueMs, frq: it.frq, wordIsNew: Boolean(it.wordIsNew),
        sentence: it.sentence ? { en: it.sentence.en || '', zh: it.sentence.zh || '', src: it.sentence.src || '' } : null,
      })),
      idx: P.idx,
      completed: P.completed,
      goal: P.goal,
      library: P.library,
      selectedModes: (P.selectedModes || []).slice(),
      pinnedKeys: P.pinnedKeys ? Array.from(P.pinnedKeys) : null,
      pinnedLabel: P.pinnedLabel || '',
      savedAt: Date.now(),
    };
  }

  function syncSessionSnap() {
    state.sessionSnap = snapshotFromP();
  }

  function startSession(silent, opts) {
    opts = opts || {};
    const pool = computePracticePool();
    P.goal = Math.max(1, Math.round(state.settings.goal || 30));
    const useAssoc = Boolean(state.settings.assocPick && !P.pinnedKeys);
    const am = buildAssocPlanMaps(pool, useAssoc);
    P.queue = Core.planSession({
      words: am.words,
      progress: state.progress,
      modes: P.selectedModes,
      goal: P.goal,
      newPerDayLimit: state.settings.newPerDayLimit,
      newTodayCount: countTodayNew(),
      nowMs: Date.now(),
      seed: Math.floor(Math.random() * 1000000000),
      assocPick: useAssoc,
      relIndex: useAssoc ? REL : null,
      assocMap: useAssoc ? am.assocMap : null,
    });
    // 为当前题目预绑定稳定的例句素材，避免重新渲染时题目跳动
    P.queue.forEach((item, i) => {
      const w = store.byKey.get(item.key);
      if (!w) return;
      if (item.mode === 'sentListen' || item.mode === 'produce') item.sentence = pickSentenceExample(w, i + P.completed);
      if (item.mode === 'produce' && !item.sentence) {
        const exs = w.e || [];
        item.sentence = exs[i % Math.max(1, exs.length)] || null;
      }
    });
    P.idx = 0;
    P.completed = 0;
    P.revealed = false;
    P.feedback = null;
    P.recommendedRating = null;
    P.ratingLock = false;
    P.stats = freshSessionStats();
    P.localAIResults.clear();
    if (!opts.keepSnap) {
      syncSessionSnap();
      if (P._dismissResumeBanner) P._dismissResumeBanner();
    }
    if (P.stageEl) renderPracticeStage();
    if (!opts.keepSnap) saveState(true, { immediateMirror: true });
  }

  function renderPracticePage(rootEl) {
    const pool = computePracticePool();
    const libSelect = ffSelect(
      () => libraryLabel(P.library),
      () => [
        { label: '考研词汇', value: 'ky', sub: store.all.filter(w => w.tags.includes('ky')).length + ' 词' },
        { label: '四级词汇', value: 'cet4', sub: store.all.filter(w => w.tags.includes('cet4')).length + ' 词' },
        { label: '六级词汇', value: 'cet6', sub: store.all.filter(w => w.tags.includes('cet6')).length + ' 词' },
        { label: '全部考试词库', value: 'all' },
        { label: '生词强化（练过未熟练）', value: 'weak' },
        { label: '收藏词汇', value: 'fav' },
        { header: '自定义词表' },
        ...state.customLists.map(l => ({ label: `词表：${l.name}`, value: 'list:' + l.id, sub: l.words.length + ' 词' })),
        ...(state.customLists.length ? [] : [{ label: '（暂无自定义词表，可在词库页新建）', value: '__noop__', sub: '' }]),
      ],
      (val) => {
        if (val === '__noop__') return;
        P.library = val;
        P.pinnedKeys = null; P.pinnedLabel = '';
        P.selectedModes = state.settings.selectedModes.slice();
        state.settings.defaultLibrary = val;
        saveState();
        refreshPracticeBar(poolInfo);
        startSession();
      },
      { testid: 'library-select', getValue: () => P.library }
    );

    const modeSelEl = modeSelectorPopover();
    const assocPickBtn = h('button', {
      class: 'btn btn-sm', type: 'button', dataset: { testid: 'assoc-pick-btn' },
      title: '以你已掌握的熟词为支点推荐关联生词（仅作用于初次学习新词；复习题仍独立回忆）',
      onClick: () => {
        state.settings.assocPick = !state.settings.assocPick;
        saveState(true);
        syncAssocBtn();
        if (P.completed === 0 && !P.revealed) startSession(true);
        else toast(`关联选词已${state.settings.assocPick ? '开启' : '关闭'}，将用于后续新词抽取（当前答题不中断）`);
      },
    }, '');
    function syncAssocBtn() {
      const on = state.settings.assocPick !== false;
      assocPickBtn.textContent = `关联选词：${on ? '开' : '关'}`;
      assocPickBtn.classList.toggle('btn-gold', on);
    }
    syncAssocBtn();

    const anchorMgrBtn = h('button', {
      class: 'btn btn-sm', type: 'button', dataset: { testid: 'anchor-mgr-btn' },
      title: '查看和管理你认识的熟词支点',
      onClick: () => openAnchorModal(),
    }, `支点 ${getAnchorSet().size}`);

    const pinHolder = h('span', { style: { display: 'contents' } });
    const barLeft = h('div', { class: 'flex', style: { flexWrap: 'wrap' } }, libSelect, modeSelEl, assocPickBtn, anchorMgrBtn, pinHolder);
    const dueText = h('span', { class: 'muted', style: { fontSize: '12.5px' } });
    const barRight = h('div', { class: 'practice-bar-right' },
      dueText,
      h('button', { class: 'btn btn-sm', type: 'button', dataset: { testid: 'study-record-btn' }, title: '查看今日学习、历史记录、最近评分与本地存储状态', onClick: () => openStudyRecordModal() }, '学习记录'),
      h('button', { class: 'btn btn-sm', type: 'button', dataset: { testid: 'scene-passage-btn' }, title: '把待学词串成一篇同场景小短文，练朗读、听音填词与复述', onClick: () => openScenePassageModal() }, '场景串词'),
      h('button', { class: 'btn btn-sm', type: 'button', title: '按当前词库和模式重新抽取题目', onClick: () => startSession() }, '换一组'),
      h('button', { class: 'btn btn-sm', type: 'button', title: '键盘快捷键说明 (?)', onClick: openShortcutsModal }, '快捷键 ?')
    );
    const poolInfo = { barLeft, dueText, libSelect, modeSelEl, pinHolder, syncAssocBtn, anchorMgrBtn };
    refreshPracticeBar(poolInfo);

    P.progressFillEl = h('div', { class: 'progress-fill', style: { width: '0%' } });
    P.progressTextEl = h('span', { class: 'progress-count', dataset: { testid: 'progress-count' } }, '0 / ' + P.goal);
    const progressRow = h('div', { class: 'progress-row' },
      h('div', { class: 'progress-track' }, P.progressFillEl),
      P.progressTextEl
    );

    P.stageEl = h('div', { class: 'flashcard ff-panel', dataset: { testid: 'practice-card' } });

    const storageWarnEl = h('div', { dataset: { testid: 'storage-warning-wrap' }, style: { display: 'none' } });
    const resumeBarEl = h('div', { dataset: { testid: 'resume-banner-wrap' } });

    rootEl.appendChild(h('div', { class: 'practice-bar ff-panel' }, barLeft, barRight));
    rootEl.appendChild(storageWarnEl);
    rootEl.appendChild(resumeBarEl);
    rootEl.appendChild(progressRow);
    rootEl.appendChild(P.stageEl);

    startSession(true, { keepSnap: true });

    let bannerDismissed = false;
    P._dismissResumeBanner = () => { bannerDismissed = true; renderResumeBanner(); };

    function renderStorageWarning() {
      clearEl(storageWarnEl);
      if (storageStatus.ok) { storageWarnEl.style.display = 'none'; return; }
      storageWarnEl.style.display = '';
      storageWarnEl.appendChild(h('div', {
        class: 'ff-panel storage-warn-bar', dataset: { testid: 'storage-warning' },
        style: { borderColor: 'rgba(244, 128, 128, 0.55)', padding: '10px 14px', marginTop: '10px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', justifyContent: 'space-between' },
      },
        h('span', { style: { fontSize: '12.5px', color: 'var(--bad)', flex: '1 1 260px', lineHeight: '1.6' } }, '⚠ 本地自动保存受限：' + (storageStatus.lastError || '浏览器未允许写入本地存储')),
        h('span', { class: 'flex' },
          h('button', { type: 'button', class: 'btn btn-sm', onClick: () => { saveState(true, { immediateMirror: true }); renderStorageWarning(); if (storageStatus.ok) toast('本地存储已恢复可写'); } }, '重试保存'),
          h('button', { type: 'button', class: 'btn btn-sm btn-gold', onClick: () => openStudyRecordModal() }, '查看与导出备份')
        )
      ));
    }

    function renderResumeBanner() {
      clearEl(resumeBarEl);
      if (bannerDismissed) return;
      const sn = state.sessionSnap;
      if (!sn || !Array.isArray(sn.queue) || !sn.queue.length) return;
      if (!(sn.idx > 0) || sn.idx >= sn.queue.length) return;
      if (Date.now() - (sn.savedAt || 0) > 24 * 3600 * 1000) return;

      const libText = libraryLabel(sn.library || P.library) || '词库';
      const remain = sn.queue.length - sn.idx;
      resumeBarEl.appendChild(h('div', {
        class: 'ff-panel resume-banner', dataset: { testid: 'resume-banner' },
        style: { borderColor: 'rgba(232,207,139,0.45)', padding: '10px 14px', marginTop: '10px', marginBottom: '8px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', justifyContent: 'space-between' },
      },
        h('div', { style: { fontSize: '13px', lineHeight: '1.5', flex: '1 1 240px' } },
          h('span', { style: { color: 'var(--gold)' } }, '✦ 上次练习还没做完'),
          h('span', { class: 'dim', style: { marginLeft: '8px' } }, `${libText} · 已练 ${sn.idx} 题，剩 ${remain} 题`)
        ),
        h('div', { class: 'flex' },
          h('button', { type: 'button', class: 'btn btn-sm btn-gold', dataset: { testid: 'resume-session-btn' }, onClick: () => restoreSessionFromSnap(sn) }, '继续上次练习'),
          h('button', { type: 'button', class: 'btn btn-sm', dataset: { testid: 'dismiss-resume-btn' }, onClick: () => { bannerDismissed = true; renderResumeBanner(); } }, '忽略')
        )
      ));
    }

    function restoreSessionFromSnap(sn) {
      if (!sn || !Array.isArray(sn.queue)) return;
      const cleanQ = [];
      let newIdx = 0;
      for (let i = 0; i < sn.queue.length; i++) {
        const it = sn.queue[i];
        if (!it || !it.key || !it.mode || !store.byKey.get(it.key)) continue;
        cleanQ.push(JSON.parse(JSON.stringify(it)));
        if (i < sn.idx) newIdx++;
      }
      if (!cleanQ.length) { bannerDismissed = true; renderResumeBanner(); toast('上次练习的词条已不在当前词库中'); return; }

      P.library = sn.library || P.library;
      if (Array.isArray(sn.selectedModes)) {
        const ms = sn.selectedModes.filter(m => MODE_MAP[m]);
        if (ms.length) P.selectedModes = ms;
      }
      P.pinnedKeys = Array.isArray(sn.pinnedKeys) && sn.pinnedKeys.length ? new Set(sn.pinnedKeys) : null;
      P.pinnedLabel = sn.pinnedLabel || '';
      P.queue = cleanQ;
      P.idx = Math.min(Math.max(0, newIdx), cleanQ.length - 1);
      P.completed = Number.isFinite(sn.completed) ? Math.max(newIdx, sn.completed) : newIdx;
      P.goal = sn.goal || cleanQ.length;
      P.revealed = false;
      P.feedback = null;
      P.recommendedRating = null;
      P.ratingLock = false;
      P._produceConfirmed = false;
      P.stats = freshSessionStats();
      for (let i = 0; i < P.idx; i++) {
        P.stats.touchedKeys.add(cleanQ[i].key);
        P.stats.modesUsed.add(cleanQ[i].mode);
      }
      P.localAIResults.clear();
      bannerDismissed = true;
      state.sessionSnap = snapshotFromP();
      renderPracticeStage();
      renderResumeBanner();
      saveState(true, { immediateMirror: true });
      toast(`已接着上次进度，从第 ${P.idx + 1} 题继续`);
    }

    renderStorageWarning();
    renderResumeBanner();

    onExternalStateSync = () => {
      if (!rootEl.isConnected) return;
      renderStorageWarning();
      renderResumeBanner();
      if (P._refreshBar) P._refreshBar();
    };

    function refreshPracticeBar(info) {
      info.dueText.textContent = `当前范围待复习 ${countDueSkillsInPool(computePracticePool())} 项`;
      info.libSelect._rebuildLabel();
      if (info.syncAssocBtn) info.syncAssocBtn();
      if (info.anchorMgrBtn) info.anchorMgrBtn.textContent = `支点 ${getAnchorSet().size}`;
      // 原位同步模式下拉文字与勾选状态（不替换组件节点，保持已展开的下拉继续可用）
      info.modeSelEl._sync();
      // 仅刷新锁定范围胶囊
      clearEl(info.pinHolder);
      if (P.pinnedKeys) {
        info.pinHolder.appendChild(h('span', { class: 'tag-pill', style: { color: 'var(--gold)', borderColor: 'rgba(232,207,139,0.4)' } },
          `范围：${P.pinnedLabel}（${P.pinnedKeys.size} 词）`,
          h('button', { type: 'button', title: '恢复按词库练习', onClick: () => { P.pinnedKeys = null; P.pinnedLabel = ''; P.selectedModes = state.settings.selectedModes.slice(); P.goal = state.settings.goal || 30; startSession(true); } }, '×')
        ));
      }
    }
    P._refreshBar = () => refreshPracticeBar(poolInfo);
  }

  function updateProgressUI() {
    if (!P.progressFillEl) return;
    const pct = Math.min(100, Math.round((P.completed / Math.max(1, P.goal)) * 100));
    P.progressFillEl.style.width = pct + '%';
    P.progressTextEl.textContent = `${P.completed} / ${P.goal}`;
  }

  function currentCardReason(item) {
    const st = (state.progress[item.key] && state.progress[item.key].skills && state.progress[item.key].skills[item.mode]) || null;
    if (!st || !st.reviews) return `新能力 · 首次训练`;
    const due = st.card && st.card.due ? Date.parse(st.card.due) : 0;
    if (due <= Date.now()) return `到期复习 · 距上次已到期`;
    if ((st.mastery || 0) < 60) return `薄弱能力优先强化`;
    return `交叉巩固 · 记忆保持中`;
  }

  function renderPracticeStage() {
    if (!P.stageEl) return;
    clearEl(P.stageEl);
    updateProgressUI();
    if (P._refreshBar) P._refreshBar();

    if (!P.queue.length) {
      P.stageEl.appendChild(h('div', { class: 'empty-box' },
        h('div', { class: 'serif', style: { fontSize: '26px', marginBottom: '10px' } }, '当前范围还没有可练习的单词'),
        h('div', { class: 'dim mb16' }, '你可以切换到内置四级 / 六级 / 考研词库，或去词库页添加、导入自己的单词。'),
        h('div', { class: 'flex', style: { justifyContent: 'center' } },
          h('button', { class: 'btn btn-gold', onClick: () => { P.pinnedKeys = null; P.library = 'ky'; goRoute('practice'); } }, '使用考研词库'),
          h('button', { class: 'btn', onClick: () => goRoute('vocab') }, '前往词库')
        )
      ));
      return;
    }

    if (P.idx >= P.queue.length) {
      renderSessionSummary(P.stageEl);
      return;
    }

    const item = P.queue[P.idx];
    const w = store.byKey.get(item.key);
    if (!w) { P.idx++; renderPracticeStage(); return; }

    const modeObj = MODE_MAP[item.mode];
    P.stageEl.appendChild(h('div', { class: 'card-topline' },
      h('div', { class: 'mode-badge' },
        h('span', { style: { color: 'var(--gold)' } }, P.selectedModes.length > 1 ? '混合练习' : '专项练习'),
        h('span', { class: 'sep' }, '◆'),
        h('span', { style: { color: 'var(--text)' } }, modeObj.label),
        h('span', { class: 'muted', style: { fontSize: '11.5px' } }, `· ${modeObj.group}`)
      ),
      h('div', { class: 'focus-tip' }, h('span', { class: 'focus-dot' }), currentCardReason(item))
    ));

    const main = h('div', { class: 'stage-main' });
    P.stageEl.appendChild(main);

    if (item.mode === 'recog') renderRecogFront(main, w);
    else if (item.mode === 'listen') renderListenFront(main, w);
    else if (item.mode === 'zh2en') renderZh2EnFront(main, w, item);
    else if (item.mode === 'spell') renderSpellFront(main, w, item);
    else if (item.mode === 'sentListen') renderSentListenFront(main, w, item);
    else if (item.mode === 'produce') renderProduceFront(main, w, item);

    if (P.revealed) {
      main.appendChild(buildRevealArea(w, item));
    } else {
      const hintNode = buildAnchorHintNode(item, w);
      const acChildren = [];
      if (hintNode) acChildren.push(hintNode);
      acChildren.push(h('button', { class: 'btn btn-gold btn-lg reveal-btn', type: 'button', dataset: { testid: 'reveal-btn' }, onClick: () => revealCurrent(false) }, '显示答案'));
      main.appendChild(h('div', { class: 'action-center' }, acChildren));
    }

    P.stageEl.appendChild(buildRatingZone());
    P.stageEl.appendChild(h('div', { class: 'shortcut-bar' },
      h('span', null, h('kbd', null, '空格'), isInputMode(item.mode) ? '显示答案/继续' : '显示答案'),
      h('span', null, h('kbd', null, '1'), '不认识'),
      h('span', null, h('kbd', null, '2'), '模糊'),
      h('span', null, h('kbd', null, '3'), '认识'),
      h('span', null, h('kbd', null, 'P'), '发音'),
      h('span', null, h('kbd', null, 'L'), '例句朗读')
    ));
  }

  /* --- Mode Fronts --- */
  function renderRecogFront(main, w) {
    const ex = (w.e && w.e[0]) || null;
    main.appendChild(h('div', { class: 'word-hero' },
      h('span', { class: 'word-text', dataset: { testid: 'practice-word' } }, w.w),
      speakerButton(w.w, 'speaker-btn', '播放发音 (P)')
    ));
    const phParts = [];
    if (w.uk) phParts.push(h('button', { class: 'phonetic-link', title: '播放英音', onClick: () => AudioEngine.speak(w.w, speakOpts({ accent: 'uk' })) }, `/ ${w.uk} / 英`));
    if (w.us) phParts.push(h('button', { class: 'phonetic-link', title: '播放美音', onClick: () => AudioEngine.speak(w.w, speakOpts({ accent: 'us' })) }, `/ ${w.us} / 美`));
    if (!phParts.length && w.ph) phParts.push(h('span', null, `/ ${w.ph} /`));
    main.appendChild(h('div', { class: 'phonetic-line' }, phParts));
    if (ex) main.appendChild(h('div', { class: 'prompt-example' }, highlightTarget(ex.en, w.w)));
  }

  function renderListenFront(main, w) {
    if (!P.revealed) {
      main.appendChild(h('div', { class: 'big-listen-box' },
        h('button', { class: 'big-listen-btn', type: 'button', title: '播放发音 (P)', 'data-testid': 'play-word-btn', onClick: (e) => AudioEngine.speak(w.w, speakOpts({ btn: e.currentTarget })) }, icon('speaker')),
        h('div', { class: 'dim' }, '听发音，回想它的意思'),
        h('div', { class: 'listen-tools' },
          h('button', { class: 'btn btn-sm', onClick: (e) => AudioEngine.speak(w.w, speakOpts({ btn: e.currentTarget })) }, icon('speaker'), '再听一遍 (P)'),
          h('button', { class: 'btn btn-sm', onClick: (e) => AudioEngine.speak(w.w, speakOpts({ btn: e.currentTarget, slow: true })) }, icon('slow'), '慢速'),
          h('span', { class: 'tag-pill' }, state.settings.accent === 'uk' ? '英音' : '美音')
        )
      ));
    }
  }

  function renderZh2EnFront(main, w, item) {
    const hintState = item._showCloze;
    main.appendChild(h('div', { class: 'dim', style: { fontSize: '13px', marginBottom: '10px', letterSpacing: '0.08em' } }, '根据中文意思，回忆并写出英文单词'));
    main.appendChild(h('div', { class: 'zh-prompt', dataset: { testid: 'zh-prompt' } }, (w.tr || []).slice(0, 3).map(t => t).join('；')));
    const ex = (w.e && w.e[0]) || null;
    const tools = h('div', { class: 'flex mt12', style: { justifyContent: 'center' } });
    if (ex) tools.appendChild(h('button', { class: 'btn btn-sm', type: 'button', onClick: () => { item._showCloze = !item._showCloze; renderPracticeStage(); } }, item._showCloze ? '收起语境提示' : '语境提示（挖空例句）'));
    tools.appendChild(speakerButton(w.w, 'btn btn-sm', '听一下目标词发音'));
    main.appendChild(tools);
    if (hintState && ex) {
      const blanked = ex.en.replace(new RegExp(escapeReg(w.w) + '[a-z]*', 'ig'), '__________');
      main.appendChild(h('div', { class: 'prompt-example', style: { fontSize: '20px', marginTop: '14px' } }, blanked));
    }
    appendRecallInput(main, '输入英文单词，Enter 核对', 'text', false);
  }

  function renderSpellFront(main, w, item) {
    if (!P.revealed) {
      main.appendChild(h('div', { class: 'big-listen-box', style: { gap: '8px' } },
        h('button', { class: 'big-listen-btn', type: 'button', 'data-testid': 'play-word-btn', onClick: (e) => AudioEngine.speak(w.w, speakOpts({ btn: e.currentTarget })) }, icon('speaker')),
        h('div', { class: 'flex' },
          h('button', { class: 'btn btn-sm', onClick: (e) => AudioEngine.speak(w.w, speakOpts({ btn: e.currentTarget })) }, icon('speaker'), '重听 (P)'),
          h('button', { class: 'btn btn-sm', onClick: (e) => AudioEngine.speak(w.w, speakOpts({ btn: e.currentTarget, slow: true })) }, icon('slow'), '慢速')
        ),
        h('div', { class: 'muted', style: { fontSize: '12.5px' } }, '听发音拼写单词；按下方小字确认词义语境')
      ));
      main.appendChild(h('div', { class: 'mt12 dim', style: { fontSize: '13px' } },
        (w.tr || []).slice(0, 2).join('；'),
        h('span', { class: 'muted', style: { marginLeft: '8px', fontFamily: 'var(--font-serif)' } }, w.ph ? `/ ${w.ph} /` : '')
      ));
      appendRecallInput(main, '输入你听到的拼写，Enter 核对', 'text', false);
    }
  }

  function renderSentListenFront(main, w, item) {
    if (!P.revealed) {
      const s = item.sentence;
      if (!s) {
        main.appendChild(h('div', { class: 'dim' }, '该词暂无例句，点下方「显示答案」直接学习单词释义。'));
        return;
      }
      const wc = s.en.split(/\s+/).length;
      main.appendChild(h('div', { class: 'big-listen-box' },
        h('button', { class: 'big-listen-btn', type: 'button', 'data-testid': 'play-sentence-btn', onClick: (e) => AudioEngine.speak(s.en, speakOpts({ btn: e.currentTarget })) }, icon('speaker')),
        h('div', { class: 'dim' }, `例句听写 · 本句共 ${wc} 个词`),
        h('div', { class: 'listen-tools' },
          h('button', { class: 'btn btn-sm', onClick: (e) => AudioEngine.speak(s.en, speakOpts({ btn: e.currentTarget })) }, icon('speaker'), '整句重听 (P)'),
          h('button', { class: 'btn btn-sm', onClick: (e) => AudioEngine.speak(s.en, speakOpts({ btn: e.currentTarget, slow: true })) }, icon('slow'), '慢速听'),
          s.zh ? h('button', { class: 'btn btn-sm', onClick: () => { item._showTransHint = !item._showTransHint; renderPracticeStage(); } }, item._showTransHint ? '隐藏中文意思' : '看中文意思帮助理解') : null
        ),
        item._showTransHint && s.zh ? h('div', { class: 'mt8', style: { fontSize: '14px', color: 'var(--text-dim)', maxWidth: '640px' } }, s.zh) : null
      ));
      appendRecallInput(main, '把听到的英文句子写在这里（忽略大小写与标点）…', 'textarea', true);
    }
  }

  function renderProduceFront(main, w, item) {
    const s = item.sentence;
    const freeMode = !!item._freeProduce;
    main.appendChild(h('div', { class: 'target-word-chip' }, w.w, speakerButton(w.w, 'icon-btn sm', '听目标词发音')));
    if (!freeMode && s && s.zh) {
      main.appendChild(h('div', { class: 'muted', style: { fontSize: '13px', marginBottom: '6px' } }, '请把下面的中文句子翻译成英文，并用上目标词：'));
      main.appendChild(h('div', { class: 'zh-prompt', style: { fontSize: '23px' } }, s.zh));
    } else {
      main.appendChild(h('div', { class: 'zh-prompt', style: { fontSize: '21px' } }, `用 "${w.w}" 造一个自然、完整的英文句子`));
      main.appendChild(h('div', { class: 'muted mt8', style: { fontSize: '12.5px' } }, `释义提示：${(w.tr || []).slice(0, 2).join('；')}`));
    }
    const swap = h('div', { class: 'flex mt12', style: { justifyContent: 'center' } },
      h('button', { class: 'btn btn-sm', type: 'button', onClick: () => { item._freeProduce = !item._freeProduce; renderPracticeStage(); } }, item._freeProduce ? '改回中文句子翻译题' : '改为自由造句'),
      h('button', { class: 'btn btn-sm', type: 'button', onClick: () => {
        const exs = (w.e || []).filter(e => e.zh);
        if (exs.length) {
          const curIdx = exs.findIndex(e => e.en === (item.sentence && item.sentence.en));
          item.sentence = exs[(curIdx + 1) % exs.length];
          renderPracticeStage();
        } else toast('该词例句有限，可切换为自由造句');
      } }, '换一句中文题')
    );
    main.appendChild(swap);

    if (!P.revealed || (P.feedback && P.feedback.type === 'produce' && !P._produceConfirmed)) {
      const ta = h('textarea', {
        class: 'mt16', placeholder: '在这里输入你的英文句子…（写完点下方「AI 批改」或「对照参考答案」）',
        dataset: { testid: 'produce-input' },
        style: { maxWidth: '720px', margin: '18px auto 0', fontFamily: 'var(--font-sans)', fontSize: '16px', minHeight: '96px' },
        value: item._draft || '',
        onInput: (e) => { item._draft = e.target.value; },
      });
      ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runProduceGrade(item, w, 'ai'); } });
      main.appendChild(ta);
      main.appendChild(h('div', { class: 'input-actions mt12' },
        h('button', { class: 'btn btn-gold', type: 'button', dataset: { testid: 'produce-ai-grade' }, onClick: () => runProduceGrade(item, w, 'ai') }, icon('sparkle'), 'AI 批改句子'),
        h('button', { class: 'btn', type: 'button', dataset: { testid: 'produce-local-check' }, onClick: () => runProduceGrade(item, w, 'local') }, '对照参考答案'),
        AIClient.runtimeKey ? null : h('span', { class: 'muted', style: { fontSize: '12px' } }, '未配 AI Key 时可先用本地对照自评')
      ));
    }
  }

  function appendRecallInput(main, placeholder, tag, multiline) {
    const item = P.queue[P.idx];
    if (P.revealed && (!P.feedback || P.feedback.type === 'manual')) return;
    const attrs = {
      placeholder, dataset: { testid: 'recall-input' },
      value: (item._draft != null ? item._draft : ''),
      onInput: (e) => { item._draft = e.target.value; },
    };
    let input;
    if (multiline) {
      input = h('textarea', Object.assign(attrs, { rows: 3 }));
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); checkInputAnswer(); }
      });
    } else {
      input = h('input', Object.assign({ type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' }, attrs));
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); checkInputAnswer(); }
      });
    }
    const zone = h('div', { class: 'input-zone' },
      input,
      h('div', { class: 'input-actions' },
        h('button', { class: 'btn btn-gold', type: 'button', dataset: { testid: 'check-input-btn' }, onClick: () => checkInputAnswer() }, item.mode === 'produce' ? '检查' : '核对答案'),
        (item.mode === 'spell' || item.mode === 'sentListen' || item.mode === 'zh2en')
          ? h('button', { class: 'btn-link', type: 'button', onClick: () => { item._draft = input.value; P.recommendedRating = 1; P.feedback = { type: item.mode, gaveUp: true, ok: false }; revealCurrent(true); } }, '不会，直接看答案')
          : null
      ),
      h('div', { class: 'input-hint' }, multiline ? 'Enter 核对 · Shift+Enter 换行 · 核对后再次按 Enter 确认评分' : 'Enter 核对并查看建议评级 · 再按 Enter 确认下一题')
    );
    main.appendChild(zone);
    if (!P.revealed) setTimeout(() => { if (document.activeElement === document.body || document.activeElement === document.documentElement) try { input.focus({ preventScroll: true }); } catch (e) {} }, 30);
  }

  function escapeReg(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function checkInputAnswer() {
    if (P.revealed) { confirmRecommended(); return; }
    const item = P.queue[P.idx];
    if (!item) return;
    const w = store.byKey.get(item.key);
    const inputVal = (item._draft != null ? item._draft : '').trim();
    if (!inputVal && item.mode !== 'sentListen') { toast('先写下你的答案，或点「不会，直接看答案」'); return; }
    if (item.mode === 'zh2en') {
      const res = Core.gradeSpelling(inputVal, w.w);
      const missCount = res.charDiff.filter(c => c.status !== 'same').length;
      P.feedback = { type: 'zh2en', input: inputVal, result: res };
      P.recommendedRating = res.ok ? 3 : (missCount <= 2 && inputVal.length >= 3 ? 2 : 1);
    } else if (item.mode === 'spell') {
      const res = Core.gradeSpelling(inputVal, w.w);
      const missCount = res.charDiff.filter(c => c.status !== 'same').length;
      P.feedback = { type: 'spell', input: inputVal, result: res };
      P.recommendedRating = res.ok ? 3 : (missCount === 1 && inputVal.length >= 4 ? 2 : 1);
    } else if (item.mode === 'sentListen') {
      const s = item.sentence;
      const res = Core.gradeSentenceDictation(inputVal, s ? s.en : w.w);
      P.feedback = { type: 'sentListen', input: inputVal, result: res };
      P.recommendedRating = res.suggestedRating;
    }
    P.revealed = true;
    renderPracticeStage();
    // 朗读一遍正确发音强化听觉记忆
    if (item.mode === 'spell' || item.mode === 'zh2en') AudioEngine.speak(w.w, speakOpts());
    else if (item.mode === 'sentListen' && item.sentence) AudioEngine.speak(item.sentence.en, speakOpts());
  }

  function runProduceGrade(item, w, method) {
    const val = String(item._draft || '').trim();
    if (!val) { toast('先输入你想翻译或造出的英文句子'); return; }
    const cacheKey = `${item.key}:${item.sentence ? item.sentence.en : 'free'}:${val}:${method}`;
    P.feedback = { type: 'produce', input: val, method };
    P.revealed = true;
    P._produceConfirmed = false;
    const existing = P.localAIResults.get(cacheKey);
    renderPracticeStage();
    const out = document.querySelector('[data-testid="produce-ai-result"]');
    if (!out) return;
    if (existing) {
      renderProduceResultInto(out, existing, item, w);
      if (existing.type === 'ai' && existing.data.suggestedRating) P.recommendedRating = Number(existing.data.suggestedRating);
      else P.recommendedRating = computeLocalProduceSuggest(item, w);
      highlightSuggestedRating();
      return;
    }
    if (method === 'local') {
      const entry = { type: 'local' };
      P.localAIResults.set(cacheKey, entry);
      renderProduceResultInto(out, entry, item, w);
      P.recommendedRating = computeLocalProduceSuggest(item, w);
      highlightSuggestedRating();
      return;
    }
    // 若未配置 Key，给出常驻的本地对照出口与设置入口（不走会被错误渲染清空的异步流程）
    if (!AIClient.runtimeKey) {
      clearEl(out);
      out.appendChild(h('div', { class: 'comp-check warn' },
        h('div', null,
          h('div', { class: 'comp-check-title' }, '尚未配置 API Key，暂时无法使用 AI 批改'),
          h('div', { class: 'comp-suggest' }, '你可以先去「设置 → AI 接口」填入 Key（支持 DeepSeek / 豆包 / 千问等），或直接对照内置参考句自评本题。')
        )
      ));
      out.appendChild(h('div', { class: 'flex mt12' },
        h('button', { class: 'btn btn-sm btn-gold', type: 'button', onClick: () => runProduceGrade(item, w, 'local') }, '直接用本地参考答案对照'),
        h('button', { class: 'btn btn-sm', type: 'button', onClick: () => openSettings('ai') }, '前往设置 API Key')
      ));
      P.recommendedRating = computeLocalProduceSuggest(item, w);
      highlightSuggestedRating();
      return;
    }
    U.runAIInto(out, { settings: state.settings }, 'grade', () => ({
      word: w,
      promptZh: item._freeProduce ? '' : (item.sentence && item.sentence.zh) || '',
      sentence: val,
      referenceEn: (item.sentence && item.sentence.en) || '',
    }), (c, r) => {
      P.localAIResults.set(cacheKey, { type: 'ai', data: r });
      P.recommendedRating = [1, 2, 3].includes(Number(r.suggestedRating)) ? Number(r.suggestedRating) : null;
      renderProduceResultInto(c, { type: 'ai', data: r }, item, w);
      highlightSuggestedRating();
    });
  }

  function computeLocalProduceSuggest(item, w) {
    const val = String(item._draft || '').toLowerCase();
    const stems = [w.key, w.key.replace(/e$/, '')].filter(s => s.length >= 3);
    const used = stems.some(st => val.includes(st.slice(0, Math.max(3, st.length - 1))));
    const words = val.split(/\s+/).filter(Boolean).length;
    if (item.sentence) {
      const r = Core.gradeSentenceDictation(val, item.sentence.en);
      if (r.similarity >= 0.85 && used) return 3;
      if (r.similarity >= 0.5 || (used && words >= 4)) return 2;
      return 1;
    }
    return used && words >= 4 ? 3 : (words >= 2 ? 2 : 1);
  }

  function renderProduceResultInto(container, entry, item, w) {
    clearEl(container);
    if (entry.type === 'ai') {
      U.renderGradeResult(container, entry.data, { settings: state.settings });
    } else {
      const val = String(item._draft || '');
      const stems = [w.key, w.key.replace(/e$/, '')].filter(s => s.length >= 3);
      const used = stems.some(st => val.toLowerCase().includes(st.slice(0, Math.max(3, st.length - 1))));
      const sim = item.sentence ? Core.gradeSentenceDictation(val, item.sentence.en).similarity : null;
      container.appendChild(h('div', { class: 'comp-check ' + (used ? 'ok' : 'warn') },
        h('div', null,
          h('div', { class: 'comp-check-title' }, used ? '本地对照：句中已包含目标词（或其变形）' : '本地对照：未检测到你使用了目标词'),
          h('div', { class: 'comp-suggest' }, sim != null ? `与参考句的词序相似度约 ${Math.round(sim * 100)}%（仅供参考，同义表达同样正确；配好 AI 后可获得语法与地道度精批）` : '自由造句请结合参考搭配检查语法，配好 AI 后可获得精批')
        )
      ));
    }
  }

  function highlightSuggestedRating() {
    if (!P.stageEl) return;
    P.stageEl.querySelectorAll('.rating-btn').forEach(b => {
      b.classList.toggle('suggested', Number(b.dataset.rating) === Number(P.recommendedRating));
    });
  }

  /* --- Reveal --- */
  function revealCurrent(fromGiveUp) {
    if (P.revealed) return;
    P.revealed = true;
    if (P.recommendedRating == null && fromGiveUp) P.recommendedRating = 1;
    renderPracticeStage();
  }

  function buildRevealArea(w, item) {
    const box = h('div', { class: 'reveal-block', dataset: { testid: 'reveal-area' } });

    // 模式听音题揭示单词拼写
    if (item.mode === 'listen') {
      box.appendChild(h('div', { class: 'word-hero', style: { marginBottom: '4px' } },
        h('span', { class: 'word-text', dataset: { testid: 'practice-word' }, style: { fontSize: '46px' } }, w.w),
        speakerButton(w.w, 'speaker-btn', '重听发音')
      ));
      box.appendChild(h('div', { class: 'phonetic-line' },
        w.ph ? `/ ${w.ph} /` : (w.uk ? `/ ${w.uk} /` : ''),
        h('button', { class: 'btn-link', onClick: () => AudioEngine.speak(w.w, speakOpts({ accent: 'us' })) }, '美音'),
        h('button', { class: 'btn-link', onClick: () => AudioEngine.speak(w.w, speakOpts({ accent: 'uk' })) }, '英音')
      ));
    }

    // 拼写 / 中译英 / 听写核对结果
    if (P.feedback && (P.feedback.type === 'spell' || P.feedback.type === 'zh2en')) {
      const r = P.feedback.result;
      const cls = r.ok ? 'ok' : (P.recommendedRating === 2 ? 'mid' : 'bad');
      const charSpans = (r.charDiff || []).map(c => h('span', { class: c.status === 'same' ? 'ch-same' : (c.status === 'missing' ? 'ch-missing' : (c.status === 'extra' ? 'ch-extra' : 'ch-wrong')) }, c.status === 'extra' ? c.inputCh : c.ch));
      box.appendChild(h('div', { class: 'comp-check ' + cls },
        h('div', null,
          h('div', { class: 'comp-check-title' }, P.feedback.gaveUp ? '查看答案' : (r.ok ? '拼写正确 ✓' : (P.recommendedRating === 2 ? '仅差一点点（差 1–2 个字母）' : '拼写不正确'))),
          h('div', { class: 'char-diff' }, charSpans),
          P.feedback.input ? h('div', { class: 'diff-target' }, '你输入的是：' + P.feedback.input) : null,
          h('div', { class: 'comp-suggest' }, '绿色为正确字母，波浪下划线/横线为需修正部分；划线残字表示多写。可按 1 / 2 / 3 自评，或按 Enter 确认下方推荐项。')
        ),
        h('button', { class: 'btn btn-sm', onClick: () => AudioEngine.speak(w.w, speakOpts()) }, icon('speaker'), '听标准发音')
      ));
    }

    if (P.feedback && P.feedback.type === 'sentListen') {
      const r = P.feedback.result;
      const s = item.sentence || { en: w.w, zh: '' };
      const cls = r.suggestedRating === 3 ? 'ok' : (r.suggestedRating === 2 ? 'mid' : 'bad');
      const spans = [];
      r.ops.forEach(op => {
        if (op.type === 'same') spans.push(h('span', { class: 'sd-same' }, op.b + ' '));
        else if (op.type === 'sub') {
          spans.push(h('span', { class: 'sd-sub' }, op.a));
          spans.push(h('span', { class: 'sd-sub-b' }, op.b + ' '));
        } else if (op.type === 'del') spans.push(h('span', { class: 'sd-del' }, op.b));
        else if (op.type === 'ins') spans.push(h('span', { class: 'sd-ins' }, op.a));
      });
      box.appendChild(h('div', { class: 'comp-check ' + cls, style: { display: 'block' } },
        h('div', { class: 'comp-check-title' }, `听写相似度 ${Math.round(r.similarity * 100)}% · 建议评级：${r.suggestedRating === 3 ? '认识 (3)' : r.suggestedRating === 2 ? '模糊 (2)' : '不认识 (1)'}`),
        h('div', { class: 'sent-diff mt8' }, spans),
        h('div', { class: 'muted mt8', style: { fontSize: '11.5px' } }, '说明：[漏] 黄色虚线词为漏写；红色删除线后紧跟的绿色词为写错的词；红色删除线为多听出的词。'),
        h('div', { class: 'ex-en mt12' },
          h('span', { class: 'grow serif', style: { fontSize: '19px' } }, s.en),
          speakerButton(s.en, 'speaker-btn', '播放原句')
        ),
        s.zh ? h('div', { class: 'ex-zh' }, s.zh) : null,
        h('div', { class: 'flex mt8' },
          h('button', { class: 'btn btn-sm', type: 'button', onClick: () => {
            const aiWrap = box.querySelector('.sent-ai-extra');
            if (aiWrap.childNodes.length) { clearEl(aiWrap); return; }
            U.runAIInto(aiWrap, { settings: state.settings }, 'ask', () => ({
              word: w,
              question: `请分析例句「${s.en}」的语法结构和意群（${s.zh || ''}）。我的听写是「${P.feedback ? P.feedback.input : ''}」，如果有差异请指出容易听错的地方（连读/弱读/失爆等）。`,
              levelLabel: state.settings.levelLabel,
            }), (c, rr) => U.renderAskResult(c, rr, { settings: state.settings }));
          } }, icon('sparkle'), 'AI 讲解这句与听音难点')
        ),
        h('div', { class: 'sent-ai-extra' })
      ));
    }

    if (item.mode === 'produce' && item.sentence) {
      const s = item.sentence;
      box.appendChild(h('div', { class: 'sec-box', style: { borderColor: 'rgba(232,207,139,0.38)' } },
        h('div', { class: 'sec-title' }, '参考译文（来自真实例句语料）',
          h('button', { class: 'btn btn-sm', onClick: (e) => AudioEngine.speak(s.en, speakOpts({ btn: e.currentTarget })) }, icon('speaker'), '朗读')
        ),
        h('div', { class: 'serif', style: { fontSize: '20px' } }, highlightTarget(s.en, w.w)),
        h('div', { class: 'ex-zh mt8' }, s.zh || ''),
        s.src ? h('div', { class: 'ex-src' }, s.src) : null
      ));
      box.appendChild(h('div', { class: 'ai-body', dataset: { testid: 'produce-ai-result' }, style: { marginTop: '12px' } }));
    }

    // 中文释义 + 音标
    const phText = [];
    if (w.uk) phText.push(h('span', { style: { marginRight: '12px' } }, `英 /${w.uk}/`));
    if (w.us) phText.push(h('span', { style: { marginRight: '12px' } }, `美 /${w.us}/`));
    if (!phText.length && w.ph) phText.push(h('span', { style: { marginRight: '12px' } }, `/${w.ph}/`));
    box.appendChild(h('div', { class: 'flex between mb8', style: { flexWrap: 'wrap', gap: '8px' } },
      h('div', { class: 'flex' }, speakerButton(w.w), h('span', { class: 'dim', style: { fontFamily: 'var(--font-serif)', fontSize: '17px' } }, phText)),
      h('button', { class: 'btn btn-sm', onClick: () => openWordDetail(w.key) }, '完整词条档案 / 编辑')
    ));
    box.appendChild(h('div', { class: 'meaning-list mb12' }, (w.tr || []).map(t => h('div', { class: 'meaning-item' }, t))));

    // 六项能力独立熟练度概览（含设计稿 5 项核心能力 + 例句听写综合项）
    const wp = state.progress[w.key] || { skills: {} };
    const chips = h('div', { class: 'ability-chips six' });
    MODES.forEach(m => {
      const st = wp.skills && wp.skills[m.key];
      const stat = Core.abilityStatus(st);
      chips.appendChild(h('div', { class: 'ability-chip' + (item.mode === m.key ? ' cur' : ''), title: '点击查看五项能力与复习排程详情', onClick: () => openWordDetail(w.key) },
        h('div', { class: 'ability-chip-name' }, m.skillLabel),
        h('div', { class: 'ability-chip-status' },
          h('span', { class: 'dot dot-' + stat.color }),
          h('span', null, stat.label)
        )
      ));
    });
    box.appendChild(chips);
    box.appendChild(renderAssocMemory(w, { context: 'practice' }));

    // 搭配与词形/近义词
    const grid = h('div', { class: 'sec-grid' });
    const colBox = h('div', { class: 'sec-box' }, h('div', { class: 'sec-title' }, '常用搭配'));
    if (w.c && w.c.length) {
      w.c.slice(0, 5).forEach(pair => {
        colBox.appendChild(h('div', { class: 'colloc-row' },
          h('div', null,
            h('span', { class: 'colloc-en' }, pair[0]),
            pair[1] ? h('span', { class: 'colloc-zh' }, pair[1]) : null,
            h('button', { class: 'btn-link', style: { fontSize: '11px' }, onClick: (e) => { e.stopPropagation(); AudioEngine.speak(pair[0], speakOpts({ btn: e.currentTarget })); } }, '朗读')
          )
        ));
      });
    } else colBox.appendChild(h('div', { class: 'muted', style: { fontSize: '13px' } }, '暂无收录搭配'));
    grid.appendChild(colBox);

    const formBox = h('div', { class: 'sec-box' }, h('div', { class: 'sec-title' }, '词形与助记'));
    const fEntries = Object.entries(w.forms || {});
    if (fEntries.length) formBox.appendChild(h('div', { class: 'flex mb8' }, fEntries.slice(0, 4).map(([k, v]) => h('span', { class: 'tag-pill' }, `${k} ${v}`))));
    if (!fEntries.length) formBox.appendChild(h('div', { class: 'muted', style: { fontSize: '13px' } }, '基础词形无特殊变化'));
    if (w.mn) formBox.appendChild(h('div', { class: 'muted mt8', style: { fontSize: '12px' } }, '助记：' + w.mn));
    grid.appendChild(formBox);
    box.appendChild(grid);

    // 英文例句
    if (w.e && w.e.length) {
      const exBox = h('div', { class: 'sec-box mt12' }, h('div', { class: 'sec-title' }, '英文例句'));
      w.e.slice(0, 3).forEach(e => {
        exBox.appendChild(h('div', { class: 'ex-row' },
          h('div', { class: 'ex-en' },
            h('span', { class: 'grow' }, highlightTarget(e.en, w.w)),
            speakerButton(e.en, 'icon-btn sm')
          ),
          e.zh ? h('div', { class: 'ex-zh' }, e.zh) : null,
          h('div', { class: 'ex-src' },
            e.src ? h('span', null, e.src) : null,
            e.cr ? h('span', { style: { opacity: '0.85' } }, e.cr) : null,
            e.u ? h('a', { href: e.u, target: '_blank', rel: 'noopener noreferrer', style: { color: 'var(--text-muted)' } }, '原句链接') : null,
            e.note ? h('span', null, '· ' + e.note) : null
          )
        ));
      });
      box.appendChild(exBox);
    }

    // 就地 AI：生成例句 + 解释疑问（非独立页面）
    box.appendChild(buildPracticeAIInline(w));

    return box;
  }

  function buildPracticeAIInline(w) {
    const wrap = h('div', { class: 'ai-inline' });
    const body = h('div', { class: 'ai-body', style: { display: 'none' } });
    let mode = null;

    const genBtn = h('button', { class: 'btn btn-sm', type: 'button' }, icon('sparkle'), '生成例句');
    const askBtn = h('button', { class: 'btn btn-sm', type: 'button' }, icon('sparkle'), '解释疑问');
    const head = h('div', { class: 'ai-head' },
      h('span', { class: 'ai-title' }, 'AI 就地辅助'),
      h('div', { class: 'ai-actions' }, genBtn, askBtn)
    );

    function openGen(force) {
      mode = mode === 'gen' && !force ? null : 'gen';
      genBtn.classList.toggle('btn-gold', mode === 'gen');
      askBtn.classList.remove('btn-gold');
      clearEl(body);
      if (mode !== 'gen') { body.style.display = 'none'; return; }
      body.style.display = 'block';
      const cacheKey = `${w.key}::${state.settings.levelLabel}`;
      const renderCached = (data) => {
        clearEl(body);
        body.appendChild(h('div', { class: 'flex between mb8' },
          h('span', { class: 'muted', style: { fontSize: '12px' } }, `按「${state.settings.levelLabel}」词汇水平生成 · 点击「加入词库」永久收录到本词例句中`),
          h('button', { class: 'btn btn-sm', onClick: () => openGen(true) }, '重新生成')
        ));
        U.renderExampleResult(body, data, {
          settings: state.settings,
          onSave: (ex) => { addExtraExample(w.key, ex); toast('已收录到该词的例句中'); },
        });
      };
      if (!force && P.exampleCache.has(cacheKey)) { renderCached(P.exampleCache.get(cacheKey)); return; }
      U.runAIInto(body, { settings: state.settings }, 'example', () => ({
        word: w,
        levelLabel: state.settings.levelLabel,
        knownWords: getKnownWords(w.key),
        count: 3,
      }), (c, data) => { P.exampleCache.set(cacheKey, data); openGenFromCache(data); });
      function openGenFromCache(data) { renderCached(data); }
    }

    genBtn.addEventListener('click', () => openGen(false));
    askBtn.addEventListener('click', () => {
      mode = mode === 'ask' ? null : 'ask';
      askBtn.classList.toggle('btn-gold', mode === 'ask');
      genBtn.classList.remove('btn-gold');
      clearEl(body);
      if (mode !== 'ask') { body.style.display = 'none'; return; }
      body.style.display = 'block';
      body.appendChild(U.createAskPanel(w, () => state.settings));
    });

    wrap.appendChild(head);
    wrap.appendChild(body);
    return wrap;
  }

  function getKnownWords(excludeKey) {
    const mastered = [];
    for (const w of store.all) {
      if (w.key === excludeKey) continue;
      const st = (state.progress[w.key] && state.progress[w.key].skills) || {};
      let masteredCount = 0;
      for (const k of Object.keys(st)) if (Core.abilityStatus(st[k]).level === 'mastered') masteredCount++;
      if (masteredCount >= 2) mastered.push(w.w);
      if (mastered.length >= 35) break;
    }
    return mastered.length >= 10 ? mastered : ['keep', 'make', 'take', 'work', 'people', 'time', 'life', 'world', 'system', 'change', 'important', 'different', 'practice', 'language', 'learn', 'understand', 'group', 'problem', 'result', 'process'];
  }

  /* --- Rating & Session Advance --- */
  function buildRatingZone() {
    const zone = h('div', { class: 'rating-zone' });
    const row = h('div', { class: 'rating-row' });
    const defs = [
      { r: 1, label: '不认识', cls: 'r1', hint: '对应记忆曲线 Again，将很快再次出现' },
      { r: 2, label: '模糊', cls: 'r2', hint: '对应记忆曲线 Hard，缩短间隔巩固' },
      { r: 3, label: '认识', cls: 'r3', hint: '对应记忆曲线 Good，按 FSRS 算法安排间隔复习' },
    ];
    defs.forEach(d => {
      const btn = h('button', {
        class: 'rating-btn ' + d.cls + ((P.revealed && P.recommendedRating === d.r) ? ' suggested' : ''),
        type: 'button',
        dataset: { rating: String(d.r), testid: 'rate-' + d.r },
        title: d.hint,
        onClick: () => {
          if (!P.revealed && d.r !== 1) {
            revealCurrent(false);
            toast('已显示答案，请确认掌握情况后评分（直接点「不认识」可随时判分）');
            return;
          }
          rateCurrent(d.r);
        },
      },
        h('span', { class: 'rating-label' }, d.label),
        h('span', { class: 'rating-key' }, String(d.r))
      );
      row.appendChild(btn);
    });
    zone.appendChild(row);
    return zone;
  }

  function confirmRecommended() {
    if (!P.revealed) { revealCurrent(false); return; }
    rateCurrent(P.recommendedRating || 3);
  }

  function rateCurrent(rating) {
    if (P.ratingLock) return;
    const item = P.queue[P.idx];
    if (!item) return;
    P.ratingLock = true;
    setTimeout(() => { P.ratingLock = false; }, 240);

    const now = Date.now();
    if (!state.progress[item.key]) state.progress[item.key] = { skills: {} };
    const sk = state.progress[item.key].skills;
    const oldSkill = sk[item.mode] || Core.initialSkillState(now);
    if (!P.stats.touchedKeys.has(item.key)) {
      P.stats.touchedKeys.add(item.key);
      const m0 = (state.progress[item.key].skills[item.mode] && state.progress[item.key].skills[item.mode].mastery) || 0;
      P.stats.startMastery.set(item.key, m0);
    }
    const nextSkill = Core.applyRating(oldSkill, rating, now, { requestRetention: state.settings.requestRetention, enableFuzz: true });
    sk[item.mode] = nextSkill;
    state.progress[item.key].lastTouched = now;
    invalidateAnchorCache();

    // 每日新词预算记录（只记录当天第一次学习的全新单词）
    const tk = todayKey();
    if (!state.daily[tk]) state.daily[tk] = { newKeys: [], reviews: 0, ratings: { 1: 0, 2: 0, 3: 0 } };
    const day = state.daily[tk];
    if (totalWordReviews(item.key) === 0 && !day.newKeys.includes(item.key)) day.newKeys.push(item.key);
    day.reviews = (day.reviews || 0) + 1;
    day.ratings = day.ratings || { 1: 0, 2: 0, 3: 0 };
    day.ratings[rating] = (day.ratings[rating] || 0) + 1;

    // 清理 90 天以前的每日计数，保留近三个月可查看的学习记录
    const cutoff = Date.now() - 90 * 86400000;
    for (const k of Object.keys(state.daily)) {
      const t = Date.parse(k + 'T00:00:00');
      if (!isNaN(t) && t < cutoff) delete state.daily[k];
    }

    state.recentReviews.push({ key: item.key, mode: item.mode, rating, at: now });
    if (state.recentReviews.length > 500) state.recentReviews = state.recentReviews.slice(-500);

    P.stats.ratings[rating] = (P.stats.ratings[rating] || 0) + 1;
    if (rating === 1 || rating === 2) P.stats.weakKeys.add(item.key);
    P.stats.modesUsed.add(item.mode);

    U.chime(rating, state.settings.sound);

    P.idx++;
    P.completed++;
    P.revealed = false;
    P.feedback = null;
    P.recommendedRating = null;
    P._produceConfirmed = false;
    syncSessionSnap();
    if (P._dismissResumeBanner) P._dismissResumeBanner();
    saveState(true, { immediateMirror: true });
    renderPracticeStage();

    const nxt = P.queue[P.idx];
    if (nxt && state.settings.autoPlay) {
      const wNext = store.byKey.get(nxt.key);
      if (wNext && (nxt.mode === 'listen' || nxt.mode === 'spell' || nxt.mode === 'sentListen')) {
        const text = nxt.mode === 'sentListen' && nxt.sentence ? nxt.sentence.en : wNext.w;
        setTimeout(() => {
          const curNow = P.queue[P.idx];
          if (curNow && curNow === nxt && !P.revealed) AudioEngine.speak(text, speakOpts());
        }, 220);
      }
    }
  }

  function renderSessionSummary(container) {
    const wrap = h('div', { class: 'summary-wrap', dataset: { testid: 'session-summary' } });
    wrap.appendChild(h('div', { class: 'summary-title' }, '本组练习完成'));
    wrap.appendChild(h('div', { class: 'summary-sub' },
      `复习排程已自动更新 · 本轮覆盖 ${P.stats.touchedKeys.size} 个单词 · 记忆数据仅保存在你自己的浏览器里`));

    wrap.appendChild(h('div', { class: 'stat-trio' },
      h('div', { class: 'stat-card' }, h('div', { class: 'stat-num', style: { color: 'var(--bad)' } }, String(P.stats.ratings[1] || 0)), h('div', { class: 'stat-cap' }, '不认识 · 已加密复习')),
      h('div', { class: 'stat-card' }, h('div', { class: 'stat-num', style: { color: 'var(--warn)' } }, String(P.stats.ratings[2] || 0)), h('div', { class: 'stat-cap' }, '模糊 · 将短期巩固')),
      h('div', { class: 'stat-card' }, h('div', { class: 'stat-num', style: { color: 'var(--ok)' } }, String(P.stats.ratings[3] || 0)), h('div', { class: 'stat-cap' }, '认识 · 延长间隔'))
    ));

    // 当前能力的后台状态概览（不做成长页，只在练习小结里如实呈现当前薄弱点）
    const skillsAgg = {};
    MODES.forEach(m => {
      const statuses = [];
      for (const key of P.stats.touchedKeys) {
        const st = (state.progress[key] && state.progress[key].skills && state.progress[key].skills[m.key]) || null;
        if (st) statuses.push(Core.abilityStatus(st));
      }
      skillsAgg[m.key] = statuses;
    });
    const abBox = h('div', { class: 'sec-box mb16' }, h('div', { class: 'sec-title' }, '本轮触及能力的当前状态（未练过的能力不影响其它能力评级）'));
    const grid = h('div', { class: 'ability-chips six' });
    MODES.forEach(m => {
      const arr = skillsAgg[m.key];
      const cGreen = arr.filter(s => s.color === 'green').length;
      const cWarn = arr.filter(s => s.color === 'yellow' || s.color === 'red').length;
      grid.appendChild(h('div', { class: 'ability-chip', style: { cursor: 'default' } },
        h('div', { class: 'ability-chip-name' }, m.skillLabel),
        h('div', { class: 'ability-chip-status' },
          arr.length ? `${arr.length} 词（稳 ${cGreen} / 弱 ${cWarn}）` : '本轮未涉及'
        )
      ));
    });
    abBox.appendChild(grid);
    wrap.appendChild(abBox);

    const weakKeys = Array.from(P.stats.weakKeys).slice(0, 16);
    if (weakKeys.length) {
      const wbox = h('div', { class: 'sec-box mb16' }, h('div', { class: 'sec-title' }, `需要留意的词（${P.stats.weakKeys.size} 个），点击可查看详情`));
      wbox.appendChild(h('div', { class: 'flex' }, weakKeys.map(k => h('button', { class: 'tag-pill', style: { cursor: 'pointer', fontFamily: 'var(--font-serif)', fontSize: '14px' }, onClick: () => openWordDetail(k) }, k))));
      wrap.appendChild(wbox);
    }

    wrap.appendChild(h('div', { class: 'flex', style: { justifyContent: 'center', gap: '12px', flexWrap: 'wrap' } },
      h('button', { class: 'btn btn-gold btn-lg', onClick: () => startSession() }, '再来一组'),
      weakKeys.length ? h('button', { class: 'btn btn-lg', onClick: () => {
        P.pinnedKeys = new Set(Array.from(P.stats.weakKeys));
        P.pinnedLabel = '上轮薄弱词加练';
        P.goal = Math.min(15, Math.max(8, P.stats.weakKeys.size * 2));
        const origGoal = state.settings.goal;
        state.settings.goal = P.goal;
        startSession();
        state.settings.goal = origGoal;
      } }, '针对薄弱词加练') : null,
      h('button', { class: 'btn btn-lg', onClick: () => goRoute('vocab') }, '去词库看看')
    ));
    container.appendChild(wrap);
  }

  /* ============================ VOCAB PAGE ============================ */
  const V = {
    q: '', tab: 'all', levelFilter: 'all', abilityFilter: 'overall', customTag: '',
    sort: 'freq', listFilter: '', page: 1, pageSize: 50, selected: new Set(),
    lastFiltered: [],
  };

  function wordMasteryForFilter(w, abilityFilter) {
    if (abilityFilter === 'overall') {
      const m = Core.wordOverallMastery(state.progress[w.key]);
      return { pct: m, status: totalWordReviews(w.key) === 0 ? 'new' : (m >= 75 ? 'mastered' : 'shaky') };
    }
    const st = (state.progress[w.key] && state.progress[w.key].skills && state.progress[w.key].skills[abilityFilter]) || null;
    const stat = Core.abilityStatus(st);
    const mapped = stat.level === 'mastered' ? 'mastered' : stat.level === 'new' ? 'new' : 'shaky';
    return { pct: st ? st.mastery : 0, status: mapped };
  }

  function getFilteredWords() {
    const q = Core.normalizeKey(V.q);
    const qRaw = String(V.q || '').trim().toLowerCase();
    const customTagsSet = V.customTag;
    // 扩展词（如 develop）默认不进词库列表以免淹没考试词，仅在搜索命中、被收藏、练过或属于当前自定义词表时出现
    const extCandidates = [];
    const inCustomList = (k) => {
      if (!V.listFilter) return false;
      const l = state.customLists.find(x => x.id === V.listFilter);
      return !!(l && l.words.some(x => Core.normalizeKey(x) === k));
    };
    for (const [k, w] of store.byKey) {
      if (!w.ext) continue;
      const hitQ = q && (w.key.includes(q) || (qRaw && (w.tr || []).join(' ').toLowerCase().includes(qRaw)));
      const hitList = V.listFilter && inCustomList(k);
      const hitFav = isFav(k);
      const hitReviewed = totalWordReviews(k) > 0 && (V.tab === 'weak' || V.levelFilter !== 'all' || V.tab === 'all');
      if (hitQ || hitList || hitFav || hitReviewed) extCandidates.push(w);
    }
    let arr = store.all.concat(extCandidates).filter(w => {
      if (V.listFilter) {
        if (!inCustomList(w.key)) return false;
      }
      const bypassTagForSearch = Boolean(w.ext && q && w.key.includes(q));
      if (!bypassTagForSearch) {
        if (V.tab === 'cet4' && !w.tags.includes('cet4')) return false;
        if (V.tab === 'cet6' && !w.tags.includes('cet6')) return false;
        if (V.tab === 'ky' && !w.tags.includes('ky')) return false;
      }
      if (V.tab === 'fav' && !isFav(w.key)) return false;
      if (V.tab === 'weak') {
        if (!(totalWordReviews(w.key) > 0 && Core.wordOverallMastery(state.progress[w.key]) < 75)) return false;
      }
      if (customTagsSet && !(w.customTags || []).includes(customTagsSet)) return false;
      const mf = wordMasteryForFilter(w, V.abilityFilter);
      if (V.levelFilter !== 'all' && mf.status !== V.levelFilter) return false;
      if (q) {
        const inW = w.key.includes(q);
        const inTr = (w.tr || []).join(' ').toLowerCase().includes(q);
        const inC = (w.c || []).some(c => c[0].toLowerCase().includes(q));
        if (!inW && !inTr && !inC) return false;
      }
      return true;
    });
    const coll = new Intl.Collator('en');
    arr.sort((a, b) => {
      if (q) {
        const ra = a.key === q ? 0 : a.key.startsWith(q) ? 1 : 2;
        const rb = b.key === q ? 0 : b.key.startsWith(q) ? 1 : 2;
        if (ra !== rb) return ra - rb;
      }
      if (V.sort === 'alpha') return coll.compare(a.w, b.w);
      if (V.sort === 'masteryAsc') return Core.wordOverallMastery(state.progress[a.key]) - Core.wordOverallMastery(state.progress[b.key]);
      if (V.sort === 'recent') return lastReviewAt(b.key) - lastReviewAt(a.key);
      if (V.sort === 'added') return (b.createdAt || 0) - (a.createdAt || 0);
      return (a.frq || 999999) - (b.frq || 999999);
    });
    V.lastFiltered = arr;
    return arr;
  }

  function countForTab(tabKey) {
    const prevTab = V.tab;
    V.tab = tabKey;
    const n = (function () {
      let cnt = 0;
      for (const w of store.all) {
        if (tabKey === 'cet4' && !w.tags.includes('cet4')) continue;
        if (tabKey === 'cet6' && !w.tags.includes('cet6')) continue;
        if (tabKey === 'ky' && !w.tags.includes('ky')) continue;
        if (tabKey === 'fav' && !isFav(w.key)) continue;
        if (tabKey === 'weak' && !(totalWordReviews(w.key) > 0 && Core.wordOverallMastery(state.progress[w.key]) < 75)) continue;
        cnt++;
      }
      // 收藏的扩展词（如 develop）也计入收藏标签数
      if (tabKey === 'fav') {
        for (const [k, w] of store.byKey) { if (w.ext && isFav(k)) cnt++; }
      }
      return cnt;
    })();
    V.tab = prevTab;
    return n;
  }

  function dotsGlyph(pct) {
    const filled = Core.masteryDots(pct);
    const wrap = h('span', { class: 'dots-wrap' });
    const g = h('span', { class: 'dots-glyph' });
    for (let i = 0; i < 5; i++) g.appendChild(h('span', { class: i < filled ? '' : 'hollow' }, i < filled ? '●' : '○'));
    wrap.appendChild(g);
    wrap.appendChild(h('span', { class: 'dots-pct' }, pct + '%'));
    return wrap;
  }

  function renderVocabPage(rootEl) {
    const panel = h('div', { class: 'vocab-panel' });

    // Toolbar: search + 添加 + 导入
    let searchTimer = null;
    const searchInput = h('input', {
      type: 'search', placeholder: '搜索单词或中文释义…（按 / 快速聚焦搜索框）',
      value: V.q, dataset: { testid: 'search-input' },
      onInput: (e) => {
        V.q = e.target.value;
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { V.page = 1; renderTable(); }, 120);
      },
    });
    const searchWrap = h('div', { class: 'search-wrap' }, icon('search'), searchInput);

    const toolbar = h('div', { class: 'vocab-toolbar' },
      searchWrap,
      h('button', { class: 'btn', type: 'button', dataset: { testid: 'add-word-btn' }, onClick: () => openAddWordModal() }, icon('plus'), '添加'),
      h('button', { class: 'btn', type: 'button', dataset: { testid: 'import-btn' }, onClick: () => openImportModal('import') }, icon('upload'), '导入'),
      h('button', { class: 'btn', type: 'button', dataset: { testid: 'export-btn' }, onClick: () => openImportModal('export') }, icon('download'), '导出')
    );

    // Filter tabs exact: 全部 四级 六级 考研 收藏 生词
    const tabBar = h('div', { class: 'filter-tabs', dataset: { testid: 'filter-tabs' } });
    function rebuildTabs() {
      clearEl(tabBar);
      const defs = [
        { k: 'all', label: '全部', tip: '全部未隐藏的词条（已按单词自动去重）' },
        { k: 'cet4', label: '四级', tip: '大学英语四级词汇' },
        { k: 'cet6', label: '六级', tip: '大学英语六级词汇' },
        { k: 'ky', label: '考研', tip: '考研英语词汇' },
        { k: 'fav', label: '收藏', tip: '点击 ★ 收藏的单词' },
        { k: 'weak', label: '生词', tip: '练过但综合熟练度尚未达到 75% 的词' },
      ];
      defs.forEach(d => {
        tabBar.appendChild(h('button', {
          type: 'button', class: 'filter-tab' + (V.tab === d.k ? ' active' : ''), title: d.tip,
          dataset: { tab: d.k, testid: 'tab-' + d.k },
          onClick: () => { V.tab = d.k; V.page = 1; rebuildTabs(); renderTable(); },
        }, d.label, h('span', { class: 'tab-count' }, String(countForTab(d.k)))));
      });
      tabBar.appendChild(h('div', { class: 'grow' }));
      tabBar.appendChild(h('button', {
        type: 'button', class: 'btn btn-sm btn-gold', title: '把当前筛选结果拿去练习',
        onClick: () => practiceFilteredSet(),
      }, icon('play'), '练习筛选结果'));
    }

    // Sub filter bar
    const tagSelect = () => ffSelect(
      () => V.customTag ? '标签：' + V.customTag : '自定义标签：全部',
      () => {
        const set = new Set();
        store.all.forEach(w => (w.customTags || []).forEach(t => set.add(t)));
        return [{ label: '全部自定义标签', value: '' }, ...Array.from(set).sort().map(t => ({ label: t, value: t }))];
      },
      (val) => { V.customTag = val; V.page = 1; renderTable(); tagSel._rebuildLabel(); },
      { getValue: () => V.customTag }
    );
    const tagSel = tagSelect();

    const subBar = h('div', { class: 'sub-filter-bar' },
      h('span', null, '能力口径'),
      (() => {
        const sel = h('select', { onChange: (e) => { V.abilityFilter = e.target.value; V.page = 1; renderTable(); } },
          h('option', { value: 'overall', selected: V.abilityFilter === 'overall' }, '综合熟练度'),
          MODES.map(m => h('option', { value: m.key, selected: V.abilityFilter === m.key }, m.skillLabel + (m.key === 'sentListen' ? '（综合）' : '')))
        );
        return sel;
      })(),
      h('span', null, '状态'),
      (() => {
        const sel = h('select', { onChange: (e) => { V.levelFilter = e.target.value; V.page = 1; renderTable(); } },
          h('option', { value: 'all', selected: V.levelFilter === 'all' }, '全部状态'),
          h('option', { value: 'mastered', selected: V.levelFilter === 'mastered' }, '已掌握'),
          h('option', { value: 'shaky', selected: V.levelFilter === 'shaky' }, '不熟练 / 未掌握'),
          h('option', { value: 'new', selected: V.levelFilter === 'new' }, '未练习')
        );
        return sel;
      })(),
      tagSel,
      h('span', null, '排序'),
      (() => {
        const sel = h('select', { onChange: (e) => { V.sort = e.target.value; renderTable(); } },
          h('option', { value: 'freq', selected: V.sort === 'freq' }, '常用词频优先'),
          h('option', { value: 'alpha', selected: V.sort === 'alpha' }, '字母 A–Z'),
          h('option', { value: 'masteryAsc', selected: V.sort === 'masteryAsc' }, '熟练度从低到高'),
          h('option', { value: 'recent', selected: V.sort === 'recent' }, '最近练习过'),
          h('option', { value: 'added', selected: V.sort === 'added' }, '自定义添加时间')
        );
        return sel;
      })()
    );

    // Custom lists bar
    const listsRow = h('div', { class: 'custom-lists-row' });
    function rebuildListsRow() {
      clearEl(listsRow);
      listsRow.appendChild(h('span', { class: 'muted', style: { fontSize: '12.5px' } }, '自定义词表：'));
      if (!state.customLists.length) listsRow.appendChild(h('span', { class: 'muted', style: { fontSize: '12px' } }, '还没有自建词表，可将单词加入词表后单独练习'));
      state.customLists.forEach(l => {
        listsRow.appendChild(h('button', {
          type: 'button', class: 'list-pill' + (V.listFilter === l.id ? ' active' : ''), dataset: { testid: 'list-pill' },
          onClick: () => { V.listFilter = V.listFilter === l.id ? '' : l.id; V.page = 1; rebuildListsRow(); renderTable(); },
        },
          h('span', null, l.name),
          h('span', { class: 'muted' }, String(l.words.length)),
          h('span', {
            class: 'muted', title: '练习这个词表', style: { cursor: 'pointer', marginLeft: '4px' },
            onClick: (e) => { e.stopPropagation(); practiceList(l); },
          }, '▶')
        ));
      });
      listsRow.appendChild(h('button', { type: 'button', class: 'btn btn-sm', style: { fontSize: '12px', padding: '3px 10px' }, onClick: openManageListsModal }, '管理词表'));
      listsRow.appendChild(h('button', { type: 'button', class: 'btn btn-sm', style: { fontSize: '12px', padding: '3px 10px' }, onClick: () => {
        const nameInput = h('input', { type: 'text', placeholder: '例如：写作高频词 / 阅读错题词' });
        U.openModal({
          title: '新建自定义词表', size: 'sm',
          render(body, mh) {
            body.appendChild(h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, '词表名称'), nameInput));
            body.appendChild(h('div', { class: 'flex mt16', style: { justifyContent: 'flex-end' } },
              h('button', { class: 'btn', onClick: () => mh.close() }, '取消'),
              h('button', { class: 'btn btn-gold', onClick: () => {
                const l = createCustomList(nameInput.value, Array.from(V.selected));
                if (!l) { toast('请输入词表名称'); return; }
                mh.close(); toast(`已创建词表「${l.name}」`); rebuildListsRow(); renderTable();
              } }, '创建')
            ));
          },
        });
      } }, '+ 新建词表'));
    }

    const activeListBanner = h('div');
    function rebuildBanner() {
      clearEl(activeListBanner);
      if (!V.listFilter) return;
      const l = state.customLists.find(x => x.id === V.listFilter);
      if (!l) { V.listFilter = ''; return; }
      activeListBanner.appendChild(h('div', { class: 'flex between mb12', style: { padding: '8px 12px', border: '1px solid var(--line-mid)', borderRadius: '8px', background: 'var(--gold-soft)' } },
        h('span', { style: { fontSize: '13.5px' } }, `正在浏览词表「${l.name}」（${l.words.length} 词）`),
        h('div', { class: 'flex' },
          h('button', { class: 'btn btn-sm btn-gold', onClick: () => practiceList(l) }, '练习这个词表'),
          h('button', { class: 'btn btn-sm', onClick: () => { V.listFilter = ''; rebuildListsRow(); rebuildBanner(); renderTable(); } }, '退出筛选')
        )
      ));
    }

    // Table container
    const tablePanel = h('div', { class: 'vocab-table-panel ff-panel' });
    const bulkContainer = h('div');

    rebuildTabs();
    rebuildListsRow();
    rebuildBanner();

    panel.appendChild(toolbar);
    panel.appendChild(tabBar);
    panel.appendChild(listsRow);
    panel.appendChild(subBar);
    panel.appendChild(activeListBanner);
    panel.appendChild(tablePanel);
    rootEl.appendChild(panel);
    rootEl.appendChild(bulkContainer);

    function practiceFilteredSet() {
      const keys = V.lastFiltered.map(w => w.key);
      if (!keys.length) { toast('当前筛选结果为空'); return; }
      pinAndPractice(new Set(keys), `词库筛选结果（${keys.length} 词）`, null);
    }

    function renderTable() {
      clearEl(tablePanel);
      clearEl(bulkContainer);
      const filtered = getFilteredWords();
      const total = filtered.length;
      const pages = Math.max(1, Math.ceil(total / V.pageSize));
      if (V.page > pages) V.page = pages;
      const start = (V.page - 1) * V.pageSize;
      const pageItems = filtered.slice(start, start + V.pageSize);

      if (!total) {
        tablePanel.appendChild(h('div', { class: 'empty-box' },
          h('div', { style: { fontSize: '16px', marginBottom: '8px' } }, '没有找到符合条件的单词'),
          h('div', { class: 'dim' }, '试试清空搜索词、切换上方分类标签，或点击右上角「+ 添加」「↑ 导入」补充词库。')
        ));
      } else {
        const allPageChecked = pageItems.every(w => V.selected.has(w.key));
        const cbAll = h('input', { type: 'checkbox', checked: allPageChecked, title: '选中本页', onClick: (e) => e.stopPropagation(), onChange: (e) => {
          pageItems.forEach(w => { if (e.target.checked) V.selected.add(w.key); else V.selected.delete(w.key); });
          renderTable();
        } });
        const thead = h('thead', null, h('tr', null,
          h('th', { style: { width: '28%' } }, h('span', { class: 'flex', style: { gap: '8px' } }, cbAll, '单词')),
          h('th', null, '释义'),
          h('th', { style: { width: '190px' } }, '熟练度'),
          h('th', { style: { width: '80px', textAlign: 'center' } }, '操作')
        ));
        const tbody = h('tbody');
        pageItems.forEach(w => {
          const checked = V.selected.has(w.key);
          const fav = isFav(w.key);
          const overall = Core.wordOverallMastery(state.progress[w.key]);
          const cb = h('input', {
            type: 'checkbox', checked,
            onClick: (e) => e.stopPropagation(),
            onChange: (e) => { if (e.target.checked) V.selected.add(w.key); else V.selected.delete(w.key); renderTable(); },
          });
          const tagNodes = [];
          w.tags.forEach(t => tagNodes.push(h('span', { class: 'tag-mini exam' }, TAG_LABELS[t])));
          (w.customTags || []).slice(0, 3).forEach(t => tagNodes.push(h('span', { class: 'tag-mini' }, t)));

          const starBtn = h('button', {
            type: 'button',
            class: 'star-btn' + (fav ? ' starred' : ''),
            title: fav ? '取消收藏' : '收藏此单词',
            dataset: { testid: 'star-btn' },
            onClick: (e) => { e.stopPropagation(); toggleFav(w.key); rebuildTabs(); renderTable(); },
          }, fav ? '★' : '☆');

          tbody.appendChild(h('tr', {
            class: checked ? 'row-checked' : '',
            dataset: { word: w.key, testid: 'vocab-row' },
            onClick: () => openWordDetail(w.key, () => { rebuildTabs(); renderTable(); }),
          },
            h('td', null,
              h('div', { class: 'flex', style: { gap: '6px', flexWrap: 'nowrap' } }, cb, h('span', { class: 'v-word' }, w.w, speakerButton(w.w, 'icon-btn sm'))),
              tagNodes.length ? h('div', { class: 'v-tags', style: { marginLeft: '24px' } }, tagNodes) : null
            ),
            h('td', null, h('div', { class: 'v-meaning', title: (w.tr || []).join('；') }, (w.tr || []).slice(0, 2).join('  ') || '（暂无释义，点击补充）')),
            h('td', null, dotsGlyph(overall)),
            h('td', { style: { textAlign: 'center' } }, starBtn)
          ));
        });
        tablePanel.appendChild(h('div', { class: 'table-wrap' }, h('table', { class: 'vocab-table', dataset: { testid: 'vocab-table' } }, thead, tbody)));
      }

      // Pagination footer
      const pager = h('div', { class: 'pager' },
        h('button', { disabled: V.page <= 1, onClick: () => { V.page--; renderTable(); } }, '上一页')
      );
      const win = 2;
      const nums = new Set([1, pages]);
      for (let p = Math.max(1, V.page - win); p <= Math.min(pages, V.page + win); p++) nums.add(p);
      let prev = 0;
      Array.from(nums).sort((a, b) => a - b).forEach(n => {
        if (n - prev > 1) pager.appendChild(h('span', { class: 'muted', style: { padding: '0 3px' } }, '…'));
        pager.appendChild(h('button', { class: n === V.page ? 'cur' : '', onClick: () => { V.page = n; renderTable(); } }, String(n)));
        prev = n;
      });
      pager.appendChild(h('button', { disabled: V.page >= pages, onClick: () => { V.page++; renderTable(); } }, '下一页'));

      tablePanel.appendChild(h('div', { class: 'table-foot' },
        h('div', { class: 'flex' },
          h('span', null, `共 ${total} 个词条（已自动去重） · 第 ${V.page}/${pages} 页 · 点击任意一行查看完整词条与五项能力档案`),
          h('select', { style: { fontSize: '12px', padding: '3px 6px' }, onChange: (e) => { V.pageSize = Number(e.target.value); V.page = 1; renderTable(); } },
            [30, 50, 100].map(n => h('option', { value: n, selected: n === V.pageSize }, `每页 ${n} 词`))
          )
        ),
        pager
      ));

      if (V.selected.size > 0) {
        bulkContainer.appendChild(h('div', { class: 'bulk-bar ff-panel', dataset: { testid: 'bulk-bar' } },
          h('strong', { style: { color: 'var(--gold)' } }, `已选 ${V.selected.size} 词`),
          h('button', { class: 'btn btn-sm btn-gold', onClick: () => pinAndPractice(new Set(V.selected), `所选 ${V.selected.size} 词`, null) }, '练习这批词'),
          h('button', { class: 'btn btn-sm', onClick: () => openAddToListModal(Array.from(V.selected), () => { rebuildListsRow(); }) }, '加入词表'),
          h('button', { class: 'btn btn-sm', onClick: () => {
            V.selected.forEach(k => { if (!isFav(k)) state.favorites.push(k); });
            saveState(); V.selected.clear(); rebuildTabs(); renderTable(); toast('已收藏所选单词');
          } }, '收藏所选'),
          h('button', { class: 'btn btn-sm', onClick: () => { V.selected.clear(); renderTable(); } }, '取消选择')
        ));
      }
    }

    V._rebuild = () => { rebuildTabs(); rebuildListsRow(); rebuildBanner(); renderTable(); };
    renderTable();
  }

  function practiceList(list) {
    pinAndPractice(new Set(list.words.map(Core.normalizeKey)), `词表「${list.name}」`, list.id);
  }

  function pinAndPractice(keysSet, label, listId, goalOverride) {
    P.pinnedKeys = new Set(keysSet);
    P.pinnedLabel = label;
    if (listId) P.library = 'list:' + listId;
    P.selectedModes = state.settings.selectedModes.slice();
    V.selected.clear();
    const savedGoal = state.settings.goal;
    if (goalOverride) state.settings.goal = Math.max(1, Math.round(goalOverride));
    goRoute('practice');
    if (goalOverride) state.settings.goal = savedGoal;
    toast(`已开始练习「${label}」，共 ${keysSet.size} 个候选词`);
  }

  /* ============================ Association & Scene Features ============================ */

  const SUFFIX_GLOSS = {
    ment: '名词后缀：行为、过程或结果', ness: '名词后缀：性质或状态', ity: '名词后缀：性质或状态',
    tion: '名词后缀：动作或结果', ation: '名词后缀：动作或结果', sion: '名词后缀：动作或结果', ion: '名词后缀：动作或结果',
    er: '名词后缀：做…的人或工具', or: '名词后缀：做…的人', ly: '副词后缀：…地', al: '形容词后缀：…的',
    ic: '形容词后缀：…的', ical: '形容词后缀：…的', ive: '形容词后缀：有…性质的', ous: '形容词后缀：充满…的',
    ful: '形容词后缀：充满…的', less: '形容词后缀：无…的', able: '形容词后缀：可…的', ible: '形容词后缀：可…的',
    ize: '动词后缀：使…化', ise: '动词后缀：使…化', ify: '动词后缀：使成为',
  };

  function shortTrText(w, maxLen) {
    const arr = (w && Array.isArray(w.tr)) ? w.tr : [];
    const first = arr[0] || '';
    const cleaned = first.replace(/^(vt?|vi|n|adj?|adv?|prep|conj|pron|num|int|interj|aux)\.\s*/i, '').split(/[,，;；/]/)[0].trim();
    const s = cleaned || '释义';
    return s.length > (maxLen || 10) ? s.slice(0, maxLen || 10) + '…' : s;
  }

  function anchorRelLabel(key, ak) {
    if (REL.famOf(key).some(f => f.w === ak)) return '同词族';
    const roots = REL.rootsOf(key);
    if (roots.some(r => (r.ws || []).includes(ak))) return '同词根';
    if (REL.synOf(key).slice(0, 8).includes(ak) || REL.discOf(key).includes(ak)) return '近义';
    if (REL.antOf(key).includes(ak)) return '反义';
    return '关联';
  }

  function buildAnchorHintNode(item, w) {
    if (!state.settings.assocPick) return null;
    const st = (state.progress[item.key] && state.progress[item.key].skills && state.progress[item.key].skills[item.mode]) || null;
    if (!Core.shouldShowAnchorHint(st, state.settings.assocPick)) return null;
    const sc = Core.scoreAssociationTarget(item.key, { rel: REL, anchorSet: getAnchorSet(), frq: w.frq, tags: w.tags });
    const anchors = (sc.anchors || []).slice(0, 2);
    if (!anchors.length) return null;

    const parts = anchors.map(ak => {
      const aw = store.byKey.get(ak);
      const gloss = aw ? shortTrText(aw, 8) : '';
      const label = anchorRelLabel(item.key, ak);
      return { text: `${ak}${gloss ? '（' + gloss + '）' : ''}`, label };
    });
    const makeInner = () => {
      const kids = [document.createTextNode('支点联想：借你已认识的 ')];
      parts.forEach((p, i) => {
        if (i > 0) kids.push(document.createTextNode('、'));
        kids.push(h('strong', null, p.text));
        kids.push(h('span', { class: 'muted', style: { fontSize: '11px' } }, `（${p.label}）`));
      });
      kids.push(document.createTextNode(' 来记'));
      return kids;
    };

    if (item.mode === 'recog') {
      return h('div', { class: 'anchor-hint', dataset: { testid: 'anchor-hint' } }, makeInner());
    }
    const hintBox = h('div', { class: 'anchor-hint', style: { display: 'none' }, dataset: { testid: 'anchor-hint' } }, makeInner());
    const btn = h('button', {
      type: 'button', class: 'btn btn-sm', dataset: { testid: 'anchor-hint-btn' },
      title: '仅初次学习可见的熟词提示；点击后展开（避免直接剧透拼写）',
      onClick: () => { hintBox.style.display = hintBox.style.display === 'none' ? 'block' : 'none'; },
    }, '💡 支点联想提示');
    return h('div', { class: 'anchor-hint-btn-wrap' }, btn, hintBox);
  }

  function fallbackMorphText(w) {
    if (w.mn) return w.mn;
    const baseItem = REL.famOf(w.key).find(f => f.isBase);
    if (baseItem && baseItem.w.length >= 3 && w.key.startsWith(baseItem.w) && w.key.length - baseItem.w.length >= 2) {
      const suf = w.key.slice(baseItem.w.length);
      if (SUFFIX_GLOSS[suf]) {
        return `${baseItem.w}（${baseItem.gloss}） + -${suf}（${SUFFIX_GLOSS[suf]}） → ${shortTrText(w, 14)}`;
      }
    }
    return '';
  }

  function assocWordChip(targetKey, opts) {
    opts = opts || {};
    const k = Core.normalizeKey(targetKey);
    const kw = store.byKey.get(k);
    const gloss = opts.gloss !== undefined ? opts.gloss : (kw ? shortTrText(kw, 7) : '');
    const isAnchor = getAnchorSet().has(k);
    const clsList = ['assoc-chip'];
    if (opts.isBase) clsList.push('is-base');
    if (opts.isSelf) clsList.push('is-self');
    if (isAnchor) clsList.push('is-anchor');
    const kids = [];
    if (isAnchor) kids.push(h('span', { class: 'anchor-dot', title: '已掌握的熟词支点' }));
    kids.push(h('span', null, k));
    if (opts.isBase) kids.push(h('span', { class: 'chip-badge' }, '母词'));
    if (opts.badge) kids.push(h('span', { class: 'chip-badge' }, opts.badge));
    if (gloss && !opts.hideGloss) kids.push(h('span', { class: 'chip-gloss' }, gloss));
    const chip = h('button', {
      type: 'button',
      class: clsList.join(' '),
      dataset: Object.assign({ wordKey: k, testid: 'assoc-chip' }, opts.extraDataset || {}),
      title: (kw ? kw.w + '：' + (kw.tr || []).slice(0, 2).join('；') : k) + (isAnchor ? '（已掌握支点词）' : '') + (opts.isSelf ? '' : ' · 点击查看词条详情'),
      onClick: (e) => {
        e.stopPropagation();
        if (opts.isSelf) return;
        if (store.byKey.has(k)) openWordDetail(k);
        else toast('词库中未收录该词详情');
      },
    }, kids);
    return chip;
  }

  function assocRow(labelText, itemsNodes, rowKey) {
    if (!itemsNodes || !itemsNodes.length) return null;
    return h('div', { class: 'assoc-row', dataset: rowKey ? { row: rowKey } : undefined },
      h('span', { class: 'assoc-label' }, labelText),
      h('div', { class: 'assoc-items' }, itemsNodes));
  }

  function renderAssocMemory(w, opts) {
    opts = opts || {};
    let open = Boolean(opts.defaultOpen);
    let bodyBuilt = false;
    const titleSpan = h('span', { dataset: { testid: 'assoc-title' } }, open ? '▼ 关联记忆' : '▶ 关联记忆');
    const toggleBtn = h('button', {
      type: 'button', class: 'assoc-toggle', dataset: { testid: 'assoc-toggle' }, 'aria-expanded': open ? 'true' : 'false',
    }, titleSpan, h('span', { class: 'assoc-sub' }, '构词 · 词族 · 词根 · 近反义 · 易混 · 场景'));
    const body = h('div', { class: 'assoc-body', style: { display: open ? 'flex' : 'none' }, dataset: { testid: 'assoc-body' } });
    const box = h('div', { class: 'sec-box mb12 assoc-box', dataset: { testid: 'assoc-box', wordKey: w.key } }, toggleBtn, body);

    function buildBody() {
      clearEl(body);
      bodyBuilt = true;
      const selfKey = w.key;
      const famShown = new Set([selfKey]);

      // 1) 构词（箭头后的中文义优先用该词条真实释义，避免母词/词根直推偏差）
      const m = REL.morphOf(selfKey);
      let morphTxt = (m && m.disp) ? m.disp : '';
      if (morphTxt && morphTxt.lastIndexOf('→') >= 0) {
        const ai = morphTxt.lastIndexOf('→');
        morphTxt = morphTxt.slice(0, ai + 1) + ' ' + shortTrText(w, 14);
      } else if (!morphTxt) morphTxt = fallbackMorphText(w);
      if (morphTxt) {
        body.appendChild(assocRow('构词', [h('div', { class: 'morph-line' }, morphTxt)], 'morph'));
      }

      // 2) 词族（标母词，母词优先）
      const famList = REL.famOf(selfKey).slice().sort((a, b) => (b.isBase ? 1 : 0) - (a.isBase ? 1 : 0));
      const famNodes = [];
      for (const f of famList) {
        if (!f.w || f.w === selfKey || famShown.has(f.w)) continue;
        if (famNodes.length >= 10) break;
        famShown.add(f.w);
        famNodes.push(assocWordChip(f.w, { isBase: f.isBase, gloss: f.gloss }));
      }
      if (famNodes.length) body.appendChild(assocRow('词族', famNodes, 'fam'));

      // 3) 同词根（注明词根及中文义；与词族已出现的词不重复堆砌）
      const rootNodes = [];
      const usedRoots = new Set();
      for (const r of REL.rootsOf(selfKey)) {
        if (rootNodes.length > 24 || usedRoots.size >= 2) break;
        usedRoots.add(r.id);
        rootNodes.push(h('span', { class: 'root-tag' }, `词根 ${r.m}${r.g ? '（' + r.g + '）' : ''}`));
        let cnt = 0;
        for (const wk of (r.ws || [])) {
          if (wk === selfKey || famShown.has(wk)) continue;
          if (cnt >= 7) break;
          famShown.add(wk);
          rootNodes.push(assocWordChip(wk, { hideGloss: false }));
          cnt++;
        }
      }
      if (rootNodes.length) body.appendChild(assocRow('同词根', rootNodes, 'roots'));

      // 4) 近义（含词典辨析标记；去重，不混入词族母词）
      const synNodes = [];
      const synSeen = new Set([selfKey]);
      for (const dk of REL.discOf(selfKey)) {
        if (synSeen.has(dk) || synNodes.length >= 10) continue;
        synSeen.add(dk);
        synNodes.push(assocWordChip(dk, { badge: '辨析' }));
      }
      for (const sk of REL.synOf(selfKey).slice(0, 10)) {
        if (synSeen.has(sk) || synNodes.length >= 10) continue;
        synSeen.add(sk);
        synNodes.push(assocWordChip(sk, {}));
      }
      if (w.disc) {
        const discText = h('div', { class: 'morph-line', style: { display: 'none', whiteSpace: 'pre-wrap' }, dataset: { testid: 'assoc-disc-text' } }, w.disc);
        const discBtn = h('button', {
          type: 'button', class: 'btn btn-sm', style: { fontSize: '11.5px' },
          onClick: () => {
            const show = discText.style.display === 'none';
            discText.style.display = show ? 'block' : 'none';
            discBtn.textContent = show ? '收起词典辨析原文' : '词典辨析原文';
          },
        }, '词典辨析原文');
        const discWrap = h('div', { style: { width: '100%', marginTop: '2px' } }, discBtn, discText);
        synNodes.push(discWrap);
      }
      if (synNodes.length) body.appendChild(assocRow('近义 / 辨析', synNodes, 'syn'));

      // 5) 反义
      const antNodes = REL.antOf(selfKey).slice(0, 8).map(k => assocWordChip(k, {}));
      if (antNodes.length) body.appendChild(assocRow('反义', antNodes, 'ant'));

      // 6) 易混（一句话辨析 / 对比例句 + 练这组）
      const confList = REL.confOf(selfKey).slice(0, 2);
      if (confList.length) {
        const confWrap = [];
        confList.forEach(g => {
          const chipsRow = h('div', { class: 'assoc-items' });
          g.keys.forEach(gk => {
            if (gk === selfKey) chipsRow.appendChild(assocWordChip(gk, { isSelf: true, hideGloss: false }));
            else chipsRow.appendChild(assocWordChip(gk, {}));
          });
          const itemKids = [chipsRow];
          if (g.tip) itemKids.push(h('div', { class: 'conf-tip' }, '一句话辨析：' + g.tip));
          let exEn = g.en, exZh = g.zh;
          if (!exEn) {
            const otherW = store.byKey.get(g.others[0]) || w;
            const e0 = otherW && otherW.e && otherW.e[0];
            if (e0) { exEn = e0.en; exZh = e0.zh || ''; }
          }
          if (exEn) {
            itemKids.push(h('div', { class: 'conf-ex' }, exEn));
            if (exZh) itemKids.push(h('div', { class: 'conf-ex-zh' }, exZh));
          }
          const footRow = h('div', { class: 'flex between mt8', style: { width: '100%' } },
            h('span', { class: 'muted', style: { fontSize: '11.5px' } }, `把这 ${g.keys.length} 个易混词放进同一批练习对比记忆`),
            h('button', {
              type: 'button', class: 'btn btn-sm btn-gold', dataset: { testid: 'conf-practice-btn' },
              onClick: (e) => {
                e.stopPropagation();
                pinAndPractice(new Set(g.keys), '易混辨析：' + g.keys.join(' / '), undefined, Math.max(8, Math.min(16, g.keys.length * 4)));
              },
            }, '练这组')
          );
          itemKids.push(footRow);
          confWrap.push(h('div', { class: 'conf-item', dataset: { testid: 'conf-item' } }, itemKids));
        });
        const row = h('div', { class: 'assoc-row', dataset: { row: 'conf' } },
          h('span', { class: 'assoc-label' }, '易混'),
          h('div', { class: 'assoc-items', style: { flexDirection: 'column', alignItems: 'stretch' } }, confWrap));
        body.appendChild(row);
      }

      // 7) 场景标签（可去场景串词 / 练同场景词）
      const sceneTags = REL.scenesOf(selfKey);
      if (sceneTags.length) {
        const sNodes = sceneTags.map(s => h('button', {
          type: 'button', class: 'assoc-chip', style: { fontFamily: 'var(--font-sans)', fontSize: '12.5px' },
          dataset: { sceneId: s.id, testid: 'scene-tag-chip' },
          title: `${s.name}：${s.desc || '点我生成该场景的串词短文'}`,
          onClick: (e) => { e.stopPropagation(); openScenePassageModal({ preferredSceneId: s.id }); },
        }, `◆ ${s.name}`));
        sNodes.push(h('span', { class: 'muted', style: { fontSize: '11.5px' } }, '点标签生成同场景短文'));
        body.appendChild(assocRow('场景标签', sNodes, 'scenes'));
      }

      if (!body.children.length) {
        const emptyP = h('div', { class: 'muted', style: { fontSize: '12.5px' } }, '这个词暂未收录到词根词族离线关联，可以用「场景串词」放在语境里一起学。');
        const goSceneBtn = h('button', { type: 'button', class: 'btn btn-sm mt8', onClick: () => openScenePassageModal({ focusWord: selfKey }) }, '去场景串词');
        body.appendChild(h('div', null, emptyP, goSceneBtn));
      }
    }

    function syncToggleUI() {
      titleSpan.textContent = open ? '▼ 关联记忆' : '▶ 关联记忆';
      toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      body.style.display = open ? 'flex' : 'none';
    }

    if (open) buildBody();
    toggleBtn.addEventListener('click', () => {
      open = !open;
      if (open && !bodyBuilt) buildBody();
      syncToggleUI();
    });
    return box;
  }

  /* ------------------------- 熟词支点管理弹窗 ------------------------- */
  function openAnchorModal() {
    U.openModal({
      title: '熟词支点管理', size: 'lg', icon: 'sparkle',
      render(body, mh) {
        function draw() {
          clearEl(body);
          const anchorSet = getAnchorSet();
          const manual = state.knownAnchors.slice();
          const autoAnchors = Array.from(anchorSet).filter(k => !manual.includes(k)).sort();

          body.appendChild(h('div', { class: 'morph-line mb12' },
            `支点 = 你已经认识的熟词。当前共识别 ${anchorSet.size} 个支点（手动标记 ${manual.length} 个，练习熟练自动识别 ${autoAnchors.length} 个）。开启「关联选词」后，系统借支点词优先带出相关生词（如认识 develop 带出 development）；复习题仍独立回忆，不显示支点提示。`
          ));

          // 1) 搜索添加
          const searchInput = h('input', { type: 'text', placeholder: '搜索单词加为支点，如 develop / depend / maintain', dataset: { testid: 'anchor-search-input' } });
          const searchRes = h('div', { class: 'mt8' }, h('div', { class: 'muted', style: { fontSize: '12px' } }, '输入至少 1 个字母即可匹配词库（含派生扩展词）。'));
          function drawSearch() {
            clearEl(searchRes);
            const q = Core.normalizeKey(searchInput.value);
            if (!q) { searchRes.appendChild(h('div', { class: 'muted', style: { fontSize: '12px' } }, '输入字母匹配词库；下方也可批量粘贴词表。')); return; }
            const hits = [];
            for (const [k, w] of store.byKey) {
              if (k.includes(q)) hits.push(w);
              if (hits.length >= 80) break;
            }
            hits.sort((a, b) => {
              const ra = a.key === q ? 0 : (a.key.startsWith(q) ? 1 : 2);
              const rb = b.key === q ? 0 : (b.key.startsWith(q) ? 1 : 2);
              return ra - rb || (a.frq || 99999) - (b.frq || 99999);
            });
            hits.slice(0, 10).forEach(w => {
              const inManual = isManualAnchor(w.key);
              const addBtn = h('button', {
                type: 'button', class: 'btn btn-sm' + (inManual ? ' btn-gold' : ''), dataset: { testid: 'anchor-add-one' },
                onClick: () => { toggleManualAnchor(w.key); draw(); },
              }, inManual ? '已手动标记（点击取消）' : '加为支点');
              searchRes.appendChild(h('div', { class: 'anchor-mgr-row' },
                h('div', null,
                  h('strong', { class: 'serif', style: { fontSize: '16px', marginRight: '8px' } }, w.w),
                  h('span', { class: 'muted', style: { fontSize: '12px' } }, (w.tr || []).slice(0, 2).join('；')),
                  getAnchorSet().has(w.key) && !inManual ? h('span', { class: 'anchor-tag', style: { marginLeft: '8px' } }, '（已自动识别为支点）') : null
                ),
                addBtn
              ));
            });
            if (!hits.length) searchRes.appendChild(h('div', { class: 'muted', style: { fontSize: '12.5px' } }, '词库中没找到这个词，可直接在下方粘贴添加。'));
          }
          searchInput.addEventListener('input', drawSearch);
          body.appendChild(h('div', { class: 'sec-box mb12' },
            h('div', { class: 'sec-title' }, '1. 搜索单词标记支点'),
            searchInput, searchRes
          ));

          // 2) 批量粘贴
          const pasteTa = h('textarea', { rows: 3, placeholder: '粘贴已掌握的熟词，用空格、逗号或换行分隔，例如：\ndevelop depend possible maintain efficient', dataset: { testid: 'anchor-paste-input' } });
          body.appendChild(h('div', { class: 'sec-box mb12' },
            h('div', { class: 'sec-title' }, '2. 批量粘贴已知词'),
            pasteTa,
            h('div', { class: 'flex mt8' },
              h('button', {
                type: 'button', class: 'btn btn-sm btn-gold', dataset: { testid: 'anchor-paste-add' },
                onClick: () => {
                  const rawTokens = String(pasteTa.value || '').split(/[\s,，、;；|]+/).filter(Boolean);
                  const keys = [];
                  rawTokens.forEach(t => {
                    const k = Core.normalizeKey(t).replace(/^[^a-z]+|[^a-z'-]+$/g, '');
                    if (/^[a-z][a-z'-]{1,29}$/.test(k) && !keys.includes(k)) keys.push(k);
                  });
                  if (!keys.length) { toast('没识别到有效英文单词，请检查粘贴内容'); return; }
                  const set = new Set(state.knownAnchors);
                  keys.forEach(k => set.add(k));
                  state.knownAnchors = Array.from(set);
                  invalidateAnchorCache();
                  saveState(true);
                  toast(`已添加 ${keys.length} 个熟词支点`);
                  draw();
                },
              }, '批量添加为支点'),
              h('button', {
                type: 'button', class: 'btn btn-sm', title: '把当前收藏的词全部标为支点',
                onClick: () => {
                  const set = new Set(state.knownAnchors);
                  state.favorites.forEach(k => set.add(Core.normalizeKey(k)));
                  state.knownAnchors = Array.from(set);
                  invalidateAnchorCache(); saveState(true); draw(); toast('已把收藏词加入支点');
                },
              }, '收藏词全部加为支点')
            )
          ));

          // 3) 手动支点 chips
          const manualWrap = h('div', { class: 'flex' }, manual.length ? manual.map(k =>
            h('span', { class: 'scene-word-chip', dataset: { key: k } },
              h('span', { class: 'w-en', onClick: () => { if (store.byKey.has(k)) openWordDetail(k); } }, k),
              h('button', { type: 'button', class: 'w-del', title: '移除该手动支点', dataset: { removeAnchor: k }, onClick: () => { toggleManualAnchor(k); draw(); } }, '×')
            )
          ) : [h('span', { class: 'muted', style: { fontSize: '12.5px' } }, '还没有手动标记的支点，可在上方搜索或粘贴。')]);
          body.appendChild(h('div', { class: 'sec-box mb12' },
            h('div', { class: 'sec-title' }, `手动标记的支点（${manual.length}）`),
            h('div', { dataset: { testid: 'anchor-manual-list' } }, manualWrap)
          ));

          // 4) 自动识别的支点预览
          if (autoAnchors.length) {
            const preview = h('div', { class: 'flex' }, autoAnchors.slice(0, 60).map(k => {
              const w = store.byKey.get(k);
              return h('button', { type: 'button', class: 'assoc-chip is-anchor', title: w ? (w.tr || []).join('；') : k, onClick: () => { if (w) openWordDetail(k); } },
                h('span', { class: 'anchor-dot' }), h('span', null, k));
            }));
            if (autoAnchors.length > 60) preview.appendChild(h('span', { class: 'muted', style: { fontSize: '12px' } }, `…共 ${autoAnchors.length} 个`));
            body.appendChild(h('div', { class: 'sec-box mb12' },
              h('div', { class: 'sec-title' }, '由练习记录自动识别的熟词（只读预览）'),
              preview
            ));
          }

          body.appendChild(h('div', { class: 'flex between mt12' },
            h('span', { class: 'muted', style: { fontSize: '12px' } }, '关闭弹窗即自动保存；支点提示只在初次学习（该模式未练过）时出现。'),
            h('div', { class: 'flex' },
              h('button', {
                type: 'button', class: 'btn btn-gold', dataset: { testid: 'anchor-apply-session' },
                onClick: () => { mh.close(); goRoute('practice'); startSession(); },
              }, '按支点换一组练习'),
              h('button', { type: 'button', class: 'btn', onClick: () => mh.close() }, '完成')
            )
          ));
        }
        draw();
      },
    });
  }

  /* ------------------------- 场景串词弹窗 ------------------------- */
  function escapeReg(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function buildFormsRegex(forms, onlyKeys) {
    const formList = [];
    Object.keys(forms || {}).forEach(k => {
      if (Array.isArray(onlyKeys) && !onlyKeys.includes(k)) return;
      (forms[k] || [k]).forEach(f => { if (f && !formList.includes(f)) formList.push(f); });
    });
    formList.sort((a, b) => b.length - a.length);
    if (!formList.length) return null;
    return { reSrc: '\\b(?:' + formList.map(escapeReg).join('|') + ')\\b', map: forms };
  }

  function findBaseKeyForForm(forms, form) {
    const low = String(form || '').toLowerCase();
    for (const k of Object.keys(forms || {})) {
      if (forms[k].some(f => String(f).toLowerCase() === low)) return k;
    }
    return low;
  }

  function highlightPassageEn(en, forms, onlyKeys) {
    const info = buildFormsRegex(forms, onlyKeys);
    if (!info) return [document.createTextNode(en)];
    const re = new RegExp(info.reSrc, 'gi');
    const out = [];
    let last = 0, m;
    while ((m = re.exec(en)) !== null) {
      if (m.index > last) out.push(document.createTextNode(en.slice(last, m.index)));
      const matched = m[0];
      const baseK = findBaseKeyForForm(info.map, matched);
      out.push(h('mark', {
        class: 'hl-word', dataset: { word: baseK }, title: `目标词：${baseK}（点击查看详情）`,
        style: { cursor: 'pointer' },
        onClick: () => { if (store.byKey.has(baseK)) openWordDetail(baseK); },
      }, matched));
      last = m.index + matched.length;
    }
    if (last < en.length) out.push(document.createTextNode(en.slice(last)));
    return out;
  }

  function openScenePassageModal(opts) {
    opts = opts || {};
    let preferredSceneId = opts.preferredSceneId || 'auto';
    if (preferredSceneId && preferredSceneId !== 'auto' && !REL.sceneById(preferredSceneId)) preferredSceneId = 'auto';
    let targetCount = Core.clamp(opts.targetCount || 6, 5, 8);
    let seed = opts.seed || (Math.floor(Math.random() * 800000) + 1000);
    let lastTplKey = '';
    let offlinePassage = null;
    let passage = null;
    let aiMode = false;
    let showZh = true;
    let slowMode = false;
    let showReciteHints = true;
    let activeTab = 'read';
    let playTimers = [];
    let playToken = 0;
    let stopPlayback = function () {};

    U.openModal({
      title: '场景串词', size: 'lg', icon: 'sparkle',
      onClose() { stopPlayback(); },
      render(body, mh) {
        const aiStatusEl = h('div', { class: 'mb8' });
        const wordsBarEl = h('div');
        const metaEl = h('div');
        const tabBarEl = h('div', { class: 'scene-tabs' });
        const tabBodyEl = h('div');

        stopPlayback = function () {
          playToken++;
          playTimers.forEach(t => clearTimeout(t));
          playTimers = [];
          AudioEngine.stop();
          tabBodyEl.querySelectorAll('.scene-sent.is-reading').forEach(n => n.classList.remove('is-reading'));
        };

        function playSentenceQueue(sentences, highlightSel) {
          stopPlayback();
          if (!sentences || !sentences.length) return;
          const myToken = playToken;
          let idx = 0;
          const step = () => {
            if (myToken !== playToken) return;
            if (idx >= sentences.length) {
              AudioEngine.stop();
              tabBodyEl.querySelectorAll('.scene-sent.is-reading').forEach(n => n.classList.remove('is-reading'));
              return;
            }
            const cur = idx;
            tabBodyEl.querySelectorAll('.scene-sent.is-reading').forEach(n => n.classList.remove('is-reading'));
            const node = tabBodyEl.querySelector(`${highlightSel}[data-sent-idx="${cur}"]`);
            if (node) node.classList.add('is-reading');
            const s = sentences[cur];
            AudioEngine.speak(s.en, speakOpts({ slow: slowMode }));
            const words = s.en.split(/\s+/).length;
            const dur = Math.max(2200, words * (slowMode ? 660 : 500) + 1100);
            idx++;
            playTimers.push(setTimeout(step, dur));
          };
          step();
        }

        function currentFullEn() {
          return passage.sentences.map(s => s.en).join(' ');
        }

        function regenerate(bumpSeed) {
          stopPlayback();
          if (bumpSeed) seed = (seed + 37) % 999983;
          offlinePassage = Core.planScenePassage({
            rel: REL,
            poolWords: computePracticePool(),
            progress: state.progress,
            knownAnchors: state.knownAnchors,
            preferredSceneId,
            targetCount,
            seed,
            avoidTemplateKey: lastTplKey,
          });
          lastTplKey = offlinePassage.sceneId + ':' + offlinePassage.templateIndex;
          passage = offlinePassage;
          aiMode = false;
          clearEl(aiStatusEl);
          drawContent();
        }

        function buildFromAISentences(base, examples) {
          const valid = (examples || []).filter(e => e && e.en && String(e.en).trim().length > 3);
          if (valid.length < 3) return null;
          const sentences = valid.map(e => ({ en: String(e.en).trim(), zh: String(e.zh || '').trim() }));
          const sentWords = sentences.map(s => {
            const low = s.en.toLowerCase();
            return (base.words || []).filter(w => (base.forms[w] || [w]).some(f => new RegExp('\\b' + escapeReg(String(f).toLowerCase()) + '\\b').test(low)));
          });
          const np = Object.assign({}, base, {
            sentences,
            sentWords,
            fullEn: sentences.map(s => s.en).join(' '),
            fullZh: sentences.map(s => s.zh).join(' '),
          });
          return np;
        }

        function runAIRewrite() {
          stopPlayback();
          if (!AIClient.runtimeKey) {
            clearEl(aiStatusEl);
            aiStatusEl.appendChild(h('div', { class: 'morph-line', style: { borderLeftColor: 'var(--crystal)' }, dataset: { testid: 'scene-ai-nokey' } },
              h('span', null, '未配置 AI API Key：上方离线短文照常可用（离线生成无需 Key）。配置 Key 后可让 AI 用「生成例句」通道把这篇小短文润色得更自然连贯。'),
              h('div', { class: 'mt8' },
                h('button', { type: 'button', class: 'btn btn-sm btn-gold', onClick: () => openSettings('ai') }, '去设置 API Key')
              )
            ));
            toast('未配置 API Key，已保留离线生成的场景短文');
            return;
          }
          U.runAIInto(aiStatusEl, { settings: state.settings }, 'example', () => ({
            sceneWords: passage.words.slice(),
            sceneName: passage.sceneName,
            levelLabel: state.settings.levelLabel,
            count: Math.max(5, Math.min(8, passage.sentences.length)),
          }), (c, data) => {
            const np = buildFromAISentences(offlinePassage || passage, data && data.examples);
            if (!np) {
              aiStatusEl.appendChild(h('div', { class: 'morph-line mb8' }, 'AI 返回的句子数量不足，已保留原短文，可点「AI 润色成短文」重试。'));
              return;
            }
            passage = np;
            aiMode = true;
            clearEl(aiStatusEl);
            aiStatusEl.appendChild(h('div', { class: 'flex between mb8' },
              h('span', { class: 'anchor-tag' }, '✓ AI 已复用「生成例句」通道把本组目标词写成连贯短文'),
              h('button', { type: 'button', class: 'btn btn-sm', dataset: { testid: 'scene-restore-offline' }, onClick: () => { passage = offlinePassage; aiMode = false; clearEl(aiStatusEl); drawContent(); } }, '恢复离线模板版')
            ));
            drawContent();
          });
        }

        function removeTargetWord(wKey) {
          if (!passage || passage.words.length <= 3) { toast('至少保留 3 个目标词；点「换一组」可重新配满'); return; }
          stopPlayback();
          const scene = REL.sceneById(passage.sceneId) || REL.scenes[0];
          const tpl = scene.templates[passage.templateIndex] || scene.templates[0];
          const nSlots = tpl.roles.length;
          const info = passage.wordsInfo || [];
          const oldSlotWords = passage.words.slice(0, Math.min(nSlots, passage.words.length)).filter(k => k !== wKey);
          const extras = info.slice(nSlots).filter(x => x.key !== wKey);
          offlinePassage = Core.renderLocalScenePassage(scene, passage.templateIndex, oldSlotWords, REL, extras);
          passage = offlinePassage;
          aiMode = false;
          clearEl(aiStatusEl);
          drawContent();
          toast(`已移除「${wKey}」，点「换一组」可重新配满 ${targetCount} 个目标词`);
        }

        function practiceBatchWords() {
          stopPlayback();
          const keys = new Set(passage.words);
          const goalN = Math.min(24, Math.max(8, passage.words.length * 2));
          pinAndPractice(keys, '场景串词·独立练（' + passage.sceneName + '）', undefined, goalN);
        }

        function practiceSceneWords() {
          stopPlayback();
          const scene = REL.sceneById(passage.sceneId);
          if (!scene) return;
          const idx = REL.scenes.indexOf(scene);
          const keys = [];
          store.all.forEach(w => {
            const so = REL.raw.sceneOf && REL.raw.sceneOf[w.key];
            if (so && so.includes(idx) && !getAnchorSet().has(w.key)) keys.push({ k: w.key, frq: w.frq || 99999 });
          });
          keys.sort((a, b) => a.frq - b.frq);
          const pick = keys.slice(0, 20).map(x => x.k);
          if (pick.length < 5) {
            scene.pool.slice(0, 20).forEach(k => { if (!pick.includes(k) && store.byKey.has(k)) pick.push(k); });
          }
          pinAndPractice(new Set(pick), '同场景生词：' + scene.name, undefined, Math.min(30, Math.max(10, pick.length * 2)));
        }

        function drawTop() {
          clearEl(tabBarEl);
          [['read', '朗读短文'], ['listen', '听音填词'], ['recite', '中译英复述']].forEach(([key, label]) => {
            tabBarEl.appendChild(h('button', {
              type: 'button', class: 'btn btn-sm' + (activeTab === key ? ' btn-gold' : ''),
              dataset: { testid: 'scene-tab-' + key },
              onClick: () => { if (activeTab !== key) { stopPlayback(); activeTab = key; drawContent(); } },
            }, label));
          });
        }

        function drawMeta() {
          clearEl(wordsBarEl);
          clearEl(metaEl);
          const anchorSet = getAnchorSet();
          const zhByKey = {};
          (passage.wordsInfo || []).forEach(x => { zhByKey[x.key] = x.zh; });

          const chipNodes = passage.words.map(k => {
            const kw = store.byKey.get(k);
            const gloss = zhByKey[k] || (kw ? shortTrText(kw, 7) : '');
            const isAnc = anchorSet.has(k);
            const chip = h('span', { class: 'scene-word-chip' + (isAnc ? ' is-anchor' : ''), dataset: { wordKey: k, testid: 'scene-word-chip' } },
              isAnc ? h('span', { class: 'anchor-dot', title: '熟词支点' }) : null,
              h('span', { class: 'w-en', title: '点击查看词条详情', onClick: () => { if (kw) openWordDetail(k); } }, k),
              h('span', { class: 'w-zh' }, gloss),
              h('button', { type: 'button', class: 'w-del', title: '从本组短文中移除', dataset: { removeWord: k }, onClick: (e) => { e.stopPropagation(); removeTargetWord(k); } }, '×')
            );
            return chip;
          });
          wordsBarEl.appendChild(h('div', { class: 'scene-words', dataset: { testid: 'scene-words' } },
            h('span', { class: 'dim', style: { fontSize: '12.5px', marginRight: '4px' } }, `本组目标词（${passage.words.length}）`), chipNodes
          ));

          const fullText = passage.sentences.map(s => s.en.toLowerCase()).join(' ');
          const missing = passage.words.filter(w => {
            const forms = passage.forms[w] || [w];
            return !forms.some(f => new RegExp('\\b' + escapeReg(String(f).toLowerCase()) + '\\b').test(fullText));
          });
          const metaLeft = h('div', null,
            h('strong', { style: { color: 'var(--gold)' } }, passage.sceneName),
            passage.sceneDesc ? h('span', { class: 'muted', style: { marginLeft: '8px' } }, passage.sceneDesc) : null,
            h('span', { class: 'tag-pill', style: { marginLeft: '10px', fontSize: '11px' } }, aiMode ? 'AI 润色版' : '离线模板即时生成')
          );
          if (missing.length) {
            metaLeft.appendChild(h('div', { style: { color: 'var(--warn)', fontSize: '11.5px' } }, `当前文本未出现的词：${missing.join(', ')}（可恢复离线版或带去练习）`));
          }
          const metaRight = h('div', { class: 'flex' },
            h('button', { type: 'button', class: 'btn btn-sm', dataset: { testid: 'scene-zh-toggle' }, onClick: () => { showZh = !showZh; drawContent(); } }, showZh ? '隐藏中文翻译' : '显示中文翻译')
          );
          metaEl.appendChild(h('div', { class: 'scene-meta' }, metaLeft, metaRight));
        }

        function renderReadTab() {
          const wrap = h('div');
          wrap.appendChild(h('div', { class: 'flex mb8' },
            h('button', { type: 'button', class: 'btn btn-sm btn-gold', dataset: { testid: 'scene-play-all' }, onClick: () => playSentenceQueue(passage.sentences, '.scene-sent') }, '▶ 整段朗读'),
            h('button', { type: 'button', class: 'btn btn-sm', dataset: { testid: 'scene-stop' }, onClick: stopPlayback }, '⏹ 停止'),
            h('label', { class: 'checkbox-row', style: { marginLeft: '8px', fontSize: '12.5px' } },
              h('input', { type: 'checkbox', checked: slowMode, dataset: { testid: 'scene-slow-toggle' }, onChange: (e) => { slowMode = e.target.checked; } }),
              '慢速朗读'
            ),
            h('span', { class: 'muted', style: { fontSize: '12px' } }, '点击每句右侧小喇叭可单句朗读；点高亮目标词可看详情')
          ));

          const pBox = h('div', { class: 'scene-passage', dataset: { testid: 'scene-passage' } });
          passage.sentences.forEach((s, i) => {
            const spk = h('button', {
              type: 'button', class: 'icon-btn sm', title: '朗读本句', 'aria-label': '朗读本句', dataset: { testid: 'scene-sent-speak' },
              onClick: (e) => { stopPlayback(); AudioEngine.speak(s.en, speakOpts({ slow: slowMode, btn: e.currentTarget })); },
            }, icon('speaker'));
            const enLine = h('div', { class: 'scene-sent-en' },
              h('span', { class: 'serif muted', style: { fontSize: '14px', width: '20px', flexShrink: 0, paddingTop: '2px' } }, String(i + 1)),
              h('span', { class: 'sent-txt' }, highlightPassageEn(s.en, passage.forms, passage.sentWords ? passage.sentWords[i] : undefined)),
              spk
            );
            const rowKids = [enLine];
            if (showZh && s.zh) rowKids.push(h('div', { class: 'scene-sent-zh' }, s.zh));
            pBox.appendChild(h('div', { class: 'scene-sent', dataset: { sentIdx: String(i), testid: 'scene-sent' } }, rowKids));
          });
          wrap.appendChild(pBox);
          return wrap;
        }

        function renderListenTab() {
          const wrap = h('div');
          const scoreLine = h('div', { class: 'comp-suggest mb8', dataset: { testid: 'scene-listen-score' } }, '提示：先点「播放本句 / 整段」听发音，填入句中挖空的目标词（支持词形变化后的形式），再点核对。');
          const pBox = h('div', { class: 'scene-passage', dataset: { testid: 'scene-listen-passage' } });
          const blankInputs = [];

          passage.sentences.forEach((s, i) => {
            const sentOnlyKeys = passage.sentWords ? passage.sentWords[i] : undefined;
            const info = buildFormsRegex(passage.forms, sentOnlyKeys);
            const spanKids = [];
            if (info) {
              const re = new RegExp(info.reSrc, 'gi');
              let last = 0, m;
              while ((m = re.exec(s.en)) !== null) {
                if (m.index > last) spanKids.push(document.createTextNode(s.en.slice(last, m.index)));
                const form = m[0];
                const key = findBaseKeyForForm(passage.forms, form);
                const inp = h('input', {
                  type: 'text', class: 'scene-blank', autocomplete: 'off', spellcheck: 'false',
                  placeholder: form.length + '字母',
                  dataset: { ans: form.toLowerCase(), key, testid: 'scene-blank-input' },
                  'aria-label': `第${i + 1}句填空（${form.length}个字母）`,
                });
                inp.addEventListener('keydown', (ev) => {
                  if (ev.key === 'Enter') { ev.preventDefault(); checkBlanks(); }
                });
                blankInputs.push(inp);
                spanKids.push(inp);
                last = m.index + form.length;
              }
              if (last < s.en.length) spanKids.push(document.createTextNode(s.en.slice(last)));
            } else {
              spanKids.push(document.createTextNode(s.en));
            }
            const spk = h('button', {
              type: 'button', class: 'btn btn-sm', style: { flexShrink: 0, fontSize: '12px' },
              onClick: (e) => { stopPlayback(); AudioEngine.speak(s.en, speakOpts({ slow: slowMode })); },
            }, '播放本句');
            const rowKids = [h('div', { class: 'scene-sent-en' }, spk, h('span', { class: 'sent-txt' }, spanKids))];
            if (showZh && s.zh) rowKids.push(h('div', { class: 'scene-sent-zh', style: { marginLeft: '6px' } }, s.zh));
            pBox.appendChild(h('div', { class: 'scene-sent', dataset: { sentIdx: String(i), testid: 'scene-listen-sent' } }, rowKids));
          });

          function clearBlankFeedback() {
            blankInputs.forEach(inp => {
              inp.classList.remove('ok-blank', 'bad-blank');
              inp.disabled = false;
              const prev = inp.nextSibling;
              if (prev && prev.nodeType === 1 && prev.classList.contains('blank-fb')) prev.remove();
            });
          }

          function checkBlanks() {
            let okCount = 0;
            blankInputs.forEach(inp => {
              const ans = inp.dataset.ans || '';
              const r = Core.gradeSpelling(inp.value, ans, [ans]);
              inp.classList.remove('ok-blank', 'bad-blank');
              inp.classList.add(r.ok ? 'ok-blank' : 'bad-blank');
              const prev = inp.nextSibling;
              if (prev && prev.nodeType === 1 && prev.classList.contains('blank-fb')) prev.remove();
              if (r.ok) okCount++;
              else inp.insertAdjacentElement('afterend', h('span', { class: 'blank-fb' }, `（${ans}）`));
            });
            scoreLine.textContent = `核对结果：答对 ${okCount} / ${blankInputs.length} 处（绿色正确，红色需修正，括号内为正确拼写；改完可再次核对）`;
          }

          wrap.appendChild(h('div', { class: 'flex mb8' },
            h('button', { type: 'button', class: 'btn btn-sm', dataset: { testid: 'scene-listen-play' }, onClick: () => playSentenceQueue(passage.sentences, '.scene-sent') }, '▶ 播放整段'),
            h('button', { type: 'button', class: 'btn btn-sm', onClick: stopPlayback }, '停止'),
            h('button', { type: 'button', class: 'btn btn-sm btn-gold', dataset: { testid: 'scene-listen-check' }, onClick: checkBlanks }, '核对'),
            h('button', {
              type: 'button', class: 'btn btn-sm', onClick: () => {
                blankInputs.forEach(inp => { inp.value = ''; });
                clearBlankFeedback();
                scoreLine.textContent = '已清空答案，可重新听音填写。';
              },
            }, '清空重做')
          ));
          wrap.appendChild(scoreLine);
          wrap.appendChild(pBox);
          return wrap;
        }

        function renderReciteTab() {
          const wrap = h('div');
          const hintBar = h('div', { class: 'flex between mb8' },
            h('span', { class: 'muted', style: { fontSize: '12.5px' } }, '深度掌握训练：看着中文意思，把短文用英文复述出来（主动提取比重复朗读记得更牢）。'),
            h('label', { class: 'checkbox-row', style: { fontSize: '12.5px' } },
              h('input', { type: 'checkbox', checked: showReciteHints, dataset: { testid: 'scene-recite-hint-toggle' }, onChange: (e) => { showReciteHints = e.target.checked; drawContent(); } }),
              '给目标词英文提示'
            )
          );
          const zhBox = h('div', { class: 'scene-passage mb12', dataset: { testid: 'scene-recite-zh' } });
          passage.sentences.forEach((s, sIdx) => {
            const rowKids = [h('div', { style: { fontSize: '14.5px', lineHeight: '1.65', color: 'var(--text)' } }, s.zh || s.en)];
            if (showReciteHints) {
              const hints = [];
              const seenK = new Set();
              const formInfo = buildFormsRegex(passage.forms, passage.sentWords ? passage.sentWords[sIdx] : undefined);
              if (formInfo) {
                const re = new RegExp(formInfo.reSrc, 'gi');
                let m;
                while ((m = re.exec(s.en)) !== null) {
                  const bk = findBaseKeyForForm(passage.forms, m[0]);
                  if (!seenK.has(bk)) { seenK.add(bk); hints.push(bk); }
                }
              }
              if (hints.length) rowKids.push(h('div', { class: 'mt8' }, hints.map(k => h('button', {
                type: 'button', class: 'tag-pill', style: { cursor: 'pointer', fontSize: '12px' }, title: '点击听该词发音',
                onClick: () => AudioEngine.speak(k, speakOpts()),
              }, k))));
            }
            zhBox.appendChild(h('div', { class: 'scene-sent' }, rowKids));
          });
          wrap.appendChild(hintBar);
          wrap.appendChild(zhBox);

          const ta = h('textarea', { rows: 7, placeholder: '在此输入你复述出的英文（可分句写，对照时系统会自动忽略大小写与标点差异）…', dataset: { testid: 'scene-recite-input' } });
          wrap.appendChild(ta);
          wrap.appendChild(h('div', { class: 'flex mt8' },
            h('button', { type: 'button', class: 'btn btn-sm btn-gold', dataset: { testid: 'scene-recite-grade' }, onClick: doReciteGrade }, '对照原文并评分')
          ));

          const resultBox = h('div', { class: 'mt12', dataset: { testid: 'scene-recite-result' } });
          wrap.appendChild(resultBox);

          function applySelfRating(rating) {
            const now = Date.now();
            const tk = todayKey();
            if (!state.daily[tk]) state.daily[tk] = { newKeys: [], reviews: 0, ratings: { 1: 0, 2: 0, 3: 0 } };
            const day = state.daily[tk];
            day.ratings = day.ratings || { 1: 0, 2: 0, 3: 0 };
            const targetKeys = passage.words.slice();
            targetKeys.forEach(k => {
              const wasBrandNew = totalWordReviews(k) === 0;
              if (!state.progress[k]) state.progress[k] = { skills: {} };
              const sk = state.progress[k].skills;
              const oldSt = sk.produce || Core.initialSkillState(now);
              sk.produce = Core.applyRating(oldSt, rating, now, { requestRetention: state.settings.requestRetention, enableFuzz: true });
              state.progress[k].lastTouched = now;
              if (wasBrandNew && !day.newKeys.includes(k)) day.newKeys.push(k);
              day.reviews = (day.reviews || 0) + 1;
              day.ratings[rating] = (day.ratings[rating] || 0) + 1;
              state.recentReviews.push({ key: k, mode: 'produce', rating, at: now });
            });
            if (state.recentReviews.length > 500) state.recentReviews = state.recentReviews.slice(-500);
            const cutoff = Date.now() - 90 * 86400000;
            for (const k of Object.keys(state.daily)) {
              const t = Date.parse(k + 'T00:00:00');
              if (!isNaN(t) && t < cutoff) delete state.daily[k];
            }
            invalidateAnchorCache();
            saveState(true, { immediateMirror: true });
            if (P._refreshBar) P._refreshBar();
            clearEl(resultBox);
            resultBox.appendChild(h('div', { class: 'sec-box', dataset: { testid: 'scene-recite-saved' } },
              h('div', { class: 'comp-check-title' }, `已按「${rating === 3 ? '认识 (3)' : rating === 2 ? '模糊 (2)' : '不认识 (1)'}」记入本批 ${targetKeys.length} 个词的「主动产出（造句）」能力排程 ✓`),
              h('div', { class: 'muted mt8', style: { fontSize: '12.5px' } }, '复习题在练习页独立出现，不带支点提示，检验你是否真正脱离语境记住。')
            ));
            toast('自评已记入 FSRS 复习排程');
          }

          function doReciteGrade() {
            const text = ta.value.trim();
            if (!text) { toast('请先写下你的英文复述，或尝试写出其中几句'); ta.focus(); return; }
            const targetEn = currentFullEn();
            const r = Core.gradeSentenceDictation(text, targetEn);
            const cls = r.suggestedRating === 3 ? 'ok' : (r.suggestedRating === 2 ? 'mid' : 'bad');
            const spans = [];
            r.ops.forEach(op => {
              if (op.type === 'same') spans.push(h('span', { class: 'sd-same' }, op.b + ' '));
              else if (op.type === 'sub') { spans.push(h('span', { class: 'sd-sub' }, op.a)); spans.push(h('span', { class: 'sd-sub-b' }, op.b + ' ')); }
              else if (op.type === 'del') spans.push(h('span', { class: 'sd-del' }, op.b));
              else if (op.type === 'ins') spans.push(h('span', { class: 'sd-ins' }, op.a));
            });
            const rateRow = h('div', { class: 'flex mt12' },
              h('button', { type: 'button', class: 'btn' + (r.suggestedRating === 1 ? ' btn-gold' : ''), dataset: { testid: 'scene-self-1' }, onClick: () => applySelfRating(1) }, '不认识 (1)'),
              h('button', { type: 'button', class: 'btn' + (r.suggestedRating === 2 ? ' btn-gold' : ''), dataset: { testid: 'scene-self-2' }, onClick: () => applySelfRating(2) }, '模糊 (2)'),
              h('button', { type: 'button', class: 'btn' + (r.suggestedRating === 3 ? ' btn-gold' : ''), dataset: { testid: 'scene-self-3' }, onClick: () => applySelfRating(3) }, '认识 (3)')
            );
            clearEl(resultBox);
            resultBox.appendChild(h('div', { class: 'comp-check ' + cls, style: { display: 'block' } },
              h('div', { class: 'comp-check-title' }, `复述相似度 ${Math.round(r.similarity * 100)}% · 建议评级：${r.suggestedRating === 3 ? '认识 (3)' : r.suggestedRating === 2 ? '模糊 (2)' : '不认识 (1)'}`),
              h('div', { class: 'sent-diff mt8' }, spans),
              h('div', { class: 'muted mt8', style: { fontSize: '11.5px' } }, '意思正确即可，不必逐词一致；请诚实按表达流畅度自评，评级将记入「主动产出」能力。'),
              h('div', { class: 'sec-box mt12' },
                h('div', { class: 'sec-title' }, '原文对照（含中文）'),
                passage.sentences.map((s, idx) => h('div', { class: 'ex-row' },
                  h('div', { class: 'ex-en', style: { fontSize: '17px' } }, highlightPassageEn(s.en, passage.forms, passage.sentWords ? passage.sentWords[idx] : undefined)),
                  h('div', { class: 'ex-zh' }, s.zh)
                ))
              ),
              rateRow
            ));
          }
          return wrap;
        }

        function drawContent() {
          drawTop();
          drawMeta();
          clearEl(tabBodyEl);
          if (activeTab === 'read') tabBodyEl.appendChild(renderReadTab());
          else if (activeTab === 'listen') tabBodyEl.appendChild(renderListenTab());
          else tabBodyEl.appendChild(renderReciteTab());
        }

        // 顶部控制栏（初始只渲染一次，换场景/换组时同步 select 值）
        const sceneSel = h('select', { dataset: { testid: 'scene-select' }, style: { maxWidth: '210px' } });
        sceneSel.appendChild(h('option', { value: 'auto', selected: preferredSceneId === 'auto' }, '自动匹配当前待学词'));
        REL.scenes.forEach(s => sceneSel.appendChild(h('option', { value: s.id, selected: preferredSceneId === s.id }, s.name)));
        sceneSel.addEventListener('change', () => { preferredSceneId = sceneSel.value; regenerate(false); });

        const countSel = h('select', { dataset: { testid: 'scene-count-select' } });
        [5, 6, 7, 8].forEach(n => countSel.appendChild(h('option', { value: String(n), selected: targetCount === n }, `${n} 个词`)));
        countSel.addEventListener('change', () => { targetCount = Number(countSel.value) || 6; regenerate(true); });

        const toolbar = h('div', { class: 'scene-toolbar' },
          h('span', { class: 'dim', style: { fontSize: '12.5px' } }, '场景'),
          sceneSel,
          countSel,
          h('button', { type: 'button', class: 'btn btn-sm', dataset: { testid: 'scene-regen-btn' }, title: '换一批词和句式重新生成', onClick: () => regenerate(true) }, '换一组'),
          h('button', { type: 'button', class: 'btn btn-sm', dataset: { testid: 'scene-ai-btn' }, title: '仅复用「生成例句」AI 通道重写为更自然的连贯短文', onClick: runAIRewrite }, icon('sparkle'), 'AI 润色成短文'),
          h('span', { class: 'grow' }),
          h('button', { type: 'button', class: 'btn btn-sm', dataset: { testid: 'scene-pool-practice-btn' }, title: '挑该场景下的生词去练习页', onClick: practiceSceneWords }, '练同场景词'),
          h('button', { type: 'button', class: 'btn btn-sm btn-gold', dataset: { testid: 'scene-practice-btn' }, title: '把这批目标词打乱顺序、不带支点提示独立练', onClick: practiceBatchWords }, '把这批词带去独立练')
        );

        body.appendChild(toolbar);
        body.appendChild(aiStatusEl);
        body.appendChild(wordsBarEl);
        body.appendChild(metaEl);
        body.appendChild(tabBarEl);
        body.appendChild(tabBodyEl);
        body.appendChild(h('div', { class: 'flex between mt12', style: { borderTop: '1px solid var(--line-soft)', paddingTop: '10px' } },
          h('span', { class: 'muted', style: { fontSize: '11.5px' } }, '带这批词去练习页后会自动打乱并隐藏所有支点提示，检验独立回忆。'),
          h('button', { type: 'button', class: 'btn btn-sm btn-gold', onClick: practiceBatchWords }, '把这批词带去独立练 →')
        ));

        // 立即离线生成，打开即有内容
        regenerate(false);
      },
    });
  }

  /* ============================ Word Detail Modal ============================ */
  function openWordDetail(key, onExternalChange) {
    const k = Core.normalizeKey(key);
    let discOpen = false;
    U.openModal({
      title: '词条详情', size: 'lg', icon: 'sparkle',
      render(body, mh) {
        function rerender() {
          const scroll = body.parentElement ? body.scrollTop : 0;
          clearEl(body);
          const w = store.byKey.get(k);
          if (!w) { mh.close(); return; }
          mh.setTitle('词条详情');
          mh.refreshTitleExtra(buildStarTitleBtn(w.key, rerender));

          // 顶部：单词、发音、标签
          const fav = isFav(w.key);
          body.appendChild(h('div', { class: 'detail-hero' },
            h('div', null,
              h('div', { class: 'detail-word' }, w.w),
              h('div', { class: 'phonetic-line', style: { justifyContent: 'flex-start', marginTop: '4px', fontSize: '17px' } },
                h('button', { class: 'phonetic-link', onClick: () => AudioEngine.speak(w.w, speakOpts({ accent: 'uk' })) }, `英 / ${w.uk || w.ph || '—'} / 🔊`),
                h('button', { class: 'phonetic-link', onClick: () => AudioEngine.speak(w.w, speakOpts({ accent: 'us' })) }, `美 / ${w.us || w.ph || '—'} / 🔊`),
                h('button', { class: 'btn btn-sm', onClick: (e) => AudioEngine.speak(w.w, speakOpts({ slow: true, btn: e.currentTarget })) }, icon('slow'), '慢速')
              )
            ),
            h('div', { class: 'flex' },
              h('button', {
                class: 'btn ' + (fav ? 'btn-gold' : ''), onClick: () => { toggleFav(w.key); rerender(); if (onExternalChange) onExternalChange(); },
              }, fav ? '★ 已收藏' : '☆ 收藏单词'),
              h('button', {
                class: 'btn ' + (isManualAnchor(w.key) ? 'btn-gold' : ''),
                dataset: { testid: 'detail-anchor-btn' },
                title: '熟词支点：已认识的词可作为支点带出相关生词',
                onClick: () => {
                  const added = toggleManualAnchor(w.key);
                  rerender(); if (onExternalChange) onExternalChange();
                  toast(added ? `已把「${w.w}」标为熟词支点` : `已取消「${w.w}」的手动支点标记`);
                },
              }, isManualAnchor(w.key) ? '✓ 已标支点' : (getAnchorSet().has(w.key) ? '支点（已掌握）' : '标为熟词支点'))
            )
          ));

          // 考试标签 + 自定义标签编辑
          const tagWrap = h('div', { class: 'tag-pills mb16' });
          w.tags.forEach(t => tagWrap.appendChild(h('span', { class: 'tag-pill', style: { color: 'var(--crystal)' } }, TAG_LABELS[t] || t)));
          (w.customTags || []).forEach(t => tagWrap.appendChild(h('span', { class: 'tag-pill' },
            t,
            h('button', { title: '移除此自定义标签', onClick: () => {
              const ov = ensureOverride(w.key);
              if (!Array.isArray(ov.removedCustomTags)) ov.removedCustomTags = [];
              if (!ov.removedCustomTags.includes(t)) ov.removedCustomTags.push(t);
              if (Array.isArray(ov.customTags)) ov.customTags = ov.customTags.filter(x => x !== t);
              if (state.customWords[w.key] && Array.isArray(state.customWords[w.key].customTags)) {
                state.customWords[w.key].customTags = state.customWords[w.key].customTags.filter(x => x !== t);
              }
              saveState(); rebuildStore(); rerender(); if (onExternalChange) onExternalChange();
            } }, '×')
          )));
          const tagInput = h('input', { type: 'text', placeholder: '加自定义标签', style: { width: '130px', padding: '3px 8px', fontSize: '12px' } });
          tagInput.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              const val = tagInput.value.trim();
              if (!val) return;
              const cur = (w.customTags || []).slice();
              if (!cur.includes(val)) cur.push(val);
              const ov = ensureOverride(w.key);
              ov.customTags = cur;
              if (Array.isArray(ov.removedCustomTags)) ov.removedCustomTags = ov.removedCustomTags.filter(x => x !== val);
              saveState(); rebuildStore(); rerender();
            }
          });
          tagWrap.appendChild(h('span', { class: 'flex', style: { gap: '4px', flexWrap: 'nowrap' } }, tagInput,
            h('button', { class: 'btn btn-sm', onClick: () => { tagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); } }, '添加')));
          body.appendChild(tagWrap);

          // 自定义词表归属
          const listWrap = h('div', { class: 'flex mb16', style: { fontSize: '12.5px', color: 'var(--text-dim)' } }, h('span', { class: 'muted' }, '所属自定义词表：'));
          if (!state.customLists.length) listWrap.appendChild(h('span', { class: 'muted' }, '（暂无，可在词库页「管理词表」中新建）'));
          state.customLists.forEach(l => {
            const inList = l.words.map(Core.normalizeKey).includes(w.key);
            listWrap.appendChild(h('button', {
              class: 'list-pill' + (inList ? ' active' : ''),
              onClick: () => {
                if (inList) removeWordsFromList(l.id, [w.key]);
                else addWordsToList(l.id, [w.key]);
                rerender(); if (onExternalChange) onExternalChange();
              },
            }, (inList ? '✓ ' : '+ ') + l.name));
          });
          listWrap.appendChild(h('button', { class: 'btn-link', onClick: () => openManageListsModal(rerender) }, '新建/管理词表'));
          body.appendChild(listWrap);

          // 能力独立记录表（设计的 5 项核心能力 + 例句听写综合项）
          const wp = state.progress[w.key] || { skills: {} };
          const abRows = MODES.map(m => {
            const st = wp.skills && wp.skills[m.key];
            const stat = Core.abilityStatus(st);
            const stb = st && st.card ? Number(st.card.stability || 0) : 0;
            return h('tr', null,
              h('td', null, h('strong', { style: { fontWeight: 500 } }, m.skillLabel), m.key === 'sentListen' ? h('span', { class: 'muted', style: { fontSize: '11.5px' } }, '（综合）') : null),
              h('td', null, h('span', { class: 'status-cell' }, h('span', { class: 'dot dot-' + stat.color }), stat.label)),
              h('td', null, h('span', { class: 'mini-bar' }, h('span', { style: { width: (st ? st.mastery : 0) + '%' } })), h('span', { class: 'serif' }, (st ? st.mastery : 0) + '%')),
              h('td', { class: 'dim serif' }, stb > 0 ? fmtIntervalDays(stb) : '—'),
              h('td', { class: 'dim', style: { fontSize: '12.5px' } }, formatDue(st)),
              h('td', null, h('button', {
                class: 'btn btn-sm', title: `只针对「${w.w}」的「${m.label}」进行专项训练`,
                onClick: () => {
                  // 围绕该词的近义词与该项能力的薄弱词组成小批同能力题，避免同一道题机械连刷
                  const related = [];
                  const addRel = (k) => { k = Core.normalizeKey(k); if (k !== w.key && store.byKey.has(k) && !related.includes(k) && related.length < 7) related.push(k); };
                  (w.syn || []).forEach(addRel);
                  const rankedWeak = store.all
                    .filter(x => x.key !== w.key)
                    .map(x => ({ key: x.key, m: (state.progress[x.key] && state.progress[x.key].skills && state.progress[x.key].skills[m.key] && state.progress[x.key].skills[m.key].mastery) || 0 }))
                    .sort((a, b) => a.m - b.m);
                  rankedWeak.forEach(x => addRel(x.key));
                  const keys = [w.key, ...related];
                  P.pinnedKeys = new Set(keys);
                  P.pinnedLabel = `「${w.w}」· ${m.label}专练`;
                  P.selectedModes = [m.key];
                  const savedGoal = state.settings.goal;
                  state.settings.goal = Math.max(1, keys.length);
                  goRoute('practice');
                  state.settings.goal = savedGoal;
                  // 确保当前详情词排在第一题
                  const wi = P.queue.findIndex(it => it.key === w.key);
                  if (wi > 0) { const arr = P.queue.splice(wi, 1); P.queue.unshift(arr[0]); }
                  else if (wi < 0 && P.queue.length) {
                    const it = { key: w.key, w: w.w, mode: m.key };
                    if (m.key === 'sentListen' || m.key === 'produce') it.sentence = pickSentenceExample(w, 0);
                    P.queue.unshift(it);
                    P.queue = P.queue.slice(0, keys.length);
                  }
                  P.goal = P.queue.length;
                  P.idx = 0; P.completed = 0; P.revealed = false; P.feedback = null; P.recommendedRating = null;
                  renderPracticeStage();
                  toast(`开始「${w.w}」${m.label}专项练习（共 ${P.goal} 个相关/薄弱词）`);
                },
              }, '专练'))
            );
          });
          body.appendChild(h('div', { class: 'sec-box mb16' },
            h('div', { class: 'sec-title' },
              h('span', null, '独立能力熟练度（看词识义 / 听音辨义 / 主动回忆 / 拼写 / 造句 五项核心 + 例句听写综合）'),
              h('span', { style: { fontSize: '11px' } }, '弱的能力会被优先安排')
            ),
            h('div', { class: 'table-wrap' }, h('table', { class: 'ability-table' },
              h('thead', null, h('tr', null, ['能力', '掌握情况', '熟练度', '记忆稳定度', '下次复习', ''].map(t => h('th', null, t)))),
              h('tbody', null, abRows)
            ))
          ));

          // 中文释义（支持编辑覆盖）
          const trBox = h('div', { class: 'sec-box mb12' });
          function renderTrView() {
            clearEl(trBox);
            trBox.appendChild(h('div', { class: 'sec-title' }, '中文释义',
              h('button', { class: 'btn-link', onClick: renderTrEdit }, '修正释义/音标')
            ));
            trBox.appendChild(h('div', { class: 'meaning-list' }, (w.tr || []).map(t => h('div', { class: 'meaning-item' }, t))));
          }
          function renderTrEdit() {
            clearEl(trBox);
            trBox.appendChild(h('div', { class: 'sec-title' }, '编辑释义与音标（仅保存在你的浏览器本地）'));
            const phIn = h('input', { type: 'text', value: w.ph || '', placeholder: '音标（不含斜杠），如 meɪnˈteɪn' });
            const trTa = h('textarea', { rows: 3, value: (w.tr || []).join('\n'), placeholder: '每行一条释义，例如：\nv. 维持；保持\nv. 坚持认为' });
            trBox.appendChild(h('div', { class: 'form-field mb8' }, h('label', { class: 'form-label' }, '音标'), phIn));
            trBox.appendChild(h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, '中文释义'), trTa));
            trBox.appendChild(h('div', { class: 'flex mt12' },
              h('button', { class: 'btn btn-sm btn-gold', onClick: () => {
                const lines = Core.normTrList(trTa.value);
                if (!lines.length) { toast('请至少保留一条中文释义'); return; }
                const ov = ensureOverride(w.key);
                ov.tr = lines;
                if (phIn.value.trim()) ov.ph = phIn.value.trim().replace(/^\//, '').replace(/\/$/, '');
                saveState(); rebuildStore(); renderTrView(); if (onExternalChange) onExternalChange(); toast('释义已保存');
              } }, '保存'),
              h('button', { class: 'btn btn-sm', onClick: renderTrView }, '取消')
            ));
          }
          renderTrView();
          body.appendChild(trBox);

          body.appendChild(renderAssocMemory(w, { context: 'detail', onExternalChange }));

          // 搭配 + 例句
          const colSec = h('div', { class: 'sec-box mb12' }, h('div', { class: 'sec-title' }, `常用搭配（${(w.c || []).length}）`));
          if (w.c && w.c.length) w.c.forEach(p => colSec.appendChild(h('div', { class: 'colloc-row flex between' },
            h('span', null, h('span', { class: 'colloc-en' }, p[0]), h('span', { class: 'colloc-zh' }, p[1])),
            h('button', { class: 'btn-link', onClick: () => AudioEngine.speak(p[0], speakOpts()) }, '朗读')
          )));
          else colSec.appendChild(h('div', { class: 'muted', style: { fontSize: '13px' } }, '暂无搭配记录，可让 AI 解释疑问中的「常用搭配怎么用」获取搭配。'));
          body.appendChild(colSec);

          const exSec = h('div', { class: 'sec-box mb12' });
          function renderExSec() {
            const cur = store.byKey.get(k) || w;
            clearEl(exSec);
            exSec.appendChild(h('div', { class: 'sec-title' }, `英文例句（${(cur.e || []).length}）`));
            if (cur.e && cur.e.length) cur.e.forEach(e => exSec.appendChild(h('div', { class: 'ex-row' },
              h('div', { class: 'ex-en' },
                h('span', { class: 'grow' }, highlightTarget(e.en, cur.w)),
                speakerButton(e.en, 'icon-btn sm')
              ),
              e.zh ? h('div', { class: 'ex-zh' }, e.zh) : null,
              h('div', { class: 'ex-src' },
                e.src ? h('span', null, e.src) : null,
                e.cr ? h('span', { style: { opacity: '0.85' } }, e.cr) : null,
                e.u ? h('a', { href: e.u, target: '_blank', rel: 'noopener noreferrer', style: { color: 'var(--text-muted)' } }, '查看 Tatoeba 原句') : null,
                e.note ? h('span', null, '· 语法提示：' + e.note) : null,
                (e.src === 'AI 生成' || e.src === '自定义') ? h('button', { class: 'btn-link', onClick: () => { removeCustomExample(cur.key, e.en); renderExSec(); if (onExternalChange) onExternalChange(); } }, '移除') : null
              )
            )));
          }
          renderExSec();
          body.appendChild(exSec);

          // 附加百科信息（词形/词族/英文释义/助记/近义词辨析）
          const extraBox = h('div', { class: 'sec-box mb12' }, h('div', { class: 'sec-title' }, '词形、词族与词义辨析（内置离线资料）'));
          if (Object.keys(w.forms || {}).length) extraBox.appendChild(h('div', { class: 'flex mb8' }, Object.entries(w.forms).map(([k2, v]) => h('span', { class: 'tag-pill' }, `${k2}：${v}`))));
          if (w.fam && w.fam.length) {
            extraBox.appendChild(h('div', { class: 'mb8', style: { fontSize: '13px' } }, h('span', { class: 'muted' }, '同根词族：'), w.fam.map(f => `${f.w}（${f.p} ${f.t}）`).join('；')));
          }
          if (w.en && w.en.length) {
            extraBox.appendChild(h('div', { class: 'mb8', style: { fontSize: '13px', fontFamily: 'var(--font-serif)' } }, h('span', { class: 'muted', style: { fontFamily: 'var(--font-sans)', fontSize: '12.5px' } }, '英文释义：'), w.en.join(' / ')));
          }
          if (w.mn) extraBox.appendChild(h('div', { class: 'mb8', style: { fontSize: '13px' } }, h('span', { class: 'muted' }, '助记参考：'), w.mn));
          if (w.disc) {
            extraBox.appendChild(h('button', { class: 'btn btn-sm', onClick: () => { discOpen = !discOpen; rerender(); } }, discOpen ? '收起内置近义词辨析 ▲' : '展开内置近义词辨析 ▼'));
            if (discOpen) {
              extraBox.appendChild(h('div', { class: 'mt8', style: { fontSize: '13px', lineHeight: '1.75', color: 'var(--text-dim)', whiteSpace: 'pre-wrap' } }, w.disc));
              extraBox.appendChild(h('button', { class: 'btn btn-sm btn-gold mt8', onClick: () => {
                const panel = extraBox.querySelector('.disc-ai-out') || h('div', { class: 'disc-ai-out mt12' });
                if (!panel.parentNode) extraBox.appendChild(panel);
                U.runAIInto(panel, { settings: state.settings }, 'ask', () => ({ word: w, question: `请把下面这段词典近义词辨析内容，用大学生容易理解的简明中文重新讲解，并各给一个简短例句区分：\n${w.disc}`, levelLabel: state.settings.levelLabel }), (c, r) => U.renderAskResult(c, r, { settings: state.settings }));
              } }, icon('sparkle'), '让 AI 用大白话讲懂这段辨析'));
            }
          }
          body.appendChild(extraBox);

          // 就地 AI 三工具
          body.appendChild(buildDetailAISection(w, renderExSec));

          // 移除词库（不删学习记录，可恢复）
          body.appendChild(h('div', { class: 'flex mt20 between', style: { borderTop: '1px solid var(--line-soft)', paddingTop: '14px' } },
            h('span', { class: 'muted', style: { fontSize: '12px' } }, '学习记录、收藏与备注仅保存在本机浏览器 localStorage。'),
            h('button', { class: 'btn btn-sm btn-danger', onClick: async () => {
              const ok = await U.confirmDialog('从词库中隐藏此词？', '隐藏后它不会出现在默认词库和练习中（可在「设置 → 数据与备份」中一键恢复）。历史学习记录会保留。', '确认隐藏', true);
              if (!ok) return;
              removeFromWordLibrary(w.key);
              mh.close(); if (onExternalChange) onExternalChange(); toast('已隐藏该词条');
            } }, '从词库隐藏此词')
          ));
        }

        function buildStarTitleBtn(key, cb) {
          return h('button', {
            class: 'star-btn' + (isFav(key) ? ' starred' : ''), style: { fontSize: '22px' }, title: '收藏 / 取消收藏',
            onClick: () => { toggleFav(key); cb(); if (onExternalChange) onExternalChange(); },
          }, isFav(key) ? '★' : '☆');
        }

        function buildDetailAISection(w, refreshExamples) {
          const wrap = h('div', { class: 'ai-inline' });
          wrap.appendChild(h('div', { class: 'ai-head', style: { marginBottom: '10px' } },
            h('span', { class: 'ai-title' }, icon('sparkle'), 'AI 辅助（就地调用 · 三种能力）'),
            h('span', { class: 'muted', style: { fontSize: '12px' } }, AIClient.runtimeKey ? `已连接接口 · 模型 ${state.settings.aiModel}` : '未配置 API Key（点下方任意功能可去设置）')
          ));

          // 1. 生成例句
          const lvSel = h('select', null, ['四级', '六级', '考研'].map(l => h('option', { value: l, selected: state.settings.levelLabel === l }, l)));
          const exOut = h('div', { class: 'ai-body' });
          function genExamples(force) {
            const lv = lvSel.value;
            state.settings.levelLabel = lv; saveState();
            const cacheKey = `${w.key}::${lv}`;
            const outWrap = h('div');
            clearEl(exOut); exOut.appendChild(outWrap);
            const showData = (data) => {
              clearEl(outWrap);
              U.renderExampleResult(outWrap, data, { settings: state.settings, onSave: (ex) => { addExtraExample(w.key, ex); if (refreshExamples) refreshExamples(); if (onExternalChange) onExternalChange(); toast('已保存到本词例句'); } });
            };
            if (!force && P.exampleCache.has(cacheKey)) { showData(P.exampleCache.get(cacheKey)); return; }
            U.runAIInto(outWrap, { settings: state.settings }, 'example', () => ({ word: w, levelLabel: lv, knownWords: getKnownWords(w.key), count: 3 }), (c, data) => {
              P.exampleCache.set(cacheKey, data);
              showData(data);
            });
          }
          const sec1 = h('div', { class: 'sec-box mb12' },
            h('div', { class: 'flex between' },
              h('span', { class: 'dim', style: { fontSize: '13.5px' } }, '1. 生成例句 · 贴合你的词汇水平'),
              h('div', { class: 'flex' }, lvSel, h('button', { class: 'btn btn-sm btn-gold', dataset: { testid: 'ai-gen-example' }, onClick: () => genExamples(true) }, icon('sparkle'), '生成例句'))
            ),
            exOut
          );

          // 2. 批改句子
          const promptIn = h('input', { type: 'text', placeholder: '可选：中文原句（如果是做翻译练习）' });
          const sentIn = h('textarea', { rows: 2, placeholder: `写一个用到 "${w.w}" 的英文句子，AI 会检查语法、搭配、拼写并给出更自然的表达` });
          const gradeOut = h('div', { class: 'ai-body' });
          const sec2 = h('div', { class: 'sec-box mb12' },
            h('div', { class: 'dim mb8', style: { fontSize: '13.5px' } }, '2. 批改句子 · 解释错误并给出更自然的表达'),
            h('div', { class: 'form-field mb8' }, promptIn),
            h('div', { class: 'form-field' }, sentIn),
            h('div', { class: 'flex mt8' }, h('button', { class: 'btn btn-sm btn-gold', dataset: { testid: 'ai-grade-submit' }, onClick: () => {
              if (!sentIn.value.trim()) { toast('请先写下你要批改的英文句子'); return; }
              U.runAIInto(gradeOut, { settings: state.settings }, 'grade', () => ({ word: w, promptZh: promptIn.value.trim(), sentence: sentIn.value.trim(), referenceEn: (w.e && w.e[0]) ? w.e[0].en : '' }), (c, r) => U.renderGradeResult(c, r, { settings: state.settings }));
            } }, icon('sparkle'), '批改句子')),
            gradeOut
          );

          // 3. 解释疑问
          const sec3 = h('div', { class: 'sec-box' },
            h('div', { class: 'dim mb8', style: { fontSize: '13.5px' } }, '3. 解释疑问 · 词义区别、语法、搭配、长难句'),
            U.createAskPanel(w, () => state.settings)
          );

          wrap.appendChild(sec1); wrap.appendChild(sec2); wrap.appendChild(sec3);
          return wrap;
        }

        rerender();
      },
    });
  }


  /* ============================ Custom List Modals ============================ */
  function openAddToListModal(keys, after) {
    let selectedListId = state.customLists[0] ? state.customLists[0].id : '__new__';
    U.openModal({
      title: `把 ${keys.length} 个单词加入词表`, size: 'sm',
      render(body, mh) {
        const listSel = h('select', null,
          state.customLists.map(l => h('option', { value: l.id, selected: l.id === selectedListId }, `${l.name}（现有 ${l.words.length} 词）`)),
          h('option', { value: '__new__', selected: selectedListId === '__new__' }, '＋ 新建一个词表')
        );
        const nameIn = h('input', { type: 'text', placeholder: '新词表名称' });
        listSel.addEventListener('change', () => { nameIn.style.display = listSel.value === '__new__' ? '' : 'none'; });
        body.appendChild(h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, '选择目标词表'), listSel));
        body.appendChild(h('div', { class: 'form-field mt12' }, nameIn));
        body.appendChild(h('div', { class: 'flex mt20', style: { justifyContent: 'flex-end' } },
          h('button', { class: 'btn', onClick: () => mh.close() }, '取消'),
          h('button', { class: 'btn btn-gold', onClick: () => {
            let lid = listSel.value;
            if (lid === '__new__') {
              const l = createCustomList(nameIn.value, keys);
              if (!l) { toast('请填写新词表名称'); return; }
              lid = l.id;
            } else addWordsToList(lid, keys);
            mh.close();
            toast(`已将 ${keys.length} 个词加入词表`);
            if (after) after(lid);
          } }, '确认加入')
        ));
      },
    });
  }

  function openManageListsModal(afterClose) {
    U.openModal({
      title: '管理自定义词表', size: 'lg',
      render(body, mh) {
        function draw() {
          clearEl(body);
          body.appendChild(h('div', { class: 'dim mb12', style: { fontSize: '13px' } }, '自定义词表完全归你所有，可在练习页左上角词库下拉菜单里直接选择练习，也可在表格中把单词加入多个词表。'));
          if (!state.customLists.length) body.appendChild(h('div', { class: 'empty-box' }, '还没有自定义词表。可在词库表格中勾选单词 → 点击底部「加入词表」，或在「导入」时选择归入新词表。'));
          state.customLists.forEach(l => {
            const sample = l.words.slice(0, 8).map(k => store.byKey.has(k) ? k : k);
            body.appendChild(h('div', { class: 'sec-box mb12' },
              h('div', { class: 'flex between' },
                h('div', null,
                  h('strong', { style: { fontSize: '16px' } }, l.name),
                  h('span', { class: 'muted', style: { marginLeft: '10px', fontSize: '12.5px' } }, `${l.words.length} 个单词`)
                ),
                h('div', { class: 'flex' },
                  h('button', { class: 'btn btn-sm btn-gold', onClick: () => practiceList(l) }, '练习此词表'),
                  h('button', { class: 'btn btn-sm', onClick: () => {
                    const nameIn = h('input', { type: 'text', value: l.name });
                    U.openModal({ title: '重命名词表', size: 'sm', render(b2, m2) {
                      b2.appendChild(nameIn);
                      b2.appendChild(h('div', { class: 'flex mt16', style: { justifyContent: 'flex-end' } },
                        h('button', { class: 'btn', onClick: () => m2.close() }, '取消'),
                        h('button', { class: 'btn btn-gold', onClick: () => { if (nameIn.value.trim()) { l.name = nameIn.value.trim(); saveState(); m2.close(); draw(); } } }, '保存')
                      ));
                    } });
                  } }, '重命名'),
                  h('button', { class: 'btn btn-sm btn-danger', onClick: async () => {
                    const ok = await U.confirmDialog('删除这个词表？', `只会删除词表「${l.name}」这个分组，不会删除词库中的单词，也不会清除学习记录。`, '删除词表', true);
                    if (ok) { state.customLists = state.customLists.filter(x => x.id !== l.id); if (V.listFilter === l.id) V.listFilter = ''; saveState(); draw(); }
                  } }, '删除')
                )
              ),
              sample.length ? h('div', { class: 'flex mt8' }, sample.map(wk => h('span', { class: 'tag-mini serif', style: { fontSize: '12px' } }, wk)), l.words.length > 8 ? h('span', { class: 'muted', style: { fontSize: '12px' } }, `… 等 ${l.words.length} 词`) : null) : h('div', { class: 'muted mt8', style: { fontSize: '12.5px' } }, '词表目前为空，可去词库勾选单词加入'),
              h('div', { class: 'flex mt8' },
                h('button', { class: 'btn btn-sm', onClick: () => openAddToListModalFromManage(l, draw) }, '+ 按单词批量加入到此词表')
              )
            ));
          });
          body.appendChild(h('div', { class: 'flex mt16' }, h('button', { class: 'btn', onClick: () => { mh.close(); if (afterClose) afterClose(); } }, '关闭并返回')));
        }
        draw();
      },
      onClose() { if (afterClose) afterClose(); },
    });
  }

  function openAddToListModalFromManage(list, done) {
    const ta = h('textarea', { rows: 5, placeholder: '输入要加入的英文单词，用逗号、空格或换行分隔，例如：\nmaintain, acquire, struggle\nexpose' });
    U.openModal({ title: `向「${list.name}」添加单词`, size: 'sm', render(body, mh) {
      body.appendChild(ta);
      body.appendChild(h('div', { class: 'form-help mt8' }, '会自动忽略词库中不存在的拼写（未命中内置词库的合法英文单词会自动作为自定义词添加）。'));
      body.appendChild(h('div', { class: 'flex mt16', style: { justifyContent: 'flex-end' } },
        h('button', { class: 'btn', onClick: () => mh.close() }, '取消'),
        h('button', { class: 'btn btn-gold', onClick: () => {
          const toks = ta.value.split(/[\s,，、;；]+/).map(s => s.trim()).filter(Boolean);
          const keys = [];
          for (const t of toks) {
            const key = Core.normalizeKey(t);
            if (!key || !/^[a-z][a-z' -]*$/.test(key)) continue;
            if (!store.byKey.has(key) && !state.customWords[key]) {
              state.customWords[key] = { w: key, ph: '', tr: ['（自定义添加，可点击词条补充中文释义）'], c: [], e: [], tags: [], customTags: [], customListIds: [], custom: true, createdAt: Date.now() };
            }
            keys.push(key);
          }
          addWordsToList(list.id, keys);
          rebuildStore();
          saveState(); mh.close(); drawAfter();
        } }, '添加')
      ));
      function drawAfter() { done(); toast(`已处理 ${keysCountNote()} 个输入`); }
      function keysCountNote() { return String(ta.value.split(/[\s,，、;；]+/).filter(Boolean).length); }
    } });
  }

  /* ============================ Add Word Modal ============================ */
  function openAddWordModal() {
    U.openModal({
      title: '添加单词', size: 'lg',
      render(body, mh) {
        const wIn = h('input', { type: 'text', placeholder: '必填，例如：resilient', dataset: { testid: 'add-w' } });
        const phIn = h('input', { type: 'text', placeholder: '选填，例如：rɪˈzɪliənt' });
        const trIn = h('textarea', { rows: 3, placeholder: '每行一个释义，例如：\nadj. 有韧性的；能迅速恢复的', dataset: { testid: 'add-tr' } });
        const colIn = h('textarea', { rows: 2, placeholder: '选填，每行一个搭配，格式：英文 = 中文\n例如：resilient economy = 有韧性的经济' });
        const exIn = h('textarea', { rows: 3, placeholder: '选填，每行一句例句，格式：英文 | 中文\n例如：She is resilient in face of challenges. | 面对挑战她很有韧性。' });
        const tagCb = (label) => h('label', { class: 'checkbox-row' }, h('input', { type: 'checkbox', dataset: { tag: label } }), label);
        const c4 = tagCb('四级'), c6 = tagCb('六级'), cky = tagCb('考研');
        const ctIn = h('input', { type: 'text', placeholder: '选填，多个标签用逗号分隔，如：写作高分词, 外刊' });
        const listSel = h('select', null,
          h('option', { value: '' }, '不加入特定自定义词表'),
          state.customLists.map(l => h('option', { value: l.id }, `加入词表：${l.name}`))
        );
        const aiFillBtn = h('button', { class: 'btn btn-sm', type: 'button' }, icon('sparkle'), 'AI 生成例句并填入');
        aiFillBtn.addEventListener('click', () => {
          const val = wIn.value.trim();
          if (!val) { toast('请先输入单词'); return; }
          const tempW = { w: val, tr: Core.normTrList(trIn.value), e: [] };
          const outBox = h('div');
          exIn.parentNode.insertBefore(outBox, exIn);
          U.runAIInto(outBox, { settings: state.settings }, 'example', () => ({ word: tempW, levelLabel: state.settings.levelLabel, knownWords: getKnownWords(val), count: 2 }), (c, data) => {
            clearEl(outBox);
            if (data.examples && data.examples.length) {
              const lines = data.examples.map(e => `${e.en} | ${e.zh || ''}`).join('\n');
              exIn.value = (exIn.value.trim() ? exIn.value.trim() + '\n' : '') + lines;
              outBox.appendChild(h('div', { class: 'dim', style: { fontSize: '12.5px' } }, '已将 AI 例句追加到下方例句框，可修改后保存。'));
            }
          });
        });

        body.appendChild(h('div', { class: 'form-grid' },
          h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, '单词 *'), wIn),
          h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, '音标'), phIn),
          h('div', { class: 'form-field full' }, h('label', { class: 'form-label' }, '中文释义（每行一条）'), trIn),
          h('div', { class: 'form-field full' }, h('label', { class: 'form-label' }, '常用搭配'), colIn),
          h('div', { class: 'form-field full' },
            h('div', { class: 'flex between' }, h('label', { class: 'form-label' }, '英文例句'), aiFillBtn),
            exIn
          ),
          h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, '考试标签'), h('div', { class: 'flex' }, c4, c6, cky)),
          h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, '自定义标签'), ctIn),
          h('div', { class: 'form-field full' }, h('label', { class: 'form-label' }, '加入自定义词表'), listSel)
        ));

        body.appendChild(h('div', { class: 'flex mt20 between' },
          h('span', { class: 'form-help' }, '自动去重：如果词库已有这个词（忽略大小写），会合并标签、补充搭配与例句，不会重复建卡。'),
          h('div', { class: 'flex' },
            h('button', { class: 'btn', onClick: () => mh.close() }, '取消'),
            h('button', { class: 'btn btn-gold', dataset: { testid: 'save-add-word' }, onClick: () => {
              const wRaw = wIn.value.trim();
              const key = Core.normalizeKey(wRaw);
              if (!key || !/^[a-z][a-z' -]*$/i.test(wRaw)) { toast('请输入有效的英文单词（字母、空格、连字符或撇号）'); return; }
              const tr = Core.normTrList(trIn.value);
              const exists = store.byKey.has(key);
              if (!exists && !tr.length) { toast('新单词请至少填写一条中文释义'); return; }

              const cbChecked = Array.from(body.querySelectorAll('input[type=checkbox][data-tag]:checked')).map(i => Core.normTagToken(i.dataset.tag)).filter(Boolean);
              const ctList = ctIn.value.split(/[,，、;；\s]+/).map(s => s.trim()).filter(Boolean);

              if (exists) {
                const wObj = store.byKey.get(key);
                const ov = ensureOverride(key);
                // 释义合并去重
                const mergedTr = Core.normTrList((wObj.tr || []).join('\n') + '\n' + tr.join('\n'));
                if (tr.length) ov.tr = mergedTr;
                if (phIn.value.trim()) ov.ph = phIn.value.trim().replace(/^\//, '').replace(/\/$/, '');
                ov.tags = Array.from(new Set([...(ov.tags || []), ...cbChecked]));
                ov.customTags = Array.from(new Set([...(wObj.customTags || []), ...ctList]));
                const newCollocs = Core.parseCollocationInput(colIn.value);
                ov.extraCollocations = Core.parseCollocationInput(JSON.stringify([...(ov.extraCollocations || []), ...newCollocs]));
                const newEx = Core.parseExampleInput(exIn.value).map(e => Object.assign({}, e, { src: '自定义' }));
                ov.extraExamples = (ov.extraExamples || []).concat(newEx.filter(ne => !(ov.extraExamples || []).some(oe => oe.en.toLowerCase() === ne.en.toLowerCase()))).slice(0, 12);
              } else {
                state.customWords[key] = {
                  w: wRaw.toLowerCase(), ph: phIn.value.trim().replace(/^\//, '').replace(/\/$/, ''), tr, c: Core.parseCollocationInput(colIn.value),
                  e: Core.parseExampleInput(exIn.value).map(e => Object.assign({}, e, { src: '自定义' })),
                  tags: cbChecked, customTags: ctList, customListIds: [], custom: true, createdAt: Date.now(),
                };
              }
              if (listSel.value) addWordsToList(listSel.value, [key]);
              saveState(); rebuildStore();
              mh.close();
              toast(exists ? '该词已在词库中：已合并去重并补充信息' : `已添加新单词「${key}」`);
              if (currentRoute === 'vocab' && V._rebuild) V._rebuild();
              else { V.q = ''; V.tab = 'all'; goRoute('vocab'); }
            } }, existsCheckLabel() ? '保存（若已存在则合并去重）' : '保存到词库')
          )
        ));
        function existsCheckLabel() { return true; }
      },
    });
  }

  /* ============================ Import / Export Modal ============================ */
  function openImportModal(initialTab) {
    let tab = initialTab === 'export' ? 'export' : 'import';
    let parsed = null;
    let lastFileName = '';
    U.openModal({
      title: '导入词表与数据备份', size: 'lg',
      render(body, mh) {
        function draw() {
          clearEl(body);
          const tabs = h('div', { class: 'flex mb16' },
            h('button', { class: 'btn btn-sm' + (tab === 'import' ? ' btn-gold' : ''), onClick: () => { tab = 'import'; draw(); } }, '批量导入单词（TXT / CSV / JSON）'),
            h('button', { class: 'btn btn-sm' + (tab === 'export' ? ' btn-gold' : ''), onClick: () => { tab = 'export'; draw(); } }, '导出数据与备份恢复')
          );
          body.appendChild(tabs);
          if (tab === 'import') drawImportTab(body);
          else drawExportTab(body);
        }

        function drawImportTab(container) {
          const ta = h('textarea', { rows: 6, dataset: { testid: 'import-textarea' }, placeholder: '支持三种常用格式（可直接粘贴，也可点击下方虚线框选择文件）：\n\n① TXT 纯文本（每行一词，Tab / | / 空格分隔）\nabandon\tvt. 放弃；抛弃\nacquire | v. 获得；习得\n\n② CSV（带表头「单词,音标,释义,搭配,例句,标签」），可直接用 Excel 另存为 CSV UTF-8\n\n③ JSON（本工具导出的词条数组或 [{"word":"...","translation":"..."}]）' });
          let previewBox = h('div', { class: 'mt16' });
          let targetListId = '__none__';

          const fileIn = h('input', { type: 'file', accept: '.txt,.csv,.json,.tsv,text/plain,text/csv,application/json', style: { display: 'none' }, onChange: (e) => {
            const f = e.target.files && e.target.files[0];
            if (f) readFileInto(f);
            e.target.value = '';
          } });
          function readFileInto(file) {
            lastFileName = file.name;
            const reader = new FileReader();
            reader.onload = () => {
              ta.value = String(reader.result || '');
              if (/\.json$/i.test(file.name)) ta.dataset.format = 'json';
              else if (/\.csv$/i.test(file.name)) ta.dataset.format = 'csv';
              else delete ta.dataset.format;
              parseNow();
            };
            reader.readAsText(file, 'utf-8');
          }

          const dz = h('div', { class: 'dropzone mb12', dataset: { testid: 'import-dropzone' }, onClick: () => fileIn.click(),
            onDragover: (e) => { e.preventDefault(); dz.classList.add('drag'); },
            onDragleave: () => dz.classList.remove('drag'),
            onDrop: (e) => {
              e.preventDefault(); dz.classList.remove('drag');
              const f = e.dataTransfer.files && e.dataTransfer.files[0];
              if (f) readFileInto(f);
            },
          },
            h('div', { style: { fontSize: '15px' } }, '点击选择文件，或将 .txt / .csv / .json 文件拖到这里'),
            h('div', { class: 'form-help mt8' }, '支持 UTF-8 编码（Excel 请「另存为 CSV UTF-8」），兼容中文/英文表头与引号包裹逗号')
          );
          container.appendChild(dz);
          container.appendChild(fileIn);

          function parseNow() {
            const txt = ta.value;
            if (!txt.trim()) { parsed = null; clearEl(previewBox); return; }
            parsed = Core.parseWordImport(txt, { format: ta.dataset.format || undefined });
            clearEl(previewBox);
            const st = parsed.stats;
            previewBox.appendChild(h('div', { class: 'flex mb12' },
              h('span', { class: 'tag-pill', style: { color: 'var(--ok)' } }, `有效词条 ${st.valid} 个`),
              st.duplicatesInFile ? h('span', { class: 'tag-pill', style: { color: 'var(--warn)' } }, `文件内自动合并重复 ${st.duplicatesInFile} 条`) : null,
              parsed.errors.length ? h('span', { class: 'tag-pill', style: { color: 'var(--bad)' } }, `跳过异常行 ${parsed.errors.length} 行`) : null
            ));
            if (parsed.entries.length) {
              const miniRows = parsed.entries.slice(0, 8).map(e => h('tr', null,
                h('td', { class: 'serif', style: { fontSize: '16px', padding: '4px 8px' } }, e.w),
                h('td', { style: { fontSize: '12.5px', padding: '4px 8px' } }, (e.tr || []).join('；').slice(0, 60)),
                h('td', { class: 'dim', style: { fontSize: '12px', padding: '4px 8px' } }, (e.c || []).length + ' 搭配 · ' + (e.e || []).length + ' 例句')
              ));
              previewBox.appendChild(h('div', { class: 'sec-box mb8' },
                h('div', { class: 'sec-title' }, `解析预览（前 ${Math.min(8, parsed.entries.length)} 条，共 ${parsed.entries.length} 条）`),
                h('div', { class: 'table-wrap' }, h('table', { style: { width: '100%', borderCollapse: 'collapse' } }, h('tbody', null, miniRows)))
              ));
            }
            if (parsed.errors.length) {
              previewBox.appendChild(h('details', { class: 'dim', style: { fontSize: '12.5px' } },
                h('summary', { style: { cursor: 'pointer' } }, `查看 ${parsed.errors.length} 条未识别行原因`),
                h('ul', { style: { marginTop: '6px' } }, parsed.errors.slice(0, 30).map(er => h('li', null, `第 ${er.line || '?'} 行：${er.reason}`)))
              ));
            }
          }
          ta.addEventListener('input', () => { delete ta.dataset.format; parseNow(); });
          container.appendChild(ta);

          const btnRow = h('div', { class: 'flex mt12' },
            h('button', { class: 'btn btn-sm', onClick: parseNow }, '重新解析'),
            h('button', { class: 'btn btn-sm', onClick: () => {
              const sample = Core.toCSV([
                { w: 'abandon', ph: 'əˈbændən', tr: ['vt. 放弃；抛弃'], c: [['abandon the plan', '放弃计划']], e: [{ en: 'They had to abandon the plan.', zh: '他们不得不放弃这个计划。' }], tags: ['cet4'] },
                { w: 'maintain', ph: 'meɪnˈteɪn', tr: ['v. 维持；保养'], c: [['maintain stability', '维持稳定']], e: [{ en: 'We must maintain social order.', zh: '我们必须维持社会秩序。' }], tags: ['cet6', 'ky'] },
              ]);
              U.downloadFile('导入模板.csv', sample, 'text/csv;charset=utf-8');
            } }, '下载 CSV 导入模板')
          );
          container.appendChild(btnRow);

          const targetSel = h('select', { onChange: (e) => { targetListId = e.target.value; newListField.style.display = targetListId === '__new__' ? '' : 'none'; } },
            h('option', { value: '__none__' }, '不指定词表（加入全部词库）'),
            state.customLists.map(l => h('option', { value: l.id }, `归入现有词表：${l.name}`)),
            h('option', { value: '__new__' }, '＋ 新建一个自定义词表并归入')
          );
          const newListIn = h('input', { type: 'text', placeholder: '输入新词表名称，如「我的精读生词」' });
          const newListField = h('div', { class: 'form-field mt8', style: { display: 'none' } }, newListIn);
          const t4 = h('label', { class: 'checkbox-row' }, h('input', { type: 'checkbox' }), '四级');
          const t6 = h('label', { class: 'checkbox-row' }, h('input', { type: 'checkbox' }), '六级');
          const tky = h('label', { class: 'checkbox-row' }, h('input', { type: 'checkbox' }), '考研');

          container.appendChild(previewBox);
          container.appendChild(h('div', { class: 'sec-box mt16' },
            h('div', { class: 'sec-title' }, '导入归属与标签（可选）'),
            h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, '归入词表'), targetSel),
            newListField,
            h('div', { class: 'form-field mt8' }, h('label', { class: 'form-label' }, '为这批词额外打上考试标签'), h('div', { class: 'flex' }, t4, t6, tky))
          ));
          container.appendChild(h('div', { class: 'flex mt16 between' },
            h('span', { class: 'form-help', style: { maxWidth: '480px' } }, '去重规则：与已有单词重名（不分大小写）时，保留原有学习进度，自动合并标签并补充搭配与例句，不产生重复卡片。'),
            h('button', { class: 'btn btn-gold', dataset: { testid: 'confirm-import-btn' }, onClick: () => {
              parseNow();
              if (!parsed || !parsed.entries.length) { toast('没有可导入的有效词条'); return; }
              let lid = targetListId;
              if (lid === '__new__') {
                const l = createCustomList(newListIn.value || ('导入词表 ' + new Date().toLocaleDateString()));
                lid = l ? l.id : null;
              }
              const extraTags = [];
              if (t4.querySelector('input').checked) extraTags.push('cet4');
              if (t6.querySelector('input').checked) extraTags.push('cet6');
              if (tky.querySelector('input').checked) extraTags.push('ky');

              let newCount = 0, mergedCount = 0;
              for (const e of parsed.entries) {
                const key = e.key;
                if (store.byKey.has(key) || state.customWords[key]) mergedCount++;
                else newCount++;
                const target = store.byKey.has(key) || state.customWords[key] ? ensureOverride(key) : null;
                if (target) {
                  target.tags = Array.from(new Set([...(target.tags || []), ...(store.byKey.has(key) ? store.byKey.get(key).tags : []), ...e.tags, ...extraTags]));
                  target.customTags = Array.from(new Set([...(store.byKey.has(key) ? store.byKey.get(key).customTags : []), ...(e.customTags || [])]));
                  if (e.ph) target.ph = e.ph;
                  if (e.tr && e.tr.length) {
                    const curTr = store.byKey.has(key) ? store.byKey.get(key).tr : [];
                    // 导入时若显式给了新释义，追加不重复义项，保留原释义
                    const mergedTr = Array.from(new Set([...curTr, ...e.tr]));
                    target.tr = mergedTr.slice(0, 10);
                  }
                  target.extraCollocations = Core.parseCollocationInput(JSON.stringify([...(target.extraCollocations || []), ...e.c]));
                  const prevEx = target.extraExamples || [];
                  const addEx = e.e.filter(ne => !prevEx.some(oe => oe.en.toLowerCase() === ne.en.toLowerCase())).map(ne => Object.assign({ src: '自定义' }, ne));
                  target.extraExamples = prevEx.concat(addEx).slice(0, 12);
                } else {
                  state.customWords[key] = {
                    w: e.w, ph: e.ph || '', tr: e.tr || [], c: e.c || [], e: (e.e || []).map(x => Object.assign({ src: '自定义' }, x)),
                    tags: Array.from(new Set([...e.tags, ...extraTags])), customTags: e.customTags || [], customListIds: [], custom: true, createdAt: Date.now(),
                  };
                }
              }
              saveState();
              rebuildStore();
              const allKeys = parsed.entries.map(e => e.key);
              if (lid) addWordsToList(lid, allKeys);
              mh.close();
              toast(`导入完成：新增 ${newCount} 词，合并去重 ${mergedCount} 词`);
              if (lid) { V.listFilter = lid; }
              V.tab = 'all'; V.page = 1;
              goRoute('vocab');
              if (currentRoute === 'vocab') { clearEl(pageRoot); renderVocabPage(pageRoot); }
            } }, '确认导入')
          ));
        }

        function drawExportTab(container) {
          const scopeSel = h('select', null,
            h('option', { value: 'filtered' }, `当前词库筛选结果（${V.lastFiltered.length || getFilteredWords().length} 词）`),
            h('option', { value: 'all' }, `全部词库（${store.all.length} 词）`),
            h('option', { value: 'fav' }, `仅收藏的单词（${state.favorites.length} 词）`),
            h('option', { value: 'custom' }, `仅我添加/导入并修改过的词条`)
          );
          function pickExportWords() {
            const sc = scopeSel.value;
            if (sc === 'all') return store.all;
            if (sc === 'fav') return store.all.filter(w => isFav(w.key));
            if (sc === 'custom') return store.all.filter(w => w.custom || state.overrides[w.key]);
            return getFilteredWords();
          }
          container.appendChild(h('div', { class: 'sec-box mb16' },
            h('div', { class: 'sec-title' }, '导出单词表（用于打印、Anki 或 Excel）'),
            h('div', { class: 'form-field mb12' }, h('label', { class: 'form-label' }, '导出范围'), scopeSel),
            h('div', { class: 'flex' },
              h('button', { class: 'btn btn-gold', dataset: { testid: 'export-csv-btn' }, onClick: () => {
                const ws = pickExportWords();
                U.downloadFile(`english-words-${todayKey()}.csv`, Core.toCSV(ws), 'text/csv;charset=utf-8');
                toast(`已导出 ${ws.length} 个词为 CSV（UTF-8 带 BOM）`);
              } }, icon('download'), '导出 CSV（含音标/释义/搭配/例句）'),
              h('button', { class: 'btn', onClick: () => {
                const ws = pickExportWords();
                U.downloadFile(`english-words-${todayKey()}.txt`, Core.toTXT(ws), 'text/plain;charset=utf-8');
                toast(`已导出 ${ws.length} 行为 TXT 词表`);
              } }, '导出 TXT 词表'),
              h('button', { class: 'btn', onClick: () => {
                const ws = pickExportWords();
                U.downloadFile(`english-words-${todayKey()}.json`, JSON.stringify(ws.map(w => ({ word: w.w, phonetic: w.ph, translation: w.tr, tags: w.tags, collocations: w.c, examples: w.e.map(e => ({ en: e.en, zh: e.zh })) })), null, 2), 'application/json;charset=utf-8');
                toast(`已导出 ${ws.length} 个词的 JSON`);
              } }, '导出词条 JSON')
            )
          ));

          const includeKeyCb = h('input', { type: 'checkbox' });
          container.appendChild(h('div', { class: 'sec-box mb16' },
            h('div', { class: 'sec-title' }, '完整学习数据备份（收藏、学习进度、自定义词表、设置）'),
            h('label', { class: 'checkbox-row mb8', style: { fontSize: '12.5px' } }, includeKeyCb, '备份文件中包含 AI API Key（敏感信息，默认不勾选）'),
            h('div', { class: 'flex' },
              h('button', { class: 'btn btn-gold', onClick: () => {
                const json = Core.serializeBackup(Object.assign({}, state, { apiKey: includeKeyCb.checked ? AIClient.runtimeKey : '' }), { includeApiKey: includeKeyCb.checked });
                U.downloadFile(`english-trainer-backup-${todayKey()}.json`, json, 'application/json;charset=utf-8');
                toast('完整备份已导出');
              } }, '导出完整备份 (.json)')
            )
          ));

          const fileIn = h('input', { type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: () => {
            const f = fileIn.files && fileIn.files[0];
            if (!f) return;
            const reader = new FileReader();
            reader.onload = () => {
              try {
                const j = JSON.parse(String(reader.result || ''));
                const data = j && j.data ? j.data : j;
                if (!data || typeof data !== 'object') throw new Error('不是有效的备份文件');
                const modeRadioMerge = h('input', { type: 'radio', name: 'restoreMode', checked: true });
                const modeRadioOver = h('input', { type: 'radio', name: 'restoreMode' });
                U.openModal({ title: '确认恢复备份', size: 'sm', render(b2, m2) {
                  b2.appendChild(h('div', { class: 'dim mb12', style: { fontSize: '13.5px' } },
                    `文件包含：学习记录 ${Object.keys(data.progress || {}).length} 词、自定义词条 ${Object.keys(data.customWords || {}).length} 个、自定义词表 ${(data.customLists || []).length} 个。`));
                  b2.appendChild(h('label', { class: 'checkbox-row mb8' }, modeRadioMerge, '合并到当前数据（保留现有进度并补充）'));
                  b2.appendChild(h('label', { class: 'checkbox-row mb16' }, modeRadioOver, '完全覆盖当前浏览器中的数据'));
                  b2.appendChild(h('div', { class: 'flex', style: { justifyContent: 'flex-end' } },
                    h('button', { class: 'btn', onClick: () => m2.close() }, '取消'),
                    h('button', { class: 'btn btn-gold', onClick: () => {
                      applyRestoredData(data, modeRadioOver.checked);
                      m2.close(); mh.close();
                      toast('备份恢复成功');
                    } }, '确认恢复')
                  ));
                } });
              } catch (e) { toast('读取备份失败：' + e.message, 4000); }
            };
            reader.readAsText(f, 'utf-8');
          } });
          container.appendChild(h('div', { class: 'sec-box' },
            h('div', { class: 'sec-title' }, '从备份文件恢复'),
            h('button', { class: 'btn', onClick: () => fileIn.click() }, '选择备份 .json 文件…'),
            fileIn
          ));
        }

        draw();
      },
    });
  }

  function applyRestoredData(data, overwrite) {
    const m = Core.migrateState(data);
    if (overwrite) {
      const key = AIClient.runtimeKey;
      state = m;
      state.sessionSnap = null;
      if (!Array.isArray(state.favorites)) state.favorites = [];
      if (key && !data.settings?.aiKey) AIClient.runtimeKey = key;
    } else {
      // 合并进度与日统计：显式恢复备份属于用户主动找回历史，不受重置纪元过滤限制
      const curNoReset = Object.assign({}, state, { _resetAt: 0 });
      const impNoReset = Object.assign({}, m, { _resetAt: 0 });
      const mergedStudy = Core.mergeStudyRecords(curNoReset, impNoReset);
      state.progress = mergedStudy.progress;
      state.daily = mergedStudy.daily;
      state.recentReviews = mergedStudy.recentReviews;
      for (const k of Object.keys(m.customWords)) if (!state.customWords[k]) state.customWords[k] = m.customWords[k];
      for (const k of Object.keys(m.overrides)) state.overrides[k] = Object.assign({}, m.overrides[k], state.overrides[k]);
      for (const idArr of m.customLists) {
        const ex = state.customLists.find(l => l.id === idArr.id || l.name === idArr.name);
        if (ex) ex.words = Array.from(new Set([...ex.words, ...idArr.words]));
        else state.customLists.push(idArr);
      }
      state.favorites = Array.from(new Set([...state.favorites, ...(m.favorites || [])]));
      state.hidden = Array.from(new Set([...state.hidden, ...m.hidden]));
      state.knownAnchors = Array.from(new Set([...state.knownAnchors, ...(m.knownAnchors || [])]));
      if (m.settings && m.settings.aiKey) AIClient.runtimeKey = m.settings.aiKey;
    }
    if (!state.settings.selectedModes || !state.settings.selectedModes.length) state.settings.selectedModes = MODES.map(x => x.key);
    applyTheme();
    saveState(true, { replace: true, immediateMirror: true });
    rebuildStore();
    onRouteChange(true);
  }

  /* ============================ Study Record Modal ============================ */
  let refreshRecordModalFn = null;

  function exportFullBackupNow() {
    saveState(true, { immediateMirror: true });
    const json = Core.serializeBackup(state, { includeApiKey: false });
    U.downloadFile(`english-trainer-backup-${todayKey()}.json`, json, 'application/json;charset=utf-8');
    toast('完整学习备份已导出');
  }

  function openRestoreBackupPicker() {
    const fileIn = h('input', { type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: () => {
      const f = fileIn.files && fileIn.files[0];
      fileIn.value = '';
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const j = JSON.parse(String(reader.result || ''));
          const data = j && j.data ? j.data : j;
          if (!data || typeof data !== 'object') throw new Error('不是有效的备份文件');
          const modeRadioMerge = h('input', { type: 'radio', name: 'restoreModeStudy', checked: true });
          const modeRadioOver = h('input', { type: 'radio', name: 'restoreModeStudy' });
          U.openModal({ title: '确认恢复备份', size: 'sm', render(b2, m2) {
            b2.appendChild(h('div', { class: 'dim mb12', style: { fontSize: '13.5px' } },
              `文件包含：学习记录 ${Object.keys(data.progress || {}).length} 词、自定义词条 ${Object.keys(data.customWords || {}).length} 个、自定义词表 ${(data.customLists || []).length} 个。`));
            b2.appendChild(h('label', { class: 'checkbox-row mb8' }, modeRadioMerge, '合并到当前数据（保留现有进度并补充）'));
            b2.appendChild(h('label', { class: 'checkbox-row mb16' }, modeRadioOver, '完全覆盖当前浏览器中的数据'));
            b2.appendChild(h('div', { class: 'flex', style: { justifyContent: 'flex-end' } },
              h('button', { class: 'btn', onClick: () => m2.close() }, '取消'),
              h('button', { class: 'btn btn-gold', dataset: { testid: 'confirm-restore-backup-btn' }, onClick: () => {
                const over = modeRadioOver.checked;
                m2.close();
                while (U.closeTopModal()) {}
                applyRestoredData(data, over);
                toast('备份恢复成功');
              } }, '确认恢复')
            ));
          } });
        } catch (e) { toast('读取备份失败：' + e.message, 4000); }
      };
      reader.readAsText(f, 'utf-8');
    } });
    document.body.appendChild(fileIn);
    fileIn.click();
    setTimeout(() => { if (fileIn.parentNode) fileIn.parentNode.removeChild(fileIn); }, 60000);
  }

  function openStudyRecordModal() {
    let drawRef = null;
    U.openModal({
      title: '学习记录',
      size: 'lg',
      onClose() { if (refreshRecordModalFn === drawRef) refreshRecordModalFn = null; },
      render(body) {
        const root = h('div', { dataset: { testid: 'study-record-modal' } });
        body.appendChild(root);
        drawRef = draw;
        refreshRecordModalFn = drawRef;

        function fmtTime(ms) {
          const d = new Date(ms);
          const p = n => String(n).padStart(2, '0');
          return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
        }

        function draw() {
          clearEl(root);

          // 1. 存储状态与备份
          const lsBytes = (() => { try { return (localStorage.getItem(LS_KEY) || '').length; } catch (_) { return storageStatus.bytes || 0; } })();
          const savedText = storageStatus.lastSavedAt ? fmtTime(storageStatus.lastSavedAt) : '本次尚未写入';
          const idbText = storageStatus.mirrors.indexedDB ? '已同步 ✓' : '自动同步中';
          const nativeText = storageStatus.mirrors.native ? '已同步 ✓' : (hasNativeStateBridge() ? '自动同步中' : '无需使用');

          root.appendChild(h('div', { class: 'sec-box', dataset: { testid: 'record-storage-status' }, style: { borderColor: storageStatus.ok ? 'rgba(143, 209, 160, 0.4)' : 'rgba(244, 128, 128, 0.6)' } },
            h('div', { class: 'flex between', style: { flexWrap: 'wrap', gap: '8px' } },
              h('div', { class: 'sec-title', style: { margin: 0 } }, '本地存储与备份'),
              h('span', { class: 'tag-pill', dataset: { testid: 'storage-health-pill' }, style: { color: storageStatus.ok ? 'var(--ok)' : 'var(--bad)', borderColor: storageStatus.ok ? 'rgba(143,209,160,0.45)' : 'rgba(244,128,128,0.5)' } },
                storageStatus.ok ? '自动保存正常' : '自动保存受限')
            ),
            h('div', { class: 'dim mt8', style: { fontSize: '12.5px', lineHeight: '1.8' } },
              storageStatus.ok
                ? `最近写入：${savedText} · 本地存档约 ${(lsBytes * 2 / 1024).toFixed(0)} KB`
                : h('span', { dataset: { testid: 'storage-error-text' }, style: { color: 'var(--bad)' } }, storageStatus.lastError || '浏览器禁止写入本地存储'),
              h('br'),
              `三重保存：浏览器本地存储${storageStatus.ok ? ' ✓' : '（受限）'} · IndexedDB 镜像（${idbText}）${hasNativeStateBridge() ? ' · APK 原生文件镜像（' + nativeText + '）' : ''}`
            ),
            h('div', { class: 'form-help mt8', style: { lineHeight: '1.7' } },
              '记录保存在当前入口的浏览器本地：同一浏览器不同标签页会自动合并进度。换设备、换浏览器或清除网站数据不会自动同步；内嵌预览窗口的存储可能与独立浏览器相互隔离，建议定期导出备份用于跨设备/换入口恢复。'),
            h('div', { class: 'flex mt12', style: { flexWrap: 'wrap' } },
              h('button', { type: 'button', class: 'btn btn-gold btn-sm', dataset: { testid: 'export-study-backup-btn' }, onClick: exportFullBackupNow }, '导出学习备份'),
              h('button', { type: 'button', class: 'btn btn-sm', dataset: { testid: 'restore-study-backup-btn' }, onClick: openRestoreBackupPicker }, '从备份恢复'),
              !storageStatus.ok ? h('button', { type: 'button', class: 'btn btn-sm', onClick: () => { saveState(true, { immediateMirror: true }); draw(); if (onExternalStateSync) onExternalStateSync(); } }, '重试本地保存') : null
            )
          ));

          // 2. 今日学习概览
          const tk = todayKey();
          const day = state.daily[tk] || { reviews: 0, newKeys: [], ratings: {} };
          const r1 = (day.ratings && day.ratings[1]) || 0;
          const r2 = (day.ratings && day.ratings[2]) || 0;
          const r3 = (day.ratings && day.ratings[3]) || 0;
          let totalReviewsAll = 0;
          for (const k of Object.keys(state.progress)) {
            const sk = (state.progress[k] && state.progress[k].skills) || {};
            for (const m of MODES) totalReviewsAll += (sk[m.key] && sk[m.key].reviews) || 0;
          }

          root.appendChild(h('div', { class: 'sec-box', dataset: { testid: 'today-summary' } },
            h('div', { class: 'sec-title' }, `今日学习（${tk}）`),
            h('div', { class: 'stat-trio', style: { marginBottom: '8px' } },
              h('div', { class: 'stat-item' }, h('div', { class: 'stat-num serif' }, String(day.reviews || 0)), h('div', { class: 'dim', style: { fontSize: '12px' } }, '今日练习次数')),
              h('div', { class: 'stat-item' }, h('div', { class: 'stat-num serif' }, String((day.newKeys || []).length)), h('div', { class: 'dim', style: { fontSize: '12px' } }, '今日新学词')),
              h('div', { class: 'stat-item' }, h('div', { class: 'stat-num serif' }, String(Object.keys(state.progress).length)), h('div', { class: 'dim', style: { fontSize: '12px' } }, '累计练过单词'))
            ),
            h('div', { style: { fontSize: '13px' } },
              h('span', { style: { color: 'var(--ok)' } }, `认识 ${r3}`), ' · ',
              h('span', { style: { color: 'var(--warn)' } }, `模糊 ${r2}`), ' · ',
              h('span', { style: { color: 'var(--bad)' } }, `不认识 ${r1}`)
            ),
            h('div', { class: 'dim mt8', style: { fontSize: '12.5px' } }, `累计各能力评分共 ${totalReviewsAll} 次`)
          ));

          // 3. 最近 14 天记录
          const dailyRows = [];
          for (let i = 0; i < 14; i++) {
            const d = new Date(Date.now() - i * 86400000);
            const p = n => String(n).padStart(2, '0');
            const k = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
            const rec = state.daily[k];
            if (rec && ((rec.reviews || 0) > 0 || (rec.newKeys || []).length > 0)) {
              const label = i === 0 ? `今天 ${k.slice(5)}` : i === 1 ? `昨天 ${k.slice(5)}` : k.slice(5);
              dailyRows.push(h('tr', null,
                h('td', { style: { padding: '5px 4px', whiteSpace: 'nowrap' } }, label),
                h('td', { style: { padding: '5px 4px', whiteSpace: 'nowrap' } }, String(rec.reviews || 0)),
                h('td', { style: { padding: '5px 4px', whiteSpace: 'nowrap' } }, String((rec.newKeys || []).length)),
                h('td', { style: { padding: '5px 4px', whiteSpace: 'nowrap' }, class: 'dim' }, `${(rec.ratings && rec.ratings[3]) || 0}/${(rec.ratings && rec.ratings[2]) || 0}/${(rec.ratings && rec.ratings[1]) || 0}`)
              ));
            }
          }

          root.appendChild(h('div', { class: 'sec-box', dataset: { testid: 'daily-record-list' } },
            h('div', { class: 'sec-title' }, '近 14 天有练习的日期'),
            dailyRows.length
              ? h('div', null,
                  h('div', { class: 'table-wrap' }, h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' } },
                    h('thead', null, h('tr', { class: 'dim', style: { textAlign: 'left' } },
                      h('th', { style: { padding: '4px', fontWeight: 500, whiteSpace: 'nowrap' } }, '日期'),
                      h('th', { style: { padding: '4px', fontWeight: 500, whiteSpace: 'nowrap' } }, '次数'),
                      h('th', { style: { padding: '4px', fontWeight: 500, whiteSpace: 'nowrap' } }, '新词'),
                      h('th', { style: { padding: '4px', fontWeight: 500, whiteSpace: 'nowrap' } }, '认/糊/否'))),
                    h('tbody', null, dailyRows))),
                  h('div', { class: 'dim mt8', style: { fontSize: '11.5px' } }, '「认/糊/否」依次为：认识 / 模糊 / 不认识 的次数'))
              : h('div', { class: 'dim', style: { fontSize: '12.5px' } }, '近 14 天还没有练习记录，今天练几题后这里就会显示。')
          ));

          // 4. 最近 40 条评分明细
          const recent = state.recentReviews.slice(-40).reverse();
          const listChildren = recent.length ? recent.map((r, idx) => {
            const wObj = store.byKey.get(r.key);
            const modeObj = MODE_MAP[r.mode];
            const sk = state.progress[r.key] && state.progress[r.key].skills && state.progress[r.key].skills[r.mode];
            const mastery = sk && typeof sk.mastery === 'number' ? Math.round(sk.mastery) : null;
            const rColor = r.rating === 3 ? 'var(--ok)' : r.rating === 2 ? 'var(--warn)' : 'var(--bad)';
            const rText = r.rating === 3 ? '认识' : r.rating === 2 ? '模糊' : '不认识';
            const dt = new Date(r.at);
            const p2 = n => String(n).padStart(2, '0');
            const timeLabel = (r.at && new Date(r.at).toDateString() === new Date().toDateString())
              ? fmtTime(r.at)
              : `${p2(dt.getMonth() + 1)}-${p2(dt.getDate())} ${fmtTime(r.at).slice(0, 5)}`;
            return h('div', {
              class: 'record-review-item',
              dataset: { testid: 'recent-review-item' },
              style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', padding: '7px 4px', borderBottom: idx < recent.length - 1 ? '1px solid rgba(160,175,220,0.12)' : 'none', fontSize: '12.5px' },
            },
              h('span', { class: 'dim', style: { minWidth: '62px', fontVariantNumeric: 'tabular-nums' } }, timeLabel || ''),
              h('button', {
                type: 'button', class: 'btn-link serif',
                dataset: { testid: 'record-word-link', word: r.key },
                style: { background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: '15px', color: 'var(--gold)', textDecoration: 'none' },
                title: '查看单词详情',
                onClick: () => openWordDetail(r.key),
              }, (wObj && wObj.w) || r.key),
              h('span', { class: 'dim' }, modeObj ? modeObj.short : r.mode),
              h('span', { style: { color: rColor, fontWeight: 600 } }, rText),
              mastery !== null ? h('span', { class: 'dim', style: { marginLeft: 'auto', fontSize: '11.5px' } }, `熟练度 ${mastery}%`) : null
            );
          }) : [h('div', { class: 'dim', style: { fontSize: '12.5px' } }, '还没有评分明细。在练习页完成一道题并选择评级后，会立即记录在这里。')];

          root.appendChild(h('div', { class: 'sec-box', dataset: { testid: 'recent-review-list' } },
            h('div', { class: 'flex between' },
              h('div', { class: 'sec-title', style: { margin: 0 } }, `最近评分明细（显示最新 ${recent.length} 条，最多留存 500 条）`),
              h('button', { type: 'button', class: 'btn btn-sm', onClick: draw }, '刷新')
            ),
            h('div', { class: 'mt8' }, listChildren)
          ));
        }

        draw();
      },
    });
  }

  /* ============================ Settings Modal ============================ */
  function openSettings(initialTab) {
    let tab = initialTab || 'study';
    U.openModal({
      title: '设置', size: 'lg',
      render(body) {
        function draw() {
          clearEl(body);
          const panes = {
            study: renderStudyPane(),
            ai: renderAIPane(),
            data: renderDataPane(),
            about: renderAboutPane(),
          };
          const nav = h('div', { class: 'settings-nav' });
          [['study', '学习与发音'], ['ai', 'AI 接口'], ['data', '数据与备份'], ['about', '关于与许可']].forEach(([id, label]) => {
            nav.appendChild(h('button', { type: 'button', class: tab === id ? 'active' : '', dataset: { testid: 'settings-tab-' + id }, onClick: () => { tab = id; draw(); } }, label));
          });
          body.appendChild(h('div', { class: 'settings-layout' }, nav, h('div', null, panes[tab] || panes.study)));
        }
        draw();
      },
      onClose() { saveState(true); },
    });
  }

  function bindNumberSetting(label, value, min, max, help, onCommit) {
    const inp = h('input', { type: 'number', min, max, value });
    inp.addEventListener('change', () => {
      const v = Math.round(Core.clamp(inp.value, min, max));
      inp.value = v;
      onCommit(v);
      saveState();
      toast('设置已保存');
    });
    return h('div', { class: 'sec-box' }, h('div', { class: 'form-label' }, label), h('div', { class: 'mt8', style: { maxWidth: '160px' } }, inp), help ? h('div', { class: 'form-help mt8' }, help) : null);
  }

  function renderStudyPane() {
    const wrap = h('div', { class: 'settings-pane' });

    wrap.appendChild(h('div', { class: 'form-grid' },
      bindNumberSetting('每组练习题量（题）', state.settings.goal, 5, 200, '建议 20–50 题一组，练完随时可再来一组。', v => { state.settings.goal = v; P.goal = v; }),
      bindNumberSetting('每日新词上限（词）', state.settings.newPerDayLimit, 0, 300, '设为 0 表示只复习旧词；已学单词的未练能力不受此上限影响。', v => { state.settings.newPerDayLimit = v; })
    ));

    // 记忆保留率 slider
    const retVal = h('span', { class: 'serif', style: { marginLeft: '10px' } }, Math.round(state.settings.requestRetention * 100) + '%');
    const retRange = h('input', { type: 'range', min: '0.8', max: '0.95', step: '0.01', value: state.settings.requestRetention, onInput: (e) => {
      state.settings.requestRetention = Number(e.target.value);
      retVal.textContent = Math.round(state.settings.requestRetention * 100) + '%';
      saveState();
    } });
    wrap.appendChild(h('div', { class: 'sec-box' },
      h('div', { class: 'form-label' }, 'FSRS 期望记忆保留率（推荐 90%）', retVal),
      h('div', { class: 'mt8' }, retRange),
      h('div', { class: 'form-help' }, '使用 Open Spaced Repetition 官方 ts-fsrs 模型自动安排每个单词、每项能力的复习间隔。保留率调得越高，复习越频繁。')
    ));

    // 默认词库 & 水平标签
    const libSel = h('select', { onChange: (e) => { state.settings.defaultLibrary = e.target.value; P.library = e.target.value; P.pinnedKeys = null; saveState(); } },
      [['ky', '考研词汇'], ['cet4', '四级词汇'], ['cet6', '六级词汇'], ['all', '全部考试词库'], ['weak', '生词强化'], ['fav', '收藏词汇']].map(([v, l]) => h('option', { value: v, selected: state.settings.defaultLibrary === v }, l))
    );
    const lvSel = h('select', { onChange: (e) => { state.settings.levelLabel = e.target.value; saveState(); } },
      ['四级', '六级', '考研'].map(l => h('option', { value: l, selected: state.settings.levelLabel === l }, l))
    );
    wrap.appendChild(h('div', { class: 'form-grid' },
      h('div', { class: 'sec-box form-field' }, h('label', { class: 'form-label' }, '默认练习词库'), libSel),
      h('div', { class: 'sec-box form-field' }, h('label', { class: 'form-label' }, 'AI 生成例句的目标词汇水平'), lvSel)
    ));

    // 发音设置
    const accSel = h('select', { onChange: (e) => { state.settings.accent = e.target.value; saveState(); } },
      h('option', { value: 'us', selected: state.settings.accent === 'us' }, '美音 (en-US)'),
      h('option', { value: 'uk', selected: state.settings.accent === 'uk' }, '英音 (en-GB)')
    );
    const voiceSel = h('select', { onChange: (e) => { state.settings.voicePref = e.target.value; saveState(); } },
      h('option', { value: 'online', selected: state.settings.voicePref !== 'local' }, '优先在线真人发音，失败自动回退本地语音（推荐）'),
      h('option', { value: 'local', selected: state.settings.voicePref === 'local' }, '仅使用浏览器本地语音（完全离线可用）')
    );
    const rateVal = h('span', { class: 'serif', style: { marginLeft: '8px' } }, state.settings.speechRate.toFixed(2) + 'x');
    const rateRange = h('input', { type: 'range', min: '0.6', max: '1.2', step: '0.04', value: state.settings.speechRate, onInput: (e) => { state.settings.speechRate = Number(e.target.value); rateVal.textContent = state.settings.speechRate.toFixed(2) + 'x'; saveState(); } });
    wrap.appendChild(h('div', { class: 'form-grid' },
      h('div', { class: 'sec-box form-field' }, h('label', { class: 'form-label' }, '发音口音'), accSel),
      h('div', { class: 'sec-box form-field' }, h('label', { class: 'form-label' }, '语速', rateVal), rateRange),
      h('div', { class: 'sec-box form-field full' }, h('label', { class: 'form-label' }, '发音来源'), voiceSel)
    ));

    const autoCb = h('input', { type: 'checkbox', checked: state.settings.autoPlay, onChange: (e) => { state.settings.autoPlay = e.target.checked; saveState(); } });
    const soundCb = h('input', { type: 'checkbox', checked: state.settings.sound, onChange: (e) => { state.settings.sound = e.target.checked; saveState(); if (e.target.checked) U.chime(3, true); } });
    wrap.appendChild(h('div', { class: 'sec-box flex', style: { gap: '26px' } },
      h('label', { class: 'checkbox-row' }, autoCb, '进入听音 / 听写题时自动播放发音'),
      h('label', { class: 'checkbox-row' }, soundCb, '轻柔风铃评分提示音（合成音效，无外部音频）')
    ));
    return wrap;
  }

  function renderAIPane() {
    const wrap = h('div', { class: 'settings-pane' });
    wrap.appendChild(h('div', { class: 'dim', style: { fontSize: '13px' } },
      'AI 只在你主动点击时，就地完成三件事：生成例句、批改句子、解释疑问。没有独立聊天页。兼容所有 OpenAI Chat Completions 格式的服务商。'));

    const provSel = h('select', null, Core.AI_PROVIDERS.map(p => h('option', { value: p.id, selected: state.settings.aiProvider === p.id }, p.name)));
    const baseIn = h('input', { type: 'text', value: state.settings.aiBaseUrl || '', placeholder: '例如：https://api.deepseek.com/v1' });
    const modelIn = h('input', { type: 'text', value: state.settings.aiModel || '', placeholder: '例如：deepseek-chat' });
    const keyIn = h('input', { type: 'password', value: AIClient.runtimeKey || '', placeholder: '粘贴你的 API Key（sk-...）', autocomplete: 'off', dataset: { testid: 'ai-key-input' } });
    const showCb = h('input', { type: 'checkbox', onChange: () => { keyIn.type = showCb.checked ? 'text' : 'password'; } });

    provSel.addEventListener('change', () => {
      const p = Core.AI_PROVIDERS.find(x => x.id === provSel.value);
      if (p && p.id !== 'custom') { baseIn.value = p.baseUrl; modelIn.value = p.model; }
      else if (p && p.id === 'custom') { baseIn.value = ''; modelIn.value = ''; }
      saveAIFields();
    });

    const sessionOnlyCb = h('input', { type: 'checkbox', checked: state.settings.sessionOnlyKey !== false });

    function saveAIFields() {
      state.settings.aiProvider = provSel.value;
      state.settings.aiBaseUrl = baseIn.value.trim();
      state.settings.aiModel = modelIn.value.trim();
      state.settings.sessionOnlyKey = sessionOnlyCb.checked;
      AIClient.runtimeKey = keyIn.value.trim();
      if (sessionOnlyCb.checked) delete state.settings.aiKey;
      else state.settings.aiKey = AIClient.runtimeKey;
      saveState();
    }
    [baseIn, modelIn, keyIn].forEach(el => el.addEventListener('change', saveAIFields));
    sessionOnlyCb.addEventListener('change', saveAIFields);

    const testOut = h('div', { class: 'mt12' });
    const testBtn = h('button', { class: 'btn btn-gold', dataset: { testid: 'ai-test-btn' }, onClick: () => {
      saveAIFields();
      testOut.innerHTML = '';
      testOut.appendChild(h('div', { class: 'ai-loading' }, h('div', { class: 'spinner' }), h('span', null, '正在发送测试请求…')));
      AIClient.call('ask', { word: { w: 'test', tr: ['v. 测试'] }, question: '请只回复两个字：正常（用 JSON 的 answer 字段返回）。' }, { settings: state.settings, timeoutMs: 30000 }).then(r => {
        clearEl(testOut);
        testOut.appendChild(h('div', { class: 'comp-check ok' }, h('div', null, h('div', { class: 'comp-check-title' }, '✓ 连接成功！AI 可以正常使用'), h('div', { class: 'dim', style: { fontSize: '12.5px' } }, '模型回复：' + (r.answer || JSON.stringify(r)).slice(0, 80)))));
      }).catch(e => {
        clearEl(testOut);
        testOut.appendChild(h('div', { class: 'ai-error' }, e.message || String(e)));
      });
    } }, '保存并测试连接');

    wrap.appendChild(h('div', { class: 'form-grid' },
      h('div', { class: 'form-field full' }, h('label', { class: 'form-label' }, '服务商预设（选择后自动填入地址与推荐模型）'), provSel),
      h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, 'Base URL（OpenAI 兼容接口根地址）'), baseIn),
      h('div', { class: 'form-field' }, h('label', { class: 'form-label' }, '模型名称 Model ID'), modelIn),
      h('div', { class: 'form-field full' },
        h('label', { class: 'form-label' }, 'API Key'),
        h('div', { class: 'flex', style: { flexWrap: 'nowrap' } }, keyIn, h('label', { class: 'checkbox-row', style: { fontSize: '12px', whiteSpace: 'nowrap' } }, showCb, '显示'))
      )
    ));
    wrap.appendChild(h('div', { class: 'sec-box' },
      h('label', { class: 'checkbox-row' }, sessionOnlyCb, '仅本次会话有效（推荐）：关闭或刷新页面后需重新输入，绝不写入浏览器存储'),
      h('div', { class: 'form-help mt8' }, '取消勾选后，Key 将保存在本机 localStorage 以便下次直接使用；请只在个人私人电脑上这样做。无论是否勾选，导出的备份文件默认都不含 API Key。')
    ));
    wrap.appendChild(h('div', { class: 'flex' }, testBtn, h('button', { class: 'btn btn-sm', onClick: () => { keyIn.value = ''; AIClient.runtimeKey = ''; delete state.settings.aiKey; saveState(true); toast('已清除内存中的 API Key'); } }, '清除当前 Key')));
    wrap.appendChild(testOut);

    wrap.appendChild(h('div', { class: 'sec-box' },
      h('div', { class: 'sec-title' }, '遇到「跨域 CORS」错误怎么办？'),
      h('div', { class: 'form-help' },
        '部分服务商不允许浏览器网页直接请求接口。项目自带了一个纯 Python 标准库本地转发小代理（无需安装第三方库）：在文件夹 ',
        h('span', { class: 'serif', style: { color: 'var(--crystal)' } }, 'scripts/'),
        ' 下运行 ',
        h('span', { class: 'serif', style: { color: 'var(--crystal)' } }, 'python ai_proxy.py --upstream https://api.deepseek.com/v1 --key 你的Key'),
        ' ，然后在上方选择「本地代理」预设（或把 Base URL 填为 http://127.0.0.1:8787/v1，Key 填 local）即可。')
    ));
    return wrap;
  }

  function renderDataPane() {
    const wrap = h('div', { class: 'settings-pane' });
    let bytes = 0;
    try { bytes = (localStorage.getItem(LS_KEY) || '').length; } catch (e) {}
    wrap.appendChild(h('div', { class: 'sec-box' },
      h('div', { class: 'sec-title' }, '本地数据概况'),
      h('div', { class: 'dim', style: { fontSize: '13.5px', lineHeight: '1.8' } },
        `内置考试词库：${rawVocab.length} 词（四/六/考研去重并集）`, h('br'),
        `有学习记录的单词：${Object.keys(state.progress).length} 个 · 收藏：${state.favorites.length} 个`, h('br'),
        `自定义新增词条：${Object.keys(state.customWords).length} 个 · 自定义词表：${state.customLists.length} 个`, h('br'),
        `已隐藏词条：${state.hidden.length} 个 · 浏览器本地存储占用：约 ${(bytes * 2 / 1024).toFixed(0)} KB`, h('br'),
        storageStatus.ok
          ? h('span', { style: { color: 'var(--ok)' } }, '✓ 本地自动保存正常（评分立即落盘 + IndexedDB 备用镜像）')
          : h('span', { dataset: { testid: 'data-pane-storage-warn' }, style: { color: 'var(--bad)' } }, '⚠ 本地自动保存受限：' + storageStatus.lastError))
    ));

    wrap.appendChild(h('div', { class: 'flex', style: { flexWrap: 'wrap' } },
      h('button', { class: 'btn btn-gold', onClick: () => openImportModal('export') }, '打开导入 / 导出与备份窗口'),
      h('button', { class: 'btn', dataset: { testid: 'data-pane-study-record-btn' }, onClick: () => openStudyRecordModal() }, '查看学习记录与存储状态'),
      state.hidden.length ? h('button', { class: 'btn', onClick: () => { state.hidden = []; saveState(); rebuildStore(); toast('已恢复所有隐藏的内置词条'); } }, `恢复 ${state.hidden.length} 个隐藏词`) : null
    ));

    wrap.appendChild(h('div', { class: 'sec-box' },
      h('div', { class: 'sec-title' }, '重置练习记录'),
      h('div', { class: 'form-help mb12' }, '清空 FSRS 记忆排程与熟练度数据，但保留自定义词表、收藏和词条修改。此操作不可撤销（建议先导出备份）。'),
      h('button', { class: 'btn btn-danger', dataset: { testid: 'reset-progress-btn' }, onClick: async () => {
        const ok = await U.confirmDialog('确认清空所有练习进度？', '所有单词各项能力的熟练度、复习日期记录都会归零，下次练习将全部视为新词。此操作不可撤销！', '确认清空进度', true);
        if (!ok) return;
        state.progress = {}; state.daily = {}; state.recentReviews = [];
        state.sessionSnap = null;
        state._resetAt = Date.now();
        saveState(true, { replace: true, immediateMirror: true });
        startSession(true, { keepSnap: true });
        if (onExternalStateSync) onExternalStateSync();
        toast('练习进度已清空');
      } }, '清空练习进度')
    ));
    return wrap;
  }

  function renderAboutPane() {
    return h('div', { class: 'settings-pane' },
      h('div', { class: 'sec-box' },
        h('div', { class: 'sec-title' }, '设计原则'),
        h('div', { class: 'dim', style: { fontSize: '13px', lineHeight: '1.75' } },
          '只有两个页面：练习页与词库页。设置、词条详情、导入导出都只是弹窗；AI 只做生成例句、批改句子、解释疑问三件事，就地调用。没有注册登录、打卡、等级、成就、排行榜或独立统计页。')
      ),
      h('div', { class: 'sec-box' },
        h('div', { class: 'sec-title' }, '词库与算法资料来源'),
        h('div', { class: 'dim', style: { fontSize: '12.5px', lineHeight: '1.8' } },
          '• 考试词表主干与词形标签：ECDICT（MIT License，四级 / 六级 / 考研标签词表去重合并；词族派生关系、词根词缀构词与派生扩展词亦基于 ECDICT 离线整理）。', h('br'),
          '• 精简释义、音标、搭配、真题与双语例句、词族与辨析参考：公开网络词典接口（有道词典公开 JSON），仅限个人学习使用，请勿将词库数据单独打包公开分发或商用。', h('br'),
          '• 部分兜底中英句对：Tatoeba（CC BY 2.0 FR，句后标注来源与链接，版权归属原作者与译者）。', h('br'),
          '• 场景串词：离线模式由内置「语义角色槽位 + 词形变化 + 桥接句」模板即时生成；联网 AI 润色仅复用「生成例句」通道。', h('br'),
          '• 记忆调度算法：Open Spaced Repetition 官方 ts-fsrs v5.4.2（MIT License，FSRS 记忆模型；评分「不认识/模糊/认识」分别映射 Again/Hard/Good）。', h('br'),
          '• 发音：优先调用在线词典发音接口，失败或离线时自动回退到浏览器内置 Web Speech 语音合成；不打包第三方音频。')
      ),
      h('div', { class: 'sec-box' },
        h('div', { class: 'sec-title' }, '视觉风格说明'),
        h('div', { class: 'dim', style: { fontSize: '12.5px', lineHeight: '1.8' } },
          '视觉语言汲取 Final Fantasy 系列原画的水彩薄染、精细墨线、留白与水晶光泽意象，结合经典菜单的深夜蓝渐变面板、银白双细线、菱形光标与衬线英文标题。所有背景卷轴画均由本项目原创 AI 生成绘制，界面图标、纹章与音效全部由代码原创绘制与合成，未使用任何官方原画扫描、角色立绘、Logo 或游戏音频素材。')
      )
    );
  }

  /* ============================ Shortcuts Modal ============================ */
  function openShortcutsModal() {
    U.openModal({
      title: '键盘快捷键', size: 'sm',
      render(body) {
        const rows = [
          ['空格', '显示答案；已显示答案时按推荐评级继续（输入框内正常输入空格）'],
          ['1 / 2 / 3', '不认识 / 模糊 / 认识（不聚焦输入框时随时可评）'],
          ['Enter', '输入题：先核对答案并给出建议评级，再按一次确认进入下一题'],
          ['P', '播放当前单词发音（Shift+P 慢速播放）'],
          ['L', '朗读当前词的第一条例句'],
          ['?', '打开快捷键帮助'],
          ['Esc', '关闭弹窗 / 收起下拉菜单'],
          ['/', '在词库页聚焦搜索框'],
        ];
        body.appendChild(h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '13px' } },
          h('tbody', null, rows.map(([k, d]) => h('tr', null,
            h('td', { style: { padding: '7px 6px', width: '90px', whiteSpace: 'nowrap' } }, h('kbd', null, k)),
            h('td', { style: { padding: '7px 6px' }, class: 'dim' }, d)
          )))
        ));
      },
    });
  }

  /* ============================ Global Keyboard Shortcuts ============================ */
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.ff-select.open, .mode-pop.open').forEach(n => n.classList.remove('open'));
      if (U.closeTopModal()) { e.preventDefault(); return; }
      return;
    }
    if (U.isModalOpen()) return;
    const target = e.target;
    const inEditable = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
    const activeBtn = target && target.tagName === 'BUTTON';

    if (currentRoute === 'vocab') {
      if (e.key === '/' && !inEditable) {
        e.preventDefault();
        const inp = document.querySelector('[data-testid="search-input"]');
        if (inp) inp.focus();
      }
      return;
    }

    if (currentRoute !== 'practice') return;

    if (inEditable) {
      // 输入框里 Enter 由各输入框自己的监听处理；若是 AI 结果已展示且无草稿输入框，交给默认行为
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const item = P.queue[P.idx];

    if (e.key === '1' || e.key === '2' || e.key === '3') {
      e.preventDefault();
      if (item) rateCurrent(Number(e.key));
      return;
    }
    if (e.key === ' ') {
      if (activeBtn) return; // 让聚焦按钮原生触发
      e.preventDefault();
      if (!item) return;
      if (!P.revealed) revealCurrent(false);
      else confirmRecommended();
      return;
    }
    if (e.key === 'Enter' && !activeBtn) {
      e.preventDefault();
      if (!item) return;
      if (P.revealed) confirmRecommended();
      else revealCurrent(false);
      return;
    }
    if (e.key === 'p' || e.key === 'P') {
      if (!item) return;
      e.preventDefault();
      const w = store.byKey.get(item.key);
      if (!w) return;
      const slow = e.shiftKey;
      if ((item.mode === 'sentListen' || item.mode === 'produce') && !P.revealed && item.sentence) AudioEngine.speak(item.sentence.en, speakOpts({ slow }));
      else AudioEngine.speak(w.w, speakOpts({ slow }));
      return;
    }
    if (e.key === 'l' || e.key === 'L') {
      if (!item) return;
      e.preventDefault();
      const w = store.byKey.get(item.key);
      const text = (w && w.e && w.e[0] && w.e[0].en) || (w && w.w) || '';
      AudioEngine.speak(text, speakOpts());
      return;
    }
    if (e.key === '?') {
      e.preventDefault();
      openShortcutsModal();
    }
  });

  // 自定义事件：给练习页「专练」入口等场景使用的稳定接口
  window.TrainerApp = {
    openSettings,
    openWordDetail,
    openScenePassageModal,
    openAnchorModal,
    openStudyRecord: openStudyRecordModal,
    getRelationIndex: () => REL,
    getState: () => state,
    store,
    pinAndPractice(keysSet, label) {
      pinAndPractice(keysSet, label || `自选 ${keysSet.size} 词`, null);
    },
  };

  /* Fix removedCustomTags merge support in rebuildStore done above */
  initShell();
  onRouteChange();
  recoverFromMirrorsIfNeeded();
})();
