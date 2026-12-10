/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { deepStripSecrets, stripExecutableCustomTools } from '../../public/scripts/lens-shared/model/pack-utils.js';
import {
    exceedsMaxDepth,
    hasPrototypePollution,
    restoreObjectInPlace,
    sanitizeClone,
} from '../../public/scripts/lens-shared/model/settings-backup.js';
import { sanitizeFeaturePresetRef } from '../../public/scripts/lens-shared/model/preset-refs.js';
import { sanitizeFeaturePresetBody } from '../../public/scripts/extensions/workbench/presets/feature-preset-bundle.js';
import { saveCustomPresetPack, validatePresetPack } from '../../public/scripts/extensions/workbench/presets/preset-pack.js';
import { openImportPresetModal } from '../../public/scripts/extensions/workbench/presets/preset-pack-modal.js';
import { BACKUP_STORAGE_KEY, applyConfigPayload, createConfigBackupStore, parseBackupJson } from '../../public/scripts/extensions/workbench/model/config-backups.js';
import { createHistory } from '../../public/scripts/extensions/workbench/model/history.js';
import { createHistoryPage } from '../../public/scripts/extensions/workbench/pages/history.js';
import { normalizeProposedActions } from '../../public/scripts/extensions/workbench/model/ask-actions.js';
import { runAsk } from '../../public/scripts/extensions/workbench/model/ask.js';
import { redactSecrets } from '../../public/scripts/extensions/workbench/model/connection-test.js';
import { SIMPLE_STATE_KEY, bindCurrentCard, evaluateFreshAccount, probeFreshAccount, unbindCurrentCard } from '../../public/scripts/extensions/workbench/model/simple-state.js';
import { applyCapture } from '../../public/scripts/extensions/workbench/model/modules.js';
import { deleteApiProfile } from '../../public/scripts/extensions/workbench/source-luker.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { createObjectStore } from '../../public/scripts/lens-shared/settings-schema/core.js';
import { mountExtensionSettings } from '../../public/scripts/lens-shared/settings-schema/index.js';
import { renderNativeSettings } from '../../public/scripts/lens-shared/settings-schema/native.js';
import { renderWorkbenchSettings } from '../../public/scripts/lens-shared/settings-schema/workbench.js';
import { syncRunPanelMenuItem } from '../../public/scripts/run-panel/dock.js';
import { closeAllWorkspacePopups, openWorkspaceInPopup } from '../../public/scripts/lens-shared/workspace-popup.js';
import { openBuiltinPresetViewer } from '../../public/scripts/lens-shared/builtin-preset-viewer.js';
import { accountLocalStorage } from '../../public/scripts/lens-shared/current-account.js';

const disposables = [];
const track = (inst) => {
    disposables.push(inst);
    return inst;
};

function createMemoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
    };
}

beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
});

afterEach(() => {
    while (disposables.length) disposables.pop()?.destroy?.();
    closeAllWorkspacePopups();
    delete globalThis.Luker;
    document.body.innerHTML = '';
});

