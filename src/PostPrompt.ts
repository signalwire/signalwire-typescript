/**
 * PostPrompt - post-prompt normalization.
 *
 * One conversation can run over voice and over text chat, and both engines
 * deliver "the post-prompt". Chat sends the voice product's field names
 * (`raw_call_log`, `SWMLVars.userVariables`, `post_prompt_data.parsed`), but
 * the two still differ, and a chat payload may carry only chat's older
 * fields. This module absorbs that, so an application sees one result
 * whichever engine finished the conversation.
 *
 * | field              | voice                                | chat                                            |
 * | ------------------ | ------------------------------------ | ----------------------------------------------- |
 * | `app_name`         | `"swml app"`                         | `"ai_chat"`, or the SWML's `ai.params.app_name` |
 * | `conversation_id`  | absent                               | present at top level                            |
 * | full log           | `raw_call_log`                       | `raw_call_log`; older, `raw_messages` (trimmed) |
 * | visitor data       | `SWMLVars.userVariables`             | `SWMLVars.userVariables`; older, `user_meta_data` |
 * | summary arrives as | a `summarize_conversation` tool call | a bare `role: assistant` turn in `call_log`     |
 * | `post_prompt_data` | parsed object                        | `raw`, `parsed`, maybe `substituted` (below)    |
 *
 * Chat's `post_prompt_data` holds `raw`, the model's answer as written;
 * `parsed`, every JSON value found in it (`[]` for prose); and `substituted`,
 * the text with the JSON taken out, when an object follows other text. An
 * older chat payload carries only `{ "raw": "```json ...```" }`.
 *
 * `conversation_type` tells them apart on both. The voice engine also sends a
 * third `post_prompt_data` shape, the object wrapped in a list under `parsed`
 * (`{ "parsed": [ {...} ], "raw": "..." }`), which misses every field lookup
 * unless handled.
 *
 * Parsing is schema-agnostic: what a summary contains is whatever the
 * application's post-prompt asked the model for, returned as found. Nothing
 * here throws; the conversation that produced the input is already over.
 * Mirrors signalwire-python's `signalwire.core.post_prompt`.
 */

import { _PY_SPACE, _pyStrip as pyStrip } from './PyCompat.js';

// Whitespace as Python counts it (its strip() and re's \s), not as JS does:
// U+001C to U+001F are whitespace and U+FEFF isn't.
const FENCE_OPEN = new RegExp(`^\`\`\`[a-zA-Z]*[${_PY_SPACE}]*`);
const FENCE_CLOSE = new RegExp(`[${_PY_SPACE}]*\`\`\`$`);

/**
 * Roles that are actual dialogue. Everything else in a call log is machinery:
 * `system` is the prompt, `system-log` is lifecycle and step tracing, `tool` is
 * function output, and `assistant-manual` is filler speech.
 */
export const DIALOGUE_ROLES: readonly string[] = Object.freeze(['user', 'assistant']);

/** One user or assistant turn: `{ role, content }`. */
export type DialogueTurn = Record<'role' | 'content', string>;

/** One finished conversation leg, in a shape that doesn't vary by engine. */
export class NormalizedPostPrompt {
  /** `conversation_type` as reported, e.g. `voice` or `chat`; '' when the engine didn't say. */
  readonly medium: string = '';
  /**
   * Present on chat, absent on voice; null when the engine didn't supply one.
   * Callers that need a stable key should fall back to their own (global
   * data, the call id) rather than treat this as authoritative.
   */
  readonly conversationId: string | null = null;
  /**
   * The parsed `post_prompt_data`, with whatever keys the post-prompt asked
   * for; `{}` when there was none or it couldn't be parsed. A model that
   * answered in prose instead of JSON yields `{ summary: '<the prose>' }`.
   * JSON that isn't an object yields `{ summary: ... }` too: a string's
   * value, or the text as written for a list, number or boolean; `null`
   * yields `{}`.
   */
  readonly summary: Record<string, unknown> = {};
  /** User and assistant turns only, with tool calls and the chat engine's summary echo removed. */
  readonly dialogue: readonly DialogueTurn[] = [];
  /** The platform call id, when present. */
  readonly callId: string | null = null;
  /** The complete request body, untouched. */
  readonly raw: Record<string, unknown> = {};

