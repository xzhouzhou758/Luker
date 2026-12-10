// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory Graph's Workbench integration hooks (declared in settings-def.js):
// backup sections, the shareable "memory" preset-pack payload, AI slots and
// the new-account probe. Only Memory Graph's own settings are read or
// written here; the Workbench reaches them only through these hooks.

import { getSettings, normalizeNodeTypeSchema, setMemorySetting, syncMemoryAfterExternalImport } from './main.js';
import { i18n, i18nFormat } from './i18n.js';
import { FILTER_CHANGED_EVENT } from './lens/filter/filter-runtime.js';
import { clampInt, deepStripSecrets, isPlainObject, trimStr } from '../../lens-shared/model/pack-utils.js';
import { restoreObjectInPlace, sanitizeClone } from '../../lens-shared/model/settings-backup.js';
import { createPresetRefCollector, sanitizeFeaturePresetRef } from '../../lens-shared/model/preset-refs.js';

const MEMORY_KEY = 'memory_graph';
const LENS_KEY = 'memory_lens';
const VALID_EXTRACT_MODES = new Set(['oneshot', 'crawl']);
const VALID_RECALL_METHODS = new Set(['llm', 'rag', 'hybrid']);
const MAX_NODE_TYPES = 24;
const MAX_COLUMNS_PER_TYPE = 24;
const MAX_PROMPT_LEN = 32000;

const PROMPT_KEYS = Object.freeze([
    'extractTemplate',
    'extractEdgeRules',
    'extractCrawlSystemPrompt',
    'recallRouteSystemPrompt',
    'recallFinalizeSystemPrompt',
    'ragRewriteSystemPrompt',
    'graphIterSystemPrompt',
    'configIterSystemPrompt',
]);

/** Preset-name settings and the pack `presetBindings` field each maps to. */
const PRESET_FIELDS = Object.freeze([
    ['extract', 'extractPresetName'],
    ['recall', 'recallPresetName'],
    ['ragRewrite', 'ragRewriteLlmPresetName'],
    ['request', 'requestLlmPresetName'],
]);

const ctx = () => globalThis.Luker?.getContext?.();

function extensionSettings() {
    const c = ctx();
    if (!c) return null;
    if (!isPlainObject(c.extensionSettings)) c.extensionSettings = c.extensionSettings || {};
    return c.extensionSettings;
}

function dispatchFilterChanged() {
    try {
        globalThis.dispatchEvent?.(new CustomEvent(FILTER_CHANGED_EVENT));
    } catch { /* non-browser */ }
}

// ---------------------------------------------------------------------------
// Backup sections (memory_graph + memory_lens.tagFilter)
// ---------------------------------------------------------------------------

function invalid(strict) {
    if (strict) throw new Error(i18n('Invalid backup data'));
}

