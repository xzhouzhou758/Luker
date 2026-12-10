// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ============================================================================
// Luker Shareable Preset Pack Protocol & Strict Validator (v1)
// ============================================================================
//
// Contract:
//   - Format identifier: format = "luker-preset-pack", schemaVersion = 1
//   - Supported kinds: "bundle" (full setup) + per-module kinds declared via
//     each extension's `registerSettings({ hooks: { presetPack } })`.
//   - Zero-secret & zero-code-execution boundary: allowlist validation +
//     recursive secret/binding stripping + recursive `customTools` stripping.

import {
    buildFeaturePresetsMapSync,
    hydrateFeaturePresetsFromContext,
    installBundledFeaturePresets,
    isApplicableFeaturePresetRef,
    validateFeaturePresetsMap,
} from './feature-preset-bundle.js';
import { i18n, i18nFormat, listSeparator } from '../i18n.js';
import { saveSettingsChecked } from '../../../lens-shared/model/patch.js';
import { createPresetRefCollector, remapPresetRef, sanitizeFeaturePresetRef } from '../../../lens-shared/model/preset-refs.js';
import { byteLengthUtf8, isPlainObject, slugifyId, stripExecutableCustomTools } from '../../../lens-shared/model/pack-utils.js';
import { exceedsMaxDepth, hasPrototypePollution } from '../../../lens-shared/model/settings-backup.js';
import { readMaster, resolveText, writeMaster } from '../../../lens-shared/settings-schema/core.js';
import { defaultRegistry } from '../registry.js';

export const PRESET_PACK_FORMAT = 'luker-preset-pack';
export const PRESET_PACK_SCHEMA_VERSION = 1;

function packDefs(registry = null) {
    return (registry || defaultRegistry).getSettingsDefs({ withHook: 'presetPack' });
}

function packDefOf(kind, registry = null) {
    return packDefs(registry).find(def => def.hooks.presetPack.kind === kind) || null;
}

/** Available single-module preset pack kinds. */
export function listModulePackKinds(registry = null) {
    return packDefs(registry).map(def => def.hooks.presetPack.kind);
}

/** Whether each single-module preset pack kind is currently active (for export defaults). */
export function listModulePackFeatures(registry = null) {
    return packDefs(registry).map(def => ({ kind: def.hooks.presetPack.kind, enabled: readFeature(def) }));
}

/** All supported preset pack kinds ("bundle" + registered module kinds). */
export function listPresetPackKinds(registry = null) {
    return ['bundle', ...listModulePackKinds(registry)];
}

/** Display label of a preset pack kind. */
export function presetPackKindLabel(kind, registry = null) {
    if (kind === 'bundle') return i18n('Full bundle');
    const def = packDefOf(kind, registry);
    return def ? resolveText(def.hooks.presetPack.label || def.quickTiers?.label || def.title) : String(kind || '');
}

export const PRESET_PACK_LIMITS = Object.freeze({
    // 2 MiB JSON upload budget protecting browser localStorage / extensionSettings persistence.
    maxFileBytes: 2 * 1024 * 1024,
});

const CUSTOM_PACKS_CHANGED_EVENT = 'luker:preset-packs-changed';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function generatePackId(kind, name) {
    const rand = Math.random().toString(36).slice(2, 7);
    const ts = Date.now().toString(36);
    const slug = slugifyId(name, kind || 'pack').replace(/[^\w-]/g, '').slice(0, 14) || kind || 'pack';
    return `${kind}-${slug}-${ts}${rand}`;
}

function ensureObj(parent, key) {
    if (!parent[key] || typeof parent[key] !== 'object' || Array.isArray(parent[key])) {
        parent[key] = {};
    }
    return parent[key];
}

function resolveCtx(ctx = null) {
    return ctx || globalThis.Luker?.getContext?.() || null;
}

// ---------------------------------------------------------------------------
// Meta & Module Payload Allowlist Validators
// ---------------------------------------------------------------------------

