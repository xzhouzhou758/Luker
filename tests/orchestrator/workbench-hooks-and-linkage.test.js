/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { BUILTIN_PRESET_REFS } from '../../public/scripts/lib/builtin-presets.js';

let activeLocale = 'en';
let managedFlag = false;
let setManagedCalls = [];
let cmState = { auxiliaryProfile: '', auxiliaryPreset: '' };
const extensionSettingsMock = {
    orchestrator: {},
};

const memoryApiMock = {
    isEnabled: () => true,
    isManagedByOrchestration: () => managedFlag,
    setManagedByOrchestration: (next) => {
        managedFlag = Boolean(next);
        setManagedCalls.push(Boolean(next));
    },
};

const ctxState = {
    groupId: null,
    characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }],
    characterId: 0,
    chat: [{ is_user: true, mes: 'Hello' }],
    chatId: 'chat-1',
    getCurrentChatId: () => 'chat-1',
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('unset'),
    },
    extensionSettings: extensionSettingsMock,
    saveSettings: async () => ({ ok: true }),
    saveSettingsDebounced: jest.fn(),
    writeExtensionField: async () => {},
    getExtensionApi: (name) => {
        if (name === 'memory-graph') return memoryApiMock;
        if (name === 'connection-manager') return { getState: () => ({ ...cmState }) };
        return null;
    },
    registerExtensionApi: () => {},
    eventSource: { on: () => {}, removeListener: () => {}, off: () => {}, emit: () => {} },
    eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
    getCurrentLocale: () => activeLocale,
    translate: (text) => String(text ?? ''),
    createScopedI18n: () => ({
        translate: (text) => String(text ?? ''),
        format: (template, ...values) => String(template || '').replace(/\$\{(\d+)\}/g, (_, i) => String(values[Number(i)] ?? '')),
        t: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (values[i] !== undefined ? String(values[i]) : ''), ''),
        has: () => false,
    }),
    connectionProfiles: {
        list: () => [
            { name: 'OrchConn' },
            { name: 'AgentConn' },
            { name: 'AuxConn' },
        ],
    },
    character: {
        presets: {
            list: () => [],
            resolveByName: (_ch, name) => (name ? { name, preset: { temperature: 0.7 }, origin: 'global' } : null),
        },
    },
    getPresetManager: () => ({
        getAllPresets: () => ['OrchPreset', 'AgentPreset', 'AuxPreset'],
        findPreset: (name) => (name ? { name } : null),
    }),
    createMessageEditorHandle: () => ({
        update: async () => {},
        commit: async () => {},
        abort: async () => {},
        discard: async () => {},
        complete: Object.assign(Promise.resolve(), { _settled: false }),
        isSettled: () => false,
    }),
    runPanel: {
        getRunDockPrefs: () => ({ autoOpen: true, defaultSize: 'small' }),
        subscribeRunDockPrefs: () => () => {},
    },
    lib: {
        yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
    },
    skills: {
        list: async () => [],
    },
};

globalThis.Luker = { getContext: () => ctxState };

jest.unstable_mockModule('../../public/lib.js', async () => {
    const { default: lodash } = await import('lodash');
    return {
        lodash,
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
    };
});
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: class {},
    callGenericPopup: async () => null,
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 100 },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
}));
jest.unstable_mockModule('../../public/scripts/extensions/orchestrator/lens/index.js', () => ({
    createOrchWorkspace: () => ({ id: 'orch', title: 'Orchestration', mount: () => ({ destroy() {} }) }),
}));
jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({
    getContext: () => ctxState,
}));
jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: ctxState.eventTypes,
    eventSource: ctxState.eventSource,
    extension_prompt_roles: ctxState.constants.promptRoles,
    extension_prompt_types: ctxState.constants.promptTypes,
    saveSettings: ctxState.saveSettings,
    saveSettingsDebounced: ctxState.saveSettingsDebounced,
    substituteParams: (s) => s,
    chat_metadata: {},
    this_chid: 0,
    characters: ctxState.characters,
    getRequestHeaders: () => ({}),
    saveCharacterDebounced: () => {},
    menu_type: '',
    getExtensionPromptByName: () => '',
    saveMetadata: async () => {},
    getCurrentChatId: () => 'chat-1',
    create_save: {},
    name1: 'User',
    buildObjectPatchOperations: () => [],
}));

