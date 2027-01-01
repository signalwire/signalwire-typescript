# Changelog

All notable changes to `@signalwire/sdk` are documented here. This project
follows [Semantic Versioning](https://semver.org/).

## 3.20.2 (2027-01-01)

Ports Python SDK 3.20.1.

### Fixed

- The `SwaigRequest` tool-call `id` description named parts of the
  platform's build. It now describes what a webhook sees: the id the
  platform makes for Gemini, and the same id on a retry after a failed
  connection or a 5xx.

## 3.20.1 (2027-01-01)

### Changed

- `ConfigLoader` substitutes `${VAR}` into values after parsing the file, not
  into its text before. A variable's value is used as it is: an escape such
  as `\n` in it stays two characters, where the JSON parser used to decode
  it, and a value's quotes and backslashes no longer break the file.
  `getConfig()` returns a deep copy, with values substituted as before.
- An agent reads its config file's `service` section, and a `WebService` its
  own, with `getSection()`, as the Python SDK does, so `"${PORT|3000}"` is
  the number `3000` and `"${CORS|false}"` is `false`. A `WebService` read
  `"false"` as true.

### Fixed

- A config file whose `${VAR}` value holds a backslash (any Windows path) or
  a double quote loads. Such a file didn't parse, and the service fell back
  to its defaults, TLS off included. A placeholder outside a JSON string
  (`"port": ${PORT}`) is still read, with a `DeprecationWarning`. Basic-auth
  credentials stay text, so a password of digits or with a leading zero is
  kept as written.
- `ConfigLoader.getSection()` substituted a value twice, so a variable whose
  value held `${...}` was expanded again. Every reader substitutes once.
- `ConfigLoader.getSection()` and `substituteVars()` keep digits a number
  can't hold exactly as a string, rather than rounding them, and leave a
  `Date`, `Map` or other non-JSON object as it is.
- `ConfigLoader.get()` and `has()` follow only a value's own keys
  (`get('toString')` gave a function), `has()` is false for a path through
  `__proto__` or `constructor`, as `get()` already ignored one, and
  `substituteVars()` keeps a `"__proto__"` key as a key.
- `enableDebugEvents()` puts `debug_webhook_url` and `debug_webhook_level` in
  the AI params, where the platform reads them, as the Python SDK does. At
  the top of the `ai` verb they were ignored, so no debug event was sent.
  The webhook carries the agent's SWAIG query params, as its other webhooks
  do, and a `BedrockAgent` keeps them in its params.
- The `answer`, `record_call` and `set` verbs an agent renders are checked
  against the schema, as the Python SDK checks them, so a bad `recordFormat`
  throws rather than sending SWML the platform refuses.
- The `custom-path`, `multi-agent`, `multi-endpoint` and
  `swmlservice_ai_sidecar` examples honour `$PORT`.
- Comments, docs and tests describe what the platform does, without naming
  how it is built; lint now checks for it.

## 3.20.0 (2027-01-01)

Parity with signalwire-python 3.20.0.

### Deprecated

- `FunctionResult.waitForUser({ timeout })`. The number was documented as
  seconds but is a count of turns: each caller turn lowers it by one, as does
  a silence that runs out `attention_timeout`, and the agent waits only while
  it is 1, so `timeout: 30` didn't wait at the time but 29 turns later. It is
  still sent as given, with a `DeprecationWarning` the first time. Use
  `enabled: true` (the same as `1`) or `answerFirst: true` (the same as `2`);
  how long the agent waits is the `attention_timeout` AI param.

### Fixed

- `waitForUser({ enabled: false })` sent `false`, which the platform ignores,
  so it didn't cancel a wait an earlier result set. It sends `0`, which does.
  A `null` timeout is read as none given.
- `waitForUser()`'s documentation: the agent waits for the caller up to
  `attention_timeout` and then takes its turn (before the caller's first
  words, up to `outbound_attention_timeout`, and the call ends);
  `answerFirst` starts the wait after the caller's next turn, not before the
  greeting.
- `CallSimulator.waitingForUser` counts caller turns as the platform does:
  `"answer_first"` and numbers wait once the count reaches 1, `false` no
  longer cancels a wait, and true strings and fractional numbers are read as
  the platform reads them. A call starts waiting when its params say so: the
  `wait_for_user` param, an outbound `direction`, or `speak_when_spoken_to`.
- The DataMap runner in `swaig-test` reads a number in a switch string (such
  as `input_args_as_params`) with the Python SDK's whitespace rules.

## 3.19.3 (2026-12-31)

### Fixed

- TLS set in a config file is read under the Python SDK's keys:
  `security.ssl_enabled`, `ssl_cert_path`, `ssl_key_path` and `domain`. The
  SDK read only `security.ssl.{enabled,certPath,keyPath,domain}`, so a file
  written the Python way was ignored and the agent served plain HTTP without
  a warning. The earlier spelling still works, and the flat keys win over it.
  `validateSslConfig()` and `getSslContextKwargs()` now see a file's paths.
  The file's `allowed_hosts`, `cors_origins`, `use_hsts` and `hsts_max_age`
  set the matching `SecurityConfig` fields; a value the Python SDK refuses
  there throws when the service is constructed.
- SWAIG tool tokens are minted in urlsafe base64 with their `=` padding, as
  the Python SDK mints them. Without it, the Python SDK's decoder refused two
  token lengths in three. Tokens without padding are still accepted.
- The `Authorization` scheme is matched without regard to case (RFC 7235) in
  `AuthHandler` and in a direct `handleRequest()` call, as the served routes
  already matched it: `basic ...` and `bearer ...` work.
- `ConfigLoader` types a substituted `".5"` or `"5."` as a number, as the
  Python SDK does.

## 3.19.2 (2026-12-31)

### Fixed

- `parsePostPromptData()` turned a summary that was JSON but not an object
  into a re-serialization of the value: `1.0` became `"1"`, `["a", "b"]`
  became `'["a","b"]'` and `null` became `"null"`. A list, number or boolean
  is now kept as the text the model wrote, without its code fence, and `null`
  gives `{}`, as for no summary. A JSON string is still its value.

## 3.19.1 (2026-12-30)

### Changed

- The AI chat gateway takes the page context a widget sends as
  `userVariables`, the name a voice call uses, as well as `user_meta_data`.
  Given both, their keys are merged and `userVariables` wins. The result has
  the same checks (each field an object, the merged result at most 8 KiB
  serialized) and is forwarded as `user_meta_data`. A malformed
  `userVariables` gets `400 userVariables must be an object`.
- A chat conversation's SWML request carries the visitor's data as
  `vars.userVariables`, where a voice call's are, so `userVariables()` serves
  both; the chat docs show it. The post-prompt module's notes on how voice and
  chat payloads differ cover chat's voice-named fields: `raw_call_log`,
  `SWMLVars.userVariables` and `post_prompt_data.parsed`.

### Fixed

- `parsePostPromptData()` returned `{ substituted: ... }` as the summary when
  `post_prompt_data` held `substituted` and nothing parsed, as for a prose
  answer. The prose is the summary, as `{ summary: ... }`.
- The post-prompt helpers (`parsePostPromptData()`, `stripJsonFence()`,
  `dialogueTurns()`, `callerTurns()`) count whitespace as Python does: U+001C
  to U+001F are whitespace and a byte order mark (U+FEFF) isn't. A summary
  of only separators is no summary, and a fence padded with them unwraps.

## 3.19.0 (2026-12-24)

### Added

- `AgentBase.setStatusCallback(statusUrl, statusEvents)` sends an inbound
  call's states (`created`, `ringing`, `answered`, `ending`, `ended`) to a
  URL, as `connect`'s status callback does for an outbound call: the agent's
  document starts with the `set_status_callback` verb, before the answer, so
  it can send `ringing` and `answered`. `addPreAnswerVerb()` takes the verb
  too, and the bundled schema has it.
- RELAY's `Call.setStatusCallback(statusUrl, statusEvents)` and REST's
  `client.calling.setStatusCallback(callId, status_url, { status_events })`
  do the same for a call you control.
- The agent setter and the RELAY method check the URL (http or https,
  printable ASCII, at most 8192 bytes) and the states (any case) as the
  platform does, and throw for a mistake. In the agent's SWML a variable may
  sit anywhere in the URL or in one state; RELAY expands none. The REST
  command sends what it's given: the platform answers 200 and reports a
  refusal later as a `calling.error` event.

### Fixed

- `PromptObjectModel.fromJson()` and `fromYaml()` throw "Each section must
  be an object, got <type>" for a section that isn't an object; one after
  the first threw a `TypeError` partway through.

## 3.18.2 (2026-12-11)

### Fixed

- The AI chat gateway answered every `log`, `start` or `end` the chat
  service refused with a `502 chat service error`. A page reopening a
  stored handle whose conversation had expired got one. It now answers
  `404 {"error": "conversation not found"}` for a conversation that's gone,
  so the page can start a new one; `429` for a rate limit; `409` for a turn
  still running; and `502` for any other refusal. `end` on a conversation
  that's already gone answers `{"status": "ended"}`. A chat service it
  can't reach, or that sends nothing for the client's read idle timeout
  before it starts answering, is a `502 {"error": "chat service
  unavailable"}`, `chat` included.
- `ai_sidecar`'s `direction` takes either leg alone as well as both, as the
  platform now does; the bundled schema required both.

### Changed

- The AI chat gateway logs each answer it gives for a chat service that
  refused or couldn't be reached, with the conversation id (never the
  handle), the method and how long the service took, and warns when the
  service hasn't started answering after 5 seconds
  (`SLOW_UPSTREAM_SECONDS`).

## 3.18.0 (2026-12-02)

### Fixed

