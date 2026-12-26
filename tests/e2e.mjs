/* ==========================================================================
 * e2e.mjs — 使用 Playwright Core + 本机 Edge 做端到端验收测试
 *
 * 运行方式（在项目根目录）：
 *   node tests/e2e.mjs
 * 可选环境变量：
 *   PLAYWRIGHT_CORE_PATH  指定 playwright-core 模块路径（未指定时自动找常见安装位置）
 *   EDGE_PATH             指定 msedge.exe 路径
 *   PYTHON_EXE            指定 python.exe 路径（用于测试 ai_proxy.py）
 *
 * 测试不依赖任何真实 AI API Key：内置本地 OpenAI 兼容 Mock 服务 + 真实启动
 * scripts/ai_proxy.py 转发验证 CORS、Key 注入与浏览器就地渲染链路。
 * ========================================================================== */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const require = createRequire(import.meta.url);

process.on('unhandledRejection', (e) => {
  console.warn('[e2e] 忽略浏览器关闭阶段的迟到异步拒绝：', e && e.message ? e.message : e);
});

function loadPlaywright() {
  const wsCandidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    'playwright-core',
    'playwright',
  ].filter(Boolean);
  for (const c of wsCandidates) {
    try {
      if (c.endsWith('node_modules') && fs.existsSync(path.join(c, 'playwright-core'))) {
        return require(path.join(c, 'playwright-core'));
      }
      return require(c);
    } catch (e) { /* try next */ }
  }
  throw new Error('找不到 playwright-core，请通过环境变量 PLAYWRIGHT_CORE_PATH 指定安装路径');
}
const { chromium } = loadPlaywright();

const EDGE_PATH = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PYTHON_EXE = process.env.PYTHON_EXE || 'python';

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

// ---------- 静态服务器（模拟在线访问 index.html + assets/*.jpg） ----------
function startStaticServer() {
  const srv = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const full = path.resolve(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  });
  return listen(srv).then(port => ({ srv, port }));
}

// ---------- OpenAI 兼容 Mock 服务 ----------
const mockState = { lastAuth: [], requests: [] };

function mockReplyFor(userMsg) {
  if (userMsg.includes('请只回复两个字：正常')) {
    return { answer: '正常', compare: [], examples: [] };
  }
  if (userMsg.includes('小短文') && userMsg.includes('目标词') && userMsg.includes('"examples"')) {
    const m = userMsg.match(/生硬罗列[）)]*[：:]\s*([^\n]+)/);
    const themeMatch = userMsg.match(/主题「([^」]+)」/);
    const theme = themeMatch ? themeMatch[1] : '日常场景';
    const words = (m ? m[1] : '').split(',').map(s => s.trim()).filter(Boolean);
    const list = words.length ? words : ['implement', 'system'];
    const patterns = [
      (w, t) => `On a quiet morning in the ${t} world, everyone gathered to discuss "${w}" with great interest.`,
      (w, t) => `Later that afternoon, our mentor wrote "${w}" on the board and asked for examples from the group.`,
      (w, t) => `Someone shared a short story about "${w}" and suddenly the whole room began to laugh and talk.`,
      (w, t) => `During the break we walked outside, still thinking about "${w}" and how it shaped our plan.`,
      (w, t) => `By sunset the team agreed that "${w}" had given everyone a fresh way to understand the day.`,
      (w, t) => `Before going home, we promised to remember "${w}" and practice using it in real conversation.`,
      (w, t) => `Looking back on this ${t} experience, we felt grateful that "${w}" had brought us together.`,
      (w, t) => `In the end, the simple lesson of "${w}" stayed with us long after the meeting was over.`,
    ];
    const count = Math.max(6, Math.min(8, list.length));
    const examples = [];
    for (let i = 0; i < count; i++) {
      const w = list[i % list.length];
      examples.push({ en: patterns[i % patterns.length](w, theme), zh: `这是围绕「${theme}」创作的第 ${i + 1} 句中文译文，包含目标词 ${w}。`, note: w });
    }
    return { __rawContent: '这是为你写的场景小短文：\n```json\n' + JSON.stringify({ examples }) + '\n```' };
  }
  if (userMsg.includes('严格输出 JSON 结构：{"examples":')) {
    const m = userMsg.match(/请为单词 "([^"]+)" 生成/);
    const w = m ? m[1] : 'maintain';
    // 故意加 Markdown 代码围栏与前后说明文字，验证 parseAIJson 容错能力
    const obj = {
      examples: [
        { en: `We must ${w} a healthy balance between study and rest.`, zh: `我们必须在学习和休息之间${w === 'maintain' ? '保持' : '践行'}良好的平衡。（AI测试例句一）`, note: `AI 生成测试提示：${w} 常用搭配练习` },
        { en: `The committee meets regularly to ${w} these standards across all departments.`, zh: `委员会定期开会以维持各部门的这项标准。（AI测试例句二）`, note: '适用于正式书面语境' },
      ],
    };
    return { __rawContent: '以下是为你生成的例句：\n```json\n' + JSON.stringify(obj) + '\n```\n希望对你有帮助！' };
  }
  if (userMsg.includes('学生写的英文句子')) {
    return {
      score: 88,
      overall: '句子整体意思清楚，目标词使用正确，只需微调一处搭配即可更地道。',
      targetWordUsed: true,
      errors: [{ part: 'do effort', correction: 'make an effort', type: '搭配', why: '英语中「付出努力」固定搭配是 make an effort，而不是 do effort。' }],
      corrected: 'We should make an effort to keep going.',
      natural: 'We ought to push ourselves to keep moving forward.',
      naturalZh: '我们应当鞭策自己不断前行。',
      suggestedRating: 3,
    };
  }
  return {
    answer: '**核心区别一句话**：侧重点不同。\n- **maintain**：强调主动维护、保持现有水平或状态，后面常接标准、秩序、设备等宾语。\n- **remain**：强调保持某种状态不变或「剩下」，常作系动词。',
    compare: [
      { word: 'remain', diff: 'remain 强调「仍然是、保持某种状态」，多作系动词；maintain 强调人为「维持、保养」。' },
    ],
    examples: [{ en: 'It is hard to maintain eye contact with everyone.', zh: '很难与每个人都保持眼神交流。' }],
  };
}

function startMockAIServer() {
  const srv = http.createServer((req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      mockState.lastAuth.push(req.headers.authorization || '');
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch (e) {}
      mockState.requests.push({ url: req.url, auth: req.headers.authorization, body: parsed });

      const auth = req.headers.authorization || '';
      if (auth.includes('sk-bad-401')) {
        res.writeHead(401, Object.assign({ 'Content-Type': 'application/json' }, cors));
        res.end(JSON.stringify({ error: { message: 'Invalid API key provided' } }));
        return;
      }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const userMsg = messages.filter(m => m.role === 'user').map(m => m.content).join('\n');
      const out = mockReplyFor(userMsg);
      const content = out.__rawContent || JSON.stringify(out);
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
      res.end(JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion', created: 1700000000, model: parsed.model || 'mock', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
  });
  return listen(srv).then(port => ({ srv, port, baseUrl: `http://127.0.0.1:${port}/v1` }));
}

function startAiProxy(upstreamBase, proxyPort, fixedKey) {
  return new Promise((resolve, reject) => {
    const args = [path.join(ROOT, 'scripts', 'ai_proxy.py'), '--upstream', upstreamBase, '--port', String(proxyPort)];
    if (fixedKey) args.push('--key', fixedKey);
    const child = spawn(PYTHON_EXE, args, { stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { PYTHONUNBUFFERED: '1' }) });
    let logs = '';
    child.stdout.on('data', d => { logs += d.toString(); });
    child.stderr.on('data', d => { logs += d.toString(); });
    child.once('exit', (code) => {
      if (!settled) { settled = true; clearInterval(timer); reject(new Error(`ai_proxy 提前退出 (code=${code})：` + logs)); }
    });
    let settled = false;
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (settled) return;
      const sock = net.createConnection({ host: '127.0.0.1', port: proxyPort });
      sock.once('connect', () => {
        sock.destroy();
        if (!settled) { settled = true; clearInterval(timer); resolve({ child, getLogs: () => logs }); }
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() - t0 > 10000 && !settled) {
          settled = true; clearInterval(timer);
          try { child.kill(); } catch (e) {}
          reject(new Error('ai_proxy 启动超时：' + logs));
        }
      });
    }, 150);
  });
}

// ---------- 测试执行器 ----------
const results = [];
async function closeOpenModals(page) {
  for (let i = 0; i < 4; i++) {
    const open = await page.locator('.modal-backdrop').count();
    if (!open) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(80);
  }
}

let defaultCleanupPage = null;
async function runTest(name, fn, cleanupPage) {
  const cp = cleanupPage || defaultCleanupPage;
  if (cp) await closeOpenModals(cp);
  const t0 = Date.now();
  try {
    await fn();
    const ms = Date.now() - t0;
    results.push({ name, ok: true, ms });
    console.log(`  PASS  ${name} (${ms} ms)`);
  } catch (err) {
    results.push({ name, ok: false, error: err && err.stack ? err.stack : String(err) });
    console.error(`  FAIL  ${name}\n        ${err && err.message ? err.message : err}`);
    if (cp) {
      try {
        const shot = path.join(os.tmpdir(), `e2e-fail-${results.length + 1}.png`);
        await cp.screenshot({ path: shot });
        console.error('        失败现场截图：' + shot);
      } catch (e) {}
    }
  }
}

async function selectSingleMode(page, modeKey) {
  await page.evaluate((target) => {
    const wrap = document.querySelector('[data-testid="mode-select"]');
    if (!wrap) throw new Error('mode-select missing');
    const all = ['recog', 'listen', 'zh2en', 'spell', 'sentListen', 'produce'];
    const targetCb = wrap.querySelector(`input[data-mode="${target}"]`);
    if (targetCb && !targetCb.checked) targetCb.click();
    for (const m of all) {
      if (m === target) continue;
      const cb = wrap.querySelector(`input[data-mode="${m}"]`);
      if (cb && cb.checked) cb.click();
    }
    document.querySelectorAll('.mode-pop.open, .ff-select.open').forEach(n => n.classList.remove('open'));
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }, modeKey);
  await page.keyboard.press('Escape');
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  await page.waitForTimeout(60);
}

async function readStore(page) {
  return page.evaluate(() => {
    const raw = localStorage.getItem('englishTrainer.v1');
    return raw ? JSON.parse(raw) : null;
  });
}

