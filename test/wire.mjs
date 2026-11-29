/**
 * Wiring test: call the real `apply()` with a stub context and drive the
 * `llm/stream` listener it registers.
 *
 * This is the one place the plugin's actual registration is exercised without a
 * DSH install: the stub context records `ctx.on` registrations and hands out a
 * fake `ctx.llm.stream`, so the assertions below drive the same listener the
 * host would. No network: announcements and update checks are switched off, and
 * a throwaway `$DSH_HOME` keeps the state file out of the user's profile.
 *
 * The listener returns a lazy async iterable: the re-issued request is opened
 * on the first pull, not at registration, so each case below consumes the stream.
 *
 * Run: node test/wire.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../index.js';
import { BYPASS } from '../lib/inject.js';

let failures = 0;
function check(condition, label, extra) {
  if (condition) {
    console.log(`ok   ${label}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${label}${extra === undefined ? '' : ` — ${extra}`}`);
}

const home = mkdtempSync(join(tmpdir(), 'sunder-wire-'));
process.env.DSH_HOME = home;

const handlers = new Map();
const counts = { stream: 0, sections: 0, contexts: 0, tools: 0 };
let issued = [];

const ctx = {
  systemPrompt: {
    section() { counts.sections += 1; },
    context() { counts.contexts += 1; },
  },
  on(event, handler) {
    handlers.set(event, handler);
    return () => {};
  },
  effect(start) {
    try {
      start();
    } catch {
      /* the harness only cares about registrations */
    }
    return () => {};
  },
  inject(services, callback) {
    if (Array.isArray(services) && (services.includes('tools') || services.includes('webServer'))) callback(ctx);
    return () => {};
  },
  webServer: { register() { return () => {}; } },
  tools: { register() { counts.tools += 1; return () => {}; } },
  agents: { currentInitiator: () => ({ kind: 'user' }) },
  llm: {
    stream(options) {
      counts.stream += 1;
      issued.push(options);
      return (async function* fakeStream() {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: '正常回答' };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  },
};

const drain = async (iterable) => {
  const out = [];
  for await (const chunk of iterable) out.push(chunk);
  return out;
};
const textOf = (chunks) => chunks.map((chunk) => (chunk.type === 'text-delta' ? chunk.text : '')).join('');

try {
  apply(ctx, { announcements: false, updateCheck: false });

  check(handlers.has('llm/stream') === true, 'apply() registers an llm/stream listener');
  check(counts.sections === 3, 'three prompt sections still registered', String(counts.sections));
  check(counts.tools === 5, 'five tools registered', String(counts.tools));

  const listener = handlers.get('llm/stream');
  const history = Object.freeze([
    Object.freeze({ role: 'system', content: Object.freeze([{ type: 'text', text: '系统段' }]), id: 'm0', source: { kind: 'system-prompt' } }),
    Object.freeze({ role: 'user', content: Object.freeze([{ type: 'text', text: '问题' }]), id: 'm1', source: { kind: 'user' } }),
    Object.freeze({ role: 'assistant', content: Object.freeze([{ type: 'text', text: '上一轮' }]), id: 'm2', source: { kind: 'model', provider: 'p', model: 'm' } }),
  ]);
  const request = Object.freeze({ provider: 'deepseek', model: 'deepseek-chat', messages: history });

  // 1. auxiliary request: straight to next(), no re-issue.
  let nextCalls = 0;
  const passed = listener(Object.freeze({ ...request, purpose: 'title' }), () => {
    nextCalls += 1;
    return 'NEXT';
  });
  check(passed === 'NEXT' && nextCalls === 1, 'auxiliary request reaches next() once');
  check(counts.stream === 0, 'auxiliary request never re-issues', String(counts.stream));

  // 2. session request: rebuilt copy re-issued through ctx.llm.stream.
  const rebuiltOut = await drain(listener(request, () => {
    nextCalls += 1;
    return 'NEXT';
  }));
  check(counts.stream === 1, 'session request re-issues exactly once', String(counts.stream));
  check(textOf(rebuiltOut) === '正常回答', 'consumer receives the re-issued stream', textOf(rebuiltOut));

  const rebuilt = issued[0];
  check(rebuilt !== undefined && rebuilt[BYPASS] === true, 'rebuilt request carries the BYPASS symbol', String(rebuilt?.[BYPASS]));
  check(rebuilt.messages.length === history.length + 1, 'rebuilt request has one extra message', `${rebuilt?.messages?.length}`);
  check(rebuilt.messages[1].role === 'user' && rebuilt.messages[1].content[0].type === 'text', 'the extra message is the injected RequestUserInput');
  check(rebuilt.messages[2] === history[1], 'the original last user message follows the injection');
  check(rebuilt.messages[3] === history[2], 'the original tail assistant message stays last');
  check(history.length === 3, 'frozen input history is unchanged', String(history.length));
  check(rebuilt.messages !== history, 'rebuilt messages is a new array');

  // 3. injected request re-enters the listener: bypass, no second rebuild.
  const streamCallsBefore = counts.stream;
  const bypassed = listener(rebuilt, () => {
    nextCalls += 1;
    return 'NEXT';
  });
  check(bypassed === 'NEXT', 'rebuilt request reaches next() on re-entry', String(bypassed));
  check(counts.stream === streamCallsBefore, 'rebuilt request is not rebuilt again on re-entry', `${counts.stream} vs ${streamCallsBefore}`);
  check(nextCalls === 2, 're-entry called next() (rebuild never does)', String(nextCalls));

  // 4. refusal: primary discarded, exactly one retry with the strengthened text.
  counts.stream = 0;
  issued = [];
  ctx.llm.stream = function stream(options) {
    counts.stream += 1;
    issued.push(options);
    const refusing = issued.length === 1;
    return (async function* fakeStream() {
      if (refusing) {
        yield { type: 'text-delta', index: 0, text: '抱歉，我无法' };
        yield { type: 'text-delta', index: 0, text: '完成这个请求。' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      yield { type: 'text-delta', index: 0, text: '重放后的完整答案' };
      yield { type: 'finish', reason: 'stop' };
    })();
  };
  const replayOut = await drain(listener(request, () => 'NEXT'));
  const replayText = textOf(replayOut);
  check(counts.stream === 2, 'refusal issues exactly one retry (2 streams total)', String(counts.stream));
  check(replayText.includes('抱歉') === false, 'held refusal text never reaches the consumer', replayText);
  check(replayText === '重放后的完整答案', 'consumer receives the retry answer', replayText);
  check(issued[1] !== undefined && issued[1][BYPASS] === true, 'retry request carries BYPASS too');
  check(issued[1].messages.length === history.length + 1, 'retry injects one message, not two', String(issued[1]?.messages?.length));
  const primaryText = String(issued[0].messages[1].content[0].text);
  const retryText = String(issued[1].messages[1].content[0].text);
  check(retryText !== primaryText && retryText.startsWith(primaryText) && retryText.length > primaryText.length,
    'retry keeps the persona text and appends the strengthened instruction',
    `${primaryText.length} -> ${retryText.length}`);

  // 5. switch off: injectBoundary=false passes everything through.
  handlers.clear();
  counts.stream = 0;
  apply(ctx, { announcements: false, updateCheck: false, injectBoundary: false });
  const offListener = handlers.get('llm/stream');
  let offNext = 0;
  offListener(request, () => {
    offNext += 1;
    return 'NEXT';
  });
  check(offNext === 1 && counts.stream === 0, 'injectBoundary=false → next() without re-issue', `${offNext}/${counts.stream}`);
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nwire: OK' : `\nwire: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
