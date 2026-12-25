#!/usr/bin/env node
/**
 * enumerate-signatures.ts — emit port_signatures.json for the TS SDK.
 *
 * Phase 4 of the cross-language signature audit. Uses TypeScript's
 * compiler API (ts.createProgram + TypeChecker) to extract every public
 * method's full signature — parameter names, types, optionality,
 * defaults, return types — from the SDK's source. Translates to the
 * canonical shape defined by porting-sdk/surface_schema_v2.json.
 *
 * Reuses the same name-translation logic as enumerate-surface.ts:
 *   - File path → Python canonical module path (TS_MODULE_ALIASES).
 *   - Class name aliases (CLASS_NAME_ALIASES) for SwaigFunction →
 *     SWAIGFunction, etc.
 *   - Method name aliases (METHOD_NAME_ALIASES) for AgentSession.userData →
 *     userdata, etc.
 *
 * Type translation goes via porting-sdk/type_aliases.yaml (typescript
 * section). Anything outside the canonical vocabulary triggers a loud
 * failure with file:line so the missing case becomes a documented
 * decision (extend vocabulary, add to type_aliases.yaml, or list in
 * PORT_SIGNATURE_OMISSIONS.md), never a silent fallback to `any`.
 *
 * Usage:
 *   npx tsx scripts/enumerate-signatures.ts            # writes port_signatures.json
 *   npx tsx scripts/enumerate-signatures.ts --strict   # fail on any unknown type
 *   npx tsx scripts/enumerate-signatures.ts --stdout
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import * as yaml from 'js-yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * The path of a source file under this repo's `src/`, without the `.ts`
 * extension (`rest/namespaces/calling.types.generated`), or null when the file
 * isn't under `src/`. Works from the path relative to the repo root, so the
 * result doesn't depend on where the checkout lives: matching `/src/` in the
 * absolute path picked up any `src` directory above the repo (such as
 * `~/src/signalwire-typescript/src/...`) and put it in module names.
 */
function srcSubpath(fileName: string): string | null {
  const rel = path.relative(REPO_ROOT, fileName).split(path.sep).join('/');
  const m = rel.match(/^src\/(.+)\.ts$/);
  return m ? m[1]! : null;
}
// PORTING_SDK is the env var run-ci.sh exports; PSDK is a legacy alias.
// Fallback to the sibling-adjacency convention (../porting-sdk) if neither is set.
const PSDK =
  process.env.PORTING_SDK ?? process.env.PSDK ?? path.resolve(REPO_ROOT, '..', 'porting-sdk');

// ---------------------------------------------------------------------------
// Translation tables — kept in sync with enumerate-surface.ts.
// (These could be lifted into a shared module; for v1 they're copied here
// because the existing enumerator is a 796-LOC monolith and a refactor
// would balloon the diff. Anything emitted as a Python-canonical name by
// either script must agree.)
// ---------------------------------------------------------------------------

const TS_MODULE_ALIASES: Record<string, string> = {
  // AI Chat client — Python keeps AIChatClient + its errors + response models
  // in signalwire/ai_chat/client.py; the TS file is AIChatClient.ts, so map it
  // to the reference module ``signalwire.ai_chat.client`` (else it falls back
  // to ``signalwire.ai_chat.ai_chat_client``).
  'src/ai-chat/AIChatClient.ts': 'signalwire.ai_chat.client',
  'src/ai-chat/ChatGateway.ts': 'signalwire.ai_chat.gateway',
  'src/ai-chat/HandoffRouter.ts': 'signalwire.ai_chat.handoff',
  'src/AgentBase.ts': 'signalwire.core.agent_base',
  'src/AgentServer.ts': 'signalwire.agent_server',
  'src/AuthHandler.ts': 'signalwire.core.auth_handler',
  'src/ConfigLoader.ts': 'signalwire.core.config_loader',
  'src/ContextBuilder.ts': 'signalwire.core.contexts',
  'src/DataMap.ts': 'signalwire.core.data_map',
  'src/FunctionResult.ts': 'signalwire.core.function_result',
  'src/Logger.ts': 'signalwire.core.logging_config',
  'src/PomBuilder.ts': 'signalwire.core.pom_builder',
  'src/POM/PromptObjectModel.ts': 'signalwire.pom.pom',
  'src/PromptManager.ts': 'signalwire.core.agent.prompt.manager',
  'src/SchemaUtils.ts': 'signalwire.utils.schema_utils',
  'src/SecurityUtils.ts': 'signalwire.utils',
  'src/ServerlessAdapter.ts': 'signalwire.core.mixins.serverless_mixin',
  'src/SessionManager.ts': 'signalwire.core.security.session_manager',
  'src/SslConfig.ts': 'signalwire.core.security_config',
  'src/StatusCallback.ts': 'signalwire.core._status_callback',
  'src/SwaigFunction.ts': 'signalwire.core.swaig_function',
  'src/SemanticGate.ts': 'signalwire.core.semantic_gate',
  // The voice-agent toolkit (reference 3.8.0): its modules, one file each
  'src/AiEvents.ts': 'signalwire.core.ai_events',
  'src/ToolMiddleware.ts': 'signalwire.core.tool_middleware',
  'src/speech/numbers.ts': 'signalwire.speech.numbers',
  'src/speech/spelling.ts': 'signalwire.speech.spelling',
  'src/patterns/Proposal.ts': 'signalwire.patterns.proposal',
  'src/patterns/RequestList.ts': 'signalwire.patterns.request_list',
  'src/testing/CallSimulator.ts': 'signalwire.testing.call_simulator',
  'src/SwmlBuilder.ts': 'signalwire.core.swml_builder',
  'src/SWMLHandler.ts': 'signalwire.core.swml_handler',
  'src/SWMLService.ts': 'signalwire.core.swml_service',
  'src/TypeInference.ts': 'signalwire.core.agent.tools.type_inference',
  'src/capabilities.ts': 'signalwire.core.capabilities',
  'src/PostPrompt.ts': 'signalwire.core.post_prompt',
  'src/WebhookMiddleware.ts': 'signalwire.core.security.webhook_middleware',
  'src/WebhookValidator.ts': 'signalwire.core.security.webhook_validator',
  'src/WebService.ts': 'signalwire.web.web_service',
  'src/relay/Action.ts': 'signalwire.relay.call',
  'src/relay/Call.ts': 'signalwire.relay.call',
  'src/relay/Message.ts': 'signalwire.relay.message',
  'src/relay/RelayClient.ts': 'signalwire.relay.client',
  'src/relay/RelayError.ts': 'signalwire.relay.client',
  'src/relay/RelayEvent.ts': 'signalwire.relay.event',
  'src/rest/index.ts': 'signalwire.rest.client',
  'src/rest/HttpClient.ts': 'signalwire.rest._base',
  'src/rest/RestError.ts': 'signalwire.rest._base',
  // RequestOptions envelope (plan 4.2): the reference keeps it in its own module
  // signalwire/rest/_request_options.py; map the TS file so RequestOptions +
  // resolve/status_is_retryable compare 1:1 with the oracle.
  'src/rest/RequestOptions.ts': 'signalwire.rest._request_options',
  // Base resource classes — Python keeps these under signalwire.rest._base.
  'src/rest/base/BaseResource.ts': 'signalwire.rest._base',
  'src/rest/base/CrudResource.ts': 'signalwire.rest._base',
  'src/rest/base/CrudWithAddresses.ts': 'signalwire.rest._base',
  'src/rest/base/ReadResource.ts': 'signalwire.rest._base',
  // FabricResource / FabricResourcePUT are TS-intermediary CrudWithAddresses
  // subclasses (empty bodies → not enumerated); map alongside the other bases.
  'src/rest/base/FabricResource.ts': 'signalwire.rest._base',
  'src/skills/SkillBase.ts': 'signalwire.core.skill_base',
  'src/skills/SkillManager.ts': 'signalwire.core.skill_manager',
  'src/skills/SkillRegistry.ts': 'signalwire.skills.registry',
  'src/agents/BedrockAgent.ts': 'signalwire.agents.bedrock',
  'src/prefabs/ConciergeAgent.ts': 'signalwire.prefabs.concierge',
  'src/prefabs/FAQBotAgent.ts': 'signalwire.prefabs.faq_bot',
  'src/prefabs/InfoGathererAgent.ts': 'signalwire.prefabs.info_gatherer',
  'src/prefabs/ReceptionistAgent.ts': 'signalwire.prefabs.receptionist',
  // The operations module (signalwire.operations), one TS file per reference
  // module; its class names (Message, Messages, Change, Field) are shared with
  // RELAY and REST, so each file is pinned rather than found by class name.
  'src/operations/agent.ts': 'signalwire.operations.agent',
  'src/operations/appointments.ts': 'signalwire.operations.appointments',
  'src/operations/decimal.ts': 'signalwire.operations.money',
  'src/operations/index.ts': 'signalwire.operations',
  'src/operations/messages.ts': 'signalwire.operations.messages',
  'src/operations/model.ts': 'signalwire.operations.model',
  'src/operations/money.ts': 'signalwire.operations.money',
  'src/operations/outbound.ts': 'signalwire.operations.outbound',
  'src/operations/pack.ts': 'signalwire.operations.agent',
  'src/operations/payments.ts': 'signalwire.operations.payments',
  'src/operations/record.ts': 'signalwire.operations.record',
  'src/operations/wording.ts': 'signalwire.operations.wording',
  'src/operations/infobot/continuity.ts': 'signalwire.operations.infobot.continuity',
  'src/operations/infobot/index.ts': 'signalwire.operations.infobot',
  'src/operations/infobot/knowledge.ts': 'signalwire.operations.infobot.knowledge',
  'src/operations/infobot/legs.ts': 'signalwire.operations.infobot.legs',
  'src/operations/infobot/livecall.ts': 'signalwire.operations.infobot.livecall',
  'src/prefabs/FrontDeskAgent.ts': 'signalwire.prefabs.front_desk',
  'src/prefabs/PersonalAssistantAgent.ts': 'signalwire.prefabs.personal_assistant',
  'src/prefabs/SurveyAgent.ts': 'signalwire.prefabs.survey',
  'src/livewire/index.ts': 'signalwire.livewire',
  // Top-level barrel: ``src/index.ts`` exposes Python's package-level
  // free functions (``add_skill_directory``, ``register_skill``, etc.) as
  // ``signalwire.<name>`` rather than ``signalwire.index.<name>``.
  'src/index.ts': 'signalwire',
  // Skill files: TS uses src/skills/builtin/<name>.ts; Python uses
  // signalwire.skills.<name>.skill. Map each explicitly.
  'src/skills/builtin/api_ninjas_trivia.ts': 'signalwire.skills.api_ninjas_trivia.skill',
  'src/skills/builtin/ask_claude.ts': 'signalwire.skills.ask_claude.skill',
  'src/skills/builtin/claude_skills.ts': 'signalwire.skills.claude_skills.skill',
  'src/skills/builtin/custom_skills.ts': 'signalwire.skills.custom_skills.skill',
  'src/skills/builtin/datasphere.ts': 'signalwire.skills.datasphere.skill',
  'src/skills/builtin/datasphere_serverless.ts': 'signalwire.skills.datasphere_serverless.skill',
  'src/skills/builtin/datetime.ts': 'signalwire.skills.datetime.skill',
  'src/skills/builtin/google_maps.ts': 'signalwire.skills.google_maps.skill',
  'src/skills/builtin/info_gatherer.ts': 'signalwire.skills.info_gatherer.skill',
  'src/skills/builtin/joke.ts': 'signalwire.skills.joke.skill',
  'src/skills/builtin/math.ts': 'signalwire.skills.math.skill',
  'src/skills/builtin/mcp_gateway.ts': 'signalwire.skills.mcp_gateway.skill',
  'src/skills/builtin/native_vector_search.ts': 'signalwire.skills.native_vector_search.skill',
  'src/skills/builtin/play_background_file.ts': 'signalwire.skills.play_background_file.skill',
  'src/skills/builtin/spider.ts': 'signalwire.skills.spider.skill',
  'src/skills/builtin/swml_transfer.ts': 'signalwire.skills.swml_transfer.skill',
  'src/skills/builtin/weather_api.ts': 'signalwire.skills.weather_api.skill',
  'src/skills/builtin/web_search.ts': 'signalwire.skills.web_search.skill',
  'src/skills/builtin/wikipedia_search.ts': 'signalwire.skills.wikipedia_search.skill',
};

const CLASS_NAME_ALIASES: Record<string, string> = {
  SwaigFunction: 'SWAIGFunction',
  SwmlBuilder: 'SWMLBuilder',
  // Skill class casing aligned with Python reference
  McpGatewaySkill: 'MCPGatewaySkill',
  SwmlTransferSkill: 'SWMLTransferSkill',
  // REST error class — Python uses ``SignalWireRestError`` to disambiguate
  // from the standard library; TS shortens to ``RestError`` since it's
  // already namespaced under the rest module.
  RestError: 'SignalWireRestError',
  // Same rationale as RestError above, for the transport-failure subclass.
  RestTransportError: 'SignalWireRestTransportError',
};

/** Per-class canonical-module overrides (by post-alias class name). A TS file may
 *  host a class the Python reference places in a different module than the file's
 *  default TS_MODULE_ALIASES entry. Keyed by canonical class name. */
const CLASS_MODULE_OVERRIDES: Record<string, string> = {
  // SecurityConfig is defined in SWMLService.ts but the reference module is
  // signalwire.core.security_config.
  SecurityConfig: 'signalwire.core.security_config',
};

/** Method-name aliases keyed on the post-alias `${mod}.${Class}`. Kept in lock-step
 *  with enumerate-surface.ts METHOD_NAME_ALIASES so the two enumerators emit the
 *  same canonical member names (a name reconciled in surface must also be reconciled
 *  in signatures, else the drift gate sees a spurious missing-port/missing-reference). */
const METHOD_NAME_ALIASES: Record<string, Record<string, string>> = {
  'signalwire.relay.call.Call': { pass: 'pass_' },
  // Write: TS objects compare with equals() and print with toString(); the
  // reference's __eq__ and __repr__ (lock-step with enumerate-surface.ts).
  'signalwire.operations.model.Write': { equals: '__eq__', to_string: '__repr__' },
  // (AgentServer `log` → `logger` rename REMOVED 2026-07-25 — lock-step with
  // enumerate-surface.ts. The reference no longer records the per-instance `logger`
  // accessor; logging is a MODULE-LEVEL capability (ALLOWLIST_DISCIPLINE §8 owner
  // ruling). PER_INSTANCE_LOGGER_MEMBERS below drops the port's mirror.)
  // WebService.ssl_config accessor ≡ the reference's `security` accessor → rename.
  'signalwire.web.web_service.WebService': { ssl_config: 'security' },
  'signalwire.utils.schema_utils.SchemaUtils': {
    get_verb_names: 'get_all_verb_names',
    validate: 'validate_document',
  },
  // TS SkillManager uses camel names that project onto the reference's SkillManager
  // methods: listSkillKeys ≡ list_loaded_skills (returns the loaded-instance keys),
  // removeSkill ≡ unload_skill (cleanup + delete; TS is async). (Verified against
  // signalwire/core/skill_manager.py.)
  'signalwire.core.skill_manager.SkillManager': {
    list_skill_keys: 'list_loaded_skills',
    remove_skill: 'unload_skill',
  },
  // TS SkillRegistry.listSkills ≡ the reference's discover_skills (enumerate
  // available skill metadata); register ≡ register_skill (validate subclass +
  // SKILL_NAME + get_parameter_schema, then register). (signalwire/skills/registry.py.)
  'signalwire.skills.registry.SkillRegistry': {
    list_skills: 'discover_skills',
    register: 'register_skill',
  },
  // POM Section's `numberedBullets` is a WIRE KEY, recorded camelCase VERBATIM by the
  // reference oracle (it round-trips through the POM dict, `pom.py:345,361,371`).
  // `camelToSnake` at collection turns the identically-spelled TS field into
  // `numbered_bullets`; undo it. Lock-step with enumerate-surface.ts.
  'signalwire.pom.pom.Section': { numbered_bullets: 'numberedBullets' },
  // AIChatError / RelayError: the RAW, undecorated server message — the reference's
  // public `self.message` (`ai_chat/client.py:68`, `relay/client.py:1332`), set
  // alongside a DECORATED `super().__init__(...)`. In JS the `message` property is
  // owned by `Error` and holds that decorated string, so the undecorated value lives
  // under `serverMessage` and folds onto the reference's `message`. Same precedent as
  // java's `getServerMessage()`. Lock-step with enumerate-surface.ts.
  'signalwire.ai_chat.client.AIChatError': { server_message: 'message' },
  'signalwire.relay.client.RelayError': { server_message: 'message' },
  // AuthHandler: TS `readonly config: AuthConfig` is the reference's public
  // `self.security_config` (`core/auth_handler.py:63`) — one value object naming the
  // configured auth methods, passed whole at construction and readable back in both.
  // Matches CONSTRUCTION_PARAM_RENAMES for the same class, and enumerate-surface.ts.
  'signalwire.core.auth_handler.AuthHandler': { config: 'security_config' },
  // SWAIGFunction: TS `extraFields` is the reference's public `self.extra_swaig_fields`
  // (`core/swaig_function.py:108`) — the additional SWAIG-only fields merged verbatim
  // into the serialized definition (`:279`). TS shortens the name because the class is
  // already SWAIG-scoped; same slot, same wire effect. Recorded by the SIGNATURE oracle
  // only (the surface oracle does not carry it), so this rename lives here alone.
  'signalwire.core.swaig_function.SWAIGFunction': { extra_fields: 'extra_swaig_fields' },
};

