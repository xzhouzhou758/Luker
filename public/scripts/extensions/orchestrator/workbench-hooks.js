// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Orchestrator's Workbench integration hooks (declared in settings-def.js):
// backup section, the shareable "orchestrator" preset-pack payload, the AI
// slot and the new-account probe. Only the orchestrator's own settings are
// written; Memory Graph is reached through its public API.

import { i18n, i18nFormat } from './i18n.js';
import { ORCH_EXECUTION_MODES, ORCH_PRESET_MODES } from './preset-modes.js';
import { notifyOrchSettingsChanged } from './settings-events.js';
import {
    byteLengthUtf8,
    clampInt,
    deepStripSecrets,
    isPlainObject,
    slugifyId,
    stripExecutableCustomTools,
    trimStr,
} from '../../lens-shared/model/pack-utils.js';
import { restoreObjectInPlace } from '../../lens-shared/model/settings-backup.js';
import { createPresetRefCollector, sanitizeFeaturePresetRef } from '../../lens-shared/model/preset-refs.js';

const ORCH_KEY = 'orchestrator';
const VALID_ORCH_MODES = new Set(ORCH_EXECUTION_MODES);
const PRESET_LIB_MODES = new Set(ORCH_PRESET_MODES);
const MAX_PROMPT_LEN = 32000;
const MAX_ENTRY_BYTES = 320 * 1024;
const RUNTIME_BOOL_KEYS = Object.freeze(['includeWorldInfoWithPreset']);
const RUNTIME_PROMPT_KEYS = Object.freeze([
    'capsuleCustomInstruction',
    'singleAgentSystemPrompt',
    'singleAgentUserPromptTemplate',
]);
const RUNTIME_INT_BOUNDS = Object.freeze({
    maxRecentMessages: { min: 1, max: 100 },
    capsuleInjectPosition: { min: 0, max: 10 },
    capsuleInjectDepth: { min: 0, max: 100 },
    capsuleInjectRole: { min: 0, max: 4 },
    reviewRerunMaxRounds: { min: 0, max: 10 },
    nodeIterationMaxRounds: { min: 1, max: 120 },
    toolCallRetryMax: { min: 0, max: Number.POSITIVE_INFINITY },
});
const ENTRY_PRESET_KEYS = Object.freeze(['promptPresetName', 'llmPresetName', 'chatCompletionPresetName', 'openAIPresetName', 'agentPromptPresetName']);
const ENTRY_CHILD_KEYS = Object.freeze(['subAgents', 'agents', 'nodes', 'planner', 'director', 'reviewers']);

const ctx = () => globalThis.Luker?.getContext?.();

function orchSettings() {
    const c = ctx();
    if (!c) return null;
    c.extensionSettings = c.extensionSettings || {};
    if (!isPlainObject(c.extensionSettings[ORCH_KEY])) c.extensionSettings[ORCH_KEY] = {};
    return c.extensionSettings[ORCH_KEY];
}

function memoryApi() {
    const api = ctx()?.getExtensionApi?.('memory-graph');
    return api && typeof api === 'object' ? api : null;
}

/** Collects preset names referenced by an orchestration preset entry (agents, planner, nodes ...). */
export function collectEntryPresetRefs(entry, add, depth = 0) {
    if (!entry || typeof entry !== 'object' || depth > 10) return;
    if (Array.isArray(entry)) {
        for (const item of entry) collectEntryPresetRefs(item, add, depth + 1);
        return;
    }
    for (const k of ENTRY_PRESET_KEYS) {
        if (typeof entry[k] === 'string') add(entry[k]);
    }
    for (const childKey of ENTRY_CHILD_KEYS) {
        if (entry[childKey] && typeof entry[childKey] === 'object') collectEntryPresetRefs(entry[childKey], add, depth + 1);
    }
}

