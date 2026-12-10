// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared engine for bundling and installing custom OpenAI feature presets
// referenced by background tasks in shareable preset packs and config backups:
//   - Never bundles the main-chat preset or official built-in presets;
//   - Strips top-level OpenAI connection fields AND recursively strips nested
//     secrets, private URLs, local connection bindings, per-chat overrides,
//     and executable customTools before export or import;
//   - Installs with `{ select: false }` and collision-safe renaming.

import {
    isAnyBuiltinPresetRefSyntax,
    isCurrentPresetSentinel,
} from '../../../lib/builtin-presets.js';
import {
    isOpenAIConnectionPresetField,
    stripOpenAIConnectionFieldsFromPreset,
} from '../../../lib/openai-preset-fields.js';
import {
    byteLengthUtf8,
    deepStripSecrets,
    stripExecutableCustomTools,
} from '../../../lens-shared/model/pack-utils.js';
import {
    PRESET_NAME_MAX_UTF8_BYTES,
    isCustomOpenAIPresetRef,
    remapPresetRef,
    sanitizeFeaturePresetRef,
} from '../../../lens-shared/model/preset-refs.js';
import {
    PROTOTYPE_POLLUTION_KEYS,
    exceedsMaxDepth,
    hasPrototypePollution,
    isPlainObject,
    sanitizeClone,
} from '../../../lens-shared/model/settings-backup.js';

export { isCustomOpenAIPresetRef, remapPresetRef, sanitizeFeaturePresetRef };

export const FEATURE_PRESET_BUNDLE_LIMITS = Object.freeze({
    // Backed by `MAX_NAME_LEN = 128` UTF-8 bytes in `src/storage/name-validation.js`
    // (MySQL/Postgres VARCHAR(128) primary-key constraint on fresh preset writes).
    maxNameUtf8Bytes: PRESET_NAME_MAX_UTF8_BYTES,
    // Matches the 2 MiB JSON payload cap for browser-stored preset packs / backups.
    maxEntryBytes: 2 * 1024 * 1024,
});

/**
 * Sanitizes a single OpenAI preset body: rejects prototype pollution, exceeding
 * parse depth, and unhydrated summary stubs; strips top-level OpenAI connection
 * fields AND recursively strips nested credentials/endpoints/local bindings and
 * executable `customTools` across `preset.extensions` and all sub-objects.
 */
export function sanitizeFeaturePresetBody(rawBody, fallbackName = '', {
    basePath = '',
    strippedSecretKeys = null,
    strippedCustomTools = null,
} = {}) {
    if (!isPlainObject(rawBody)) return null;
    if (rawBody._summary === true) return null;
    if (hasPrototypePollution(rawBody) || exceedsMaxDepth(rawBody)) return null;
    let cloned;
    try {
        cloned = JSON.parse(JSON.stringify(rawBody));
    } catch {
        return null;
    }
    if (!isPlainObject(cloned) || hasPrototypePollution(cloned)) return null;
    if (Array.isArray(strippedSecretKeys)) {
        for (const key of Object.keys(cloned)) {
            if (!isOpenAIConnectionPresetField(key)) continue;
            const val = cloned[key];
            if (val !== undefined && val !== null && val !== '' && val !== false) {
                strippedSecretKeys.push(basePath ? `${basePath}.${key}` : key);
            }
        }
    }
    const topCleaned = stripOpenAIConnectionFieldsFromPreset(cloned);
    if (!isPlainObject(topCleaned)) return null;
    const { value: noExecTools, strippedPaths } = stripExecutableCustomTools(topCleaned, basePath);
    if (!isPlainObject(noExecTools)) return null;
    if (Array.isArray(strippedCustomTools) && strippedPaths.length > 0) {
        for (const p of strippedPaths) {
            if (!strippedCustomTools.includes(p)) strippedCustomTools.push(p);
        }
    }
    const secretBucket = Array.isArray(strippedSecretKeys) ? strippedSecretKeys : [];
    const deepCleaned = deepStripSecrets(noExecTools, basePath, secretBucket);
    if (!isPlainObject(deepCleaned)) return null;
    const finalClean = sanitizeClone(deepCleaned, 0, { stripLocalBindings: true });
    if (!isPlainObject(finalClean)) return null;
    const localCopy = { ...finalClean };
    if (fallbackName) {
        localCopy.name = String(fallbackName).trim();
    }
    return localCopy;
}

