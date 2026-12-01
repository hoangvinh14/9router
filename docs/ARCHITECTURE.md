# 9Router Architecture

_Last updated: 2026-02-06_

## Executive Summary

9Router is a local AI routing gateway and dashboard built on Next.js.
It provides a single OpenAI-compatible endpoint (`/v1/*`) and routes traffic across multiple upstream providers with translation, fallback, token refresh, and usage tracking.

Core capabilities:

- OpenAI-compatible API surface for CLI/tools
- Request/response translation across provider formats
- Model combo fallback (multi-model sequence)
- Account-level fallback (multi-account per provider)
- OAuth + API-key provider connection management
- Local persistence for providers, keys, aliases, combos, settings, pricing
- Usage/cost tracking and request logging
- Optional cloud sync for multi-device/state sync

Primary runtime model:

- Next.js app routes under `src/app/api/*` implement both dashboard APIs and compatibility APIs
- A shared SSE/routing core in `src/sse/*` + `open-sse/*` handles provider execution, translation, streaming, fallback, and usage

## Scope and Boundaries

### In Scope

- Local gateway runtime
- Dashboard management APIs
- Provider authentication and token refresh
- Request translation and SSE streaming
- Local state + usage persistence
- Optional cloud sync orchestration

### Out of Scope

- Cloud service implementation behind `NEXT_PUBLIC_CLOUD_URL`
- Provider SLA/control plane outside local process
- External CLI binaries themselves (Claude CLI, Codex CLI, etc.)

## High-Level System Context

```mermaid
flowchart LR
    subgraph Clients[Developer Clients]
        C1[Claude Code]
        C2[Codex CLI]
        C3[OpenClaw / Droid / Cline / Continue / Roo]
        C4[Custom OpenAI-compatible clients]
        BROWSER[Browser Dashboard]
    end

    subgraph Router[9Router Local Process]
        API[V1 Compatibility API\n/v1/*]
        DASH[Dashboard + Management API\n/api/*]
        CORE[SSE + Translation Core\nopen-sse + src/sse]
        DB[(db.json)]
        UDB[(usage.json + log.txt)]
    end

    subgraph Upstreams[Upstream Providers]
        P1[OAuth Providers\nClaude/Codex/Gemini/Qwen/iFlow/GitHub/Kiro/Cursor/Antigravity]
        P2[API Key Providers\nOpenAI/Anthropic/OpenRouter/GLM/Kimi/MiniMax]
        P3[Compatible Nodes\nOpenAI-compatible / Anthropic-compatible]
    end

    subgraph Cloud[Optional Cloud Sync]
        CLOUD[Cloud Sync Endpoint\nNEXT_PUBLIC_CLOUD_URL]
    end

    C1 --> API
    C2 --> API
    C3 --> API
    C4 --> API
    BROWSER --> DASH

    API --> CORE
    DASH --> DB
    CORE --> DB
    CORE --> UDB

    CORE --> P1
    CORE --> P2
    CORE --> P3

    DASH --> CLOUD
```

## Core Runtime Components

## 1) API and Routing Layer (Next.js App Routes)

Main directories:

- `src/app/api/v1/*` and `src/app/api/v1beta/*` for compatibility APIs
- `src/app/api/*` for management/configuration APIs
- Next rewrites in `next.config.mjs` map `/v1/*` to `/api/v1/*`

Important compatibility routes:

- `src/app/api/v1/chat/completions/route.js`
- `src/app/api/v1/messages/route.js`
- `src/app/api/v1/responses/route.js`
- `src/app/api/v1/models/route.js`
- `src/app/api/v1/messages/count_tokens/route.js`
- `src/app/api/v1beta/models/route.js`
- `src/app/api/v1beta/models/[...path]/route.js`

Management domains:

