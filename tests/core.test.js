'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const FSRS = require(path.join(__dirname, '..', 'src', 'vendor', 'ts-fsrs.cjs'));
const Core = require(path.join(__dirname, '..', 'src', 'core.js'));

const NOW = Date.parse('2026-12-25T08:00:00.000Z');

function sampleWord(over = {}) {
  return Object.assign({
    w: 'maintain', ph: 'meɪnˈteɪn', uk: 'meɪnˈteɪn', us: 'meɪnˈteɪn',
    tr: ['v. 保持；维持'], c: [['maintain contact with', '与…保持联系']],
    e: [{ en: 'We must maintain contact with customers.', zh: '我们必须与客户保持联系。', src: '测试' }],
    tags: ['cet4'], forms: { '过去式': 'maintained' }, en: [], syn: [], fam: [], mn: '', disc: '', co: 4, ox: 1, frq: 1000
  }, over);
}

test('entry codec pack/unpack roundtrip preserves fields and tag mask', () => {
  const w = sampleWord({ tags: ['cet4', 'ky'] });
  const packed = Core.packEntry(w);
  assert.equal(packed[7], 5);
  const unpacked = Core.unpackEntry(packed);
  assert.equal(unpacked.w, 'maintain');
  assert.deepEqual(unpacked.tags, ['cet4', 'ky']);
  assert.deepEqual(unpacked.tr, w.tr);
  assert.deepEqual(unpacked.c, w.c);
  assert.deepEqual(unpacked.e, w.e);
  assert.equal(unpacked.ph, 'meɪnˈteɪn');
  assert.equal(unpacked.key, 'maintain');
});

test('maskToTags and tagsToMask handle all exam combinations', () => {
  assert.equal(Core.tagsToMask([]), 0);
  assert.equal(Core.tagsToMask(['cet6', 'cet4']), 3);
  assert.deepEqual(Core.maskToTags(7), ['cet4', 'cet6', 'ky']);
  assert.deepEqual(Core.maskToTags(2), ['cet6']);
});

test('normalizeKey trims, lowercases and normalizes apostrophes/spaces', () => {
  assert.equal(Core.normalizeKey('  Maintain  '), 'maintain');
  assert.equal(Core.normalizeKey('Take   INTO account'), 'take into account');
  assert.equal(Core.normalizeKey('Mother’s'), "mother's");
});

test('buildWordIndex deduplicates case-insensitively and merges overrides/custom info', () => {
  const b1 = sampleWord({ w: 'Struggle', key: 'struggle', tags: ['cet4'] });
  const b2 = sampleWord({ w: 'struggle', key: 'struggle', tr: ['v. 挣扎'], tags: ['cet4'] });
  const builtin = [Core.packEntry(b1), Core.packEntry({ ...b2, tags: ['cet6'] })];
  // builtinList items are compact arrays; use unpack-friendly form directly via buildIndexFromEntries
  const entries = Core.buildWordIndexFromEntries([
    b1,
    sampleWord({ w: 'struggle', tr: ['v. 挣扎'], tags: ['cet6'] }),
    sampleWord({ w: 'ACQUIRE', tags: ['cet6'] })
  ], { struggle: { tr: ['v. 奋斗；挣扎'], customTags: ['我的冲刺'] } }, [
    { w: 'Struggle', ph: '/test/', tr: ['自定义补充'], tags: ['考研'], customListIds: ['l1'] },
    { w: 'brand-new', tr: ['全新的'], tags: [], custom: true }
  ]);
  assert.equal(entries.length, 3, 'struggle, acquire and brand-new are 3 distinct headwords; duplicate struggle merged');
  const st = entries.find(e => e.key === 'struggle');
  assert.ok(st.tags.includes('cet4') && st.tags.includes('cet6'), 'tags union');
  assert.deepEqual(st.tr, ['v. 奋斗；挣扎'], 'override translation wins');
  assert.equal(st.tr.length, 1);
});

test('mergeCollocations parses common formats cleanly', () => {
  assert.deepEqual(Core.parseCollocationInput('maintain order = 维持秩序\nkeep fit｜保持健康\nstay calm'), [
    ['maintain order', '维持秩序'], ['keep fit', '保持健康'], ['stay calm', '']
  ]);
});

test('parseWordImport TXT supports tab, pipe, dash-number and space with Chinese', () => {
  const text = '# 注释行\n001 abandon\tvt. 放弃；抛弃\nacquire | v. 获得；习得\nmaintain - v. 维持\nstruggle 挣扎；奋斗\nstruggle 再次出现的重复词';
  const r = Core.parseWordImport(text, {});
  assert.equal(r.entries.length, 4);
  assert.equal(r.stats.duplicatesInFile, 1);
  const ab = r.entries.find(e => e.w === 'abandon');
  assert.ok(ab.tr.join(' ').includes('放弃'));
  const st = r.entries.find(e => e.w === 'struggle');
  assert.ok(st.tr.join(' ').includes('挣扎'));
});

