# Mistral Vibe provider: design

## Intent

Show the Mistral Vibe plan limit in the widget next to Claude, Codex, Copilot, Cursor and Antigravity, with the same value the `/usage` view in Vibe shows (for example "Free, 2% used, resets on 6 Jan 2027").

## Goals

- A `vibe` provider with one ring: the monthly Vibe Code allowance.
- The plan name (`Free`, `Pro`, ...) in the detail popout.
- It appears only when Vibe is installed and signed in.

## Non-goals

- Pay-per-use API keys (`AccountPlanKind.API`) and Codestral keys: they have no Vibe plan usage.
- Vibe's file token store (`VIBE_TOKEN_STORE=file`, or the keyring fallback on Linux). Only the OS keyring entry is read.
- A Vibe hook that triggers an instant refresh after each turn. It can come later (see Approaches).

## Anti-goals

- Never refresh, write or delete Vibe's tokens. A rotated refresh token could sign Vibe out.
- Never cause a keyring unlock prompt from a background poll.

## Facts checked on this machine (Vibe 3.2.7)

- `GET {api_base}/v1/billing/budget` with Vibe's token answers 200:
  `{"vibe_budget": {"usage_percentage": 2.57, "initial_budget": 10.0, "currency": "USD", "reset_at": "2027-01-06T00:00:00Z", "payg_enabled": false, "windows": [{"name": "month", "usage_percentage": 2.57, "resets_at": "..."}]}, "api_budget": {...}, ...}`.
- `GET {api_base}/v1/billing/subscription` answers `{"plan_name": "FREE", "vibe_payg_enabled": false, ...}`.
- Both endpoints need three headers. Without the tenant headers they answer 401 `Invalid API Key`:
  - `Authorization: Bearer <id_token>`. This is the ID token, not the access token: the access token gets 401.
  - `x-external-organization-id: <tenant.organization_id>`
  - `x-external-workspace-id: <tenant.workspace_id>`, only when it is set.
- Tokens are stored in the Secret Service keyring by Python `keyring`: service `ai.mistral.vibe.oidc`, username `cli-oidc:v1:tokens`. The value is plain JSON with `id_token`, `id_token_expires_at` (epoch seconds), `access_token`, `expires_at`, `refresh_token` and `tenant: {selection, organization_id, workspace_id}`.
- The ID token lives about 15 minutes, and Vibe refreshes it only while it runs.
- `api_base` is in `~/.vibe/whoami_cache.json` (`payload.api_base`, `https://api.mistral.ai`). `VIBE_HOME` overrides `~/.vibe`.

## Approaches

1. **Read the token from the keyring and call the billing API (picked).** This works like the Claude, Codex and Cursor providers, except that the token comes from libsecret instead of a file. It is fast, starts no process and costs nothing. When the ID token has expired, the provider reports `CREDENTIAL_EXPIRED` and the store keeps showing the last reading. That reading stays correct, because usage only grows while Vibe runs, and then the token is fresh.
2. **Run the CLI, as Antigravity does (`vibe -p "/usage"`).** Vibe would keep its own token fresh. However, headless mode sends the prompt to the model, it is not known whether `/usage` works there as a command, and each read would likely create a session and could cost a model call.
3. **A Vibe hook that calls the API and writes a file, as the Claude mod does.** Vibe hooks get no plan data (only per-call token counts), so the hook would repeat approach 1 inside Vibe, plus an install step. It was dropped. Only a trivial `post_agent` hook that touches a file for an instant refresh remains a possible later addition.

## Design

- `providers/vibe.js`: `VibeProvider extends Provider`, with id `vibe`, display name `Mistral Vibe`, icon `vibe.svg` and sign-in hint "Run `vibe` and sign in".
  - `isAvailable()`: `vibe` is on `PATH`, or `$VIBE_HOME` / `~/.vibe` exists.
  - Credentials: an async libsecret lookup of the entry above, without the unlock flag. A missing entry or a locked keyring gives `NEEDS_AUTH`. A missing `id_token` or `organization_id` also gives `NEEDS_AUTH`. When `id_token_expires_at <= now`, the provider raises `CREDENTIAL_EXPIRED` with "Token expired, use Vibe to refresh".
  - Base URL: `payload.api_base` from `whoami_cache.json` when it is an `https` URL, otherwise `https://api.mistral.ai`, then `/v1/billing/...`.
  - It fetches `budget` and `subscription` in parallel. A subscription failure only leaves `plan` null.
  - `parseBudget(payload)` (exported, pure) turns `vibe_budget` into one window `{id: 'month', label: 'Monthly', usedFraction: usage_percentage / 100, resetsAt: reset_at}`. A missing `vibe_budget` gives `NOTHING_METERED`.
  - Errors are handled the same way as in `codex.js`: 401/403 give `NEEDS_AUTH`, 429 gives `RATE_LIMITED` with `backoffSeconds`, anything else gives `BAD_RESPONSE`.
  - `plan`: `FREE` becomes `Free`. `source`: `API https://api.mistral.ai/v1/billing/budget`.
- `providers/registry.js` and `providers/meta.js`: add Vibe after Antigravity.
- `icons/vibe.svg`: a monochrome mark in the style of the other icons.
- `tests/vibe.test.js`: `parseBudget` cases (normal, missing `vibe_budget`, missing `reset_at`, over 100% with pay-as-you-go) and the token checks (expired, missing tenant).
- README: add Vibe to the provider list, with a note that it reads Vibe's keyring entry and shows the last reading while Vibe is not running.

## Left to the builder

- How `Secret` is loaded and promisified in GJS, and whether the lookup goes through `Secret.password_lookup` with a schema (`org.freedesktop.Secret.Generic`, attributes `service` and `username`, `DONT_MATCH_NAME`) or through `Secret.Service` search without `UNLOCK`. It must not prompt.
- The exact icon artwork.
- Whether `usedFraction` above 1 (pay-as-you-go) is clamped. Follow what the ring code already expects.