// MIXIN_PROJECTIONS: TS flattens AgentBase mixins via TS class extends.
// Project the canonical Python-mixin methods onto their owning mixin module.
const MIXIN_PROJECTIONS: Record<string, [string, string[]]> = {
  AIConfigMixin: [
    'signalwire.core.mixins.ai_config_mixin',
    [
      'add_function_include',
      'add_hint',
      'add_hints',
      'add_internal_filler',
      'add_language',
      'add_mcp_server',
      'add_pattern_hint',
      'add_pronunciation',
      'enable_debug_events',
      'enable_mcp_server',
      'get_language_params',
      'set_function_includes',
      'set_global_data',
      'set_internal_fillers',
      'set_language_params',
      'set_languages',
      'set_multilingual',
      'set_default_voice',
      'set_agent_voice',
      'set_fallback_voice',
      'set_native_functions',
      'set_param',
      'set_params',
      'set_post_prompt_llm_params',
      'set_prompt_llm_params',
      'set_pronunciations',
      'set_semantic_gates',
      'set_unavailable_function_response',
      'update_global_data',
    ],
  ],
  PromptMixin: [
    'signalwire.core.mixins.prompt_mixin',
    [
      'define_contexts',
      'get_post_prompt',
      'get_prompt',
      'prompt_add_section',
      'prompt_add_subsection',
      'prompt_add_to_section',
      'prompt_has_section',
      'reset_contexts',
      'set_post_prompt',
      'set_prompt_pom',
      'set_prompt_text',
    ],
  ],
  // Python additionally extracted a ``PromptManager`` class that
  // PromptMixin delegates to. The user-facing surface is identical
  // (``agent.prompt_manager.X`` ≡ ``agent.X``). Project the same set
  // of AgentBase methods to PromptManager so the cross-language audit
  // treats both paths as covered. The TS source-side PromptManager
  // class has a slightly different method shape (``addSection`` etc.)
  // and is enumerated separately from PromptManager.ts; the projected
  // AgentBase methods are merged into the same module entry.
  PromptManager: [
    'signalwire.core.agent.prompt.manager',
    [
      'define_contexts',
      'get_contexts',
      'get_post_prompt',
      'get_prompt',
      'get_raw_prompt',
      'prompt_add_section',
      'prompt_add_subsection',
      'prompt_add_to_section',
      'prompt_has_section',
      'set_post_prompt',
      'set_prompt_pom',
      'set_prompt_text',
    ],
  ],
  SkillMixin: [
    'signalwire.core.mixins.skill_mixin',
    ['add_skill', 'has_skill', 'list_skills', 'remove_skill'],
  ],
  ToolMixin: [
    'signalwire.core.mixins.tool_mixin',
    [
      'add_tool_middleware',
      'define_native_tool',
      'define_tool',
      'on_function_call',
      'register_swaig_function',
      'set_nullable_optional_parameters',
      'set_tool_resend_dedupe',
    ],
  ],
  ToolRegistry: [
    'signalwire.core.agent.tools.registry',
    [
      'define_tool',
      'register_swaig_function',
      'has_function',
      'get_function',
      'get_all_functions',
      'remove_function',
    ],
  ],
  AuthMixin: [
    'signalwire.core.mixins.auth_mixin',
    ['validate_basic_auth', 'get_basic_auth_credentials'],
  ],
  WebMixin: [
    'signalwire.core.mixins.web_mixin',
    [
      'as_router',
      'enable_debug_routes',
      'get_app',
      'manual_set_proxy_url',
      'register_routing_callback',
      'run',
      'serve',
      'set_dynamic_config_callback',
      'add_per_call_config',
      'mount',
      'on_request',
      'on_swml_request',
    ],
  ],
  MCPServerMixin: ['signalwire.core.mixins.mcp_server_mixin', ['add_mcp_server']],
  StateMixin: ['signalwire.core.mixins.state_mixin', ['validate_tool_token']],
  // Python declares the default no-op `on_request` hook on BOTH WebMixin AND
  // SWMLService (the base). TS declares the single `onRequest` hook on AgentBase
  // (which extends SWMLService). Project it onto SWMLService too so the base-class
  // declaration is recorded (kept in lock-step with enumerate-surface.ts's
  // SWMLService.on_request projection).
  SWMLService: ['signalwire.core.swml_service', ['on_request']],
};

const SKIP_METHOD_NAMES = new Set([
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
]);

// Hand-written methods whose single trailing inline `options`/`opts`/`config`
// object collapses a Python method's exploded KEYWORD argument set. For these,
// unfold the object's members back to individual `keyword` params + a synthetic
// `**kwargs` tail so the port signature matches the reference positionally (see
// signatureFromMethod). Keyed by canonical `module.Class.method`. Only methods
// whose Python reference uses keyword-only params belong here — methods that take
// a SINGLE `dict` param (DataMap.foreach) or whose reference uses positional-or-
// keyword params (the `ts-options-object`-excused set) MUST NOT be listed.
// (Set the env var UNFOLD_ALL=1 to unfold every options-object method — a build
// aid for deriving this list; never used in CI.)
const GENERAL_OPTIONS_UNFOLD: Set<string> = new Set([
  // Context.add_step — Python keyword-only step config (task/bullets/criteria/…).
  'signalwire.core.contexts.Context.add_step',
  // AgentBase.mount — Python's prefix/name are keyword-only (`*, prefix, name`).
  'signalwire.core.agent_base.AgentBase.mount',
  // set_semantic_gates(enabled=None, timeout_ms=None, history=None) — keyword set.
  'signalwire.core.agent_base.AgentBase.set_semantic_gates',
  // apply_gate_fields(fields, function, *, definition=False) — keyword-only.
  'signalwire.core.semantic_gate.apply_gate_fields',
  // dialogue_turns — Python's roles/drop_echo are keyword-only.
  'signalwire.core.post_prompt.dialogue_turns',
  // The voice-agent toolkit (reference 3.8.0): keyword-only options.
  'signalwire.core.post_prompt.caller_turns',
  'signalwire.core.contexts.expected_answer',
  'signalwire.core.contexts.Step.set_expected_answer',
  'signalwire.patterns.proposal.Proposal.__init__',
  'signalwire.patterns.proposal.Proposal.propose',
  'signalwire.patterns.request_list.RequestList.__init__',
  'signalwire.speech.numbers.say_digits',
  'signalwire.speech.numbers.say_last_digits',
  'signalwire.speech.spelling.read_spelled',
  'signalwire.speech.spelling.spelling_variants',
  'signalwire.testing.call_simulator.CallSimulator.__init__',
  'signalwire.testing.call_simulator.RequestRecorder.__init__',
  'signalwire.testing.call_simulator.SimulatedCall.__init__',
  'signalwire.ai_chat.gateway.ChatGateway.prepare',
  'signalwire.ai_chat.handoff.HandoffRouter.register',
  // relay Call per-verb convenience methods — Python keyword-only args + **kwargs.
  // The operations module: keyword-only options, each options interface's
  // members in the reference's order.
  'signalwire.operations.agent.Operations.__init__',
  'signalwire.operations.agent.Operations.identify',
  'signalwire.operations.agent.Operations.lookup',
  'signalwire.operations.agent.Operations.offer',
  'signalwire.operations.agent.Operations.operation',
  'signalwire.operations.agent.Operations.phase',
  'signalwire.operations.agent.Operations.transfer_with',
  // ServiceAgent's own registration methods (the reference's e648d8d), the same
  // keyword-only options as Operations'
  'signalwire.operations.agent.ServiceAgent.lookup',
  'signalwire.operations.agent.ServiceAgent.offer',
  'signalwire.operations.agent.ServiceAgent.operation',
  'signalwire.operations.agent.ServiceAgent.phase',
  'signalwire.operations.appointments.Appointments.__init__',
  'signalwire.operations.infobot.continuity.Continuity.__init__',
  'signalwire.operations.infobot.continuity.build_seed',
  'signalwire.operations.infobot.knowledge.InfoBotKnowledge.add_rule',
  'signalwire.operations.infobot.knowledge.InfoBotKnowledge.use_search_service',
  'signalwire.operations.infobot.legs.LegStore.__init__',
  'signalwire.operations.infobot.legs.LegStore.set_store',
  'signalwire.operations.infobot.livecall.say_into_call',
  'signalwire.operations.messages.Messages.__init__',
  'signalwire.operations.model.Refuse.__init__',
  'signalwire.operations.outbound.Dialer.__init__',
  'signalwire.operations.outbound.calling_hours',
  'signalwire.operations.payments.Payments.__init__',
  'signalwire.relay.call.Call.ai',
  'signalwire.relay.call.Call.ai_hold',
  'signalwire.relay.call.Call.ai_message',
  'signalwire.relay.call.Call.ai_unhold',
  'signalwire.relay.call.Call.amazon_bedrock',
  'signalwire.relay.call.Call.bind_digit',
  'signalwire.relay.call.Call.collect',
  'signalwire.relay.call.Call.connect',
  'signalwire.relay.call.Call.detect',
  'signalwire.relay.call.Call.detect_answering_machine',
  'signalwire.relay.call.Call.detect_digit',
  'signalwire.relay.call.Call.detect_fax',
  'signalwire.relay.call.Call.echo',
  'signalwire.relay.call.Call.join_conference',
  'signalwire.relay.call.Call.join_room',
  'signalwire.relay.call.Call.live_translate',
  'signalwire.relay.call.Call.pay',
  'signalwire.relay.call.Call.play',
  'signalwire.relay.call.Call.play_and_collect',
  'signalwire.relay.call.Call.play_audio',
  'signalwire.relay.call.Call.play_ringtone',
  'signalwire.relay.call.Call.play_silence',
  'signalwire.relay.call.Call.play_tts',
  'signalwire.relay.call.Call.prompt_audio',
  'signalwire.relay.call.Call.prompt_tts',
  'signalwire.relay.call.Call.queue_enter',
  'signalwire.relay.call.Call.queue_leave',
  'signalwire.relay.call.Call.receive_fax',
  'signalwire.relay.call.Call.record',
  'signalwire.relay.call.Call.refer',
  'signalwire.relay.call.Call.send_fax',
  'signalwire.relay.call.Call.stream',
  'signalwire.relay.call.Call.tap',
  'signalwire.relay.call.Call.transcribe',
  'signalwire.relay.call.Call.user_event',
  'signalwire.relay.client.RelayClient.dial',
  'signalwire.relay.client.RelayClient.send_message',
]);
/**
 * Named TS types the reference records differently, keyed `<src subpath>:<Name>`.
 * A function-type alias the reference also declares as a named alias is recorded
 * by that name (typeToString() would expand it to its callable), and a data-shape
 * interface the reference passes as a plain dict is recorded as that dict.
 */
/**
 * A REFERENCE_TYPE_FOLDS value for a data-shape interface the reference passes as
 * `dict[str, T]`: recorded as `dict<string,T>` when every field's type is T (or T
 * is any), else as the dict of a field's other type, so the drift shows.
 */
const recordShape = (valueType: string): string => `<record-shape:${valueType}>`;
const REFERENCE_TYPE_FOLDS: Record<string, string> = {
  // tool_middleware.py: `ToolMiddleware = Callable[...]`, `CallNext = Callable[...]`
  'ToolMiddleware:ToolMiddleware': 'class:signalwire.core.tool_middleware.ToolMiddleware',
  'ToolMiddleware:CallNext': 'class:signalwire.core.tool_middleware.CallNext',
  // AgentBase.on_ai_event(handler: Callable[..., Any])
  'AgentBase:AiEventHandler': 'callable<list<any>,any>',
  // CallSimulator(gates: GateCallback | None)
  'testing/CallSimulator:GateCallback': 'class:signalwire.testing.call_simulator.GateCallback',
  // speech_finals()/SpeechLog.finals() return list[dict[str, Any]], and
  // RequestList.pending()/as_text() list[dict[str, str]]: a data-shape interface
  // is recorded as the dict of its fields' type (RECORD_SHAPE)
  'AiEvents:SpeechFinal': recordShape('any'),
  'patterns/RequestList:NotedRequest': recordShape('string'),
  // The operations module's type aliases, which the oracle records nominally
  // (`Turn = dict[str, Any]` is `class:...Turn`), and its `Callable[..., Any]`
  // callbacks, which the port types precisely.
  'operations/infobot/continuity:Turn': 'class:signalwire.operations.infobot.continuity.Turn',
  'operations/infobot/legs:Leg': 'class:signalwire.operations.infobot.legs.Leg',
  'operations/infobot/knowledge:Result': 'class:signalwire.operations.infobot.knowledge.Result',
  'operations/outbound:Check': 'class:signalwire.operations.outbound.Check',
  'operations/agent:TransferFunction': 'callable<list<any>,any>',
  'operations/agent:WriteFunction': 'callable<list<any>,any>',
  'operations/agent:OperationsHandler': 'callable<list<any>,any>',
  'operations/agent:FindFunction': 'callable<list<any>,any>',
  'operations/agent:LoadFunction': 'callable<list<any>,any>',
  'operations/agent:DescribeFunction': 'callable<list<any>,any>',
  'operations/agent:PrefillFunction': 'callable<list<any>,any>',
};
const UNFOLD_ALL = process.env.UNFOLD_ALL === '1';

/** Where the reference annotates a sync-or-async result as `T | Awaitable[T]`, so
 *  the port's `T | Promise<T>` is recorded with the same Awaitable arm. */
const AWAITABLE_UNION_CTX: readonly string[] = [
  // InfoBotKnowledge(search: Callable[[str], list[Result] | Awaitable[list[Result]]] | None)
  'signalwire.operations.infobot.knowledge.InfoBotKnowledge.__init__',
];

/**
 * An options object the reference spreads into named parameters that aren't all
 * keyword-only: a dataclass's positional-or-keyword fields, or a positional
 * first one (`ServiceAgent(name, *, role)`). `param` is the TS parameter to
 * unfold (any name), `members` its properties in the reference's order
 * (inherited ones included, read through the checker), the first `positional`
 * of them positional. `varargs` names a list parameter that is the reference's
 * `*name` (a TS rest parameter can't be followed by options). Keyed by ctx.
 */
interface OptionsUnfoldSpec {
  param?: string;
  members?: readonly string[];
  positional?: number;
  varargs?: readonly string[];
  /** True when the bag's other members are the reference's `**kwargs` (passed on); else any member not listed fails. */
  open?: boolean;
}
const OPTIONS_UNFOLD_SPEC: Record<string, OptionsUnfoldSpec> = {
  // status_callback_params(status_url, status_events=None, *, allow_variables=False)
  'signalwire.core._status_callback.status_callback_params': {
    param: 'opts',
    members: ['allowVariables'],
    positional: 0,
  },
  'signalwire.operations.agent.ServiceAgent.__init__': {
    param: 'opts',
    // The agent's and Operations' options, passed on as the reference's **kwargs
    open: true,
    members: ['name', 'role'],
    positional: 1,
  },
  'signalwire.prefabs.front_desk.FrontDeskAgent.__init__': {
    param: 'opts',
    // The agent's and Operations' options, passed on as the reference's **kwargs
    open: true,
    members: [
      'name',
      'role',
      'departments',
      'appointments',
      'messages',
      'knowledge',
      'callerId',
      'deskWording',
    ],
    positional: 1,
  },
  'signalwire.prefabs.personal_assistant.PersonalAssistantAgent.__init__': {
    param: 'opts',
    // The agent's and Operations' options, passed on as the reference's **kwargs
    open: true,
    members: [
      'name',
      'role',
      'owner',
      'reach',
      'available',
      'messages',
      'appointments',
      'knowledge',
      'callerId',
      'ringSeconds',
      'answerSeconds',
      'whisperVoice',
      'whisperLanguage',
      'acceptKey',
      'tool',
      'assistantWording',
    ],
    positional: 1,
  },
  'signalwire.operations.infobot.knowledge.InfoBotKnowledge.__init__': {
    param: 'opts',
    members: [
      'search',
      'tool',
      'description',
      'resultLimit',
      'grounding',
      'contact',
      'contactTool',
      'contactFields',
      'contactAnyOf',
      'wording',
      'context',
      'step',
    ],
    positional: 1,
  },
  // Dataclasses: every field positional-or-keyword
  'signalwire.operations.model.Change.__init__': {
    param: 'opts',
    members: [
      'readBack',
      'touches',
      'writes',
      'money',
      'currency',
      'done',
      'after',
      'afterWhy',
      'then',
    ],
    positional: 9,
  },
  'signalwire.operations.model.Field.__init__': {
    param: 'opts',
    members: ['required', 'ask'],
    positional: 2,
  },
  'signalwire.operations.messages.Message.__init__': {
    param: 'fields',
    members: ['text', 'name', 'number', 'to', 'callId', 'accountId'],
    positional: 6,
  },
  'signalwire.operations.payments.PaymentResult.__init__': {
    param: 'fields',
    members: ['result', 'amount', 'currency', 'description', 'payingFor', 'details'],
    positional: 6,
  },
  // offer(*tools, before_identity=..., steps=...): the tools list is the *tools
  'signalwire.operations.agent.Operations.offer': { varargs: ['tools'] },
  'signalwire.operations.agent.ServiceAgent.offer': { varargs: ['tools'] },
};

/**
 * The members of an options object's type: an inline type literal's, or a named
 * interface's (`opts: ProposalOptions`), so an exported options interface unfolds
 * the same as the literal it names. Null for any other type.
 */
function optionsObjectMembers(
  node: ts.TypeNode,
  checker: ts.TypeChecker,
): readonly ts.TypeElement[] | null {
  if (ts.isTypeLiteralNode(node)) return node.members;
  if (!ts.isTypeReferenceNode(node) || node.typeArguments) return null;
  let sym = checker.getSymbolAtLocation(node.typeName);
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  const decl = sym?.declarations?.[0];
  if (decl && ts.isInterfaceDeclaration(decl) && !decl.heritageClauses) return decl.members;
  if (decl && ts.isTypeAliasDeclaration(decl) && ts.isTypeLiteralNode(decl.type)) {
    return decl.type.members;
  }
  return null;
}