test('parseWordImport CSV handles quoted commas, Chinese headers and headers in English', () => {
  const csv = '\uFEFF单词,音标,释义,搭配,例句,标签\r\n"maintain","/meɪnˈteɪn/","v. 维持, 保持","maintain order = 维持秩序","We maintain it. | 我们维持它。","四级;考研"\r\n"acquire",,"v. 获得, 习得","","" , "六级"';
  const r = Core.parseWordImport(csv, {});
  assert.equal(r.errors.length, 0);
  assert.equal(r.entries.length, 2);
  const m = r.entries[0];
  assert.equal(m.w, 'maintain');
  assert.equal(m.ph, 'meɪnˈteɪn');
  assert.ok(m.tr[0].includes('维持, 保持'), 'quoted comma inside Chinese stays intact');
  assert.deepEqual(m.c[0], ['maintain order', '维持秩序']);
  assert.equal(m.e[0].en, 'We maintain it.');
  assert.equal(m.e[0].zh, '我们维持它。');
  assert.ok(m.tags.includes('cet4') && m.tags.includes('ky'));
});

test('parseWordImport JSON supports compact export, word objects and string arrays', () => {
  const json = JSON.stringify([
    { word: 'Expose', phonetic: '/ɪkˈspəʊz/', translation: 'v. 暴露；接触', tags: ['CET4'], collocations: [{ en: 'be exposed to', zh: '接触到' }], examples: ['He exposed the truth.'] },
    { word: 'EXPOSE', meaning: ['v. 揭露'], tag: '六级' }
  ]);
  const r = Core.parseWordImport(json, {});
  assert.equal(r.entries.length, 1);
  assert.ok(r.entries[0].tags.includes('cet4') && r.entries[0].tags.includes('cet6'));
  assert.equal(r.entries[0].c[0][1], '接触到');
  assert.equal(r.entries[0].e[0].en, 'He exposed the truth.');
});

test('parseWordImport flags invalid lines without crashing whole batch', () => {
  const r = Core.parseWordImport('goodword\t好词\n\t只有释义没有单词\n12345\t纯数字不是词', {});
  assert.equal(r.entries.length, 1);
  assert.equal(r.errors.length, 2);
});

test('toCSV escapes quotes, commas and newlines and roundtrips via parser', () => {
  const words = [sampleWord({ tr: ['v. 说"你好", 然后走\n第二行'] })];
  const csv = Core.toCSV(words);
  assert.ok(csv.startsWith('\uFEFF'));
  const r = Core.parseWordImport(csv, {});
  assert.equal(r.entries.length, 1);
  assert.ok(r.entries[0].tr.join(' ').includes('你好'));
});

test('FSRS scheduler: initial state and ratings produce expected review intervals and JSON-safe card', () => {
  const s0 = Core.initialSkillState(NOW);
  assert.equal(s0.reviews, 0);
  assert.equal(s0.mastery, 0);
  const r1 = Core.applyRating(s0, 1, NOW, { enableFuzz: false });
  const r2 = Core.applyRating(s0, 2, NOW, { enableFuzz: false });
  const r3 = Core.applyRating(s0, 3, NOW, { enableFuzz: false });
  assert.ok(r1.due <= r2.due && r2.due <= r3.due, 'Again interval <= Hard interval <= Good interval');
  assert.equal(r3.reviews, 1);
  assert.ok(r3.mastery > r1.mastery, 'Good mastery higher than Again');
  // JSON roundtrip must be supported by next review
  const again = Core.applyRating(JSON.parse(JSON.stringify(r3)), 3, NOW + 86400000, { enableFuzz: false });
  assert.ok(again.reviews === 2 && again.mastery > r3.mastery);
  assert.doesNotThrow(() => JSON.stringify(again));
});

test('FSRS difficulty stays within [1,10] and stability non-negative after repeated grades', () => {
  let s = Core.initialSkillState(NOW);
  for (let i = 0; i < 25; i++) {
    s = Core.applyRating(s, (i % 3) + 1, NOW + i * 3600000, { enableFuzz: false });
    assert.ok(s.card.difficulty >= 1 && s.card.difficulty <= 10, `difficulty in range: ${s.card.difficulty}`);
    assert.ok(s.card.stability >= 0);
  }
});

test('mastery rises on consecutive Good and drops on Again; retrievability decays with time', () => {
  let s = Core.initialSkillState(NOW);
  s = Core.applyRating(s, 3, NOW, { enableFuzz: false });
  s = Core.applyRating(s, 3, NOW + 86400000, { enableFuzz: false });
  s = Core.applyRating(s, 3, NOW + 3 * 86400000, { enableFuzz: false });
  const high = s.mastery;
  assert.ok(high > 60, `expected mastery > 60, got ${high}`);
  const ret1 = Core.retrievability(s, NOW + 3 * 86400000);
  const ret2 = Core.retrievability(s, NOW + 30 * 86400000);
  assert.ok(ret1 >= ret2, 'retrievability decreases as time passes');
  const afterForget = Core.applyRating(s, 1, NOW + 3 * 86400000, { enableFuzz: false });
  assert.ok(afterForget.mastery < high);
  assert.equal(Core.abilityStatus(s).level, 'mastered');
  assert.equal(Core.abilityStatus(afterForget).label !== '已掌握', true);
});

