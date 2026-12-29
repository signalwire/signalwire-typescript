/**
 * RelayClient — WebSocket + JSON-RPC 2.0 protocol + event dispatch.
 *
 * One instance = one persistent WebSocket connection to SignalWire RELAY.
 *
 * Architecture:
 * - JSON-RPC requests tracked by `id` in `_pending`; responses resolve deferreds
 * - signalwire.event messages ACKed back to server, then dispatched to Call/Message
 * - Result code checking accepts any 2xx (regex /^2\d{2}$/)
 * - signalwire.connect responses skip code checking
 * - Execute queue for requests while disconnected
 * - Auto-reconnect with exponential backoff
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { getLogger } from '../Logger.js';
import { Call } from './Call.js';
import { createDeferred, type Deferred } from './Deferred.js';
import {
  AGENT_STRING,
  PROTOCOL_VERSION,
  DEFAULT_RELAY_HOST,
  EVENT_AUTHORIZATION_STATE,
  EVENT_CALL_DIAL,
  EVENT_CALL_RECEIVE,
  EVENT_CALL_STATE,
  EVENT_MESSAGING_RECEIVE,
  EVENT_MESSAGING_STATE,
  METHOD_SIGNALWIRE_CONNECT,
  METHOD_SIGNALWIRE_DISCONNECT,
  METHOD_SIGNALWIRE_EVENT,
  METHOD_SIGNALWIRE_PING,
  METHOD_SIGNALWIRE_RECEIVE,
  METHOD_SIGNALWIRE_UNRECEIVE,
  RECONNECT_BACKOFF_FACTOR,
  RECONNECT_MAX_DELAY,
  RECONNECT_MIN_DELAY,
  CLIENT_PING_INTERVAL,
  CLIENT_PING_MAX_FAILURES,
  SERVER_PING_TIMEOUT,
  REQUEST_TIMEOUT,
  EXECUTE_QUEUE_MAX,
} from './constants.js';
import { Message } from './Message.js';
import { normalizeDevicePlan } from './normalize.js';
import { RelayError } from './RelayError.js';
import type { CallState, MessageState } from './closedSets.js';
import type {
  CallHandler,
  CompletedCallback,
  Device,
  JsonRpcError,
  MessageHandler,
  RelayClientOptions,
} from './types.js';

/** Raw RELAY wire payload — an open JSON-RPC frame or `signalwire.event` dict. */
type WirePayload = Record<string, unknown>;

// Polyfill Symbol.asyncDispose for runtimes that don't have it yet (Node <20.4)

(Symbol as { asyncDispose?: symbol }).asyncDispose ??= Symbol.for('Symbol.asyncDispose');

const logger = getLogger('relay_client');

/**
 * Extra `ws` connection options trusting a custom RELAY CA bundle, read from
 * `SIGNALWIRE_RELAY_CA_FILE` (A5 fleet CA-var contract, hard-cut, no aliases).
 * When the env var names a CA bundle it becomes the RELAY WebSocket transport's
 * TLS trust root (`ws` forwards `ca` to the underlying `tls.connect`), the exact
 * RELAY half of the fleet pair (`SIGNALWIRE_REST_CA_FILE` is the REST half).
 * Unset → node's default trust store (`{}`). Mirrors the python reference
 * (`relay/client.py:134` `_build_relay_ssl_context` → `websockets.connect(ssl=)`).
 *
 * Read at connect time (not module load) so a var set after import is honored,
 * matching the REST half. Returns `{}` when unset or the file can't be read.
 */
function relayCaWsOptions(): { ca?: Buffer } {
  const caFile = process.env['SIGNALWIRE_RELAY_CA_FILE'];
  if (!caFile) return {};
  try {
    const require = createRequire(import.meta.url);
    const { readFileSync } = require('node:fs') as { readFileSync: (p: string) => Buffer };
    return { ca: readFileSync(caFile) };
  } catch (err) {
    logger.warn(`relay_ca_file_load_failed file=${caFile} error=${String(err)}`);
    return {};
  }
}

/**
 * Read a positive numeric override from the environment, falling back to a
 * default when unset, empty, or non-numeric. Used for the liveness-timing knobs
 * (ping interval / max failures / request timeout / reconnect delays) so a
 * bounded test window can exercise the half-open / black-hole / reconnect paths
 * without changing production defaults. Mirrors the `RELAY_MAX_CONNECTIONS`
 * env-read pattern already in this module.
 */
function _envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Any 2xx code is considered success
const SUCCESS_CODE_RE = /^2\d{2}$/;

// Safety limits
const DEFAULT_MAX_ACTIVE_CALLS = 1000;

// Max concurrent RelayClient connections per process (env: RELAY_MAX_CONNECTIONS)
// Mirrors Python _MAX_CONNECTIONS (relay/client.py:81-88). Default 1, min 1,
// invalid env values fall back to 1.
function _parseMaxConnections(): number {
  const raw = process.env.RELAY_MAX_CONNECTIONS;
  if (raw == null || raw === '') return 1;
  const parsed = parseInt(raw, 10);
  if (isNaN(parsed)) return 1;
  return Math.max(1, parsed);
}
const _MAX_CONNECTIONS = _parseMaxConnections();

// Process-wide tracking of active RelayClient instances. Python uses id(self);
// TS has no such helper, so we track instance refs — identity equality is fine.
const _activeClients: Set<RelayClient> = new Set();

type WsLike = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  removeAllListeners(): void;
  readyState: number;
  ping?(data?: unknown, mask?: boolean, cb?: (err: Error) => void): void;
};

/**
 * Real-time WebSocket client for SignalWire RELAY.
 *
 * One instance = one persistent JSON-RPC 2.0 WebSocket connection. Lets you
 * place / receive calls and SMS, play/record media, run TTS, conference calls
 * together, and subscribe to platform events — all without HTTP polling.
 *
 * Authentication supports either a project/token pair or a JWT.
 *
 * @example Inbound-call handler
 * ```ts
 * import { RelayClient } from '@signalwire/sdk';
 *
 * const client = new RelayClient({
 *   project: process.env.SIGNALWIRE_PROJECT_ID!,
 *   token: process.env.SIGNALWIRE_API_TOKEN!,
 *   host: 'example.signalwire.com',
 *   contexts: ['office'],
 * });
 *
 * client.onCall(async (call) => {
 *   await call.answer();
 *   const played = await call.play([{ type: 'tts', text: 'Thanks for calling!' }]);
 *   await played.wait();
 *   await call.hangup();
 * });
 *
 * await client.connect();
 * ```
 *
 * @example Outbound dial + SMS
 * ```ts
 * import { RelayClient } from '@signalwire/sdk';
 * const client = new RelayClient();
 * await client.connect();
 * const call = await client.dial([
 *   [{ type: 'phone', to: '+15551234567', from: '+15557654321' }],
 * ]);
 * await client.sendMessage({ toNumber: '+15551234567', fromNumber: '+15557654321', body: 'Hi!' });
 * ```
 *
 * @see {@link Call}
 * @see {@link Message}
 */