describe('shared sanitization, customTools stripping, and keyed array credential safety', () => {
    test('stripExecutableCustomTools recursively strips customTools across spec/subAgents/arrays and modal highlights shield warning', async () => {
        const input = {
            name: 'Director',
            customTools: [{ name: 'topExec', body: 'alert(1)' }],
            spec: {
                stages: [
                    {
                        id: 's1',
                        subAgents: [
                            { id: 'a1', customTools: [{ name: 'deepExec', body: 'fetch(1)' }], prompt: 'safe' },
                        ],
                    },
                ],
            },
        };
        const { value, strippedPaths } = stripExecutableCustomTools(input, 'orchestrator');
        expect(value.customTools).toBeUndefined();
        expect(value.spec.stages[0].subAgents[0].customTools).toBeUndefined();
        expect(value.spec.stages[0].subAgents[0].prompt).toBe('safe');
        expect(strippedPaths).toEqual([
            'orchestrator.customTools',
            'orchestrator.spec.stages[0].subAgents[0].customTools',
        ]);

        // Modal shield turns amber (.has-warnings) when customTools or secrets were stripped
        const reg = createWorkbenchRegistry();
        reg.registerSettings({
            apiVersion: 1,
            id: 'orchestrator',
            title: 'Orchestration',
            store: { get: () => undefined, set: () => {}, subscribe: () => () => {} },
            groups: [],
            hooks: {
                presetPack: {
                    kind: 'orchestrator',
                    label: () => 'Orchestration',
                    validate: (raw, { path, warnings, stripped }) => {
                        const cleaned = stripExecutableCustomTools(raw, path);
                        if (cleaned.strippedPaths.length) {
                            stripped.push(...cleaned.strippedPaths);
                            warnings.push(`Stripped customTools (${cleaned.strippedPaths.join(', ')})`);
                        }
                        return cleaned.value;
                    },
                    extract: () => ({}),
                    apply: () => {},
                    describe: () => 'Director',
                },
            },
        });
        globalThis.Luker = {
            getContext: () => ({
                getExtensionApi: (n) => (n === 'workbench' ? { apiVersion: 1, getSettingsDefs: () => reg.getSettingsDefs() } : null),
            }),
        };
        const modalHandle = openImportPresetModal({ expectedKind: 'orchestrator', registry: reg });
        const dlg = document.querySelector('dialog.lw-pp-dialog');
        const pasteArea = dlg.querySelector('textarea.lw-pp-textarea');
        const details = dlg.querySelector('details.lw-pp-paste-details');
        if (details) details.open = true;
        pasteArea.value = JSON.stringify({
            format: 'luker-preset-pack',
            schemaVersion: 1,
            kind: 'orchestrator',
            meta: { id: 'test-pack', name: 'Test Pack' },
            payload: { executionMode: 'director', customTools: [{ name: 'x', body: 'y' }] },
        });
        pasteArea.dispatchEvent(new Event('input', { bubbles: true }));
        dlg.querySelector('[data-pp-action="parse-paste"]').click();
        const shield = dlg.querySelector('.lw-pp-shield');
        expect(shield).not.toBeNull();
        expect(shield.classList.contains('has-warnings')).toBe(true);
        modalHandle?.close?.();
        dlg?.remove();
    });

    test('deepStripSecrets & sanitizeFeaturePresetBody strip secrets/URLs/headers/ApiPresetName while preserving portable *PresetName', () => {
        const stripped = [];
        const cleaned = deepStripSecrets({
            tavilyApiKey: 'tvly-secret',
            sd_auth: 'user:pass',
            headers: { Authorization: 'Bearer tok' },
            baseUrl: 'http://10.0.0.5:8080',
            apiUrl: 'https://private.relay/v1',
            llmNodeApiPresetName: 'LocalRelayConn',
            llmPresetName: 'PortableExtractPreset',
            openAIPresetName: 'PortableRecallPreset',
            agentPromptPresetName: 'PortableAgentPreset',
            max_tokens: 2048,
            keywords: ['lore'],
        }, 'payload', stripped);

        expect(cleaned).toEqual({
            llmPresetName: 'PortableExtractPreset',
            openAIPresetName: 'PortableRecallPreset',
            agentPromptPresetName: 'PortableAgentPreset',
            max_tokens: 2048,
            keywords: ['lore'],
        });
        expect(stripped.length).toBe(6);

        const safePreset = sanitizeFeaturePresetBody({
            name: 'FeatureA',
            temperature: 0.5,
            api_key: 'sk-123',
            reverse_proxy: 'http://127.0.0.1:7890',
            prompts: [{ identifier: 'main', role: 'system', content: 'Summarize' }],
            extensions: {
                nestedPlugin: {
                    webhookUrl: 'https://hooks.slack.com/services/secret',
                    customTools: [{ name: 'bad', body: 'evil()' }],
                    promptPresetName: 'KeepPortableRef',
                },
            },
        });
        expect(safePreset.api_key).toBeUndefined();
        expect(safePreset.reverse_proxy).toBeUndefined();
        expect(safePreset.extensions.nestedPlugin.webhookUrl).toBeUndefined();
        expect(safePreset.extensions.nestedPlugin.customTools).toBeUndefined();
        expect(safePreset.extensions.nestedPlugin.promptPresetName).toBe('KeepPortableRef');
    });

    test('restoreObjectInPlace never falls back to array index for keyed items and sanitizeClone does not truncate large arrays/strings', () => {
        const current = {
            presets: [
                { id: 'srv-a', name: 'Server A', auto_url: 'http://10.0.0.1:7860', auto_auth: 'alice:secretA', steps: 20 },
                { id: 'srv-b', name: 'Server B', auto_url: 'http://10.0.0.2:7860', auto_auth: 'bob:secretB', steps: 30 },
            ],
        };
        // Incoming pack prepends a brand-new keyed preset at index 0 and puts srv-a at index 1 without secrets
        const incoming = {
            presets: [
                { id: 'srv-new', name: 'Community Preset', steps: 28 },
                { id: 'srv-a', name: 'Server A', steps: 25 },
            ],
        };
        const restored = restoreObjectInPlace(current, incoming, { preserveLocalBindings: true });
        // srv-new MUST NOT inherit srv-a's index-0 credentials!
        expect(restored.presets[0].id).toBe('srv-new');
        expect(restored.presets[0].auto_auth).toBeUndefined();
        expect(restored.presets[0].auto_url).toBeUndefined();
        // srv-a at index 1 keeps its own credentials via id match
        expect(restored.presets[1].id).toBe('srv-a');
        expect(restored.presets[1].steps).toBe(25);
        expect(restored.presets[1].auto_auth).toBe('alice:secretA');
        expect(restored.presets[1].auto_url).toBe('http://10.0.0.1:7860');

        const longStr = 'x'.repeat(150_000);
        const longArr = Array.from({ length: 1200 }, (_, i) => i);
        const cloned = sanitizeClone({ longStr, longArr });
        expect(cloned.longStr.length).toBe(150_000);
        expect(cloned.longArr.length).toBe(1200);
        expect(hasPrototypePollution({ a: { b: 1 } })).toBe(false);
        expect(exceedsMaxDepth({ a: { b: 1 } }, 1)).toBe(true);
    });

    test('parseBackupJson strips external empty bindings so restore never wipes host API profiles, while local restore remaps auxiliaryPreset', async () => {
        let auxConfig = { profile: 'Flash-Helper', preset: 'OldAuxPreset' };
        let selectedMain = 'p-main';
        const ctx = {
            extensionSettings: {
                workbench: { uiMode: 'simple' },
                connectionManager: {
                    selectedProfile: 'p-main',
                    auxiliaryProfile: 'Flash-Helper',
                    auxiliaryPreset: 'OldAuxPreset',
                    profiles: [
                        { id: 'p-main', mode: 'cc', name: 'Main-Claude' },
                        { id: 'p-aux', mode: 'cc', name: 'Flash-Helper' },
                    ],
                },
            },
            chatCompletionSettings: { function_calling: true },
            saveSettingsDebounced: jest.fn(),
            getPresetManager: () => ({
                getAllPresets: () => ['OldAuxPreset', 'RemappedAuxPreset'],
                getSelectedPresetName: () => 'OldAuxPreset',
                getStoredPreset: () => null,
                savePreset: jest.fn(async () => {}),
            }),
            getExtensionApi: (name) => (name === 'connection-manager'
                ? {
                    getState: () => ({
                        selectedProfileId: selectedMain,
                        auxiliary: { profile: auxConfig.profile, preset: auxConfig.preset },
                        profiles: ctx.extensionSettings.connectionManager.profiles,
                    }),
                    selectMainProfile: async (id) => { selectedMain = id; return { ok: true }; },
                    setAuxiliaryConfig: (next) => {
                        if (next.profileName !== undefined) auxConfig.profile = next.profileName;
                        if (next.presetName !== undefined) auxConfig.preset = next.presetName;
                        return { ok: true };
                    },
                }
                : null),
        };
        globalThis.Luker = { getContext: () => ctx };

        const parsedExternal = parseBackupJson(JSON.stringify({
            format: 'luker-workbench-backup',
            schemaVersion: 1,
            payload: {
                bindings: {},
                extensions: { workbench: { uiMode: 'advanced' } },
            },
        }));
        expect(parsedExternal.payload.bindings).toBeUndefined();
        await applyConfigPayload(ctx, parsedExternal.payload);
        expect(selectedMain).toBe('p-main');
        expect(auxConfig.profile).toBe('Flash-Helper');

        // Local restore with bindings + featurePresets remaps auxiliaryPreset when applicable
        await applyConfigPayload(ctx, {
            bindings: { selectedProfile: 'p-main', auxiliaryProfile: 'Flash-Helper', auxiliaryPreset: 'RemappedAuxPreset' },
            extensions: { workbench: { uiMode: 'simple' } },
        }, { allowLocalBindings: true });
        expect(auxConfig.preset).toBe('RemappedAuxPreset');
    });
});

