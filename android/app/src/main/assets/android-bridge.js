/* Android WebView native bridges: Web Speech API shim, blob download saver, clipboard fallback.
 * Injected at the top of <head> in the APK's bundled index.html only (never modifies web app source). */
(function () {
  if (window.__lexiconAndroidBridge) return;
  window.__lexiconAndroidBridge = true;

  /* 1. Web Speech API -> Android native TextToSpeech */
  (function initTts() {
    if (typeof window.AndroidTTS === 'undefined') return;
    var currentUtt = null;

    function SpeechSynthesisUtteranceShim(text) {
      this.text = String(text == null ? '' : text);
      this.lang = 'en-US';
      this.rate = 1;
      this.pitch = 1;
      this.volume = 1;
      this.voice = null;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }

    window.__androidTtsDone = function (ok) {
      var u = currentUtt;
      currentUtt = null;
      if (u) {
        try {
          var fn = ok ? u.onend : u.onerror;
          if (typeof fn === 'function') fn.call(u, { type: ok ? 'end' : 'error', utterance: u });
        } catch (e) {}
      }
    };

    var synthShim = {
      onvoiceschanged: null,
      getVoices: function () {
        try { return JSON.parse(window.AndroidTTS.getVoicesJson() || '[]'); } catch (e) { return []; }
      },
      speak: function (u) {
        if (!u) return;
        try { window.AndroidTTS.stop(); } catch (e) {}
        currentUtt = u;
        var vn = u.voice && u.voice.name ? u.voice.name : '';
        var rate = typeof u.rate === 'number' ? u.rate : 1;
        var lang = u.lang || 'en-US';
        if (typeof u.onstart === 'function') {
          setTimeout(function () { try { u.onstart({ type: 'start', utterance: u }); } catch (e) {} }, 0);
        }
        window.AndroidTTS.speak(String(u.text || ''), rate, lang, vn);
      },
      cancel: function () {
        currentUtt = null;
        try { window.AndroidTTS.stop(); } catch (e) {}
      },
      pause: function () {},
      resume: function () {},
      pending: false,
      speaking: false,
      paused: false
    };

    try {
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: SpeechSynthesisUtteranceShim, configurable: true, writable: true });
      Object.defineProperty(window, 'speechSynthesis', { value: synthShim, configurable: true, writable: true });
    } catch (e) {
      window.SpeechSynthesisUtterance = SpeechSynthesisUtteranceShim;
      window.speechSynthesis = synthShim;
    }
  })();

  /* 2. Blob download (<a download href="blob:...">) -> AndroidFile.saveBase64 */
  function interceptBlobDownload(ev) {
    if (typeof window.AndroidFile === 'undefined') return;
    var el = ev.target;
    while (el && el !== document) {
      if (el.tagName === 'A') break;
      el = el.parentNode;
    }
    if (!el || el === document || el.tagName !== 'A') return;
    var dl = el.getAttribute('download');
    if (dl === null) return;
    var href = el.getAttribute('href') || '';
    if (href.indexOf('blob:') !== 0) return;

    ev.preventDefault();
    ev.stopPropagation();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();

    var filename = dl || 'lexicon_export.txt';
    var xhr = new XMLHttpRequest();
    xhr.open('GET', href, true);
    xhr.responseType = 'blob';
    xhr.onload = function () {
      var blob = xhr.response;
      if (!blob) return;
      var fr = new FileReader();
      fr.onload = function () {
        var s = String(fr.result || '');
        var idx = s.indexOf('base64,');
        var b64 = idx >= 0 ? s.slice(idx + 7) : s;
        try { window.AndroidFile.saveBase64(filename, b64, blob.type || 'application/octet-stream'); } catch (e) {}
      };
      fr.readAsDataURL(blob);
    };
    xhr.send();
  }
  document.addEventListener('click', interceptBlobDownload, true);

  /* 3. Clipboard fallback */
  try {
    if (typeof window.AndroidFile !== 'undefined') {
      var origWrite = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText.bind(navigator.clipboard) : null;
      var safeWrite = function (text) {
        text = String(text == null ? '' : text);
        if (origWrite) {
          return origWrite(text).catch(function () { window.AndroidFile.copyText(text); });
        }
        window.AndroidFile.copyText(text);
        return Promise.resolve();
      };
      try {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: safeWrite }, configurable: true });
      } catch (e) {
        if (navigator.clipboard) navigator.clipboard.writeText = safeWrite;
      }
    }
  } catch (e) {}
})();
