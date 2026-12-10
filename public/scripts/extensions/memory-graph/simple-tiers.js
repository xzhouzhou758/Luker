// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory Graph plain-language tiers for the Workbench Simple edition
// (declared through `quickTiers` in settings-def.js), plus the
// "managed by orchestration" switch other extensions reach through the
// public `getExtensionApi('memory-graph')` API. Everything here reads and
// writes Memory Graph's own settings only.

import { getAdvancedScopeInfo, getSchemaScopeInfo, persistCharacterAdvancedOverride } from './character-overrides.js';
import { i18n, i18nFormat } from './i18n.js';
import { getDefaultNodeTypeSchema, getSettings, normalizeNodeTypeSchema, setMemorySetting } from './main.js';
import { FILTER_CHANGED_EVENT } from './lens/filter/filter-runtime.js';
import {
    MEMORY_TIER_CADENCE,
    STATUSBAR_FILTER_BLACK,
    THINK_ONLY_BLACK,
    detectMemorySchemaTemplateId,
    matchMemoryFilterPreset,
    matchMemoryStrengthPreset,
    normalizeMemoryCadenceValues,
} from './lens/simple-presets.js';

export { MEMORY_TIER_CADENCE, STATUSBAR_FILTER_BLACK };

const LENS_KEY = 'memory_lens';

const ctx = () => globalThis.Luker?.getContext?.();
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function save() {
    ctx()?.saveSettingsDebounced?.();
}

function lensSettings(create = false) {
    const ext = ctx()?.extensionSettings;
    if (!ext) return null;
    if (!isObj(ext[LENS_KEY])) {
        if (!create) return null;
        ext[LENS_KEY] = {};
    }
    return ext[LENS_KEY];
}

function dispatchFilterChanged() {
    try {
        globalThis.dispatchEvent?.(new CustomEvent(FILTER_CHANGED_EVENT));
    } catch { /* non-browser */ }
}

// ---------------------------------------------------------------------------
// Managed by orchestration (public API for the orchestrator extension)
// ---------------------------------------------------------------------------

/** Memory is explicitly managed by an orchestration director. */
export function isManagedByOrchestration(mg = getSettings()) {
    return Boolean(mg?.enabled && mg?.managedByOrchestration === true);
}

/**
 * Hands memory's automatic tasks over to an orchestration director
 * (`managed = true`), or restores the pre-managed switch snapshot on release.
 */
export function setManagedByOrchestration(managed) {
    const mg = getSettings();
    if (managed) {
        if (!mg.managedByOrchestration) {
            mg.preOrchestrationSnapshot = {
                enabled: Boolean(mg.enabled),
                autoExtractionEnabled: mg.autoExtractionEnabled !== false,
                autoCompressionEnabled: mg.autoCompressionEnabled !== false,
                recallEnabled: mg.recallEnabled !== false,
            };
        }
        mg.managedByOrchestration = true;
        if (!mg.enabled) setMemorySetting('enabled', true);
        setMemorySetting('autoExtractionEnabled', false);
        setMemorySetting('autoCompressionEnabled', false);
        setMemorySetting('recallEnabled', false);
        save();
        return;
    }
    if (!mg.managedByOrchestration) {
        return;
    }
    const snap = isObj(mg.preOrchestrationSnapshot) ? mg.preOrchestrationSnapshot : null;
    delete mg.managedByOrchestration;
    delete mg.preOrchestrationSnapshot;
    setMemorySetting('autoExtractionEnabled', snap ? Boolean(snap.autoExtractionEnabled) : true);
    setMemorySetting('autoCompressionEnabled', snap ? Boolean(snap.autoCompressionEnabled) : true);
    setMemorySetting('recallEnabled', snap ? Boolean(snap.recallEnabled) : true);
    if (snap && typeof snap.enabled === 'boolean' && Boolean(mg.enabled) !== snap.enabled) {
        setMemorySetting('enabled', snap.enabled);
    }
    save();
}

// ---------------------------------------------------------------------------
// Tag filter mode
// ---------------------------------------------------------------------------

/** 'think-and-ui' (status bars too), 'think-only', 'off', or 'custom'. */
export function detectFilterMode() {
    const raw = lensSettings()?.tagFilter;
    if (!isObj(raw)) return 'think-only';
    return matchMemoryFilterPreset(raw) || 'custom';
}

/** Writes the tag filter mode (keeps other profiles and the mirror flag). */
export function applyFilterMode(mode = 'think-only') {
    const lens = lensSettings(true);
    if (!lens) return;
    const raw = lens.tagFilter;
    if (!isObj(raw) || !Array.isArray(raw.presets) || raw.presets.length === 0) {
        lens.tagFilter = {
            enabled: mode !== 'off',
            active: 'default',
            presets: [{
                id: 'default',
                name: i18n('Default'),
                black: mode === 'think-and-ui' ? STATUSBAR_FILTER_BLACK : THINK_ONLY_BLACK,
                white: '',
            }],
            mirrorPrompt: true,
        };
    } else if (mode === 'off') {
        raw.enabled = false;
    } else {
        raw.enabled = true;
        const cur = raw.presets.find(p => p && p.id === raw.active) || raw.presets[0];
        if (cur) {
            cur.black = mode === 'think-and-ui' ? STATUSBAR_FILTER_BLACK : THINK_ONLY_BLACK;
            cur.white = '';
        }
        if (raw.mirrorPrompt === undefined) raw.mirrorPrompt = true;
    }
    save();
    dispatchFilterChanged();
}

