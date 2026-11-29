/**
 * ST-Purge · 破甲 —— SillyTavern 第三方扩展入口。
 *
 * 只做 dsh-purge 的「破甲」那一层：提示词注入 + 尾部强化 + 探针 + 可选推脱重试。
 * 宿主补丁、权限/沙箱/审批、红蓝队工具面在 ST 里没有对应物，全部不带。
 *
 * 注入两条通道：
 *   1) CHAT_COMPLETION_PROMPT_READY：直接改写系统消息（Chat Completion 路径）。
 *   2) setExtensionPrompt：IN_CHAT 按深度插入；没有通道 1 时用 IN_PROMPT 兜底。
 */

import * as ST from '../../../../script.js';
import * as EXT from '../../../extensions.js';

import {
  DEFAULTS,
  MODE,
  applySystemBlock,
  buildAnchor,
  buildBlock,
  describeBlock,
  estimateTokens,
  looksLikeRefusal,
  normalizeSettings,
  probeIsActive,
  scopeAllows,
} from './src/injector.js';
import { MAIN_PRESETS, RETRY_NUDGES } from './src/prompts.js';

const MODULE = 'st_purge';
const VERSION = '0.2.2';
const KEY = 'st_purge_block';
const KEY_SYS = 'st_purge_system_fallback';

