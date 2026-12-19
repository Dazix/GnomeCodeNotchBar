# Mistral Vibe Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `vibe` provider that shows the monthly Mistral Vibe plan usage in one ring, read from Mistral's billing API with the token Vibe keeps in the GNOME keyring.

**Architecture:** `providers/vibe.js` has pure functions for the token entry and the API answers (unit tested), and a `VibeProvider` class. The class reads the keyring through an injectable `lookupSecret` (libsecret by default) and calls two GET endpoints through the existing `HttpClient`. The provider follows `providers/codex.js` for error handling and the snapshot shape.

**Tech Stack:** GJS ES modules, GNOME Shell extension APIs, `gi://Secret` (libsecret 1), `gi://Soup` 3 through `lib/http.js`, and the project's own test harness (`gjs -m tests/run.js`).

**Spec:** `docs/superpowers/specs/2026-12-19-vibe-provider-design.md`

## Global Constraints

- Never refresh, write or delete Vibe's tokens. Only read the keyring entry.
- Never cause a keyring unlock prompt: no `UNLOCK` flag, and a locked keyring reads as signed out.
- Keyring entry: attributes `service` = `ai.mistral.vibe.oidc`, `username` = `cli-oidc:v1:tokens`. Its value is JSON.
- The bearer token is `id_token`, not `access_token`. Headers: `Authorization: Bearer <id_token>`, `x-external-organization-id: <tenant.organization_id>`, plus `x-external-workspace-id: <tenant.workspace_id>` only when that is non-empty.
- Endpoints: `{apiBase}/v1/billing/budget` and `{apiBase}/v1/billing/subscription`. `apiBase` is `payload.api_base` from the first entry of `$VIBE_HOME/whoami_cache.json` (default `~/.vibe`) when it starts with `https://`, else `https://api.mistral.ai`.
- Provider meta: id `vibe`, displayName `Mistral Vibe`, iconFile `vibe.svg`, signIn ``Run `vibe` and sign in``. Window id `month`, label `Monthly`.
- Expired-token message: `Token expired, use Vibe to refresh`.
- `gi://Secret` must be imported lazily, inside the default lookup. CI installs no Secret typelib, and tests must import `providers/vibe.js` without it.
- Nothing may touch Gio or Soup state at module load, because extensions may change nothing before `enable()` (see `lib/http.js:7`).

## Review Focus

- A keyring entry whose JSON lacks `tenant`, or has an empty `organization_id` (a sign-in before tenant discovery), should read as `NEEDS_AUTH`. The provider must not send a request that will 401. Test in Task 1.
- `usage_percentage` over 100 with pay-as-you-go on should not make `usedFraction` exceed 1, because the ring code draws fractions in 0..1. Clamp to [0, 1], as `codex.js` does for credits. Test in Task 1.
- `whoami_cache.json` that is missing, unreadable, or keyed by an unknown hash should fall back to `https://api.mistral.ai` and not raise an error. Test in Task 2.
- A failing subscription call (403, network error) must not hide the budget ring. Only `plan` becomes null. Test in Task 2.
- A locked or absent keyring, or a missing Secret Service, makes `lookupSecret` resolve null or throw. Either way the result should be `NEEDS_AUTH`, not `BAD_RESPONSE`. Test in Task 2.

---

### Task 1: Pure parsing of the token entry and the billing answers

**Files:**
- Create: `providers/vibe.js` (pure exports only in this task)
- Test: `tests/vibe.test.js`

**Interfaces:**
- Consumes: `ErrorKind`, `UsageError` from `providers/provider.js`.
- Produces:
  - `parseTokens(raw: string|null, now: number) -> {idToken: string, headers: Object<string,string>}`. It throws `UsageError` `NEEDS_AUTH` (message `` Run `vibe` and sign in ``) for null, non-JSON, a missing `id_token` or a missing or empty `tenant.organization_id`. It throws `CREDENTIAL_EXPIRED` (`Token expired, use Vibe to refresh`) when `id_token_expires_at * 1000 <= now`. `headers` holds the `Authorization` and tenant headers from the Global Constraints.
  - `parseBudget(payload: object) -> LimitWindow[]`: either `[]` or `[{id: 'month', label: 'Monthly', usedFraction, resetsAt: Date|null}]` from `payload.vibe_budget`.
  - `parsePlan(payload: object|null) -> string|null`: `plan_name` with the first letter upper case and the rest lower case (`FREE` becomes `Free`, `PRO` becomes `Pro`), or null.
  - `apiBaseFrom(whoami: object|null) -> string`.

- [ ] **Step 1: Write the failing tests** in `tests/vibe.test.js`, using `test`, `assertEqual`, `assertTrue` from `./harness.js`. Fixtures use the real response shape from the spec.

