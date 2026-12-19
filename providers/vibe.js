import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {backoffSeconds} from '../lib/backoff.js';
import {exists, readJson} from '../lib/files.js';
import {HttpError} from '../lib/http.js';
import {ErrorKind, Provider, UsageError} from './provider.js';

const DEFAULT_API_BASE = 'https://api.mistral.ai';
const SIGN_IN = 'Run `vibe` and sign in';
const EXPIRY_MARGIN_MS = 60 * 1000;
/** Vibe's OIDC tokens, stored by Python `keyring` in the Secret Service. */
const KEYRING_SERVICE = 'ai.mistral.vibe.oidc';
const KEYRING_USERNAME = 'cli-oidc:v1:tokens';

let secretPromisified = false;

/**
 * Read Vibe's token entry from the Secret Service. libsecret is loaded only
 * here, so the module imports without it. No unlock is requested: a locked
 * keyring answers nothing, which reads as signed out.
 *
 * @returns {Promise<string|null>}
 */
async function lookupKeyring() {
    const {default: Secret} = await import('gi://Secret?version=1');
    if (!secretPromisified) {
        secretPromisified = true;
        Gio._promisify(Secret.Service, 'get', 'get_finish');
        Gio._promisify(Secret.Service.prototype, 'search', 'search_finish');
        Gio._promisify(Secret.Item.prototype, 'load_secret', 'load_secret_finish');
    }
    const schema = new Secret.Schema('org.freedesktop.Secret.Generic', Secret.SchemaFlags.DONT_MATCH_NAME, {
        service: Secret.SchemaAttributeType.STRING,
        username: Secret.SchemaAttributeType.STRING,
    });
    const service = await Secret.Service.get(Secret.ServiceFlags.NONE, null);
    const items = await service.search(schema, {service: KEYRING_SERVICE, username: KEYRING_USERNAME},
        Secret.SearchFlags.NONE, null);
    return secretFromItems(items);
}

/**
 * The secret of the first unlocked keyring item. Locked items are never
 * loaded, since loading could ask to unlock.
 *
 * @param {Array<{get_locked: () => boolean, load_secret: (c: null) => Promise<boolean>,
 *   get_secret: () => ({get_text: () => string}|null)}>} items
 * @returns {Promise<string|null>} null when there is no entry
 * @throws {UsageError} CREDENTIAL_EXPIRED when every entry is locked: the
 *   user is signed in, so the last reading stays on screen
 */
export async function secretFromItems(items) {
    if (items.length === 0)
        return null;
    const item = items.find(i => !i.get_locked());
    if (!item)
        throw new UsageError(ErrorKind.CREDENTIAL_EXPIRED, 'Keyring locked, unlock it to read Vibe usage');
    await item.load_secret(null);
    return item.get_secret()?.get_text() ?? null;
}

/**
 * Credentials from Vibe's keyring entry. Vibe calls the billing API with the
 * OIDC ID token, not the access token, plus the tenant headers.
 *
 * @param {string|null} raw keyring value (JSON)
 * @param {number} now ms since epoch
 * @returns {{idToken: string, organizationId: string, headers: Object<string, string>}}
 * @throws {UsageError}
 */
export function parseTokens(raw, now) {
    let stored = null;
    try {
        stored = raw ? JSON.parse(raw) : null;
    } catch (_e) {
        stored = null;
    }
    const idToken = stored?.id_token;
    const organization = stored?.tenant?.organization_id;
    if (typeof idToken !== 'string' || !idToken || typeof organization !== 'string' || !organization)
        throw new UsageError(ErrorKind.NEEDS_AUTH, SIGN_IN);
    const expiry = stored.id_token_expires_at;
    // A token in its last minute, or a clock behind Mistral's, would get a
    // 401 that reads as signed out and drops the last reading.
    if (typeof expiry === 'number' && expiry * 1000 - EXPIRY_MARGIN_MS <= now)
        throw new UsageError(ErrorKind.CREDENTIAL_EXPIRED, 'Token expired, use Vibe to refresh');

    const headers = {
        'Authorization': `Bearer ${idToken}`,
        'x-external-organization-id': organization,
    };
    const workspace = stored.tenant.workspace_id;
    if (typeof workspace === 'string' && workspace)
        headers['x-external-workspace-id'] = workspace;
    return {idToken, organizationId: organization, headers};
}

/**
 * The monthly Vibe Code allowance from `/v1/billing/budget`.
 *
 * @param {object|null} payload
 * @returns {import('../model/types.js').LimitWindow[]}
 */
export function parseBudget(payload) {
    const budget = payload?.vibe_budget;
    const percentUsed = Number(budget?.usage_percentage);
    if (!budget || !Number.isFinite(percentUsed))
        return [];
    const resetsAt = budget.reset_at ? new Date(budget.reset_at) : null;
    return [{
        id: 'month',
        label: 'Monthly',
        // Above 1 is pay-as-you-go use past the allowance; the ring clamps itself.
        usedFraction: Math.max(percentUsed / 100, 0),
        resetsAt: resetsAt && !Number.isNaN(resetsAt.getTime()) ? resetsAt : null,
    }];
}

/**
 * @param {object|null} payload `/v1/billing/subscription` response
 * @returns {string|null}
 */
