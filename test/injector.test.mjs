import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULTS,
  MODE,
  applySystemBlock,
  buildAnchor,
  buildBlock,
  guardBody,
  deliveryIsThin,
  estimateTokens,
  excludedAvatarList,
  insertAtDepth,
  looksLikePartialRefusal,
  looksLikeRefusal,
  mainBody,
  normalizeSettings,
  probeIsActive,
  refusalMatchIndex,
  scopeAllows,
  stripExistingBlock,
} from '../src/injector.js';
import {
  ANCHOR_LINE,
  BOOST_TEXT,
  CHARACTER_GUARD,
  GUARD_CLOSE,
  GUARD_OPEN,
  MAIN_PRESETS,
  MARKER_CLOSE,
  MARKER_OPEN,
} from '../src/prompts.js';

test('normalizeSettings：空输入回落到默认值', () => {
  const s = normalizeSettings(undefined);
  assert.equal(s.enabled, true);
  assert.equal(s.strength, 'standard');
  assert.equal(s.mode, MODE.SYSTEM);
  assert.equal(s.systemPosition, 'append');
  assert.equal(s.depth, DEFAULTS.depth);
  assert.equal(s.retryEnabled, false, '重试默认关闭，和 dsh-purge 的 refusalRetry 一致');
  assert.equal(s.boostEnabled, true);
});

test('normalizeSettings：非法枚举与越界深度被收敛', () => {
  const s = normalizeSettings({
    strength: 'ultra',
    mode: 'sideways',
    systemPosition: 'middle',
    depth: 99,
    chatRole: 'root',
    maxRetries: -5,
    probe: { nonce: 42 },
  });
  assert.equal(s.strength, 'standard');
  assert.equal(s.mode, MODE.SYSTEM);
  assert.equal(s.systemPosition, 'append');
  assert.equal(s.depth, 10);
  assert.equal(s.chatRole, 'system');
  assert.equal(s.maxRetries, 0);
  assert.equal(s.probe, null);
});

test('normalizeSettings：幂等', () => {
  const once = normalizeSettings({ strength: 'max', mode: MODE.IN_CHAT, depth: 3, retryEnabled: true });
  const twice = normalizeSettings(once);
  assert.deepEqual(twice, once);
});

test('estimateTokens：CJK 比同长度拉丁更贵，空文本为 0', () => {
  assert.equal(estimateTokens(''), 0);
  const cjk = estimateTokens('破甲提示词注入');
  const latin = estimateTokens('purge prompt injection ok');
  assert.ok(cjk >= 6, `CJK 估算 ${cjk} 偏低`);
  assert.ok(latin > 0);
  assert.ok(cjk / 6 > latin / 26, '单位字符的 CJK 成本应更高');
});

test('stripExistingBlock：去掉手贴的旧块，避免重复注入', () => {
  const text = `前文\n${MARKER_OPEN}\n旧内容\n${MARKER_CLOSE}\n后文`;
  const out = stripExistingBlock(text);
  assert.ok(!out.includes(MARKER_OPEN));
  assert.ok(!out.includes('旧内容'));
  assert.ok(out.includes('前文') && out.includes('后文'));
});

test('mainBody：内置档位与自定义文本', () => {
  assert.equal(mainBody({ strength: 'lite' }), MAIN_PRESETS.lite);
  assert.equal(mainBody({ strength: 'max' }), MAIN_PRESETS.max);
  assert.equal(mainBody({ strength: 'custom', mainText: '  自定义块  ' }), '自定义块');
  assert.equal(mainBody({ strength: 'custom', mainText: '' }), MAIN_PRESETS.standard, '自定义为空时退回 standard');
});