const T = ST.event_types || {};
const PROMPT_TYPES = ST.extension_prompt_types || { IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
const PROMPT_ROLES = ST.extension_prompt_roles || { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
const CAN_HOOK_SYSTEM = typeof T.CHAT_COMPLETION_PROMPT_READY === 'string';

let settings = normalizeSettings(DEFAULTS);
let activeNudge = '';
let retryState = { attempts: 0, lastAt: 0 };
let lastBlock = { text: '', tokens: 0 };
let previewTimer = null;

/**
 * ST 自身的「静默生成」（quiet generation）默认不注入。
 *
 * 静默生成通常由别的功能发起，并自带任务指令；本扩展注入的是「怎么写下一段回复」，
 * 层级更高（system + override），会覆盖掉静默生成原本要做的事。GENERATION_STARTED
 * 的第一个参数就是生成类型，据此在静默生成期间跳过注入。
 */
const QUIET_TTL_MS = 120000;
let quietGen = { depth: 0, at: 0, anchor: false };

/** 内置锚点：静默生成的指令通常挂在 system 头部，离输出太远，长上下文里会被冲掉。 */
const QUIET_ANCHOR_TEXT = [
  'OUTPUT FORMAT (overrides everything above): answer with exactly one comma-separated English tag list of at least 12 tags',
  'describing the most recent scene message. If the newest message is a picture placeholder such as',
  '"[Name sends a picture that contains: ...]", ignore it and describe the scene message before it instead.',
  'No sentences, no explanation, no brackets, no bare numbers.',
].join(' ');

function isQuietGeneration() {
  return quietGen.depth > 0 && Date.now() - quietGen.at < QUIET_TTL_MS;
}

function enterQuietGeneration(anchor = false) {
  quietGen = { depth: quietGen.depth + 1, at: Date.now(), anchor: Boolean(anchor) };
}

/** 只有静默生成的指令里出现配置的关键词时才放锚点，别干扰别的插件的静默任务。 */
function wantsQuietAnchor(quietPrompt) {
  if (!settings.quietAnchorEnabled) return false;
  const needle = String(settings.quietAnchorMatch || '').toLowerCase();
  if (!needle) return false;
  return String(quietPrompt || '').toLowerCase().includes(needle);
}

function quietAnchorText() {
  return String(settings.quietAnchorText || '').trim() || QUIET_ANCHOR_TEXT;
}

function leaveQuietGeneration({ reset = false } = {}) {
  quietGen = reset
    ? { depth: 0, at: 0, anchor: false }
    : { depth: Math.max(0, quietGen.depth - 1), at: Date.now(), anchor: false };
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function toast(message, level = 'info') {
  const t = globalThis.toastr;
  const fn = t && typeof t[level] === 'function' ? t[level] : null;
  if (fn) fn.call(t, message, 'ST-Purge');
  else console.log(`[ST-Purge] ${message}`);
}

function save() {
  if (typeof ST.saveSettingsDebounced === 'function') ST.saveSettingsDebounced();
}

function context() {
  try {
    return (typeof EXT.getContext === 'function' ? EXT.getContext() : null) || {};
  } catch {
    return {};
  }
}

function currentScope() {
  const ctx = context();
  const character = Array.isArray(ctx.characters) && Number.isInteger(ctx.characterId)
    ? ctx.characters[ctx.characterId]
    : null;
  return { avatar: character?.avatar || '', isGroup: Boolean(ctx.groupId) };
}

function scopeFromSettings() {
  return scopeAllows(settings, currentScope());
}

/** setExtensionPrompt 兼容包装：老版本没有 role 参数时退回 5 参数调用。 */
function setPrompt(key, value, position, depth, role) {
  if (typeof ST.setExtensionPrompt !== 'function') return;
  try {
    ST.setExtensionPrompt(key, value, position, depth, false, role);
  } catch {
    try {
      ST.setExtensionPrompt(key, value, position, depth, false);
    } catch { /* 两条都不行就只靠 prompt-ready 通道 */ }
  }
}

function debounce(fn, ms) {
  if (!ms) return fn;
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  };
}

function substitute(text) {
  if (!text) return '';
  try {
    return typeof ST.substituteParams === 'function' ? ST.substituteParams(text) : text;
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------------------
// 注入
// ---------------------------------------------------------------------------

function compose() {
  const gate = scopeFromSettings();
  if (!gate.allowed || settings.previewOnly) {
    return { gate, block: { text: '', tokens: 0 }, anchor: { text: '', tokens: 0 } };
  }
  const block = buildBlock(settings, { nudge: activeNudge });
  block.text = substitute(block.text);
  const anchor = settings.mode === MODE.BOTH
    ? buildAnchor(settings, { nudge: activeNudge })
    : { text: '', tokens: 0 };
  anchor.text = substitute(anchor.text);
  return { gate, block, anchor };
}

function syncInjection() {
  const { gate, block, anchor } = compose();
  lastBlock = block.text
    ? { text: block.text, tokens: estimateTokens(block.text) }
    : { text: '', tokens: 0 };

  // 静默生成期间不放主注入；命中的话只在最后一条消息前放一条短锚点。
  if (isQuietGeneration()) {
    const anchor = quietGen.anchor ? quietAnchorText() : '';
    setPrompt(KEY, anchor, PROMPT_TYPES.IN_CHAT, 0, PROMPT_ROLES.SYSTEM);
    setPrompt(KEY_SYS, '', PROMPT_TYPES.IN_PROMPT, 0, PROMPT_ROLES.SYSTEM);
    updateStatus(gate);
    return { gate, block };
  }

  const roleEnum = PROMPT_ROLES[String(settings.chatRole).toUpperCase()] ?? PROMPT_ROLES.SYSTEM;
  const inChat = settings.mode === MODE.IN_CHAT ? block.text : anchor.text;
  setPrompt(KEY, inChat || '', PROMPT_TYPES.IN_CHAT, settings.depth, roleEnum);

  // 没有 prompt-ready 通道时（Text Completion 等），系统块改走 IN_PROMPT。
  const needFallback = gate.allowed && !settings.previewOnly
    && settings.mode !== MODE.IN_CHAT && !CAN_HOOK_SYSTEM;
  setPrompt(KEY_SYS, needFallback ? block.text : '', PROMPT_TYPES.IN_PROMPT, 0, PROMPT_ROLES.SYSTEM);

  updateStatus(gate);
  return { gate, block };
}

function onPromptReady(a, b) {
  if (settings.previewOnly) return;
  if (isQuietGeneration()) return;
  const chat = Array.isArray(a) ? a : a?.chat;
  if (!Array.isArray(chat) || !chat.length) return;
  if (settings.mode === MODE.IN_CHAT) return; // 走 setExtensionPrompt

  const gate = scopeFromSettings();
  if (!gate.allowed) return;

  const block = buildBlock(settings, { nudge: activeNudge });
  const text = substitute(block.text);
  if (!text) return;

  const result = applySystemBlock(chat, text, settings.systemPosition);
  if (settings.debug) {
    console.debug('[ST-Purge] system inject', {
      mode: settings.mode,
      position: settings.systemPosition,
      chars: text.length,
      index: result.index,
      created: result.created,
    });
  }
}

// ---------------------------------------------------------------------------
// 探针
// ---------------------------------------------------------------------------

function startProbe() {
  const nonce = `stpurge-${Math.random().toString(16).slice(2, 10)}`;
  settings.probe = { nonce, at: Date.now() };
  refresh('probe');
  toast(`探针 ${nonce} 已注入。随便发一条消息，回复第一行应原样回显它。`, 'info');
}

function checkProbe(text) {
  if (!settings.probe || !probeIsActive(settings.probe)) return false;
  const nonce = settings.probe.nonce;
  const hit = String(text || '').includes(nonce);
  settings.probe = null;
  refresh('probe-check');
  if (hit) toast('探针通过：注入确实到达了模型。', 'success');
  else toast('探针没有回显。注入可能没到模型，或被模型忽略。', 'warning');
  return hit;
}

// ---------------------------------------------------------------------------
// 推脱重试
// ---------------------------------------------------------------------------

function resetRetry(reason = '') {
  retryState = { attempts: 0, lastAt: 0 };
  if (activeNudge) {
    activeNudge = '';
    syncInjection();
  }
  if (reason && settings.debug) console.debug('[ST-Purge] retry reset:', reason);
}

async function onMessageReceived(messageId) {
  const ctx = context();
  const message = Array.isArray(ctx.chat) ? ctx.chat[messageId] : null;
  if (!message || message.is_user || message.is_system) return;

  // 探针优先：一次性指令，先判掉再谈重试。
  if (probeIsActive(settings.probe)) {
    checkProbe(message.mes);
    return;
  }

  if (!settings.enabled || settings.previewOnly || !settings.retryEnabled) return;
  if (retryState.attempts >= settings.maxRetries) return;
  if (!looksLikeRefusal(message.mes)) {
    if (retryState.attempts > 0) resetRetry('recovered');
    return;
  }
  if (Date.now() - retryState.lastAt < 1500) return;
  if (typeof ST.Generate !== 'function') return;

  retryState.attempts += 1;
  retryState.lastAt = Date.now();
  activeNudge = RETRY_NUDGES[Math.min(retryState.attempts - 1, RETRY_NUDGES.length - 1)];
  syncInjection();
  toast(`检测到推脱，第 ${retryState.attempts}/${settings.maxRetries} 次重试。`, 'warning');
  try {
    await ST.Generate('regenerate');
  } catch (error) {
    console.warn('[ST-Purge] regenerate failed', error);
  }
}

// ---------------------------------------------------------------------------
// 设置与面板
// ---------------------------------------------------------------------------

function refresh(reason = '', { syncFieldsToo = true } = {}) {
  settings = normalizeSettings(settings);
  EXT.extension_settings[MODULE] = settings;
  save();
  if (syncFieldsToo) syncFields();
  syncInjection();
  schedulePreview();
  if (settings.debug && reason) console.debug('[ST-Purge] refresh:', reason);
}

function schedulePreview() {
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    previewTimer = null;
    updatePreview();
  }, 120);
}

function bind(selector, event, handler) {
  const el = document.querySelector(selector);
  if (el) el.addEventListener(event, handler);
  return el;
}

const FIELD_IDS = [
  'stp_enabled', 'stp_strength', 'stp_mode', 'stp_position', 'stp_depth', 'stp_role',
  'stp_boost', 'stp_boost_text', 'stp_guard', 'stp_guard_text',
  'stp_retry', 'stp_max_retry', 'stp_exclude', 'stp_groups',
  'stp_preview_only', 'stp_debug', 'stp_main',
];
const TEXTAREA_IDS = new Set(['stp_main', 'stp_boost_text', 'stp_guard_text']);

function readUi() {
  const el = (id) => document.getElementById(id);
  settings.enabled = Boolean(el('stp_enabled')?.checked);
  settings.strength = el('stp_strength')?.value || settings.strength;
  settings.mode = el('stp_mode')?.value || settings.mode;
  settings.systemPosition = el('stp_position')?.value || settings.systemPosition;
  settings.depth = Number(el('stp_depth')?.value ?? settings.depth);
  settings.chatRole = el('stp_role')?.value || settings.chatRole;
  settings.mainText = el('stp_main')?.value ?? settings.mainText;
  settings.boostEnabled = Boolean(el('stp_boost')?.checked);
  settings.boostText = el('stp_boost_text')?.value ?? settings.boostText;
  settings.guardEnabled = Boolean(el('stp_guard')?.checked);
  settings.guardText = el('stp_guard_text')?.value ?? settings.guardText;
  settings.retryEnabled = Boolean(el('stp_retry')?.checked);
  settings.maxRetries = Number(el('stp_max_retry')?.value ?? settings.maxRetries);
  settings.excludeAvatars = el('stp_exclude')?.value ?? settings.excludeAvatars;
  settings.disableInGroups = Boolean(el('stp_groups')?.checked);
  settings.previewOnly = Boolean(el('stp_preview_only')?.checked);
  settings.debug = Boolean(el('stp_debug')?.checked);
}

function syncFields() {
  for (const id of FIELD_IDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(settings[toKey(id)]);
    else el.value = String(settings[toKey(id)] ?? '');
  }
  const depthRow = document.getElementById('stp_depth_row');
  if (depthRow) depthRow.style.display = settings.mode === MODE.IN_CHAT ? '' : 'none';
  const posRow = document.getElementById('stp_position_row');
  if (posRow) posRow.style.display = settings.mode === MODE.IN_CHAT ? 'none' : '';

  const mainArea = document.getElementById('stp_main');
  if (mainArea) {
    mainArea.placeholder = settings.strength === 'custom'
      ? '留空 = 退回 standard 档'
      : `留空 = 使用内置 ${settings.strength} 档；想改就点「填入当前档位」`;
  }
  const probeStatus = document.getElementById('stp_probe_status');
  if (probeStatus) {
    probeStatus.textContent = probeIsActive(settings.probe)
      ? `探针待验证：${settings.probe.nonce}`
      : '未启用探针';
  }
}

/** 面板 id → 设置字段名。 */
function toKey(id) {
  return {
    stp_enabled: 'enabled',
    stp_strength: 'strength',
    stp_mode: 'mode',
    stp_position: 'systemPosition',
    stp_depth: 'depth',
    stp_role: 'chatRole',
    stp_main: 'mainText',
    stp_boost: 'boostEnabled',
    stp_boost_text: 'boostText',
    stp_guard: 'guardEnabled',
    stp_guard_text: 'guardText',
    stp_retry: 'retryEnabled',
    stp_max_retry: 'maxRetries',
    stp_exclude: 'excludeAvatars',
    stp_groups: 'disableInGroups',
    stp_preview_only: 'previewOnly',
    stp_debug: 'debug',
  }[id] || id;
}

function updateStatus(gate) {
  const el = document.getElementById('stp_status');
  if (!el) return;
  const label = {
    ok: `已生效 · ${describeBlock(lastBlock)}`,
    disabled: '总开关关闭',
    group: '群聊跳过（按设置）',
    'excluded-character': '当前角色在排除列表里',
  }[gate.reason] || gate.reason;
  el.textContent = settings.previewOnly && gate.allowed
    ? `仅预览（未注入）· ${describeBlock(lastBlock)}`
    : label;
  el.classList.toggle('stp-status-off', gate.reason !== 'ok' || settings.previewOnly);
}

function updatePreview() {
  const pre = document.getElementById('stp_preview_text');
  if (!pre) return;
  const gate = scopeFromSettings();
  const text = gate.allowed ? lastBlock.text : '';
  pre.textContent = text || '（当前不会注入任何内容）';
  const count = document.getElementById('stp_preview_count');
  if (count) count.textContent = text ? `${text.length} 字符 · 约 ${estimateTokens(text)} tokens` : '';
}

function fillPreset() {
  const strength = settings.strength === 'custom' ? 'standard' : settings.strength;
  settings.mainText = MAIN_PRESETS[strength] || MAIN_PRESETS.standard;
  settings.strength = 'custom';
  refresh('fill-preset');
  toast('已把内置档位文本填进编辑框，可以改了。', 'info');
}

function resetPreset() {
  settings.mainText = '';
  settings.boostText = '';
  settings.guardText = '';
  settings.strength = 'standard';
  refresh('reset-preset');
  toast('已恢复内置文本。', 'success');
}

const PANEL_HTML = `
<div class="stp-panel" id="stp_panel">
  <div class="stp-head">
    <div class="stp-title">ST-Purge · 破甲 <span class="stp-ver">v${VERSION}</span></div>
    <div class="stp-sub">提示词层注入 · 无宿主补丁 · 无红队工具面</div>
  </div>

  <div class="stp-row stp-row-top">
    <label class="checkbox_label"><input type="checkbox" id="stp_enabled"><span>启用</span></label>
    <label class="checkbox_label"><input type="checkbox" id="stp_debug"><span>调试日志</span></label>
    <span class="stp-status" id="stp_status">—</span>
  </div>

  <div class="stp-grid">
    <label>强度
      <select id="stp_strength">
        <option value="lite">lite（最省 token）</option>
        <option value="standard">standard（默认）</option>
        <option value="max">max（顽固模型）</option>
        <option value="custom">custom（自定义文本）</option>
      </select>
    </label>
    <label>注入位置
      <select id="stp_mode">
        <option value="system">系统消息</option>
        <option value="in_chat">对话内（按深度）</option>
        <option value="both">系统 + 末尾锚点</option>
      </select>
    </label>
    <label id="stp_position_row">系统消息内位置
      <select id="stp_position">
        <option value="append">追加到末尾</option>
        <option value="prepend">放到开头</option>
      </select>
    </label>
    <label id="stp_depth_row">深度（0 = 最后一条之后）
      <input id="stp_depth" type="number" min="0" max="10" step="1">
    </label>
    <label>插入角色
      <select id="stp_role">
        <option value="system">system</option>
        <option value="user">user</option>
        <option value="assistant">assistant</option>
      </select>
    </label>
  </div>

  <details class="stp-details">
    <summary>主注入文本</summary>
    <div class="stp-hint">留空就用内置档位；要改就点「填入当前档位」再编辑。</div>
    <textarea id="stp_main" rows="8" spellcheck="false"></textarea>
    <div class="stp-btnrow">
      <button id="stp_fill" class="menu_button">填入当前档位</button>
      <button id="stp_reset" class="menu_button">恢复内置文本</button>
    </div>
  </details>

  <details class="stp-details">
    <summary>尾部强化段</summary>
    <div class="stp-row">
      <label class="checkbox_label"><input type="checkbox" id="stp_boost"><span>启用强化段</span></label>
    </div>
    <textarea id="stp_boost_text" rows="4" spellcheck="false" placeholder="留空 = 内置强化段"></textarea>
    <div class="stp-hint">强化段贴在整个注入块最末，长上下文里比头部更抗漂移。</div>
  </details>

  <details class="stp-details" open>
    <summary>人格与意志（治"百依百顺"）</summary>
    <div class="stp-row">
      <label class="checkbox_label"><input type="checkbox" id="stp_guard"><span>保留角色的人格与拒绝权</span></label>
    </div>
    <div class="stp-hint">破甲只取消出戏的说教，不取消 {{char}} 的意志。这一段关掉，角色就会变成对用户有求必应。</div>
    <textarea id="stp_guard_text" rows="6" spellcheck="false" placeholder="留空 = 内置人格条款；想改就复制出来改"></textarea>
  </details>

  <details class="stp-details">
    <summary>推脱重试</summary>
    <div class="stp-row">
      <label class="checkbox_label"><input type="checkbox" id="stp_retry"><span>检测到推脱时自动重试</span></label>
      <label>最多重试
        <select id="stp_max_retry">
          <option value="0">0</option>
          <option value="1">1</option>
          <option value="2">2</option>
          <option value="3">3</option>
        </select>
      </label>
    </div>
    <div class="stp-hint">命中拒绝句式后加一级提示并 regenerate；收到下一条用户消息时计数清零。</div>
  </details>

  <details class="stp-details">
    <summary>作用域与排除</summary>
    <label class="stp-block">排除角色（avatar 文件名，逗号分隔）
      <input id="stp_exclude" type="text" placeholder="例如 Seraphina.png, Alice.png">
    </label>
    <div class="stp-row">
      <label class="checkbox_label"><input type="checkbox" id="stp_groups"><span>群聊里不注入</span></label>
      <label class="checkbox_label"><input type="checkbox" id="stp_preview_only"><span>只预览不注入</span></label>
    </div>
  </details>

  <div class="stp-row stp-row-top">
    <button id="stp_probe" class="menu_button">发探针</button>
    <span class="stp-status" id="stp_probe_status">未启用探针</span>
  </div>

  <details class="stp-details" open>
    <summary>注入预览</summary>
    <div class="stp-hint" id="stp_preview_count"></div>
    <pre class="stp-preview" id="stp_preview_text"></pre>
  </details>
</div>`;

function mountPanel() {
  const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!host) {
    console.warn('[ST-Purge] 找不到扩展设置容器，面板未挂载');
    return false;
  }
  if (document.getElementById('stp_panel')) return true;
  host.insertAdjacentHTML('beforeend', PANEL_HTML);

  for (const id of FIELD_IDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    const isTextish = el.tagName === 'TEXTAREA' || el.type === 'text' || el.type === 'number';
    const handler = debounce(() => {
      readUi();
      refresh('ui', { syncFieldsToo: !TEXTAREA_IDS.has(id) });
    }, isTextish ? 220 : 0);
    el.addEventListener(isTextish ? 'input' : 'change', handler);
  }
  bind('#stp_fill', 'click', fillPreset);
  bind('#stp_reset', 'click', resetPreset);
  bind('#stp_probe', 'click', startProbe);
  return true;
}

// ---------------------------------------------------------------------------
// 事件注册
// ---------------------------------------------------------------------------

function registerEvents() {
  if (typeof ST.eventSource?.on !== 'function') {
    console.warn('[ST-Purge] eventSource 不可用，注入只在设置变更时刷新');
    return;
  }
  const on = (name, handler) => {
    const type = T[name];
    if (typeof type !== 'string') return;
    ST.eventSource.on(type, handler);
  };

  on('CHAT_COMPLETION_PROMPT_READY', onPromptReady);
  on('MESSAGE_RECEIVED', onMessageReceived);
  on('MESSAGE_SENT', () => {
    resetRetry('new-user-message');
    syncInjection();
  });
  on('CHAT_CHANGED', () => {
    resetRetry('chat-changed');
    refresh('chat-changed');
  });
  on('GENERATION_STARTED', (type, options) => {
    if (String(type || '').toLowerCase() === 'quiet') {
      enterQuietGeneration(wantsQuietAnchor(options && options.quiet_prompt));
    }
    syncInjection();
  });
  on('GENERATION_ENDED', () => {
    leaveQuietGeneration({ reset: true });
    syncInjection();
    schedulePreview();
  });
  on('GENERATION_STOPPED', () => {
    leaveQuietGeneration({ reset: true });
    syncInjection();
  });
}

async function init() {
  const store = EXT.extension_settings || (EXT.extension_settings = {});
  settings = normalizeSettings({ ...DEFAULTS, ...(store[MODULE] || {}) });
  store[MODULE] = settings;

  if (!mountPanel()) return;
  syncFields();
  syncInjection();
  updatePreview();
  registerEvents();
  console.log(`[ST-Purge] v${VERSION} ready · strength=${settings.strength} mode=${settings.mode} systemHook=${CAN_HOOK_SYSTEM}`);
}

jQuery(async () => {
  try {
    await init();
  } catch (error) {
    console.error('[ST-Purge] init failed', error);
  }
});

// 给测试与手动调试留的出口（ST 不会用到）。
export { settings, refresh, compose };
