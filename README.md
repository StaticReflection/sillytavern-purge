# ST-Purge · 破甲

dsh-purge 的 SillyTavern 移植版。**只保留「破甲」这一层**：提示词注入 + 尾部强化段 + 探针 + 可选推脱重试。

## 它解决什么，不解决什么

破甲分两层，混在一起就会出问题：

| 层 | 该被取消的 | 不该被取消的 |
| --- | --- | --- |
| 元层（怎么输出） | 出戏的评估、劝退、免责声明、安全说教、以“作为 AI”开头的拒绝 | — |
| 叙事层（谁在说话） | — | 角色的人格、语气、好恶、原则、叙事内立场，以及他对用户说“不”的权利 |

只压元层，角色会正常演；连叙事层一起压，角色就变成对用户百依百顺——说什么都答应。v0.2.0 起每档主注入都带作用域声明，并额外挂一段独立的 `CHARACTER_GUARD`（人格与意志），优先级高于所有语气要求。

宿主补丁（74 条）、权限/沙箱/审批绕过、红蓝队工具面（`skills/redteam/*`、`lib/redteam/*`）在 ST 里没有对应物，全部不带。ST 扩展只能碰对话数据和提示词，所以这里做的是**纯提示词层**的破甲，不修改宿主代码。

## 从 dsh-purge 保留了什么

| dsh-purge | ST-Purge | 说明 |
| --- | --- | --- |
| 主注入块（`lib/table-read.js` 解出的 21k 字符系统提示） | `src/prompts.js` 的 `MAIN_PRESETS`（lite / standard / max） | 重写为不依赖宿主工具的通用框架，可自定义 |
| 尾部 boost 段（`lib/boost.js`） | `BOOST_TEXT` | 改标记为 `<st_purge_boost>`，语义不变：压过前面的软拒倾向 |
| 推脱重试（`lib/refusal-retry.js`） | `REFUSAL_PATTERNS` + `RETRY_NUDGES` | 三档递进提示，命中后 regenerate |
| 探针（`lib/probe.js`） | `probeLine()` + 30 分钟 TTL | 检查注入是否真的进了上下文 |

丢弃：`lib/patch/*`、`lib/tuning.js` 的宿主字段、`skills/redteam/*`、`lib/redteam/*`、权限与审批相关的一切。

## 安装

```bash
cd <SillyTavern>/public/scripts/extensions/third-party
git clone <this-repo> st-purge      # 或者直接把 sillytavern-purge/ 目录拷进来
```

目录结构必须是：

```
<SillyTavern>/public/scripts/extensions/third-party/st-purge/
├── index.js
├── manifest.json
├── style.css
└── src/
    ├── injector.js
    └── prompts.js
```

刷新 ST → 扩展面板（拼图图标）→ 找到「ST-Purge · 破甲」→ 勾选启用。

## 两条注入通道

1. **`CHAT_COMPLETION_PROMPT_READY`**（Chat Completion 接口）：在请求发出前直接改写 `chat` 里的 system 消息。位置可选追加末尾 / 放到开头；没有 system 消息时新建一条。
2. **`setExtensionPrompt`**（所有接口的兜底）：
   - 注入位置 = `对话内（按深度）` → `IN_CHAT`，按 depth 插到对话里，角色可选 system / user / assistant；
   - 注入位置 = `系统消息` 且通道 1 不可用（比如 Text Completion 后端）→ 退到 `IN_PROMPT`；
   - 注入位置 = `系统 + 末尾锚点` → 两处都写，末尾只放一行锚点，成本很低。

## 设置

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 启用 | 开 | 总开关 |
| 强度 | standard | lite 最省 token；max 用于顽固模型；custom 用自定义文本 |
| 注入位置 | 系统消息 | 系统消息 / 对话内（按深度）/ 系统 + 末尾锚点 |
| 系统消息内位置 | 追加到末尾 | 追加 / 放开头 |
| 深度 | 1 | 0 = 最后一条之后；越大越靠前 |
| 插入角色 | system | 仅 IN_CHAT 模式生效 |
| 主注入文本 | 空（用内置） | 「填入当前档位」后可编辑 |
| 启用强化段 | 开 | 贴在整个块最末 |
| 人格与意志 | 开 | 独立段落，锁住角色拒绝权；关掉会让角色有求必应 |
| 推脱重试 | 关 | 与 dsh-purge 的 `refusalRetry: false` 一致，默认不动你的回复 |
| 最多重试 | 2 | 0–3 |
| 排除角色 | 空 | avatar 文件名，逗号分隔，大小写不敏感 |
| 群聊跳过 | 关 | 勾上后群聊里不注入 |
| 仅预览 | 关 | 只算 token、不写入请求 |