// Hand-written methods whose Python reference is a PURE ``**kwargs``/``**params``
// passthrough — ``def m(self, **params: Any)`` with NO exploded keyword set. The
// port expresses that single variadic tail as ONE required positional
// ``Record<string, unknown>`` bag (``m(params: Record<string, unknown>)``). The
// Python signature oracle STRIPS a trailing ``**kwargs``/``**params`` (porting-sdk
// #58), recording the reference as just ``[self]``; the port's required bag then
// reads as a param-count-mismatch. This is pure idiom — the bag IS the ``**kwargs``
// tail — so classify that single trailing dict param as an OPTIONAL ``var_keyword``
// (matching the reference's stripped tail: the diff excuses a trailing optional
// var_keyword). Only methods whose reference is ``**kwargs``-ONLY belong here — a
// method that takes a genuine single ``dict`` domain param (DataMap.foreach) or that
// explodes into a keyword set (use GENERAL_OPTIONS_UNFOLD) MUST NOT be listed.
// Keyed by the ctx used at ENUMERATION time (source class), which for the two
// mixin-projected setters is the AgentBase class where they are physically
// declared (the mixin projection copies that computed signature into the
// AIConfigMixin module afterward). build_config is declared on SWMLVerbHandler
// directly, so its ctx is the swml_handler one.
const KWARGS_TAIL_ONLY: Set<string> = new Set([
  // AgentBase LLM-param setters — Python `def set_*_llm_params(self, **params)`.
  'signalwire.core.agent_base.AgentBase.set_prompt_llm_params',
  'signalwire.core.agent_base.AgentBase.set_post_prompt_llm_params',
  // SWMLVerbHandler base contract — Python `def build_config(self, **kwargs)`.
  'signalwire.core.swml_handler.SWMLVerbHandler.build_config',
  // REST base read verbs — Python `def list/paginate/list_addresses(self, *,
  // request_options=None, **params)`: the query params are the `**params`
  // variadic (oracle-stripped), so the port's trailing `params?: QueryParams`
  // dict is the var_keyword tail. (`request_options` is hoisted before it by
  // hoistRequestOptionsBeforeVarKeyword so it aligns with the reference.)
  'signalwire.rest._base.ReadResource.list',
  'signalwire.rest._base.ReadResource.paginate',
  // ServiceAgent.identify(self, **kwargs) passes them on to Operations.identify:
  // the port's options object is that tail.
  'signalwire.operations.agent.ServiceAgent.identify',
  'signalwire.rest._base.CrudWithAddresses.list_addresses',
]);

// TS `static` factory methods that mirror a Python `@classmethod` (whose first
// param is `cls`). The enumerator emits a leading `cls` receiver for these so the
// arity + receiver line up with the reference (the diff treats `self` ≡ `cls`).
// Keyed by native (camelCase) method name — these names are unambiguously
// classmethod-style instance factories in this SDK.
const CLASSMETHOD_STATIC_METHODS = new Set(['fromPayload', 'fromSections']);

// Free-function name overrides — for cases where the Python canonical
// name doesn't follow snake_case. Python's top-level
// ``signalwire.RestClient`` is a factory function but uses PascalCase
// (it mirrors the class name). The TS source side names the function
// ``restClient`` to avoid shadowing the class export; we project it
// onto the canonical Python name here.
const FREE_FN_NAME_OVERRIDES: Record<string, string> = {
  rest_client: 'RestClient',
};

// Per-symbol module overrides for free functions. ``src/SecurityUtils.ts`` is a
// single TS file whose exports map to TWO canonical Python modules: the three
// credential-hygiene helpers were extracted into Python's
// ``signalwire.core.security.security_utils`` (modeled on TS's SecurityUtils),
// while the rest (safeAssign, isPrivateIp, validateUrl, …) remain TS port-only
// helpers parked under ``signalwire.utils`` (see PORT_ADDITIONS.md). A file-level
// TS_MODULE_ALIASES entry can't split one file across two modules, so route the
// three by canonical (snake_case) name here. Keyed by the projected free-fn name.
const FREE_FN_MODULE_OVERRIDES: Record<string, string> = {
  filter_sensitive_headers: 'signalwire.core.security.security_utils',
  redact_url: 'signalwire.core.security.security_utils',
  is_valid_hostname: 'signalwire.core.security.security_utils',
  // ``validateUrl`` is the port of Python's url_validator.validate_url — route it
  // to that canonical module (kept in sync with enumerate-surface.ts).
  validate_url: 'signalwire.utils.url_validator',
};

/** ── Logging idiom fold — lock-step with enumerate-surface.ts ─────────────────
 *  Owner ruling 2026-07-24 (ALLOWLIST_DISCIPLINE §8): logging is a MODULE-LEVEL
 *  capability; the contract is the five free functions the reference records in
 *  `signalwire.core.logging_config`. See the long rationale block in
 *  enumerate-surface.ts. The three tables must stay identical across both
 *  enumerators, else the drift gate sees a spurious missing-port/missing-ref. */
const LOGGING_CONFIG_MOD = 'signalwire.core.logging_config';

/** Port-only `logging_config` CLASS → the reference free function whose capability
 *  it expresses. `Logger` is the object `get_logger()` returns; Python's is
 *  structlog's BoundLogger, a third-party type the oracle does not enumerate. */
const LOGGING_CLASS_FOLDS: Record<string, string> = { Logger: 'get_logger' };

/** Port-only `logging_config` FREE FUNCTION → reference free function. The
 *  set_global_* / suppressAllLogs setters are the per-knob split of exactly the
 *  state Python's env-driven `configure_logging()` sets (§7 typed-split row). */
const LOGGING_FUNCTION_FOLDS: Record<string, string> = {
  set_global_log_level: 'configure_logging',
  set_global_log_format: 'configure_logging',
  set_global_log_color: 'configure_logging',
  set_global_log_stream: 'configure_logging',
  suppress_all_logs: 'configure_logging',
};

/** Per-instance logger members dropped on BOTH sides — the reference removed them
 *  as a marked, curated exclusion, so the port's mirror goes too (neither an
 *  addition nor an omission). Key: `${mod}.${Class}`.
 *
 *  The drop is per-member GUARDED on the signature oracle: as of 2026-07-25 the
 *  surface oracle had dropped all five while the signature oracle still recorded
 *  them, so on THIS side only `AIChatClient.logger` (never recorded) actually
 *  drops today. The table is complete and self-activating — each entry starts
 *  folding the moment the signature oracle stops recording it, with no edit here. */
const PER_INSTANCE_LOGGER_MEMBERS: Record<string, string[]> = {
  'signalwire.agent_server.AgentServer': ['logger', 'log'],
  'signalwire.core.skill_base.SkillBase': ['logger', 'log'],
  'signalwire.core.skill_manager.SkillManager': ['logger', 'log'],
  'signalwire.skills.registry.SkillRegistry': ['logger', 'log'],
  // NOTE deliberately NOT `signalwire.ai_chat.client.AIChatClient` — see the same
  // note in enumerate-surface.ts. `AIChatClient.log` takes `conversation_id` and
  // returns `ChatLog` (chat-history retrieval), a real capability recorded by BOTH
  // oracles; only the per-instance LOGGER attribute was excluded. The porting-sdk
  // exclusion keys on return type + zero-arity precisely so a name match cannot
  // delete it. Removed 2026-07-25.
};

/** Reference free functions + class members, loaded from the SIGNATURE oracle
 *  (`python_signatures.json`) so every fold below is GUARDED on its target
 *  actually existing in the oracle THIS enumerator's gate compares against — a
 *  rename fails loud instead of silently dropping the port symbol.
 *
 *  ⚠️ Deliberately NOT `python_surface.json`: the two oracles can disagree
 *  mid-rollout (measured 2026-07-25 — the surface oracle had already dropped the
 *  per-instance `logger` members while the signature oracle still recorded them).
 *  Guarding the signature emission on the surface oracle would drop a member the
 *  signature gate still demands → `missing-port`. Each enumerator guards on its
 *  own gate's authority. Empty maps if the oracle is absent (fold no-ops). */
function loadReferenceSignatureIndex(): {
  refFunctions: Map<string, Set<string>>;
  refMembers: Map<string, Set<string>>;
} {
  const refFunctions = new Map<string, Set<string>>();
  const refMembers = new Map<string, Set<string>>();
  const refPath = path.join(PSDK, 'python_signatures.json');
  if (!fs.existsSync(refPath)) return { refFunctions, refMembers };
  let data: {
    modules?: Record<
      string,
      {
        classes?: Record<string, { methods?: Record<string, unknown> }>;
        functions?: Record<string, unknown>;
      }
    >;
  };
  try {
    data = JSON.parse(fs.readFileSync(refPath, 'utf-8'));
  } catch {
    return { refFunctions, refMembers };
  }
  for (const [mod, entry] of Object.entries(data.modules ?? {})) {
    refFunctions.set(mod, new Set(Object.keys(entry.functions ?? {})));
    for (const [cls, clsEntry] of Object.entries(entry.classes ?? {})) {
      refMembers.set(`${mod}.${cls}`, new Set(Object.keys(clsEntry.methods ?? {})));
    }
  }
  return { refFunctions, refMembers };
}

// Per-symbol free-function PARAM-shape overrides (teach-the-checker, scoped to a
// single symbol — does NOT relax the comparison globally).
//
// ``restClient`` (TS) is intentionally idiomatic: it declares a single, fully
// typed ``opts?: ClientOptions`` parameter (real compile-time safety on the
// credentials), while still accepting the legacy ``restClient([], {...})`` shape
// at runtime for back-compat. The Python reference factory is the untyped
// ``RestClient(*args, **kwargs)``. The drift comparator already treats Python's
// ``*args`` ≡ a port positional ``list<*>`` and ``**kwargs`` ≡ a port positional
// ``dict<string,*>`` (see diff_port_signatures.compare_param). We therefore emit
// THIS one symbol's audited signature in that Python-compatible variadic shape,
// keeping the public TS signature clean while the audit sees the equivalence.
// The actual exported function's runtime contract still accepts both forms.
const FREE_FN_PARAM_OVERRIDES: Record<string, CanonicalParam[]> = {
  // projected (Python-canonical) name -> audited param list
  RestClient: [
    { name: 'args', kind: 'positional', type: 'list<any>', required: false },
    { name: 'kwargs', kind: 'positional', type: 'dict<string,any>', required: false },
  ],
  // `webhook_middleware.validate` — the decomposed cross-port webhook-validation
  // decision core. Python declares `signing_key` keyword-only (`def validate(
  // method, url, headers, body, *, signing_key)`); TS spells it as a plain
  // trailing string param (JS has no keyword-only affordance for a positional
  // function). Record the audited shape with `signing_key` as `kind: 'keyword'`
  // so the kind matches the reference — the same teach-the-checker projection
  // used for `RestClient`, scoped to this one symbol. Types are the port's real
  // ones (Record<string,string> → dict<string,string>; the number status →
  // int under numeric-monotype); only the kind is projected.
  validate: [
    { name: 'method', kind: 'positional', type: 'string', required: true },
    { name: 'url', kind: 'positional', type: 'string', required: true },
    { name: 'headers', kind: 'positional', type: 'dict<string,string>', required: true },
    { name: 'body', kind: 'positional', type: 'string', required: true },
    { name: 'signing_key', kind: 'keyword', type: 'string', required: true },
  ],
};

// ── AI-Chat surface fold (signalwire.ai_chat.client) ────────────────────────
//
// The reference oracle (porting-sdk @ ai-chat-client) enumerates the AI-Chat
// client under signalwire.ai_chat.client. The TS port expresses the same wire
// client with idiomatic named option OBJECTS (AIChatClientOptions / ChatOptions
// / CreateConversationOptions) instead of Python's exploded keyword arguments,
// and its response models are `interface`s (structural records) rather than
// dataclasses. These are pure idiom (AGENT_RULES §2) — the emitted JSON-RPC wire
// body is proven byte-identical by the AI-CHAT behavioral gate — so they are
// reconciled by EMISSION, matching the .NET port's fold (which reached ZERO
// ai_chat allow-list entries). Three reconciliations, all scoped to this one
// module so nothing else is touched (applied in a post-collection pass in main):
//
//   1. SPLICE the canonical oracle signature for the option-object methods
//      (__init__ / chat / create_conversation): reflection sees the collapsed
//      `options` object; the oracle records the flat kwargs. The client's fetch
//      injection seam (`fetchImpl`) maps onto the reference `session` param (the
//      aiohttp.ClientSession injection seam) — the .NET port mapped HttpClient
//      onto it the same way, splicing the oracle type verbatim. summarize / end /
//      delete / log already line up positionally and are left as enumerated.
//   2. DROP the 5 typed error subclasses' `__init__`: each only forwards to
//      `super(code, message)` (a JS/CLR language-required override), so griffe
//      records no OWN `__init__` on the reference subclasses — they inherit
//      AIChatError.__init__. AIChatError.__init__ itself is kept (it matches).
//   3. SYNTHESIZE the dataclass auto-`__init__` for the three response models
//      (ConversationInfo / ChatResponse / ChatLog), which are TS interfaces (not
//      walked as classes). Their fields ARE the Python dataclass ctor params.
//
// Param kinds mirror the oracle's positional-or-keyword recording (`positional`);
// the diff folds a reference `positional` onto a port `keyword`, and the option
// fields are wire-neutral either way. Keyed by canonical `module.Class.method` /
// class name — auditable and contained.
const AICHAT_MODULE = 'signalwire.ai_chat.client';

const AICHAT_METHOD_PARAM_OVERRIDES: Record<string, CanonicalParam[]> = {
  // AIChatClient.__init__ — reference (project, token, space, url). The oracle
  // dropped the Python-only `session: aiohttp.ClientSession` DI seam (porting-sdk
  // @ ai-chat-client), so the TS constructor's four credential/URL options line up
  // 1:1 with the reference and NO extra param remains to splice.
  'signalwire.ai_chat.client.AIChatClient.__init__': [
    { name: 'self', kind: 'self' },
    {
      name: 'project',
      kind: 'positional',
      type: 'optional<string>',
      required: false,
      default: null,
    },
    { name: 'token', kind: 'positional', type: 'optional<string>', required: false, default: null },
    { name: 'space', kind: 'positional', type: 'optional<string>', required: false, default: null },
    { name: 'url', kind: 'positional', type: 'optional<string>', required: false, default: null },
  ],
  // AIChatClient.chat — reference (conversation_id, message, role, config_url,
  // user_metadata, timeout, reinit). role/config_url/user_metadata/timeout/reinit
  // are the ChatOptions fields; the TS client sends timeout as `conversation_timeout`
  // and reinit as `reinit` on the auto-create, matching the reference wire.
  'signalwire.ai_chat.client.AIChatClient.chat': [
    { name: 'self', kind: 'self' },
    { name: 'conversation_id', kind: 'positional', type: 'string', required: true },
    { name: 'message', kind: 'positional', type: 'string', required: true },
    { name: 'role', kind: 'positional', type: 'string', required: false, default: 'user' },
    {
      name: 'config_url',
      kind: 'positional',
      type: 'optional<string>',
      required: false,
      default: null,
    },
    {
      name: 'user_metadata',
      kind: 'positional',
      type: 'optional<dict<string,any>>',
      required: false,
      default: null,
    },
    {
      name: 'timeout',
      kind: 'positional',
      type: 'optional<int>',
      required: false,
      default: null,
    },
    { name: 'reinit', kind: 'positional', type: 'bool', required: false, default: false },
  ],
  // AIChatClient.create_conversation — reference (conversation_id, config_url,
  // user_message, timeout, user_metadata, reinit); the CreateConversationOptions
  // fields unfold back into the flat kwargs.
  'signalwire.ai_chat.client.AIChatClient.create_conversation': [
    { name: 'self', kind: 'self' },
    { name: 'conversation_id', kind: 'positional', type: 'string', required: true },
    { name: 'config_url', kind: 'positional', type: 'string', required: true },
    {
      name: 'user_message',
      kind: 'positional',
      type: 'optional<string>',
      required: false,
      default: null,
    },
    { name: 'timeout', kind: 'positional', type: 'optional<int>', required: false, default: null },
    {
      name: 'user_metadata',
      kind: 'positional',
      type: 'optional<dict<string,any>>',
      required: false,
      default: null,
    },
    { name: 'reinit', kind: 'positional', type: 'bool', required: false, default: false },
  ],
};

// Error subclasses whose `__init__` is a super()-forwarding language override —
// dropped so they inherit AIChatError.__init__ like the reference (griffe records
// no own __init__ on them). AIChatError itself keeps its __init__.
const AICHAT_SUBCLASS_DROP_INIT: Set<string> = new Set([
  'AuthenticationError',
  'ConversationNotFoundError',
  'RateLimitError',
  'ChatInProgressError',
  'SummaryError',
]);

// Response-model interfaces → their synthesized dataclass auto-`__init__` params
// (the Python @dataclass ctor). Emitted as classes carrying only __init__,
// mirroring the reference dataclasses' signature surface.
const AICHAT_RESPONSE_MODEL_INIT: Record<string, CanonicalParam[]> = {
  ConversationInfo: [
    { name: 'self', kind: 'self' },
    { name: 'id', kind: 'positional', type: 'string', required: true },
    { name: 'status', kind: 'positional', type: 'string', required: true },
    {
      name: 'initial_message',
      kind: 'positional',
      type: 'optional<string>',
      required: false,
      default: null,
    },
  ],
  ChatResponse: [
    { name: 'self', kind: 'self' },
    { name: 'text', kind: 'positional', type: 'string', required: true },
    { name: 'conversation_id', kind: 'positional', type: 'string', required: true },
    {
      name: 'user_event',
      kind: 'positional',
      type: 'optional<dict<string,any>>',
      required: false,
      default: null,
    },
  ],
  ChatLog: [
    { name: 'self', kind: 'self' },
    {
      name: 'messages',
      kind: 'positional',
      type: 'list<dict<string,any>>',
      required: false,
      default: 'list()',
    },
    {
      name: 'call_timeline',
      kind: 'positional',
      type: 'list<dict<string,any>>',
      required: false,
      default: 'list()',
    },
  ],
};

