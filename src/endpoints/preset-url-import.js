// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Safely fetches an OpenAI-format completion preset JSON from a remote HTTP(S) URL:
//   - Restricts to default-port http/https URLs without embedded credentials and
//     rewrites GitHub blob web URLs (github.com / www.github.com) to raw file URLs.
//   - Uses sync/net-guard.js SyncAgent for connection-bound DNS + unicast IP checks,
//     while honoring an active global/system proxy when one routes the target URL.
//   - Manually validates up to 3 redirect hops, re-applying URL and SSRF checks on each hop.
//   - Enforces a 15s timeout, a 2 MiB streaming byte cap, and separate JSON object,
//     nesting depth, and prototype-pollution validations without writing to disk.

import net from 'node:net';
import fetch from 'node-fetch';
import sanitize from 'sanitize-filename';
import { isLoopbackHost, resolveProxyForUrl } from '../request-proxy.js';
import { createSyncAgents, isProhibitedSyncAddress } from '../sync/net-guard.js';
import { redactError, sanitizeUrl } from '../util/redact.js';

export const MAX_REMOTE_PRESET_BYTES = 2 * 1024 * 1024;
export const REMOTE_PRESET_TIMEOUT_MS = 15000;
export const MAX_REMOTE_REDIRECTS = 3;
export const MAX_PRESET_JSON_DEPTH = 32;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class PresetUrlImportError extends Error {
    /**
     * @param {number} status HTTP status code
     * @param {string} code Machine-readable error code
     * @param {string} message Human-readable error message
     */
    constructor(status, code, message) {
        super(message);
        this.name = 'PresetUrlImportError';
        this.status = status;
        this.code = code;
    }
}

/**
 * Validates a parsed JSON object against prototype-pollution keys and excessive
 * nesting depth, reporting distinct 422 error codes for each failure mode.
 * @param {unknown} value
 * @param {number} [depth]
 */
function assertSafePresetJsonTree(value, depth = 0) {
    if (depth > MAX_PRESET_JSON_DEPTH) {
        throw new PresetUrlImportError(
            422,
            'max_depth_exceeded',
            `Preset JSON nesting depth exceeds the ${MAX_PRESET_JSON_DEPTH}-level safety limit.`,
        );
    }
    if (!value || typeof value !== 'object') {
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            assertSafePresetJsonTree(item, depth + 1);
        }
        return;
    }
    for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) {
            throw new PresetUrlImportError(
                422,
                'forbidden_key',
                'Preset JSON contains forbidden prototype-pollution keys.',
            );
        }
        assertSafePresetJsonTree(value[key], depth + 1);
    }
}

/**
 * Rejects literal loopback/private hostnames before any outbound transport
 * (including a configured global proxy) sees the request.
 * @param {URL} url
 */
function assertNotLiteralPrivateTarget(url) {
    const bareHost = url.hostname
        .replace(/^\[|\]$/g, '')
        .replace(/\.+$/, '')
        .toLowerCase();
    if (
        !bareHost
        || isLoopbackHost(bareHost)
        || bareHost === 'ip6-localhost'
        || bareHost === 'ip6-loopback'
    ) {
        throw new PresetUrlImportError(400, 'private_address_blocked', 'Private or local network URLs are not allowed.');
    }
    if (net.isIP(bareHost) && isProhibitedSyncAddress(bareHost)) {
        throw new PresetUrlImportError(400, 'private_address_blocked', 'Private or local network URLs are not allowed.');
    }
}

/**
 * Validates protocol, default port, and absence of credentials, and rewrites
 * standard GitHub blob page links to raw.githubusercontent.com links.
 * @param {string} rawUrl
 * @returns {URL}
 */