- `toggleFunctions()` and `setMetadata()` reached no other tool of the
  agent. The platform scopes both by each tool's `meta_data_token`, and a
  tool without one gets a token from its URL, so a secure tool, whose URL
  carries a token of its own, sat in a scope of its own. An agent's tools,
  DataMap tools included, now share one `meta_data_token`, stable for the
  agent (a hash of its name and route, the same as the Python SDK's), so a
  tool's toggle turns its other tools on and off and they share metadata. A
  tool's own `meta_data_token` (in `extraFields`) still wins.

### Changed

- `toggleFunctions()`'s `active` may be a number of calls the function
  stays on for.
- `CallSimulator` scopes toggles and metadata as the platform does: a toggle
  reaches only the tools that share the calling tool's `meta_data_token`;
  each tool request carries its token's `meta_data` and the token;
  `set_meta_data` and `unset_meta_data` change the token's store; a tool's
  own `meta_data` starts its token's; and a numeric toggle counts down with
  each call that runs.

## 3.15.3 (2026-11-23)

### Fixed

- A tool's soft argument check runs for every schema. Its validator was
  strict, so a schema with a `format` (`email`, `date-time`, `uri`) or a
  keyword Ajv doesn't recognize failed to compile, and the check was
  skipped with only a debug log. Unknown keywords are now ignored, and
  Draft-7's formats are checked with the new `ajv-formats` dependency, as
  Python's jsonschema-rs checks them, so `'not-an-email'` for a
  `format: 'email'` argument warns. `idn-email`, `idn-hostname`, `iri` and
  `iri-reference` aren't checked, and a few edge cases differ from Python's.
  Any other format is ignored. (Python 3.15.2 fixed its own silently skipped
  check.)
- Docs and JSDoc that disagreed with the code:
  - `stepsOffering()`'s parameter is `functionName`.
  - `setMultilingual()` sends its config as given, without the voice checks
    of the other voice methods.
  - `Dialer` takes `url` or `swml`, exactly one of them.
  - The record's key is the service's `namespace` when it has one.
  - `pay()`'s `aiResponse` is set after the pay verb, not before it, and
    the JSDoc documents it.

## 3.15.1 (2026-11-21)

### Changed

- The docs for `setAgentVoice()` and `setFallbackVoice()` drop their note on
  platform releases, and an earlier entry here drops the platform commit it
  cited. Comments, tests, the bundled SWML schema's descriptions and the
  generated SWAIG, SWML and RELAY types no longer cite the platform's
  source. The API reference's `hold()` signature shows the duration string
  its `timeout` has taken since 3.13.0.
- A test pins what an agent with no voice settings renders, as it always
  has: a voice given as one string is still sent as its voice, engine and
  model, and numeric params are still numbers.

## 3.15.0 (2026-11-21)

### Added

- `setAgentVoice()` sets the agent's own voice (the AI verb's `voice`), for
  a language with none of its own, and `setFallbackVoice()` the voices tried
  once a language's or the agent's have all failed, before the platform's
  own last resort (`fallback_voice`). Each takes one voice or a list of up
  to 8, and the per-request copy carries both. The AI verb's key check
  accepts both keys, which the published schema doesn't list yet
  (`PLATFORM_KEYS_AHEAD_OF_SCHEMA`).

## 3.14.0 (2026-11-20)

Parity with signalwire-python 3.14.0: gather questions the platform says
itself, and `send_sms` typed as the spec's SMS bodies.

### Added

- Gather questions the platform says itself: `setGatherInfo({ sayQuestions:
  true })` has the platform say each question word for word when the gather
  reaches it, the model being told the caller was just asked it; the answer
  still goes through `gather_submit`. A question's `say` overrides it, and
  `false` is emitted so the model asks that one. `GatherInfo` takes
  `sayQuestions` and `GatherQuestion` takes and exposes `say`. A realtime
  model asks every question itself, and a platform build without it ignores
  the setting and the model asks.

### Changed

