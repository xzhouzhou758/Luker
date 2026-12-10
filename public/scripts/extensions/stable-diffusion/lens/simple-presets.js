// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// Image Generation / Studio · Simple-mode declarative preset registry
// ============================================================================
//
// Reads and writes only real `extension_settings.sd` fields, using standard
// English source keys translated via core `translate` / `ctx.translate`.

import { translate } from '../../../i18n.js';
import { createExternalFieldFocuser } from '../../../lens-shared/behavior-summary.js';
import {
    CONNECTION_PROFILE_CAPABLE_SOURCES,
    DIRECT_SECRET_KEY_BY_SOURCE,
} from '../connection-binding.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';
import { getSdSettingsStore } from '../settings-store.js';

const LOCAL_URL_SOURCES = new Set(['auto', 'vlad', 'sdcpp', 'drawthings']);
const DEFAULT_LOCAL_URLS = new Set(['http://localhost:7860', 'http://127.0.0.1:7860', 'http://127.0.0.1:1234']);

const TRANSLATED_SOURCE_LABELS = {
    google: 'Google AI Images',
    openai: 'OpenAI Images',
    openrouter: 'OpenRouter Images',
    novel: 'NovelAI Diffusion',
    comfy: 'ComfyUI Image Service',
    auto: 'Local SD WebUI',
    vlad: 'Local SD.Next',
    sdcpp: 'Local stable-diffusion.cpp',
    drawthings: 'DrawThings (local)',
    pollinations: 'Pollinations (no key)',
    bfl: 'Black Forest Labs (Flux)',
    xai: 'xAI (Grok)',
    zai: 'Z.AI Images',
    chat_image: 'Custom multimodal image API',
};

const BRAND_SOURCE_LABELS = {
    stability: 'Stability AI',
    falai: 'FAL.AI',
    togetherai: 'TogetherAI',
    huggingface: 'HuggingFace',
    chutes: 'Chutes',
    electronhub: 'Electron Hub',
    nanogpt: 'NanoGPT',
    aimlapi: 'AI/ML API',
    workersai: 'Cloudflare Workers AI',
    horde: 'Stable Horde',
};

const UI_TEXTS = {
    tabPresets: 'Drawing Presets',
    tabStudio: 'Drawing Studio',
    heading: 'Drawing Mode Presets',
    subtitle: 'Pick how you want images to be generated. Changes save immediately and can be switched anytime.',
    activeBadge: 'Currently active',
    offTitle: 'Auto Drawing Off',
    offDesc: 'No automatic illustrations or chat triggers. You can still open Studio anytime to draw manually.',
    offBadge: 'Zero auto cost',
    manualTitle: 'Draw On Demand',
    manualDesc: 'Keeps auto-illustration off so chats stay fast, enables the wand shortcut and drawing tool, and lets you draw in Studio anytime.',
    manualBadge: 'Recommended',
    autoTitle: 'Auto Story Illustrations',
    autoDesc: 'Automatically illustrates new assistant replies with safe default settings so scenes come to life as you chat.',
    autoBadge: 'Illustrate as you chat',
    connReadyPrefix: 'Image service ready: ',
    connMissing: 'No image service configured yet — Studio and auto-illustration cannot generate images yet.',
    connOpenSettings: 'Configure Image Service in Extension Settings',
    connAdjustSettings: 'Change Image Service',
    openStudioCta: 'Open Studio & Draw One',
    footerPrompt: 'Need custom character archives, ComfyUI workflows, trigger tags, or fine sampling controls?',
    switchAdvanced: 'Switch to Advanced Edition',
    appliedToastPrefix: 'Switched drawing preset: ',
};

function tr(text, ctx = null) {
    const raw = String(text ?? '');
    if (!raw) return '';
    const ctxTranslate = ctx?.translate ?? globalThis.Luker?.getContext?.()?.translate;
    return typeof ctxTranslate === 'function'
        ? String(ctxTranslate(raw) ?? raw)
        : String(translate(raw) ?? raw);
}

export function sdSimpleText(key, ctx = null) {
    if (!Object.hasOwn(UI_TEXTS, key)) return String(key || '');
    return tr(UI_TEXTS[key], ctx);
}

function resolveSourceLabel(sourceId, ctx = null) {
    const id = String(sourceId || '').trim().toLowerCase();
    if (Object.hasOwn(TRANSLATED_SOURCE_LABELS, id)) {
        return tr(TRANSLATED_SOURCE_LABELS[id], ctx);
    }
    if (Object.hasOwn(BRAND_SOURCE_LABELS, id)) {
        return BRAND_SOURCE_LABELS[id];
    }
    return id || sdSimpleText('connMissing', ctx);
}

/** SD-wide switches written by the tiers (stored on `extension_settings.sd`). */
export const SD_FLAG_KEYS = Object.freeze(['interactive_mode', 'function_tool', 'wand_visible', 'command_visible']);