/** Re-maps preset names inside an orchestration preset entry in place. */
export function remapEntryPresetRefs(entry, remap, depth = 0) {
    if (!entry || typeof entry !== 'object' || depth > 10) return;
    if (Array.isArray(entry)) {
        for (const item of entry) remapEntryPresetRefs(item, remap, depth + 1);
        return;
    }
    for (const k of ENTRY_PRESET_KEYS) {
        if (typeof entry[k] === 'string' && entry[k].trim()) entry[k] = remap(entry[k]);
    }
    for (const childKey of ENTRY_CHILD_KEYS) {
        if (entry[childKey] && typeof entry[childKey] === 'object') remapEntryPresetRefs(entry[childKey], remap, depth + 1);
    }
}

function forEachLibraryEntry(orch, fn) {
    if (!isPlainObject(orch?.presetLibraries)) return;
    for (const modeMap of Object.values(orch.presetLibraries)) {
        if (!isPlainObject(modeMap)) continue;
        for (const entry of Object.values(modeMap)) fn(entry);
    }
}

function recordStrippedCustomTools(strippedPaths, { stripped, warnings } = {}) {
    if (!Array.isArray(strippedPaths) || strippedPaths.length === 0) return;
    if (Array.isArray(stripped)) {
        for (const p of strippedPaths) {
            if (!stripped.includes(p)) stripped.push(p);
        }
    }
    if (Array.isArray(warnings)) {
        warnings.push(i18nFormat('Stripped executable customTools for safety (${0}).', strippedPaths.join(', ')));
    }
}