```js
const BUDGET = {vibe_budget: {usage_percentage: 2.5750932, initial_budget: 10.0, currency: 'USD',
    reset_at: '2027-01-06T00:00:00Z', payg_enabled: false}};
const NOW = Date.parse('2026-12-19T20:00:00Z');
const entry = over => JSON.stringify({id_token: 'idt', access_token: 'acc',
    id_token_expires_at: NOW / 1000 + 600,
    tenant: {selection: '', organization_id: 'org', workspace_id: 'ws'}, ...over});
```

  - `vibe: parses the monthly budget`: one window, `id` `month`, `label` `Monthly`, `Math.abs(usedFraction - 0.025750932) < 1e-9`, `resetsAt.toISOString() === '2027-01-06T00:00:00.000Z'`.
  - `vibe: no vibe_budget means no windows`: `parseBudget({api_budget: {}})` deep-equals `[]`. `parseBudget(null)` deep-equals `[]`.
  - `vibe: missing reset_at gives null resetsAt`.
  - `vibe: clamps pay-as-you-go overuse to 1`: `usage_percentage: 130` gives `usedFraction === 1`, and `-5` gives `0`.
  - `vibe: plan name is title cased`: `parsePlan({plan_name: 'FREE'}) === 'Free'`, `parsePlan(null) === null`, `parsePlan({}) === null`.
  - `vibe: builds headers from the stored token`: `parseTokens(entry({}), NOW).headers` deep-equals `{'Authorization': 'Bearer idt', 'x-external-organization-id': 'org', 'x-external-workspace-id': 'ws'}`.
  - `vibe: omits an empty workspace header`: with `tenant.workspace_id: ''`, there is no `x-external-workspace-id` key.
  - `vibe: expired id token`: `id_token_expires_at: NOW / 1000 - 1` throws kind `credential-expired`. An `access_token` that is still valid must not matter.
  - `vibe: unusable entries need sign-in`: `null`, `'not json'`, `entry({id_token: undefined})`, `entry({tenant: undefined})` and `entry({tenant: {organization_id: ''}})` each throw kind `needs-auth`. Use a `throwsKind` helper like the one in `tests/antigravity.test.js`.
  - `vibe: api base from whoami cache`: `apiBaseFrom({'oidc:v1:x': {payload: {api_base: 'https://api.eu.mistral.ai'}}}) === 'https://api.eu.mistral.ai'`. `apiBaseFrom(null)`, `apiBaseFrom({})` and `apiBaseFrom({k: {payload: {api_base: 'http://evil'}}})` each give `'https://api.mistral.ai'`. A trailing `/` is stripped.

- [ ] **Step 2: Run the tests and verify they fail**

Run: `gjs -m tests/run.js`
Expected: FAIL, because the import of `../providers/vibe.js` does not resolve.

- [ ] **Step 3: Implement the four pure exports in `providers/vibe.js`**

  The module imports only `provider.js` at the top, with no GI imports in this task. `apiBaseFrom` takes the first object value that has `payload.api_base`, because the cache key is a hash.

- [ ] **Step 4: Run the tests and verify they pass**

Run: `gjs -m tests/run.js`
Expected: all tests pass, including the existing ones (count = previous count + the new vibe tests), and exit code 0.

- [ ] **Step 5: Commit**

```bash
git branch --show-current   # must print feat/vibe-provider
git add providers/vibe.js tests/vibe.test.js
git commit -m "feat: parse Mistral Vibe tokens and billing answers"
```

### Task 2: VibeProvider, registration, icon and README

**Files:**
- Modify: `providers/vibe.js` (add the class and the default keyring lookup)
- Modify: `providers/registry.js` (import, then `new VibeProvider()` after `AntigravityProvider`)
- Modify: `providers/meta.js` (`{id: 'vibe', displayName: 'Mistral Vibe', iconFile: 'vibe.svg'}` after antigravity)
- Create: `icons/vibe.svg`
- Modify: `README.md` (feature line 7, token table after the Antigravity row, Icons section)
- Test: `tests/vibe.test.js`

**Interfaces:**
- Consumes: the four Task 1 functions; `HttpError` from `lib/http.js`; `backoffSeconds` from `lib/backoff.js`; `exists` and `readJson` from `lib/files.js`.
- Produces: `class VibeProvider extends Provider` with `constructor({lookupSecret, home} = {})`.
  - `lookupSecret: () => Promise<string|null>` defaults to the libsecret lookup.
  - `home: string` defaults to `GLib.getenv('VIBE_HOME') ?? '~/.vibe'`.
  - Methods: `isAvailable()`, `fetchSnapshot(http)`.