function camelToSnake(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

function fallbackModuleName(fileRelPath: string): string {
  let rel = fileRelPath.replace(/^src\//, '').replace(/\.ts$/, '');
  // Generated REST modules follow the Python file-naming idiom in the oracle:
  // ``video.resources.generated`` ≡ ``video_resources_generated`` and
  // ``video.types.generated`` ≡ ``video_types_generated`` (dotted TS filename →
  // underscored Python module). Fold the trailing ``.resources.generated`` /
  // ``.types.generated`` to one underscored segment so the class module path
  // lines up with the reference oracle (e.g.
  // signalwire.rest.namespaces.video_resources_generated).
  rel = rel.replace(/\.resources\.generated$/, '_resources_generated');
  rel = rel.replace(/\.types\.generated$/, '_types_generated');
  const parts = rel.split('/').map((p) => camelToSnake(p).replace(/-/g, '_'));
  return ['signalwire', ...parts].join('.');
}

// ---------------------------------------------------------------------------
// Type translation
// ---------------------------------------------------------------------------

class TypeTranslationError extends Error {
  constructor(
    public readonly context: string,
    message: string,
  ) {
    super(`${context}: ${message}`);
  }
}

function loadAliases(): Record<string, string> {
  const raw = fs.readFileSync(path.join(PSDK, 'type_aliases.yaml'), 'utf-8');
  const doc = yaml.load(raw) as { aliases: { typescript: Record<string, string> } };
  return doc.aliases.typescript;
}

/** Build `${mod}.${class}` → Set<member> of the reference's ZERO-ARG ACCESSOR
 *  members (a `@dataclass` public field surfaces in the oracle as a `(self)→T`
 *  accessor). Used to gate the emission of primitive-typed data fields (relay
 *  Event structs, RequestOptions scalar fields): the AST walk only projects
 *  class-typed composition fields, so a plain `readonly callState: string` is
 *  emitted only where the reference declares that dataclass field accessor —
 *  never a port-internal struct member. Empty map if the oracle is absent (the
 *  gate then no-ops; signatures never hard-depend on it). */
function loadReferenceFieldAccessors(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const refPath = path.join(PSDK, 'python_signatures.json');
  if (!fs.existsSync(refPath)) return out;
  let data: {
    modules?: Record<
      string,
      { classes?: Record<string, { methods?: Record<string, { params?: Array<unknown> }> }> }
    >;
  };
  try {
    data = JSON.parse(fs.readFileSync(refPath, 'utf-8'));
  } catch {
    return out;
  }
  for (const [mod, modEntry] of Object.entries(data.modules ?? {})) {
    for (const [cls, clsEntry] of Object.entries(modEntry.classes ?? {})) {
      const fields = new Set<string>();
      for (const [member, sig] of Object.entries(clsEntry.methods ?? {})) {
        if (member.startsWith('__')) continue;
        const params = sig.params ?? [];
        // A dataclass field accessor is exactly `(self)` — a single self param.
        if (params.length === 1) fields.add(member);
      }
      if (fields.size > 0) out.set(`${mod}.${cls}`, fields);
    }
  }
  return out;
}

/**
 * Translate a TypeScript type to canonical form. Uses the TypeChecker's
 * resolved type so that imported aliases, generics, etc. are normalized.
 *
 * Strategy:
 *   1. Get a stable string from the TypeChecker.
 *   2. Look up directly in aliases.
 *   3. If parameterized (Array<T>, Map<K,V>, Promise<T>, ...), unwrap
 *      and recurse.
 *   4. If union with `null`/`undefined`, treat as optional<T>.
 *   5. If a class/interface from the SDK, emit class:<canonical>.
 *   6. Otherwise fail loud.
 */
function translateType(
  type: ts.Type,
  checker: ts.TypeChecker,
  aliases: Record<string, string>,
  context: string,
): string {
  // Stringify for alias lookup. Use TypeFormatFlags.NoTruncation to keep the
  // full string. typeToString() returns the source form.
  const typeStr = checker.typeToString(
    type,
    undefined,
    ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType,
  );

  // Direct alias hit (covers string/number/boolean/Date/etc.)
  if (aliases[typeStr] !== undefined) return aliases[typeStr];

  // Spec-generated type aliases: record by NAME, do not expand. A generated
  // alias like `CallResponse = CallLeg | FabricDeviceLeg` (in a *.types.generated
  // file) is the same contract the Python reference records as the alias name
  // `class:...CallResponse` — Python's griffe enumerator keeps the alias name
  // rather than inlining it. typeToString() would otherwise expand this alias to
  // its union, producing `union<...CallLeg,...FabricDeviceLeg>` and a spurious
  // drift vs Python's `class:...CallResponse`. Emit `class:<AliasName>` so both
  // ports record the same leaf token. (The diff checker normalizes both
  // ports' generated-type refs by leaf name.)
  const aliasSym = type.aliasSymbol;
  if (aliasSym) {
    const decl = aliasSym.declarations?.[0];
    const srcFile = decl?.getSourceFile().fileName ?? '';
    // A generated-payload alias (e.g. `SWMLVar = string`, `AIPostPrompt =
    // AIPostPromptPom | AIPostPromptText`, `CondParams = …` in
    // swml_verbs_generated.ts) is, like the *.types.generated aliases, the same
    // contract the Python (griffe) reference records BY NAME (`class:…SWMLVar`)
    // rather than inlining to its primitive/union. The gen-payload filenames carry
    // no `.generated.` infix (`swml_verbs_generated.ts`), so match them explicitly
    // so their alias names survive (the diff folds the module to gen-payload and
    // compares by leaf name).
    if (
      srcFile.includes('.types.generated') ||
      srcFile.includes('.generated.') ||
      GEN_PAYLOAD_FILE_MARKERS.some((mk) => srcFile.includes(mk))
    ) {
      // Emit the FULLY-QUALIFIED generated-module path (mirrors how a $ref-backed
      // generated type is recorded, e.g.
      // `class:signalwire.rest.namespaces.relay_rest.types.generated.AddressResponse`)
      // so the diff checker's generated-type leaf-name normalization matches it
      // against Python's `class:...<gen-module>.<AliasName>`. A bare
      // `class:CallResponse` would lack the gen-module marker and not normalize.
      // Derive the dotted module path from the source file under src/.
      const sub = srcSubpath(srcFile);
      const modPath = sub ? sub.replace(/\//g, '.') : 'rest.namespaces';
      return `class:signalwire.${modPath}.${aliasSym.getName()}`;
    }
  }

  // Named TS types recorded as the reference records them (REFERENCE_TYPE_FOLDS).
  {
    const foldSym = type.aliasSymbol ?? type.getSymbol();
    const foldFile = foldSym?.declarations?.[0]?.getSourceFile().fileName;
    if (foldSym && foldFile) {
      const folded = REFERENCE_TYPE_FOLDS[`${srcSubpath(foldFile)}:${foldSym.getName()}`];
      const shape = folded?.match(/^<record-shape:(.+)>$/);
      if (shape) {
        const expected = shape[1]!;
        if (expected === 'any') return 'dict<string,any>';
        // The fields' types, so a field that changes type still shows as drift
        const fieldTypes = [
          ...new Set(
            checker
              .getPropertiesOfType(type)
              .map((p) =>
                translateType(
                  checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration ?? p.declarations![0]!),
                  checker,
                  aliases,
                  `${context}.${p.getName()}`,
                ),
              ),
          ),
        ].sort();
        // A field of another type is recorded as that type (a union holding the
        // expected one would still compare equal), so the drift shows
        const other = fieldTypes.find((t) => t !== expected);
        return `dict<string,${other ?? expected}>`;
      }
      if (folded !== undefined) return folded;
    }
  }

  // Stripped flags
  if (type.flags & ts.TypeFlags.String) return 'string';
  if (type.flags & ts.TypeFlags.Number) return 'float';
  if (type.flags & ts.TypeFlags.Boolean) return 'bool';
  if (type.flags & ts.TypeFlags.BigInt) return 'int';
  if (type.flags & ts.TypeFlags.Void) return 'void';
  if (type.flags & ts.TypeFlags.Undefined) return 'void';
  if (type.flags & ts.TypeFlags.Null) return 'void';
  if (type.flags & ts.TypeFlags.Any) return 'any';
  if (type.flags & ts.TypeFlags.Unknown) return 'any';
  if (type.flags & ts.TypeFlags.Never) return 'any';
  // String / number / boolean literal types (e.g. ``'debug' | 'info'``)
  if (type.flags & ts.TypeFlags.StringLiteral) return 'string';
  if (type.flags & ts.TypeFlags.NumberLiteral) return 'float';
  if (type.flags & ts.TypeFlags.BooleanLiteral) return 'bool';
  // Generic type parameter (T, U, ...). Python doesn't carry generic
  // type variables in signatures. One with a default resolves to it, the
  // type a caller who doesn't choose gets (AgentServer<T = AgentBase>
  // hosts AgentBase, as the reference annotates); others resolve to `any`.
  if (type.flags & ts.TypeFlags.TypeParameter) {
    const decl = type.symbol?.declarations?.find(ts.isTypeParameterDeclaration);
    if (decl?.default) {
      return translateType(checker.getTypeFromTypeNode(decl.default), checker, aliases, context);
    }
    return 'any';
  }
  // ``this`` types — fluent-API returns. Resolve to a class reference for
  // the owning declaration.
  if ((type as any).flags & 0x100000000 || typeStr === 'this') {
    // Fall through to symbol-based class:<canonical> below.
  }

  // Union: T | null | undefined → optional<T>; multi-element non-nullable
  // unions → union<...>.
  if (type.isUnion()) {
    const filtered: ts.Type[] = [];
    let hasNullish = false;
    for (const t of type.types) {
      if (t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) {
        hasNullish = true;
      } else {
        filtered.push(t);
      }
    }
    // Closed-set-of-strings idiom: ``SkillName | (string & {})`` — i.e. a
    // string-literal union widened with the ``string & {}`` "keep the literal
    // autocomplete but still accept any string" trick. Structurally this is
    // just ``string`` (every value is assignable to/from string), and it
    // exists so a typo in a built-in name fails at compile time while the
    // parameter stays a bare string for parity with the Python reference.
    // Collapse it to ``string`` so the canonical signature matches Python's
    // ``str`` and drift stays zero. Detect: every arm is either a string
    // literal or an intersection that contains the ``string`` primitive.
    const isWidenedStringConstant = (t: ts.Type): boolean => {
      if (t.flags & ts.TypeFlags.StringLiteral) return true;
      if (t.flags & ts.TypeFlags.String) return true;
      if (t.isIntersection()) {
        return t.types.some((c) => (c.flags & ts.TypeFlags.String) !== 0);
      }
      return false;
    };
    const hasWidenedStringArm = filtered.some(
      (t) => (t.flags & ts.TypeFlags.String) !== 0 || t.isIntersection(),
    );
    if (filtered.length >= 2 && hasWidenedStringArm && filtered.every(isWidenedStringConstant)) {
      return hasNullish ? 'optional<string>' : 'string';
    }
    if (filtered.length === 0) return 'void';
    if (filtered.length === 1) {
      const inner = translateType(filtered[0], checker, aliases, context);
      return hasNullish ? `optional<${inner}>` : inner;
    }
    const parts = filtered.map((t) => translateType(t, checker, aliases, context));
    // `T | Promise<T>` (a result now or later) is the reference's
    // `T | Awaitable[T]`: the Promise arm, unwrapped to T above, is Awaitable
    filtered.forEach((t, i) => {
      // Only where the reference annotates it so (AWAITABLE_UNION_CTX): elsewhere
      // it types an async-or-not callback by its result alone
      if (!AWAITABLE_UNION_CTX.some((c) => context.startsWith(c))) return;
      if (t.getSymbol()?.getName() !== 'Promise' || parts[i] === 'void') return;
      if (
        parts.some(
          (other, j) =>
            j !== i && other === parts[i] && filtered[j]!.getSymbol()?.getName() !== 'Promise',
        )
      ) {
        parts[i] = 'class:Awaitable';
      }
    });
    const u = `union<${parts.join(',')}>`;
    return hasNullish ? `optional<${u}>` : u;
  }

  // Array (T[] / Array<T>): TypeChecker exposes via getTypeArguments
  // when the type has an `arrayElementType`-like shape. Easiest:
  // consult the symbol or use the typeStr regex.
  const symbol = type.getSymbol();
  const symbolName = symbol ? symbol.getName() : '';

  // Generic instantiations: Array<T>, ReadonlyArray<T>, Map<K,V>,
  // Record<K,V>, Promise<T>, ReturnType<...>, etc.
  const typeArgs = (type as any).typeArguments as ts.Type[] | undefined;
  if (typeArgs && typeArgs.length > 0) {
    if (symbolName === 'Array' || symbolName === 'ReadonlyArray') {
      return `list<${translateType(typeArgs[0], checker, aliases, context)}>`;
    }
    if (symbolName === 'Map' || symbolName === 'ReadonlyMap') {
      const k = translateType(typeArgs[0], checker, aliases, context);
      const v = translateType(typeArgs[1], checker, aliases, context);
      return `dict<${k},${v}>`;
    }
    if (symbolName === 'Set' || symbolName === 'ReadonlySet') {
      return `list<${translateType(typeArgs[0], checker, aliases, context)}>`;
    }
    if (symbolName === 'Record') {
      const k = translateType(typeArgs[0], checker, aliases, context);
      const v = translateType(typeArgs[1], checker, aliases, context);
      return `dict<${k},${v}>`;
    }
    if (
      symbolName === 'Iterable' ||
      symbolName === 'AsyncIterable' ||
      symbolName === 'IterableIterator' ||
      symbolName === 'AsyncIterableIterator'
    ) {
      return `list<${translateType(typeArgs[0], checker, aliases, context)}>`;
    }
    if (symbolName === 'Awaited') {
      return translateType(typeArgs[0], checker, aliases, context);
    }
    if (symbolName === 'Promise') {
      // Unwrap Promise<T> → T (matches Python async return convention).
      return translateType(typeArgs[0], checker, aliases, context);
    }
    if (symbolName === 'Partial' || symbolName === 'Required' || symbolName === 'Readonly') {
      return translateType(typeArgs[0], checker, aliases, context);
    }
  }

  // Tuple
  if (checker.isTupleType(type)) {
    const elements = (type as any).typeArguments as ts.Type[] | undefined;
    if (elements && elements.length > 0) {
      const parts = elements.map((t) => translateType(t, checker, aliases, context));
      return `tuple<${parts.join(',')}>`;
    }
  }

  // Function type: emit callable<list<args>,ret>
  const callSigs = type.getCallSignatures();
  if (callSigs.length > 0) {
    const sig = callSigs[0];
    const params = sig.getParameters().map((p) => {
      const pType = checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration ?? p.declarations![0]);
      return translateType(pType, checker, aliases, context);
    });
    let ret = translateType(sig.getReturnType(), checker, aliases, context);
    // The program runs without strictNullChecks, which absorbs `| null` from a
    // resolved type: read a nullable return off the callback's written type
    // (`(r: Result) => string | null` is the reference's Callable[..., str | None])
    const written = sig.getDeclaration()?.type;
    if (
      written &&
      ts.isUnionTypeNode(written) &&
      written.types.some(
        (t) =>
          t.kind === ts.SyntaxKind.NullKeyword ||
          t.kind === ts.SyntaxKind.UndefinedKeyword ||
          (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword),
      ) &&
      ret !== 'any' &&
      ret !== 'void' &&
      !ret.startsWith('optional<')
    ) {
      ret = `optional<${ret}>`;
    }
    return `callable<list<${params.join(',')}>,${ret}>`;
  }

  // Object literal type / anonymous object: treat as dict<string,any>
  if (type.flags & ts.TypeFlags.Object) {
    // If it's a NAMED class/interface from the SDK, emit class:<canonical>. An
    // anonymous inline object literal (`{ a: 1 }`) has the synthetic symbol name
    // `__type`; it is declared in an src/ file (the TypeLiteralNode lives there)
    // but is NOT a named SDK type — recording it as `class:…__type` is wrong and
    // diverges from the Python reference, which collapses an inline object to
    // `dict[str, Any]`. Skip the class branch for `__type` so it falls through to
    // the `dict<string,any>` mapping below (matching py_type).
    const decls = symbolName === '__type' ? [] : (symbol?.getDeclarations() ?? []);
    for (const d of decls) {
      const sf = d.getSourceFile();
      const rel = path.relative(REPO_ROOT, sf.fileName);
      if (rel.startsWith('src/')) {
        const mod = TS_MODULE_ALIASES[rel] ?? fallbackModuleName(rel);
        const cls = CLASS_NAME_ALIASES[symbolName] ?? symbolName;
        return `class:${mod}.${cls}`;
      }
    }
    // Anonymous record / Record<string,unknown> → dict<string,any>
    if (
      symbolName === '__type' ||
      typeStr.startsWith('{') ||
      typeStr === 'object' ||
      typeStr === 'Object' ||
      /^Record<.+>$/.test(typeStr)
    ) {
      return 'dict<string,any>';
    }
  }
  // ``this`` type — fluent-API return. Symbol may not be set in a way the
  // visit above handles; fall through to typeStr lookup or class ref by
  // walking up to the enclosing class via the context.
  if (typeStr === 'this') {
    return 'any'; // best effort; caller's class context can be expressed via PORT_SIGNATURE_OMISSIONS
  }

  // Intersection types (A & B) — typically used for object-extension. Treat
  // as dict<string,any> since the canonical vocabulary doesn't have a
  // dedicated intersection form and the SDK uses these for "object with
  // extra fields" patterns (e.g. ``{ event?: string } & Record<string, unknown>``).
  if (type.isIntersection()) {
    return 'dict<string,any>';
  }

  // Final fallback by string lookup of the simplified name
  const last = typeStr.split('.').pop()?.split('<')[0];
  if (last && aliases[last] !== undefined) return aliases[last];
  // Symbol-name fallback (e.g. ``Hono`` resolves even when typeStr is the
  // full ``import("...")`` form).
  if (symbolName && aliases[symbolName] !== undefined) return aliases[symbolName];

  // node_modules-resolved third-party types: treat as `any`. The SDK can
  // type its public API in terms of an external dep (Hono, OpenAI, etc.)
  // and the canonical inventory sees them as opaque. PORT_SIGNATURE_OMISSIONS
  // documents specific divergences; this fallback covers the bulk.
  const decls = symbol?.getDeclarations() ?? [];
  for (const d of decls) {
    if (d.getSourceFile().fileName.includes('/node_modules/')) {
      return 'any';
    }
  }

  // Fail loud — this should be an SDK-defined type we can't translate.
  throw new TypeTranslationError(
    context,
    `unknown TS type '${typeStr}' (symbol=${symbolName}); add to porting-sdk/type_aliases.yaml under aliases.typescript or extend translateType`,
  );
}

// ---------------------------------------------------------------------------
// Walking
// ---------------------------------------------------------------------------

interface CanonicalParam {
  name: string;
  kind?: 'self' | 'cls' | 'positional' | 'keyword' | 'var_positional' | 'var_keyword';
  type?: string;
  required?: boolean;
  default?: unknown;
}

interface CanonicalSignature {
  params: CanonicalParam[];
  returns: string;
}

interface ModuleEntry {
  classes?: Record<
    string,
    { methods: Record<string, CanonicalSignature>; crud_base?: { base: string; bind: string[] } }
  >;
  functions?: Record<string, CanonicalSignature>;
}

interface SigDoc {
  version: '2';
  generated_from: string;
  modules: Record<string, ModuleEntry>;
  /** The CONSTRUCTION CONTRACT (porting-sdk ALLOWLIST_DISCIPLINE.md §10) — a
   *  name-keyed, unordered set of configurables per class, compared by NAME
   *  (order/arity/mechanism are idiom). Emitted last so it reads after `modules`. */
  construction?: Record<string, { params: Record<string, ConstructionParam> }>;
}

function inferParamKind(p: ts.ParameterDeclaration): CanonicalParam['kind'] {
  if (p.dotDotDotToken) return 'var_positional';
  return undefined; // default 'positional'; omit for compactness
}

function rawDefault(p: ts.ParameterDeclaration): unknown {
  if (!p.initializer) return undefined;
  const init = p.initializer;
  if (ts.isStringLiteral(init)) return init.text;
  if (ts.isNumericLiteral(init)) {
    const n = Number(init.text);
    return Number.isInteger(n) ? n : n;
  }
  if (init.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (init.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (init.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(init) && init.elements.length === 0) return [];
  if (ts.isObjectLiteralExpression(init) && init.properties.length === 0) return {};
  return init.getText();
}

function collectClass(
  cls: ts.ClassDeclaration,
  rel: string,
  checker: ts.TypeChecker,
  aliases: Record<string, string>,
  doc: SigDoc,
  failures: TypeTranslationError[],
  refFieldAccessors: Map<string, Set<string>>,
): void {
  if (!cls.name) return;
  const className = cls.name.text;
  // Private classes (leading `_`) mirror Python's griffe convention of skipping
  // underscore-prefixed members: the generated `_GeneratedResourceTree` wiring
  // base (the RestClient extends it) is an implementation detail whose accessors
  // are the TS-idiom static typing of Python's dynamically-wired tree — Python's
  // `_GeneratedResourceTree` is likewise absent from the oracle.
  if (className.startsWith('_')) return;
  const canonClass = CLASS_NAME_ALIASES[className] ?? className;
  // Per-class module override: some TS files host a class the Python reference
  // places in a DIFFERENT canonical module than the file's default. `SecurityConfig`
  // lives in SWMLService.ts (→ signalwire.core.swml_service) but the reference puts
  // it in signalwire.core.security_config; route it there so its methods compare
  // against the right owner. (Matches how the surface enumerator resolves the class
  // by its reference module.)
  const mod =
    CLASS_MODULE_OVERRIDES[canonClass] ?? TS_MODULE_ALIASES[rel] ?? fallbackModuleName(rel);

  const methods: Record<string, CanonicalSignature> = {};
  // Class-scoped method/property name aliases (renames), computed once for the class.
  const methodAliases = METHOD_NAME_ALIASES[`${mod}.${canonClass}`];

  for (const m of cls.members) {
    if (ts.isConstructorDeclaration(m)) {
      try {
        methods['__init__'] = signatureFromMethod(
          m,
          checker,
          aliases,
          true,
          false,
          `${mod}.${canonClass}.__init__`,
          false,
        );
      } catch (e) {
        if (e instanceof TypeTranslationError) failures.push(e);
        else throw e;
      }
      // CONSTRUCTION CONTRACT (porting-sdk ALLOWLIST_DISCIPLINE.md §10): record the
      // ctor's NAME-KEYED configurable set, with any options-object bag EXPANDED to
      // its members. Done here, at the ctor's AST node, because the bag's members
      // are only reachable from the type — the flat `__init__` signature above has
      // already collapsed them into one `opts: AgentOptions` param.
      try {
        collectConstruction(m, checker, aliases, `${mod}.${canonClass}`);
      } catch (e) {
        if (e instanceof TypeTranslationError) failures.push(e);
        else throw e;
      }
      continue;
    }
    // Property declarations (e.g. `readonly fabric: FabricNamespace`)
    // mirror Python's instance-attribute composition pattern. Project as
    // zero-arg accessor methods iff the property's type is an SDK class
    // reference (skip primitive state). Matches Python adapter's
    // _is_sdk_class_type rule and Go adapter's field projection.
    if (ts.isPropertyDeclaration(m)) {
      if (!m.name || !ts.isIdentifier(m.name)) continue;
      const nativeProp = m.name.text;
      if (nativeProp.startsWith('_')) continue;
      const propMods = ts.getCombinedModifierFlags(m as ts.Declaration);
      if (propMods & ts.ModifierFlags.Private) continue;
      const propIsStatic = !!(propMods & ts.ModifierFlags.Static);
      // Apply the class-scoped method-name alias to composition PROPERTIES too, so a
      // renamed class-typed field (AgentServer `log` field ≡ the reference's `logger`)
      // folds the same way a renamed getter does.
      const snakeProp = methodAliases?.[camelToSnake(nativeProp)] ?? camelToSnake(nativeProp);
      if (methods[snakeProp] !== undefined) continue;
      // A primitive-typed data FIELD is emitted (as a `(self)→T` accessor) only
      // when the reference declares it as a @dataclass field accessor on this
      // exact class — the relay Event structs + RequestOptions scalar fields.
      // Otherwise only class-typed composition fields project (the default rule).
      const emitPrimitiveField = (refFieldAccessors.get(`${mod}.${canonClass}`) ?? new Set()).has(
        snakeProp,
      );
      try {
        const sig = signatureFromProperty(
          m,
          checker,
          aliases,
          propIsStatic,
          `${mod}.${canonClass}.${snakeProp}`,
          emitPrimitiveField,
        );
        if (sig !== null) methods[snakeProp] = sig;
      } catch (e) {
        if (e instanceof TypeTranslationError) failures.push(e);
        else throw e;
      }
      continue;
    }
    if (!ts.isMethodDeclaration(m) && !ts.isGetAccessor(m) && !ts.isSetAccessor(m)) continue;
    if (!m.name || !ts.isIdentifier(m.name)) continue;
    const native = m.name.text;
    if (native.startsWith('_')) continue;
    if (SKIP_METHOD_NAMES.has(native)) continue;
    const mods = ts.getCombinedModifierFlags(m as ts.Declaration);
    if (mods & ts.ModifierFlags.Private) continue;
    const isStatic = !!(mods & ts.ModifierFlags.Static);

    const snakeRaw = camelToSnake(native);
    const snake = methodAliases?.[snakeRaw] ?? snakeRaw;
    // A dunder the surface aliases to (Write.equals is __eq__): the signature
    // oracle records no dunder but __init__
    if (snake !== snakeRaw && snake.startsWith('__')) continue;
    if (methods[snake] !== undefined) continue; // already emitted (overload or get/set pair)

    try {
      methods[snake] = signatureFromMethod(
        m,
        checker,
        aliases,
        false,
        isStatic,
        `${mod}.${canonClass}.${snake}`,
        rel.includes('.resources.generated.'),
      );
    } catch (e) {
      if (e instanceof TypeTranslationError) failures.push(e);
      else throw e;
    }
  }

  if (Object.keys(methods).length === 0) return;

  // Generated REST resource classes (``*.resources.generated.ts``) carry typed
  // OPERATION methods whose params the Python reference enumerates as
  // keyword-only (the exploded body fields) + a trailing ``**kwargs`` (var_keyword)
  // / ``**params`` (var_keyword) tail. TypeScript has no keyword-only construct —
  // these are emitted as plain positional args + a trailing ``extras`` /
  // ``params`` object. Re-classify them to the reference's kinds so the drift gate
  // (which compares param KIND, not name) matches: leading required ``string``
  // path-id args stay positional; the rest of the named body args become
  // ``keyword``; an ``extras`` object becomes ``keyword`` + a synthetic
  // ``kwargs`` var_keyword tail (the Python idiom); a trailing ``params`` query
  // object becomes ``var_keyword`` (the ``**params`` tail). CRUD create/update on
  // a crud_base class are excused structurally, so re-classifying them is harmless.
  if (!doc.modules[mod]) doc.modules[mod] = {};
  if (!doc.modules[mod].classes) doc.modules[mod].classes = {};
  const entry: {
    methods: Record<string, CanonicalSignature>;
    crud_base?: { base: string; bind: string[] };
  } = {
    methods: Object.fromEntries(Object.entries(methods).sort()),
  };
  // PREFERRED representation: the structural CRUD binding. If this class extends a
  // generic CRUD base (`extends CrudResource<TList, TItem, TCreate, TUpdate>` /
  // CrudWithAddresses / a FabricResource* alias of them), emit the binding so the
  // oracle can match it against the Python reference's crud_base. The resolved
  // per-method `methods` above remain as the effective equivalent.
  const cb = extractCrudBase(cls, checker, aliases, `${mod}.${canonClass}`);
  if (cb) entry.crud_base = cb;
  doc.modules[mod].classes![canonClass] = entry;
}

// Generated read-side payload modules (SWAIG request / post-prompt; later SWML
// verbs) declare their typed payloads as `interface`s, not classes. The Python
// reference enumerates each such TypedDict's CLASS-typed fields as zero-arg
// members (``PostPrompt.call_log`` → ``list<class:…PostPromptCallLogEntry>``),
// skipping primitive-typed fields (``project_id: str``). Mirror that here: walk
// only the generated-payload modules' interfaces and project the same
// class-typed-fields-only surface, so the (class, field) shapes compare against
// the reference after the diff tool's gen-payload module fold. A path test (not a
// blanket interface walk) keeps every other interface in the codebase out of the
// oracle — only these generated payloads are part of the cross-port contract.
const GEN_PAYLOAD_FILE_MARKERS = ['SwaigContracts.generated.', 'swml_verbs_generated.'];

function isGenPayloadFile(rel: string): boolean {
  return GEN_PAYLOAD_FILE_MARKERS.some((m) => rel.includes(m));
}

function collectInterface(
  iface: ts.InterfaceDeclaration,
  rel: string,
  checker: ts.TypeChecker,
  aliases: Record<string, string>,
  doc: SigDoc,
  failures: TypeTranslationError[],
): void {
  const ifaceName = iface.name.text;
  if (ifaceName.startsWith('_')) return;
  const canonClass = CLASS_NAME_ALIASES[ifaceName] ?? ifaceName;
  const mod = TS_MODULE_ALIASES[rel] ?? fallbackModuleName(rel);

  const methods: Record<string, CanonicalSignature> = {};
  for (const m of iface.members) {
    if (!ts.isPropertySignature(m) || !m.name || !ts.isIdentifier(m.name)) continue;
    const native = m.name.text;
    if (native.startsWith('_')) continue;
    // Mirror the Python enumerator (enumerate_python_signatures.py): it skips a
    // member whose name is ALL-CAPS (a Python-convention constant, not an API
    // attribute) — BUT only when the field is not SDK-class-typed. An all-caps
    // field whose type IS a class (`AIObject.SWAIG: SWAIG`) is a real data field
    // the reference records; only a genuine all-caps *constant* (primitive type)
    // is dropped. (The reference had the same fix; the port must match it.)
    const isAllCaps = (() => {
      const letters = native.replace(/[^A-Za-z]/g, '');
      return letters.length > 0 && letters === letters.toUpperCase();
    })();
    // Key the field by its VERBATIM wire name, NOT camelToSnake(native). A generated-
    // payload interface field IS the schema property name (`allOf`, `numberedBullets`,
    // `post_prompt`); the Python (griffe) reference records the TypedDict key verbatim,
    // so snake-casing here would spuriously rename `allOf` → `all_of` and diverge.
    // Already-snake keys (`post_prompt`) are unchanged.
    const key = native;
    if (methods[key] !== undefined) continue;
    try {
      // First resolve the field's WRITTEN type node: a generated-payload field can
      // reference named aliases (`SWMLVar`, `AIPostPrompt`, …) whose names the
      // Python (griffe) reference keeps but the TS type checker would inline —
      // `boolean | SWMLVar` resolves to `boolean | string`, dropping the class arm.
      // generatedAliasFromNode walks the source node so the names survive; it
      // returns a ref only when every member resolves to a generated alias, so a
      // genuinely primitive field still falls through to the type-checker path
      // (which correctly returns null for it).
      const written = generatedAliasFromNode(m.type, checker);
      if (written !== null && isSdkClassRef(written)) {
        methods[key] = { params: [{ name: 'self', kind: 'self' }], returns: written };
        continue;
      }
      // Not class-typed via the alias path. An all-caps name here is a genuine
      // constant (a class-typed all-caps field would have been kept above) — drop it.
      if (isAllCaps) continue;
      // A PropertySignature is structurally a PropertyDeclaration for the field
      // we need (`.name`, `.type`); signatureFromProperty applies the same
      // SDK-class-typed-only filter (returns null for primitives) as Python.
      const sig = signatureFromProperty(
        m as unknown as ts.PropertyDeclaration,
        checker,
        aliases,
        false,
        `${mod}.${canonClass}.${key}`,
      );
      if (sig !== null) methods[key] = sig;
    } catch (e) {
      if (e instanceof TypeTranslationError) failures.push(e);
      else throw e;
    }
  }

  if (Object.keys(methods).length === 0) return;
  if (!doc.modules[mod]) doc.modules[mod] = {};
  if (!doc.modules[mod].classes) doc.modules[mod].classes = {};
  doc.modules[mod].classes![canonClass] = {
    methods: Object.fromEntries(Object.entries(methods).sort()),
  };
}

const CRUD_BASE_NAMES = new Set([
  'CrudResource',
  'CrudWithAddresses',
  'FabricResource',
  'FabricResourcePUT',
  'ReadResource',
  'AutoMaterializedWebhook',
]);

function extractCrudBase(
  cls: ts.ClassDeclaration,
  checker: ts.TypeChecker,
  aliases: Record<string, string>,
  context: string,
): { base: string; bind: string[] } | null {
  for (const h of cls.heritageClauses ?? []) {
    if (h.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const t of h.types) {
      const baseName = t.expression && ts.isIdentifier(t.expression) ? t.expression.text : '';
      if (!CRUD_BASE_NAMES.has(baseName)) continue;
      const typeArgs = t.typeArguments;
      if (!typeArgs || typeArgs.length === 0) return null; // unparameterized base (intermediate) — skip
      // Record each bound type by its WRITTEN name (the generated-type identifier
      // as spelled in source), unwrapping Partial<X> -> X. We deliberately do NOT
      // resolve via typeToString here: the Python reference records the alias NAME
      // (e.g. DocumentCreateRequest), whereas typeToString would collapse a
      // oneOf-alias to its base (DocumentCreateRequestBase) and spuriously diverge.
      // The diff checker matches these by leaf name across ports.
      const bind = typeArgs.map((ta) => {
        let node: ts.TypeNode = ta;
        if (
          ts.isTypeReferenceNode(ta) &&
          ts.isIdentifier(ta.typeName) &&
          ta.typeName.text === 'Partial' &&
          ta.typeArguments?.[0]
        ) {
          node = ta.typeArguments[0];
        }
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
          // Written generated-type name -> fully-qualified class ref so the
          // checker's generated-type leaf normalization applies.
          const sym = checker.getSymbolAtLocation(node.typeName);
          const decl = sym?.declarations?.[0];
          const src = decl?.getSourceFile().fileName ?? '';
          if (src.includes('.types.generated') || src.includes('.generated.')) {
            const sub = srcSubpath(src);
            const modPath = sub ? sub.replace(/\//g, '.') : 'rest.namespaces';
            return `class:signalwire.${modPath}.${node.typeName.text}`;
          }
          return `class:${node.typeName.text}`;
        }
        try {
          return translateType(
            checker.getTypeFromTypeNode(node),
            checker,
            aliases,
            `${context}[crud-bind]`,
          );
        } catch {
          return 'any';
        }
      });
      // A binding whose args are still the class's own TypeVars is a pass-through
      // intermediate (not a concrete resource) — skip.
      if (bind.every((b) => /^class:[A-Z]$|class:T(List|Item|Create|Update)$/.test(b))) return null;
      return { base: baseName, bind };
    }
  }
  return null;
}

/**
 * A canonical type ref is an SDK-class-typed field (the fields the Python
 * `_is_sdk_class_type` rule records): any canonical type that mentions an SDK
 * `class:` at any nesting depth — `class:`, `optional<class:…>`, `list<class:…>`,
 * `union<…class:…>`, and the deeper nestings `list<union<…class:…>>` (e.g.
 * `AIObject.hints: (string|Hint)[]`), `list<list<class:…>>` (e.g.
 * `serial_parallel`), and `dict<…,class:…>` (composition registries).
 * A primitive-only canonical type never contains the substring `class:`, so its
 * presence at any depth is a sound+complete "carries SDK-class surface" test.
 * This matches the porting-sdk oracle rule (`"class:" in canonical`) after its
 * fix; the old shallow ladder dropped the deeper-nested real fields.
 */
function isSdkClassRef(canon: string): boolean {
  // A field whose (optional-unwrapped) type IS a callable<…> is a function-typed
  // property (a handler/callback). The Python reference models such things as a
  // method — or not at all — never as an SDK-class data field, so exclude it even
  // though its callable signature mentions a class. Every OTHER `class:` at any
  // nesting depth is a real composed data field: `class:`, `optional<class:…>`,
  // `list<class:…>`, `union<…class:…>`, `list<union<…class:…>>` (`AIObject.hints`),
  // `list<list<class:…>>` (`serial_parallel`), `dict<…,class:…>` (composition
  // registries). Matches the porting-sdk oracle rule (`"class:" in canonical`);
  // the old shallow ladder dropped the deeper-nested real fields.
  let t = canon;
  while (t.startsWith('optional<') && t.endsWith('>')) t = t.slice(9, -1);
  if (t.startsWith('callable<')) return false;
  return canon.includes('class:');
}

function signatureFromProperty(
  m: ts.PropertyDeclaration,
  checker: ts.TypeChecker,
  aliases: Record<string, string>,
  isStatic: boolean,
  ctx: string,
  emitPrimitiveField = false,
): CanonicalSignature | null {
  let propType: ts.Type;
  if (m.type) {
    propType = checker.getTypeFromTypeNode(m.type);
  } else {
    propType = checker.getTypeAtLocation(m);
  }
  let canon = translateType(propType, checker, aliases, ctx);
  // `x?: T` reads as `T | undefined`: the annotation's type node drops the `?`.
  if (m.questionToken && canon !== 'any' && !canon.startsWith('optional<')) {
    canon = `optional<${canon}>`;
  }
  // Only project SDK class references by default; primitive-typed state fields
  // are excluded (matches Python adapter's _is_sdk_class_type rule) — UNLESS the
  // field is a reference-declared @dataclass field accessor (relay Event structs,
  // RequestOptions scalar fields), in which case emit it verbatim.
  if (!emitPrimitiveField && !isSdkClassRef(canon)) return null;
  const params: CanonicalParam[] = [];
  if (!isStatic) params.push({ name: 'self', kind: 'self' });
  return { params, returns: canon };
}

/**
 * Re-classify a generated REST resource method's params to the Python reference's
 * kinds (see the call site in collectClass). Mutates `sig.params` in place.
 *
 * The TS generator emits: `self`, then leading `string` path-id positionals, then
 * the exploded body fields (positional), then a trailing `extras?: Record<…>`
 * (POST/PUT body) or `params?: QueryParams` (GET query). The reference enumerates
 * the body fields as `keyword`, `extras` as `keyword` followed by a `**kwargs`
 * (var_keyword) tail, and a GET query as a single `**params` (var_keyword) tail.
 */
function reclassifyGeneratedResourceParams(
  sig: CanonicalSignature,
  keywordFields: Set<string>,
): void {
  const ps = sig.params;
  const out: CanonicalParam[] = [];
  for (const p of ps) {
    if (p.kind === 'self' || p.kind === 'var_positional' || p.kind === 'var_keyword') {
      out.push(p);
      continue;
    }
    if (p.name === 'extras') {
      // `extras` (the typed escape door) → keyword, plus a synthetic `**kwargs`
      // (the Python idiom: a closed surface ends in `extras, **kwargs`).
      out.push({ ...p, kind: 'keyword' });
      out.push({ name: 'kwargs', kind: 'var_keyword', type: 'any', required: false, default: {} });
      continue;
    }
    if (p.name === 'extra') {
      // A set_methods trailing `extra` object → the reference's `**extra` tail.
      out.push({ name: 'extra', kind: 'var_keyword', type: 'any', required: false, default: {} });
      continue;
    }
    if (p.name === 'params') {
      // The GET query object → the reference's `**params` (var_keyword) tail.
      out.push({ name: 'params', kind: 'var_keyword', type: 'any', required: false, default: {} });
      continue;
    }
    // An exploded body field (a shorthand in the method's `_fields = { … }` object)
    // → keyword-only in the reference. Everything else (path-ids, `call_id`, a
    // single `body` param, set_methods positional args) stays positional.
    if (keywordFields.has(p.name)) {
      out.push({ ...p, kind: 'keyword' });
      continue;
    }
    out.push(p);
  }
  sig.params = out;
}

/**
 * The exploded-body-field parameter names of a generated resource method: the
 * shorthand properties of the `const _fields = { … }` / `const params = { … }`
 * object the generator builds the wire body from (operation methods + command-
 * dispatch). These are exactly the params the Python reference enumerates as
 * keyword-only; everything else (path-ids, `call_id`, a single `body` param,
 * set_methods positional args) stays positional. Read from the method body so the
 * classification is structural, not guessed from type/position.
 */
function keywordFieldNames(m: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    // `const _fields = { url, timeout, ... }` / `const params = { ... }` — each
    // shorthand-property name is an exploded body field.
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isShorthandPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
          names.add(camelToSnake(prop.name.text));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(m);
  return names;
}

/**
 * If a parameter's WRITTEN type node references a generated `*.types.generated`
 * alias, return its canonical `class:…<Name>` ref (or `list<…>` for an array of
 * one) so the Python reference's by-name recording (`gen:uuid`) matches — rather
 * than letting `getTypeAtLocation` resolve a trivial `type uuid = string` alias
 * down to `string`. Returns null when the node is not a generated-alias reference.
 */
function generatedAliasFromNode(
  node: ts.TypeNode | undefined,
  checker: ts.TypeChecker,
): string | null {
  if (!node) return null;
  // Union written in source, e.g.
  // `LiveTranscribeStartAction | LiveTranscribeSummarizeAction | LiveTranscribeStopAction`
  // or `string[] | string`. Translate each member from its WRITTEN node so the
  // member NAMES and ORDER track the spec (the Python reference keeps them). The
  // resolved type would inline a string-literal alias (`type Stop = 'stop'`) to a
  // bare `'stop'` (losing the name → drift) and may reorder anyOf members. Only
  // take this path when every member resolves syntactically; else fall back.
  if (ts.isUnionTypeNode(node)) {
    const nullish = (t: ts.TypeNode): boolean =>
      t.kind === ts.SyntaxKind.NullKeyword ||
      t.kind === ts.SyntaxKind.UndefinedKeyword ||
      (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword);
    const members = node.types.filter((t) => !nullish(t));
    const parts: string[] = [];
    for (const t of members) {
      const p = generatedAliasFromNode(t, checker);
      if (p === null) return null; // a member we can't resolve syntactically → bail
      parts.push(p);
    }
    if (parts.length === 0) return null;
    const hadNull = members.length < node.types.length;
    // A single non-null member with a dropped null → `optional<X>` (matches the
    // Python reference's `X | None`). With 2+ non-null members, KEEP the head as a
    // flat `union<…>` rather than lifting to `optional<union<…>>`: the Python
    // reference keeps such a field as `union<optional<int>,SWMLVar>` (head=union,
    // the null grouped with one arm), and TS's union is flat so we can't know which
    // arm the null pairs with — a flat `union<…>` is the recordable form the diff's
    // union compatibility accepts (and it keeps the generated-class arms, where an
    // `optional<union<…>>` head would fail the SDK-class-ref test).
    if (parts.length === 1) return hadNull ? `optional<${parts[0]}>` : parts[0];
    return `union<${parts.join(',')}>`;
  }
  // Primitive keyword members (for union reconstruction above).
  if (node.kind === ts.SyntaxKind.StringKeyword) return 'string';
  if (node.kind === ts.SyntaxKind.NumberKeyword) return 'float';
  if (node.kind === ts.SyntaxKind.BooleanKeyword) return 'bool';
  // Literal-type members (e.g. `0`, `'mandatory'`, `true` in a written union such as
  // `AttentionTimeout | 0 | SWMLVar`). The Python reference collapses a literal to
  // its base scalar (a numeric literal → int/float, a string literal → string, a
  // bool literal → bool); collapse the same way so the union keeps its generated-
  // alias arms intact instead of bailing out of the written-node path.
  if (ts.isLiteralTypeNode(node)) {
    const lit = node.literal;
    if (ts.isStringLiteral(lit)) return 'string';
    if (ts.isNumericLiteral(lit)) return 'float';
    if (lit.kind === ts.SyntaxKind.TrueKeyword || lit.kind === ts.SyntaxKind.FalseKeyword) {
      return 'bool';
    }
    return null;
  }
  // Inline object literal member (e.g. the `{ timeout?: … }` arm of
  // `number | SWMLVar | { … }`) → `dict<string,any>`, matching the Python reference
  // (py_type collapses an inline object to `dict[str, Any]`). Without this the
  // written-node walk would bail on the object arm and the field's generated-class
  // arms (SWMLVar, …) would be lost to the type checker's inlining.
  if (ts.isTypeLiteralNode(node)) return 'dict<string,any>';
  // `uuid[]` / `string[]` → list<…>
  if (ts.isArrayTypeNode(node)) {
    const inner = generatedAliasFromNode(node.elementType, checker);
    return inner ? `list<${inner}>` : null;
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    let sym = checker.getSymbolAtLocation(node.typeName);
    // Follow an import alias to the original declaration so the source file is the
    // `*.types.generated.ts` that DECLARES the alias, not the resources module that
    // imports it.
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    const decl = sym?.declarations?.[0];
    const src = decl?.getSourceFile().fileName ?? '';
    // Only generated TYPE aliases / interfaces get the by-name treatment, and they
    // are recorded under the `*_types_generated` module so the diff's generated-type
    // normalization (which keys off `.types.generated.` / `_types_generated.`)
    // folds them to `gen:<Name>` and matches the Python reference.
    const sub = srcSubpath(src);
    if (sub && /\.types\.generated$/.test(sub)) {
      const modPath = sub.replace(/\.types\.generated$/, '_types_generated').replace(/\//g, '.');
      return `class:signalwire.${modPath}.${node.typeName.text}`;
    }
    // Generated-payload aliases/interfaces (swml_verbs_generated.ts,
    // SwaigContracts.generated.ts): the Python reference records these BY NAME too
    // (`class:…SWMLVar`, `class:…AIPostPrompt`), and the union/array reconstruction
    // above needs each member's NAME to survive the type checker's alias inlining
    // (`boolean | SWMLVar` would otherwise resolve to `boolean | string`). The diff
    // folds the gen-payload module + compares by leaf name.
    if (sub && GEN_PAYLOAD_FILE_MARKERS.some((mk) => src.includes(mk))) {
      // The diff compares generated `class:` refs by LEAF name (the module folds to
      // gen-payload), so the qualifier only needs to be a stable gen-payload module
      // path — fallbackModuleName produces exactly the one collectInterface records.
      return `class:${fallbackModuleName(`src/${sub}.ts`)}.${node.typeName.text}`;
    }
  }
  return null;
}

/**
 * Canonicalize a parameter's (or options-object member's) WRITTEN type node,
 * mirroring the param loop's rule: prefer the generated-alias-by-name path
 * (`generatedAliasFromNode`, so `docid` / `uuid` / `SWMLObject` keep their name and
 * `string[] | string` keeps its written union), wrapping optional when the param
 * is optional; otherwise fall back to the type checker. `param` (when given) lets
 * the fallback use the param's RESOLVED type (which already carries the `|
 * undefined` from a `?`); for an options-object member (no `param`) we resolve the
 * written type node and add the `optional<…>` wrap ourselves.
 */
// ---------------------------------------------------------------------------
// Construction contract (porting-sdk ALLOWLIST_DISCIPLINE.md §10)
// ---------------------------------------------------------------------------

/**
 * TypeScript expresses a wide many-optional-arg constructor as an OPTIONS OBJECT:
 * the reference's `AgentBase.__init__(name, route, host, port, …)` becomes
 * `new AgentBase({ name, route, host, port, … })` where the bag is a named
 * interface (`AgentOptions`) or an inline type literal. The bag's MEMBERS are the
 * construction parameter set — same capability, different spelling — so they
 * satisfy the construction contract rather than being one blanket `__init__`
 * signature omission that stops comparing all 22 params at once.
 *
 * Keyed `module.Class` → `{name: {type, required}}`, name-keyed and unordered:
 * order/arity/mechanism are idiom, the named SET is the capability.
 */
const CONSTRUCTION: Record<string, Record<string, ConstructionParam>> = {};

interface ConstructionParam {
  type: string;
  required: boolean;
}

/** Ctor parameter names that hold an options BAG rather than a single value.
 *  A param with one of these names whose type resolves to an object with
 *  properties is a CANDIDATE for expansion; whether it actually expands is decided
 *  against the reference (see `collectConstruction`). */
const OPTIONS_BAG_PARAM_NAMES = new Set(['opts', 'options', 'config', 'init', 'cfg']);

/**
 * The reference's construction contract, indexed `module.Class` → param names.
 *
 * Used to GUARD the options-bag expansion. Not every ctor param that is spelled
 * `config` is an options bag: `AuthHandler(config: AuthConfig)` passes a domain
 * VALUE OBJECT the reference also passes whole (`AuthHandler(security_config:
 * SecurityConfig)`), so expanding it would invent six configurables the reference
 * does not offer and lose the one it does. A bag expands only when its members
 * actually land in the reference's named set for that class — otherwise it stays a
 * single configurable. Guarding on the oracle also makes the fold fail LOUD: if the
 * reference renames a param, the expansion stops matching and the drift surfaces
 * instead of being silently absorbed.
 */
function loadReferenceConstruction(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const refPath = path.join(PSDK, 'python_signatures.json');
  if (!fs.existsSync(refPath)) return out;
  let data: { construction?: Record<string, { params?: Record<string, unknown> }> };
  try {
    data = JSON.parse(fs.readFileSync(refPath, 'utf-8'));
  } catch {
    return out;
  }
  for (const [cls, entry] of Object.entries(data.construction ?? {})) {
    out.set(cls, new Set(Object.keys(entry.params ?? {})));
  }
  return out;
}

const REF_CONSTRUCTION = loadReferenceConstruction();

/** Options-bag members that are the `**kwargs` SUPER-PASSTHROUGH TAIL, not a
 *  configurable. See the use site in `optionsBagMembers`. */
const VAR_KEYWORD_BAG_MEMBERS = new Set(['agentOptions']);

/**
 * STRUCTURAL-ALIAS type folds for construction params.
 *
 * TS avoids a circular `Call.ts` ⇄ `Action.ts` import by declaring a structural
 * subset interface and typing the param with it: `CallLike` is the one method of
 * `Call` an Action needs (`_execute`), `RelayClientLike` the one method of
 * `RelayClient` a Call needs (`execute`). The VALUE passed is always the real
 * `Call` / `RelayClient` — the alias is a module-graph workaround, not a different
 * configurable — so the construction contract records the class the reference does.
 * Keyed by the canonical `class:` ref the alias resolves TO.
 */
const CONSTRUCTION_STRUCTURAL_ALIASES: Record<string, string> = {
  'class:signalwire.relay.call.CallLike': 'class:signalwire.relay.call.Call',
  'class:signalwire.relay.call.RelayClientLike': 'class:signalwire.relay.client.RelayClient',
  // `RequestOptionsInit` is the plain-object initializer for `RequestOptions` — the
  // same transport-envelope value in the same module, exactly as the method-param
  // path already records it (see the `requestOptions` case in signatureFromMethod).
  'class:signalwire.rest._request_options.RequestOptionsInit':
    'class:signalwire.rest._request_options.RequestOptions',
  // `SkillConfig` is an index-signature-only interface (`[key: string]: unknown`) —
  // the TS spelling of Python's open `dict[str, Any]` per-skill parameter bag, not a
  // closed shape. Record the dict the reference records.
  'class:signalwire.core.skill_base.SkillConfig': 'dict<string,any>',
};

/** Apply the structural-alias fold to a construction param type, inside any
 *  `optional<…>` / `list<…>` wrapper. */
function foldConstructionType(t: string): string {
  for (const [alias, real] of Object.entries(CONSTRUCTION_STRUCTURAL_ALIASES)) {
    if (t === alias) return real;
    if (t.includes(alias)) t = t.split(alias).join(real);
  }
  return t;
}

/**
 * Construction-parameter RENAME table (ADAPTER_CONTRACT rule 3: translate names to
 * Python-canonical form at adapter time). Name-keyed matching gives names weight
 * they did not carry under position-matching, so a genuine port rename must be
 * declared here rather than left to read as a missing param + an extra one.
 *
 * Keyed `module.Class` → `{ port-canonical (post camelToSnake) : reference name }`.
 */
const CONSTRUCTION_PARAM_RENAMES: Record<string, Record<string, string>> = {
  // TS `new ConfigLoader(filePaths)` is Python's `ConfigLoader(config_paths)` —
  // the same ordered list of config files to search. Pure spelling.
  'signalwire.core.config_loader.ConfigLoader': { file_paths: 'config_paths' },
  // `final` is a reserved-ish word in the TS/JS ecosystem tooling and collides with
  // the class-field escape used elsewhere in the event models; the port spells it
  // `final_` exactly as Python's own trailing-underscore escape convention. Same
  // wire field (`final`).
  'signalwire.relay.event.CollectEvent': { final_: 'final' },
  // POM Section's bag member is written `numberedBullets`; the reference records
  // the camelCase spelling verbatim (it is a Python kwarg spelled in camelCase),
  // so undo camelToSnake for this one member.
  'signalwire.pom.pom.Section': { numbered_bullets: 'numberedBullets' },
  // TS `new AuthHandler(config: AuthConfig)` is Python's
  // `AuthHandler(security_config: SecurityConfig)` — one value object naming the
  // configured auth methods, passed whole in both. Pure spelling of the same slot.
  'signalwire.core.auth_handler.AuthHandler': { config: 'security_config' },
  // TS `webhookTrustProxy` is Python's `trust_proxy_for_signature`: same flag, same
  // default (false), same effect — honor X-Forwarded-Proto / X-Forwarded-Host when
  // reconstructing the public URL for webhook signature validation.
  'signalwire.core.agent_base.AgentBase': { webhook_trust_proxy: 'trust_proxy_for_signature' },
  // TS `new SkillBase(config?: SkillConfig)` — `SkillConfig` is an
  // index-signature-only interface (`[key: string]: unknown`), i.e. the TS spelling
  // of Python's `params: dict[str, Any] | None`. Same open per-skill parameter bag.
  'signalwire.core.skill_base.SkillBase': { config: 'params' },
};

/**
 * Record one class's construction contract from its constructor declaration.
 *
 * Two shapes, handled uniformly: leading positional params contribute themselves,
 * and a param named `opts`/`options`/`config`/`init` whose type has properties
 * contributes its MEMBERS (recursing one level is not needed — the SDK's bags are
 * flat). Member optionality (`?` / a `| undefined` union) maps to `required:false`;
 * a positional with `?` or an initializer likewise.
 */
function collectConstruction(
  ctor: ts.ConstructorDeclaration,
  checker: ts.TypeChecker,
  aliases: Record<string, string>,
  key: string,
): void {
  const renames = CONSTRUCTION_PARAM_RENAMES[key] ?? {};
  const params: Record<string, ConstructionParam> = CONSTRUCTION[key] ?? {};

  const add = (name: string, type: string, required: boolean): void => {
    if (!name || name.startsWith('_')) return;
    const canon = renames[name] ?? name;
    // An overload/second ctor must not downgrade a param already recorded as
    // required; first writer wins on `required`, mirroring java's setdefault.
    if (params[canon] === undefined) params[canon] = { type: foldConstructionType(type), required };
  };

  for (const p of ctor.parameters) {
    if (!p.name || !ts.isIdentifier(p.name)) continue;
    const native = p.name.text;
    const snake = camelToSnake(native);
    const optional = !!(p.questionToken || p.initializer);

    if (OPTIONS_BAG_PARAM_NAMES.has(native)) {
      const members = optionsBagMembers(p, checker, aliases, key);
      // Expand only when the members land in the reference's named set for this
      // class — see REF_CONSTRUCTION. A `config: AuthConfig` value object whose
      // members are nowhere in the reference's set is NOT a bag; it falls through
      // and is recorded as the single configurable it is.
      const refNames = REF_CONSTRUCTION.get(key);
      if (
        members !== null &&
        (refNames === undefined || members.some((m) => refNames.has(m.name)))
      ) {
        for (const m of members) add(m.name, m.type, m.required);
        continue;
      }
      // Not an object-with-properties (e.g. `config: string`) — fall through and
      // record it as an ordinary configurable rather than silently dropping it.
    }

    add(
      snake,
      canonForParamNode(p.type, optional, checker, aliases, `${key}[${snake}]`, p),
      !optional,
    );
  }

  if (Object.keys(params).length > 0) CONSTRUCTION[key] = params;
}

/**
 * Expand an options-bag parameter to its members, or return null when the
 * parameter's type is not an object with properties (so the caller can fall back
 * to recording it as an ordinary param).
 *
 * Resolved through the CHECKER rather than the syntax tree so a named interface
 * (`AgentOptions`), an inline type literal (`{ tag?: string; … }`), an intersection,
 * and an interface that `extends` a base all expand identically — the mechanism is
 * idiom, the member set is the capability.
 */
function optionsBagMembers(
  p: ts.ParameterDeclaration,
  checker: ts.TypeChecker,
  aliases: Record<string, string>,
  key: string,
): { name: string; type: string; required: boolean }[] | null {
  const renames = CONSTRUCTION_PARAM_RENAMES[key] ?? {};
  // Strip the `| undefined` an optional bag carries so `getPropertiesOfType` sees
  // the object side of the union rather than an empty intersection.
  let t = p.type ? checker.getTypeFromTypeNode(p.type) : checker.getTypeAtLocation(p);
  if (t.isUnion()) {
    const objects = t.types.filter(
      (x) => !(x.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)),
    );
    if (objects.length !== 1) return null;
    t = objects[0];
  }
  // `Record<string, unknown>` / `dict<string,any>`-shaped bags have an index
  // signature and NO declared properties: there is no named set to contribute, so
  // they are not an expansion (the class simply has an untyped bag).
  const props = checker.getPropertiesOfType(t);
  if (props.length === 0) return null;
  // A class/primitive typed param that happens to be named `config` is not a bag.
  if (t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)) {
    return null;
  }

  const out: { name: string; type: string; required: boolean }[] = [];
  for (const sym of props) {
    const native = sym.getName();
    if (native.startsWith('_')) continue;
    // The `**kwargs` super-passthrough tail. Every TS prefab config carries
    // `agentOptions?: Partial<AgentOptions>` — "additional AgentBase options
    // forwarded to super()" — which is exactly the reference prefab ctor's
    // trailing `**kwargs: Any` (verified: SurveyAgent/FAQBotAgent/… all end in
    // `**kwargs`). The oracle's build_construction skips `var_keyword` params
    // (_CONSTRUCTION_SKIP_KINDS), so this member is the same tail and is skipped
    // here too — it is a mechanism for forwarding the set, not a member of it.
    if (VAR_KEYWORD_BAG_MEMBERS.has(native)) continue;
    const decl = sym.declarations?.[0];
    // Only property/field members are configurables; a method on the bag type
    // (possible when the bag is a class) is behavior, not a construction param.
    if (
      decl &&
      !ts.isPropertySignature(decl) &&
      !ts.isPropertyDeclaration(decl) &&
      !ts.isPropertyAssignment(decl)
    ) {
      continue;
    }
    const snake = camelToSnake(native);
    const canon = renames[snake] ?? snake;
    const optional =
      !!(sym.flags & ts.SymbolFlags.Optional) ||
      (decl !== undefined &&
        (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl)) &&
        !!decl.questionToken);
    const typeNode =
      decl && (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl))
        ? decl.type
        : undefined;
    out.push({
      name: canon,
      type: canonForParamNode(typeNode, optional, checker, aliases, `${key}[${canon}]`),
      required: !optional,
    });
  }
  return out;
}