- Auth/settings: `src/app/api/auth/*`, `src/app/api/settings/*`
- Providers/connections: `src/app/api/providers*`
- Provider nodes: `src/app/api/provider-nodes*`
- OAuth: `src/app/api/oauth/*`
- Keys/aliases/combos/pricing: `src/app/api/keys*`, `src/app/api/models/alias`, `src/app/api/combos*`, `src/app/api/pricing`
- Usage: `src/app/api/usage/*`
- Sync/cloud: `src/app/api/sync/*`, `src/app/api/cloud/*`
- CLI tooling helpers: `src/app/api/cli-tools/*`

### Session Affinity

Open **Settings → Routing Strategy → Session Affinity** and select **Enabled providers**. The list starts empty and applies to new requests as soon as the settings save succeeds. Codex CLI on `/v1/responses` and Claude Code on Anthropic `/v1/messages` are supported for direct requests with an active ordinary API key and a client session ID. Combo, budget, and Compact routes use their existing routing.

Each new session takes the next eligible account in that provider’s rotation. Reusing its assignment extends the two-hour idle timeout. After a failover, the assignment changes when the replacement returns a successful upstream terminal. Rolling back requires clearing the provider’s checkbox. The assignments and per-provider rotation positions persist in SQLite on a single router instance with a retained data volume.

## 2) SSE + Translation Core

Main flow modules:

- Entry: `src/sse/handlers/chat.js`
- Core orchestration: `open-sse/handlers/chatCore.js`
- Provider execution adapters: `open-sse/executors/*`
- Format detection/provider config: `open-sse/services/provider.js`
- Model parse/resolve: `src/sse/services/model.js`, `open-sse/services/model.js`
- Account fallback logic: `open-sse/services/accountFallback.js`
- Translation registry: `open-sse/translator/index.js`
- Stream transformations: `open-sse/utils/stream.js`, `open-sse/utils/streamHandler.js`
- Usage extraction/normalization: `open-sse/utils/usageTracking.js`

## 3) Persistence Layer

Primary state DB:

- `src/lib/localDb.js`
- file: `${DATA_DIR}/db.json` (or `~/.9router/db.json` when `DATA_DIR` is unset)
- entities: providerConnections, providerNodes, modelAliases, combos, apiKeys, settings, pricing

Usage DB:

- `src/lib/usageDb.js`
- files: `~/.9router/usage.json`, `~/.9router/log.txt`
- note: currently independent from `DATA_DIR`

## 4) Auth + Security Surfaces

- Dashboard cookie auth: `src/proxy.js`, `src/app/api/auth/login/route.js`
- API key generation/verification: `src/shared/utils/apiKey.js`
- Provider secrets persisted in `providerConnections` entries
- Optional proxy support for upstream calls via env proxy variables (`open-sse/utils/proxyFetch.js`)

## 5) Cloud Sync

- Scheduler init: `src/lib/initCloudSync.js`, `src/shared/services/initializeCloudSync.js`
- Periodic task: `src/shared/services/cloudSyncScheduler.js`
- Control route: `src/app/api/sync/cloud/route.js`

## Request Lifecycle (`/v1/chat/completions`)

```mermaid
sequenceDiagram
    autonumber
    participant Client as CLI/SDK Client
    participant Route as /api/v1/chat/completions
    participant Chat as src/sse/handlers/chat
    participant Core as open-sse/handlers/chatCore
    participant Model as Model Resolver
    participant Auth as Credential Selector
    participant Exec as Provider Executor
    participant Prov as Upstream Provider
    participant Stream as Stream Translator
    participant Usage as usageDb

    Client->>Route: POST /v1/chat/completions
    Route->>Chat: handleChat(request)
    Chat->>Model: parse/resolve model or combo

    alt Combo model
        Chat->>Chat: iterate combo models (handleComboChat)
    end

    Chat->>Auth: getProviderCredentials(provider)
    Auth-->>Chat: active account + tokens/api key

    Chat->>Core: handleChatCore(body, modelInfo, credentials)
    Core->>Core: detect source format
    Core->>Core: translate request to target format
    Core->>Exec: execute(provider, transformedBody)
    Exec->>Prov: upstream API call
    Prov-->>Exec: SSE/JSON response
    Exec-->>Core: response + metadata

    alt 401/403
        Core->>Exec: refreshCredentials()
        Exec-->>Core: updated tokens
        Core->>Exec: retry request
    end

    Core->>Stream: translate/normalize stream to client format
    Stream-->>Client: SSE chunks / JSON response

    Stream->>Usage: extract usage + persist history/log
```