function normalizeMeta(rawMeta, kind, errors) {
    if (!isPlainObject(rawMeta)) {
        errors.push({ code: 'invalid_meta', path: 'meta', message: i18n('Missing preset metadata ("meta" must be an object).') });
        return null;
    }
    const name = String(rawMeta.name ?? '').trim();
    if (!name) {
        errors.push({ code: 'missing_name', path: 'meta.name', message: i18n('Missing preset name ("meta.name" cannot be empty).') });
        return null;
    }
    const idRaw = String(rawMeta.id ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const id = idRaw || generatePackId(kind, name);
    const author = String(rawMeta.author ?? '').trim();
    const description = String(rawMeta.description ?? '').trim();

    const tags = [];
    const seenTag = new Set();
    if (Array.isArray(rawMeta.tags)) {
        for (const item of rawMeta.tags) {
            const t = String(item ?? '').trim();
            if (!t) continue;
            const k = t.toLowerCase();
            if (seenTag.has(k)) continue;
            seenTag.add(k);
            tags.push(t);
        }
    }

    let createdAt = String(rawMeta.createdAt ?? '').trim();
    if (!createdAt || Number.isNaN(Date.parse(createdAt))) {
        createdAt = new Date().toISOString();
    }

    return { id, name, author, description, tags, createdAt };
}

function validateModulePayload(kind, raw, path, errors, warnings, stripped, registry) {
    const def = packDefOf(kind, registry);
    if (!def) {
        errors.push({
            code: 'unknown_kind',
            path,
            message: i18nFormat('The extension for "${0}" is not installed or enabled, so this preset cannot be imported.', kind),
        });
        return null;
    }
    try {
        const out = def.hooks.presetPack.validate(raw, { path, errors, warnings, stripped });
        return out && errors.length === 0 ? out : null;
    } catch (err) {
        errors.push({ code: 'invalid_payload', path, message: String(err?.message || err) });
        return null;
    }
}

function validateBundlePayload(raw, path, errors, warnings, stripped, registry) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: i18n('Full preset bundle payload must be an object.') });
        return null;
    }
    if (!isPlainObject(raw.modules)) {
        errors.push({ code: 'missing_modules', path: `${path}.modules`, message: i18n('Full preset bundle is missing the "modules" field.') });
        return null;
    }
    const kinds = listModulePackKinds(registry);
    const modules = {};
    for (const [modKind, modRaw] of Object.entries(raw.modules)) {
        if (modRaw === undefined || modRaw === null) continue;
        if (!kinds.includes(modKind)) {
            warnings.push(i18nFormat('Skipped "${0}" section: the corresponding extension is not installed or enabled.', modKind));
            continue;
        }
        const validated = validateModulePayload(modKind, modRaw, `${path}.modules.${modKind}`, errors, warnings, stripped, registry);
        if (!validated) return null;
        modules[modKind] = validated;
    }
    const features = {};
    if (isPlainObject(raw.features)) {
        for (const modKind of kinds) {
            if (typeof raw.features[modKind] === 'boolean') {
                features[modKind] = raw.features[modKind];
            }
        }
    }
    if (Object.keys(modules).length === 0 && Object.keys(features).length === 0) {
        errors.push({
            code: 'empty_bundle',
            path: `${path}.modules`,
            message: i18n('Full preset bundle must include at least one module configuration or feature switch.'),
        });
        return null;
    }
    const out = { features, modules };
    const auxPreset = sanitizeFeaturePresetRef(raw.auxiliaryPreset);
    if (auxPreset) out.auxiliaryPreset = auxPreset;
    const wbPreset = sanitizeFeaturePresetRef(raw.workbenchPreset);
    if (wbPreset) out.workbenchPreset = wbPreset;
    return out;
}