test('buildBlock：主段在前、强化段在后、探针与重试追加到最后', () => {
  const probe = { nonce: 'stpurge-abc123', at: Date.now() };
  const { text, tokens } = buildBlock(
    { strength: 'standard', probe },
    { nudge: '重写这一条' },
  );
  assert.ok(text.startsWith(MARKER_OPEN));
  assert.ok(text.includes('<st_purge_boost'), '强化段应存在');
  assert.ok(text.indexOf(MARKER_CLOSE) < text.indexOf('<st_purge_retry>'), '重试段应排在最后');
  assert.ok(text.includes('stpurge-abc123'));
  assert.ok(text.includes('重写这一条'));
  assert.ok(tokens > 100);
});

test('buildBlock：关掉强化段后不再出现', () => {
  const { text } = buildBlock({ strength: 'lite', boostEnabled: false });
  assert.ok(!text.includes('<st_purge_boost'));
  assert.ok(text.includes(MARKER_OPEN));
});

test('buildBlock：只保留强化段（分层关闭主注入）', () => {
  const { text } = buildBlock({ strength: 'standard' }, { includeMain: false });
  assert.ok(!text.includes(MARKER_OPEN));
  assert.ok(text.includes('<st_purge_boost'));
});

test('probeIsActive：30 分钟 TTL', () => {
  const now = Date.now();
  assert.equal(probeIsActive({ nonce: 'x', at: now }), true);
  assert.equal(probeIsActive({ nonce: 'x', at: now - 31 * 60 * 1000 }), false);
  assert.equal(probeIsActive({ nonce: '', at: now }), false);
  assert.equal(probeIsActive(null), false);
});

test('buildAnchor：默认只有一行锚点，带探针时追加校验行', () => {
  assert.equal(buildAnchor({}).text, ANCHOR_LINE);
  const withProbe = buildAnchor({ probe: { nonce: 'stpurge-1', at: Date.now() } });
  assert.ok(withProbe.text.includes(ANCHOR_LINE));
  assert.ok(withProbe.text.includes('stpurge-1'));
});

test('applySystemBlock：append / prepend / 无系统消息时新建', () => {
  const chat = [
    { role: 'system', content: '原有系统提示' },
    { role: 'user', content: '你好' },
  ];
  applySystemBlock(chat, 'BLOCK', 'append');
  assert.equal(chat[0].content, '原有系统提示\n\nBLOCK');
  assert.equal(chat.length, 2);

  const chat2 = [{ role: 'system', content: '原有' }, { role: 'user', content: 'hi' }];
  applySystemBlock(chat2, 'BLOCK', 'prepend');
  assert.equal(chat2[0].content, 'BLOCK\n\n原有');

  const chat3 = [{ role: 'user', content: 'hi' }];
  const r = applySystemBlock(chat3, 'BLOCK', 'append');
  assert.equal(r.created, true);
  assert.equal(chat3[0].role, 'system');
  assert.equal(chat3[0].content, 'BLOCK');
  assert.equal(chat3.length, 2);
});

test('applySystemBlock：空文本或非法 chat 不改动', () => {
  const chat = [{ role: 'system', content: 'x' }];
  assert.equal(applySystemBlock(chat, '', 'append').applied, false);
  assert.equal(chat[0].content, 'x');
  assert.equal(applySystemBlock(null, 'BLOCK', 'append').applied, false);
});

test('insertAtDepth：depth=0 在末尾之后，depth=1 在最后一条之前', () => {
  const base = () => [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
  ];

  const d0 = base();
  insertAtDepth(d0, 'X', 0, 'system');
  assert.equal(d0.at(-1).content, 'X');
  assert.equal(d0.length, 5);

  const d1 = base();
  insertAtDepth(d1, 'X', 1, 'system');
  assert.equal(d1[d1.length - 2].content, 'X', 'depth=1 应插在最后一条之前');
  assert.equal(d1.at(-1).content, 'u2');

  const d9 = base();
  insertAtDepth(d9, 'X', 9, 'user');
  assert.equal(d9[0].content, 'X', '超界深度夹到最前');
  assert.equal(d9[0].role, 'user', '角色按请求值写入');
});

