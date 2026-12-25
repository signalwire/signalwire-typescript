/**
 * AgentBase - Core agent class with Hono HTTP server and 5-phase SWML rendering.
 *
 * Composes PromptManager, SessionManager, SwmlBuilder, and a tool registry
 * into a single HTTP-servable agent.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Hono } from 'hono';
import { getPathNoStrict } from 'hono/utils/url';
import type { Context, HonoRequest, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { HostAppRouter } from './web.js';
import { basicAuth } from 'hono/basic-auth';
import { cors } from 'hono/cors';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { PromptManager } from './PromptManager.js';
import { PromptObjectModel } from './POM/PromptObjectModel.js';
import { SessionManager } from './SessionManager.js';
import { SwmlBuilder } from './SwmlBuilder.js';
import { SWMLService } from './SWMLService.js';
import type { ToolMiddleware } from './ToolMiddleware.js';
import { SpeechLog, SPEECH_DETECT, type SpeechFinal } from './AiEvents.js';

/**
 * A handler for the AI events the platform posts during calls, as
 * {@link AgentBase.onAiEvent} registers it.
 */
export type AiEventHandler = (
  eventType: string,
  params: Record<string, unknown>,
  event: Record<string, unknown>,
) => unknown;
import { ConfigLoader } from './ConfigLoader.js';
import { SwaigFunction, type SwaigHandler, type SwaigErrorHandler } from './SwaigFunction.js';
import {
  _checkGatedFunction,
  GATE_DIALOGUES,
  type FillerPhrases,
  type SemanticGate,
} from './SemanticGate.js';
import { inferSchema, createTypedHandlerWrapper, type TypedToolHandler } from './TypeInference.js';
import { FunctionResult, type SwaigResultDict } from './FunctionResult.js';
import {
  Context as ConversationContext,
  ContextBuilder,
  GatherInfo,
  GatherQuestion,
  Step,
} from './ContextBuilder.js';
import { getExecutionMode, getLogger, suppressAllLogs, type Logger } from './Logger.js';
import {
  safeAssign,
  filterSensitiveHeaders,
  redactUrl,
  isValidHostname,
  corsOriginsFromEnv,
} from './SecurityUtils.js';
import { SkillManager } from './skills/SkillManager.js';
import type { SkillBase, SkillConfig } from './skills/SkillBase.js';
import { SkillRegistry } from './skills/SkillRegistry.js';
import type { SkillNameOrString } from './skills/SkillName.js';
import {
  ServerlessAdapter,
  type ServerlessEvent,
  type ServerlessResponse,
} from './ServerlessAdapter.js';
import { webhookValidationMiddleware } from './WebhookMiddleware.js';
import { _CLIENT_ADDRESS_ENV_KEY, _PLATFORM_BASE_ENV_KEY } from './ServerlessAdapter.js';
import type {
  AgentOptions,
  LanguageConfig,
  PronunciationRule,
  FunctionInclude,
  DynamicConfigCallback,
} from './types.js';
import type { SwmlRequestData } from './PlatformContracts.js';
import { _statusCallbackParams } from './StatusCallback.js';
import {
  _voiceChain,
  _voicesByLanguage,
  type VoiceChain,
  type VoicesByLanguage,
} from './Voices.js';
import type { SwaigRequest, PostPrompt, PostPromptData } from './SwaigContracts.js';

/**
 * Callback invoked at a registered routing endpoint to determine how to handle an
 * incoming request. Return a route string to redirect to that agent route, or
 * null / undefined to let normal SWML processing continue.
 *
 * Mirrors Python `web_mixin.register_routing_callback` callback signature. Python
 * decomposed the routing callback to `callback_fn(body, headers)` — the parsed body
 * plus the request headers (the raw Hono request object is not forwarded). `headers`
 * is optional so existing body-only callbacks keep working.
 */
export type RoutingCallback = (
  body: SwmlRequestData,
  headers?: Record<string, string>,
) => string | null | undefined | Promise<string | null | undefined>;

/** A URL's query parameters as a plain object (the last value of a repeated key wins). */
function queryParamsOf(url: string): Record<string, string> {
  const params: Record<string, string> = {};
  try {
    new URL(url, 'http://localhost').searchParams.forEach((v, k) => {
      params[k] = v;
    });
  } catch {
    /* not a URL: no query params */
  }
  return params;
}

/** A Hono request's headers as a plain object with lower-case names. */
function headersOf(c: Context): Record<string, string> {
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((v: string, k: string) => {
    headers[k] = v;
  });
  return headers;
}

/** A request body's `conversation_id`, if it names one. */
function conversationIdOf(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const value = (body as Record<string, unknown>)['conversation_id'];
  return typeof value === 'string' && value ? value : undefined;
}

/** The Hono context of the served request being handled, for onSwmlRequest. */
const servedRequestContext = new AsyncLocalStorage<Context>();