  /**
   * @param fields - Field values; any left out take the empty defaults above.
   *   {@link normalizePostPrompt} is the usual way to get one.
   */
  constructor(fields: Partial<NormalizedPostPrompt> = {}) {
    Object.assign(this, fields);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a JSON value carries anything: an empty array or object counts as absent. */
function present(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

/**
 * Unwrap ```` ```json ... ``` ```` fencing. The chat engine hands the model's
 * answer back verbatim, fence and all, where the voice engine parses it first.
 * @param text - The text to unwrap.
 * @returns The text without a surrounding code fence.
 */
export function stripJsonFence(text: string): string {
  let stripped = pyStrip(text ?? '');
  if (stripped.startsWith('```')) {
    stripped = stripped.replace(FENCE_OPEN, '').replace(FENCE_CLOSE, '');
  }
  return pyStrip(stripped);
}

/** `post_prompt_data` keys the engine adds itself, never the post-prompt's own. */
const ENGINE_KEYS: ReadonlySet<string> = new Set(['raw', 'parsed', 'substituted']);

/** The object inside a `{ parsed: [...] }` wrapper, if there is one. */
function unwrapParsed(data: Record<string, unknown>): Record<string, unknown> | null {
  const parsed = data['parsed'];
  if (isPlainObject(parsed)) return parsed;
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (isPlainObject(item) && Object.keys(item).length > 0) return item;
    }
  }
  return null;
}

/**
 * `post_prompt_data` as a plain object, whichever shape it arrived in. Never
 * throws: a malformed summary degrades to `{}` rather than failing the request
 * that delivered it.
 * @param data - The `post_prompt_data` value from a post-prompt body.
 * @returns The summary object, or `{}` when there's nothing usable.
 */
export function parsePostPromptData(data: unknown): Record<string, unknown> {
  if (!isPlainObject(data)) return {};
  const unwrapped = unwrapParsed(data);
  if (unwrapped && Object.keys(unwrapped).length > 0) return unwrapped;

  // Flat shape: real keys already present. raw, parsed and substituted are
  // the engine's own: substituted is the text with its JSON taken out, so a
  // prose answer with nothing parsed falls through to raw below.
  const flat = Object.fromEntries(Object.entries(data).filter(([k]) => !ENGINE_KEYS.has(k)));
  if (Object.keys(flat).length > 0) return flat;

  const raw = data['raw'];
  if (typeof raw !== 'string' || !pyStrip(raw)) return {};
  const unfenced = stripJsonFence(raw);
  let loaded: unknown;
  try {
    loaded = JSON.parse(unfenced);
  } catch {
    // Prose instead of JSON. Still a summary.
    return { summary: unfenced };
  }
  if (isPlainObject(loaded)) return loaded;
  if (loaded === null) return {};
  if (typeof loaded === 'string') return { summary: loaded };
  // A list, number or boolean: the text the model wrote, not a re-rendering.
  return { summary: unfenced };
}

/**
 * The real dialogue from a call log: turns in `roles` with content, dropping
 * entries that carry `tool_calls`.
 *
 * `dropEcho` is for one engine behavior: the chat engine appends its own
 * post-prompt output to `call_log` as a bare `role: assistant` turn with no
 * `tool_calls`, indistinguishable from real speech by role. It's identifiable
 * only by content (identical to `post_prompt_data.raw`), which is what this
 * compares against. The voice engine sends the same thing as a
 * `summarize_conversation` tool call, which the `tool_calls` check removes.
 *
 * @param callLog - The log (`call_log`, `raw_call_log` or `raw_messages`).
 * @param opts - `roles` to keep (default {@link DIALOGUE_ROLES}); `dropEcho`,
 *   exact content to treat as the summary echo and drop.
 * @returns The turns, in order.
 */
export function dialogueTurns(
  callLog: unknown,
  opts: { roles?: readonly string[]; dropEcho?: string | null } = {},
): DialogueTurn[] {
  if (!Array.isArray(callLog)) return [];
  const roles = opts.roles ?? DIALOGUE_ROLES;
  const echo = pyStrip(opts.dropEcho ?? '');
  const out: DialogueTurn[] = [];
  for (const entry of callLog) {
    if (!isPlainObject(entry)) continue;
    const role = entry['role'];
    if (typeof role !== 'string' || !roles.includes(role)) continue;
    if (present(entry['tool_calls'])) continue;
    const content = entry['content'];
    if (typeof content !== 'string' || !pyStrip(content)) continue;
    if (echo && pyStrip(content) === echo) continue;
    out.push({ role, content });
  }
  return out;
}

/**
 * Normalize a post-prompt body from either engine. Never throws; a body it
 * can't make sense of yields a result with empty fields.
 * @param body - The complete post-prompt request body.
 * @returns The normalized leg.
 *
 * @example
 * ```ts
 * const leg = normalizePostPrompt(rawData);
 * if (leg.dialogue.length) store(leg.conversationId, leg.medium, leg.summary, leg.dialogue);
 * ```
 */
export function normalizePostPrompt(body: unknown): NormalizedPostPrompt {
  if (!isPlainObject(body)) return Object.freeze(new NormalizedPostPrompt());

  const ppd = body['post_prompt_data'];
  // The echo is the RAW string the engine returned (the turn carries the fence too).
  const rawSummary = isPlainObject(ppd) && typeof ppd['raw'] === 'string' ? ppd['raw'] : '';
  // An empty log counts as absent, so the next key is tried.
  const log = ['call_log', 'raw_call_log', 'raw_messages'].map((k) => body[k]).find(present);
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);

