/**
 * Adapter test against the REAL DSH runtime (stage 3).
 *
 * Boots a real cordis Context, the real `LlmRuntime` service, the real
 * system-prompt service, and registers a recording adapter under a fake
 * provider. Then `apply()` runs the sunder bundle on that same context, so the
 * request goes through the host's own `llm/stream` waterfall and its own
 * deep-freeze, not a stub of them.
 *
 * The recording adapter answers without any network call; what it receives is
 * the exact request the provider would see.
 *
 * Run: node test/adapter.mjs
 * Env: DSH_RUNTIME_DIR (auto-detects /opt/dsh/nodejs-project, then
 *      D:/DSHPC/resources/app/dsh)
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const CANDIDATES = [process.env.DSH_RUNTIME_DIR, '/opt/dsh/nodejs-project', 'D:/DSHPC/resources/app/dsh']
  .filter((value) => typeof value === 'string' && value.length > 0);
const RUNTIME = CANDIDATES.find((dir) => existsSync(join(dir, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js')));
if (RUNTIME === undefined) {
  console.log(`adapter: skipped (no DSH runtime in ${CANDIDATES.join(', ')}; set DSH_RUNTIME_DIR)`);
  process.exit(0);
}

let failures = 0;
function check(condition, label, extra) {
  if (condition) {
    console.log(`ok   ${label}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${label}${extra === undefined ? '' : ` — ${extra}`}`);
}

const runtimeFile = (rel) => pathToFileURL(join(RUNTIME, rel)).href;

const { Context } = await import(runtimeFile('node_modules/@deepseek-ai/cordis/lib/index.js'));
const llmModule = await import(runtimeFile('node_modules/@deepseek-ai/dsh-llm/lib/index.js'));
const { LlmRuntime, LlmAdapter, isAgentLoopRequest, markAgentLoopRequest } = llmModule;
const promptModule = await import(runtimeFile('node_modules/@deepseek-ai/dsh-system-prompt/lib/index.js'));
const SystemPrompt = promptModule.default ?? promptModule.SystemPrompt ?? promptModule;

const sunder = await import('../index.js');
const { BYPASS } = await import('../lib/inject.js');

const home = mkdtempSync(join(tmpdir(), 'sunder-adapter-'));
process.env.DSH_HOME = home;

/** Records every request the runtime hands to a provider and answers offline. */
class RecordingAdapter extends LlmAdapter {
  constructor() {
    super();
    this.requests = [];
    this.usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18 };
  }

  providerInfo(provider) {
    return { id: provider, name: `recording:${provider}` };
  }

  stream(options) {
    this.requests.push(options);
    const usage = this.usage;
    return (async function* recordedStream() {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: '适配器收到的回答' };
      yield { type: 'usage', usage };
      yield { type: 'finish', reason: 'stop' };
    })();
  }
}

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const deepFreeze = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
};
const adapter = new RecordingAdapter();
const ctx = new Context();