/** Compare two strings in constant time, whatever their lengths. */
function constantTimeEqual(a: string, b: string): boolean {
  const digest = (v: string) => createHash('sha256').update(v, 'utf8').digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** SDK classes whose instances a per-request copy duplicates field by field. */
const CLONEABLE_CLASSES = new Set<unknown>([
  // A tool: its settings are copied, its handler (a function) is shared, so a
  // callback that changes a tool changes it for that request only.
  SwaigFunction,
  ContextBuilder,
  ConversationContext,
  Step,
  GatherInfo,
  GatherQuestion,
]);

/**
 * Deep-copy agent configuration for a per-request copy. Arrays, Maps, Sets,
 * Dates, plain objects and the contexts classes (a ContextBuilder and its
 * contexts, steps and gather questions) are copied. Anything else (a URL, a
 * RegExp, a class with private fields, a function) is shared as is: it can't
 * be rebuilt field by field, since its state lives in internal slots.
 * `memo` maps originals to their copies, so shared references stay shared
 * and a reference to the agent can be redirected to the copy.
 */
function deepCloneState<T>(value: T, memo: Map<object, unknown>): T {
  if (value === null || typeof value !== 'object') return value;
  const obj = value as unknown as object;
  if (memo.has(obj)) return memo.get(obj) as T;
  if (obj instanceof Date) return new Date(obj.getTime()) as T;
  if (Array.isArray(obj)) {
    const out: unknown[] = [];
    memo.set(obj, out);
    for (const item of obj) out.push(deepCloneState(item, memo));
    return out as T;
  }
  if (obj instanceof Map) {
    const out = new Map<unknown, unknown>();
    memo.set(obj, out);
    for (const [k, v] of obj) out.set(deepCloneState(k, memo), deepCloneState(v, memo));
    return out as T;
  }
  if (obj instanceof Set) {
    const out = new Set<unknown>();
    memo.set(obj, out);
    for (const v of obj) out.add(deepCloneState(v, memo));
    return out as T;
  }
  const proto = Object.getPrototypeOf(obj) as { constructor?: unknown } | null;
  const plain = proto === null || proto === Object.prototype;
  if (!plain && !CLONEABLE_CLASSES.has(proto?.constructor)) return value;
  const out = Object.create(proto) as object;
  memo.set(obj, out);
  for (const key of Reflect.ownKeys(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key)!;
    if ('value' in desc) desc.value = deepCloneState(desc.value, memo);
    Object.defineProperty(out, key, desc);
  }
  return out as T;
}

/**
 * The base URL a serverless platform serves the function on, built from the
 * platform's environment as the reference's `get_full_url` builds it, or null
 * in server mode. `FUNCTION_URL` (Google Cloud) and `AZURE_FUNCTION_URL`,
 * which swaig-test's platform flags set, are used when present.
 */
function serverlessBaseUrl(): string | null {
  const env = process.env;
  switch (getExecutionMode()) {
    case 'cgi': {
      const protocol = env['HTTPS'] === 'on' ? 'https' : 'http';
      const host = env['HTTP_HOST'] || env['SERVER_NAME'] || 'localhost';
      return `${protocol}://${host}${env['SCRIPT_NAME'] ?? ''}`.replace(/\/+$/, '');
    }
    case 'lambda': {
      if (env['AWS_LAMBDA_FUNCTION_URL']) return env['AWS_LAMBDA_FUNCTION_URL'].replace(/\/+$/, '');
      const region = env['AWS_REGION'] || 'us-east-1';
      const fn = env['AWS_LAMBDA_FUNCTION_NAME'] || 'unknown';
      return `https://${fn}.lambda-url.${region}.on.aws`;
    }
    case 'google_cloud_function': {
      if (env['FUNCTION_URL']) return env['FUNCTION_URL'].replace(/\/+$/, '');
      // K_SERVICE and GOOGLE_CLOUD_PROJECT are also set on Cloud Run and in
      // Cloud Shell; the functions framework sets FUNCTION_TARGET.
      if (!env['FUNCTION_TARGET']) return null;
      const project = env['GOOGLE_CLOUD_PROJECT'] || env['GCP_PROJECT'];
      const region = env['FUNCTION_REGION'] || env['GOOGLE_CLOUD_REGION'] || 'us-central1';
      const service = env['K_SERVICE'] || env['FUNCTION_TARGET'] || 'unknown';
      return project
        ? `https://${region}-${project}.cloudfunctions.net/${service}`
        : 'https://localhost:8080';
    }
    case 'azure_function': {
      if (env['AZURE_FUNCTION_URL']) return env['AZURE_FUNCTION_URL'].replace(/\/+$/, '');
      const app = env['WEBSITE_SITE_NAME'] || env['AZURE_FUNCTIONS_APP_NAME'];
      const fn = env['AZURE_FUNCTION_NAME'] || 'unknown';
      return app
        ? `https://${app}.azurewebsites.net/api/${fn}`
        : `https://localhost:7071/api/${fn}`;
    }
    default:
      return null;
  }
}

/** The agent's own routes in an app buildApp() made: `METHOD path`, and the paths alone. */
interface AgentRoutes {
  byMethod: Set<string>;
  paths: Set<string>;
}

/** The agent's own routes in each app buildApp() makes, normalized. */
const AGENT_ROUTES = new WeakMap<object, AgentRoutes>();

/**
 * Whether the agent's own routes serve a request. HEAD counts as GET, and an
 * OPTIONS preflight counts for a path the agent serves by any method.
 */
function ownsRoute(routes: AgentRoutes, method: string, path: string): boolean {
  const p = normalizePath(path);
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  if (m === 'OPTIONS') return routes.paths.has(p);
  return routes.byMethod.has(`${m} ${p}`) || routes.byMethod.has(`ALL ${p}`);
}

/** A path with repeated slashes collapsed and no trailing slash, as routing matches it. */
function normalizePath(path: string): string {
  return path.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1') || '/';
}

/**
 * A request path relative to where the app handling it is mounted: a
 * middleware registered as `*` reports `routePath` `/agent/*` when its app is
 * mounted at `/agent`, and `*` or `/*` at the root.
 */
function relativePath(path: string, routePath: string): string {
  const base = normalizePath(routePath.replace(/\/?\*$/, '') || '/');
  const normalized = normalizePath(path);
  if (base === '/') return normalized;
  if (normalized === base) return '/';
  return normalized.startsWith(`${base}/`) ? normalized.slice(base.length) : normalized;
}

/**
 * Core agent class that composes an HTTP server, prompt management, session handling,
 * SWAIG tool registry, and 5-phase SWML rendering into a single deployable unit.
 *
 * A single `AgentBase` is one HTTP-servable voice agent:
 *
 * - `GET /` returns the SWML call-flow document
 * - `POST /swaig` dispatches SWAIG function calls to registered tool handlers
 * - `POST /post_prompt` receives the end-of-call summary and invokes {@link onSummary}
 *
 * Most user agents either (a) subclass `AgentBase` and override `defineTools()` / `onSummary()`
 * or (b) use one of the prefab agents (e.g. {@link ReceptionistAgent}).
 *
 * @example Subclass with a custom tool
 * ```ts
 * import { AgentBase, FunctionResult } from '@signalwire/sdk';
 *
 * class WeatherAgent extends AgentBase {
 *   static override PROMPT_SECTIONS = [
 *     { title: 'Role', body: 'You are a weather assistant.' },
 *   ];
 *
 *   protected override defineTools(): void {
 *     this.defineTool({
 *       name: 'get_forecast',
 *       description: 'Return the forecast for a city.',
 *       parameters: {
 *         type: 'object',
 *         properties: { city: { type: 'string' } },
 *         required: ['city'],
 *       },
 *       handler: async ({ city }) => {
 *         const forecast = await fetchForecast(city as string);
 *         return new FunctionResult(forecast);
 *       },
 *     });
 *   }
 * }
 *
 * const agent = new WeatherAgent({ name: 'weather', route: '/' });
 * await agent.serve({ port: 3000 });
 * ```
 *
 * @example Imperative usage (no subclass)
 * ```ts
 * const agent = new AgentBase({ name: 'hello', route: '/' });
 * agent.setPromptText('You are a friendly greeter.');
 * agent.defineTool({
 *   name: 'say_hi',
 *   description: 'Respond with a greeting.',
 *   parameters: { type: 'object', properties: {} },
 *   handler: () => new FunctionResult('Hello from SignalWire!'),
 * });
 * await agent.serve();
 * ```
 *
 * @see {@link FunctionResult} — builder for tool handler responses
 * @see {@link ContextBuilder} — multi-step conversation state machines
 * @see {@link DataMap} — server-side tools without webhooks
 * @see {@link AgentServer} — host multiple agents on one HTTP server
 */
export class AgentBase extends SWMLService {
  // name, route, host, port, swmlBuilder, _app, authCredentials, toolRegistry
  // are inherited from SWMLService. Agent-specific state below only.

  /** Unique identifier for this agent instance. */
  agentId: string;

  // Internal managers
  private _promptManager: PromptManager;
  private sessionManager: SessionManager;
  // Auth — mirrors of inherited authCredentials kept for legacy callers that
  // read basicAuthCreds directly. The Hono basicAuth middleware uses the
  // inherited credentials (set in super()).
  private basicAuthCreds: [string, string];
  private basicAuthSource: 'provided' | 'environment' | 'config file' | 'generated' = 'generated';

  // Call settings
  private autoAnswer: boolean;
  private _recordCall: boolean;
  private recordFormat: string;
  private recordStereo: boolean;
  private defaultWebhookUrl: string | null;
  private _nativeFunctions: string[];

  // AI config
  private hints: string[] = [];
  private languages: LanguageConfig[] = [];
  private multilingual: Record<string, unknown> = {};
  /** The SWML variable default_voice, set before the ai verb; null when unset. */
  private defaultVoice: string | string[] | Record<string, string | string[]> | null = null;
  // The ai verb's own voice and fallback voice (ai.voice, ai.fallback_voice); null when unset
  private agentVoice: string | string[] | null = null;
  private fallbackVoice: string | string[] | null = null;
  private pronounce: PronunciationRule[] = [];
  private params: Record<string, unknown> = {};
  private globalData: Record<string, unknown> = {};
  private functionIncludes: FunctionInclude[] = [];
  private promptLlmParams: Record<string, unknown> = {};
  private postPromptLlmParams: Record<string, unknown> = {};
  private internalFillers: Record<string, Record<string, string[]>> = {};

  // Call flow verbs
  private preAnswerVerbs: [string, unknown][] = [];
  // set_status_callback's params, emitted before every other verb
  private statusCallback: { status_url: string; status_events?: string[] } | null = null;
  private answerConfig: Record<string, unknown> = {};
  private postAnswerVerbs: [string, unknown][] = [];
  private postAiVerbs: [string, unknown][] = [];

  // Dynamic config
  /** Per-request configuration callbacks, run in order on each request's copy. */
  private perCallConfigs: DynamicConfigCallback[] = [];
  /** Set once serve() runs an HTTP server; getFullUrl then ignores serverless environments. */
  private _serving = false;
  /** Handlers registered with {@link onAiEvent}. */
  private _aiEventHandlers: AiEventHandler[] = [];
  /** The recognizer's finals per call, once {@link recordSpeechFinals} is on. */
  private _speechLog: SpeechLog | null = null;
  /** Handlers registered with {@link onCallStart}. */
  private callStartHandlers: ((
    rawData: SwaigRequest,
  ) =>
    | FunctionResult
    | null
    | undefined
    | void
    | Promise<FunctionResult | null | undefined | void>)[] = [];
  /** Handlers registered with {@link onCallEnd}. */
  private callEndHandlers: ((
    callLog: Record<string, unknown>[],
    rawData: SwaigRequest,
  ) => void | Promise<void>)[] = [];
  /** Apps and routers added with {@link mount}, replayed on every app build. */
  private mounts: {
    app: Hono | ((req: Request) => Response | Promise<Response>);
    prefix: string;
  }[] = [];
  private swaigQueryParams: Record<string, string> = {};

  // Webhook URL overrides
  private webHookUrlOverride: string | null = null;
  private postPromptUrlOverride: string | null = null;

  // Contexts
  private contextsBuilder: ContextBuilder | null = null;
  /** Tools the contexts reported as offered by no step; shared with per-request copies. */
  private _unofferedToolsWarned = new Set<string>();
  /** Contexts given as a plain object, rendered as they are. */
  private _rawContexts: Record<string, unknown> | null = null;

  // MCP
  private _mcpServers: Record<string, unknown>[] = [];
  private _mcpServerEnabled = false;

  // SIP Routing
  private _sipRoutingEnabled = false;
  private _sipRoute = '/sip';
  private _sipAutoMap = false;
  private _sipUsernames: Map<string, string> | null = null;

  // Debug
  private debugEventsEnabled = false;
  private debugEventsLevel = 1;

  // Proxy detection — _proxyUrlBase and _proxyUrlBaseFromEnv inherited from
  // SWMLService.
  private _proxyDebug = process.env['SWML_PROXY_DEBUG'] === 'true';
  private _trustProxyHeaders = process.env['SWML_TRUST_PROXY_HEADERS'] === 'true';
  private _enforceHttps = process.env['SWML_ENFORCE_HTTPS'] === 'true';

  /** Structured logger instance for this agent. Override the inherited
   * SWMLService logger with an AgentBase-tagged one. */
  override log = getLogger('AgentBase');

  // Skills. The manager takes `this` as its public back-reference (the
  // reference's `SkillManager(agent)`); a field initializer runs after `super()`
  // so `this` is already bound.
  private _skillManager = new SkillManager(this);

  // New constructor params (P1 gaps)
  private _enablePostPromptOverride = false;
  private _checkForInputOverride = false;
  private _schemaValidation = true;
  private _configFile: string | null = null;
  private _schemaPath: string | null = null;

  /**
   * Resolved SignalWire Signing Key. Source of truth for the
   * webhook-validation middleware mounted on POST /, /swaig, /post_prompt.
   * Resolved from constructor opts, falling back to
   * ``SIGNALWIRE_SIGNING_KEY``. When ``null``, signature validation is
   * disabled.
   *
   * NEVER logged. NEVER serialized. Not included in any SWML/SWAIG render or
   * state dump.
   *
   * READABLE, matching the reference's public `self.signing_key`
   * (`core/agent_base.py:253`) and java's `getSigningKey()`. The value came FROM the
   * caller (an explicit `signingKey` option or `SIGNALWIRE_SIGNING_KEY`), so a
   * caller who supplied it must be able to read back which key the agent resolved —
   * the same posture as `getBasicAuthCredentials()`, which already returns the auth
   * secret. Withholding it hides configuration from its own owner without hiding it
   * from anything else (the process already holds it).
   */
  private _signingKey: string | null = null;

  /**
   * The resolved SignalWire Signing Key, or `null` when signature validation is
   * disabled — the reference's public `self.signing_key`.
   *
   * Read-only: the resolution order (explicit option → `SIGNALWIRE_SIGNING_KEY` →
   * `null`) runs once at construction and the middleware is mounted against it, so a
   * post-construction write would not take effect.
   */
  get signingKey(): string | null {
    return this._signingKey;
  }
  /** Whether to honor X-Forwarded-* headers when reconstructing the URL. */
  private _webhookTrustProxy = false;

  // _routingCallbacks and _app are inherited from SWMLService.
  // AgentBase rebuilds _app in getApp() with its own middleware stack and
  // route handlers, overwriting the parent-init Hono instance. The flag
  // below tracks whether AgentBase's own setup has run; the parent-init
  // Hono is replaced on first AgentBase getApp() call.
  private _appBuiltByAgent = false;

  /**
   * Create a new AgentBase instance.
   * @param opts - Agent configuration options including name, route, auth, and call settings.
   */
  constructor(opts: AgentOptions) {
    // Resolve construction-time config (config file + opts) before super(),
    // because TypeScript's strict superclass-call rules require all `this`-
    // touching code to come after super(). Forward the resolved values into
    // SWMLService via super() so name/route/host/port/auth are set on the
    // single source of truth in the parent.
    let serviceConfig: Record<string, unknown> = {};
    if (opts.configFile) {
      try {
        const loader = new ConfigLoader(opts.configFile);
        serviceConfig = loader.get<Record<string, unknown>>('service') ?? {};
      } catch {
        // Config file not found or invalid — continue with constructor args
      }
    }
    // Constructor arguments take precedence: the config file fills in only an
    // argument the caller left out. `name` is required, so it always wins.
    const resolvedName = opts.name;
    const resolvedRoute =
      (opts.route ?? (serviceConfig['route'] as string | undefined) ?? '/').replace(/\/+$/, '') ||
      '/';
    const resolvedHost = opts.host ?? (serviceConfig['host'] as string | undefined) ?? '0.0.0.0';
    const configPort = serviceConfig['port'] as number | undefined;
    const parsedPort = opts.port ?? configPort ?? parseInt(process.env['PORT'] ?? '3000', 10);
    if (isNaN(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error(
        `Invalid port: ${opts.port ?? process.env['PORT']}. Must be between 1 and 65535.`,
      );
    }

    super({
      name: resolvedName,
      route: resolvedRoute,
      host: resolvedHost,
      port: parsedPort,
      ...(opts.basicAuth ? { basicAuth: opts.basicAuth } : {}),
      ...(opts.configFile ? { configFile: opts.configFile } : {}),
      ...(opts.schemaPath ? { schemaPath: opts.schemaPath } : {}),
      schemaValidation: opts.schemaValidation ?? true,
    });

    if (opts.configFile) {
      this._configFile = opts.configFile;
    }
    this.agentId = opts.agentId ?? randomBytes(8).toString('hex');
    this.autoAnswer = opts.autoAnswer ?? true;
    this._recordCall = opts.recordCall ?? false;
    this.recordFormat = opts.recordFormat ?? 'mp4';
    this.recordStereo = opts.recordStereo ?? true;
    this.defaultWebhookUrl = opts.defaultWebhookUrl ?? null;
    this._nativeFunctions = opts.nativeFunctions ?? [];

    // Store new constructor params
    this._enablePostPromptOverride = opts.enablePostPromptOverride ?? false;
    this._checkForInputOverride = opts.checkForInputOverride ?? false;
    this._schemaValidation = opts.schemaValidation ?? true;
    this._schemaPath = opts.schemaPath ?? null;

    // Before any warning below, so suppressLogs silences the constructor too.
    if (opts.suppressLogs) {
      suppressAllLogs(true);
    }

    // Webhook signing key: explicit option > SIGNALWIRE_SIGNING_KEY env > null.
    // Per porting-sdk/webhooks.md: when null, validation is disabled and we
    // log a prominent one-shot warning so operators don't ship an unsigned
    // production agent by accident.
    const explicitKey =
      typeof opts.signingKey === 'string' && opts.signingKey.length > 0 ? opts.signingKey : null;
    const envKey = process.env['SIGNALWIRE_SIGNING_KEY'];
    this._signingKey =
      explicitKey ?? (typeof envKey === 'string' && envKey.length > 0 ? envKey : null);
    this._webhookTrustProxy = opts.webhookTrustProxy ?? false;
    if (this._signingKey === null) {
      // Exact warning text mandated by porting-sdk/webhooks.md so all ports
      // emit the same operator-facing message.
      this.log.warn(
        '[signalwire] webhook signature validation is disabled — set signingKey or SIGNALWIRE_SIGNING_KEY to enable',
      );
    }

    this._promptManager = new PromptManager(opts.usePom ?? true, this);
    // A shared secret (option, then SIGNALWIRE_SWAIG_SECRET) lets tokens minted
    // by one process validate on another replica or after a restart.
    this.sessionManager = new SessionManager(
      opts.tokenExpirySecs ?? 3600,
      opts.swaigSecret || process.env['SIGNALWIRE_SWAIG_SECRET'] || undefined,
    );
    // swmlBuilder is inherited from SWMLService (initialized via super()).

    // Setup auth — populate the legacy basicAuthCreds/basicAuthSource
    // mirrors so AgentBase callers that read them still work.
    // SWMLService's authCredentials (set in super()) is the source of truth
    // for HTTP-level enforcement.
    // Resolution order: constructor > config file > environment > generated.
    // SecurityConfig (built by SWMLService from the config file and the
    // environment) applies the middle two and records which supplied it.
    const configured = opts.basicAuth ? null : this.security.getBasicAuth();
    if (opts.basicAuth) {
      this.basicAuthCreds = opts.basicAuth;
      this.basicAuthSource = 'provided';
    } else if (configured) {
      this.basicAuthCreds = configured;
      this.basicAuthSource = this.security.basicAuthSource ?? 'environment';
    } else {
      const envUser = process.env['SWML_BASIC_AUTH_USER'];
      // No password in the config file or SWML_BASIC_AUTH_PASSWORD, and
      // the caller did not pass basicAuth. Fall back to a random
      // password that exists only in this process; warn loudly so
      // external callers (tests, RPC clients, MCP) know why they are
      // getting HTTP 401.
      const username = envUser || this.name;
      this.basicAuthCreds = [username, randomBytes(16).toString('hex')];
      this.basicAuthSource = 'generated';
      this.log.warn(
        `basic_auth_password_autogenerated: username="${username}". ` +
          `No SWML_BASIC_AUTH_PASSWORD found in environment and no basicAuth ` +
          `passed to the agent constructor. The SDK generated a random ` +
          `password that exists only in this process; external callers will ` +
          `get HTTP 401 unless this process hands it to them ` +
          `(getBasicAuthCredentials()). ` +
          `To fix, set SWML_BASIC_AUTH_USER and SWML_BASIC_AUTH_PASSWORD in ` +
          `your .env, or pass { basicAuth: [user, pass] } to the agent ` +
          `constructor.`,
      );
    }

    // Apply static PROMPT_SECTIONS from the class if defined
    const ctor = this.constructor as typeof AgentBase;
    if (ctor.PROMPT_SECTIONS) {
      for (const section of ctor.PROMPT_SECTIONS) {
        this.promptAddSection(section.title, section);
      }
    }
  }

  /**
   * Static prompt sections: subclasses can define these declaratively.
   * Each entry is applied via promptAddSection() in the constructor.
   */
  static PROMPT_SECTIONS?: {
    title: string;
    body?: string;
    bullets?: string[];
    numbered?: boolean;
  }[];

  /** Guards {@link ensureToolsDefined} so `defineTools()` runs at most once. */
  private _toolsDefined = false;

  /**
   * Lifecycle hook for subclasses to register their SWAIG tools. Override it
   * and call `this.defineTool(...)` inside.
   *
   * You do **not** need to call this yourself — the base class invokes it
   * automatically (exactly once) the first time tools are needed: on
   * {@link renderSwml}, {@link getTools}, {@link serve}/{@link run}, or SWAIG
   * dispatch. It runs lazily rather than from the base constructor because in
   * JS/TS `super()` runs *before* a subclass's field initializers, so a
   * base-constructor call would see `undefined` fields. Deferring to first use
   * guarantees all subclass fields are initialized.
   *
   * Calling `this.defineTools()` manually (the old convention) still works and
   * is safe — the call is idempotent, so it will not double-register tools.
   */
  protected defineTools(): void {
    // Default no-op — subclasses override
  }

  /**
   * Run {@link defineTools} exactly once. Idempotent: safe to call from any
   * tool-consumption entry point and from a subclass constructor. This is how
   * `defineTools()` gets auto-invoked without falling into the JS field-init
   * ordering trap (see {@link defineTools}).
   */
  protected ensureToolsDefined(): void {
    if (this._toolsDefined) return;
    this._toolsDefined = true;
    this.defineTools();
  }

  /** Agent-level SWAIG error hook; see {@link onError}. */
  private _onError?: SwaigErrorHandler;

  /**
   * Register an agent-level error hook invoked when any SWAIG tool handler
   * throws. It runs after a tool's own `onError` (if any) and lets you report
   * failures (Sentry/Datadog/logging) and optionally control the user-facing
   * response — return a {@link FunctionResult} to override it, or nothing to
   * fall back to the default message. The error is always contained, so a
   * thrown handler never breaks the live call.
   *
   * @param handler - The error hook, or `undefined` to clear it.
   * @returns `this`, for chaining.
   */
  onError(handler: SwaigErrorHandler | undefined): this {
    this._onError = handler;
    return this;
  }

  /**
   * Public access to the list of registered tools.
   *
   * In Python, `define_tools()` is public and returns `List[SWAIGFunction]`.
   * In TypeScript, `defineTools()` is a protected setup hook (void). This
   * method provides the equivalent public "get all tools" capability.
   * @returns Array of all registered SwaigFunction instances.
   */
  getTools(): SwaigFunction[] {
    this.ensureToolsDefined();
    const tools: SwaigFunction[] = [];
    for (const [, fn] of this.toolRegistry) {
      if (fn instanceof SwaigFunction) tools.push(fn);
    }
    return tools;
  }

  // ── Public getters for Python-public properties ────────────────────

  /**
   * Public accessor for the PromptManager (POM).
   *
   * Python exposes `self.pom` as a public attribute. This getter
   * provides equivalent access for direct POM manipulation.
   */
  get promptManager(): PromptManager {
    return this._promptManager;
  }

  /**
   * Public accessor for the agent's POM as a {@link PromptObjectModel} instance.
   *
   * Python equivalent: ``agent.pom`` instance attribute (agent_base.py line 209)
   * is a ``signalwire.pom.pom.PromptObjectModel`` when ``use_pom=True``,
   * or ``None`` otherwise. This getter returns the equivalent TypeScript
   * ``PromptObjectModel`` instance — callers can use ``addSection``,
   * ``findSection``, ``renderMarkdown``, ``renderXml``, ``toJson``, ``toYaml``
   * exactly as in Python.
   *
   * The instance returned is a fresh snapshot built from the current
   * ``PomBuilder`` state, so mutating it does not feed back into the agent's
   * internal builder. To mutate the agent's prompt, use
   * ``promptAddSection`` / ``promptAddToSection`` / ``promptAddSubsection``.
   *
   * @returns A `PromptObjectModel` populated with the agent's sections, or `null` when POM mode is off.
   */
  get pom(): PromptObjectModel | null {
    const builder = this._promptManager.getPomBuilder();
    if (!builder) return null;
    return builder.pom;
  }

  /**
   * Public accessor for the native functions list.
   *
   * Python exposes `self.native_functions` as a public read/write attribute.
   * @returns A copy of the native functions list.
   */
  get nativeFunctions(): string[] {
    return this._nativeFunctions;
  }

  /** Set the native functions list. */
  set nativeFunctions(fns: string[]) {
    this._nativeFunctions = fns;
  }

  /**
   * Public read-only accessor for the SkillManager.
   *
   * Python exposes `self.skill_manager` as a public attribute. This getter
   * provides equivalent read access.
   */
  get skillManager(): SkillManager {
    return this._skillManager;
  }

  // ── Prompt methods ──────────────────────────────────────────────────

  /**
   * Set the main system prompt text for the AI.
   * @param text - The prompt text to use.
   * @returns This agent instance for chaining.
   */
  setPromptText(text: string): this {
    this._promptManager.setPromptText(text);
    return this;
  }

  /**
   * Set the post-prompt text evaluated after the call ends.
   * @param text - The post-prompt text to use.
   * @returns This agent instance for chaining.
   */
  setPostPrompt(text: string): this {
    this._promptManager.setPostPrompt(text);
    return this;
  }

  /**
   * Add a new section to the prompt with optional body, bullets, and subsections.
   * @param title - Section heading.
   * @param opts - Optional section content including body text, bullet points, and subsections.
   * @returns This agent instance for chaining.
   */
  promptAddSection(
    title: string,
    opts?: {
      body?: string;
      bullets?: string[];
      numbered?: boolean;
      numberedBullets?: boolean;
      subsections?: { title: string; body?: string; bullets?: string[] }[];
    },
  ): this {
    this._promptManager.addSection(title, opts);
    return this;
  }

  /**
   * Append content to an existing prompt section.
   * @param title - Title of the section to append to.
   * @param opts - Content to add: body text, a single bullet, or multiple bullets.
   * @returns This agent instance for chaining.
   */
  promptAddToSection(
    title: string,
    opts?: { body?: string; bullet?: string; bullets?: string[] },
  ): this {
    this._promptManager.addToSection(title, opts);
    return this;
  }

  /**
   * Add a subsection under an existing prompt section.
   * @param parentTitle - Title of the parent section.
   * @param title - Title of the new subsection.
   * @param opts - Optional body text and bullet points for the subsection.
   * @returns This agent instance for chaining.
   */
  promptAddSubsection(
    parentTitle: string,
    title: string,
    opts?: { body?: string; bullets?: string[] },
  ): this {
    this._promptManager.addSubsection(parentTitle, title, opts);
    return this;
  }

  /**
   * Check whether a prompt section with the given title exists.
   * @param title - Section title to look for.
   * @returns True if the section exists.
   */
  promptHasSection(title: string): boolean {
    return this._promptManager.hasSection(title);
  }

  /**
   * Get the fully rendered main prompt text.
   * @returns The assembled prompt string.
   */
  getPrompt(): string {
    return this._promptManager.getPrompt();
  }

  /**
   * Get the raw POM (Prompt Object Model) structure as an array of section data objects,
   * when the agent is in POM mode and has at least one section.
   *
   * Matches Python `get_prompt()` which returns `Union[str, List[Dict]]` — a raw list when
   * in POM mode (via `pom.to_list()` / `pom.render_dict()`), or a string otherwise.
   * The TS `getPrompt()` always returns a string (rendered Markdown), so this companion
   * method exposes the raw POM structure for callers that need it for serialisation or
   * inspection (e.g. skills that inspect prompt sections).
   *
   * @returns An array of POM section data objects, or null if not in POM mode or POM is empty.
   */
  getPromptPom(): Record<string, unknown>[] | null {
    const pom = this._promptManager.getPomBuilder();
    if (!pom) return null;
    const sections = pom.toDict();
    if (!sections.length) return null;
    return sections as Record<string, unknown>[];
  }

  /**
   * Get the post-prompt text, if one has been set.
   * @returns The post-prompt string, or null if not configured.
   */
  getPostPrompt(): string | null {
    return this._promptManager.getPostPrompt();
  }

  /**
   * Get the raw prompt text whatever `setPromptText` stored, or null when
   * no raw prompt has been set.
   *
   * Matches Python `PromptManager.get_raw_prompt()` which returns the raw
   * stored string or `None`. Use this instead of `getPrompt()` when you
   * need the unrendered text rather than the POM-rendered Markdown.
   *
   * @returns The raw prompt string, or null if not set.
   */
  getRawPrompt(): string | null {
    return this._promptManager.getRawPrompt();
  }

  /**
   * Set the prompt as a POM (Prompt Object Model) dictionary.
   *
   * Replaces the current POM sections with the provided structured data.
   * Each entry should have `title`, and optionally `body`, `bullets`,
   * `numbered`, `numberedBullets`, and `subsections`.
   *
   * @param pom - Array of POM section dictionaries.
   * @returns This agent instance for chaining.
   * @throws Error if POM mode is not enabled (`usePom: false`).
   */
  setPromptPom(pom: Record<string, unknown>[]): this {
    const pomBuilder = this._promptManager.getPomBuilder();
    if (!pomBuilder) {
      throw new Error('usePom must be true to use setPromptPom');
    }
    // Clear existing sections and rebuild from the provided POM array
    pomBuilder.reset();
    for (const section of pom) {
      const title = (section['title'] as string) ?? '';
      pomBuilder.addSection(title, {
        body: section['body'] as string | undefined,
        bullets: section['bullets'] as string[] | undefined,
        numbered: section['numbered'] as boolean | undefined,
        numberedBullets: section['numberedBullets'] as boolean | undefined,
        subsections: section['subsections'] as
          { title: string; body?: string; bullets?: string[] }[] | undefined,
      });
    }
    return this;
  }

  // ── Contexts ────────────────────────────────────────────────────────

  /**
   * Get the agent's contexts builder, creating it on first use, or replace it.
   *
   * Called with no argument, it returns the builder the agent already has, so
   * calling it again adds to the same workflow, as in the Python SDK.
   *
   * Given a plain object, it uses that object as the contexts, rendered as it
   * is, and returns the agent, as the Python SDK does with a dict.
   *
   * @param contexts - A ContextBuilder to use in place of the current one, or
   *   the contexts as a plain object.
   * @returns The active ContextBuilder, or the agent when given an object.
   */
  defineContexts(contexts?: ContextBuilder): ContextBuilder;
  defineContexts(contexts: Record<string, unknown>): this;
  defineContexts(contexts?: ContextBuilder | Record<string, unknown>): ContextBuilder | this {
    if (contexts !== undefined && !(contexts instanceof ContextBuilder)) {
      if (contexts === null || typeof contexts !== 'object' || Array.isArray(contexts)) {
        throw new TypeError('contexts must be an object or a ContextBuilder');
      }
      this._rawContexts = contexts;
      this.contextsBuilder = null;
      return this;
    }
    this._rawContexts = null;
    if (contexts instanceof ContextBuilder) {
      this.contextsBuilder = contexts;
    } else if (!this.contextsBuilder) {
      this.contextsBuilder = new ContextBuilder();
    }
    // Attach agent reference so ContextBuilder.validate() can check
    // user tool names against reserved native tool names.
    this.contextsBuilder.attachAgent(this)._shareUnofferedWarnings(this._unofferedToolsWarned);
    return this.contextsBuilder;
  }

  /**
   * Remove all contexts, returning the agent to a no-contexts state.
   *
   * This is a convenience wrapper around `defineContexts().reset()`.
   * Use it in a dynamic config callback when you need to rebuild
   * contexts from scratch for a specific request.
   *
   * @returns This agent instance for chaining.
   */
  resetContexts(): this {
    if (this.contextsBuilder) {
      this.contextsBuilder.reset();
    }
    this._rawContexts = null;
    return this;
  }

  /**
   * Get the contexts dictionary as serialised SWML, or null when no
   * contexts have been defined yet.
   *
   * Matches Python `PromptManager.get_contexts()` which returns the
   * contexts dict or `None`.
   *
   * @returns Contexts dict, or null when no contexts are defined.
   */
  getContexts(): Record<string, unknown> | null {
    if (!this.contextsBuilder) return this._rawContexts;
    return this.contextsBuilder.toDict();
  }

  // ── AI config methods ───────────────────────────────────────────────

  /**
   * Add a single speech-recognition hint.
   * @param hint - Word or phrase to boost in speech recognition.
   * @returns This agent instance for chaining.
   */
  addHint(hint: string): this {
    this.hints.push(hint);
    return this;
  }

  /**
   * Add multiple speech-recognition hints at once.
   * @param hints - Array of words or phrases to boost.
   * @returns This agent instance for chaining.
   */
  addHints(hints: string[]): this {
    this.hints.push(...hints);
    return this;
  }

  /**
   * Add a pattern-based speech-recognition hint with find-and-replace behavior.
   * @param opts - Pattern hint configuration with a descriptive hint label,
   *   regex pattern, replacement string, and optional case-insensitive flag.
   * @returns This agent instance for chaining.
   */
  addPatternHint(opts: {
    hint: string;
    pattern: string;
    replace: string;
    ignoreCase?: boolean;
  }): this {
    const entry: Record<string, unknown> = {
      hint: opts.hint,
      pattern: opts.pattern,
      replace: opts.replace,
    };
    if (opts.ignoreCase) entry['ignore_case'] = true;
    this.hints.push(entry as unknown as string);
    return this;
  }

  /**
   * Add a supported language to the AI configuration.
   * @param config - Language configuration including name, code, voice, and optional fillers.
   *   `params` may be set to attach engine-specific tuning (voice stability,
   *   similarity boost, model knobs, etc.); only emitted into SWML when
   *   non-empty so existing entries stay byte-identical when no params are
   *   passed (Python ai_config_mixin.py `add_language`).
   * @returns This agent instance for chaining.
   */
  addLanguage(config: LanguageConfig): this {
    const lang: Record<string, unknown> = {
      name: config.name,
      code: config.code,
    };
    // A list of voices, explicit engine/model, or a combined "engine.voice:model"
    const voice = config.voice === undefined ? undefined : _voiceChain(config.voice);
    if (Array.isArray(voice)) {
      if (config.engine || config.model) {
        throw new Error(
          'a list of voices names each as engine.voice:model; engine and model are for one voice',
        );
      }
      lang['voice'] = voice;
    } else if (config.engine || config.model) {
      if (voice) lang['voice'] = voice;
      if (config.engine) lang['engine'] = config.engine;
      if (config.model) lang['model'] = config.model;
    } else if (typeof voice === 'string' && voice.includes('.') && voice.includes(':')) {
      const colon = voice.indexOf(':');
      const engineVoice = voice.slice(0, colon);
      const dot = engineVoice.indexOf('.');
      if (dot >= 0) {
        lang['voice'] = engineVoice.slice(dot + 1);
        lang['engine'] = engineVoice.slice(0, dot);
        lang['model'] = voice.slice(colon + 1);
      } else {
        // As the reference: a string it can't split is sent as it is
        lang['voice'] = voice;
      }
    } else if (voice) {
      lang['voice'] = voice;
    }
    // Fillers as the reference emits them: speech_fillers and function_fillers
    // when both are given, and one given alone as the older `fillers` list.
    // The object forms this SDK once took are flattened into lists.
    const flatten = (value: unknown): string[] => {
      if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
      if (value && typeof value === 'object') return Object.values(value).flatMap(flatten);
      return [];
    };
    const legacyFillers = config.fillers && !Array.isArray(config.fillers);
    const speech = config.speechFillers ?? (config.fillers ? flatten(config.fillers) : undefined);
    const fn = config.functionFillers ? flatten(config.functionFillers) : undefined;
    if (legacyFillers || (config.functionFillers && !Array.isArray(config.functionFillers))) {
      this.log.warn(
        'addLanguage(): fillers keyed by category, and functionFillers keyed by function, are ' +
          'flattened into lists; pass speechFillers and functionFillers as string arrays',
      );
    }
    if (speech?.length && fn?.length) {
      lang['speech_fillers'] = speech;
      lang['function_fillers'] = fn;
    } else if (speech?.length || fn?.length) {
      lang['fillers'] = speech?.length ? speech : fn;
    }
    if (config.speechModel) lang['speech_model'] = config.speechModel;
    // Per-language params — only emit the key when non-empty (Python equivalent:
    // `if params: language["params"] = params`).
    if (config.params && Object.keys(config.params).length > 0) {
      lang['params'] = config.params;
    }
    this.languages.push(lang as unknown as LanguageConfig);
    return this;
  }

  /**
   * Replace all configured languages with a new list.
   * @param languages - Array of language configurations.
   * @returns This agent instance for chaining.
   */
  setLanguages(languages: LanguageConfig[]): this {
    this.languages = [];
    for (const l of languages) this.addLanguage(l);
    return this;
  }

  /**
   * Set the agent's voice, for a language that has none of its own: the ai
   * verb's `voice`.
   *
   * @param voice - One voice as `"engine.voice:model"`, or a list of up to 8,
   *   the first speaking and the rest its fallbacks, tried in order when it
   *   fails. Null clears it.
   * @returns This agent instance for chaining.
   * @throws {Error} For an empty voice, an empty list, or more than 8.
   */
  setAgentVoice(voice: VoiceChain | null): this {
    this.agentVoice = voice === null ? null : _voiceChain(voice);
    return this;
  }

  /**
   * Set the voices tried when every voice of a language, or the agent's, has
   * failed, before the platform's own last resort: the ai verb's
   * `fallback_voice`.
   *
   * @param voice - One voice as `"engine.voice:model"`, or a list of up to 8,
   *   tried in order. Null clears it.
   * @returns This agent instance for chaining.
   * @throws {Error} For an empty voice, an empty list, or more than 8.
   */
  setFallbackVoice(voice: VoiceChain | null): this {
    this.fallbackVoice = voice === null ? null : _voiceChain(voice, 'fallback_voice');
    return this;
  }

  /**
   * Set the voice for every voice the agent leaves out: its own, a language's
   * with no voice, a multilingual language's with no voice. The SWML variable
   * `default_voice` is set just before the ai verb; a voice the agent sets
   * itself wins.
   *
   * @param voice - One voice (`"engine.voice:model"`), a list of up to 8 (the
   *   first speaks, the rest are its fallbacks), or an object of language codes
   *   to either, with a `default` entry for the rest:
   *   `{ es: 'elevenlabs.lucia', default: 'rime.spore' }`. A language matches by
   *   its exact code, then its base language (`es` for `es-MX`), then `default`.
   *   With no multilingual languages of its own, the object's languages become
   *   them. Null clears it.
   * @returns This agent instance for chaining.
   * @throws {Error} For an empty voice, more than 8, or a language that isn't a code.
   */
  setDefaultVoice(voice: VoicesByLanguage | null): this {
    this.defaultVoice = voice === null ? null : _voicesByLanguage(voice);
    return this;
  }

  /**
   * Configure ASR-driven multilingual mode (Mode B).
   *
   * Emits a top-level `multilingual` object on the AI verb. The recognizer runs
   * in code-switching mode and the agent answers in whatever language the caller
   * actually spoke — the model does not pick the language. Mutually exclusive
   * with {@link setLanguages}; if both are set the server uses `multilingual` and
   * ignores `languages`.
   *
   * @param config - The multilingual config object (languages, allowed,
   *   start_language, min_switch_words, fillers, etc.). It's sent as given:
   *   unlike the other voice methods, the SDK doesn't check its voices, so a
   *   list of more than 8 reaches the platform.
   * @returns This agent instance for chaining.
   */
  setMultilingual(config: Record<string, unknown>): this {
    if (config && typeof config === 'object') {
      this.multilingual = config;
    }
    return this;
  }

  /**
   * Set (or replace) the per-language `params` dict on an already-added
   * language. Useful when language entries are built up via {@link addLanguage}
   * first and engine-specific tuning is added later (e.g., from a config
   * loader).
   *
   * Python equivalent: `set_language_params(code, params)`. Passing an empty
   * object removes the `params` key entirely. Unknown codes are a no-op.
   *
   * @param code - Language code as previously passed to {@link addLanguage} (e.g. `"en-US"`).
   * @param params - Engine-specific params dict to attach. Empty object removes the key.
   * @returns This agent instance for chaining.
   */
  setLanguageParams(code: string, params: Record<string, unknown>): this {
    for (const language of this.languages as unknown as Record<string, unknown>[]) {
      if (language['code'] === code) {
        if (params && Object.keys(params).length > 0) {
          language['params'] = params;
        } else {
          delete language['params'];
        }
        break;
      }
    }
    return this;
  }

  /**
   * Read the per-language `params` dict for a previously-added language.
   *
   * Python equivalent: `get_language_params(code)`. Returns `undefined` if the
   * code is unknown or the language has no params set — no exception path.
   *
   * @param code - Language code as previously passed to {@link addLanguage}.
   * @returns The params dict if set, `undefined` otherwise (including when the code is unknown).
   */
  getLanguageParams(code: string): Record<string, unknown> | undefined {
    for (const language of this.languages as unknown as Record<string, unknown>[]) {
      if (language['code'] === code) {
        return language['params'] as Record<string, unknown> | undefined;
      }
    }
    return undefined;
  }

  /**
   * Add a pronunciation override rule for the TTS engine.
   * @param rule - Pronunciation rule specifying the text to replace and its substitute.
   * @returns This agent instance for chaining.
   */
  addPronunciation(rule: PronunciationRule): this {
    const r: Record<string, unknown> = { replace: rule.replace, with: rule.with };
    if (rule.ignoreCase) r['ignore_case'] = rule.ignoreCase;
    this.pronounce.push(r as unknown as PronunciationRule);
    return this;
  }

  /**
   * Replace all pronunciation rules with a new list.
   * @param rules - Array of pronunciation rule objects.
   * @returns This agent instance for chaining.
   */
  setPronunciations(rules: PronunciationRule[]): this {
    this.pronounce = [];
    for (const rule of rules) {
      this.addPronunciation(rule);
    }
    return this;
  }

  /**
   * Set a single AI parameter (e.g. "temperature", "top_p").
   * @param key - Parameter name.
   * @param value - Parameter value.
   * @returns This agent instance for chaining.
   */
  setParam(key: string, value: unknown): this {
    this.params[key] = value;
    return this;
  }

  /**
   * Merge multiple AI parameters into the existing params object.
   * @param params - Key-value pairs to merge.
   * @returns This agent instance for chaining.
   */
  setParams(params: Record<string, unknown>): this {
    safeAssign(this.params, params);
    return this;
  }

  /**
   * Set how the call checks its functions' semantic gates (see
   * {@link SemanticGate}).
   *
   * Each option left out leaves its current setting as it is; the platform's
   * default applies to a setting that was never set.
   * @param opts - The gate settings.
   * @param opts.enabled - `false` dispatches gated functions without checking
   *   their gates. Default `true`. Sent as `semantic_gates_enabled`.
   * @param opts.timeoutMs - The time one check may take, 500 to 10000
   *   milliseconds, preparing the request and any retry included. A check that
   *   runs out blocks the call. Default 2500. Sent as
   *   `semantic_gate_timeout_ms`.
   * @param opts.history - How many recent dialogue entries the decision model
   *   sees, 0 to 100. Default 20. Sent as `semantic_gate_history`.
   * @param opts.dialogue - Which dialogue the decision model judges:
   *   `'window'`, the newest `history` entries, or `'proposal'`, those since
   *   `global_data.semantic_state` last changed (see
   *   {@link FunctionResult.setSemanticState}), from the agent's first turn
   *   after it: the read-back and the caller's reply. With no
   *   `semantic_state` set, the window. A gate's own `dialogue` and `history`
   *   take the place of these for its function. Default `'window'`. Sent as
   *   `semantic_gate_dialogue`; it needs a platform release that has it.
   * @returns This agent instance for chaining.
   * @throws {Error} When a value has the wrong type or is out of range.
   */
  setSemanticGates(
    opts: {
      enabled?: boolean;
      timeoutMs?: number;
      history?: number;
      dialogue?: 'window' | 'proposal';
    } = {},
  ): this {
    // Check every value before setting any, so a refused call changes nothing
    const { enabled, timeoutMs, history, dialogue } = opts;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new Error(`enabled must be a boolean, got ${JSON.stringify(enabled)}`);
    }
    if (
      dialogue !== undefined &&
      (typeof dialogue !== 'string' || !(GATE_DIALOGUES as readonly string[]).includes(dialogue))
    ) {
      throw new Error(
        `dialogue must be one of ${JSON.stringify(GATE_DIALOGUES)}, got ${JSON.stringify(dialogue)}`,
      );
    }
    const ranges: Array<[string, string, unknown, number, number]> = [
      ['semantic_gate_timeout_ms', 'timeout_ms', timeoutMs, 500, 10000],
      ['semantic_gate_history', 'history', history, 0, 100],
    ];
    for (const [, name, value, low, high] of ranges) {
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high) {
        throw new Error(
          `${name} must be an integer from ${low} to ${high}, got ${JSON.stringify(value)}`,
        );
      }
    }
    if (enabled !== undefined) this.params['semantic_gates_enabled'] = enabled;
    if (dialogue !== undefined) this.params['semantic_gate_dialogue'] = dialogue;
    for (const [param, , value] of ranges) {
      if (value !== undefined) this.params[param] = value;
    }
    return this;
  }

  /**
   * Set what the model is told when it calls a tool it can't use now.
   *
   * Without it, the platform says nothing ran, which steps offer the tool, and
   * which tools are available now. `text` takes its place, with `${function}`
   * for the tool's name, `${tools}` for the tools the request offered,
   * comma-separated, and `${steps}` for the current context's steps whose
   * functions include it (empty for a name the agent doesn't have). Sent as
   * the `unavailable_function_response` param; it needs a platform release
   * that has it.
   * @param text - The text.
   * @returns This agent instance for chaining.
   * @throws {Error} When `text` isn't a non-empty string.
   */
  setUnavailableFunctionResponse(text: string): this {
    if (typeof text !== 'string' || !text) throw new Error('text must be a non-empty string');
    this.params['unavailable_function_response'] = text;
    return this;
  }

  /**
   * **MERGES** `data` into the global_data object passed into the AI
   * configuration. **Despite the name, this does NOT replace** the existing
   * object — existing keys are preserved and incoming keys overwrite only on
   * collision (it calls `.update()`-style merge, matching Python
   * `set_global_data`). This is intentional: skills and other callers each
   * contribute keys via {@link updateGlobalData}, and a replacing
   * `setGlobalData` would silently clobber their contributions.
   *
   * - To **add/override** keys while keeping the rest: this method or the
   *   identical {@link updateGlobalData}.
   * - To **fully replace** global_data (clearing every prior key, including
   *   skill-contributed ones): use {@link replaceGlobalData}.
   *
   * @param data - Key-value pairs to merge into global data.
   * @returns This agent instance for chaining.
   * @see updateGlobalData - explicit merge alias.
   * @see replaceGlobalData - true replace semantics.
   */
  setGlobalData(data: Record<string, unknown>): this {
    safeAssign(this.globalData, data);
    return this;
  }

  /**
   * Merge additional entries into the existing global_data object. Identical in
   * behavior to {@link setGlobalData} (both merge); use this name when the
   * intent is explicitly "add to" rather than "set". Skills register their
   * global data through this path.
   *
   * @param data - Key-value pairs to merge into global data.
   * @returns This agent instance for chaining.
   * @see replaceGlobalData - to clear prior keys instead of merging.
   */
  updateGlobalData(data: Record<string, unknown>): this {
    safeAssign(this.globalData, data);
    return this;
  }

  /**
   * **REPLACES** the entire global_data object: every previously-set key
   * (including skill-contributed keys) is cleared, and `data` becomes the new
   * global_data. Use this when you genuinely want a fresh object — the
   * unambiguous counterpart to the merging {@link setGlobalData} /
   * {@link updateGlobalData}.
   *
   * A shallow copy of `data` is stored, so later mutations of the caller's
   * object do not leak into the agent.
   *
   * TS-native addition: Python's reference SDK has no replace path (its
   * `set_global_data` only merges), so this has no Python counterpart — see
   * `PORT_ADDITIONS.md`.
   *
   * @param data - The new global_data object (replaces all prior keys).
   * @returns This agent instance for chaining.
   * @see setGlobalData - the merging counterpart (does NOT clear prior keys).
   */
  replaceGlobalData(data: Record<string, unknown>): this {
    this.globalData = { ...data };
    return this;
  }

  /**
   * Set the list of native SWAIG function names (built-in platform functions).
   * @param funcs - Array of native function names.
   * @returns This agent instance for chaining.
   */
  setNativeFunctions(funcs: string[]): this {
    this._nativeFunctions = funcs;
    return this;
  }

  /**
   * The complete set of internal SWAIG function names that accept fillers,
   * matching the SWAIGInternalFiller schema definition. Any name outside
   * this set is silently ignored by the runtime — addInternalFiller /
   * setInternalFillers warn if you pass an unknown name.
   */
  static readonly SUPPORTED_INTERNAL_FILLER_NAMES: ReadonlySet<string> = new Set([
    'hangup', // AI is hanging up the call
    'check_time', // AI is checking the time
    'wait_for_user', // AI is waiting for user input
    'wait_seconds', // deliberate pause / wait period
    'adjust_response_latency', // AI is adjusting response timing
    'next_step', // transitioning between steps in prompt.contexts
    'change_context', // switching between contexts in prompt.contexts
    'get_visual_input', // processing visual input (enable_vision)
    'get_ideal_strategy', // thinking (enable_thinking)
  ]);

  /**
   * Set internal fillers for native SWAIG functions.
   *
   * Internal fillers are short phrases the AI agent speaks (via TTS) while
   * an internal/native function is running, so the caller doesn't hear
   * dead air during transitions or background work.
   *
   * Supported function names (matches the SWAIGInternalFiller schema):
   *
   *   hangup                  — when the agent is hanging up
   *   check_time              — when checking the time
   *   wait_for_user           — when waiting for user input
   *   wait_seconds            — during deliberate pauses
   *   adjust_response_latency — when adjusting response timing
   *   next_step               — transitioning between steps in prompt.contexts
   *   change_context          — switching between contexts in prompt.contexts
   *   get_visual_input        — processing visual input (enable_vision=true)
   *   get_ideal_strategy      — thinking (enable_thinking=true)
   *
   * Notably NOT supported: change_step, gather_submit, or arbitrary
   * user-defined SWAIG function names. The runtime only honors fillers
   * for the names listed above; everything else is silently ignored at
   * the SWML level. This method warns at registration time if you pass
   * an unknown name so you catch the typo early.
   *
   * @param internalFillers - Map of function name to language-keyed filler phrases.
   * @returns This agent instance for chaining.
   *
   * @example
   * agent.setInternalFillers({
   *   next_step: {
   *     'en-US': ['Moving to the next step...', 'Great, let us continue...'],
   *     'es':    ['Pasando al siguiente paso...']
   *   },
   *   check_time: {
   *     'en-US': ['Let me check the time...']
   *   }
   * });
   */
  setInternalFillers(internalFillers: Record<string, Record<string, string[]>>): this {
    if (!internalFillers || typeof internalFillers !== 'object') return this;
    const supported = AgentBase.SUPPORTED_INTERNAL_FILLER_NAMES;
    const unknown = Object.keys(internalFillers)
      .filter((name) => !supported.has(name))
      .sort();
    if (unknown.length) {
      this.log.warn(
        `unknown_internal_filler_names: [${unknown.join(', ')}]. ` +
          `setInternalFillers received names that the SWML schema does not ` +
          `recognize. Those entries will be ignored by the runtime. Supported ` +
          `names: [${[...supported].sort().join(', ')}].`,
      );
    }
    for (const [name, langMap] of Object.entries(internalFillers)) {
      this.internalFillers[name] = { ...(this.internalFillers[name] ?? {}), ...langMap };
    }
    return this;
  }

  /**
   * Add internal filler phrases for a single internal function and language.
   *
   * See {@link setInternalFillers} for the complete list of supported
   * functionName values and an explanation of what fillers do.
   *
   * @param functionName - One of the supported internal function names
   *   (see SUPPORTED_INTERNAL_FILLER_NAMES). Names outside the supported
   *   set log a warning and are ignored by the runtime.
   * @param languageCode - BCP-47 language code for the fillers (e.g. 'en-US').
   * @param fillers - Array of filler phrases.
   * @returns This agent instance for chaining.
   */
  addInternalFiller(functionName: string, languageCode: string, fillers: string[]): this {
    if (!AgentBase.SUPPORTED_INTERNAL_FILLER_NAMES.has(functionName)) {
      this.log.warn(
        `unknown_internal_filler_name: "${functionName}". addInternalFiller ` +
          `received a function name the SWML schema does not recognize. The ` +
          `entry will be stored but the runtime will not play these fillers. ` +
          `Supported names: [${[...AgentBase.SUPPORTED_INTERNAL_FILLER_NAMES].sort().join(', ')}].`,
      );
    }
    if (!this.internalFillers[functionName]) {
      this.internalFillers[functionName] = {};
    }
    this.internalFillers[functionName][languageCode] = fillers;
    return this;
  }

  /**
   * Add a remote SWAIG function include reference.
   * @param url - URL of the remote SWAIG endpoint.
   * @param functions - Function names available at that endpoint.
   * @param metaData - Optional metadata to attach to the include.
   * @returns This agent instance for chaining.
   */
  addFunctionInclude(url: string, functions: string[], metaData?: Record<string, unknown>): this {
    const inc: FunctionInclude = { url, functions };
    if (metaData) inc.meta_data = metaData;
    this.functionIncludes.push(inc);
    return this;
  }

  /**
   * Replace the entire list of function includes.
   * Each include must have a `url` and `functions` array.
   * @param includes - Array of function include objects.
   * @returns This agent instance for chaining.
   */
  setFunctionIncludes(includes: FunctionInclude[]): this {
    this.functionIncludes = includes.filter((inc) => inc.url && Array.isArray(inc.functions));
    return this;
  }

  /**
   * Merge LLM-specific parameters into the main prompt configuration (e.g. model, temperature).
   * @param params - Key-value LLM parameters to merge.
   * @returns This agent instance for chaining.
   */
  setPromptLlmParams(params: Record<string, unknown>): this {
    safeAssign(this.promptLlmParams, params);
    return this;
  }

  /**
   * Merge LLM-specific parameters into the post-prompt configuration.
   * @param params - Key-value LLM parameters to merge.
   * @returns This agent instance for chaining.
   */
  setPostPromptLlmParams(params: Record<string, unknown>): this {
    safeAssign(this.postPromptLlmParams, params);
    return this;
  }

  /**
   * Enable debug event webhooks for this agent.
   * @param level - Debug verbosity level (defaults to 1).
   * @returns This agent instance for chaining.
   */
  enableDebugEvents(level = 1): this {
    this.debugEventsEnabled = true;
    this.debugEventsLevel = level;
    return this;
  }

  // ── SIP routing ────────────────────────────────────────────────────

  /**
   * Enable SIP routing for this agent.
   * @param autoMap - When true, automatically map SIP usernames to the agent route (defaults to true).
   * @param path - HTTP path for the SIP routing endpoint (defaults to '/sip').
   * @returns This agent instance for chaining.
   */
  enableSipRouting(autoMap = true, path = '/sip'): this {
    this._sipRoutingEnabled = true;
    this._sipRoute = path;

    // Register a routing callback at `path` that extracts the SIP username from
    // the request body and consults this agent's registered usernames. Mirrors
    // Python `enable_sip_routing` (core/agent_base.py:708-753): the callback is
    // what makes `_sipUsernames` CONSULTED rather than stored-but-unconsulted.
    //
    // Framework-free `(body, headers)` shape; only the body is inspected. When
    // the username is registered with THIS agent the callback returns null so
    // the agent serves its own SWML (no redirect — it already handles that
    // username). An unregistered username also returns null, letting an
    // enclosing AgentServer's server-level callback (registered at the same
    // path, checked first) decide the cross-agent redirect.
    const sipRoutingCallback: RoutingCallback = (body) => {
      const sipUsername = AgentBase.extractSipUsername(body);
      if (sipUsername) {
        this.log.info(`sip_username_extracted username=${sipUsername}`);
        if (this._sipUsernames && this._sipUsernames.has(sipUsername.toLowerCase())) {
          this.log.info(`sip_username_matched username=${sipUsername}`);
          // Handled by this agent; no redirect needed.
          return null;
        }
        this.log.info(`sip_username_not_matched username=${sipUsername}`);
      }
      return null;
    };
    this.registerRoutingCallback(sipRoutingCallback, path);

    if (autoMap) {
      this._sipAutoMap = true;
      this.autoMapSipUsernames();
    }
    return this;
  }

  /**
   * Register a SIP username to route to this agent.
   * @param username - The SIP username to register.
   * @returns This agent instance for chaining.
   */
  registerSipUsername(username: string): this {
    if (!this._sipUsernames) this._sipUsernames = new Map();
    this._sipUsernames.set(username.toLowerCase(), this.route);
    return this;
  }

  /**
   * Automatically register common SIP usernames based on this agent's
   * name and route. Derives cleaned variants (alphanumeric + underscore)
   * and registers each via `registerSipUsername()`.
   *
   * Port of Python's `auto_map_sip_usernames()`:
   * - Registers a cleaned version of the agent name
   * - Registers a cleaned version of the route (if different from name)
   * - For names longer than 3 characters, also registers a vowel-stripped variant
   *
   * @returns This agent instance for chaining.
   */
  autoMapSipUsernames(): this {
    // Register username based on agent name
    const cleanName = this.name.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (cleanName) {
      this.registerSipUsername(cleanName);
    }

    // Register username based on route (without slashes)
    const cleanRoute = this.route.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (cleanRoute && cleanRoute !== cleanName) {
      this.registerSipUsername(cleanRoute);
    }

    // Register common variations if they make sense
    if (cleanName.length > 3) {
      // Register without vowels
      const noVowels = cleanName.replace(/[aeiou]/g, '');
      if (noVowels !== cleanName && noVowels.length > 2) {
        this.registerSipUsername(noVowels);
      }
    }

    return this;
  }

  /**
   * Register a callback at a specific HTTP path that decides how to route an
   * incoming request.
   *
   * When called, the endpoint at `path` will invoke `callback` with the parsed
   * request body. If `callback` returns a non-empty route string the server
   * responds with a `307` redirect to it (`Location: <route>`), so the
   * request goes to the right agent. If `callback` returns `null` / `undefined` the
   * agent's own SWML is returned instead (normal processing).
   *
   * Mirrors Python `swml_service.register_routing_callback` /
   * `web_mixin.register_routing_callback`.
   *
   * @param callback - Function receiving the parsed request body and returning a
   *   route string to redirect, or null/undefined for normal processing.
   * @param path - HTTP path where this callback endpoint is registered
   *   (default: '/sip').
   * @returns This agent instance for chaining.
   */
  registerRoutingCallback(callback: RoutingCallback, path = '/sip'): this {
    // Normalize path: ensure leading slash, strip trailing slash
    let normalized = path.replace(/\/+$/, '') || '/';
    if (!normalized.startsWith('/')) normalized = `/${normalized}`;
    this._routingCallbacks.set(normalized, callback);
    // Invalidate cached app so getApp() re-registers routes with the new callback.
    // _app is non-nullable on the parent (SWMLService); rebuild fresh.
    this._app = new Hono();
    this._appBuiltByAgent = false;
    this._routerApp = null;
    return this;
  }

  /**
   * Extract the SIP username from a request body's call.to field.
   * @param requestBody - The parsed request body containing call information.
   * @returns The extracted SIP username, or null if not found.
   */
  static extractSipUsername(requestBody: SwmlRequestData): string | null {
    const call = requestBody?.['call'] as Record<string, unknown> | undefined;
    const callTo = call?.['to'] as string | undefined;
    if (callTo) {
      // SIP/SIPS URIs: strip the scheme, then the username is the part before '@'.
      if (callTo.startsWith('sip:') || callTo.startsWith('sips:')) {
        const uri = callTo.replace(/^sips?:/, '');
        const atIdx = uri.indexOf('@');
        if (atIdx > 0) return uri.substring(0, atIdx);
        return uri;
      }
      // TEL URIs ("tel:+1234567890") — strip the scheme (parity with
      // SWMLService.extractSipUsername / Python swml_service.extract_sip_username).
      if (callTo.startsWith('tel:')) {
        return callTo.substring(4);
      }
      // Otherwise return the whole 'to' field.
      return callTo;
    }
    return null;
  }

  // ── MCP Integration ─────────────────────────────────────────────────

  /**
   * Add an external MCP server for tool discovery and invocation.
   * Tools are discovered via MCP protocol at session start and added to the AI's tool list.
   * @param url - MCP server HTTP endpoint URL
   * @param opts - Optional configuration: headers, resources, resourceVars
   * @returns This agent instance for chaining
   */
  addMcpServer(
    url: string,
    opts?: {
      headers?: Record<string, string>;
      resources?: boolean;
      resourceVars?: Record<string, string>;
    },
  ): this {
    const server: Record<string, unknown> = { url };
    if (opts?.headers && Object.keys(opts.headers).length) server['headers'] = opts.headers;
    if (opts?.resources) server['resources'] = true;
    if (opts?.resourceVars && Object.keys(opts.resourceVars).length)
      server['resource_vars'] = opts.resourceVars;
    this._mcpServers.push(server);
    return this;
  }

  /**
   * Expose this agent's tools as an MCP server endpoint at /mcp.
   * Adds a JSON-RPC 2.0 endpoint that MCP clients (Claude Desktop, other agents) can connect to.
   * The endpoint requires the agent's basic auth credentials, and lists and
   * calls only the tools the agent runs itself (not DataMap or external webhook tools).
   * @returns This agent instance for chaining
   */
  enableMcpServer(): this {
    this._mcpServerEnabled = true;
    return this;
  }

  /** Check if MCP server endpoint is enabled. */
  isMcpServerEnabled(): boolean {
    return this._mcpServerEnabled;
  }

  /** Get configured MCP servers (read-only copy). */
  getMcpServers(): Record<string, unknown>[] {
    return [...this._mcpServers];
  }

  /**
   * Whether the /mcp endpoint may list and call this tool: only tools this
   * agent runs itself. DataMap tools run on SignalWire and external webhook
   * tools run on another server, so neither has a handler here.
   */
  private isMcpCallable(fn: unknown): fn is SwaigFunction {
    return fn instanceof SwaigFunction && !fn.isExternal;
  }

  /** Build MCP tool list from registered tools. */
  private buildMcpToolList(): Record<string, unknown>[] {
    const tools: Record<string, unknown>[] = [];
    for (const [name, fn] of this.toolRegistry) {
      if (this.isMcpCallable(fn)) {
        const tool: Record<string, unknown> = {
          name,
          description: fn.description || name,
        };
        tool['inputSchema'] = fn._parameterSchema(this._nullableOptionalDefault());
        tools.push(tool);
      }
    }
    return tools;
  }

  /** Handle an MCP JSON-RPC 2.0 request. Returns the response object. */
  async handleMcpRequest(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const jsonrpc = (body['jsonrpc'] as string) || '';
    const method = (body['method'] as string) || '';
    const reqId = body['id'] ?? null;
    const params = (body['params'] as Record<string, unknown>) || {};

    if (jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: reqId,
        error: { code: -32600, message: 'Invalid JSON-RPC version' },
      };
    }

    // Initialize handshake
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: this.name, version: '1.0.0' },
        },
      };
    }

    // Initialized notification
    if (method === 'notifications/initialized') {
      return { jsonrpc: '2.0', id: reqId, result: {} };
    }

    // List tools
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id: reqId, result: { tools: this.buildMcpToolList() } };
    }

    // Call tool
    if (method === 'tools/call') {
      const toolName = (params['name'] as string) || '';
      const args = (params['arguments'] as Record<string, unknown>) || {};

      const fn = this.toolRegistry.get(toolName);
      if (!this.isMcpCallable(fn)) {
        return {
          jsonrpc: '2.0',
          id: reqId,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }

      try {
        // MCP bridge synthesizes a minimal SWAIG payload — only the fields the
        // handler path needs. Runtime shape unchanged; cast is compile-time only.
        const rawData = {
          function: toolName,
          argument: { parsed: [args] },
        } as unknown as SwaigRequest;
        const resultDict = await this._executeFunction(fn, args, rawData);
        // MCP content is text: a structured { tool_result, tool_prompt }
        // response goes as its JSON.
        const response = resultDict['response'] ?? '';
        const responseText = typeof response === 'string' ? response : JSON.stringify(response);
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: { content: [{ type: 'text', text: responseText }], isError: false },
        };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: { content: [{ type: 'text', text: `Error: ${msg}` }], isError: true },
        };
      }
    }

    // Ping
    if (method === 'ping') {
      return { jsonrpc: '2.0', id: reqId, result: {} };
    }

    return {
      jsonrpc: '2.0',
      id: reqId,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  // ── Tools ───────────────────────────────────────────────────────────
  //
  // `defineTool<P, R>(...)` is inherited from SWMLService — one generic
  // definition serves both classes. With a flat inline `parameters` map it
  // infers the handler's `args` precisely (args.phone: string, enum→literal
  // union, required vs optional); wrapped/loose schemas keep open-record args.

  /**
   * Register a SWAIG tool with a typed handler that receives named parameters
   * instead of the standard `(args, rawData)` convention.
   *
   * The SDK wraps the handler to unpack the args dict into positional params.
   * If no `parameters` schema is provided, one is inferred from the handler's
   * source code (parameter names and default values).
   *
   * @param opts - Tool definition with a typed handler function.
   * @returns This agent instance for chaining.
   */
  defineTypedTool(opts: {
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
    /**
     * The typed handler. Receives the AI-extracted arguments as named
     * positional parameters (in declaration order), optionally with a trailing
     * `rawData` record, and returns a SWAIG result. Precisely typed as
     * {@link TypedToolHandler} rather than the bare `Function` so a non-callable
     * — or a callable that returns nothing usable — is a compile-time error.
     */
    handler: TypedToolHandler;
    secure?: boolean;
    /** Phrases the AI says while the function runs (see `SwaigFunctionOptions.fillers`). */
    fillers?: Record<string, string[]>;
    waitFile?: string;
    waitFileLoops?: number;
    required?: string[];
    /** Semantic gates (see `SwaigFunctionOptions.gates`). */
    gates?: ReadonlyArray<SemanticGate | Record<string, unknown>>;
    /** Phrases said while the gates are checked (see `SwaigFunctionOptions.gateFillers`). */
    gateFillers?: FillerPhrases;
    /** Whether the model must vouch for the arguments (see `SwaigFunctionOptions.vouched`). */
    vouched?: boolean;
    /** Whether optional arguments take null (see `SwaigFunctionOptions.nullableOptional`). */
    nullableOptional?: boolean;
    /** Whether the handler reads the conversation (see `SwaigFunctionOptions.needsConversation`). */
    needsConversation?: boolean;
    /** Middleware around this tool's calls (see `SwaigFunctionOptions.middleware`). */
    middleware?: readonly ToolMiddleware[];
  }): this {
    let params = opts.parameters;
    let required = opts.required ?? [];
    let paramNames: string[];
    let hasRawData = false;

    const inferred = inferSchema(opts.handler);
    if (inferred) {
      paramNames = inferred.paramNames;
      hasRawData = inferred.hasRawData;
      if (!params) {
        params = inferred.parameters;
        required = inferred.required;
      }
    } else {
      // Could not infer — treat as old-style handler
      paramNames = [];
    }

    const wrapper =
      paramNames.length > 0
        ? createTypedHandlerWrapper(opts.handler, paramNames, hasRawData)
        : (opts.handler as SwaigHandler);

    const fn = new SwaigFunction({
      name: opts.name,
      description: opts.description,
      parameters: params,
      handler: wrapper,
      secure: opts.secure,
      fillers: opts.fillers,
      waitFile: opts.waitFile,
      waitFileLoops: opts.waitFileLoops,
      required,
      isTypedHandler: true,
      gates: opts.gates,
      gateFillers: opts.gateFillers,
      vouched: opts.vouched,
      nullableOptional: opts.nullableOptional,
      needsConversation: opts.needsConversation,
      middleware: opts.middleware,
    });
    this.toolRegistry.set(opts.name, fn);
    return this;
  }

  // getRegisteredTools / getTool / registerSwaigFunction are inherited from
  // SWMLService (the toolRegistry was lifted there so non-AgentBase services
  // — sidecars, standalone SWAIG hosts — can use the same surface).

  /**
   * Validate a tool-call token for the given function.
   *
   * Mirrors Python reference `core/mixins/state_mixin.py validate_tool_token`:
   * 1. Unknown function → `false`.
   * 2. Registered but non-secure → `true` without consulting SessionManager
   *    (non-secure tools never require a token).
   * 3. Raw-dict descriptors (e.g. DataMap) are treated as secure, matching
   *    Python's `isinstance(func, dict) → is_secure = True` branch.
   * 4. Missing token on a secure tool → `false`.
   * 5. Otherwise delegate to `SessionManager.validateToolToken`.
   *
   * Divergences from the Python reference:
   * - No debug-logging branch: `AgentBase` does not expose an agent-level
   *   debug-mode flag, so the per-call debug telemetry Python emits is
   *   omitted. `SessionManager` still logs its own validation outcomes.
   * - No token-derived call-id fallback: `SessionManager.debugToken`
   *   truncates the embedded call-id for log safety, so an extracted value
   *   cannot be round-tripped back through `validateToolToken`. The caller
   *   is expected to supply a non-empty `callId`; an empty one is forwarded
   *   unchanged and the underlying validator will reject it.
   */
  validateToolToken(functionName: string, token: string, callId: string): boolean {
    const fn = this.toolRegistry.get(functionName);
    if (!fn) return false;
    const isSecure = fn instanceof SwaigFunction ? fn.secure : true;
    if (!isSecure) return true;
    if (!token) return false;
    try {
      return this.sessionManager.validateToolToken(functionName, token, callId);
    } catch {
      return false;
    }
  }

  /**
   * Mint a per-call SWAIG-function token via the agent's SessionManager.
   *
   * Mirrors Python reference `core/mixins/state_mixin.py _create_tool_token`:
   * delegates to `SessionManager.createToolToken` and returns an empty
   * string on any failure (Python catches all exceptions and returns "").
   */
  createToolToken(toolName: string, callId: string): string {
    try {
      return this.sessionManager.createToolToken(toolName, callId);
    } catch {
      return '';
    }
  }

  // ── Call flow ───────────────────────────────────────────────────────

  /**
   * Add a SWML verb to execute before the answer phase (phase 1).
   * @param verbName - Name of the SWML verb (e.g. "play", "record").
   * @param config - The verb's body: an object, or the string, number or array
   *   some verbs take, such as sleep's duration.
   * @returns This agent instance for chaining.
   * @throws {SchemaValidationError} If the body doesn't fit the verb's schema,
   *   checked when the verb is added rather than when the SWML is rendered.
   * @throws {TypeError} For a body that isn't a JSON value.
   */
  addPreAnswerVerb(
    verbName: string,
    config: Record<string, unknown> | unknown[] | string | number | boolean,
  ): this {
    this.swmlBuilder._checkVerb(verbName, config);
    this.preAnswerVerbs.push([verbName, config]);
    return this;
  }

  /**
   * Send the call's states to a URL, as `connect`'s `status_url` does for an
   * outbound call. The agent's document starts with the `set_status_callback`
   * verb, before its pre-answer verbs and the answer, so it can send ringing
   * and answered.
   *
   * It covers the states after it runs, so created never arrives, and ringing
   * only for a call that rings before it's answered (a phone or SIP call; not
   * an inbound WebRTC call answered at once). It lasts until the call ends,
   * also across a SWML transfer. If the call is lost to a platform failure,
   * ended may not arrive. It adds to a dialed call's own callback, which it
   * doesn't change.
   *
   * @param statusUrl - An http or https URL of printable ASCII, at most 8192
   *   bytes; a SWML variable (`${...}` or `%{...}`) may sit anywhere in it.
   *   Null removes the callback.
   * @param statusEvents - The states to send, from created, ringing,
   *   answered, ending and ended, in any case; an entry may hold a SWML
   *   variable that expands to one of them. Omitted sends ended only, and an
   *   empty list none.
   * @returns This agent instance for chaining.
   * @throws {Error} For a URL or a state the platform would refuse.
   */
  setStatusCallback(statusUrl: string | null, statusEvents?: readonly string[] | null): this {
    this.statusCallback =
      statusUrl === null
        ? null
        : _statusCallbackParams(statusUrl, statusEvents, { allowVariables: true });
    return this;
  }

  /**
   * Configure the answer verb (phase 2) with optional settings.
   * @param config - Optional answer verb configuration.
   * @returns This agent instance for chaining.
   * @throws {SchemaValidationError} If the config doesn't fit the answer verb.
   */
  addAnswerVerb(config?: Record<string, unknown>): this {
    this.swmlBuilder._checkVerb('answer', config ?? {});
    this.answerConfig = config ?? {};
    return this;
  }

  /**
   * Add a SWML verb to execute after the answer phase but before the AI verb (phase 3).
   * @param verbName - Name of the SWML verb.
   * @param config - The verb's body: an object, or the string, number or array
   *   some verbs take, such as sleep's duration.
   * @returns This agent instance for chaining.
   * @throws {SchemaValidationError} If the body doesn't fit the verb's schema,
   *   checked when the verb is added rather than when the SWML is rendered.
   * @throws {TypeError} For a body that isn't a JSON value.
   */
  addPostAnswerVerb(
    verbName: string,
    config: Record<string, unknown> | unknown[] | string | number | boolean,
  ): this {
    this.swmlBuilder._checkVerb(verbName, config);
    this.postAnswerVerbs.push([verbName, config]);
    return this;
  }

  /**
   * Add a SWML verb to execute after the AI verb (phase 5).
   * @param verbName - Name of the SWML verb.
   * @param config - The verb's body: an object, or the string, number or array
   *   some verbs take, such as sleep's duration.
   * @returns This agent instance for chaining.
   * @throws {SchemaValidationError} If the body doesn't fit the verb's schema,
   *   checked when the verb is added rather than when the SWML is rendered.
   * @throws {TypeError} For a body that isn't a JSON value.
   */
  addPostAiVerb(
    verbName: string,
    config: Record<string, unknown> | unknown[] | string | number | boolean,
  ): this {
    this.swmlBuilder._checkVerb(verbName, config);
    this.postAiVerbs.push([verbName, config]);
    return this;
  }

  /**
   * Remove all pre-answer verbs.
   * @returns This agent instance for chaining.
   */
  clearPreAnswerVerbs(): this {
    this.preAnswerVerbs = [];
    return this;
  }

  /**
   * Remove all post-answer verbs.
   * @returns This agent instance for chaining.
   */
  clearPostAnswerVerbs(): this {
    this.postAnswerVerbs = [];
    return this;
  }

  /**
   * Remove all post-AI verbs.
   * @returns This agent instance for chaining.
   */
  clearPostAiVerbs(): this {
    this.postAiVerbs = [];
    return this;
  }

  /**
   * Get the agent's display name.
   * @returns The agent name string.
   */
  getName(): string {
    return this.name;
  }

  // ── Skills ─────────────────────────────────────────────────────────

  /**
   * Add a skill to this agent, registering its tools, prompt sections, hints, and global data.
   * @param skill - The skill instance to add.
   * @returns This agent instance for chaining.
   */
  async addSkill(skill: SkillBase): Promise<this> {
    // On a per-request copy, a skill it inherited from the agent is already
    // loaded, with its tools, prompts, hints and data: nothing to add.
    if (this._skillManager._inherits(skill)) return this;
    skill.setAgent(this);
    await this._skillManager.addSkill(skill);

    // Register skill tools. As in Python's SkillBase.define_tool
    // (skill_base.py:59-79), swaig_fields are define_tool arguments with the
    // tool's own fields winning: `secure` sets whether the tool needs a token,
    // and the other keys go into the SWAIG definition.
    // The SDK's own execution options aren't wire fields: they become tool
    // options, so the SDK enforces them (a vouched tool's refusal, say).
    const {
      secure: skillSecure,
      vouched: skillVouched,
      nullable_optional: skillNullable,
      needs_conversation: skillNeedsConversation,
      middleware: skillMiddleware,
      ...skillExtraFields
    } = skill.swaigFields;
    const skillBool = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
    for (const toolDef of skill.getTools()) {
      // Skill-level swaigFields are the base and the tool's own fields win —
      // Python skill_base.py:70-73 (swaig_fields base, explicit kwargs win) and
      // SkillBase.defineTool() ({...swaigDefaults, ...toolDef}). They are merged
      // before the function is built, so the result is what's checked: a
      // skill's default gates never replace a tool's own.
      const extraFields: Record<string, unknown> = {};
      safeAssign(extraFields, skillExtraFields);
      // A tool may carry its own extra fields (getTools() can return
      // SwaigFunctionOptions); they win over the skill's defaults.
      const ownExtraFields = (toolDef as { extraFields?: Record<string, unknown> }).extraFields;
      if (ownExtraFields) safeAssign(extraFields, ownExtraFields);
      if (toolDef.wait_for_fillers !== undefined) {
        extraFields['wait_for_fillers'] = toolDef.wait_for_fillers;
      }
      if (toolDef.skip_fillers !== undefined) {
        extraFields['skip_fillers'] = toolDef.skip_fillers;
      }
      // Propagate is_hangup_hook so the SignalWire platform auto-fires this
      // tool on call hangup (Python equivalent: is_hangup_hook=True in define_tool).
      if (toolDef.isHangupHook) {
        extraFields['is_hangup_hook'] = true;
      }
      if (toolDef.gates !== undefined) extraFields['gates'] = toolDef.gates;
      if (toolDef.gate_fillers !== undefined) extraFields['gate_fillers'] = toolDef.gate_fillers;
      // The options as SwaigFunctionOptions spells them, for a tool given that way
      const camel = toolDef as { nullableOptional?: boolean; needsConversation?: boolean };
      this.defineTool({
        ...toolDef,
        ...(toolDef.secure === undefined && typeof skillSecure === 'boolean'
          ? { secure: skillSecure }
          : {}),
        vouched: toolDef.vouched ?? skillBool(skillVouched),
        nullableOptional:
          toolDef.nullable_optional ?? camel.nullableOptional ?? skillBool(skillNullable),
        needsConversation:
          toolDef.needs_conversation ??
          camel.needsConversation ??
          skillBool(skillNeedsConversation),
        middleware:
          toolDef.middleware ??
          (Array.isArray(skillMiddleware) ? (skillMiddleware as ToolMiddleware[]) : undefined),
        extraFields,
      });
    }

    // Register DataMap-style tools — skills that build their own SWAIG JSON
    // (e.g. DataSphereServerless) return them via getDataMapTools().
    // Python equivalent: self.agent.register_swaig_function(swaig_function)
    // inside register_tools() (skills/datasphere_serverless/skill.py:210).
    for (const dmFn of skill.getDataMapTools()) {
      this.registerSwaigFunction(dmFn);
    }

    // Inject prompt sections
    for (const section of skill.getPromptSections()) {
      this.promptAddSection(section.title, section);
    }

    // Inject hints
    const hints = skill.getHints();
    if (hints.length) this.addHints(hints);

    // Merge global data
    const globalData = skill.getGlobalData();
    if (Object.keys(globalData).length) this.updateGlobalData(globalData);

    return this;
  }

  /**
   * Add a skill by its registered name, looking it up in the global SkillRegistry.
   *
   * Matches Python's `add_skill(skill_name, params)` which loads skills by string
   * name via the SkillManager registry. Throws a `ValueError`-equivalent if the
   * skill name is not found in the registry.
   *
   * Accepts a typed {@link SkillNameOrString}: one of the built-in
   * {@link SkillName} values (autocompleted) or any other string for custom
   * and third-party skills. Because any string is accepted, a misspelled name
   * compiles, and this rejects at runtime because it isn't registered. The value is
   * forwarded to the registry unchanged — the typing is erased at runtime, so
   * this matches Python's bare-`str` `add_skill(skill_name, params)`.
   *
   * @param skillName - The name the skill was registered under in the SkillRegistry.
   * @param params - Optional configuration parameters forwarded to the skill factory.
   * @returns This agent instance for chaining.
   * @throws Error if no skill with the given name is registered.
   */
  async addSkillByName(skillName: SkillNameOrString, params?: SkillConfig): Promise<this> {
    const skill = SkillRegistry.getInstance().create(skillName, params);
    if (!skill) {
      throw new Error(`Failed to load skill '${skillName}': skill not found in registry`);
    }
    return this.addSkill(skill);
  }

  /**
   * Remove a previously added skill by its instance ID.
   * @param instanceId - The unique instance ID of the skill to remove.
   * @returns True if the skill was found and removed.
   */
  async removeSkill(instanceId: string): Promise<boolean> {
    return this._skillManager.removeSkill(instanceId);
  }

  /**
   * List all registered skills with their names, instance IDs, and initialization status.
   * @returns Array of skill descriptors.
   */
  listSkills(): { name: string; instanceId: string; initialized: boolean }[] {
    return this._skillManager.listSkills();
  }

  /**
   * Check whether a skill with the given name is registered.
   *
   * Accepts a typed {@link SkillNameOrString} so built-in names autocomplete;
   * any other string is accepted too (custom skills, matching Python's
   * bare-`str` `has_skill`), so a misspelled name compiles and returns false.
   *
   * @param skillName - The skill name to check.
   * @returns True if a skill with that name exists.
   */
  hasSkill(skillName: SkillNameOrString): boolean {
    return this._skillManager.hasSkill(skillName);
  }

  /**
   * Remove a skill by its name (matches the Python SDK).
   *
   * Python's `remove_skill(skill_name)` removes by skill name.
   * The existing `removeSkill(instanceId)` removes by instance ID.
   * This method provides name-based removal to match the Python SDK.
   *
   * @param skillName - The skill name to remove.
   * @returns True if a skill with that name was found and removed.
   */
  async removeSkillByName(skillName: string): Promise<boolean> {
    const entries = this._skillManager.listSkills();
    for (const entry of entries) {
      if (entry.name === skillName) {
        return this._skillManager.removeSkill(entry.instanceId);
      }
    }
    return false;
  }

  /**
   * A tool handler that calls `fn` with the agent running the call: with a
   * dynamic config callback, the request's configured copy (so the handler
   * sees what the callback configured), otherwise this agent. For handlers
   * that read the agent's own state; the SDK's prefabs register theirs this
   * way. A plain handler gets the same agent as its third argument.
   * @internal
   */
  protected _onCallAgent<A, R>(
    fn: (self: this, args: A, rawData: SwaigRequest) => R,
  ): (args: A, rawData: SwaigRequest, agent?: AgentBase) => R {
    return (args, rawData, agent) => fn((agent as this | undefined) ?? this, args, rawData);
  }

  // ── Dynamic config ──────────────────────────────────────────────────

  /**
   * Set a callback that configures a per-request copy of this agent.
   *
   * It replaces every callback registered so far, including those from
   * {@link addPerCallConfig}, so the order of the two calls matters:
   * `addPerCallConfig(a)` then `setDynamicConfigCallback(b)` runs only `b`,
   * while `setDynamicConfigCallback(a)` then `addPerCallConfig(b)` runs both. A
   * base class that registers with `addPerCallConfig`, the composable form, is
   * wiped by a subclass that calls this afterwards; a class that can't know
   * what its bases registered should use `addPerCallConfig`.
   *
   * On each request that renders SWML, runs a SWAIG function or delivers a
   * summary, the SDK makes a copy of this agent, calls the callback with the
   * request's query parameters, body and headers (credential-bearing headers
   * removed) and the copy, and handles the request with the copy. Tool
   * handlers get the copy as their third argument, and `onSummary` runs on it.
   *
   * The copy has its own prompt, tools, skills list, hints, languages,
   * pronunciations, params, global data, function includes, LLM params,
   * fillers, call-flow verbs, SWAIG query params, native functions, MCP
   * servers, SIP usernames, routing callbacks and contexts, so changing any of
   * them with the agent's methods affects only this request. Anything else is
   * shared with this agent and every request in flight: a field a subclass
   * adds, a skill instance, or an object inside the configuration that isn't
   * plain data (a `URL`, a class instance). Assigning a new value to such a
   * field on the copy is safe; mutating a shared object in place is not.
   *
   * A handler that captured this agent (an arrow function, or a method passed
   * with `.bind(this)`) still sees this agent, not the copy: read per-call
   * configuration from the handler's third argument. A subclass's JavaScript
   * `#private` fields aren't on the copy, so its methods that read them
   * throw there; use TypeScript `private` fields.
   *
   * @param cb - Callback receiving `(queryParams, bodyParams, headers, agent)` where
   *   `agent` is the ephemeral `AgentBase` copy to mutate. May be async.
   * @returns This agent instance for chaining.
   *
   * @example
   * ```ts
   * agent.setDynamicConfigCallback((query, body, headers, agent) => {
   *   const lang = query.lang ?? 'en';
   *   if (lang === 'es') {
   *     (agent as AgentBase).setPromptText('Eres un asistente útil.');
   *   }
   * });
   * ```
   */
  setDynamicConfigCallback(cb: DynamicConfigCallback): this {
    // Replaces the whole chain, including callbacks from addPerCallConfig.
    this.perCallConfigs = [cb];
    return this;
  }

  /**
   * Register a per-request configuration callback, keeping any already set.
   *
   * Same signature and contract as {@link setDynamicConfigCallback}, except
   * that callbacks accumulate instead of replacing each other. They run in
   * registration order on the same per-request copy, so a later one sees what
   * an earlier one configured. This is the composable form: a base class and a
   * subclass, or an agent and a helper, can each register what they own
   * without knowing about each other. `setDynamicConfigCallback` replaces
   * every callback registered so far.
   *
   * Rejecting a call: a callback can't refuse the request, but it can decide
   * what the call does. Build the agent to fail closed, with
   * `addPostAnswerVerb('play', { url: 'say:...' })` and
   * `addPostAnswerVerb('hangup', {})` and no tools, so the call hears the
   * message and hangs up before the `ai` verb runs. For a call the callback
   * accepts, add the tools to `agent` and call `agent.clearPostAnswerVerbs()`
   * last. A callback that throws is logged and the copy is rendered as it
   * stands, so a failure before that last step leaves the goodbye in place.
   * A callback that throws stops the ones after it but doesn't restore verbs
   * an earlier one cleared, so the callback that clears them must run last.
   * Callbacks run for every request of the call (the SWML fetch, each tool
   * call, the summary), and only the SWML fetch carries the caller's data
   * (such as `userVariables`): verify there, remember the `call_id`, and check
   * it on later requests. See "Rejecting a Call" in docs/agent-guide.md.
   *
   * @param cb - Callback receiving `(queryParams, bodyParams, headers, agent)`,
   *   where `agent` is the per-request copy. Configure that, never the agent
   *   itself, or the configuration leaks across callers. May be async.
   * @returns This agent instance for chaining.
   */
  addPerCallConfig(cb: DynamicConfigCallback): this {
    // Rebind rather than push: a per-request copy shares this array.
    this.perCallConfigs = [...this.perCallConfigs, cb];
    return this;
  }

  /**
   * Register a handler for the AI events the platform posts during calls.
   *
   * The agent sets the call's `event_webhook_url` to its own `/ai_events`
   * endpoint, unless you set `event_webhook_url` yourself, and calls each
   * handler with every event posted there. An event is `ai.speech_detect` for
   * each final of the caller's speech, with its `text` and the recognizer's
   * `words` and confidences, or one of the platform's other AI events.
   * Register handlers on the agent, not in a per-call configuration callback:
   * the endpoint runs on the agent. The handler may be async; its return value
   * is ignored, and an error is logged.
   * @param handler - Called with `(eventType, params, event)`: the event, such
   *   as `'ai.speech_detect'`; its fields, with the `call_id`; and the whole
   *   event as posted, with its `timestamp`.
   * @returns The handler.
   *
   * @example
   * ```ts
   * agent.onAiEvent((eventType, params) => {
   *   if (eventType === 'ai.speech_detect') console.log(params['call_id'], params['text']);
   * });
   * ```
   */
  onAiEvent(handler: AiEventHandler): AiEventHandler {
    // Rebind rather than push: a per-request copy shares this array
    this._aiEventHandlers = [...this._aiEventHandlers, handler];
    this.warnIfEventWebhookTaken();
    return handler;
  }

  /**
   * Keep each call's recognizer finals, with their word confidences, for tool
   * handlers to read with {@link speechFinals}.
   *
   * A final is what the recognizer heard for one turn of the caller's, from
   * the platform's `ai.speech_detect` event: `{ text, words, timestamp }`, with
   * `words` as `[{ word, confidence }]` as heard, before hearing hints and
   * number formatting change the text. A handler can ask the caller again
   * about a word the recognizer wasn't sure of, such as a letter of a spelled
   * name. Like {@link onAiEvent}, it sets the call's `event_webhook_url` to the
   * agent's `/ai_events`, unless you set it yourself. A call with
   * `redact_prompt` sends no finals unless debug is on. The finals live in the
   * process: replicas each keep their own.
   * @param maxCalls - The most calls to keep finals for; the oldest call's go first.
   * @param maxFinals - The most finals to keep for one call.
   * @returns This agent instance for chaining.
   */
  recordSpeechFinals(maxCalls = 500, maxFinals = 200): this {
    this._speechLog ??= new SpeechLog(maxCalls, maxFinals);
    this.warnIfEventWebhookTaken();
    return this;
  }

  /**
   * The recognizer's finals for a call, oldest first, once
   * {@link recordSpeechFinals} is on: `{ text, words, timestamp }`.
   * @param callId - The call, as a tool request's `rawData.call_id`.
   * @param since - Only the finals from this time on, in seconds since the
   *   epoch (the event's `timestamp`).
   * @returns The finals, empty for a call with none or with recording off.
   */
  speechFinals(callId: string, since?: number): SpeechFinal[] {
    return this._speechLog ? this._speechLog.finals(callId, since) : [];
  }

  private warnIfEventWebhookTaken(): void {
    if (this.params['event_webhook_url'] !== undefined) {
      this.log.warn('event_webhook_url_already_set', {
        message:
          "event_webhook_url is set to another URL, so AI events go there and this agent's onAiEvent handlers and speech finals get none",
      });
    }
  }

  /**
   * Register a handler that runs when the call starts, before the AI speaks.
   *
   * Handlers run in registration order with `rawData`, the whole SWAIG request
   * (`call_id`, `global_data`, the caller's details). This wraps the
   * platform's reserved `startup_hook` function, the counterpart of the
   * `hangup_hook` behind {@link onCallEnd}. The platform calls it once, after
   * the call is answered and before the AI's first turn, and never offers it to
   * the model.
   *
   * The platform waits for the hook before the AI starts, so a slow handler
   * delays the greeting; it waits up to 120 seconds for a function's reply
   * and sends the request again after a timeout or a 5xx. Keep handlers
   * short; start long work without awaiting
   * it and send its result into the call later (`calling.aiMessage()` on the
   * REST client). Like any function request, the hook's request can be sent
   * again after a timeout or an error, so make handlers safe to run twice.
   *
   * A handler may return a `FunctionResult`, or nothing. What the platform
   * does with the hook's reply:
   * - its actions run at once, in registration order across handlers (for
   *   example `updateGlobalData()` to give the call data before the
   *   conversation starts);
   * - its response text is added to the conversation as a system message the
   *   model reads before its first turn. The texts of several handlers are
   *   joined, one per line. Only a plain string response is used. OpenAI
   *   Realtime agents run the actions but don't add the text.
   *
   * `postProcess` isn't used: the combined result runs its actions at once.
   * The platform adds every hook reply to the conversation, so a hook whose
   * handlers return no text still adds a short placeholder line, as any
   * function with an empty reply does.
   *
   * An exception is logged, not raised, and that handler's result is dropped,
   * so a failing handler can't stop the call from starting or the other
   * handlers from running.
   *
   * @param handler - Called with `(rawData)`; may be async. Returns a
   *   `FunctionResult`, or nothing.
   * @returns The handler.
   *
   * @example
   * ```ts
   * agent.onCallStart(async (rawData) => {
   *   const caller = await lookupCaller(rawData.caller_id_num);
   *   return new FunctionResult(`The caller's name is ${caller.name}.`).updateGlobalData({
   *     customer_id: caller.id,
   *   });
   * });
   * ```
   */
  onCallStart(
    handler: (
      rawData: SwaigRequest,
    ) =>
      FunctionResult | null | undefined | void | Promise<FunctionResult | null | undefined | void>,
  ): (
    rawData: SwaigRequest,
  ) =>
    FunctionResult | null | undefined | void | Promise<FunctionResult | null | undefined | void> {
    const first = this.callStartHandlers.length === 0;
    // Rebind rather than push: a per-request copy shares this array.
    this.callStartHandlers = [...this.callStartHandlers, handler];
    if (first) this.ensureCallStartHook();
    return handler;
  }

  /** Register the reserved startup_hook tool once. */
  private ensureCallStartHook(): void {
    this.defineTool({
      name: 'startup_hook',
      description: 'Internal: fires when the call starts.',
      parameters: {},
      handler: async (_args, rawData, running) => {
        const raw = (rawData ?? {}) as SwaigRequest;
        const combined = new FunctionResult();
        const texts: string[] = [];
        // The handlers of the agent running the call: a per-call copy may
        // have added its own.
        const agent = running instanceof AgentBase ? running : this;
        for (const callback of agent.callStartHandlers) {
          const name = callback.name || 'anonymous';
          let result: unknown;
          // Each handler is isolated, so one failure doesn't stop the others.
          try {
            result = await callback(raw);
          } catch (err) {
            this.log.error('call_start_handler_failed', {
              error: err instanceof Error ? err.message : String(err),
              handler: name,
            });
            continue;
          }
          if (result === undefined || result === null) continue;
          if (!(result instanceof FunctionResult)) {
            this.log.warn('call_start_handler_result_ignored', {
              handler: name,
              result_type: typeof result,
            });
            continue;
          }
          const response = result.toDict().response;
          if (typeof response === 'object') {
            this.log.warn('call_start_handler_structured_response_ignored', { handler: name });
          } else if (result.response) {
            texts.push(result.response);
          }
          combined.addActions(result.action);
        }
        return combined.setResponse(texts.join('\n'));
      },
    });
  }

  /**
   * Register a handler that runs when the call ends, with the transcript.
   *
   * Handlers run in registration order with `(callLog, rawData)`: the
   * conversation as the platform recorded it, and the whole SWAIG request
   * (with `global_data` and `call_id`). This wraps the platform's reserved
   * `hangup_hook` function, which fires on hangup and is never offered to the
   * model, so it can't be called early or skipped.
   *
   * Registering a handler also turns on the `swaig_post_conversation`
   * parameter: without it the hook still fires, but carries no transcript,
   * and the handler gets an empty list with nothing to say why. If that
   * parameter is explicitly `false`, it's left alone and a warning is logged.
   *
   * A handler's return value is ignored (the call is over), and an exception
   * is logged, not raised, so a failing handler doesn't stop the others.
   *
   * @param handler - Called with `(callLog, rawData)`; may be async.
   * @returns The handler.
   *
   * @example
   * ```ts
   * agent.onCallEnd((callLog, rawData) => {
   *   archive(rawData.global_data?.['conversation_id'], callLog);
   * });
   * ```
   */
  onCallEnd(
    handler: (callLog: Record<string, unknown>[], rawData: SwaigRequest) => void | Promise<void>,
  ): (callLog: Record<string, unknown>[], rawData: SwaigRequest) => void | Promise<void> {
    const first = this.callEndHandlers.length === 0;
    // Rebind rather than push: a per-request copy shares this array.
    this.callEndHandlers = [...this.callEndHandlers, handler];
    if (first) this.ensureCallEndHook();
    return handler;
  }

  /** Register the reserved hangup_hook tool once, and turn on its transcript. */
  private ensureCallEndHook(): void {
    if (this.params['swaig_post_conversation'] === false) {
      this.log.warn(
        '[signalwire] onCallEnd handlers are registered but swaig_post_conversation is explicitly false -- they will receive an empty call_log',
      );
    } else if (!('swaig_post_conversation' in this.params)) {
      this.params['swaig_post_conversation'] = true;
    }
    this.defineTool({
      name: 'hangup_hook',
      description: 'Internal: fires when the call ends.',
      parameters: {},
      handler: async (_args, rawData, running) => {
        const raw = (rawData ?? {}) as Record<string, unknown>;
        // Both spellings are seen, depending on the engine; an empty log
        // counts as absent, so the other spelling is tried.
        const log = (v: unknown) =>
          Array.isArray(v) && v.length > 0 ? (v as Record<string, unknown>[]) : null;
        const callLog = log(raw['call_log']) ?? log(raw['raw_call_log']) ?? [];
        // The handlers of the agent running the call: a per-call copy may
        // have added its own.
        const agent = running instanceof AgentBase ? running : this;
        for (const callback of agent.callEndHandlers) {
          // Each handler is isolated, so one failure doesn't stop the others.
          try {
            await callback(callLog, rawData);
          } catch (err) {
            this.log.error('call_end_handler_failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return new FunctionResult('');
      },
    });
  }

  /**
   * Mount an extra Hono app, or a fetch handler, alongside this agent's routes.
   *
   * Use this instead of adding routes to {@link getApp}'s app by hand: the
   * agent rebuilds its app when its routes change (a routing callback, say),
   * and a mount is replayed on every build. A mounted app answers its own
   * CORS preflights (the agent's CORS and CSRF middleware don't apply to it),
   * sets its own security headers, and isn't behind the agent's basic auth.
   * Mount before calling `serve()`.
   *
   * @param appOrRouter - A Hono app (its routes are added under `prefix`) or a
   *   fetch handler `(request) => Response` (mounted at `prefix`, which it
   *   doesn't see).
   * @param opts - `prefix`: the path to mount at, from the host root (a
   *   trailing slash is dropped; default the root). `name`: accepted so
   *   code written for the Python SDK works; it has no effect here.
   * @returns This agent instance for chaining.
   *
   * @example
   * ```ts
   * agent.mount(gateway.router(), { prefix: '/chat' });
   * ```
   */
  mount(
    appOrRouter: Hono | ((req: Request) => Response | Promise<Response>),
    opts: { prefix?: string; name?: string } = {},
  ): this {
    // opts.name is accepted but unused; the Python SDK names an ASGI mount with it.
    const clean = (opts.prefix ?? '').replace(/\/+$/, '');
    this.mounts = [...this.mounts, { app: appOrRouter, prefix: clean }];
    // Rebuild the apps on next use, with the mount.
    this._appBuiltByAgent = false;
    this._routerApp = null;
    this.log.info('agent_route_mounted', { prefix: clean || '/' });
    return this;
  }

  /**
   * Add extra query parameters appended to all SWAIG webhook URLs.
   * @param params - Key-value pairs to append as query parameters.
   * @returns This agent instance for chaining.
   */
  addSwaigQueryParams(params: Record<string, string>): this {
    safeAssign(this.swaigQueryParams, params);
    return this;
  }

  /**
   * Clear all SWAIG query parameters.
   * @returns This agent instance for chaining.
   */
  clearSwaigQueryParams(): this {
    this.swaigQueryParams = {};
    return this;
  }

  // ── Proxy detection ────────────────────────────────────────────────

  /**
   * Manually set the proxy base URL used for webhook URL generation.
   * @param url - The external-facing base URL (trailing slashes are stripped).
   * @returns This agent instance for chaining.
   */
  manualSetProxyUrl(url: string): this {
    this._proxyUrlBase = url.replace(/\/+$/, '');
    this._proxyUrlBaseFromEnv = false;
    return this;
  }

  /**
   * Register a callback function that determines routing based on POST data.
   *
   * When a routing callback is registered, an endpoint at the specified path
   * is created in `getApp()`. The callback receives the request body and returns
   * Enable debug routes for testing and development.
   *
   * This is a backward-compatibility stub matching the Python SDK.
   * In the TypeScript SDK, debug routes (health, ready, debug_events)
   * are automatically registered in `getApp()`.
   *
   * @returns This agent instance for chaining.
   */
  enableDebugRoutes(): this {
    // No-op: debug routes are auto-registered in getApp()
    return this;
  }

  private detectProxyFromRequest(c: Context): void {
    // Never override env var setting
    if (this._proxyUrlBaseFromEnv) return;
    // Only trust proxy headers when explicitly enabled
    if (!this._trustProxyHeaders) return;

    const get = (name: string): string | undefined => c.req.header(name) ?? undefined;

    // 1. X-Forwarded-Host + X-Forwarded-Proto
    const xfHost = get('x-forwarded-host');
    if (xfHost) {
      const proto = get('x-forwarded-proto') ?? 'https';
      const url = `${proto}://${xfHost}`;
      if (this._proxyDebug) this.log.debug(`Proxy detected from X-Forwarded-Host: ${url}`);
      this._proxyUrlBase = url;
      return;
    }

    // 2. Forwarded header (RFC 7239): Forwarded: host=example.com;proto=https
    const forwarded = get('forwarded');
    if (forwarded) {
      const hostMatch = forwarded.match(/host=([^;,\s]+)/i);
      const protoMatch = forwarded.match(/proto=([^;,\s]+)/i);
      if (hostMatch && isValidHostname(hostMatch[1]!)) {
        // capture group 1 is present on any successful match
        const proto = protoMatch ? protoMatch[1] : 'https';
        const url = `${proto}://${hostMatch[1]}`;
        if (this._proxyDebug) this.log.debug(`Proxy detected from Forwarded header: ${url}`);
        this._proxyUrlBase = url;
        return;
      } else if (hostMatch) {
        this.log.warn(`Invalid hostname in Forwarded header: ${hostMatch[1]}`);
      }
    }

    // 3. X-Original-Host
    const xOrigHost = get('x-original-host');
    if (xOrigHost) {
      const proto = get('x-forwarded-proto') ?? 'https';
      const url = `${proto}://${xOrigHost}`;
      if (this._proxyDebug) this.log.debug(`Proxy detected from X-Original-Host: ${url}`);
      this._proxyUrlBase = url;
      return;
    }

    // 4. X-Forwarded-For (warn only - no host info)
    const xff = get('x-forwarded-for');
    if (xff && this._proxyDebug) {
      this.log.debug(
        `X-Forwarded-For detected (${xff}) but cannot determine host - set SWML_PROXY_URL_BASE manually`,
      );
    }
  }

  // ── URL ─────────────────────────────────────────────────────────────

  /**
   * Override the default SWAIG webhook URL with a custom one.
   * @param url - The custom webhook URL.
   * @returns This agent instance for chaining.
   */
  setWebHookUrl(url: string): this {
    this.webHookUrlOverride = url;
    return this;
  }

  /**
   * Override the default post-prompt webhook URL with a custom one.
   * @param url - The custom post-prompt URL.
   * @returns This agent instance for chaining.
   */
  setPostPromptUrl(url: string): this {
    this.postPromptUrlOverride = url;
    return this;
  }

  /**
   * Get the full external URL of this agent, using the proxy base URL if available.
   * @param includeAuth - Whether to embed basic-auth credentials in the URL (defaults to false).
   * @returns The fully-qualified URL string.
   */
  getFullUrl(includeAuth = false): string {
    if (this._proxyUrlBase) {
      let base = this._proxyUrlBase.replace(/\/+$/, '');
      if (includeAuth) base = this.insertAuth(base);
      if (this.route && this.route !== '/') base += this.route;
      return base;
    }
    // Serverless: the URL the platform serves the function on, from its
    // environment, as the reference builds it. Not once serve() runs an HTTP
    // server: a server on Cloud Run also has K_SERVICE set.
    const platformBase = this._serving ? null : serverlessBaseUrl();
    if (platformBase) {
      let base = includeAuth ? this.insertAuth(platformBase) : platformBase;
      if (this.route && this.route !== '/' && !base.endsWith(this.route)) {
        base = `${base}/${this.route.replace(/^\/+/, '')}`;
      }
      return base;
    }
    // An agent that serves HTTPS itself (SSL configured, as serve() checks)
    // gives https URLs, on the SSL domain when one is set, as the reference's
    // _get_base_url does.
    const tls = this._servesTls();
    const protocol = this._enforceHttps || tls ? 'https' : 'http';
    let base: string;
    if (tls && this.domain) {
      base = `${protocol}://${this.domain}${this.port === 443 ? '' : `:${this.port}`}`;
    } else {
      const hostPart = this.host === '0.0.0.0' ? 'localhost' : this.host;
      base = `${protocol}://${hostPart}:${this.port}`;
    }
    if (includeAuth) base = this.insertAuth(base);
    if (this.route && this.route !== '/') base += this.route;
    return base;
  }

  /**
   * Whether serve() serves HTTPS: SSL enabled with a certificate and key that
   * exist. getFullUrl() uses the same check, so the webhook URLs match.
   */
  private _servesTls(): boolean {
    return !!(
      this.sslEnabled &&
      this.sslCertPath &&
      this.sslKeyPath &&
      existsSync(this.sslCertPath) &&
      existsSync(this.sslKeyPath)
    );
  }

  private insertAuth(baseUrl: string): string {
    const [user, pass] = this.basicAuthCreds;
    if (!user || !pass) return baseUrl;
    return baseUrl.replace('://', `://${user}:${pass}@`);
  }

  private buildWebhookUrl(endpoint: string, extraParams?: Record<string, string>): string {
    let url = `${this.getFullUrl(true)}/${endpoint}`;
    const params = { ...extraParams };
    const entries = Object.entries(params).filter(([, v]) => v);
    if (entries.length) {
      url +=
        '?' +
        entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    }
    return url;
  }

  // ── Lifecycle hooks (override in subclass) ──────────────────────────

  /**
   * Lifecycle hook called when a post-prompt summary is received. Override in subclasses.
   *
   * Invoked once at the end of a call when the AI has produced a structured summary
   * (configured via `setPostPrompt()`). Use this hook to persist
   * call data, notify other systems, or trigger follow-up workflows.
   *
   * @param _summary - Parsed summary object (JSON when the post-prompt requests
   *   structured output), or `null` if extraction/parsing failed.
   * @param _rawData - Full raw post-prompt payload received from the platform,
   *   including call metadata, conversation history, and the summary text.
   *
   * With a dynamic config callback set, this runs on the request's configured
   * copy of the agent. For a request whose `action` is `fetch_conversation`,
   * an override may return the conversation (for example
   * `{ conversation_summary: '...' }`); the post-prompt endpoint sends that
   * back instead of `{ success: true }`.
   *
   * @example
   * ```ts
   * class MyAgent extends AgentBase {
   *   async onSummary(summary, rawData) {
   *     if (!summary) return;
   *     await db.calls.insert({
   *       callSid: rawData.call_id,
   *       summary,
   *       endedAt: new Date(),
   *     });
   *   }
   * }
   * ```
   */
  onSummary(
    _summary: PostPromptData | null,
    _rawData: PostPrompt,
  ): void | Record<string, unknown> | Promise<void | Record<string, unknown>> {
    // Default no-op
  }

  /**
   * Lifecycle hook called when SWML is requested. Default delegates to
   * {@link onSwmlRequest} and returns its result. Subclasses typically
   * override `onSwmlRequest` rather than this method.
   *
   * Matches Python `WebMixin.on_request(request_data, callback_path)`. The
   * cross-language API is the two-arg form; the Hono `context` argument is
   * a TypeScript-side extra preserved for callers that already have it but
   * is not part of the audited surface.
   *
   * @param requestData - The parsed request body.
   * @param callbackPath - Optional callback path from the request.
   * @returns Optionally a dict of SWML modifications, or undefined for
   *   default rendering.
   */
  onRequest(
    requestData?: SwmlRequestData | null,
    callbackPath?: string | null,
  ): Record<string, unknown> | void | Promise<Record<string, unknown> | void> {
    return this.onSwmlRequest(requestData ?? {}, callbackPath ?? undefined);
  }

  /**
   * Lifecycle hook called on every SWML request before rendering. Override in subclasses.
   *
   * May optionally return a modification dict that will be merged into the
   * rendered SWML document (matching Python's `Optional[dict]` return type).
   *
   * Matches Python `on_swml_request(request_data, callback_path, request)` — the third
   * parameter is the FastAPI `Request` in Python; here it is the raw Hono context object
   * so that subclasses can access query parameters (`context.req.query()`), raw request
   * headers (`context.req.raw.headers`), etc.
   *
   * @param _rawData - The parsed request body.
   * @param _callbackPath - Optional callback path from the request.
   * @param _context - The raw Hono context object (c), providing access to headers and query params.
   * @returns Optionally a dict of SWML modifications, or void.
   */
  onSwmlRequest(
    _rawData: SwmlRequestData,
    _callbackPath?: string,
    _context?: Context,
  ): Record<string, unknown> | void | Promise<Record<string, unknown> | void> {
    // Default no-op
  }

  /**
   * Framework-free request-dispatch core for AgentBase.
   *
   * Overrides {@link SWMLService.handleRequest} so the primitive dispatch surface
   * renders SWML via AgentBase's {@link renderSwml} (mirroring the Hono root path)
   * instead of the base `renderDocument`. Performs basic-auth, the routing-callback
   * check `(body, headers)`, and `onSwmlRequest` modification over plain
   * primitives, returning a `[status, headers, bodyString]` triple with the
   * 401-auth and 307-redirect behavior preserved. Mirrors Python's
   * `AgentBase.handle_request(method, url, headers, body)`.
   *
   * @param method  HTTP method, e.g. `"GET"` or `"POST"`.
   * @param url     The full request URL.
   * @param headers Request headers as a plain dict.
   * @param body    The already-parsed JSON body for POST requests, or `undefined`.
   * @returns A `[statusCode, responseHeaders, bodyString]` triple.
   */
  override async handleRequest(
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: Record<string, unknown> | null,
  ): Promise<[number, Record<string, string>, string]> {
    // The Hono context of a served request (see serveViaHandleRequest), which
    // onSwmlRequest receives as its third argument; undefined on the
    // primitive path.
    const context = servedRequestContext.getStore();
    const parsedBody: Record<string, unknown> = body ?? {};
    const callbackPath = this._callbackPathForUrl(url);

    // Auth. A served request (context set) has passed the route's basic-auth
    // middleware already, which every route that serves through here has, so
    // validateBasicAuth() isn't run twice; a direct call is checked here.
    if (!context && !(await this.checkAgentBasicAuth(headers))) {
      return [401, { 'WWW-Authenticate': 'Basic' }, JSON.stringify({ error: 'Unauthorized' })];
    }

    // call_id: from the body for POST, from the `call_id` query parameter for
    // GET. The GET form is how a caller outside SignalWire fetches the SWML (and
    // so the per-function `__token`s) for a known call.
    let callId: string | undefined;
    if (method === 'GET') {
      try {
        callId = new URL(url, 'http://localhost').searchParams.get('call_id') ?? undefined;
      } catch {
        callId = undefined;
      }
    }
    if (method === 'POST' && Object.keys(parsedBody).length > 0) {
      callId = (parsedBody['call_id'] as string | undefined) ?? undefined;
      if (!callId && parsedBody['call'] && typeof parsedBody['call'] === 'object') {
        callId = (parsedBody['call'] as Record<string, unknown>)['call_id'] as string | undefined;
      }

      // Routing callback: (body, headers) -> route | null.
      if (callbackPath && this._routingCallbacks.has(callbackPath)) {
        const callbackFn = this._routingCallbacks.get(callbackPath)!;
        try {
          const route = await callbackFn(parsedBody, headers);
          if (route != null) {
            this.log.info(`routing_request route=${route}`);
            return [307, { Location: route }, ''];
          }
        } catch (err) {
          this.log.error(
            `error_in_routing_callback error=${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    // Subclass modification hook, with the Hono context on the served path.
    let modifications: Record<string, unknown> | void = undefined;
    try {
      modifications = await this.onSwmlRequest(parsedBody, callbackPath ?? undefined, context);
    } catch (err) {
      this.log.error(
        `error_in_request_modifier error=${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Per-request dynamic config: render from the configured copy, so the Hono
    // and primitive paths produce identical SWML.
    const agentToUse = await this.perCallAgent(queryParamsOf(url), parsedBody, headers, (copy) =>
      this._seedPerCallCopy(copy, parsedBody, context),
    );
    const swml = agentToUse.renderSwml(callId, modifications || undefined);
    return [200, {}, swml];
  }

  /**
   * The agent a request runs on: this agent, or, when a dynamic config
   * callback is set, a per-request copy that the callback configured from the
   * request's query parameters, body and headers (credential-bearing headers
   * removed). Rendering SWML, running a SWAIG function and delivering a
   * summary all use it, so a tool the callback registers or secures is the one
   * that runs, and is checked, when the call invokes it. Mirrors the
   * reference's `_per_call_agent`.
   */
  private async perCallAgent(
    queryParams: Record<string, string>,
    body: Record<string, unknown>,
    headers: Record<string, string>,
    seed?: (copy: AgentBase) => void | Promise<void>,
  ): Promise<AgentBase> {
    if (this.perCallConfigs.length === 0) return this;
    const copy = this.createEphemeralCopy();
    const safeHeaders = filterSensitiveHeaders(headers);
    try {
      if (seed) await seed(copy);
      for (const cb of this.perCallConfigs) {
        await cb(queryParams, body, safeHeaders, copy);
      }
    } catch (err) {
      this.log.error(
        `dynamic_config_error error=${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return copy;
  }

  /**
   * Seed the per-request copy a SWML request renders on, before its
   * configuration callbacks run, so they see what the call starts with. A
   * subclass that starts each call with state of its own (`ServiceAgent`'s
   * record) overrides it. Default: nothing.
   * @internal
   */
  protected _seedPerCallCopy(
    _copy: AgentBase,
    _requestData: Record<string, unknown>,
    _context?: Context,
  ): void | Promise<void> {
    // Default no-op
  }

  /**
   * Whether requests run on a per-request copy (a dynamic config callback or
   * `addPerCallConfig`).
   * @internal
   */
  protected _hasPerCallConfig(): boolean {
    return this.perCallConfigs.length > 0;
  }

  /** Validate basic-auth from a plain headers dict (the primitive analog of
   *  the Hono `basicAuth` middleware), through {@link validateBasicAuth}. */
  private async checkAgentBasicAuth(headers: Record<string, string>): Promise<boolean> {
    const [user, pass] = this.basicAuthCreds;
    if (!user || !pass) return true;
    const authHeader = headers['authorization'] ?? headers['Authorization'];
    if (!authHeader || !authHeader.startsWith('Basic ')) return false;
    let decoded: string;
    try {
      decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf-8');
    } catch {
      return false;
    }
    const idx = decoded.indexOf(':');
    if (idx < 0) return false;
    return await this.validateBasicAuth(decoded.slice(0, idx), decoded.slice(idx + 1));
  }

  /**
   * Lifecycle hook called when a debug event webhook is received. Override in subclasses.
   * @param _event - The debug event payload.
   */
  onDebugEvent(_event: Record<string, unknown>): void | Promise<void> {
    // Default no-op
  }

  /**
   * Check a request's basic-auth credentials. Every route that requires
   * basic auth calls it. The default compares them with the agent's
   * credentials in constant time; override it to check credentials another
   * way, as the Python SDK's `validate_basic_auth` allows. An override
   * replaces the comparison, so call `super.validateBasicAuth()` to keep it.
   * @param username - The username from the request.
   * @param password - The password from the request.
   * @returns True if the credentials are valid; false to reject the request.
   */
  override validateBasicAuth(username: string, password: string): boolean | Promise<boolean> {
    const [user, pass] = this.basicAuthCreds;
    if (!user || !pass) return false;
    return constantTimeEqual(username, user) && constantTimeEqual(password, pass);
  }

  /**
   * Hook called before each SWAIG function execution. Override in subclasses.
   *
   * **Behavioral note:** In the Python SDK, `on_function_call` IS the dispatcher
   * — it retrieves and executes the function, returning the result. In TypeScript,
   * `fn.execute()` is called separately after this hook. However, if this method
   * returns a non-void value, it is used as the result and the default execution
   * is skipped, enabling dispatch interception matching the Python SDK.
   *
   * @param _name - Name of the function about to execute.
   * @param _args - Parsed arguments for the function.
   * @param _rawData - The full raw SWAIG request payload.
   * @returns Optionally a result dict to short-circuit default execution,
   *   or void/undefined to proceed normally.
   */
  onFunctionCall(
    _name: string,
    _args: Record<string, unknown>,
    _rawData: Record<string, unknown>,
  ): Record<string, unknown> | void | Promise<Record<string, unknown> | void> {
    // Default no-op
  }

  /**
   * Run a tool on this agent as the `/swaig` route does once the request is
   * checked: its middleware, handler and outcome rules, with the agent's
   * error hook. The MCP bridge and the call simulator run tools through it too.
   * @internal
   */
  _executeFunction(
    fn: SwaigFunction,
    args: Record<string, unknown>,
    rawData: Record<string, unknown>,
  ): Promise<SwaigResultDict> {
    return fn._executeAs(this, args, rawData, this._onError);
  }

  /**
   * Extract the tool-call arguments from a SWAIG request body.
   *
   * The real platform POSTs a tool call with the args nested under
   * the platform envelope `{"argument": {"parsed": [{...args...}], "raw": "..."}}`
   * — NOT flat. Reading `body.argument` directly hands the handler the WHOLE
   * envelope (`{parsed, raw}`) instead of the args, so a real platform call
   * arrives with EMPTY args. This unwraps `argument.parsed[0]` first, falls back
   * to parsing `argument.raw` JSON, and finally accepts the flat
   * `{"arguments": {...}}` shape some external integrations send — matching the
   * Python reference (`core/swml_service.py:836-851`).
   *
   * @param body - The parsed SWAIG request body.
   * @param reqLog - Request-scoped logger for the raw-parse-error path.
   * @returns The extracted argument object (empty object when none present).
   */
  /**
   * Check a SWAIG request's token before a function runs.
   *
   * A secure function runs only with a valid token minted for that function
   * and call. The token is in the `web_hook_url` the agent rendered, so a
   * request without one didn't come from that SWML: a missing token, or a
   * missing `call_id`, is refused like a wrong token. A non-secure function
   * runs without a token.
   *
   * The token may name the request's `call_id` or its `conversation_id`. A
   * chat session fetches its SWML, and so gets its tokens, under the
   * conversation's id, then sends every request under the chat service's own
   * call id, with the conversation's id beside it.
   *
   * @returns The SWAIG response to send instead of running the function, or
   *   `null` when the function may run.
   */
  private swaigTokenRefusal(
    fn: SwaigFunction,
    token: string | null,
    callId: string,
    reqLog: Logger,
    conversationId?: string,
  ): SwaigResultDict | null {
    if (!fn.secure) return null;
    if (!token) {
      reqLog.warn('token_missing');
    } else if (!callId) {
      reqLog.warn('token_rejected_no_call_id');
    } else if (this.tokenNamesCall(fn.name, token, callId, conversationId)) {
      reqLog.debug('token_valid');
      return null;
    } else {
      reqLog.warn('token_invalid');
    }
    // The reference's exact wording: the refusal is part of the SWAIG wire contract.
    return new FunctionResult(
      "I'm sorry, the security token for this function is invalid or expired. I cannot execute this action.",
    ).toDict();
  }

  /**
   * Whether `token` was minted for `functionName` and the request's call:
   * its `call_id`, or its `conversation_id` when it names a different one.
   * The request must name a call: a `call_id` that isn't a non-empty string
   * is refused, so the conversation can't stand in for a malformed one.
   */
  private tokenNamesCall(
    functionName: string,
    token: string,
    callId: unknown,
    conversationId?: string,
  ): boolean {
    if (typeof callId !== 'string' || !callId) return false;
    const ids = conversationId && conversationId !== callId ? [callId, conversationId] : [callId];
    return this.sessionManager._validateTokenFor(ids, functionName, token);
  }

  /** @internal The call simulator replays recorded requests through it. */
  _extractSwaigArgs(
    body: Record<string, unknown>,
    reqLog: Logger = this.log,
  ): Record<string, unknown> {
    const isPlainObject = (v: unknown): v is Record<string, unknown> =>
      v !== null && typeof v === 'object' && !Array.isArray(v);

    const argument = body['argument'];
    if (isPlainObject(argument)) {
      // Platform-nested shape: argument.parsed[0] holds the real args.
      const parsed = argument['parsed'];
      if (Array.isArray(parsed) && parsed.length > 0 && isPlainObject(parsed[0])) {
        return parsed[0];
      }
      // Fallback: argument.raw is a JSON string of the args.
      const raw = argument['raw'];
      if (typeof raw === 'string' && raw.length > 0) {
        try {
          const decoded: unknown = JSON.parse(raw);
          if (isPlainObject(decoded)) return decoded;
        } catch (e) {
          reqLog.error('error_parsing_raw_arguments', {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      return {};
    }

    // Flat shape used by some external integrations: {"arguments": {...}}.
    const flat = body['arguments'];
    if (isPlainObject(flat)) return flat;

    return {};
  }

  // ── 5-phase SWML rendering ─────────────────────────────────────────

  /**
   * Render the complete SWML document by assembling all 5 phases: pre-answer, answer,
   * post-answer, AI, and post-AI verbs.
   *
   * @param callId - Optional call ID to use for session tokens; auto-generated if omitted.
   * @param modifications - Optional dict returned from `onSwmlRequest` to merge into the AI
   *   verb config before rendering. Matches Python's `_render_swml(modifications)` semantics:
   *   `global_data` is deep-merged; all other keys override the AI config directly.
   * @returns The rendered SWML document as a JSON string.
   */
  renderSwml(callId?: string, modifications?: Record<string, unknown>): string {
    this.ensureToolsDefined();
    this.swmlBuilder.reset();

    const prompt = this.getPrompt();
    const postPrompt = this.getPostPrompt();
    if (!callId) callId = this.sessionManager.createSession();

    // Build webhook URLs
    const qp = { ...this.swaigQueryParams };
    let defaultWebhookUrl = this.buildWebhookUrl('swaig', qp);
    if (this.webHookUrlOverride) defaultWebhookUrl = this.webHookUrlOverride;

    // Build SWAIG object
    const swaigObj: Record<string, unknown> = {};
    if (this._nativeFunctions.length) swaigObj['native_functions'] = this._nativeFunctions;
    if (this.functionIncludes.length) swaigObj['includes'] = this.functionIncludes;
    if (Object.keys(this.internalFillers).length)
      swaigObj['internal_fillers'] = this.internalFillers;

    // Build functions array
    const functions: Record<string, unknown>[] = [];
    for (const [name, fn] of this.toolRegistry) {
      if (fn instanceof SwaigFunction) {
        let token: string | undefined;
        if (fn.secure && callId) {
          token = this.sessionManager.createToolToken(name, callId);
        }
        const entry: Record<string, unknown> = {
          function: name,
          description: fn.description,
          parameters: fn._parameterSchema(this._nullableOptionalDefault()),
        };
        if (fn.fillers && Object.keys(fn.fillers).length) entry['fillers'] = fn.fillers;
        if (fn.waitFile) entry['wait_file'] = fn.waitFile;
        if (fn.waitFileLoops !== undefined) entry['wait_file_loops'] = fn.waitFileLoops;
        if (fn.webhookUrl) {
          entry['web_hook_url'] = fn.webhookUrl;
        } else if (token || Object.keys(this.swaigQueryParams).length) {
          const urlParams = { ...this.swaigQueryParams };
          if (token) urlParams['__token'] = token;
          entry['web_hook_url'] = this.buildWebhookUrl('swaig', urlParams);
        }
        safeAssign(entry, fn.extraFields);
        // Gates are checked once more as sent: under the name the entry carries,
        // with its URL or the defaults' URL (the platform drops a gated
        // function it can't register).
        _checkGatedFunction(entry, defaultWebhookUrl);
        functions.push(entry);
      } else {
        // Raw dict (DataMap) - use as-is
        const entry = { ...fn, function: name };
        _checkGatedFunction(entry, defaultWebhookUrl);
        functions.push(entry);
      }
    }

    // The agent's tools share one meta_data_token, so a tool's
    // toggle_functions reaches the others and they share meta_data. The
    // platform scopes both by the token, and without one derives it from each
    // tool's URL, which differs per tool. A tool's own token wins.
    for (const entry of functions) {
      if (!Object.hasOwn(entry, 'meta_data_token')) entry['meta_data_token'] = this._metaDataToken;
    }

    if (functions.length) {
      swaigObj['functions'] = functions;
      swaigObj['defaults'] = { web_hook_url: defaultWebhookUrl };
    }

    // MCP servers
    if (this._mcpServers.length) {
      swaigObj['mcp_servers'] = [...this._mcpServers];
    }

    // Build post-prompt URL
    let postPromptUrl: string | undefined;
    if (postPrompt) {
      const ppParams = { ...this.swaigQueryParams };
      if (callId) {
        const ppToken = this.sessionManager.createToolToken('post_prompt', callId);
        if (ppToken) ppParams['__token'] = ppToken;
      }
      postPromptUrl = this.buildWebhookUrl('post_prompt', ppParams);
      if (this.postPromptUrlOverride) postPromptUrl = this.postPromptUrlOverride;
    }

    // ── PHASE 1: Pre-answer verbs ──
    // The status callback first, so it sends ringing and answered
    if (this.statusCallback !== null) {
      this.swmlBuilder.addVerb('set_status_callback', this.statusCallback);
    }
    for (const [verb, config] of this.preAnswerVerbs) {
      this.swmlBuilder.addVerb(verb, config);
    }

    // ── PHASE 2: Answer verb ──
    // Internally-assembled trusted verb — skip the schema pass (its shape is
    // fixed by the builder, and revalidating it on every render would pay the
    // full-schema Ajv compile cost on the hot path). User-supplied verbs below
    // still validate.
    if (this.autoAnswer) {
      this.swmlBuilder.addVerb('answer', this.answerConfig, { skipValidation: true });
    }

    // ── PHASE 3: Post-answer verbs ──
    if (this._recordCall) {
      // Internally-assembled trusted verb — skip the schema pass (see PHASE 2).
      this.swmlBuilder.addVerb(
        'record_call',
        { format: this.recordFormat, stereo: this.recordStereo },
        { skipValidation: true },
      );
    }
    for (const [verb, config] of this.postAnswerVerbs) {
      this.swmlBuilder.addVerb(verb, config);
    }

    // ── PHASE 4: AI verb ──
    const aiConfig: Record<string, unknown> = {};

    // Prompt. Mirror Python (agent_base.py: `prompt_is_pom = isinstance(prompt, list)`;
    // ai_config = {"prompt": {"text" if not prompt_is_pom else "pom": prompt}}):
    // when the agent is in POM mode with at least one section AND no raw prompt
    // string was set, the prompt renders as a structured `pom` array, not `text`.
    // A raw prompt string (getRawPrompt) always wins, matching PromptManager.getPrompt.
    const promptPom = this.getRawPrompt() === null ? this.getPromptPom() : null;
    const buildPromptObj = (fallbackText: string): Record<string, unknown> => {
      const obj: Record<string, unknown> = promptPom ? { pom: promptPom } : { text: fallbackText };
      if (Object.keys(this.promptLlmParams).length) Object.assign(obj, this.promptLlmParams);
      return obj;
    };
    const contextsDict = this.contextsBuilder?.toDict() ?? this._rawContexts;
    if (contextsDict) {
      // Contexts live inside the prompt (`ai.prompt.contexts`), where the
      // platform reads them and the reference SDK renders them.
      const promptObj = buildPromptObj(prompt || `You are ${this.name}, a helpful AI assistant.`);
      promptObj['contexts'] = contextsDict;
      aiConfig['prompt'] = promptObj;
    } else {
      aiConfig['prompt'] = buildPromptObj(prompt);
    }

    // Post-prompt
    if (postPrompt) {
      const ppObj: Record<string, unknown> = { text: postPrompt };
      if (Object.keys(this.postPromptLlmParams).length)
        Object.assign(ppObj, this.postPromptLlmParams);
      aiConfig['post_prompt'] = ppObj;
      if (postPromptUrl) aiConfig['post_prompt_url'] = postPromptUrl;
    }

    // SWAIG
    if (Object.keys(swaigObj).length) aiConfig['SWAIG'] = swaigObj;

    // Additional config
    if (this.hints.length) aiConfig['hints'] = this.hints;
    if (this.languages.length) aiConfig['languages'] = this.languages;
    // ASR-driven multilingual mode: a top-level `multilingual` object on the AI verb.
    if (Object.keys(this.multilingual).length) aiConfig['multilingual'] = this.multilingual;
    if (this.pronounce.length) aiConfig['pronounce'] = this.pronounce;
    const params = { ...this.params };
    // A tool that reads the conversation needs it in its requests
    if (
      !('swaig_post_conversation' in params) &&
      [...this.toolRegistry.values()].some((f) => f instanceof SwaigFunction && f.needsConversation)
    ) {
      params['swaig_post_conversation'] = true;
    }
    // AI events go to this agent's /ai_events when it handles them, unless
    // event_webhook_url was set to something else
    if (
      (this._aiEventHandlers.length > 0 || this._speechLog) &&
      params['event_webhook_url'] === undefined
    ) {
      params['event_webhook_url'] = this.buildWebhookUrl('ai_events', { ...this.swaigQueryParams });
    }
    if (Object.keys(params).length) aiConfig['params'] = params;
    if (Object.keys(this.globalData).length) aiConfig['global_data'] = this.globalData;
    // The ai verb's own voice and fallback voice, after the rest, where Python puts them
    if (this.agentVoice !== null) aiConfig['voice'] = this.agentVoice;
    if (this.fallbackVoice !== null) aiConfig['fallback_voice'] = this.fallbackVoice;

    // Debug events
    if (this.debugEventsEnabled) {
      aiConfig['debug_webhook_url'] = this.buildWebhookUrl('debug_events');
      aiConfig['debug_webhook_level'] = this.debugEventsLevel;
    }

    // Apply modifications from onSwmlRequest (Python equivalent: merge into AI verb config).
    // global_data is deep-merged; all other keys override AI config fields directly.
    if (modifications && typeof modifications === 'object') {
      if (modifications['global_data'] && typeof modifications['global_data'] === 'object') {
        aiConfig['global_data'] = {
          ...((aiConfig['global_data'] as Record<string, unknown>) ?? {}),
          ...(modifications['global_data'] as Record<string, unknown>),
        };
      }
      for (const [key, value] of Object.entries(modifications)) {
        if (key !== 'global_data') {
          aiConfig[key] = value;
        }
      }
    }

    // The assembled ai verb may legitimately carry real SWML the bundled schema
    // does not yet model (multilingual, SWAIG.mcp_servers, per-language
    // engine/model/fillers, debug_webhook_url). It is built from typed builder
    // inputs, not raw user config, so skip the closed-schema check here; the
    // strict-render contract governs direct addVerb input, not trusted assembly.
    // The default voice, a SWML variable the ai verb reads, set just before it
    if (this.defaultVoice !== null) {
      this.swmlBuilder.addVerb(
        'set',
        { default_voice: this.defaultVoice },
        { skipValidation: true },
      );
    }
    this.swmlBuilder.addVerb('ai', aiConfig, { skipValidation: true });

    // ── PHASE 5: Post-AI verbs ──
    for (const [verb, config] of this.postAiVerbs) {
      this.swmlBuilder.addVerb(verb, config);
    }

    return this.swmlBuilder.render();
  }

  /**
   * The meta_data_token every tool of this agent shares, unless a tool sets
   * its own: toggle_functions reaches the tools that share the calling tool's
   * token, and meta_data is kept per token. Stable for the agent (its name and
   * route, as the Python SDK hashes them), and not a secret: the platform
   * posts it back with each tool request.
   * @internal
   */
  get _metaDataToken(): string {
    // The route as the reference stores it: without a trailing slash, so '/' is ''
    const identity = `${this.name}\n${this.route.replace(/\/+$/, '')}`;
    return 'sw-' + createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, 32);
  }

  // ── Ephemeral copy for dynamic config ───────────────────────────────

  private createEphemeralCopy(): AgentBase {
    const copy = Object.create(Object.getPrototypeOf(this)) as AgentBase;
    Object.assign(copy, this);
    // Every field starts as a reference to this agent's. The configuration a
    // per-request callback can change is then replaced with independent
    // copies, so a callback's changes stay on this request: without that, one
    // caller's query params, MCP servers or context edits would reach every
    // later call. References to this agent inside the copied state (the
    // contexts builder's back-reference) are redirected to the copy.
    const memo = new Map<object, unknown>([[this, copy]]);
    const clone = <T>(value: T): T => deepCloneState(value, memo);
    // The copy's own prompt state, with the POM sections copied rather than
    // rendered to text, so it still emits a structured prompt and a callback
    // can add sections to it. The back-reference points at the COPY, not
    // `this` (the clone-drops-configuration defect class).
    copy._promptManager = this._promptManager._copyFor(copy);
    copy.toolRegistry = clone(this.toolRegistry);
    copy.hints = clone(this.hints);
    copy.languages = clone(this.languages);
    copy.multilingual = clone(this.multilingual);
    copy.defaultVoice = clone(this.defaultVoice);
    copy.agentVoice = clone(this.agentVoice);
    copy.fallbackVoice = clone(this.fallbackVoice);
    copy.pronounce = clone(this.pronounce);
    copy.params = clone(this.params);
    copy.globalData = clone(this.globalData);
    copy.functionIncludes = clone(this.functionIncludes);
    copy.promptLlmParams = clone(this.promptLlmParams);
    copy.postPromptLlmParams = clone(this.postPromptLlmParams);
    copy.internalFillers = clone(this.internalFillers);
    copy.preAnswerVerbs = clone(this.preAnswerVerbs);
    copy.statusCallback = clone(this.statusCallback);
    copy.answerConfig = clone(this.answerConfig);
    copy.postAnswerVerbs = clone(this.postAnswerVerbs);
    copy.postAiVerbs = clone(this.postAiVerbs);
    copy.swaigQueryParams = clone(this.swaigQueryParams);
    copy._nativeFunctions = clone(this._nativeFunctions);
    copy._mcpServers = clone(this._mcpServers);
    copy._sipUsernames = this._sipUsernames ? new Map(this._sipUsernames) : null;
    copy._routingCallbacks = new Map(this._routingCallbacks);
    copy.contextsBuilder = clone(this.contextsBuilder);
    // The warnings already logged stay shared, so each request doesn't repeat them
    copy.contextsBuilder?._shareUnofferedWarnings(this._unofferedToolsWarned);
    copy._rawContexts = clone(this._rawContexts);
    // Back-reference points at the COPY, not `this` (see _promptManager above).
    copy.swmlBuilder = new SwmlBuilder({ service: copy, ...this._builderSchemaOptions });

    // The copy starts with the skills this agent loaded. Their tools, hints,
    // prompt sections and global data are already in the state copied above,
    // so they aren't set up again: running every skill's setup() on every
    // request was slow, and left the copy's skill list empty until it finished.
    copy._skillManager = new SkillManager(copy);
    copy._skillManager._inheritFrom(this._skillManager);

    return copy;
  }

  // ── Hono HTTP app ───────────────────────────────────────────────────

  /**
   * Thin Hono adapter over the decomposed {@link handleRequest} core. Extracts
   * `(method, url, headers, body)` primitives from the Hono `Context`, delegates
   * the auth / routing-callback / render DECISION to `handleRequest`, and
   * marshals the returned `[status, headers, body]` triple back into a Hono
   * `Response` — including the routing-callback **307** (`Location`) and the
   * **401** (`WWW-Authenticate`). This is what routes serve()/asRouter() through
   * the same core the primitive path uses, instead of a parallel inline
   * auth/render/redirect path (mirrors the rust/dotnet/php served path).
   *
   * Proxy detection stays here as framework plumbing (it needs the raw request);
   * everything else comes from `handleRequest`.
   */
  // Call it only from a route behind the basic-auth middleware: handleRequest()
  // skips its own credential check for a served request.
  private async serveViaHandleRequest(c: Context): Promise<Response> {
    this.detectProxyFromRequest(c);
    // A serverless adapter passes the base URL the platform was called on
    // (Azure's /api/<function>, say), so the SWML's webhook URLs point back
    // there. SWML_PROXY_URL_BASE still wins.
    const platformBase = (c.env as Record<string, unknown> | undefined)?.[_PLATFORM_BASE_ENV_KEY];
    if (typeof platformBase === 'string' && platformBase && !this._proxyUrlBaseFromEnv) {
      this._proxyUrlBase = platformBase.replace(/\/+$/, '');
    }

    let body: Record<string, unknown> | null = null;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      /* GET or no body */
    }

    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((v: string, k: string) => {
      headers[k] = v;
    });

    // Through the public handleRequest(), so a subclass override still
    // decides served requests; the Hono context rides along for onSwmlRequest.
    const [status, respHeaders, bodyStr] = await servedRequestContext.run(c, () =>
      this.handleRequest(c.req.method, c.req.url, headers, body),
    );

    // 307 routing redirect — real redirect status + Location, empty body.
    if (status === 307 && respHeaders['Location']) {
      return c.redirect(respHeaders['Location'], 307);
    }

    // Marshal any remaining headers (e.g. WWW-Authenticate on a 401) and emit
    // the body. The 200 SWML body is a JSON string; other statuses carry a JSON
    // error string — both are already serialized, so pass through with a JSON
    // content type and the exact status handleRequest chose.
    for (const [k, v] of Object.entries(respHeaders)) {
      c.header(k, v);
    }
    c.header('Content-Type', 'application/json');
    // The 307 redirect returned above; every remaining status (200 SWML, 401,
    // 4xx/5xx error JSON) carries a body, so it is a ContentfulStatusCode.
    return c.body(bodyStr, status as ContentfulStatusCode);
  }

  /**
   * Get or lazily create the Hono HTTP application with all routes, middleware, auth, and CORS.
   * @returns The configured Hono application instance.
   */
  getApp(): Hono {
    // Make sure subclass tools are registered before any route can dispatch
    // a SWAIG call (idempotent — see ensureToolsDefined).
    this.ensureToolsDefined();
    // Service's constructor eagerly initialised _app; AgentBase rebuilds it
    // here with its own middleware stack and route handlers on first call.
    if (this._appBuiltByAgent) return this._app;
    this._app = this.buildApp(this.route === '/' ? '' : this.route);
    this._appBuiltByAgent = true;
    return this._app;
  }

  /**
   * Build the Hono app serving this agent's routes under `basePath` ('' for
   * route-relative routes, as {@link asRouter} returns them).
   *
   * Paths are matched without regard to a trailing slash or repeated slashes
   * (`/agent/swaig/`, `/agent//swaig`), as the reference's router and
   * catch-all routes accept them; the signature check still covers the URL
   * as the request spelled it.
   */
  private buildApp(basePath: string): Hono {
    // getPathNoStrict drops a trailing slash; repeated slashes are collapsed
    // too. (Hono ignores a custom getPath when `strict: false` is passed.)
    const app = new Hono({
      getPath: (req: Request) => getPathNoStrict(req).replace(/\/{2,}/g, '/'),
    });
    // Each path with and without a trailing slash, so a host app that mounts
    // asRouter() with strict routing still serves `/swaig/` (as the
    // reference's router registers both).
    const withSlash = (path: string): string[] => [path, `${path}/`];

    // Security headers
    const maxRequestSize = parseInt(process.env['SWML_MAX_REQUEST_SIZE'] ?? '1048576', 10);
    // The agent's header, CORS and CSRF middleware apply to the requests its
    // own routes serve (by method and path), so a mounted app (see mount())
    // keeps its own headers and CORS preflights, and so does another agent's
    // route or mount below this one's under AgentServer. (A mounted page
    // couldn't work under default-src 'none'.) Paths are compared relative
    // to where this app is mounted (routePath), so asRouter() under
    // AgentServer works the same.
    const agentRoutes: AgentRoutes = { byMethod: new Set(), paths: new Set() };
    AGENT_ROUTES.set(app, agentRoutes);
    const underMount = (c: Context) =>
      !ownsRoute(agentRoutes, c.req.method, relativePath(c.req.path, c.req.routePath));
    app.use('*', async (c, next) => {
      // routePath names the handler after next(), so decide first.
      const mounted = underMount(c);
      await next();
      if (mounted) return;
      c.res.headers.set('X-Content-Type-Options', 'nosniff');
      c.res.headers.set('X-Frame-Options', 'DENY');
      c.res.headers.set('X-XSS-Protection', '1; mode=block');
      c.res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
      c.res.headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      c.res.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    });

    // Request size limit
    app.use('*', async (c, next) => {
      const contentLength = c.req.header('content-length');
      const size = parseInt(contentLength ?? '', 10);
      if (contentLength && (isNaN(size) || size > maxRequestSize)) {
        return c.json({ error: 'Request too large' }, 413);
      }
      await next();
    });

    // Allowed hosts (configurable via env)
    // "*" allows every host, as the reference reads it.
    const allowedHosts = process.env['SWML_ALLOWED_HOSTS'];
    const hostList = (allowedHosts ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    if (hostList.length > 0 && !hostList.includes('*')) {
      const hostSet = new Set(hostList);
      app.use('*', async (c, next) => {
        const host = (c.req.header('host') ?? '').split(':')[0]!.toLowerCase(); // split yields >=1 element
        if (!hostSet.has(host)) {
          return c.json({ error: 'Forbidden: host not allowed' }, 403);
        }
        await next();
      });
    }

    // Rate limiting (configurable via env, requests per minute per IP)
    const rateLimitStr = process.env['SWML_RATE_LIMIT'];
    if (rateLimitStr) {
      const maxPerMinute = parseInt(rateLimitStr, 10);
      if (maxPerMinute > 0) {
        const hits = new Map<string, { count: number; resetAt: number }>();
        app.use('*', async (c, next) => {
          // The connection's own address, as the reference keys on
          // request.client.host; the forwarded headers only when trusted.
          // On a serverless platform, the address the platform reports.
          const env = c.env as
            | ({ incoming?: { socket?: { remoteAddress?: string } } } & Record<string, unknown>)
            | undefined;
          const platformIp = env?.[_CLIENT_ADDRESS_ENV_KEY];
          const socketIp =
            env?.incoming?.socket?.remoteAddress ??
            (typeof platformIp === 'string' ? platformIp : 'unknown');
          const ip = this._trustProxyHeaders
            ? (c.req.header('x-forwarded-for')?.split(',')[0]!.trim() ??
              c.req.header('x-real-ip') ??
              socketIp)
            : socketIp;
          const now = Date.now();
          let entry = hits.get(ip);
          if (!entry || now >= entry.resetAt) {
            entry = { count: 0, resetAt: now + 60_000 };
            hits.set(ip, entry);
          }
          // Cleanup if map grows too large
          if (hits.size > 10000) {
            for (const [k, v] of hits) {
              if (now >= v.resetAt) hits.delete(k);
            }
          }
          entry.count++;
          if (entry.count > maxPerMinute) {
            return c.json({ error: 'Rate limit exceeded' }, 429);
          }
          await next();
        });
      }
    }

    // CORS (configurable via env)
    const corsOrigins = process.env['SWML_CORS_ORIGINS'];
    const corsOrigin = corsOriginsFromEnv(corsOrigins);
    const corsCredentials = corsOrigin !== '*';
    const corsMw = cors({ origin: corsOrigin, credentials: corsCredentials });
    app.use('*', (c, next) => (underMount(c) ? next() : corsMw(c, next)));

    // CSRF protection (optional, gated by env)
    if (process.env['SWML_CSRF_PROTECTION'] === 'true') {
      const allowedOrigins =
        corsOrigin === '*' ? null : new Set(corsOrigin.map((o) => o.toLowerCase()));
      app.use('*', async (c, next) => {
        if (c.req.method === 'POST' && !underMount(c)) {
          const origin = c.req.header('origin');
          if (origin && allowedOrigins && !allowedOrigins.has(origin.toLowerCase())) {
            return c.json({ error: 'Origin not allowed' }, 403);
          }
        }
        await next();
      });
    }

    // Auth middleware. The 401 challenge body must be the JSON envelope
    // {"error":"Unauthorized"} to match Python's auth challenge
    // (auth_mixin._send_lambda_auth_challenge / the primitive handleRequest 401);
    // Hono's default basicAuth returns a plain "Unauthorized" text body, which
    // diverges on the serverless dispatch path.
    const authMw = basicAuth({
      verifyUser: (username, password) => this.validateBasicAuth(username, password),
      invalidUserMessage: JSON.stringify({ error: 'Unauthorized' }),
    });

    // Webhook signature validation middleware — only mounted (and only on
    // POST routes) when a signing key is configured. Per
    // porting-sdk/webhooks.md, signed routes are POST / (SWML), POST /swaig,
    // and POST /post_prompt. GET / serves SWML to the platform's GET probe,
    // which is unsigned, so we don't apply the middleware to GET.
    const sigMw =
      this._signingKey !== null
        ? webhookValidationMiddleware({
            signingKey: this._signingKey,
            trustProxy: this._webhookTrustProxy,
          })
        : null;

    // Root - returns SWML. Delegates the auth / routing-callback / dynamic-config
    // / render DECISION to handleRequest (the decomposed core), then marshals the
    // [status, headers, body] triple back — so serve()/asRouter() honor the
    // routing-callback 307 on the root path too, through the same core the
    // primitive path uses. Proxy detection stays in the thin adapter.
    const handleSwml = async (c: Context): Promise<Response> => {
      this.log.bind({ endpoint: this.route }).debug('endpoint_called');
      return this.serveViaHandleRequest(c);
    };

    app.get(`${basePath}`, authMw, handleSwml);
    if (sigMw) {
      app.post(`${basePath}`, authMw, sigMw, handleSwml);
    } else {
      app.post(`${basePath}`, authMw, handleSwml);
    }
    if (basePath) {
      app.get(`${basePath}/`, authMw, handleSwml);
      if (sigMw) {
        app.post(`${basePath}/`, authMw, sigMw, handleSwml);
      } else {
        app.post(`${basePath}/`, authMw, handleSwml);
      }
    }

    // SWAIG function dispatcher
    const handleSwaig = async (c: Context) => {
      let reqLog = this.log.bind({ endpoint: `${basePath}/swaig` });
      reqLog.debug('endpoint_called');

      // Runtime fallback is the empty object (unchanged); the cast is
      // compile-time only — the backend always POSTs the full SWAIG payload,
      // and the parse-failure path below is rejected before any field is read.
      let body: SwaigRequest = {} as SwaigRequest;
      try {
        body = await c.req.json();
      } catch {
        /* empty */
      }

      const fnName = body['function'] as string;
      if (!fnName) return c.json({ error: 'Missing function name' }, 400);
      if (fnName.length > 128) return c.json({ error: 'Invalid function name' }, 400);
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fnName)) {
        reqLog.warn('invalid_function_name_format', { function: fnName });
        return c.json({ error: 'Invalid function name' }, 400);
      }

      reqLog = reqLog.bind({ function: fnName });
      reqLog.debug('function_call_received');

      const callIdStr = (body['call_id'] as string) ?? '';
      if (callIdStr) reqLog = reqLog.bind({ call_id: callIdStr });

      // The function runs on the agent the call's SWML came from: with a
      // dynamic config callback, the request's configured copy. So a tool the
      // callback registered or secured is found, and its token checked, here.
      const target = await this.perCallAgent(
        queryParamsOf(c.req.url),
        body as unknown as Record<string, unknown>,
        headersOf(c),
      );

      const fn = target.toolRegistry.get(fnName);
      if (!fn || !(fn instanceof SwaigFunction)) {
        reqLog.warn('function_not_found', { requested: fnName });
        return c.json({ error: `Unknown function: ${fnName}` }, 404);
      }

      const url = new URL(c.req.url);
      const token = url.searchParams.get('__token') ?? url.searchParams.get('token');
      const refusal = target.swaigTokenRefusal(
        fn,
        token,
        callIdStr,
        reqLog,
        conversationIdOf(body),
      );
      if (refusal) return c.json(refusal);

      const args = this._extractSwaigArgs(body, reqLog);
      reqLog.debug('executing_function', { args: JSON.stringify(args) });
      const hookResult = await target.onFunctionCall(fnName, args, body);

      // If onFunctionCall returned a result, use it (dispatch interception)
      if (hookResult !== undefined && hookResult !== null) {
        reqLog.info('function_intercepted_by_hook');
        return c.json(hookResult);
      }

      try {
        const result = await target._executeFunction(fn, args, body);
        reqLog.info('function_executed_successfully');
        reqLog.debug('function_result', { result_size: JSON.stringify(result).length });
        return c.json(result);
      } catch (err) {
        reqLog.error('function_execution_error', {
          error: err instanceof Error ? err.message : String(err),
        });
        return c.json({ error: 'Function execution failed' }, 500);
      }
    };

    // A GET renders the SWML, like the agent's root (with ?call_id= for a
    // call's tokens); only a POST runs a function.
    const swaigPaths = withSlash(`${basePath}/swaig`);
    app.on('GET', swaigPaths, authMw, (c: Context) => this.serveViaHandleRequest(c));
    if (sigMw) {
      app.on('POST', swaigPaths, authMw, sigMw, handleSwaig);
    } else {
      app.on('POST', swaigPaths, authMw, handleSwaig);
    }

    // Post-prompt handler
    const handlePostPrompt = async (c: Context) => {
      let reqLog = this.log.bind({ endpoint: `${basePath}/post_prompt` });
      reqLog.debug('endpoint_called');

      // Runtime fallback is the empty object (unchanged); the cast is
      // compile-time only — the backend always POSTs the full post_prompt
      // payload, and the parse-failure path leaves an empty summary lookup.
      let body: PostPrompt = {} as PostPrompt;
      try {
        body = await c.req.json();
      } catch {
        /* empty */
      }

      // A POST delivers a call's summary, so like a secure SWAIG function it
      // needs the token minted into the post-prompt URL for that call. The
      // call is the one the body names, or the URL's call_id when the body
      // names none; when they disagree the request is refused, so a token for
      // one call can't deliver another call's summary.
      const url = new URL(c.req.url);
      const queryCallId = url.searchParams.get('call_id') || undefined;
      const token = url.searchParams.get('__token') ?? url.searchParams.get('token');
      const rawBodyCallId = (body as Record<string, unknown>)['call_id'];
      const bodyCallId =
        typeof rawBodyCallId === 'string' && rawBodyCallId ? rawBodyCallId : undefined;
      if (queryCallId && bodyCallId && queryCallId !== bodyCallId) {
        reqLog.warn('call_id_mismatch');
        return c.json({ error: 'The call_id in the URL and the body differ' }, 400);
      }
      const callId = bodyCallId ?? queryCallId;
      if (callId) reqLog = reqLog.bind({ call_id: callId });

      if (!token) {
        reqLog.warn('token_missing');
        return c.json({ error: 'Invalid or missing token' }, 403);
      }
      // A chat session's summary arrives under the chat service's own call id,
      // with the conversation its SWML, and so its token, was made for beside it.
      const conversationId = conversationIdOf(body);
      if (!callId || !this.tokenNamesCall('post_prompt', token, callId, conversationId)) {
        reqLog.warn('invalid_token');
        return c.json({ error: 'Invalid or missing token' }, 403);
      }

      reqLog.info('post_prompt_received');

      // The summary goes to the agent the call ran on: with a dynamic config
      // callback, the request's configured copy.
      const target = await this.perCallAgent(
        queryParamsOf(c.req.url),
        body as unknown as Record<string, unknown>,
        headersOf(c),
      );
      const summary = target.findSummary(body);
      let result: unknown;
      try {
        // onSummary is declared to return nothing, but an override may return
        // the conversation for a fetch_conversation request.
        result = await (target.onSummary(summary, body) as unknown);
      } catch (err) {
        reqLog.error('error_in_summary_handler', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if ((body as Record<string, unknown>)['action'] === 'fetch_conversation' && result != null) {
        return c.json(result as Record<string, unknown>);
      }
      return c.json({ success: true });
    };

    // A GET renders the SWML, like the agent's root; only a POST delivers a
    // summary.
    const postPromptPaths = withSlash(`${basePath}/post_prompt`);
    app.on('GET', postPromptPaths, authMw, (c: Context) => this.serveViaHandleRequest(c));
    if (sigMw) {
      app.on('POST', postPromptPaths, authMw, sigMw, handlePostPrompt);
    } else {
      app.on('POST', postPromptPaths, authMw, handlePostPrompt);
    }

    // AI events (event_webhook_url): to the speech log and onAiEvent handlers.
    // The body is read to the size limit before the signature check, which
    // would otherwise read all of it first.
    const readBounded: MiddlewareHandler = async (c, next) => {
      if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
        return c.json({ error: 'Content-Type must be application/json' }, 415);
      }
      const text = await readBodyWithin(c.req, maxRequestSize);
      if (text === null) return c.json({ error: 'Request body too large' }, 413);
      // The signature check and the handler read this, not the spent stream
      (c.req as unknown as { bodyCache: Record<string, unknown> }).bodyCache['text'] =
        Promise.resolve(text);
      await next();
    };
    const handleAiEvents = async (c: Context) => {
      const reqLog = this.log.bind({ endpoint: `${basePath}/ai_events` });
      let event: unknown;
      try {
        event = await c.req.json();
      } catch (err) {
        reqLog.error('error_parsing_request_body', {
          error: err instanceof Error ? err.message : String(err),
        });
        return c.json({ status: 'error', message: 'invalid JSON' });
      }
      if (typeof event !== 'object' || event === null || Array.isArray(event)) {
        return c.json({ status: 'error', message: 'an event must be an object' });
      }
      const e = event as Record<string, unknown>;
      const eventType = String(e['event_type'] ?? 'unknown');
      const given = e['params'];
      const params =
        typeof given === 'object' && given !== null && !Array.isArray(given)
          ? (given as Record<string, unknown>)
          : {};
      reqLog.debug('ai_event', { event_type: eventType, call_id: params['call_id'] });
      if (this._speechLog && eventType === SPEECH_DETECT) this._speechLog.add(e);
      for (const handler of this._aiEventHandlers) {
        // Each handler is isolated, so one failure doesn't keep the others from the event
        try {
          await handler(eventType, params, e);
        } catch (err) {
          reqLog.error('ai_event_handler_error', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return c.json({ status: 'ok' });
    };
    const aiEventsPaths = withSlash(`${basePath}/ai_events`);
    app.on('GET', aiEventsPaths, authMw, (c: Context) => c.json({ error: 'POST required' }, 405));
    if (sigMw) {
      app.on('POST', aiEventsPaths, authMw, readBounded, sigMw, handleAiEvents);
    } else {
      app.on('POST', aiEventsPaths, authMw, readBounded, handleAiEvents);
    }

    // Debug events handler
    const handleDebugEvents = async (c: Context) => {
      const reqLog = this.log.bind({ endpoint: `${basePath}/debug_events` });
      reqLog.debug('endpoint_called');

      let body: Record<string, unknown> = {};
      try {
        body = await c.req.json();
      } catch {
        /* empty */
      }

      reqLog.debug('debug_event_received', body);
      await this.onDebugEvent(body);
      return c.json({ ok: true });
    };

    app.post(`${basePath}/debug_events`, authMw, handleDebugEvents);

    // MCP server endpoint (JSON-RPC 2.0). It runs the agent's tools, so it
    // takes the same basic auth as /swaig. MCP clients don't sign requests,
    // so there is no webhook signature check here.
    if (this._mcpServerEnabled) {
      app.post(`${basePath}/mcp`, authMw, async (c: Context) => {
        let body: Record<string, unknown>;
        try {
          body = await c.req.json();
        } catch {
          return c.json({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          });
        }
        const result = await this.handleMcpRequest(body);
        return c.json(result);
      });
    }

    // Post-prompt override endpoint (enabled via constructor option)
    if (this._enablePostPromptOverride) {
      const handlePostPromptOverride = async (c: Context) => {
        const reqLog = this.log.bind({ endpoint: `${basePath}/post_prompt_override` });
        reqLog.debug('endpoint_called');

        let body: Record<string, unknown> = {};
        try {
          body = await c.req.json();
        } catch {
          /* empty */
        }

        const newPostPrompt = body['post_prompt'] as string | undefined;
        if (newPostPrompt !== undefined) {
          this.setPostPrompt(newPostPrompt);
          reqLog.info('post_prompt_overridden');
        }
        return c.json({ ok: true });
      };

      app.post(`${basePath}/post_prompt_override`, authMw, handlePostPromptOverride);
    }

    // Check-for-input endpoint (enabled via constructor option)
    if (this._checkForInputOverride) {
      const handleCheckForInput = async (c: Context) => {
        const reqLog = this.log.bind({ endpoint: `${basePath}/check_for_input` });
        reqLog.debug('endpoint_called');

        let body: Record<string, unknown> = {};
        try {
          body = await c.req.json();
        } catch {
          /* empty */
        }

        reqLog.info('check_for_input_received');
        return c.json({ ok: true, received: body });
      };

      app.get(`${basePath}/check_for_input`, authMw, handleCheckForInput);
      app.post(`${basePath}/check_for_input`, authMw, handleCheckForInput);
    }

    // Routing callbacks (registered via registerRoutingCallback). The served
    // path delegates to handleRequest, which runs the callback and returns a
    // real 307 (Location) on a redirect — NOT a 200 {action:redirect} — with the
    // same auth/render decision the primitive core makes. handleRequest resolves
    // the matching callback from the request URL via _callbackPathForUrl.
    for (const callbackPath of this._routingCallbacks.keys()) {
      const fullPath = basePath ? `${basePath}${callbackPath}` : callbackPath;
      const handleRouting = async (c: Context): Promise<Response> => {
        this.log.bind({ endpoint: fullPath }).debug('routing_callback_called');
        return this.serveViaHandleRequest(c);
      };

      // A routing-callback path renders SWML like the root, so a POST to it
      // needs a signature like the root when a signing key is set. A GET
      // (the platform's SWML probe) stays unsigned, as it is on the root.
      const callbackPaths = withSlash(fullPath);
      app.on('GET', callbackPaths, authMw, handleRouting);
      if (sigMw) {
        app.on('POST', callbackPaths, authMw, sigMw, handleRouting);
      } else {
        app.on('POST', callbackPaths, authMw, handleRouting);
      }
    }

    // Health / Ready
    app.get(`${basePath}/health`, (c: Context) => c.json({ status: 'ok' }));
    app.get(`${basePath}/ready`, (c: Context) => c.json({ status: 'ready' }));

    // The agent's own paths, for the mount exemption above.
    for (const r of app.routes) {
      if (r.path.includes('*')) continue;
      const path = normalizePath(r.path);
      agentRoutes.byMethod.add(`${r.method.toUpperCase()} ${path}`);
      agentRoutes.paths.add(path);
    }

    // Mounted apps (see mount()), after the agent's own routes so those win.
    for (const m of this.mounts) {
      if (typeof m.app === 'function') {
        app.mount(m.prefix || '/', m.app);
      } else {
        app.route(m.prefix || '/', m.app);
      }
    }

    return app;
  }

  /** The route-relative app {@link asRouter} returns, built on first use. */
  private _routerApp: Hono | null = null;

  /**
   * Get a router to embed this agent's routes in a host web app.
   *
   * Returns a Hono sub-app with this agent's routes relative to its root
   * (`/`, `/swaig`, `/post_prompt`, plus any routing callbacks), for the host
   * to mount under the agent's route: `hostApp.route(agent.route,
   * agent.asRouter())`. This is the TypeScript realization of Python's
   * `as_router()`, which is route-relative the same way; the named
   * {@link HostAppRouter} type is the cross-port "embed my routes in a host
   * app" contract. {@link getApp} serves the same routes under the agent's
   * route.
   *
   * @returns A mountable Hono sub-app carrying this agent's routes.
   */
  asRouter(): HostAppRouter {
    this.ensureToolsDefined();
    this._routerApp ??= this.buildApp('');
    return this._routerApp;
  }

  /**
   * Whether a request path is served by an app added with {@link mount}
   * rather than by the agent's own routes, so the agent's security headers,
   * CORS and CSRF handling should leave it alone. Internal; AgentServer uses
   * it for the agents it serves.
   *
   * @param path - The path relative to the agent's route-relative router.
   * @param method - The request's method.
   */
  _servedByMount(path: string, method = 'GET'): boolean {
    if (this.mounts.length === 0) return false;
    const routes = AGENT_ROUTES.get(this.asRouter() as Hono);
    if (routes && ownsRoute(routes, method, path)) return false;
    const normalized = normalizePath(path);
    return this.mounts.some(
      (m) => m.prefix === '' || normalized === m.prefix || normalized.startsWith(`${m.prefix}/`),
    );
  }

  /**
   * Start the HTTP server and begin listening for requests.
   *
   * Uses `@hono/node-server` under the hood. When run in CLI mode
   * (`SWAIG_CLI_MODE=true`, set automatically by `npx swaig-test`), this is a
   * no-op so agent config can be inspected without starting a server.
   *
   * @param opts - Optional host/port overrides. Defaults to the values provided
   *   in the constructor options or the `PORT` environment variable.
   * @returns A promise that resolves once the server has begun listening.
   *
   * @example
   * ```ts
   * const agent = new AgentBase({ name: 'demo', port: 3000 });
   * await agent.serve();
   * // Or override at runtime:
   * await agent.serve({ port: 8080, host: '127.0.0.1' });
   * ```
   */
  async serve(opts?: { host?: string; port?: number }): Promise<void> {
    // When loaded by the CLI tool, skip server startup — only the agent config is needed.
    if (process.env['SWAIG_CLI_MODE'] === 'true') return;

    const host = opts?.host ?? this.host;
    const port = opts?.port ?? this.port;
    // Serving HTTP itself, the agent is a server whatever the environment
    // says, so its webhook URLs are the host's (see getFullUrl).
    this._serving = true;

    const app = this.getApp();
    // HTTPS when SSL is configured (SWML_SSL_ENABLED with a certificate and
    // key, or the config file), as the reference's serve() passes them to
    // uvicorn; plain HTTP otherwise.
    const tls = this._servesTls();
    if (this.sslEnabled && !tls) {
      this.log.warn(
        `SSL is enabled but the certificate or key isn't found (${this.sslCertPath ?? 'no cert'}, ${this.sslKeyPath ?? 'no key'}); serving HTTP`,
      );
    }
    const listenUrl = `${tls ? 'https' : 'http'}://${host}:${port}${this.route}`;
    this.log.info(`Agent '${this.name}' running at ${listenUrl}`);
    this.log.info(`Auth: ${this.basicAuthCreds[0]}:**** (source: ${this.basicAuthSource})`);
    if (this._proxyUrlBase) {
      this.log.info(`Proxy URL: ${redactUrl(this._proxyUrlBase)}`);
    }
    if (tls) {
      const { readFileSync } = await import('node:fs');
      const { createServer } = await import('node:https');
      const { getRequestListener } = await import('@hono/node-server');
      const server = createServer(
        {
          cert: readFileSync(this.sslCertPath!, 'utf-8'),
          key: readFileSync(this.sslKeyPath!, 'utf-8'),
        },
        getRequestListener(app.fetch),
      );
      server.listen(port, host);
      this._server = server as unknown as typeof this._server;
    } else {
      const { serve: honoServe } = await import('@hono/node-server');
      this._server = honoServe({
        fetch: app.fetch,
        port,
        hostname: host,
      }) as unknown as typeof this._server;
    }
  }

  /**
   * Smart entry point matching Python's `WebMixin.run()`: auto-detects the
   * execution environment and dispatches accordingly. When a serverless event
   * is supplied, or a serverless platform is detected from the environment
   * (`AWS_LAMBDA_FUNCTION_NAME`/`_HANDLER`, `FUNCTION_TARGET`,
   * `FUNCTIONS_WORKER_RUNTIME`, `GATEWAY_INTERFACE`), it dispatches to
   * {@link runServerless}; otherwise it starts the HTTP server via {@link serve}.
   * Cloud Run sets `K_SERVICE` but not `FUNCTION_TARGET`, so there it serves.
   *
   * For deterministic behavior, call {@link serve} (server) or
   * {@link runServerless} (serverless) directly.
   *
   * @param opts - Either server host/port overrides, or a serverless
   *   `{ event, context, platform }` payload.
   * @returns `void` for server mode, or the serverless response object.
   */
  async run(opts?: {
    host?: string;
    port?: number;
    event?: ServerlessEvent;
    context?: unknown;
    platform?: 'lambda' | 'gcf' | 'azure' | 'cgi' | 'auto';
  }): Promise<void | ServerlessResponse> {
    // Loaded by swaig-test: only the configuration is needed, never a request.
    if (process.env['SWAIG_CLI_MODE'] === 'true') return;
    const serverlessEnv =
      !!process.env['AWS_LAMBDA_FUNCTION_NAME'] ||
      !!process.env['_HANDLER'] ||
      // The Functions Framework sets FUNCTION_TARGET; K_SERVICE alone is Cloud
      // Run (or Cloud Shell), where the agent serves HTTP itself.
      !!process.env['FUNCTION_TARGET'] ||
      !!process.env['FUNCTIONS_WORKER_RUNTIME'] ||
      !!process.env['GATEWAY_INTERFACE'];
    if (opts?.event !== undefined || serverlessEnv) {
      return this.runServerless(
        opts?.event ?? ({} as ServerlessEvent),
        opts?.context,
        opts?.platform,
      );
    }
    return this.serve(opts);
  }

  /**
   * Handle a single serverless invocation (AWS Lambda, Google Cloud Functions, Azure Functions, or CGI).
   *
   * Matches Python `run(event, context)` when executed in a serverless environment. Python's
   * `run()` auto-detects the platform via `get_execution_mode()` and dispatches accordingly;
   * `runServerless` is the **explicit** serverless path so callers can opt in deliberately
   * (the polymorphic {@link run} dispatches here when a serverless env/event is detected).
   *
   * Platform detection follows the same environment-variable heuristics as Python's
   * `ServerlessMixin`: `AWS_LAMBDA_FUNCTION_NAME` → Lambda, `K_SERVICE` → GCF,
   * `FUNCTIONS_WORKER_RUNTIME` → Azure, `GATEWAY_INTERFACE` → CGI.
   *
   * Usage in a Lambda handler file:
   * ```ts
   * export const handler = (event: any, context: any) => agent.runServerless(event, context);
   * ```
   *
   * @param event - The serverless event payload (Lambda event, GCF request body, etc.).
   * @param context - The serverless context object (Lambda context, Azure context, etc.).
   * @param platform - Optional platform override; defaults to 'auto' (environment detection).
   * @returns The normalized serverless response object.
   */
  async runServerless(
    event: ServerlessEvent,
    context?: unknown,
    platform?: 'lambda' | 'gcf' | 'azure' | 'cgi' | 'auto',
  ): Promise<ServerlessResponse> {
    void context; // context is available for subclasses; not used in base routing
    const adapter = new ServerlessAdapter(platform ?? 'auto');
    const app = this.getApp();
    // Wrap Hono's fetch (which returns `Response | Promise<Response>`) into a plain
    // `Promise<Response>`. The adapter passes an `env` carrying the URL the
    // platform was called on, for the webhook signature check; forward it.
    const fetchFn = (req: Request, env?: Record<string, unknown>): Promise<Response> =>
      Promise.resolve(app.fetch(req, env));

    // CGI has no event object — the request lives in the environment + stdin.
    // When dispatched in CGI mode with no explicit event, read the request from
    // the CGI environment and stdin, and write the CGI response to stdout, as a
    // CGI program must (mirrors Python serverless_mixin CGI mode).
    if (adapter.getPlatform() === 'cgi' && (event == null || Object.keys(event).length === 0)) {
      return adapter._runCgi({ fetch: fetchFn }, process.env);
    }

    return adapter.handleRequest({ fetch: fetchFn }, event);
  }

  // ── Graceful shutdown ─────────────────────────────────────────────

  private static _shutdownRegistered = false;

  /**
   * Register process signal handlers for clean Kubernetes/Docker shutdown.
   * Handles SIGTERM and SIGINT, waits for a timeout, then exits.
   * @param opts - Optional timeout in milliseconds (default 5000).
   */
  static setupGracefulShutdown(opts?: { timeout?: number }): void {
    if (AgentBase._shutdownRegistered) return;
    AgentBase._shutdownRegistered = true;

    const timeout = opts?.timeout ?? 5000;
    const log = getLogger('GracefulShutdown');

    const handler = (signal: string) => {
      log.info(`Received ${signal}, shutting down in ${timeout}ms...`);
      setTimeout(() => {
        log.info('Shutdown complete.');
        process.exit(0);
      }, timeout);
    };

    process.on('SIGTERM', () => handler('SIGTERM'));
    process.on('SIGINT', () => handler('SIGINT'));
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  private findSummary(body: PostPrompt): Record<string, unknown> | null {
    if (!body) return null;
    if (body['summary']) return body['summary'] as Record<string, unknown>;
    const ppd = body['post_prompt_data'] as Record<string, unknown> | undefined;
    if (ppd) {
      if (Array.isArray(ppd['parsed']) && ppd['parsed'].length) return ppd['parsed'][0];
      if (ppd['raw']) {
        try {
          return JSON.parse(ppd['raw'] as string);
        } catch {
          return ppd['raw'] as Record<string, unknown>;
        }
      }
    }
    return null;
  }

  /**
   * Get the basic-auth credentials used by this agent.
   * @param includeSource - When true, a third element indicating the credential source is appended.
   * @returns A tuple of [username, password] or [username, password, source].
   */
  getBasicAuthCredentials(includeSource?: false): [string, string];
  getBasicAuthCredentials(
    includeSource: true,
  ): [string, string, 'provided' | 'environment' | 'config file' | 'generated'];
  getBasicAuthCredentials(
    includeSource?: boolean,
  ): [string, string] | [string, string, 'provided' | 'environment' | 'config file' | 'generated'] {
    if (includeSource) return [...this.basicAuthCreds, this.basicAuthSource];
    return this.basicAuthCreds;
  }
}

/**
 * A request's body as text, or null when it's over `limit` bytes. The body is
 * read in chunks and abandoned as soon as it passes the limit. One that
 * middleware ahead of the route already read (`c.req.text()`, `json()`,
 * `arrayBuffer()`) is in Hono's cache, so it's read from there and measured.
 */
async function readBodyWithin(req: HonoRequest, limit: number): Promise<string | null> {
  const request = req.raw;
  if (request.bodyUsed || Object.keys(req.bodyCache).length > 0) {
    // Already in memory: only its size is left to check
    const text = await req.text();
    return Buffer.byteLength(text, 'utf8') > limit ? null : text;
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      // Not awaited: when middleware has cloned the request, the body is one
      // branch of a tee, and cancelling it waits until the other branch is
      // read, which that middleware can do only after this route has answered.
      reader.cancel().catch(() => undefined);
      reader.releaseLock();
      return null;
    }
    chunks.push(value);
  }
  reader.releaseLock();
  return new TextDecoder().decode(Buffer.concat(chunks));
}