async function clearPinAndRestore(page) {
  await closeOpenModals(page);
  const btn = page.locator('button[title="恢复按词库练习"]');
  if (await btn.count()) {
    await btn.first().click();
    await page.waitForTimeout(120);
  }
  await page.evaluate(() => {
    const s = window.TrainerApp.getState();
    s.settings.assocPick = true;
    s.settings.goal = 30;
    s.settings.selectedModes = window.TrainerCore.MODES.map(m => m.key);
  });
}

async function main() {
  const { srv: webSrv, port: webPort } = await startStaticServer();
  const { srv: aiSrv, baseUrl: mockBase, port: mockPort } = await startMockAIServer();
  const proxyPort = 18787 + Math.floor(Math.random() * 800);
  const proxy = await startAiProxy(mockBase, proxyPort, 'sk-proxy-injected-secret');
  console.log(`[e2e] static http://127.0.0.1:${webPort}/index.html | mock AI ${mockBase} | real ai_proxy on 8787-offset ${proxyPort}`);

  const browser = await chromium.launch({
    executablePath: EDGE_PATH,
    headless: true,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });

  const pageErrors = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'en-trainer-e2e-'));
  const shotsDir = path.join(ROOT, 'docs', 'screenshots');
  fs.mkdirSync(shotsDir, { recursive: true });
  const baseUrl = `http://127.0.0.1:${webPort}/index.html`;

  function watchPage(page, label) {
    page.on('pageerror', e => pageErrors.push(`[${label}] ${e.message || e}`));
    // 拦截在线音频与外部字体网络请求：让测试稳定、快速，并顺带触发 TTS 离线兜底分支
    page.route('https://dict.youdao.com/dictvoice*', r => { r.abort().catch(() => {}); });
  }

  try {
    // ================= Context A：完整业务测试 =================
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true, locale: 'zh-CN' });
    ctx.setDefaultTimeout(12000);
    const page = await ctx.newPage();
    defaultCleanupPage = page;
    watchPage(page, 'ctxA');

    await runTest('1. 初始进入练习页、严格只有练习/词库两个页面与路由守卫', async () => {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
      assert.equal(await page.evaluate(() => location.hash), '#/practice');
      const navs = await page.locator('.nav-tab').allTextContents();
      assert.deepEqual(navs.map(s => s.trim()), ['练习', '词库']);
      const bodyText = await page.locator('.app-shell').innerText();
      for (const banned of ['签到', '排行榜', '成就系统', '登录账号']) {
        assert.ok(!bodyText.includes(banned), `页面不应出现「${banned}」`);
      }
      // 默认顶栏与下拉符合设计稿
      const libLabel = await page.locator('[data-testid="library-select"]').innerText();
      assert.ok(libLabel.includes('考研词汇'));
      assert.ok((await page.locator('[data-testid="progress-count"]').innerText()).includes('/ 30'));

      await page.click('[data-testid="nav-vocab"]');
      await page.locator('[data-testid="vocab-table"]').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/vocab');

      await page.goBack();
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/practice');
      await page.goForward();
      await page.locator('[data-testid="vocab-table"]').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/vocab');

      // 任意非两页 hash 自动归位到练习/词库，不产生第三路由页面
      await page.evaluate(() => { location.hash = '#/settings'; });
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => location.hash), '#/practice');
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });

      // 设置只是弹窗，不改变 hash，Esc 可关闭
      await page.click('[data-testid="open-settings"]');
      await page.locator('[role="dialog"]').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/practice');
      await page.keyboard.press('Escape');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });
    });

    await runTest('2. 六种练习模式均可作答评分，且同一词不同能力独立记录熟练度', async () => {
      await page.click('[data-testid="nav-practice"]');
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      // 先固定练一个小词集（struggle 与 maintain），便于验证同一词跨能力记录
      await page.evaluate(() => {
        window.TrainerApp.pinAndPractice(new Set(['struggle', 'maintain', 'acquire']), 'E2E 验证集');
      });
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });

      // 1) 看词释义 recog：先给 maintain 评分
      await selectSingleMode(page, 'recog');
      await page.evaluate(() => { window.TrainerApp.pinAndPractice(new Set(['maintain']), '单词验证'); });
      await page.locator('[data-testid="practice-word"]').waitFor({ state: 'visible' });
      assert.equal((await page.locator('[data-testid="practice-word"]').innerText()).trim(), 'maintain');
      await page.keyboard.press('Space');
      await page.locator('[data-testid="reveal-area"]').waitFor({ state: 'visible' });
      await page.keyboard.press('3');
      await page.waitForTimeout(300);

      // 2) 听音辨义 listen：翻面之前绝不显示单词拼写
      await selectSingleMode(page, 'listen');
      await page.locator('[data-testid="play-word-btn"]').waitFor({ state: 'visible' });
      assert.equal(await page.locator('[data-testid="practice-word"]').count(), 0, '听音辨义未翻面时不能暴露单词拼写');
      await page.keyboard.press('Space');
      await page.locator('[data-testid="reveal-area"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="practice-word"]').waitFor({ state: 'visible' });
      await page.keyboard.press('2');
      await page.waitForTimeout(300);

      // 验证 maintain 的 recog 与 listen 相互独立
      const st = await readStore(page);
      assert.ok(st.progress.maintain && st.progress.maintain.skills.recog, 'recog 技能状态已保存');
      assert.ok(st.progress.maintain.skills.listen, 'listen 技能状态已保存');
      assert.ok(st.progress.maintain.skills.recog.reviews >= 1);
      assert.ok(st.progress.maintain.skills.listen.reviews >= 1);
      assert.equal(st.progress.maintain.skills.spell, undefined, '未练拼写则 spell 不应被污染');

      // 3) 中译英 zh2en：输入核对 -> 给建议评级 -> Enter 确认进入下一题
      await selectSingleMode(page, 'zh2en');
      await page.locator('[data-testid="recall-input"]').waitFor({ state: 'visible' });
      await page.fill('[data-testid="recall-input"]', 'mainten');
      await page.locator('[data-testid="recall-input"]').press('Enter');
      await page.locator('[data-testid="reveal-area"]').waitFor({ state: 'visible' });
      assert.ok(await page.locator('.rating-btn.suggested').count() >= 1, '输入核对后应高亮建议评级');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(300);

      // 4) 单词听写 spell：字符级对照
      await selectSingleMode(page, 'spell');
      await page.locator('[data-testid="recall-input"]').waitFor({ state: 'visible' });
      await page.fill('[data-testid="recall-input"]', 'strugle');
      await page.click('[data-testid="check-input-btn"]');
      await page.locator('[data-testid="reveal-area"]').waitFor({ state: 'visible' });
      await page.click('[data-testid="rate-2"]');
      await page.waitForTimeout(300);

      // 5) 例句听写 sentListen
      await selectSingleMode(page, 'sentListen');
      await page.locator('[data-testid="recall-input"]').waitFor({ state: 'visible' });
      assert.ok(await page.locator('[data-testid="play-sentence-btn"]').count() >= 1, '例句听写应有朗读整句按钮');
      await page.fill('[data-testid="recall-input"]', 'some partial words');
      await page.click('[data-testid="check-input-btn"]');
      await page.locator('[data-testid="reveal-area"]').waitFor({ state: 'visible' });
      await page.click('[data-testid="rate-1"]');
      await page.waitForTimeout(300);

      // 6) 翻译造句 produce：未配置 Key 时 AI 批改给明确提示与本地对照出口
      await selectSingleMode(page, 'produce');
      await page.locator('[data-testid="produce-input"]').waitFor({ state: 'visible' });
      await page.fill('[data-testid="produce-input"]', 'We should maintain our goals.');
      await page.click('[data-testid="produce-ai-grade"]');
      await page.locator('[data-testid="produce-ai-result"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="produce-ai-result"] >> text=尚未配置 API Key').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('button:has-text("直接用本地参考答案对照")').click();
      await page.locator('[data-testid="produce-ai-result"] >> text=参考').first().waitFor({ state: 'visible', timeout: 5000 });
      await page.click('[data-testid="rate-3"]');
      await page.waitForTimeout(200);

      // 快捷键 ? 打开帮助、Esc 关闭
      await page.keyboard.press('?');
      await page.locator('[role="dialog"]').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });
    });

    await runTest('3. AI 直连 Mock（测试 Key 不落存储 + 401 中文报错）', async () => {
      await page.click('[data-testid="open-settings"]');
      await page.click('[data-testid="settings-tab-ai"]');
      await page.locator('.settings-pane').waitFor({ state: 'visible' });

      const selects = page.locator('.settings-pane select');
      await selects.first().selectOption('custom');
      await page.waitForTimeout(80);
      const inputs = page.locator('.settings-pane input[type="text"]');
      await inputs.nth(0).fill(mockBase);
      await inputs.nth(1).fill('mock-model');
      await page.fill('[data-testid="ai-key-input"]', 'sk-direct-secret-session-key-999');
      await page.locator('[data-testid="ai-key-input"]').press('Tab'); // 触发 change 保存字段
      await page.click('[data-testid="ai-test-btn"]');
      await page.locator('.settings-pane >> text=连接成功').waitFor({ state: 'visible', timeout: 15000 });

      // 默认 sessionOnlyKey：localStorage 绝不能含 API Key
      const raw = await page.evaluate(() => localStorage.getItem('englishTrainer.v1'));
      assert.ok(!raw.includes('sk-direct-secret-session-key-999'), '默认会话级 Key 不得写入 localStorage');

      // 错误 Key -> 401 中文解释
      await page.fill('[data-testid="ai-key-input"]', 'sk-bad-401-key');
      await page.locator('[data-testid="ai-key-input"]').press('Tab');
      await page.click('[data-testid="ai-test-btn"]');
      await page.locator('.settings-pane >> text=HTTP 401').waitFor({ state: 'visible', timeout: 15000 });

      // 改回正确 Key
      await page.fill('[data-testid="ai-key-input"]', 'sk-direct-secret-session-key-999');
      await page.locator('[data-testid="ai-key-input"]').press('Tab');
      await page.keyboard.press('Escape');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });
    });

    await runTest('4. 词条详情弹窗：6 项能力表、AI 生成例句入库持久化、AI 批改与 AI 答疑', async () => {
      await page.click('[data-testid="nav-vocab"]');
      await page.locator('[data-testid="search-input"]').fill('maintain');
      await page.waitForTimeout(250);
      await page.locator('[data-testid="vocab-row"][data-word="maintain"]').first().click();
      const dlg = page.locator('[role="dialog"]');
      await dlg.waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/vocab', '打开词条详情不得跳转第三页');

      const abilityRows = dlg.locator('.ability-table tbody tr');
      assert.equal(await abilityRows.count(), 6);
      const abilityText = await dlg.locator('.ability-table').innerText();
      for (const label of ['看词识义', '听音辨义', '主动回忆', '拼写', '造句', '例句听写']) {
        assert.ok(abilityText.includes(label), `能力表应包含「${label}」`);
      }

      // 自定义标签增删
      const tagInput = dlg.locator('input[placeholder="加自定义标签"]');
      await tagInput.fill('易混动词');
      await tagInput.press('Enter');
      await dlg.locator('.tag-pill:has-text("易混动词")').first().waitFor({ state: 'visible' });
      await page.waitForFunction(() => {
        const s = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
        return s.overrides && s.overrides.maintain && (s.overrides.maintain.customTags || []).includes('易混动词');
      }, null, { timeout: 4000 });

      // 1. AI 生成例句 + 加入词库
      await dlg.locator('[data-testid="ai-gen-example"]').click();
      const addExBtn = dlg.locator('button:has-text("加入词库")').first();
      await addExBtn.waitFor({ state: 'visible', timeout: 15000 });
      await addExBtn.click();
      await dlg.locator('button:has-text("已加入词库")').first().waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });

      // 重新打开验证持久化
      await page.locator('[data-testid="vocab-row"][data-word="maintain"]').first().click();
      await page.locator('[role="dialog"] >> text=AI测试例句一').first().waitFor({ state: 'visible', timeout: 8000 });
      await page.waitForFunction(() => {
        const s = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
        return s.overrides && s.overrides.maintain && (s.overrides.maintain.extraExamples || []).some(e => e.en.includes('healthy balance'));
      }, null, { timeout: 4000 });

      // 2. AI 批改句子（详情内）
      const sec2 = dlg.locator('.sec-box').filter({ hasText: '2. 批改句子' });
      await sec2.locator('textarea').fill('We do effort to maintain peace.');
      await sec2.locator('[data-testid="ai-grade-submit"]').click();
      await sec2.locator('text=AI 评分：88 / 100').waitFor({ state: 'visible', timeout: 15000 });
      await sec2.locator('.sec-title', { hasText: '更自然的表达' }).waitFor({ state: 'visible' });
      assert.ok((await sec2.innerText()).includes('make an effort'));

      // 3. 解释疑问（预设问题 chip）
      const sec3 = dlg.locator('.sec-box').filter({ hasText: '3. 解释疑问' });
      await sec3.locator('.preset-chip').first().click();
      await sec3.locator('text=对比速览').waitFor({ state: 'visible', timeout: 15000 });
      assert.ok((await sec3.innerText()).includes('remain'));

      await page.keyboard.press('Escape');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });
    });

    await runTest('5. 真实本地 ai_proxy.py 转发浏览器请求（CORS 预检 + Key 注入）', async () => {
      await page.click('[data-testid="open-settings"]');
      await page.click('[data-testid="settings-tab-ai"]');
      await page.locator('.settings-pane select').first().selectOption('localproxy');
      await page.waitForTimeout(100);
      const inputs = page.locator('.settings-pane input[type="text"]');
      const baseVal = await inputs.nth(0).inputValue();
      assert.ok(baseVal.includes('8787'), '本地代理预设默认指向 127.0.0.1:8787');
      await inputs.nth(0).fill(`http://127.0.0.1:${proxyPort}/v1`);
      await inputs.nth(1).fill('mock-model');
      await page.fill('[data-testid="ai-key-input"]', 'local'); // 浏览器只填占位 local，真实 Key 由代理注入
      await page.locator('[data-testid="ai-key-input"]').press('Tab');
      mockState.lastAuth.length = 0;
      await page.click('[data-testid="ai-test-btn"]');
      await page.locator('.settings-pane >> text=连接成功').waitFor({ state: 'visible', timeout: 15000 });
      assert.ok(mockState.lastAuth.some(h => h === 'Bearer sk-proxy-injected-secret'), '代理应将 --key 指定的 Key 注入上游请求');
      await page.keyboard.press('Escape');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });
    });

    await runTest('6. 词条「专练」跳转、当前词排首题、退出专练恢复模式偏好', async () => {
      // 先恢复默认混合模式偏好，再测试专练是否污染偏好
      await page.click('[data-testid="nav-practice"]');
      await page.evaluate(() => {
        const wrap = document.querySelector('[data-testid="mode-select"]');
        wrap.querySelectorAll('button').forEach(b => { if (b.textContent.trim() === '全部混合') b.click(); });
      });
      // 打开下拉点「全部混合」
      await page.click('[data-testid="mode-select"] .ff-select-trigger');
      await page.locator('.mode-pop button:has-text("全部混合")').click();
      await page.keyboard.press('Escape');

      await page.click('[data-testid="nav-vocab"]');
      await page.fill('[data-testid="search-input"]', '');
      await page.waitForTimeout(200);
      await page.evaluate(() => window.TrainerApp.openWordDetail('maintain'));
      const dlg = page.locator('[role="dialog"]');
      await dlg.waitFor({ state: 'visible' });
      const listenRow = dlg.locator('.ability-table tbody tr').nth(1);
      assert.ok((await listenRow.innerText()).includes('听音辨义'));
      await listenRow.locator('button:has-text("专练")').click();
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/practice');
      assert.equal(await page.locator('[data-testid="mode-select"]').innerText().then(t => t.includes('听音辨义')), true);
      await page.locator('[data-testid="practice-card"]').innerText().then(async txt => {
        assert.ok(txt.includes('听音辨义'), '专练首屏应为听音辨义');
      });
      // 首题应为 maintain（翻面验证拼写）
      await page.keyboard.press('Space');
      await page.locator('[data-testid="reveal-area"] [data-testid="practice-word"]').waitFor({ state: 'visible' });
      assert.equal((await page.locator('[data-testid="reveal-area"] [data-testid="practice-word"]').innerText()).trim(), 'maintain');
      // 清除锁定范围后恢复混合练习偏好
      await page.locator('button[title="恢复按词库练习"]').click();
      await page.waitForTimeout(150);
      assert.ok((await page.locator('[data-testid="mode-select"]').innerText()).includes('混合练习'), '退出专练后应恢复原先的混合练习模式');
    });

    await runTest('7. 词库页标签、搜索、收藏、添加去重合并、自定义标签筛选', async () => {
      await page.click('[data-testid="nav-vocab"]');
      await page.locator('[data-testid="vocab-table"]').waitFor({ state: 'visible' });
      const expectedTabs = [['tab-all', '全部'], ['tab-cet4', '四级'], ['tab-cet6', '六级'], ['tab-ky', '考研'], ['tab-fav', '收藏'], ['tab-weak', '生词']];
      for (const [id, label] of expectedTabs) {
        const t = await page.locator(`[data-testid="${id}"]`).innerText();
        assert.ok(t.trim().startsWith(label), `标签 ${id} 应以「${label}」开头，实际为 ${t}`);
      }
      // 列头符合设计稿
      const heads = await page.locator('[data-testid="vocab-table"] thead th').allTextContents();
      assert.ok(heads[0].includes('单词') && heads[1].includes('释义') && heads[2].includes('熟练度') && heads[3].includes('操作'));

      // 搜索 struggle 并点 ☆ 收藏
      await page.fill('[data-testid="search-input"]', 'struggle');
      await page.waitForTimeout(250);
      const row = page.locator('[data-testid="vocab-row"][data-word="struggle"]').first();
      await row.locator('[data-testid="star-btn"]').click();
      assert.equal((await row.locator('[data-testid="star-btn"]').innerText()).trim(), '★');
      await page.click('[data-testid="tab-fav"]');
      await page.waitForTimeout(100);
      assert.ok(await page.locator('[data-testid="vocab-row"][data-word="struggle"]').count() >= 1, '收藏标签页应显示刚收藏的 struggle');
      await page.click('[data-testid="tab-all"]');
      await page.fill('[data-testid="search-input"]', '');
      await page.waitForTimeout(200);

      // 「/」聚焦搜索框
      await page.keyboard.press('/');
      assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid')), 'search-input');

      // 添加新词 serendipity
      await page.click('[data-testid="add-word-btn"]');
      await page.fill('[data-testid="add-w"]', 'serendipity');
      await page.fill('[data-testid="add-tr"]', 'n. 机缘巧合；意外之喜');
      await page.click('[data-testid="save-add-word"]');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });
      await page.fill('[data-testid="search-input"]', 'serendipity');
      await page.waitForTimeout(250);
      assert.ok(await page.locator('[data-testid="vocab-row"][data-word="serendipity"]').count() === 1);

      // 再次添加大小写不同但同名单词 -> 合并去重，不新增词条
      await page.click('[data-testid="add-word-btn"]');
      await page.fill('[data-testid="add-w"]', 'Serendipity');
      await page.fill('[data-testid="add-tr"]', 'n. 意外发现珍奇事物的本领');
      await page.click('[data-testid="save-add-word"]');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });
      const keysInCustom = await page.evaluate(() => Object.keys(window.TrainerApp.getState().customWords).filter(k => k === 'serendipity').length);
      assert.equal(keysInCustom, 1, '同名不同大小写不应产生重复自定义词');
      const entry = await page.evaluate(() => {
        const w = window.TrainerApp.store.byKey.get('serendipity');
        return { tr: w.tr, allCount: window.TrainerApp.store.all.filter(x => x.key === 'serendipity').length };
      });
      assert.equal(entry.allCount, 1);
      const trText = JSON.stringify(entry.tr);
      assert.ok(trText.includes('机缘巧合'), '合并后保留原释义');
      assert.ok(trText.includes('意外发现珍奇事物的本领'), '合并后加入新释义');
      await page.fill('[data-testid="search-input"]', '');
      await page.waitForTimeout(200);
    });

    await runTest('8. 批量导入去重 + 新建归属词表 + 词表筛选与练习 + 多选批量收藏', async () => {
      await page.click('[data-testid="import-btn"]');
      const ta = page.locator('[data-testid="import-textarea"]');
      const sample = [
        'perspicacity\t洞察力；悟性',
        'obstreperous | 喧闹的；难管束的',
        'perspicacity - 敏锐的洞察力（重复行）',
        '12345@@@ bad line',
      ].join('\n');
      await ta.fill(sample);
      await page.locator('text=有效词条 2 个').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('text=文件内自动合并重复 1 条').waitFor({ state: 'visible' });

      // 选择新建词表并输入名称（验证输入框位于归属设置区域且可见）
      const sel = page.locator('[role="dialog"] select').filter({ hasText: '＋ 新建一个自定义词表并归入' });
      await sel.selectOption('__new__');
      const newIn = page.locator('input[placeholder*="输入新词表名称"]');
      await newIn.waitFor({ state: 'visible' });
      await newIn.fill('我的精读词表');
      await page.click('[data-testid="confirm-import-btn"]');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });

      const pill = page.locator('[data-testid="list-pill"]').filter({ hasText: '我的精读词表' });
      await pill.waitFor({ state: 'visible' });
      // 导入后应用已自动选中并浏览该词表；若未选中再点击 pill
      const isActive = await pill.evaluate(el => el.classList.contains('active'));
      if (!isActive) await pill.locator('span').first().click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('[data-testid="vocab-row"]').count(), 2, '词表筛选后应只显示该词表内的 2 个词');

      // 多选两词 -> bulk-bar -> 收藏所选
      const cbs = page.locator('[data-testid="vocab-row"] input[type="checkbox"]');
      await cbs.nth(0).check();
      await cbs.nth(1).check();
      await page.locator('[data-testid="bulk-bar"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="bulk-bar"] button:has-text("收藏所选")').click();
      await page.waitForFunction(() => {
        const s = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
        return (s.favorites || []).includes('perspicacity') && (s.favorites || []).includes('obstreperous');
      }, null, { timeout: 4000 });

      // 词表 ▶ 一键练习该词表
      await pill.locator('span[title="练习这个词表"]').click();
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/practice');
      assert.ok((await page.locator('[data-testid="practice-card"]').innerText()).length > 20);
    });

    await runTest('9. 导出 CSV（UTF-8 BOM）与完整备份（默认不含 API Key）', async () => {
      await page.click('[data-testid="nav-vocab"]');
      await page.locator('[data-testid="export-btn"]').click();
      await page.locator('[data-testid="export-csv-btn"]').waitFor({ state: 'visible' });

      const [dlCsv] = await Promise.all([page.waitForEvent('download'), page.click('[data-testid="export-csv-btn"]')]);
      const csvPath = path.join(tmpDir, 'export.csv');
      await dlCsv.saveAs(csvPath);
      const csvBuf = fs.readFileSync(csvPath);
      assert.ok(csvBuf[0] === 0xEF && csvBuf[1] === 0xBB && csvBuf[2] === 0xBF, 'CSV 必须带 UTF-8 BOM');
      const csvText = csvBuf.toString('utf8');
      assert.ok(csvBuf.length > 100 && csvText.includes('单词') && csvText.includes('perspicacity'), '当前筛选导出的 CSV 应包含表头与词表内单词');

      const [dlJson] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('button:has-text("导出完整备份 (.json)")').click(),
      ]);
      const jsonPath = path.join(tmpDir, 'backup.json');
      await dlJson.saveAs(jsonPath);
      const bak = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      assert.equal(bak.app, 'english-trainer');
      assert.ok(bak.data && typeof bak.data.progress === 'object');
      assert.equal(bak.data.settings.aiKey, undefined, '备份默认不含 API Key');
      assert.equal(bak.data.apiKey, undefined);
      await page.keyboard.press('Escape');
      await page.locator('[role="dialog"]').waitFor({ state: 'detached' });
    });

    await runTest('10. 刷新页面后学习记录、收藏、自定义词表与合并词条完整保留', async () => {
      await page.click('[data-testid="nav-practice"]');
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
      await page.click('[data-testid="nav-vocab"]');
      await page.fill('[data-testid="search-input"]', 'serendipity');
      await page.waitForTimeout(250);
      await page.locator('[data-testid="vocab-row"][data-word="serendipity"]').waitFor({ state: 'visible' });
      await page.locator('[data-testid="list-pill"]').filter({ hasText: '我的精读词表' }).waitFor({ state: 'visible' });
      const st = await readStore(page);
      assert.ok(st.progress.maintain && st.progress.maintain.skills.recog, '刷新后 FSRS 记忆进度仍在');
      assert.ok(st.favorites.includes('struggle'), '刷新后收藏仍在');
    });

    // ================= Context B：离线 file:// 双击直开验证 =================
    defaultCleanupPage = null;
    // ================= Context A 续：本次新增三大功能验收 =================
    await runTest('11. 关联记忆区：折叠展开、词族母词、弹窗叠加 Esc 逐层关闭与易混「练这组」', async () => {
      await clearPinAndRestore(page);
      await page.click('[data-testid="nav-practice"]');
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      await selectSingleMode(page, 'recog');

      // 翻面区可折叠关联记忆
      await page.click('[data-testid="reveal-btn"]');
      await page.locator('[data-testid="reveal-area"]').waitFor({ state: 'visible' });
      const revBox = page.locator('[data-testid="reveal-area"] [data-testid="assoc-box"]');
      await revBox.waitFor({ state: 'visible' });
      const revToggle = revBox.locator('[data-testid="assoc-toggle"]');
      assert.ok((await revToggle.innerText()).includes('▶ 关联记忆'));
      await revToggle.click();
      assert.ok((await revToggle.innerText()).includes('▼ 关联记忆'));
      await revBox.locator('[data-testid="assoc-body"]').waitFor({ state: 'visible' });

      // 详情弹窗：prediction 词族含母词 predict，点击后叠加弹窗，Esc 逐层关闭
      await page.evaluate(() => window.TrainerApp.openWordDetail('prediction'));
      await page.locator('.modal-backdrop').last().waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/practice', '详情弹窗叠加不得改变双页路由');
      let topDlg = page.locator('.modal-backdrop').last();
      await topDlg.locator('[data-testid="assoc-toggle"]').click();
      const famRow = topDlg.locator('[data-row="fam"]');
      await famRow.waitFor({ state: 'visible' });
      assert.ok((await famRow.innerText()).includes('predict'), 'prediction 词族应包含母词 predict');
      assert.ok((await famRow.innerText()).includes('母词'), '词族行应标注母词');

      await famRow.locator('.assoc-chip[data-word-key="predict"]').click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('.modal-backdrop').count(), 2, '点击关联词应叠加第二层详情弹窗');
      topDlg = page.locator('.modal-backdrop').last();
      assert.equal((await topDlg.locator('.detail-word').innerText()).trim(), 'predict');

      await page.keyboard.press('Escape');
      await page.waitForTimeout(120);
      assert.equal(await page.locator('.modal-backdrop').count(), 1, 'Esc 应只关闭最上层弹窗');
      assert.equal(await page.evaluate(() => location.hash), '#/practice');
      await page.keyboard.press('Escape');
      await page.locator('.modal-backdrop').waitFor({ state: 'detached' });

      // 易混行：affect 与 effect 一句话辨析 + 练这组按钮跳转专练
      await page.evaluate(() => window.TrainerApp.openWordDetail('affect'));
      topDlg = page.locator('.modal-backdrop').last();
      await topDlg.locator('[data-testid="assoc-toggle"]').click();
      const confRow = topDlg.locator('[data-row="conf"]');
      await confRow.waitFor({ state: 'visible' });
      assert.ok((await confRow.innerText()).includes('一句话辨析') || (await confRow.locator('.conf-ex').count()) > 0);
      await confRow.locator('[data-testid="conf-practice-btn"]').first().click();
      await page.locator('.modal-backdrop').waitFor({ state: 'detached' });
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/practice');
      assert.ok((await page.locator('.practice-bar').innerText()).includes('易混辨析'), '练习栏应显示易混锁定范围胶囊');
      await clearPinAndRestore(page);
    });

    await runTest('12. 支点管理弹窗：粘贴/搜索标记熟词支点持久化与锚点绿标', async () => {
      await clearPinAndRestore(page);
      await page.click('[data-testid="nav-practice"]');
      await page.click('[data-testid="anchor-mgr-btn"]');
      const dlg = page.locator('.modal-backdrop').last();
      await dlg.locator('[data-testid="anchor-paste-input"]').waitFor({ state: 'visible' });
      await dlg.locator('[data-testid="anchor-paste-input"]').fill('predict maintain develop');
      await dlg.locator('[data-testid="anchor-paste-add"]').click();
      await page.waitForFunction(() => {
        const s = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
        return (s.knownAnchors || []).includes('predict') && (s.knownAnchors || []).includes('develop');
      }, null, { timeout: 4000 });
      assert.ok((await dlg.locator('[data-testid="anchor-manual-list"]').innerText()).includes('maintain'));

      await dlg.locator('[data-testid="anchor-search-input"]').fill('depend');
      await page.waitForTimeout(150);
      await dlg.locator('[data-testid="anchor-add-one"]').first().click();
      await dlg.locator('[data-testid="anchor-paste-input"]').waitFor({ state: 'visible' }); // draw() 后重新挂载

      await page.keyboard.press('Escape');
      await page.locator('.modal-backdrop').waitFor({ state: 'detached' });

      // 在 prediction 详情展开关联区，predict 已标支点，关联 chip 应有 is-anchor 绿标
      await page.evaluate(() => window.TrainerApp.openWordDetail('prediction'));
      const d2 = page.locator('.modal-backdrop').last();
      await d2.locator('[data-testid="assoc-toggle"]').click();
      const predChip = d2.locator('[data-row="fam"] .assoc-chip[data-word-key="predict"]');
      await predChip.waitFor({ state: 'visible' });
      assert.ok(await predChip.evaluate(el => el.classList.contains('is-anchor')), '已掌握支点词 chip 应带 is-anchor 标记');

      // 详情内支点按钮切换
      await d2.locator('[data-testid="detail-anchor-btn"]').click();
      await page.waitForTimeout(100);
      const manualAfter = await page.evaluate(() => window.TrainerApp.getState().knownAnchors);
      assert.ok(manualAfter.includes('prediction'), '点击详情「标为熟词支点」后 knownAnchors 应包含该词');
      await page.keyboard.press('Escape');
      await page.locator('.modal-backdrop').waitFor({ state: 'detached' });
    });

    await runTest('13. 关联选词开关持久化、扩展词 develop 检索与支点加权', async () => {
      await clearPinAndRestore(page);
      await page.click('[data-testid="nav-practice"]');
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      const btn = page.locator('[data-testid="assoc-pick-btn"]');
      const initialOn = (await btn.innerText()).includes('开');
      assert.equal(initialOn, true, '关联选词默认开启');
      await btn.click();
      assert.ok((await btn.innerText()).includes('关'));
      await page.waitForFunction(() => {
        const s = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
        return s.settings && s.settings.assocPick === false;
      }, null, { timeout: 4000 });
      await btn.click();
      assert.ok((await btn.innerText()).includes('开'));
      await page.waitForFunction(() => {
        const s = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
        return s.settings && s.settings.assocPick === true;
      }, null, { timeout: 4000 });

      // 关系数据已加载，develop 作为扩展词进 byKey 但不污染默认词库 store.all
      const info = await page.evaluate(() => {
        const app = window.TrainerApp, Core = window.TrainerCore, R = app.getRelationIndex();
        const anchorSet = Core.computeAnchorSet({}, ['develop']);
        const sc = Core.scoreAssociationTarget('development', { rel: R, anchorSet, frq: 448, tags: [] });
        const cold = Core.scoreAssociationTarget('development', { rel: R, anchorSet: new Set(), frq: 448, tags: [] });
        return {
          hasByKey: app.store.byKey.has('develop'),
          extFlag: !!(app.store.byKey.get('develop') || {}).ext,
          inStoreAll: app.store.all.some(w => w.key === 'develop'),
          sc, cold,
        };
      });
      assert.ok(info.hasByKey && info.extFlag, 'develop 应作为 ext 词条存在于 byKey');
      assert.equal(info.inStoreAll, false, 'develop 不应混入默认考试词库 store.all');
      assert.ok(info.sc.score > 0 && info.sc.anchors.includes('develop'), '已知 develop 应给 development 推荐分');
      assert.equal(info.cold.score, 0);

      // 词库页搜索 develop 能查到并打开详情
      await page.click('[data-testid="nav-vocab"]');
      await page.click('[data-testid="tab-all"]');
      await page.fill('[data-testid="search-input"]', 'develop');
      await page.waitForTimeout(250);
      const devRow = page.locator('[data-testid="vocab-row"][data-word="develop"]');
      await devRow.first().waitFor({ state: 'visible' });
      await devRow.first().click();
      const dd = page.locator('.modal-backdrop').last();
      await dd.locator('.detail-word').waitFor({ state: 'visible' });
      assert.equal((await dd.locator('.detail-word').innerText()).trim(), 'develop');
      await dd.locator('[data-testid="assoc-toggle"]').click();
      await dd.locator('[data-row="fam"]').waitFor({ state: 'visible' });
      assert.ok((await dd.locator('[data-row="fam"]').innerText()).includes('development'));
      await page.keyboard.press('Escape');
      await page.locator('.modal-backdrop').waitFor({ state: 'detached' });
      await page.fill('[data-testid="search-input"]', '');
    });

    await runTest('14. 支点提示：仅初次学习可见（recog 直显、输出防剧透、reviews>0 复习隐藏）', async () => {
      await clearPinAndRestore(page);
      await page.click('[data-testid="nav-practice"]');
      // 清空进度，仅保留手动支点 predict，练 prediction
      await page.evaluate(() => {
        const s = window.TrainerApp.getState();
        s.progress = {}; s.daily = {};
        s.knownAnchors = ['predict'];
        s.settings.assocPick = true;
        s.settings.selectedModes = ['recog'];
      });
      await selectSingleMode(page, 'recog');
      await page.evaluate(() => window.TrainerApp.pinAndPractice(new Set(['prediction']), '支点提示测试'));
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      await page.waitForTimeout(150);

      // recog 初次学习直接显示「支点联想」
      const hint = page.locator('[data-testid="anchor-hint"]');
      await hint.waitFor({ state: 'visible', timeout: 5000 });
      assert.ok((await hint.innerText()).includes('支点联想') && (await hint.innerText()).includes('predict'));
      assert.equal(await page.locator('[data-testid="anchor-hint-btn"]').count(), 0, 'recog 模式应直接显示而非按钮');

      // zh2en 模式给可点开的小按钮避免剧透拼写
      await selectSingleMode(page, 'zh2en');
      await page.locator('[data-testid="anchor-hint-btn"]').waitFor({ state: 'visible', timeout: 5000 });
      assert.ok(!(await hint.isVisible()), 'zh2en 初始不应直接展开支点拼写提示');
      await page.click('[data-testid="anchor-hint-btn"]');
      await page.locator('[data-testid="anchor-hint"]').waitFor({ state: 'visible' });

      // 该模式 reviews > 0 后不再显示提示（复习脱离关联线索）
      await page.evaluate(() => {
        const Core = window.TrainerCore;
        const s = window.TrainerApp.getState();
        const st = Core.initialSkillState(Date.now());
        st.reviews = 2; st.mastery = 40;
        if (!s.progress.prediction) s.progress.prediction = { skills: {} };
        s.progress.prediction.skills.zh2en = st;
      });
      await page.locator('.practice-bar button:has-text("换一组")').click();
      await page.waitForTimeout(200);
      assert.equal(await page.locator('[data-testid="anchor-hint"]').count(), 0, 'reviews>0 复习题不得显示支点提示');
      assert.equal(await page.locator('[data-testid="anchor-hint-btn"]').count(), 0);

      await clearPinAndRestore(page);
      await page.evaluate(() => { window.TrainerApp.getState().knownAnchors = []; });
    });

    await runTest('15. 场景串词离线弹窗：即时生成、换场景/换一组、朗读控制与听音填词核对', async () => {
      await clearPinAndRestore(page);
      await page.click('[data-testid="nav-practice"]');
      await page.click('[data-testid="scene-passage-btn"]');
      const dlg = page.locator('.modal-backdrop').last();
      await dlg.locator('[data-testid="scene-passage"]').waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await page.evaluate(() => location.hash), '#/practice', '场景串词弹窗不新增路由页');
      assert.equal(await page.locator('.nav-tab').count(), 2, '顶部导航仍只有练习与词库两项');

      let words = await dlg.locator('[data-testid="scene-word-chip"]').allTextContents();
      assert.ok(words.length >= 5 && words.length <= 8, `目标词数应在 5–8 之间，实际 ${words.length}`);
      const en1 = await dlg.locator('[data-testid="scene-passage"]').innerText();
      assert.ok(en1.length > 60 && !en1.includes('{'), '离线短文应立即生成且无残留占位符');
      assert.ok((await dlg.locator('.scene-sent-zh').first().innerText()).trim().length > 2, '应带中文翻译');

      // 指定场景与换一组
      await dlg.locator('[data-testid="scene-select"]').selectOption('dev');
      await dlg.locator('[data-testid="scene-passage"]').waitFor({ state: 'visible' });
      assert.ok((await dlg.locator('.scene-meta').innerText()).includes('软件开发'));
      await dlg.locator('[data-testid="scene-regen-btn"]').click();
      await page.waitForTimeout(100);
      const en2 = await dlg.locator('[data-testid="scene-passage"]').innerText();
      assert.ok(en2.length > 60 && !en2.includes('{'));

      // 整段朗读启动与停止（定时推进，不依赖音频网络）
      await dlg.locator('[data-testid="scene-play-all"]').click();
      await page.waitForTimeout(250);
      assert.ok(await dlg.locator('.scene-sent.is-reading').count() >= 1, '点击整段朗读后应高亮当前朗读句');
      await dlg.locator('[data-testid="scene-stop"]').click();
      assert.equal(await dlg.locator('.scene-sent.is-reading').count(), 0, '点击停止后取消高亮');

      // 听音填词核对：先全错再全对
      await dlg.locator('[data-testid="scene-tab-listen"]').click();
      const blanks = dlg.locator('[data-testid="scene-blank-input"]');
      const nB = await blanks.count();
      assert.ok(nB >= 5, `听音填词至少应挖出 5 处目标词，实际 ${nB}`);

      // 在输入框内按数字键 3 不应触发全局自评快捷键
      const dayRevBefore = await page.evaluate(() => {
        const d = window.TrainerApp.getState().daily || {};
        return Object.values(d).reduce((s, x) => s + ((x && x.reviews) || 0), 0);
      });
      await blanks.nth(0).focus();
      await page.keyboard.press('3');
      const dayRevAfter = await page.evaluate(() => {
        const d = window.TrainerApp.getState().daily || {};
        return Object.values(d).reduce((s, x) => s + ((x && x.reviews) || 0), 0);
      });
      assert.equal(dayRevBefore, dayRevAfter, '弹窗输入框内按数字键不得触发练习评分');

      for (let i = 0; i < nB; i++) await blanks.nth(i).fill('zzzzzz');
      await dlg.locator('[data-testid="scene-listen-check"]').click();
      assert.ok((await dlg.locator('[data-testid="scene-listen-score"]').innerText()).includes(`答对 0 / ${nB}`));
      for (let i = 0; i < nB; i++) await blanks.nth(i).fill(await blanks.nth(i).getAttribute('data-ans'));
      await dlg.locator('[data-testid="scene-listen-check"]').click();
      assert.ok((await dlg.locator('[data-testid="scene-listen-score"]').innerText()).includes(`答对 ${nB} / ${nB}`));
      assert.equal(await dlg.locator('.scene-blank.ok-blank').count(), nB);

      await page.keyboard.press('Escape');
      await page.locator('.modal-backdrop').waitFor({ state: 'detached' });
    });

    await runTest('16. 场景串词：中译英复述对照自评入 FSRS、带去独立练与 AI 场景短文 Mock 通道', async () => {
      await clearPinAndRestore(page);
      // 确保当前 runtimeKey 为空，测未配 Key 温和降级
      await page.evaluate(() => { window.UIKit.AIClient.runtimeKey = ''; window.TrainerApp.getState().settings.aiKey = ''; });
      await page.click('[data-testid="nav-practice"]');
      await page.click('[data-testid="scene-passage-btn"]');
      const dlg = page.locator('.modal-backdrop').last();
      await dlg.locator('[data-testid="scene-passage"]').waitFor({ state: 'visible' });

      // 无 Key 点 AI 润色：温和提示且离线短文保留
      await dlg.locator('[data-testid="scene-ai-btn"]').click();
      await dlg.locator('[data-testid="scene-ai-nokey"]').waitFor({ state: 'visible' });
      await dlg.locator('[data-testid="scene-ai-btn"]').click(); // 再点一次也不报错
      assert.ok((await dlg.locator('[data-testid="scene-passage"]').innerText()).length > 60);

      // 记录整段英文，用于复述对照
      const origSentEn = await dlg.locator('.scene-sent .sent-txt').allTextContents();
      const origEn = origSentEn.join(' ');
      const batchWords = await dlg.locator('[data-testid="scene-word-chip"]').evaluateAll(els => els.map(e => e.dataset.wordKey));

      // 中译英复述：只看中文 + 输入复述 + 对照原文 + 自评落 produce
      await dlg.locator('[data-testid="scene-tab-recite"]').click();
      await dlg.locator('[data-testid="scene-recite-zh"]').waitFor({ state: 'visible' });
      await dlg.locator('[data-testid="scene-recite-input"]').fill(origEn);
      await dlg.locator('[data-testid="scene-recite-grade"]').click();
      const resBox = dlg.locator('[data-testid="scene-recite-result"]');
      await resBox.locator('text=相似度').waitFor({ state: 'visible' });
      await dlg.locator('[data-testid="scene-self-3"]').click();
      await dlg.locator('[data-testid="scene-recite-saved"]').waitFor({ state: 'visible' });
      const savedCheck = await page.evaluate((ks) => {
        const s = window.TrainerApp.getState();
        return ks.every(k => s.progress[k] && s.progress[k].skills && s.progress[k].skills.produce && s.progress[k].skills.produce.reviews >= 1);
      }, batchWords);
      assert.ok(savedCheck, '自评后本批目标词的 produce 能力 reviews 均应增加并落库');

      // 把这批词带去独立练：跳回 #/practice、范围锁定、无支点提示
      await dlg.locator('[data-testid="scene-practice-btn"]').click();
      await page.locator('.modal-backdrop').waitFor({ state: 'detached' });
      await page.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      assert.equal(await page.evaluate(() => location.hash), '#/practice');
      assert.ok((await page.locator('.practice-bar').innerText()).includes('场景串词·独立练'));
      assert.equal(await page.locator('[data-testid="anchor-hint"]').count(), 0, '带去独立练后不应出现支点提示');
      assert.equal(await page.locator('[data-testid="anchor-hint-btn"]').count(), 0);
      await clearPinAndRestore(page);

      // 配置直连 Mock 测 AI「生成例句」通道场景润色
      await page.click('[data-testid="open-settings"]');
      await page.click('[data-testid="settings-tab-ai"]');
      await page.locator('.settings-pane select').first().selectOption('custom');
      await page.waitForTimeout(80);
      const inputs = page.locator('.settings-pane input[type="text"]');
      await inputs.nth(0).fill(mockBase);
      await inputs.nth(1).fill('mock-model');
      await page.fill('[data-testid="ai-key-input"]', 'sk-scene-mock-key-123');
      await page.locator('[data-testid="ai-key-input"]').press('Tab');
      await page.keyboard.press('Escape');
      await page.locator('.modal-backdrop').waitFor({ state: 'detached' });
      await page.evaluate(() => { window.UIKit.AIClient.runtimeKey = 'sk-scene-mock-key-123'; });

      mockState.requests.length = 0;
      await page.click('[data-testid="scene-passage-btn"]');
      const dlg2 = page.locator('.modal-backdrop').last();
      await dlg2.locator('[data-testid="scene-passage"]').waitFor({ state: 'visible' });
      await dlg2.locator('[data-testid="scene-select"]').selectOption('dev');
      await dlg2.locator('[data-testid="scene-passage"]').waitFor({ state: 'visible' });
      await dlg2.locator('[data-testid="scene-ai-btn"]').click();
      await dlg2.locator('[data-testid="scene-restore-offline"]').waitFor({ state: 'visible', timeout: 20000 });
      assert.ok((await dlg2.locator('.scene-meta').innerText()).includes('AI 润色版'));

      const sentReq = mockState.requests.find(r => r.body && Array.isArray(r.body.messages) && r.body.messages.some(m => typeof m.content === 'string' && m.content.includes('小短文')));
      assert.ok(sentReq, 'AI 润色应发出小短文生成请求');
      const userText = sentReq.body.messages.filter(m => m.role === 'user').map(m => m.content).join('\n');
      assert.ok(userText.includes('软件开发'), '场景请求应包含场景名「软件开发」');
      assert.ok(sentReq.auth === 'Bearer sk-scene-mock-key-123', '请求应携带配置的 Key');

      // 恢复离线模板版
      await dlg2.locator('[data-testid="scene-restore-offline"]').click();
      assert.ok((await dlg2.locator('.scene-meta').innerText()).includes('离线模板即时生成'));
      await page.keyboard.press('Escape');
      await page.locator('.modal-backdrop').waitFor({ state: 'detached' });
      await page.evaluate(() => { window.UIKit.AIClient.runtimeKey = ''; window.TrainerApp.getState().settings.aiKey = ''; });
    });

    // ================= Context B：离线 file:// 双击直开验证 =================
    defaultCleanupPage = null;
    await runTest('17. file:// 协议直接打开 index.html（模拟双击本地文件）正常练习', async () => {
      const ctxFile = await browser.newContext({ viewport: { width: 1366, height: 900 } });
      const p2 = await ctxFile.newPage();
      watchPage(p2, 'file');
      const fileUrl = pathToFileURL(path.join(ROOT, 'index.html')).href;
      await p2.goto(fileUrl, { waitUntil: 'domcontentloaded' });
      await p2.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
      assert.equal(await p2.evaluate(() => window.VOCAB_DATA.words.length), 6158);
      await p2.click('[data-testid="reveal-btn"]');
      await p2.locator('[data-testid="reveal-area"]').waitFor({ state: 'visible' });
      await ctxFile.close();
    });

    // ================= Context C：干净数据截图与视觉检查 =================
    await runTest('18. 双主题截图、桌面与手机端无横向溢出检查', async () => {
      const ctxShot = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'zh-CN' });
      const ps = await ctxShot.newPage();
      watchPage(ps, 'shot');
      await ps.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await ps.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
      await ps.waitForTimeout(600);

      await selectSingleMode(ps, 'recog');
      await ps.waitForTimeout(200);
      await ps.screenshot({ path: path.join(shotsDir, '01-practice-night.png') });

      await ps.click('[data-testid="reveal-btn"]');
      await ps.locator('[data-testid="reveal-area"]').waitFor({ state: 'visible' });
      await ps.waitForTimeout(200);
      await ps.screenshot({ path: path.join(shotsDir, '02-practice-revealed.png') });

      // 浅色晨曦卷轴主题
      await ps.locator('.top-actions button').first().click();
      await ps.waitForTimeout(350);
      assert.equal(await ps.evaluate(() => document.documentElement.getAttribute('data-theme')), 'dawn');
      await ps.screenshot({ path: path.join(shotsDir, '03-practice-dawn.png') });

      // 切回星夜主题并拍词库页
      await ps.locator('.top-actions button').first().click();
      await ps.waitForTimeout(350);
      assert.equal(await ps.evaluate(() => document.documentElement.getAttribute('data-theme')), 'night');
      await ps.click('[data-testid="nav-vocab"]');
      await ps.locator('[data-testid="vocab-table"]').waitFor({ state: 'visible' });
      await ps.waitForTimeout(200);
      await ps.screenshot({ path: path.join(shotsDir, '04-vocab-night.png') });

      await ps.locator('.top-actions button').first().click();
      await ps.waitForTimeout(350);
      await ps.screenshot({ path: path.join(shotsDir, '05-vocab-dawn.png') });
      await ps.locator('.top-actions button').first().click();
      await ps.waitForTimeout(200);

      // 详情弹窗（含能力表与 AI 面板）
      await ps.fill('[data-testid="search-input"]', 'maintain');
      await ps.waitForTimeout(250);
      await ps.locator('[data-testid="vocab-row"][data-word="maintain"]').first().click();
      await ps.locator('[role="dialog"]').waitFor({ state: 'visible' });
      await ps.waitForTimeout(200);
      await ps.screenshot({ path: path.join(shotsDir, '06-detail-modal.png') });
      await ps.keyboard.press('Escape');

      // 桌面无横向溢出
      assert.ok(await ps.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), '桌面端不应横向溢出');

      // 手机视口 390x844 检查练习页与词库页
      await ps.setViewportSize({ width: 390, height: 844 });
      await ps.click('[data-testid="nav-practice"]');
      await ps.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      await ps.waitForTimeout(250);
      const pScrollW = await ps.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(pScrollW <= 391, `手机端练习页不应横向溢出，实际 scrollWidth=${pScrollW}`);
      await ps.screenshot({ path: path.join(shotsDir, '07-mobile-practice.png') });

      await ps.click('[data-testid="nav-vocab"]');
      await ps.locator('[data-testid="filter-tabs"]').waitFor({ state: 'visible' });
      await ps.waitForTimeout(250);
      const vScrollW = await ps.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(vScrollW <= 391, `手机端词库页不应横向溢出，实际 scrollWidth=${vScrollW}`);
      await ps.screenshot({ path: path.join(shotsDir, '08-mobile-vocab.png') });

      await ctxShot.close();
    });

    // ================= Context D：新功能视觉截图与弹窗无横向溢出检查 =================
    await runTest('19. 新功能双主题视觉截图（关联记忆/场景串词）与弹窗宽度检查', async () => {
      const ctxNew = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'zh-CN' });
      const pn = await ctxNew.newPage();
      watchPage(pn, 'new-shots');
      await pn.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await pn.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
      await pn.evaluate(() => {
        const s = window.TrainerApp.getState();
        s.knownAnchors = ['predict', 'maintain', 'develop'];
        s.settings.assocPick = true;
      });
      await selectSingleMode(pn, 'recog');
      await pn.evaluate(() => window.TrainerApp.pinAndPractice(new Set(['prediction']), '视觉验收'));
      await pn.locator('[data-testid="practice-card"]').waitFor({ state: 'visible' });
      await pn.locator('[data-testid="anchor-hint"]').waitFor({ state: 'visible' });
      await pn.click('[data-testid="reveal-btn"]');
      await pn.locator('[data-testid="reveal-area"]').waitFor({ state: 'visible' });
      await pn.locator('[data-testid="reveal-area"] [data-testid="assoc-toggle"]').click();
      await pn.waitForTimeout(200);
      await pn.locator('.assoc-box').last().scrollIntoViewIfNeeded();
      await pn.screenshot({ path: path.join(shotsDir, '09-assoc-memory-night.png') });

      // 切浅色晨曦主题拍展开关联记忆
      await closeOpenModals(pn);
      await pn.locator('.top-actions button').first().click();
      await pn.waitForTimeout(300);
      await pn.evaluate(() => window.TrainerApp.openWordDetail('prediction'));
      const dlgN = pn.locator('.modal-backdrop').last();
      await dlgN.locator('[data-testid="assoc-toggle"]').click();
      await dlgN.locator('[data-row="fam"]').waitFor({ state: 'visible' });
      await pn.waitForTimeout(150);
      await pn.screenshot({ path: path.join(shotsDir, '10-assoc-memory-dawn.png') });
      await closeOpenModals(pn);

      // 切回深色拍场景串词弹窗
      await pn.locator('.top-actions button').first().click();
      await pn.waitForTimeout(300);
      await pn.click('[data-testid="nav-practice"]');
      await pn.click('[data-testid="scene-passage-btn"]');
      const sDlg = pn.locator('.modal-backdrop').last();
      await sDlg.locator('[data-testid="scene-passage"]').waitFor({ state: 'visible' });
      await sDlg.locator('[data-testid="scene-select"]').selectOption('dev');
      await pn.waitForTimeout(150);
      await pn.screenshot({ path: path.join(shotsDir, '11-scene-modal-night.png') });
      const boxW = await sDlg.locator('.modal').evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
      assert.ok(boxW.sw <= boxW.cw + 2, `场景弹窗内部不应横向溢出：${JSON.stringify(boxW)}`);

      await sDlg.locator('[data-testid="scene-tab-listen"]').click();
      await sDlg.locator('[data-testid="scene-listen-passage"]').waitFor({ state: 'visible' });
      await pn.waitForTimeout(100);
      await pn.screenshot({ path: path.join(shotsDir, '12-scene-listen-night.png') });
      await closeOpenModals(pn);

      // 手机端打开场景弹窗不撑破视口
      await pn.setViewportSize({ width: 390, height: 844 });
      await pn.click('[data-testid="scene-passage-btn"]');
      await pn.locator('[data-testid="scene-passage"]').waitFor({ state: 'visible' });
      await pn.waitForTimeout(150);
      assert.ok(await pn.evaluate(() => document.documentElement.scrollWidth <= 391), '手机端场景串词弹窗不应横向溢出');
      await ctxNew.close();
    });

    await ctx.close();

    // ================= 持久化加固与学习记录视图专项（20–27，均用独立隔离上下文） =================
    async function newIsolatedPage(contextOpts, label, initScript) {
      const c = await browser.newContext(Object.assign({ viewport: { width: 1366, height: 900 }, acceptDownloads: true, locale: 'zh-CN' }, contextOpts || {}));
      c.setDefaultTimeout(15000);
      if (initScript) await c.addInitScript(initScript);
      const pg = await c.newPage();
      watchPage(pg, label);
      return { c, pg };
    }

    async function rateRecogOnce(page, key) {
      await page.keyboard.press('Space');
      await page.locator('[data-testid="reveal-area"]').first().waitFor({ state: 'visible' });
      await page.keyboard.press(String(key || 3));
      await page.waitForTimeout(290);
    }

    await runTest('20. 评分在同一同步任务内立即落盘（非防抖），学习记录弹窗展示今日/明细并可点开单词详情', async () => {
      const { c, pg } = await newIsolatedPage({}, 'persist-sync');
      try {
        await pg.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await pg.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await selectSingleMode(pg, 'recog');
        await pg.evaluate(() => {
          const cb = document.querySelector('[data-testid="mode-select"] input[data-mode="recog"]');
          if (cb && !cb.checked) cb.click();
        });
        const res = await pg.evaluate(() => {
          const revBtn = document.querySelector('[data-testid="reveal-btn"]');
          if (revBtn) revBtn.click();
          const raw0 = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
          const before = (raw0.recentReviews || []).length;
          const btn = document.querySelector('[data-testid="rate-3"]');
          if (!btn) return { err: 'rate-3 button missing after reveal' };
          btn.click();
          const afterRaw = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
          return {
            before,
            after: (afterRaw.recentReviews || []).length,
            progressCount: Object.keys(afterRaw.progress || {}).length,
            snapIdx: afterRaw.sessionSnap && afterRaw.sessionSnap.idx,
          };
        });
        assert.equal(res.err, undefined, res.err);
        assert.equal(res.after, res.before + 1, '点击评分后同一同步任务内 localStorage 的 recentReviews 必须立即 +1（不能依赖防抖定时器）');
        assert.ok(res.progressCount >= 1, '进度已同步写入 localStorage');
        assert.ok(res.snapIdx >= 1, '断点快照 idx 在题号递增后保存');

        await pg.click('[data-testid="study-record-btn"]');
        const dlg = pg.locator('.modal-backdrop').last();
        await dlg.locator('[data-testid="study-record-modal"]').waitFor({ state: 'visible' });
        const todayTxt = await dlg.locator('[data-testid="today-summary"]').innerText();
        assert.ok(todayTxt.includes('今日练习次数') && todayTxt.includes('认识'), '今日概览展示练习次数与评级分布');
        const itemCount = await dlg.locator('[data-testid="recent-review-item"]').count();
        assert.ok(itemCount >= 1, '最近评分明细至少有 1 条记录');
        assert.equal((await dlg.locator('[data-testid="storage-health-pill"]').innerText()).trim(), '自动保存正常');

        // 点击明细里的单词链接：叠加详情弹窗，Esc 逐层关闭后学习记录弹窗仍在
        await dlg.locator('[data-testid="record-word-link"]').first().click();
        await pg.locator('.modal-backdrop').nth(1).waitFor({ state: 'visible' });
        assert.equal(await pg.locator('.modal-backdrop').count(), 2, '单词详情叠加在学习记录弹窗之上');
        await pg.keyboard.press('Escape');
        await pg.waitForFunction(() => document.querySelectorAll('.modal-backdrop').length === 1);
        assert.ok(await pg.locator('[data-testid="study-record-modal"]').isVisible(), 'Esc 关闭详情后学习记录弹窗保留');
        await pg.keyboard.press('Escape');
        await pg.locator('.modal-backdrop').waitFor({ state: 'detached' });
      } finally { await c.close(); }
    });

    await runTest('21. visibilitychange(hidden) 与 pagehide 生命周期事件强制同步落盘未保存修改', async () => {
      const { c, pg } = await newIsolatedPage({}, 'persist-lifecycle');
      try {
        await pg.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await pg.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        const lifeCheck = await pg.evaluate(() => {
          const now = Date.now();
          const st = window.TrainerApp.getState();
          // 仅改内存、不调用保存，模拟还没触发定时器时被切后台/锁屏
          st.progress.lifecyclevis = { skills: { recog: { reviews: 1, lastReview: now, mastery: 55 } }, lastTouched: now };
          const origDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
          try { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); } catch (e) {}
          document.dispatchEvent(new Event('visibilitychange'));
          const afterVis = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
          const visPersisted = Boolean(afterVis.progress && afterVis.progress.lifecyclevis);

          st.progress.lifecyclehide = { skills: { spell: { reviews: 2, lastReview: now + 1, mastery: 60 } }, lastTouched: now + 1 };
          window.dispatchEvent(new PageTransitionEvent('pagehide'));
          const afterHide = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
          const hidePersisted = Boolean(afterHide.progress && afterHide.progress.lifecyclehide && afterHide.progress.lifecyclehide.skills.spell);

          if (origDesc) Object.defineProperty(document, 'visibilityState', origDesc);
          else { try { delete document.visibilityState; } catch (e) {} }
          return { visPersisted, hidePersisted };
        });
        assert.ok(lifeCheck.visPersisted, 'visibilitychange 切后台时立即把内存进度写入 localStorage');
        assert.ok(lifeCheck.hidePersisted, 'pagehide 页面隐藏/关闭前立即把内存进度写入 localStorage');
      } finally { await c.close(); }
    });

    await runTest('22. 多标签页并发写前合并与 storage 事件同步：旧标签页保存绝不抹掉新标签页进度', async () => {
      const { c, pg: pA } = await newIsolatedPage({}, 'multi-tab-A');
      const pB = await c.newPage();
      watchPage(pB, 'multi-tab-B');
      try {
        await pA.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await pA.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await pB.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await pB.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await selectSingleMode(pA, 'recog');

        await rateRecogOnce(pA, 3);
        await rateRecogOnce(pA, 2);
        const sA = await readStore(pA);
        const ratedKeys = (sA.recentReviews || []).slice(-2).map(r => r.key);
        assert.equal(ratedKeys.length, 2);

        // pB 内存里删掉 pA 刚练的进度再触发写盘，writeNow 必须先合并磁盘保护新记录
        await pB.evaluate((keys) => {
          const st = window.TrainerApp.getState();
          for (const k of keys) delete st.progress[k];
          st.settings.sound = !st.settings.sound;
          window.TrainerStorage.flush();
        }, ratedKeys);

        const mergedDisk = await readStore(pA);
        for (const k of ratedKeys) {
          assert.ok(mergedDisk.progress[k], `旧标签页写盘后 ${k} 的进度仍保留在 localStorage`);
        }
        const healedInB = await pB.evaluate(ks => ks.every(k => Boolean(window.TrainerApp.getState().progress[k])), ratedKeys);
        assert.ok(healedInB, '旧标签页内存也被合并修正为新进度');

        // storage 事件：pA 再练一个新词，pB 无需刷新即可在内存收到
        await rateRecogOnce(pA, 1);
        const sA2 = await readStore(pA);
        const newKey = sA2.recentReviews[sA2.recentReviews.length - 1].key;
        await pB.waitForFunction((k) => Boolean(window.TrainerApp.getState().progress[k]), newKey, { timeout: 4000 });
      } finally { await c.close(); }
    });

    await runTest('23. 禁用 localStorage（SecurityError）时不崩溃，给出明确受限提示且不误报为空间不足', async () => {
      const { c, pg } = await newIsolatedPage({}, 'no-localstorage', () => {
        const origGet = Storage.prototype.getItem;
        const origSet = Storage.prototype.setItem;
        Storage.prototype.getItem = function (k) {
          if (String(k).indexOf('englishTrainer') === 0) throw new DOMException('Access to localStorage is denied', 'SecurityError');
          return origGet.call(this, k);
        };
        Storage.prototype.setItem = function (k, v) {
          if (String(k).indexOf('englishTrainer') === 0) throw new DOMException('Access to localStorage is denied', 'SecurityError');
          return origSet.call(this, k, v);
        };
      });
      try {
        await pg.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await pg.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await pg.locator('[data-testid="storage-warning"]').waitFor({ state: 'visible' });
        const warnTxt = await pg.locator('[data-testid="storage-warning"]').innerText();
        assert.ok(warnTxt.includes('禁止访问浏览器本地存储'), '提示明确指出环境禁止访问本地存储：' + warnTxt);
        assert.ok(!warnTxt.includes('空间已满') && !warnTxt.includes('空间不足'), '不能把禁用存储误报成空间不足');
        assert.equal(await pg.evaluate(() => window.TrainerStorage.status.errorKind), 'security');

        await selectSingleMode(pg, 'recog');
        await rateRecogOnce(pg, 3);
        assert.equal(await pg.evaluate(() => window.TrainerApp.getState().recentReviews.length >= 1), true, '受限环境下本次会话内学习记录仍正常累计');
        // 备用 IndexedDB 镜像仍然写入
        await pg.waitForFunction(() => window.TrainerStorage.status.mirrors.indexedDB === true, null, { timeout: 5000 });

        await pg.click('[data-testid="study-record-btn"]');
        const dlg = pg.locator('.modal-backdrop').last();
        await dlg.locator('[data-testid="study-record-modal"]').waitFor({ state: 'visible' });
        assert.equal((await dlg.locator('[data-testid="storage-health-pill"]').innerText()).trim(), '自动保存受限');
        assert.ok((await dlg.locator('[data-testid="storage-error-text"]').innerText()).includes('禁止访问'));
      } finally { await c.close(); }
    });

    await runTest('24. 本地 localStorage 被清空后，自动从 IndexedDB 备用镜像恢复学习记录', async () => {
      const { c, pg: pm } = await newIsolatedPage({}, 'idb-mirror');
      try {
        await pm.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await pm.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await selectSingleMode(pm, 'recog');
        await rateRecogOnce(pm, 3);
        await rateRecogOnce(pm, 3);
        await pm.waitForFunction(() => window.TrainerStorage.status.mirrors.indexedDB === true, null, { timeout: 5000 });
        const ratedKeys = (await pm.evaluate(() => window.TrainerApp.getState().recentReviews.map(r => r.key))).slice(-2);
        assert.ok(ratedKeys.length >= 1);

        // 新开同上下文页面，但在应用脚本运行前清空 localStorage（模拟本地存储被清理、镜像仍在）
        const pm2 = await c.newPage();
        watchPage(pm2, 'idb-mirror-restore');
        await pm2.addInitScript(() => { try { localStorage.clear(); } catch (e) {} });
        await pm2.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await pm2.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await pm2.waitForFunction((ks) => ks.every(k => {
          const st = window.TrainerApp.getState();
          return st.progress[k] && st.progress[k].skills && st.progress[k].skills.recog && st.progress[k].skills.recog.reviews >= 1;
        }), ratedKeys, { timeout: 6000 });
        const restoredDisk = await readStore(pm2);
        assert.ok(ratedKeys.every(k => restoredDisk.progress && restoredDisk.progress[k]), '镜像恢复后已重新写回 localStorage');
      } finally { await c.close(); }
    });

    await runTest('25. 断点续练：刷新默认新组并提供「继续上次练习」条，点击恢复指定题序与词', async () => {
      const { c, pg } = await newIsolatedPage({}, 'resume-banner');
      try {
        await pg.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await pg.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await selectSingleMode(pg, 'recog');
        await rateRecogOnce(pg, 3);
        await rateRecogOnce(pg, 2);
        await rateRecogOnce(pg, 3);

        const snap = await pg.evaluate(() => JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}').sessionSnap);
        assert.ok(snap && snap.idx === 3 && snap.queue.length > 3, '刷新前 localStorage 里已存有 idx=3 的断点快照');
        const expectedNextW = snap.queue[3].w;

        await pg.reload({ waitUntil: 'domcontentloaded' });
        await pg.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        const banner = pg.locator('[data-testid="resume-banner"]');
        await banner.waitFor({ state: 'visible' });
        assert.ok((await banner.innerText()).includes('已练 3 题'), '续练条显示已练题数');

        await pg.click('[data-testid="resume-session-btn"]');
        await pg.locator('[data-testid="resume-banner"]').waitFor({ state: 'detached' });
        assert.ok((await pg.locator('[data-testid="progress-count"]').innerText()).trim().startsWith('3 /'), '恢复后进度计数从 3 题继续');
        const curWord = (await pg.locator('[data-testid="practice-word"]').innerText()).trim();
        assert.equal(curWord, expectedNextW, '恢复后当前题正是上次未做的第 4 题');

        // 再次刷新仍可选择忽略（只隐藏提示，不抹掉进度）
        await pg.reload({ waitUntil: 'domcontentloaded' });
        await pg.locator('[data-testid="resume-banner"]').waitFor({ state: 'visible', timeout: 20000 });
        await pg.click('[data-testid="dismiss-resume-btn"]');
        await pg.locator('[data-testid="resume-banner"]').waitFor({ state: 'detached' });
        const stAfterDismiss = await readStore(pg);
        assert.ok(stAfterDismiss.recentReviews.length >= 3, '点忽略不会清除已有学习记录');
      } finally { await c.close(); }
    });

    await runTest('26. 清空练习进度：不留旧断点快照，_resetAt 纪元阻止旧标签页写回已清进度', async () => {
      const { c, pg: c1 } = await newIsolatedPage({}, 'reset-epoch-1');
      const c2 = await c.newPage();
      watchPage(c2, 'reset-epoch-2');
      try {
        await c1.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await c1.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await c2.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await c2.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await selectSingleMode(c1, 'recog');
        await rateRecogOnce(c1, 3);
        await rateRecogOnce(c1, 3);

        await c1.click('[data-testid="open-settings"]');
        await c1.click('[data-testid="settings-tab-data"]');
        await c1.locator('[data-testid="reset-progress-btn"]').waitFor({ state: 'visible' });
        await c1.click('[data-testid="reset-progress-btn"]');
        await c1.locator('[data-testid="confirm-ok"]').waitFor({ state: 'visible' });
        await c1.click('[data-testid="confirm-ok"]');
        await c1.waitForFunction(() => {
          const s = JSON.parse(localStorage.getItem('englishTrainer.v1') || '{}');
          return s.progress && Object.keys(s.progress).length === 0 && s._resetAt > 0;
        });
        await c1.keyboard.press('Escape');
        await c1.locator('.modal-backdrop').first().waitFor({ state: 'detached' }).catch(() => {});
        const stAfterReset = await readStore(c1);
        assert.equal(stAfterReset.sessionSnap, null, '清空进度后不再残留旧续练快照');

        // 旧标签页 c2 带着重置前的旧进度写盘（lastReview < _resetAt），不能复活已清数据
        const resetAt = stAfterReset._resetAt;
        await c2.evaluate((rAt) => {
          const st = window.TrainerApp.getState();
          st.progress.ghostresurrect = { skills: { recog: { reviews: 9, lastReview: rAt - 60000, mastery: 90 } }, lastTouched: rAt - 60000 };
          st.recentReviews.push({ key: 'ghostresurrect', mode: 'recog', rating: 3, at: rAt - 60000 });
          st._resetAt = 0;
          window.TrainerStorage.flush();
        }, resetAt);

        const afterGhost = await readStore(c1);
        assert.equal(afterGhost.progress.ghostresurrect, undefined, '重置纪元之前的旧评分在写盘合并时被丢弃');
        assert.ok(!afterGhost.recentReviews.some(r => r.key === 'ghostresurrect'), '重置前的旧明细也不会复活');

        await c1.reload({ waitUntil: 'domcontentloaded' });
        await c1.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        assert.equal(await c1.locator('[data-testid="resume-banner"]').count(), 0, '清空进度后刷新不弹旧续练提示');
      } finally { await c.close(); }
    });

    await runTest('27. 场景复述自评写入 recentReviews 明细；学习记录导出备份与手机 390 宽度无溢出', async () => {
      const { c, pg } = await newIsolatedPage({}, 'scene-record-mobile');
      try {
        await pg.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await pg.locator('[data-testid="practice-card"]').waitFor({ state: 'visible', timeout: 20000 });
        await pg.click('[data-testid="scene-passage-btn"]');
        const dlg = pg.locator('.modal-backdrop').last();
        await dlg.locator('[data-testid="scene-passage"]').waitFor({ state: 'visible' });
        const origEn = (await dlg.locator('.scene-sent .sent-txt').allTextContents()).join(' ');
        await dlg.locator('[data-testid="scene-tab-recite"]').click();
        await dlg.locator('[data-testid="scene-recite-input"]').fill(origEn);
        await dlg.locator('[data-testid="scene-recite-grade"]').click();
        await dlg.locator('text=相似度').first().waitFor({ state: 'visible' });
        await dlg.locator('[data-testid="scene-self-2"]').click();
        await dlg.locator('[data-testid="scene-recite-saved"]').waitFor({ state: 'visible' });
        const prodReviews = await pg.evaluate(() => (window.TrainerApp.getState().recentReviews || []).filter(r => r.mode === 'produce' && r.rating === 2).length);
        assert.ok(prodReviews >= 1, '场景复述自评已写入 recentReviews（mode=produce）');

        await closeOpenModals(pg);
        await pg.click('[data-testid="study-record-btn"]');
        const rDlg = pg.locator('.modal-backdrop').last();
        await rDlg.locator('[data-testid="study-record-modal"]').waitFor({ state: 'visible' });
        const listTxt = await rDlg.locator('[data-testid="recent-review-list"]').innerText();
        assert.ok(listTxt.includes('翻译造句') && listTxt.includes('模糊'), '学习记录弹窗最近明细可见场景复述自评');

        const [dl] = await Promise.all([
          pg.waitForEvent('download'),
          rDlg.locator('[data-testid="export-study-backup-btn"]').click(),
        ]);
        assert.ok(/\.json$/.test(dl.suggestedFilename()), '一键导出学习备份生成 .json 文件');

        await pg.setViewportSize({ width: 390, height: 844 });
        await pg.waitForTimeout(150);
        assert.ok(await pg.evaluate(() => document.documentElement.scrollWidth <= 391), '手机端打开学习记录弹窗页面无横向溢出');
        const boxCheck = await rDlg.locator('.modal').evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
        assert.ok(boxCheck.sw <= boxCheck.cw + 2, `学习记录弹窗内部无横向溢出：${JSON.stringify(boxCheck)}`);
        await pg.screenshot({ path: path.join(shotsDir, '14-study-record-mobile.png') });

        await pg.keyboard.press('Escape');
        await pg.locator('.modal-backdrop').waitFor({ state: 'detached' });
        assert.ok(await pg.evaluate(() => document.documentElement.scrollWidth <= 391), '手机端练习页新增「学习记录」按钮后仍无横向溢出');
      } finally { await c.close(); }
    });

    await runTest('28. 全程零未捕获 JS 异常（pageerror 为 0）', async () => {
      assert.deepEqual(pageErrors, [], '不应有任何未捕获页面异常：\n' + pageErrors.join('\n'));
    });
  } finally {
    await browser.close();
    webSrv.close();
    aiSrv.close();
    try { proxy.child.kill(); } catch (e) {}
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\n========== E2E 汇总：${results.length - failed.length} / ${results.length} 通过 ==========`);
  if (failed.length) {
    fs.writeFileSync(path.join(tmpDir, 'failures.json'), JSON.stringify(failed, null, 2));
    console.error('失败详情保存在：' + path.join(tmpDir, 'failures.json'));
    process.exit(1);
  }
}

main().catch(err => { console.error('E2E 致命错误：', err); process.exit(1); });