export const memoryBackupHook = Object.freeze({
    sections: ['memory_graph', 'memory_lens'],
    export() {
        const out = { memory_graph: JSON.parse(JSON.stringify(getSettings() || {})) };
        const tf = extensionSettings()?.[LENS_KEY]?.tagFilter;
        if (isPlainObject(tf)) out.memory_lens = { tagFilter: JSON.parse(JSON.stringify(tf)) };
        return out;
    },
    normalize(sections, { strict = false } = {}) {
        const out = {};
        if (isPlainObject(sections.memory_graph)) {
            const block = sections.memory_graph;
            for (const key of ['enabled', 'autoExtractionEnabled', 'autoCompressionEnabled', 'recallEnabled']) {
                if (block[key] !== undefined && typeof block[key] !== 'boolean') {
                    invalid(strict);
                    delete block[key];
                }
            }
            if (block.recallMethod !== undefined) {
                if (typeof block.recallMethod !== 'string' || block.recallMethod.length > 40) {
                    invalid(strict);
                    delete block.recallMethod;
                } else if (block.recallMethod.trim().toLowerCase() === 'hybrid') {
                    block.recallMethod = 'rag';
                }
            }
            out.memory_graph = block;
        }
        if (sections.memory_lens !== undefined) {
            const ml = sections.memory_lens;
            if (!isPlainObject(ml)) {
                invalid(strict);
            } else if (ml.tagFilter !== undefined) {
                if (!isPlainObject(ml.tagFilter)) {
                    invalid(strict);
                } else {
                    const tf = ml.tagFilter;
                    if (tf.enabled !== undefined && typeof tf.enabled !== 'boolean') {
                        invalid(strict);
                        delete tf.enabled;
                    }
                    if (tf.presets !== undefined && (!Array.isArray(tf.presets) || tf.presets.length > 50)) {
                        invalid(strict);
                        delete tf.presets;
                    }
                    out.memory_lens = { tagFilter: tf };
                }
            }
        }
        return out;
    },
    import(_store, sections, { preserveLocalBindings = false } = {}) {
        const ext = extensionSettings();
        if (!ext) return;
        if (isPlainObject(sections.memory_graph)) {
            const wasEnabled = Boolean(getSettings()?.enabled);
            ext[MEMORY_KEY] = restoreObjectInPlace(ext[MEMORY_KEY], sections.memory_graph, { preserveLocalBindings });
            if (String(ext[MEMORY_KEY].recallMethod || '').trim().toLowerCase() === 'hybrid') {
                ext[MEMORY_KEY].recallMethod = 'rag';
            }
            const nowEnabled = Boolean(ext[MEMORY_KEY].enabled);
            if (wasEnabled !== nowEnabled) setMemorySetting('enabled', nowEnabled);
        }
        if (isPlainObject(sections.memory_lens?.tagFilter)) {
            ext[LENS_KEY] = isPlainObject(ext[LENS_KEY]) ? ext[LENS_KEY] : {};
            ext[LENS_KEY].tagFilter = sanitizeClone(sections.memory_lens.tagFilter) || {};
        } else if (isPlainObject(ext[LENS_KEY]?.tagFilter)) {
            delete ext[LENS_KEY].tagFilter;
        }
        dispatchFilterChanged();
        syncMemoryAfterExternalImport(ctx());
        ctx()?.saveSettingsDebounced?.();
    },
    presetRefs(sections) {
        const list = [];
        const add = createPresetRefCollector(list);
        for (const [, key] of PRESET_FIELDS) add(sections.memory_graph?.[key]);
        return list;
    },
    remapPresetRefs(sections, remap) {
        const mg = sections.memory_graph;
        if (!isPlainObject(mg)) return;
        for (const [, key] of PRESET_FIELDS) {
            if (typeof mg[key] === 'string' && mg[key].trim()) mg[key] = remap(mg[key]);
        }
    },
    summary(sections) {
        return { enabled: Boolean(sections.memory_graph?.enabled) };
    },
});

// ---------------------------------------------------------------------------
// Shareable preset pack (kind "memory")
// ---------------------------------------------------------------------------

function sanitizeNodeTypeSchema(rawSchema, path, errors, stripped) {
    if (!Array.isArray(rawSchema)) {
        errors.push({ code: 'invalid_schema', path, message: i18n('Memory graph schema must be an array.') });
        return null;
    }
    if (rawSchema.length > MAX_NODE_TYPES) {
        errors.push({
            code: 'schema_too_large',
            path,
            message: i18nFormat('Memory graph node type count exceeds the limit (max ${0}).', MAX_NODE_TYPES),
        });
        return null;
    }
    const out = [];
    const seenIds = new Set();
    for (let i = 0; i < rawSchema.length; i++) {
        const entry = rawSchema[i];
        const itemPath = `${path}[${i}]`;
        if (!isPlainObject(entry)) {
            errors.push({ code: 'invalid_schema_item', path: itemPath, message: i18n('Memory graph node type entry must be an object.') });
            return null;
        }
        const id = trimStr(entry.id, 48);
        if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
            errors.push({
                code: 'invalid_schema_id',
                path: `${itemPath}.id`,
                message: i18nFormat('Invalid node type ID: ${0}', id || i18n('(empty)')),
            });
            return null;
        }
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const cleanEntry = deepStripSecrets(entry, itemPath, stripped);
        cleanEntry.id = id;
        if (Array.isArray(cleanEntry.columns) && cleanEntry.columns.length > MAX_COLUMNS_PER_TYPE) {
            errors.push({
                code: 'too_many_columns',
                path: `${itemPath}.columns`,
                message: i18nFormat('Node type "${0}" exceeds the column limit (max ${1} columns).', id, MAX_COLUMNS_PER_TYPE),
            });
            return null;
        }
        out.push(cleanEntry);
    }
    return out;
}

