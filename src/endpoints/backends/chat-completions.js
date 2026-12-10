/* eslint-disable dot-notation */
import express from 'express';
import fetch from 'node-fetch';
import { ProxyAgent, proxies } from 'proxy-agent';
import urlJoin from 'url-join';

import {
    AIMLAPI_HEADERS,
    CHAT_COMPLETION_SOURCES,
    OPENROUTER_HEADERS,
    SILICONFLOW_ENDPOINT,
    POLLINATIONS_ENDPOINT,
} from '../../constants.js';
import {
    color,
    flattenSchema,
    getConfigValue,
    mergeObjectWithYaml,
    trimTrailingSlash,
} from '../../util.js';
import { normalizeProviderBaseUrl } from '../../util/base-url.js';
import { redactError, redactText, sanitizeUrl } from '../../util/redact.js';
import { createProxyBoundFetch, createRequestProxyAgent } from '../../request-proxy.js';
import { getSettingsRepo, isStorageInitialized } from '../../storage/index.js';
import {
    getPromptNames,
    postProcessPrompt,
    PROMPT_PROCESSING_TYPE,
} from '../../prompt-converters.js';

import { readSecret, SECRET_KEYS, readProviderSecret } from '../secrets.js';
import {
    getTokenizerModel,
    getSentencepiceTokenizer,
    getTiktokenTokenizer,
    sentencepieceTokenizers,
    webTokenizers,
    getWebTokenizer,
} from '../tokenizers.js';
import { getVertexAIAuth } from '../google.js';
import {
    cancelGenerationJobForRequest,
    getActiveGenerationJobsForRequest,
    getGenerationJobForRequest,
    getJobDisplayText,
    subscribeToJob,
} from './luker-generation.js';
import { runLukerDispatch } from '../../luker-dispatch/runner.js';
import { dispatchClaude } from '../../luker-dispatch/providers/chat-completions/claude.js';
import { dispatchAI21 } from '../../luker-dispatch/providers/chat-completions/ai21.js';
import { dispatchMakerSuite } from '../../luker-dispatch/providers/chat-completions/makersuite.js';
import { dispatchMistralAI } from '../../luker-dispatch/providers/chat-completions/mistralai.js';
import { dispatchCohere } from '../../luker-dispatch/providers/chat-completions/cohere.js';
import { dispatchDeepSeek } from '../../luker-dispatch/providers/chat-completions/deepseek.js';
import { dispatchXai } from '../../luker-dispatch/providers/chat-completions/xai.js';
import { dispatchAimlapi } from '../../luker-dispatch/providers/chat-completions/aimlapi.js';
import { dispatchChutes } from '../../luker-dispatch/providers/chat-completions/chutes.js';
import { dispatchMinimax } from '../../luker-dispatch/providers/chat-completions/minimax.js';
import { dispatchElectronHub } from '../../luker-dispatch/providers/chat-completions/electronhub.js';
import { dispatchAzureOpenAI } from '../../luker-dispatch/providers/chat-completions/azure-openai.js';
import { dispatchOpenAICompatible } from '../../luker-dispatch/providers/chat-completions/openai-compatible.js';
import { dispatchOpenAIResponses } from '../../luker-dispatch/providers/chat-completions/openai-responses.js';
import { fetchGoogleModels, GoogleModelsHttpError, GoogleModelsResponseError } from './google-models.js';
import { buildVertexModelsUrl, fetchVertexModels, VertexModelsHttpError } from './vertex-models.js';

const API_OPENAI = 'https://api.openai.com/v1';
const API_CLAUDE = 'https://api.anthropic.com/v1';
const API_MISTRAL = 'https://api.mistral.ai/v1';
const API_COHERE_V1 = 'https://api.cohere.ai/v1';
const API_GROQ = 'https://api.groq.com/openai/v1';
const API_MAKERSUITE = 'https://generativelanguage.googleapis.com';
const API_CHUTES = 'https://llm.chutes.ai/v1';
const API_ELECTRONHUB = 'https://api.electronhub.ai/v1';
const API_NANOGPT = 'https://nano-gpt.com/api/v1';
const API_DEEPSEEK = 'https://api.deepseek.com/beta';
const API_XAI = 'https://api.x.ai/v1';
const API_AIMLAPI = 'https://api.aimlapi.com/v1';
const API_MOONSHOT = 'https://api.moonshot.ai/v1';
const API_COMETAPI = 'https://api.cometapi.com/v1';
const API_SILICONFLOW = 'https://api.siliconflow.com/v1';
const API_SILICONFLOW_CN = 'https://api.siliconflow.cn/v1';
const API_WORKERS_AI = 'https://api.cloudflare.com/client/v4/accounts';

export const router = express.Router();

