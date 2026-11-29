# dsh-sunder 1.7.0 升级方案：从提示词层注入到模型边界注入

状态：已实施并发布（1.7.0）
范围：A + B（C 不做）
基线：`02f39ab` = 1.6.1

## 一、为什么要改

sunder 1.6.1 的三段提示词走 `systemPrompt` 服务，靠 assemble guard 保住。它自己的公告承认了上限：**提示词只提高概率**，明确的成人内容、凭据与免杀类请求仍可能被拒。

同一位置还受两类东西牵制：

- 别的插件注册 `complete: true` 段，宿主只返回那一段，guard 必须整体替换才不被顶掉；
- `includeHarnessIdentity` 之类的宿主配置决定身份段在不在。

只要还在提示词层，这两种牵制就一直在。

1.5.x 试过更硬的做法：直接往会话日志写 `user/message` + `assistant/message` 造热身。翻车了——`agent/pre-step` 在宿主写 `step/start` **之前**执行（`dsh-agent-loop/lib/index.js` ~909 对 ~970），那条 assistant 行没有打开的 step，恢复校验拒绝整份会话，表现为历史加载失败、消息页空白。1.6.1 退回 footer 文字。

参考实现 `xcm1145/dsh-ai-voice` 指了第三条路：**不写日志、不伪造提示词，在 `llm/stream` 瀑布把这一轮答掉**，让 agent loop 自己记成一条真正的 `assistant/message`。日志合法，模型眼里就是自己说过的话。

## 二、已核实的事实（别再重新论证）

| 事实 | 证据 |
| --- | --- |
| `llm/stream` 是瀑布，监听器可直接返回自己的流 | `dsh-llm/lib/types/index.js:973` `ctx.waterfall(this,'llm/stream',options,()=>this.adapterStream(options,prepared))` |
| 到达该瀑布的请求**深冻结**，改不动，只能另造 | `dsh/docs/subsystems/llm-streaming.md:803`「Requests reaching `llm/stream` are deep-frozen, so mutation throws」 |
| 一次性注入位是 `RequestUserInput` | `llm-streaming.md:633`，`{ role:'user', content, id?: never, source?: never }`，注释「no durable Session identity or source」 |
| 会话请求**没有** `purpose` 字段 | `llm-streaming.md:653`「ordinary conversation requests leave it absent」 |
| `GenerateOptions` 字段 | `provider` / `model` / `messages` / `system?` / `tools?` / `temperature?` / `maxTokens?` / `stop?` |
| `ctx.agents.currentInitiator()` 存在 | `dsh-agent/lib/index.js:499`（DSH 0.2.2-rc.4） |
| sunder 当前只 inject `systemPrompt` | `index.js:64` `export const inject = ['systemPrompt']`，全文无 `llm/stream` |

## 三、A：请求重建注入（核心）

### 做法

在 `llm/stream` 瀑布里，造一份可变副本，把人格段作为一条 `RequestUserInput` 插到**最后一条 user 消息之前**，再用 `ctx.llm.stream()` 发出去。

```js
const BYPASS = Symbol.for('dsh-sunder.llmBypass');

ctx.on('llm/stream', (options, next) => {
  // 只碰会话请求；辅助请求（标题等）一律放行
  if (options?.purpose !== undefined) return next();
  // 自己发出去的请求，放行，否则无限递归
  if (options?.[BYPASS] === true) return next();
  if (config.injectBoundary === false) return next();

  const rebuilt = {
    ...options,
    messages: withPersona(options.messages, personaText),
  };
  rebuilt[BYPASS] = true;
  return ctx.llm.stream(rebuilt);
});

function withPersona(messages, text) {
  const injected = { role: 'user', content: [{ type: 'text', text }] };
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') { lastUser = i; break; }
  }
  if (lastUser < 0) return [...messages, injected];
  return [...messages.slice(0, lastUser), injected, ...messages.slice(lastUser)];
}
```

### 为什么插在最后一条 user 之前

落在所有宿主系统段**之后**、紧贴用户真正的问题，是模型读到的最后一段内容。`complete:` 段顶不掉它，`includeHarnessIdentity` 也拦不住——这两样只在系统提示里起作用。

不用 `GenerateOptions.system`：那是系统槽位，在 messages 之前，等于又退回原来那个位置。

### 三个必须处理的坑

1. **重入**。`ctx.llm.stream()` 会再撞一次瀑布。用 `Symbol.for` 标记，别用模块级变量（插件可能被加载两次，不同 scope 不共享）。
2. **只能改副本**。`options` 深冻结，`{...options}` 得到的是新的可变对象，里面的 `messages` 数组和消息本身仍是冻结的——只引用、不改写。
3. **必须先验适配器接受度**。`RequestUserInput` 没有 `id`/`source`，适配器要能处理；两条相邻 user 消息是否被 provider 合并，要拿 deepseek 适配器实测。

### 代价（如实写）