function validateMemoryPayload(raw, { path, errors, warnings, stripped }) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: i18n('Memory graph preset payload must be an object.') });
        return null;
    }
    deepStripSecrets(raw, path, stripped);
    const out = {};
    for (const key of ['enabled', 'autoExtractionEnabled', 'autoCompressionEnabled', 'recallEnabled']) {
        if (typeof raw[key] === 'boolean') out[key] = raw[key];
    }
    if (raw.cadence !== undefined) {
        if (!isPlainObject(raw.cadence)) {
            errors.push({ code: 'invalid_cadence', path: `${path}.cadence`, message: i18n('Memory cadence configuration must be an object.') });
            return null;
        }
        const c = raw.cadence;
        const cadence = {
            updateEvery: clampInt(c.updateEvery, 1, 50, 2),
            extractBatchTurns: clampInt(c.extractBatchTurns, 1, 50, 2),
            extractContextTurns: clampInt(c.extractContextTurns, 0, 32, 2),
            extractExcludeRecentTurns: clampInt(c.extractExcludeRecentTurns, 0, 50, 0),
            llmVisibleRecentMessages: clampInt(c.llmVisibleRecentMessages, 0, 200, 5),
        };
        if (cadence.llmVisibleRecentMessages > 0 && cadence.llmVisibleRecentMessages < (cadence.updateEvery + cadence.extractExcludeRecentTurns)) {
            warnings.push(i18n('Visible recent messages are fewer than the extraction interval — older messages may be hidden before extraction finishes.'));
        }
        out.cadence = cadence;
    }
    if (raw.extractMode !== undefined) {
        const m = String(raw.extractMode || '').trim().toLowerCase();
        if (!VALID_EXTRACT_MODES.has(m)) {
            errors.push({
                code: 'invalid_extract_mode',
                path: `${path}.extractMode`,
                message: i18nFormat('Unsupported extraction mode: ${0}', String(raw.extractMode ?? '')),
            });
            return null;
        }
        out.extractMode = m;
    }
    if (typeof raw.extractConcurrent === 'boolean') out.extractConcurrent = raw.extractConcurrent;
    if (typeof raw.extractIncludeWorldInfo === 'boolean') out.extractIncludeWorldInfo = raw.extractIncludeWorldInfo;
    if (raw.recallMethod !== undefined) {
        const rm = String(raw.recallMethod || '').trim().toLowerCase();
        if (!VALID_RECALL_METHODS.has(rm)) {
            errors.push({
                code: 'invalid_recall_method',
                path: `${path}.recallMethod`,
                message: i18nFormat('Unsupported recall method: ${0}', String(raw.recallMethod ?? '')),
            });
            return null;
        }
        out.recallMethod = rm === 'hybrid' ? 'rag' : rm;
    }
    if (typeof raw.recallIncludeWorldInfo === 'boolean') out.recallIncludeWorldInfo = raw.recallIncludeWorldInfo;
    if (raw.recallMaxIterations !== undefined) out.recallMaxIterations = clampInt(raw.recallMaxIterations, 2, 6, 3);
    if (raw.recallQueryMessages !== undefined) out.recallQueryMessages = clampInt(raw.recallQueryMessages, 0, 64, 2);
    if (raw.recallInjectPosition !== undefined) out.recallInjectPosition = clampInt(raw.recallInjectPosition, 0, 10, 1);
    if (raw.recallInjectDepth !== undefined) out.recallInjectDepth = clampInt(raw.recallInjectDepth, 0, 100, 4);
    if (raw.recallInjectRole !== undefined) out.recallInjectRole = clampInt(raw.recallInjectRole, 0, 4, 0);
    if (typeof raw.ragUseRerank === 'boolean') out.ragUseRerank = raw.ragUseRerank;
    if (typeof raw.ragUseQueryRewrite === 'boolean') out.ragUseQueryRewrite = raw.ragUseQueryRewrite;
    if (raw.vectorTopK !== undefined) out.vectorTopK = clampInt(raw.vectorTopK, 1, 100, 20);
    if (raw.hybridMaxResults !== undefined) out.hybridMaxResults = clampInt(raw.hybridMaxResults, 1, 100, 15);
    if (raw.persistentInjectionMaxSeqDistance !== undefined) {
        out.persistentInjectionMaxSeqDistance = clampInt(raw.persistentInjectionMaxSeqDistance, 0, 1000, 0);
    }
    if (raw.schema !== undefined) {
        const schema = sanitizeNodeTypeSchema(raw.schema, `${path}.schema`, errors, stripped);
        if (!schema) return null;
        out.schema = schema;
    }
    if (raw.tagFilter !== undefined) {
        if (!isPlainObject(raw.tagFilter)) {
            errors.push({ code: 'invalid_tag_filter', path: `${path}.tagFilter`, message: i18n('Tag filter configuration must be an object.') });
            return null;
        }
        out.tagFilter = {
            enabled: raw.tagFilter.enabled !== false,
            mirrorPrompt: raw.tagFilter.mirrorPrompt !== false,
            black: trimStr(raw.tagFilter.black, 1000),
            white: trimStr(raw.tagFilter.white, 1000),
            profileName: trimStr(raw.tagFilter.profileName, 40),
        };
    }
    if (raw.prompts !== undefined) {
        if (!isPlainObject(raw.prompts)) {
            errors.push({ code: 'invalid_prompts', path: `${path}.prompts`, message: i18n('Memory graph prompts must be an object.') });
            return null;
        }
        const prompts = {};
        for (const k of PROMPT_KEYS) {
            if (typeof raw.prompts[k] !== 'string') continue;
            const text = raw.prompts[k];
            if (text.length > MAX_PROMPT_LEN) {
                errors.push({
                    code: 'prompt_too_long',
                    path: `${path}.prompts.${k}`,
                    message: i18nFormat('Prompt "${0}" exceeds the maximum length.', k),
                });
                return null;
            }
            if (k === 'extractTemplate' && text.trim() && (!text.includes('{{nodes}}') || !text.includes('{{edges}}'))) {
                errors.push({
                    code: 'missing_template_markers',
                    path: `${path}.prompts.extractTemplate`,
                    message: i18n('Extraction template (extractTemplate) must keep the {{nodes}} and {{edges}} placeholders.'),
                });
                return null;
            }
            prompts[k] = text;
        }
        if (Object.keys(prompts).length > 0) out.prompts = prompts;
    }
    if (isPlainObject(raw.presetBindings)) {
        const pb = {};
        for (const [k] of PRESET_FIELDS) {
            const ref = sanitizeFeaturePresetRef(raw.presetBindings[k]);
            if (ref) pb[k] = ref;
        }
        if (Object.keys(pb).length > 0) out.presetBindings = pb;
    }
    if (Object.keys(out).length === 0) {
        errors.push({ code: 'empty_memory_payload', path, message: i18n('Memory graph preset pack contains no valid settings.') });
        return null;
    }
    return out;
}

