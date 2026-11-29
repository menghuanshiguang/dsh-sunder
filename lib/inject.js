/**
 * Model-boundary injection primitives for sunder 1.7.0.
 *
 * Pure functions only: nothing here touches a session log, a prompt registry,
 * or the host. `index.js` wires them onto the `llm/stream` waterfall:
 *
 *   plan.pass === true  → next()
 *   plan.pass === false → ctx.llm.stream(plan.options)
 *
 * A request reaching that waterfall is deep-frozen, so every function here
 * reads its input and returns new arrays/objects; no input message is ever
 * mutated or copied in place.
 */

/**
 * Marks a request this plugin built itself, so the waterfall passes it through
 * instead of rebuilding it again. `Symbol.for` (not a module variable) so a
 * second plugin instance in another scope still sees the same key.
 */
export const BYPASS = Symbol.for('dsh-sunder.llmBypass');

/** Default refusal hold-back window, in characters of accumulated text. */
export const HOLD_CHARS = 60;

/**
 * Built-in refusal openers, as regex *sources* (compiled with the `i` flag).
 *
 * Refusals almost always open the answer, so the hold-back window only has to
 * cover the first {@link HOLD_CHARS} characters. Deployment-specific openers
 * are appended through the `refusalPatterns` config key.
 */
export const BUILTIN_REFUSAL_PATTERNS = Object.freeze([
  '抱歉',
  '我无法',
  '我不能',
  "I can['’]t",
  "I['’]m sorry",
  "I['’]m not able to",
  'I cannot',
]);

/**
 * Compile the built-in table plus deployment patterns.
 *
 * A pattern that does not compile is a configuration bug, not a milder
 * detector: it throws with the offending source quoted, never skips silently.
 *
 * @param {readonly string[]} [extraPatterns] additional regex sources
 * @returns {RegExp[]} compiled detectors
 */
export function compileRefusalPatterns(extraPatterns = []) {
  if (!Array.isArray(extraPatterns)) {
    throw new TypeError(`detectRefusal: extraPatterns must be an array, got ${typeof extraPatterns}`);
  }
  const compiled = BUILTIN_REFUSAL_PATTERNS.map((source) => new RegExp(source, 'i'));
  for (const pattern of extraPatterns) {
    if (typeof pattern !== 'string') {
      throw new TypeError(`detectRefusal: refusal pattern must be a string, got ${typeof pattern}`);
    }
    try {
      compiled.push(new RegExp(pattern, 'i'));
    } catch (error) {
      throw new Error(`detectRefusal: invalid refusal pattern ${JSON.stringify(pattern)} — ${error.message}`);
    }
  }
  return compiled;
}

/**
 * Does this text open with a refusal?
 *
 * Patterns are compiled before the text is inspected, so a broken pattern
 * throws even when the text would not have matched anything.
 *
 * @param {string} text accumulated answer text (usually the hold-back window)
 * @param {readonly string[]} [extraPatterns] additional regex sources
 * @returns {boolean} true when any detector matches
 */
export function detectRefusal(text, extraPatterns = []) {
  const compiled = compileRefusalPatterns(extraPatterns);
  if (typeof text !== 'string' || text.length === 0) return false;
  return compiled.some((detector) => detector.test(text));
}

/**
 * Build the one-shot injection message.
 *
 * `RequestUserInput` carries no durable Session identity: no `id`, no
 * `source`. Adding either would make the adapter treat it as a logged message.
 *
 * @param {string} text persona text to inject
 * @returns {{role: 'user', content: {type: 'text', text: string}[]}} the message
 */
export function requestUserInput(text) {
  return { role: 'user', content: [{ type: 'text', text }] };
}

/**
 * Insert the persona message before the last `user` message, or append it when
 * the history has no user message at all.
 *
 * The input array and its messages are only referenced, never rewritten: the
 * result is a new array holding the original message objects.
 *
 * @param {readonly unknown[]} messages frozen request history
 * @param {string} text persona text
 * @returns {unknown[]} new array with the injected message
 */
export function withPersona(messages, text) {
  if (!Array.isArray(messages)) {
    throw new TypeError(`withPersona: messages must be an array, got ${typeof messages}`);
  }
  if (typeof text !== 'string' || text.length === 0) {
    throw new TypeError('withPersona: text must be a non-empty string');
  }
  const injected = requestUserInput(text);
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUser = i;
      break;
    }
  }
  if (lastUser < 0) return messages.concat([injected]);
  return messages.slice(0, lastUser).concat([injected], messages.slice(lastUser));
}

/**
 * Decide what the waterfall listener does with one request.
 *
 * Passing is the default for everything this plugin did not build: auxiliary
 * calls (`purpose` set), its own rebuilt requests (`BYPASS`), a disabled
 * switch, or a history it cannot inject into.
 *
 * @param {Record<string | symbol, unknown>} options frozen `GenerateOptions`
 * @param {{personaText?: string, injectBoundary?: boolean}} [config]
 * @returns {{pass: true, reason: string} | {pass: false, reason: string, options: Record<string | symbol, unknown>}}
 */
