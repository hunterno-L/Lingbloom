/* Extract packaged assets straight from the signed APK and verify the Android JS bridges
 * using Playwright Edge with mocked @JavascriptInterface objects (addJavascriptInterface semantics). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const APK = path.join(ROOT, 'Lingbloom.apk');
const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    'playwright-core',
    'playwright',
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (e) {}
  }
  throw new Error('playwright-core not found');
}

function extractEntry(zipPath, entryName, outPath) {
  // Use Python zipfile so we never depend on external unzip tools
  const py = `import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); open(sys.argv[3],'wb').write(z.read(sys.argv[2]))`;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('python', ['-c', py, zipPath, entryName, outPath]);
}

const tmp = path.join(os.tmpdir(), 'lexicon_apk_verify_' + process.pid);
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
extractEntry(APK, 'assets/index.html', path.join(tmp, 'index.html'));
extractEntry(APK, 'assets/assets/bg-night.jpg', path.join(tmp, 'assets', 'bg-night.jpg'));
extractEntry(APK, 'assets/assets/bg-parchment.jpg', path.join(tmp, 'assets', 'bg-parchment.jpg'));

const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  const fp = path.join(tmp, u === '/' ? 'index.html' : u);
  if (!fp.startsWith(tmp) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  const ext = path.extname(fp);
  res.writeHead(200, { 'Content-Type': ext === '.jpg' ? 'image/jpeg' : 'text/html; charset=utf-8' });
  fs.createReadStream(fp).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const { chromium } = loadPlaywright();
const edgePath = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const browser = await chromium.launch({
  executablePath: fs.existsSync(edgePath) ? edgePath : undefined,
  headless: true,
});

const errors = [];
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));

  await page.addInitScript(() => {
    window.__mockCalls = { ttsSpeak: [], ttsStop: 0, saves: [], copies: [], voicesChanged: 0 };
    window.AndroidTTS = {
      speak(text, rate, lang, voiceName) { window.__mockCalls.ttsSpeak.push({ text, rate, lang, voiceName }); },
      stop() { window.__mockCalls.ttsStop++; },
      getVoicesJson() {
        return JSON.stringify([
          { name: 'en-us-x-sfg-local', lang: 'en-US', voiceURI: 'en-us-x-sfg-local', localService: true },
          { name: 'en-gb-x-rjs-local', lang: 'en-GB', voiceURI: 'en-gb-x-rjs-local', localService: true },
        ]);
      },
    };
    window.__mockNativeState = { json: '', writes: 0 };
    window.AndroidFile = {
      saveBase64(filename, base64, mime) { window.__mockCalls.saves.push({ filename, base64, mime }); },
      copyText(text) { window.__mockCalls.copies.push(text); },
      saveStateBackup(json) { window.__mockNativeState.json = String(json || ''); window.__mockNativeState.writes++; return 'ok'; },
      readStateBackup() { return window.__mockNativeState.json || ''; },
    };
  });

  await page.goto(`http://127.0.0.1:${port}/#/practice`, { waitUntil: 'load' });
  await page.waitForSelector('[data-testid="assoc-pick-btn"]', { timeout: 20000 });

  // 1. Basic layout & background asset from APK
  const bgOk = await page.evaluate(async () => {
    const r = await fetch('assets/bg-night.jpg');
    const b = await r.blob();
    return r.ok && b.size > 10000;
  });
  assert(bgOk, 'background asset bg-night.jpg must load relative to index.html');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert(!overflow, 'mobile viewport must not have horizontal overflow');

  // 2. TTS shim works
  const ttsResult = await page.evaluate(() => {
    const voices = speechSynthesis.getVoices();
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance('Hello from Android');
      u.lang = 'en-US';
      u.rate = 0.9;
      let ended = false;
      u.onend = () => { ended = true; resolve({ ended, voicesCount: voices.length, calls: window.__mockCalls.ttsSpeak.slice() }); };
      speechSynthesis.speak(u);
      window.__androidTtsDone(true);
    });
  });
  assert.equal(ttsResult.ended, true, 'TTS onend callback must fire');
  assert.equal(ttsResult.voicesCount, 2, 'getVoices returns mocked Android voices');
  assert.equal(ttsResult.calls.length, 1);
  assert.equal(ttsResult.calls[0].text, 'Hello from Android');

  // AudioEngine.speak with voicePref='local' uses our shim
  await page.evaluate(() => {
    window.UIKit.AudioEngine.speak('predict', { settings: { voicePref: 'local', speechRate: 0.9, accent: 'us' } });
  });
  const speakCount = await page.evaluate(() => window.__mockCalls.ttsSpeak.length);
  assert(speakCount >= 2, 'AudioEngine.speak must route to speechSynthesis shim');

  // 3. Blob download -> AndroidFile.saveBase64
  await page.evaluate(() => {
    const blob = new Blob(['{"hello":"世界"}'], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'backup.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 500);
  });
  await page.waitForFunction(() => window.__mockCalls.saves.length >= 1, { timeout: 5000 });
  const savedText = await page.evaluate(() => {
    const s = window.__mockCalls.saves[0];
    return { filename: s.filename, mime: s.mime, text: decodeURIComponent(escape(atob(s.base64))) };
  });
  assert.equal(savedText.filename, 'backup.json');
  assert(savedText.mime.startsWith('application/json'));
  assert.equal(savedText.text, '{"hello":"世界"}');

  // 4. Clipboard bridge
  await page.evaluate(() => navigator.clipboard.writeText('clip-test'));
  await page.waitForTimeout(100);

  // 5. Back button JS logic from MainActivity.onBackPressed
  await page.click('[data-testid="scene-passage-btn"]');
  await page.waitForSelector('.modal-backdrop', { timeout: 10000 });
  const backJs = "(function(){try{if(window.UIKit&&window.UIKit.isModalOpen&&window.UIKit.isModalOpen()){window.UIKit.closeTopModal();return 'closed';}}catch(e){}return 'none';})()";
  const r1 = await page.evaluate((code) => eval(code), backJs);
  assert.equal(r1, 'closed', 'back button must close open modal first');
  const modalCountAfter = await page.locator('.modal-backdrop').count();
  assert.equal(modalCountAfter, 0, 'modal closed after back press');

  // 5b. Lingbloom 品牌 + 原生私有文件镜像写入 + 学习记录弹窗返回键关闭
  const titleTxt = await page.title();
  assert(titleTxt.startsWith('Lingbloom'), 'HTML title starts with Lingbloom: ' + titleTxt);
  assert.equal((await page.locator('.brand-name').innerText()).trim(), 'Lingbloom');

  const nativeMirror = await page.evaluate(() => {
    document.querySelector('[data-testid="reveal-btn"]').click();
    document.querySelector('[data-testid="rate-3"]').click();
    const ns = window.__mockNativeState;
    const parsed = ns.json ? JSON.parse(ns.json) : {};
    return { writes: ns.writes, keys: Object.keys(parsed.progress || {}).length, flag: window.TrainerStorage.status.mirrors.native };
  });
  assert(nativeMirror.writes >= 1, 'rating triggers native state backup write');
  assert(nativeMirror.keys >= 1, 'native state backup JSON contains progress');
  assert.equal(nativeMirror.flag, true, 'storageStatus marks native mirror synced');

  await page.click('[data-testid="study-record-btn"]');
  await page.waitForSelector('[data-testid="study-record-modal"]', { timeout: 10000 });
  const rBack = await page.evaluate((code) => eval(code), backJs);
  assert.equal(rBack, 'closed', 'back button closes study record modal');
  await page.waitForSelector('.modal-backdrop', { state: 'detached' });

  // 5c. 模拟 Android WebView 的 localStorage 被系统清空后，从原生私有文件备份恢复学习记录
  const seedJson = await page.evaluate(() => window.__mockNativeState.json);
  const page2 = await context.newPage();
  page2.on('pageerror', (e) => errors.push(e.message));
  await page2.addInitScript((saved) => {
    try { localStorage.clear(); } catch (e) {}
    window.__mockCalls = { ttsSpeak: [], ttsStop: 0, saves: [], copies: [] };
    window.AndroidTTS = { speak() {}, stop() {}, getVoicesJson() { return '[]'; } };
    window.AndroidFile = {
      saveBase64() {}, copyText() {},
      saveStateBackup() { return 'ok'; },
      readStateBackup() { return saved || ''; },
    };
  }, seedJson);
  await page2.goto(`http://127.0.0.1:${port}/#/practice`, { waitUntil: 'domcontentloaded' });
  await page2.waitForSelector('[data-testid="practice-card"]', { timeout: 20000 });
  await page2.waitForFunction(() => Object.keys(window.TrainerApp.getState().progress || {}).length >= 1, null, { timeout: 6000 });
  console.log(' - native file backup write + recovery after localStorage wipe OK');

  // Screenshot mobile practice screen for visual confirmation
  await page.screenshot({ path: path.join(ROOT, 'docs', 'screenshots', '13-apk-mobile-preview.png') });

  assert.equal(errors.length, 0, 'pageerror must be 0: ' + errors.join(' | '));
  console.log('APK bridge verification: ALL PASSED');
  console.log(' - assets from signed APK load OK (incl. background image)');
  console.log(' - TTS shim + AudioEngine + getVoices/onend OK');
  console.log(' - blob download -> saveBase64 OK:', JSON.stringify(savedText));
  console.log(' - back button closes top modal OK, 0 modals left');
  console.log(' - 390x844 mobile viewport no overflow, pageerror = 0');
} finally {
  await browser.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