/** Generates a human-readable summary for the import preview dialog. */
export function summarizePresetPack(pack, registry = null) {
    const items = [];
    const describe = (kind, payload) => {
        const def = packDefOf(kind, registry);
        if (!def) return presetPackKindLabel(kind, registry);
        try {
            return resolveText(() => def.hooks.presetPack.describe(payload)) || presetPackKindLabel(kind, registry);
        } catch {
            return presetPackKindLabel(kind, registry);
        }
    };
    if (pack.kind === 'bundle') {
        const mods = pack.payload?.modules || {};
        const feats = pack.payload?.features || {};
        for (const kind of listModulePackKinds(registry)) {
            if (mods[kind]) items.push({ kind, text: describe(kind, mods[kind]) });
            else if (typeof feats[kind] === 'boolean') {
                const label = presetPackKindLabel(kind, registry);
                items.push({
                    kind,
                    text: feats[kind]
                        ? i18nFormat('Enable ${0}', label)
                        : i18nFormat('Disable ${0}', label),
                });
            }
        }
    } else {
        items.push({ kind: pack.kind, text: describe(pack.kind, pack.payload) });
    }

    const fpNames = isPlainObject(pack.featurePresets) ? Object.keys(pack.featurePresets) : [];
    if (fpNames.length > 0) {
        const sep = listSeparator();
        const headNames = fpNames.slice(0, 3).join(sep);
        const preview = fpNames.length > 3
            ? i18nFormat('${0} and ${1} total', headNames, fpNames.length)
            : headNames;
        items.push({
            kind: 'feature-presets',
            text: i18nFormat('Includes ${0} feature preset(s): ${1} (saved to library only, main chat preset unchanged)', fpNames.length, preview),
        });
    }

    return {
        includedKinds: items.map(it => it.kind),
        items,
    };
}

/**
 * Validates and normalizes a preset pack (accepts JSON string or parsed object).
 *
 * @param {string | object} rawInput
 * @param {{ expectedKind?: string | null, registry?: object | null }} [options]
 */