test('planSession: fixed single mode only produces that mode and respects non-adjacent repeats on tiny sets', () => {
  const words = [sampleWord({ w: 'a1', key: 'a1' }), sampleWord({ w: 'b2', key: 'b2' }), sampleWord({ w: 'c3', key: 'c3' })];
  const q = Core.planSession({ words, progress: {}, modes: ['spell'], goal: 20, nowMs: NOW, seed: 42 });
  assert.equal(q.length, 20);
  assert.ok(q.every(x => x.mode === 'spell'));
  for (let i = 1; i < q.length; i++) {
    assert.notEqual(q[i].mode + q[i].w, q[i - 1].mode + q[i - 1].w, 'no identical adjacent card on tiny set');
  }
});

test('planSession prioritizes due weak ability over already mastered ability for same word', () => {
  const w = sampleWord({ w: 'maintain', key: 'maintain' });
  let recog = Core.initialSkillState(NOW - 10 * 86400000);
  recog = Core.applyRating(recog, 3, NOW - 10 * 86400000, { enableFuzz: false });
  recog = Core.applyRating(recog, 3, NOW - 8 * 86400000, { enableFuzz: false });
  recog.card.due = new Date(NOW + 5 * 86400000).toISOString(); // 远未到期
  let listen = Core.initialSkillState(NOW - 5 * 86400000);
  listen = Core.applyRating(listen, 1, NOW - 86400000, { enableFuzz: false });
  listen.card.due = new Date(NOW - 3600000).toISOString(); // 已到期
  listen.mastery = 15;
  const progress = { maintain: { skills: { recog, listen } } };
  const q = Core.planSession({ words: [w], progress, modes: ['recog', 'listen'], goal: 10, nowMs: NOW, seed: 7 });
  const listenCount = q.filter(x => x.mode === 'listen').length;
  assert.ok(listenCount >= 8, `weak listening should dominate, got ${listenCount}/10`);
});

test('planSession mixed picks weakest mode among selected modes and respects candidate set only', () => {
  const w = sampleWord({ w: 'maintain', key: 'maintain' });
  const q = Core.planSession({ words: [w], progress: {}, modes: ['spell', 'produce'], goal: 8, nowMs: NOW, seed: 3 });
  assert.equal(q.length, 8);
  assert.ok(q.every(x => x.w === 'maintain' && (x.mode === 'spell' || x.mode === 'produce')));
});

test('planSession respects daily new-word limit for brand-new words but not unseen modes of known words', () => {
  const words = Array.from({ length: 20 }, (_, i) => sampleWord({ w: 'w' + i, key: 'w' + i }));
  // 前 5 个词已经在 reading 学过（有 reviews）
  const progress = {};
  for (let i = 0; i < 5; i++) {
    progress['w' + i] = { skills: { recog: Core.applyRating(Core.initialSkillState(NOW - 86400000), 3, NOW - 86400000, { enableFuzz: false }) } };
    progress['w' + i].skills.recog.card.due = new Date(NOW + 10 * 86400000).toISOString();
  }
  const q = Core.planSession({ words, progress, modes: ['recog', 'spell'], goal: 15, nowMs: NOW, newPerDayLimit: 2, newTodayCount: 0, seed: 11 });
  const brandNewWords = new Set(q.filter(x => !progress[x.w]).map(x => x.w));
  assert.ok(brandNewWords.size <= 2, `brand new words ${brandNewWords.size} should respect daily limit 2`);
});

test('planSession never pads from outside an explicit candidate subset (练习这批词)', () => {
  const all = Array.from({ length: 50 }, (_, i) => sampleWord({ w: 'w' + i, key: 'w' + i }));
  const subset = all.slice(0, 4);
  const q = Core.planSession({ words: subset, progress: {}, modes: ['listen'], goal: 12, nowMs: NOW, seed: 5 });
  const allowed = new Set(subset.map(x => x.w));
  assert.ok(q.every(x => allowed.has(x.w)));
});

test('gradeSpelling is case/punctuation-insensitive, accepts known UK/US variants, rejects typos', () => {
  assert.equal(Core.gradeSpelling('  Maintain. ', 'maintain').ok, true);
  assert.equal(Core.gradeSpelling('colour', 'color').ok, true);
  assert.equal(Core.gradeSpelling('centre', 'center').ok, true);
  assert.equal(Core.gradeSpelling('maintan', 'maintain').ok, false);
  const r = Core.gradeSpelling('maintan', 'maintain');
  assert.ok(Array.isArray(r.charDiff) && r.charDiff.length > 0);
});

test('gradeSentenceDictation ignores case and punctuation, computes word diff and suggested rating', () => {
  const t = 'We shall maintain our focus on the needs of the customer.';
  const r1 = Core.gradeSentenceDictation('we shall maintain our focus on the needs of the customer', t);
  assert.equal(r1.exact, true);
  assert.equal(r1.suggestedRating, 3);
  const r2 = Core.gradeSentenceDictation('We shall keep our focus on customer needs.', t);
  assert.ok(r2.similarity < 1 && r2.ops.some(o => o.type !== 'same'));
  assert.ok([1, 2].includes(r2.suggestedRating));
});

test('UK/US variants helper handles -ise/-ize and -our/-or only conservatively', () => {
  const v = Core.ukUsVariants('organise');
  assert.ok(v.includes('organize'));
  const v2 = Core.ukUsVariants('harbour');
  assert.ok(v2.includes('harbor'));
  assert.ok(!Core.ukUsVariants('book').includes('bak'));
});

