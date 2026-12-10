// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Generic, extension-agnostic helpers for exporting and restoring settings
// objects safely: secret / private-endpoint stripping, prototype-pollution
// checks, and in-place restore that keeps runtime object references and the
// host's local secrets. Used by the Workbench backup engine and by extensions
// implementing `hooks.backup` / `hooks.presetPack`.

/** Guard against pathological JSON nesting exhausting the JS call stack. */
export const MAX_PARSE_DEPTH = 32;

export const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Per-chat overrides and runtime chat metadata must never cross global backups or preset packs. */
export const SCOPED_OVERRIDE_KEYS = new Set(['chatOverrides', 'chat_metadata']);

/**
 * Unified matcher for credentials, auth tokens, private/internal endpoint URLs,
 * proxy addresses, and custom HTTP headers:
 * - Covers prefixed/suffixed apiKey / api_key / private_key / secretKey / access_key / client_key
 * - Covers secret / password / cookie / bearer / authorization / webhook / credential / auth (incl. sd_auth, auto_auth, authToken, vertexai_auth_mode)
 * - Covers *_url / *Url (baseUrl, apiUrl, customUrl, proxyUrl, endpointUrl, auto_url, comfy_url, etc.), proxy settings, and request headers
 * - Preserves normal domain keys such as keywords, primaryKeyColumns, author, max_tokens, bos_token, showHeader
 */
export const SECRET_KEY_RE = new RegExp([
    '(?:api|private|secret|access|client)[_-]?key',
    '(?:^|[_-])(?:secret|password|cookie|cookies|bearer|authorization|webhook|credential|credentials|auth)(?:$|[_-])',
    '(?:^|[_-]|[a-z0-9])(?:secret|password|cookie|cookies|bearer|authorization|webhook|credential|credentials|auth)(?:Id|Key|Url|Token|Header|Headers|Mode)?$',
    '^(?:secret|password|cookie|bearer|authorization|webhook|credential)(?:[_-]|[A-Z]|$)',
    '^token$',
    '(?:auth|access|refresh|bearer|api|session|id|csrf|jwt|secret|client|user|bot|oauth|verify|webhook)[_-]?token$',
    '^token[_-]?(?:id|key|secret)$',
    '(?:^|[_-])url$',
    '(?:base|api|custom|webhook|proxy|endpoint|server|instance|host|auto|comfy|runpod|sdcpp|vlad|drawthings|novel|image)Url$',
    '(?:base|api|custom|webhook|proxy|endpoint|server|instance|host)[_-]url$',
    '(?:^|[_-])(?:reverse|network|http|https|socks)[_-]?proxy$',
    '(?:reverse|network|http|https|socks)Proxy$',
    '^proxy$',
    '^headers$',
    '(?:[_-]|custom|extra|request|http|api|auth|proxy|include|additional)headers$',
    '(?:auth|authorization|secret|bearer|api[_-]?key)[_-]?header$',
].join('|'), 'i');

/**
 * Host-local API connection & profile bindings stripped when exporting shareable packs or backups.
 * Portable feature-preset references (e.g. `llmPresetName`, `openAIPresetName`,
 * `agentPromptPresetName`, `promptPresetName`, `requestLlmPresetName`) are intentionally preserved
 * so bundled `featurePresets` can be remapped on import.
 */
export const LOCAL_BINDING_KEY_RE = /^(?:connection|connection_profile|connectionProfile|selectedProfile|selected_profile|auxiliaryProfile|auxiliary_profile|.*ApiPresetName|.*ApiProfile(?:Name|Id)?|.*ConnectionProfile(?:Name|Id)?|.*ProfileId)$/i;

export function isPlainObject(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) return true;
    return Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(v) === '[object Object]';
}

/**
 * Checks strictly for prototype-pollution own property names (`__proto__`,
 * `constructor`, `prototype`) anywhere in `value`. Structural nesting limits
 * are checked separately via `exceedsMaxDepth` so callers can report accurate
 * diagnostics rather than conflating size/depth with prototype pollution.
 */
export function hasPrototypePollution(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
        return value.some(item => hasPrototypePollution(item, seen));
    }
    for (const key of Object.keys(value)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) return true;
        if (hasPrototypePollution(value[key], seen)) return true;
    }
    return false;
}

/**
 * Returns true if `value` nests deeper than `maxDepth` (guards recursive walks
 * against stack overflow on adversarial JSON inputs).
 */
export function exceedsMaxDepth(value, maxDepth = MAX_PARSE_DEPTH, ancestors = new WeakSet(), depth = 0) {
    if (depth > maxDepth) return true;
    if (!value || typeof value !== 'object') return false;
    if (ancestors.has(value)) return false;
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            return value.some(item => exceedsMaxDepth(item, maxDepth, ancestors, depth + 1));
        }
        for (const key of Object.keys(value)) {
            if (exceedsMaxDepth(value[key], maxDepth, ancestors, depth + 1)) return true;
        }
        return false;
    } finally {
        ancestors.delete(value);
    }
}

