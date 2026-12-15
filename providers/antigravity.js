import GLib from 'gi://GLib';

import {backoffSeconds} from '../lib/backoff.js';
import {exists, expandHome} from '../lib/files.js';
import {runUntilMatch} from '../lib/subprocess.js';
import {ErrorKind, Provider, UsageError} from './provider.js';

const FALLBACK_BIN = '~/.local/bin/agy';
const STATE_DIR = 'codenotchbar/agy-work';
const PRINT_TIMEOUT = '30s';
const SOURCE = 'CLI agy --print /usage';
const PROCESS_TIMEOUT_SECONDS = 70;
/** Each read starts the CLI, which may call the network: never more often than this. */
const MIN_INTERVAL_MS = 60 * 1000;
const MAX_OUTPUT = 64 * 1024;
/** Printed by the CLI when it has no stored login and starts an OAuth flow. */
const AUTH_REQUIRED = /Authentication required/i;
/** While signed out, do not start the CLI again more often than this. */
const AUTH_RECHECK_MS = 5 * 60 * 1000;

const STUB_DIR = 'codenotchbar/agy-no-browser';

/**
 * Without a stored login the CLI starts an OAuth flow and runs `xdg-open`,
 * which on GNOME reaches the running browser over D-Bus whatever DISPLAY says.
 * A background poll must never do that, so `xdg-open` is shadowed by a no-op.
 *
 * @returns {Object<string, string>} environment for the child process
 */
function noBrowserEnv() {
    const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), STUB_DIR]);
    const stub = GLib.build_filenamev([dir, 'xdg-open']);
    if (!exists(stub)) {
        GLib.mkdir_with_parents(dir, 0o700);
        GLib.file_set_contents(stub, '#!/bin/sh\nexit 0\n');
        GLib.chmod(stub, 0o700);
    }
    return {
        PATH: `${dir}:${GLib.getenv('PATH') ?? '/usr/bin:/bin'}`,
        BROWSER: stub,
    };
}

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const ROW = /^(.+?)\s+Limit\s+Remaining\s+(-?[\d.]+|NaN)%\s+(\S+)$/;

/** @param {string} text raw CLI output, possibly with terminal escapes */
export function sanitize(text) {
    return text.replace(ANSI, '').replace(/\r\n?/g, '\n');
}

function windowId(group) {
    return group.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function windowLabel(group) {
    return group
        .replace(/\s+Models?\b/i, '')
        .replace(/\s+and\s+/i, '/')
        .replace(/\s+Weekly$/i, ' · Weekly')
        .replace(/\s+Five Hour$/i, ' · 5h');
}

const PERIOD = /\s+(Five Hour|Weekly)$/i;

/** 5h before weekly within a model group; anything else keeps its place between them. */
function periodRank(group) {
    const period = PERIOD.exec(group)?.[1].toLowerCase();
    return period === 'five hour' ? 0 : period === 'weekly' ? 2 : 1;
}

/**
 * Keep the CLI's model group order, but list each group's 5h limit before
 * its weekly one.
 *
 * @param {{group: string, window: import('../model/types.js').LimitWindow}[]} rows
 * @returns {import('../model/types.js').LimitWindow[]}
 */
function orderWindows(rows) {
    const groups = [];
    for (const {group} of rows) {
        const key = group.replace(PERIOD, '').toLowerCase();
        if (!groups.includes(key))
            groups.push(key);
    }
    const groupIndex = group => groups.indexOf(group.replace(PERIOD, '').toLowerCase());
    return rows
        .map((row, i) => ({...row, i}))
        .sort((a, b) => groupIndex(a.group) - groupIndex(b.group) ||
            periodRank(a.group) - periodRank(b.group) || a.i - b.i)
        .map(row => row.window);
}

/**
 * Parse `agy --print /usage`: one `<label> Limit Remaining <n>% <reset>` row
 * per quota, columns separated by tabs (older builds: spaces, after a
 * `Quota:` heading). Anything unrecognised is an error, never a zero reading.
 *
 * @param {string} text
 * @returns {import('../model/types.js').LimitWindow[]}
 */
export function parseUsage(text) {
    const rows = [];
    for (const line of sanitize(text).split('\n')) {
        const row = ROW.exec(line.replace(/\t/g, ' ').trim());
        if (!row)
            continue;
        const remaining = Number(row[2]);
        const resetsAt = new Date(row[3]);
        if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100 ||
            Number.isNaN(resetsAt.getTime()))
            throw new UsageError(ErrorKind.BAD_RESPONSE, 'Unreadable Antigravity quota');
        rows.push({
            group: row[1],
            window: {
                id: windowId(row[1]),
                label: windowLabel(row[1]),
                usedFraction: (100 - remaining) / 100,
                resetsAt,
            },
        });
    }
    if (rows.length === 0)
        throw new UsageError(ErrorKind.BAD_RESPONSE, 'Antigravity returned no quota');
    return orderWindows(rows);
}

