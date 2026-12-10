// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Simple-mode home "Test" action: sends a minimal non-preset ping request
// through `ConnectionManagerRequestService` for the main chat and background
// helper connections, propagating any user-controlled `AbortSignal` (no fixed
// wall-clock timeout hard-kill) and redacting credential tokens from errors
// without mangling model IDs or UUIDs.

import { i18n } from '../i18n.js';

const PING_MAX_TOKENS = 32;

const SECRET_PATTERNS = [
    /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
    /([?&](?:api[_-]?key|key|token|access[_-]?token|secret|auth)=)[^&\s"'<>]+/gi,
    /((?:x-api-key|api[_-]?key|authorization|access[_-]?token|secret)\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?[^\s"',;}{]+/gi,
    /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g,
    /\bAIza[0-9A-Za-z_-]{35}\b/g,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    /\b(?:sk|tvly|pk|rk|ak|gsk|pplx|xai|fw|r8|hf|ghp|gho|ghu|ghs|ghr|glpat|key|api[_-]?key)[-_][A-Za-z0-9._-]{8,}/gi,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    /\b[a-f0-9]{40,}\b/gi,
    /\b(?=[A-Za-z0-9]{32,}\b)(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{32,}\b/g,
];

/** Redacts credential-shaped tokens in error messages while preserving model IDs and UUIDs. */
export function redactSecrets(text) {
    let out = String(text ?? '');
    out = out.replace(SECRET_PATTERNS[0], '$1***@');
    out = out.replace(SECRET_PATTERNS[1], '$1***');
    out = out.replace(SECRET_PATTERNS[2], '$1***');
    for (const re of SECRET_PATTERNS.slice(3)) out = out.replace(re, '***');
    return out;
}

function collectErrorText(err) {
    const parts = [];
    const seen = new Set();
    let cur = err;
    for (let depth = 0; cur && depth < 5 && !seen.has(cur); depth++) {
        seen.add(cur);
        if (typeof cur === 'string') {
            parts.push(cur);
            break;
        }
        if (cur.name) parts.push(String(cur.name));
        if (cur.message) parts.push(String(cur.message));
        if (cur.status) parts.push(String(cur.status));
        if (cur.error && typeof cur.error === 'object' && cur.error.message) parts.push(String(cur.error.message));
        cur = cur.cause;
    }
    return parts.join(' | ');
}

function isAbortError(err) {
    let cur = err;
    const seen = new Set();
    for (let depth = 0; cur && depth < 5 && !seen.has(cur); depth++) {
        seen.add(cur);
        if (cur?.name === 'AbortError' || cur?.code === 'ABORT_ERR') return true;
        cur = cur.cause;
    }
    return false;
}

/**
 * Classifies a connection error into a concise status code and full redacted reason.
 * @returns {{ code: 'cancelled'|'timeout'|'auth'|'forbidden'|'model'|'rate'|'network'|'server'|'other', reason: string }}
 */
export function classifyConnectionError(err, { aborted = false } = {}) {
    if (aborted) {
        return { code: 'cancelled', reason: i18n('Cancelled') };
    }
    const text = collectErrorText(err);
    if (isAbortError(err) || /\b504\b|\b408\b|ETIMEDOUT|timed? ?out|timeout/i.test(text)) {
        return { code: 'timeout', reason: i18n('Request timed out') };
    }
    if (/\b401\b|unauthori[sz]ed|invalid[ _-]?api[ _-]?key|incorrect api key|(?:missing|empty|no)[ _-]?api[ _-]?key|authentication/i.test(text)) {
        return { code: 'auth', reason: i18n('API key is invalid or expired (401)') };
    }
    if (/\b403\b|forbidden|permission denied/i.test(text)) {
        return { code: 'forbidden', reason: i18n('Access denied (403)') };
    }
    if (/\b404\b|model[^|]{0,60}(?:not[ _]?found|does not exist|not exist|unavailable)|no such model|unknown model|model_not_found/i.test(text)) {
        return { code: 'model', reason: i18n('Model not found or wrong address (404)') };
    }
    if (/\b429\b|rate[ _-]?limit|too many requests|quota|insufficient[_ ]balance/i.test(text)) {
        return { code: 'rate', reason: i18n('Rate limited or out of quota (429)') };
    }
    if (/failed to fetch|network|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|socket hang up|ECONNRESET/i.test(text)) {
        return { code: 'network', reason: i18n('Cannot reach the server') };
    }
    if (/\b5\d\d\b|internal server error|bad gateway|service unavailable/i.test(text)) {
        return { code: 'server', reason: i18n('The server returned an error (5xx)') };
    }
    const brief = redactSecrets(String(err?.cause?.message || err?.message || err || '')).replace(/\s+/g, ' ').trim();
    return { code: 'other', reason: brief || i18n('Unknown error') };
}

/** Connection Manager public state (profiles are redacted, never carry secrets). */
function connectionState(ctx) {
    try {
        return ctx?.getExtensionApi?.('connection-manager')?.getState?.() || {};
    } catch {
        return {};
    }
}

function findProfile(ctx, { id = '', name = '' } = {}) {
    const profiles = Array.isArray(connectionState(ctx).profiles) ? connectionState(ctx).profiles : [];
    if (id) return profiles.find(p => String(p?.id || '') === id) || null;
    if (name) return profiles.find(p => String(p?.name || '').trim() === name) || null;
    return null;
}

/** Sends a minimal probe request against a single profile, controlled solely by user `signal`. */
export async function pingProfile(ctx, profile, { signal = null } = {}) {
    const service = ctx?.ConnectionManagerRequestService;
    if (typeof service?.sendRequest !== 'function') {
        return { ok: false, code: 'other', reason: i18n('Connection Manager is not available yet') };
    }
    if (signal?.aborted) {
        return { ok: false, ...classifyConnectionError(signal.reason, { aborted: true }) };
    }
    const started = Date.now();
    let onAbort = null;
    try {
        const reqPromise = Promise.resolve(service.sendRequest(
            String(profile.id),
            [{ role: 'user', content: 'Reply with OK.' }],
            PING_MAX_TOKENS,
            { stream: false, signal: signal || null, extractData: true, includePreset: false, includeInstruct: false },
        ));
        if (signal && typeof signal.addEventListener === 'function') {
            reqPromise.catch(() => {});
            const abortPromise = new Promise((_, reject) => {
                onAbort = () => reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                if (signal.aborted) onAbort();
                else signal.addEventListener('abort', onAbort, { once: true });
            });
            await Promise.race([reqPromise, abortPromise]);
        } else {
            await reqPromise;
        }
        if (signal?.aborted) {
            return { ok: false, ...classifyConnectionError(signal.reason, { aborted: true }) };
        }
        return { ok: true, ms: Date.now() - started };
    } catch (err) {
        return { ok: false, ...classifyConnectionError(err, { aborted: Boolean(signal?.aborted) }) };
    } finally {
        if (signal && onAbort && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onAbort);
        }
    }
}

/**
 * Tests the main chat and background helper connections. Skips a duplicate request
 * when the helper connection follows or equals the main chat connection.
 * @returns {Promise<{ main: object, aux: object }>}
 */
export async function testSimpleConnections(ctx, options = {}) {
    const cm = connectionState(ctx);
    const mainId = String(cm.selectedProfileId || '').trim();
    const auxName = String(cm.auxiliaryProfile || '').trim();
    const mainProfile = mainId ? findProfile(ctx, { id: mainId }) : null;
    const auxProfile = auxName ? findProfile(ctx, { name: auxName }) : null;

    const mainTask = mainProfile
        ? pingProfile(ctx, mainProfile, options)
        : Promise.resolve({ ok: false, code: 'unset', reason: i18n('No saved main chat connection to test') });

    let auxTask;
    if (!auxName) {
        auxTask = Promise.resolve({ ok: null, code: 'follow', reason: i18n('Follows main chat') });
    } else if (!auxProfile) {
        auxTask = Promise.resolve({ ok: false, code: 'unset', reason: i18n('The selected helper connection no longer exists') });
    } else if (mainProfile && auxProfile.id === mainProfile.id) {
        auxTask = Promise.resolve({ ok: null, code: 'follow', reason: i18n('Same as main chat') });
    } else {
        auxTask = pingProfile(ctx, auxProfile, options);
    }
    const [main, aux] = await Promise.all([mainTask, auxTask]);
    return { main, aux };
}