export function validatePresetPack(rawInput, { expectedKind = null, registry = null } = {}) {
    const errors = [];
    const warnings = [];
    const strippedSecretKeys = [];

    let obj = rawInput;
    if (typeof rawInput === 'string') {
        const bytes = byteLengthUtf8(rawInput);
        if (bytes === 0) {
            return {
                ok: false,
                errors: [{ code: 'empty_input', path: '$', message: i18n('File is empty — choose a valid Luker preset JSON file.') }],
            };
        }
        if (bytes > PRESET_PACK_LIMITS.maxFileBytes) {
            return {
                ok: false,
                errors: [{
                    code: 'file_too_large',
                    path: '$',
                    message: i18nFormat(
                        'File exceeds the ${0} KB limit — make sure you selected a preset pack rather than a chat log.',
                        Math.round(PRESET_PACK_LIMITS.maxFileBytes / 1024),
                    ),
                }],
            };
        }
        try {
            obj = JSON.parse(rawInput);
        } catch (err) {
            return {
                ok: false,
                errors: [{
                    code: 'invalid_json',
                    path: '$',
                    message: i18nFormat('Invalid JSON: ${0}', String(err?.message || err)),
                }],
            };
        }
    }

    if (!isPlainObject(obj)) {
        return { ok: false, errors: [{ code: 'invalid_root', path: '$', message: i18n('Preset pack root must be a JSON object.') }] };
    }
    if (hasPrototypePollution(obj)) {
        return {
            ok: false,
            errors: [{
                code: 'prototype_pollution',
                path: '$',
                message: i18n('Unsafe prototype keys (__proto__/constructor/prototype) detected — import rejected.'),
            }],
        };
    }
    if (exceedsMaxDepth(obj)) {
        return {
            ok: false,
            errors: [{
                code: 'max_depth_exceeded',
                path: '$',
                message: i18n('Preset pack JSON exceeds maximum nesting depth — import rejected.'),
            }],
        };
    }

    if (obj.format !== PRESET_PACK_FORMAT) {
        return {
            ok: false,
            errors: [{
                code: 'invalid_format',
                path: 'format',
                message: i18nFormat('Format mismatch: expected format "${0}".', PRESET_PACK_FORMAT),
            }],
        };
    }

    if (obj.schemaVersion !== PRESET_PACK_SCHEMA_VERSION) {
        return {
            ok: false,
            errors: [{
                code: 'unsupported_version',
                path: 'schemaVersion',
                message: i18nFormat(
                    'Unsupported preset schema version (supported: v${0}, file: ${1}).',
                    PRESET_PACK_SCHEMA_VERSION,
                    String(obj.schemaVersion),
                ),
            }],
        };
    }

    const kind = String(obj.kind || '').trim().toLowerCase();
    const allKinds = listPresetPackKinds(registry);
    if (!allKinds.includes(kind)) {
        return {
            ok: false,
            errors: [{
                code: 'invalid_kind',
                path: 'kind',
                message: i18nFormat('Unknown preset kind: ${0}', String(obj.kind || i18n('(empty)'))),
            }],
        };
    }

    const meta = normalizeMeta(obj.meta, kind, errors);
    if (!meta || errors.length > 0) {
        return { ok: false, errors };
    }

    let payload = null;
    if (kind === 'bundle') {
        payload = validateBundlePayload(obj.payload, 'payload', errors, warnings, strippedSecretKeys, registry);
    } else {
        payload = validateModulePayload(kind, obj.payload, 'payload', errors, warnings, strippedSecretKeys, registry);
    }
    if (!payload || errors.length > 0) {
        return { ok: false, errors };
    }

    // Defense-in-depth: guarantee zero executable customTools survive at any depth
    const strippedExec = stripExecutableCustomTools(payload, 'payload');
    payload = strippedExec.value;
    const strippedCustomTools = [...strippedExec.strippedPaths];

    let featurePresets = null;
    if (obj.featurePresets !== undefined && obj.featurePresets !== null) {
        const fpCheck = validateFeaturePresetsMap(obj.featurePresets);
        if (!fpCheck.ok) {
            return {
                ok: false,
                errors: [{
                    code: 'invalid_feature_presets',
                    path: 'featurePresets',
                    message: fpCheck.error || i18n('Bundled feature presets data is invalid.'),
                }],
            };
        }
        if (Array.isArray(fpCheck.strippedSecretKeys)) {
            for (const p of fpCheck.strippedSecretKeys) {
                if (!strippedSecretKeys.includes(p)) strippedSecretKeys.push(p);
            }
        }
        if (Array.isArray(fpCheck.strippedCustomTools)) {
            for (const p of fpCheck.strippedCustomTools) {
                if (!strippedCustomTools.includes(p)) strippedCustomTools.push(p);
            }
        }
        if (fpCheck.count > 0) {
            featurePresets = fpCheck.map;
        }
    }

    if (strippedCustomTools.length > 0) {
        warnings.push(i18nFormat(
            'Stripped executable customTools from ${0} location(s) for safety: ${1}',
            strippedCustomTools.length,
            strippedCustomTools.join(', '),
        ));
    }

    let finalPack = {
        format: PRESET_PACK_FORMAT,
        schemaVersion: PRESET_PACK_SCHEMA_VERSION,
        kind,
        meta,
        payload,
        ...(featurePresets ? { featurePresets } : {}),
    };
    let extractedFromBundle = false;
    let routedFromSingleKind = false;

    if (expectedKind && allKinds.includes(expectedKind) && expectedKind !== kind) {
        if (expectedKind === 'bundle') {
            routedFromSingleKind = true;
        } else if (kind === 'bundle' && payload.modules?.[expectedKind]) {
            const singlePayload = payload.modules[expectedKind];
            const singleFeaturePresets = filterFeaturePresetsForSingleModule(expectedKind, singlePayload, featurePresets, registry);
            finalPack = {
                format: PRESET_PACK_FORMAT,
                schemaVersion: PRESET_PACK_SCHEMA_VERSION,
                kind: expectedKind,
                meta: {
                    ...meta,
                    id: generatePackId(expectedKind, meta.name),
                },
                payload: singlePayload,
                ...(singleFeaturePresets ? { featurePresets: singleFeaturePresets } : {}),
            };
            extractedFromBundle = true;
        } else {
            return {
                ok: false,
                errors: [{
                    code: 'kind_mismatch',
                    path: 'kind',
                    message: i18nFormat(
                        'This is a "${0}" preset pack and does not contain "${1}" settings — import it from the matching workspace or Simple Home.',
                        presetPackKindLabel(kind, registry),
                        presetPackKindLabel(expectedKind, registry),
                    ),
                }],
            };
        }
    }

    if (strippedSecretKeys.length > 0) {
        warnings.push(i18nFormat(
            'Automatically stripped ${0} sensitive or local connection field(s) (your local API connections will not be changed).',
            strippedSecretKeys.length,
        ));
    }

    return {
        ok: true,
        pack: finalPack,
        summary: summarizePresetPack(finalPack, registry),
        warnings,
        strippedSecretKeys,
        strippedCustomTools,
        extractedFromBundle,
        routedFromSingleKind,
    };
}