router.post('/jobs/status', async function (request, response) {
    try {
        const jobId = String(request.body?.id || '');
        if (!jobId) {
            return response.sendStatus(400);
        }

        const job = getGenerationJobForRequest(request, jobId);
        if (!job) {
            return response.sendStatus(404);
        }

        return response.send({
            id: job.id,
            status: job.status,
            text: getJobDisplayText(job),
            last_seq: job.lastSeq,
            persisted: Boolean(job.persisted),
            error: job.error || '',
            created_at: job.createdAt,
            updated_at: job.updatedAt,
            finished_at: job.finishedAt || null,
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/jobs/events', async function (request, response) {
    try {
        const jobId = String(request.body?.id || '');
        const afterSeq = Math.max(0, Number(request.body?.after_seq) || 0);
        if (!jobId) {
            return response.sendStatus(400);
        }

        const job = getGenerationJobForRequest(request, jobId);
        if (!job) {
            return response.sendStatus(404);
        }

        const events = Array.isArray(job.events)
            ? job.events.filter(event => Number(event.seq) > afterSeq)
            : [];

        return response.send({
            id: job.id,
            status: job.status,
            text: getJobDisplayText(job),
            last_seq: job.lastSeq,
            persisted: Boolean(job.persisted),
            events: events,
            error: job.error || '',
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/jobs/active', async function (request, response) {
    try {
        const jobs = getActiveGenerationJobsForRequest(request, request.body?.persist_target);
        return response.send({ jobs });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

/**
 * SSE stream for an in-flight generation job. GET so EventSource can subscribe.
 * Emits replay events past `after_seq` (catch-up), then live `data:` frames
 * as the upstream LLM delivers them, plus typed `status` frames on state
 * changes. Closes the connection when the job reaches a terminal status.
 *
 * Replaces the FE-side 1Hz poll on /jobs/status with a single long-lived
 * connection, so recovery UI updates at the same cadence the original
 * client would have seen during streaming.
 */
router.get('/jobs/events-stream', function (request, response) {
    try {
        const jobId = String(request.query?.id || '');
        const afterSeq = Math.max(0, Number(request.query?.after_seq) || 0);
        if (!jobId) {
            response.sendStatus(400);
            return;
        }

        const job = getGenerationJobForRequest(request, jobId);
        if (!job) {
            response.sendStatus(404);
            return;
        }

        response.set({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        response.flushHeaders?.();

        const writeFrame = (eventName, payload) => {
            if (response.writableEnded) return false;
            try {
                if (eventName) response.write(`event: ${eventName}\n`);
                response.write(`data: ${JSON.stringify(payload)}\n\n`);
                return true;
            } catch {
                return false;
            }
        };

        // Catch-up: replay buffered events the client hasn't seen yet.
        const replayEvents = Array.isArray(job.events)
            ? job.events.filter(event => Number(event.seq) > afterSeq)
            : [];
        for (const event of replayEvents) {
            if (!writeFrame('event', event)) break;
        }

        // Initial status snapshot so the client immediately has full text + status.
        writeFrame('status', {
            status: job.status,
            text: getJobDisplayText(job),
            last_seq: job.lastSeq,
            error: job.error || '',
            finished_at: job.finishedAt || null,
        });

        const terminalStatuses = new Set(['completed', 'failed', 'cancelled']);
        if (terminalStatuses.has(String(job.status || ''))) {
            try { response.end(); } catch { /* already closed */ }
            return;
        }

        let unsubscribed = false;
        const unsubscribe = subscribeToJob(jobId, (payload) => {
            if (unsubscribed) return;
            if (payload?.type === 'status') {
                writeFrame('status', payload);
                if (terminalStatuses.has(String(payload.status || ''))) {
                    unsubscribed = true;
                    unsubscribe();
                    try { response.end(); } catch { /* already closed */ }
                }
            } else if (payload?.type === 'event') {
                writeFrame('event', payload.entry);
            }
        });

        const cleanup = () => {
            if (!unsubscribed) {
                unsubscribed = true;
                unsubscribe();
            }
        };
        request.on('aborted', cleanup);
        request.on('close', cleanup);
        response.on('close', cleanup);
    } catch (error) {
        console.error(error);
        try { response.sendStatus(500); } catch { /* response may be partially written */ }
    }
});

router.post('/jobs/cancel', async function (request, response) {
    try {
        const result = cancelGenerationJobForRequest(request, request.body?.id, 'Cancelled by user');
        if (!result.ok) {
            return response.status(result.status).send({ error: { message: result.message } });
        }
        return response.send({
            id: result.job?.id || '',
            status: result.job?.status || '',
            cancelled: Boolean(result.cancelled),
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/status', async function (request, statusResponse) {
    try {
        if (!request.body) return statusResponse.sendStatus(400);

        let fetchImpl = fetch;
        try {
            fetchImpl = createProxyBoundFetch(fetch, createRequestProxyAgent(request.body.network_proxy));
        } catch (error) {
            return statusResponse.status(400).send({ error: true, message: error.message });
        }

        let apiUrl = '';
        let apiKey = '';
        let headers = {};
        let queryParams = {};

        if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.OPENAI) {
            apiUrl = normalizeProviderBaseUrl('openai', request.body.reverse_proxy || request.body.base_url || API_OPENAI);
            apiKey = request.body.proxy_password || readProviderSecret(request, SECRET_KEYS.OPENAI) || '';
            headers = {};
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.OPENROUTER) {
            apiUrl = 'https://openrouter.ai/api/v1';
            apiKey = readProviderSecret(request, SECRET_KEYS.OPENROUTER);
            // OpenRouter needs to pass the Referer and X-Title: https://openrouter.ai/docs#requests
            headers = { ...OPENROUTER_HEADERS };
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.MISTRALAI) {
            apiUrl = normalizeProviderBaseUrl('mistral', request.body.reverse_proxy || request.body.base_url || API_MISTRAL);
            apiKey = request.body.proxy_password || readProviderSecret(request, SECRET_KEYS.MISTRALAI) || '';
            headers = {};
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.OPENAI_RESPONSES) {
            apiUrl = normalizeProviderBaseUrl('openai_responses', request.body.responses_url || 'https://api.openai.com/v1');
            apiKey = request.body.proxy_password || readProviderSecret(request, SECRET_KEYS.OPENAI_RESPONSES) || '';
            headers = {};
            mergeObjectWithYaml(headers, request.body.custom_include_headers);
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.CUSTOM) {
            apiUrl = normalizeProviderBaseUrl('custom', request.body.custom_url);
            apiKey = readProviderSecret(request, SECRET_KEYS.CUSTOM);
            headers = {};
            mergeObjectWithYaml(headers, request.body.custom_include_headers);
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.COHERE) {
            apiUrl = API_COHERE_V1;
            apiKey = readProviderSecret(request, SECRET_KEYS.COHERE);
            headers = {};
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.CHUTES) {
            apiUrl = API_CHUTES;
            apiKey = readProviderSecret(request, SECRET_KEYS.CHUTES);
            headers = {};
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.ELECTRONHUB) {
            apiUrl = API_ELECTRONHUB;
            apiKey = readProviderSecret(request, SECRET_KEYS.ELECTRONHUB);
            headers = {};
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.NANOGPT) {
            apiUrl = API_NANOGPT;
            apiKey = readProviderSecret(request, SECRET_KEYS.NANOGPT);
            headers = {};
            queryParams = { detailed: true };
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.DEEPSEEK) {
            apiUrl = normalizeProviderBaseUrl('deepseek', request.body.reverse_proxy || request.body.base_url || API_DEEPSEEK.replace('/beta', ''));
            apiKey = request.body.proxy_password || readProviderSecret(request, SECRET_KEYS.DEEPSEEK) || '';
            headers = {};
            mergeObjectWithYaml(headers, request.body.custom_include_headers);
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.XAI) {
            apiUrl = normalizeProviderBaseUrl('xai', request.body.reverse_proxy || request.body.base_url || API_XAI);
            apiKey = request.body.proxy_password || readProviderSecret(request, SECRET_KEYS.XAI) || '';
            headers = {};
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.AIMLAPI) {
            apiUrl = API_AIMLAPI;
            apiKey = readProviderSecret(request, SECRET_KEYS.AIMLAPI);
            headers = { ...AIMLAPI_HEADERS };
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.POLLINATIONS) {
            const isAnonymous = request.body.pollinations_endpoint === POLLINATIONS_ENDPOINT.ANONYMOUS;
            apiUrl = 'https://gen.pollinations.ai/text';
            apiKey = isAnonymous ? 'anonymous' : readSecret(request.user.directories, SECRET_KEYS.POLLINATIONS, request.body.secret_id);
            headers = {};
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.GROQ) {
            apiUrl = API_GROQ;
            apiKey = readProviderSecret(request, SECRET_KEYS.GROQ);
            headers = {};
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.COMETAPI) {
            apiUrl = API_COMETAPI;
            apiKey = readProviderSecret(request, SECRET_KEYS.COMETAPI);
            headers = {};
            throw new Error('This provider is temporarily disabled.');
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.MOONSHOT) {
            apiUrl = normalizeProviderBaseUrl('moonshot', request.body.reverse_proxy || request.body.base_url || API_MOONSHOT);
            apiKey = request.body.proxy_password || readProviderSecret(request, SECRET_KEYS.MOONSHOT) || '';
            headers = {};
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.FIREWORKS) {
            apiKey = readProviderSecret(request, SECRET_KEYS.FIREWORKS);
            const modelsUrl = 'https://api.fireworks.ai/v1/accounts/fireworks/models?filter=supports_serverless%3Dtrue&pageSize=200';

            try {
                const response = await fetchImpl(modelsUrl, {
                    method: 'GET',
                    headers: {
                        'Authorization': 'Bearer ' + apiKey,
                        ...headers,
                    },
                });

                if (response.ok) {
                    /** @type {any} */
                    const data = await response.json();
                    const models = Array.isArray(data?.models)
                        ? data.models
                            .filter(m => m?.contextLength > 0 && m?.kind !== 'EMBEDDING_MODEL')
                            .map(m => ({
                                id: m.name,
                                name: m.displayName,
                                context_length: m.contextLength,
                                supports_tools: m.supportsTools,
                                supports_image_input: m.supportsImageInput,
                            }))
                        : [];

                    // Add fast router versions for models that have them
                    const fastRouters = {
                        'accounts/fireworks/models/glm-5p2': 'accounts/fireworks/routers/glm-5p2-fast',
                        'accounts/fireworks/models/kimi-k2p6': 'accounts/fireworks/routers/kimi-k2p6-fast',
                        'accounts/fireworks/models/kimi-k2p7-code': 'accounts/fireworks/routers/kimi-k2p7-code-fast',
                        'accounts/fireworks/models/kimi-k3': 'accounts/fireworks/routers/kimi-k3-fast',
                    };
                    for (const [standardId, fastId] of Object.entries(fastRouters)) {
                        const standard = models.find(m => m.id === standardId);
                        if (standard) {
                            models.push({
                                ...standard,
                                id: fastId,
                                name: standard.name + ' (fast)',
                            });
                        }
                    }

                    console.debug('Available Fireworks models:', models.map(m => m.id));
                    return statusResponse.send({ data: models });
                } else {
                    console.warn('Fireworks models endpoint failed:', response.status, response.statusText);
                    return statusResponse.send({ error: true, data: { data: [] } });
                }
            } catch (error) {
                console.error('Error fetching Fireworks models:', error);
                return statusResponse.send({ error: true, data: { data: [] } });
            }
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.CLAUDE) {
            apiUrl = normalizeProviderBaseUrl('claude', request.body.reverse_proxy || request.body.base_url || API_CLAUDE);
            apiKey = request.body.proxy_password || readProviderSecret(request, SECRET_KEYS.CLAUDE) || '';
            headers = {};
            mergeObjectWithYaml(headers, request.body.custom_include_headers);

            if (!apiKey && !request.body.base_url && !request.body.reverse_proxy) {
                console.warn('Claude API key is missing.');
                return statusResponse.status(400).send({ error: true });
            }

            try {
                const response = await fetchImpl(`${trimTrailingSlash(apiUrl)}/models`, {
                    method: 'GET',
                    headers: {
                        'anthropic-version': '2023-06-01',
                        ...(apiKey ? { 'x-api-key': apiKey } : {}),
                        ...headers,
                    },
                });

                if (response.ok) {
                    /** @type {any} */
                    const data = await response.json();
                    const models = (Array.isArray(data?.data) ? data.data : [])
                        .map(model => ({ id: String(model?.id || '').trim() }))
                        .filter(model => model.id.length > 0);

                    console.info('Available Claude models:', models.map(m => m.id));
                    return statusResponse.send({ data: models });
                }

                console.warn('Claude models endpoint failed:', response.status, response.statusText);
                return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
            } catch (error) {
                console.error('Error fetching Claude models:', error);
                return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
            }
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.VERTEXAI) {
            const region = String(request.body.vertexai_region || 'us-central1');

            try {
                const auth = await getVertexAIAuth(request);
                const authHeader = auth.authHeader;
                const authType = auth.authType;
                let modelsUrl;
                /** @type {Record<string, string>} */
                const modelHeaders = {};

                if (authType === 'express') {
                    const keyParam = authHeader.replace('Bearer ', '');
                    modelsUrl = `${buildVertexModelsUrl({ region })}?key=${keyParam}`;
                } else if (authType === 'full') {
                    modelsUrl = buildVertexModelsUrl({ region });
                    modelHeaders['Authorization'] = authHeader;
                } else {
                    const proxyUrl = normalizeProviderBaseUrl('vertexai', request.body.reverse_proxy || request.body.base_url || '');
                    modelsUrl = buildVertexModelsUrl({ region, origin: proxyUrl });
                    modelHeaders['Authorization'] = authHeader;
                }

                const models = await fetchVertexModels(modelsUrl, { headers: modelHeaders, fetchImpl });
                console.info('Available Vertex AI models:', models.map(m => m.id));
                return statusResponse.send({ data: models });
            } catch (error) {
                if (error instanceof VertexModelsHttpError) {
                    console.warn('Vertex AI models endpoint failed:', error.status, error.statusText);
                    return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
                }

                console.error('Error fetching Vertex AI models:', redactError(error));
                return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
            }
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.MAKERSUITE) {
            apiKey = request.body.proxy_password || readProviderSecret(request, SECRET_KEYS.MAKERSUITE) || '';
            apiUrl = normalizeProviderBaseUrl('makersuite', request.body.reverse_proxy || request.body.base_url || API_MAKERSUITE);
            const apiVersion = getConfigValue('gemini.apiVersion', 'v1beta');
            const modelsUrl = !apiKey && (request.body.base_url || request.body.reverse_proxy)
                ? `${apiUrl}/${apiVersion}/models`
                : `${apiUrl}/${apiVersion}/models?key=${apiKey}`;

            if (!apiKey && !request.body.base_url && !request.body.reverse_proxy) {
                console.warn('Google AI Studio API key is missing.');
                return statusResponse.status(400).send({ error: true });
            }

            try {
                const models = await fetchGoogleModels(modelsUrl, fetchImpl);
                console.info('Available Google AI Studio models:', models.map(m => m.id));
                return statusResponse.send({ data: models });
            } catch (error) {
                if (error instanceof GoogleModelsHttpError) {
                    console.warn('Google AI Studio models endpoint failed:', error.status, error.statusText);
                    return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
                }

                console.error('Error fetching Google AI Studio models:', redactError(error));
                return statusResponse.send({ error: true, bypass: true, data: { data: [] } });
            }
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.AZURE_OPENAI) {
            const { azure_base_url, azure_deployment_name, azure_api_version } = request.body;
            const apiKey = readProviderSecret(request, SECRET_KEYS.AZURE_OPENAI);

            // 1) Validate configuration from the frontend
            if (!apiKey || !azure_base_url || !azure_deployment_name || !azure_api_version) {
                console.warn('Azure OpenAI status check failed: missing config from frontend.');
                return statusResponse.status(400).send({ error: true, message: 'Azure configuration is incomplete.' });
            }
            // 2) Build URLs using the URL API for consistency and robustness.
            const modelsUrl = new URL('/openai/models', azure_base_url);
            modelsUrl.searchParams.set('api-version', azure_api_version);

            const chatUrl = new URL(`/openai/deployments/${azure_deployment_name}/chat/completions`, azure_base_url);
            chatUrl.searchParams.set('api-version', azure_api_version);

            // Map common status codes to user-friendly error messages
            const azureStatusErrorMap = {
                400: 'API version may be invalid for this resource.',
                401: 'Invalid API key or insufficient permissions.',
                403: 'Invalid API key or insufficient permissions.',
                404: 'Endpoint URL appears incorrect (404).',
            };

            try {
                // ---- A) GET /models: fast sanity check for endpoint + api key + api version ----
                const apiConfigTest = await fetchImpl(modelsUrl, {
                    method: 'GET',
                    headers: { 'api-key': apiKey, 'Accept': 'application/json' },
                });

                if (!apiConfigTest.ok) {
                    let errText = '';
                    try { errText = await apiConfigTest.text(); } catch { /* response body may be empty */ }

                    console.warn('Azure OpenAI GET /models failed:', apiConfigTest.status, apiConfigTest.statusText, errText || '');

                    const defaultMessage = `Azure Models endpoint error: ${apiConfigTest.statusText}`;
                    const message = azureStatusErrorMap[apiConfigTest.status] ?? defaultMessage;
                    return statusResponse.status(apiConfigTest.status).send({ error: true, message });
                }

                // ---- B) POST /chat/completions: verify deployment + read underlying model ID ----
                // Small, deterministic probe to minimize cost/latency
                const modelPayload = {
                    messages: [{ role: 'user', content: 'Say word Hi' }],
                    stream: false,
                    max_completion_tokens: 5,
                };

                const modelRequest = await fetchImpl(chatUrl, {
                    method: 'POST',
                    headers: { 'api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
                    body: JSON.stringify(modelPayload),
                });

                let modelResponse;
                try {
                    modelResponse = await modelRequest.json();
                } catch {
                    modelResponse = { raw: 'Failed to parse JSON response from chat completions probe.' };
                }

                const modelId = /** @type {any} */ (modelResponse)?.model;
                if (!modelId) {
                    console.warn('Azure status check succeeded but could not find a model ID in the response.');
                    console.debug('Azure Response Body:', modelResponse);
                    // Keep a benign success to avoid UX disruption in the UI
                    return statusResponse.send({ data: [] });
                }

                console.info(color.green('Azure OpenAI connection successful. Detected model:'), modelId);
                // Consistent response format: always an array of { id }
                return statusResponse.send({ data: [{ id: modelId }] });
            } catch (error) {
                console.error('Azure OpenAI status check connection error:', error);
                return statusResponse.status(500).send({ error: true, message: 'Failed to connect to the Azure endpoint.' });
            }
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.SILICONFLOW) {
            const defaultApiUrl = request.body.siliconflow_endpoint === SILICONFLOW_ENDPOINT.CN
                ? API_SILICONFLOW_CN : API_SILICONFLOW;
            apiUrl = defaultApiUrl;
            apiKey = readProviderSecret(request, SECRET_KEYS.SILICONFLOW);
            headers = {};
            queryParams = { type: 'text', sub_type: 'chat' };
        } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.WORKERS_AI) {
            apiKey = readSecret(request.user.directories, SECRET_KEYS.WORKERS_AI, request.body.secret_id);

            if (!apiKey) {
                console.warn('Cloudflare Workers AI API key is missing.');
                return statusResponse.status(400).send({ error: true });
            }

            try {
                const accountId = String(request.body.workers_ai_account_id || '').trim();
                if (!accountId) {
                    console.warn('Cloudflare Workers AI Account ID is missing.');
                    return statusResponse.status(400).send({ error: true });
                }

                const modelsUrl = new URL(`${API_WORKERS_AI}/${encodeURIComponent(accountId)}/ai/models/search`);
                modelsUrl.searchParams.set('task', 'Text Generation');
                modelsUrl.searchParams.set('per_page', '1000');

                const response = await fetchImpl(modelsUrl, {
                    method: 'GET',
                    headers: {
                        'Authorization': 'Bearer ' + apiKey,
                    },
                });

                if (response.ok) {
                    /** @type {any} */
                    const data = await response.json();
                    const models = Array.isArray(data?.result)
                        ? data.result.map(model => ({ ...model, id: model.name }))
                        : [];

                    console.debug('Available Cloudflare Workers AI models:', models.map(m => m.id));
                    return statusResponse.send({ data: models });
                } else {
                    console.warn('Cloudflare Workers AI models endpoint failed:', response.status, response.statusText);
                    return statusResponse.status(response.status).send({ error: true });
                }
            } catch (error) {
                console.error('Error fetching Cloudflare Workers AI models:', error);
                return statusResponse.status(500).send({ error: true });
            }
        } else {
            console.warn('This chat completion source is not supported yet.');
            return statusResponse.status(400).send({ error: true });
        }

        if (!apiKey && !request.body.base_url && !request.body.reverse_proxy && request.body.chat_completion_source !== CHAT_COMPLETION_SOURCES.CUSTOM) {
            console.warn('Chat Completion API key is missing.');
            return statusResponse.status(400).send({ error: true });
        }

        const modelsUrl = new URL(urlJoin(apiUrl, '/models'));
        Object.keys(queryParams).forEach(key => {
            modelsUrl.searchParams.append(key, queryParams[key]);
        });
        const response = await fetchImpl(modelsUrl, {
            method: 'GET',
            headers: {
                'Authorization': 'Bearer ' + apiKey,
                ...headers,
            },
        });

        if (response.ok) {
            /** @type {any} */
            let data = await response.json();

            if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.POLLINATIONS && Array.isArray(data)) {
                data = { data: data.map(model => ({ id: model.name, ...model })) };
            }

            if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.CHUTES && Array.isArray(data?.data)) {
                data.data = data.data
                    .filter(model => model?.id)
                    .map(model => {
                        if (model.pricing?.prompt !== undefined && model.pricing?.completion !== undefined) {
                            return {
                                ...model,
                                pricing: {
                                    ...model.pricing,
                                    input: model.pricing.prompt,
                                    output: model.pricing.completion,
                                },
                            };
                        }
                        return model;
                    });
            }

            statusResponse.send(data);

            if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.COHERE && Array.isArray(data?.models)) {
                data.data = data.models.map(model => ({ id: model.name, ...model }));
            }

            if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.OPENROUTER && Array.isArray(data?.data)) {
                let models = [];

                data.data.forEach(model => {
                    const context_length = model.context_length;
                    const tokens_dollar = Number(1 / (1000 * model.pricing?.prompt));
                    const tokens_rounded = (Math.round(tokens_dollar * 1000) / 1000).toFixed(0);
                    models[model.id] = {
                        tokens_per_dollar: tokens_rounded + 'k',
                        context_length: context_length,
                    };
                });

                console.info('Available OpenRouter models:', models);
            } else if (request.body.chat_completion_source === CHAT_COMPLETION_SOURCES.MISTRALAI) {
                const models = data?.data;
                console.info(models);
            } else {
                const models = data?.data;

                if (Array.isArray(models)) {
                    const modelIds = models.filter(x => x && typeof x === 'object').map(x => x.id).sort();
                    console.info('Available models:', modelIds);
                } else {
                    console.warn('Chat Completion endpoint did not return a list of models.');
                }
            }
        } else {
            let bodySnippet = '';
            try {
                const bodyText = await response.text();
                bodySnippet = bodyText.length > 500 ? bodyText.slice(0, 500) + '…' : bodyText;
            } catch { /* body may already be consumed or unreadable */ }
            console.error(
                `Chat Completion status check failed (GET ${sanitizeUrl(modelsUrl)} -> ${response.status} ${response.statusText}).`,
                'Either Access Token is incorrect or API endpoint is down.',
                bodySnippet ? `Response body: ${redactText(bodySnippet)}` : '',
            );
            statusResponse.send({ error: true, data: { data: [] } });
        }
    } catch (e) {
        console.error(redactError(e));

        if (!statusResponse.headersSent) {
            statusResponse.send({ error: true });
        } else {
            statusResponse.end();
        }
    }
});

const PROBE_MODELS_TIMEOUT_MS = 20_000;

// Largest real-world model catalogs (e.g. OpenRouter's 400+ model metadata feed
// or a 1,000-entry Google AI Studio page) are ~150 KiB to 1.5 MiB. Capping the
// buffered JSON body at 10 MiB leaves >6x headroom for catalog growth while
// bounding per-probe V8 heap expansion (Buffer + UTF-8 string + parsed AST,
// roughly 4-5x wire size) to ~40-50 MiB so a rogue upstream stream cannot OOM Node.
export const MAX_PROBE_MODELS_RESPONSE_BYTES = 10 * 1024 * 1024;

const PROBE_SECRET_KEYS = Object.freeze({
    openai: SECRET_KEYS.OPENAI,
    claude: SECRET_KEYS.CLAUDE,
    makersuite: SECRET_KEYS.MAKERSUITE,
    palm: SECRET_KEYS.MAKERSUITE,
    deepseek: SECRET_KEYS.DEEPSEEK,
    openrouter: SECRET_KEYS.OPENROUTER,
    custom: SECRET_KEYS.CUSTOM,
    cohere: SECRET_KEYS.COHERE,
    jina: SECRET_KEYS.JINA,
    siliconflow: SECRET_KEYS.SILICONFLOW,
    togetherai: SECRET_KEYS.TOGETHERAI,
    mistral: SECRET_KEYS.MISTRALAI,
    mistralai: SECRET_KEYS.MISTRALAI,
    electronhub: SECRET_KEYS.ELECTRONHUB,
    chutes: SECRET_KEYS.CHUTES,
    nanogpt: SECRET_KEYS.NANOGPT,
    xai: SECRET_KEYS.XAI,
    moonshot: SECRET_KEYS.MOONSHOT,
    groq: SECRET_KEYS.GROQ,
});

const PROBE_DEFAULT_OPENAI_COMPAT_URLS = Object.freeze({
    openai: API_OPENAI,
    deepseek: API_DEEPSEEK.replace('/beta', ''),
    openrouter: 'https://openrouter.ai/api/v1',
    jina: 'https://api.jina.ai/v1',
    togetherai: 'https://api.together.xyz/v1',
    mistral: API_MISTRAL,
    mistralai: API_MISTRAL,
    electronhub: API_ELECTRONHUB,
    chutes: API_CHUTES,
    nanogpt: API_NANOGPT,
    xai: API_XAI,
    moonshot: API_MOONSHOT,
    groq: API_GROQ,
});

// Only chat-completion providers that legitimately send a stored `secrets.json`
// key to a user-configured `api-url` / `base-url` in `/status` and `luker-dispatch`
// may match persisted `cc` Connection Manager profiles when `allowKeysExposure` is false.
// Fixed-endpoint official providers (OpenRouter, Cohere, Groq, SiliconFlow, Jina,
// TogetherAI, Chutes, ElectronHub, NanoGPT, PaLM, etc.) are restricted to their
// official base URLs whenever a saved secret is used.
const SAVED_SECRET_CUSTOM_URL_CC_SOURCES = new Set([
    CHAT_COMPLETION_SOURCES.CUSTOM,
    CHAT_COMPLETION_SOURCES.OPENAI,
    CHAT_COMPLETION_SOURCES.CLAUDE,
    CHAT_COMPLETION_SOURCES.MAKERSUITE,
    'mistral',
    CHAT_COMPLETION_SOURCES.MISTRALAI,
    CHAT_COMPLETION_SOURCES.DEEPSEEK,
    CHAT_COMPLETION_SOURCES.XAI,
    CHAT_COMPLETION_SOURCES.MOONSHOT,
]);

function normalizeCcProfileSourceAlias(rawSource) {
    const cleaned = String(rawSource || '').trim().toLowerCase();
    if (cleaned === 'google' || cleaned === 'gemini') return CHAT_COMPLETION_SOURCES.MAKERSUITE;
    if (cleaned === 'anthropic') return CHAT_COMPLETION_SOURCES.CLAUDE;
    if (cleaned === 'oai') return CHAT_COMPLETION_SOURCES.OPENAI;
    if (cleaned === 'mistral') return CHAT_COMPLETION_SOURCES.MISTRALAI;
    return cleaned;
}

class ProbeUpstreamError extends Error {
    /**
     * @param {number} status
     * @param {string} message
     */
    constructor(status, message) {
        super(message);
        this.name = 'ProbeUpstreamError';
        this.status = status;
    }
}

/**
 * Validates that a probe URL uses http/https, has a non-empty hostname, and
 * contains no embedded userinfo credentials.
 * @param {string} raw
 * @returns {boolean}
 */
function isValidProbeHttpUrl(raw) {
    try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return false;
        }
        if (!parsed.hostname || parsed.username || parsed.password) {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * Creates a request-scoped non-pooling ProxyAgent for a one-off probe without
 * inserting untrusted draft URLs into the global `requestProxyAgents` cache,
 * and blocks per-request proxy overrides when `privateAddressWhitelist` is active.
 * @param {unknown} rawProxy
 * @returns {ProxyAgent | undefined}
 */
function createEphemeralProbeProxyAgent(rawProxy) {
    const trimmed = String(rawProxy ?? '').trim();
    if (!trimmed) {
        return undefined;
    }
    if (getConfigValue('privateAddressWhitelist.enabled', false, 'boolean')) {
        throw new ProbeUpstreamError(
            403,
            'Per-request network_proxy is not permitted when privateAddressWhitelist is enabled.',
        );
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ProbeUpstreamError(400, 'Invalid or unsupported network proxy URL.');
    }
    const protocol = parsed.protocol.replace(/:$/, '');
    if (!Object.hasOwn(proxies, protocol)) {
        throw new ProbeUpstreamError(400, 'Invalid or unsupported network proxy URL.');
    }
    return new ProxyAgent({
        getProxyForUrl: () => trimmed,
        keepAlive: false,
    });
}

/**
 * Appends `subPath` onto `baseUrl`'s pathname via the URL API so existing query
 * parameters survive intact and fragments are stripped cleanly.
 * @param {string} baseUrl
 * @param {string} subPath
 * @param {Record<string, string>} [extraQuery]
 * @returns {string}
 */
function buildProbeEndpointUrl(baseUrl, subPath, extraQuery = {}) {
    const parsed = new URL(baseUrl);
    parsed.hash = '';
    const cleanBase = parsed.pathname.replace(/\/+$/, '');
    const cleanSub = String(subPath || '').replace(/^\/+/, '');
    parsed.pathname = cleanSub ? `${cleanBase}/${cleanSub}` : (cleanBase || '/');
    for (const [key, value] of Object.entries(extraQuery)) {
        if (value !== undefined && value !== null && value !== '') {
            parsed.searchParams.set(key, value);
        }
    }
    return parsed.toString();
}

/**
 * Normalizes a Cohere base URL for model catalog probing. `normalizeProviderBaseUrl`
 * defaults bare Cohere hosts to `/v2` (for chat/embed/rerank), whereas Cohere's
 * model listing endpoint is `/v1/models`.
 * @param {string} rawCustomUrl
 * @returns {string}
 */
function normalizeCohereModelsBaseUrl(rawCustomUrl) {
    if (!rawCustomUrl) {
        return 'https://api.cohere.com/v1';
    }
    const normalized = normalizeProviderBaseUrl('cohere', rawCustomUrl);
    const parsed = new URL(normalized);
    parsed.hash = '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/v2' || cleanPath.endsWith('/v2')) {
        parsed.pathname = `${cleanPath.replace(/\/v2$/, '')}/v1`;
    }
    return parsed.toString();
}

/**
 * Canonicalizes a probe base URL for origin + base-path comparison when matching
 * against official provider endpoints or saved Connection Manager profiles.
 * @param {string} source
 * @param {string} rawUrl
 * @returns {string}
 */
function canonicalizeProbeTargetKey(source, rawUrl) {
    if (!rawUrl || !isValidProbeHttpUrl(rawUrl)) {
        return '';
    }
    try {
        let normalized;
        if (source === 'cohere') {
            normalized = normalizeCohereModelsBaseUrl(rawUrl);
        } else {
            const normSource = source === 'mistralai' ? 'mistral' : source;
            normalized = normalizeProviderBaseUrl(normSource, rawUrl);
        }
        const parsed = new URL(normalized);
        const cleanPath = parsed.pathname.replace(/\/+$/, '');
        return `${parsed.origin.toLowerCase()}${cleanPath}`;
    } catch {
        return '';
    }
}

/**
 * Returns the canonical official base URLs for a built-in provider, or an empty
 * list for user-defined endpoints (`custom`, `ollama`, `vllm`, `llamacpp`).
 * @param {string} source
 * @returns {string[]}
 */
function getOfficialCanonicalUrlsForSource(source) {
    if (source === CHAT_COMPLETION_SOURCES.CLAUDE) {
        return [canonicalizeProbeTargetKey(source, API_CLAUDE)];
    }
    if (source === CHAT_COMPLETION_SOURCES.MAKERSUITE || source === 'palm') {
        return [canonicalizeProbeTargetKey(source, API_MAKERSUITE)];
    }
    if (source === 'cohere') {
        return [
            canonicalizeProbeTargetKey('cohere', 'https://api.cohere.com/v1'),
            canonicalizeProbeTargetKey('cohere', API_COHERE_V1),
        ];
    }
    if (source === 'siliconflow') {
        return [
            canonicalizeProbeTargetKey('siliconflow', API_SILICONFLOW),
            canonicalizeProbeTargetKey('siliconflow', API_SILICONFLOW_CN),
        ];
    }
    if (Object.hasOwn(PROBE_DEFAULT_OPENAI_COMPAT_URLS, source)) {
        return [canonicalizeProbeTargetKey(source, PROBE_DEFAULT_OPENAI_COMPAT_URLS[source])];
    }
    return [];
}

/**
 * Reads saved `cc` Connection Manager profile URLs bound to `secretId` AND
 * matching the exact provider `source` from persisted server settings.
 * @param {import('express').Request} request
 * @param {string} source
 * @param {string} mode
 * @param {string} secretId
 * @returns {Promise<string[]>}
 */
async function readSavedProfileUrlsForSecret(request, source, mode, secretId) {
    if (!secretId || mode !== 'cc' || !SAVED_SECRET_CUSTOM_URL_CC_SOURCES.has(source)) {
        return [];
    }
    let settingsDoc = null;
    try {
        const handle = request.user?.profile?.handle;
        if (handle && isStorageInitialized()) {
            settingsDoc = await getSettingsRepo().get(handle);
        }
    } catch {
        settingsDoc = null;
    }

    const profiles = settingsDoc?.extension_settings?.connectionManager?.profiles;
    if (!Array.isArray(profiles)) {
        return [];
    }
    const expectedSource = normalizeCcProfileSourceAlias(source);
    const urls = [];
    for (const profile of profiles) {
        if (!profile || typeof profile !== 'object') continue;
        if (String(profile['secret-id'] || '').trim() !== secretId) continue;
        const profileMode = String(profile.mode || 'cc').trim().toLowerCase();
        if (profileMode && profileMode !== 'cc') continue;
        const profileSource = normalizeCcProfileSourceAlias(profile.api || profile.source || '');
        if (!profileSource || profileSource !== expectedSource) continue;
        const savedUrl = source === CHAT_COMPLETION_SOURCES.CUSTOM
            ? String(profile['api-url'] || '').trim()
            : String(profile['base-url'] || profile['api-url'] || '').trim();
        if (savedUrl && isValidProbeHttpUrl(savedUrl)) {
            urls.push(savedUrl);
        }
    }
    return urls;
}

/**
 * Resolves the API key and effective custom URL for `/probe-models`, preventing
 * saved secrets from being exfiltrated to arbitrary `custom_url` hosts when
 * `allowKeysExposure` is disabled.
 * @param {import('express').Request} request
 * @param {{
 *   source: string,
 *   mode: string,
 *   rawCustomUrl: string,
 *   inlineKey: string,
 *   secretId: string | null,
 *   allowSavedSecret: boolean,
 * }} params
 * @returns {Promise<{ apiKey: string, effectiveCustomUrl: string }>}
 */
async function resolveProbeCredentials(request, {
    source,
    mode,
    rawCustomUrl,
    inlineKey,
    secretId,
    allowSavedSecret,
}) {
    if (inlineKey) {
        return { apiKey: inlineKey, effectiveCustomUrl: rawCustomUrl };
    }

    const secretKey = Object.hasOwn(PROBE_SECRET_KEYS, source) ? PROBE_SECRET_KEYS[source] : null;
    if (!secretKey || (!secretId && !allowSavedSecret)) {
        return { apiKey: '', effectiveCustomUrl: rawCustomUrl };
    }

    const keysExposureAllowed = Boolean(getConfigValue('allowKeysExposure', false, 'boolean'));
    if (keysExposureAllowed) {
        const apiKey = readSecret(request.user?.directories, secretKey, secretId) || '';
        return { apiKey, effectiveCustomUrl: rawCustomUrl };
    }

    const officialUrls = getOfficialCanonicalUrlsForSource(source).filter(Boolean);

    if (!rawCustomUrl) {
        if (officialUrls.length > 0) {
            const apiKey = readSecret(request.user?.directories, secretKey, secretId) || '';
            return { apiKey, effectiveCustomUrl: '' };
        }
        if (secretId) {
            const savedUrls = await readSavedProfileUrlsForSecret(request, source, mode, secretId);
            const uniqueCanonical = new Set(savedUrls.map(u => canonicalizeProbeTargetKey(source, u)).filter(Boolean));
            if (uniqueCanonical.size === 1) {
                const apiKey = readSecret(request.user?.directories, secretKey, secretId) || '';
                return { apiKey, effectiveCustomUrl: savedUrls[0] };
            }
        }
        return { apiKey: '', effectiveCustomUrl: '' };
    }

    const requestedCanonical = canonicalizeProbeTargetKey(source, rawCustomUrl);
    if (requestedCanonical && officialUrls.includes(requestedCanonical)) {
        const apiKey = readSecret(request.user?.directories, secretKey, secretId) || '';
        return { apiKey, effectiveCustomUrl: rawCustomUrl };
    }

    if (secretId && requestedCanonical) {
        const savedUrls = await readSavedProfileUrlsForSecret(request, source, mode, secretId);
        const matchesSaved = savedUrls.some(u => canonicalizeProbeTargetKey(source, u) === requestedCanonical);
        if (matchesSaved) {
            const apiKey = readSecret(request.user?.directories, secretKey, secretId) || '';
            return { apiKey, effectiveCustomUrl: rawCustomUrl };
        }
    }

    throw new ProbeUpstreamError(
        403,
        'Refusing to send a saved API key to an unsaved custom URL while allowKeysExposure is disabled.',
    );
}

/**
 * Reads and parses an upstream JSON response with a strict streaming byte cap,
 * distinguishing oversized bodies and HTTP-200 non-JSON pages from network errors.
 * @param {import('node-fetch').Response} upstream
 * @param {number} [maxBytes]
 * @returns {Promise<any>}
 */
async function readProbeJsonBounded(upstream, maxBytes = MAX_PROBE_MODELS_RESPONSE_BYTES) {
    const clHeader = upstream.headers?.get?.('content-length');
    if (clHeader) {
        const declared = Number(clHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            upstream.body?.destroy?.();
            throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
        }
    }

    let rawText = '';
    try {
        if (upstream.body && typeof upstream.body[Symbol.asyncIterator] === 'function') {
            const chunks = [];
            let total = 0;
            for await (const chunk of upstream.body) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                total += buf.length;
                if (total > maxBytes) {
                    upstream.body?.destroy?.();
                    throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
                }
                chunks.push(buf);
            }
            rawText = Buffer.concat(chunks, total).toString('utf8');
        } else {
            rawText = await upstream.text();
            if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
                throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
            }
        }
    } catch (error) {
        if (error instanceof ProbeUpstreamError) {
            throw error;
        }
        if (error?.type === 'max-size') {
            throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
        }
        throw error;
    }

    try {
        return JSON.parse(rawText);
    } catch {
        throw new ProbeUpstreamError(
            502,
            'Upstream endpoint returned HTTP 200 with non-JSON content. Verify that the API URL points to the API base path.',
        );
    }
}

/**
 * Wraps `fetchWithTimeout` for multi-page `fetchGoogleModels` calls so all pages
 * share a single cumulative `maxTotalBytes` budget and non-2xx bodies are destroyed.
 * @param {(url: string, init?: object) => Promise<import('node-fetch').Response>} fetchWithTimeout
 * @param {number} [maxTotalBytes]
 */
function createBoundedGoogleProbeFetch(fetchWithTimeout, maxTotalBytes = MAX_PROBE_MODELS_RESPONSE_BYTES) {
    let remainingBytes = maxTotalBytes;
    return async (url, init = {}) => {
        if (remainingBytes <= 0) {
            throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
        }
        const upstream = await fetchWithTimeout(url, {
            ...init,
            size: remainingBytes,
        });
        if (!upstream.ok) {
            upstream.body?.destroy?.();
            return upstream;
        }
        const boundedJson = async () => {
            const clHeader = upstream.headers?.get?.('content-length');
            if (clHeader) {
                const declared = Number(clHeader);
                if (Number.isFinite(declared) && declared > remainingBytes) {
                    upstream.body?.destroy?.();
                    throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
                }
            }
            let rawText = '';
            try {
                if (upstream.body && typeof upstream.body[Symbol.asyncIterator] === 'function') {
                    const chunks = [];
                    let pageBytes = 0;
                    for await (const chunk of upstream.body) {
                        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        pageBytes += buf.length;
                        if (pageBytes > remainingBytes) {
                            upstream.body?.destroy?.();
                            throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
                        }
                        chunks.push(buf);
                    }
                    remainingBytes -= pageBytes;
                    rawText = Buffer.concat(chunks, pageBytes).toString('utf8');
                } else {
                    rawText = await upstream.text();
                    const byteLen = Buffer.byteLength(rawText, 'utf8');
                    if (byteLen > remainingBytes) {
                        throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
                    }
                    remainingBytes -= byteLen;
                }
            } catch (err) {
                if (err instanceof ProbeUpstreamError) throw err;
                if (err?.type === 'max-size') {
                    throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
                }
                throw err;
            }
            return JSON.parse(rawText);
        };
        Object.defineProperty(upstream, 'json', {
            value: boundedJson,
            configurable: true,
        });
        return upstream;
    };
}

/**
 * Sends a structured failure response for non-2xx (including blocked 3xx redirect)
 * upstream responses without forwarding redirect Location headers to the browser.
 * @param {import('express').Response} response
 * @param {import('node-fetch').Response} upstream
 */
function sendProbeUpstreamHttpFailure(response, upstream) {
    upstream.body?.destroy?.();
    if (upstream.status >= 300 && upstream.status < 400) {
        return response.status(502).send({
            error: true,
            status: upstream.status,
            message: 'Upstream models endpoint returned an unexpected redirect.',
        });
    }
    const status = upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;
    return response.status(status).send({
        error: true,
        status: upstream.status,
        message: `Upstream returned HTTP ${upstream.status} ${upstream.statusText || ''}`.trim(),
    });
}

/**
 * Extracts a deduplicated list of model identifiers across provider catalog shapes.
 * @param {any} payload
 * @returns {string[]}
 */
function extractProbeModelIds(payload) {
    const rawList = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.data)
            ? payload.data
            : Array.isArray(payload?.models)
                ? payload.models
                : [];
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
        let id = '';
        if (typeof item === 'string') {
            id = item.trim();
        } else if (item && typeof item === 'object') {
            id = String(item.id || item.name || item.model || '').trim();
        }
        if (id.startsWith('models/')) {
            id = id.slice('models/'.length).trim();
        }
        if (id && !seen.has(id)) {
            seen.add(id);
            out.push(id);
        }
    }
    return out;
}

/**
 * Safely probes an upstream `/models` catalog for saved or draft Connection Manager
 * inputs without persisting draft keys, following cross-origin redirects, or
 * leaking saved secrets to arbitrary custom URLs.
 */
router.post('/probe-models', async function (request, response) {
    const controller = new AbortController();
    let timedOut = false;
    let clientClosed = false;
    let ephemeralProxyAgent;
    const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, PROBE_MODELS_TIMEOUT_MS);
    const onResponseClose = () => {
        if (!response.writableEnded) {
            clientClosed = true;
            controller.abort();
        }
    };
    response.on('close', onResponseClose);

    try {
        if (!request.body || typeof request.body !== 'object') {
            return response.status(400).send({ error: true, message: 'Invalid request body.' });
        }

        const rootFetch = request.app?.locals?.probeFetchImpl || fetch;
        ephemeralProxyAgent = createEphemeralProbeProxyAgent(request.body.network_proxy);
        const baseFetchImpl = createProxyBoundFetch(rootFetch, ephemeralProxyAgent);
        const fetchWithTimeout = (url, init = {}) => baseFetchImpl(url, {
            ...init,
            redirect: 'manual',
            signal: controller.signal,
            size: MAX_PROBE_MODELS_RESPONSE_BYTES,
        });

        const rawMode = String(request.body.mode || 'cc').trim().toLowerCase();
        const mode = rawMode === 'embed' || rawMode === 'rerank' ? rawMode : 'cc';
        const rawSource = String(request.body.chat_completion_source || request.body.provider || '').trim().toLowerCase();
        const sourceAliases = {
            google: mode === 'embed' ? 'palm' : 'makersuite',
            gemini: mode === 'embed' ? 'palm' : 'makersuite',
            anthropic: 'claude',
            oai: 'openai',
        };
        const source = sourceAliases[rawSource] || rawSource;
        if (!source) {
            return response.status(400).send({ error: true, message: 'Provider is required.' });
        }

        const requestedCustomUrl = String(request.body.custom_url || request.body.base_url || '').trim();
        if (requestedCustomUrl && !isValidProbeHttpUrl(requestedCustomUrl)) {
            return response.status(400).send({
                error: true,
                message: 'Invalid API URL. Must use http:// or https:// without embedded credentials.',
            });
        }

        const inlineKey = String(request.body.api_key || '').trim();
        const secretId = String(request.body.secret_id || '').trim() || null;
        const allowSavedSecret = request.body.allow_saved_secret === true;

        const { apiKey, effectiveCustomUrl: rawCustomUrl } = await resolveProbeCredentials(request, {
            source,
            mode,
            rawCustomUrl: requestedCustomUrl,
            inlineKey,
            secretId,
            allowSavedSecret,
        });

        // 1) Anthropic / Claude
        if (source === CHAT_COMPLETION_SOURCES.CLAUDE) {
            const baseUrl = normalizeProviderBaseUrl('claude', rawCustomUrl || API_CLAUDE);
            if (!apiKey && !rawCustomUrl) {
                return response.status(400).send({ error: true, message: 'API key is required.' });
            }
            const modelsUrl = buildProbeEndpointUrl(baseUrl, 'models');
            const upstream = await fetchWithTimeout(modelsUrl, {
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    'anthropic-version': '2023-06-01',
                    ...(apiKey ? { 'x-api-key': apiKey } : {}),
                },
            });
            if (!upstream.ok) {
                return sendProbeUpstreamHttpFailure(response, upstream);
            }
            const data = await readProbeJsonBounded(upstream);
            return response.send({ models: extractProbeModelIds(data) });
        }

        // 2) Google AI Studio (Gemini / PaLM)
        if (source === CHAT_COMPLETION_SOURCES.MAKERSUITE || source === 'palm') {
            const baseUrl = normalizeProviderBaseUrl('makersuite', rawCustomUrl || API_MAKERSUITE);
            if (!apiKey && !rawCustomUrl) {
                return response.status(400).send({ error: true, message: 'API key is required.' });
            }
            const apiVersion = getConfigValue('gemini.apiVersion', 'v1beta');
            const modelsUrl = buildProbeEndpointUrl(
                baseUrl,
                `${apiVersion}/models`,
                apiKey ? { key: apiKey } : {},
            );
            const supportedMethods = mode === 'embed'
                ? ['embedContent', 'batchEmbedContents']
                : ['generateContent'];
            try {
                const googleFetch = createBoundedGoogleProbeFetch(fetchWithTimeout, MAX_PROBE_MODELS_RESPONSE_BYTES);
                const googleModels = await fetchGoogleModels(modelsUrl, googleFetch, { supportedMethods });
                const models = extractProbeModelIds(googleModels);
                return response.send({ models });
            } catch (error) {
                if (clientClosed || timedOut || controller.signal.aborted || error?.name === 'AbortError' || error?.cause?.name === 'AbortError') {
                    throw error;
                }
                if (error instanceof GoogleModelsHttpError) {
                    if (error.status >= 300 && error.status < 400) {
                        return response.status(502).send({
                            error: true,
                            status: error.status,
                            message: 'Upstream models endpoint returned an unexpected redirect.',
                        });
                    }
                    const status = error.status >= 400 && error.status < 600 ? error.status : 502;
                    return response.status(status).send({
                        error: true,
                        status: error.status,
                        message: `Upstream returned HTTP ${error.status} ${error.statusText || ''}`.trim(),
                    });
                }
                if (error instanceof GoogleModelsResponseError) {
                    const cause = /** @type {any} */ (error.cause);
                    if (cause instanceof ProbeUpstreamError || cause?.name === 'ProbeUpstreamError') {
                        throw new ProbeUpstreamError(Number(cause.status) || 502, cause.message);
                    }
                    if (cause?.type === 'max-size') {
                        throw new ProbeUpstreamError(502, 'Upstream models response exceeded the 10 MiB safety limit.');
                    }
                    if (!cause || cause instanceof SyntaxError || cause?.type === 'invalid-json') {
                        throw new ProbeUpstreamError(
                            502,
                            'Upstream endpoint returned HTTP 200 with invalid or non-JSON models payload.',
                        );
                    }
                }
                throw error;
            }
        }

        // 3) Ollama (/api/tags)
        if (source === 'ollama') {
            if (!rawCustomUrl) {
                return response.status(400).send({ error: true, message: 'API URL is required.' });
            }
            const baseUrl = normalizeProviderBaseUrl('ollama', rawCustomUrl);
            const tagsUrl = buildProbeEndpointUrl(baseUrl, 'api/tags');
            const upstream = await fetchWithTimeout(tagsUrl, {
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
                },
            });
            if (!upstream.ok) {
                return sendProbeUpstreamHttpFailure(response, upstream);
            }
            const data = await readProbeJsonBounded(upstream);
            return response.send({ models: extractProbeModelIds(data) });
        }

        // 4) Cohere (/v1/models)
        if (source === 'cohere') {
            if (!apiKey && !rawCustomUrl) {
                return response.status(400).send({ error: true, message: 'API key is required.' });
            }
            const baseUrl = normalizeCohereModelsBaseUrl(rawCustomUrl);
            /** @type {Record<string, string>} */
            const cohereQuery = {};
            if (!rawCustomUrl) {
                cohereQuery.page_size = '100';
                if (mode === 'embed' || mode === 'rerank') {
                    cohereQuery.endpoint = mode;
                }
            }
            const modelsUrl = buildProbeEndpointUrl(baseUrl, 'models', cohereQuery);
            const upstream = await fetchWithTimeout(modelsUrl, {
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
                },
            });
            if (!upstream.ok) {
                return sendProbeUpstreamHttpFailure(response, upstream);
            }
            const data = await readProbeJsonBounded(upstream);
            return response.send({ models: extractProbeModelIds(data) });
        }

        // 5) OpenAI-compatible providers (OpenAI, DeepSeek, OpenRouter, SiliconFlow, Jina, vLLM, llama.cpp, Custom, etc.)
        let targetBaseUrl = '';
        let modelsSubPath = 'models';
        /** @type {Record<string, string>} */
        const headers = { 'Accept': 'application/json' };
        /** @type {Record<string, string>} */
        const queryParams = {};

        if (source === CHAT_COMPLETION_SOURCES.CUSTOM) {
            if (!rawCustomUrl) {
                return response.status(400).send({ error: true, message: 'API URL is required.' });
            }
            targetBaseUrl = normalizeProviderBaseUrl('custom', rawCustomUrl);
        } else if (source === 'vllm' || source === 'llamacpp') {
            if (!rawCustomUrl) {
                return response.status(400).send({ error: true, message: 'API URL is required.' });
            }
            targetBaseUrl = normalizeProviderBaseUrl(source, rawCustomUrl);
            modelsSubPath = 'v1/models';
        } else if (source === 'siliconflow') {
            const defaultSfUrl = request.body.siliconflow_endpoint === SILICONFLOW_ENDPOINT.CN
                ? API_SILICONFLOW_CN
                : API_SILICONFLOW;
            targetBaseUrl = normalizeProviderBaseUrl('siliconflow', rawCustomUrl || defaultSfUrl);
            if (!rawCustomUrl) {
                queryParams.type = 'text';
                if (mode === 'embed') queryParams.sub_type = 'embedding';
                else if (mode === 'rerank') queryParams.sub_type = 'reranker';
                else queryParams.sub_type = 'chat';
            }
        } else if (Object.hasOwn(PROBE_DEFAULT_OPENAI_COMPAT_URLS, source)) {
            const normKey = source === 'mistralai' ? 'mistral' : source;
            targetBaseUrl = normalizeProviderBaseUrl(normKey, rawCustomUrl || PROBE_DEFAULT_OPENAI_COMPAT_URLS[source]);
            if (source === CHAT_COMPLETION_SOURCES.OPENROUTER) {
                Object.assign(headers, OPENROUTER_HEADERS);
                if (mode === 'embed' && !rawCustomUrl) {
                    queryParams.output_modalities = 'embeddings';
                }
            }
        } else {
            return response.status(400).send({ error: true, message: `Model probing is not supported for provider: ${source}` });
        }

        if (!apiKey && !rawCustomUrl && source !== CHAT_COMPLETION_SOURCES.CUSTOM && source !== 'vllm' && source !== 'llamacpp') {
            return response.status(400).send({ error: true, message: 'API key is required.' });
        }
        if (apiKey) {
            headers['Authorization'] = `Bearer ${apiKey}`;
        }

        const modelsUrl = buildProbeEndpointUrl(targetBaseUrl, modelsSubPath, queryParams);
        const upstream = await fetchWithTimeout(modelsUrl, {
            method: 'GET',
            headers,
        });
        if (!upstream.ok) {
            return sendProbeUpstreamHttpFailure(response, upstream);
        }

        const data = await readProbeJsonBounded(upstream);
        // Official Jina /v1/models mixes embeddings and rerankers with a `jina-ai/` prefix
        // (aligned with src/vectors/model-list.js).
        if (source === 'jina' && !rawCustomUrl) {
            const items = Array.isArray(data?.data) ? data.data : [];
            const filtered = mode === 'rerank'
                ? items.filter((item) => /reranker|colbert/i.test(String(item?.id || '')))
                : mode === 'embed'
                    ? items.filter((item) => Array.isArray(item?.output_modalities) && item.output_modalities.includes('embeddings'))
                    : items;
            const selected = filtered.length > 0 ? filtered : items;
            const jinaModels = extractProbeModelIds(selected.map((item) => (
                item && typeof item === 'object'
                    ? { ...item, id: String(item.id || '').replace(/^jina-ai\//, '') }
                    : String(item || '').replace(/^jina-ai\//, '')
            )));
            return response.send({ models: jinaModels });
        }

        let models = extractProbeModelIds(data);
        if (source === CHAT_COMPLETION_SOURCES.OPENAI && mode === 'embed' && !rawCustomUrl) {
            const embedOnly = models.filter((id) => id.toLowerCase().includes('embedding'));
            if (embedOnly.length > 0) {
                models = embedOnly;
            }
        }
        return response.send({ models });
    } catch (error) {
        if (clientClosed) {
            if (!response.writableEnded) {
                return response.end();
            }
            return;
        }
        if (error instanceof ProbeUpstreamError) {
            if (!response.headersSent) {
                return response.status(error.status).send({ error: true, message: error.message });
            }
            return response.end();
        }
        if (timedOut || controller.signal.aborted || error?.name === 'AbortError' || error?.cause?.name === 'AbortError') {
            if (!response.headersSent) {
                return response.status(504).send({ error: true, message: 'Request timed out while fetching models.' });
            }
            return response.end();
        }
        console.warn(
            '[probe-models] Upstream fetch error:',
            error instanceof Error ? redactError(error) : redactText(error),
        );
        if (!response.headersSent) {
            return response.status(502).send({ error: true, message: 'Failed to reach upstream models endpoint.' });
        }
        return response.end();
    } finally {
        clearTimeout(timeout);
        response.off('close', onResponseClose);
        try { ephemeralProxyAgent?.destroy?.(); } catch { /* ignore */ }
    }
});

router.post('/bias', async function (request, response) {
    if (!request.body || !Array.isArray(request.body))
        return response.sendStatus(400);

    try {
        const result = {};
        const model = getTokenizerModel(String(request.query.model || ''));

        // no bias for claude
        if (model == 'claude') {
            return response.send(result);
        }

        let encodeFunction;

        if (sentencepieceTokenizers.includes(model)) {
            const tokenizer = getSentencepiceTokenizer(model);
            const instance = await tokenizer?.get();
            if (!instance) {
                console.error('Tokenizer not initialized:', model);
                return response.send({});
            }
            encodeFunction = (text) => new Uint32Array(instance.encodeIds(text));
        } else if (webTokenizers.includes(model)) {
            const tokenizer = getWebTokenizer(model);
            const instance = await tokenizer?.get();
            if (!instance) {
                console.warn('Tokenizer not initialized:', model);
                return response.send({});
            }
            encodeFunction = (text) => new Uint32Array(instance.encode(text));
        } else {
            const tokenizer = getTiktokenTokenizer(model);
            encodeFunction = (tokenizer.encode.bind(tokenizer));
        }

        for (const entry of request.body) {
            if (!entry || !entry.text) {
                continue;
            }

            try {
                const tokens = getEntryTokens(entry.text, encodeFunction);

                for (const token of tokens) {
                    result[token] = entry.value;
                }
            } catch {
                console.warn('Tokenizer failed to encode:', entry.text);
            }
        }

        // not needed for cached tokenizers
        //tokenizer.free();
        return response.send(result);

        /**
         * Gets tokenids for a given entry
         * @param {string} text Entry text
         * @param {(string) => Uint32Array} encode Function to encode text to token ids
         * @returns {Uint32Array} Array of token ids
         */
        function getEntryTokens(text, encode) {
            // Get raw token ids from JSON array
            if (text.trim().startsWith('[') && text.trim().endsWith(']')) {
                try {
                    const json = JSON.parse(text);
                    if (Array.isArray(json) && json.every(x => typeof x === 'number')) {
                        return new Uint32Array(json);
                    }
                } catch {
                    // ignore
                }
            }

            // Otherwise, get token ids from tokenizer
            return encode(text);
        }
    } catch (error) {
        console.error(error);
        return response.send({});
    }
});

/**
 * Routing table: chat_completion_source → dispatch function.
 * 12 self-contained providers get dedicated dispatches; 13 OpenAI-compatible
 * providers share {@link dispatchOpenAICompatible}, which resolves the correct
 * base URL / auth / body params via internal per-source resolvers.
 * MAKERSUITE and VERTEXAI intentionally point at the same function
 * (dispatchMakerSuite handles both flavors internally).
 */
const CHAT_COMPLETION_DISPATCH_TABLE = {
    [CHAT_COMPLETION_SOURCES.CLAUDE]: dispatchClaude,
    [CHAT_COMPLETION_SOURCES.AI21]: dispatchAI21,
    [CHAT_COMPLETION_SOURCES.MAKERSUITE]: dispatchMakerSuite,
    [CHAT_COMPLETION_SOURCES.VERTEXAI]: dispatchMakerSuite,
    [CHAT_COMPLETION_SOURCES.MISTRALAI]: dispatchMistralAI,
    [CHAT_COMPLETION_SOURCES.COHERE]: dispatchCohere,
    [CHAT_COMPLETION_SOURCES.DEEPSEEK]: dispatchDeepSeek,
    [CHAT_COMPLETION_SOURCES.XAI]: dispatchXai,
    [CHAT_COMPLETION_SOURCES.AIMLAPI]: dispatchAimlapi,
    [CHAT_COMPLETION_SOURCES.CHUTES]: dispatchChutes,
    [CHAT_COMPLETION_SOURCES.MINIMAX]: dispatchMinimax,
    [CHAT_COMPLETION_SOURCES.ELECTRONHUB]: dispatchElectronHub,
    [CHAT_COMPLETION_SOURCES.AZURE_OPENAI]: dispatchAzureOpenAI,
    // Shared OpenAI-compatible cascade (13 providers)
    [CHAT_COMPLETION_SOURCES.OPENAI]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.OPENROUTER]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.CUSTOM]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.OPENAI_RESPONSES]: dispatchOpenAIResponses,
    [CHAT_COMPLETION_SOURCES.PERPLEXITY]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.GROQ]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.FIREWORKS]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.NANOGPT]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.POLLINATIONS]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.MOONSHOT]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.COMETAPI]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.ZAI]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.SILICONFLOW]: dispatchOpenAICompatible,
    [CHAT_COMPLETION_SOURCES.WORKERS_AI]: dispatchOpenAICompatible,
};