function extractMemoryPayload(_store, { stripped = [] } = {}) {
    const mg = getSettings() || {};
    const lens = extensionSettings()?.[LENS_KEY] || {};
    const out = {
        enabled: Boolean(mg.enabled),
        autoExtractionEnabled: mg.autoExtractionEnabled !== false,
        autoCompressionEnabled: mg.autoCompressionEnabled !== false,
        recallEnabled: mg.recallEnabled !== false,
        cadence: {
            updateEvery: clampInt(mg.updateEvery, 1, 50, 2),
            extractBatchTurns: clampInt(mg.extractBatchTurns, 1, 50, 2),
            extractContextTurns: clampInt(mg.extractContextTurns, 0, 32, 2),
            extractExcludeRecentTurns: clampInt(mg.extractExcludeRecentTurns, 0, 50, 0),
            llmVisibleRecentMessages: clampInt(
                mg.llmVisibleRecentMessages === undefined || mg.llmVisibleRecentMessages === null || mg.llmVisibleRecentMessages === ''
                    ? 5
                    : mg.llmVisibleRecentMessages,
                0, 200, 5,
            ),
        },
        extractMode: VALID_EXTRACT_MODES.has(String(mg.extractMode || '').toLowerCase()) ? String(mg.extractMode).toLowerCase() : 'oneshot',
        extractConcurrent: Boolean(mg.extractConcurrent),
        extractIncludeWorldInfo: mg.extractIncludeWorldInfo !== false,
        recallMethod: (() => {
            const rawRm = String(mg.recallMethod || '').trim().toLowerCase();
            if (rawRm === 'hybrid' || rawRm === 'rag') return 'rag';
            return 'llm';
        })(),
        recallIncludeWorldInfo: mg.recallIncludeWorldInfo !== false,
        recallMaxIterations: clampInt(mg.recallMaxIterations, 2, 6, 3),
        recallQueryMessages: clampInt(mg.recallQueryMessages, 0, 64, 2),
        recallInjectPosition: clampInt(mg.recallInjectPosition, 0, 10, 1),
        recallInjectDepth: clampInt(mg.recallInjectDepth, 0, 100, 4),
        recallInjectRole: clampInt(mg.recallInjectRole, 0, 4, 0),
        ragUseRerank: Boolean(mg.ragUseRerank),
        ragUseQueryRewrite: Boolean(mg.ragUseQueryRewrite),
        vectorTopK: clampInt(mg.vectorTopK, 1, 100, 20),
        hybridMaxResults: clampInt(mg.hybridMaxResults, 1, 100, 15),
        persistentInjectionMaxSeqDistance: clampInt(mg.persistentInjectionMaxSeqDistance, 0, 1000, 0),
    };
    if (Array.isArray(mg.nodeTypeSchema) && mg.nodeTypeSchema.length > 0) {
        out.schema = deepStripSecrets(mg.nodeTypeSchema.slice(0, MAX_NODE_TYPES), 'memory.schema', stripped);
    }
    const rawTf = lens.tagFilter;
    if (isPlainObject(rawTf)) {
        const presets = Array.isArray(rawTf.presets) ? rawTf.presets : [];
        const cur = presets.find(p => p && p.id === rawTf.active) || presets[0] || {};
        out.tagFilter = {
            enabled: rawTf.enabled !== false,
            mirrorPrompt: rawTf.mirrorPrompt !== false,
            black: trimStr(cur.black ?? 'think, thinking', 1000),
            white: trimStr(cur.white ?? '', 1000),
            profileName: trimStr(cur.name ?? '', 40),
        };
    } else {
        out.tagFilter = { enabled: true, mirrorPrompt: true, black: 'think, thinking', white: '', profileName: '' };
    }
    const prompts = {};
    for (const k of PROMPT_KEYS) {
        if (typeof mg[k] === 'string' && mg[k].trim()) prompts[k] = mg[k];
    }
    if (Object.keys(prompts).length > 0) out.prompts = prompts;
    const presetBindings = {};
    for (const [k, key] of PRESET_FIELDS) {
        const ref = sanitizeFeaturePresetRef(mg[key]);
        if (ref) presetBindings[k] = ref;
    }
    if (Object.keys(presetBindings).length > 0) out.presetBindings = presetBindings;
    return out;
}

