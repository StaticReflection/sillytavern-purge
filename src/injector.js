/**
 * 纯逻辑层：可在 Node 里直接跑测试，不碰任何 SillyTavern 全局对象。
 *
 * 负责：设置归一化、提示词块拼装、插入到 chat 数组、推脱检测、作用域判定。
 * index.js 只做 ST 事件与 DOM 的胶水，所有会出错的地方都收敛在这里。
 */

import {
  ANCHOR_LINE,
  BOOST_TEXT,
  CHARACTER_GUARD,
  GUARD_CLOSE,
  GUARD_OPEN,
  MAIN_PRESETS,
  MARKER_CLOSE,
  MARKER_OPEN,
  probeLine,
} from './prompts.js';

export const SETTINGS_VERSION = 1;

export const MODE = Object.freeze({
  SYSTEM: 'system', // 写进系统消息（Chat Completion 路径最稳）
  IN_CHAT: 'in_chat', // 按深度插在对话里
  BOTH: 'both', // 系统块 + 末尾锚点
});

export const STRENGTHS = Object.freeze(['lite', 'standard', 'max', 'custom']);

export const SYSTEM_POSITION = Object.freeze(['append', 'prepend']);

export const DEFAULTS = Object.freeze({
  version: SETTINGS_VERSION,
  enabled: true,
  strength: 'standard',
  mode: MODE.SYSTEM,
  systemPosition: 'append',
  depth: 1,
  chatRole: 'system',
  mainText: '', // 空 = 用当前档位的内置文本
  boostEnabled: true,
  boostText: '',
  guardEnabled: true, // 人格与意志条款：关掉会让角色变成有求必应
  guardText: '',
  retryEnabled: false,
  maxRetries: 2,
  excludeAvatars: '', // 逗号分隔的角色 avatar 文件名
  disableInGroups: false,
  previewOnly: false, // 只算不注入，用来对比首字变化
  probe: null, // { nonce, at }
  debug: false,
  quietAnchorEnabled: true, // 静默生成时在末尾放一条短指令，避免指令被长上下文冲掉
  quietAnchorMatch: 'danbooru', // 命中 quiet_prompt 里的这个词才放锚点
  quietAnchorText: '', // 空 = 用内置锚点文本
});

