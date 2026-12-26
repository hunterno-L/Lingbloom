/* ==========================================================================
 * ui-kit.js — DOM 构建、图标、音频引擎、AI 接口客户端、弹窗与 Toast
 * 全部内容渲染均通过 textContent / createTextNode 安全构造，避免任何 XSS。
 * ========================================================================== */
(function (global) {
  'use strict';

  const ICONS = {
    gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.35a1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.63 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.65 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.63a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.51 1.7 1.7 0 0 0 1.88-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.37 9a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z"/></svg>',
    speaker: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
    moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
    sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17V3M6 9l6-6 6 6"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v14M6 11l6 6 6-6"/><path d="M4 19h16"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    sparkle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z"/><path d="M19 3v4M17 5h4"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7 4 20 12 7 20 7 4"/></svg>',
    slow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9 2h6"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>',
  };

  function icon(name) {
    const span = document.createElement('span');
    span.className = 'inline-icon';
    span.style.display = 'inline-flex';
    span.style.alignItems = 'center';
    span.innerHTML = ICONS[name] || '';
    return span;
  }

  function h(tag, props) {
    const el = document.createElement(tag);
    if (props) {
      for (const k of Object.keys(props)) {
        const v = props[k];
        if (v == null || v === false) continue;
        if (k === 'class' || k === 'className') el.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k === 'dataset' && typeof v === 'object') {
          for (const dk of Object.keys(v)) el.dataset[dk] = v[dk];
        } else if (/^on[A-Z]/.test(k) && typeof v === 'function') {
          el.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === 'value') el.value = v;
        else if (k === 'checked') el.checked = !!v;
        else if (k === 'disabled') el.disabled = !!v;
        else if (k === 'selected') el.selected = !!v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'htmlFor') el.htmlFor = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (let i = 2; i < arguments.length; i++) appendKid(el, arguments[i]);
    return el;
  }

  function appendKid(el, kid) {
    if (kid == null || kid === false || kid === true) return;
    if (Array.isArray(kid)) { for (const k of kid) appendKid(el, k); return; }
    if (kid instanceof Node) el.appendChild(kid);
    else el.appendChild(document.createTextNode(String(kid)));
  }

  function clearEl(el) { while (el && el.firstChild) el.removeChild(el.firstChild); }

  /* ---------------- Toast ---------------- */
  let toastWrap = null;
  function toast(msg, duration) {
    if (!toastWrap) {
      toastWrap = h('div', { class: 'toast-wrap', 'aria-live': 'polite' });
      document.body.appendChild(toastWrap);
    }
    const t = h('div', { class: 'toast' }, msg);
    toastWrap.appendChild(t);
    setTimeout(() => {
      t.style.transition = 'opacity 0.25s ease';
      t.style.opacity = '0';
      setTimeout(() => t.remove(), 260);
    }, duration || 2400);
  }

  /* ---------------- Modal manager (stack, never routes) ---------------- */
  const modalStack = [];
  function openModal(opts) {
    opts = opts || {};
    const box = h('div', { class: 'modal ff-panel ' + (opts.size === 'lg' ? 'modal-lg' : opts.size === 'sm' ? 'modal-sm' : '') , role: 'dialog', 'aria-modal': 'true' });
    const head = h('div', { class: 'modal-head' },
      h('div', { class: 'modal-title' }, opts.icon ? icon(opts.icon) : null, opts.title || ''),
      h('button', { class: 'icon-btn sm', title: '关闭 (Esc)', 'aria-label': '关闭', 'data-testid': 'modal-close', onClick: () => closeModal(handle) }, icon('close'))
    );
    const body = h('div', { class: 'modal-body' });
    box.appendChild(head);
    box.appendChild(body);
    const backdrop = h('div', {
      class: 'modal-backdrop',
      onMouseDown: (e) => { if (e.target === backdrop && opts.dismissable !== false) closeModal(handle); },
    }, box);
    const prevFocus = document.activeElement;
    document.body.appendChild(backdrop);
    document.body.style.overflow = 'hidden';
    const handle = {
      backdrop, box, body, head,
      prevFocus,
      setTitle(nodeOrStr) { clearEl(head.firstChild); appendKid(head.firstChild, opts.icon ? icon(opts.icon) : null); appendKid(head.firstChild, nodeOrStr); },
      onClose: opts.onClose || null,
      refreshTitleExtra(node) {
        const t = head.querySelector('.modal-title');
        if (t) appendKid(t, node);
      },
      close() { closeModal(handle); },
    };
    modalStack.push(handle);
    if (opts.render) opts.render(body, handle);
    handle._focusTimer = setTimeout(() => {
      if (!document.contains(box) || opts.autoFocus === false) return;
      if (box.contains(document.activeElement)) return; // 焦点已进入弹窗内时不抢焦点
      const f = body.querySelector('input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea') || box.querySelector('input:not([type=hidden]), textarea, button.btn');
      if (f) try { f.focus(); } catch (e) {}
    }, 40);
    return handle;
  }

  function closeModal(handle) {
    const idx = handle ? modalStack.indexOf(handle) : modalStack.length - 1;
    if (idx < 0) return;
    const m = modalStack[idx];
    if (m._focusTimer) { clearTimeout(m._focusTimer); m._focusTimer = null; }
    modalStack.splice(idx, 1);
    m.backdrop.remove();
    if (!modalStack.length) document.body.style.overflow = '';
    try { if (m.onClose) m.onClose(); } catch (e) {}
    try { if (m.prevFocus && document.contains(m.prevFocus)) m.prevFocus.focus(); } catch (e) {}
  }

  function isModalOpen() { return modalStack.length > 0; }
  function closeTopModal() { if (modalStack.length) { closeModal(); return true; } return false; }

  function confirmDialog(title, message, okLabel, danger) {
    return new Promise(resolve => {
      openModal({
        title, size: 'sm', dismissable: false,
        render(body, mh) {
          appendKid(body, h('div', { class: 'dim', style: { lineHeight: '1.7' } }, message));
          appendKid(body, h('div', { class: 'flex mt20', style: { justifyContent: 'flex-end' } },
            h('button', { class: 'btn', onClick: () => { resolve(false); mh.close(); } }, '取消'),
            h('button', { class: 'btn ' + (danger ? 'btn-danger' : 'btn-gold'), 'data-testid': 'confirm-ok', onClick: () => { resolve(true); mh.close(); } }, okLabel || '确定')
          ));
        },
        onClose() { resolve(false); },
      });
    });
  }

  /* ---------------- Download helper ---------------- */
  function downloadFile(filename, content, mime) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 500);
  }

  /* ---------------- Rich text (AI answers) without innerHTML ---------------- */
  function appendInlineRich(parent, line) {
    const parts = String(line).split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    for (const p of parts) {
      if (!p) continue;
      if (p.startsWith('**') && p.endsWith('**')) parent.appendChild(h('strong', null, p.slice(2, -2)));
      else if (p.startsWith('`') && p.endsWith('`')) parent.appendChild(h('span', { class: 'serif', style: { color: 'var(--crystal)' } }, p.slice(1, -1)));
      else parent.appendChild(document.createTextNode(p));
    }
  }

  function renderAIText(text) {
    const box = h('div', { class: 'ai-answer-text' });
    const lines = String(text || '').split(/\r?\n/);
    let ul = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) { ul = null; continue; }
      if (/^([-*•]|\d+[.、])\s+/.test(line)) {
        if (!ul) { ul = h('ul'); box.appendChild(ul); }
        const li = h('li');
        appendInlineRich(li, line.replace(/^([-*•]|\d+[.、])\s+/, ''));
        ul.appendChild(li);
      } else {
        ul = null;
        const p = h('p');
        appendInlineRich(p, line);
        box.appendChild(p);
      }
    }
    return box;
  }

  /* ---------------- Highlight target word inside sentence (safe DOM) ---------------- */
  function highlightTarget(sentence, word) {
    const text = String(sentence || '');
    const w = String(word || '').trim();
    if (!text || !w) return [text];
    const base = w.toLowerCase();
    let re = null;
    try {
      if (/^[a-z][a-z-]*$/.test(base)) {
        const esc = base.replace(/-/g, '\\-');
        const stems = new Set([esc]);
        if (base.endsWith('e')) stems.add(esc.slice(0, -1) + '(?:e|d|es|ed|ing)?');
        stems.add(esc + '(?:s|es|d|ed|ing)?');
        const alt = Array.from(stems).join('|');
        re = new RegExp('\\b(' + alt + ')\\b', 'i');
      } else {
        re = new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      }
    } catch (e) { re = null; }
    const m = re ? re.exec(text) : null;
    if (!m) return [text];
    return [text.slice(0, m.index), h('em', null, m[0]), text.slice(m.index + m[0].length)];
  }

  /* ---------------- Web Audio gentle chimes ---------------- */
  let audioCtx = null;
  function chime(kind, enabled) {
    if (!enabled) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const now = audioCtx.currentTime;
      const notes = kind === 3 ? [880, 1318.5] : (kind === 2 ? [659.25] : [440]);
      notes.forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + i * 0.06);
        gain.gain.setValueAtTime(0.0001, now + i * 0.06);
        gain.gain.exponentialRampToValueAtTime(0.06, now + i * 0.06 + 0.018);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.06 + 0.55);
        osc.connect(gain); gain.connect(audioCtx.destination);
        osc.start(now + i * 0.06);
        osc.stop(now + i * 0.06 + 0.6);
      });
    } catch (e) {}
  }

  /* ---------------- Pronunciation engine (online MP3 + Web Speech TTS fallback) ---------------- */
  const AudioEngine = {
    aud: null,
    userGestured: false,
    watchdog: null,
    activeBtn: null,
    voices: [],
    init() {
      this.aud = new Audio();
      this.aud.preload = 'none';
      const markGesture = () => { this.userGestured = true; };
      window.addEventListener('pointerdown', markGesture, { passive: true });
      window.addEventListener('keydown', markGesture, { passive: true });
      const loadVoices = () => { try { this.voices = window.speechSynthesis ? speechSynthesis.getVoices() : []; } catch (e) {} };
      loadVoices();
      if (window.speechSynthesis) speechSynthesis.onvoiceschanged = loadVoices;
    },
    clearWatchdog() { if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; } },
    stop() {
      this.clearWatchdog();
      try { this.aud && this.aud.pause(); } catch (e) {}
      try { window.speechSynthesis && speechSynthesis.cancel(); } catch (e) {}
      this.markBtn(null);
    },
    markBtn(btn) {
      if (this.activeBtn) this.activeBtn.classList.remove('playing');
      this.activeBtn = btn;
      if (btn) btn.classList.add('playing');
    },
    pickVoice(accent) {
      const pref = accent === 'uk'
        ? ['en-GB', 'Google UK English Female', 'Microsoft Sonia', 'Microsoft Libby', 'Daniel', 'Microsoft Hazel']
        : ['en-US', 'Google US English', 'Microsoft Aria', 'Microsoft Jenny', 'Microsoft Zira', 'Samantha'];
      const vs = this.voices && this.voices.length ? this.voices : (window.speechSynthesis ? speechSynthesis.getVoices() : []);
      const targetLang = accent === 'uk' ? 'en-gb' : 'en-us';
      for (const name of pref.slice(1)) {
        const exact = vs.find(v => (v.name || '').toLowerCase().includes(name.toLowerCase()) && (v.lang || '').toLowerCase().startsWith(targetLang.slice(0, 5)));
        if (exact) return exact;
      }
      return vs.find(v => (v.lang || '').toLowerCase().replace('_', '-').startsWith(targetLang)) || vs.find(v => (v.lang || '').toLowerCase().startsWith('en')) || null;
    },
    speakTTS(text, rate, accent) {
      if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
        toast('当前浏览器不支持本地语音合成，请检查网络以使用在线发音');
        return;
      }
      try { speechSynthesis.cancel(); } catch (e) {}
      const u = new SpeechSynthesisUtterance(text);
      u.lang = accent === 'uk' ? 'en-GB' : 'en-US';
      u.rate = Math.max(0.4, Math.min(1.5, rate));
      const v = this.pickVoice(accent);
      if (v) u.voice = v;
      u.onend = () => this.markBtn(null);
      u.onerror = () => this.markBtn(null);
      speechSynthesis.speak(u);
    },
    /**
     * opts: { accent: 'us'|'uk', rate: 0.92, slow: bool, settings: {voicePref}, btn: element }
     */
    speak(text, opts) {
      opts = opts || {};
      const t = String(text || '').trim();
      if (!t) return;
      const settings = opts.settings || {};
      const accent = opts.accent || settings.accent || 'us';
      const baseRate = (settings.speechRate || 0.92) * (opts.slow ? 0.76 : 1);
      this.stop();
      const useLocal = settings.voicePref === 'local' || !navigator.onLine && settings.voicePref === 'online-only-fail-fast';
      if (useLocal) {
        this.speakTTS(t, baseRate, accent);
        return;
      }
      const words = t.split(/\s+/).length;
      const isWordish = words <= 3 && !/[.!?;]$/.test(t);
      const url = isWordish
        ? 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(t) + '&type=' + (accent === 'uk' ? '1' : '2')
        : 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(t) + '&le=eng';
      const aud = this.aud;
      let settled = false;
      const fallback = () => {
        if (settled) return;
        settled = true;
        this.clearWatchdog();
        try { aud.pause(); } catch (e) {}
        this.speakTTS(t, baseRate, accent);
      };
      const onErr = () => fallback();
      aud.addEventListener('error', onErr, { once: true });
      aud.onplaying = () => { settled = true; this.clearWatchdog(); if (opts.btn) this.markBtn(opts.btn); };
      aud.onended = () => { this.markBtn(null); aud.removeEventListener('error', onErr); };
      aud.onpause = () => { if (aud.ended || settled) this.markBtn(null); };
      try {
        aud.src = url;
        aud.playbackRate = isWordish ? baseRate : baseRate;
        const p = aud.play();
        if (p && typeof p.catch === 'function') {
          p.catch(err => {
            if (err && err.name === 'NotAllowedError' && !this.userGestured) return;
            fallback();
          });
        }
        this.watchdog = setTimeout(fallback, 3800);
      } catch (e) {
        fallback();
      }
    },
  };

  /* ---------------- AI Client ---------------- */
  const AIClient = {
    runtimeKey: '',
    activeControllers: new Set(),

    async call(kind, ctx, opts) {
      opts = opts || {};
      const key = opts.apiKey || this.runtimeKey;
      if (!key) {
        const err = new Error('尚未配置 API Key。点击「设置 → AI 接口」填入 Key 后即可使用；练习与查词不受影响。');
        err.code = 'NO_KEY';
        throw err;
      }
      const settings = opts.settings || {};
      const endpoint = global.TrainerCore.aiEndpoint(settings.aiBaseUrl || 'https://api.deepseek.com/v1');
      const { system, user } = global.TrainerCore.buildAIRequest(kind, Object.assign({ levelLabel: settings.levelLabel || '考研' }, ctx));
      const ctrl = new AbortController();
      this.activeControllers.add(ctrl);
      const timeoutMs = opts.timeoutMs || (kind === 'grade' ? 95000 : 60000);
      const timer = setTimeout(() => ctrl.abort('timeout'), timeoutMs);
      if (opts.signal) {
        if (opts.signal.aborted) ctrl.abort('user');
        else opts.signal.addEventListener('abort', () => ctrl.abort('user'), { once: true });
      }
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
          body: JSON.stringify({
            model: settings.aiModel || 'deepseek-chat',
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
            temperature: kind === 'grade' ? 0.2 : 0.45,
            stream: false,
          }),
          signal: ctrl.signal,
        });
        const rawText = await res.text();
        if (!res.ok) {
          let msg = rawText.slice(0, 300);
          try { const j = JSON.parse(rawText); msg = (j.error && (j.error.message || j.error.code)) || j.message || msg; } catch (e) {}
          let hint = '';
          if (res.status === 401 || res.status === 403) hint = '（鉴权失败：请检查 API Key 是否正确、账户是否有余额或该模型是否已开通）';
          else if (res.status === 404) hint = '（接口或模型未找到：请检查 Base URL 和模型名称是否与服务商控制台一致）';
          else if (res.status === 429) hint = '（请求过于频繁或额度受限：请稍候再试）';
          const err = new Error(`HTTP ${res.status} ${hint}：${msg}`);
          err.code = 'HTTP_' + res.status;
          throw err;
        }
        let data;
        try { data = JSON.parse(rawText); } catch (e) { throw new Error('接口未返回合法 JSON，请检查 Base URL 是否为 OpenAI 兼容接口'); }
        const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        if (!content) throw new Error('接口返回中缺少 choices[0].message.content，请检查模型是否支持对话补全');
        return global.TrainerCore.parseAIJson(content);
      } catch (err) {
        if (err && (err.name === 'AbortError' || ctrl.signal.aborted)) {
          if (ctrl.signal.reason === 'timeout') {
            const e = new Error(`AI 请求超时（${Math.round(timeoutMs / 1000)} 秒），请检查网络或稍后重试`);
            e.code = 'TIMEOUT';
            throw e;
          }
          const e = new Error('已取消本次 AI 请求');
          e.code = 'ABORTED';
          throw e;
        }
        if (err instanceof TypeError) {
          const e = new Error('无法连接到 AI 接口（网络失败或浏览器跨域 CORS 限制）。如果你直连的服务商禁止网页跨域，可在项目目录运行 python scripts/ai_proxy.py 后选择「本地代理」预设。详情：' + err.message);
          e.code = 'NETWORK';
          throw e;
        }
        throw err;
      } finally {
        clearTimeout(timer);
        this.activeControllers.delete(ctrl);
      }
    },

    cancelAll() {
      for (const c of this.activeControllers) { try { c.abort('user'); } catch (e) {} }
      this.activeControllers.clear();
    },
  };

  /* Reusable AI task renderers used inline in practice and detail modal */
  function runAIInto(container, ctxOpts, kind, buildCtx, renderResult) {
    clearEl(container);
    let cancelled = false;
    const ctrl = new AbortController();
    const loading = h('div', { class: 'ai-loading' },
      h('div', { class: 'spinner' }),
      h('span', null, kind === 'grade' ? 'AI 正在仔细批改你的句子…' : (kind === 'example' ? 'AI 正在按你的词汇水平编写例句…' : 'AI 正在整理讲解…')),
      h('button', { class: 'btn btn-sm', style: { marginLeft: 'auto' }, onClick: () => { cancelled = true; ctrl.abort(); clearEl(container); } }, '取消')
    );
    container.appendChild(loading);
    AIClient.call(kind, buildCtx(), Object.assign({ signal: ctrl.signal }, ctxOpts)).then(res => {
      if (cancelled) return;
      clearEl(container);
      renderResult(container, res);
    }).catch(err => {
      if (cancelled || (err && err.code === 'ABORTED')) return;
      clearEl(container);
      const box = h('div', { class: 'ai-error' },
        h('div', null, err.message || String(err)),
        h('div', { class: 'flex mt8' },
          err.code === 'NO_KEY' ? h('button', { class: 'btn btn-sm btn-gold', onClick: () => global.TrainerApp.openSettings('ai') }, '前往设置 API Key') : null,
          err.code !== 'NO_KEY' ? h('button', { class: 'btn btn-sm', onClick: () => runAIInto(container, ctxOpts, kind, buildCtx, renderResult) }, '重试') : null
        )
      );
      container.appendChild(box);
    });
  }

  function renderExampleResult(container, res, opts) {
    const examples = Array.isArray(res.examples) ? res.examples : [];
    if (!examples.length) { container.appendChild(h('div', { class: 'dim' }, 'AI 没有返回可用例句，可点击「重新生成」再试一次。')); return; }
    examples.forEach(ex => {
      if (!ex || !ex.en) return;
      const addBtn = h('button', {
        class: 'btn btn-sm',
        onClick: (e) => {
          const btn = e.currentTarget;
          if (btn.disabled) return;
          if (opts.onSave) opts.onSave({ en: String(ex.en), zh: String(ex.zh || ''), src: 'AI 生成', note: String(ex.note || '') });
          btn.disabled = true;
          btn.textContent = '已加入词库 ✓';
        },
      }, '加入词库');
      container.appendChild(h('div', { class: 'ex-row' },
        h('div', { class: 'ex-en' },
          h('span', { class: 'grow' }, ex.en),
          h('button', { class: 'speaker-btn', style: { width: '28px', height: '28px' }, title: '朗读例句', onClick: (ev) => AudioEngine.speak(ex.en, { btn: ev.currentTarget, settings: opts.settings }) }, icon('speaker'))
        ),
        ex.zh ? h('div', { class: 'ex-zh' }, ex.zh) : null,
        h('div', { class: 'flex between mt8' },
          ex.note ? h('span', { class: 'ex-src', style: { marginTop: 0 } }, '提示：' + ex.note) : h('span'),
          h('div', { class: 'flex' }, opts.onSave ? addBtn : null)
        )
      ));
    });
  }

  function renderGradeResult(container, res, opts) {
    const score = res.score != null ? Number(res.score) : null;
    const sR = [1, 2, 3].includes(Number(res.suggestedRating)) ? Number(res.suggestedRating) : null;
    container.appendChild(h('div', { class: 'comp-check ' + (score == null ? '' : score >= 85 ? 'ok' : score >= 65 ? 'mid' : 'bad'), style: { marginBottom: '10px' } },
      h('div', null,
        h('div', { class: 'comp-check-title' }, score != null ? `AI 评分：${score} / 100` : 'AI 批改结果'),
        res.overall ? h('div', { class: 'dim', style: { fontSize: '13px', marginTop: '2px' } }, res.overall) : null,
        sR ? h('div', { class: 'comp-suggest' }, `建议自评：${sR === 3 ? '认识' : sR === 2 ? '模糊' : '不认识'}（${sR}）`) : null
      ),
      h('div', { class: 'flex' },
        res.targetWordUsed === false ? h('span', { class: 'tag-pill', style: { color: 'var(--warn)' } }, '注意：未使用目标词') : h('span', { class: 'tag-pill' }, '已使用目标词'),
        opts.settings ? h('button', { class: 'btn btn-sm', onClick: (e) => AudioEngine.speak(res.corrected || '', { btn: e.currentTarget, settings: opts.settings }) }, icon('speaker'), '听修改句') : null
      )
    ));
    const errors = Array.isArray(res.errors) ? res.errors.filter(e => e && (e.part || e.correction || e.why)) : [];
    if (errors.length) {
      const box = h('div', { class: 'grade-errors' });
      errors.forEach(er => {
        box.appendChild(h('div', { class: 'grade-err' },
          h('div', { class: 'flex between' },
            h('div', { class: 'grade-err-pair' },
              er.part ? h('span', { class: 'from' }, er.part) : null,
              er.correction ? h('span', { class: 'to' }, er.correction) : null
            ),
            er.type ? h('span', { class: 'tag-mini' }, er.type) : null
          ),
          er.why ? h('div', { class: 'grade-err-why' }, er.why) : null
        ));
      });
      container.appendChild(box);
    } else {
      container.appendChild(h('div', { class: 'dim mb12', style: { fontSize: '13px' } }, '未发现明显语法或拼写错误。'));
    }
    if (res.corrected || res.natural) {
      const g = h('div', { class: 'sec-grid' });
      if (res.corrected) g.appendChild(h('div', { class: 'sec-box' },
        h('div', { class: 'sec-title' }, '最小修改版', h('button', { class: 'speaker-btn', style: { width: '24px', height: '24px' }, onClick: (e) => AudioEngine.speak(res.corrected, { btn: e.currentTarget, settings: opts.settings || {} }) }, icon('speaker'))),
        h('div', { class: 'serif', style: { fontSize: '17px' } }, res.corrected)
      ));
      if (res.natural) g.appendChild(h('div', { class: 'sec-box', style: { borderColor: 'rgba(232,207,139,0.35)' } },
        h('div', { class: 'sec-title' }, '更自然的表达', h('button', { class: 'speaker-btn', style: { width: '24px', height: '24px' }, onClick: (e) => AudioEngine.speak(res.natural, { btn: e.currentTarget, settings: opts.settings || {} }) }, icon('speaker'))),
        h('div', { class: 'serif', style: { fontSize: '17px' } }, res.natural),
        res.naturalZh ? h('div', { class: 'ex-zh mt8' }, res.naturalZh) : null
      ));
      container.appendChild(g);
    }
  }

  function renderAskResult(container, res, opts) {
    container.appendChild(renderAIText(res.answer || ''));
    if (Array.isArray(res.compare) && res.compare.length) {
      const box = h('div', { class: 'sec-box mt12' }, h('div', { class: 'sec-title' }, '对比速览'));
      res.compare.forEach(c => {
        if (!c || !c.word) return;
        box.appendChild(h('div', { class: 'colloc-row' },
          h('span', { class: 'colloc-en', style: { marginRight: '8px' } }, c.word),
          h('span', { class: 'dim', style: { fontSize: '13.5px' } }, c.diff || '')
        ));
      });
      container.appendChild(box);
    }
    if (Array.isArray(res.examples) && res.examples.length) {
      const box = h('div', { class: 'sec-box mt12' }, h('div', { class: 'sec-title' }, '补充例句'));
      res.examples.forEach(ex => {
        if (!ex || !ex.en) return;
        box.appendChild(h('div', { class: 'ex-row' },
          h('div', { class: 'ex-en' },
            h('span', { class: 'grow' }, ex.en),
            h('button', { class: 'speaker-btn', style: { width: '26px', height: '26px' }, onClick: (e) => AudioEngine.speak(ex.en, { btn: e.currentTarget, settings: opts.settings || {} }) }, icon('speaker'))
          ),
          ex.zh ? h('div', { class: 'ex-zh' }, ex.zh) : null
        ));
      });
      container.appendChild(box);
    }
  }

  /* Ask panel with preset chips + free input */
  function createAskPanel(word, getSettings, presets) {
    const wrap = h('div');
    const input = h('input', { type: 'text', class: 'grow', placeholder: '输入你的疑问，例如：maintain 和 remain 有什么区别？这句话的语法结构是什么？' });
    const out = h('div', { class: 'ai-body' });
    const askBtn = h('button', { class: 'btn btn-gold btn-sm' }, icon('sparkle'), '提问');
    function run(q) {
      const question = String(q != null ? q : input.value || '').trim();
      if (!question) { toast('请先输入你想问的问题'); input.focus(); return; }
      if (q != null) input.value = q;
      runAIInto(out, { settings: getSettings() }, 'ask', () => ({ word, question, levelLabel: getSettings().levelLabel }), (c, r) => renderAskResult(c, r, { settings: getSettings() }));
    }
    askBtn.addEventListener('click', () => run());
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
    const chips = h('div', { class: 'ai-preset-chips' });
    const items = presets || [
      { label: '和近义词有什么区别', q: () => `请讲解 ${word.w} 和 ${(word.syn || []).slice(0, 2).join('、') || '常见近义词'} 在词义和用法上的核心区别` },
      { label: '常用搭配怎么用', q: () => `${word.w} 最常用的几个搭配是什么？各自适用于什么语境？` },
      { label: '例句语法拆解', q: () => word.e && word.e[0] ? `请帮我拆解这个长难句/例句的意思和语法结构：「${word.e[0].en}」` : `请用两个例句讲解 ${word.w} 的核心句型` },
    ];
    items.forEach(p => chips.appendChild(h('button', { class: 'preset-chip', type: 'button', onClick: () => run(typeof p.q === 'function' ? p.q() : p.q) }, p.label)));
    wrap.appendChild(chips);
    wrap.appendChild(h('div', { class: 'flex' }, input, askBtn));
    wrap.appendChild(out);
    return wrap;
  }

  global.UIKit = {
    ICONS, icon, h, appendKid, clearEl, toast,
    openModal, closeModal, isModalOpen, closeTopModal,
    confirmDialog, downloadFile, renderAIText, highlightTarget,
    AudioEngine, AIClient, chime,
    runAIInto, renderExampleResult, renderGradeResult, renderAskResult, createAskPanel,
  };
})(window);