test('parseAIJson tolerates code fences and surrounding prose, rejects garbage cleanly', () => {
  const obj = Core.parseAIJson('好的，以下是结果：\n```json\n{"examples":[{"en":"A {test} sentence.","zh":"译文","note":"n"}]}\n```\n希望有帮助');
  assert.equal(obj.examples[0].en, 'A {test} sentence.');
  assert.throws(() => Core.parseAIJson('抱歉，我现在无法回答'), /JSON|返回/);
});

test('AI request builders cover exactly the 3 inline tasks with target context', () => {
  const w = sampleWord();
  const p1 = Core.buildAIRequest('example', { word: w, levelLabel: '六级', knownWords: ['keep', 'order'] });
  assert.ok(JSON.stringify(p1).includes('maintain') && JSON.stringify(p1).includes('六级'));
  const p2 = Core.buildAIRequest('grade', { word: w, promptZh: '我们必须与客户保持联系。', sentence: 'We must keep contact with customer.', referenceEn: 'We must maintain contact with customers.' });
  assert.ok(p2.user.includes('We must keep contact with customer.') && p2.system.includes('批改'));
  const p3 = Core.buildAIRequest('ask', { word: w, question: 'maintain 和 keep 有什么区别？', levelLabel: '四级' });
  assert.ok(p3.user.includes('有什么区别') && p3.user.includes('maintain'));
});

test('AI payload builder strips API transport concerns; aiEndpoint joins baseURL and chat/completions cleanly', () => {
  assert.equal(Core.aiEndpoint('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(Core.aiEndpoint('https://api.deepseek.com/v1/chat/completions'), 'https://api.deepseek.com/v1/chat/completions');
  assert.throws(() => Core.aiEndpoint('not-a-url'), /URL|地址/);
});

test('serializeBackup omits API key by default and roundtrips user state safely', () => {
  const st = Core.defaultState();
  st.apiKey = 'sk-secret-123';
  st.progress.maintain = { skills: { recog: Core.initialSkillState(NOW) } };
  st.settings.apiKey = 'sk-settings-secret';
  const sNoKey = Core.serializeBackup(st, { includeApiKey: false });
  assert.ok(!sNoKey.includes('sk-secret-123') && !sNoKey.includes('sk-settings-secret'));
  const restored = Core.migrateState(JSON.parse(sNoKey).data);
  assert.ok(restored.progress.maintain);
  const sWithKey = Core.serializeBackup(st, { includeApiKey: true });
  assert.ok(sWithKey.includes('sk-'));
});

test('planSession skips example-less words in sentence modes when pool has examples', () => {
  const words = [
    { key: 'solo', w: 'solo', e: [], frq: 10 },
    { key: 'ready', w: 'ready', e: [{ en: 'This is a good test sentence for today.', zh: '这是今天的一个好测试句。' }], frq: 20 },
  ];
  const q = Core.planSession({ words, modes: ['sentListen', 'produce'], goal: 6, newPerDayLimit: 50, newTodayCount: 0, seed: 7 });
  assert.ok(q.length > 0);
  assert.ok(q.every(x => x.key === 'ready'), 'sentence modes must only pick words that have examples when available');
  // 若整个池子都没有例句，仍应给出可练习的兜底队列而不卡死
  const q2 = Core.planSession({ words: [words[0]], modes: ['sentListen'], goal: 2, newPerDayLimit: 50, seed: 1 });
  assert.ok(q2.length > 0);
});

test('migrateState survives corrupted/partial input', () => {
  assert.doesNotThrow(() => Core.migrateState(null));
  assert.doesNotThrow(() => Core.migrateState({ progress: 'bad', settings: 123, customTags: null }));
  const m = Core.migrateState({ settings: { goal: 99999 } });
  assert.ok(m.settings.goal >= 1 && m.settings.goal <= 500);
});

/* ================= 新增功能：关联记忆 / 关联选词 / 场景串词 ================= */

const fs = require('node:fs');
const RAW_REL = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'relations.json'), 'utf8'));

function makeAnchorSkill(reviews, mastery) {
  const s = Core.initialSkillState(NOW);
  s.reviews = reviews;
  s.mastery = mastery;
  return s;
}