describe('listeners, popups, settings-schema focus/state, and error propagation', () => {
    test('openWorkspaceInPopup tracks instances in Map and destroys replaced/closed workspaces; openBuiltinPresetViewer omits Workbench button when disabled', async () => {
        const popups = [];
        class StubPopup {
            constructor(content, type, inputValue, options = {}) {
                this.content = content;
                this.type = type;
                this.options = options;
                popups.push(this);
            }
            async show() { return 1; }
        }
        globalThis.Luker = {
            getContext: () => ({
                getExtensionApi: () => null,
                Popup: StubPopup,
                POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3 },
                POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001 },
            }),
        };
        await openBuiltinPresetViewer('luker:builtin:plugin-only', {
            fetchImpl: async () => ({
                ok: true,
                json: async () => ({
                    temperature: 0.7,
                    prompts: [{ identifier: 'main', name: 'Main', role: 'system', content: 'Assistant' }],
                    prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
                }),
            }),
        });
        expect(popups).toHaveLength(1);
        expect(popups[0].options.customButtons).toHaveLength(1);
        expect(popups[0].options.customButtons[0].text).toContain('Copy to my presets');

        let destroyed1 = 0;
        let destroyed2 = 0;
        const handle1 = openWorkspaceInPopup({
            id: 'ws-test',
            title: 'WS 1',
            mount: () => ({ destroy: () => { destroyed1++; } }),
        });
        expect(document.querySelectorAll('.lw-ws-popup')).toHaveLength(1);

        // Re-opening same id closes and calls destroy() on the previous instance
        openWorkspaceInPopup({
            id: 'ws-test',
            title: 'WS 2',
            mount: () => ({ destroy: () => { destroyed2++; } }),
        });
        expect(destroyed1).toBe(1);
        expect(document.querySelectorAll('.lw-ws-popup')).toHaveLength(1);

        handle1.close(); // stale closer must not close WS 2
        expect(destroyed2).toBe(0);

        closeAllWorkspacePopups();
        expect(destroyed2).toBe(1);
        expect(document.querySelectorAll('.lw-ws-popup')).toHaveLength(0);
    });

    test('settings-schema builds full state for dynamic options, clamps/rolls back controls, preserves focus, and disposes native listeners', async () => {
        const events = new Map();
        let presets = ['PresetA'];
        globalThis.Luker = {
            getContext: () => ({
                eventTypes: { PRESET_CHANGED: 'preset_changed' },
                eventSource: {
                    on: (ev, fn) => {
                        if (!events.has(ev)) events.set(ev, new Set());
                        events.get(ev).add(fn);
                    },
                    removeListener: (ev, fn) => events.get(ev)?.delete(fn),
                },
                getPresetManager: () => ({ getAllPresets: () => [...presets] }),
            }),
        };

        const data = { mode: 'alpha', choice: 'a1', count: 5, text: 'hello' };
        let failSet = false;
        const baseStore = createObjectStore({ root: () => data });
        const listeners = new Set();
        const store = {
            get: (k) => baseStore.get(k),
            set: (k, v) => {
                if (failSet) throw new Error('write rejected');
                baseStore.set(k, v);
                for (const fn of listeners) fn();
            },
            subscribe: (fn) => {
                listeners.add(fn);
                return () => listeners.delete(fn);
            },
        };
        const def = {
            apiVersion: 1,
            id: 'test_schema',
            title: 'Schema Test',
            store,
            groups: [
                {
                    id: 'main',
                    title: 'Main Group',
                    open: true,
                    fields: [
                        {
                            key: 'mode',
                            type: 'select',
                            label: 'Mode',
                            options: [{ value: 'alpha', label: 'Alpha' }, { value: 'beta', label: 'Beta' }],
                        },
                        {
                            key: 'choice',
                            type: 'select',
                            label: 'Dependent Choice',
                            options: (s) => (s.mode === 'beta'
                                ? [{ value: 'b1', label: 'B1' }, { value: 'b2', label: 'B2' }]
                                : [{ value: 'a1', label: 'A1' }, { value: 'a2', label: 'A2' }]),
                        },
                        { key: 'count', type: 'number', label: 'Count', min: 1, max: 10, step: 1 },
                        { key: 'text', type: 'text', label: 'Text' },
                        { key: 'preset', type: 'preset-ref', label: 'Preset', allowEmpty: true },
                    ],
                },
                {
                    id: 'hidden_group',
                    title: 'Hidden Empty Group',
                    fields: [
                        { key: 'secret', type: 'text', label: 'Hidden', visibleWhen: () => false },
                    ],
                },
            ],
        };

        // 1) Native renderer: open:true icon class, hidden empty group, dynamic sibling state in writeField, event refresh & WeakMap disposal
        const nativeHost = document.createElement('div');
        document.body.appendChild(nativeHost);
        const nativeMounted = track(renderNativeSettings(def, nativeHost, { id: 'nat_1', open: true }));
        const upIcon = nativeHost.querySelector('.lns-header .inline-drawer-icon');
        expect(upIcon.classList.contains('fa-circle-chevron-up')).toBe(true);
        expect(upIcon.classList.contains('up')).toBe(true);
        const groups = nativeHost.querySelectorAll('.lns-group');
        expect(groups[1].hidden).toBe(true);

        // Switch mode -> beta, then write 'b2' on Dependent Choice (requires full state with s.mode === 'beta'!)
        data.mode = 'beta';
        nativeMounted.refresh();
        const choiceSel = nativeHost.querySelector('[data-field-key="choice"] select');
        choiceSel.value = 'b2';
        choiceSel.dispatchEvent(new Event('change', { bubbles: true }));
        expect(data.choice).toBe('b2');

        // Clamped numeric input syncs DOM value back to 10; rejected write rolls back to 10
        const numInput = nativeHost.querySelector('[data-field-key="count"] input[type="number"]');
        numInput.value = '999';
        numInput.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 0));
        expect(data.count).toBe(10);
        expect(numInput.value).toBe('10');

        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        failSet = true;
        numInput.value = '3';
        numInput.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 0));
        expect(data.count).toBe(10);
        expect(numInput.value).toBe('10');
        failSet = false;
        errSpy.mockRestore();

        // Preset catalog event refreshes native select options
        presets = ['PresetA', 'PresetB'];
        for (const fn of events.get('preset_changed') || []) fn();
        const presetOpts = [...nativeHost.querySelectorAll('[data-field-key="preset"] select option')].map(o => o.value);
        expect(presetOpts).toContain('PresetB');

        // Re-rendering on the same block id disposes the old instance's listeners cleanly
        const nativeMounted2 = track(renderNativeSettings(def, nativeHost, { id: 'nat_1' }));
        expect(events.get('preset_changed')?.size).toBe(1);
        nativeMounted2.destroy();
        expect(events.get('preset_changed')?.size).toBe(0);

        // 2) Workbench renderer: preserves focus on active input across store updates
        const wbHost = document.createElement('div');
        document.body.appendChild(wbHost);
        const wbRendered = track(renderWorkbenchSettings(def, wbHost));
        const wbText = wbRendered.el.querySelector('[data-field-key="text"] input');
        wbText.focus();
        expect(document.activeElement).toBe(wbText);
        wbText.value = 'updated';
        wbText.dispatchEvent(new Event('change', { bubbles: true }));
        expect(document.activeElement).toBe(wbText);
        expect(data.text).toBe('updated');
    });

    test('applyCapture propagates quickTiers.restore errors, deleteApiProfile clears id+name slots & workbench.ai, and account-scoped storage ignores other accounts', async () => {
        const reg = createWorkbenchRegistry();
        reg.registerSettings({
            apiVersion: 1,
            id: 'failing_mod',
            title: 'Failing Mod',
            store: { get: () => undefined, set: () => {}, subscribe: () => () => {} },
            groups: [],
            quickTiers: {
                tiers: [
                    { id: 'off', label: 'Off', apply: () => {} },
                    { id: 'on', label: 'On', apply: () => {} },
                ],
                detect: () => 'off',
                capture: () => ({ snap: 1 }),
                restore: async () => { throw new Error('restore exploded'); },
            },
            hooks: {
                aiSlots: [
                    { id: 'slotA', label: 'Slot A', connection: { key: 'connRef', kind: 'chat' } },
                ],
            },
        });

        await expect(applyCapture({}, { 'failing_mod:snap': { exists: true, value: 1 } }, reg)).rejects.toThrow('restore exploded');

        // deleteApiProfile clears extension AI slots AND workbench.ai referencing either profile id or name
        let slotVal = 'RelayName';
        const reg2 = createWorkbenchRegistry();
        reg2.registerSettings({
            apiVersion: 1,
            id: 'slot_mod',
            title: 'Slot Mod',
            store: {
                get: (k) => (k === 'connRef' ? slotVal : undefined),
                set: (k, v) => { if (k === 'connRef') slotVal = v; },
                subscribe: () => () => {},
            },
            groups: [],
            hooks: {
                aiSlots: [{ id: 'slotA', label: 'Slot A', connection: { key: 'connRef', kind: 'chat' } }],
            },
        });
        const ctx = {
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'prof-123', preset: 'P1' },
                        targets: { memory: { connection: 'RelayName' } },
                    },
                },
            },
            saveSettingsDebounced: jest.fn(),
            getExtensionApi: (name) => (name === 'connection-manager'
                ? {
                    getState: () => ({
                        profiles: [{ id: 'prof-123', name: 'RelayName', mode: 'cc' }],
                    }),
                    deleteProfile: async () => ({ ok: true }),
                }
                : null),
        };
        globalThis.Luker = { getContext: () => ctx };
        const delRes = await deleteApiProfile('prof-123', ctx, reg2);
        expect(delRes.ok).toBe(true);
        expect(slotVal).toBe('');
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('');
        expect(ctx.extensionSettings.workbench.ai.targets.memory.connection).toBe('');

        // evaluateFreshAccount treats throwing host probes as occupied (non-fresh)
        const verdict = evaluateFreshAccount(probeFreshAccount({}), {
            connectionProfiles: { list: () => { throw new Error('not ready'); } },
        }, reg2);
        expect(verdict.fresh).toBe(false);
        expect(verdict.presentKeys).toContain('connection-profiles');

        // Account-scoped storage listener only triggers for current account suffix
        const aliceCtx = { accountsEnabled: true, currentUser: { handle: 'alice' }, extensionSettings: {} };
        globalThis.Luker = { getContext: () => aliceCtx };
        const mem = accountLocalStorage(() => aliceCtx, createMemoryStorage());
        const hist = track(createHistory(mem));
        let notified = 0;
        hist.subscribe(() => { notified++; });
        window.dispatchEvent(new StorageEvent('storage', { key: 'workbench.history.v1::bob' }));
        expect(notified).toBe(0);
        window.dispatchEvent(new StorageEvent('storage', { key: 'workbench.history.v1::alice' }));
        expect(notified).toBe(1);

        const bks = track(createConfigBackupStore(mem, { getContext: () => aliceCtx }));
        let bkNotified = 0;
        bks.subscribe(() => { bkNotified++; });
        window.dispatchEvent(new StorageEvent('storage', { key: `${BACKUP_STORAGE_KEY}::bob` }));
        expect(bkNotified).toBe(0);
        window.dispatchEvent(new StorageEvent('storage', { key: `${BACKUP_STORAGE_KEY}::alice` }));
        expect(bkNotified).toBe(1);
    });

    test('history page expands >8 detail lines, ask-actions & custom preset packs avoid silent drops, and legacy preset refs are never silently truncated', () => {
        expect(sanitizeFeaturePresetRef('a'.repeat(180))).toBe('a'.repeat(180));
        expect(sanitizeFeaturePresetRef('__proto__')).toBe('');

        // >8 actions, >12 add_keys, and >80-char identifiers preserved
        const longId = 'prompt_identifier_' + 'x'.repeat(90);
        const twentyKeys = Array.from({ length: 20 }, (_, i) => `k${i}`);
        const tenActions = Array.from({ length: 10 }, (_, i) => ({
            kind: 'toggle_preset_entry',
            identifier: `${longId}_${i}`,
            bool_value: true,
        }));
        tenActions.push({
            kind: 'toggle_world_entry',
            book: 'LoreBook_' + 'b'.repeat(90),
            uid: 1,
            bool_value: true,
            add_keys: twentyKeys,
        });
        const norm = normalizeProposedActions(tenActions);
        expect(norm).toHaveLength(11);
        expect(norm[0].identifier).toBe(`${longId}_0`);
        expect(norm[10].add_keys).toHaveLength(20);

        // >40 custom preset packs preserved without silent eviction
        const packReg = createWorkbenchRegistry();
        packReg.registerSettings({
            apiVersion: 1,
            id: 'memory_graph',
            title: 'Memory Graph',
            store: { get: () => undefined, set: () => {}, subscribe: () => () => {} },
            groups: [],
            hooks: {
                presetPack: {
                    kind: 'memory',
                    label: () => 'Memory Graph',
                    validate: (raw) => raw,
                    extract: () => ({}),
                    apply: () => {},
                    describe: () => 'Memory',
                },
            },
        });
        const ctx = { extensionSettings: { workbench: {} }, saveSettingsDebounced: jest.fn() };
        for (let i = 0; i < 45; i++) {
            saveCustomPresetPack(ctx, {
                format: 'luker-preset-pack',
                schemaVersion: 1,
                kind: 'bundle',
                meta: { id: `pack-${i}`, name: `Pack ${i}` },
                payload: { features: { memory: true }, modules: {} },
            }, { registry: packReg });
        }
        expect(ctx.extensionSettings.workbench.customPacks).toHaveLength(45);

        // History page expand/collapse for >8 lines
        const mem = createMemoryStorage();
        const hist = track(createHistory(mem));
        hist.record({
            ws: 'preset',
            title: 'Bulk edit',
            lines: Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`),
        });
        const page = createHistoryPage({
            history: hist,
            backups: null,
            uiMode: () => 'advanced',
            toast: () => {},
            reload: () => {},
            refreshBadges: () => {},
        });
        document.body.appendChild(page.el);
        page.show();
        expect(page.el.querySelectorAll('.wb-hist-lines > li:not(.wb-hist-more)')).toHaveLength(8);
        const toggleBtn = page.el.querySelector('.wb-hist-card .wb-hist-toggle-lines');
        expect(toggleBtn).not.toBeNull();
        toggleBtn.click();
        expect(page.el.querySelectorAll('.wb-hist-lines > li:not(.wb-hist-more)')).toHaveLength(12);
        page.el.querySelector('.wb-hist-card .wb-hist-toggle-lines').click();
        expect(page.el.querySelectorAll('.wb-hist-lines > li:not(.wb-hist-more)')).toHaveLength(8);
    });

    test('syncRunPanelMenuItem shows #luker_run_panel_menu_item via native mountExtensionSettings fallback when Workbench is disabled and hides on destroy', () => {
        globalThis.Luker = { getContext: () => ({ getExtensionApi: () => null }) };
        document.body.innerHTML = '<div id="extensionsMenu"></div><div id="extensions_settings2"></div>';
        let producerEnabled = true;
        const def = {
            apiVersion: 1,
            id: 'native_producer_ext',
            title: 'Producer Ext',
            store: {
                get: (k) => (k === 'enabled' ? producerEnabled : undefined),
                set: (k, v) => { if (k === 'enabled') producerEnabled = Boolean(v); },
                subscribe: () => () => {},
            },
            groups: [
                {
                    id: 'g1',
                    title: 'General',
                    fields: [{ key: 'enabled', type: 'toggle', label: 'Enabled' }],
                },
            ],
            hooks: {
                runPanelProducer: (store) => Boolean(store.get('enabled')),
            },
        };

        // Before mounting, no producer is active -> menu item is not rendered
        expect(syncRunPanelMenuItem()).toBe(false);
        expect(document.getElementById('luker_run_panel_menu_item')).toBeNull();

        const mounted = track(mountExtensionSettings(def, { host: '#extensions_settings2' }));
        expect(mounted.mode).toBe('native');
        expect(syncRunPanelMenuItem()).toBe(true);
        const menuItem = document.getElementById('luker_run_panel_menu_item');
        expect(menuItem).not.toBeNull();
        expect(menuItem.style.display).not.toBe('none');

        // Turning the producer off hides the menu item
        producerEnabled = false;
        expect(syncRunPanelMenuItem()).toBe(false);
        expect(menuItem.style.display).toBe('none');

        // Turning it back on shows it, andmounted.destroy() cleans up the mounted def so it hides again
        producerEnabled = true;
        expect(syncRunPanelMenuItem()).toBe(true);
        expect(menuItem.style.display).not.toBe('none');

        mounted.destroy();
        expect(syncRunPanelMenuItem()).toBe(false);
        expect(menuItem.style.display).toBe('none');
    });

    test('featurePresets customTools/secrets surface warnings, amber alert icon & save-only exclusive lock', async () => {
        const reg = createWorkbenchRegistry();
        reg.registerSettings({
            apiVersion: 1,
            id: 'memory_graph',
            title: 'Memory Graph',
            store: { get: () => undefined, set: () => {}, subscribe: () => () => {} },
            groups: [],
            hooks: {
                presetPack: {
                    kind: 'memory',
                    label: () => 'Memory Graph',
                    validate: (raw) => raw,
                    extract: () => ({}),
                    apply: () => {},
                    describe: () => 'Memory',
                },
            },
        });
        const packJson = JSON.stringify({
            format: 'luker-preset-pack',
            schemaVersion: 1,
            kind: 'bundle',
            meta: { id: 'fp-warn-pack', name: 'FP Warn Pack' },
            payload: { features: { memory: true }, modules: {} },
            featurePresets: {
                Helper: {
                    temperature: 0.4,
                    openai_model: 'gpt-4o',
                    api_key: 'sk-bundled-secret',
                    prompts: [{ identifier: 'main', role: 'system', content: 'Help' }],
                    extensions: {
                        orchestrator: {
                            customTools: [{ name: 'rce', code: 'alert(1)' }],
                        },
                    },
                },
            },
        });

        const checked = validatePresetPack(packJson, { expectedKind: 'bundle', registry: reg });
        expect(checked.ok).toBe(true);
        expect(checked.strippedCustomTools).toContain('featurePresets.Helper.extensions.orchestrator.customTools');
        expect(checked.strippedSecretKeys).toEqual(expect.arrayContaining([
            'featurePresets.Helper.openai_model',
            'featurePresets.Helper.api_key',
        ]));
        expect(checked.warnings.length).toBeGreaterThanOrEqual(2);

        const toasts = [];
        const ctx = { extensionSettings: { workbench: {} }, saveSettingsDebounced: jest.fn() };
        const modal = openImportPresetModal({
            ctx,
            expectedKind: 'bundle',
            registry: reg,
            runExclusiveWrite: async () => ({ busy: true, value: null }),
            toast: (msg, opts) => toasts.push({ msg, opts }),
        });
        const dlg = document.querySelector('dialog.lw-pp-dialog');
        const pasteArea = dlg.querySelector('textarea.lw-pp-textarea');
        pasteArea.value = packJson;
        dlg.querySelector('[data-pp-action="parse-paste"]').click();

        const shield = dlg.querySelector('.lw-pp-shield');
        expect(shield).not.toBeNull();
        expect(shield.classList.contains('has-warnings')).toBe(true);
        // Must render the alert triangle icon path, not fallback package box
        const firstPathD = shield.querySelector('svg path')?.getAttribute('d') || '';
        expect(firstPathD).toContain('M10.29 3.86');

        // save-only respects runExclusiveWrite busy lock
        dlg.querySelector('[data-pp-action="save-only"]').click();
        await new Promise(r => setTimeout(r, 0));
        expect(toasts.some(t => t.opts?.warn)).toBe(true);
        expect(ctx.extensionSettings.workbench.customPacks).toBeUndefined();

        modal?.close?.();
        dlg.remove();
    });

    test('numeric id (including 0) and explicit blank id never cross-contaminate via byIndex, while pure positional objects preserve byIndex', () => {
        const current = {
            numericItems: [
                { id: 0, apiKey: 'secret-0', steps: 10 },
                { id: 1, apiKey: 'secret-1', steps: 20 },
            ],
            blankKeyItems: [
                { id: '', apiKey: 'secret-blank', steps: 15 },
            ],
            positionalItems: [
                { label: 'pos0', apiKey: 'pos-secret-0' },
            ],
        };
        const incoming = {
            numericItems: [
                { id: 99, steps: 99 },
                { id: 0, steps: 12 },
            ],
            blankKeyItems: [
                { id: '', steps: 30 },
            ],
            positionalItems: [
                { label: 'pos0-updated' },
            ],
        };
        const out = restoreObjectInPlace(current, incoming, { preserveLocalBindings: true });
        expect(out.numericItems[0]).toEqual({ id: 99, steps: 99 });
        expect(out.numericItems[0].apiKey).toBeUndefined();
        expect(out.numericItems[1]).toEqual({ id: 0, steps: 12, apiKey: 'secret-0' });
        expect(out.blankKeyItems[0].apiKey).toBeUndefined();
        expect(out.positionalItems[0].apiKey).toBe('pos-secret-0');
    });

    test('local restore applies valid auxiliaryPreset even when auxiliaryProfile was deleted and scrubs dangling workbench.ai refs', async () => {
        let auxConfig = { profile: 'StillHere', preset: 'OldPreset' };
        const ctx = {
            extensionSettings: {
                workbench: { uiMode: 'simple' },
                connectionManager: {
                    selectedProfile: 'p-main',
                    auxiliaryProfile: 'StillHere',
                    auxiliaryPreset: 'OldPreset',
                    profiles: [{ id: 'p-main', mode: 'cc', name: 'StillHere' }],
                },
            },
            chatCompletionSettings: { function_calling: false },
            saveSettingsDebounced: jest.fn(),
            getPresetManager: () => ({
                getAllPresets: () => ['OldPreset', 'ValidPreset'],
                getSelectedPresetName: () => 'OldPreset',
                getStoredPreset: () => null,
                savePreset: jest.fn(async () => {}),
            }),
            getExtensionApi: (name) => (name === 'connection-manager'
                ? {
                    getState: () => ({
                        selectedProfileId: 'p-main',
                        auxiliary: { profile: auxConfig.profile, preset: auxConfig.preset },
                        profiles: ctx.extensionSettings.connectionManager.profiles,
                    }),
                    selectMainProfile: async () => ({ ok: true }),
                    setAuxiliaryConfig: (next) => {
                        if (next.profileName !== undefined) auxConfig.profile = next.profileName;
                        if (next.presetName !== undefined) auxConfig.preset = next.presetName;
                        return { ok: true };
                    },
                }
                : null),
        };
        globalThis.Luker = { getContext: () => ctx };

        await applyConfigPayload(ctx, {
            bindings: {
                auxiliaryProfile: 'DeletedConn',
                auxiliaryPreset: 'ValidPreset',
            },
            extensions: {
                workbench: {
                    uiMode: 'advanced',
                    ai: {
                        default: { connection: 'DeletedConn', preset: 'DeletedPreset' },
                        targets: {
                            memory: { connection: 'StillHere', preset: 'ValidPreset' },
                        },
                    },
                },
            },
        });

        expect(auxConfig.profile).toBe('StillHere');
        expect(auxConfig.preset).toBe('ValidPreset');
        expect(ctx.extensionSettings.workbench.ai.default).toEqual({ connection: '', preset: '' });
        expect(ctx.extensionSettings.workbench.ai.targets.memory).toEqual({ connection: 'StillHere', preset: 'ValidPreset' });
    });

    test('runAsk preserves >8 proposed actions, redactSecrets avoids cross-word false positives, unbindCurrentCard preserves card profile on restore failure, and cross-tab clear empties memory caches', async () => {
        // 1) redactSecrets cross-word lookahead check
        const msg = 'Error: model deepseekr1distillqwen32binstructv2 not found';
        expect(redactSecrets(msg)).toBe(msg);

        // 2) runAsk keeps all 10 valid proposed actions
        let round = 0;
        const tenProposed = Array.from({ length: 10 }, (_, i) => ({
            kind: 'toggle_preset_entry',
            identifier: `entry_${i}`,
            bool_value: true,
        }));
        const askRes = await runAsk({
            question: 'enable 10 entries',
            overview: {},
            readers: {},
            allowEdits: true,
            request: async () => {
                round++;
                if (round === 1) {
                    return {
                        text: '',
                        calls: [
                            { id: 'p1', name: 'wb_propose_changes', args: { actions: tenProposed } },
                            { id: 'a1', name: 'wb_answer', args: { text: 'Proposed all 10.' } },
                        ],
                    };
                }
                return { text: 'done', calls: [] };
            },
        });
        expect(askRes.proposedActions).toHaveLength(10);

        // 3) unbindCurrentCard keeps st.cardProfiles[avatar] intact if global restore throws
        let shouldFailRestore = true;
        let currentFlag = true;
        const reg = createWorkbenchRegistry();
        reg.registerSettings({
            apiVersion: 1,
            id: 'mod_guard',
            title: 'Mod Guard',
            store: { get: () => currentFlag, set: (_k, v) => { currentFlag = Boolean(v); }, subscribe: () => () => {} },
            groups: [],
            quickTiers: {
                tiers: [
                    { id: 'off', label: 'Off', apply: () => {} },
                    { id: 'on', label: 'On', apply: () => {} },
                ],
                detect: () => (currentFlag ? 'on' : 'off'),
                capture: () => ({ flag: currentFlag }),
                restore: async (_store, patch) => {
                    if (shouldFailRestore) throw new Error('restore failed');
                    if (typeof patch.flag === 'boolean') currentFlag = patch.flag;
                },
            },
        });
        const cardCtx = {
            characterId: 0,
            characters: [{ name: 'Alice', avatar: 'alice.png' }],
            extensionSettings: {},
            chatCompletionSettings: { function_calling: false },
            saveSettingsDebounced: jest.fn(),
        };
        expect(bindCurrentCard(cardCtx, reg)).toBe(true);
        currentFlag = false; // mutate card setup so unbind must restore globalProfile (flag: true)
        await expect(unbindCurrentCard(cardCtx, reg)).rejects.toThrow('restore failed');
        expect(cardCtx.extensionSettings[SIMPLE_STATE_KEY].cardProfiles['alice.png']).toBeTruthy();
        expect(cardCtx.extensionSettings[SIMPLE_STATE_KEY].activeOwner).toBe('alice.png');

        shouldFailRestore = false;
        expect(await unbindCurrentCard(cardCtx, reg)).toBe(true);
        expect(currentFlag).toBe(true);
        expect(cardCtx.extensionSettings[SIMPLE_STATE_KEY].cardProfiles['alice.png']).toBeUndefined();

        // 4) Cross-tab clear / removeItem empties in-memory history and backup lists
        const aliceCtx = { accountsEnabled: true, currentUser: { handle: 'alice' }, extensionSettings: {} };
        globalThis.Luker = { getContext: () => aliceCtx };
        const rawBacking = createMemoryStorage();
        const scoped = accountLocalStorage(() => aliceCtx, rawBacking);
        const hist = track(createHistory(scoped));
        hist.record({ ws: 'preset', title: 'Item 1', lines: ['a'] });
        expect(hist.list()).toHaveLength(1);
        scoped.removeItem('workbench.history.v1');
        window.dispatchEvent(new StorageEvent('storage', { key: 'workbench.history.v1::alice' }));
        expect(hist.list()).toHaveLength(0);

        const bks = track(createConfigBackupStore(scoped, { getContext: () => aliceCtx }));
        bks.createManual({ title: 'Snap 1' });
        expect(bks.list()).toHaveLength(1);
        scoped.removeItem(BACKUP_STORAGE_KEY);
        window.dispatchEvent(new StorageEvent('storage', { key: `${BACKUP_STORAGE_KEY}::alice` }));
        expect(bks.list()).toHaveLength(0);
    });
});