/**
 * Resolve the dispatch function for a chat-completion request body.
 * Exported for the handler unit test; consumed by the runLukerDispatch thunk below.
 * @param {any} body Parsed request body
 * @returns {(ctx: import('../../luker-dispatch/context.js').DispatchContext) => Promise<void>}
 */
export function selectChatCompletionDispatch(body) {
    const source = String(body?.chat_completion_source || '');
    const fn = CHAT_COMPLETION_DISPATCH_TABLE[source];
    if (!fn) throw new Error(`Unsupported chat_completion_source: ${source}`);
    return fn;
}

router.post('/generate', (req, res) => {
    const body = req.body || {};
    const postProcessingType = body.custom_prompt_post_processing;
    // Defer `custom_prompt_post_processing` to a runner hook so plain-text
    // function-calling expansion (history normalization + protocol injection)
    // runs BEFORE post-processing on both Attempt 1 and retry rounds.
    const postProcessMessages = postProcessingType
        ? (messages) => (Array.isArray(messages)
            ? postProcessPrompt(messages, postProcessingType, getPromptNames(req))
            : messages)
        : null;
    if (postProcessMessages) {
        console.info('Applying custom prompt post-processing of type', postProcessingType);
    }
    if (body.json_schema?.value) {
        body.json_schema.value = flattenSchema(body.json_schema.value, body.chat_completion_source);
    }
    return runLukerDispatch(req, res, {
        endpoint: 'chat-completions',
        select: (b) => selectChatCompletionDispatch(b),
        postProcessMessages,
    });
});

