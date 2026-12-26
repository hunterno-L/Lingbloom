#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_relations.py — 离线构建「关联记忆 / 关联选词 / 场景串词」所需的词库关系数据（不联网）。

数据来源：
  - data/vocab_core.json（现有 6,158 考试词：mn 构词助记、fam 派生词族、disc 近义辨析、syn 近义、tr、c、frq）
  - 本地 ECDICT ecdict.csv（补充高频基础支点词 develop / possible / decide 等，及真实词形变化 exchange）

输出 data/relations.json（紧凑 JSON，由 build_html.py 内联为 window.REL_DATA）：
  extra   : [[w, ph, shortTr, frq, mask], ...]  扩展支点/关联词（不在 6,158 内；mask 沿用 cet4=1,cet6=2,ky=4，bit8=功能虚词）
  morph   : { key: [displayMorphStr, [rootId, ...]] }  构词展示串 + 所属词根簇 id 列表
  roots   : [ { m: 'spect', g: '看', ws: [...词表内或扩展词 key...] }, ... ]（同词根簇，按词频与考试词优先）
  fam     : { key: [[targetKey, posLabel, gloss, kind], ...] }  kind=1 表示 target 是母词/基础词，kind=0 表示派生/同族词
  syn     : { key: [synKey, ...] }  近义词（限定在 core ∪ extra 内）
  disc    : { key: [discKey, ...] } 词典辨析组对象（如 efficient 的辨析对象含 effective）
  ant     : [[keyA, keyB], ...]    语义反义对（含精选反义对与少量严格语义否定对）
  conf    : [ [ [k1, k2, ...], tip, en, zh ], ... ]  精选易混词组 + 一句话辨析 + 可选对比例句
  scenes  : [ { id, name, desc, roles: {roleKey: {wordKey: zhSlotGloss}}, templates: [{roles, en:[...], zh:[...]}], pool: [...keys...] }, ... ]
  sceneOf : { key: [sceneIdx, ...] }  用于「关联记忆」展示该词所属场景标签
  wf      : { key: [ing, ed, pl] }  场景词的 ECDICT 真实词形变化（中文槽位义存放在各场景 roles 映射内）

  场景角色定义与模板维护在 scripts/scene_defs.py（生成时会硬断言槽位下标唯一、角色不重复、pl 只用于可数复数角色）。
  重新生成后需再运行 python scripts/build_html.py 内联进单文件 index.html。

用法：
  python scripts/build_relations.py --ecdict-csv <本地 ecdict.csv 路径>