const FIVE_HOUR = /five_hour$/;
const WEEKLY = /weekly$/;

/** The id of the most used window among those matching `pattern`, or null. */
function tightest(windows, pattern) {
    const matching = windows.filter(w => pattern.test(w.id));
    if (matching.length === 0)
        return null;
    return matching.reduce((a, b) => (b.usedFraction > a.usedFraction ? b : a)).id;
}

const GEMINI = /^gemini/;

/**
 * The rings follow the Gemini limits only: the outer one shows the 5h limit,
 * the inner one the weekly limit. Other model groups (Claude/GPT) stay in the
 * popup. Without Gemini limits every group counts, and without a 5h limit the
 * outer ring falls back to the most used limit of any kind.
 *
 * @param {import('../model/types.js').LimitWindow[]} all
 * @returns {{headlineId: string, weeklyId: string|null}}
 */
export function ringIds(all) {
    const gemini = all.filter(w => GEMINI.test(w.id));
    const windows = gemini.length > 0 ? gemini : all;
    return {
        headlineId: tightest(windows, FIVE_HOUR) ?? tightest(windows, /./),
        weeklyId: tightest(windows, WEEKLY),
    };
}

export class AntigravityProvider extends Provider {
    constructor() {
        super({
            id: 'antigravity',
            displayName: 'Antigravity',
            iconFile: 'antigravity.svg',
            signIn: 'Run `agy` and sign in',
        });
        this._last = null;
        this._lastAt = 0;
        this._inFlight = null;
        this._consecutiveFailures = 0;
        this._retryNoEarlierThan = 0;
        this._needsAuthUntil = 0;
    }

    /** `~/.local/bin` is often missing from the shell's PATH. */
    _binary() {
        return GLib.find_program_in_path('agy') ?? (exists(FALLBACK_BIN) ? expandHome(FALLBACK_BIN) : null);
    }

    async isAvailable() {
        return this._binary() !== null;
    }

    async fetchSnapshot(_http) {
        const now = Date.now();
        if (this._last && now - this._lastAt < MIN_INTERVAL_MS)
            return this._last;
        if (now < this._needsAuthUntil)
            throw new UsageError(ErrorKind.NEEDS_AUTH, this.signIn);
        if (now < this._retryNoEarlierThan) {
            throw new UsageError(ErrorKind.RATE_LIMITED, 'Antigravity did not answer',
                (this._retryNoEarlierThan - now) / 1000);
        }
        this._inFlight ??= this._read().finally(() => {
            this._inFlight = null;
        });
        return this._inFlight;
    }

    async _read() {
        const bin = this._binary();
        if (!bin)
            throw new UsageError(ErrorKind.NEEDS_AUTH, this.signIn);

        // An empty directory of our own: the CLI files a project under its cwd.
        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), STATE_DIR]);
        GLib.mkdir_with_parents(dir, 0o700);
        const result = await runUntilMatch([bin, '--sandbox', '--print-timeout', PRINT_TIMEOUT, '--print', '/usage'],
            PROCESS_TIMEOUT_SECONDS, dir, noBrowserEnv(), AUTH_REQUIRED);
        if (result?.stopped) {
            this._needsAuthUntil = Date.now() + AUTH_RECHECK_MS;
            throw new UsageError(ErrorKind.NEEDS_AUTH, this.signIn);
        }
        this._needsAuthUntil = 0;
        const out = result?.output ?? null;
        if (out === null || out.length > MAX_OUTPUT) {
            const wait = backoffSeconds(this._consecutiveFailures++);
            this._retryNoEarlierThan = Date.now() + wait * 1000;
            throw new UsageError(ErrorKind.BAD_RESPONSE, 'Antigravity did not answer');
        }

        let windows;
        try {
            windows = parseUsage(out);
        } catch (e) {
            if (/sign.?in|log.?in|logged in|authenticat/i.test(out))
                throw new UsageError(ErrorKind.NEEDS_AUTH, this.signIn);
            throw e;
        }
        this._consecutiveFailures = 0;
        this._last = {
            id: this.id,
            displayName: this.displayName,
            windows,
            ...ringIds(windows),
            plan: null,
            fetchedAt: new Date(),
            source: SOURCE,
        };
        this._lastAt = Date.now();
        return this._last;
    }
}