function syncSdCheckbox(id, checked) {
    if (typeof document === 'undefined') return false;
    const el = document.getElementById(id);
    if (!el || el.type !== 'checkbox') return false;
    const next = Boolean(checked);
    if (Boolean(el.checked) !== next) {
        el.checked = next;
        if (typeof Event === 'function') {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
    return true;
}

/**
 * Writes one SD-wide switch. When the Image Generation drawer is rendered the
 * checkbox handler does the write (and re-registers the function tool);
 * otherwise the setting is written directly.
 * @param {object} sd `extension_settings.sd`
 * @param {string} key One of {@link SD_FLAG_KEYS}.
 * @param {boolean} value
 */
export function writeSdFlag(sd, key, value) {
    if (!SD_FLAG_KEYS.includes(key) || !sd || typeof sd !== 'object') return;
    const next = Boolean(value);
    syncSdCheckbox(`sd_${key}`, next);
    sd[key] = next;
}

/** Store used when the settings declaration has not been created (tests, early calls). */
function fallbackStore(ctx) {
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return null;
    const sd = ext.sd && typeof ext.sd === 'object' ? ext.sd : (ext.sd = {});
    const illus = () => (sd.illustration && typeof sd.illustration === 'object' ? sd.illustration : (sd.illustration = { enabled: false, autoGenerate: false }));
    return {
        get(path) {
            if (path.startsWith('sd.')) return sd[path.slice(3)];
            return illus()[path];
        },
        set(path, value) {
            if (path.startsWith('sd.')) writeSdFlag(sd, path.slice(3), value);
            else illus()[path] = value;
        },
    };
}

function hasSecret(ctx, secretKey) {
    if (!secretKey) return false;
    const val = ctx?.secrets?.state?.[secretKey];
    return Array.isArray(val) ? val.length > 0 : Boolean(val);
}

/**
 * 检查当前画图服务（本地或云端）是否已完成基本连接配置。
 * @param {object} [ctx]
 * @returns {{ configured: boolean, sourceId: string, sourceLabel: string }}
 */
export function inspectSdConnectionStatus(ctx = globalThis.Luker?.getContext?.()) {
    const sd = ctx?.extensionSettings?.sd;
    if (!sd || typeof sd !== 'object') {
        return { configured: false, sourceId: '', sourceLabel: '' };
    }
    const sourceId = String(sd.source || 'auto').trim().toLowerCase();
    const sourceLabel = resolveSourceLabel(sourceId, ctx);

    if (sourceId === 'pollinations') {
        return { configured: true, sourceId, sourceLabel };
    }

    if (sourceId === 'comfy') {
        const comfyType = String(sd.comfy_type || 'standard').trim().toLowerCase();
        if (comfyType === 'runpod_serverless') {
            const hasUrl = Boolean(String(sd.comfy_runpod_url || '').trim());
            const hasKey = hasSecret(ctx, 'api_key_comfy_runpod');
            return { configured: hasUrl && hasKey, sourceId, sourceLabel };
        }
        const hasModelOrWf = Boolean(String(sd.model || '').trim() || String(sd.comfy_workflow || '').trim());
        const hasUrl = Boolean(String(sd.comfy_url || '').trim());
        return { configured: hasUrl && hasModelOrWf, sourceId, sourceLabel };
    }

    if (LOCAL_URL_SOURCES.has(sourceId)) {
        const urlKey = `${sourceId}_url`;
        const urlVal = String(sd[urlKey] || '').trim();
        const hasModel = Boolean(String(sd.model || '').trim());
        const hasCustomUrl = Boolean(urlVal && !DEFAULT_LOCAL_URLS.has(urlVal.replace(/\/+$/, '')));
        return { configured: Boolean(urlVal && (hasModel || hasCustomUrl)), sourceId, sourceLabel };
    }

    if (CONNECTION_PROFILE_CAPABLE_SOURCES.has(sourceId)) {
        const boundProfile = String(sd.connection_profile || '').trim();
        if (boundProfile) {
            const profiles = ctx?.connectionProfiles?.list?.();
            if (!Array.isArray(profiles) || profiles.some(p => String(p?.name || '').trim() === boundProfile)) {
                return { configured: true, sourceId, sourceLabel };
            }
        }
    }

    const secretKey = DIRECT_SECRET_KEY_BY_SOURCE(sourceId, sd);
    if (secretKey && hasSecret(ctx, secretKey)) {
        return { configured: true, sourceId, sourceLabel };
    }

    // 单测或最小上下文未注入 secrets.state 时，若已选定云端模型则视为已就绪
    if (!ctx?.secrets?.state && Boolean(String(sd.model || '').trim())) {
        return { configured: true, sourceId, sourceLabel };
    }

    return { configured: false, sourceId, sourceLabel };
}

const OFF_VALUES = Object.freeze({ enabled: false, autoGenerate: false, 'sd.interactive_mode': false, 'sd.function_tool': false });

/**
 * The three plain-language image tiers. `values` are written through the
 * Image Generation settings store (`enabled` / `autoGenerate` are AI
 * illustration switches, `sd.*` are SD-wide switches).
 */
export const SD_SIMPLE_PRESETS = Object.freeze([
    {
        id: 'off',
        badgeTone: 'neutral',
        title: (ctx) => sdSimpleText('offTitle', ctx),
        desc: (ctx) => sdSimpleText('offDesc', ctx),
        badge: (ctx) => sdSimpleText('offBadge', ctx),
        values: OFF_VALUES,
        matches(sd) {
            if (!sd || typeof sd !== 'object') return true;
            return !sd.illustration?.enabled
                && !sd.interactive_mode
                && !sd.function_tool;
        },
    },
    {
        id: 'manual-studio',
        badgeTone: 'ok',
        title: (ctx) => sdSimpleText('manualTitle', ctx),
        desc: (ctx) => sdSimpleText('manualDesc', ctx),
        badge: (ctx) => sdSimpleText('manualBadge', ctx),
        values: Object.freeze({ ...OFF_VALUES, 'sd.function_tool': true }),
        matches(sd) {
            if (!sd || typeof sd !== 'object') return false;
            return !sd.illustration?.enabled
                && Boolean(sd.function_tool || sd.interactive_mode);
        },
    },
    {
        id: 'auto-illustrate',
        badgeTone: 'warn',
        title: (ctx) => sdSimpleText('autoTitle', ctx),
        desc: (ctx) => sdSimpleText('autoDesc', ctx),
        badge: (ctx) => sdSimpleText('autoBadge', ctx),
        values: Object.freeze({ ...OFF_VALUES, enabled: true, autoGenerate: true }),
        matches(sd) {
            return Boolean(sd?.illustration?.enabled);
        },
    },
]);

/** Whether any image entry point (AI illustration, function tool, interactive mode) is on. */
export function isSdActive(sd) {
    if (!sd || typeof sd !== 'object') return false;
    return Boolean(sd.illustration?.enabled || sd.interactive_mode || sd.function_tool);
}

/** 'off' | 'manual-studio' | 'auto-illustrate' for `extension_settings.sd`. */
export function detectSdTier(sd) {
    for (const preset of SD_SIMPLE_PRESETS) {
        if (preset.matches(sd)) return preset.id;
    }
    return 'off';
}

/**
 * Applies a tier through a settings store.
 * @param {string} tierId
 * @param {{ get: (path: string) => any, set: (path: string, value: any) => void }} store
 * @returns {object | null} The applied tier.
 */
export function applySdTier(tierId, store) {
    const preset = SD_SIMPLE_PRESETS.find(item => item.id === String(tierId || '').trim());
    if (!preset || !store) return null;
    for (const [path, value] of Object.entries(preset.values)) {
        if (store.get(path) !== value) store.set(path, value);
    }
    return preset;
}

/**
 * 匹配当前 extension_settings.sd 对应的奶人版画图预制 ID。
 * @param {object} [ctx]
 * @returns {string}
 */
export function matchSdSimplePreset(ctx = globalThis.Luker?.getContext?.()) {
    return detectSdTier(ctx?.extensionSettings?.sd);
}

/**
 * 画室视图里套用画图预制：经设置 store 写入，「手动随时画」顺带打开函数调用。
 * @param {string} presetId
 * @param {object} [ctx]
 * @returns {object | null}
 */
export function applySdSimplePreset(presetId, ctx = globalThis.Luker?.getContext?.()) {
    const store = getSdSettingsStore() || fallbackStore(ctx);
    const preset = applySdTier(presetId, store);
    if (!preset) return null;
    if (preset.id === 'manual-studio') {
        if (ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object') {
            ctx.chatCompletionSettings.function_calling = true;
        }
        syncSdCheckbox('openai_function_calling', true);
    }
    ctx?.saveSettingsDebounced?.();
    try {
        if (ctx?.eventSource && ctx?.eventTypes?.SETTINGS_UPDATED) {
            ctx.eventSource.emit?.(ctx.eventTypes.SETTINGS_UPDATED);
        }
    } catch {
        // 忽略非完整事件源环境的触发异常
    }
    getWorkbenchApi(ctx)?.notify?.();
    return preset;
}

const sdSettingsFocuser = createExternalFieldFocuser();

/**
 * 收起工作台并跳转到原生「扩展设置 -> 图像生成」面板定位画图接口选择器。
 * @param {object} [hostApp]
 */
export function openSdExtensionSettings(hostApp = null) {
    hostApp?.collapse?.();
    if (typeof document === 'undefined') return false;
    const extDrawer = document.getElementById('rm_extensions_block');
    if (extDrawer && extDrawer.classList.contains('closedDrawer')) {
        const extToggle = document.querySelector('#extensions-settings-button .drawer-toggle')
            || document.getElementById('extensions-settings-button');
        extToggle?.click?.();
    }
    const target = document.getElementById('sd_source')
        || document.querySelector('.sd_settings .inline-drawer-content')
        || document.querySelector('.sd_settings');
    if (target) {
        sdSettingsFocuser.focus(target);
        return true;
    }
    return false;
}