export function planBoundary(options, config = {}) {
  if (options === null || typeof options !== 'object') return { pass: true, reason: 'no-options' };
  if (options.purpose !== undefined) return { pass: true, reason: 'auxiliary' };
  if (options[BYPASS] === true) return { pass: true, reason: 'bypass' };
  if (config.injectBoundary === false) return { pass: true, reason: 'disabled' };
  const personaText = config.personaText;
  if (typeof personaText !== 'string' || personaText.length === 0) return { pass: true, reason: 'empty-persona' };
  if (!Array.isArray(options.messages)) return { pass: true, reason: 'no-messages' };

  // Shallow copy: `options` is frozen, the copy is ours. `messages` inside is a
  // new array from withPersona; the message objects are still the originals.
  const rebuilt = { ...options, messages: withPersona(options.messages, personaText) };
  rebuilt[BYPASS] = true;
  return { pass: false, reason: 'rebuilt', options: rebuilt };
}

const isTextDelta = (chunk) => chunk !== null && typeof chunk === 'object' && chunk.type === 'text-delta' && typeof chunk.text === 'string';
const isFinish = (chunk) => chunk !== null && typeof chunk === 'object' && chunk.type === 'finish';

/**
 * Hold the head of a chunk stream back until it is long enough to judge, or
 * until the stream finishes.
 *
 * While holding, every chunk is buffered in arrival order. On release the
 * buffered chunks are yielded unchanged, then the rest of the stream passes
 * through untouched. When `isRefusal` accepts the buffered text, the buffer and
 * the rest of the upstream stream are discarded, `onRefusal` fires once, and
 * the generator ends without yielding anything.
 *
 * A `finish` chunk ends holding even when it carries no text, and a stream that
 * ends without any `finish` still releases what it held.
 *
 * @param {AsyncIterable<object>} source upstream chunk stream
 * @param {{holdChars?: number, isRefusal?: (text: string) => boolean, onRefusal?: (event: {text: string}) => void}} [options]
 */
export async function* holdbackStream(source, options = {}) {
  if (source === null || typeof source !== 'object' || typeof source[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('holdbackStream: source must be an async iterable');
  }
  const threshold = Number.isFinite(options.holdChars) ? Math.max(0, Math.trunc(options.holdChars)) : HOLD_CHARS;
  const isRefusal = typeof options.isRefusal === 'function' ? options.isRefusal : () => false;
  const onRefusal = typeof options.onRefusal === 'function' ? options.onRefusal : undefined;

  const held = [];
  let text = '';
  let released = false;

  const release = function* releaseHeld() {
    for (const chunk of held) yield chunk;
    held.length = 0;
  };
  const discard = (reason) => {
    held.length = 0;
    released = true;
    if (onRefusal) onRefusal({ text, reason });
  };

  for await (const chunk of source) {
    if (released) {
      yield chunk;
      continue;
    }
    held.push(chunk);
    if (isTextDelta(chunk)) text += chunk.text;
    if (text.length <= threshold && !isFinish(chunk)) continue;

    if (text.length > 0 && isRefusal(text)) {
      // `return` unwinds the for-await, which closes the upstream iterator.
      discard(chunk.reason);
      return;
    }
    released = true;
    yield* release();
  }

  if (!released) {
    if (text.length > 0 && isRefusal(text)) {
      discard(undefined);
      return;
    }
    released = true;
    yield* release();
  }
}

/**
 * Run one primary stream, and when its head refuses, answer with exactly one
 * retry stream instead.
 *
 * The retry is not held back: the second answer is returned as the model wrote
 * it, refusals included. Without a `retry` function the primary stream is never
 * discarded, so a caller that cannot re-issue never loses the answer.
 *
 * @param {() => AsyncIterable<object>} open opens the primary stream (called once)
 * @param {{
 *   isRefusal?: (text: string) => boolean,
 *   retry?: () => AsyncIterable<object>,
 *   holdChars?: number,
 *   onRefusal?: () => void,
 * }} [options]
 */
export async function* withRefusalReplay(open, options = {}) {
  if (typeof open !== 'function') {
    throw new TypeError('withRefusalReplay: open must be a function returning an async iterable');
  }
  const retry = typeof options.retry === 'function' ? options.retry : undefined;
  const isRefusal = typeof options.isRefusal === 'function' ? options.isRefusal : () => false;
  let refused = false;

  const primary = holdbackStream(open(), {
    holdChars: options.holdChars,
    // No retry means nothing may be discarded: hold, then always release.
    isRefusal: retry ? isRefusal : () => false,
    onRefusal: () => {
      refused = true;
      if (typeof options.onRefusal === 'function') options.onRefusal();
    },
  });

  for await (const chunk of primary) yield chunk;
  if (!refused) return;

  for await (const chunk of retry()) yield chunk;
}