The budget router carries the actual direct or nested combo branch and selected account into the final SQLite authorization transaction. That transaction rechecks the captured routing inputs alongside current key policy and spend. Its successful `COMMIT` orders revocation; transaction cleanup and the process health check must still succeed before invocation. Unverified helper, capacity-adapter and retry paths do not inherit that authorization.

The native SQLite adapters (`node:sqlite`, `bun:sqlite`, and `better-sqlite3`) remember checkpoint storage failures. An enrolled connection faults the accounting process immediately, blocking further budget dispatch. A connection that encountered the failure earlier refuses accounting enrollment. Temporary lock contention can defer a checkpoint. SQL.js serves ordinary databases as a fallback. On Linux, `NINEROUTER_SQLJS_ACCOUNTING=1` explicitly selects SQL.js for budget storage. Use one writer process per database on a local volume. SQL.js rejects native WAL databases and recovery sidecars. It acknowledges budget writes after syncing the temporary image, renaming it over the database and syncing the parent directory. A failed publication blocks further budget dispatch in that process.

After a clean shutdown, SQL.js releases writer ownership. After a crash, it only reclaims the writer record if it can prove the recorded PID has exited in the same boot and PID namespace. A reboot, a recreated container, or an incomplete writer record can require offline recovery. Keep the volume offline if writer ownership is uncertain.

SQLite lightweight backups retain WAL mode when the source uses WAL. They preserve the `requestDetails` table and its indexes with an empty table so the database can pass the installed schema audit. An older snapshot contains the policy and recorded spend from the time it was taken.

Open **Usage → Budget** to compare weekly and monthly spend across API keys. Expand a key to see its remaining amounts, reset times, and budget form. **Manage budget** in Endpoint opens the corresponding row. Enter a USD limit for either period. Leave a period blank or enter **Unlimited** for no limit. The exact nano-USD API values are stored in SQLite. A zero limit blocks the next request. The same-origin admin PUT uses the observed policy version, with zero for the first save. A 409 requires a refresh before editing again. The budget view shows recorded spend and the next resets in the Ho Chi Minh City calendar. An unavailable database hides the editor. A new policy takes effect at its SQLite commit. Ordinary transport calls recheck classification at dispatch. Some browser or adapter operations are initiated out of process and can return a temporary first-save conflict while they are starting.

The router picks the upstream account for each request. The usage producer and tariff must both match the selected route. When the selected account is ineligible before dispatch, the router tries the next account allowed by its routing rules. If every account is ineligible, the request stops before sending inference. Review the warning in the form before saving a budget on a key that uses unsupported routes.

On the budgeted Codex OAuth route, the router meters native Responses and Responses Lite SSE. A native `compaction_trigger` stays in the final input position. The compatibility endpoint `/v1/responses/compact` uses the same metered SSE request internally and returns a compaction JSON object after the terminal is recorded. Clients can replay the resulting checkpoint as Responses history. Budget accepts inline images and PDF/text files, inlines supported public image URLs, and accepts images in tool results. Audio input, account-scoped file IDs and hosted tools without a qualified charge are rejected with a feature-specific error. Binary or encrypted checkpoint bytes are excluded from token estimates. Reported input, cache and output usage take precedence.

**Usage → Overview** includes settled Budget attempts alongside ordinary history. The API key view groups by stable key ID and shows one Cost column. Expanded rows show recorded Budget spend and usage quality. **Budget week** and **Budget month** use the same Ho Chi Minh City boundaries as the Budget tab. The scoped Usage API returns the Budget amount in exact nanoUSD and reports when the ledger cannot be read.

### Docker build and Budget storage

Build the Linux amd64 internal image with `docker build -t 9router .`. The Dockerfile defaults to internal accounting on Node 24 Alpine. Pass `--build-arg ACCOUNTING_EDITION=release` to build the release edition. The Docker publishing workflow selects the release edition on Node 22 Alpine.

