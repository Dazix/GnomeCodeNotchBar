import GLib from 'gi://GLib';

import {HttpError} from '../lib/http.js';
import {VibeProvider, apiBaseFrom, parseBudget, parsePlan, parseTokens, secretFromItems} from '../providers/vibe.js';
import {assertEqual, assertTrue, test} from './harness.js';

const BUDGET = {
    vibe_budget: {
        usage_percentage: 2.5750932, initial_budget: 10.0, currency: 'USD',
        reset_at: '2027-01-06T00:00:00Z', payg_enabled: false,
    },
};
const NOW = Date.parse('2026-12-19T20:00:00Z');
const entry = over => JSON.stringify({
    id_token: 'idt', access_token: 'acc',
    id_token_expires_at: NOW / 1000 + 600,
    tenant: {selection: '', organization_id: 'org', workspace_id: 'ws'},
    ...over,
});

function throwsKind(fn) {
    try {
        fn();
    } catch (e) {
        return e.kind;
    }
    return null;
}

test('vibe: parses the monthly budget', () => {
    const w = parseBudget(BUDGET);
    assertEqual(w.length, 1);
    assertEqual(w[0].id, 'month');
    assertEqual(w[0].label, 'Monthly');
    assertTrue(Math.abs(w[0].usedFraction - 0.025750932) < 1e-9);
    assertEqual(w[0].resetsAt.toISOString(), '2027-01-06T00:00:00.000Z');
});

test('vibe: no vibe_budget means no windows', () => {
    assertEqual(parseBudget({api_budget: {}}), []);
    assertEqual(parseBudget(null), []);
});

test('vibe: missing reset_at gives null resetsAt', () => {
    const w = parseBudget({vibe_budget: {usage_percentage: 10}});
    assertEqual(w[0].resetsAt, null);
});

test('vibe: pay-as-you-go overuse stays above 1', () => {
    assertEqual(parseBudget({vibe_budget: {usage_percentage: 130}})[0].usedFraction, 1.3);
    assertEqual(parseBudget({vibe_budget: {usage_percentage: -5}})[0].usedFraction, 0);
});

test('vibe: plan name is title cased', () => {
    assertEqual(parsePlan({plan_name: 'FREE'}), 'Free');
    assertEqual(parsePlan({plan_name: 'PRO'}), 'Pro');
    assertEqual(parsePlan(null), null);
    assertEqual(parsePlan({}), null);
});

test('vibe: builds headers from the stored token', () => {
    assertEqual(parseTokens(entry({}), NOW).headers, {
        'Authorization': 'Bearer idt',
        'x-external-organization-id': 'org',
        'x-external-workspace-id': 'ws',
    });
});

test('vibe: omits an empty workspace header', () => {
    const {headers} = parseTokens(entry({tenant: {organization_id: 'org', workspace_id: ''}}), NOW);
    assertTrue(!('x-external-workspace-id' in headers));
});

test('vibe: expired id token', () => {
    const raw = entry({id_token_expires_at: NOW / 1000 - 1, expires_at: NOW / 1000 + 3600});
    assertEqual(throwsKind(() => parseTokens(raw, NOW)), 'credential-expired');
});

test('vibe: id token about to expire counts as expired', () => {
    const raw = entry({id_token_expires_at: NOW / 1000 + 30});
    assertEqual(throwsKind(() => parseTokens(raw, NOW)), 'credential-expired');
});

test('vibe: unusable entries need sign-in', () => {
    for (const raw of [null, 'not json', entry({id_token: undefined}), entry({tenant: undefined}),
        entry({tenant: {organization_id: ''}})])
        assertEqual(throwsKind(() => parseTokens(raw, NOW)), 'needs-auth', `${raw}: `);
});

test('vibe: api base from whoami cache', () => {
    assertEqual(apiBaseFrom({'oidc:v1:x': {payload: {api_base: 'https://api.eu.mistral.ai'}}}),
        'https://api.eu.mistral.ai');
    const twoAccounts = {
        old: {payload: {organization_id: 'other', api_base: 'https://api.eu.mistral.ai'}},
        now: {payload: {organization_id: 'org', api_base: 'https://api.us.mistral.ai'}},
    };
    assertEqual(apiBaseFrom(twoAccounts, 'org'), 'https://api.us.mistral.ai');
    assertEqual(apiBaseFrom(twoAccounts, 'missing'), 'https://api.eu.mistral.ai');
    assertEqual(apiBaseFrom({'oidc:v1:x': {payload: {api_base: 'https://api.mistral.ai/'}}}),
        'https://api.mistral.ai');
    assertEqual(apiBaseFrom(null), 'https://api.mistral.ai');
    assertEqual(apiBaseFrom({}), 'https://api.mistral.ai');
    assertEqual(apiBaseFrom({k: {payload: {api_base: 'http://evil'}}}), 'https://api.mistral.ai');
});

test('vibe: api base never leaves mistral.ai', () => {
    for (const base of ['https://evil.example', 'https://api.mistral.ai.evil.example',
        'https://evilmistral.ai', 'https://user:pw@api.mistral.ai', 'https://api.mistral.ai:8443',
        'https://api.mistral.ai/v1?x=1', 'https://evil.example%2f.mistral.ai',
        'https://evil.example%23.mistral.ai', 'https://evil.example%40.mistral.ai'])
        assertEqual(apiBaseFrom({k: {payload: {api_base: base}}}), 'https://api.mistral.ai', `${base}: `);
    assertEqual(apiBaseFrom({k: {payload: {api_base: 'https://mistral.ai'}}}), 'https://mistral.ai');
});