- [ ] **Step 1: Write the failing tests.** Use a fake `http` object with `getJson(url, headers)`, which records the calls and answers per URL, and a `lookupSecret` that resolves a Task 1 `entry(...)`. Use a `home` that points at a scratch dir with no `whoami_cache.json`.
  - `vibe: snapshot from budget and subscription`: the result has `id === 'vibe'`, `windows.length === 1`, `headlineId === 'month'`, `plan === 'Free'` and `source === 'API https://api.mistral.ai/v1/billing/budget'`. Both recorded URLs start with `https://api.mistral.ai/v1/billing/`, and both carry the `x-external-organization-id` header.
  - `vibe: subscription failure keeps the ring`: subscription `getJson` rejects with `new HttpError(403, null)`. The snapshot still has one window, and `plan === null`.
  - `vibe: keyring unavailable needs sign-in`: `lookupSecret` resolving `null`, and `lookupSecret` rejecting with `new Error('no service')`, each reject `fetchSnapshot` with kind `needs-auth`.
  - `vibe: 401 needs sign-in, 429 rate limited`: budget rejects with `HttpError(401)`, giving kind `needs-auth`. Budget rejects with `HttpError(429, 30)`, giving kind `rate-limited`, and `retryAfter >= 30`.
  - `vibe: no vibe budget is nothing metered`: a budget answer of `{api_budget: {}}` gives kind `nothing-metered`.
  - `vibe: expired token makes no request`: an expired entry gives kind `credential-expired`, and the fake http records zero calls.

  Check `HttpError`'s constructor signature in `lib/http.js:17` before you write these.

- [ ] **Step 2: Run the tests and verify they fail**

Run: `gjs -m tests/run.js`
Expected: FAIL, because `VibeProvider` is not exported.

- [ ] **Step 3: Implement `VibeProvider`**
  - `isAvailable()`: `GLib.find_program_in_path('vibe') !== null || exists(home)`.
  - `fetchSnapshot(http)`:
    1. Apply the rate-limit gate from `codex.js` (`_retryNoEarlierThan`).
    2. Call `lookupSecret()`; a rejection maps to `NEEDS_AUTH`. Pass the result to `parseTokens(raw, Date.now())`.
    3. Get `apiBase` from `apiBaseFrom(await readJson(`${home}/whoami_cache.json`).catch(() => null))`.
    4. Use `Promise.all` for the budget call and for the subscription call with `.catch(() => null)`. Add `'Accept': 'application/json'` to the headers.
    5. Error translation as in `codex.js` `_translate`, with the messages `Mistral answered ${status}` and `Mistral unreachable`.
    6. Empty `parseBudget` gives `NOTHING_METERED` with `Mistral reported no Vibe plan usage`.
  - Default `lookupSecret`: `const {default: Secret} = await import('gi://Secret')`, then `Secret.password_lookup` on a schema `new Secret.Schema('org.freedesktop.Secret.Generic', Secret.SchemaFlags.DONT_MATCH_NAME, {service: Secret.SchemaAttributeType.STRING, username: Secret.SchemaAttributeType.STRING})` with the Global Constraints attributes. Use `Gio._promisify(Secret, 'password_lookup', 'password_lookup_finish')` once, inside the function. If `password_lookup` turns out to prompt on a locked keyring, switch to `Secret.Service.get` plus `search` with `Secret.SearchFlags.LOAD_SECRETS` and without `UNLOCK`. Verify this in Task 3.

- [ ] **Step 4: Register and document**
  - Registry and meta entries as listed under Files.
  - `icons/vibe.svg`: the Simple Icons `mistralai` SVG (CC0, `https://unpkg.com/simple-icons/icons/mistralai.svg`), with `fill="#ffffff"` added on the root `<svg>`, as in `icons/cursor.svg`.
  - README:
    - Line 7: add **Mistral Vibe** to the agent list.
    - Token table row: `| Mistral Vibe | its sign-in in the GNOME keyring (service \`ai.mistral.vibe.oidc\`), read-only; \`$VIBE_HOME\` or \`~/.vibe/whoami_cache.json\` for the API host | \`api.mistral.ai\` |`
    - Under the table, one sentence: Vibe renews its token only while it runs, so between sessions the widget keeps showing the last reading.
    - Icons section: add `mistralai` to the Simple Icons sentence, and Mistral AI to the trademark list.

- [ ] **Step 5: Run the tests and verify they pass**

Run: `gjs -m tests/run.js`
Expected: all tests pass, and exit code 0.

- [ ] **Step 6: Commit**

```bash
git branch --show-current   # must print feat/vibe-provider
git add providers/vibe.js providers/registry.js providers/meta.js icons/vibe.svg README.md tests/vibe.test.js
git commit -m "feat: add the Mistral Vibe provider"
```

### Task 3: Live check in GNOME Shell

**Files:** none, unless the check finds a bug.

- [ ] **Step 1:** Load the extension in the running session with the `gnome-extension-hot-reload` skill.
- [ ] **Step 2:** With Vibe signed in and run within the last 15 minutes, the widget shows a Mistral Vibe ring at about 3 % (`/usage` in Vibe shows the same number), with plan `Free` and a reset on 6 Jan 2027 in the popout.
- [ ] **Step 3:** Lock the keyring (`seahorse`, or the `gdbus` `Lock` call on the login collection) and wait for one refresh. Expected: no unlock dialog appears, and the Vibe row shows the signed-out state. Then unlock the keyring again.
- [ ] **Step 4:** Report the result. Fix any bug with a test in Task 1 or Task 2 style, then commit with `fix:`.