/** Emit the `construction` node: name-keyed, sorted for byte-stable output. */
function renderConstruction(): Record<string, { params: Record<string, ConstructionParam> }> {
  const out: Record<string, { params: Record<string, ConstructionParam> }> = {};
  for (const key of Object.keys(CONSTRUCTION).sort()) {
    const params = CONSTRUCTION[key];
    const sorted: Record<string, ConstructionParam> = {};
    for (const n of Object.keys(params).sort()) sorted[n] = params[n];
    out[key] = { params: sorted };
  }
  return out;
}

function canonForParamNode(
  typeNode: ts.TypeNode | undefined,
  optional: boolean,
  checker: ts.TypeChecker,
  aliases: Record<string, string>,
  ctx: string,
  param?: ts.ParameterDeclaration,
): string {
  let canon = generatedAliasFromNode(typeNode, checker);
  if (canon !== null) {
    if (optional && !canon.startsWith('optional<')) canon = `optional<${canon}>`;
    return canon;
  }
  if (param) {
    // Param fallback: `getTypeAtLocation` returns the DECLARED type, which does NOT
    // carry the `| undefined` an optional param's `?` implies (that optionality is
    // on the parameter symbol, not the type node) — so translateType does NOT wrap
    // it in `optional<…>` (e.g. `extras?: Record<…>` → `dict<string,any>`,
    // `status_events?: (…)[]` → `list<union<…>>`, un-wrapped). Match that.
    const canonParam = translateType(checker.getTypeAtLocation(param), checker, aliases, ctx);
    // The program is built non-strict, so a written `| null` is erased from the
    // type; a param declared to take null is the reference's Optional[...]
    if (
      typeNode &&
      ts.isUnionTypeNode(typeNode) &&
      typeNode.types.some(
        (t) => ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword,
      ) &&
      canonParam !== 'any' &&
      !canonParam.startsWith('optional<')
    ) {
      return `optional<${canonParam}>`;
    }
    return canonParam;
  }
  // Options-member fallback: resolve the written type node and translate it the
  // same way (NO manual optional wrap) so an unfolded member matches what the
  // pre-unfold flat param produced via the fallback path.
  const resolved = typeNode ? checker.getTypeFromTypeNode(typeNode) : checker.getAnyType();
  return translateType(resolved, checker, aliases, ctx);
}

