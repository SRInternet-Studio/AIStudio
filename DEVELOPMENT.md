# Development Guide

## Architecture Overview

```
┌────────────┐   Zustand    ┌────────────┐   fetch/SSE   ┌──────────────┐
│  React UI  │ ◄──────────► │  chatStore │ ◄────────────► │ Next.js API  │
│ (App Router│              │ (src/store)│                │ routes       │
│  pages)    │              └────────────┘                │ (src/app/api)│
└────────────┘                                            └──────┬───────┘
                                                                 │ libsql
                                                          ┌──────▼───────┐
                                                          │ SQLite (data/│
                                                          │ ai-studio.db)│
                                                          └──────────────┘
```

- **Frontend**: Next.js 16 App Router (Turbopack) pages are thin wrappers
  around the shared `AppShell` component; view state lives in the Zustand
  `chatStore`.
- **Chat pipeline**: `POST /api/chat` proxies to the configured endpoint and
  streams SSE chunks (`data: {...}`) back; `src/lib/api-client.ts` adapts both
  Gemini and OpenAI protocols. Prompt context is bounded by a sliding window
  (CJK-aware token estimate in `src/lib/context-manager.ts`); the optional
  `settings.max_context_tokens` cap (0 = model default) engages the window +
  RAG retrieval earlier to bound per-message input-token cost. Google Search
  grounding citations (`candidates[0].groundingMetadata`) are captured from
  stream/non-stream responses alike and persisted as a `grounding` block;
  `src/lib/grounding.ts` converts them to GFM footnotes at render time
  (segment indices are UTF-8 BYTE offsets — converted before slicing).
- **Persistence**: `src/lib/db.ts` opens a local libsql database at
  `data/ai-studio.db`, auto-creating the `data/` directory and all tables.
- **Long-term memory (RAG)**: when the sliding window trims messages,
  `src/lib/rag.ts` lazily embeds them into `message_embeddings` and retrieves
  relevant chunks back into the prompt on later turns. Embeddings can be
  generated via an OpenAI/Gemini endpoint or fully on-device
  (`@huggingface/transformers` ONNX, no embedding channel required).

## Module Map

| Path | Responsibility |
| --- | --- |
| `src/app` | Route pages (`/`, `/library`, `/dashboard`, `/documentation`, `/prompts/*`) and `api/` endpoints |
| `src/components/chat` | Chat area, message bubbles, input box, message actions |
| `src/components/layout` | AppShell, MainLayout, Sidebar, RunSettingsPanel, PasswordGateProvider |
| `src/components/settings` | Settings window, API config dialog, tool selector |
| `src/components/dashboard` | DB stats, usage charts, data browser |
| `src/components/documentation` | In-app documentation reader (this page) |
| `src/lib` | `db.ts` (libsql + migrations), `auth.ts` (unlock-session guard), `chat-persistence.ts` (idempotent assistant-message persistence), `api-client.ts` (protocol adapters), `context-manager.ts`, `rag.ts` (RAG embedding/retrieval), `models.ts` |
| `src/middleware.ts` | Redirects locked visitors back to the lock screen (cookie-presence check only; the authoritative check is `requireUnlock()` in each API route) |
| `src/store` | Zustand `chatStore` — single source of truth for UI state |
| `src/types` | Shared TypeScript types |

## Backend API Reference

All routes live under `src/app/api` and are `force-dynamic`.

**Authentication (v1.5.1+)**: every database-backed route starts with
`requireUnlock()` (`src/lib/auth.ts`) and returns **401** until the browser
holds a valid `ai_studio_unlock` session cookie (issued by
`POST /api/password` after the password hash matches). No data leaves the
server before unlock. Exempt routes: `/api/password` (the gate itself),
`/api/clear-all` (lock-screen recovery flow), `/api/docs` and `/api/tts`
(no database access). When adding a new database-backed route, add the guard:

```ts
const locked = await requireUnlock(request);
if (locked) return locked;
```