export function isSensitiveOrScopedKey(key, { stripLocalBindings = false } = {}) {
    const k = String(key ?? '');
    if (PROTOTYPE_POLLUTION_KEYS.has(k)) return true;
    if (SCOPED_OVERRIDE_KEYS.has(k)) return true;
    if (SECRET_KEY_RE.test(k)) return true;
    if (stripLocalBindings && LOCAL_BINDING_KEY_RE.test(k)) return true;
    return false;
}

/**
 * Deep-clones `value` while physically stripping sensitive keys, per-chat
 * overrides, and prototype-pollution keys, without silently truncating user
 * strings or arrays.
 */
export function sanitizeClone(value, depth = 0, options = {}, ancestors = new WeakSet()) {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'object') return value;
    if (depth > MAX_PARSE_DEPTH || ancestors.has(value)) return undefined;
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            const arr = [];
            for (const item of value) {
                const cloned = sanitizeClone(item, depth + 1, options, ancestors);
                if (cloned !== undefined) arr.push(cloned);
            }
            return arr;
        }
        if (!isPlainObject(value)) return undefined;
        const out = {};
        for (const [key, val] of Object.entries(value)) {
            if (isSensitiveOrScopedKey(key, options)) continue;
            const cloned = sanitizeClone(val, depth + 1, options, ancestors);
            if (cloned !== undefined) {
                out[key] = cloned;
            }
        }
        return out;
    } finally {
        ancestors.delete(value);
    }
}

/** Deep-clones `value` stripping only prototype-pollution keys (used to preserve host-local secrets during in-place restore). */
export function safeRawClone(value, depth = 0, ancestors = new WeakSet()) {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'object') return value;
    if (depth > MAX_PARSE_DEPTH || ancestors.has(value)) return undefined;
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            const arr = [];
            for (const item of value) {
                const cloned = safeRawClone(item, depth + 1, ancestors);
                if (cloned !== undefined) arr.push(cloned);
            }
            return arr;
        }
        if (!isPlainObject(value)) return undefined;
        const out = {};
        for (const [key, val] of Object.entries(value)) {
            if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
            const cloned = safeRawClone(val, depth + 1, ancestors);
            if (cloned !== undefined) out[key] = cloned;
        }
        return out;
    } finally {
        ancestors.delete(value);
    }
}

function hasExplicitArrayKeySlot(item) {
    if (!isPlainObject(item)) return false;
    return Object.hasOwn(item, 'id') || Object.hasOwn(item, 'name');
}

function stableArrayItemKey(item) {
    if (!isPlainObject(item)) return '';
    if (typeof item.id === 'string' && item.id.trim()) return `id:${item.id.trim()}`;
    if (typeof item.id === 'number' && Number.isFinite(item.id)) return `id:${item.id}`;
    if (typeof item.name === 'string' && item.name.trim()) return `name:${item.name.trim()}`;
    if (typeof item.name === 'number' && Number.isFinite(item.name)) return `name:${item.name}`;
    return '';
}

function extractPreservedFromArray(currentArr, incomingArr, opts, depth) {
    if (!Array.isArray(currentArr) || depth > MAX_PARSE_DEPTH) return null;
    const incomingList = Array.isArray(incomingArr) ? incomingArr : [];
    const incomingByKey = new Map();
    for (const item of incomingList) {
        const k = stableArrayItemKey(item);
        if (k && !incomingByKey.has(k)) incomingByKey.set(k, item);
    }
    const byKey = Object.create(null);
    const byIndex = Object.create(null);
    let hasAny = false;
    for (let i = 0; i < currentArr.length; i++) {
        const curItem = currentArr[i];
        if (!isPlainObject(curItem)) continue;
        const k = stableArrayItemKey(curItem);
        const curHasSlot = hasExplicitArrayKeySlot(curItem);
        if (curHasSlot && !k) {
            // Item explicitly declares id/name with an empty/blank value — never fall back to positional index
            continue;
        }
        const incAtIdx = incomingList[i];
        const matchIncoming = k
            ? incomingByKey.get(k)
            : (isPlainObject(incAtIdx) && !stableArrayItemKey(incAtIdx) && !hasExplicitArrayKeySlot(incAtIdx) ? incAtIdx : undefined);
        const child = extractLocalPreservedFields(curItem, matchIncoming, opts, depth + 1);
        if (child) {
            if (k) {
                byKey[k] = child;
            } else {
                byIndex[i] = child;
            }
            hasAny = true;
        }
    }
    return hasAny ? { __preservedArray: true, byKey, byIndex } : null;
}

