// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Small helpers for extensions implementing `hooks.presetPack`
// (validate / extract shareable "feature preset" payloads). Shareable packs
// must never carry API keys, connection names, endpoints, chat data, or
// executable customTools code: `deepStripSecrets` and
// `stripExecutableCustomTools` remove them recursively and record what was
// removed.

import {
    LOCAL_BINDING_KEY_RE,
    PROTOTYPE_POLLUTION_KEYS,
    SCOPED_OVERRIDE_KEYS,
    SECRET_KEY_RE,
    isPlainObject,
    isSensitiveOrScopedKey,
} from './settings-backup.js';

export { isPlainObject };

/** Unified regex view of keys removed at any depth in shareable packs. */
export const BANNED_SECRET_KEY_RE = new RegExp(
    `(?:${SECRET_KEY_RE.source})|(?:${LOCAL_BINDING_KEY_RE.source})|^(?:${[...SCOPED_OVERRIDE_KEYS].join('|')})$`,
    'i',
);

/** Portable non-credential keys (tag-filter profile name, portable prompt/LLM preset references). */
const SAFE_KEY_ALLOWLIST = new Set([
    'profileName',
    'promptPresetName',
    'llmPresetName',
    'openAIPresetName',
    'agentPromptPresetName',
    'chatCompletionPresetName',
]);

export function isBannedPackKey(key) {
    const k = String(key ?? '');
    if (SAFE_KEY_ALLOWLIST.has(k)) return false;
    return isSensitiveOrScopedKey(k, { stripLocalBindings: true });
}

export function clampInt(raw, min, max, fallback) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    let out = Math.floor(n);
    if (Number.isFinite(min)) out = Math.max(min, out);
    if (Number.isFinite(max)) out = Math.min(max, out);
    return out;
}

export function trimStr(raw, maxLen) {
    const s = String(raw ?? '').trim();
    if (!maxLen || s.length <= maxLen) return s;
    return s.slice(0, maxLen).trim();
}

export function byteLengthUtf8(text) {
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(String(text || '')).length;
    }
    return String(text || '').length * 2;
}

/**
 * Deep-copies `value`, physically dropping secret / private-endpoint / local
 * connection keys at any nesting depth and pushing dropped (non-empty) key
 * paths into `stripped`.
 * @param {any} value
 * @param {string} [path]
 * @param {string[]} [stripped]
 * @param {number} [_depth]
 * @param {WeakSet<object>} [ancestors]
 */
export function deepStripSecrets(value, path = '', stripped = [], _depth = 0, ancestors = new WeakSet()) {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'object') return value;
    if (ancestors.has(value)) return undefined;
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            const arr = [];
            for (let i = 0; i < value.length; i++) {
                const next = deepStripSecrets(value[i], `${path}[${i}]`, stripped, _depth + 1, ancestors);
                if (next !== undefined) arr.push(next);
            }
            return arr;
        }
        if (!isPlainObject(value)) return undefined;
        const out = {};
        for (const [key, val] of Object.entries(value)) {
            if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
            const nextPath = path ? `${path}.${key}` : key;
            if (isBannedPackKey(key)) {
                if (val !== '' && val !== null && val !== undefined) stripped.push(nextPath);
                continue;
            }
            const next = deepStripSecrets(val, nextPath, stripped, _depth + 1, ancestors);
            if (next !== undefined) out[key] = next;
        }
        return out;
    } finally {
        ancestors.delete(value);
    }
}

/**
 * Deep-copies `value` across arbitrary nesting depth, physically deleting every
 * property named `customTools` (e.g. `preset.customTools`,
 * `preset.spec.customTools`, `preset.subAgents[i].customTools`) and returning
 * `{ value, strippedPaths }` where `strippedPaths` lists every location that
 * carried non-empty `customTools` content.
 *
 * @param {any} value
 * @param {string} [path]
 * @returns {{ value: any, strippedPaths: string[] }}
 */
export function stripExecutableCustomTools(value, path = '') {
    const strippedPaths = [];
    const ancestors = new WeakSet();
    const hasExecutableContent = (raw) => {
        if (raw === null || raw === undefined || raw === '') return false;
        if (Array.isArray(raw)) return raw.length > 0;
        if (isPlainObject(raw)) return Object.keys(raw).length > 0;
        return true;
    };
    const visit = (cur, curPath) => {
        if (cur === null || cur === undefined || typeof cur !== 'object') return cur;
        if (ancestors.has(cur)) return undefined;
        ancestors.add(cur);
        try {
            if (Array.isArray(cur)) {
                const arr = [];
                for (let i = 0; i < cur.length; i++) {
                    const next = visit(cur[i], `${curPath}[${i}]`);
                    if (next !== undefined) arr.push(next);
                }
                return arr;
            }
            if (!isPlainObject(cur)) return cur;
            const out = {};
            for (const [key, val] of Object.entries(cur)) {
                if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
                const nextPath = curPath ? `${curPath}.${key}` : key;
                if (key === 'customTools') {
                    if (hasExecutableContent(val)) strippedPaths.push(nextPath);
                    continue;
                }
                const next = visit(val, nextPath);
                if (next !== undefined) out[key] = next;
            }
            return out;
        } finally {
            ancestors.delete(cur);
        }
    };
    return {
        value: visit(value, path),
        strippedPaths,
    };
}

/** URL-safe slug used for ids of imported entries. */
export function slugifyId(text, fallback = 'pack') {
    const cleaned = String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9一-龥_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32);
    return cleaned || fallback;
}
