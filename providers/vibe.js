import {ErrorKind, UsageError} from './provider.js';

const DEFAULT_API_BASE = 'https://api.mistral.ai';
const SIGN_IN = 'Run `vibe` and sign in';

/**
 * Credentials from Vibe's keyring entry. Vibe calls the billing API with the
 * OIDC ID token, not the access token, plus the tenant headers.
 *
 * @param {string|null} raw keyring value (JSON)
 * @param {number} now ms since epoch
 * @returns {{idToken: string, headers: Object<string, string>}}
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
    if (typeof expiry === 'number' && expiry * 1000 <= now)
        throw new UsageError(ErrorKind.CREDENTIAL_EXPIRED, 'Token expired, use Vibe to refresh');

    const headers = {
        'Authorization': `Bearer ${idToken}`,
        'x-external-organization-id': organization,
    };
    const workspace = stored.tenant.workspace_id;
    if (typeof workspace === 'string' && workspace)
        headers['x-external-workspace-id'] = workspace;
    return {idToken, headers};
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
        usedFraction: Math.min(Math.max(percentUsed / 100, 0), 1),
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
 * The API host Vibe was told to use, from its whoami cache (keyed by a hash).
 *
 * @param {object|null} whoami parsed `whoami_cache.json`
 * @returns {string}
 */
export function apiBaseFrom(whoami) {
    for (const value of Object.values(whoami ?? {})) {
        const base = value?.payload?.api_base;
        if (typeof base === 'string' && base.startsWith('https://'))
            return base.replace(/\/+$/, '');
    }
    return DEFAULT_API_BASE;
}