/**
 * Validates a bundled `featurePresets` map (`{ [presetName]: presetBody }`).
 * Returns normalized clean entries or an explicit error when structural or
 * storage constraints are violated (never silently drops entries).
 */
export function validateFeaturePresetsMap(rawMap, {
    maxNameUtf8Bytes = FEATURE_PRESET_BUNDLE_LIMITS.maxNameUtf8Bytes,
    maxEntryBytes = FEATURE_PRESET_BUNDLE_LIMITS.maxEntryBytes,
} = {}) {
    if (rawMap === undefined || rawMap === null) {
        return { ok: true, map: {}, count: 0, strippedSecretKeys: [], strippedCustomTools: [] };
    }
    if (!isPlainObject(rawMap)) {
        return { ok: false, error: 'Invalid featurePresets map.' };
    }
    if (hasPrototypePollution(rawMap)) {
        return { ok: false, error: 'Unsafe prototype keys detected in featurePresets.' };
    }
    if (exceedsMaxDepth(rawMap)) {
        return { ok: false, error: 'featurePresets exceeds maximum JSON nesting depth.' };
    }
    const entries = Object.entries(rawMap);
    const cleanMap = {};
    const seenLower = new Set();
    const strippedSecretKeys = [];
    const strippedCustomTools = [];
    for (const [rawKey, rawVal] of entries) {
        const name = String(rawKey ?? '').trim();
        if (!isCustomOpenAIPresetRef(name) || PROTOTYPE_POLLUTION_KEYS.has(name)) {
            return { ok: false, error: `Invalid bundled preset name: "${name}"` };
        }
        if (byteLengthUtf8(name) > maxNameUtf8Bytes) {
            return { ok: false, error: `Bundled preset name "${name}" exceeds the ${maxNameUtf8Bytes}-byte storage key limit.` };
        }
        const lower = name.toLowerCase();
        if (seenLower.has(lower)) continue;
        const cleaned = sanitizeFeaturePresetBody(rawVal, name, {
            basePath: `featurePresets.${name}`,
            strippedSecretKeys,
            strippedCustomTools,
        });
        if (!cleaned) {
            return { ok: false, error: `Invalid bundled preset body for "${name}".` };
        }
        const bytes = byteLengthUtf8(JSON.stringify(cleaned));
        if (bytes > maxEntryBytes) {
            return { ok: false, error: `Bundled preset "${name}" exceeds the ${Math.round(maxEntryBytes / 1024)} KB size limit.` };
        }
        seenLower.add(lower);
        cleanMap[name] = cleaned;
    }
    return {
        ok: true,
        map: cleanMap,
        count: Object.keys(cleanMap).length,
        strippedSecretKeys,
        strippedCustomTools,
    };
}

function resolveCanonicalLibraryName(manager, name) {
    const target = String(name ?? '').trim();
    if (!target || !manager) return '';
    if (typeof manager.resolvePresetName === 'function') {
        try {
            const resolved = String(manager.resolvePresetName(target) || '').trim();
            if (resolved) return resolved;
        } catch { /* ignore */ }
    }
    const all = typeof manager.getAllPresets === 'function' ? manager.getAllPresets() : [];
    if (Array.isArray(all)) {
        const lower = target.toLowerCase();
        const hit = all.find(n => String(n ?? '').trim().toLowerCase() === lower);
        if (hit) return String(hit).trim();
    }
    return target;
}