| Method | Route | Description |
| ------ | ----- | ----------- |
| GET | `/api/settings` | Load app settings. |
| PUT | `/api/settings` | Update settings fields (tools_config, schema, function declarations, ...). |
| GET | `/api/password` | Read the app-lock password state (`enabled` + hash). Server-side so every device shares the same lock; exposes only the hash, never the full settings row. |
| PUT | `/api/password` | Set or clear the app-lock password (`{ hash }`; empty hash disables). Stored in `settings.app_password_hash`. |
| POST | `/api/password` | Unlock: verifies the submitted hash server-side and issues the httpOnly `ai_studio_unlock` session cookie (HMAC of a per-database secret in `settings.auth_secret`). Wrong hash → 401. |
| DELETE | `/api/password` | Lock: revokes the unlock session cookie. |
| GET | `/api/conversations` | List all conversations (title, timestamps). |
| POST | `/api/conversations` | Create a new conversation. |
| GET | `/api/conversations/:id` | Fetch conversation + messages; supports `?limit=&before_position=` pagination. |
| PUT | `/api/conversations/:id` | Rename conversation. |
| DELETE | `/api/conversations/:id` | Delete conversation, its messages and associated RAG embeddings. |
| POST | `/api/conversations/import` | Bulk-import from an exported context JSON. |
| POST | `/api/conversations/copy` | Duplicate a conversation. |
| POST | `/api/conversations/branch` | Branch a conversation from a given position. |
| POST | `/api/messages/rerun` | Regenerate from a position without affecting later turns. Rejects negative `from_position` (400) to protect against full-conversation truncation. |
| POST | `/api/chat` | Streaming chat completion (SSE). Applies sliding-window trimming plus RAG memory indexing/retrieval when enabled. Accepts multimodal attachments (image/video/audio/PDF/text) and persists them as blocks; attachment-only messages are allowed. Gemini protocol routes media so Gemini bills it as media (pixel tiles / seconds / pages) instead of base64 text: text files stay inline, **every other media type of any size** is uploaded via the Gemini Files API (`file_data` reference — resumable protocol first, multipart fallback, SHA-256-cached to avoid re-uploads on rerun/regenerate, negative-cached per endpoint when the gateway implements neither). Only when the Files API is truly unavailable does the request degrade to inline. On Gemini 3+ models the user-selected `media_resolution` level is applied per media part. OpenAI protocol sends images only. When the request carries no attachments (rerun/regenerate), they are rebuilt from the stored media blocks of the user message being re-answered. |
| DELETE | `/api/blocks/:id` | Soft-delete a single content block (text or media) of a message. The block is excluded from all future context builds (including rerun attachment rebuilds) and its RAG embeddings are removed. |
| POST | `/api/tts` | Edge-TTS synthesis. |
| GET | `/api/models` | List available models. Gemini-protocol endpoints are queried at `<base>/v1beta/models`; models whose `supportedGenerationMethods` is absent are still included (relays often omit the field) — only models that explicitly lack `generateContent` are filtered out. Custom models are merged in, API definitions winning on duplicate IDs. |
| POST | `/api/models` | Register a custom model. |
| GET | `/api/db-stats` | Database size and table counts. |
| GET | `/api/db-path` | Resolved database path for export. |
| GET | `/api/db-content` | Database content listing for the dashboard. |
| GET | `/api/system-templates` | System instruction templates. |
| GET | `/api/api-configs` | Saved API configurations. |
| GET | `/api/usage-stats` | Per-model usage statistics. |
| POST | `/api/clear-all` | Wipe all user data, reset every settings column to defaults, then `VACUUM` the database so the file actually shrinks (best effort; response carries a `vacuumed` flag). |
| GET | `/api/docs?doc=<name>&lang=<en\|zh>` | Read a project documentation markdown file. |

## Next.js 16 Migration Notes

The codebase was migrated from Next.js 14 → 16 (security dependency
updates). When touching these areas, respect the new contracts:

- **Dynamic route params are async**: route handlers and pages with
  `[id]` segments receive `params: Promise<{ id: string }>` — always
  `const { id } = await params;` before use (see
  `src/app/api/conversations/[id]/route.ts`, `src/app/prompts/[id]/page.tsx`).
- **`serverExternalPackages`** is a TOP-LEVEL next.config key now (the old
  `experimental.serverComponentsExternalPackages` is silently ignored). It
  keeps native modules (msedge-tts/ws, onnxruntime-node, sharp) out of the
  bundle — required for TTS and local RAG embeddings to work.
- **Linting**: `next lint` no longer exists. ESLint 9 flat config lives in
  `eslint.config.mjs` (`eslint-config-next` core-web-vitals); `npm run lint`
  runs `eslint .` directly. React Compiler diagnostics from react-hooks v7
  are kept at `warn` for the legacy codebase.
- **middleware.ts** still works but is deprecated in favor of `proxy.ts`
  (Next 16 logs a notice on startup).

## Dependency Version Pinning

`package.json` declares an `overrides` block that forces transitive versions
which upstream ranges cannot reach on their own — either because a caret range
on a 0.x version cannot cross a minor boundary (`^0.34.5` never resolves to
0.35.x), or because the safe version is a major bump the parent does not yet
declare. Current pins:

