import {parseUsage, ringIds, sanitize} from '../providers/antigravity.js';
import {assertEqual, assertTrue, test} from './harness.js';

const TABBED = 'Gemini Models\tWeekly Limit Remaining\t94%\t2026-10-09T06:16:08Z\n' +
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-10-09T06:16:08Z\n';
const HEADED = 'Quota:\nGemini Models Five Hour Limit Remaining 78% 2026-09-10T06:12:31Z\n' +
    'Gemini Models Weekly Limit Remaining 94% 2026-09-12T01:47:23Z\n';

function throwsKind(text) {
    try {
        parseUsage(text);
    } catch (e) {
        return e.kind;
    }
    return null;
}

test('antigravity: parses the tab separated report', () => {
    const w = parseUsage(TABBED);
    assertEqual(w.map(x => x.id), ['gemini_models_weekly', 'claude_and_gpt_models_weekly']);
    assertEqual(w.map(x => x.label), ['Gemini · Weekly', 'Claude/GPT · Weekly']);
    assertTrue(Math.abs(w[0].usedFraction - 0.06) < 1e-9);
    assertEqual(w[1].usedFraction, 0);
    assertEqual(w[0].resetsAt.toISOString(), '2026-10-09T06:16:08.000Z');
});

test('antigravity: parses the headed space separated report', () => {
    const w = parseUsage(HEADED);
    assertEqual(w.map(x => x.label), ['Gemini · 5h', 'Gemini · Weekly']);
    assertTrue(Math.abs(w[0].usedFraction - 0.22) < 1e-9);
});

test('antigravity: outer ring is the most used 5h limit, inner the most used weekly', () => {
    const w = parseUsage('Gemini Models Weekly Limit Remaining 85% 2026-12-03T08:11:00Z\n' +
        'Gemini Models Five Hour Limit Remaining 87% 2026-12-02T23:14:00Z\n' +
        'Claude and GPT models Weekly Limit Remaining 100% 2026-12-03T08:11:00Z\n' +
        'Claude and GPT models Five Hour Limit Remaining 100% 2026-12-02T23:14:00Z\n');
    assertEqual(ringIds(w), {headlineId: 'gemini_models_five_hour', weeklyId: 'gemini_models_weekly'});
});

test('antigravity: rings ignore Claude/GPT limits while Gemini ones exist', () => {
    const w = parseUsage('Gemini Models Weekly Limit Remaining 85% 2026-12-03T08:11:00Z\n' +
        'Gemini Models Five Hour Limit Remaining 87% 2026-12-02T23:14:00Z\n' +
        'Claude and GPT models Weekly Limit Remaining 10% 2026-12-03T08:11:00Z\n' +
        'Claude and GPT models Five Hour Limit Remaining 5% 2026-12-02T23:14:00Z\n');
    assertEqual(ringIds(w), {headlineId: 'gemini_models_five_hour', weeklyId: 'gemini_models_weekly'});
});

test('antigravity: without a 5h limit the outer ring takes the most used one', () => {
    assertEqual(ringIds(parseUsage(TABBED)),
        {headlineId: 'gemini_models_weekly', weeklyId: 'gemini_models_weekly'});
});

test('antigravity: lists each group\'s 5h limit before its weekly one', () => {
    const text = 'Gemini Models\tWeekly Limit Remaining\t94%\t2026-10-09T06:16:08Z\n' +
        'Gemini Models\tFive Hour Limit Remaining\t78%\t2026-10-03T06:16:08Z\n' +
        'Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-10-09T06:16:08Z\n' +
        'Claude and GPT models\tFive Hour Limit Remaining\t90%\t2026-10-03T06:16:08Z\n';
    assertEqual(parseUsage(text).map(x => x.label),
        ['Gemini · 5h', 'Gemini · Weekly', 'Claude/GPT · 5h', 'Claude/GPT · Weekly']);
});

test('antigravity: strips terminal escapes and CRLF', () => {
    const raw = '\x1b[?25h\x1b[32mQuota:\x1b[0m\r\n' + HEADED.split('\n')[1] + '\r\n';
    assertEqual(sanitize(raw), 'Quota:\n' + HEADED.split('\n')[1] + '\n');
    assertEqual(parseUsage(raw).length, 1);
});

test('antigravity: rejects bad readings instead of inventing zeros', () => {
    for (const bad of ['', 'authentication required', 'Quota:\nunknown',
        TABBED.replace('94%', '101%'), TABBED.replace('94%', '-5%'),
        TABBED.replace('94%', 'NaN%'), TABBED.replace('2026-10-09T06:16:08Z', 'not-a-date')])
        assertEqual(throwsKind(bad), 'bad-response');
});