- The builder's `send_sms()` is typed as one of the SMS bodies the spec
  allows: `to_number`, `from_number` and a `body` or `media`. It was an open
  object. `cond`, `sleep`, `unset` and `return` already took the bodies
  Python 3.14.0 now types (#151-#154).

## 3.13.0 (2026-11-20)

Parity with signalwire-python 3.13.0: `signalwire.operations`, its task
packs and two prefabs built on them, and fallback voices.

### Added

- `@signalwire/sdk/operations`: an agent written as what it can do for a
  caller. Each operation is a class that extends `Operation`, with `Field`
  properties, a `static description` the model reads, and
  `prepare(call, values)`, which returns a `Change` or throws `Need` or
  `Refuse`. The SDK generates the tools, steps, gates and the call's record
  in `global_data`, and runs every change the same way: read back, one yes,
  the writes, the record. A request made while another change waits is
  combined with it, set aside, or refused by per-operation hooks.
  `ServiceAgent` is the prefab; `new Operations(opts).install(agent)` puts
  it on any `AgentBase`, adding to the agent's own prompt sections, steps
  and initial step rather than replacing them. Money is exact, kept as the
  reference's `Decimal` writes it, in the currency each change or the
  service gives (`currency`, `formatMoney`, `CURRENCIES`, `moneyFormat`);
  the medium is given (`medium`) or found on each call's first request;
  every generated string has a key in `DEFAULT_WORDING` that `wording`
  replaces; the rules change by key; and `namespace` names everything a
  service generates, so two can share an agent. The record carries a
  version (`v`). See docs/operations.md.
- `@signalwire/sdk/operations/infobot`: `InfoBotKnowledge` answers from a
  corpus with a search you supply (sync or async) and your own ranking and
  grounding rules, and can take a caller's details for a follow-up;
  `Continuity` carries a conversation between voice and chat; and
  `sayIntoCall` speaks on a live call through the REST API.
- Task packs, against your own backend given as functions: `Appointments`,
  `Messages` and `Payments` (a card payment the model never hears: the
  amount comes from your `charge` function, the platform's pay verb takes
  the card, and the outcome is read from what the platform recorded).
  `Change.then` tells the model what to do once a change is made.
- `FrontDeskAgent` (with `Department`) and `PersonalAssistantAgent`: a
  business's front desk and an assistant for one person, who screens
  callers and puts them through with a whisper the person accepts with a
  key, and otherwise takes a message or books time.
- `Dialer` places an outbound call to an agent only once every check
  passes (`consented`, `callingHours` read on the callee's own clock, or
  your own), and otherwise throws `NotPlaced` with the reason and makes no
  request.
- `new CallSimulator(agent, { requestFields })` adds fields such as
  `caller_id_num` to every tool request, as the platform sends them.
- Fallback voices: a voice can be a list of up to 8 in the
  `engine.voice:model` form, the first speaking and the rest tried in order
  when it fails, in `addLanguage()`, `FunctionResult.changeVoice()` and
  `setMultilingual()`'s languages. `setDefaultVoice()` sets the SWML
  variable `default_voice` before the AI verb, for every voice the agent
  leaves out, by language. `CallingErrorEvent` types a voice failure's
  fields: the voice that failed and why, the one that took over
  (`fallbackIndex`, `fallbackSource`), and `fatal`.
- Durations: `setEndOfSpeechTimeout()`, `setSpeechEventTimeout()` and
  `hold()`'s timeout take strings such as `'1.5s'`, `'500ms'` or `'2m'`, as
  the AI params counted in milliseconds and `hard_stop_time` do.

TypeScript has no keyword arguments or decorators: options are objects,
an operation registers with `agent.operation(Class, opts)`, and a lookup is
`fn(call, args)` with its `fields` given. `prefilled()`, `LegStore` and
`Dialer.place()` are async.

### Deprecated

- `ConciergeAgent`, whose availability check answers yes for any listed
  service with no calendar behind it; use `FrontDeskAgent` with
  `Appointments` and `InfoBotKnowledge`. `ReceptionistAgent`; use
  `FrontDeskAgent`. `FAQBotAgent`; use `InfoBotKnowledge`. Each still
  works, and emits a `DeprecationWarning` once when it's made.

### Changed

- `addLanguage()` splits a voice in the `engine.voice:model` form into
  `voice`, `engine` and `model`, as the reference does; it was sent whole.
- A vouched tool's `data_supplied_by_user` argument now asks the model
  whether the user gave the details the call needs themselves. It asked
  whether every other argument was what the user said, and a model
  answered that honestly with false for a tool whose arguments include an
  id it had looked up, so the tool was refused again and again.

## 3.12.2 (2026-11-20)

Parity with signalwire-python 3.12.2.

### Added

- `Call.ring(extra?)` sends 180 Ringing on an inbound call without answering
  it (`calling.ring`). Like answering, ringing takes control of the call, so
  it can't be passed afterwards.
- `SwaigRequest` types `tool_call_id`, the id of the model's tool call, so
  a webhook can tell a resend from the model calling again (porting-sdk's
  SWAIG specs).

### Fixed

- `Proposal.propose()` and `askAgain()` set `semantic_state` in an action of
  its own before the read-back's `say`. When the caller talked over the
  read-back, the platform skipped the rest of that action, so the state was
  never recorded and the confirm gates judged the yes against the previous
  read-back. The read-back is still the proposal's first turn.
- `Proposal`'s confirm gates refuse a yes with `backToBackFunctions(false)`,
  which the platform keeps for the call, so after one refused yes every
  later tool result, a lookup included, had to be followed by words.
  `propose()`, `askAgain()` and `complete()` now turn chaining back on
  (`'forever'`, the call's default); `complete()` puts it ahead of anything
  the result already has.
- The REST client's retry honors a `Retry-After` HTTP-date, in any of its
  three forms, as well as delta-seconds (#125). A date without a zone is UTC;
  a past date retries at once; a negative or non-finite delay, or a value
  that's neither form, leaves the computed backoff.
- The docs say that `setDynamicConfigCallback()` replaces callbacks
  `addPerCallConfig()` added before it, so the order of the two calls matters
  (#177).

## 3.11.0 (2026-11-20)

Parity with signalwire-python 3.11.0: verb bodies, checked hooks, a schema
path that has to load, and the RELAY host.

### Added

- `SchemaUtils.loadError` says why the schema at `schemaPath` couldn't be
  loaded (`'no such file'`, or the parse error), or is `null`.
- The builder's generated verb methods are typed from the schema for verbs
  whose body isn't an object: `cond()` takes its conditions,
  `unset()` a name or a list of names, and `sleep()` a SWML variable too.

### Changed

- A verb body that isn't a JSON value (`undefined`, `null`, a function, a
  bigint, a non-finite number, a `Map`, a `Set` or another class instance)
  throws a `TypeError` wherever a verb is added, with validation off too.
- A `sleep` duration must be a positive number of milliseconds or `-1`, and
  not a boolean, with validation on: the platform errors on `0` and does
  nothing useful with other negatives (#149).
- `addPreAnswerVerb()`, `addAnswerVerb()`, `addPostAnswerVerb()` and
  `addPostAiVerb()` check the verb when it's added, so a bad config throws
  there instead of when the SWML is rendered (#148). They take any body
  `addVerb()` does.
- An explicit `schemaPath` that's missing or isn't valid JSON throws when the
  service or agent is created, naming the path and the cause, instead of
  falling back to the bundled schema (#146). It's read relative to the
  working directory, once: per-request copies share it.
- The RELAY client's `SIGNALWIRE_RELAY_HOST` is the documented way to set
  its host; `SIGNALWIRE_SPACE` is still read after it, for compatibility.

### Fixed

- Without a full validator, the fallback found a verb's required fields only
  when they were declared inline. It now follows `$ref`s and union branches,
  so an empty `send_sms` is refused (#150).
- `RelayClient.dial()`'s `maxDuration` is documented in seconds, as the
  platform applies it, not minutes (#98).
- An empty `SIGNALWIRE_RELAY_HOST` or `SIGNALWIRE_SPACE` (or `host` option) is
  skipped, as the reference skips it: the RELAY client used an empty host.
- The Fabric subscriber example mints its token with the subscriber's email.
  A reference that matches no subscriber creates a new one, so minting with
  the subscriber's id left a stray subscriber on every run (#188).

## 3.10.3 (2026-11-18)

Parity with signalwire-python 3.10.3: the `spoken` history mode, and a call
simulator that shows what the model gets after each step's history mode,
checked against the platform (end and reset steps, proposal changes).
A platform release without the behavior below treats `spoken` as
`default`.

### Added

- History mode `spoken`, for `Step.setHistory()` and `Context.setHistory()`
  (`HISTORY_MODES`): earlier step instructions, tool calls, tool results and
  turn-scoped system notes (tool prompts, `ai-msg` injections, a gather's
  preamble) leave the model's context for the rest of the call, and every
  spoken turn stays, `say` actions included. An agent turn that spoke and
  called a tool keeps its words. Use it at a stage boundary where the caller's
  earlier requests must stay but the finished stage's tool results shouldn't.
- `CallSimulator.modelView()` gives the conversation the model gets now,
  after each step's history mode: the step's instructions injected before the
  next request, the exchange that entered a step kept, a result's `say` held
  after the call's result and notes, and the step's text expanded again when a
  value it reads changes. `gateConversation(gate)` gives the dialogue a gate
  judges (its `since` mark, a proposal, or the window, then `history`
  entries), and `historyMode()` the current step's mode.
- The simulator runs a `post_process` result's actions after the model's
  reply, given with `agentSays()`; a newer such result replaces actions still
  waiting. A proposal and a gate mark date from the start of the result's
  action list.

### Fixed

- `FunctionResult.pay()` runs `pay` before the `set` of `ai_response`. SWML
  `set` expands `${pay_result}` when it runs, so setting it first gave the
  model an empty payment status (#231; signalwire-python#176, 3.10.3).

### Changed

- The docs describe the platform's history behavior: `hide`, `isolate` and
  `spoken` keep the exchange that entered the step (the call whose action
  changed it, its result, notes and `say`), a `post_process` change keeps its
  call and what followed, and `next_step` keeps nothing; a consolidation
  summary stays under `hide` and `spoken`; the step's text is expanded again
  when a value it reads changes; `updateSettings()` merges per key; and a
  proposal or mark dates from the start of the result's action list. A new
  Contexts and Steps Guide section, Conversation History Between Steps,
  covers when each mode applies.

## 3.9.0 (2026-11-13)

Parity with signalwire-python 3.9.0: tool-name and reset checks, a
`noBargeNextResponse()` action, and doc fixes after 3.8.0. It's the first
release with the 3.8.0 changes below.

### Added

- Rendering logs `tool_named_but_not_offered`, once each, when a step that
  lists its functions names a registered tool it doesn't offer: in its text,
  its criteria, its context's prompt, a gather question, or a gate's output on
  one of its tools. The model reads the name and may call a tool it doesn't
  have. `namedTools(text, tools)` finds the names; a one-word name counts only
  in backticks or before "(".
- `FunctionResult.noBargeNextResponse()` has the next spoken reply play whole,
  with what the caller says during it held until after it. It needs a platform
  release that has the action.
- Rendering logs `step_reset_is_terminal` for a step with a reset, whose text
  the platform never runs, and `context_reset_without_system_prompt` for a
  context's consolidate, full reset or user prompt, which act only with a
  system prompt. Each is logged once, across per-request copies too.
- `new CallSimulator(agent, { checkToolMentions: true })` rejects a call with
  `ToolMentionError` when its result names a tool the step it leaves the call
  in doesn't offer.

### Fixed

- The docs said a slow tool can run more than once on a retry; since 3.8.0 the
  agent answers a retry with the first attempt's result. They now say the
  record is kept per process, so with several replicas a retry that reaches
  another one runs the tool again.
- `Context.setIsolated()` says what the platform does: it drops every entry
  but the base prompt, rather than the whole conversation.
- The step reset methods say what the platform does: a step with a reset is
  terminal. The `next_step` schema is rewritten when a step loads, not every
  turn.

## 3.8.0 (2026-11-13)

Tagged but not published: its changes first ship in 3.9.0.

Parity with signalwire-python 3.8.0, the voice-agent toolkit: newer semantic
gate keys, tool outcomes and options, tool middleware with retry dedupe, the
caller's own words, speech helpers, conversation patterns and a call
simulator. The gate keys, `semantic_gate_dialogue`,
`unavailable_function_response`, `semantic_gate_mark` and `expected_answer`
need a platform release that has them: one with gates but without a key
refuses the function, as it treats an unknown gate key as an error.

### Added

- Semantic gates take the platform's newer keys. `new SemanticGate(question,
threshold, onFail, { dialogue, history })` sets the dialogue one gate
  judges, `'window'` or `'proposal'` and 1 to 100 entries, in place of the
  agent's; every gate of a function must set the same ones, as the platform
  requires, and rendering throws when they differ. `unclear: true` asks yes,
  no or unclear, and `onUnclear` is what the model gets for an unclear
  answer. `since` anchors a gate's dialogue at a mark your code sets with the
  new `FunctionResult.setSemanticGateMark(name)` action.
  `setSemanticGates({ dialogue })` sets the agent's `semantic_gate_dialogue`.
- `setUnavailableFunctionResponse(text)` sets what the model is told when it
  calls a tool it can't use now, with `${function}`, `${tools}` and
  `${steps}`.
- `defineTool({ vouched: true })` adds a required boolean argument,
  `data_supplied_by_user`, in which the model says every argument came from
  the caller. Unless it's true, the handler doesn't run, and the model is
  told to get the answer from the caller first.
- `ToolRefusal`: throw `new ToolRefusal(toolResult, toolPrompt)` from a
  handler or middleware to decline a call with an outcome you know. It
  bypasses the `onError` hooks.
- `FunctionResult.backToBackFunctions(value)` sets whether the model may call
  another function right after a result (`true`, `false` or `'forever'`).
- `FunctionResult.refreshStep(name)` enters the current step again, so step
  text that shows `${global_data.*}` values, which are expanded once on
  entry, shows the new ones.
- `Step.setExpectedAnswer(digits)` (or `{ minDigits, maxDigits }`), the
  `expectedAnswer()` helper and a gather question's `expectedAnswer` tell the
  recognizer how many digits the caller's answer has, so it ends its wait
  once they're said.
- `defineTool({ nullableOptional: true })` and
  `setNullableOptionalParameters()` let the model send null for optional
  arguments, as strict provider schemas require; a null reaches the handler
  as an argument not given.
- `defineNativeTool(name, description, parameters?, fields?)` defines a
  function the platform implements itself, sent with `web_hook_url:
"native"`, under your own description.
- Tool middleware: `addToolMiddleware(fn)` and `defineTool({ middleware })`
  run `fn(name, args, rawData, callNext)` around tool calls; `callNext`
  returns a promise of the handler's result. On `SWMLService` too, so a
  plain service's tools have them.
- A transport retry of a tool request no longer runs the tool twice.
  SignalWire sends a request again, with the same `tool_call_id`, after a
  timeout, a failed connection or a 5xx; the agent answers the retry with
  the first attempt's result, and one that arrives while the first is still
  running waits for it. A call the model makes again has a new
  `tool_call_id` and runs. On by default, and shared with per-request
  copies; `setToolResendDedupe(false)` turns it off. The state lives in the
  process, so replicas each keep their own.
- The caller's own words in a handler: `callerTurns(rawData)` reads what the
  caller said from the request's conversation, and `defineTool({
needsConversation: true })` turns on `swaig_post_conversation` so requests
  carry it. `recordSpeechFinals()` and `speechFinals(callId)` keep the
  recognizer's finals with their word confidences, from the platform's
  `ai.speech_detect` events, and `onAiEvent(handler)` receives every AI
  event; the agent sets `event_webhook_url` to its new `/ai_events` endpoint
  for them (POST, JSON, size-limited, authenticated and signature-checked as
  the agent's other endpoints are). Register them on the agent, not in a
  per-request callback.
- Speech helpers: `sayDigits`, `sayLastDigits`, `sayMoney` and `numberWords`
  give the words a voice should say for digits and amounts, which
  `addPronunciation` can't fix, since the platform normalizes text before its
  pronunciation rules run. `sayMoney` takes a number, a bigint or a decimal
  string and rounds half up from its decimal digits. `readSpelled` reads what
  a caller spelled (letters, letter names, "S as in Sam", NATO words, "double
  l", digits), `spokenEmail` reads an address said aloud, and
  `spellingVariants` expands letters the recognizer confuses, with groups you
  supply.
- `Proposal` is the platform's confirm pattern: `propose()` reads a change
  back and records it in `semantic_state` in one action object, and
  `confirmGates()` gives the confirm tool the three gates (answered, agreed,
  read back) judged on the proposal's dialogue, with an `onFail` that quotes
  the proposal. `askAgain()` and `complete()` round it out.
- `RequestList` keeps what the caller asked for while the agent was busy, in
  the call's `global_data`, with step text that lists it, to take up when the
  current task is done.
- `CallSimulator` runs an agent's tools through a simulated call, checked as
  the platform checks them: the step's function list (with the platform's
  reply for a tool it won't run), the semantic gates from a callback, and
  each result's actions on the call's state. Tools run as the `/swaig` route
  runs them. `RequestRecorder` middleware records tool requests for
  `CallSimulator.replay()`.
- [Conversation Patterns](docs/conversation_patterns.md), a new guide.
- `ContextBuilder.stepsOffering(name)` lists the steps whose function lists
  name a tool. Rendering logs `tool_offered_by_no_step` once for a
  registered tool that no step offers, when every step lists its functions.

### Changed

- A tool handler that throws now tells the model the function failed before
  it finished, so whether it took effect is unknown, with a tool prompt not
  to tell the caller it worked or that it didn't. It used to return "Sorry, I
  couldn't complete that action. Please try again or contact support if the
  issue persists.", which let the model guess the outcome. The error is
  logged; the `onError` hooks and a tool's `errorMessage` still come first.
  `DEFAULT_SWAIG_ERROR_MESSAGE` is deprecated.
- A handler that returns an object with neither `response` nor `action` gives
  the model the object as JSON, and an empty object says the outcome is
  unknown. It used to answer "Function completed successfully", dropping the
  object. A handler that returns nothing answers "Function executed
  successfully"; it used to answer "undefined". Handler types allow `void`.
- A plain `SWMLService`'s `/swaig` route runs tools with the same rules as an
  agent's: the vouched check, middleware, the retry dedupe and the outcome
  rules.

## 3.7.2 (2026-11-12)

Parity with signalwire-python 3.7.7: the chat-session token fix, a plain
`SWMLService` on an `AgentServer`, the `isolate` history mode and the schema
validator warning.

### Added

- A step's or context's history mode can be `"isolate"`:
  `step.setHistory('isolate')`. While the agent is in the step, the model
  sees none of the earlier dialogue and none of the earlier step
  instructions, as with `"hide"`. When the agent leaves the step, the
  earlier dialogue comes back, and the step's own turns stay; the earlier
  instructions stay cleared, and what an earlier `"hide"` step hid stays
  hidden. Entering the step again isolates it again. On a context, it
  applies to every step that doesn't set its own mode. A platform without
  isolate treats it as `"default"`. Parity with signalwire-python 3.7.7.

### Fixed

- A chat session's post-prompt summary was refused with `403`, so its
  transcript never saved. The chat service fetches an agent's SWML under the
  conversation's id, so the SDK mints that SWML's tokens for the
  conversation, but the summary can arrive under the chat service's own call
  id, with the conversation's id as `conversation_id`. A token is now
  accepted when it names the request's `call_id` or its `conversation_id`,
  for post-prompt summaries and secure functions alike. A voice call, where
  the two are the same, is unchanged, and the token still has to name this
  call or conversation. A `call_id` that isn't a non-empty string is
  refused, and an accepted chat request logs no token mismatch. Parity with
  signalwire-python 3.7.4 (#166).
- `AgentServer` hosts a plain `SWMLService` next to its agents, as
  signalwire-python 3.7.6 does. Registering one made every request under its
  route answer with 500. Use `new AgentServer<SWMLService>()`:
  `AgentServer<T extends SWMLService = AgentBase>` is now generic over what
  it hosts, so `getAgent()` and `getAgents()` keep returning agents on a
  plain `new AgentServer()`. The service answers at its route with or
  without a trailing slash, under its own basic auth, and serves its
  `/swaig` endpoint and routing callbacks; the agent endpoints
  (`/post_prompt`, `/check_for_input`, `/debug`) aren't served for it.
- `SWMLService.asRouter()` returns a router whose routes are relative to
  the service's route, as the reference's `as_router()` does, so a host can
  mount it at any prefix. It returned the service's own app, so a service at
  `/menu` mounted at `/menu` served `/menu/menu`. The router's own routes
  and callbacks carry the service's security headers, CORS and basic auth,
  and it has no middleware for every path, so it leaves a host's other
  routes alone; a route you add to the router checks auth itself, as with
  `AgentBase.asRouter()`. A `SWMLService` route
  drops a trailing slash (`/menu/` is stored as `/menu`), as the reference
  does, so it's served the same mounted or on its own.
- A plain `SWMLService` serves its routing callbacks under its route
  (`/menu/sip`), as the reference does, and still at the bare path
  (`/sip`), where earlier releases served them. A callback registered after
  the service has served a request now answers; it used to throw.
- Where the SWML schema can't be compiled, as on a runtime that blocks code
  generation from strings (Cloudflare Workers), verb validation falls back
  to checking verb names and required fields, and now logs
  `schema_validator_unavailable` once instead of falling back silently, as
  signalwire-python 3.7.2 does.

## 3.7.1 (2026-10-14)

Parity with signalwire-python 3.7.1, and `onCallStart()` from its main branch (#118).

### Added

- Semantic gates take `visual_input`: how many of the caller's newest video
  frames the decision model sees with the gate, `true` for 1 or a whole
  number up to 5 (`MAX_VISUAL_INPUT`). `new SemanticGate(..., { visualInput })`
  sets it, and gate objects are checked by the platform's rule. 3.6.0
  refused the key, so a gate that looks at the caller's video could only be
  written in raw SWML.
- `AgentBase.onCallStart()` registers handlers that run when the call
  starts, before the AI's first turn: the counterpart of `onCallEnd()`. It
  wraps the platform's reserved `startup_hook` function. A handler receives
  the SWAIG request and may return a `FunctionResult`: its actions run at
  once, and its response text is added to the conversation as a system
  message the model reads before it speaks. Handlers run in registration
  order, and an exception is logged, not raised.

### Documentation

- How to reject a call from the per-call configuration callback
  (`addPerCallConfig()`): build the agent with `play` and `hangup`
  post-answer verbs and no tools, and have the callback add the tools and
  call `clearPostAnswerVerbs()` only for a call it accepts. A callback that
  fails leaves the call rejected. See "Rejecting a Call" in
  `docs/agent-guide.md`.
- The SWAIG function webhook timeout: the platform waits up to 30 seconds to
  connect and 120 seconds for a tool's reply, and sends the request again, up
  to 3 times, after a failed or timed-out request or a 5xx. The caller hears
  nothing meanwhile, so tools should answer quickly and send late results into the call with
  `calling.aiMessage()` on a `RestClient`. See "Slow tools and the webhook
  timeout" in `docs/agent-guide.md`.

## 3.6.0 (2026-10-05)

Parity with signalwire-python 3.6.0: semantic gates, `changeVoice()`, and
the settings and state they use.

### Added

- Semantic gates: `SemanticGate`, and `gates` and `gateFillers` on
  `defineTool()`, `defineTypedTool()`, `SwaigFunction`, a skill's tools and
  raw function definitions, and `gate()` and `gateFillers()` on DataMap. A
  gate is a yes/no question a decision model answers about the call before
  the platform runs the function; when one fails, the function doesn't run
  and the model gets the gate's `on_fail` output. Gates are checked by the
  platform's rules when the tool is defined and again when the SWML is
  rendered, since the platform refuses a function with an invalid gate. They
  need a platform release with semantic gates: one without them runs the
  function ungated.
- `AgentBase.setSemanticGates()` sets `semantic_gates_enabled`,
  `semantic_gate_timeout_ms` and `semantic_gate_history`, and
  `FunctionResult.setSemanticState()` sets the state gates judge.
- `FunctionResult.changeVoice()` changes the AI's voice for the rest of the
  call (`change_voice`), from the next batch of speech on. It throws on an
  empty or whitespace-only voice, which the platform would ignore.
- Function fillers are documented with the `auto` key, translated into the
  call's language on first use, and wait scripts, lists of phrases spoken one
  at a time while the call waits. `gateFillers` is typed for both (the
  exported `FillerPhrases`); `fillers` keeps its type, so a wait script there
  needs a cast.

### Changed

- `addSkill()` merges a skill's `swaig_fields` and each tool's own fields
  before it builds the tool, so the merged definition is what gets checked;
  a tool's own fields still win. It used to copy `swaig_fields` onto the
  tool afterwards.

## 3.5.0 (2026-09-29)

Brings the TypeScript SDK to parity with signalwire-python 3.5.1: the
security fixes, the per-call configuration and tool-response API, the
AI Chat gateway and handoff router, swaig-test's DataMap simulator, the
packaged documentation (`sw-tsdocs`) and the tutorials. It also adopts the
reference SDK's per-request transport envelope across the REST surface. Some
changes break existing code; see Changed (breaking) and Notes for upgraders.

### Added

- `sw-tsdocs`: the SDK's documentation for the installed version, for people
  and coding agents. With no arguments it prints an index; `sw-tsdocs <topic>`
  covers an area, with the installed docs to read, examples and API names;
  `sw-tsdocs api <name>` prints a signature, JSDoc, source location and members
  from the package's declarations; `examples`, `grep`, `show` and `path` find
  the installed files; and `sw-tsdocs init` adds a section to a project's
  `AGENTS.md` that tells coding agents to use it. `swaig-test --help` points
  to it, and the package's `dist/llms.txt` and `dist/AGENTS.md` list the docs.
- The package ships its docs and examples: `docs/`, `examples/` (without the
  audit harnesses), the RELAY, REST and LiveWire READMEs, docs and examples,
  and `CHANGELOG.md`, in their repository layout. The examples import
  `'@signalwire/sdk'`, so a copy runs as it is. The tarball grows from about
  1.0 MB to 1.9 MB.
- Three tutorials, shipped in the package under `tutorial/` and listed by
  `sw-tsdocs tutorials`: Fred, a voice agent that answers from Wikipedia;
  Penny, a restaurant reservation line built with Programmatically Governed
  Inference; and a multi-agent tutorial (a sales agent with knowledge-base
  search, then specialists behind one `AgentServer`). Their lessons quote
  the code with include markers, and their tests run in the SDK's suite.
- `AgentBase` option `swaigSecret` (or `SIGNALWIRE_SWAIG_SECRET`): the
  secret that signs SWAIG function tokens, so a token minted by one replica,
  or before a restart, still validates. Without it each process generates
  its own.
- `AgentBase.addPerCallConfig(cb)`: per-request configuration callbacks that
  accumulate and run in order on the same copy, so separate pieces of code
  can each configure what they own. `setDynamicConfigCallback` replaces the
  whole chain.
- `AgentBase.onCallEnd(handler)`: run handlers with the transcript when the
  call ends. It registers the platform's reserved `hangup_hook` function and
  turns on `swaig_post_conversation`, without which the hook carries no
  transcript.
- `AgentBase.mount(appOrRouter, { prefix })`: serve another Hono app or a
  fetch handler alongside the agent's routes. The mount survives the agent
  rebuilding its app, answers its own CORS preflights and sets its own
  headers, and isn't behind the agent's basic auth.
- `FunctionResult` can separate what a tool did from what the model should
  say: `setToolResponse(toolResult, toolPrompt)` (or the constructor's third
  and fourth arguments) sends `response` as
  `{ tool_result, tool_prompt }`, so a status line isn't read aloud and an
  instruction isn't taken for data. The plain string form is unchanged.
- `FunctionResult.hold(prompt, timeout, step, timeoutStep)`: a prompt is
  delivered before the hold lands (it sets the structured response and
  `postProcess`), and `step`/`timeoutStep` move the call to a step when it's
  taken off hold or the hold times out. `hold()` and `hold(120)` are
  unchanged.
- `FunctionResult.rpcAiMessage()` takes `globalData`, merged into the other
  call's global data, and its message text is optional;
  `rpcAiGlobalData(callId, data)` sends data only.
- `userVariables`, `declaredCapabilities` and `hasCapability` read the
  capabilities a browser client declares in its user variables, such as
  `display_content`. A capability counts only when declared truthy; a missing
  or malformed declaration means not declared. They're hints about what the
  client can render, not permissions, since the caller sets them.
- `normalizePostPrompt(body)` returns one `NormalizedPostPrompt` for a
  post-prompt from either the voice or the chat engine: the medium, the
  conversation and call IDs, the parsed summary, and the user and assistant
  turns with tool calls and the chat engine's summary echo removed.
  `parsePostPromptData`, `dialogueTurns` and `stripJsonFence` are exported for
  the individual steps. None of them throws on malformed input.
- `ChatGateway`: lets a browser chat widget use the AI Chat service
  through your app without holding an API token. The widget presents a
  publishable key; the gateway checks it and the page's origin, keeps the
  conversation id in a signed handle, sends its own `config_url`, and caps
  new conversations per window and turns per conversation. `router()` is a
  Hono app for `agent.mount(gateway.router(), { prefix: '/chat' })`; a chat
  reply is streamed through, keepalive padding included. `start` opens a
  conversation so the agent speaks first, and `log` returns only the user
  and assistant turns. The browser's `user_meta_data` is forwarded, limited
  to 8 KiB. `SIGNALWIRE_CHAT_GATEWAY_KEY` and
  `SIGNALWIRE_CHAT_GATEWAY_SECRET` supply the key and handle secret.
- `HandoffRouter`: the `/handoff`, `/escalate` and `/say` routes the
  SignalWire address widget calls beside a gateway, to move a conversation
  between a call and chat and to type into a live call. The browser proves
  which call it's on with a single-use nonce the application registers from
  the dial. The next medium starts after the application's callback
  captures the previous leg, or after `captureTimeout` if the capture fails
  or takes too long. Typing is capped per call; a `sendMessage` that
  throws or returns `false` doesn't count. The routes answer their own
  CORS preflights for origins the gateway allows.
- `AIChatClient.rawPost(method, params)` returns the response with its body
  unread, for a proxy that streams it through.
- `AIChatClient` reads a service URL from `RAILS_DEV_MODE` (a boolean value
  is ignored), accepts a space hostname (`example.signalwire.com`) in
  `space`/`SIGNALWIRE_SPACE` as the REST client does (#186), sends the SDK's
  User-Agent, and warns when a conversation id holds characters the service
  will strip.
- `swaig-test` sends its requests through the agent's own HTTP app, as
  SignalWire would: the SWML is fetched with a simulated call (so basic
  auth, signatures, the dynamic config callback and webhook tokens run as on
  a server, and the callback runs once for `--dump-swml`), and `--exec`
  calls a function at the `web_hook_url` its SWML gives it. It gains the
  Python SDK's options:
  - Function arguments after `--exec <function>` as `--name value`, typed by
    the function's schema, with a warning for an argument the function
    doesn't declare (`--arg name=value` still works).
  - A DataMap simulator, so `--exec` runs a DataMap function; external
    webhook functions are called at their URL.
  - `--query-params`, `--header`, `--body`, `--method`, `--user-vars`,
    `--custom-data`, `--minimal`, `--fake-full-data`, `--override-json`,
    `--project-id`, `--space-id`, `--help-platforms` and `--help-examples`.
  - Serverless simulation that runs any action with the platform's
    environment, with `--aws-*`, `--cgi-*`, `--gcp-*` and `--azure-*`
    options (`--aws-api-gateway-id` and `--aws-stage` give an API Gateway
    URL), and the Python platform names `cloud_function` and
    `azure_function`.
  - `--list-tools` lists DataMap and external functions with their
    parameters.
  - It finds an agent the file constructs without exporting (the
    quickstart's), and `--route` picks a service in a file with several.
  - The simulated call is the same when `--exec` finds the function and
    when it calls it, so `--override`, `--override-json` and the call flags
    reach a dynamic config callback both times. A plain `SWMLService`'s
    function is called through its `/swaig` route.
  - Requests are signed over `SWML_PROXY_URL_BASE` when it's set, as the
    platform signs them. Credentials in an external webhook URL are sent as
    basic auth.
  - `--exec` exits `0` when every webhook of a DataMap function fails and
    it has no fallback output, printing the platform's generic error. A webhook's timeout covers its body.
  - A simulated platform's environment replaces other platforms' variables
    the shell had set, and they're restored afterwards.
- **`requestOptions` on every REST resource verb** — each `list` / `paginate` /
  `get` / `create` / `update` / `delete` / `list_addresses` and every generated
  operation / command-dispatch / set-method now accepts a trailing optional
  `requestOptions?: RequestOptionsInit` (timeout / retries / backoff /
  `abortSignal`), threaded to the transport and forwarded to every page fetch by
  `paginate()`. Mirrors the Python reference's keyword-only `request_options`.
- Custom-CA env vars for outbound TLS documented: `SIGNALWIRE_REST_CA_FILE`
  (REST) and `SIGNALWIRE_RELAY_CA_FILE` (RELAY) — opt-in trust-adding, never
  disables verification.

### Changed (breaking)

- Generated REST resource verb signatures gained the trailing `requestOptions`
  parameter (inserted before the `**kwargs`/`**params` variadic tail). Existing
  call sites keep working — the parameter is optional and the variadic tail is
  preserved — but the declared signatures changed, hence the MAJOR bump.
- `mcp_gateway` TLS verification is a two-key opt-in: disabling it now requires
  BOTH `verify_ssl=false` AND `allow_insecure_tls=true`; the secure default
  (verification ON) is preserved and a lone `verify_ssl=false` is ignored.

### Security

- With a dynamic config callback set, only SWML rendering used the
  callback's per-request copy of the agent; SWAIG function calls and summary
  deliveries ran on the agent itself. A tool the callback made `secure` ran
  the agent's own unsecured tool with no token, and a tool the callback
  registered was advertised in the SWML but answered `404`. A function call
  and a summary now run on a copy the callback configured from that request,
  so the tool that runs, and whose token is checked, is the one the SWML
  advertised.
- The agent's `/mcp` endpoint (`enableMcpServer()`) had no authentication, so
  anyone who could reach the server could run the agent's tools, secure ones
  included. It now requires the agent's basic auth credentials, and lists and
  calls only the tools the agent runs itself, not external webhook tools. An
  MCP client must now send an `Authorization` header.
- A secure SWAIG function ran when the request carried no token at all;
  only a wrong token was refused. Now a secure function runs only with a valid
  token for that function and call, and a request with no token or no
  `call_id` is refused like a wrong one.
- Tokens for a call whose id contains a dot (composed conversation ids such as
  `root.2`) never validated, so that call's secure functions were refused.
- `GET /?call_id=<id>` now mints the SWML's function tokens for that call. It
  used to ignore the query and mint them for a random session.
- A `POST` to the post-prompt endpoint delivered a summary to `onSummary`
  with no token; the token minted into the post-prompt URL was never checked.
  It now needs that token for the call (`403` otherwise), and a request whose
  URL and body name different calls gets `400`, so one call's token can't
  deliver another call's summary.
- A `GET` to the post-prompt endpoint called `onSummary` with an empty
  summary. It now returns the SWML document, like the agent's root.
- Routing-callback paths (`registerRoutingCallback`) render SWML like the
  root, but a `POST` to one skipped the webhook signature check. With a
  signing key set, it now needs a valid signature like the root; a `GET`
  stays unsigned.
- The spider and web_search skills checked a URL before fetching it, then
  followed redirects, so a public page that redirected to an internal
  address, such as a cloud metadata service, was fetched and returned. A
  hostname whose DNS answer changed between the check and the connection had
  the same effect. They now check every request, redirects included (up to
  10), and refuse a connection to a private or internal address. A redirect
  to another origin drops the `Authorization` and `Cookie` headers.
- `isPrivateIp()`, `validateUrl()` and `resolveAndValidateUrl()` let through
  every IPv6 literal written in URL brackets (`http://[::1]/`), IPv4-mapped
  addresses such as `::ffff:169.254.169.254`, the unspecified address `::`,
  and `0.0.0.0/8`. They now block all of them. `validateUrl()` also refuses
  a URL that isn't http or https, and a hostname that doesn't resolve (it
  used to allow a DNS failure), and checks every address a hostname resolves
  to, not only the first.
- The per-request copy of an agent that a dynamic config callback configures
  shared many fields with the agent itself, so what one call's callback
  changed reached every later call. A query param added with
  `addSwaigQueryParams()` (a tenant id, say) appeared in the next caller's
  webhook URLs; `addMcpServer()`, `addFunctionInclude()` and
  `addInternalFiller()` accumulated on the agent; `setPromptLlmParams()`
  changed the agent's own settings; and `resetContexts()` cleared the agent's
  contexts. The copy now has its own copies of all of these, and of the SIP
  usernames, routing callbacks, verbs, params and global data. Plain data,
  arrays, Maps, Sets, Dates and contexts are copied; other objects in them
  (a `URL`, a `RegExp`, a class instance) are shared with the agent, so
  don't mutate one of those in place from a callback.
- Webhook signature validation accepts the stronger
  `X-SignalWire-Sha256-Signature` header (hex HMAC-SHA256 of the URL and raw
  body), preferred over the SHA-1 `X-SignalWire-Signature` when present, and
  falls back to the SHA-1 header so existing deployments keep working. New
  exports: `validateWebhookSignatureSha256()` and
  `SIGNALWIRE_SHA256_SIGNATURE_HEADER`.
- `redactUrl()` left the password in a URL with an empty user
  (`http://:secret@host`), and masked only the first URL in a string. It now
  masks both.
- native_vector_search: a `remote_url` with only a user or only a password
  kept its credentials in the URL, so the request failed and the error, which
  quoted the whole URL, was logged at ERROR. Either one is now sent as basic
  auth and removed from the URL. ERROR logs record only an error's type; its
  message, which can echo the caller's query, a remote error or a URL, is
  logged at DEBUG with URLs redacted.
- Serverless signature checks now use the URL SignalWire signed: the URL the
  platform was called on, with its query, and the raw body. They used the URL
  the adapter built for routing, so with a signing key set, signed requests
  got `403` behind an API Gateway stage, a CGI script path or an Azure
  function app, on Google Cloud Functions (the query was dropped and the
  parsed body re-serialized), and on API Gateway REST (its `Host` header was
  missed). API Gateway REST events, which lose the query's original encoding,
  are checked with both the `+` and `%20` forms. Behind a trusted forwarded
  host, the platform's path prefix is kept.
- Azure Functions requests, whose URL is absolute, are routed by the path
  below `/api/<function>`; they got `404`.
- `run()` and `runServerless()` in CGI mode read the request body from stdin
  and write the CGI response to stdout. They read no body and wrote nothing.
- A per-request copy shared the agent's tool objects, so a dynamic config
  callback that changed a tool (turning `secure` off for one tenant, say)
  changed it for every later call. The copy now has its own tools.
- A Google Cloud Function on `cloudfunctions.net` refused SignalWire's
  signed requests with `403`: the signature was checked over the request's
  URL, without the function name the webhook URL carries. It's checked over
  the webhook URL only, so a signature made for another function on the
  same host doesn't pass.
- `SWML_RATE_LIMIT` counted every client in one bucket unless
  `SWML_TRUST_PROXY_HEADERS` was set, so one client over the limit got every
  other client refused, SignalWire included. Each client is keyed by its
  connection address, or on a serverless platform by the address the
  platform reports (Lambda's source IP, a Cloud Function request's `ip`,
  CGI's `REMOTE_ADDR`).
- Overriding `validateBasicAuth()` on an agent had no effect: the routes
  compared credentials themselves, and not in constant time. Every
  protected route now checks through `validateBasicAuth()`, whose default
  compares in constant time.
- `WebService` served files through symbolic links that pointed outside a
  mounted directory. It resolves the real path and refuses anything outside
  the mount.
- `HandoffRouter.register()` reset a nonce when it was registered again, so
  re-sending a call's SWML request reset the `/say` message cap, revived a
  nonce `/handoff` had redeemed, and could move a live nonce to another
  call. The first registration now stands, and a redeemed nonce stays used.
- The mcp_gateway skill and native_vector_search in remote mode checked
  their URL only at setup; every request, redirects included, is now
  checked for private and internal addresses. This holds for mcp_gateway
  with `verify_ssl: false` and `allow_insecure_tls: true` too, which went
  through its own TLS dispatcher unchecked and now skips only the
  certificate check (and no longer needs the `undici` package).
- `WebService` checked `blockedExtensions` and `allowedExtensions` against
  the requested name only, so a symbolic link inside a mount (`alias.txt`
  pointing to `.env`) served a blocked file, and a dot entry such as `.git`
  didn't block files under a `.git` directory. The checks now apply to the
  file actually read, including the `index.html` fallback and listings,
  and a dot entry matches a directory on the path.
- `SkillRegistry.unregister()` and `clear()` removed locked skills, so a
  built-in could be removed and replaced by another class. Locked names
  stay.
- The `swml_transfer` skill wrote each destination, and each pattern as the
  regular expression source, into the prompt, so a destination URL with
  credentials (`https://user:pass@host/swml`) was shown to the model. The
  prompt and the tool description now name the destination without its
  credentials and the pattern without its regular expression syntax. The
  transfer still uses the full URL.

- `WebService` served files whose path below a mount had a dot-named
  component, such as `.env.production`, `.ssh/id_rsa` or `.aws/credentials`,
  including through symbolic links into such directories. Any such path is
  now refused with 403, except under `.well-known`.
- `WebService` served every mounted file, and `/`, without authentication
  when no password was configured. It now requires basic-auth credentials:
  `start()` throws without them, and every route but `/health` answers 401.
  `/health` no longer requires credentials.
- `ChatGateway` and `HandoffRouter` parsed request bodies of any size, and
  passed on a chat message or `/say` text of any size as a turn. They now
  answer 413 for a body over `MAX_REQUEST_BODY_BYTES` (64 KiB), refusing an
  oversized declared `Content-Length` before reading, and for a message or
  `/say` text over `MAX_MESSAGE_BYTES` (8 KiB of UTF-8), checked before a
  conversation is created, a turn is counted or a nonce is looked up. Both
  constants are exported. A body the application's own middleware already
  read is read from Hono's cache, within the same limit.
- `HandoffRouter.say()` didn't write its typing-slot count back to the
  `registry`, so a registry that returns copies recorded neither the slot
  nor the refund for a failed delivery, and `maxMessagesPerCall` could be
  passed. It now writes the entry back and refunds against the stored entry,
  matched by conversation, call and registration time.
- `swml_transfer` stopped at the first `@` when it removed a destination's
  credentials from the prompt, so a password containing an unencoded `@`
  showed its tail to the model. It now removes the whole authority up to its
  last `@`.

### Fixed

- Agents: `AgentBase.serve()` and `AgentServer.run()` serve HTTPS from
  `SWML_SSL_ENABLED`, `SWML_SSL_CERT_PATH` and `SWML_SSL_KEY_PATH`, as the
  Python SDK does; they served plain HTTP. The webhook URLs then use
  `https`, on `SWML_SSL_DOMAIN` when it's set. `SWML_SSL_ENABLED` accepts
  `true`, `1` or `yes`, and `stop()` closes the server `serve()` started.
  When the certificate or key file is missing, it warns and serves HTTP,
  and the webhook URLs stay `http`.
- The `native_vector_search` skill's `search_stats` in global data reported
  the configured `backend` option (by default `sqlite`, a mode this port
  doesn't have) when it searched in memory; it reports `memory`.
- `run()` on Cloud Run, which sets `K_SERVICE` but not `FUNCTION_TARGET`,
  handled one empty request instead of starting the server.
- `*` in `SWML_ALLOWED_HOSTS` refused every host, and in
  `SWML_CORS_ORIGINS` allowed no origin; it now allows all, as in Python.
- `schemaValidation: false` and `schemaPath` now apply to the verbs an
  agent renders; only `SWML_SKIP_SCHEMA_VALIDATION` worked.
- `addLanguage()` emitted fillers as objects the schema doesn't define.
  `LanguageConfig` gains `speechFillers`, and fillers are emitted as string
  arrays, as the Python SDK emits them; the object forms are flattened with
  a warning.
- `defineContexts()` given a plain object ignored it; it renders it as the
  contexts and returns the agent, as the Python SDK does with a dict.
- Tool arguments that don't match the tool's schema log a warning before
  the handler runs, as in the Python SDK; `validateArgs()` was never called.
  Each schema's validator is compiled once and cached.
- A skill's `swaig_fields: { secure: false }` now lets its tools run
  without a per-call token; it only changed the rendered definition.
- `getRegisteredTools()` returned an empty description and no parameters
  for DataMap tools.
- `suppressLogs: true` didn't silence the warnings the constructor logged
  first.
- `SWMLService` routing callbacks: an async callback was redirected to
  `[object Promise]`, and a throwing one failed the request. The route
  awaits the callback and otherwise serves the request's SWML.
- `AgentServer.setupSipRouting()` and `registerGlobalRoutingCallback()`
  called after `register()` served the callback at a doubled path
  (`/sales/sales/sip`) or not at all, and threw once the server had served
  a request. The server's app is rebuilt when its routes change, and
  `unregister()` removes the agent's routes too (they stayed served).
- `SWMLService.serve()` warns when the service serves without basic auth
  because its credentials were generated (the Python SDK enforces them;
  see PORT_BEHAVIORAL_NOTES.md).
- DataMap: a webhook's output reads the tool's arguments as
  `${input.args.x}`; `${args.x}` expands to nothing there on the platform.
  The datasphere_serverless skill's result and the DataMap examples read
  them that way now.
- swaig-test's DataMap simulator follows the platform: the template data
  each stage reads, `nomatch-output`, webhook `expressions`, foreach with
  the webhook's data, `params` as the body whenever set, the first webhook
  requested deciding the result, `error_keys` failing by presence,
  case-insensitive patterns, and headers sent as written. Its template
  helpers are the platform's `lc:`, `enc:` and `fmt_ph:`, applied in the
  platform's fixed order (so `${enc:url:x}` reads the missing path
  `url:x`, as on the platform); `enc:` encodes what the platform encodes;
  and a single expression or webhook object is read as the platform reads
  it.
- swaig-test: `--help` shows `--call-direction inbound|outbound` and
  lists `--project-id` and `--space-id`; the Lambda and Cloud Functions
  simulations honor the function name, region and project options; the
  Azure simulation names the function.
- RELAY: a sent message with an `on()` listener stayed tracked after it
  finished; `DialOptions` and `SendMessageOptions` are the types `dial()`
  and `sendMessage()` take; the `stream()` track values are the protocol's.
- LiveWire: `runApp()` serves the agent of the session its entry function
  starts (it served nothing, so the quick start and examples started no
  server); an LLM plugin object sets the model (it rendered
  `[object Object]`); `tools` may be an object keyed by name, as LiveKit
  agents-js takes it.
- Bedrock: `BedrockAgent` warns when a render leaves hints, languages,
  pronunciation, multilingual or debug settings out of the verb, and when
  `setPromptLlmParams()` gets a non-number.
- `WebService` takes credentials from `SWML_BASIC_AUTH_USER` and
  `SWML_BASIC_AUTH_PASSWORD` and the config file; `addDirectory()` and
  `removeDirectory()` work on a running service, and a `/` mount serves; an
  invalid `web_service.json` is skipped with a warning.
- Prefabs: `InfoGathererAgent` passes the request's query parameters and
  headers to its callback (it passed `{}`); `SurveyAgent` and
  `ReceptionistAgent` drop a call's state when its summary arrives, after
  an hour idle, or beyond 10,000 calls.
- Skills: importing the SDK no longer fails without optional packages
  (mcp_gateway imported undici, which isn't a dependency); weather_api
  loads with `api_key` alone and defaults to Fahrenheit, as its schema says;
  google_maps and ask_claude read their `api_key` parameter;
  `agent.skillManager.loadSkill()` registers the skill on the agent;
  discovery scans `addSkillDirectory()` directories and finds compiled
  `skill.js`; custom_skills honors a parameter's `required`; schema
  defaults and descriptions match the code.
- Examples: `llm-params.ts`, `advanced-datamap.ts`, `gather-info.ts`,
  `mcp-gateway.ts`, the DataSphere examples and `serverless-lambda.ts` did
  what their headers said only in part, or threw on load; they're fixed.
- `defineContexts()` called with no argument replaced the agent's contexts
  with a new, empty builder. It returns the existing builder, creating one
  on first use, as the Python SDK's `define_contexts()` does; pass a
  `ContextBuilder` to replace the workflow.
- RELAY `Call.userEvent()` sent only `event` and dropped the other fields
  its options accept. It sends them all, as the Python SDK does.
- RELAY `sendMessage()` sent an empty `context` when the client had no
  relay protocol yet, instead of `'default'`.
- The RELAY outbound and messaging examples passed milliseconds to
  `wait()`, which takes seconds.
- Contexts and steps rendered as `ai.contexts`, beside the prompt. The
  platform reads them inside the prompt, as `ai.prompt.contexts`, which is
  where the Python SDK renders them; they now render there.
- `swaig-test --exec` ignored `--call-state`, and an `--override` key
  nothing read was accepted silently (#188). The call data flags now apply
  to every action, `--override` takes a dotted path (`call.state=answered`),
  and an override whose path isn't in the simulated request gets a warning.
- The `DataMap` class's doc example passed `true` as `parameter()`'s fourth
  argument, which drops `required`; it takes `{ required: true }`.
- On a serverless platform, the SWML's webhook URLs pointed at
  `http://localhost:3000` unless `SWML_PROXY_URL_BASE` was set. They now use
  the URL the platform serves the function on, as the Python SDK does: a
  Lambda function URL (`AWS_LAMBDA_FUNCTION_URL`), the CGI script's URL, a
  Google Cloud Function's URL (`FUNCTION_URL`, or built from the project,
  region and service), or an Azure Function's (`AZURE_FUNCTION_URL`, or
  built from `WEBSITE_SITE_NAME` and `AZURE_FUNCTION_NAME`). Behind Azure
  and Google Cloud Functions handlers, the URL the request arrived on is
  used. `SWML_PROXY_URL_BASE` still takes precedence. An agent running its
  own server with `serve()` keeps its host and port, and a Google Cloud
  Function is recognized by `FUNCTION_TARGET` (or `FUNCTION_URL`), so a
  server on Cloud Run, which sets `K_SERVICE`, isn't taken for one.
- Schema validation of `amazon_bedrock`, `cond`, `connect`, `execute`,
  `ai_sidecar`, `join_conference` and `switch` checked only their required
  properties: their schemas refer back to the document schema, the
  per-verb validator couldn't compile, and validation silently fell back.
  They're now fully validated, like the other verbs and as the Python SDK
  validates them. A failed choice among allowed values names them
  (`voice_id must be one of: tiffany, matthew, ...`).
- The joke skill's result now tells the model to tell the joke
  (`Tell this joke to the user: ...`). Given only the joke, the model
  answered it instead of relaying it. The tool description is `Get a joke
  to tell the caller`.
- `native_vector_search`: `keyword_weight` is described as what it does
  here, in-memory ranking only, and setting it with `remote_url` logs a
  warning, since the server ranks remote results. `model_name` is
  described as having no effect in this SDK. (The Python SDK deprecated
  `keyword_weight` because its engine ignores it; this SDK's in-memory
  ranking uses it.)
- The spider skill advertised settings it didn't honor. `follow_robots_txt`
  was never checked: with it on, `scrape_url`, `extract_structured_data`
  and `crawl_site` now skip pages the site's robots.txt disallows for
  `user_agent`, check each redirect's target too, and keep a site's rules
  for 24 hours (a robots.txt that fails with a server or network error is
  tried again on the next request). The schema's defaults now match the
  skill's (`max_text_length` 3000, `follow_robots_txt` false,
  `user_agent` `Spider/1.0 (SignalWire AI Agent)`), and `extract_type`
  lists `fast_text`, `markdown` and `structured`. The never-implemented
  `clean_text`, `full_text`, `html` and `custom` still run as `fast_text`,
  with a warning; any other value fails setup. `concurrent_requests` is
  deprecated and has no effect.
- `BedrockAgent` rendered its `amazon_bedrock` prompt without
  `max_tokens`, which the constructor and `setInferenceParams()` stored, and
  dropped `presence_penalty` and `frequency_penalty`, which the Bedrock
  prompt defines. `setPromptLlmParams()` now works: `temperature`, `top_p`
  and `max_tokens` update the inference settings, and `confidence` and the
  two penalties go into the prompt; any other setting, such as
  `barge_confidence`, is ignored with a warning. The documented example
  voice is one Bedrock offers (`tiffany`, `matthew`, `amy`, `lupe` or
  `carlos`).
- `AIChatClient`'s read timeout (`readIdleTimeoutSeconds`, default 60) was
  a limit on the whole request, so a slow reply the service kept alive with
  keepalive padding was cut off at 60 seconds. It's now an idle timeout that
  every chunk restarts.
- `FunctionResult.executeSwml(swml, true)` put `transfer` inside the SWML
  document, where it isn't a SWML key, so the call never left the agent. It
  now goes beside the document, as `connect()` sends it.
- `FunctionResult.tap()` accepted `direction: 'hear'`, which the engine
  rejects, and left the direction out for the default `both`, so the verb's
  own default (`speak`) tapped less than asked. Directions are now
  `speak`/`listen`/`both` (`TAP_DIRECTIONS` too), and the direction is
  always sent.
- The prefab agents' tool handlers (FAQ bot, info gatherer, receptionist,
  survey, concierge) run on the agent running the call, so a dynamic config
  callback that changes their data (a tenant's FAQs, say) takes effect in
  the tools too. They were bound to the agent itself.
- `onSwmlRequest(requestData, callbackPath, context)` receives the Hono
  context on a served request, as documented; it was always undefined.
- A plain `SWMLService`'s `/swaig` answered `{}` for an `async` tool
  handler, since it didn't await the result. It now awaits it, and returns a
  `FunctionResult` or string result as a SWAIG response.
- `AgentServer` served an agent under its route twice (`/sales/sales`),
  so `register(agent)` answered `404` at the agent's own route.
  `asRouter()` now returns the agent's routes relative to its root, like the
  reference's `as_router()`, and `AgentServer` mounts it under the route;
  `getApp()` still serves them under the agent's route.
- An agent's app and `AgentServer` serve a path with a trailing slash or
  repeated slashes (`/agent/swaig/`, `/agent//swaig`) like the plain path,
  with the same auth and signature checks; they answered `404`. `asRouter()`
  registers `/swaig/`, `/post_prompt/` and routing-callback paths with a
  trailing slash too, for a host app with strict routing.
- `AgentServer.getApp()` threw ("Can not add a route since the matcher is
  already built") when called again after the server had handled a request.
- Constructor arguments take precedence over an agent's config file, as
  documented. The file's `service.name` always replaced the `name` passed to
  `AgentBase`, and its route and host replaced a `route: '/'` or
  `host: '0.0.0.0'` passed on purpose; now the file fills in only what the
  caller left out.
- `AgentBase` ignored basic auth credentials in its config file. Credentials
  now resolve as: constructor, config file, environment, generated.
  `getBasicAuthCredentials(true)` reports `'config file'` for the file's
  (`SWMLService` reported them as `'environment'`), and the file's
  `security.auth.basic` key is read as well as `security.basicAuth`. A
  password set without a user (in the file or `SWML_BASIC_AUTH_PASSWORD`)
  gets the user `signalwire`.
- A tool handler gets the agent running the call as a third argument,
  `(args, rawData, agent)`: with a dynamic config callback, the request's
  configured copy, so the handler sees what the callback set up. `onSummary`
  runs on that copy too. Existing two-argument handlers are unaffected.
- A `fetch_conversation` request to the post-prompt endpoint now gets back
  what `onSummary` returns, as the platform expects; the endpoint answered
  `{ ok: true }` either way. Other deliveries now answer `{ success: true }`,
  as the reference does.
- `GET /swaig` (with `?call_id=` for a call's tokens) returns the SWML
  document, like the agent's root; it answered `400`.
- The per-request copy of an agent loaded every skill again, running each
  skill's `setup()` on every request, and its skill list was empty while
  that finished. It now starts with the skills the agent loaded, without
  setting them up again. Removing one from the copy leaves the agent's
  instance alone.
- With a dynamic config callback, an agent's structured (POM) prompt was
  rendered to text on the per-request copy, and a section the callback added
  with `promptAddSection()` was lost. The copy now keeps the POM sections, so
  the prompt stays structured and includes the callback's sections.
- `LOG_LEVEL` is case-insensitive and an unknown value falls back to `info`
  (never `debug`).
- `paginate()` guards against a repeating server cursor (no infinite loop).
- SWAIG `/swaig` handlers receive the unwrapped `argument.parsed` flat args.

- `DataMap.body()` wrote a `body` key, which the platform doesn't read, so
  the webhook went out with no request body. That included
  `createSimpleApiTool({ body })`. `body()` now sets the webhook's `params`,
  which the platform sends as the JSON body, and the request is a POST.
  `createSimpleApiTool()` leaves out an empty `body: {}`, so a GET tool
  stays a GET.
- `FunctionResult.pay()` sent whatever it was given for `timeout`,
  `max_attempts`, `min_postal_code_length` and `security_code`. It now
  checks them (an integer, a boolean, a numeric string, `"true"`/`"false"`
  or a SWML variable reference) and throws for anything else. It still
  sends all five pay settings as strings, as the platform reads them: its
  SWML validator requires strings for `security_code` and `postal_code`,
  and the pay request reads all five as strings.
- `FunctionResult.joinConference()` refused `maxParticipants` above 250 and
  dropped an explicit 250. It now accepts any integer of 2 or more, as the
  platform does (the schema's cap of 100000 isn't enforced), or a SWML
  variable reference, and sends the value whenever it's given.
- LiveWire: `allowInterruptions: false` set the `barge_confidence` AI param,
  which the platform doesn't read, so callers could still interrupt the
  agent. It now sets `enable_barge: false`. The LLM parameters guide no
  longer presents `barge_confidence` as a working setting and points to
  `barge_min_words`, `enable_barge` and `barge_match_string`.
- `BedrockAgent` copied `contexts`, `confidence` and the two penalties into
  the Bedrock prompt. The platform's Bedrock session reads only the prompt's
  text, `voice_id`, `temperature` and `top_p` (it uses 1024 for
  `max_tokens`), and the schema rejects `contexts`. The prompt now carries
  only those, and the agent warns once per agent for each left-out feature
  (hints, languages, pronunciation rules, multilingual settings, contexts)
  instead of on every render; `setPromptLlmParams()` warns about the
  settings it ignores.
- `BedrockAgent` stored `temperature`, `top_p` and `max_tokens` as given, so
  a value such as `"hot"` reached the SWML, and `setPromptLlmParams()`
  ignored numeric strings. The constructor, `setInferenceParams()`,
  `setLlmTemperature()` and `setPromptLlmParams()` now convert numeric
  strings, keep a `${var}` reference for `temperature` and `top_p`, and
  throw for anything else, changing nothing.
- The `info_gatherer` and `claude_skills` parameter schemas advertised a
  `tool_name` parameter the skills never read. They no longer list it.
  `env_var` in a parameter schema is described as a hint for configuration
  tools, which the SDK doesn't read.
- `WebService` served no files when a parent Hono app mounted it under a
  prefix with `route()`, because it looked up its folders by the full
  request path. It now works from the path below the prefix, matched at a
  segment boundary, and its directory redirects and overview links keep the
  prefix.
- `WebService` served a directory's `index.html` in place when the URL had
  no trailing slash, which broke the page's relative links. It now answers
  with a 307 redirect to the slash form, on this host, with the path's
  percent-encoding kept.
- swaig-test's DataMap simulator now does what the platform does where it
  used to differ on purpose: an unresolved template expands to an empty
  string (with a note on stderr), not `<MISSING:path>`; names match without
  regard to case; `fmt_ph` formats North American numbers (any number, with the optional
  `libphonenumber-js` installed), and reads a vanity number's letters as
  keypad digits, as the platform's libphonenumber does (`1-800-FLOWERS` is
  `(800) 356-9377`); the call data
  holds `meta_data`, the call details and `prompt_vars`, and the webhook
  stage adds `prompt_vars` and `global_data`; a matched webhook expression's
  result is expanded twice; a template expands only once; outputs are
  expanded as JSON text; and when nothing produces a result the tool returns
  the platform's `{"response": "There was an error processing this
  request."}`.
- swaig-test's DataMap simulator followed webhook redirects with browser
  rules: at most 10, and a POST turned into a bodyless GET after a 301, 302
  or 303. It now follows them as the platform does: up to 15, and a
  POST is sent again with its body. Every hop is still checked for private
  addresses, and credentials are still dropped on a change of origin.
- swaig-test's DataMap simulator read `${meta_data.x}` from the function's
  own `meta_data` only. It now merges the function's `meta_data` over
  `global_data`, key by key, as the platform does when it loads the
  function. `swaig-test --exec` also passes the agent's global data when
  `--custom-data` has no `global_data`.
- swaig-test's DataMap simulator reported `http_code` 0 when a webhook
  request failed after a redirect, such as a redirect loop past the limit or
  a redirect target that doesn't connect. It now reports the last status it
  received, as the platform does, and 0 only when no response came
  back.
- `swaig-test --custom-data` now reaches DataMap functions as the call data
  the platform adds, such as `global_data` and `prompt_vars`. Before, a
  DataMap tool that read `${global_data.x}` always got an empty value.
- `swaig-test --simulate-serverless` now builds the function URL from parts
  given by `--env` or `--env-file`, not only by flags, and uses a part given
  under its other name (`GCP_PROJECT`, `GOOGLE_CLOUD_REGION`,
  `FUNCTION_TARGET`, `AZURE_FUNCTIONS_APP_NAME`) instead of the preset's
  value under the preferred name. For example, `--env AWS_REGION=eu-west-1`
  used to keep the preset's us-east-1 URL.
- Tutorials: Penny asks a locked-out caller before connecting them with a
  person, and Fred's dated fun facts are replaced with checked ones.

### Notes for upgraders

- An agent's `validateBasicAuth()` override now replaces the credential
  check on every route. An override written to add a check and return
  `true` must call `super.validateBasicAuth()` to keep the comparison.
- `SWML_SSL_ENABLED` with a certificate and key makes an agent serve HTTPS.
  An agent behind a TLS-terminating proxy with those variables set should
  unset them.
- `LanguageConfig`'s object forms of `fillers` and `functionFillers` still
  work, flattened into lists with a warning; pass `speechFillers` and
  `functionFillers` as string arrays.
- In a DataMap webhook's output, read the tool's arguments as
  `${input.args.x}`; `${args.x}` there always expanded to nothing on the
  platform.
- `swaig-test`: everything after `--exec <function>` is now an argument
  for the function, so put the CLI's own options (`--raw`, `--verbose`)
  before `--exec`. `--route` now picks the service with that route instead
  of changing the agent's route. `--call-state` defaults to `created`. The
  output of `--dump-swml` is the JSON document alone, and `--exec` prints
  `RESULT:` and the response. `--simulate-serverless` runs the chosen
  action with the platform's environment instead of printing a simulated
  platform response.
- A `FunctionResult`'s structured response (`setToolResponse()`, or the
  constructor's third and fourth arguments) is sent by `toDict()`; the
  `response` property stays the plain string. `setResponse()` clears the
  structured form; assigning `response` directly doesn't.
- Adding an `execute`, `connect`, `cond`, `switch`, `join_conference`,
  `ai_sidecar` or `amazon_bedrock` verb with an unknown or mistyped key
  now fails schema validation, where it used to pass. The first of these
  verbs validated in a process compiles the document schema, which takes
  up to about a second; `SWML_SKIP_SCHEMA_VALIDATION=true` turns
  validation off.
- `FunctionResult.tap({ direction: 'hear' })` now throws; use `'listen'`.
- `rpcAiMessage()` throws when given neither message text nor global data.
- `asRouter()` returns routes relative to the agent's root. Mount it under
  the agent's route: `hostApp.route(agent.route, agent.asRouter())`. Code
  that mounted it at `/` to get the routes under the agent's route should use
  `getApp()`, or mount it at the route.
- A subclass that passes its own default (say `route: '/'`) to `AgentBase`
  now overrides a route set in the config file even when its caller didn't
  pass one. Forward only the options the caller gave.
- Basic auth credentials in a config file now win over
  `SWML_BASIC_AUTH_USER`/`SWML_BASIC_AUTH_PASSWORD`.
- With a dynamic config callback set, a function call runs on the
  request's configured copy of the agent, and so does `onSummary`. A handler
  gets the copy as its third argument; a handler that captured the agent (an
  arrow function, or a method passed with `.bind(this)`) still sees the agent
  itself, so read per-call configuration from the third argument. The SDK's
  prefabs do. State `onSummary` keeps by assigning to the agent
  (`this.count += 1`) now lands on the copy and is gone after the request;
  keep it in an object the agent already holds, or in your own storage.
- An agent subclass with JavaScript `#private` fields can't be copied per
  request (a copy doesn't carry them), so with a dynamic config callback its
  methods that read them throw on the copy. Use TypeScript `private` fields.
- An exception from `onSummary` is logged, and the post-prompt endpoint
  answers `{ success: true }`, as the reference does; it used to answer 500.
- The post-prompt endpoint answers a delivered summary with
  `{ success: true }` instead of `{ ok: true }`.
- A secure SWAIG function called directly, for example with `curl`, now
  needs the token from its `web_hook_url` in the SWML, fetched with
  `GET /?call_id=<id>`. SignalWire's own requests already carry it, and
  `swaig-test` is unaffected.
- A `POST` to the post-prompt endpoint needs the token from the SWML's
  `post_prompt_url`; SignalWire's requests already carry it.
- An MCP client that calls an agent's `/mcp` endpoint must send the agent's
  basic auth credentials.
- The spider and web_search skills fetch pages directly, ignoring any
  environment proxy. To fetch through a proxy that blocks private
  destinations itself, set `SWML_URL_FETCH_USE_PROXY` and turn on Node's proxy
  support (`NODE_USE_ENV_PROXY=1`) with `HTTP_PROXY`/`HTTPS_PROXY`; a request
  that `NO_PROXY` exempts still connects directly, with the address check.
- `validateUrl()` refuses a hostname that doesn't resolve. Code that relied on
  it passing unresolvable hosts, such as tests that stub `fetch`, can set
  `SWML_ALLOW_PRIVATE_URLS` while testing.
- `WebService` needs credentials. Set `SWML_BASIC_AUTH_USER` and
  `SWML_BASIC_AUTH_PASSWORD`, pass `basicAuth: [user, password]`, or set
  `security.auth.basic` in the config file; otherwise `start()` throws, and
  an app from `getApp()` refuses every request but `/health`. Clients,
  including URLs the platform fetches such as `play` URLs, must send the
  credentials. Load balancers can keep probing `/health` without them.
- A DataMap `body()` is now sent, and makes the webhook a POST even when
  it's declared `GET`. `body()` and `params()` now write the same field, so
  the later call wins; a tool that called both must merge them into one
  object. A hand-written `body` key in a raw `data_map` is still not sent.
- `pay()` throws for a value that isn't an integer or a boolean (such as
  `timeout: 'soon'` or `maxAttempts: 1.5`).
  `joinConference()` now sends an explicit `maxParticipants: 250`, and
  throws for a value below 2.
- `BedrockAgent` throws on a non-numeric `temperature`, `top_p` or
  `max_tokens`, where it used to store the value, or in
  `setPromptLlmParams()`, warn and ignore it. `confidence`,
  `presence_penalty` and `frequency_penalty` are no longer sent in the
  Bedrock prompt.
- swaig-test's DataMap simulator writes an empty string for an unresolved
  template, as the platform does, and returns the platform's generic error
  response when nothing produces a result, and `swaig-test --exec` exits
  with status 0 then, as it does for an output that isn't valid JSON after
  expansion. Scripts that looked for `<MISSING:`, the old error object or
  exit status 1 should read the result and stderr's notes instead.

## 3.2.0

Adds the **Messages** REST resource (send + redact).

### Added

- `client.messages` — `Messages` resource bound to `/api/messaging/messages`
  (`BaseResource`) with `create` (POST — send an SMS/MMS) and `update` (PATCH
  `/{message_id}` — redact a message body). Generated from
  `porting-sdk/rest-apis/messages` via the spec-discovery REST generator.
  Distinct from the message **logs** namespace (`client.logs.messages`, read-only
  `/api/messaging/logs`).

### Fixed

- REST generator: a spec field literally named `body` (the Messages create/redact
  bodies) no longer collides with the assembled request-body local variable — the
  local falls back to `body_` when a `body` parameter is emitted.

## 3.1.0

Adds the plural **Projects** REST resource.

### Added

- `client.projects` — full-CRUD `Projects` resource bound to `/api/projects`
  (list, get, create, update, delete) plus `rotateSigningKey` (POST
  `/{id}/signing-key/rotate`). Generated from `porting-sdk/rest-apis/projects`
  via the spec-discovery REST generator. Distinct from the singular
  `project` token namespace (`/api/project/tokens`).

## 3.0.2

Release-readiness milestone for the TypeScript SDK.

### Added

- `exports` map in `package.json` exposing the public entry point and the
  `@signalwire/sdk/livewire` subpath (previously importable only from the source
  tree), plus `package.json` self-export for tooling.
- Package metadata: `keywords`, `bugs`, and `author` fields.
- `port_signatures.baseline.json` — the committed public-API surface floor that
  the SEMVER-DIFF gate diffs the working tree against.
- This CHANGELOG.

### Notes

- No public API signatures were removed or retyped; the surface is unchanged
  from the recorded baseline.