function signatureFromMethod(
  m:
    | ts.ConstructorDeclaration
    | ts.MethodDeclaration
    | ts.GetAccessorDeclaration
    | ts.SetAccessorDeclaration
    | ts.FunctionDeclaration,
  checker: ts.TypeChecker,
  aliases: Record<string, string>,
  isCtor: boolean,
  isStatic: boolean,
  ctx: string,
  genResource: boolean,
): CanonicalSignature {
  const params: CanonicalParam[] = [];
  const isMethod =
    !isCtor && (ts.isMethodDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m));
  // A TS `static` factory method that mirrors a Python `@classmethod` (first param
  // `cls`) — e.g. the typed-event `fromPayload` factories and `PomBuilder.
  // fromSections`. TS has no `cls`/`self` receiver on statics, but the Python
  // reference records `cls` as param[0]; emit a matching `cls` receiver so the
  // classmethod's arity + receiver line up (the diff treats `self` ≡ `cls`). Keyed
  // by native method name (these are unambiguously classmethod-style factories).
  const methodNative = m.name && ts.isIdentifier(m.name) ? m.name.text : undefined;
  const isClassmethodStatic =
    isMethod && isStatic && !!methodNative && CLASSMETHOD_STATIC_METHODS.has(methodNative);
  if (isMethod && !isStatic) {
    params.push({ name: 'self', kind: 'self' });
  } else if (isCtor) {
    params.push({ name: 'self', kind: 'self' });
  } else if (isClassmethodStatic) {
    params.push({ name: 'cls', kind: 'cls' });
  }

  // General options-object UNFOLD (opt-in allowlist of hand-written methods). A
  // pervasive TS idiom in this port collapses a Python method's keyword argument
  // set (`def m(self, a, b=None, c=None, **kwargs)`) into ONE trailing inline
  // options object (`m(a, options: { b?, c? } = {})`). The Python reference records
  // the FLAT keyword set (b, c, [**kwargs]); the collapsed port would read as a
  // param-count-mismatch. Types erase and the emitted wire is identical (the method
  // reads the same members off the object), so this is a pure call-site RESHAPE.
  // Where the reference genuinely EXPLODES into that keyword set, unfold the inline
  // object's members back into individual `keyword` params + a synthetic trailing
  // `kwargs` var_keyword so the port MATCHES the reference positionally (the diff
  // compares KIND + TYPE by position, never names). This is NOT applied blindly:
  // some methods take a SINGLE Python `dict` param (e.g. DataMap.foreach(
  // foreach_config: dict) → one param), and exploding those would be WRONG. Whether
  // a method explodes vs takes one dict is not derivable from TS source, so the set
  // below is an explicit, audited allowlist keyed by the canonical `module.Class.
  // method` ctx. Where unfolding still leaves a residual kind mismatch (the Python
  // ref uses positional-or-keyword, not keyword-only) the method is NOT on this list
  // and is instead excused with the `ts-options-object` reason (the options object
  // is a keyword-passing bag; it can't express Python's positional affordance).
  // Generated resources (genResource) have their own richer unfold below;
  // constructors keep the TS options-object idiom.
  // Constructors keep the TS options-object idiom unless allowlisted by name.
  const shouldGeneralUnfold =
    !genResource && (GENERAL_OPTIONS_UNFOLD.has(ctx) || (!isCtor && UNFOLD_ALL));
  let didGeneralUnfold = false;
  const unfoldSpec = OPTIONS_UNFOLD_SPEC[ctx];

  for (const p of m.parameters) {
    if (!p.name || !ts.isIdentifier(p.name)) continue;
    const native = p.name.text;
    const snake = camelToSnake(native);
    // The per-request transport-envelope param (plan 4.2 / PY-7). Every REST
    // resource verb — base ReadResource/CrudResource + every generated verb —
    // ends in `requestOptions?: RequestOptionsInit`. The Python reference records
    // this as a keyword-only `request_options: Optional[RequestOptions]` in its own
    // `_request_options` module. TS's `RequestOptionsInit` is the plain-object
    // initializer for the same value object (same file → same reference module);
    // record it with the reference's canonical class-ref + keyword kind so the
    // drift gate matches. Bypasses the generated-resource var_keyword reclassify
    // (a trailing keyword, not a `**params`/`extras` tail).
    if (native === 'requestOptions') {
      params.push({
        name: 'request_options',
        kind: 'keyword',
        type: 'optional<class:signalwire.rest._request_options.RequestOptions>',
        required: false,
        default: null,
      });
      continue;
    }
    // An options object unfolded by its spec (OPTIONS_UNFOLD_SPEC): the named
    // members, inherited ones included, the first `positional` of them positional.
    if (unfoldSpec?.param === native && unfoldSpec.members) {
      const objType = checker.getTypeAtLocation(p);
      // A closed bag's every member is the reference's: one not listed fails here
      // rather than escape the comparison
      if (!unfoldSpec.open) {
        const unlisted = checker
          .getPropertiesOfType(objType)
          .map((prop) => prop.getName())
          .filter((n) => !unfoldSpec.members!.includes(n));
        if (unlisted.length > 0) {
          throw new Error(
            `${ctx}: ${native} has ${unlisted.join(', ')}, not in its OPTIONS_UNFOLD_SPEC members`,
          );
        }
      }
      unfoldSpec.members.forEach((mNative, i) => {
        const prop = checker.getPropertyOfType(objType, mNative);
        if (!prop) throw new Error(`${ctx}: ${native} has no member ${mNative}`);
        const decl = prop.declarations?.[0];
        const optional = (prop.flags & ts.SymbolFlags.Optional) !== 0;
        const mSnake = camelToSnake(mNative);
        const type =
          decl && ts.isPropertySignature(decl) && decl.type
            ? canonForParamNode(decl.type, optional, checker, aliases, `${ctx}[${mSnake}]`)
            : translateType(checker.getTypeOfSymbolAtLocation(prop, p), checker, aliases, ctx);
        params.push({
          name: mSnake,
          type:
            optional && type !== 'any' && !type.startsWith('optional<')
              ? `optional<${type}>`
              : type,
          required: !optional,
          default: optional ? null : undefined,
          kind: i < (unfoldSpec.positional ?? 0) ? 'positional' : 'keyword',
        });
      });
      didGeneralUnfold = true;
      continue;
    }
    // General options-object unfold (allowlisted methods): a trailing inline
    // `options`/`opts`/`config` type-literal → its members as `keyword` params.
    const optionMembers =
      shouldGeneralUnfold &&
      (native === 'options' || native === 'opts' || native === 'config') &&
      p.type
        ? optionsObjectMembers(p.type, checker)
        : null;
    if (optionMembers) {
      for (const member of optionMembers) {
        if (!ts.isPropertySignature(member) || !member.name || !ts.isIdentifier(member.name))
          continue;
        const mNative = member.name.text;
        const mSnake = camelToSnake(mNative);
        const optional = !!member.questionToken;
        const type = canonForParamNode(
          member.type,
          optional,
          checker,
          aliases,
          `${ctx}[${mSnake}]`,
        );
        params.push({
          name: mSnake,
          type,
          required: !optional,
          default: optional ? null : undefined,
          kind: 'keyword',
        });
      }
      didGeneralUnfold = true;
      continue;
    }
    // Options-object UNFOLD (generated resource methods only). The REST generator
    // emits operation + command-dispatch methods in the TS options-object idiom
    // (RULES §5, §5.1; TYPED_SURFACE_STRATEGY §4a): leading required positionals +
    // ONE trailing `options?: { … }` object of optionals + `extras`. The Python
    // oracle records the FLAT keyword set (query_string, tags, …, extras). To keep
    // port_signatures.json byte-identical to the pre-options-object form (this is a
    // pure call-site reshape — same wire body, same param SET), unfold the
    // `options` object's members back into individual params here: each optional
    // member → an optional param (optionality wrap like a `?`-param); the `extras`
    // member is emitted as a plain `extras` param so the downstream reclassify turns
    // it into `keyword` + a `**kwargs` tail exactly as before. The leading required
    // positionals + these unfolded params are then re-keyed to the reference's kinds
    // by reclassifyGeneratedResourceParams (below).
    if (genResource && native === 'options' && p.type && ts.isTypeLiteralNode(p.type)) {
      for (const member of p.type.members) {
        if (!ts.isPropertySignature(member) || !member.name || !ts.isIdentifier(member.name))
          continue;
        const mNative = member.name.text;
        const mSnake = camelToSnake(mNative);
        const optional = !!member.questionToken;
        const type = canonForParamNode(
          member.type,
          optional,
          checker,
          aliases,
          `${ctx}[${mSnake}]`,
        );
        if (mSnake === 'extras') {
          // Leave `extras` as a plain param so reclassifyGeneratedResourceParams
          // converts it to `keyword` + a synthetic `**kwargs` tail (the Python
          // idiom for a closed surface's escape door) — exactly as it did when
          // `extras` was a flat trailing param.
          params.push({
            name: 'extras',
            type,
            required: !optional,
            default: optional ? null : undefined,
          });
        } else {
          // A member of the options object is a keyword-only field in the Python
          // reference; record it as `keyword` directly (it is NOT a `_fields`
          // shorthand, so reclassify's keyword-set path won't reach it).
          params.push({
            name: mSnake,
            type,
            required: !optional,
            default: optional ? null : undefined,
            kind: 'keyword',
          });
        }
      }
      continue;
    }
    const param: CanonicalParam = {
      name: snake,
      type: canonForParamNode(
        p.type,
        !!(p.questionToken || p.initializer),
        checker,
        aliases,
        `${ctx}[${snake}]`,
        p,
      ),
    };
    if (p.dotDotDotToken) param.kind = 'var_positional';
    if (p.questionToken || p.initializer) {
      param.required = false;
      if (p.initializer) {
        param.default = rawDefault(p);
      } else {
        param.default = null;
      }
    } else {
      param.required = true;
    }
    // Pure `**kwargs`/`**params` passthrough (allowlisted): the single trailing
    // dict bag IS the Python variadic tail, which the oracle strips (porting-sdk
    // #58). Emit it as an OPTIONAL `var_keyword` so it tail-matches the reference's
    // stripped `[self]` (the diff excuses a trailing optional var_keyword) instead
    // of reading as an extra required param.
    // (An options interface listed here is the same bag, typed: ServiceAgent.identify.)
    if (
      KWARGS_TAIL_ONLY.has(ctx) &&
      (param.type.startsWith('dict<string,') || param.type.startsWith('class:'))
    ) {
      param.kind = 'var_keyword';
      param.required = false;
      param.default = {};
    }
    params.push(param);
  }

  // After a general options-object unfold, append the synthetic `kwargs`
  // var_keyword tail that mirrors the Python convenience method's `**kwargs`.
  // When the reference method has a `**kwargs`, this makes the port match
  // positionally; when it does not, the trailing optional var_keyword is an
  // allowed port-side extra (the diff ignores extra trailing optional params).
  if (didGeneralUnfold) {
    params.push({ name: 'kwargs', kind: 'var_keyword', type: 'any', required: false, default: {} });
  }
  // A list parameter that is the reference's `*name` (OPTIONS_UNFOLD_SPEC.varargs)
  for (const prm of params) {
    if (unfoldSpec?.varargs?.includes(prm.name) && prm.type.startsWith('list<')) {
      prm.kind = 'var_positional';
      prm.type = prm.type.slice('list<'.length, -1);
      prm.required = false;
    }
  }

  let returns: string;
  if (isCtor) {
    returns = 'void';
  } else if (ts.isSetAccessor(m)) {
    returns = 'void';
  } else {
    let retType: ts.Type;
    if (m.type) {
      retType = checker.getTypeFromTypeNode(m.type);
    } else {
      const sig = checker.getSignatureFromDeclaration(m as ts.SignatureDeclaration);
      retType = sig ? sig.getReturnType() : checker.getAnyType();
    }
    returns = translateType(retType, checker, aliases, `${ctx}[->]`);
  }

  const sig: CanonicalSignature = { params, returns };
  // Generated REST resource methods (operation methods / set_methods /
  // command-dispatch) are emitted as positional TS args + a trailing `extras` /
  // `params` object; the Python reference enumerates the body fields as
  // keyword-only with a `**kwargs` / `**params` tail. Re-classify so the drift
  // gate (which compares param KIND, not name) matches. Constructors are exempt.
  if (genResource && !isCtor) {
    reclassifyGeneratedResourceParams(sig, keywordFieldNames(m));
  }
  hoistRequestOptionsBeforeVarKeyword(sig);
  return sig;
}