/** Synchronously reads an already-hydrated OpenAI preset body (stripped of connections & secrets); returns null if unhydrated or missing. */
export function readOpenAIPresetBodySync(ctx, name) {
    if (!isCustomOpenAIPresetRef(name)) return null;
    const manager = ctx?.getPresetManager?.('openai');
    if (!manager) return null;
    const canonical = resolveCanonicalLibraryName(manager, name);
    let raw = null;
    try {
        if (typeof manager.getStoredPreset === 'function') {
            raw = manager.getStoredPreset(canonical);
        }
    } catch { /* ignore */ }
    if (!raw) {
        try {
            if (typeof manager.getCompletionPresetByName === 'function') {
                raw = manager.getCompletionPresetByName(canonical);
            }
        } catch { /* ignore */ }
    }
    return sanitizeFeaturePresetBody(raw, canonical);
}

/** Synchronously collects all referenced hydrated OpenAI feature presets without silent count caps. */
export function buildFeaturePresetsMapSync(ctx, names = [], preloaded = null) {
    const out = {};
    const seenLower = new Set();
    const preloadByLower = new Map();
    if (isPlainObject(preloaded)) {
        for (const [k, v] of Object.entries(preloaded)) {
            if (isCustomOpenAIPresetRef(k)) {
                preloadByLower.set(k.trim().toLowerCase(), { name: k.trim(), body: v });
            }
        }
    }
    for (const rawName of names) {
        const name = String(rawName ?? '').trim();
        if (!isCustomOpenAIPresetRef(name)) continue;
        const lower = name.toLowerCase();
        if (seenLower.has(lower)) continue;

        let body = null;
        let finalName = name;
        const pre = preloadByLower.get(lower);
        if (pre) {
            finalName = pre.name;
            body = sanitizeFeaturePresetBody(pre.body, finalName);
        } else {
            body = readOpenAIPresetBodySync(ctx, name);
        }
        if (!body) continue;
        seenLower.add(lower);
        out[finalName] = body;
    }
    return out;
}

/** Hydrates and sanitizes all referenced custom OpenAI feature presets on demand. */
export async function hydrateFeaturePresetsFromContext(ctx, names = []) {
    const manager = ctx?.getPresetManager?.('openai');
    if (!manager || !Array.isArray(names) || names.length === 0) return {};
    const out = {};
    const seenLower = new Set();
    for (const rawName of names) {
        const name = String(rawName ?? '').trim();
        if (!isCustomOpenAIPresetRef(name)) continue;
        const lower = name.toLowerCase();
        if (seenLower.has(lower)) continue;

        const canonical = resolveCanonicalLibraryName(manager, name);
        let raw = null;
        if (typeof manager.ensurePresetHydrated === 'function') {
            try {
                raw = await manager.ensurePresetHydrated(canonical);
            } catch { /* ignore */ }
        }
        if (!raw || raw._summary === true) {
            raw = readOpenAIPresetBodySync(ctx, canonical);
        }
        const cleaned = sanitizeFeaturePresetBody(raw, canonical);
        if (!cleaned) continue;
        seenLower.add(lower);
        out[canonical] = cleaned;
    }
    return out;
}