Stop the old container and start with the same data volume and `DATA_DIR`. On the first upgrade the image creates a full snapshot under `before-budget-*/data.sqlite`, runs the existing SQLite migrations, and adds the empty budget tables. Restarting checks the schema and keeps existing policy, key lifecycle, and spend. Startup uses the data volume alone. The [offline companion](../docker/internal-accounting-operator.Dockerfile) can still prepare and check volumes.

For an instance using SQL.js budget storage, set `NINEROUTER_SQLJS_ACCOUNTING=1` on both the offline companion and the internal app. Use a fresh SQL.js database or a snapshot from that adapter. Keep native WAL volumes on a native adapter.

For a previously mounted Anthropic binding, stop the app and pipe the legacy JSON into the companion’s `--import-workspace-binding /work/instance` command with the prepared data volume at that path. The companion backs up the database and imports evidence only when the saved connection and credential digest match. Repeating an import with the same evidence is safe. Remove the old file mount from the app container. To enter new evidence, verify that the saved API key belongs to one workspace in Anthropic, then use **Budget accounting workspace** on the Anthropic connection. Replacing the credential invalidates prior evidence. Anthropic API-key accounting covers direct Messages at `inference_geo=global` and `service_tier=standard_only` with a synchronized tariff for the routed model.

For budget management writes, set the server-side `BASE_URL` to the dashboard URL users open in the browser when that origin differs from the server listener. 9Router compares the browser Origin with the configured URL's origin. For example, use `BASE_URL=https://router.example.com` behind a TLS reverse proxy. When the setting is absent, 9Router uses the request URL generated by Next.js.

On the Endpoint dashboard, open **Accounting status** for an active budget key and choose **Rotate API key**. Rotation requires an authenticated dashboard session and matching Origin. It preserves the key ID, limits and recorded spend, and revokes the previous secret. The dashboard displays the replacement once after SQLite confirms the update. Key list, detail and update responses omit the rotated secret. If the response is lost, the dashboard looks up the original operation. Refresh accounting status and explicitly confirm another rotation to obtain a fresh secret. API clients send `expectedVersion` and a 32-character lowercase hexadecimal `operationId` to `POST /api/keys/{id}/budget/rotate`. A repeat of the same request returns its receipt. A signed dashboard session can also read the receipt at `GET /api/keys/{id}/budget/rotate?operationId={operationId}`. Reusing a recorded operation ID with a different key or expected version returns 409.

On the Endpoint dashboard, deleting an ordinary key removes its database row. Deleting a Budget key requires an authenticated dashboard session and matching Origin. It retires and hides the key from the key management lists in one SQLite transaction. The disabled record and stable ID remain available for accounting history and existing usage lookups. The deleted credential can no longer authenticate.

Budgeted inference supports direct HTTPS or a strict HTTP CONNECT pool saved on the selected connection. The pool must be active, have type `http`, use a plain HTTP proxy URL without embedded credentials, and have no bypass list. The final budget transaction rechecks the pool ID and URL. A proxy failure stops the attempt. OAuth token grants use the same selected transport.

Codex OAuth accounting uses the effective account ID and credentials of the selected connection. Each model requires a synchronized USD rate from the OpenAI Work and Codex rate card. When that card has no price row for Codex OAuth Standard `gpt-reserve`, its usage contributes 0 nano-USD. Model access and budget admission still apply. It covers native `POST /v1/responses` streaming and text or function-tool requests through `POST /v1/chat/completions` with SSE or JSON output. Both routes meter the same upstream Responses stream and draw from the same client-key budget. For a completed response with missing usage, 9Router estimates missing input from the effective request and missing output from observed deltas. The dashboard marks estimated spend and shows when some usage remains unknown. Budget admission compares recorded spend with the saved limit.

Budget keys can call Codex OAuth through fallback and round-robin combos, including nested combos. A restricted key must allow the outer combo. The selected model uses its own price and charges the same key budget. The combo returns the accounting result from that model, including any refusal, without trying another combo member.