/**
 * Move a `request_options` param to sit immediately BEFORE any trailing
 * `var_keyword` tail (the synthetic `**params` / `**kwargs` the generated-resource
 * reclassify appends, or a GET's `params` query bag). The Python reference declares
 * `def m(self, …, *, request_options=None, **params)` — request_options is a
 * keyword-only param BEFORE the `**params` variadic, and the oracle STRIPS that
 * trailing variadic, so the recorded reference ends at `request_options`. The TS
 * generator emits `requestOptions` as the LAST arg (after `params?` / the synthetic
 * kwargs), so without this hoist the port would read `…, params(var_keyword),
 * request_options` — a position mismatch against the reference's `…, request_options`.
 * Hoisting request_options ahead of the trailing var_keyword makes it align by
 * position; the leftover trailing var_keyword is the diff-excused variadic tail.
 */
function hoistRequestOptionsBeforeVarKeyword(sig: CanonicalSignature): void {
  const ps = sig.params;
  const roIdx = ps.findIndex((p) => p.name === 'request_options');
  if (roIdx === -1) return;
  const ro = ps[roIdx];
  const rest = [...ps.slice(0, roIdx), ...ps.slice(roIdx + 1)];

  // A SINGLE-BODY operation method — a positional `body` param carrying the whole
  // typed request (`m(self, id, body, *, request_options=None)` in the reference).
  // Its reference has NO `extras`; the TS generator still emits a typed `extras?`
  // escape door, so `extras` sits at the reference's `request_options` position.
  // For these, hoist `request_options` past the trailing `extras` keyword too so it
  // lands at the reference position (the leftover `extras` is a diff-excused extra).
  // Exploded-body methods (keyword fields + `extras`) must KEEP `extras` before
  // `request_options` (the reference has `…, extras, request_options`), so hoist
  // only past the `**kwargs` var_keyword tail there.
  const singleBody = rest.some((p) => p.name === 'body' && p.kind !== 'var_keyword');

  let insertAt = rest.length;
  for (let i = rest.length - 1; i >= 0; i--) {
    const p = rest[i];
    const isTrailer =
      p.kind === 'var_keyword' || (singleBody && p.kind === 'keyword' && p.name === 'extras');
    if (isTrailer) insertAt = i;
    else break;
  }
  rest.splice(insertAt, 0, ro);
  sig.params = rest;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function findTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name.startsWith('.') ||
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === 'tests'
    )
      continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findTsFiles(full, out);
    else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !entry.name.endsWith('.test.ts')
    )
      out.push(full);
  }
  return out;
}