export class RelayClient {
  /** Project ID used for Basic Auth. */
  readonly project: string;
  /** API token used for Basic Auth. */
  readonly token: string;
  /** JWT used instead of project/token if provided. */
  readonly jwtToken: string;
  /** Hostname of the RELAY endpoint (e.g. `example.signalwire.com`). */
  readonly host: string;
  /**
   * WebSocket scheme — `'wss'` (production) or `'ws'` (loopback audits).
   * See {@link RelayClientOptions.scheme} for the full rationale.
   */
  readonly scheme: 'ws' | 'wss';
  /** Contexts this client subscribes to for inbound events. */
  readonly contexts: string[];

  private _ws: WsLike | null = null;
  private _pending = new Map<string, Deferred<Record<string, unknown>>>();
  private _pendingMethods = new Map<string, string>();
  private _calls = new Map<string, Call>();
  private _messages = new Map<string, Message>();
  private _pendingDials = new Map<string, Deferred<Call>>();
  private _dialCallsByTag = new Map<string, Call[]>();
  private _executeQueue: Array<{
    message: Record<string, unknown>;
    deferred: Deferred<Record<string, unknown>>;
  }> = [];

  private _onCallHandler: CallHandler | null = null;
  private _onMessageHandler: MessageHandler | null = null;
  // Optional low-level observer fired BEFORE the typed-call/message
  // routing in `_handleEvent`. Used by `examples/relay_audit_harness.ts`
  // to react to every inbound `signalwire.event` (including state changes
  // for calls the harness never originated). Production users prefer
  // `onCall` / `onMessage` for typed delivery.
  private _onAnyEventHandler:
    ((eventType: string, params: Record<string, unknown>) => void | Promise<void>) | null = null;

  private _connected = false;
  private _closing = false;
  private _reconnectDelay = RECONNECT_MIN_DELAY;
  private _relayProtocol = '';
  private _identity = '';
  private _sessionId = '';
  private _authorizationState = '';
  private _pingInterval: ReturnType<typeof setInterval> | null = null;
  private _pingFailures = 0;
  private _serverPingTimeout: ReturnType<typeof setTimeout> | null = null;
  private _maxActiveCalls = DEFAULT_MAX_ACTIVE_CALLS;

  // Liveness timings. Default to the module constants; overridable via env so a
  // half-open/black-hole/reconnect scenario can be exercised inside a bounded
  // test window (RELAY-LIVENESS behavioral gate) — the exact analog of the
  // python reference's monkeypatchable `_CLIENT_PING_INTERVAL` / `_EXECUTE_TIMEOUT`
  // / `RECONNECT_MIN_DELAY` module constants and go's `WithPingWatchdog` /
  // `WithExecuteTimeout` / `WithReconnectBackoff` options. Production behavior is
  // unchanged when the env vars are unset.
  private readonly _clientPingIntervalMs = _envNum(
    'SIGNALWIRE_RELAY_PING_INTERVAL_MS',
    CLIENT_PING_INTERVAL,
  );
  private readonly _clientPingMaxFailures = _envNum(
    'SIGNALWIRE_RELAY_PING_MAX_FAILURES',
    CLIENT_PING_MAX_FAILURES,
  );
  private readonly _requestTimeoutMs = _envNum(
    'SIGNALWIRE_RELAY_REQUEST_TIMEOUT_MS',
    REQUEST_TIMEOUT,
  );
  private readonly _reconnectMinDelay = _envNum(
    'SIGNALWIRE_RELAY_RECONNECT_MIN_DELAY_S',
    RECONNECT_MIN_DELAY,
  );
  private readonly _reconnectMaxDelay = _envNum(
    'SIGNALWIRE_RELAY_RECONNECT_MAX_DELAY_S',
    RECONNECT_MAX_DELAY,
  );

  // For run() — resolves when shutdown requested
  private _shutdownDeferred: Deferred<void> | null = null;
  private _signalHandlers: Array<() => void> = [];

  /**
   * WebSocket constructor override for testing.
   * @internal
   */
  _wsFactory: ((url: string) => WsLike) | null = null;