function applyMemoryPayload(_store, m, { remapPresetRef = (n) => n, isApplicablePresetRef = () => true } = {}) {
    const mg = getSettings();
    if (typeof m.enabled === 'boolean' && Boolean(mg.enabled) !== m.enabled) setMemorySetting('enabled', m.enabled);
    if (typeof m.autoExtractionEnabled === 'boolean') mg.autoExtractionEnabled = m.autoExtractionEnabled;
    if (typeof m.autoCompressionEnabled === 'boolean') mg.autoCompressionEnabled = m.autoCompressionEnabled;
    if (typeof m.recallEnabled === 'boolean') mg.recallEnabled = m.recallEnabled;
    if (m.cadence) {
        mg.updateEvery = m.cadence.updateEvery;
        mg.extractBatchTurns = m.cadence.extractBatchTurns;
        mg.extractContextTurns = m.cadence.extractContextTurns;
        mg.extractExcludeRecentTurns = m.cadence.extractExcludeRecentTurns;
        mg.llmVisibleRecentMessages = m.cadence.llmVisibleRecentMessages;
    }
    for (const k of [
        'extractMode', 'extractConcurrent', 'extractIncludeWorldInfo',
        'recallMethod', 'recallIncludeWorldInfo', 'recallMaxIterations',
        'recallQueryMessages', 'recallInjectPosition', 'recallInjectDepth',
        'recallInjectRole', 'ragUseRerank', 'ragUseQueryRewrite',
        'vectorTopK', 'hybridMaxResults', 'persistentInjectionMaxSeqDistance',
    ]) {
        if (m[k] !== undefined) {
            mg[k] = k === 'recallMethod' && String(m[k]).trim().toLowerCase() === 'hybrid' ? 'rag' : m[k];
        }
    }
    if (Array.isArray(m.schema)) mg.nodeTypeSchema = normalizeNodeTypeSchema(JSON.parse(JSON.stringify(m.schema)));
    if (isPlainObject(m.prompts)) {
        for (const k of PROMPT_KEYS) {
            if (typeof m.prompts[k] === 'string') mg[k] = m.prompts[k];
        }
    }
    if (m.tagFilter) {
        const ext = extensionSettings();
        ext[LENS_KEY] = isPlainObject(ext[LENS_KEY]) ? ext[LENS_KEY] : {};
        const lens = ext[LENS_KEY];
        const fallback = [{ id: 'default', name: i18n('Default profile'), black: 'think, thinking', white: '' }];
        const rawTf = isPlainObject(lens.tagFilter) ? lens.tagFilter : { enabled: true, active: 'default', presets: fallback, mirrorPrompt: true };
        const presets = Array.isArray(rawTf.presets) && rawTf.presets.length ? rawTf.presets : fallback;
        const activeId = presets.some(p => p && p.id === rawTf.active) ? rawTf.active : presets[0].id;
        const target = presets.find(p => p && p.id === activeId) || presets[0];
        target.black = m.tagFilter.black;
        target.white = m.tagFilter.white;
        if (m.tagFilter.profileName) target.name = m.tagFilter.profileName;
        lens.tagFilter = { enabled: m.tagFilter.enabled, active: activeId, presets, mirrorPrompt: m.tagFilter.mirrorPrompt };
        dispatchFilterChanged();
    }
    if (isPlainObject(m.presetBindings)) {
        for (const [srcKey, dstKey] of PRESET_FIELDS) {
            if (!m.presetBindings[srcKey]) continue;
            const mapped = remapPresetRef(m.presetBindings[srcKey]);
            if (isApplicablePresetRef(mapped)) mg[dstKey] = mapped;
        }
    }
    syncMemoryAfterExternalImport(ctx());
    ctx()?.saveSettingsDebounced?.();
}

