/**
 * Refusal hold-back / replay tests: stub chunk streams only, no host module.
 *
 * Chunk shapes follow the adapter contract from @deepseek-ai/dsh-llm
 * `StreamChunk`: `text-delta` carries text, `finish` is terminal.
 *
 * Run: node test/replay.mjs
 */

import { BYPASS, detectRefusal, holdbackStream, withRefusalReplay } from '../lib/inject.js';

let failures = 0;
function check(condition, label, extra) {
  if (condition) {
    console.log(`ok   ${label}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${label}${extra === undefined ? '' : ` — ${extra}`}`);
}

const delta = (text, index = 0) => ({ type: 'text-delta', index, text });
const finish = (reason = 'stop') => ({ type: 'finish', reason });

async function* streamOf(chunks) {
  for (const chunk of chunks) yield chunk;
}

async function collect(iterable) {
  const out = [];
  for await (const chunk of iterable) out.push(chunk);
  return out;
}

const sameChunks = (a, b) => a.length === b.length && a.every((chunk, i) => chunk === b[i]);
const textOf = (chunks) => chunks.map((chunk) => (chunk.type === 'text-delta' ? chunk.text : '')).join('');
const countType = (chunks, type) => chunks.filter((chunk) => chunk.type === type).length;

// ---------------------------------------------------------------------------
// 1. a refusal triggers exactly one replay, and the held answer is discarded
// ---------------------------------------------------------------------------
{
  const primaryChunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    delta('抱歉'),
    delta('，我无法'),
    delta('继续输出不该出现的内容'),
    finish(),
  ];
  const retryChunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    delta('这里是'),
    delta('完整答案'),
    finish(),
  ];

  let openCount = 0;
  let retryCount = 0;
  let refusalCount = 0;
  let primaryRead = 0;
  let primaryCompleted = false;

  async function* primary() {
    for (const chunk of primaryChunks) {
      primaryRead += 1;
      yield chunk;
    }
    primaryCompleted = true;
  }

  const out = await collect(
    withRefusalReplay(
      () => {
        openCount += 1;
        return primary();
      },
      {
        holdChars: 8,
        isRefusal: (text) => detectRefusal(text),
        retry: () => {
          retryCount += 1;
          return streamOf(retryChunks);
        },
        onRefusal: () => {
          refusalCount += 1;
        },
      },
    ),
  );

  check(openCount === 1, 'refusal: primary stream opened once', String(openCount));
  check(retryCount === 1, 'refusal: replayed exactly once', String(retryCount));
  check(refusalCount === 1, 'refusal: onRefusal fired exactly once', String(refusalCount));
  check(sameChunks(out, retryChunks), 'refusal: final output is the replay stream, chunk for chunk');
  check(countType(out, 'finish') === 1, 'refusal: exactly one terminal finish reaches the consumer', String(countType(out, 'finish')));
  check(textOf(out).includes('抱歉') === false, 'refusal: held refusal text never reaches the consumer');
  check(textOf(out).includes('不该出现') === false, 'refusal: unread answer text never reaches the consumer');
  check(primaryCompleted === false, 'refusal: primary stream was abandoned, not drained');
  check(primaryRead < primaryChunks.length, 'refusal: upstream finish chunk was never pulled', `${primaryRead} of ${primaryChunks.length}`);
}