"""
import argparse
import csv
import json
import pathlib
import re
import sys
from collections import defaultdict

csv.field_size_limit(10000000)
ROOT = pathlib.Path(__file__).resolve().parent.parent

POS_MAP = {
    'adj': 'a.', 'a': 'a.', 'adj.': 'a.', 'a.': 'a.',
    'adv': 'ad.', 'ad': 'ad.', 'adv.': 'ad.', 'ad.': 'ad.',
    'noun': 'n.', 'n': 'n.', 'n.': 'n.',
    'v': 'v.', 'v.': 'v.', 'vt': 'v.', 'vt.': 'v.', 'vi': 'v.', 'vi.': 'v.', 'verb': 'v.',
    'prep': 'prep.', 'prep.': 'prep.', 'conj': 'conj.', 'conj.': 'conj.',
    'pron': 'pron.', 'pron.': 'pron.', 'num': 'num.', 'num.': 'num.', 'art': 'art.',
    'int': 'int.', 'int.': 'int.', 'abbr': 'abbr.', 'abbr.': 'abbr.',
}

# 常见纯前缀与纯后缀：不作为「同词根」语义语素连接（前缀只作构词展示与否定词族判断）
AFFIX_BLACKLIST = set('''
pre re in im il ir un dis non en em con com col cor co ex e sub sup inter intra trans pro ad ab abs ac af ag ap ar as at de di dif per super sur anti mis over under out up fore post counter semi multi micro macro tele mono uni bi tri quad auto neo pan poly be a an para meta hypo hyper pseudo sub suk intro retro self by
tion sion ation ition ution ion ment ness ity ty ety cy acy ance ence ancy ency al ical ic ive ative itive ible able ed ing er or ar ist ism ian ize ise ify fy en ful less ous ious eous ent ant ary ery ory age dom ship hood ure ture ature ate ete ite ute ish like wise way ward wards ly y ie el le et let ule cle cule tude itude ice th eth
'''.split())

# 助记中纯语法功能说明（非实义词根含义）
GRAMMAR_GLOSS_PAT = re.compile(r'^(表示|表)?(名词|形容词|副词|动词|人|人称|行为|动作|状态|性质|属性|复数|过去式|过去分词|现在分词|强调|否定|加强|方向|朝向|重复|共同|进入|向下|向上|离开|周围|超越|超过|大|小)?[，,、与和及]*$')

# 词根中文义归一：(组名, 组展示名, 关键词列表) —— 按顺序先匹配具体组
GLOSS_GROUPS = [
    ('harbor', '港口', ['港口', '口岸', '港湾', '码头']),
    ('carry', '携带，运输', ['运输', '携带', '运送', '搬运', '负载', '负荷', '带来', '拿，运', '携带，运送']),
    ('see', '看', ['看见', '看到', '观看', '观察', '望见', '看']),
    ('say', '说', ['说话', '说出', '声称', '断言', '宣布', '讲述', '讲', '说']),
    ('do', '做，行动', ['行动', '动作', '制作', '做', '作']),
    ('put', '放，置', ['放置', '置放', '摆放', '放', '置']),
    ('ject', '投，掷', ['投掷', '抛掷', '喷射', '射出', '扔', '投', '掷', '抛']),
    ('lead', '引导', ['引导', '带领', '领导', '指导', '导引', '引', '导']),
    ('write', '写，画', ['书写', '写下', '记录', '抄写', '写', '画', '刻写']),
    ('believe', '相信', ['相信', '信任', '信仰', '信赖', '信']),
    ('gen', '产生，出生', ['产生', '出生', '创造', '生成', '生产', '种族', '出生，起源', '生']),
    ('go', '走，行', ['行走', '步行', '走动', '走', '行']),
    ('stand', '站立', ['站立', '竖立', '停立', '站', '立']),
    ('hear', '听', ['听见', '倾听', '听']),
    ('draw', '拉，抽', ['牵引', '抽取', '拖拉', '拉', '拖', '抽']),
    ('turn', '转，旋转', ['转动', '旋转', '翻转', '转向', '转']),
    ('bend', '弯曲', ['弯曲', '折叠', '折弯', '弯', '折']),
    ('close', '关闭', ['关闭', '闭合', '关', '闭']),
    ('open', '打开', ['打开', '开启', '展开', '开']),
    ('loose', '松开，释放', ['松开', '解开', '释放', '解放', '松散', '解', '松']),
    ('cut', '切，分', ['切割', '分割', '切分', '切开', '划分', '切', '割']),
    ('break', '打破，破坏', ['打破', '破裂', '破坏', '损坏', '碎裂', '破', '坏']),
    ('press', '压，挤', ['压挤', '压迫', '压制', '挤压', '推压', '压', '推']),
    ('touch', '触，摸', ['触摸', '触碰', '接触', '摸', '触']),
    ('hold', '握，持，抓', ['抓住', '握住', '持有', '把握', '拿住', '抓', '握', '持']),
    ('choose', '选择', ['挑选', '选出', '选择', '选']),
    ('read', '读，说（诵读）', ['阅读', '朗读', '诵读', '读']),
    ('know', '知道，认识', ['认识', '知晓', '知道', '了解']),
    ('mind', '心，思想', ['心智', '思想', '思考', '心灵', '心理', '心', '想']),
    ('light', '光，照耀', ['光亮', '照耀', '发光', '光线', '光']),
    ('sound', '声音', ['声音', '声响', '响声', '声']),
    ('fire', '火，燃烧', ['燃烧', '火焰', '火光', '火']),
    ('water', '水，流动', ['水流', '流水', '流动', '水波', '水']),
    ('earth', '土地，大地', ['土地', '大地', '地面', '土壤', '陆地', '地']),
    ('star', '天体，星辰', ['天体', '星辰', '星星', '天空', '星']),
    ('time', '时间', ['时间', '岁月', '时代', '时']),
    ('form', '形状，形式', ['形状', '形式', '形态', '外形', '样子', '形']),
    ('line', '线，直', ['直线', '线条', '界限', '线']),
    ('point', '点，尖', ['尖端', '刺点', '点', '尖']),
    ('name', '名字，名称', ['名称', '名字', '命名', '名']),
    ('number', '数，数量', ['数字', '数目', '数量', '数']),
    ('full', '满，全', ['充满', '填满', '充足', '完全', '满']),
    ('big', '大', ['巨大', '宏大', '广大', '大']),
    ('small', '小，微', ['微小', '细小', '小']),
    ('long', '长', ['长的', '长久', '延长', '长']),
    ('new', '新', ['新的', '新鲜', '新颖', '新']),
    ('same', '相同，共同', ['共同', '相同', '同一', '一样', '同']),
    ('high', '高', ['高度', '高处', '崇高', '高']),
    ('low', '低', ['低的', '低处', '低下', '低']),
    ('people', '人，人民', ['人民', '民众', '大众', '人类', '公民', '民', '人']),
    ('city', '城市，国家', ['城市', '国家', '城邦', '都城', '城']),
    ('law', '法律，公正', ['法律', '法则', '公正', '正义', '公平', '法']),
    ('judge', '判断，审判', ['判断', '审判', '裁决', '评判', '判']),
    ('rule', '统治，管理', ['统治', '治理', '管理', '支配', '治', '管']),
    ('teach', '教，指导', ['教导', '教育', '教授', '教']),
    ('learn', '学习，学', ['学习', '学问', '学识', '学']),
    ('cure', '医治，治疗', ['治疗', '医治', '治愈', '治病', '医']),
    ('speak2', '言语，语言', ['语言', '言语', '言谈', '话语', '言']),
    ('grow', '增长，成长', ['增长', '生长', '增大', '成长', '增长，产生']),
    ('bind', '绑，束', ['捆绑', '束缚', '约束', '绑', '系']),
    ('join', '连接，联合', ['连接', '联合', '结合', '联结', '连', '合']),
    ('part', '部分', ['部分', '分部', '份额', '零件', '部']),
    ('value', '价值，强', ['价值', '价值，力量', '强有力', '值得', '价']),
    ('step', '步，脚步', ['脚步', '步伐', '踏步', '步']),
    ('sew', '缝，连接', ['缝合', '缝', '缝补']),
    ('sting', '刺，刺激', ['刺痛', '刺激', '刺入', '刺']),
    ('mark', '标记，边界', ['标记', '记号', '边界', '标界', '记', '标志']),
    ('measure', '测量，衡量', ['测量', '度量', '衡量', '计量', '测']),
    ('sleep', '睡，休息', ['睡眠', '睡觉', '休息', '睡']),
    ('work', '工作，做工', ['工作', '劳动', '做工', '干活', '工']),
    ('hand', '手', ['手的', '用手', '手掌', '手']),
    ('foot', '足，脚', ['脚', '足', '脚步']),
    ('head', '头，首', ['头部', '首领', '脑袋', '头']),
    ('heart', '心脏', ['心脏', '内心', '心']),
    ('life', '生命，生活', ['生命', '生活', '生存', '生']),
    ('die', '死', ['死亡', '死', '亡']),
    ('love', '爱', ['喜爱', '热爱', '爱情', '爱']),
    ('fear', '害怕', ['恐惧', '害怕', '畏惧', '怕']),
    ('friend', '朋友，亲', ['朋友', '亲近', '亲爱', '亲']),
    ('old', '老，旧', ['旧的', '古老', '年老', '旧', '老']),
]


def clean_gloss(g):
    g = re.sub(r'\s+', '', g or '')
    g = g.replace('(', '（').replace(')', '）')
    # 去掉说明性括号
    g = re.sub(r'（[^）]*）', '', g)
    g = g.split('，')[0].split(',')[0].split('；')[0].split(';')[0].split('、')[0]
    g = g.strip('的了着')
    return g


def gloss_group_key(g):
    g = clean_gloss(g)
    if not g or GRAMMAR_GLOSS_PAT.match(g) or g.startswith('表示'):
        return None, None
    best = None
    best_len = 0
    for gid, label, keys in GLOSS_GROUPS:
        for kw in keys:
            if g == kw or (len(kw) >= 2 and kw in g):
                if len(kw) > best_len:
                    best = (gid, label)
                    best_len = len(kw)
    if best:
        return best[0], best[1]
    if 1 <= len(g) <= 8:
        return 'raw:' + g, g
    return None, None


# ---------------- 精选经典词族表（人工核实同源、语义相关） ----------------
CURATED_FAM = {
    'develop': ['development', 'developer'],
    'create': ['creation', 'creative', 'creativity', 'creator'],
    'decide': ['decision', 'decisive', 'indecisive', 'indecision'],
    'rely': ['reliable', 'unreliable', 'reliability', 'reliance'],
    'differ': ['difference', 'different', 'differently'],
    'compete': ['competition', 'competitive', 'competitor'],
    'possible': ['possibility', 'impossible'],
    'depend': ['dependent', 'independent', 'independence'],
    'appear': ['appearance', 'disappear', 'disappearance'],
    'produce': ['production', 'productive', 'productivity', 'product', 'producer'],
    'predict': ['prediction', 'predictable', 'unpredictable', 'predictive'],
    'act': ['action', 'active', 'activity', 'react', 'reaction', 'actor', 'actress', 'activate', 'interaction'],
    'effect': ['effective', 'effectively', 'ineffective'],
    'affect': ['affection', 'unaffected'],
    'economy': ['economic', 'economical', 'economics', 'economist'],
    'society': ['social', 'sociology', 'sociologist', 'sociable'],
    'nation': ['national', 'nationality', 'international'],
    'nature': ['natural', 'naturally'],
    'person': ['personal', 'personality', 'personally'],
    'science': ['scientific', 'scientist'],
    'art': ['artist', 'artistic'],
    'technique': ['technical', 'technician', 'technologically', 'technology', 'technological'],
    'psychology': ['psychological', 'psychologist'],
    'philosophy': ['philosophical', 'philosopher'],
    'politics': ['political', 'politician'],
    'history': ['historic', 'historical', 'historian'],
    'culture': ['cultural'],
    'agriculture': ['agricultural'],
    'industry': ['industrial', 'industrialize'],
    'commerce': ['commercial'],
    'finance': ['financial'],
    'benefit': ['beneficial'],
    'advantage': ['disadvantage', 'advantageous'],
    'succeed': ['success', 'successful', 'successfully'],
    'fail': ['failure'],
    'accept': ['acceptable', 'acceptance'],
    'receive': ['reception', 'receiver', 'receipt'],
    'perceive': ['perception', 'perceptive'],
    'conceive': ['conception', 'concept'],
    'believe': ['belief', 'believable', 'unbelievable'],
    'achieve': ['achievement'],
    'maintain': ['maintenance'],
    'contain': ['container', 'content'],
    'obtain': ['attain', 'sustain', 'retain'],  # 同属 ten/tin 词根，放同根更合适——此处移除下面过滤
    'educate': ['education', 'educational', 'educator'],
    'instruct': ['instruction', 'instructor'],
    'construct': ['construction', 'constructive'],
    'instruct2': ['instructive'],
    'instruct3': ['instructor'],
    'instruct4': ['instructions'],
    'instruct5': [],
    'instruct6': [],
    'instruct7': [],
    'instruct8': [],
    'instruct9': [],
    'instruct10': [],
    'instruct11': [],
    'instruct12': [],
}
# 去掉上面的占位与跨根组（obtain 与 attain/sustain/retain 是同词根而非直接词族派生，交给同词根关联展示）
for _k in list(CURATED_FAM.keys()):
    if _k.startswith('instruct') and _k != 'instruct':
        del CURATED_FAM[_k]
del CURATED_FAM['obtain']
CURATED_FAM.update({
    'instruct': ['instruction', 'instructor'],
    'conduct': ['conductor', 'semiconductor'],
    'reduce': ['reduction'],
    'introduce': ['introduction'],
    'deduce': ['deduction'],
    'produce': ['production', 'productive', 'productivity', 'product'],
    'describe': ['description', 'descriptive'],
    'prescribe': ['prescription'],
    'subscribe': ['subscription'],
    'inscribe': ['inscription'],
    'scribe': ['script', 'manuscript'],
    'inspect': ['inspection', 'inspector'],
    'respect': ['respective', 'respectable', 'respectful'],
    'prospect': ['prospective'],
    'perspective': ['aspect'],
    'spectator': ['spectacle', 'spectacular'],
    'object': ['objective', 'objection'],
    'subject': ['subjective'],
    'reject': ['rejection'],
    'project': ['projector'],
    'inject': ['injection'],
    'admit': ['admission'],
    'commit': ['commitment', 'committee'],
    'permit': ['permission', 'permissible'],
    'transmit': ['transmission'],
    'emit': ['emission'],
    'omit': ['omission'],
    'submit': ['submission'],
    'oppose': ['opposite', 'opposition', 'opponent'],
    'propose': ['proposal', 'proposition'],
    'compose': ['composition', 'composer', 'component'],
    'dispose': ['disposal', 'disposition'],
    'impose': ['imposition'],
    'expose': ['exposure', 'exposition'],
    'pose': ['position', 'posture'],
    'revise': ['revision'],
    'supervise': ['supervision', 'supervisor'],
    'visual': ['vision', 'visualize', 'invisible', 'visible'],
    'revise2': [],
    'involve': ['involvement'],
    'revolve': ['revolution', 'revolutionary'],
    'resolve': ['resolution'],
    'dissolve': ['dissolution'],
    'solve': ['solution'],
    'expand': ['expansion'],
    'extend': ['extension', 'extensive'],
    'intend': ['intention', 'intent', 'intentional'],
    'attend': ['attention', 'attendance', 'attentive'],
    'pretend': ['pretension'],
    'contend': ['contention'],
    'conclude': ['conclusion', 'conclusive'],
    'include': ['inclusion', 'inclusive'],
    'exclude': ['exclusion', 'exclusive'],
    'concentrate': ['concentration'],
    'administrate': ['administration'],
    'operate': ['operation', 'operator', 'operational'],
    'cooperate': ['cooperation', 'cooperative'],
    'collaborate': ['collaboration'],
    'corporate': ['corporation'],
    'integrate': ['integration', 'disintegrate'],
    'immigrate': ['immigration', 'immigrant'],
    'migrate': ['migration', 'migrant'],
    'emigrate': ['emigration', 'emigrant'],
    'communicate': ['communication'],
    'fabricate': ['fabrication'],
    'estimate': ['underestimate', 'overestimate'],
    'estimate2': [],
    'undergo': [],
})
for _k in list(CURATED_FAM.keys()):
    if _k in ('revise2', 'estimate2', 'perspective', 'spectator'):
        del CURATED_FAM[_k]
CURATED_FAM['inspect'] = ['inspection', 'inspector']
CURATED_FAM['estimate'] = ['underestimate', 'overestimation']
CURATED_FAM.update({
    'recognize': ['recognition'],
    'organize': ['organization', 'organizational'],
    'realize': ['realization'],
    'minimize': ['minimum', 'minimal'],
    'maximize': ['maximum', 'maximal'],
    'modernize': ['modernization'],
    'globalize': ['globalization', 'global'],
    'analyze': ['analysis', 'analytical', 'analyst'],
    'synthesize': ['synthesis', 'synthetic'],
    'symbolize': ['symbol', 'symbolic'],
    'characterize': ['character', 'characteristic'],
    'summarize': ['summary'],
    'criticize': ['criticism', 'critic', 'critical'],
    'apologize': ['apology', 'apologetic'],
    'sympathize': ['sympathy', 'sympathetic'],
    'emphasize': ['emphasis'],
    'authorize': ['authority', 'authoritative'],
    'memorize': ['memory', 'memorial'],
    'generalize': ['generalization'],
    'stabilize': ['stable', 'stability'],
    'visualize': ['vision', 'visual'],
    'civilize': ['civilization', 'civil'],
    'privatize': ['private'],
    'unionize': ['union'],
    'choose': ['choice'],
    'lose': ['loss'],
    'prove': ['proof', 'approve', 'approval'],
    'improve': ['improvement'],
    'move': ['movement', 'remove', 'removal', 'motion', 'motivate', 'motivation'],
    'change': ['exchange'],
    'vary': ['various', 'variety', 'variation', 'variable'],
    'alter': ['alternative', 'alteration'],
    'form': ['formation', 'formal', 'informal', 'format', 'formula', 'reform', 'transform', 'perform', 'conform'],
    'instruct_end': [],
    'inform': ['information', 'informative'],
    'deform': ['deformation'],
    'translate': ['translation'],
    'relate': ['relation', 'relationship', 'relative', 'relatively'],
    'narrate': ['narrative'],
    'correlate': ['correlation'],
    'connect': ['connection', 'connective'],
    'reflect': ['reflection', 'reflective'],
    'select': ['selection', 'selective'],
    'collect': ['collection', 'collective'],
    'elect': ['election', 'electoral'],
    'neglect': ['negligible'],
    'dialect': ['lecture'],
    'contribute': ['contribution'],
    'distribute': ['distribution'],
    'attribute': ['attribution'],
    'tribute': ['attribute'],
    'mandate': ['command', 'demand'],
    'recommend': ['recommendation'],
    'command': ['commander'],
    'protect': ['protection', 'protective'],
    'detect': ['detection', 'detective', 'detector'],
    'connect2': [],
})
del CURATED_FAM['connect2']
del CURATED_FAM['instruct_end']
del CURATED_FAM['tribute']
CURATED_FAM['tribute'] = ['contribute', 'attribute', 'distribute']

# ---------------- 精选反义词对 ----------------
CURATED_ANT = [
    ['abstract', 'concrete'], ['absorb', 'emit'], ['accept', 'reject'], ['accidental', 'deliberate'],
    ['accurate', 'inaccurate'], ['acquire', 'lose'], ['active', 'passive'], ['adequate', 'inadequate'],
    ['advance', 'retreat'], ['advantage', 'disadvantage'], ['affirm', 'deny'], ['aggressive', 'defensive'],
    ['ample', 'scarce'], ['ancient', 'modern'], ['anxious', 'calm'], ['approve', 'disapprove'],
    ['artificial', 'natural'], ['ascend', 'descend'], ['assemble', 'disperse'], ['attach', 'detach'],
    ['attract', 'repel'], ['automatic', 'manual'], ['aware', 'unaware'], ['beneficial', 'harmful'],
    ['benevolent', 'malevolent'], ['bold', 'timid'], ['borrow', 'lend'], ['brief', 'lengthy'],
    ['broad', 'narrow'], ['broaden', 'narrow'], ['capable', 'incapable'], ['casual', 'formal'],
    ['cautious', 'reckless'], ['cease', 'continue'], ['certain', 'uncertain'], ['cherish', 'abandon'],
    ['civil', 'rude'], ['coherent', 'incoherent'], ['collective', 'individual'], ['combine', 'separate'],
    ['common', 'rare'], ['complex', 'simple'], ['complicated', 'simple'], ['compulsory', 'voluntary'],
    ['conceited', 'modest'], ['concentrate', 'distract'], ['condemn', 'praise'], ['confident', 'diffident'],
    ['conform', 'differ'], ['conscious', 'unconscious'], ['conservative', 'radical'], ['constant', 'variable'],
    ['constructive', 'destructive'], ['contract', 'expand'], ['conventional', 'novel'], ['cooperate', 'compete'],
    ['courteous', 'rude'], ['credible', 'incredible'], ['crucial', 'trivial'], ['crude', 'refined'],
    ['cultivate', 'neglect'], ['curious', 'indifferent'], ['damage', 'repair'], ['damp', 'dry'],
    ['decline', 'rise'], ['decrease', 'increase'], ['dedicate', 'desert'], ['defend', 'attack'],
    ['deficit', 'surplus'], ['delicate', 'robust'], ['demand', 'supply'], ['dense', 'sparse'],
    ['depart', 'arrive'], ['dependent', 'independent'], ['deposit', 'withdraw'], ['depreciate', 'appreciate'],
    ['despair', 'hope'], ['destroy', 'establish'], ['deteriorate', 'improve'], ['difficult', 'easy'],
    ['diligent', 'lazy'], ['dim', 'bright'], ['direct', 'indirect'], ['disappear', 'appear'],
    ['discard', 'retain'], ['discipline', 'chaos'], ['disclose', 'conceal'], ['dismiss', 'employ'],
    ['disorder', 'order'], ['distinct', 'identical'], ['distribute', 'collect'], ['diverse', 'uniform'],
    ['divide', 'unite'], ['domestic', 'foreign'], ['dominant', 'subordinate'], ['donate', 'receive'],
    ['doubt', 'believe'], ['drastic', 'moderate'], ['durable', 'fragile'], ['eager', 'indifferent'],
    ['earn', 'spend'], ['economical', 'wasteful'], ['effective', 'ineffective'], ['efficient', 'inefficient'],
    ['elaborate', 'plain'], ['elastic', 'rigid'], ['elegant', 'vulgar'], ['elementary', 'advanced'],
    ['eliminate', 'include'], ['emerge', 'submerge'], ['emotional', 'rational'], ['emphasize', 'neglect'],
    ['enable', 'disable'], ['encourage', 'discourage'], ['enormous', 'tiny'], ['enrich', 'impoverish'],
    ['enthusiasm', 'apathy'], ['entire', 'partial'], ['evident', 'obscure'], ['exact', 'approximate'],
    ['exaggerate', 'minimize'], ['excellent', 'inferior'], ['exclude', 'include'], ['expand', 'contract'],
    ['expenditure', 'income'], ['explicit', 'implicit'], ['expose', 'conceal'], ['extend', 'shorten'],
    ['extensive', 'intensive'], ['external', 'internal'], ['fade', 'flourish'], ['fair', 'unfair'],
    ['faithful', 'unfaithful'], ['familiar', 'unfamiliar'], ['feasible', 'impractical'], ['feeble', 'strong'],
    ['fertile', 'barren'], ['fiction', 'fact'], ['firm', 'loose'], ['flexible', 'inflexible'],
    ['flourish', 'wither'], ['forbid', 'permit'], ['former', 'latter'], ['formal', 'informal'],
    ['fragment', 'whole'], ['frequent', 'infrequent'], ['friction', 'harmony'], ['fruitful', 'fruitless'],
    ['fundamental', 'superficial'], ['generous', 'stingy'], ['genuine', 'fake'], ['gigantic', 'tiny'],
    ['global', 'local'], ['gloomy', 'cheerful'], ['gradual', 'sudden'], ['grateful', 'ungrateful'],
    ['gravity', 'levity'], ['guilty', 'innocent'], ['habitual', 'occasional'], ['hamper', 'facilitate'],
    ['harmony', 'conflict'], ['harsh', 'gentle'], ['hasty', 'cautious'], ['hatred', 'love'],
    ['humble', 'arrogant'], ['hypothesis', 'fact'], ['identical', 'different'], ['ignorant', 'informed'],
    ['ignore', 'notice'], ['illegal', 'legal'], ['imaginary', 'real'], ['immune', 'vulnerable'],
    ['impartial', 'biased'], ['imperative', 'optional'], ['implicit', 'explicit'], ['import', 'export'],
    ['income', 'expense'], ['independent', 'dependent'], ['indifferent', 'enthusiastic'], ['indirect', 'direct'],
    ['inferior', 'superior'], ['inhibit', 'promote'], ['initial', 'final'], ['inner', 'outer'],
    ['input', 'output'], ['intense', 'mild'], ['intentional', 'accidental'], ['interior', 'exterior'],
    ['intimate', 'distant'], ['intricate', 'simple'], ['intrinsic', 'extrinsic'], ['invade', 'defend'],
    ['invisible', 'visible'], ['irrelevant', 'relevant'], ['keen', 'dull'], ['latent', 'patent'],
    ['lavish', 'frugal'], ['lessen', 'intensify'], ['liberal', 'conservative'], ['loosen', 'tighten'],
    ['loyal', 'disloyal'], ['lucid', 'vague'], ['magnify', 'shrink'], ['majority', 'minority'],
    ['mandatory', 'optional'], ['maximum', 'minimum'], ['mechanical', 'manual'], ['merge', 'separate'],
    ['mild', 'fierce'], ['minor', 'major'], ['miserable', 'happy'], ['mobile', 'immobile'],
    ['moderate', 'extreme'], ['moist', 'dry'], ['monotonous', 'varied'], ['mortal', 'immortal'],
    ['mutual', 'unilateral'], ['mysterious', 'obvious'], ['naive', 'sophisticated'], ['native', 'alien'],
    ['neat', 'messy'], ['negative', 'positive'], ['neglect', 'attend'], ['negligible', 'significant'],
    ['nervous', 'composed'], ['normal', 'abnormal'], ['objective', 'subjective'], ['obvious', 'ambiguous'],
    ['occupy', 'vacate'], ['offend', 'please'], ['omit', 'include'], ['opaque', 'transparent'],
    ['optimistic', 'pessimistic'], ['origin', 'destination'], ['outward', 'inward'], ['overlook', 'notice'],
    ['partial', 'impartial'], ['patient', 'impatient'], ['peculiar', 'common'], ['permanent', 'temporary'],
    ['perpetual', 'temporary'], ['persistent', 'fickle'], ['persuade', 'dissuade'], ['plentiful', 'scarce'],
    ['polite', 'rude'], ['positive', 'negative'], ['potential', 'actual'], ['praise', 'blame'],
    ['precise', 'vague'], ['preliminary', 'final'], ['preserve', 'destroy'], ['primitive', 'advanced'],
    ['private', 'public'], ['proceed', 'recede'], ['professional', 'amateur'], ['profound', 'shallow'],
    ['prohibit', 'permit'], ['prominent', 'obscure'], ['promote', 'demote'], ['prompt', 'delay'],
    ['prosperous', 'depressed'], ['protect', 'endanger'], ['protest', 'support'], ['prudent', 'rash'],
    ['punctual', 'unpunctual'], ['pure', 'mixed'], ['pursue', 'avoid'], ['qualitative', 'quantitative'],
    ['radical', 'moderate'], ['random', 'deliberate'], ['rapid', 'slow'], ['rational', 'irrational'],
    ['rebel', 'obey'], ['recall', 'forget'], ['receive', 'send'], ['recognize', 'ignore'],
    ['recover', 'worsen'], ['recruit', 'dismiss'], ['reduce', 'increase'], ['redundant', 'essential'],
    ['reform', 'conserve'], ['refuse', 'accept'], ['regard', 'disregard'], ['regular', 'irregular'],
    ['reinforce', 'weaken'], ['relax', 'strain'], ['reluctant', 'willing'], ['remarkable', 'ordinary'],
    ['remote', 'close'], ['representative', 'representative'], ['restrain', 'incite'], ['reveal', 'conceal'],
    ['reverse', 'reverse'], ['rigid', 'flexible'], ['rough', 'smooth'], ['sacred', 'secular'],
    ['safe', 'dangerous'], ['scatter', 'gather'], ['secure', 'insecure'], ['segregate', 'integrate'],
    ['senior', 'junior'], ['sensible', 'foolish'], ['sensitive', 'insensitive'], ['shallow', 'deep'],
    ['shrink', 'expand'], ['sincere', 'insincere'], ['skilled', 'unskilled'], ['slender', 'stout'],
    ['sober', 'drunk'], ['solid', 'liquid'], ['solitude', 'company'], ['specific', 'general'],
    ['static', 'dynamic'], ['stationary', 'mobile'], ['steady', 'unstable'], ['stern', 'kind'],
    ['stimulate', 'discourage'], ['strict', 'lenient'], ['subsequent', 'previous'], ['subtle', 'obvious'],
    ['superficial', 'profound'], ['suppress', 'encourage'], ['susceptible', 'resistant'], ['suspect', 'trust'],
    ['sustain', 'exhaust'], ['swell', 'shrink'], ['sympathetic', 'apathetic'], ['systematic', 'disorderly'],
    ['tame', 'wild'], ['tangible', 'intangible'], ['tedious', 'interesting'], ['temperate', 'extreme'],
    ['tense', 'relaxed'], ['theoretical', 'practical'], ['thorough', 'superficial'], ['tolerant', 'intolerant'],
    ['tough', 'tender'], ['tragic', 'comic'], ['tranquil', 'agitated'], ['transient', 'permanent'],
    ['tremendous', 'insignificant'], ['turbulent', 'calm'], ['unanimous', 'divided'], ['uniform', 'diverse'],
    ['unique', 'common'], ['universal', 'particular'], ['valid', 'invalid'], ['vanish', 'appear'],
    ['vast', 'tiny'], ['vigorous', 'feeble'], ['virtue', 'vice'], ['vital', 'trivial'],
    ['vivid', 'dull'], ['vulgar', 'refined'], ['wary', 'unwary'], ['wealth', 'poverty'],
    ['weird', 'normal'], ['wholesale', 'retail'], ['wild', 'domestic'], ['willing', 'reluctant'],
    ['withdraw', 'deposit'], ['withstand', 'yield'], ['worthy', 'unworthy'],
    ['increase', 'decrease'], ['expand', 'contract'], ['rise', 'fall'], ['rise', 'decline'], ['raise', 'lower'],
    ['gain', 'lose'], ['income', 'outcome'], ['maximum', 'minimum'], ['major', 'minor'], ['grow', 'shrink'],
]
# 去掉占位无效自对
CURATED_ANT = [p for p in CURATED_ANT if p[0] != p[1]]

# ---------------- 精选易混词组：[成员列表, 一句话辨析, 对比例句EN, 中文] ----------------
CURATED_CONF = [
    (['affect', 'effect'], 'affect 多作动词「影响」（动作）；effect 多作名词「效果、影响」（结果），effect 作动词是正式用语「使发生」。',
     'The new policy affects every student, and its effect will last for years.', '新政策影响着每一位学生，其影响将持续多年。'),
    (['adapt', 'adopt'], 'adapt 是「适应、改编」（要有调整动作）；adopt 是「采用、收养」（做出选择拿来用）。',
     'We must adapt our methods to the new environment before we adopt a new strategy.', '我们必须先调整方法适应新环境，再采用新策略。'),
    (['efficient', 'effective'], 'effective 强调「有效果、能达到目的」；efficient 强调「效率高、省时间省资源」。效果好不一定高效。',
     'This method is effective, but it is not very efficient.', '这种方法有效，但效率不高。'),
    (['economic', 'economical'], 'economic 是宏观的「经济上的」（economic growth 经济增长）；economical 是微观的「节约的、省钱的」。',
     'Economic growth matters, but an economical family still saves every coin.', '经济增长很重要，但节俭的家庭仍会省下每一枚硬币。'),
    (['considerable', 'considerate'], 'considerable 形容事物「相当大/多的」（amount、effort）；considerate 形容人「体贴周到的」。',
     'It was considerate of her to spend a considerable amount of time helping me.', '她考虑真周到，花了相当多的时间帮我。'),
    (['principle', 'principal'], 'principle 是名词「原则、原理」；principal 作形容词是「主要的」，作名词是「校长/本金」。',
     'Honesty is a basic principle, and the principal stressed it at the meeting.', '诚实是一条基本原则，校长在会上强调了这一点。'),
    (['access', 'assess'], 'access 作动词是「访问、存取」，作名词是「使用权/通道」；assess 是动词「评估、评价」。',
     'You need permission to access the database so you can assess the data.', '你需要权限才能访问数据库以评估数据。'),
    (['personal', 'personnel'], 'personal 是形容词「个人的、私人的」；personnel 是名词「全体人员、人事部门」。',
     'Personal information of all personnel must be kept secure.', '全体员工（人事档案中的）个人信息都必须妥善保密。'),
    (['complement', 'compliment'], 'complement 是「补充、使完整」（互补）；compliment 是「赞美、恭维」。',
     'Her skills complement his, so he gave her a sincere compliment.', '她的技能与他的互补，因此他真诚地赞美了她。'),
    (['stationary', 'stationery'], 'stationary 是形容词「静止不动的」；stationery 是不可数名词「文具」。',
     'The car remained stationary while she bought some stationery.', '汽车停着不动，她去买了些文具。'),
    (['rise', 'raise', 'arise'], 'rise 是不及物动词「上升、起身」（自己升）；raise 是及物动词「举起、提高、养育」（举起某物）；arise 是不及物动词「（问题、情况）出现、产生」。',
     'Problems often arise when costs rise, so managers must raise standards.', '成本上升时常会出现问题，因此管理者必须提高标准。'),
    (['ensure', 'assure', 'insure'], 'ensure 是「确保某事发生」；assure 是「向某人保证（assure sb.）」；insure 是「给……投保」。',
     'I assure you that we will ensure quality and insure the goods.', '我向您保证，我们会确保质量并为货物投保。'),
    (['imply', 'infer'], 'imply 是说话者「暗示、暗指」；infer 是听话者「推断、推论」。方向正好相反。',
     'What the speaker implied was not what the audience inferred.', '说话者暗示的意思并不是听众推断出的意思。'),
    (['respectable', 'respectful', 'respective'], 'respectable 是「值得尊敬的、体面的」；respectful 是「（对别人）恭敬的、有礼貌的」；respective 是「各自的」。',
     'The respectful students returned to their respective seats to greet the respectable professor.', '恭敬的学生们回到各自的座位，向这位德高望重的教授致意。'),
    (['sensible', 'sensitive'], 'sensible 是「明智的、通情达理的」；sensitive 是「敏感的、易受影响的」。',
     'A sensible person stays calm when facing sensitive issues.', '明智的人在面对敏感问题时能保持冷静。'),
    (['respectful', 'respective'], 'respectful 指态度「恭敬的」；respective 指顺序或归属「各自的」。', '', ''),
    (['lie', 'lay'], 'lie（躺/位于）过去式 lay，过去分词 lain，现在分词 lying；lay（放置/下蛋）过去式 laid，现在分词 laying。',
     'I lay the book down and lie on the sofa.', '我把书放下，躺在沙发上。'),
    (['compose', 'comprise', 'consist'], 'be composed of / consist of 都用「部分构成整体」；comprise 直接接部分（The whole comprises parts）且不用被动表组成。',
     'The team is composed of ten members, and the project consists of three phases.', '团队由十名成员组成，项目包含三个阶段。'),
    (['continual', 'continuous'], 'continual 是「多次重复的、间歇不断」；continuous 是「连续不断、中间无间断」。',
     'Continual interruptions made continuous work impossible.', '不断的打断让连续工作成了不可能。'),
    (['historic', 'historical'], 'historic 是「有历史意义的、载入史册的」；historical 是「（有关）历史的、史实的」。',
     'This historical novel describes a historic battle.', '这本历史小说描写了一场具有历史意义的战役。'),
    (['discreet', 'discrete'], 'discreet 是「谨慎的、不张扬的」；discrete 是「离散的、不连续的」（学术常用，数学/物理）。',
     'We must keep this discreet, analyzing the discrete data points.', '我们必须对此事保密谨慎，分析这些离散的数据点。'),
    (['council', 'counsel'], 'council 是「委员会、理事会、议会」（机构）；counsel 是「建议、忠告」或「法律顾问」。',
     'The council asked for legal counsel before making a decision.', '理事会在做决定前征求了法律顾问的意见。'),
    (['weather', 'whether'], 'weather 是名词「天气」；whether 是连词「是否」。',
     'Whether we go hiking depends on the weather.', '我们是否去远足取决于天气。'),
    (['quiet', 'quite'], 'quiet 是形容词「安静的」；quite 是副词「相当、非常」。',
     'It is quite quiet in the library at night.', '晚上的图书馆相当安静。'),
    (['later', 'latter'], 'later 是时间副词「稍后、后来」；latter 是「后者（the latter，与前者 former 相对）」。',
     'The latter choice proved better, as we found out later.', '后来我们发现，后者这个选择更好。'),
    (['formal', 'former'], 'formal 是「正式的、正规的形式」；former 是「以前的、前者的」。',
     'He abandoned his former informal style for a formal interview.', '为了正式面试，他放弃了以前随意的风格。'),
    (['lose', 'loose'], 'lose 是动词「丢失、输掉」（音 /z/）；loose 是形容词「松的」（音 /s/）。',
     'If you do not tighten the loose rope, you may lose your grip.', '如果不系紧这根松绳，你可能会抓不稳。'),
    (['choose', 'choice'], 'choose 是动词（过去式 chose）；choice 是名词「选择」。',
     'You must choose wisely because this choice matters.', '你必须明智地选择，因为这个选择很重要。'),
    (['advice', 'advise'], 'advice 是不可数名词「建议」；advise 是动词「建议」。',
     'Let me advise you to follow her advice.', '让我建议你听从她的忠告。'),
    (['practice', 'practise'], 'practice 在英式英语中是名词、practise 是动词；美式英语统一写作 practice。',
     'Practice makes perfect, so you should practise every day.', '熟能生巧，所以你应该每天练习。'),
    (['device', 'devise'], 'device 是名词「设备、装置」；devise 是动词「设计、想出（方案）」。',
     'Engineers devised a smart device to monitor the machine.', '工程师们设计了一种智能设备来监测这台机器。'),
    (['device', 'devise'], 'device 是名词「设备」；devise 是动词「设计、发明」。', '', ''),
    (['accept', 'except', 'expect'], 'accept「接受」；except「除……之外」（介词/连词）；expect「期待、预期」。',
     'We expect everyone to attend except Tom, and he accepted the reason.', '我们期待除汤姆外的所有人都参加，他接受了这个理由。'),
    (['beside', 'besides'], 'beside 是「在……旁边」；besides 是「除……之外（还有）」。',
     'There is a chair beside the desk, and besides, there is a lamp on it.', '书桌旁有一把椅子，此外桌上还有一盏灯。'),
    (['insist', 'persist'], 'insist (on) 是主观上「坚持要求、坚持认为」；persist (in) 是客观上「持续存在、坚持不懈（尽管困难）」。',
     'He insisted that he was right and persisted in his research despite criticism.', '他坚持认为自己是对的，并且不顾批评持续进行研究。'),
    (['insure', 'ensure'], 'insure 指「投保」；ensure 指「确保」；assure 指「向人保证」。', '', ''),
    (['conserve', 'preserve', 'reserve'], 'conserve 是「节约使用以防耗尽（水/能源）」；preserve 是「保护原样、维持不变（食物/遗迹/和平）」；reserve 是「预订/预留（座位/房间）」。',
     'We should conserve energy, preserve historic buildings, and reserve tickets in advance.', '我们应节约能源、保护历史建筑，并提前预订门票。'),
    (['contend', 'content', 'contest'], 'contend 是动词「竞争、坚决主张」；content 作形容词是「满意的」（be content with），作名词是「内容」；contest 是名词/动词「竞赛、争夺」。',
     'Candidates contend for the contest prize and are content with the experience.', '选手们争夺比赛奖项，并对这段经历感到满意。'),
    (['sensible', 'sensitive', 'sensational'], 'sensible「明智的」；sensitive「敏感的」；sensational「轰动的、耸人听闻的」。', '', ''),
    (['respect', 'aspect', 'prospect', 'inspect'], 're-回+spect看＝回头看顾及「尊敬」；a-(ad)向+spect＝看向某一面「方面」；pro-向前+spect＝向前看「前景」；in-向内+spect＝往里看「检查」。',
     'From my perspective, inspect the prospect from every aspect with respect.', '从我的角度来看，请带着敬意从各个方面审视这一前景。'),
    (['comprehensive', 'comprehensible'], 'comprehensive 是「全面的、综合的」（覆盖范围广）；comprehensible 是「可理解的、能听懂的」。',
     'She gave a comprehensive explanation that made the theory comprehensible.', '她做了全面的讲解，使这个理论变得容易理解。'),
    (['respect', 'inspect', 'expect', 'suspect'], '词根 spect 意为「看」：respect「重视/尊敬」、inspect「检查」、expect（ex-向外+spect）「向外盼望→期待」、suspect（sus-向下+spect）「往下看→怀疑」。',
     'We should inspect the facts rather than suspect people without reason or expect the worst.', '我们应该检查事实，而不是无端怀疑别人或预期最坏的结果。'),
    (['interfere', 'intervene'], 'interfere (in/with) 常含贬义「干涉、干扰」；intervene 较中性「介入、干预（以防事态恶化）」。',
     'Do not interfere in my affairs unless you intend to intervene to help.', '不要干涉我的私事，除非你是为了帮忙而介入。'),
    (['interrupt', 'interpret'], 'interrupt 是「打断（讲话/进程）」；interpret 是「解释、口译」。',
     'Please do not interrupt the interpreter while she tries to interpret.', '口译员在翻译时，请不要打断她。'),
    (['alternative', 'alternate'], 'alternative 是「（两者或多种中）可替代的选项」；alternate 是「交替的、轮流的」（动词读 /ˈɔːltərneɪt/ 表示交替）。',
     'We need an alternative plan that we can alternate between on different days.', '我们需要一个替代方案，以便在不同日子交替使用。'),
    (['appraise', 'apprise'], 'appraise 是「估价、评估」；apprise (sb. of sth.) 是「通知、告知某人某事」。',
     'Let me appraise the house and apprise you of its value.', '让我给房子估个价，并把估价结果告诉你。'),
    (['eminent', 'imminent'], 'eminent 是「（人）杰出的、著名的」；imminent 是「（危险或好事）即将发生的」。',
     'The eminent scholar warned that a crisis was imminent.', '这位杰出的学者警告说，一场危机即将来临。'),
    (['allusion', 'illusion'], 'allusion 是「暗指、典故」；illusion 是「幻觉、错觉」。',
     'His speech contained a literary allusion, though many mistook it for an optical illusion.', '他的演讲里有一个文学典故，尽管很多人误以为是一种视觉错觉。'),
    (['elastic', 'plastic'], 'elastic 强调「有弹性、能伸缩」；plastic 强调「可塑性、塑料制成的」。',
     'This plastic band is surprisingly elastic.', '这根塑料带出奇地有弹性。'),
    (['mental', 'metal', 'medal', 'model'], 'mental「心理的、精神的」；metal「金属」；medal「奖牌」；model「模型、模特」。', '', ''),
    (['capital', 'capitol'], 'capital 是「首都、资本、大写字母」；capitol 特指「（美国州或国会的）议会大厦」。', '', ''),
    (['stationary', 'stationery'], 'stationary（ary）「静止的」；stationery（ery）「文具」。', '', ''),
    (['ingenious', 'ingenuous'], 'ingenious（多 i）是「有独创性的、心灵手巧的」；ingenuous 是「天真的、坦诚直率的」。',
     'The ingenious engineer devised an ingenious machine, yet remained ingenuous and modest.', '这位有独创性的工程师发明了一台巧妙的机器，为人却依然率真谦逊。'),
    (['industrial', 'industrious'], 'industrial 是「工业的」；industrious 是「勤劳的、勤奋的」。',
     'In an industrial city, industrious workers keep the factories running.', '在一座工业城市里，勤劳的工人们让工厂不停运转。'),
    (['economic', 'economical', 'economics'], 'economic「经济（学）的」；economical「节俭的」；economics 名词「经济学、经济状况」。', '', ''),
    (['effective', 'efficient', 'affective'], 'effective「有效果的」；efficient「高效率的」；affective 是心理学术语「情感上的」（affect 派生）。', '', ''),
    (['sensitive', 'sensible', 'sensory'], 'sensitive「敏感的」；sensible「明智的」；sensory「感官的、感觉的」（神经科学常用）。', '', ''),
    (['respectable', 'respective', 'respectful'], 'respectable「体面的、值得尊敬的」；respectful「恭敬有礼的」；respective「各自的」。', '', ''),
    (['complement', 'compliment', 'supplement'], 'complement「互补品/使完善」；compliment「赞美」；supplement「补充剂/增刊」（额外添加）。', '', ''),
    (['assure', 'ensure', 'insure'], 'assure「使确信（assure sb.）」；ensure「确保（ensure sth.）」；insure「保险」。', '', ''),
    (['disinterested', 'uninterested'], 'disinterested 原义是「公正无私的、无利害关系的」；uninterested 是「不感兴趣的、冷漠的」。',
     'We need a disinterested judge, even if uninterested spectators walk away.', '我们需要一位公正无私的裁判，即使不感兴趣的观众离场。'),
    (['compose', 'comprise', 'consist', 'constitute'], 'constitute/comprise「整体由部分组成（comprise 整体作主语接部分；constitute 部分作主语组成整体）」；consist of「由……组成」。', '', ''),
    (['neglect', 'ignore', 'overlook', 'omit'], 'neglect「疏忽、疏于照管」；ignore「故意置之不理」；overlook「（无意）看漏、俯瞰、宽恕」；omit「省略、遗漏」。', '', ''),
    (['injure', 'wound', 'hurt', 'harm', 'damage'], 'injure「（事故/意外）受伤」；wound「（刀/枪/武器）创伤」；hurt「使疼痛、伤害感情」；harm「损害（抽象或具体）」；damage「损坏（物体）」。', '', ''),
    (['destroy', 'ruin', 'spoil', 'wreck'], 'destroy「彻底毁灭（不可修复）」；ruin「毁掉（名誉/计划/前景/建筑废墟）」；spoil「糟蹋（食物变质/宠坏孩子/扫兴）」；wreck「使（船/车/建筑）失事毁坏」。', '', ''),
    (['occur', 'happen', 'take place'], 'occur 较正式（尤指意外或想到 occur to sb.）；happen 最口语（偶然发生）；take place 指「（按计划/安排）发生、举行」。', '', ''),
    (['acquire', 'obtain', 'gain', 'earn', 'attain'], 'acquire「逐渐习得（知识/技能）或购得」；obtain「经努力获得（正式）」；gain「赢得（利益/经验/体重）」；earn「凭劳动/功绩赚取（钱/尊重）」；attain「经过长期努力达到（目标/境界）」。', '', ''),
    (['rise', 'arise', 'raise', 'arouse'], 'rise「上升（不及物）」；arise「（问题/困难）出现（不及物）」；raise「举起/抚养/提高（及物）」；arouse「唤起（兴趣/怀疑/感情，及物）」。', '', ''),
    (['transmit', 'transfer', 'transform', 'transplant'], '词根 trans-「跨越/转移」：transmit「传输（信号/疾病）」；transfer「转移/调动/换乘」；transform「彻底变形/改造」；transplant「移植（器官/植物）」。', '', ''),
    (['appreciate', 'appraise'], 'appreciate「欣赏、感激、领会」；appraise「估价、评价（人或绩效）」。', '', ''),
    (['implicit', 'explicit'], 'implicit「含蓄的、不言明的」；explicit「明确的、直白的」。', '', ''),
    (['subtle', 'delicate'], 'subtle「微妙的、难以察觉的（差别/气味/暗示）」；delicate「精细的、易碎的、娇嫩的」。', '', ''),
    (['vague', 'obscure', 'ambiguous'], 'vague「模糊不清的、笼统的」；obscure「晦涩难懂的、鲜为人知的（名字/作品）」；ambiguous「有歧义的、模棱两可的」。', '', ''),
    (['imminent', 'eminent', 'prominent'], 'imminent「即将发生的（事件/危险）」；eminent「（人）显赫的、卓越的」；prominent「突出的、显眼的、著名的」。', '', ''),
    (['decent', 'descent', 'decrease'], 'decent「体面的、像样的」；descent「下降、血统、下坡路」；decrease「减少、降低」。', '', ''),
    (['principal', 'principle', 'principled'], 'principal「主要的/校长」；principle「原则、原理」；principled「有原则的、坚守原则的」。', '', ''),
    (['stationary', 'stationery'], 'stationary 末尾 -ary 联想 military「军事的静止营地」表静止；stationery 联想 envelope 文具。', '', ''),
    (['considerable', 'considerate'], '考虑数量大用 considerable（值得考虑的→相当大的）；考虑别人感受用 considerate。', '', ''),
    (['adapt', 'adopt', 'adept'], 'adapt「适应/改编」；adopt「采用/收养」；adept「熟练的、擅长的」（be adept at）。',
     'He is adept at adapting to new tools and never blindly adopts trends.', '他善于适应新工具，从不盲目追赶潮流。'),
    (['respectful', 'respectable', 'respective'], '别人对你恭敬 → 你值得尊敬（respectable）；你对别人恭敬 → respectful；每个人各自的 → respective。', '', ''),
    (['perpetual', 'perpetuate', 'perplex'], 'perpetual 形容词「永恒的、不断的」；perpetuate 动词「使永存、使持续（常接不良现象）」；perplex 动词「使困惑」。', '', ''),
    (['assume', 'presume', 'consume', 'resume'], '词根 -sume「拿取」：assume「假定/承担（责任）」；presume「（基于证据或冒昧地）推测」；consume「消耗、消费」；resume「（中断后）恢复/继续」。',
     'We assume the meeting will resume after we consume a light lunch.', '我们假定吃完简单的午餐后会议就会恢复。'),
    (['ascent', 'assent', 'accent'], 'ascent「上升、攀登（登山）」；assent「（正式）同意、赞成」；accent「口音、重音、强调」。', '', ''),
    (['broad', 'board', 'aboard', 'abroad'], 'broad「宽的、广阔的」；board「木板、董事会、上（车/船）」；aboard「在船/车/飞机上」；abroad「在国外」。', '', ''),
    (['dairy', 'diary'], 'dairy 是「乳制品、奶牛场」；diary 是「日记」。', '', ''),
    (['sight', 'site', 'cite'], 'sight「视力、风景、情景」；site「地点、场所、网站（website 词根）」；cite「引用、引证」。', '', ''),
    (['coarse', 'course'], 'coarse「粗糙的、粗鲁的」；course「课程、过程、航线、一道菜」。', '', ''),
    (['council', 'counsel'], 'council 是组织机构「委员会」；counsel 是建议或律师。', '', ''),
    (['contemporary', 'temporary'], 'contemporary 是「当代的、同时代的」；temporary 是「暂时的、临时的」。', '', ''),
    (['precede', 'proceed', 'proceeds', 'process'], 'precede「在……之前、领先于」；proceed「（停顿后）继续进行、行进」；process「过程、加工处理」。', '', ''),
    (['confident', 'confidential'], 'confident「有信心的、自信的」；confidential「机密的、保密的」。', '', ''),
    (['ingenious', 'ingenuity'], 'ingenious 是形容词「有巧思的」；ingenuity 是名词「独创力、巧思」。', '', ''),
    (['credible', 'credulous', 'creditable'], 'credible「可信的、有说服力的」；credulous「轻信的、易受骗的」；creditable「值得称赞的」。', '', ''),
    (['literary', 'literal', 'literate'], 'literary「文学的」；literal「字面上的、逐字的」；literate「有读写能力的、识字的」。', '', ''),
    (['eligible', 'illegible', 'legible'], 'eligible「有资格的、符合条件的」；illegible「（字迹）难以辨认的、潦草的」；legible「（字迹）清晰可读的」。', '', ''),
    (['reverend', 'reverent'], 'reverend「可尊敬的（常作神职人员称谓 Rev.）」；reverent「充满敬意的」。', '', ''),
    (['disinterested', 'uninterested'], 'disinterested 重在「无私利、公正」；uninterested 重在「没兴趣」。', '', ''),
]

# 去重同 key 的 conf 组（按排序后的成员 key 元组去重）
_seen_conf = set()
_dedup_conf = []
for _grp in CURATED_CONF:
    _dk = tuple(sorted(_grp[0]))
    if _dk in _seen_conf:
        continue
    _seen_conf.add(_dk)
    _dedup_conf.append(_grp)
CURATED_CONF = _dedup_conf


# ---------------- 场景定义：语义角色词池 + 连贯故事骨架 ----------------
# 模板字符串里的 {i} 表示第 i 个目标词槽（默认用原形/原词），{i:ing} 现在分词/动名词，{i:ed} 过去式/过去分词，{i:s} 名词复数/动词三单
# 中文模板中的 {i} 自动替换为该词的核心中文含义（词性一致，故中文语法同样自然）



def normalize_word(w):
    return re.sub(r'\s+', ' ', (w or '').strip().lower())


def short_pos(raw_p, tr_text):
    p = (raw_p or '').strip().lower()
    if p in POS_MAP:
        return POS_MAP[p]
    if not p and tr_text:
        m = re.match(r'([a-z]+\.)\s', tr_text.strip())
        if m:
            return POS_MAP.get(m.group(1), m.group(1))
    return ''


def clean_gloss_for_fam(t):
    if not t:
        return ''
    s = str(t).replace('\\n', '\n').split('\n')[0].strip()
    # 展开单字/双字括号说明，如「参(变)量」->「参变量」，「依(赖)」类
    s = re.sub(r'[（(]([一-龥]{1,2})[）)]', r'\1', s)
    # 去掉其余括号补充说明
    s = re.sub(r'[（(][^）)]*[）)]', '', s).strip()
    s = re.sub(r'^[a-z]+\.\s*', '', s)
    s = s.split('；')[0].split(';')[0].split('，')[0].split(',')[0].strip()
    s = re.sub(r'\[[^\]]*\]', '', s).strip()
    return s[:10]


def clean_tr_lines(tr_raw):
    lines = []
    for ln in (tr_raw or '').replace('\\n', '\n').split('\n'):
        ln = ln.strip()
        if not ln:
            continue
        # 去掉 [网络释义]、[化] 等冗余领域标签
        ln = re.sub(r'\[[^\]]{1,6}\]\s*', '', ln).strip()
        if ln and ln not in lines:
            lines.append(ln)
    return lines


POS_PREFIX_RE = {
    'v': ('v.', 'vt.', 'vi.', 'verb.'),
    'n': ('n.', 'noun.'),
    'a': ('a.', 'adj.', 'ad.', 'adv.'),  # 兜底时 ad 不用，单独处理
}
POS_PREFIX_STRICT = {
    'v': ('v.', 'vt.', 'vi.'),
    'n': ('n.',),
    'a': ('a.', 'adj.'),
}


def zh_core_from_tr(tr_list, pos_pref=''):
    """按角色槽位词性提取最贴切的中文核心词义（用于中文故事模板填槽）。"""
    chosen_line = None
    if pos_pref and pos_pref in POS_PREFIX_STRICT:
        prefixes = POS_PREFIX_STRICT[pos_pref]
        for line in tr_list:
            if line.strip().startswith(prefixes):
                chosen_line = line
                break
    if chosen_line is None and tr_list:
        chosen_line = tr_list[0]
    if not chosen_line:
        return ''
    s = re.sub(r'^[a-z]+\.\s*', '', chosen_line.strip())
    # 先展开括号里的汉字（参(变)数 -> 参变数），再去掉非汉字括号说明
    s = re.sub(r'[（(]([一-龥]{1,2})[）)]', r'\1', s)
    s = re.sub(r'[（(][^）)]*[）)]', '', s)
    parts = [p.strip() for p in re.split(r'[，,；;]', s) if p.strip()]
    if not parts:
        return ''
    # 优先选长度在 2–4 字、不含英文/省略号的最自然义项
    best = parts[0]
    for p in parts[:4]:
        if re.fullmatch(r'[一-龥]{2,4}', p) and p not in ('的人', '事物', '东西'):
            best = p
            break
    best = best.strip()
    if pos_pref == 'a' and best.endswith('的') and len(best) >= 2:
        best = best[:-1]
    best = best.lstrip('使把').strip('的、 ') if len(best) > 2 and best[:1] in ('使', '把') else best.strip('的、 ')
    if best.startswith('进行') and len(best) > 2:
        best = best[2:]
    return best[:8]


SEM_STOP_CHARS = set('的了地得和与或使为于对在是指式及被把给从向到以跟同等')


def semantic_chars(tr_list):
    txt = ''.join((tr_list or [])[:3])[:60]
    txt = re.sub(r'[a-z]+\.|\s|\[.*?\]', '', txt)
    return set(ch for ch in txt if re.match(r'[一-龥]', ch) and ch not in SEM_STOP_CHARS)


BAD_AUTO_FAM = {
    ('act', 'actual'), ('actual', 'act'),
    ('affect', 'affection'), ('affection', 'affect'),
    ('consider', 'considerate'), ('considerate', 'consider'),
    ('respect', 'respectable'),  # 词源对但偏移，放易混辨析而非普通词族
}


def parse_exchange(ex_raw):
    d = {}
    for part in (ex_raw or '').split('/'):
        if ':' in part:
            k, v = part.split(':', 1)
            v = v.split(',')[0].strip()
            if v:
                d[k.strip()] = v
    return d


def make_ing(w, ex):
    if 'i' in ex:
        return ex['i']
    if w.endswith('e') and not w.endswith('ee'):
        return w[:-1] + 'ing'
    if w.endswith('ie'):
        return w[:-2] + 'ying'
    return w + 'ing'


def make_ed(w, ex):
    if 'p' in ex:
        return ex['p']
    if 'd' in ex:
        return ex['d']
    if w.endswith('e'):
        return w + 'd'
    if re.search(r'[辅音]y$', w) and w[-2] not in 'aeiou':
        return w[:-1] + 'ied'
    return w + 'ed'


def make_s(w, ex):
    if '3' in ex:
        return ex['3']
    if w.endswith(('s', 'x', 'z', 'ch', 'sh')):
        return w + 'es'
    if w.endswith('y') and w[-2] not in 'aeiou':
        return w[:-1] + 'ies'
    return w + 's'


def make_pl_noun(w, ex):
    if 's' in ex:
        return ex['s']
    if w.endswith(('s', 'x', 'z', 'ch', 'sh')):
        return w + 'es'
    if w.endswith('y') and w[-2] not in 'aeiou':
        return w[:-1] + 'ies'
    return w + 's'


# 纯功能虚词列表（不作为「场景词」或推荐支点展示，仅保留供查词详情）
STOP_FUNCTION_WORDS = set('''
the a an and or but if then than so because for nor yet both either neither
of to in on at by with from into onto upon about above below under over between among through across against around near behind beyond within without during before after since until till while
i me my mine myself we us our ours ourselves you your yours yourself yourselves he him his himself she her hers herself it its itself they them their theirs themselves who whom whose which what that
am is are was were be been being have has had having do does did doing done will would shall should can could may might must ought need dare used
not no yes very too quite quite just even also only still already always never often sometimes once here there where when how why all any both each every some few many much little more most less least other another such own same
'''.split())


from scene_defs import SCENE_DEFS, PLURAL_ROLES, ROLE_POS, ROLE_ZH, SCENE_KEYWORDS, SCENE_EXTRA_MEMBERS, BRIDGES


def PLURAL_ROLES_BY_SCENE(scene_defs):
    out = {}
    for sd in scene_defs:
        out[sd['id']] = [r for r in sd['roles'] if r in PLURAL_ROLES]
    return out


def build(ecdict_path):
    core_raw = json.loads((ROOT / 'data' / 'vocab_core.json').read_text(encoding='utf-8'))['words']
    core_keys = set(w[0].lower() for w in core_raw)
    core_by = {w[0].lower(): w for w in core_raw}

    # 1) 先收集 ECDICT 中候选基础词/所有词频索引（一次流式扫描）
    ec = {}       # key -> dict(ph, tr_list, tag, frq, collins, ex_raw)
    ec_frq = {}   # 全部词 -> frq（用于 fam 排序）
    with open(ecdict_path, encoding='utf-8', newline='') as f:
        reader = csv.DictReader(f)
        for row in reader:
            raw_w = (row.get('word') or '').strip().lower()
            if not raw_w or not re.fullmatch(r'[a-z][a-z\-]*', raw_w):
                continue
            frq_s = row.get('frq') or ''
            frq = int(frq_s) if frq_s.isdigit() else 0
            if raw_w not in ec_frq or (frq > 0 and (ec_frq[raw_w] == 0 or frq < ec_frq[raw_w])):
                ec_frq[raw_w] = frq
            if ' ' in raw_w:
                continue
            # 若已收录且有星级/更高优先级则跳过，否则若当前词条信息更全可替换
            if raw_w in ec:
                old = ec[raw_w]
                if old['frq'] and (not frq or frq >= old['frq']):
                    continue
            ph = (row.get('phonetic') or '').strip()
            tr_list = clean_tr_lines(row.get('translation'))
            if not tr_list:
                continue
            tag = (row.get('tag') or '').strip()
            col = row.get('collins') or ''
            ec[raw_w] = {
                'ph': ph, 'tr': tr_list, 'tag': tag, 'frq': frq, 'col': col,
                'ex': parse_exchange(row.get('exchange') or ''),
            }

    # 2) 构造扩展词集合 extra（非核心词）
    def tags_mask_of(tag_str):
        ts = set((tag_str or '').split())
        m = 0
        if 'cet4' in ts: m |= 1
        if 'cet6' in ts: m |= 2
        if 'ky' in ts: m |= 4
        return m

    # 预先收集需要确保进入 universe 的引用词集合（CURATED_FAM、CURATED_ANT、CURATED_CONF、场景角色词）
    forced_keys = set()
    for base, kids in CURATED_FAM.items():
        forced_keys.add(base.lower())
        for k in kids:
            forced_keys.add(k.lower())
    for a, b in CURATED_ANT:
        forced_keys.add(a.lower()); forced_keys.add(b.lower())
    for grp, *_ in CURATED_CONF:
        for k in grp:
            forced_keys.add(k.lower())
    for sd in SCENE_DEFS:
        for rlist in sd['roles'].values():
            for k in rlist:
                forced_keys.add(k.lower())
    # 场景骨架中出现的普通目标词若不在角色列表也尽量纳入角色池（补充模板 roles 对应的词）
    for sd in SCENE_DEFS:
        for t in sd['templates']:
            for r in t['roles']:
                # 校验每个模板角色都在 sd['roles'] 中存在
                assert r in sd['roles'], 'Missing role %s in scene %s' % (r, sd['id'])

    extra_keys = set()
    for w, info in ec.items():
        if w in core_keys:
            continue
        tag = info['tag']
        frq = info['frq']
        has_zk_gk = ('zk' in tag.split()) or ('gk' in tag.split())
        if w in forced_keys:
            extra_keys.add(w)
        elif has_zk_gk and 0 < frq <= 20000:
            extra_keys.add(w)
        elif info['col'] and 0 < frq <= 20000:
            extra_keys.add(w)
    # 有道 fam 引用的词，只要在 ECDICT 有释义且不太生僻（或本身就是某核心词的派生），加入 extra
    for w in core_raw:
        for f in (w[11] or []):
            fw = normalize_word(f.get('w'))
            if fw and fw not in core_keys and fw in ec and '-' not in fw:
                frq = ec[fw]['frq']
                if fw.endswith('edly'):
                    continue
                if 0 < frq <= 32000 or ec[fw]['col'] or len(fw) <= 11:
                    extra_keys.add(fw)

    universe = set(core_keys) | extra_keys

    # 构建 extra 紧凑数组：[w, ph, shortTr, frq, mask(bit8=functionWord)]
    def short_tr_str(tr_list):
        out = []
        for ln in tr_list[:2]:
            s = re.sub(r'\s+', ' ', ln).strip()
            if len(s) > 34:
                s = s[:34] + '…'
            out.append(s)
        return ' / '.join(out)

    extra_arr = []
    for k in sorted(extra_keys):
        info = ec[k]
        m = tags_mask_of(info['tag'])
        first_pos = (info['tr'][0].split(' ')[0] if info['tr'] else '')
        if k in STOP_FUNCTION_WORDS or first_pos in ('art.', 'prep.', 'conj.', 'pron.', 'int.'):
            m |= 8
        trs = short_tr_str(info['tr'])
        extra_arr.append([k, info['ph'], trs, info['frq'] or 0, m])

    # 所有词的 frq 查询（core 用 w[16]）
    core_frq_map = {w[0].lower(): (w[16] or 0) for w in core_raw}

    def frq_of(k):
        if k in core_frq_map:
            return core_frq_map[k] or 999999
        if k in ec and ec[k]['frq']:
            return ec[k]['frq']
        return 999999

    def tr_of(k):
        if k in core_by:
            return core_by[k][4] or []
        return ec[k]['tr'] if k in ec else []

    # 3) 构词与词根簇构建
    token_pat = re.compile(r'([a-zA-Z][a-zA-Z\-]{1,18})\s*[（(]([^（）()]{1,28})[）)]')
    prefix_set = set(w for w in AFFIX_BLACKLIST if len(w) <= 9)
    suffix_set = set('tion sion ation ition ution ion ment ness ity ty ety cy acy ance ence ancy ency al ical ic ive ative itive ible able ed ing er or ar ist ism ian ize ise ify fy en ful less ous ious eous ent ant ary ery ory age dom ship hood ure ture ature ate ete ite ute ish like wise way ward wards ly y ie el le et let ule cle cule tude itude ice th eth'.split())

    morph_display = {}
    root_cluster_words = defaultdict(set)   # clusterKey -> set(wordKey)
    root_cluster_meta = {}                  # clusterKey -> {m, g}
    word_root_keys = defaultdict(list)      # wordKey -> [clusterKey]

    for w in core_raw:
        key = w[0].lower()
        mn = (w[12] or '').strip()
        if '+' not in mn:
            continue
        left = mn.split('→')[0]
        tokens = token_pat.findall(left)
        if not tokens:
            continue
        disp_parts = []
        rk_list = []
        seen_rk = set()
        for idx, (m_raw, g_raw) in enumerate(tokens):
            m_clean = m_raw.strip('-').lower()
            g_clean = clean_gloss(g_raw)
            # 判断是前缀还是后缀
            is_first = idx == 0
            is_last = idx == len(tokens) - 1
            disp_m = m_clean
            if m_clean in prefix_set and is_first and len(tokens) >= 2:
                disp_m = m_clean + '-'
            elif (m_clean in suffix_set or (is_last and g_raw and any(x in g_raw for x in ('形容词', '名词', '副词', '动词')) and m_clean not in prefix_set)) and m_clean not in prefix_set:
                disp_m = '-' + m_clean
            g_disp = re.sub(r'\s+', '', g_raw or '')[:14]
            if g_disp:
                disp_parts.append('%s（%s）' % (disp_m, g_disp))
            else:
                disp_parts.append(disp_m)

            # 判断是否能作为「同词根语素」：
            # 排除黑名单、纯语法 gloss、长度<3，以及本身是一个独立常用英语完整词的母词（母词交给词族关联）
            if len(m_clean) < 3 or m_clean in AFFIX_BLACKLIST:
                continue
            gid, glabel = gloss_group_key(g_raw)
            if not gid:
                continue
            if m_clean in universe and m_clean in core_keys:
                # 像 create/appear/rely 本身在核心词表里 → 它是派生母词，放到词族而非同词根簇
                continue
            if m_clean in extra_keys and m_clean not in AFFIX_BLACKLIST and not (m_clean.endswith(('tion','ment','able','ive'))):
                # 若是较常见独立英语词（如 act 已在 core 排除），这里 len>=3 的拉丁词根（如 port/spect/dict 不在词表内）不会进这个分支
                if len(m_clean) >= 5:
                    continue
            ck = '%s|%s' % (m_clean, gid)
            if ck not in seen_rk:
                seen_rk.add(ck)
                rk_list.append(ck)
                root_cluster_words[ck].add(key)
                root_cluster_meta[ck] = (m_clean, glabel or g_clean)

        # 含义链：把 mn 中「→」右侧精简拼接（最多保留前 2 个箭头含义）
        disp = ' + '.join(disp_parts)
        arrows = mn.split('→')[1:]
        if arrows:
            a1 = arrows[0].strip()
            disp += ' → ' + a1[:18]
        if len(disp) > 96:
            disp = disp[:94] + '…'
        morph_display[key] = [disp, rk_list]
        word_root_keys[key] = rk_list

    # 精选人工补充：让词典助记缺失但经典的词根簇更完整（严格同源人工核对）
    CURATED_ROOT_FILL = {
        ('dict', '说'): ['predict', 'prediction', 'addict', 'verdict', 'dictionary', 'dictation', 'dictate', 'contradict'],
        ('spect', '看'): ['inspect', 'aspect', 'respect', 'prospect', 'retrospect', 'spectator', 'spectacle', 'perspective'],
        ('ject', '投，掷'): ['project', 'object', 'subject', 'reject', 'inject', 'eject', 'adjective'],
        ('duc', '引导'): ['produce', 'reduce', 'introduce', 'educate', 'induce', 'deduce', 'conduct'],
        ('fer', '携带，运输'): ['differ', 'refer', 'prefer', 'offer', 'suffer', 'transfer', 'confer', 'infer'],
        ('pos', '放，置'): ['compose', 'oppose', 'propose', 'expose', 'dispose', 'impose', 'position'],
        ('vis', '看'): ['visible', 'invisible', 'vision', 'visual', 'revise', 'supervise', 'evidence'],
        ('scrib', '写，画'): ['describe', 'prescribe', 'subscribe', 'script', 'description'],
        ('script', '写，画'): ['describe', 'description', 'prescribe', 'prescription', 'script'],
        ('struct', '建造，结构'): ['construct', 'construction', 'instruct', 'instruction', 'structure', 'destruction', 'instrument'],
        ('port', '携带，运输'): ['transport', 'import', 'export', 'portable', 'support'],
        ('tract', '拉，抽'): ['attract', 'extract', 'contract', 'distract', 'abstract', 'tract', 'tractor'],
        ('mit', '送，发出'): ['admit', 'commit', 'permit', 'submit', 'transmit', 'emit', 'omit', 'promise'],
        ('miss', '送，发出'): ['mission', 'dismiss', 'missile', 'permission', 'admission', 'emission'],
        ('ten', '握，持，抓'): ['contain', 'maintain', 'obtain', 'retain', 'sustain', 'attain', 'content'],
        ('tain', '握，持，抓'): ['contain', 'maintain', 'obtain', 'retain', 'sustain', 'attain'],
        ('cap', '拿，取，抓'): ['capable', 'capacity', 'capture', 'captive', 'capital'],
        ('cept', '拿，取，抓'): ['accept', 'concept', 'perceive', 'except', 'reception', 'exception'],
        ('ceive', '拿，取，抓'): ['receive', 'perceive', 'conceive', 'deceive'],
        ('ven', '走，行'): ['prevent', 'adventure', 'avenue', 'revenue', 'convenient', 'invent'],
        ('vent', '走，行'): ['prevent', 'adventure', 'revenue', 'invent', 'event'],
        ('vert', '转，旋转'): ['convert', 'diverse', 'reverse', 'controversy', 'vertical', 'advertise'],
        ('vers', '转，旋转'): ['diverse', 'reverse', 'version', 'university', 'conversation', 'adversary'],
        ('cede', '走，行'): ['precede', 'concede', 'recede', 'predecessor'],
        ('ceed', '走，行'): ['proceed', 'exceed', 'succeed', 'procedure'],
        ('cess', '走，行'): ['access', 'process', 'success', 'necessary', 'excessive'],
        ('cred', '相信'): ['credit', 'credible', 'incredible', 'credential'],
        ('fin', '界限，结束'): ['final', 'finish', 'finite', 'infinite', 'define', 'refine', 'confine', 'finance'],
        ('press', '压，挤'): ['press', 'pressure', 'compress', 'depress', 'express', 'impress', 'oppress'],
        ('pend', '悬挂，称重'): ['depend', 'pendent', 'suspend', 'expense', 'compensate', 'independent'],
        ('pens', '悬挂，称重'): ['expense', 'expensive', 'compensate', 'pension', 'indispensable'],
        ('volv', '转，卷'): ['involve', 'evolve', 'revolve', 'revolution', 'volume'],
        ('volve', '转，卷'): ['involve', 'evolve', 'revolve'],
        ('solv', '松开，释放'): ['solve', 'solution', 'resolve', 'resolution'],
        ('solve', '松开，释放'): ['solve', 'solution', 'resolve'],
        ('lud', '玩，演'): ['include', 'conclude', 'exclude', 'preclude', 'illusion', 'delude'],
        ('clud', '关闭'): ['include', 'conclude', 'exclude'],
        ('clus', '关闭'): ['conclusion', 'inclusion', 'exclusive'],
        ('form', '形状，形式'): ['form', 'formation', 'inform', 'reform', 'transform', 'perform', 'formal', 'formula'],
        ('leg', '选择，读'): ['select', 'election', 'collect', 'lecture', 'neglect'],
        ('lect', '选择，读'): ['select', 'elect', 'collect', 'neglect', 'lecture'],
        ('log', '说，学科'): ['dialogue', 'catalogue', 'logic', 'prologue', 'psychology', 'biology', 'sociology', 'technology'],
        ('graph', '写，画'): ['photograph', 'paragraph', 'biography', 'autograph', 'graphic', 'graph'],
        ('phon', '声音'): ['phone', 'telephone', 'microphone', 'symphony', 'phonetic'],
        ('bio', '生命，生活'): ['biology', 'biography', 'biologist', 'biological', 'antibiotic'],
        ('geo', '土地，大地'): ['geography', 'geology', 'geometry'],
        ('psych', '心，思想'): ['psychology', 'psychological', 'psychologist', 'psychiatry'],
        ('thesis', '放，置'): ['thesis', 'hypothesis', 'synthesis', 'synthetic'],
        ('thet', '放，置'): ['hypothesis', 'synthetic', 'synthesize'],
        ('stit', '站立'): ['institute', 'constitute', 'substitute', 'institution'],
        ('sist', '站立'): ['insist', 'consist', 'persist', 'resist', 'assist', 'exist'],
        ('sta', '站立'): ['state', 'station', 'status', 'statue', 'statistic', 'constant', 'distance', 'circumstance'],
        ('stat', '站立'): ['state', 'station', 'status', 'statue', 'constant', 'statistic'],
        ('st', '站立'): [],
        ('gen', '产生，出生'): ['generate', 'generation', 'gene', 'genius', 'general', 'generous', 'origin'],
        ('cred2', ''): [],
    }
    for _k in [('st', '站立'), ('cred2', '')]:
        CURATED_ROOT_FILL.pop(_k, None)
    # 添加语义分组映射用于精选填充（把人工给的 gloss 映射到 gloss_group_key 生成的同一 key）
    for (m_name, g_label), ws in CURATED_ROOT_FILL.items():
        _, g_canon_label = gloss_group_key(g_label)
        # 反查对应 gid
        gid = None
        for g0, lbl, _ in GLOSS_GROUPS:
            if lbl == g_canon_label:
                gid = g0
                break
        if not gid:
            continue
        # 找对应的已有 cluster key（m_name 相同）
        matched_ck = None
        for ck in root_cluster_words:
            if ck.startswith(m_name + '|') and root_cluster_meta[ck][1] == (g_canon_label or g_label):
                matched_ck = ck
                break
        if not matched_ck:
            matched_ck = '%s|%s' % (m_name, gid)
            root_cluster_meta[matched_ck] = (m_name, g_canon_label or g_label)
        for w0 in ws:
            if w0 in universe:
                root_cluster_words[matched_ck].add(w0)

    # 精选合并常用异写语素簇（如 duc/duct、scrib/script、pos/posit、mit/miss 等不强合，仅对 duc/duct 合并可视效果更自然）
    # 为保持精简和透明，这里只做轻度同根异形同组合并：把成员集合高度重叠的簇保持独立也足够准确。
    # 生成 roots 数组（仅保留 ≥3 个词的簇；每个词最多挂 2 个词根簇）
    roots_list = []
    root_key_to_id = {}
    for ck, ws_set in root_cluster_words.items():
        valid_ws = [w for w in ws_set if w in universe and w not in STOP_FUNCTION_WORDS]
        if len(valid_ws) < 3:
            continue
        valid_ws.sort(key=lambda w: (0 if w in core_keys else 1, frq_of(w) if frq_of(w) < 999999 else 50000, w))
        root_key_to_id[ck] = len(roots_list)
        roots_list.append({'m': root_cluster_meta[ck][0], 'g': root_cluster_meta[ck][1], 'ws': valid_ws[:18]})

    # 重新整理每个词的 morph：构词串 + 有效 root id 列表
    morph_out = {}
    for key, (disp, rks) in morph_display.items():
        ids = [root_key_to_id[rk] for rk in rks if rk in root_key_to_id]
        # 限制每词最多 2 个词根簇，优先成员更聚焦（较小）的簇
        ids = sorted(ids, key=lambda i: len(roots_list[i]['ws']))[:2]
        # 重新按原顺序排回去（保持语素顺序阅读自然）
        order_map = {rk: idx for idx, rk in enumerate(rks)}
        ids.sort(key=lambda i: order_map.get(next((rk for rk, rid in root_key_to_id.items() if rid == i), ''), 99))
        if disp or ids:
            morph_out[key] = [disp, ids]

    # 对没有在 morph_out 里出现但被精选填充进入某 root 的扩展词（如 dictionary），补它的 root id
    for rid, r in enumerate(roots_list):
        for w in r['ws']:
            if w not in morph_out:
                morph_out[w] = ['', [rid]]
            elif rid not in morph_out[w][1] and len(morph_out[w][1]) < 2:
                morph_out[w][1].append(rid)

    # 4) 词族 fam 双向构建
    fam_map = defaultdict(dict)  # key -> { target: [pos, gloss, kind, prio] } kind: 1=target 是母词, 0=派生同族

    def is_stem_parent(base, child):
        """判断 base 是否是 child 的直接派生母词（允许常见词干音变）"""
        if base == child or len(base) < 3 or len(child) <= len(base):
            return False
        b = base.lower()
        c = child.lower()
        if c.startswith(b):
            tail = c[len(b):]
            return len(tail) <= 6
        if b.endswith('e'):
            bs = b[:-1]
            if len(bs) >= 3 and c.startswith(bs):
                return True
        if b.endswith('y'):
            bs = b[:-1] + 'i'
            if len(bs) >= 3 and c.startswith(bs):
                return True
        if b.endswith('ic') and c.startswith(b[:-2] + 'at'):
            return True
        return False

    PURE_PREFIXES = {
        'con', 'com', 'col', 'cor', 'pre', 'pro', 're', 'de', 'dis', 'sub', 'super',
        'inter', 'trans', 'ex', 'in', 'im', 'un', 'anti', 'semi', 'multi', 'auto',
        'ad', 'ab', 'ob', 'syn', 'sym', 'micro', 'macro', 'mono', 'bi', 'tri', 'peri',
    }

    def add_fam(k, t, pos_lbl, gloss_lbl, kind):
        if k not in universe or t not in universe or k == t:
            return
        if (k, t) in BAD_AUTO_FAM:
            return
        if kind == 1 and t in PURE_PREFIXES:
            return
        # 排除只是把人称性后缀 -er 加在动词上但意思完全无关的情况（由上游筛选保证）
        d = fam_map[k]
        if t in d:
            old_pos, old_g, old_kind, old_prio = d[t]
            new_prio = 0 if kind == 1 else 1
            if kind == 1 and old_kind != 1:
                d[t] = [pos_lbl or old_pos, gloss_lbl or old_g, 1, new_prio]
            elif not old_g and gloss_lbl:
                d[t] = [pos_lbl or old_pos, gloss_lbl, old_kind, old_prio]
        else:
            prio = 0 if kind == 1 else 1
            d[t] = [pos_lbl, gloss_lbl, kind, prio]

    # 来源 A：有道 fam 字段（双向）
    for w in core_raw:
        key = w[0].lower()
        for f in (w[11] or []):
            fw = normalize_word(f.get('w'))
            if not fw or fw == key or fw not in universe or fw.endswith('edly'):
                continue
            # 若 fw 是 key 的完全屈折变形（如 acts/act 单复数）跳过——fam 里一般没有纯复数，保险起见排除
            if fw in ('acts', 'actings') and key == 'act':
                continue
            t_pos = (w[4][0].split(' ')[0] if w[4] else '')
            t_pos = POS_MAP.get(t_pos, t_pos if t_pos.endswith('.') else '')
            gloss_f = clean_gloss_for_fam(f.get('t'))
            fpos = short_pos(f.get('p'), f.get('t'))
            # 方向判断
            if is_stem_parent(key, fw) and not is_stem_parent(fw, key):
                add_fam(key, fw, fpos, gloss_f, 0)
                add_fam(fw, key, t_pos, clean_gloss_for_fam((w[4] or [''])[0]), 1)
            elif is_stem_parent(fw, key) and not is_stem_parent(key, fw):
                add_fam(key, fw, fpos, gloss_f, 1)
                add_fam(fw, key, t_pos, clean_gloss_for_fam((w[4] or [''])[0]), 0)
            else:
                add_fam(key, fw, fpos, gloss_f, 0)
                add_fam(fw, key, t_pos, clean_gloss_for_fam((w[4] or [''])[0]), 0)

    # 来源 B：mn 首成分母词推导
    for w in core_raw:
        key = w[0].lower()
        mn = (w[12] or '').strip()
        if '+' not in mn:
            continue
        first_tok = token_pat.findall(mn.split('→')[0])
        if not first_tok:
            continue
        m0 = first_tok[0][0].strip('-').lower()
        m0_gloss = first_tok[0][1] or ''
        if m0 in universe and m0 != key and m0 not in PURE_PREFIXES and is_stem_parent(m0, key):
            # mn 括号内的是词根含义（如 port（部分）），若与实际单词 port（港口）释义不一致，说明这里是词根而非现代英语母词
            m0_tr_chars = semantic_chars(' '.join(tr_of(m0)))
            tok_gloss_chars = semantic_chars(m0_gloss)
            key_tr_chars = semantic_chars(' '.join(w[4] or []))
            if not (m0_tr_chars & (tok_gloss_chars | key_tr_chars)):
                continue
            t_pos = POS_MAP.get((w[4][0].split(' ')[0] if w[4] else ''), '')
            add_fam(key, m0, short_pos(None, ' '.join(tr_of(m0))), clean_gloss_for_fam((tr_of(m0) or [''])[0]), 1)
            add_fam(m0, key, t_pos, clean_gloss_for_fam((w[4] or [''])[0]), 0)

    # 来源 C：后缀还原生成候选母词（扩展 extra 内也可推导，如 creation→create、decision→decide、possibility→possible）
    SFX_RULES = [
        ('ality', ['', 'e']), ('ibility', ['e', '']), ('ability', ['e', 'y', '']),
        ('ation', ['', 'e']), ('ition', ['', 'e']), ('ution', ['', 'e']), ('tion', ['', 'e']), ('sion', ['d', 'de', 'se', '', 'e']),
        ('ion', ['', 'e']), ('ment', ['', 'e']), ('ness', ['', 'y']), ('ity', ['e', 'le', '']), ('ty', ['e']),
        ('cy', ['t', 'te', 'y']), ('ism', ['', 'e']), ('ist', ['', 'e']),
        ('able', ['', 'y']), ('ible', ['', 'le']), ('ical', ['', 'y']), ('ial', ['', 'e']),
        ('ic', ['', 'y', 'e']), ('ive', ['', 'e']), ('ous', ['', 'e']), ('al', ['', 'e', 'ic']),
        ('ize', ['', 'e']), ('ify', ['']), ('ize', ['']),
        ('ance', ['t', 'te', 'y', '', 'e']), ('ence', ['t', 'te', '', 'e']), ('ancy', ['t', 'te']), ('ency', ['t', 'te']),
        ('ure', ['', 'e']), ('er', ['', 'e']), ('or', ['', 'e', 't']), ('ent', ['', 'e']), ('ant', ['', 'e']),
        ('age', ['', 'e']), ('th', ['e']), ('y', ['', 'e']),
    ]
    deriv_bases = core_keys | set(k for k in extra_keys if k in ec and (ec[k]['frq'] and ec[k]['frq'] < 30000 or ec[k]['col']) and '-' not in k and k not in STOP_FUNCTION_WORDS)

    for w in sorted(universe):
        if len(w) < 6 or w in STOP_FUNCTION_WORDS:
            continue
        best_candidates = []
        for rule in SFX_RULES:
            sfx = rule[0]
            subs = rule[1] if isinstance(rule[1], list) else [rule[2]]
            if not w.endswith(sfx) or len(w) - len(sfx) < 3:
                continue
            stem = w[:-len(sfx)]
            raw_cands = [stem]
            for sub in subs:
                raw_cands.append(stem + sub)
            # 特殊词干音变：possibil → possible (删 i 加 le：il→le)、reli → rely 等
            if stem.endswith('il'):
                raw_cands.append(stem[:-2] + 'le')
            if stem.endswith('at'):
                raw_cands.append(stem + 'e')
            if stem.endswith('i'):
                raw_cands.append(stem[:-1] + 'y')
            if stem.endswith('it') and w.endswith('ition'):
                raw_cands.append(stem[:-2] + 'e')  # posit → pose 类不盲推
            # 小音变精选表（极可靠）
            special = {'decis': 'decide', 'persuas': 'persuade', 'curios': 'curious', 'religi': 'religion', 'qual': 'qualify'}
            if stem in special:
                raw_cands.insert(0, special[stem])
            for cand in raw_cands:
                if cand in deriv_bases and cand != w and cand not in STOP_FUNCTION_WORDS:
                    # 检查候选母词不能只是同一个形容词加 -al，如 economic/economical（economic 是 cand 更好）
                    # 限制长度差不要过大，避免像 rate 还原出 ratio/rate 外的奇怪词
                    if abs(len(cand) - len(stem)) <= 3:
                        best_candidates.append(cand)
                        break
        if not best_candidates:
            continue
        # 去重并按长度接近、词频优先取最多 2 个母词
        uniq = []
        for c in best_candidates:
            if c not in uniq:
                uniq.append(c)
        uniq.sort(key=lambda c: (0 if c in core_keys else 1, frq_of(c), abs(len(c) - len(w))))
        for b in uniq[:2]:
            # 母词必须与派生词共享前 3 个字母且语义有重合汉字（防止 portion->port/pore 这类误连）
            sem_ok = bool(semantic_chars(tr_of(b)) & semantic_chars(tr_of(w)))
            if len(b) >= 3 and b not in PURE_PREFIXES and b[:3] == w[:3] and sem_ok and abs(len(b) - len(stem)) <= 3:
                t_pos = POS_MAP.get((tr_of(w)[0].split(' ')[0] if tr_of(w) else ''), '')
                b_pos = POS_MAP.get((tr_of(b)[0].split(' ')[0] if tr_of(b) else ''), '')
                add_fam(w, b, b_pos, clean_gloss_for_fam((tr_of(b) or [''])[0]), 1)
                add_fam(b, w, t_pos, clean_gloss_for_fam((tr_of(w) or [''])[0]), 0)

    # 来源 D：精选经典词族表合并
    for b_raw, kids in CURATED_FAM.items():
        b = b_raw.lower()
        for k_raw in kids:
            c = k_raw.lower()
            if b not in universe or c not in universe:
                continue
            b_pos = POS_MAP.get((tr_of(b)[0].split(' ')[0] if tr_of(b) else ''), '')
            c_pos = POS_MAP.get((tr_of(c)[0].split(' ')[0] if tr_of(c) else ''), '')
            add_fam(b, c, c_pos, clean_gloss_for_fam((tr_of(c) or [''])[0]), 0)
            add_fam(c, b, b_pos, clean_gloss_for_fam((tr_of(b) or [''])[0]), 1)

    # 排序裁剪：母词最多 2 个排前，其余按「核心考试词优先、词频升序」排，上限 9 个
    fam_out = {}
    for k, d in fam_map.items():
        items = list(d.items())
        bases = [it for it in items if it[1][2] == 1]
        others = [it for it in items if it[1][2] != 1]
        bases.sort(key=lambda it: (0 if it[0] in core_keys else 1, frq_of(it[0]), it[0]))
        others.sort(key=lambda it: (0 if it[0] in core_keys else 1, frq_of(it[0]) if frq_of(it[0]) < 999999 else 80000, it[0]))
        others.sort(key=lambda it: (0 if it[0] in core_keys else 1, abs(len(it[0]) - len(k)), frq_of(it[0]) if frq_of(it[0]) < 999999 else 80000))
        bases = bases[:2]
        others = others[:max(0, 9 - len(bases))]
        arr = []
        for target, (pl, gl, kd, _) in (bases + others):
            arr.append([target, pl, gl, kd])
        if arr:
            fam_out[k] = arr

    # 5) 近义词 syn + disc 辨析词
    syn_map = defaultdict(list)
    disc_map = defaultdict(list)
    STOP_NON_MEANING = STOP_FUNCTION_WORDS | {'have', 'make', 'take', 'get', 'become'}

    for w in core_raw:
        key = w[0].lower()
        syns = []
        for s in (w[10] or []):
            sk = normalize_word(s)
            if sk in universe and sk != key and sk not in STOP_NON_MEANING and sk not in syns:
                syns.append(sk)
        # 排序：core 优先，frq 升序
        syns.sort(key=lambda k: (0 if k in core_keys else 1, frq_of(k) if frq_of(k) < 999999 else 60000))
        # disc 首行英文词提取
        disc = (w[13] or '').strip()
        if disc:
            first_line = disc.split('\n')[0][:80]
            en_toks = re.findall(r'[a-zA-Z]{3,}', first_line)
            dk = []
            for t in en_toks:
                tl = t.lower()
                if tl in universe and tl != key and tl not in dk and tl not in ('and', 'the', 'for', 'are', 'not', 'can'):
                    # 排除在 disc 里作为中文音译引子之外的词（首行前 40 字符内的 token 就是对比词）
                    if first_line.lower().find(tl) < 45:
                        dk.append(tl)
            # 把自身也去掉，避免 efficient 的 disc 里两个都是 efficient
            disc_map[key] = dk[:4]
            # 把辨析对象放到 syn 最前面（它们是词典官方认为最容易混/近义的词）
            merged = []
            for x in dk:
                if x not in merged and x in universe:
                    merged.append(x)
            for x in syns:
                if x not in merged:
                    merged.append(x)
            syn_map[key] = merged[:8]
        elif syns:
            syn_map[key] = syns[:8]

    # 为对称性补充：若 A 的 disc 提到 B，则 B 的 syn 也把 A 放前面（若 B 在 universe）
    for key, dks in list(disc_map.items()):
        for dk in dks:
            if dk in disc_map:
                # 保持原本对称已包含就不重复
                pass
            cur = syn_map.get(dk, [])
            if key not in cur and dk not in disc_map.get(key, []):
                syn_map[dk] = [key] + cur[:7]

    # 6) 反义 ant：精选对 + 严格否定词对（限定明确语义相反的高频词对，避免构词否定进 ant 太泛）
    ant_pairs = set()
    for a, b in CURATED_ANT:
        a, b = a.lower(), b.lower()
        if a in universe and b in universe and a != b:
            ant_pairs.add((min(a, b), max(a, b)))
    # 精选否定反义补充（明确前缀反义、语义确实相反）
    NEG_ANT_PAIRS = [
        ('possible', 'impossible'), ('certain', 'uncertain'), ('fair', 'unfair'), ('happy', 'unhappy'),
        ('willing', 'unwilling'), ('necessary', 'unnecessary'), ('expected', 'unexpected'), ('usual', 'unusual'),
        ('able', 'unable'), ('acceptable', 'unacceptable'), ('comfortable', 'uncomfortable'), ('employment', 'unemployment'),
        ('agreement', 'disagreement'), ('advantage', 'disadvantage'), ('honest', 'dishonest'), ('appear', 'disappear'),
        ('approve', 'disapprove'), ('agree', 'disagree'), ('connect', 'disconnect'), ('order', 'disorder'),
        ('satisfied', 'dissatisfied'), ('similar', 'dissimilar'), ('like', 'dislike'), ('advantageous', 'disadvantageous'),
        ('accurate', 'inaccurate'), ('active', 'inactive'), ('adequate', 'inadequate'), ('capable', 'incapable'),
        ('complete', 'incomplete'), ('dependent', 'independent'), ('effective', 'ineffective'), ('efficient', 'inefficient'),
        ('evitable', 'inevitable'), ('formal', 'informal'), ('direct', 'indirect'), ('sensitive', 'insensitive'),
        ('legal', 'illegal'), ('logical', 'illogical'), ('legible', 'illegible'), ('relevant', 'irrelevant'),
        ('rational', 'irrational'), ('regular', 'irregular'), ('responsible', 'irresponsible'), ('resistible', 'irresistible'),
        ('moral', 'immoral'), ('mortal', 'immortal'), ('patient', 'impatient'), ('polite', 'impolite'), ('possible', 'impossible'),
        ('practical', 'impractical'), ('probable', 'improbable'), ('pure', 'impure'), ('modest', 'immodest'),
        ('reversible', 'irreversible'), ('movable', 'immovable'), ('mature', 'immature'), ('personal', 'impersonal'),
    ]
    for a, b in NEG_ANT_PAIRS:
        a, b = a.lower(), b.lower()
        if a in universe and b in universe:
            ant_pairs.add((min(a, b), max(a, b)))
    ant_arr = sorted(list(ant_pairs))

    # 7) 精选易混 conf
    conf_arr = []
    for grp, tip, en, zh in CURATED_CONF:
        members = []
        for m in grp:
            ml = m.lower()
            if ml in universe and ml not in members:
                members.append(ml)
        if len(members) >= 2:
            conf_arr.append([members, tip, en or '', zh or ''])

    # 8) 场景表：硬断言 + roles(词->中文槽位义映射) + wf(词形变化 [ing, ed, pl]) + sceneOf
    import re as _re
    FORM_RE = _re.compile(r'\{(\d+)(?::([a-z]+))?\}')
    for sd in SCENE_DEFS:
        assert isinstance(sd.get('id'), str) and isinstance(sd.get('name'), str)
        for r in sd['roles']:
            for w in sd['roles'][r]:
                assert w in universe, 'role word %s missing from universe in scene %s role %s' % (w, sd['id'], r)
        for ti, tpl in enumerate(sd['templates']):
            trs = tpl['roles']
            assert len(trs) == len(set(trs)), 'duplicate role in template %s/%d: %s' % (sd['id'], ti, trs)
            n = len(trs)
            for r in trs:
                assert r in sd['roles'], 'unknown role %s in %s/%d' % (r, sd['id'], ti)
            en_txt = ' '.join(tpl['en'])
            zh_txt = ' '.join(tpl['zh'])
            assert len(tpl['en']) == len(tpl['zh']), 'en/zh line count mismatch in %s/%d' % (sd['id'], ti)
            counts_en = {}
            for idx_s, form in FORM_RE.findall(en_txt):
                idx = int(idx_s)
                assert idx < n, 'slot %d out of range (n=%d) in %s/%d' % (idx, n, sd['id'], ti)
                assert form in ('', 'base', 'ed', 'ing', 'pl'), 'bad form %s in %s/%d' % (form, sd['id'], ti)
                if form == 'pl':
                    assert trs[idx] in PLURAL_ROLES, 'plural slot on non-plural role %s in %s/%d' % (trs[idx], sd['id'], ti)
                counts_en[idx] = counts_en.get(idx, 0) + 1
            assert sorted(counts_en.keys()) == list(range(n)) and all(v == 1 for v in counts_en.values()), \
                'en slots mismatch %s in %s/%d (expected 0..%d once each)' % (counts_en, sd['id'], ti, n - 1)
            counts_zh = {}
            for m in _re.finditer(r'\{(\d+)\}', zh_txt):
                idx = int(m.group(1))
                assert 0 <= idx < n, 'zh slot %d out of range in %s/%d' % (idx, sd['id'], ti)
                counts_zh[idx] = counts_zh.get(idx, 0) + 1
            assert sorted(counts_zh.keys()) == list(range(n)) and all(v == 1 for v in counts_zh.values()), \
                'zh slots mismatch %s in %s/%d' % (counts_zh, sd['id'], ti, n - 1)

    def clean_zh_for_slot(s):
        if not s:
            return ''
        s = s.strip()
        for pre in ('使', '把', '被'):
            if s.startswith(pre) and len(s) > len(pre):
                s = s[len(pre):]
                break
        if s.endswith('的') and len(s) > 1:
            s = s[:-1]
        return s

    scenes_out = []
    scene_idx_of_id = {}
    explicit_scenes = {}
    for si, sd in enumerate(SCENE_DEFS):
        scene_idx_of_id[sd['id']] = si
        roles_out = {}
        pool_set = set(SCENE_EXTRA_MEMBERS.get(sd['id'], []))
        for rkey, rlist in sd['roles'].items():
            pos_pref = ROLE_POS.get(rkey, 'n')
            items = []
            for w in rlist:
                if w not in universe or w in STOP_FUNCTION_WORDS:
                    continue
                override = ROLE_ZH.get(sd['id'] + '.' + rkey, {}).get(w)
                if override:
                    zc = override
                else:
                    zc = zh_core_from_tr(tr_of(w), pos_pref)
                zc = clean_zh_for_slot(zc) or w
                items.append((w, zc))
            items.sort(key=lambda it: (0 if it[0] in core_keys else 1, frq_of(it[0]) or 999999, it[0]))
            rmap = {}
            for w, zc in items:
                rmap[w] = zc
                pool_set.add(w)
            roles_out[rkey] = rmap
        pool_list = [w for w in pool_set if w in universe and w not in STOP_FUNCTION_WORDS]
        pool_list.sort(key=lambda w: (0 if w in core_keys else 1, frq_of(w) or 999999, w))
        pool_list = pool_list[:140]
        for w in pool_set:
            if w in universe:
                explicit_scenes.setdefault(w, set()).add(si)
        scenes_out.append({
            'id': sd['id'],
            'name': sd['name'],
            'desc': sd['desc'],
            'roles': roles_out,
            'templates': sd['templates'],
            'pool': pool_list,
        })

    SCENE_TAG_PRIORITY = ['dev', 'ai', 'research', 'env', 'health', 'econ', 'society', 'campus', 'culture', 'mind']
    prio_rank = {sid: idx for idx, sid in enumerate(SCENE_TAG_PRIORITY)}
    scene_of = {}
    for w in universe:
        if w not in core_keys and (frq_of(w) is None or frq_of(w) > 24000):
            continue
        chosen = []
        explicit = explicit_scenes.get(w, set())
        for sid in SCENE_TAG_PRIORITY:
            if scene_idx_of_id[sid] in explicit and sid not in chosen:
                chosen.append(sid)
        tr_all = ' '.join(tr_of(w))
        for sid in SCENE_TAG_PRIORITY:
            if len(chosen) >= 2:
                break
            if sid in chosen:
                continue
            kws = SCENE_KEYWORDS.get(sid, [])
            if any(kw in tr_all for kw in kws):
                chosen.append(sid)
        if chosen:
            scene_of[w] = sorted(set(scene_idx_of_id[s] for s in chosen[:2]))[:2]

    wf = {}
    for w in universe:
        info_ex = ec[w]['ex'] if w in ec else {}
        wf[w] = [make_ing(w, info_ex), make_ed(w, info_ex), make_pl_noun(w, info_ex)]

    for sid, roles in PLURAL_ROLES_BY_SCENE(SCENE_DEFS).items():
        s_idx = [x['id'] for x in SCENE_DEFS].index(sid)
        for rkey in roles:
            for w in SCENE_DEFS[s_idx]['roles'][rkey]:
                assert wf[w][2] != w, 'plural form identical to base for %s in %s' % (w, sid)

    out = {
        'meta': {
            'coreCount': len(core_keys), 'extraCount': len(extra_arr), 'rootCount': len(roots_list),
            'famWordCount': len(fam_out), 'confCount': len(conf_arr), 'antPairCount': len(ant_arr),
        },
        'extra': extra_arr,
        'morph': morph_out,
        'roots': roots_list,
        'fam': fam_out,
        'syn': {k: v for k, v in syn_map.items() if v},
        'disc': {k: v for k, v in disc_map.items() if v},
        'ant': ant_arr,
        'conf': conf_arr,
        'scenes': scenes_out,
        'sceneOf': {k: v for k, v in scene_of.items() if v},
        'wf': wf,
        'rolePos': ROLE_POS,
        'bridges': {sd['id']: BRIDGES.get(sd['id'], {}) for sd in SCENE_DEFS},
    }
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ecdict-csv', required=True, help='本地 ECDICT ecdict.csv 路径')
    ap.add_argument('--out', default=str(ROOT / 'data' / 'relations.json'))
    args = ap.parse_args()
    data = build(args.ecdict_csv)
    out_path = pathlib.Path(args.out)
    out_path.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    sz_mb = out_path.stat().st_size / (1024 * 1024)
    print('[build_relations] 已生成：%s (%.2f MB)' % (out_path, sz_mb))
    print('[build_relations] 统计：', json.dumps(data['meta'], ensure_ascii=False))


if __name__ == '__main__':
    main()