Budgeted Codex requests support native Responses Lite on models that use it. Client metadata and client tool definitions are preserved. Budgeted Codex Responses preserves text and encrypted content blocks in messages between agents, in their original order. User messages can also contain inline image data, including screenshots retained in resumed conversations. These requests use provider-reported token counts. For requests with images or encrypted agent content, the ledger leaves unreported input and cached input usage unknown and records any reported output usage. Budget charges each request according to the requested speed. Standard uses the Work and Codex USD rate card. Fast (`priority` on the upstream wire) applies the model's synchronized [Credits / PAYG multiplier](https://learn.chatgpt.com/docs/pricing.md#speed-multipliers) to input, cached input, and output rates. For example, Fast on `gpt-6.2-sol` uses twice the Standard rates. Both speeds debit the same API-key budget. Attempts preserve their original price snapshot. When a Fast request arrives before its reference prices are available, the router fetches missing tariffs from OpenAI immediately. Concurrent requests share the fetch, and later requests use the stored tariffs. If the fetch fails, the router refuses Fast before dispatch and allows another on-demand fetch after a short cooldown. Unsupported speeds are refused before dispatch. `MODEL_CATALOG_SYNC=off` disables these fetches. Budgeted Codex requests use RTK to compress eligible tool output when RTK is enabled and the request allows token saving. Accounting validates the final serialized request and uses it for input estimates when upstream usage is missing.

For Pi and other Chat Completions clients, the budgeted Codex OAuth route (`cx/<model>`) accepts a positive integer `max_tokens` for compatibility. Codex OAuth offers no per-request output cap, so the response can exceed that value. If a workflow requires a hard cap, select a supported model on the OpenAI API-key route. OpenAI applies the limit through `max_completion_tokens`. [Codex OAuth dispatch](../src/lib/accounting/codex-dispatch-context.js) · [OpenAI API-key dispatch](../src/lib/accounting/openai-dispatch-context.js)

Pi can send `prompt_cache_retention: "24h"` in interactive sessions. The budgeted Codex OAuth Chat Completions route accepts this hint at ingress and forwards `prompt_cache_key` when present. Codex OAuth controls the cache lifetime.

For budgeted Codex Chat Completions, a native incomplete terminal with reason `max_output_tokens` produces the Chat finish reason `length`. The `content_filter` reason passes through. An interruption or unrecognized cutoff returns HTTP 502 for JSON clients or an error event for streaming clients. The router settles eligible usage from the native terminal before returning the converted result.

For Codex Responses, a successful HTTP 200 can carry SSE without a Content-Type header. Accounting validates the native events and settles usage from a valid terminal event.

If the upstream connection drops after dispatch and before usable usage arrives, the router keeps the original attempt in SQLite and sends the client a stream error. The router does not replay that attempt or record a zero-cost terminal. Recorded spend can therefore understate upstream usage for that request.

Claude OAuth accounting applies to native Claude models with a published Standard rate, including supported combos, through `/v1/messages` and `/v1/v1/messages`. The selected connection must have an eligible transport. Fast mode and unsupported models are refused before dispatch. Eligible models charge the same client-key budget.

Claude Messages can serve Chat Completions and Responses clients through the internal budget routes. The router retains native signed and redacted blocks for tool continuations in bounded process memory. Replay requires the original client key, provider, routed model, connection and tool calls. Expiry, eviction or a process restart requires starting a new conversation if those calls must be continued. Each turn settles against its native Messages usage.

Claude and Codex OAuth refreshes serialize by connection. Before any retry, SQLite must acknowledge the completed attempt and the credential update. A successor inference goes through a fresh budget and access check and gets a new attempt ID. Auth traffic has no inference charge.

For a text-only Claude or Codex OAuth request, a qualifying complete native overload response can trigger one account fallback after the ledger acknowledges the original attempt. The router selects the successor at that point. The successor has its own credential, tariff, and budget check under the original client key. Reaching the budget on the first attempt blocks the second POST.