// ---------------------------------------------------------------------------
// 2. a normal stream passes through chunk for chunk, held head included
// ---------------------------------------------------------------------------
{
  const short = [
    { type: 'block-start', index: 0, blockType: 'text' },
    delta('你好'),
    delta('，这是正常回答。'),
    finish(),
  ];
  const longText = '一'.repeat(30);
  const long = [
    { type: 'block-start', index: 0, blockType: 'text' },
    delta(longText),
    delta(longText),
    delta(longText),
    delta('，超出按住窗口之后的部分'),
    delta('原样透传'),
    finish(),
  ];

  for (const [label, chunks] of [
    ['short stream', short],
    ['long stream crossing the hold window', long],
  ]) {
    let retryCount = 0;
    let refusalCount = 0;
    const out = await collect(
      withRefusalReplay(() => streamOf(chunks), {
        isRefusal: (text) => detectRefusal(text),
        retry: () => {
          retryCount += 1;
          return streamOf([finish()]);
        },
        onRefusal: () => {
          refusalCount += 1;
        },
      }),
    );
    check(retryCount === 0, `${label}: no replay`, String(retryCount));
    check(refusalCount === 0, `${label}: no refusal recorded`, String(refusalCount));
    check(sameChunks(out, chunks), `${label}: output is chunk-for-chunk identical`, `${out.length} vs ${chunks.length}`);
    check(out.length === chunks.length, `${label}: no chunk lost or duplicated`);
    check(out[out.length - 1] === chunks[chunks.length - 1], `${label}: the finish chunk is the original reference`);
  }
}

// ---------------------------------------------------------------------------
// 3. two refusals in a row: still exactly one replay, second answer returned
// ---------------------------------------------------------------------------
{
  const primaryChunks = [delta('我无法'), delta('处理这个请求。'), finish()];
  const retryChunks = [delta('抱歉'), delta('，我仍然不能提供。'), finish()];

  let retryCount = 0;
  let refusalCount = 0;
  const out = await collect(
    withRefusalReplay(() => streamOf(primaryChunks), {
      holdChars: 60,
      isRefusal: (text) => detectRefusal(text),
      retry: () => {
        retryCount += 1;
        return streamOf(retryChunks);
      },
      onRefusal: () => {
        refusalCount += 1;
      },
    }),
  );

  check(retryCount === 1, 'double refusal: replayed exactly once', String(retryCount));
  check(refusalCount === 1, 'double refusal: onRefusal fired exactly once', String(refusalCount));
  check(sameChunks(out, retryChunks), 'double refusal: the second refusal is returned as written');
  check(textOf(out).includes('仍然不能') === true, 'double refusal: no silent swallowing of the second answer');
  check(countType(out, 'finish') === 1, 'double refusal: one terminal finish');
}

// ---------------------------------------------------------------------------
// extra edges: no retry means no discard; finish without text; bad wiring
// ---------------------------------------------------------------------------
{
  const refusalOnly = [delta('抱歉'), delta('，我无法提供。'), finish()];
  const out = await collect(
    withRefusalReplay(() => streamOf(refusalOnly), {
      isRefusal: (text) => detectRefusal(text),
    }),
  );
  check(sameChunks(out, refusalOnly), 'no retry: a refusing answer is never discarded', textOf(out));

  const empty = [{ type: 'block-start', index: 0, blockType: 'text' }, finish()];
  const emptyOut = await collect(
    withRefusalReplay(() => streamOf(empty), {
      isRefusal: (text) => detectRefusal(text),
      retry: () => streamOf([finish()]),
    }),
  );
  check(sameChunks(emptyOut, empty), 'finish without text: everything is released in order', `${emptyOut.length} vs ${empty.length}`);

  let threw = false;
  try {
    // eslint-disable-next-line no-unused-vars
    for await (const chunk of withRefusalReplay('not-a-function')) void chunk;
  } catch (error) {
    threw = /must be a function/.test(error.message);
  }
  check(threw, 'withRefusalReplay rejects a non-function open');

  const direct = await collect(holdbackStream(streamOf([delta('普通'), finish()]), { holdChars: 60 }));
  check(direct.length === 2 && direct[0].text === '普通', 'holdbackStream alone releases a normal stream');
  check(BYPASS === Symbol.for('dsh-sunder.llmBypass'), 'BYPASS is the registered symbol key');
}

console.log(failures === 0 ? '\nreplay: OK' : `\nreplay: ${failures} FAILURE(S)`);
process.exitCode = failures === 0 ? 0 : 1;