function describeMemoryPayload(m) {
    const parts = [];
    if (m.cadence) {
        parts.push(i18nFormat('Extract every ${0} turns', m.cadence.updateEvery));
        parts.push(m.cadence.llmVisibleRecentMessages > 0
            ? i18nFormat('Keep latest ${0} floors', m.cadence.llmVisibleRecentMessages)
            : i18n('Do not hide older floors'));
    }
    if (Array.isArray(m.schema)) parts.push(i18nFormat('${0} memory types', m.schema.length));
    if (m.tagFilter) parts.push(m.tagFilter.enabled ? i18n('Tag filter enabled') : i18n('Tag filter paused'));
    if (m.recallMethod) parts.push(i18nFormat('Recall: ${0}', String(m.recallMethod === 'hybrid' ? 'rag' : m.recallMethod).toUpperCase()));
    return parts.join(' · ') || i18n('Memory graph settings');
}

export const memoryPresetPackHook = Object.freeze({
    kind: 'memory',
    label: () => i18n('Memory Graph'),
    validate: validateMemoryPayload,
    extract: extractMemoryPayload,
    apply: applyMemoryPayload,
    describe: describeMemoryPayload,
    presetRefs(payload) {
        return Object.values(isPlainObject(payload?.presetBindings) ? payload.presetBindings : {});
    },
});

// ---------------------------------------------------------------------------
// AI slots and the new-account probe
// ---------------------------------------------------------------------------

export const MEMORY_AI_SLOTS = Object.freeze([
    {
        id: 'memoryExtract',
        label: () => i18n('Memory Graph · Auto organize (extract)'),
        note: () => i18n('Silently summarizes characters and plot every few turns'),
        connection: { key: 'extractApiPresetName', kind: 'chat' },
        preset: { key: 'extractPresetName' },
    },
    {
        id: 'memoryRecall',
        label: () => i18n('Memory Graph · Smart recall'),
        note: () => i18n('Selects relevant past memories based on current plot'),
        connection: { key: 'recallApiPresetName', kind: 'chat' },
        preset: { key: 'recallPresetName' },
    },
    {
        id: 'memoryEmbedding',
        label: () => i18n('Memory Graph · Vector Embedding'),
        note: () => i18n('Used when Memory Graph switches to vector retrieval'),
        connection: { key: 'embeddingProfileId', kind: 'embedding' },
    },
    {
        id: 'memoryRerank',
        label: () => i18n('Memory Graph · Rerank model'),
        note: () => i18n('Refines vector retrieval ranking (optional)'),
        connection: { key: 'rerankProfileId', kind: 'rerank' },
    },
]);

/** Whether Memory Graph had been set up before this page load (reads its own startup values only). */
export function memoryWasConfiguredAtStartup(readStartup) {
    const mg = readStartup(MEMORY_KEY);
    const lens = readStartup(LENS_KEY);
    return (mg !== undefined && mg !== null) || (lens !== undefined && lens !== null);
}