function stableNormalize(val) {
    if (!val || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(stableNormalize);
    const out = {};
    for (const k of Object.keys(val).sort()) {
        if (val[k] !== undefined) out[k] = stableNormalize(val[k]);
    }
    return out;
}

function presetContentSignature(cleanedBody) {
    if (!isPlainObject(cleanedBody)) return '';
    const copy = { ...cleanedBody };
    delete copy.name;
    return JSON.stringify(stableNormalize(copy));
}

function fitUtf8Bytes(base, suffix, maxBytes = PRESET_NAME_MAX_UTF8_BYTES) {
    const candidate = `${base}${suffix}`;
    if (byteLengthUtf8(candidate) <= maxBytes) return candidate;
    let trimmedBase = base;
    while (trimmedBase.length > 1 && byteLengthUtf8(`${trimmedBase}${suffix}`) > maxBytes) {
        trimmedBase = trimmedBase.slice(0, -1).trimEnd();
    }
    return `${trimmedBase}${suffix}`;
}

function pickUniqueImportedName(baseName, existingNamesLower) {
    const first = fitUtf8Bytes(baseName, ' (imported)');
    if (!existingNamesLower.has(first.toLowerCase())) return first;
    for (let i = 2; i < 100; i++) {
        const cand = fitUtf8Bytes(baseName, ` (imported ${i})`);
        if (!existingNamesLower.has(cand.toLowerCase())) return cand;
    }
    return fitUtf8Bytes(baseName, ` (${Date.now().toString(36)})`);
}

/**
 * Safely installs bundled `featurePresets` into the user's OpenAI preset library:
 *   - Passes `{ select: false }` so the active main-chat preset is never switched;
 *   - Reuses an existing preset when its sanitized content fingerprint matches;
 *   - Auto-renames on content collision (`<name> (imported)`) and returns `nameMap`.
 *
 * @param {object | null} ctx
 * @param {Record<string, object> | null | undefined} featurePresetsMap
 * @returns {Promise<{ installed: string[], reused: string[], renamed: Record<string, string>, nameMap: Record<string, string> }>}
 */
export async function installBundledFeaturePresets(ctx, featurePresetsMap) {
    const result = { installed: [], reused: [], renamed: {}, nameMap: {} };
    if (!isPlainObject(featurePresetsMap) || Object.keys(featurePresetsMap).length === 0) {
        return result;
    }
    const manager = ctx?.getPresetManager?.('openai');
    if (!manager || typeof manager.savePreset !== 'function') {
        return result;
    }

    const existingList = typeof manager.getAllPresets === 'function' ? manager.getAllPresets() : [];
    const existingByLower = new Map();
    if (Array.isArray(existingList)) {
        for (const n of existingList) {
            const trimmed = String(n ?? '').trim();
            if (trimmed) existingByLower.set(trimmed.toLowerCase(), trimmed);
        }
    }

    for (const [rawName, rawBody] of Object.entries(featurePresetsMap)) {
        const origName = String(rawName ?? '').trim();
        if (!isCustomOpenAIPresetRef(origName)) continue;
        const cleanIncoming = sanitizeFeaturePresetBody(rawBody, origName);
        if (!cleanIncoming) continue;

        const existingName = existingByLower.get(origName.toLowerCase()) || '';
        if (!existingName) {
            await manager.savePreset(origName, cleanIncoming, { select: false });
            existingByLower.set(origName.toLowerCase(), origName);
            result.installed.push(origName);
            result.nameMap[origName] = origName;
            continue;
        }

        let existingBody = null;
        if (typeof manager.ensurePresetHydrated === 'function') {
            try {
                existingBody = await manager.ensurePresetHydrated(existingName);
            } catch { /* ignore */ }
        }
        if (!existingBody || existingBody._summary === true) {
            existingBody = readOpenAIPresetBodySync(ctx, existingName);
        }
        const cleanExisting = sanitizeFeaturePresetBody(existingBody, existingName);
        if (cleanExisting && presetContentSignature(cleanExisting) === presetContentSignature(cleanIncoming)) {
            result.reused.push(existingName);
            result.nameMap[origName] = existingName;
            continue;
        }

        const uniqueName = pickUniqueImportedName(origName, existingByLower);
        const renamedBody = { ...cleanIncoming, name: uniqueName };
        await manager.savePreset(uniqueName, renamedBody, { select: false });
        existingByLower.set(uniqueName.toLowerCase(), uniqueName);
        result.installed.push(uniqueName);
        result.renamed[origName] = uniqueName;
        result.nameMap[origName] = uniqueName;
    }

    return result;
}

/** Checks whether a preset reference is empty, a valid built-in ref, or present in the OpenAI preset library. */
export function isApplicableFeaturePresetRef(ctx, rawName) {
    const name = String(rawName ?? '').trim();
    if (!name) return true;
    if (isAnyBuiltinPresetRefSyntax(name)) return true;
    if (isCurrentPresetSentinel(name)) return false;
    const manager = ctx?.getPresetManager?.('openai');
    const all = typeof manager?.getAllPresets === 'function' ? manager.getAllPresets() : null;
    if (!Array.isArray(all)) return false;
    const lower = name.toLowerCase();
    return all.some(n => String(n ?? '').trim().toLowerCase() === lower);
}