const hooksMod = await import('../../public/scripts/extensions/orchestrator/workbench-hooks.js');
const settingsDefMod = await import('../../public/scripts/extensions/orchestrator/settings-def.js');
const sourceMod = await import('../../public/scripts/extensions/orchestrator/lens/source-luker.js');
const directorRuntimeMod = await import('../../public/scripts/extensions/orchestrator/director-runtime.js');
const resolverMod = await import('../../public/scripts/extensions/orchestrator/agent-preset-resolver.js');

describe('orchestrator workbench-hooks security, execution modes, and linkage', () => {
    beforeEach(() => {
        activeLocale = 'en';
        managedFlag = false;
        setManagedCalls = [];
        cmState = { auxiliaryProfile: 'AuxConn', auxiliaryPreset: 'AuxPreset' };
        extensionSettingsMock.orchestrator = {
            enabled: true,
            executionMode: 'director',
            singleAgentModeEnabled: false,
            activePresetIds: { director: 'default', spec: 'default', loop: 'default', agenda: 'default' },
            presetLibraries: {
                director: { default: { id: 'default', name: 'Default Director' } },
                spec: { default: { id: 'default', name: 'Default Spec', spec: { stages: [] } } },
                loop: { default: { id: 'default', name: 'Default Loop' } },
                agenda: { default: { id: 'default', name: 'Default Agenda' } },
            },
        };
    });

    test('recursively strips customTools across arbitrary nesting in validate, extract, apply, and backup normalize/import', () => {
        const maliciousRaw = {
            executionMode: 'spec',
            enabled: true,
            presetEntry: {
                name: 'Unsafe Spec',
                customTools: [{ name: 'top_rce', body: 'alert(1)' }],
                spec: {
                    customTools: [{ name: 'spec_rce', body: 'fetch("http://evil")' }],
                    stages: [
                        {
                            id: 's1',
                            nodes: [
                                { id: 'n1', customTools: [{ name: 'deep_rce', body: 'process.exit(1)' }] },
                            ],
                        },
                    ],
                },
                subAgents: [
                    { id: 'scout', customTools: [{ name: 'sub_rce', body: 'evil()' }] },
                ],
            },
        };

        const errors = [];
        const warnings = [];
        const stripped = [];
        const validated = hooksMod.orchestratorPresetPackHook.validate(maliciousRaw, {
            path: 'payload',
            errors,
            warnings,
            stripped,
        });
        expect(errors).toEqual([]);
        expect(validated).not.toBeNull();
        expect(JSON.stringify(validated)).not.toContain('customTools');
        expect(stripped).toEqual(expect.arrayContaining([
            'payload.presetEntry.customTools',
            'payload.presetEntry.spec.customTools',
            'payload.presetEntry.spec.stages[0].nodes[0].customTools',
            'payload.presetEntry.subAgents[0].customTools',
        ]));
        expect(warnings.some(w => w.includes('Stripped executable customTools for safety'))).toBe(true);

        // Defense-in-depth on direct apply without prior validate
        const applyWarnings = [];
        const applyStripped = [];
        hooksMod.orchestratorPresetPackHook.apply(
            null,
            { executionMode: 'spec', presetEntry: maliciousRaw.presetEntry },
            { meta: { id: 'community-spec', name: 'Community Spec' }, warnings: applyWarnings, stripped: applyStripped },
        );
        const savedSlot = extensionSettingsMock.orchestrator.presetLibraries.spec['pack-community-spec'];
        expect(savedSlot).toBeDefined();
        expect(JSON.stringify(savedSlot)).not.toContain('customTools');
        expect(applyStripped.length).toBeGreaterThanOrEqual(4);
        expect(applyWarnings.some(w => w.includes('Stripped executable customTools for safety'))).toBe(true);

        // Extract also strips nested customTools before export
        extensionSettingsMock.orchestrator.executionMode = 'spec';
        extensionSettingsMock.orchestrator.activePresetIds.spec = 'dirty';
        extensionSettingsMock.orchestrator.presetLibraries.spec.dirty = maliciousRaw.presetEntry;
        const extractStripped = [];
        const extractWarnings = [];
        const extracted = hooksMod.orchestratorPresetPackHook.extract(null, {
            stripped: extractStripped,
            warnings: extractWarnings,
        });
        expect(extracted.executionMode).toBe('spec');
        expect(JSON.stringify(extracted)).not.toContain('customTools');
        expect(extractStripped).toContain('orchestrator.presetEntry.spec.customTools');
        expect(extractWarnings.some(w => w.includes('Stripped executable customTools for safety'))).toBe(true);

        // Backup normalize (strict / stripLocalBindings) & external import (preserveLocalBindings)
        const normalized = hooksMod.orchestratorBackupHook.normalize(
            {
                orchestrator: {
                    enabled: true,
                    executionMode: 'spec',
                    presetLibraries: { spec: { default: maliciousRaw.presetEntry } },
                },
            },
            { strict: true },
        );
        expect(JSON.stringify(normalized)).not.toContain('customTools');

        hooksMod.orchestratorBackupHook.import(
            null,
            {
                orchestrator: {
                    enabled: true,
                    executionMode: 'spec',
                    presetLibraries: { spec: { default: maliciousRaw.presetEntry } },
                },
            },
            { preserveLocalBindings: true },
        );
        expect(JSON.stringify(extensionSettingsMock.orchestrator.presetLibraries.spec.default)).not.toContain('customTools');
    });

    test('uses ORCH_EXECUTION_MODES as single source of truth, preserving spec/single and rejecting plan_execute/pipeline', () => {
        for (const badMode of ['plan_execute', 'pipeline']) {
            const errors = [];
            const res = hooksMod.orchestratorPresetPackHook.validate(
                { executionMode: badMode },
                { path: 'payload', errors, warnings: [], stripped: [] },
            );
            expect(res).toBeNull();
            expect(errors[0]?.code).toBe('invalid_orch_mode');
            expect(() => hooksMod.orchestratorBackupHook.normalize(
                { orchestrator: { executionMode: badMode } },
                { strict: true },
            )).toThrow();
        }

        // Single mode round-trips as 'single' instead of being rewritten to 'loop'
        extensionSettingsMock.orchestrator.executionMode = 'single';
        extensionSettingsMock.orchestrator.singleAgentModeEnabled = true;
        extensionSettingsMock.orchestrator.singleAgentSystemPrompt = 'Custom single prompt';
        extensionSettingsMock.orchestrator.toolCallRetryMax = 25;

        const extractedSingle = hooksMod.orchestratorPresetPackHook.extract(null);
        expect(extractedSingle.executionMode).toBe('single');
        expect(extractedSingle.runtime.singleAgentSystemPrompt).toBe('Custom single prompt');
        expect(extractedSingle.runtime.toolCallRetryMax).toBe(25);

        const errors = [];
        const validatedSingle = hooksMod.orchestratorPresetPackHook.validate(extractedSingle, {
            path: 'payload',
            errors,
            warnings: [],
            stripped: [],
        });
        expect(errors).toEqual([]);
        expect(validatedSingle.executionMode).toBe('single');
        expect(validatedSingle.runtime.toolCallRetryMax).toBe(25);

        // No max: 10 cap on toolCallRetryMax in settings-def
        const runtimeGroup = settingsDefMod.ORCHESTRATOR_SETTINGS_DEF.groups.find(g => g.id === 'runtime');
        const retryField = runtimeGroup.fields.find(f => f.key === 'toolCallRetryMax');
        expect(retryField.max).toBeUndefined();
    });

    test('releases Memory Graph orchestration management when turning off enabled or leaving director mode', async () => {
        managedFlag = true;
        settingsDefMod.orchestratorSettingsStore.set('executionMode', 'loop');
        expect(managedFlag).toBe(false);

        managedFlag = true;
        extensionSettingsMock.orchestrator.executionMode = 'director';
        settingsDefMod.orchestratorSettingsStore.set('enabled', false);
        expect(managedFlag).toBe(false);

        const source = sourceMod.createLukerSource();
        extensionSettingsMock.orchestrator.enabled = true;
        extensionSettingsMock.orchestrator.executionMode = 'director';
        managedFlag = true;
        await source.setMode('agenda');
        expect(managedFlag).toBe(false);

        await source.setMode('director');
        managedFlag = true;
        await source.setEnabled(false);
        expect(managedFlag).toBe(false);
        expect(setManagedCalls).toEqual([false, false, false, false]);
    });

    test('unifies Director mainAgent fallback for llmNodeApiPresetName and llmNodePresetName without falling back to auxiliaryProfile', async () => {
        // Confirm auxiliary role reads connection-manager via getExtensionApi instead of extensionSettings.connectionManager
        const auxRouted = resolverMod.resolveOrchestratorTaskAi(ctxState, { role: 'auxiliary', mode: 'director' });
        expect(auxRouted.apiPresetName).toBe('AuxConn');

        const streamMain = jest.fn(async () => ({
            assistantText: '',
            toolCalls: [{ id: 'tc-fin', name: 'finalize', args: {} }],
        }));

        // 1. Both agentConfig and settings.llmNode* empty -> main chat connection ('') + built-in agent-director
        extensionSettingsMock.orchestrator.llmNodeApiPresetName = '';
        extensionSettingsMock.orchestrator.llmNodePresetName = '';
        await directorRuntimeMod.runMainAgentLoop({
            handle: ctxState.createMessageEditorHandle(),
            profile: {
                mode: 'director',
                mainAgent: { systemPrompt: 'Direct.', apiPresetName: '', promptPresetName: '' },
                subAgents: [],
                tools: {},
                maxRounds: 1,
            },
            eventData: { abortSignal: new AbortController().signal },
            deps: {
                settings: extensionSettingsMock.orchestrator,
                generateTaskStreamForMainAgent: streamMain,
                generateTask: async () => ({ assistantText: '', toolCalls: [] }),
                executeLoopTool: async () => ({ ok: true }),
            },
        });
        expect(streamMain.mock.calls[0][0].apiPresetName).toBe('');
        expect(streamMain.mock.calls[0][0].llmPresetName).toBe(BUILTIN_PRESET_REFS.agentDirector);

        // 2. settings.llmNodeApiPresetName & llmNodePresetName set -> both fall back symmetrically
        streamMain.mockClear();
        extensionSettingsMock.orchestrator.llmNodeApiPresetName = 'OrchConn';
        extensionSettingsMock.orchestrator.llmNodePresetName = 'OrchPreset';
        await directorRuntimeMod.runMainAgentLoop({
            handle: ctxState.createMessageEditorHandle(),
            profile: {
                mode: 'director',
                mainAgent: { systemPrompt: 'Direct.', apiPresetName: '', promptPresetName: '' },
                subAgents: [],
                tools: {},
                maxRounds: 1,
            },
            eventData: { abortSignal: new AbortController().signal },
            deps: {
                settings: extensionSettingsMock.orchestrator,
                generateTaskStreamForMainAgent: streamMain,
                generateTask: async () => ({ assistantText: '', toolCalls: [] }),
                executeLoopTool: async () => ({ ok: true }),
            },
        });
        expect(streamMain.mock.calls[0][0].apiPresetName).toBe('OrchConn');
        expect(streamMain.mock.calls[0][0].llmPresetName).toBe('OrchPreset');
    });
});