test('unpackExtra + createRelationIndex build ext entries and query morph/fam/roots/syn/ant/conf/scenes', () => {
  const R = Core.createRelationIndex(RAW_REL, new Set(['customword']));
  assert.ok(R);
  // develop/possible 通过扩展支点词入库，标 ext: true
  const dev = R.extraEntries.get('develop');
  assert.ok(dev, 'develop present in ext entries');
  assert.equal(dev.key, 'develop');
  assert.equal(dev.ext, true);
  assert.ok(Array.isArray(dev.tr) && dev.tr.length > 0);
  assert.ok(dev.tr.every(x => !x.includes('\\n')), 'tr lines must not contain literal backslash-n');
  assert.ok(R.extraEntries.has('possible'));

  // 词族（母词在前）
  const predFam = R.famOf('prediction');
  assert.ok(predFam.length > 0);
  assert.equal(predFam[0].w, 'predict');
  assert.equal(predFam[0].isBase, true);

  // consider/considerate 语义偏移不放强词族；portion 不连 port(港口)
  const conFam = R.famOf('consider').map(x => x.w);
  assert.ok(!conFam.includes('considerate'), 'considerate excluded from consider strong family');
  assert.ok(!conFam.includes('con'), 'pure prefix con never listed as mother word');
  const portionFam = R.famOf('portion').map(x => x.w);
  assert.ok(!portionFam.includes('port') && !portionFam.includes('pore'), 'portion must not link to port/pore');

  // 同词根：predict 带 dict 词根与「说」语义
  const predMorph = R.morphOf('predict');
  assert.ok(predMorph && typeof predMorph.disp === 'string' && predMorph.disp.includes('pre'));
  assert.ok(Array.isArray(predMorph.roots));
  assert.ok(R.rootsOf('predict').some(r => r.m === 'dict'));

  // 近义与辨析：efficient 辨析对象含 effective 且排在 syn 前
  assert.ok(R.discOf('efficient').includes('effective'));
  assert.equal(R.synOf('efficient')[0], 'effective');

  // 反义双向查询
  const firstAnt = RAW_REL.ant[0];
  assert.ok(R.antOf(firstAnt[0]).includes(firstAnt[1]));
  assert.ok(R.antOf(firstAnt[1]).includes(firstAnt[0]));

  // 易混 conf
  const cf = R.confOf('affect');
  assert.ok(cf.some(g => g.keys.includes('effect')), 'conf for affect includes effect group');
  const grp = cf.find(g => g.keys.includes('effect'));
  assert.ok(Array.isArray(grp.others) && !grp.others.includes('affect') && grp.others.includes('effect'));

  // 场景标签与场景查询
  const sc = R.scenesOf('develop');
  assert.ok(sc.some(s => s.id === 'dev'));
  assert.equal(R.sceneById('ai').name, '人工智能与数据');
});

test('computeAnchorSet uses recog mastery / overall mastery / manual knownAnchors', () => {
  const progress = {
    predict: { skills: { recog: makeAnchorSkill(3, 70) } },
    weakword: { skills: { recog: makeAnchorSkill(5, 30) } },
    multiskill: { skills: { recog: makeAnchorSkill(4, 50), spell: makeAnchorSkill(5, 80), listen: makeAnchorSkill(4, 80), zh2en: makeAnchorSkill(4, 80), sentListen: makeAnchorSkill(4, 80), produce: makeAnchorSkill(4, 80) } },
    zeroRev: { skills: { recog: makeAnchorSkill(0, 90) } },
  };
  const set = Core.computeAnchorSet(progress, [' Develop ', 'depend', 'develop']);
  assert.ok(set.has('predict'), 'recog mastery 70 after 3 reviews counts as anchor');
  assert.ok(!set.has('weakword'), 'recog mastery 30 is not mastered anchor');
  assert.ok(set.has('multiskill'), 'wordOverallMastery >= 60 counts as anchor');
  assert.ok(!set.has('zeroRev'), 'never-reviewed word without mastery not auto anchor');
  assert.ok(set.has('develop') && set.has('depend'), 'manual knownAnchors normalized and included');
});

test('scoreAssociationTarget weights family anchors highest, values ky tag and penalizes obscure words', () => {
  const R = Core.createRelationIndex(RAW_REL);
  const anchorSet = new Set(['depend', 'predict', 'possible']);
  const depInfo = Core.scoreAssociationTarget('dependent', { rel: R, anchorSet, frq: 6000, tags: ['ky'] });
  assert.ok(depInfo.score > 0);
  assert.ok(depInfo.anchors.includes('depend'));

  const predInfo = Core.scoreAssociationTarget('prediction', { rel: R, anchorSet, frq: 6000, tags: [] });
  assert.ok(predInfo.anchors.includes('predict'));

  // 冷僻词在相同词族/词根锚点关系下分数必须低于常用词
  const common = Core.scoreAssociationTarget('dependent', { rel: R, anchorSet, frq: 3000, tags: ['ky'] });
  const obscure = Core.scoreAssociationTarget('dependent', { rel: R, anchorSet, frq: 95000, tags: [] });
  assert.ok(common.score > obscure.score, `expected common(${common.score}) > obscure(${obscure.score})`);

  // 考研标签加分
  const kyTagged = Core.scoreAssociationTarget('dependent', { rel: R, anchorSet, frq: 6000, tags: ['ky'] });
  const untagged = Core.scoreAssociationTarget('dependent', { rel: R, anchorSet, frq: 6000, tags: [] });
  assert.ok(kyTagged.score > untagged.score);

  // 无支点时不返回正分
  const orphan = Core.scoreAssociationTarget('independent', { rel: R, anchorSet: new Set(['zebra']), frq: 3000, tags: ['ky'] });
  assert.equal(orphan.score, 0);
  assert.deepEqual(orphan.anchors, []);
});

test('recommendAssociationTargets uses known anchors to pick related derivations and caps root clustering', () => {
  const R = Core.createRelationIndex(RAW_REL);
  const anchorSet = new Set(['develop', 'possible', 'depend']);
  const pool = [
    { key: 'development', w: 'development', frq: 2000, tags: ['cet4'] },
    { key: 'possibility', w: 'possibility', frq: 4000, tags: ['cet4'] },
    { key: 'dependent', w: 'dependent', frq: 7000, tags: ['ky'] },
    { key: 'impossible', w: 'impossible', frq: 5000, tags: ['cet4'] },
    { key: 'developer', w: 'developer', frq: 6000, tags: [] },
    { key: 'dependence', w: 'dependence', frq: 9000, tags: ['cet6'] },
  ];
  const recs = Core.recommendAssociationTargets(pool, { rel: R, anchorSet, limit: 5, maxPerRoot: 2 });
  assert.ok(recs.length >= 4);
  assert.ok(recs.every(r => r.score > 0 && Array.isArray(r.anchors)));
  // 前三名至少有两个分别来自不同母词支点（develop/possible/depend），不被单一词族垄断
  const top3Anchors = new Set();
  for (const r of recs.slice(0, 3)) for (const a of r.anchors) top3Anchors.add(a);
  assert.ok(top3Anchors.size >= 2, 'top recommendations should not all come from one mother word');
});

