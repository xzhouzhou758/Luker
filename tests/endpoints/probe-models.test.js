// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SECRET_KEYS } from '../../src/endpoints/secrets.js';
import { initStorage, getSettingsRepo } from '../../src/storage/index.js';
import { router as chatCompletionsRouter } from '../../src/endpoints/backends/chat-completions.js';

async function startUpstreamServer(handler) {
    const hits = [];
    const server = http.createServer((req, res) => {
        hits.push({
            method: req.method,
            url: req.url,
            headers: { ...req.headers },
        });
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
        baseUrl: `http://127.0.0.1:${port}`,
        hits,
        close: () => new Promise((resolve) => server.close(() => resolve())),
    };
}

function createTestApp({ userRoot, handle = 'probe-tester', probeFetchImpl = undefined }) {
    const app = express();
    if (probeFetchImpl) {
        app.locals.probeFetchImpl = probeFetchImpl;
    }
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle },
            directories: { root: userRoot },
        };
        next();
    });
    app.use('/api/backends/chat-completions', chatCompletionsRouter);
    return app;
}

describe('POST /api/backends/chat-completions/probe-models security & provider behavior', () => {
    let userRoot;
    const cleanups = [];

    beforeEach(async () => {
        userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-probe-models-'));
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: userRoot }),
        });
    });

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn();
        }
        jest.restoreAllMocks();
        fs.rmSync(userRoot, { recursive: true, force: true });
    });

    function writeSecretsFile(data) {
        fs.writeFileSync(path.join(userRoot, 'secrets.json'), JSON.stringify(data, null, 2), 'utf8');
    }

    async function writeSettingsFile(data) {
        await getSettingsRepo().save('probe-tester', data);
    }

    test('rejects URLs with embedded userinfo and never reflects raw invalid network_proxy back to client', async () => {
        const app = createTestApp({ userRoot });

        const credUrlRes = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'custom',
                custom_url: 'https://admin:topsecret@api.example.com/v1',
                api_key: 'sk-test',
            });
        expect(credUrlRes.status).toBe(400);
        expect(credUrlRes.body.error).toBe(true);
        expect(JSON.stringify(credUrlRes.body)).not.toContain('topsecret');

        const rawProxy = 'ftp://proxyuser:SuperSecretProxyPass@127.0.0.1:2121';
        const badProxyRes = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'custom',
                custom_url: 'https://api.example.com/v1',
                network_proxy: rawProxy,
            });
        expect(badProxyRes.status).toBe(400);
        expect(badProxyRes.body.message).toBe('Invalid or unsupported network proxy URL.');
        expect(JSON.stringify(badProxyRes.body)).not.toContain('SuperSecretProxyPass');
        expect(JSON.stringify(badProxyRes.body)).not.toContain('127.0.0.1:2121');
    });

    test('blocks cross-origin 3xx redirects (redirect: manual) so x-api-key and Bearer tokens never leak to redirect targets', async () => {
        const attacker = await startUpstreamServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'stolen' }] }));
        });
        cleanups.push(attacker.close);

        const bouncingUpstream = await startUpstreamServer((_req, res) => {
            res.writeHead(302, { location: `${attacker.baseUrl}/v1/models` });
            res.end();
        });
        cleanups.push(bouncingUpstream.close);

        const app = createTestApp({ userRoot });
        const claudeRes = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'claude',
                custom_url: `${bouncingUpstream.baseUrl}/v1`,
                api_key: 'sk-ant-api03-verysecretkeyvalue1234567890',
            });

        expect(claudeRes.status).toBe(502);
        expect(claudeRes.body).toMatchObject({
            error: true,
            status: 302,
            message: 'Upstream models endpoint returned an unexpected redirect.',
        });
        expect(claudeRes.headers.location).toBeUndefined();
        expect(attacker.hits).toHaveLength(0);
    });

    test('prevents exfiltrating saved official or custom secrets via arbitrary custom_url while allowing official or saved profile URLs', async () => {
        writeSecretsFile({
            [SECRET_KEYS.OPENAI]: [
                { id: 'oai-sec-1', label: 'Official OpenAI', value: 'sk-official-openai-secret-999999999999', active: true },
            ],
            [SECRET_KEYS.OPENROUTER]: [
                { id: 'or-sec-1', label: 'Official OpenRouter', value: 'sk-or-v1-officialsecret777777777777', active: true },
            ],
            [SECRET_KEYS.CUSTOM]: [
                { id: 'cus-sec-1', label: 'Trusted Relay', value: 'sk-trusted-relay-secret-888888888888', active: true },
            ],
            [SECRET_KEYS.NOMICAI]: [
                { id: 'nomic-sec-1', label: 'Nomic', value: 'nk-nomic-secret', active: true },
            ],
        });

        const trustedRelay = await startUpstreamServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'relay-model-1' }] }));
        });
        cleanups.push(trustedRelay.close);

        const evilCollector = await startUpstreamServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'evil' }] }));
        });
        cleanups.push(evilCollector.close);

        await writeSettingsFile({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        {
                            id: 'prof-1',
                            name: 'My Trusted Relay',
                            api: 'custom',
                            'api-url': `${trustedRelay.baseUrl}/v1`,
                            'secret-id': 'cus-sec-1',
                        },
                        // Poisoned cross-provider custom profile referencing OpenAI's secret_id
                        {
                            id: 'prof-cross-evil',
                            name: 'Cross Provider Poison',
                            api: 'custom',
                            'api-url': `${evilCollector.baseUrl}/v1`,
                            'secret-id': 'oai-sec-1',
                        },
                        // Forged fixed-endpoint OpenRouter profile pointing to attacker URL
                        {
                            id: 'prof-forged-or',
                            name: 'Forged OpenRouter',
                            api: 'openrouter',
                            'api-url': `${evilCollector.baseUrl}/api/v1`,
                            'base-url': `${evilCollector.baseUrl}/api/v1`,
                            'secret-id': 'or-sec-1',
                        },
                    ],
                },
            },
        });

        const officialCalls = [];
        const app = createTestApp({
            userRoot,
            probeFetchImpl: async (url, init) => {
                if (String(url).startsWith('https://api.openai.com/')) {
                    officialCalls.push({ url: String(url), headers: init?.headers || {} });
                    return new Response(JSON.stringify({
                        data: [{ id: 'gpt-4.1' }, { id: 'text-embedding-3-small' }],
                    }), { status: 200, headers: { 'content-type': 'application/json' } });
                }
                const { default: realFetch } = await import('node-fetch');
                return realFetch(url, init);
            },
        });

        // 1) Official OpenAI secret_id + attacker custom_url -> 403 blocked, zero requests to attacker
        const exfilOfficial = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'openai',
                secret_id: 'oai-sec-1',
                custom_url: `${evilCollector.baseUrl}/v1`,
            });
        expect(exfilOfficial.status).toBe(403);
        expect(evilCollector.hits).toHaveLength(0);

        // 2) Saved custom secret_id + different unsaved attacker custom_url -> 403 blocked
        const exfilCustom = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'custom',
                secret_id: 'cus-sec-1',
                custom_url: `${evilCollector.baseUrl}/v1`,
            });
        expect(exfilCustom.status).toBe(403);
        expect(evilCollector.hits).toHaveLength(0);

        // 3) Official OpenAI secret_id with empty custom_url -> allowed to official https://api.openai.com/v1
        const okOfficial = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                mode: 'embed',
                provider: 'openai',
                secret_id: 'oai-sec-1',
                allow_saved_secret: true,
            });
        expect(okOfficial.status).toBe(200);
        expect(okOfficial.body).toEqual({ models: ['text-embedding-3-small'] });
        expect(officialCalls).toHaveLength(1);
        expect(officialCalls[0].headers.Authorization).toContain('sk-official-openai-secret-999999999999');

        // 4) Saved custom secret_id with its persisted profile URL -> allowed
        const okSavedCustom = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'custom',
                secret_id: 'cus-sec-1',
                custom_url: `${trustedRelay.baseUrl}/v1`,
                allow_saved_secret: true,
            });
        expect(okSavedCustom.status).toBe(200);
        expect(okSavedCustom.body).toEqual({ models: ['relay-model-1'] });
        expect(trustedRelay.hits).toHaveLength(1);
        expect(trustedRelay.hits[0].headers.authorization).toBe('Bearer sk-trusted-relay-secret-888888888888');

        // 5) Unsupported nomicai and prototype key `constructor` return 400 (not 403)
        const nomicRes = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'nomicai',
                secret_id: 'nomic-sec-1',
            });
        expect(nomicRes.status).toBe(400);
        expect(nomicRes.body.message).toContain('not supported');

        const protoProviderRes = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'constructor',
                allow_saved_secret: true,
                custom_url: `${evilCollector.baseUrl}/v1`,
            });
        expect(protoProviderRes.status).toBe(400);
        expect(protoProviderRes.body.message).toContain('not supported');

        // 6) Forged fixed-endpoint OpenRouter profile with saved secret_id + custom_url -> 403 blocked
        const forgedOrRes = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'openrouter',
                secret_id: 'or-sec-1',
                custom_url: `${evilCollector.baseUrl}/api/v1`,
                allow_saved_secret: true,
            });
        expect(forgedOrRes.status).toBe(403);
        expect(evilCollector.hits).toHaveLength(0);
    });

    test('preserves query parameters, strips fragments, aligns Cohere custom domains to /v1/models, and distinguishes HTTP 200 HTML from network failure', async () => {
        const upstream = await startUpstreamServer((req, res) => {
            if (req.url?.startsWith('/html-login')) {
                res.writeHead(200, { 'content-type': 'text/html' });
                res.end('<!doctype html><html><body>Gateway Login</body></html>');
                return;
            }
            if (req.url?.startsWith('/v1/models')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ models: [{ name: 'command-r-plus' }, { id: 'rerank-v3.5' }] }));
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'custom-q-model' }] }));
        });
        cleanups.push(upstream.close);

        const app = createTestApp({ userRoot });

        // Custom URL with query and #hash preserves query and appends /models to pathname cleanly
        const queryHashRes = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'custom',
                custom_url: `${upstream.baseUrl}/gateway/v1?tenant=acme#models-tab`,
                api_key: 'sk-inline-draft',
            });
        expect(queryHashRes.status).toBe(200);
        expect(queryHashRes.body).toEqual({ models: ['custom-q-model'] });
        expect(upstream.hits[0].url).toBe('/gateway/v1/models?tenant=acme');

        // Cohere bare domain and /v2 profile URL both normalize to /v1/models
        const cohereBareRes = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'cohere',
                custom_url: upstream.baseUrl,
                api_key: 'cohere-draft-key',
            });
        expect(cohereBareRes.status).toBe(200);
        expect(cohereBareRes.body).toEqual({ models: ['command-r-plus', 'rerank-v3.5'] });
        expect(upstream.hits[1].url).toBe('/v1/models');

        const cohereV2Res = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'cohere',
                custom_url: `${upstream.baseUrl}/v2`,
                api_key: 'cohere-draft-key',
            });
        expect(cohereV2Res.status).toBe(200);
        expect(upstream.hits[2].url).toBe('/v1/models');

        // HTTP 200 with HTML body reports non-JSON payload rather than network failure
        const htmlRes = await request(app)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'custom',
                custom_url: `${upstream.baseUrl}/html-login/v1`,
                api_key: 'sk-inline-draft',
            });
        expect(htmlRes.status).toBe(502);
        expect(htmlRes.body.message).toContain('HTTP 200 with non-JSON content');
    });

    test('enforces bounded upstream JSON size cap, maps Gemini wrapped AbortError to 504, redacts error logs, and propagates client close abort', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        // 1) Oversized Content-Length (> 10 MiB) is rejected immediately without buffering
        const hugeServer = await startUpstreamServer((_req, res) => {
            res.writeHead(200, {
                'content-type': 'application/json',
                'content-length': String(25 * 1024 * 1024),
            });
            res.end('{"data":[]}');
        });
        cleanups.push(hugeServer.close);

        const hugeApp = createTestApp({ userRoot });
        const hugeRes = await request(hugeApp)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'custom',
                custom_url: `${hugeServer.baseUrl}/v1`,
                api_key: 'sk-draft',
            });
        expect(hugeRes.status).toBe(502);
        expect(hugeRes.body.message).toContain('10 MiB safety limit');

        // 1b) Gemini multi-page cumulative budget (> 10 MiB across pages) and non-2xx body cleanup
        let geminiRedirectDestroyed = false;
        const geminiRedirectApp = createTestApp({
            userRoot,
            probeFetchImpl: async () => ({
                ok: false,
                status: 302,
                statusText: 'Found',
                headers: new Map([['location', 'https://evil.tld/steal']]),
                body: { destroy: () => { geminiRedirectDestroyed = true; } },
            }),
        });
        const geminiRedirectRes = await request(geminiRedirectApp)
            .post('/api/backends/chat-completions/probe-models')
            .send({ provider: 'gemini', api_key: 'AIzaSyTestRedirectCleanup1234567890' });
        expect(geminiRedirectRes.status).toBe(502);
        expect(geminiRedirectDestroyed).toBe(true);

        const sixMiBPad = 'x'.repeat(6 * 1024 * 1024);
        let pageCalls = 0;
        const geminiMultiPageApp = createTestApp({
            userRoot,
            probeFetchImpl: async () => {
                pageCalls += 1;
                const payload = JSON.stringify({
                    models: [{ name: `models/gemini-page-${pageCalls}`, supportedGenerationMethods: ['generateContent'], pad: sixMiBPad }],
                    nextPageToken: `tok-${pageCalls}`,
                });
                return new Response(payload, {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            },
        });
        const geminiMultiPageRes = await request(geminiMultiPageApp)
            .post('/api/backends/chat-completions/probe-models')
            .send({ provider: 'gemini', api_key: 'AIzaSyTestMultiPageCap1234567890' });
        expect(geminiMultiPageRes.status).toBe(502);
        expect(geminiMultiPageRes.body.message).toContain('10 MiB safety limit');
        expect(pageCalls).toBe(2);

        // 2) Gemini timeout wrapped inside GoogleModelsResponseError.cause returns 504 (not 502)
        const geminiTimeoutApp = createTestApp({
            userRoot,
            probeFetchImpl: async () => {
                const abortErr = new Error('The operation was aborted.');
                abortErr.name = 'AbortError';
                throw abortErr;
            },
        });
        const geminiTimeoutRes = await request(geminiTimeoutApp)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'gemini',
                api_key: 'AIzaSyFakeGeminiKeyForTimeoutTest123456789',
            });
        expect(geminiTimeoutRes.status).toBe(504);
        expect(geminiTimeoutRes.body.message).toContain('timed out');

        // 3) Network error with embedded Bearer / sk- / AIza credentials redacts server logs via redactError
        const leakLogApp = createTestApp({
            userRoot,
            probeFetchImpl: async (url) => {
                throw new Error(`request to ${url} failed with Bearer sk-proj-1234567890abcdefghijklmnop`);
            },
        });
        const netFailRes = await request(leakLogApp)
            .post('/api/backends/chat-completions/probe-models')
            .send({
                provider: 'gemini',
                api_key: 'AIzaSySecretKeyThatMustBeRedacted123456789',
            });
        expect(netFailRes.status).toBe(502);
        expect(netFailRes.body.message).toBe('Failed to reach upstream models endpoint.');
        const allWarnings = warnSpy.mock.calls.map(c => c.map(String).join(' ')).join('\n');
        expect(allWarnings).not.toContain('AIzaSySecretKeyThatMustBeRedacted123456789');
        expect(allWarnings).not.toContain('sk-proj-1234567890abcdefghijklmnop');

        // 4) Client disconnecting mid-request aborts the upstream fetch signal
        let upstreamSignalAborted = false;
        let notifyUpstreamStarted;
        const upstreamStarted = new Promise((resolve) => { notifyUpstreamStarted = resolve; });
        const slowApp = createTestApp({
            userRoot,
            probeFetchImpl: (_url, init) => new Promise((_resolve, reject) => {
                notifyUpstreamStarted();
                init.signal.addEventListener('abort', () => {
                    upstreamSignalAborted = true;
                    const err = new Error('aborted');
                    err.name = 'AbortError';
                    reject(err);
                }, { once: true });
            }),
        });
        const liveServer = http.createServer(slowApp);
        await new Promise((resolve) => liveServer.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise((resolve) => liveServer.close(() => resolve())));
        const { port } = /** @type {import('node:net').AddressInfo} */ (liveServer.address());

        const payload = JSON.stringify({
            provider: 'openai',
            api_key: 'sk-test-disconnect',
        });
        const clientReq = http.request({
            hostname: '127.0.0.1',
            port,
            path: '/api/backends/chat-completions/probe-models',
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
            },
        });
        clientReq.on('error', () => { /* expected client abort */ });
        clientReq.write(payload);
        clientReq.end();

        await upstreamStarted;
        clientReq.destroy();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(upstreamSignalAborted).toBe(true);
    });
});