export function normalizeRemotePresetUrl(rawUrl) {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) {
        throw new PresetUrlImportError(400, 'empty_url', 'Preset URL cannot be empty.');
    }
    if (trimmed.length > 2048) {
        throw new PresetUrlImportError(400, 'url_too_long', 'Preset URL is too long.');
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new PresetUrlImportError(400, 'invalid_url', 'Invalid preset URL. Please include http:// or https://.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
        throw new PresetUrlImportError(400, 'invalid_protocol', 'Invalid preset URL. Please include http:// or https://.');
    }
    if (parsed.username || parsed.password) {
        throw new PresetUrlImportError(400, 'credentials_not_allowed', 'Preset URL must not include embedded credentials.');
    }
    if (parsed.port !== '') {
        throw new PresetUrlImportError(400, 'non_default_port', 'Preset URL must use the default HTTP or HTTPS port.');
    }

    const hostLower = parsed.hostname.toLowerCase();
    if ((hostLower === 'github.com' || hostLower === 'www.github.com') && !parsed.port) {
        const parts = parsed.pathname.split('/').filter(Boolean);
        if (parts.length >= 5 && parts[2] === 'blob') {
            const [owner, repo, , ...rest] = parts;
            const rawTarget = new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${rest.join('/')}`);
            if (parsed.search) {
                rawTarget.search = parsed.search;
            }
            parsed = rawTarget;
        }
    }
    return parsed;
}

/**
 * Derives a sanitized preset name (without `.json`) from Content-Disposition,
 * the resolved URL pathname, or `parsedBody.name`.
 * @param {URL} finalUrl
 * @param {string} [contentDisposition]
 * @param {object | null} [parsedBody]
 * @returns {string}
 */
export function derivePresetNameFromUrl(finalUrl, contentDisposition = '', parsedBody = null) {
    let candidate = '';
    const cd = String(contentDisposition || '');
    const utf8Match = cd.match(/filename\*=UTF-8''([^;]+)/i);
    const plainMatch = cd.match(/filename="?([^";]+)"?/i);
    if (utf8Match?.[1]) {
        try { candidate = decodeURIComponent(utf8Match[1].trim()); } catch { candidate = utf8Match[1].trim(); }
    } else if (plainMatch?.[1]) {
        candidate = plainMatch[1].trim();
    }

    if (!candidate && finalUrl?.pathname) {
        const lastSeg = finalUrl.pathname.split('/').filter(Boolean).pop() || '';
        try { candidate = decodeURIComponent(lastSeg); } catch { candidate = lastSeg; }
    }

    candidate = sanitize(String(candidate || '').trim().replace(/\.json$/i, '').trim()).trim();
    if (!candidate && parsedBody && typeof parsedBody.name === 'string') {
        candidate = sanitize(parsedBody.name.trim().replace(/\.json$/i, '').trim()).trim();
    }
    return candidate.slice(0, 120) || 'Imported Preset';
}

async function readResponseTextBounded(res, maxBytes) {
    const clHeader = res.headers?.get?.('content-length');
    if (clHeader) {
        const declared = Number(clHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            res.body?.destroy?.();
            throw new PresetUrlImportError(413, 'too_large', 'Preset file exceeds the 2MB size limit.');
        }
    }

    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
        const chunks = [];
        let total = 0;
        for await (const chunk of res.body) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
                res.body?.destroy?.();
                throw new PresetUrlImportError(413, 'too_large', 'Preset file exceeds the 2MB size limit.');
            }
            chunks.push(buf);
        }
        return Buffer.concat(chunks, total).toString('utf8');
    }

    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new PresetUrlImportError(413, 'too_large', 'Preset file exceeds the 2MB size limit.');
    }
    return text;
}

/**
 * Classifies transport errors into sanitized PresetUrlImportError instances and
 * logs sanitized diagnostics on the server for unexpected upstream failures.
 * @param {any} err
 * @param {{ targetUrl?: string, timedOut?: boolean, clientAborted?: boolean }} [context]
 * @returns {PresetUrlImportError}
 */
function mapNetworkError(err, { targetUrl = '', timedOut = false, clientAborted = false } = {}) {
    if (err instanceof PresetUrlImportError) return err;
    const code = String(err?.code || err?.cause?.code || '');
    const msg = String(err?.message || err || '');

    if (code === 'SYNC_PRIVATE_ADDRESS' || code === 'SYNC_PRIVATE_ADDRESS_BLOCKED' || /private/i.test(code)) {
        return new PresetUrlImportError(400, 'private_address_blocked', 'Private or local network URLs are not allowed.');
    }
    if (clientAborted && !timedOut) {
        return new PresetUrlImportError(499, 'client_closed', 'Request was cancelled before preset import completed.');
    }
    if (timedOut || err?.name === 'AbortError' || err?.cause?.name === 'AbortError' || code === 'ABORT_ERR' || /aborted|timed out/i.test(msg)) {
        return new PresetUrlImportError(504, 'timeout', 'Fetching preset from URL timed out.');
    }

    console.warn(
        '[preset-url-import] Upstream fetch error:',
        targetUrl ? sanitizeUrl(targetUrl) : '(unknown url)',
        redactError(err),
    );

    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL' || code === 'SYNC_DNS_ERROR') {
        return new PresetUrlImportError(502, 'dns_error', 'Failed to resolve preset URL hostname.');
    }
    if (/^(?:CERT_|UNABLE_TO_VERIFY|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|ERR_TLS_)/i.test(code)) {
        return new PresetUrlImportError(502, 'tls_error', 'TLS verification failed while fetching preset URL.');
    }
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
        return new PresetUrlImportError(502, 'connection_failed', `Failed to connect to preset URL (${code}).`);
    }
    return new PresetUrlImportError(502, 'network_error', 'Failed to fetch preset from URL.');
}

/**
 * Fetches and validates an OpenAI preset JSON from a remote URL with SSRF
 * protection, global-proxy compatibility, redirect validation, and 2 MiB size cap.
 * @param {string} rawUrl
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   agentsFactory?: typeof createSyncAgents,
 *   proxyResolver?: (url: string) => string | Promise<string>,
 *   network?: object,
 *   signal?: AbortSignal,
 *   maxBytes?: number,
 *   timeoutMs?: number,
 *   maxRedirects?: number,
 * }} [options]
 * @returns {Promise<{ suggestedName: string, resolvedUrl: string, preset: object }>}
 */
export async function fetchPresetFromRemoteUrl(rawUrl, {
    fetchImpl = fetch,
    agentsFactory = createSyncAgents,
    proxyResolver = resolveProxyForUrl,
    network = undefined,
    signal = undefined,
    maxBytes = MAX_REMOTE_PRESET_BYTES,
    timeoutMs = REMOTE_PRESET_TIMEOUT_MS,
    maxRedirects = MAX_REMOTE_REDIRECTS,
} = {}) {
    let currentUrl = normalizeRemotePresetUrl(rawUrl);
    assertNotLiteralPrivateTarget(currentUrl);

    const agents = agentsFactory({
        owner: { getCurrentProfile: async () => ({ enabled: true, admin: false }) },
        enableAccounts: true,
        allowPrivateAddressesForUsers: false,
        network,
    });

    const controller = new AbortController();
    let timedOut = false;
    let clientAborted = Boolean(signal?.aborted);
    if (clientAborted) {
        controller.abort();
    }
    const onExternalAbort = () => {
        clientAborted = true;
        controller.abort();
    };
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);

    try {
        let response = null;
        for (let hop = 0; hop <= maxRedirects; hop++) {
            assertNotLiteralPrivateTarget(currentUrl);
            const activeProxyUrl = typeof proxyResolver === 'function'
                ? String(await proxyResolver(currentUrl.toString()) || '').trim()
                : '';
            // When an explicit global or system proxy routes this URL, let Node's
            // installed global proxy agent handle outbound routing; when direct
            // (no proxy or matched proxy bypass), enforce SyncAgent's connection-bound
            // DNS + unicast IP guard.
            const agent = activeProxyUrl
                ? undefined
                : (currentUrl.protocol === 'https:' ? agents.httpsAgent : agents.httpAgent);

            try {
                response = await fetchImpl(currentUrl.toString(), {
                    method: 'GET',
                    redirect: 'manual',
                    ...(agent ? { agent } : {}),
                    signal: controller.signal,
                    headers: {
                        Accept: 'application/json, text/plain;q=0.9, */*;q=0.1',
                        'User-Agent': 'Luker-Preset-Importer/1.0',
                    },
                });
            } catch (err) {
                throw mapNetworkError(err, { targetUrl: currentUrl.toString(), timedOut, clientAborted });
            }

            if (REDIRECT_STATUSES.has(response.status)) {
                response.body?.destroy?.();
                const location = response.headers?.get?.('location');
                if (!location) {
                    throw new PresetUrlImportError(502, 'invalid_redirect', 'Remote server returned an invalid redirect.');
                }
                if (hop >= maxRedirects) {
                    throw new PresetUrlImportError(502, 'too_many_redirects', 'Too many redirects while fetching preset URL.');
                }
                let nextUrl;
                try {
                    nextUrl = new URL(location, currentUrl).toString();
                } catch {
                    throw new PresetUrlImportError(502, 'invalid_redirect', 'Remote server redirected to an invalid URL.');
                }
                let normalizedNext;
                try {
                    normalizedNext = normalizeRemotePresetUrl(nextUrl);
                } catch (err) {
                    if (err instanceof PresetUrlImportError && err.code !== 'private_address_blocked') {
                        throw new PresetUrlImportError(502, 'invalid_redirect', `Remote server redirected to a disallowed URL: ${err.message}`);
                    }
                    throw err;
                }
                assertNotLiteralPrivateTarget(normalizedNext);
                currentUrl = normalizedNext;
                continue;
            }
            break;
        }

        if (!response || !response.ok) {
            response?.body?.destroy?.();
            const status = Number(response?.status || 0);
            if (status === 404) {
                throw new PresetUrlImportError(404, 'not_found', 'Preset URL returned 404 (not found).');
            }
            throw new PresetUrlImportError(502, 'http_error', `Failed to fetch preset URL (HTTP ${status || 'error'}).`);
        }

        const rawText = (await readResponseTextBounded(response, maxBytes)).trim();
        if (!rawText) {
            throw new PresetUrlImportError(422, 'empty_body', 'Preset file is empty.');
        }

        let parsed;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            throw new PresetUrlImportError(422, 'invalid_json', 'Remote URL did not return valid JSON.');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new PresetUrlImportError(422, 'invalid_object', 'Preset file must be a JSON object.');
        }
        assertSafePresetJsonTree(parsed);

        const suggestedName = derivePresetNameFromUrl(
            currentUrl,
            response.headers?.get?.('content-disposition') || '',
            parsed,
        );

        return {
            suggestedName,
            resolvedUrl: currentUrl.toString(),
            preset: parsed,
        };
    } catch (err) {
        throw mapNetworkError(err, { targetUrl: currentUrl.toString(), timedOut, clientAborted });
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onExternalAbort);
        try { agents?.destroy?.(); } catch { /* ignore */ }
    }
}