const multimodalModels = express.Router();

multimodalModels.post('/pollinations', async (_req, res) => {
    try {
        const response = await fetch('https://gen.pollinations.ai/models');

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();

        if (!Array.isArray(data)) {
            return res.json([]);
        }

        const multimodalModels = data
            .filter(m => Array.isArray(m?.input_modalities))
            .filter(m => m.input_modalities.includes('image'))
            .map(m => m.name);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/aimlapi', async (_req, res) => {
    try {
        const response = await fetch('https://api.aimlapi.com/v1/models');

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();

        if (!Array.isArray(data?.data)) {
            return res.json([]);
        }

        const multimodalModels = data.data.filter(m => m?.features?.includes('openai/chat-completion.vision')).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/nanogpt', async (_req, res) => {
    try {
        const response = await fetch('https://nano-gpt.com/api/v1/models?detailed=true');

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();

        if (!Array.isArray(data?.data)) {
            return res.json([]);
        }

        const multimodalModels = data.data.filter(m => m?.capabilities?.vision).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/electronhub', async (_req, res) => {
    try {
        const response = await fetch('https://api.electronhub.ai/v1/models');

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        const multimodalModels = data.data.filter(m => m.metadata?.vision).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/chutes', async (req, res) => {
    try {
        const key = readSecret(req.user.directories, SECRET_KEYS.CHUTES);

        if (!key) {
            return res.json([]);
        }

        const response = await fetch('https://llm.chutes.ai/v1/models', {
            headers: {
                'Authorization': `Bearer ${key}`,
            },
        });

        if (!response.ok) {
            return res.json([]);
        }

        const data = await response.json();

        const modelsData = /** @type {{object: string, data: Array<{id: string, input_modalities?: string[]}>}} */ (data);
        const multimodalModels = modelsData.data
            .filter(m => m.input_modalities?.includes('image'))
            .map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/mistral', async (req, res) => {
    try {
        const key = readSecret(req.user.directories, SECRET_KEYS.MISTRALAI);

        if (!key) {
            return res.json([]);
        }

        const response = await fetch('https://api.mistral.ai/v1/models', {
            headers: {
                'Authorization': `Bearer ${key}`,
            },
        });

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        const multimodalModels = data.data.filter(m => m.capabilities?.vision).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/xai', async (req, res) => {
    try {
        const key = readSecret(req.user.directories, SECRET_KEYS.XAI);

        if (!key) {
            return res.json([]);
        }

        // xAI's /models endpoint doesn't return modality info, so we must use /language-models instead
        const response = await fetch('https://api.x.ai/v1/language-models', {
            headers: {
                'Authorization': `Bearer ${key}`,
            },
        });

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        const multimodalModels = data.models.filter(m => m.input_modalities?.includes('image')).map(m => m.id);
        if (!multimodalModels.includes('grok-4-0709')) {
            // The endpoint says it doesn't support images, but it does
            multimodalModels.push('grok-4-0709');
        }
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/moonshot', async (req, res) => {
    try {
        const key = readSecret(req.user.directories, SECRET_KEYS.MOONSHOT);

        if (!key) {
            return res.json([]);
        }

        const response = await fetch('https://api.moonshot.ai/v1/models', {
            headers: {
                'Authorization': `Bearer ${key}`,
            },
        });

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();

        const multimodalModels = data.data.filter(m => m.supports_image_in).map(m => m.id);
        return res.json(multimodalModels);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

multimodalModels.post('/workers_ai', async (req, res) => {
    try {
        const key = readSecret(req.user.directories, SECRET_KEYS.WORKERS_AI);
        const accountId = String(req.body.workers_ai_account_id || '').trim();

        if (!key || !accountId) {
            return res.json([]);
        }

        const apiUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search?task=Text+Generation&per_page=1000`;
        const response = await fetch(apiUrl, {
            method: 'GET',
            headers: { 'Authorization': 'Bearer ' + key },
        });

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        const models = Array.isArray(data?.result)
            ? data.result
                .filter(m => Array.isArray(m.properties) && m.properties.some(p => p.property_id === 'vision' && p.value === 'true'))
                .map(m => m.name)
            : [];
        return res.json(models);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

router.use('/multimodal-models', multimodalModels);

router.post('/process', async function (request, response) {
    try {
        if (!Array.isArray(request.body.messages)) {
            return response.status(400).send({ error: 'Invalid messages format' });
        }

        if (!Object.values(PROMPT_PROCESSING_TYPE).includes(request.body.type)) {
            return response.status(400).send({ error: 'Unknown processing type' });
        }

        const messages = postProcessPrompt(request.body.messages, request.body.type, getPromptNames(request));
        return response.send({ messages });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