const SUBSCRIPTION = {plan_name: 'FREE', vibe_payg_enabled: false};
const NO_HOME = GLib.build_filenamev([GLib.get_tmp_dir(), 'codenotchbar-test-no-vibe-home']);

/** Fake HttpClient: answers per endpoint suffix, records every call. */
function fakeHttp(answers) {
    const calls = [];
    return {
        calls,
        getJson(url, headers) {
            calls.push({url, headers});
            const key = Object.keys(answers).find(k => url.endsWith(k));
            const answer = answers[key];
            return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
        },
    };
}

function provider(raw = entry({id_token_expires_at: Date.now() / 1000 + 600})) {
    return new VibeProvider({lookupSecret: () => Promise.resolve(raw), home: NO_HOME});
}

async function rejectsKind(promise) {
    try {
        await promise;
    } catch (e) {
        return e.kind;
    }
    return null;
}

test('vibe: snapshot from budget and subscription', async () => {
    const http = fakeHttp({'/budget': BUDGET, '/subscription': SUBSCRIPTION});
    const s = await provider().fetchSnapshot(http);
    assertEqual(s.id, 'vibe');
    assertEqual(s.windows.length, 1);
    assertEqual(s.headlineId, 'month');
    assertEqual(s.plan, 'Free');
    assertEqual(s.source, 'API https://api.mistral.ai/v1/billing/budget');
    assertEqual(http.calls.length, 2);
    for (const call of http.calls) {
        assertTrue(call.url.startsWith('https://api.mistral.ai/v1/billing/'), call.url);
        assertEqual(call.headers['x-external-organization-id'], 'org');
    }
});

test('vibe: subscription failure keeps the ring', async () => {
    const http = fakeHttp({'/budget': BUDGET, '/subscription': new HttpError(403, null)});
    const s = await provider().fetchSnapshot(http);
    assertEqual(s.windows.length, 1);
    assertEqual(s.plan, null);
});

test('vibe: no keyring entry needs sign-in', async () => {
    const http = fakeHttp({'/budget': BUDGET, '/subscription': SUBSCRIPTION});
    assertEqual(await rejectsKind(provider(null).fetchSnapshot(http)), 'needs-auth');
});

test('vibe: unavailable keyring keeps the last reading', async () => {
    const http = fakeHttp({'/budget': BUDGET, '/subscription': SUBSCRIPTION});
    const broken = new VibeProvider({lookupSecret: () => Promise.reject(new Error('no service')), home: NO_HOME});
    try {
        await broken.fetchSnapshot(http);
        throw new Error('expected rejection');
    } catch (e) {
        assertEqual(e.kind, 'bad-response');
        assertEqual(e.message, 'Keyring unavailable');
    }
});

/** Fake Secret.Item: only what secretFromItems touches. */
function fakeItem(locked, text) {
    return {
        loaded: false,
        get_locked: () => locked,
        load_secret() {
            this.loaded = true;
            return Promise.resolve(true);
        },
        get_secret: () => ({get_text: () => text}),
    };
}

test('vibe: secret from the first unlocked item', async () => {
    const locked = fakeItem(true, 'no');
    const open = fakeItem(false, 'yes');
    assertEqual(await secretFromItems([locked, open]), 'yes');
    assertTrue(!locked.loaded, 'a locked item must not be loaded');
    assertEqual(await secretFromItems([]), null);
});

test('vibe: only locked items is a locked keyring, not signed out', async () => {
    let error = null;
    try {
        await secretFromItems([fakeItem(true, 'no')]);
    } catch (e) {
        error = e;
    }
    assertEqual(error?.kind, 'credential-expired');
    assertEqual(error?.message, 'Keyring locked, unlock it to read Vibe usage');
});

test('vibe: 401 needs sign-in, 429 rate limited', async () => {
    const unauthorized = fakeHttp({'/budget': new HttpError(401, null), '/subscription': SUBSCRIPTION});
    assertEqual(await rejectsKind(provider().fetchSnapshot(unauthorized)), 'needs-auth');
    const limited = fakeHttp({'/budget': new HttpError(429, 30), '/subscription': SUBSCRIPTION});
    try {
        await provider().fetchSnapshot(limited);
        throw new Error('expected rejection');
    } catch (e) {
        assertEqual(e.kind, 'rate-limited');
        assertTrue(e.retryAfter >= 30, `retryAfter ${e.retryAfter}`);
    }
});

test('vibe: no vibe budget is nothing metered', async () => {
    const http = fakeHttp({'/budget': {api_budget: {}}, '/subscription': SUBSCRIPTION});
    assertEqual(await rejectsKind(provider().fetchSnapshot(http)), 'nothing-metered');
});

test('vibe: expired token makes no request', async () => {
    const http = fakeHttp({'/budget': BUDGET, '/subscription': SUBSCRIPTION});
    const expired = provider(entry({id_token_expires_at: Date.now() / 1000 - 1}));
    assertEqual(await rejectsKind(expired.fetchSnapshot(http)), 'credential-expired');
    assertEqual(http.calls.length, 0);
});