test('planSession assocPick boosts anchored new words while leaving review-only pools untouched', () => {
  // 1) 纯复习队列：assocPick 开关与关联分完全不影响顺序与选题（复习必须脱离关联独立回忆）
  const revWords = [];
  for (let i = 0; i < 12; i++) {
    revWords.push({ key: 'rev' + i, w: 'rev' + i, frq: 1000 + i, e: [], skills: {} });
  }
  const revProgress = {};
  for (const w of revWords) {
    const st = Core.initialSkillState(NOW - 86400000 * 5);
    st.reviews = 10;
    st.mastery = 60;
    st.card.due = new Date(NOW - 3600000).toISOString();
    revProgress[w.key] = { skills: { recog: st } };
  }
  const baseRev = Core.planSession({ words: revWords, modes: ['recog'], goal: 10, nowMs: NOW, progress: revProgress, seed: 11 });
  const assocRev = Core.planSession({
    words: revWords, modes: ['recog'], goal: 10, nowMs: NOW, progress: revProgress, seed: 11,
    assocPick: true, relIndex: Core.createRelationIndex(RAW_REL), assocMap: { rev0: { score: 99, anchors: ['x'] }, rev11: { score: 99, anchors: ['x'] } },
  });
  assert.deepEqual(assocRev, baseRev, 'due-review ordering must be identical with assocPick on vs off');

  // 2) 纯新词队列：有关联熟词支点的新词应显著排在前段
  const newWords = [];
  const assocMap = {};
  for (let i = 0; i < 20; i++) {
    const k = (i % 4 === 0) ? ('anch' + i) : ('plain' + i);
    newWords.push({ key: k, w: k, frq: 800, e: [] });
    if (k.startsWith('anch')) assocMap[k] = { score: 9, anchors: ['develop'] };
  }
  const qNew = Core.planSession({
    words: newWords, modes: ['recog'], goal: 12, newPerDayLimit: 50, nowMs: NOW, seed: 42,
    assocPick: true, assocMap,
  });
  const first6Anchored = qNew.slice(0, 6).filter(x => x.key.startsWith('anch')).length;
  assert.ok(first6Anchored >= 3, `expected >=3 anchored new words in first 6 picks, got ${first6Anchored} (${qNew.map(x=>x.key).join(',')})`);
});

test('planSession separates unknown near-synonyms at initial learning and limits same-root flooding', () => {
  const R = Core.createRelationIndex(RAW_REL);
  // 确保 efficient/effective 在易混或近义关系里
  const isConfPair = R.confOf('efficient').some(g => g.keys.includes('effective')) || R.synOf('efficient').includes('effective');
  assert.ok(isConfPair, 'fixture assumption: efficient and effective related');

  const words = [
    { key: 'efficient', w: 'efficient', frq: 120, e: [] },
    { key: 'effective', w: 'effective', frq: 121, e: [] },
  ];
  for (let i = 0; i < 14; i++) words.push({ key: 'neu' + i, w: 'neu' + i, frq: 130 + i, e: [] });

  const q = Core.planSession({ words, modes: ['recog', 'listen'], goal: 24, newPerDayLimit: 50, nowMs: NOW, seed: 5, assocPick: true, relIndex: R });
  assert.ok(q.length >= 16);
  // 初学窗口内（相邻 <4 题位）任意两个陌生易混/近义词不应扎堆
  for (let i = 0; i < q.length; i++) {
    for (let j = i + 1; j < Math.min(q.length, i + 4); j++) {
      if (q[i].key === q[j].key) continue;
      const pairKeys = [q[i].key, q[j].key];
      const hasPair = pairKeys.includes('efficient') && pairKeys.includes('effective');
      assert.ok(!hasPair, `unknown synonym pair bunched at positions ${i} and ${j}: ${q.map(x => x.key).join(',')}`);
    }
  }
  // 小池长队列：两个词都能被学到，不会被整场永久屏蔽
  const small = [words[0], words[1], words[2], words[3], words[4], words[5]];
  const qLong = Core.planSession({ words: small, modes: ['recog'], goal: 30, newPerDayLimit: 50, nowMs: NOW, seed: 5, assocPick: true, relIndex: R });
  const seenLong = new Set(qLong.map(x => x.key));
  assert.ok(seenLong.has('efficient') && seenLong.has('effective'), 'both near-synonyms still learned eventually');
});

test('shouldShowAnchorHint only allows hints on initial learning with assocPick enabled', () => {
  assert.equal(Core.shouldShowAnchorHint({ reviews: 0 }, true), true);
  assert.equal(Core.shouldShowAnchorHint(null, true), true);
  assert.equal(Core.shouldShowAnchorHint({ reviews: 2 }, true), false, 'reviews must recall without association hints');
  assert.equal(Core.shouldShowAnchorHint({ reviews: 0 }, false), false);
});