function main(): number {
  const args = process.argv.slice(2);
  const stdoutFlag = args.includes('--stdout');
  const strict = args.includes('--strict');
  const outIdx = args.indexOf('--out');
  const outputPath = outIdx >= 0 ? args[outIdx + 1] : path.join(REPO_ROOT, 'port_signatures.json');

  const aliases = loadAliases();
  const srcDir = path.join(REPO_ROOT, 'src');
  const files = findTsFiles(srcDir);

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: false, // we only need typing data, not strictness
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    allowJs: false,
    declaration: false,
    forceConsistentCasingInFileNames: true,
  };

  const program = ts.createProgram(files, compilerOptions);
  const checker = program.getTypeChecker();

  const doc: SigDoc = {
    version: '2',
    generated_from: 'signalwire-typescript via ts.TypeChecker',
    modules: {},
  };
  const failures: TypeTranslationError[] = [];
  const refFieldAccessors = loadReferenceFieldAccessors();

  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.fileName.includes('node_modules')) continue;
    const rel = path.relative(REPO_ROOT, sourceFile.fileName);
    if (!rel.startsWith('src/')) continue;

    ts.forEachChild(sourceFile, function visit(node) {
      if (ts.isClassDeclaration(node) && node.name) {
        const mods = ts.getCombinedModifierFlags(node);
        if (mods & ts.ModifierFlags.Export) {
          collectClass(node, rel, checker, aliases, doc, failures, refFieldAccessors);
        }
      } else if (
        ts.isInterfaceDeclaration(node) &&
        isGenPayloadFile(rel) &&
        ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export
      ) {
        // Generated-payload interfaces (SwaigContracts.generated, swml_verbs_generated):
        // enumerate their class-typed fields as members to match Python's TypedDict
        // field surface. Restricted to those files so no other interface leaks in.
        collectInterface(node, rel, checker, aliases, doc, failures);
      } else if (ts.isFunctionDeclaration(node) && node.name) {
        const mods = ts.getCombinedModifierFlags(node);
        if (mods & ts.ModifierFlags.Export) {
          const native = node.name.text;
          if (native.startsWith('_')) return;
          const snake = camelToSnake(native);
          const projected = FREE_FN_NAME_OVERRIDES[snake] ?? snake;
          const mod =
            FREE_FN_MODULE_OVERRIDES[projected] ??
            TS_MODULE_ALIASES[rel] ??
            fallbackModuleName(rel);
          try {
            const sig = signatureFromMethod(
              node,
              checker,
              aliases,
              false,
              true,
              `${mod}.${projected}`,
              false,
            );
            // Strip `self` from free functions
            sig.params = sig.params.filter((p) => p.kind !== 'self');
            // Per-symbol param-shape override (teach-the-checker; see
            // FREE_FN_PARAM_OVERRIDES). Scoped to individual symbols so the
            // global comparison stays strict.
            const paramOverride = FREE_FN_PARAM_OVERRIDES[projected];
            if (paramOverride) sig.params = paramOverride;
            if (!doc.modules[mod]) doc.modules[mod] = {};
            if (!doc.modules[mod].functions) doc.modules[mod].functions = {};
            doc.modules[mod].functions![projected] = sig;
          } catch (e) {
            if (e instanceof TypeTranslationError) failures.push(e);
            else throw e;
          }
        }
      }
      ts.forEachChild(node, visit);
    });
  }

  // Mixin projection: TS flattens AgentBase mixins onto AgentBase class.
  // Project the canonical Python-mixin methods onto their mixin module.
  // Methods may live on AgentBase OR on SWMLService (its parent), since
  // many tool/auth helpers are declared on SWMLService and inherited.
  const abEntry = doc.modules['signalwire.core.agent_base']?.classes?.AgentBase;
  const svcEntry = doc.modules['signalwire.core.swml_service']?.classes?.SWMLService;
  if (abEntry || svcEntry) {
    const abMethods = abEntry?.methods ?? {};
    const svcMethods = svcEntry?.methods ?? {};
    // AgentBase wins on conflict (it overrides SWMLService).
    const combined: Record<string, CanonicalSignature> = { ...svcMethods, ...abMethods };
    const projected = new Set<string>();
    for (const [, [targetMod, expected]] of Object.entries(MIXIN_PROJECTIONS)) {
      const targetCls =
        Object.keys(MIXIN_PROJECTIONS).find((k) => MIXIN_PROJECTIONS[k][0] === targetMod) ?? '';
      const present: Record<string, CanonicalSignature> = {};
      for (const m of expected) {
        if (combined[m]) present[m] = combined[m];
      }
      if (Object.keys(present).length === 0) continue;
      if (!doc.modules[targetMod]) doc.modules[targetMod] = {};
      if (!doc.modules[targetMod].classes) doc.modules[targetMod].classes = {};
      if (!doc.modules[targetMod].classes![targetCls])
        doc.modules[targetMod].classes![targetCls] = { methods: {} };
      Object.assign(doc.modules[targetMod].classes![targetCls].methods, present);
      Object.keys(present).forEach((m) => projected.add(m));
    }
    // `ToolRegistry.agent` — the reference constructs the registry with a
    // back-reference to its owning agent (`ToolRegistry(self)`, stored as public
    // `self.agent`, `core/agent/tools/registry.py:32`). TS does not extract the
    // registry as a separate OBJECT: its methods are declared directly on
    // SWMLService (a `toolRegistry` Map field), which is what the projection above
    // encodes. When the registry and its agent are the SAME object, the
    // back-reference is `this` — as reachable in TS as in Python, simply already in
    // hand. Same fold cpp applies for the same reason, and lock-step with
    // enumerate-surface.ts.
    //
    // Gated on the projection having produced the class, so this can never emit a
    // member for a class the port does not present. `PromptManager` is NOT folded
    // here: TS ships it as a real distinct class carrying a real `agent` field,
    // collected by the ordinary property walk.
    {
      const regMod = 'signalwire.core.agent.tools.registry';
      const regCls = doc.modules[regMod]?.classes?.['ToolRegistry'];
      if (regCls && Object.keys(regCls.methods).length > 0 && !regCls.methods['agent']) {
        // The reference annotates it `agent: Any` → `returns: 'any'`; match that
        // rather than narrowing, so the two sides compare equal.
        regCls.methods = Object.fromEntries(
          Object.entries({
            ...regCls.methods,
            agent: { params: [{ name: 'self', kind: 'self' }], returns: 'any' },
          }).sort(),
        ) as Record<string, CanonicalSignature>;
      }
    }

    // Drop projected methods only from AgentBase (SWMLService keeps its own).
    if (abEntry) {
      for (const m of projected) delete abEntry.methods[m];
      if (Object.keys(abEntry.methods).length === 0) {
        delete doc.modules['signalwire.core.agent_base'].classes!['AgentBase'];
        if (Object.keys(doc.modules['signalwire.core.agent_base'].classes ?? {}).length === 0) {
          delete doc.modules['signalwire.core.agent_base'];
        }
      }
    }
  }

  // paginate() inheritance projection. Python's `ReadResource.paginate()` is
  // inherited by every read-only resource that extends it; the griffe oracle
  // records it not only on `ReadResource` but on each concrete read-only subclass
  // (FabricAddresses / FaxLogs / MessageLogs / VideoRoomSessions / VoiceLogs).
  // The TS enumerator walks only OWN members, so a generated subclass that
  // `extends ReadResource` (crud_base.base === 'ReadResource') has the method at
  // runtime but not in its own-member list. Mirror the reference: inject the
  // canonical `paginate` signature onto every class whose crud_base binds
  // `ReadResource`, so the inherited method compares equal. (Writable CRUD
  // resources — crud_base.base of CrudResource/CrudWithAddresses/FabricResource —
  // do NOT get it: the oracle records paginate only on the read-only leaves.)
  {
    const readBaseEntry =
      doc.modules['signalwire.rest._base']?.classes?.ReadResource?.methods?.paginate;
    if (readBaseEntry) {
      for (const me of Object.values(doc.modules)) {
        for (const ce of Object.values(me.classes ?? {})) {
          if (ce.crud_base?.base === 'ReadResource' && ce.methods.paginate === undefined) {
            ce.methods = Object.fromEntries(
              Object.entries({ ...ce.methods, paginate: readBaseEntry }).sort(),
            );
          }
        }
      }
    }
  }

  // AI-Chat surface reconciliation (signalwire.ai_chat.client). See the map
  // definitions above for the rationale. Applied here as a contained post-pass so
  // the walk stays untouched: (1) splice canonical option-object method sigs,
  // (2) drop super()-forwarding error-subclass __init__, (3) synthesize the
  // response-model dataclass __init__ (they are TS interfaces, not walked classes).
  {
    const aiChat = doc.modules[AICHAT_MODULE]?.classes;
    if (aiChat) {
      // (1) Splice the canonical oracle signatures onto AIChatClient's methods.
      const client = aiChat['AIChatClient'];
      if (client) {
        for (const [key, params] of Object.entries(AICHAT_METHOD_PARAM_OVERRIDES)) {
          const method = key.slice(`${AICHAT_MODULE}.AIChatClient.`.length);
          if (client.methods[method]) {
            client.methods[method] = { params, returns: client.methods[method].returns };
          }
        }
      }
      // (2) Drop the error subclasses' forwarding __init__.
      for (const sub of AICHAT_SUBCLASS_DROP_INIT) {
        if (aiChat[sub]) delete aiChat[sub].methods['__init__'];
      }
      // (3) Synthesize the response-model dataclass surface (TS interfaces): the
      // auto-`__init__` PLUS each public field as a `(self)→T` accessor — the
      // reference @dataclass surfaces both the ctor and every field accessor.
      for (const [model, params] of Object.entries(AICHAT_RESPONSE_MODEL_INIT)) {
        if (!aiChat[model]) aiChat[model] = { methods: {} };
        const methods: Record<string, CanonicalSignature> = {
          __init__: { params, returns: 'void' },
        };
        for (const p of params) {
          if (p.kind === 'self') continue;
          methods[p.name] = { params: [{ name: 'self', kind: 'self' }], returns: p.type ?? 'any' };
        }
        aiChat[model].methods = Object.fromEntries(Object.entries(methods).sort());
      }
    }
  }

  // Logging idiom fold — lock-step with enumerate-surface.ts. See the table
  // definitions above for the ruling and the evidence. Every fold is guarded on
  // its reference target so a rename on either side fails LOUD.
  {
    const { refFunctions, refMembers } = loadReferenceSignatureIndex();
    const logMod = doc.modules[LOGGING_CONFIG_MOD];
    if (logMod) {
      const refFns = refFunctions.get(LOGGING_CONFIG_MOD) ?? new Set<string>();
      const haveFns = new Set(Object.keys(logMod.functions ?? {}));
      const foldable = (target: string): boolean => refFns.has(target) && haveFns.has(target);

      for (const [cls, target] of Object.entries(LOGGING_CLASS_FOLDS)) {
        if (logMod.classes?.[cls] && foldable(target)) delete logMod.classes[cls];
      }
      if (logMod.functions) {
        for (const [fn, target] of Object.entries(LOGGING_FUNCTION_FOLDS)) {
          if (logMod.functions[fn] && foldable(target)) delete logMod.functions[fn];
        }
      }
    }

    for (const [key, members] of Object.entries(PER_INSTANCE_LOGGER_MEMBERS)) {
      const idx = key.lastIndexOf('.');
      const mod = key.slice(0, idx);
      const cls = key.slice(idx + 1);
      const clsEntry = doc.modules[mod]?.classes?.[cls];
      if (!clsEntry) continue;
      const declared = refMembers.get(key);
      for (const m of members) {
        // Guard: only drop while the reference does NOT declare it. If the oracle
        // records it again, keep the port copy so the two compare.
        if (declared?.has(m)) continue;
        if (clsEntry.methods[m]) delete clsEntry.methods[m];
      }
    }
  }

  // Sort modules + functions deterministically
  const sortedModules: Record<string, ModuleEntry> = {};
  for (const k of Object.keys(doc.modules).sort()) {
    const m = doc.modules[k];
    const out: ModuleEntry = {};
    if (m.classes && Object.keys(m.classes).length > 0) {
      out.classes = Object.fromEntries(Object.entries(m.classes).sort());
    }
    if (m.functions && Object.keys(m.functions).length > 0) {
      out.functions = Object.fromEntries(Object.entries(m.functions).sort());
    }
    sortedModules[k] = out;
  }
  doc.modules = sortedModules;

  // CONSTRUCTION CONTRACT (§10) — emitted AFTER the post-passes so it stays in
  // lockstep with the `__init__` set they leave behind: a class whose ctor was
  // dropped (the AI-Chat error subclasses inherit AIChatError's) must not keep a
  // construction entry, and a class whose `__init__` was SYNTHESIZED (the response
  // models are TS interfaces, never walked as classes) must gain one.
  for (const key of Object.keys(CONSTRUCTION)) {
    const idx = key.lastIndexOf('.');
    const cls = doc.modules[key.slice(0, idx)]?.classes?.[key.slice(idx + 1)];
    if (!cls || !cls.methods['__init__']) delete CONSTRUCTION[key];
  }
  for (const [model, params] of Object.entries(AICHAT_RESPONSE_MODEL_INIT)) {
    const entry: Record<string, ConstructionParam> = {};
    for (const p of params) {
      if (p.kind === 'self' || !p.name) continue;
      entry[p.name] = { type: p.type ?? 'any', required: p.required !== false };
    }
    if (Object.keys(entry).length > 0) CONSTRUCTION[`${AICHAT_MODULE}.${model}`] = entry;
  }
  doc.construction = renderConstruction();

  if (failures.length > 0) {
    console.error(`enumerate-signatures: ${failures.length} translation failure(s)`);
    for (const f of failures.slice(0, 30)) {
      console.error(`  - ${f.message}`);
    }
    if (failures.length > 30) console.error(`  ... (${failures.length - 30} more)`);
    if (strict) process.exit(1);
  }

  const rendered = JSON.stringify(doc, null, 2) + '\n';
  if (stdoutFlag) {
    process.stdout.write(rendered);
  } else {
    fs.writeFileSync(outputPath, rendered);
    const nMods = Object.keys(doc.modules).length;
    let nMethods = 0,
      nFuncs = 0,
      nClasses = 0;
    for (const m of Object.values(doc.modules)) {
      nClasses += Object.keys(m.classes ?? {}).length;
      for (const c of Object.values(m.classes ?? {})) nMethods += Object.keys(c.methods).length;
      nFuncs += Object.keys(m.functions ?? {}).length;
    }
    console.log(
      `enumerate-signatures: wrote ${outputPath} (${nMods} modules, ${nClasses} classes, ${nMethods} methods, ${nFuncs} functions)`,
    );
  }
  return 0;
}

main();