A budgeted Codex route accepts Messages requests at `/v1/messages` and returns Messages JSON or SSE. This compatibility path requires a positive integer `max_tokens` and omits the output limit on the upstream Codex POST. A response can exceed the client's token limit. The ledger uses the original Codex usage and checks recorded spend before the next POST. Text and client function tools are accepted; unsupported fields, hosted tools and opaque Claude thinking history are refused before dispatch.

Codex can also transfer a text request when the first native SSE frame is a complete `response.failed` with code `server_is_overloaded` and all priced usage counters. The same reader records the debit before requesting the backup attempt. An earlier event, a heartbeat or expiry of `EMPTY_PEEK_DEADLINE_MS` commits the request to the original stream. Claude SSE errors have no verified final usage cutoff and are returned to the client.

The OpenAI API-key binding uses `clientKeyId` and `openaiBinding` with `connectionId` and `serviceTier` set to `standard`. Chat Completions and Responses requests use the synchronized OpenAI API tariff for their routed model. A missing applicable tariff blocks dispatch. API pricing and Codex subscription reference prices are stored separately.

## Combo + Account Fallback Flow

```mermaid
flowchart TD
    A[Incoming model string] --> B{Is combo name?}
    B -- Yes --> C[Load combo models sequence]
    B -- No --> D[Single model path]

    C --> E[Try model N]
    E --> F[Resolve provider/model]
    D --> F

    F --> G[Select account credentials]
    G --> H{Credentials available?}
    H -- No --> I[Return provider unavailable]
    H -- Yes --> J[Execute request]

    J --> K{Success?}
    K -- Yes --> L[Return response]
    K -- No --> M{Fallback-eligible error?}

    M -- No --> N[Return error]
    M -- Yes --> O[Mark account unavailable cooldown]
    O --> P{Another account for provider?}
    P -- Yes --> G
    P -- No --> Q{In combo with next model?}
    Q -- Yes --> E
    Q -- No --> R[Return all unavailable]
```

Fallback decisions are driven by `open-sse/services/accountFallback.js` using status codes and error-message heuristics.

## OAuth Onboarding and Token Refresh Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant UI as Dashboard UI
    participant OAuth as /api/oauth/[provider]/[action]
    participant ProvAuth as Provider Auth Server
    participant DB as localDb
    participant Test as /api/providers/[id]/test
    participant Exec as Provider Executor

    UI->>OAuth: GET authorize or device-code
    OAuth->>ProvAuth: create auth/device flow
    ProvAuth-->>OAuth: auth URL or device code payload
    OAuth-->>UI: flow data

    UI->>OAuth: POST exchange or poll
    OAuth->>ProvAuth: token exchange/poll
    ProvAuth-->>OAuth: access/refresh tokens
    OAuth->>DB: createProviderConnection(oauth data)
    OAuth-->>UI: success + connection id

    UI->>Test: POST /api/providers/[id]/test
    Test->>Exec: validate credentials / optional refresh
    Exec-->>Test: valid or refreshed token info
    Test->>DB: update status/tokens/errors
    Test-->>UI: validation result
```

Refresh during live traffic is executed inside `open-sse/handlers/chatCore.js` via executor `refreshCredentials()`.

## Cloud Sync Lifecycle (Enable / Sync / Disable)

```mermaid
sequenceDiagram
    autonumber
    participant UI as Endpoint Page UI
    participant Sync as /api/sync/cloud
    participant DB as localDb
    participant Cloud as External Cloud Sync
    participant Claude as ~/.claude/settings.json

    UI->>Sync: POST action=enable
    Sync->>DB: set cloudEnabled=true
    Sync->>DB: ensure API key exists
    Sync->>Cloud: POST /sync/{machineId} (providers/aliases/combos/keys)
    Cloud-->>Sync: sync result
    Sync->>Cloud: GET /{machineId}/v1/verify
    Sync-->>UI: enabled + verification status

    UI->>Sync: POST action=sync
    Sync->>Cloud: POST /sync/{machineId}
    Cloud-->>Sync: remote data
    Sync->>DB: update newer local tokens/status
    Sync-->>UI: synced

    UI->>Sync: POST action=disable
    Sync->>DB: set cloudEnabled=false
    Sync->>Cloud: DELETE /sync/{machineId}
    Sync->>Claude: switch ANTHROPIC_BASE_URL back to local (if needed)
    Sync-->>UI: disabled