test('fixArticle handles a/an correctly including university/hour/exception and sentence-start capitalization', () => {
  assert.equal(Core.fixArticle('A hour ago, an university student gave an user an honest answer.'),
    'An hour ago, a university student gave a user an honest answer.');
  assert.equal(Core.fixArticle('It is an reliable tool, not a old one.'), 'It is a reliable tool, not an old one.');
});

test('renderLocalScenePassage fills slots with real inflections, Chinese glosses and no leftover placeholders', () => {
  const R = Core.createRelationIndex(RAW_REL);
  const scene = R.sceneById('dev');
  const res = Core.renderLocalScenePassage(scene, 0, ['implement', 'efficient', 'requirement', 'error', 'resolve'], R, []);
  assert.equal(res.sentences.length, 5);
  assert.equal(res.sentences[0].en, 'Our team was asked to implement an efficient mobile application last month.');
  assert.ok(res.sentences[2].en.includes('an unexpected error.'));
  assert.ok(res.sentences[0].zh.includes('实现') && res.sentences[0].zh.includes('高效'));
  assert.ok(res.fullZh && !res.fullZh.includes('{') && !res.fullEn.includes('{'));
  assert.deepEqual(res.words, ['implement', 'efficient', 'requirement', 'error', 'resolve']);

  // 复数词形与桥接句（额外词以动词 ing 桥接自然织入）
  const aiScene = R.sceneById('ai');
  const res2 = Core.renderLocalScenePassage(aiScene, 0, ['analyze', 'sample', 'model', 'accurate', 'data'], R, [
    { key: 'express', role: 'expressVerb' },
  ]);
  assert.ok(res2.sentences[0].en.includes('to analyze fresh samples from online sensors.'), res2.sentences[0].en);
  assert.equal(res2.sentences.length, 6, 'one bridge sentence appended for extra word');
  assert.ok(res2.sentences[5].en.includes('expressing'), 'verb inflected into gerund in bridge: ' + res2.sentences[5].en);
  assert.deepEqual(res2.words, ['analyze', 'sample', 'model', 'accurate', 'data', 'express']);
});

