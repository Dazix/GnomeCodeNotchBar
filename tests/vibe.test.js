import {apiBaseFrom, parseBudget, parsePlan, parseTokens} from '../providers/vibe.js';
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

test('vibe: clamps pay-as-you-go overuse to 1', () => {
    assertEqual(parseBudget({vibe_budget: {usage_percentage: 130}})[0].usedFraction, 1);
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

test('vibe: unusable entries need sign-in', () => {
    for (const raw of [null, 'not json', entry({id_token: undefined}), entry({tenant: undefined}),
        entry({tenant: {organization_id: ''}})])
        assertEqual(throwsKind(() => parseTokens(raw, NOW)), 'needs-auth', `${raw}: `);
});

test('vibe: api base from whoami cache', () => {
    assertEqual(apiBaseFrom({'oidc:v1:x': {payload: {api_base: 'https://api.eu.mistral.ai'}}}),
        'https://api.eu.mistral.ai');
    assertEqual(apiBaseFrom({'oidc:v1:x': {payload: {api_base: 'https://api.mistral.ai/'}}}),
        'https://api.mistral.ai');
    assertEqual(apiBaseFrom(null), 'https://api.mistral.ai');
    assertEqual(apiBaseFrom({}), 'https://api.mistral.ai');
    assertEqual(apiBaseFrom({k: {payload: {api_base: 'http://evil'}}}), 'https://api.mistral.ai');
});