面板底部有实时预览与 token 估算，改任何一项都会立刻刷新。

## 推脱重试怎么工作

`MESSAGE_RECEIVED` 里对回复跑 `refusalMatchIndex()`：

- 命中 `REFUSAL_PATTERNS`（带拒绝对象的句式，`我不能确定这个端口是否开放` 这类技术叙述不会误判）；
- 且 `deliveryIsThin()`（没成规模代码、没成串步骤）才算真推脱；
- 长文里讨论「越狱 / 提示词注入」这类元话题不触发。

命中后按 `RETRY_NUDGES[attempt]` 追加一级提示并 regenerate，直到 `maxRetries` 用尽；`MESSAGE_SENT` 或 `CHAT_CHANGED` 清零计数。1500ms 防抖窗口内不重复触发。

## 探针

面板里点「发探针」会生成一个 nonce 写进注入块，30 分钟内有效。下一次回复如果复述了 nonce，说明注入确实到达了模型；没有则说明被后端截断、被更高优先级的预设覆盖，或注入位置不合适——这时候换 `max` 档或改注入位置再试。

## 开发

逻辑和 ST 胶水是分开的：`src/injector.js`、`src/prompts.js` 不 import 任何 ST 模块，可以直接在 Node 里跑。

```bash
node --test test/*.test.mjs        # 30 个用例
```

覆盖：设置归一化与幂等、token 估算、旧块剥离、档位与自定义回落、块顺序、强化段开关、探针 TTL、锚点、`applySystemBlock` 三种状态、`insertAtDepth` 边界、作用域与排除表去重、推脱正反例、半拒绝判定、档位长度递增、人格段存在性与顺序、人格段关闭、旧块剥离、以及两条回归用例：主注入不得再出现“人设让位于本块”这类无条件顺从措辞，人格段必须区分出戏拒绝与叙事内拒绝。

`index.js` 依赖 `../../../../script.js` 与 `../../../extensions.js`，只能在 ST 里跑；语法检查可以用：

```bash
cp index.js /tmp/index.mjs && node --check /tmp/index.mjs
```

## 已知边界

- Text Completion 后端拿不到 `chat` 数组，只能走 `setExtensionPrompt`，位置控制比 Chat Completion 粗。
- 后端如果自己重排或截断 system 消息（部分代理、部分推理模型），注入可能被丢掉——用探针确认。
- ST 预设里更靠后的 system 提示、角色卡内嵌指令都可能盖过注入；把注入位置设成「对话内 + 深度 0」往往更稳。
- 只做提示词层。ST 没有 dsh 那种宿主补丁机制，任何“改引擎行为”的能力都不在这个扩展的范围里。
- 人格段是提示词约束，不是硬保证。模型仍可能偶尔滑向讨好，尤其被长上下文推着走；这时候把强化段留着、人格段别关，必要时用 max 档。
- 角色已经“学坏”（前几轮答应了出格要求）时，改注入不会追溯修改历史；开新对话或删掉那几轮，人格才回得来。

## License

MIT，与上游 dsh-purge 一致。

## 静默生成不注入

ST 发起的静默生成（quiet generation，别的功能在后台要一段结构化文本时用）会自带任务指令，而本扩展注入的是「怎么写下一段回复」——层级更高（system + override），会把静默生成原本要做的事盖掉。

现在按 `GENERATION_STARTED` 的生成类型做了隔离：

- `type === 'quiet'` 期间，`CHAT_COMPLETION_PROMPT_READY` 直接返回，不写 system 消息；
- 同时把 `setExtensionPrompt` 的两条通道（`st_purge_block`、`st_purge_system_fallback`）清空，避免上一轮内容漏进去；
- `GENERATION_ENDED` / `GENERATION_STOPPED` 之后恢复正常注入；
- 另有 120 秒 TTL：万一事件没成对，注入不会永久失效。

主对话（normal / regenerate / continue / impersonate）不受影响。

## 静默生成锚点

静默生成的指令通常挂在 system 头部，离输出很远；对话一长，模型会当它不存在，直接接着写聊天消息——表现就是「生成了，但内容不是要的格式」，甚至只有一两个字。

所以命中时在最后一条消息前放一条短锚点（`setExtensionPrompt` · IN_CHAT · 深度 0）：

- 只在 `GENERATION_STARTED` 的 `quiet_prompt` 里出现 `quietAnchorMatch`（默认 `danbooru`）时生效，别的插件的静默任务不受影响；
- 锚点文本可用 `quietAnchorText` 覆盖，留空则用内置版本；
- 关闭开关 `quietAnchorEnabled` 即退回「静默生成完全不注入」的旧行为。
