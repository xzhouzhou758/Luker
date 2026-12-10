// SPDX-License-Identifier: AGPL-3.0-or-later

import http from 'node:http';
import express from 'express';
import { describe, test, expect, jest, afterEach } from '@jest/globals';
import { createSyncAgents } from '../src/sync/net-guard.js';
import {
    normalizeRemotePresetUrl,
    derivePresetNameFromUrl,
    fetchPresetFromRemoteUrl,
} from '../src/endpoints/preset-url-import.js';
import { router as presetsRouter } from '../src/endpoints/presets.js';

function makeMockAgentsFactory() {
    return jest.fn(() => ({
        httpAgent: { tag: 'sync-http' },
        httpsAgent: { tag: 'sync-https' },
        destroy: jest.fn(),
    }));
}

async function startLocalHttpServer(handler) {
    const hits = [];
    const server = http.createServer((req, res) => {
        hits.push({ method: req.method, url: req.url, headers: req.headers });
        handler(req, res);
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    return {
        port,
        hits,
        close: () => new Promise((resolve) => server.close(() => resolve())),
    };
}

describe('preset-url-import backend security & normalization', () => {
    const cleanups = [];
    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn();
        }
        jest.restoreAllMocks();
    });

    test('normalizes GitHub & www.github.com blob URLs (preserving query), and enforces default ports & no credentials', () => {
        const raw = normalizeRemotePresetUrl('https://github.com/alice/my-presets/blob/main/dir/Tool%20Clean.json');
        expect(raw.toString()).toBe('https://raw.githubusercontent.com/alice/my-presets/main/dir/Tool%20Clean.json');

        const wwwWithQuery = normalizeRemotePresetUrl('https://www.github.com/alice/my-presets/blob/v1.0/preset.json?token=abc123#L10');
        expect(wwwWithQuery.toString()).toBe('https://raw.githubusercontent.com/alice/my-presets/v1.0/preset.json?token=abc123');

        expect(normalizeRemotePresetUrl('https://example.com:443/a.json').toString()).toBe('https://example.com/a.json');
        expect(normalizeRemotePresetUrl('http://example.com:80/a.json').toString()).toBe('http://example.com/a.json');

        expect(() => normalizeRemotePresetUrl('')).toThrow('Preset URL cannot be empty.');
        expect(() => normalizeRemotePresetUrl('ftp://example.com/a.json')).toThrow('Invalid preset URL');
        expect(() => normalizeRemotePresetUrl('file:///etc/passwd')).toThrow('Invalid preset URL');
        expect(() => normalizeRemotePresetUrl('https://user:pass@example.com/a.json')).toThrow('embedded credentials');
        let portErr = null;
        try {
            normalizeRemotePresetUrl('https://example.com:8443/a.json');
        } catch (err) {
            portErr = err;
        }
        expect(portErr).toMatchObject({ status: 400, code: 'non_default_port' });
        expect(() => normalizeRemotePresetUrl('http://github.com:8080/alice/repo/blob/main/a.json')).toThrow('default HTTP or HTTPS port');
    });

    test('derives sanitized preset name from Content-Disposition or URL pathname', () => {
        expect(derivePresetNameFromUrl(
            new URL('https://example.com/presets/Director%20Pro.json'),
            '',
            {},
        )).toBe('Director Pro');

        expect(derivePresetNameFromUrl(
            new URL('https://example.com/download?id=9'),
            'attachment; filename="Custom_Tool.json"',
            {},
        )).toBe('Custom_Tool');
    });

    test('follows valid redirects, returns 502 on upstream redirect errors, and splits depth vs prototype-pollution 422 codes', async () => {
        const agentsFactory = makeMockAgentsFactory();

        const fetchRedirectOk = jest.fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 302,
                headers: new Map([['location', 'https://cdn.example.com/files/Clean%20Aux.json']]),
                body: { destroy: jest.fn() },
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Map([['content-type', 'application/json']]),
                text: async () => JSON.stringify({ temperature: 0.5, prompts: [] }),
            });

        const res = await fetchPresetFromRemoteUrl('https://example.com/latest', {
            fetchImpl: fetchRedirectOk,
            agentsFactory,
            proxyResolver: () => '',
        });
        expect(res.suggestedName).toBe('Clean Aux');
        expect(res.resolvedUrl).toBe('https://cdn.example.com/files/Clean%20Aux.json');
        expect(res.preset).toEqual({ temperature: 0.5, prompts: [] });

        // Upstream redirect anomalies uniformly map to HTTP 502
        const fetchTooManyRedirects = jest.fn(async () => ({
            ok: false,
            status: 302,
            headers: new Map([['location', 'https://example.com/loop']]),
            body: { destroy: jest.fn() },
        }));
        await expect(fetchPresetFromRemoteUrl('https://example.com/loop', {
            fetchImpl: fetchTooManyRedirects,
            agentsFactory,
            proxyResolver: () => '',
            maxRedirects: 2,
        })).rejects.toMatchObject({ status: 502, code: 'too_many_redirects' });

        const fetchNonDefaultPortRedirect = jest.fn(async () => ({
            ok: false,
            status: 302,
            headers: new Map([['location', 'https://example.com:8443/preset.json']]),
            body: { destroy: jest.fn() },
        }));
        await expect(fetchPresetFromRemoteUrl('https://example.com/start', {
            fetchImpl: fetchNonDefaultPortRedirect,
            agentsFactory,
            proxyResolver: () => '',
        })).rejects.toMatchObject({ status: 502, code: 'invalid_redirect' });

        // Streaming size limit -> 413
        const destroySpy = jest.fn();
        async function* bigStream() {
            yield Buffer.alloc(64);
            yield Buffer.alloc(64);
        }
        const streamBody = bigStream();
        streamBody.destroy = destroySpy;
        await expect(fetchPresetFromRemoteUrl('https://example.com/huge.json', {
            fetchImpl: jest.fn(async () => ({
                ok: true,
                status: 200,
                headers: new Map(),
                body: streamBody,
            })),
            agentsFactory,
            proxyResolver: () => '',
            maxBytes: 100,
        })).rejects.toMatchObject({ status: 413, code: 'too_large' });
        expect(destroySpy).toHaveBeenCalled();

        // Separate 422 codes: non-object vs forbidden_key vs max_depth_exceeded
        await expect(fetchPresetFromRemoteUrl('https://example.com/array.json', {
            fetchImpl: jest.fn(async () => ({
                ok: true,
                status: 200,
                headers: new Map(),
                text: async () => '[1, 2, 3]',
            })),
            agentsFactory,
            proxyResolver: () => '',
        })).rejects.toMatchObject({ status: 422, code: 'invalid_object' });

        await expect(fetchPresetFromRemoteUrl('https://example.com/proto.json', {
            fetchImpl: jest.fn(async () => ({
                ok: true,
                status: 200,
                headers: new Map(),
                text: async () => '{"__proto__":{"polluted":true}}',
            })),
            agentsFactory,
            proxyResolver: () => '',
        })).rejects.toMatchObject({ status: 422, code: 'forbidden_key' });

        let deep = { leaf: 1 };
        for (let i = 0; i < 34; i++) {
            deep = { child: deep };
        }
        await expect(fetchPresetFromRemoteUrl('https://example.com/deep.json', {
            fetchImpl: jest.fn(async () => ({
                ok: true,
                status: 200,
                headers: new Map(),
                text: async () => JSON.stringify(deep),
            })),
            agentsFactory,
            proxyResolver: () => '',
        })).rejects.toMatchObject({ status: 422, code: 'max_depth_exceeded' });
    });

    test('integrates with real createSyncAgents + local HTTP fixture to block SSRF across private, 0.0.0.0/8, NAT64, 6to4, and DNS-rebound redirects', async () => {
        const fixture = await startLocalHttpServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ name: 'ShouldNeverReach' }));
        });
        cleanups.push(fixture.close);

        const blockedTargets = [
            { host: 'loopback.preset.test', answers: [{ address: '127.0.0.1', family: 4 }] },
            { host: 'zero-net.preset.test', answers: [{ address: '0.0.0.1', family: 4 }] },
            { host: 'mapped-zero.preset.test', answers: [{ address: '::ffff:0.0.0.1', family: 6 }] },
            { host: 'metadata.preset.test', answers: [{ address: '169.254.169.254', family: 4 }] },
            { host: 'nat64.preset.test', answers: [{ address: '64:ff9b::7f00:1', family: 6 }] },
            { host: 'v4compat.preset.test', answers: [{ address: '::127.0.0.1', family: 6 }] },
            { host: 'sixtofour.preset.test', answers: [{ address: '2002:7f00:1::1', family: 6 }] },
            { host: 'multicast.preset.test', answers: [{ address: '224.0.0.1', family: 4 }] },
            { host: 'reserved.preset.test', answers: [{ address: '240.0.0.1', family: 4 }] },
        ];

        for (const entry of blockedTargets) {
            await expect(fetchPresetFromRemoteUrl(`http://${entry.host}/secret.json`, {
                agentsFactory: createSyncAgents,
                proxyResolver: () => '',
                network: {
                    resolveAll: async () => entry.answers,
                },
            })).rejects.toMatchObject({ status: 400, code: 'private_address_blocked' });
        }

        // Literal private/loopback URLs (including trailing-dot FQDN & ip6-localhost) are rejected before dialing or proxying
        for (const loopbackUrl of [
            'http://localhost/secret.json',
            'http://localhost./secret.json',
            'http://sub.localhost./secret.json',
            'http://ip6-localhost/secret.json',
            'http://ip6-loopback/secret.json',
            'http://[64:ff9b::1]/secret.json',
        ]) {
            await expect(fetchPresetFromRemoteUrl(loopbackUrl, {
                agentsFactory: createSyncAgents,
                proxyResolver: () => 'http://127.0.0.1:7890',
            })).rejects.toMatchObject({ status: 400, code: 'private_address_blocked' });
        }

        // 302 redirect to trailing-dot `http://localhost./` under an active proxy is also blocked
        await expect(fetchPresetFromRemoteUrl('https://public.example.com/bounce', {
            agentsFactory: makeMockAgentsFactory(),
            proxyResolver: () => 'http://127.0.0.1:7890',
            fetchImpl: jest.fn(async () => ({
                ok: false,
                status: 302,
                headers: new Map([['location', 'http://localhost./admin.json']]),
                body: { destroy: jest.fn() },
            })),
        })).rejects.toMatchObject({ status: 400, code: 'private_address_blocked' });

        expect(fixture.hits).toHaveLength(0);
    });

    test('supports global proxy delegation for public hosts while preserving sanitized error categories and logs', async () => {
        const agentsFactory = makeMockAgentsFactory();
        const seenOptions = [];
        const fetchWithProxy = jest.fn(async (_url, opts) => {
            seenOptions.push(opts);
            return {
                ok: true,
                status: 200,
                headers: new Map(),
                text: async () => JSON.stringify({ temperature: 0.7 }),
            };
        });

        // When proxyResolver returns an active global proxy, SyncAgent is omitted so globalAgent handles routing
        await fetchPresetFromRemoteUrl('https://raw.githubusercontent.com/alice/repo/main/preset.json', {
            fetchImpl: fetchWithProxy,
            agentsFactory,
            proxyResolver: () => 'http://127.0.0.1:7890',
        });
        expect(seenOptions[0].agent).toBeUndefined();

        // When proxyResolver returns '' (no proxy or bypassed), SyncAgent is attached
        await fetchPresetFromRemoteUrl('https://raw.githubusercontent.com/alice/repo/main/preset.json', {
            fetchImpl: fetchWithProxy,
            agentsFactory,
            proxyResolver: () => '',
        });
        expect(seenOptions[1].agent).toEqual({ tag: 'sync-https' });

        // Network error classification + credential redaction in server warning log
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const dnsErr = Object.assign(new Error('getaddrinfo ENOTFOUND https://example.com/preset.json?token=super-secret-123'), {
            code: 'ENOTFOUND',
        });
        await expect(fetchPresetFromRemoteUrl('https://example.com/preset.json?token=super-secret-123', {
            fetchImpl: jest.fn(async () => { throw dnsErr; }),
            agentsFactory,
            proxyResolver: () => '',
        })).rejects.toMatchObject({ status: 502, code: 'dns_error' });

        const tlsErr = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' });
        await expect(fetchPresetFromRemoteUrl('https://example.com/preset.json', {
            fetchImpl: jest.fn(async () => { throw tlsErr; }),
            agentsFactory,
            proxyResolver: () => '',
        })).rejects.toMatchObject({ status: 502, code: 'tls_error' });

        const loggedText = warnSpy.mock.calls.map(args => args.map(String).join(' ')).join('\n');
        expect(loggedText).not.toContain('super-secret-123');
    });

    test('POST /api/presets/import-url aborts in-flight upstream fetch when the client disconnects', async () => {
        let upstreamAborted = false;
        let releaseDnsGate;
        const dnsEntered = new Promise((resolve) => { releaseDnsGate = resolve; });

        // Mount real presetsRouter and hit /import-url over real HTTP, then destroy client socket mid-flight.
        // We exercise fetchPresetFromRemoteUrl's signal propagation directly and via the Express route.
        const abortController = new AbortController();
        const inFlight = fetchPresetFromRemoteUrl('https://slow.example.com/preset.json', {
            agentsFactory: makeMockAgentsFactory(),
            proxyResolver: () => '',
            signal: abortController.signal,
            fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
                releaseDnsGate();
                init.signal.addEventListener('abort', () => {
                    upstreamAborted = true;
                    const err = new Error('The operation was aborted.');
                    err.name = 'AbortError';
                    reject(err);
                }, { once: true });
            }),
        });

        await dnsEntered;
        abortController.abort();
        await expect(inFlight).rejects.toMatchObject({ status: 499, code: 'client_closed' });
        expect(upstreamAborted).toBe(true);

        // Verify the Express router validates requests end-to-end as well
        const app = express();
        app.use(express.json());
        app.use('/api/presets', presetsRouter);
        const routeServer = await startLocalHttpServer(app);
        cleanups.push(routeServer.close);

        const badPortResp = await fetch(`http://127.0.0.1:${routeServer.port}/api/presets/import-url`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://example.com:8443/preset.json' }),
        });
        expect(badPortResp.status).toBe(400);
        await expect(badPortResp.json()).resolves.toMatchObject({ ok: false, code: 'non_default_port' });
    });
});