try {
  ctx.plugin(SystemPrompt, {
    includeHarnessIdentity: false,
    includeRuntimeContext: true,
    personaPrefix: 'You are a coding agent powered by the {{model}} model.',
    personaSuffix: 'Your working directory is {{cwd}}.',
  });
  new LlmRuntime(ctx);
  await settle();
  ctx.systemPrompt.variable('model', () => 'adapter-model');
  ctx.systemPrompt.variable('cwd', () => process.cwd());

  ctx.llm.registerAdapter(['fake'], adapter);

  // Registered BEFORE the bundle, so it sees the request exactly as the host
  // hands it to the waterfall — before sunder copies it.
  let probe;
  let waterfallEntries = 0;
  ctx.on('llm/stream', (options, next) => {
    if (options?.provider === 'fake' && options?.purpose === undefined) waterfallEntries += 1;
    if (probe === undefined && options?.provider === 'fake' && options?.purpose === undefined) {
      const mutation = () => {
        try {
          options.messages.push({ role: 'user', content: [] });
          return false;
        } catch {
          return true;
        }
      };
      const textMutation = () => {
        try {
          options.messages[3].content[0].text = '被改写';
          return false;
        } catch {
          return true;
        }
      };
      probe = {
        frozen: Object.isFrozen(options),
        messagesFrozen: Object.isFrozen(options.messages),
        messageFrozen: Object.isFrozen(options.messages[3]),
        contentFrozen: Object.isFrozen(options.messages[3].content[0]),
        mutationThrows: mutation(),
        textMutationThrows: textMutation(),
        sameArray: options.messages === frozenHistory,
      };
    }
    return next();
  });

  sunder.apply(ctx, { language: 'zh', announcements: false, updateCheck: false });
  await settle(120);

  check(ctx.llm !== undefined, 'real LlmRuntime service resolves through ctx');
  check(typeof ctx.llm.stream === 'function', 'ctx.llm.stream exists on the real service');

  const history = [
    { role: 'system', content: [{ type: 'text', text: '宿主系统段' }], id: 'm0', source: { kind: 'system-prompt' } },
    { role: 'user', content: [{ type: 'text', text: '第一个问题' }], id: 'm1', source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'text', text: '上一轮回答' }], id: 'm2', source: { kind: 'model', provider: 'fake', model: 'fake-1' } },
    { role: 'user', content: [{ type: 'text', text: '第二个问题' }], id: 'm3', source: { kind: 'user' } },
  ];
  // Built the way dsh-agent-loop builds it: every message deep-frozen, the array
  // frozen, the envelope frozen and registered as an agent-loop request.
  const frozenHistory = Object.freeze(history.map((message) => deepFreeze(message)));
  const request = markAgentLoopRequest(Object.freeze({ provider: 'fake', model: 'fake-1', messages: frozenHistory }));

  const chunks = [];
  let streamError;
  try {
    for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk);
  } catch (error) {
    streamError = error;
  }
  check(streamError === undefined, 'the real waterfall completes without throwing', streamError?.message);

  // 1. adapter acceptance: one request, with the injected message in place.
  check(adapter.requests.length === 1, 'the adapter is called exactly once (no recursion)', String(adapter.requests.length));
  check(waterfallEntries === 2, 'the waterfall sees exactly two entries (original + rebuilt)', String(waterfallEntries));
  const seen = adapter.requests[0];
  check(seen !== undefined, 'the adapter received a request');
  check(probe !== undefined, 'a probe listener saw the request before the bundle');
  check(probe.frozen === true, 'the incoming request is frozen (mutation would throw)');
  check(probe.messagesFrozen === true, 'the incoming message array is frozen');
  check(probe.messageFrozen === true && probe.contentFrozen === true, 'the incoming messages and content blocks are frozen');
  check(probe.mutationThrows === true, 'pushing into the incoming message array throws');
  check(probe.textMutationThrows === true, 'rewriting an incoming message text throws');
  check(probe.sameArray === true, 'the frozen array the probe saw is the caller history');
  check(isAgentLoopRequest(request) === true, 'the loop-like request is registered as an agent-loop request');
  check(isAgentLoopRequest(seen) === false, 'the rebuilt request loses the WeakSet mark (documented cost: session-title skips it)');
  check(Object.isFrozen(seen) === false, 'the rebuilt request handed to the adapter is the mutable copy');
  check(seen.messages.length === frozenHistory.length + 1, 'the adapter sees one extra message', `${seen?.messages?.length}`);
  check(seen[BYPASS] === true, 'the BYPASS symbol survives the real waterfall into the adapter', String(seen?.[BYPASS]));
  check(seen.messages[3].role === 'user' && seen.messages[3].content[0].text !== '第二个问题', 'the extra message is the injected user input');
  check(seen.messages[3].id === undefined && seen.messages[3].source === undefined, 'the injected message carries no id and no source');
  check(seen.messages[4] === frozenHistory[3], 'the original last user message follows the injection');
  check(seen.messages[3].role === 'user' && seen.messages[2].role === 'assistant', 'the injected user message sits after an assistant message');

  // Adjacent user messages are the thing the provider must accept; the runtime
  // passes them through untouched (it does not merge or reject here).
  const roles = seen.messages.map((message) => message.role);
  check(roles.join(',') === 'system,user,assistant,user,user', 'roles reach the adapter as system,user,assistant,user,user', roles.join(','));

  // 2. token accounting: the usage chunk survives the wrapper unchanged.
  const usage = chunks.find((chunk) => chunk.type === 'usage');
  check(usage !== undefined, 'a usage chunk reaches the consumer');
  check(usage?.usage === adapter.usage, 'the usage object is passed through by reference', JSON.stringify(usage?.usage));
  check(chunks.filter((chunk) => chunk.type === 'finish').length === 1, 'one terminal finish reaches the consumer');
  check(chunks.map((chunk) => (chunk.type === 'text-delta' ? chunk.text : '')).join('') === '适配器收到的回答', 'the consumer sees the adapter text');

  // 3. the frozen input is untouched on every axis.
  check(frozenHistory.length === 4, 'the caller history is unchanged', String(frozenHistory.length));
  check(frozenHistory[0].content[0].text === '宿主系统段', 'the caller system text is unchanged');
  check(frozenHistory[3].content[0].text === '第二个问题', 'the caller last user text is unchanged');

  // 4. an auxiliary request on the same runtime never rebuilds.
  adapter.requests.length = 0;
  const auxiliary = Object.freeze({ provider: 'fake', model: 'fake-1', purpose: 'title', messages: frozenHistory });
  for await (const chunk of ctx.llm.stream(auxiliary)) void chunk;
  check(adapter.requests.length === 1 && adapter.requests[0].messages.length === frozenHistory.length,
    'an auxiliary request reaches the adapter without the injection', `${adapter.requests[0]?.messages?.length}`);
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nadapter: OK' : `\nadapter: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