```

Periodic sync is triggered by `CloudSyncScheduler` when cloud is enabled.

## Data Model and Storage Map

```mermaid
erDiagram
    SETTINGS ||--o{ PROVIDER_CONNECTION : controls
    PROVIDER_NODE ||--o{ PROVIDER_CONNECTION : backs_compatible_provider
    PROVIDER_CONNECTION ||--o{ USAGE_ENTRY : emits_usage

    SETTINGS {
      boolean cloudEnabled
      number stickyRoundRobinLimit
      boolean requireLogin
      string password_hash
    }

    PROVIDER_CONNECTION {
      string id
      string provider
      string authType
      string name
      number priority
      boolean isActive
      string apiKey
      string accessToken
      string refreshToken
      string expiresAt
      string testStatus
      string lastError
      string rateLimitedUntil
      json providerSpecificData
    }

    PROVIDER_NODE {
      string id
      string type
      string name
      string prefix
      string apiType
      string baseUrl
    }

    MODEL_ALIAS {
      string alias
      string targetModel
    }

    COMBO {
      string id
      string name
      string[] models
    }

    API_KEY {
      string id
      string name
      string key
      string machineId
      boolean isActive
    }

    USAGE_ENTRY {
      string provider
      string model
      number prompt_tokens
      number completion_tokens
      string connectionId
      string timestamp
    }
```

Physical storage files:

- main state: `${DATA_DIR}/db.json` (or `~/.9router/db.json`)
- usage stats: `~/.9router/usage.json`
- request log lines: `~/.9router/log.txt`
- optional translator/request debug sessions: `<repo>/logs/...`

## Deployment Topology

```mermaid
flowchart LR
    subgraph LocalHost[Developer Host]
        CLI[CLI Tools]
        Browser[Dashboard Browser]
    end

    subgraph ContainerOrProcess[9Router Runtime]
        Next[Next.js Server\nPORT=20128]
        Core[SSE Core + Executors]
        MainDB[(db.json)]
        UsageDB[(usage.json/log.txt)]
    end

    subgraph External[External Services]
        Providers[AI Providers]
        SyncCloud[Cloud Sync Service]
    end

    CLI --> Next
    Browser --> Next
    Next --> Core
    Next --> MainDB
    Core --> MainDB
    Core --> UsageDB
    Core --> Providers
    Next --> SyncCloud
```

## Module Mapping (Decision-Critical)

### Route and API Modules

- `src/app/api/v1/*`, `src/app/api/v1beta/*`: compatibility APIs
- `src/app/api/providers*`: provider CRUD, validation, testing
- `src/app/api/provider-nodes*`: custom compatible node management
- `src/app/api/oauth/*`: OAuth/device-code flows
- `src/app/api/keys*`: local API key lifecycle
- `src/app/api/models/alias`: alias management
- `src/app/api/combos*`: fallback combo management
- `src/app/api/pricing`: pricing overrides for cost calculation
- `src/app/api/usage/*`: usage and logs APIs
- `src/app/api/sync/*` + `src/app/api/cloud/*`: cloud sync and cloud-facing helpers
- `src/app/api/cli-tools/*`: local CLI config writers/checkers

### Routing and Execution Core

- `src/sse/handlers/chat.js`: request parse, combo handling, account selection loop
- `open-sse/handlers/chatCore.js`: translation, executor dispatch, retry/refresh handling, stream setup
- `open-sse/executors/*`: provider-specific network and format behavior

### Translation Registry and Format Converters

- `open-sse/translator/index.js`: translator registry and orchestration
- Request translators: `open-sse/translator/request/*`
- Response translators: `open-sse/translator/response/*`
- Format constants: `open-sse/translator/formats.js`

### Persistence

- `src/lib/localDb.js`: persistent config/state
- `src/lib/usageDb.js`: usage history and rolling request logs

## Provider Executor Coverage

Specialized executors:

- `antigravity`
- `gemini-cli`
- `github`
- `kiro`
- `codex`
- `cursor`

Default executor path:

- all other providers (including compatible node providers) use `open-sse/executors/default.js`

## Format Translation Coverage

Detected source formats include:

- `openai`
- `openai-responses`
- `claude`
- `gemini`

Target formats include:

- OpenAI chat/Responses
- Claude
- Gemini/Gemini-CLI/Antigravity envelope
- Kiro
- Cursor

Translations are selected dynamically based on source payload shape and provider target format.

## Failure Modes and Resilience

## 1) Account/Provider Availability

- provider account cooldown on transient/rate/auth errors
- account fallback before failing request
- combo model fallback when current model/provider path is exhausted

## 2) Token Expiry

- pre-check and refresh with retry for refreshable providers
- 401/403 retry after refresh attempt in core path

## 3) Stream Safety

- disconnect-aware stream controller
- translation stream with end-of-stream flush and `[DONE]` handling
- usage estimation fallback when provider usage metadata is missing

## 4) Cloud Sync Degradation

- sync errors are surfaced but local runtime continues
- scheduler has retry-capable logic, but periodic execution currently calls single-attempt sync by default

## 5) Data Integrity

- DB shape migration/repair for missing keys
- corrupt JSON reset safeguards for localDb and usageDb

## Observability and Operational Signals

Runtime visibility sources:

- console logs from `src/sse/utils/logger.js`
- per-request usage aggregates in `usage.json`
- textual request status log in `log.txt`
- optional deep request/translation logs under `logs/` when `ENABLE_REQUEST_LOGS=true`
- dashboard usage endpoints (`/api/usage/*`) for UI consumption

## Security-Sensitive Boundaries

- JWT secret (`JWT_SECRET`) secures dashboard session cookie verification/signing
- Initial password fallback (`INITIAL_PASSWORD`, default `123456`) must be overridden in real deployments
- API key HMAC secret (`API_KEY_SECRET`) secures generated local API key format
- Provider secrets (API keys/tokens) are persisted in local DB and should be protected at filesystem level
- Cloud sync endpoints rely on API key auth + machine id semantics

## Environment and Runtime Matrix

Environment variables actively used by code:

- App/auth: `JWT_SECRET`, `INITIAL_PASSWORD`
- Storage: `DATA_DIR`
- Security hashing: `API_KEY_SECRET`, `MACHINE_ID_SALT`
- Logging: `ENABLE_REQUEST_LOGS`
- Sync/cloud URLing: `NEXT_PUBLIC_BASE_URL`, `NEXT_PUBLIC_CLOUD_URL`
- Outbound proxy: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and lowercase variants
- Platform/runtime helpers (not app-specific config): `APPDATA`, `NODE_ENV`, `PORT`, `HOSTNAME`

## Known Architectural Notes

1. `usageDb` currently stores under `~/.9router` and does not follow `DATA_DIR`.
2. `/api/v1/route.js` returns a static model list and is not the main models source used by `/v1/models`.
3. Request logger writes full headers/body when enabled; treat log directory as sensitive.
4. Cloud behavior depends on correct `NEXT_PUBLIC_BASE_URL` and cloud endpoint reachability.
5. The OpenCode free-tier fingerprint in `open-sse/utils/opencodeFingerprint.js` rewrites `tools` before the upstream call: a caller tool that already uses a fingerprint name (`read`/`shell`) adopts OpenCode's definition when its parameters can carry them, otherwise it is aliased and restored on the response side. The definitions are a frozen capture of the OpenCode CLI, so `shell`'s description embeds the capture platform (`Linux`/`bash`) and is rewritten for clients on any other platform.

## Operational Verification Checklist

- Build from source: `cd /root/dev/9router && npm run build`
- Build Docker image: `cd /root/dev/9router && docker build -t 9router .`
- Start service and verify:
- `GET /api/settings`
- `GET /api/v1/models`
- CLI target base URL should be `http://<host>:20128/v1` when `PORT=20128`