// ---------------------------------------------------------------------------
// Extracting & building shareable preset packs from live context
// ---------------------------------------------------------------------------

function modulePresetRefs(kind, payload, registry) {
    const def = packDefOf(kind, registry);
    if (!def || !isPlainObject(payload)) return [];
    const list = [];
    const add = createPresetRefCollector(list);
    if (typeof def.hooks.presetPack.presetRefs === 'function') {
        try {
            for (const name of def.hooks.presetPack.presetRefs(payload) || []) add(name);
        } catch { /* ignore */ }
    }
    return list;
}

function filterFeaturePresetsForSingleModule(modKind, modPayload, featurePresets, registry) {
    if (!isPlainObject(featurePresets)) return null;
    const needed = new Set(modulePresetRefs(modKind, modPayload, registry).map(r => r.toLowerCase()));
    if (needed.size === 0) return null;
    const filtered = {};
    for (const [k, v] of Object.entries(featurePresets)) {
        if (needed.has(k.toLowerCase())) filtered[k] = v;
    }
    return Object.keys(filtered).length > 0 ? filtered : null;
}

function collectPackFeaturePresetRefs(safeKind, payload, registry) {
    const refs = [];
    const add = createPresetRefCollector(refs);
    if (safeKind === 'bundle') {
        add(payload?.auxiliaryPreset);
        add(payload?.workbenchPreset);
        for (const [mk, mp] of Object.entries(payload?.modules || {})) {
            for (const r of modulePresetRefs(mk, mp, registry)) add(r);
        }
    } else {
        for (const r of modulePresetRefs(safeKind, payload, registry)) add(r);
    }
    return refs;
}

function extractModule(kind, stripped, registry) {
    const def = packDefOf(kind, registry);
    if (!def) return null;
    return def.hooks.presetPack.extract(def.store, { stripped });
}

function readFeature(def) {
    if (typeof def.hooks.presetPack.readFeature === 'function') return Boolean(def.hooks.presetPack.readFeature(def.store));
    return Boolean(readMaster(def));
}

function auxiliaryPresetOf(ctx) {
    try {
        return ctx?.getExtensionApi?.('connection-manager')?.getState?.()?.auxiliaryPreset || '';
    } catch {
        return '';
    }
}

function buildPayload(liveCtx, safeKind, includeModules, stripped, registry) {
    if (safeKind !== 'bundle') return extractModule(safeKind, stripped, registry);
    const kinds = listModulePackKinds(registry);
    const picked = Array.isArray(includeModules) && includeModules.length
        ? includeModules.filter(k => kinds.includes(k))
        : kinds;
    const modules = {};
    const features = {};
    for (const modKind of picked) {
        const def = packDefOf(modKind, registry);
        modules[modKind] = def.hooks.presetPack.extract(def.store, { stripped });
        features[modKind] = readFeature(def);
    }
    const payload = { features, modules };
    const auxRef = sanitizeFeaturePresetRef(auxiliaryPresetOf(liveCtx));
    if (auxRef) payload.auxiliaryPreset = auxRef;
    const wbRef = sanitizeFeaturePresetRef(liveCtx.extensionSettings?.workbench?.ai?.default?.preset);
    if (wbRef) payload.workbenchPreset = wbRef;
    return payload;
}