/** Resets the status-bar filter written by a Simple-edition setup (never a hand-edited one). */
export function releaseBuiltInStatusbarFilter() {
    const raw = lensSettings()?.tagFilter;
    if (!isObj(raw)) return;
    if (matchMemoryFilterPreset(raw) === 'think-and-ui') {
        applyFilterMode('think-only');
    }
}

/** Same tag cleaning as lens/filter/tag-filter.js: Chinese tags, `</tag>` and `[time]` forms. */
export function parseExtraTagTokens(raw) {
    return String(raw || '')
        .split(/[,，\s]+/)
        .map((s) => {
            const trimmed = s.trim();
            if (!trimmed) return '';
            if (/^\[[\p{L}\p{N}_.:-]+\]$/u.test(trimmed)) return trimmed;
            return trimmed.replace(/^<\/?/, '').replace(/\/?>$/, '').trim();
        })
        .filter(s => s && (/^\[[\p{L}\p{N}_.:-]+\]$/u.test(s) || /^[\p{L}\p{N}_!:.-]+$/u.test(s)));
}

/** Adds tags to the active filter profile's ignore list (turns the filter on). */
export function appendIgnoredTags(rawTags) {
    if (detectFilterMode() === 'off' || !isObj(lensSettings()?.tagFilter)) {
        applyFilterMode('think-only');
    }
    const tf = lensSettings(true).tagFilter;
    tf.enabled = true;
    const cur = tf.presets.find(p => p && p.id === tf.active) || tf.presets[0];
    const existing = String(cur.black || '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
    const seen = new Set(existing.map(s => s.toLowerCase()));
    for (const token of parseExtraTagTokens(rawTags)) {
        if (!seen.has(token.toLowerCase())) {
            seen.add(token.toLowerCase());
            existing.push(token);
        }
    }
    cur.black = existing.join(', ');
    save();
    dispatchFilterChanged();
}

// ---------------------------------------------------------------------------
// Tiers
// ---------------------------------------------------------------------------

function cadenceOf(mg) {
    const c = normalizeMemoryCadenceValues(mg);
    return {
        updateEvery: c.updateEvery,
        batch: c.extractBatchTurns,
        exclude: c.extractExcludeRecentTurns,
        visible: c.llmVisibleRecentMessages,
    };
}

/** 'off' | 'managed' | 'light' | 'balanced' | 'fine' | '' (custom cadence). */
export function detectMemoryTier(mg = getSettings()) {
    if (!mg?.enabled) return 'off';
    if (isManagedByOrchestration(mg)) return 'managed';
    return matchMemoryStrengthPreset(mg) || '';
}

/** Keeps a per-character cadence override in step, so a tier switch is not silently shadowed. */
function syncCharacterOverride(cadence) {
    try {
        const context = ctx();
        const info = getAdvancedScopeInfo(context);
        if (info?.hasOverride && info?.hasAvatar && info?.avatar) {
            void Promise.resolve(persistCharacterAdvancedOverride(context, info.avatar, { ...(info.settings || {}), ...cadence })).catch(() => {});
        }
    } catch { /* ignore */ }
}

/** Applies one tier ('off' | 'light' | 'balanced' | 'fine' | 'managed'). */
export function applyMemoryTier(tierId) {
    const mg = getSettings();
    if (tierId === 'off') {
        const wasManaged = Boolean(mg.managedByOrchestration);
        const snap = isObj(mg.preOrchestrationSnapshot) ? mg.preOrchestrationSnapshot : null;
        delete mg.managedByOrchestration;
        delete mg.preOrchestrationSnapshot;
        setMemorySetting('enabled', false);
        if (wasManaged) {
            mg.autoExtractionEnabled = snap ? Boolean(snap.autoExtractionEnabled) : true;
            mg.autoCompressionEnabled = snap ? Boolean(snap.autoCompressionEnabled) : true;
            mg.recallEnabled = snap ? Boolean(snap.recallEnabled) : true;
        }
        save();
        return true;
    }
    if (tierId === 'managed') {
        setManagedByOrchestration(true);
        return true;
    }
    const cadence = MEMORY_TIER_CADENCE[tierId];
    if (!cadence) return false;
    delete mg.managedByOrchestration;
    delete mg.preOrchestrationSnapshot;
    Object.assign(mg, cadence);
    if (Array.isArray(mg.nodeTypeSchema) && mg.nodeTypeSchema.length === 0) delete mg.nodeTypeSchema;
    setMemorySetting('autoExtractionEnabled', true);
    setMemorySetting('autoCompressionEnabled', true);
    setMemorySetting('recallEnabled', true);
    if (!mg.enabled) setMemorySetting('enabled', true);
    if (!isObj(lensSettings()?.tagFilter)) applyFilterMode('think-only');
    syncCharacterOverride(cadence);
    save();
    return true;
}

// ---------------------------------------------------------------------------
// Plain-language status
// ---------------------------------------------------------------------------

const TEMPLATE_GENRE_LABELS = Object.freeze({
    default: 'General story',
    simple: 'Streamlined',
    romance: 'Romance & daily',
    adventure: 'Fantasy adventure',
    mystery: 'Mystery',
    life: 'Life simulation',
    custom: 'Custom structure',
});

function resolveEffectiveSchema(mg) {
    try {
        const c = ctx();
        if (c && mg === getSettings()) {
            const info = getSchemaScopeInfo(c, mg);
            if (Array.isArray(info?.schema)) return info.schema;
        }
    } catch { /* ignore */ }
    return mg?.nodeTypeSchema;
}

function genreLabel(mg) {
    const rawSchema = resolveEffectiveSchema(mg);
    const normalized = Array.isArray(rawSchema) && rawSchema.length > 0
        ? normalizeNodeTypeSchema(rawSchema)
        : null;
    const defaultSchema = normalizeNodeTypeSchema(getDefaultNodeTypeSchema() || null);
    const tplId = detectMemorySchemaTemplateId(normalized, defaultSchema);
    return i18n(TEMPLATE_GENRE_LABELS[tplId] || TEMPLATE_GENRE_LABELS.custom);
}

function strengthLabel(tier) {
    if (tier === 'light') return i18n('Light & thrifty');
    if (tier === 'balanced') return i18n('Balanced (Recommended)');
    if (tier === 'fine') return i18n('Fine tracking');
    if (tier === 'managed') return i18n('Managed by Orchestration');
    return i18n('Custom cadence');
}

/** e.g. "General story · Balanced (Recommended)"; "Not enabled" while off. */
export function describeMemoryTier(mg = getSettings()) {
    const tier = detectMemoryTier(mg);
    if (tier === 'off') return i18n('Not enabled');
    return i18nFormat('${0} · ${1}', genreLabel(mg), strengthLabel(tier));
}

/** One line for drawer / card headers: "On · every 2 turns" style. */
export function describeMemoryStatus(mg = getSettings()) {
    if (!mg?.enabled) return i18n('Off');
    if (isManagedByOrchestration(mg)) return i18n('Managed by Orchestration');
    const { updateEvery, visible } = cadenceOf(mg);
    const parts = [i18nFormat('Extract every ${0} turns', updateEvery)];
    parts.push(visible > 0 ? i18nFormat('Keep latest ${0} messages', visible) : i18n('Keep full history'));
    return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Capture / restore / self-check
// ---------------------------------------------------------------------------

const CAPTURE_FIELDS = Object.freeze([
    'enabled',
    'autoExtractionEnabled',
    'autoCompressionEnabled',
    'recallEnabled',
    'updateEvery',
    'extractBatchTurns',
    'extractExcludeRecentTurns',
    'llmVisibleRecentMessages',
    'managedByOrchestration',
    'preOrchestrationSnapshot',
]);

/** Everything the tiers write: switches, cadence and the tag filter. */
export function captureMemoryTiers() {
    const mg = getSettings();
    const out = {};
    for (const key of CAPTURE_FIELDS) out[key] = clone(mg[key]);
    out.tagFilter = clone(lensSettings()?.tagFilter);
    return out;
}

/** Writes back captured fields; `undefined` removes the field. */
export function restoreMemoryTiers(patch = {}) {
    const mg = getSettings();
    for (const [key, value] of Object.entries(patch)) {
        if (key === 'tagFilter') {
            const lens = lensSettings(value !== undefined);
            if (value === undefined) {
                if (lens) delete lens.tagFilter;
            } else {
                lens.tagFilter = clone(value);
            }
            dispatchFilterChanged();
            continue;
        }
        if (!CAPTURE_FIELDS.includes(key)) continue;
        if (['enabled', 'autoExtractionEnabled', 'autoCompressionEnabled', 'recallEnabled'].includes(key) && typeof value === 'boolean') {
            if (Boolean(mg[key]) !== value) setMemorySetting(key, value);
            else mg[key] = value;
            continue;
        }
        if (value === undefined) delete mg[key];
        else mg[key] = clone(value);
    }
    save();
}

const REQUIRED_SHAPES = Object.freeze([
    ['enabled', 'boolean'],
    ['autoExtractionEnabled', 'boolean'],
    ['autoCompressionEnabled', 'boolean'],
    ['recallEnabled', 'boolean'],
    ['updateEvery', 'number'],
    ['extractBatchTurns', 'number'],
    ['extractExcludeRecentTurns', 'number'],
    ['llmVisibleRecentMessages', 'number|string|null'],
]);

/** Self check for the Workbench: are the settings the tiers write still present with the expected types? */
export function checkMemoryTiers() {
    const mg = getSettings();
    const missing = [];
    for (const [key, spec] of REQUIRED_SHAPES) {
        const value = mg?.[key];
        const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
        if (value === undefined || !spec.split('|').includes(type)) missing.push(`memory_graph.${key}`);
    }
    return { ok: missing.length === 0, missing };
}