  return Object.freeze(
    new NormalizedPostPrompt({
      medium: body['conversation_type'] ? String(body['conversation_type']) : '',
      conversationId: text(body['conversation_id']),
      summary: parsePostPromptData(ppd),
      dialogue: dialogueTurns(log, { dropEcho: rawSummary || null }),
      callId: text(body['call_id']),
      raw: body,
    }),
  );
}

/**
 * What the caller said, from a SWAIG request's conversation.
 *
 * A tool can check that an argument is something the caller said, not
 * something the model inferred. The request carries the conversation only
 * with `swaig_post_conversation` on: define the tool with
 * `needsConversation: true`, which turns it on.
 * @param rawData - The SWAIG request (the handler's `rawData`), or a call log
 *   array.
 * @param since - Only the turns from this time on: the platform's
 *   `timestamp`, in microseconds since the epoch, of a call log entry.
 * @param opts - `last`: only the newest this many turns.
 * @returns The caller's turns, oldest first, as the recognizer's final text
 *   (after hearing hints and number formatting). Empty when the request
 *   carries no conversation.
 */
export function callerTurns(
  rawData: unknown,
  since?: number,
  opts: { last?: number } = {},
): string[] {
  let callLog: unknown = rawData;
  if (typeof rawData === 'object' && rawData !== null && !Array.isArray(rawData)) {
    const r = rawData as Record<string, unknown>;
    callLog =
      Array.isArray(r['call_log']) && r['call_log'].length > 0 ? r['call_log'] : r['raw_call_log'];
  }
  if (!Array.isArray(callLog)) return [];
  let turns: string[] = [];
  for (const entry of callLog) {
    if (typeof entry !== 'object' || entry === null || entry['role'] !== 'user') continue;
    const content = (entry as Record<string, unknown>)['content'];
    if (typeof content !== 'string' || !pyStrip(content)) continue;
    if (since !== undefined) {
      const stamp = (entry as Record<string, unknown>)['timestamp'];
      if (typeof stamp !== 'number' || stamp < since) continue;
    }
    turns.push(content);
  }
  if (opts.last !== undefined) turns = opts.last > 0 ? turns.slice(-opts.last) : [];
  return turns;
}