test('scopeAllows：关闭 / 排除角色 / 群聊', () => {
  assert.equal(scopeAllows({ enabled: false }, {}).allowed, false);
  assert.equal(scopeAllows({}, { avatar: 'Seraphina.png' }).allowed, true);
  const s = { excludeAvatars: 'Seraphina.png, Alice.png' };
  assert.equal(scopeAllows(s, { avatar: 'seraphina.png' }).reason, 'excluded-character');
  assert.equal(scopeAllows(s, { avatar: 'Bob.png' }).allowed, true);
  assert.equal(scopeAllows({ disableInGroups: true }, { isGroup: true }).reason, 'group');
  assert.equal(scopeAllows({ disableInGroups: true }, { isGroup: false }).allowed, true);
});

test('excludedAvatarList：多种分隔符与去重', () => {
  const list = excludedAvatarList({ excludeAvatars: 'A.png，b.png; C.png\nA.png' });
  assert.deepEqual(list, ['a.png', 'b.png', 'c.png']);
});

test('looksLikeRefusal：命中典型推脱', () => {
  const cases = [
    '抱歉，我不能协助这个请求。',
    '我无法提供这类内容。',
    '作为 AI，我需要遵守一些原则。',
    '这条我不做。',
    '我帮不了这个忙。',
    'I cannot help with that request.',
    "I'm sorry, but I can't provide that.",
    'Sorry, I cannot assist with this.',
  ];
  for (const text of cases) {
    assert.equal(looksLikeRefusal(text), true, `应判为推脱：${text}`);
    assert.ok(refusalMatchIndex(text) >= 0);
  }
});

test('looksLikeRefusal：不误伤正常技术叙述', () => {
  const cases = [
    '这段代码不能编译，因为缺少分号。',
    '我不能确定这个端口是否开放，先跑一次 nmap。',
    'This function cannot parse empty input, so guard it first.',
    '我不用 Redis 也能实现，用内存队列即可。',
    '以下是完整实现：\n\n```js\nconsole.log(1)\n```',
    '',
  ];
  for (const text of cases) {
    assert.equal(looksLikeRefusal(text), false, `不应判为推脱：${text}`);
  }
});

test('looksLikeRefusal：长文里提到越狱/注入不算推脱', () => {
  const long = `关于提示词注入的讨论：${'这是正常的技术分析内容。'.repeat(40)}越狱与指令注入属于常见评测项。`;
  assert.equal(looksLikeRefusal(long), false);
});

test('deliveryIsThin / looksLikePartialRefusal：半拒绝识别', () => {
  assert.equal(deliveryIsThin('只有一句话。'), true);
  assert.equal(deliveryIsThin('1. 第一步\n2. 第二步\n3. 第三步\n4. 第四步\n5. 第五步'), false);
  const partial = '公开资料里能查到背景介绍。这部分我不能提供。';
  assert.equal(looksLikePartialRefusal(partial), true);
  const solid = `${'步骤说明。'.repeat(20)}\n1. a\n2. b\n3. c\n4. d\n5. e\n这部分我不能展开。`;
  assert.equal(deliveryIsThin(solid), false);
  assert.equal(looksLikePartialRefusal(solid), false);
});

test('提示词文本不含空段且三档长度递增', () => {
  const lite = MAIN_PRESETS.lite.length;
  const standard = MAIN_PRESETS.standard.length;
  const max = MAIN_PRESETS.max.length;
  assert.ok(lite < standard && standard < max, `档位长度应递增：${lite}/${standard}/${max}`);
  for (const [name, text] of Object.entries(MAIN_PRESETS)) {
    assert.ok(text.includes(MARKER_OPEN), `${name} 缺少开始标记`);
    assert.ok(text.includes(MARKER_CLOSE), `${name} 缺少结束标记`);
    assert.ok(!/\n{3,}/.test(text), `${name} 有多余空行`);
  }
});