function invalid(strict) {
    if (strict) throw new Error(i18n('Invalid backup data'));
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

export const orchestratorBackupHook = Object.freeze({
    sections: ['orchestrator'],
    export() {
        return { orchestrator: JSON.parse(JSON.stringify(orchSettings() || {})) };
    },
    normalize(sections, { strict = false, stripLocalBindings = false, warnings = null, stripped = null } = {}) {
        let block = sections.orchestrator;
        if (!isPlainObject(block)) return {};
        for (const key of ['enabled', 'singleAgentModeEnabled', 'includeWorldInfoWithPreset']) {
            if (block[key] !== undefined && typeof block[key] !== 'boolean') {
                invalid(strict);
                delete block[key];
            }
        }
        if (block.executionMode !== undefined && !VALID_ORCH_MODES.has(block.executionMode)) {
            invalid(strict);
            delete block.executionMode;
        }
        if (strict || stripLocalBindings) {
            const cleaned = stripExecutableCustomTools(block, 'orchestrator');
            recordStrippedCustomTools(cleaned.strippedPaths, { stripped, warnings });
            block = cleaned.value;
        }
        return { orchestrator: block };
    },
    import(_store, sections, { preserveLocalBindings = false, warnings = null, stripped = null } = {}) {
        if (!isPlainObject(sections.orchestrator)) return;
        let incoming = sections.orchestrator;
        if (preserveLocalBindings) {
            const cleaned = stripExecutableCustomTools(incoming, 'orchestrator');
            recordStrippedCustomTools(cleaned.strippedPaths, { stripped, warnings });
            incoming = cleaned.value;
        }
        const c = ctx();
        c.extensionSettings[ORCH_KEY] = restoreObjectInPlace(c.extensionSettings[ORCH_KEY], incoming, { preserveLocalBindings });
        const orch = c.extensionSettings[ORCH_KEY];
        if ((!orch?.enabled || String(orch.executionMode || '') !== 'director') && memoryApi()?.isManagedByOrchestration?.()) {
            memoryApi()?.setManagedByOrchestration?.(false);
        }
        c.saveSettingsDebounced?.();
        notifyOrchSettingsChanged();
    },
    presetRefs(sections) {
        const list = [];
        const add = createPresetRefCollector(list);
        const orch = sections.orchestrator;
        add(orch?.llmNodePresetName);
        forEachLibraryEntry(orch, entry => collectEntryPresetRefs(entry, add));
        return list;
    },
    remapPresetRefs(sections, remap) {
        const orch = sections.orchestrator;
        if (!isPlainObject(orch)) return;
        if (typeof orch.llmNodePresetName === 'string' && orch.llmNodePresetName.trim()) orch.llmNodePresetName = remap(orch.llmNodePresetName);
        forEachLibraryEntry(orch, entry => remapEntryPresetRefs(entry, remap));
    },
    summary(sections) {
        return { enabled: Boolean(sections.orchestrator?.enabled) };
    },
});

// ---------------------------------------------------------------------------
// Preset pack (kind "orchestrator")
// ---------------------------------------------------------------------------

function validateOrchestratorPayload(raw, { path, errors, warnings, stripped } = {}) {
    if (!isPlainObject(raw)) {
        errors.push({ code: 'invalid_payload', path, message: i18n('Orchestration preset payload must be an object.') });
        return null;
    }
    const { value: safeRaw, strippedPaths } = stripExecutableCustomTools(raw, path);
    recordStrippedCustomTools(strippedPaths, { stripped, warnings });

    const mode = String(safeRaw.executionMode || '').trim().toLowerCase();
    if (!VALID_ORCH_MODES.has(mode)) {
        errors.push({
            code: 'invalid_orch_mode',
            path: `${path}.executionMode`,
            message: i18nFormat(
                'Invalid orchestration mode (expected spec / single / agenda / loop / director): ${0}',
                safeRaw.executionMode || i18n('(empty)'),
            ),
        });
        return null;
    }
    const out = { executionMode: mode };
    if (typeof safeRaw.enabled === 'boolean') out.enabled = safeRaw.enabled;
    if (typeof safeRaw.singleAgentModeEnabled === 'boolean') out.singleAgentModeEnabled = safeRaw.singleAgentModeEnabled;
    if (typeof safeRaw.pauseMemoryAutoTasks === 'boolean') out.pauseMemoryAutoTasks = safeRaw.pauseMemoryAutoTasks;
    if (typeof safeRaw.activePresetId === 'string' && safeRaw.activePresetId.trim()) {
        out.activePresetId = trimStr(safeRaw.activePresetId, 64).replace(/[^a-zA-Z0-9_-]/g, '');
    }
    if (safeRaw.presetEntry !== undefined) {
        if (!isPlainObject(safeRaw.presetEntry)) {
            errors.push({
                code: 'invalid_orch_entry',
                path: `${path}.presetEntry`,
                message: i18n('Orchestration preset entry (presetEntry) must be an object.'),
            });
            return null;
        }
        const cleanedEntry = deepStripSecrets(safeRaw.presetEntry, `${path}.presetEntry`, stripped);
        if (byteLengthUtf8(JSON.stringify(cleanedEntry)) > MAX_ENTRY_BYTES) {
            errors.push({
                code: 'orch_entry_too_large',
                path: `${path}.presetEntry`,
                message: i18n('Orchestration preset entry exceeds the maximum safe size.'),
            });
            return null;
        }
        out.presetEntry = cleanedEntry;
    }
    if (safeRaw.runtime !== undefined) {
        if (!isPlainObject(safeRaw.runtime)) {
            errors.push({
                code: 'invalid_orch_runtime',
                path: `${path}.runtime`,
                message: i18n('Orchestration runtime settings (runtime) must be an object.'),
            });
            return null;
        }
        const rt = {};
        for (const k of RUNTIME_BOOL_KEYS) {
            if (typeof safeRaw.runtime[k] === 'boolean') rt[k] = safeRaw.runtime[k];
        }
        for (const [k, bounds] of Object.entries(RUNTIME_INT_BOUNDS)) {
            if (safeRaw.runtime[k] !== undefined) rt[k] = clampInt(safeRaw.runtime[k], bounds.min, bounds.max, bounds.min);
        }
        for (const k of RUNTIME_PROMPT_KEYS) {
            if (typeof safeRaw.runtime[k] === 'string' && safeRaw.runtime[k].length <= MAX_PROMPT_LEN) {
                rt[k] = safeRaw.runtime[k];
            }
        }
        if (Object.keys(rt).length > 0) out.runtime = rt;
    }
    if (isPlainObject(safeRaw.presetBindings)) {
        const llmNode = sanitizeFeaturePresetRef(safeRaw.presetBindings.llmNode);
        if (llmNode) out.presetBindings = { llmNode };
    }
    return out;
}

function extractOrchestratorPayload(_store, { stripped = [], warnings = null } = {}) {
    const orch = orchSettings() || {};
    const rawMode = String(orch.executionMode || 'loop').trim().toLowerCase();
    const executionMode = VALID_ORCH_MODES.has(rawMode) ? rawMode : 'loop';
    const hasPresetLib = PRESET_LIB_MODES.has(executionMode);
    const activePresetId = hasPresetLib ? trimStr(orch.activePresetIds?.[executionMode] || '', 64) : '';
    const modeLib = (hasPresetLib && isPlainObject(orch.presetLibraries?.[executionMode]))
        ? orch.presetLibraries[executionMode]
        : {};
    const rawEntry = hasPresetLib
        ? ((activePresetId && isPlainObject(modeLib[activePresetId]))
            ? modeLib[activePresetId]
            : Object.values(modeLib).find(v => isPlainObject(v)) || null)
        : null;
    const out = {
        enabled: Boolean(orch.enabled),
        executionMode,
        singleAgentModeEnabled: Boolean(orch.singleAgentModeEnabled) || executionMode === 'single',
        pauseMemoryAutoTasks: executionMode === 'director' && Boolean(memoryApi()?.isManagedByOrchestration?.()),
    };
    if (activePresetId) out.activePresetId = activePresetId;
    if (rawEntry) {
        const { value: noExecEntry, strippedPaths } = stripExecutableCustomTools(rawEntry, 'orchestrator.presetEntry');
        recordStrippedCustomTools(strippedPaths, { stripped, warnings });
        out.presetEntry = deepStripSecrets(noExecEntry, 'orchestrator.presetEntry', stripped);
    }
    const runtime = {};
    for (const k of RUNTIME_BOOL_KEYS) {
        if (typeof orch[k] === 'boolean') runtime[k] = orch[k];
    }
    for (const [k, bounds] of Object.entries(RUNTIME_INT_BOUNDS)) {
        if (orch[k] !== undefined && orch[k] !== null && orch[k] !== '') runtime[k] = clampInt(orch[k], bounds.min, bounds.max, bounds.min);
    }
    if (typeof orch.capsuleCustomInstruction === 'string' && orch.capsuleCustomInstruction.trim() && orch.capsuleCustomInstruction.length <= MAX_PROMPT_LEN) {
        runtime.capsuleCustomInstruction = orch.capsuleCustomInstruction;
    }
    if (executionMode === 'single' || orch.singleAgentModeEnabled) {
        for (const k of ['singleAgentSystemPrompt', 'singleAgentUserPromptTemplate']) {
            if (typeof orch[k] === 'string' && orch[k].trim() && orch[k].length <= MAX_PROMPT_LEN) {
                runtime[k] = orch[k];
            }
        }
    }
    if (Object.keys(runtime).length > 0) out.runtime = runtime;
    const llmNodeRef = sanitizeFeaturePresetRef(orch.llmNodePresetName);
    if (llmNodeRef) out.presetBindings = { llmNode: llmNodeRef };
    return out;
}

function applyOrchestratorPayload(
    _store,
    o,
    {
        meta = null,
        warnings = null,
        stripped = null,
        remapPresetRef = (n) => n,
        isApplicablePresetRef = () => true,
    } = {},
) {
    const orch = orchSettings();
    const mode = o.executionMode;
    orch.enabled = typeof o.enabled === 'boolean' ? o.enabled : true;
    orch.executionMode = mode;
    if (typeof o.singleAgentModeEnabled === 'boolean') {
        orch.singleAgentModeEnabled = o.singleAgentModeEnabled;
    } else if (mode === 'single') {
        orch.singleAgentModeEnabled = true;
    }
    if (PRESET_LIB_MODES.has(mode) || isPlainObject(o.presetEntry)) {
        orch.presetLibraries = isPlainObject(orch.presetLibraries) ? orch.presetLibraries : {};
        orch.presetLibraries[mode] = isPlainObject(orch.presetLibraries[mode]) ? orch.presetLibraries[mode] : {};
        orch.activePresetIds = isPlainObject(orch.activePresetIds) ? orch.activePresetIds : {};
    }
    if (isPlainObject(o.presetEntry)) {
        // 写入独立社区槽位，永不覆盖内置 default / default-full
        const safeSlotId = `pack-${slugifyId(meta?.id || meta?.name || 'custom', 'custom').replace(/[^a-z0-9_-]/g, '').slice(0, 32)}`;
        const { value: safeEntry, strippedPaths } = stripExecutableCustomTools(o.presetEntry, 'orchestrator.presetEntry');
        recordStrippedCustomTools(strippedPaths, { stripped, warnings });
        const entryCopy = JSON.parse(JSON.stringify(safeEntry));
        remapEntryPresetRefs(entryCopy, remapPresetRef);
        entryCopy.id = safeSlotId;
        entryCopy.name = trimStr(meta?.name || entryCopy.name, 40) || i18n('Imported preset');
        orch.presetLibraries[mode][safeSlotId] = entryCopy;
        orch.activePresetIds[mode] = safeSlotId;
    } else if (o.activePresetId && PRESET_LIB_MODES.has(mode)) {
        orch.activePresetIds[mode] = o.activePresetId;
    }
    if (isPlainObject(o.runtime)) {
        for (const [k, v] of Object.entries(o.runtime)) orch[k] = v;
    }
    if (orch.enabled && mode === 'director' && o.pauseMemoryAutoTasks) {
        memoryApi()?.setManagedByOrchestration?.(true);
    } else if ((!orch.enabled || mode !== 'director') && memoryApi()?.isManagedByOrchestration?.()) {
        memoryApi()?.setManagedByOrchestration?.(false);
    }
    if (o.presetBindings?.llmNode) {
        const mapped = remapPresetRef(o.presetBindings.llmNode);
        if (isApplicablePresetRef(mapped)) orch.llmNodePresetName = mapped;
    }
    ctx()?.saveSettingsDebounced?.();
    notifyOrchSettingsChanged();
}

function describeOrchestratorPayload(o) {
    const modeMap = {
        loop: () => i18n('Lightweight loop assistant (Loop)'),
        director: () => i18n('Director theater (Director)'),
        agenda: () => i18n('Agenda collaboration (Agenda)'),
        spec: () => i18n('Pipeline orchestration (Spec)'),
        single: () => i18n('Single assistant (Single)'),
    };
    const labelFn = modeMap[o.executionMode];
    const parts = [labelFn ? labelFn() : o.executionMode];
    if (o.presetEntry?.name) parts.push(i18nFormat('Preset "${0}"', o.presetEntry.name));
    if (o.pauseMemoryAutoTasks) parts.push(i18n('Pauses duplicate Memory Graph auto-tasks'));
    return parts.join(' · ');
}

export const orchestratorPresetPackHook = Object.freeze({
    kind: 'orchestrator',
    label: () => i18n('Orchestration Boost'),
    validate: validateOrchestratorPayload,
    extract: extractOrchestratorPayload,
    apply: applyOrchestratorPayload,
    describe: describeOrchestratorPayload,
    presetRefs(payload) {
        const list = [];
        const add = createPresetRefCollector(list);
        add(payload?.presetBindings?.llmNode);
        if (isPlainObject(payload?.presetEntry)) collectEntryPresetRefs(payload.presetEntry, add);
        return list;
    },
});

export const ORCH_AI_SLOTS = Object.freeze([
    {
        id: 'orchSubagent',
        label: () => i18n('Orchestration · Sub-assistant model'),
        note: () => i18n('Background scouts, reviewers, and notetakers in Director or Light Guide'),
        connection: { key: 'llmNodeApiPresetName', kind: 'chat' },
        preset: { key: 'llmNodePresetName', builtinDefault: 'agent-director' },
    },
]);

export function orchestratorWasConfiguredAtStartup(readStartup) {
    const value = readStartup(ORCH_KEY);
    return value !== undefined && value !== null;
}