function extractLocalPreservedFields(currentObj, incomingObj, { preserveLocalBindings = false } = {}, depth = 0) {
    if (!isPlainObject(currentObj) || depth > MAX_PARSE_DEPTH) return null;
    const preserved = {};
    let hasAny = false;
    for (const [key, val] of Object.entries(currentObj)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key) || val === undefined) continue;
        const isSecretOrScoped = SCOPED_OVERRIDE_KEYS.has(key) || SECRET_KEY_RE.test(key);
        const isUnsetLocalBinding = preserveLocalBindings
            && LOCAL_BINDING_KEY_RE.test(key)
            && (!isPlainObject(incomingObj) || incomingObj[key] === undefined);
        if (isSecretOrScoped || isUnsetLocalBinding) {
            const cloned = safeRawClone(val, depth + 1);
            if (cloned !== undefined) {
                preserved[key] = cloned;
                hasAny = true;
            }
            continue;
        }
        if (Array.isArray(val)) {
            const nextIncoming = isPlainObject(incomingObj) ? incomingObj[key] : undefined;
            const childArr = extractPreservedFromArray(val, nextIncoming, { preserveLocalBindings }, depth + 1);
            if (childArr) {
                preserved[key] = childArr;
                hasAny = true;
            }
            continue;
        }
        if (isPlainObject(val)) {
            const nextIncoming = isPlainObject(incomingObj) ? incomingObj[key] : undefined;
            const child = extractLocalPreservedFields(val, nextIncoming, { preserveLocalBindings }, depth + 1);
            if (child) {
                preserved[key] = child;
                hasAny = true;
            }
        }
    }
    return hasAny ? preserved : null;
}

function mergePreservedFieldsInPlace(targetObj, preservedTree, depth = 0) {
    if (!isPlainObject(targetObj) || !isPlainObject(preservedTree) || depth > MAX_PARSE_DEPTH) return;
    for (const [key, val] of Object.entries(preservedTree)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
        if (isPlainObject(val) && val.__preservedArray === true) {
            const targetArr = targetObj[key];
            if (!Array.isArray(targetArr)) continue;
            for (let i = 0; i < targetArr.length; i++) {
                const item = targetArr[i];
                if (!isPlainObject(item)) continue;
                const k = stableArrayItemKey(item);
                const hasSlot = hasExplicitArrayKeySlot(item);
                const itemPreserved = k
                    ? (Object.hasOwn(val.byKey, k) ? val.byKey[k] : null)
                    : (!hasSlot && Object.hasOwn(val.byIndex, i) ? val.byIndex[i] : null);
                if (itemPreserved) {
                    mergePreservedFieldsInPlace(item, itemPreserved, depth + 1);
                }
            }
            continue;
        }
        if (SCOPED_OVERRIDE_KEYS.has(key) || SECRET_KEY_RE.test(key) || LOCAL_BINDING_KEY_RE.test(key) || !isPlainObject(val)) {
            targetObj[key] = val;
            continue;
        }
        if (!isPlainObject(targetObj[key])) {
            targetObj[key] = {};
        }
        mergePreservedFieldsInPlace(targetObj[key], val, depth + 1);
    }
}

/** Recursively updates `targetObj` in place while keeping nested plain-object references intact. */
export function replacePlainObjectInPlace(targetObj, nextObj, depth = 0) {
    if (!isPlainObject(targetObj) || !isPlainObject(nextObj) || depth > MAX_PARSE_DEPTH) return;
    for (const oldKey of Object.keys(targetObj)) {
        if (!Object.hasOwn(nextObj, oldKey)) {
            delete targetObj[oldKey];
        }
    }
    for (const [k, nextVal] of Object.entries(nextObj)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(k)) continue;
        if (isPlainObject(targetObj[k]) && isPlainObject(nextVal)) {
            replacePlainObjectInPlace(targetObj[k], nextVal, depth + 1);
        } else {
            targetObj[k] = nextVal;
        }
    }
}

/**
 * Restores `incomingCleanObj` into `extContainer[key]` in place, preserving
 * nested runtime object references alongside host-local credentials, private
 * endpoint URLs, keyed array credentials, and per-chat overrides.
 */
export function restoreExtensionObjectInPlace(extContainer, key, incomingCleanObj, { preserveLocalBindings = false } = {}) {
    const cleanNext = isPlainObject(incomingCleanObj) ? sanitizeClone(incomingCleanObj) : {};
    const existing = extContainer[key];
    if (!isPlainObject(existing)) {
        extContainer[key] = cleanNext || {};
        return;
    }
    const preserved = extractLocalPreservedFields(existing, cleanNext, { preserveLocalBindings });
    replacePlainObjectInPlace(existing, isPlainObject(cleanNext) ? cleanNext : {});
    if (preserved) {
        mergePreservedFieldsInPlace(existing, preserved);
    }
}

/**
 * Restores `incoming` into the plain object `existing` in place (keeps the
 * object reference and the host's local secrets / bindings). Returns the
 * object to store: `existing` when it was a plain object, otherwise a fresh
 * sanitized copy of `incoming`.
 * @param {object|undefined} existing
 * @param {object} incoming
 * @param {{ preserveLocalBindings?: boolean }} [options]
 */
export function restoreObjectInPlace(existing, incoming, options = {}) {
    const holder = { value: existing };
    restoreExtensionObjectInPlace(holder, 'value', incoming, options);
    return holder.value;
}