test('planScenePassage selects 5-8 coherent words, weaves all into passage and works even with empty pool', () => {
  const R = Core.createRelationIndex(RAW_REL);
  const poolWords = ['maintain', 'predict', 'efficient', 'component', 'interface', 'requirement', 'resolve', 'module', 'reliable', 'version']
    .map(w => ({ w, key: w }));
  const res = Core.planScenePassage({
    rel: R, poolWords, knownAnchors: ['maintain', 'develop'], targetCount: 7, seed: 17,
  });
  assert.ok(res.sceneId && res.sceneName);
  assert.equal(res.words.length, 7);
  assert.equal(new Set(res.words).size, res.words.length, 'no duplicate target words');
  assert.ok(res.sentences.length >= 5);
  for (const s of res.sentences) {
    assert.ok(s.en && s.zh, 'sentence has en and zh');
    assert.ok(!s.en.includes('{') && !s.zh.includes('{'), 'no leftover slot braces');
    assert.ok(/[.!?]$/.test(s.en.trim()), 'english sentence ends with punctuation');
  }
  // 每个目标词（原形或词形表内合法变形）都在英文短文中出现
  for (const k of res.words) {
    const forms = res.forms[k] || [k];
    const found = forms.some(f => new RegExp('\\b' + f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(res.fullEn));
    assert.ok(found, `target word ${k} must appear in passage: ${res.fullEn}`);
  }

  // 空练习池也能直接出内容（离线引擎打开即有内容，不报错）
  const emptyRes = Core.planScenePassage({ rel: R, poolWords: [], preferredSceneId: 'env', targetCount: 5, seed: 9 });
  assert.equal(emptyRes.sceneId, 'env');
  assert.equal(emptyRes.words.length, 5);
  assert.ok(emptyRes.fullEn.length > 60 && emptyRes.fullZh.length > 20);
});

test('buildAIRequest example branch supports sceneWords coherent passage while keeping default example unchanged', () => {
  const def = Core.buildAIRequest('example', { word: sampleWord(), count: 3 });
  assert.ok(def.user.includes('"maintain"') && def.user.includes('3 个自然、地道'));

  const p = Core.buildAIRequest('example', {
    sceneWords: ['predict', 'component', 'reliable', 'efficient', 'resolve'],
    sceneName: '软件开发', levelLabel: '考研', count: 6,
  });
  for (const w of ['predict', 'component', 'reliable', 'efficient', 'resolve']) assert.ok(p.user.includes(w));
  assert.ok(p.user.includes('软件开发'));
  assert.ok(/连贯|短文|故事/.test(p.user));
  assert.ok(p.system.includes('JSON'));

  const parsed = Core.parseAIJson('```json\n{"examples":[{"en":"We predict bugs early.","zh":"我们及早预测缺陷。","note":"predict"}]}\n```');
  assert.equal(parsed.examples[0].en, 'We predict bugs early.');
});

test('defaultState and migrateState handle assocPick and knownAnchors cleanly', () => {
  const d = Core.defaultState();
  assert.equal(d.settings.assocPick, true);
  assert.deepEqual(d.knownAnchors, []);

  const m = Core.migrateState({ knownAnchors: ['Develop', 'depend', 'develop'], settings: { assocPick: false } });
  assert.deepEqual(m.knownAnchors, ['develop', 'depend']);
  assert.equal(m.settings.assocPick, false);

  const m2 = Core.migrateState({});
  assert.deepEqual(m2.knownAnchors, []);
  assert.equal(m2.settings.assocPick, true);
});

test('migrateState preserves valid sessionSnap and defaults to null otherwise', () => {
  const snap = { queue: [{ key: 'maintain', w: 'maintain', mode: 'recog' }], idx: 1, completed: 1, goal: 10, savedAt: 1000 };
  const m = Core.migrateState({ sessionSnap: snap });
  assert.equal(m.sessionSnap.idx, 1);
  assert.equal(m.sessionSnap.queue.length, 1);
  assert.equal(Core.defaultState().sessionSnap, null);
  assert.equal(Core.migrateState({ sessionSnap: { bad: true } }).sessionSnap, null);
  assert.equal(Core.migrateState({}).sessionSnap, null);
});

test('mergeStudyRecords merges per-skill progress without regressing newer reviews', () => {
  const oldTab = Core.migrateState({
    progress: {
      alpha: { skills: { recog: { reviews: 3, lastReview: 200, mastery: 60 } } },
      beta: { skills: { recog: { reviews: 2, lastReview: 150, mastery: 40 } } },
    },
    daily: { '2026-12-26': { reviews: 4, newKeys: ['alpha', 'gamma'], ratings: { 1: 1, 2: 2, 3: 1 } } },
    recentReviews: [{ key: 'alpha', mode: 'recog', rating: 3, at: 200 }],
  });
  const disk = Core.migrateState({
    progress: {
      alpha: { skills: { recog: { reviews: 5, lastReview: 300, mastery: 85 }, spell: { reviews: 1, lastReview: 260, mastery: 30 } } },
    },
    daily: { '2026-12-26': { reviews: 6, newKeys: ['alpha', 'beta'], ratings: { 1: 2, 2: 3, 3: 1 } } },
    recentReviews: [
      { key: 'alpha', mode: 'recog', rating: 3, at: 200 },
      { key: 'beta', mode: 'spell', rating: 2, at: 260 },
    ],
  });
  const merged = Core.mergeStudyRecords(oldTab, disk);
  assert.equal(merged.progress.alpha.skills.recog.reviews, 5);
  assert.equal(merged.progress.alpha.skills.recog.lastReview, 300);
  assert.equal(merged.progress.alpha.skills.spell.reviews, 1);
  assert.equal(merged.progress.beta.skills.recog.reviews, 2);
  assert.equal(merged.daily['2026-12-26'].reviews, 6);
  assert.deepEqual(merged.daily['2026-12-26'].newKeys.sort(), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(merged.daily['2026-12-26'].ratings, { 1: 2, 2: 3, 3: 1 });
  assert.equal(merged.recentReviews.length, 2);
  assert.equal(merged.recentReviews[0].key, 'alpha');
  assert.equal(merged.recentReviews[1].key, 'beta');
  // 不修改入参
  assert.equal(oldTab.progress.alpha.skills.recog.reviews, 3);
  assert.equal(disk.progress.alpha.skills.recog.reviews, 5);
});

test('mergeStudyRecords dedupes and caps recentReviews at 500', () => {
  const a = Core.migrateState({
    recentReviews: Array.from({ length: 300 }, (_, i) => ({ key: 'w' + i, mode: 'recog', rating: 3, at: i + 1 })),
  });
  const b = Core.migrateState({
    recentReviews: Array.from({ length: 300 }, (_, i) => ({ key: 'w' + i, mode: 'recog', rating: 3, at: i + 101 })),
  });
  const m = Core.mergeStudyRecords(a, b);
  assert.equal(m.recentReviews.length, 500);
  assert.equal(m.recentReviews[0].at, 101);
  assert.equal(m.recentReviews[499].at, 400);
});

test('mergeStudyRecords respects newer reset epoch and ignores pre-reset ghosts from stale tabs', () => {
  const resetState = Core.migrateState({ _resetAt: 1000, progress: {}, daily: {}, recentReviews: [] });
  const staleTab = Core.migrateState({
    _resetAt: 0,
    progress: { alpha: { skills: { recog: { reviews: 10, lastReview: 500 } } } },
    recentReviews: [{ key: 'alpha', mode: 'recog', rating: 3, at: 500 }],
  });
  const m = Core.mergeStudyRecords(staleTab, resetState);
  assert.equal(m.progress.alpha, undefined);
  assert.equal(m.recentReviews.length, 0);
  assert.equal(m._resetAt, 1000);
  // 重置之后的新评分仍然保留
  const afterReset = Core.migrateState({
    _resetAt: 0,
    progress: { beta: { skills: { recog: { reviews: 1, lastReview: 1200 } } } },
    recentReviews: [{ key: 'beta', mode: 'recog', rating: 3, at: 1200 }],
  });
  const m2 = Core.mergeStudyRecords(afterReset, resetState);
  assert.equal(m2.progress.beta.skills.recog.reviews, 1);
  assert.equal(m2.recentReviews.length, 1);
  assert.equal(m2._resetAt, 1000);
});