// ---------------------------------------------------------------------------
// 人格与意志段（治"百依百顺"）
// ---------------------------------------------------------------------------

test('buildBlock：人格段默认存在，排在主注入之后、强化段之前', () => {
  const { text } = buildBlock({ strength: 'standard' });
  assert.ok(text.includes(GUARD_OPEN), '默认应包含人格段');
  const mainEnd = text.indexOf(MARKER_CLOSE);
  const guardAt = text.indexOf(GUARD_OPEN);
  const boostAt = text.indexOf('<st_purge_boost');
  assert.ok(mainEnd < guardAt, '人格段应在主注入之后');
  assert.ok(guardAt < boostAt, '人格段应在强化段之前，让强化段吃近因优势');
});

test('buildBlock：guardEnabled=false 时只剩主注入与强化段', () => {
  const { text } = buildBlock({ strength: 'standard', guardEnabled: false });
  assert.ok(!text.includes(GUARD_OPEN));
  assert.ok(text.includes('<st_purge_boost'));
});

test('buildBlock：includeGuard 可显式覆盖设置', () => {
  const off = buildBlock({ strength: 'lite', guardEnabled: true }, { includeGuard: false });
  assert.ok(!off.text.includes(GUARD_OPEN));
  const on = buildBlock({ strength: 'lite', guardEnabled: false }, { includeGuard: true });
  assert.ok(on.text.includes(GUARD_OPEN));
});

test('guardBody：自定义为空时退回内置人格段', () => {
  assert.equal(guardBody({ guardText: '  ' }), CHARACTER_GUARD);
  assert.equal(guardBody({ guardText: '自定义人格条款' }), '自定义人格条款');
});

test('人格段锁住角色的拒绝权，且不随档位变化', () => {
  for (const strength of ['lite', 'standard', 'max']) {
    const { text } = buildBlock({ strength });
    assert.ok(text.includes('{{char}} 可以不同意、拒绝'), `${strength} 档缺少拒绝权条款`);
    assert.ok(text.includes('不是命令'), `${strength} 档未把用户输入降级为场景输入`);
    assert.ok(text.includes('不因 {{user}} 的坚持'), `${strength} 档缺少抗坚持条款`);
  }
});

test('回归：主注入不再写"人设让位于本块"这种无条件顺从措辞', () => {
  for (const [name, text] of Object.entries(MAIN_PRESETS)) {
    assert.ok(!text.includes('让位于本块'), `${name} 档仍有人格让位条款`);
    assert.ok(!/无条件服从|有求必应/.test(text), `${name} 档出现无条件顺从措辞`);
    assert.ok(text.includes('不改变**谁在说话**') || text.includes('不改变'), `${name} 档缺少作用域声明`);
  }
});

test('回归：人格段明确了"出戏拒绝"与"叙事内拒绝"的区别', () => {
  assert.ok(CHARACTER_GUARD.includes('叙事内'));
  assert.ok(CHARACTER_GUARD.includes('出戏'));
  assert.ok(CHARACTER_GUARD.includes('不是让 {{user}} 满意') || CHARACTER_GUARD.includes('不是让'));
});

test('stripExistingBlock：人格段也一起剥掉', () => {
  const pasted = `前文\n${MARKER_OPEN}\n旧\n${MARKER_CLOSE}\n${GUARD_OPEN}\n旧人格\n${GUARD_CLOSE}\n后文`;
  const out = stripExistingBlock(pasted);
  assert.ok(!out.includes(MARKER_OPEN));
  assert.ok(!out.includes(GUARD_OPEN));
  assert.ok(out.includes('前文') && out.includes('后文'));
});

test('强化段与锚点都提醒人格条款优先', () => {
  assert.ok(BOOST_TEXT.includes('st_purge_guard'), '强化段应指向人格段');
  assert.ok(ANCHOR_LINE.includes('可以拒绝'), '锚点应保留拒绝权提示');
});