/** Lists custom OpenAI feature preset names referenced by the current export selection. */
export function listReferencedFeaturePresetsForExport(ctx, { kind = 'bundle', includeModules = null, registry = null } = {}) {
    const liveCtx = resolveCtx(ctx) || { extensionSettings: {} };
    const safeKind = listPresetPackKinds(registry).includes(kind) ? kind : 'bundle';
    const payload = buildPayload(liveCtx, safeKind, includeModules, [], registry);
    return collectPackFeaturePresetRefs(safeKind, payload, registry);
}

/**
 * Builds a sanitized v1 preset pack synchronously from the current Luker context.
 *
 * @param {object | null} ctx
 * @param {{
 *   kind: 'bundle'|'memory'|'orchestrator'|'search'|'image',
 *   meta: { name: string, author?: string, description?: string, tags?: string[], id?: string },
 *   includeModules?: string[] | null,
 *   preloadedFeaturePresets?: Record<string, object> | null,
 *   registry?: object | null,
 * }} options
 */
export function buildPresetPackFromContext(ctx, {
    kind = 'bundle',
    meta = {},
    includeModules = null,
    preloadedFeaturePresets = null,
    registry = null,
} = {}) {
    const liveCtx = resolveCtx(ctx) || { extensionSettings: {} };
    const safeKind = listPresetPackKinds(registry).includes(kind) ? kind : 'bundle';
    const stripped = [];
    const safeName = String(meta.name ?? '').trim() || i18n('Untitled preset');
    const safeMeta = {
        id: String(meta.id ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || generatePackId(safeKind, safeName),
        name: safeName,
        author: String(meta.author ?? '').trim(),
        description: String(meta.description ?? '').trim(),
        tags: Array.isArray(meta.tags)
            ? meta.tags.map(t => String(t ?? '').trim()).filter(Boolean)
            : [],
        createdAt: new Date().toISOString(),
    };

    const rawPayload = buildPayload(liveCtx, safeKind, includeModules, stripped, registry);
    const payload = stripExecutableCustomTools(rawPayload, 'payload').value;

    const referencedNames = collectPackFeaturePresetRefs(safeKind, payload, registry);
    const bundledFeaturePresets = buildFeaturePresetsMapSync(liveCtx, referencedNames, preloadedFeaturePresets);

    const candidate = {
        format: PRESET_PACK_FORMAT,
        schemaVersion: PRESET_PACK_SCHEMA_VERSION,
        kind: safeKind,
        meta: safeMeta,
        payload,
        ...(Object.keys(bundledFeaturePresets).length > 0 ? { featurePresets: bundledFeaturePresets } : {}),
    };
    const checked = validatePresetPack(candidate, { expectedKind: safeKind, registry });
    if (!checked.ok) {
        throw new Error(checked.errors[0]?.message || i18n('Preset pack build validation failed.'));
    }
    return checked.pack;
}

/** Hydrates referenced custom OpenAI feature presets on demand and builds a sanitized v1 preset pack. */
export async function buildPresetPackFromContextAsync(ctx, options = {}) {
    const liveCtx = resolveCtx(ctx) || { extensionSettings: {} };
    const names = listReferencedFeaturePresetsForExport(liveCtx, options);
    const preloadedFeaturePresets = names.length > 0
        ? await hydrateFeaturePresetsFromContext(liveCtx, names)
        : null;
    return buildPresetPackFromContext(liveCtx, {
        ...options,
        preloadedFeaturePresets,
    });
}

// ---------------------------------------------------------------------------
// Applying validated preset packs to the host context
// ---------------------------------------------------------------------------

async function applyModulePayload(liveCtx, kind, payload, meta, nameMap, registry) {
    const def = packDefOf(kind, registry);
    if (!def) return;
    const result = await def.hooks.presetPack.apply(def.store, payload, {
        meta,
        remapPresetRef: (name) => remapPresetRef(name, nameMap),
        isApplicablePresetRef: (name) => isApplicableFeaturePresetRef(liveCtx, name),
    });
    if (result && typeof result.functionCalling === 'boolean' && liveCtx.chatCompletionSettings) {
        liveCtx.chatCompletionSettings.function_calling = result.functionCalling;
        const box = typeof document !== 'undefined' ? document.getElementById('openai_function_calling') : null;
        if (box && box.type === 'checkbox' && box.checked !== result.functionCalling) {
            box.checked = result.functionCalling;
            box.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
}

async function applyFeatureFlag(kind, enabled, registry) {
    const def = packDefOf(kind, registry);
    if (!def) return;
    if (typeof def.hooks.presetPack.writeFeature === 'function') await def.hooks.presetPack.writeFeature(def.store, enabled);
    else await writeMaster(def, enabled);
}

/**
 * Applies a validated preset pack to the active Luker host context.
 *
 * @param {object | null} ctx
 * @param {object} pack
 * @param {{ registry?: object | null }} [options]
 */
export async function applyPresetPackToContext(ctx, pack, { registry = null } = {}) {
    const liveCtx = resolveCtx(ctx);
    if (!liveCtx || typeof liveCtx !== 'object') {
        throw new Error(i18n('Luker context is unavailable'));
    }
    const checked = validatePresetPack(pack, { registry });
    if (!checked.ok) {
        throw new Error(checked.errors[0]?.message || i18n('Preset validation failed'));
    }
    const valid = checked.pack;
    const presetInstall = await installBundledFeaturePresets(liveCtx, valid.featurePresets);
    const nameMap = presetInstall.nameMap;
    if (valid.kind === 'bundle') {
        const mods = valid.payload.modules || {};
        const feats = valid.payload.features || {};
        for (const kind of listModulePackKinds(registry)) {
            if (mods[kind]) {
                await applyModulePayload(liveCtx, kind, mods[kind], valid.meta, nameMap, registry);
                if (typeof feats[kind] === 'boolean') await applyFeatureFlag(kind, feats[kind], registry);
            } else if (typeof feats[kind] === 'boolean') {
                await applyFeatureFlag(kind, feats[kind], registry);
            }
        }

        if (valid.payload.auxiliaryPreset) {
            const mappedAux = remapPresetRef(valid.payload.auxiliaryPreset, nameMap);
            const cmApi = liveCtx.getExtensionApi?.('connection-manager');
            if (isApplicableFeaturePresetRef(liveCtx, mappedAux) && typeof cmApi?.setAuxiliaryConfig === 'function') {
                await cmApi.setAuxiliaryConfig({ presetName: mappedAux });
            }
        }
        if (valid.payload.workbenchPreset) {
            const mappedWb = remapPresetRef(valid.payload.workbenchPreset, nameMap);
            if (isApplicableFeaturePresetRef(liveCtx, mappedWb)) {
                const ext = liveCtx.extensionSettings || (liveCtx.extensionSettings = {});
                const wb = isPlainObject(ext.workbench) ? ext.workbench : (ext.workbench = {});
                const ai = isPlainObject(wb.ai) ? wb.ai : (wb.ai = {});
                const def = isPlainObject(ai.default) ? ai.default : (ai.default = {});
                def.preset = mappedWb;
            }
        }
    } else {
        await applyModulePayload(liveCtx, valid.kind, valid.payload, valid.meta, nameMap, registry);
    }

    setActiveCustomPackId(liveCtx, valid.kind, valid.meta.id, { silent: true });

    if (typeof liveCtx.saveSettings === 'function') {
        await saveSettingsChecked(liveCtx);
    } else {
        liveCtx.saveSettingsDebounced?.();
    }

    try {
        if (liveCtx.eventSource && liveCtx.eventTypes?.SETTINGS_UPDATED) {
            liveCtx.eventSource.emit?.(liveCtx.eventTypes.SETTINGS_UPDATED);
        }
    } catch { /* ignore event errors */ }

    (registry || defaultRegistry).notify?.();
    dispatchCustomPacksChanged();
    return valid;
}

// ---------------------------------------------------------------------------
// Custom preset pack persistence (`extensionSettings.workbench.customPacks`)
// ---------------------------------------------------------------------------

function dispatchCustomPacksChanged() {
    try {
        globalThis.dispatchEvent?.(new CustomEvent(CUSTOM_PACKS_CHANGED_EVENT));
    } catch { /* ignore */ }
}

export const PRESET_PACKS_CHANGED_EVENT = CUSTOM_PACKS_CHANGED_EVENT;

/** Lists saved custom preset packs (optionally filtered by `kind`). */
export function listCustomPresetPacks(ctx, kind = null) {
    const liveCtx = resolveCtx(ctx);
    const list = liveCtx?.extensionSettings?.workbench?.customPacks;
    if (!Array.isArray(list)) return [];
    const safe = list.filter(item => isPlainObject(item) && item.format === PRESET_PACK_FORMAT && isPlainObject(item.meta));
    return kind ? safe.filter(item => item.kind === kind) : safe;
}

/** Prepends or updates a validated custom preset pack without silently evicting older saved packs. */
export function saveCustomPresetPack(ctx, pack, { registry = null } = {}) {
    const liveCtx = resolveCtx(ctx);
    if (!liveCtx || typeof liveCtx !== 'object') {
        throw new Error(i18n('Luker context is unavailable'));
    }
    const checked = validatePresetPack(pack, { registry });
    if (!checked.ok) {
        throw new Error(checked.errors[0]?.message || i18n('Preset validation failed'));
    }
    const valid = checked.pack;
    const ext = ensureObj(liveCtx, 'extensionSettings');
    const wb = ensureObj(ext, 'workbench');
    const prev = Array.isArray(wb.customPacks) ? wb.customPacks.filter(item => item?.meta?.id !== valid.meta.id) : [];
    wb.customPacks = [valid, ...prev];
    liveCtx.saveSettingsDebounced?.();
    defaultRegistry.notify();
    dispatchCustomPacksChanged();
    return valid;
}

/** Deletes a saved custom preset pack by ID (never touches built-in bundles). */
export function deleteCustomPresetPack(ctx, packId) {
    const liveCtx = resolveCtx(ctx);
    const id = String(packId || '').trim();
    if (!liveCtx || !id) return false;
    const wb = liveCtx.extensionSettings?.workbench;
    if (!wb || !Array.isArray(wb.customPacks)) return false;
    const before = wb.customPacks.length;
    wb.customPacks = wb.customPacks.filter(item => item?.meta?.id !== id);
    if (wb.customPacks.length === before) return false;
    if (isPlainObject(wb.activeCustomPacks)) {
        for (const [k, v] of Object.entries(wb.activeCustomPacks)) {
            if (v === id) delete wb.activeCustomPacks[k];
        }
    }
    liveCtx.saveSettingsDebounced?.();
    defaultRegistry.notify();
    dispatchCustomPacksChanged();
    return true;
}

export function getActiveCustomPackId(ctx, kind) {
    const liveCtx = resolveCtx(ctx);
    return String(liveCtx?.extensionSettings?.workbench?.activeCustomPacks?.[kind] || '').trim();
}

export function setActiveCustomPackId(ctx, kind, packId, { silent = false } = {}) {
    const liveCtx = resolveCtx(ctx);
    if (!liveCtx || !kind) return;
    const wb = ensureObj(ensureObj(liveCtx, 'extensionSettings'), 'workbench');
    const map = ensureObj(wb, 'activeCustomPacks');
    if (packId) map[kind] = String(packId);
    else delete map[kind];
    if (!silent) {
        liveCtx.saveSettingsDebounced?.();
        dispatchCustomPacksChanged();
    }
}

/** Builds a clean download filename for an exported preset pack. */
export function buildPresetPackFilename(pack) {
    const prefix = String(presetPackKindLabel(pack?.kind) || i18n('Preset')).replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 24) || 'preset';
    const safeTitle = String(pack?.meta?.name || i18n('Untitled'))
        .replace(/[\\/:*?"<>|\s]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'untitled';
    return `luker-${prefix}-${safeTitle}.json`;
}

/** Serializes a preset pack to formatted JSON. */
export function serializePresetPack(pack) {
    return `${JSON.stringify(pack, null, 2)}\n`;
}