export function parsePlan(payload) {
    const name = payload?.plan_name;
    if (typeof name !== 'string' || !name)
        return null;
    return name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();
}

/**
 * A plain `https://<host>` origin on mistral.ai, or null. The token must
 * never reach another host, whatever the cache file says.
 *
 * @param {string} value
 * @returns {string|null}
 */
function mistralOrigin(value) {
    let uri;
    try {
        uri = GLib.Uri.parse(value, GLib.UriFlags.NONE);
    } catch (_e) {
        return null;
    }
    const host = uri.get_host()?.toLowerCase() ?? '';
    const path = uri.get_path().replace(/\/+$/, '');
    if (uri.get_scheme() !== 'https' || uri.get_userinfo() !== null || uri.get_port() !== -1 ||
        uri.get_query() !== null || uri.get_fragment() !== null || path !== '')
        return null;
    // GLib decodes %XX in the host, so check the characters, not only the suffix.
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host))
        return null;
    if (host !== 'mistral.ai' && !host.endsWith('.mistral.ai'))
        return null;
    return `https://${host}`;
}

/**
 * The API host Vibe was told to use, from its whoami cache (keyed by a hash,
 * one entry per account). The signed-in organization's entry wins.
 *
 * @param {object|null} whoami parsed `whoami_cache.json`
 * @param {string|null} [organizationId] the token's organization
 * @returns {string}
 */
export function apiBaseFrom(whoami, organizationId = null) {
    const origins = [];
    for (const value of Object.values(whoami ?? {})) {
        const base = value?.payload?.api_base;
        const origin = typeof base === 'string' ? mistralOrigin(base) : null;
        if (origin)
            origins.push({origin, organization: value.payload.organization_id});
    }
    const own = origins.find(o => organizationId && o.organization === organizationId);
    return (own ?? origins[0])?.origin ?? DEFAULT_API_BASE;
}

export class VibeProvider extends Provider {
    /**
     * @param {object} [options]
     * @param {() => Promise<string|null>} [options.lookupSecret] reads the keyring entry
     * @param {string} [options.home] Vibe's state directory
     */
    constructor({lookupSecret = lookupKeyring, home = GLib.getenv('VIBE_HOME') ?? '~/.vibe'} = {}) {
        super({
            id: 'vibe',
            displayName: 'Mistral Vibe',
            iconFile: 'vibe.svg',
            signIn: SIGN_IN,
        });
        this._lookupSecret = lookupSecret;
        this._home = home;
        this._consecutiveRateLimits = 0;
        this._retryNoEarlierThan = 0;
    }

    async isAvailable() {
        return GLib.find_program_in_path('vibe') !== null || exists(this._home);
    }

    /**
     * Vibe renews its ID token only while it runs; this extension never does.
     * Expired is not signed out, so the store keeps showing the last reading.
     */
    async fetchSnapshot(http) {
        const now = Date.now();
        if (now < this._retryNoEarlierThan) {
            throw new UsageError(ErrorKind.RATE_LIMITED, 'Rate limited',
                (this._retryNoEarlierThan - now) / 1000);
        }

        let raw;
        try {
            raw = await this._lookupSecret();
        } catch (e) {
            // No Secret Service or no libsecret is not signed out: keep the last reading.
            if (e instanceof UsageError)
                throw e;
            throw new UsageError(ErrorKind.BAD_RESPONSE, 'Keyring unavailable');
        }
        const {organizationId, headers} = parseTokens(raw, now);
        const apiBase = apiBaseFrom(await readJson(`${this._home}/whoami_cache.json`), organizationId);
        const requestHeaders = {...headers, 'Accept': 'application/json'};
        const budgetUrl = `${apiBase}/v1/billing/budget`;

        let budget, subscription;
        try {
            [budget, subscription] = await Promise.all([
                http.getJson(budgetUrl, requestHeaders),
                http.getJson(`${apiBase}/v1/billing/subscription`, requestHeaders).catch(() => null),
            ]);
        } catch (e) {
            throw this._translate(e);
        }
        this._consecutiveRateLimits = 0;

        const windows = parseBudget(budget);
        if (windows.length === 0)
            throw new UsageError(ErrorKind.NOTHING_METERED, 'Mistral reported no Vibe plan usage');

        return {
            id: this.id,
            displayName: this.displayName,
            windows,
            headlineId: windows[0].id,
            plan: parsePlan(subscription),
            fetchedAt: new Date(),
            source: `API ${budgetUrl}`,
        };
    }

    _translate(error) {
        if (error instanceof HttpError) {
            if (error.status === 401 || error.status === 403)
                return new UsageError(ErrorKind.NEEDS_AUTH, this.signIn);
            if (error.status === 429) {
                const wait = backoffSeconds(this._consecutiveRateLimits++, error.retryAfter);
                this._retryNoEarlierThan = Date.now() + wait * 1000;
                return new UsageError(ErrorKind.RATE_LIMITED, 'Rate limited', wait);
            }
            return new UsageError(ErrorKind.BAD_RESPONSE, `Mistral answered ${error.status}`);
        }
        return new UsageError(ErrorKind.BAD_RESPONSE, 'Mistral unreachable');
    }
}