| Package | Pinned | Why |
| ------- | ------ | --- |
| `sharp` | 0.35.5 | `@huggingface/transformers` declares `^0.34.5`; also a top-level dependency |
| `adm-zip` | 0.6.1 | `onnxruntime-node` declares `^0.5.16`; also a top-level dependency |
| `axios` | 1.21.1 | reached only through `msedge-tts` |
| `follow-redirects` | 1.16.3 | reached only through `axios` |
| `brace-expansion` | 5.0.13 | reached through the ESLint toolchain |
| `postcss-selector-parser` | 6.1.5 | within both `tailwindcss` and `postcss-nested` ranges |

After changing a pin, run `npm install` and confirm the nested copy is gone
(`node -e "const l=require('./package-lock.json');console.log(Object.keys(l.packages).filter(k=>k.endsWith('/node_modules/sharp')))"`
should print an empty array).

The `sharp` image pipeline is the only consumer with native behaviour worth
re-verifying after a bump: metadata, decode, resize, webp/avif output and
greyscale conversion must all still succeed.

## Database Migrations

`getDb()` (`src/lib/db.ts`) creates missing tables and then runs the
table-driven `COLUMN_MIGRATIONS` list. Current status (all idempotent):

| Table | Columns added over time |
| --- | --- |
| `settings` | `proxy_url`, `structured_output_schema`, `function_declarations`, `stop_sequences`, `rag_enabled`, `rag_provider`, `rag_embedding_model`, `rag_top_k`, `app_password_hash`, `auth_secret`, `media_resolution`, `max_context_tokens` |
| `messages` | `token_count`, `input_tokens`, `output_tokens`, `thought_tokens` |

Each migration first checks `PRAGMA table_info(<table>)` and only runs its
`ALTER` when the column is missing — nothing is re-applied on restart.

**Troubleshooting entry point**: a failing migration is NOT swallowed. The
server logs a `[db] MIGRATION FAILED` block containing the failing step,
the SQL, its purpose, the underlying cause and where to look, then rethrows
so startup fails loudly. Start from `runMigrations()` / `columnExists()` in
`src/lib/db.ts` when reading such a log.

## Frontend State (chatStore)

Key slices in `src/store/chatStore.ts`:

- `settings`, `setSettings` — persisted app settings (mirrored to DB).
- `conversations`, `currentConversation`, `messages` — chat state.
- `activeView` — `playground | history | dashboard | documentation`.
- `pendingRoute` / `isNavigatingRef` — guards for store ↔ route synchronization.
- `messageUsage` — per-message token usage for the current conversation.
- TTS state — voice, volume, rate, pitch, auto-read toggle.

Route pages are intentionally thin: `AppShell` reads `activeView` and renders
the matching view; the store keeps view state when navigating between pages.

## Adding a New Tool

1. Extend `ToolsConfig` in `src/types/index.ts`.
2. Map the flag to the provider payload in `buildToolConfig`
   (`src/lib/api-client.ts`) for both Gemini and OpenAI adapters.
3. Add a toggle in `TOOLS_LIST` (`src/components/layout/RunSettingsPanel.tsx`).
4. Default value goes into the `settings` table defaults (`src/lib/db.ts`).

## Testing & Debugging

- `npm test` runs the focused test suite with Node's built-in test runner
  (native TypeScript type stripping, no extra dependencies).
  `tests/register.mjs` resolves the `@/*` alias; DB-dependent tests use a
  throwaway libsql file in the OS temp directory — the real
  `data/ai-studio.db` is never touched. Suites: assistant-message
  idempotent persistence, position/windowing invariants (incl. CJK-aware
  token estimation), partial-content
  save on stream errors, RAG failure degradation, Gemini media routing
  (inline vs Files API), media_resolution enum gating, Gemini thinking
  config and grounding-footnote insertion (incl. UTF-8 byte-offset
  segments).
- Console logs follow the `[ComponentName]` tag convention, e.g. `[AppShell]`,
  `[Sidebar]`, `[ChatArea]`, `[api/docs]`.
- Verify changes with `npm test`, `npx tsc --noEmit`, `npm run lint` and
  `npm run build`.
- The DB is a plain SQLite file (`data/ai-studio.db`) — inspect it with any
  SQLite tool; deleting it resets the app (including the lock password and
  the `auth_secret` used to sign unlock sessions).
- Run `backup.cmd` before any manual DB surgery: it takes a hot snapshot via
  SQLite's Online Backup API, verifies it, then archives it under
  `data/backup/` with a timestamped name, keeping the newest 5 copies. Safe to
  run while the app is serving traffic, and safe to schedule unattended.