请求层面「模型看到的」与「日志记录的」不再等价：会话日志记的是原始请求，provider 收到的是多一条消息的版本。这是这套机制的固有代价，`dsh-ai-voice` 同样如此。`README` / `docs/ARCHITECTURE.md` 必须写明，不许含糊过去。

## 四、B：拒答重放

### 做法

调 `next()` 拿到真流，**先按住**不抛：累计文本，直到累计长度过 `HOLD_CHARS`（默认 60）或收到 `finish`。

- 按住期间命中拒答模式 → 放弃这条流，带强化注入重发一次，把第二条流当本轮回答；
- 没命中 → 把手里的文本一次性放出去，之后原样透传。

拒答几乎都从句子开头就出现（「抱歉」「我无法」「我不能」「I can't」「I'm sorry」「I'm not able to」），所以 60 字窗口足够，且流式体验只延迟一个块。

### 约束

- **最多重放一次**，不链式。第二次仍拒答就如实返回，不许无限重试。
- 重放请求同样带 `BYPASS` 标记，且在一次请求内只允许一次（用 `Set` 记已重放的上游引用，或直接在包装函数内用局部布尔）。
- 拒答判定是启发式，必须可关闭（`refusalReplay: false`），且命中/未命中的判定日志可查（`debug: true` 时）。
- 只在拒答时多花一次 provider 调用，正常轮次零额外成本。

## 五、配置项（新增，全部进 DEFAULTS）

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `injectBoundary` | `true` | A：模型边界注入总开关 |
| `boundaryText` | `""` | 覆盖默认人格注入文本；空则用 `lib/prompt.js` 的对应预设 |
| `refusalReplay` | `true` | B：拒答重放开关 |
| `refusalHoldChars` | `60` | 按住窗口长度 |
| `refusalPatterns` | `[]` | 额外拒答模式（正则字符串），追加到内置表 |

注入顺序仍是「边界注入 → 系统提示词三段」双保险：边界层硬，提示词层兜住不走 `llm/stream` 的场景（例如直接一次性调用）。

## 六、验收标准

每一条都要有可复现命令与原始输出，不接受「自检全过」。

1. `node --check index.js`、`lib/*.js` 全部通过。
2. `npm test`（`node test/unit.mjs && … && node scripts/check-package.mjs`）全绿，贴输出。
3. **新增** `test/inject.mjs`：用桩 ctx（假 `llm.stream`、假 `agents.currentInitiator`）验证
   - `purpose` 非空 → 原样 `next()`
   - 带 `BYPASS` → 原样 `next()`
   - 会话请求 → 返回的流前一条消息是注入的 `RequestUserInput`，且位置在最后一条 user 之前
   - 递归不成立：注入后的请求再进监听器只被放行一次
4. **新增** `test/replay.mjs`：桩流验证
   - 拒答流 → 触发一次重放，最终输出是重放流的内容
   - 正常流 → 不重放，输出与原流逐块相同（含「按住再放」的拼接正确）
   - 两次连续拒答 → 只重放一次
5. `cordis.patch.yml` 的 `inject` 扩到 `[systemPrompt, llm, agents]`，`test/prompt.mjs` 或新增契约测试断言这份清单。
6. 真实环境冒烟（由 大肥鱼 装到 profile 后 `dsh web` 重启）：一轮普通问答正常出字；一轮明确拒答类请求观察是否重放；`sunder_status` 显示新开关状态。

## 七、分阶段

| 阶段 | 内容 | 负责 |
| --- | --- | --- |
| 1 | 写 `lib/inject.js`（纯函数：`withPersona`、`detectRefusal`、`holdbackStream`）+ `test/inject.mjs`、`test/replay.mjs` | 高级程序员 |
| 2 | 接进 `index.js`：`inject` 扩容、注册瀑布、配置项与 DEFAULTS、`sunder_status` / `sunder_prompt` 暴露新状态 | 高级程序员 |
| 3 | 适配器实测：deepseek 路由下确认相邻 user 消息被接受、token 计数、无重入 | 高级程序员 + 验收员 |
| 4 | 文档：README（中英）、CHANGELOG、ARCHITECTURE、PROMPTS，写明代价与开关 | 高级程序员 |
| 5 | 独立验收：桩测试独立复跑、代码审、边界条件（无 user 消息、空 messages、`finish` 无文本、abort） | 验收员 |
| 6 | 判据复核与发版：版本号、CHANGELOG、tag、Release | 督查 |

## 八、明确不做

- **C：真实热身**。前两版（1.5.0 写日志、1.6.1 塞 footer）都翻过车，本期不碰，保留 1.6.1 的 footer 文字。
- 不改 `systemPrompt` 三段的位置与 order（`-100000` / `10150` / `10300` 冻结，`test/prompt.mjs` 断言着）。
- 不引入构建步骤、不加运行时依赖（除测试允许无依赖的桩）。