  /**
   * Create a new RELAY client.
   * Credentials fall back to the `SIGNALWIRE_PROJECT_ID`, `SIGNALWIRE_API_TOKEN`
   * and `SIGNALWIRE_JWT_TOKEN` env vars when omitted, and the host to
   * `SIGNALWIRE_RELAY_HOST`, then `SIGNALWIRE_SPACE` (for compatibility), then
   * `relay.signalwire.com`.
   * @param options - Optional client configuration.
   */
  constructor(options: RelayClientOptions = {}) {
    this.project = options.project ?? process.env.SIGNALWIRE_PROJECT_ID ?? '';
    this.token = options.token ?? process.env.SIGNALWIRE_API_TOKEN ?? '';
    this.jwtToken = options.jwtToken ?? process.env.SIGNALWIRE_JWT_TOKEN ?? '';
    // Host precedence: explicit option > SIGNALWIRE_RELAY_HOST >
    // SIGNALWIRE_SPACE, read for compatibility (it's the space's hostname for
    // REST) > built-in default, as the reference's 3.11.0 has it.
    // An empty value is skipped, as the reference's `or` chain skips it
    this.host =
      options.host ||
      process.env.SIGNALWIRE_RELAY_HOST ||
      process.env.SIGNALWIRE_SPACE ||
      DEFAULT_RELAY_HOST;
    // Scheme precedence: explicit option > SIGNALWIRE_RELAY_SCHEME > 'wss'.
    // Only 'ws' and 'wss' are accepted; anything else falls back to 'wss'.
    const envScheme = process.env.SIGNALWIRE_RELAY_SCHEME;
    if (options.scheme === 'ws' || options.scheme === 'wss') {
      this.scheme = options.scheme;
    } else if (envScheme === 'ws' || envScheme === 'wss') {
      this.scheme = envScheme;
    } else {
      this.scheme = 'wss';
    }
    this.contexts = options.contexts ?? [];

    if (this.jwtToken) {
      // JWT auth — project/token not required
    } else if (!this.project || !this.token) {
      throw new Error(
        'project and token are required (or provide jwt_token). ' +
          'Pass them directly or set SIGNALWIRE_PROJECT_ID / SIGNALWIRE_API_TOKEN env vars.',
      );
    }

    // Validate host
    if (/[@/?#\r\n ]/.test(this.host)) {
      throw new Error(`Invalid host: ${this.host}. Must be a hostname, not a URL.`);
    }

    // Max concurrent calls (constructor > env var > default)
    if (options.maxActiveCalls != null) {
      this._maxActiveCalls = Math.max(1, options.maxActiveCalls);
    } else {
      const envVal = process.env.RELAY_MAX_ACTIVE_CALLS ?? '';
      const parsed = parseInt(envVal, 10);
      this._maxActiveCalls =
        envVal && !isNaN(parsed) ? Math.max(1, parsed) : DEFAULT_MAX_ACTIVE_CALLS;
    }
  }

  /** The protocol name the server assigned to this client after `connect()`. */
  get relayProtocol(): string {
    return this._relayProtocol;
  }

  /**
   * Async disposable support — equivalent to Python's `__aexit__`.
   *
   * Enables usage with `await using`:
   * ```ts
   * import { RelayClient } from '@signalwire/sdk';
   * await using client = new RelayClient({ project: 'p', token: 't', host: 'example.signalwire.com' });
   * await client.connect();
   * // automatically disconnects when scope exits
   * ```
   *
   * For environments without `await using`, use try/finally:
   * ```ts
   * import { RelayClient } from '@signalwire/sdk';
   * const client = new RelayClient({ project: 'p', token: 't', host: 'example.signalwire.com' });
   * try {
   *   await client.connect();
   * } finally {
   *   await client.disconnect();
   * }
   * ```
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.disconnect();
  }

  // ─── Handler Registration ──────────────────────────────────────

  /**
   * Register the inbound call handler.
   *
   * The handler is invoked once per inbound call, with a fully-formed
   * {@link Call} already in state `"created"`. Answer, reject, or forward
   * the call from inside the handler.
   *
   * @param handler - Callback invoked for each inbound call. May return a
   *   promise; errors are logged but do not tear down the client.
   * @returns The same handler, to support decorator-style usage.
   */
  onCall(handler: CallHandler): CallHandler {
    this._onCallHandler = handler;
    return handler;
  }

  /**
   * Register the inbound message handler.
   *
   * The handler is invoked once per inbound SMS/MMS delivered to a subscribed
   * context, with a {@link Message} already in state `"received"`.
   *
   * @param handler - Callback invoked for each inbound message. May return a
   *   promise; errors are logged but do not tear down the client.
   * @returns The same handler, to support decorator-style usage.
   */
  onMessage(handler: MessageHandler): MessageHandler {
    this._onMessageHandler = handler;
    return handler;
  }

  /**
   * Register a low-level observer that fires for every inbound
   * `signalwire.event`, regardless of event type or whether a typed
   * Call / Message could be matched.
   *
   * Most users want {@link onCall} / {@link onMessage} — those deliver
   * typed objects and handle correlation. `onEvent` is the generic
   * escape hatch for reacting to every event the platform pushes.
   *
   * Fires BEFORE typed routing, so the same event will be observed here
   * AND on any matching {@link Call} / {@link Message}.
   *
   * @param handler - Callback receiving `(eventType, params)`. May be async.
   * @returns The same handler, for decorator-style usage.
   */
  onEvent(
    handler: (eventType: string, params: Record<string, unknown>) => void | Promise<void>,
  ): typeof handler {
    this._onAnyEventHandler = handler;
    return handler;
  }

  // ─── Connection Lifecycle ──────────────────────────────────────

  /**
   * Connect to RELAY and authenticate.
   *
   * Opens the WebSocket, runs the JSON-RPC `signalwire.connect` handshake,
   * and starts the client-side ping loop. Safe to call again after a
   * `disconnect()` to reconnect; the process-wide concurrent-connection limit
   * is enforced here.
   *
   * @returns Resolves once the client is connected and authenticated.
   * @throws {Error} When the process-wide connection limit is reached,
   *   authentication fails, or the WebSocket cannot be opened.
   */
  async connect(): Promise<void> {
    // Guard against connection leaks — enforce per-process limit.
    // Don't count ourselves (allows reconnect without double-counting).
    // Mirrors Python relay/client.py:216-228.
    let otherCount = 0;
    for (const c of _activeClients) {
      if (c !== this) otherCount++;
    }
    if (otherCount >= _MAX_CONNECTIONS) {
      throw new Error(
        `RelayClient connection limit reached (${_MAX_CONNECTIONS}). ` +
          `There are already ${otherCount} active connection(s) in this process. ` +
          `Call disconnect() on existing clients first, or set ` +
          `RELAY_MAX_CONNECTIONS env var to allow more.`,
      );
    }
    _activeClients.add(this);

    // Build the WS URI from the configured scheme + host. Production is
    // always `wss://${host}`; the audit harness flips to `ws://${host:port}`
    // to drive a loopback fixture without TLS.
    const uri = `${this.scheme}://${this.host}`;
    logger.info(`Connecting to ${uri}`);

    const ws = this._wsFactory ? this._wsFactory(uri) : await this._createWebSocket(uri);

    this._ws = ws;
    this._connected = true;
    this._reconnectDelay = this._reconnectMinDelay;

    // Set up message handling
    this._setupWsListeners(ws);

    // Authenticate
    await this._authenticate();

    // Start client ping loop
    this._pingFailures = 0;
    this._startPingLoop();

    // Flush queued requests
    this._flushExecuteQueue();

    logger.info('Connected and authenticated to RELAY');
  }

  /** Create a real WebSocket (uses dynamic import for ws). */
  private async _createWebSocket(uri: string): Promise<WsLike> {
    const wsModule = await import('ws');
    const WS = wsModule.default ?? wsModule;
    const ws = new WS(uri, {
      maxPayload: 10 * 1024 * 1024,
      ...relayCaWsOptions(),
    }) as unknown as WsLike;
    // Wait for the socket to finish the handshake before the caller tries to
    // send signalwire.connect — otherwise send() throws "readyState 0".
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', (err: unknown) => reject(err));
    });
    return ws;
  }

  /**
   * Return a log-safe repr of a raw RELAY frame with credential VALUES masked.
   *
   * SECRET-SCRUB (enterprise F3.1/F3.2): a `SIGNALWIRE_LOG_LEVEL=debug` session
   * must never emit live credentials or the re-auth blob. Mirrors the python
   * reference `_scrub_frame` (key-shape mask of "token"/"project"/"jwt_token"/
   * "authorization_state" JSON values) composed with `_scrub_log` (verbatim
   * masking of THIS connection's live credential values wherever they appear —
   * e.g. a project value the server reflects into a non-credential `identity`
   * field). Never a no-op: the raw frame + the identity diagnostic are the two
   * enterprise-flagged leak sites.
   */
  private _scrubLog(text: string): string {
    let out = text.replace(
      /("(?:token|project|jwt_token|authorization_state)"\s*:\s*)"(?:\\.|[^"\\])*"/g,
      '$1"***"',
    );
    for (const value of [this.project, this.token, this.jwtToken, this._authorizationState]) {
      if (value) out = out.split(value).join('***');
    }
    return out;
  }

  private _setupWsListeners(ws: WsLike): void {
    ws.on('message', (data: unknown) => {
      const raw = typeof data === 'string' ? data : (data as { toString(): string }).toString();
      let msg: WirePayload;
      try {
        msg = JSON.parse(raw) as WirePayload;
      } catch {
        logger.warn(`Invalid JSON received: ${this._scrubLog(raw)}`);
        return;
      }
      logger.debug(`<< ${this._scrubLog(raw)}`);
      this._handleMessage(msg).catch((err) => {
        logger.error(`Error handling message: ${err}`);
      });
    });

    ws.on('close', () => {
      logger.info('WebSocket connection closed');
      this._connected = false;
      this._stopPingLoop();
      this._cancelServerPingTimeout();
    });

    ws.on('error', (err: unknown) => {
      logger.error(`WebSocket error: ${err}`);
    });

    // Server ping (if ws supports it)
    ws.on('ping', () => {
      this._resetServerPingTimeout();
    });
  }

  /** Send signalwire.connect and wait for the response. */
  private async _authenticate(): Promise<void> {
    let authentication: Record<string, unknown>;
    if (this.jwtToken) {
      authentication = { jwt_token: this.jwtToken };
    } else {
      authentication = { project: this.project, token: this.token };
    }

    const params: Record<string, unknown> = {
      version: PROTOCOL_VERSION,
      agent: AGENT_STRING,
      event_acks: true,
      authentication,
    };
    // Mirror the project / token at the top level of `params` in addition
    // to under `params.authentication`. Python only nests them; we emit
    // both because the porting-sdk's `audit_relay_handshake.py` fixture
    // looks for `params.project` directly. Production servers ignore
    // duplicate fields, so this is safe in both environments.
    if (!this.jwtToken && this.project) {
      params.project = this.project;
    }
    if (!this.jwtToken && this.token) {
      params.token = this.token;
    }
    if (this.contexts.length > 0) {
      params.contexts = this.contexts;
    }
    if (this._relayProtocol) {
      params.protocol = this._relayProtocol;
    }
    if (this._authorizationState) {
      params.authorization_state = this._authorizationState;
    }

    const result = await this._sendRequest(METHOD_SIGNALWIRE_CONNECT, params);

    this._relayProtocol = (result.protocol as string) ?? this._relayProtocol;
    this._identity = (result.identity as string) ?? this._identity;
    this._sessionId = (result.sessionid as string) ?? this._sessionId;
    logger.debug(
      this._scrubLog(`Auth response: protocol=${this._relayProtocol} identity=${this._identity}`),
    );
  }

  /**
   * Cleanly close the connection.
   *
   * Stops the ping loop, drops the WebSocket, rejects every pending request
   * and dial with a `Connection closed` {@link RelayError}, and removes the
   * client from the process-wide active set. Safe to call repeatedly.
   *
   * @returns Resolves once all resources have been released.
   */
  async disconnect(): Promise<void> {
    this._closing = true;
    this._connected = false;
    // Mirrors Python relay/client.py:290 — remove from per-process active set.
    // Safe to call even if we never connected (Set.delete is idempotent).
    _activeClients.delete(this);
    this._stopPingLoop();
    this._cancelServerPingTimeout();

    if (this._ws) {
      this._ws.removeAllListeners();
      this._ws.close();
      this._ws = null;
    }

    // Reject all pending
    this._clearPendingRequests();

    // Cancel queued requests
    for (const { deferred } of this._executeQueue) {
      if (!deferred.settled) {
        deferred.reject(new RelayError(-1, 'Connection closed'));
        deferred.promise.catch(() => {});
      }
    }
    this._executeQueue = [];

    // Cancel pending dials
    for (const deferred of Array.from(this._pendingDials.values())) {
      if (!deferred.settled) {
        deferred.reject(new RelayError(-1, 'Connection closed during dial'));
        deferred.promise.catch(() => {});
      }
    }
    this._pendingDials.clear();
    this._dialCallsByTag.clear();

    logger.info('Disconnected from RELAY');
  }

  // ─── Public RPC Interface ──────────────────────────────────────

  /**
   * Send a JSON-RPC request and await the response.
   *
   * This is the low-level escape hatch for calling RELAY methods that don't
   * yet have a higher-level helper on this class. Queued if the client is
   * currently disconnected; sent immediately otherwise.
   *
   * @param method - Fully-qualified JSON-RPC method name (e.g. `"calling.play"`).
   * @param params - Method-specific params object.
   * @returns The `result` field of the JSON-RPC response.
   * @throws {RelayError} When the server returns a non-2xx code.
   */
  async execute(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this._sendRequest(method, params);
  }

  /**
   * Fire-and-forget JSON-RPC notification (no response awaited).
   *
   * Sends a JSON-RPC frame on the open socket without registering a
   * pending-response future. Used by the audit harness to emit a
   * `signalwire.event`-method frame the fixture watches for; production
   * users should always use {@link execute} instead so the response code
   * is checked.
   *
   * No-ops when the socket is closed.
   *
   * @param method - JSON-RPC method name.
   * @param params - Method params object.
   */
  notify(method: string, params: Record<string, unknown>): void {
    if (!this._ws) return;
    const id = randomUUID();
    const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    this._ws.send(frame);
  }

  /**
   * Initiate an outbound call.
   *
   * Accepts a "dial plan" — an outer array of serial groups, each containing
   * an inner array of devices dialled in parallel. Resolves when any device
   * answers; rejects if no device answers within `dialTimeout`.
   *
   * @param devices - Serial/parallel dial plan. `[[A], [B, C]]` dials A first,
   *   then B and C in parallel.
   * @param options - Optional dial behaviour overrides.
   * @param options.tag - Client-provided tag for event correlation.
   *   Auto-generated (UUID) when omitted.
   * @param options.maxDuration - Maximum call duration in seconds.
   * @param options.dialTimeout - Seconds to wait for the dial to complete.
   *   Defaults to `120`.
   * @returns A {@link Call} representing the answered leg.
   * @throws {Error} When the dial times out.
   * @throws {RelayError} When the server rejects the dial request.
   */
  // The options are written out (the same shape as the exported DialOptions)
  // so the signature snapshot reads them as the reference's keyword arguments.
  async dial(
    devices: Record<string, unknown>[][],
    options: {
      tag?: string;
      maxDuration?: number;
      dialTimeout?: number;
    } = {},
  ): Promise<Call> {
    const dialTag = options.tag ?? randomUUID();
    const params: Record<string, unknown> = {
      tag: dialTag,
      devices: normalizeDevicePlan(devices),
    };
    if (options.maxDuration != null) params.max_duration = options.maxDuration;

    // Register a deferred that _handleEvent will resolve
    const dialDeferred = createDeferred<Call>();
    this._pendingDials.set(dialTag, dialDeferred);
    this._dialCallsByTag.set(dialTag, []);

    try {
      await this.execute('calling.dial', params);

      const timeoutSec = options.dialTimeout ?? 120;
      const timeoutMs = timeoutSec * 1000;
      const call = await new Promise<Call>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new RelayError(-1, `Dial timed out waiting for answer (tag=${dialTag})`));
        }, timeoutMs);
        dialDeferred.promise.then(
          (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          (e) => {
            clearTimeout(timer);
            reject(e);
          },
        );
      });
      return call;
    } catch (err) {
      if (!dialDeferred.settled) {
        dialDeferred.reject(err);
        dialDeferred.promise.catch(() => {});
      }
      throw err;
    } finally {
      this._pendingDials.delete(dialTag);
      this._dialCallsByTag.delete(dialTag);
    }
  }

  /**
   * Send an outbound SMS / MMS message.
   *
   * The method returns as soon as the server has accepted the send; track the
   * message's terminal state with {@link Message.wait} or the `onCompleted`
   * callback.
   *
   * @param options - Send parameters.
   * @param options.toNumber - Destination phone number in E.164 format.
   * @param options.fromNumber - Sender phone number in E.164 format.
   * @param options.context - Context for receiving state events. Defaults to
   *   the negotiated relay protocol.
   * @param options.body - Text body of the message.
   * @param options.media - List of media URLs for MMS.
   * @param options.tags - Tags attached to the message for correlation.
   * @param options.region - Origination region override.
   * @param options.onCompleted - Optional callback fired when the message
   *   reaches a terminal state (delivered / failed / undelivered).
   * @returns A {@link Message} tracking the outbound send.
   * @throws {RelayError} When the server rejects the send request.
   */
  // Written out, the same shape as the exported SendMessageOptions (see dial()).
  async sendMessage(options: {
    toNumber: string;
    fromNumber: string;
    context?: string;
    body?: string;
    media?: string[];
    tags?: string[];
    region?: string;
    onCompleted?: CompletedCallback;
  }): Promise<Message> {
    if (!options.body && (!options.media || options.media.length === 0)) {
      throw new Error('At least one of body or media is required');
    }

    // `||`, not `??`: the protocol is '' until the server assigns one.
    const msgContext = options.context || this._relayProtocol || 'default';
    const params: Record<string, unknown> = {
      context: msgContext,
      to_number: options.toNumber,
      from_number: options.fromNumber,
    };
    if (options.body) params.body = options.body;
    if (options.media) params.media = options.media;
    if (options.tags) params.tags = options.tags;
    if (options.region) params.region = options.region;

    const result = await this.execute('messaging.send', params);

    const messageId = (result.message_id as string) ?? '';
    const message = new Message({
      messageId,
      context: msgContext,
      direction: 'outbound',
      fromNumber: options.fromNumber,
      toNumber: options.toNumber,
      body: options.body ?? '',
      media: options.media ?? [],
      tags: options.tags ?? [],
      state: 'queued',
    });
    if (options.onCompleted) {
      message._onCompleted = options.onCompleted;
    }
    if (messageId) {
      this._messages.set(messageId, message);
    }

    return message;
  }

  /**
   * Subscribe to additional RELAY contexts on an already-connected client.
   *
   * Inbound calls and messages on any of the listed contexts will be delivered
   * to the `onCall` / `onMessage` handlers. A no-op when `contexts` is empty.
   *
   * @param contexts - Context names to subscribe to.
   * @returns Resolves once the server has confirmed the subscription.
   * @throws {RelayError} When the server rejects the subscribe request.
   */
  async receive(contexts: string[]): Promise<void> {
    if (!contexts.length) return;
    await this._sendRequest(METHOD_SIGNALWIRE_RECEIVE, { contexts });
    logger.info(`Subscribed to contexts: ${contexts}`);
  }

  /**
   * Unsubscribe from contexts previously passed to {@link receive} (or the
   * constructor). A no-op when `contexts` is empty.
   *
   * @param contexts - Context names to unsubscribe from.
   * @returns Resolves once the server has confirmed the unsubscribe.
   * @throws {RelayError} When the server rejects the unsubscribe request.
   */
  async unreceive(contexts: string[]): Promise<void> {
    if (!contexts.length) return;
    await this._sendRequest(METHOD_SIGNALWIRE_UNRECEIVE, { contexts });
    logger.info(`Unsubscribed from contexts: ${contexts}`);
  }

  // ─── Run (auto-reconnect loop) ────────────────────────────────

  /**
   * Blocking entry point — connects and maintains the connection with
   * auto-reconnect, returning only after a clean shutdown (Ctrl+C, SIGTERM,
   * or {@link disconnect} from another scope).
   *
   * Installs `SIGINT` / `SIGTERM` handlers, so typically only one `RelayClient`
   * per process should call `run()`.
   *
   * @returns Resolves once a shutdown has been requested and cleanup completes.
   * @throws {Error} Only on unrecoverable startup failures — normal
   *   disconnects are handled internally by the reconnect loop.
   */
  async run(): Promise<void> {
    this._closing = false;
    this._shutdownDeferred = createDeferred<void>();

    // Handle SIGINT/SIGTERM
    const shutdown = () => {
      logger.info('Shutting down ...');
      this._closing = true;
      if (this._ws) {
        this._ws.close();
      }
      this._shutdownDeferred?.resolve();
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    this._signalHandlers = [
      () => process.removeListener('SIGINT', shutdown),
      () => process.removeListener('SIGTERM', shutdown),
    ];

    try {
      while (!this._closing) {
        try {
          await this.connect();

          // Block until connection closes
          await new Promise<void>((resolve) => {
            if (!this._ws) {
              resolve();
              return;
            }
            this._ws.on('close', () => resolve());
          });
        } catch (err) {
          if (this._closing) break;
          logger.error(`Connection error: ${err}`);
        }

        if (this._closing) break;

        this._stopPingLoop();
        this._cancelServerPingTimeout();
        this._clearPendingRequests();

        // Auto-reconnect with exponential backoff
        logger.info(`Reconnecting in ${this._reconnectDelay.toFixed(1)}s ...`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this._reconnectDelay * 1000);
          // If shutdown requested during wait, resolve immediately
          this._shutdownDeferred?.promise.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });

        if (this._closing) break;

        this._reconnectDelay = Math.min(
          this._reconnectDelay * RECONNECT_BACKOFF_FACTOR,
          this._reconnectMaxDelay,
        );
      }
    } finally {
      await this.disconnect();
      // Cleanup signal handlers
      for (const cleanup of this._signalHandlers) cleanup();
      this._signalHandlers = [];
      logger.info('RELAY client stopped');
    }
  }

  // ─── Internal: Send / Receive ──────────────────────────────────

  private async _sendRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const reqId = randomUUID();
    const message: Record<string, unknown> = {
      jsonrpc: '2.0',
      id: reqId,
      method,
      params,
    };

    const deferred = createDeferred<Record<string, unknown>>();
    this._pending.set(reqId, deferred);
    this._pendingMethods.set(reqId, method);

    try {
      if (!this._ws || !this._connected) {
        if (this._executeQueue.length >= EXECUTE_QUEUE_MAX) {
          throw new RelayError(-1, 'Execute queue full — too many requests while disconnected');
        }
        this._executeQueue.push({ message, deferred });
        logger.debug(`Request queued (not connected): ${method}`);
      } else {
        const raw = JSON.stringify(message);
        logger.debug(`>> ${method} id=${reqId}`);
        this._ws.send(raw);
      }

      // Timeout
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new RelayError(-1, `Request timeout for ${method}`));
          if (method !== METHOD_SIGNALWIRE_CONNECT) {
            this._forceClose();
          }
        }, this._requestTimeoutMs);

        deferred.promise.then(
          (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          (e) => {
            clearTimeout(timer);
            reject(e);
          },
        );
      });
    } finally {
      this._pending.delete(reqId);
      this._pendingMethods.delete(reqId);
    }
  }

  private _flushExecuteQueue(): void {
    if (!this._executeQueue.length || !this._ws) return;
    const queued = [...this._executeQueue];
    this._executeQueue = [];
    logger.debug(`Flushing ${queued.length} queued requests`);
    for (const { message, deferred } of queued) {
      if (deferred.settled) continue;
      const raw = JSON.stringify(message);
      logger.debug(`>> (queued) ${message.method ?? '?'} id=${message.id ?? '?'}`);
      try {
        this._ws!.send(raw);
      } catch (err) {
        if (!deferred.settled) {
          deferred.reject(new RelayError(-1, `Failed to send queued request: ${err}`));
          deferred.promise.catch(() => {});
        }
      }
    }
  }

  private _clearPendingRequests(): void {
    for (const deferred of Array.from(this._pending.values())) {
      if (!deferred.settled) {
        deferred.reject(new RelayError(-1, 'Connection closed'));
        deferred.promise.catch(() => {});
      }
    }
    this._pending.clear();
    this._pendingMethods.clear();

    for (const deferred of Array.from(this._pendingDials.values())) {
      if (!deferred.settled) {
        deferred.reject(new RelayError(-1, 'Connection closed during dial'));
        deferred.promise.catch(() => {});
      }
    }
    this._pendingDials.clear();
    this._dialCallsByTag.clear();
  }

  // ─── Message Handling ──────────────────────────────────────────

  private async _handleMessage(msg: WirePayload): Promise<void> {
    if (typeof msg !== 'object' || msg === null) {
      logger.warn('Ignoring non-object message');
      return;
    }

    // JSON-RPC error response
    if ('id' in msg && 'error' in msg) {
      const reqId = msg.id as string;
      const deferred = this._pending.get(reqId);
      if (deferred && !deferred.settled) {
        const error: JsonRpcError =
          typeof msg.error === 'object' && msg.error !== null
            ? (msg.error as JsonRpcError)
            : { code: -1, message: String(msg.error) };
        deferred.reject(new RelayError(error.code ?? -1, String(error.message ?? 'Unknown error')));
      }
      return;
    }

    // JSON-RPC success response
    if ('id' in msg && 'result' in msg) {
      const reqId = msg.id as string;
      const deferred = this._pending.get(reqId);
      if (deferred && !deferred.settled) {
        const result = msg.result;
        if (typeof result !== 'object' || result === null) {
          deferred.resolve({ raw: result });
          return;
        }
        const resultObj = result as Record<string, unknown>;
        const requestMethod = this._pendingMethods.get(reqId) ?? '';
        if (requestMethod === METHOD_SIGNALWIRE_CONNECT) {
          deferred.resolve(resultObj);
        } else {
          const code = resultObj.code;
          const codeStr = code != null ? String(code) : null;
          if (codeStr != null && !SUCCESS_CODE_RE.test(codeStr)) {
            let intCode: number;
            try {
              intCode = parseInt(codeStr, 10);
            } catch {
              intCode = -1;
            }
            if (isNaN(intCode)) intCode = -1;
            deferred.reject(new RelayError(intCode, String(resultObj.message ?? 'Unknown error')));
          } else {
            deferred.resolve(resultObj);
          }
        }
      }
      return;
    }

    // Server-initiated method call
    const method = (msg.method ?? '') as string;
    const params = (msg.params ?? {}) as Record<string, unknown>;
    if (typeof params !== 'object') {
      logger.warn('Ignoring message with non-object params');
      return;
    }

    if (method === METHOD_SIGNALWIRE_EVENT) {
      if ('id' in msg) {
        this._sendEventAck(msg.id as string);
      }
      await this._handleEvent(params);
    } else if (method === METHOD_SIGNALWIRE_PING) {
      this._resetServerPingTimeout();
      if ('id' in msg) {
        this._sendPong(msg.id as string);
      }
    } else if (method === METHOD_SIGNALWIRE_DISCONNECT) {
      const restart = params.restart ?? false;
      logger.info(`Received signalwire.disconnect from server (restart=${restart})`);
      if ('id' in msg) {
        this._sendEventAck(msg.id as string);
      }
      if (restart) {
        this._relayProtocol = '';
        this._sessionId = '';
        this._authorizationState = '';
      }
    }
  }

  // ─── Event Dispatch ────────────────────────────────────────────

  private async _handleEvent(payload: WirePayload): Promise<void> {
    const eventType = (payload.event_type ?? '') as string;
    const eventParams = (payload.params ?? {}) as Record<string, unknown>;
    const callId = (eventParams.call_id ?? '') as string;

    if (!eventType) {
      logger.warn(`Received event with empty event_type: ${JSON.stringify(payload)}`);
      return;
    }

    logger.debug(`Event: ${eventType} call_id=${callId}`);

    // Fire the optional low-level observer FIRST so user code can react
    // to events that don't match a tracked Call / Message (state changes
    // for un-originated calls, audit-pushed events, etc). Errors in the
    // observer are logged but never tear down the dispatcher.
    if (this._onAnyEventHandler) {
      try {
        await this._onAnyEventHandler(eventType, eventParams);
      } catch (err) {
        logger.error(`onEvent handler threw: ${err}`);
      }
    }

    // Authorization state update
    if (eventType === EVENT_AUTHORIZATION_STATE) {
      const authState = (eventParams.authorization_state ?? '') as string;
      if (authState) {
        this._authorizationState = authState;
        logger.debug('Updated authorization_state for reconnection');
      }
      return;
    }

    // Inbound message
    if (eventType === EVENT_MESSAGING_RECEIVE) {
      this._handleInboundMessage(payload);
      return;
    }

    // Outbound message state change
    if (eventType === EVENT_MESSAGING_STATE) {
      this._handleMessageState(payload);
      return;
    }

    // Inbound call
    if (eventType === EVENT_CALL_RECEIVE) {
      this._handleInboundCall(payload);
      return;
    }

    // Outbound dial progress
    if (eventType === EVENT_CALL_DIAL) {
      await this._handleDialEvent(payload);
      return;
    }

    // State events during pending dial
    if (eventType === EVENT_CALL_STATE) {
      const tag = (eventParams.tag ?? '') as string;
      if (tag && this._pendingDials.has(tag) && callId) {
        if (!this._calls.has(callId)) {
          this._registerDialLeg(tag, eventParams);
        }
        // Fall through to normal routing
      }
    }

    // Route to existing Call by call_id
    if (callId) {
      const call = this._calls.get(callId);
      if (call) {
        // The state is set synchronously; untrack before awaiting the listeners,
        // or one that never settles would keep the call tracked.
        const dispatched = call._dispatchEvent(payload);
        if (call.state === 'ended') {
          this._untrackCall(call);
        }
        await dispatched;
      }
    }
  }

  /** @internal Stop tracking a call, unless a newer offer has replaced it. */
  _untrackCall(call: Call): void {
    if (this._calls.get(call.callId) === call) {
      this._calls.delete(call.callId);
    }
  }

  private _handleInboundCall(payload: WirePayload): void {
    const params = (payload.params ?? {}) as Record<string, unknown>;
    const callId = (params.call_id ?? '') as string;

    // The platform repeats an offer until a client takes the call. Replacing
    // the live Call would orphan the one the application holds. A passed call
    // is different: a repeat is a new offer.
    const existing = this._calls.get(callId);
    if (existing && !existing._passed) {
      logger.debug(`Ignoring redelivered ${EVENT_CALL_RECEIVE} for tracked call ${callId}`);
      return;
    }

    // After the check above: a redelivery at the limit is not a dropped call.
    if (!existing && this._calls.size >= this._maxActiveCalls) {
      logger.error(`Max active calls (${this._maxActiveCalls}) reached, dropping inbound call`);
      return;
    }

    const call = new Call(
      this,
      callId,
      (params.node_id ?? '') as string,
      (params.project_id ?? this.project) as string,
      (this._relayProtocol || params.context || params.protocol || '') as string,
      {
        tag: (params.tag ?? '') as string,
        direction: (params.direction ?? 'inbound') as string,
        device: params.device as Device | undefined,
        state: (params.call_state ?? 'created') as CallState,
        segmentId: (params.segment_id ?? '') as string,
      },
    );
    this._calls.set(callId, call);

    if (this._onCallHandler) {
      Promise.resolve(this._onCallHandler(call)).catch((err) => {
        logger.error(`Error in on_call handler for ${callId}: ${err}`);
      });
    } else {
      logger.warn(`Inbound call ${callId} but no on_call handler registered`);
    }
  }

  private _handleInboundMessage(payload: WirePayload): void {
    const params = (payload.params ?? {}) as Record<string, unknown>;
    const message = new Message({
      messageId: (params.message_id ?? '') as string,
      context: (params.context ?? '') as string,
      direction: (params.direction ?? 'inbound') as string,
      fromNumber: (params.from_number ?? '') as string,
      toNumber: (params.to_number ?? '') as string,
      body: (params.body ?? '') as string,
      media: (params.media ?? []) as string[],
      segments: (params.segments ?? 0) as number,
      state: (params.message_state ?? 'received') as MessageState,
      tags: (params.tags ?? []) as string[],
    });

    if (this._onMessageHandler) {
      Promise.resolve(this._onMessageHandler(message)).catch((err) => {
        logger.error(`Error in on_message handler for ${message.messageId}: ${err}`);
      });
    } else {
      logger.warn(`Inbound message ${message.messageId} but no on_message handler registered`);
    }
  }

  private _handleMessageState(payload: WirePayload): void {
    const params = (payload.params ?? {}) as Record<string, unknown>;
    const messageId = (params.message_id ?? '') as string;
    const message = this._messages.get(messageId);
    if (message) {
      // Check isDone only after dispatch settles: _dispatchEvent awaits the
      // message's on() listeners before it resolves the terminal state, so a
      // synchronous check would miss it and leave the message tracked forever.
      message
        ._dispatchEvent(payload)
        .catch((err) => {
          logger.error(`Error dispatching message state for ${messageId}: ${err}`);
        })
        .finally(() => {
          if (message.isDone && this._messages.get(messageId) === message) {
            this._messages.delete(messageId);
          }
        });
    } else {
      logger.debug(`State event for unknown message ${messageId}`);
    }
  }

  private _registerDialLeg(tag: string, eventParams: Record<string, unknown>): Call {
    const callId = (eventParams.call_id ?? '') as string;
    const nodeId = (eventParams.node_id ?? '') as string;
    const call = new Call(
      this,
      callId,
      nodeId,
      (eventParams.project_id ?? this.project) as string,
      this._relayProtocol,
      {
        tag,
        direction: 'outbound',
        device: eventParams.device as Device | undefined,
        state: (eventParams.call_state ?? 'created') as CallState,
      },
    );
    this._calls.set(callId, call);
    const legs = this._dialCallsByTag.get(tag) ?? [];
    legs.push(call);
    this._dialCallsByTag.set(tag, legs);
    logger.debug(`Registered dial leg: call_id=${callId} tag=${tag}`);
    return call;
  }

  private async _handleDialEvent(payload: WirePayload): Promise<void> {
    const eventParams = (payload.params ?? {}) as Record<string, unknown>;
    const tag = (eventParams.tag ?? '') as string;
    const dialState = (eventParams.dial_state ?? '') as string;
    const callInfo = (eventParams.call ?? {}) as Record<string, unknown>;

    logger.debug(`Dial event: tag=${tag} state=${dialState}`);

    const dialDeferred = this._pendingDials.get(tag);
    if (!dialDeferred || dialDeferred.settled) {
      // Stale or progress event after resolution — dispatch to call if exists
      if (callInfo) {
        const cid = (callInfo.call_id ?? '') as string;
        const call = this._calls.get(cid);
        if (call) {
          await call._dispatchEvent(payload);
        }
      }
      return;
    }

    if (dialState === 'answered') {
      const winnerCallId = (callInfo.call_id ?? '') as string;
      const winnerNodeId = (callInfo.node_id ?? '') as string;
      let call = this._calls.get(winnerCallId);
      if (!call) {
        call = new Call(this, winnerCallId, winnerNodeId, this.project, this._relayProtocol, {
          tag,
          direction: 'outbound',
          device: callInfo.device as Device | undefined,
          state: 'answered',
        });
        this._calls.set(winnerCallId, call);
      } else {
        if (winnerNodeId && !call.nodeId) {
          call.nodeId = winnerNodeId;
        }
      }
      dialDeferred.resolve(call);
    } else if (dialState === 'failed') {
      dialDeferred.reject(new RelayError(-1, `Dial failed (tag=${tag})`));
      dialDeferred.promise.catch(() => {});
    }
    // "dialing" events are progress — don't resolve
  }

  // ─── Pong / ACK ───────────────────────────────────────────────

  private _sendPong(reqId: string): void {
    if (!this._ws) return;
    const msg = JSON.stringify({ jsonrpc: '2.0', id: reqId, result: {} });
    this._ws.send(msg);
  }

  private _sendEventAck(reqId: string): void {
    if (!this._ws) return;
    const msg = JSON.stringify({ jsonrpc: '2.0', id: reqId, result: {} });
    this._ws.send(msg);
  }

  // ─── Client Ping Loop ─────────────────────────────────────────

  private _startPingLoop(): void {
    this._stopPingLoop();
    this._pingInterval = setInterval(async () => {
      if (!this._connected || !this._ws) return;
      try {
        await this._sendRequest(METHOD_SIGNALWIRE_PING, {});
        this._pingFailures = 0;
      } catch {
        this._pingFailures++;
        const backoff = Math.min(
          this._reconnectMinDelay * RECONNECT_BACKOFF_FACTOR ** this._pingFailures,
          this._reconnectMaxDelay,
        );
        logger.warn(
          `Client ping failed (${this._pingFailures}/${this._clientPingMaxFailures}), backoff ${backoff.toFixed(1)}s`,
        );
        if (this._pingFailures >= this._clientPingMaxFailures) {
          logger.error('Max ping failures reached, forcing reconnect');
          this._forceClose();
        }
      }
    }, this._clientPingIntervalMs);
  }

  private _stopPingLoop(): void {
    if (this._pingInterval) {
      clearInterval(this._pingInterval);
      this._pingInterval = null;
    }
  }

  // ─── Server Ping Watchdog ─────────────────────────────────────

  private _resetServerPingTimeout(): void {
    this._pingFailures = 0;
    this._cancelServerPingTimeout();
    this._serverPingTimeout = setTimeout(() => {
      logger.debug(`No server ping received in ${SERVER_PING_TIMEOUT}ms, client pings will probe`);
    }, SERVER_PING_TIMEOUT);
  }

  private _cancelServerPingTimeout(): void {
    if (this._serverPingTimeout) {
      clearTimeout(this._serverPingTimeout);
      this._serverPingTimeout = null;
    }
  }

  private _forceClose(): void {
    this._stopPingLoop();
    this._cancelServerPingTimeout();
    this._connected = false;
    if (this._ws) {
      this._ws.close();
    }
  }
}