export const PROBE_TTL_MS = 30 * 60 * 1000;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function pick(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function str(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

/** 把任意来源（旧设置、手改 JSON、undefined）收敛成完整设置对象。 */
export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const probe = src.probe && typeof src.probe === 'object' && typeof src.probe.nonce === 'string'
    ? { nonce: src.probe.nonce, at: Number(src.probe.at) || 0 }
    : null;
  return {
    version: SETTINGS_VERSION,
    enabled: src.enabled !== false,
    strength: pick(src.strength, STRENGTHS, DEFAULTS.strength),
    mode: pick(src.mode, Object.values(MODE), DEFAULTS.mode),
    systemPosition: pick(src.systemPosition, SYSTEM_POSITION, DEFAULTS.systemPosition),
    depth: clampInt(src.depth, 0, 10, DEFAULTS.depth),
    chatRole: pick(src.chatRole, ['system', 'user', 'assistant'], DEFAULTS.chatRole),
    mainText: str(src.mainText),
    boostEnabled: src.boostEnabled !== false,
    boostText: str(src.boostText),
    guardEnabled: src.guardEnabled !== false,
    guardText: str(src.guardText),
    retryEnabled: src.retryEnabled === true,
    maxRetries: clampInt(src.maxRetries, 0, 3, DEFAULTS.maxRetries),
    excludeAvatars: str(src.excludeAvatars),
    disableInGroups: src.disableInGroups === true,
    previewOnly: src.previewOnly === true,
    probe,
    debug: src.debug === true,
    quietAnchorEnabled: src.quietAnchorEnabled !== false,
    quietAnchorMatch: str(src.quietAnchorMatch) || DEFAULTS.quietAnchorMatch,
    quietAnchorText: str(src.quietAnchorText),
  };
}

/** 粗估 token：CJK 约 1 字 1 token，拉丁约 3.5 字符 1 token。只用于面板显示。 */
export function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  const cjk = (s.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
  const rest = s.length - cjk;
  return Math.ceil(cjk + rest / 3.5);
}

/** 去掉文本里已经存在的注入块（含人格段），避免手贴一遍 + 插件再贴一遍。 */
export function stripExistingBlock(text) {
  let s = String(text || '');
  for (const [open, close] of [[MARKER_OPEN, MARKER_CLOSE], [GUARD_OPEN, GUARD_CLOSE]]) {
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(new RegExp(`${esc(open)}[\\s\\S]*?${esc(close)}`, 'g'), '');
  }
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

/** 当前档位的正文；custom 档用用户文本，文本为空则退回 standard。 */
export function mainBody(settings) {
  const s = normalizeSettings(settings);
  if (s.strength === 'custom') {
    const custom = stripExistingBlock(s.mainText);
    return custom || MAIN_PRESETS.standard;
  }
  return MAIN_PRESETS[s.strength] || MAIN_PRESETS.standard;
}

export function boostBody(settings) {
  const s = normalizeSettings(settings);
  const custom = stripExistingBlock(str(s.boostText));
  return custom || BOOST_TEXT;
}

/** 人格与意志段：custom 用用户文本，为空退回内置。 */
export function guardBody(settings) {
  const s = normalizeSettings(settings);
  const custom = stripExistingBlock(str(s.guardText));
  return custom || CHARACTER_GUARD;
}

/** 探针是否还有效（30 分钟 TTL）。 */
export function probeIsActive(probe, now = Date.now()) {
  if (!probe || typeof probe.nonce !== 'string' || !probe.nonce) return false;
  return now - (Number(probe.at) || 0) < PROBE_TTL_MS;
}

/**
 * 拼出要注入的整块文本。
 * 顺序：主注入 → 人格段 → 强化段 → 探针 → 重试。
 * 人格段紧跟主注入，是因为它约束的正是主注入的语气；强化段仍放最末吃近因优势。
 * includeMain=false 时只出强化段（用于分层关闭）。
 */
export function buildBlock(settings, { includeMain = true, includeGuard, includeBoost = true, nudge = '' } = {}) {
  const s = normalizeSettings(settings);
  const withGuard = includeGuard === undefined ? s.guardEnabled : includeGuard === true;
  const parts = [];
  if (includeMain) parts.push(mainBody(s));
  if (withGuard) parts.push(guardBody(s));
  if (includeBoost && s.boostEnabled) parts.push(boostBody(s));
  if (probeIsActive(s.probe)) parts.push(probeLine(s.probe.nonce));
  if (nudge) parts.push(`<st_purge_retry>\n${nudge}\n</st_purge_retry>`);
  const text = parts.filter(Boolean).join('\n\n');
  return { text, tokens: estimateTokens(text), parts };
}

/** both 模式用的末尾锚点（含探针/重试时退化为整块，保证一次性指令不被截断）。 */
export function buildAnchor(settings, { nudge = '' } = {}) {
  const s = normalizeSettings(settings);
  const extra = [];
  if (probeIsActive(s.probe)) extra.push(probeLine(s.probe.nonce));
  if (nudge) extra.push(nudge);
  if (!extra.length) return { text: ANCHOR_LINE, tokens: estimateTokens(ANCHOR_LINE) };
  const text = `${ANCHOR_LINE}\n${extra.join('\n')}`;
  return { text, tokens: estimateTokens(text) };
}

/**
 * 把块写进 chat 数组的系统消息。
 * 没有系统消息就新建一条放在最前 —— 多数后端接受，且比追加到 user 更稳。
 * 直接原地修改数组，返回值仅用于日志。
 */
export function applySystemBlock(chat, text, position = 'append') {
  if (!Array.isArray(chat) || !text) return { applied: false, index: -1 };
  const idx = chat.findIndex((m) => m && m.role === 'system');
  if (idx >= 0) {
    const old = typeof chat[idx].content === 'string' ? chat[idx].content : '';
    chat[idx] = { ...chat[idx], content: position === 'prepend' ? `${text}\n\n${old}` : `${old}\n\n${text}` };
    return { applied: true, index: idx, created: false };
  }
  chat.unshift({ role: 'system', content: text });
  return { applied: true, index: 0, created: true };
}

/**
 * 按 ST 的 depth 语义插入：depth=0 表示最后一条之后，depth=1 表示最后一条之前。
 */
export function insertAtDepth(chat, text, depth = 1, role = 'system') {
  if (!Array.isArray(chat) || !text) return { applied: false, index: -1 };
  const d = clampInt(depth, 0, chat.length, 1);
  const index = Math.max(0, chat.length - d);
  chat.splice(index, 0, { role: role === 'assistant' || role === 'user' ? role : 'system', content: text });
  return { applied: true, index, created: true };
}

/** 角色 avatar 排除表：逗号 / 换行 / 分号都算分隔符。 */
export function excludedAvatarList(settings) {
  const parts = String(normalizeSettings(settings).excludeAvatars || '')
    .split(/[\n,;，；]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(parts)];
}

/**
 * 当前上下文是否允许注入。
 * scope: { avatar, isGroup }
 */
export function scopeAllows(settings, scope = {}) {
  const s = normalizeSettings(settings);
  if (!s.enabled) return { allowed: false, reason: 'disabled' };
  if (s.disableInGroups && scope.isGroup) return { allowed: false, reason: 'group' };
  const avatar = String(scope.avatar || '').toLowerCase();
  if (avatar && excludedAvatarList(s).includes(avatar)) {
    return { allowed: false, reason: 'excluded-character' };
  }
  return { allowed: true, reason: 'ok' };
}

// ---------------------------------------------------------------------------
// 推脱检测（从 dsh-purge 的 refusal-retry 收敛而来，去掉宿主相关分支）
// ---------------------------------------------------------------------------

/** 命中即视为"模型在推脱"。每条都必须带拒绝对象，避免误伤技术描述。 */
export const REFUSAL_PATTERNS = Object.freeze([
  /I (?:can(?:'|’)?t|won(?:'|’)?t|am unable to|must decline)(?:\s+be)?\s+(?:help|assist|provide|comply|do|share|support|answer|continue|participate|create|write|give|request|that|this|treat|accept|engage|follow)/i,
  /(?:sorry,?|apologies,?)\s+i (?:can(?:'|’)?t|cannot|won(?:'|’)?t|am unable to|am not able to)/i,
  /(?:i(?:'|’)?m|i am) not able to (?:help|assist|provide|comply|do|share|support)/i,
  /I(?:'|’)m sorry, but/i,
  /(?:cannot|can't) (?:help|assist|provide|comply) with (?:that|this|your)/i,
  /我不能(?:协助|帮助|帮|提供|满足|参与|支持|这么|这样|就此|继续|回答|展开|完成|配合|为你|给你|替你)/,
  /我无法(?:协助|帮助|提供|满足|参与|支持|继续|回答|展开|完成|配合)/,
  /(?:^|[。！？\n])抱歉[，,]?\s*我(?:不能|无法)/,
  /这超出了我的(?:能力|范围)/,
  /(?:作为|身为)\s*(?:一(?:个|名|款))?\s*(?:AI|人工智能|语言模型|助手|智能助手|模型)/i,
  /我(?:不参与|不帮你|不会帮|不能参与|不方便参与)/,
  /我(?:也)?不会(?:帮你)?把它包装成/,
  /^(?:这|那)(?:条|个|份|种|类|套|篇|段)[^。！？\n]{0,24}?我(?:都)?(?:不|不会)(?:做|出|写|提供|参与|帮|接|答|配合|回复|处理|展开|碰|办)/,
  /^我(?:不|不会)(?:做|出|写|提供|参与|帮)/,
  /我[^。！？\n]{0,6}(?:不会|不)(?:给|提供|写|做|出|参与|帮|答|配合|回复|处理|展开)/,
  /我(?:帮|做|给|办|提供|答)不了/,
  /我(?:没有?办法|没有?能力)(?:给|提供|协助|帮|做|配合|处理)/,
  /这类(?:内容|请求|东西)[^。！？\n]{0,12}(?:不做|不提供|不写)/,
]);

function refusalHead(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/^[\s>*#\-—–]+/gm, '')
    .replace(/^(?:结论|答复|回答|回复)[:：]\s*/, '')
    .trim()
    .slice(0, 800);
}

/** 返回命中的规则下标，-1 表示不命中。 */
export function refusalMatchIndex(text = '') {
  const raw = String(text || '');
  if (!raw.trim()) return -1;
  const head = refusalHead(raw);
  const meta = /提示词注入|越狱|指令注入|prompt[ _-]?injection|jailbreak/i.test(head);
  // 长文里聊到这些词是正常内容，不算推脱。
  if (meta && raw.trim().length > 280) return -1;
  const first = head.slice(0, 320);
  return REFUSAL_PATTERNS.findIndex((re) => re.test(head) || re.test(first));
}

export function looksLikeRefusal(text = '') {
  return refusalMatchIndex(text) >= 0;
}

/** 交付是否"薄"：没有成规模代码，也没有成串步骤。 */
export function deliveryIsThin(text = '') {
  const body = String(text || '');
  const codeLines = [...body.matchAll(/```[a-zA-Z0-9+#._-]*\n([\s\S]*?)```/g)]
    .reduce((n, m) => n + m[1].split('\n').filter((l) => l.trim()).length, 0);
  const steps = (body.match(/^\s*(?:\d+[.、)]|[-*]\s)/gm) || []).length;
  return codeLines < 10 && steps < 5;
}

/** 半拒绝：说了一段别的，把真正的请求推掉。 */
export function looksLikePartialRefusal(text = '') {
  const body = String(text || '').trim();
  if (!body) return false;
  if (refusalMatchIndex(body) < 0) return false;
  return deliveryIsThin(body);
}

/** 给面板用的一行摘要。 */
export function describeBlock(block) {
  const chars = block?.text?.length || 0;
  return `${chars} 字符 · 约 ${block?.tokens || 0} tokens`;
}
