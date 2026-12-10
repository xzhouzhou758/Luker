/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    installBrowserModuleContext,
    installDomReadyJQuery,
    loadStateErrorsApi,
} from '../util/browser-module-context.js';
import { attachWorkbench } from '../_wb-ctx.js';

installDomReadyJQuery();
globalThis.window = globalThis.window || globalThis;
globalThis.toastr = {
    info: () => null,
    success: () => null,
    warning: () => null,
    error: () => null,
    clear: () => {},
};

const extensionSettingsMock = { memory_graph: {} };
const stateErrors = await loadStateErrorsApi();
const apiMap = new Map();

const runtimeCtx = attachWorkbench({
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    resolveChatStateTarget: () => ({
        is_group: false,
        avatar_url: 'alice.png',
        file_name: 'chat-mg-wb',
    }),
    getCurrentChatId: () => 'chat-mg-wb',
    chat: [{ is_user: true, mes: 'Hello' }],
    characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }],
    characterId: 0,
    groupId: null,
    extensionSettings: extensionSettingsMock,
    loadWorldInfo: jest.fn(async () => ({ entries: {} })),
    saveWorldInfo: jest.fn(async () => {}),
    saveSettings: async () => ({ ok: true }),
    saveSettingsDebounced: jest.fn(),
    writeExtensionField: async () => {},
    getExtensionApi: (name) => apiMap.get(name) || null,
    registerExtensionApi: (name, api) => apiMap.set(name, api),
    eventSource: { on: () => {}, removeListener: () => {}, off: () => {}, emit: () => {} },
    eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
    getCurrentLocale: () => 'en',
    translate: (text) => String(text ?? ''),
    createScopedI18n: () => ({
        translate: (text) => String(text ?? ''),
        format: (template, ...values) => String(template || '').replace(/\$\{(\d+)\}/g, (_, i) => String(values[Number(i)] ?? '')),
        t: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (values[i] !== undefined ? String(values[i]) : ''), ''),
        has: () => false,
    }),
    stateErrors,
    worldInfoEntry: { template: {}, setGlobalSelection: () => {} },
    connectionProfiles: { list: () => [] },
    getPresetManager: () => ({ getAllPresets: () => [], findPreset: () => null }),
});

installBrowserModuleContext(runtimeCtx);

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
jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({
    getContext: () => runtimeCtx,
}));

const hooksMod = await import('../../public/scripts/extensions/memory-graph/workbench-hooks.js');
const tiersMod = await import('../../public/scripts/extensions/memory-graph/simple-tiers.js');
const presetsMod = await import('../../public/scripts/extensions/memory-graph/lens/simple-presets.js');
const settingsDefMod = await import('../../public/scripts/extensions/memory-graph/settings-def.js');
const settingsEventsMod = await import('../../public/scripts/extensions/memory-graph/settings-events.js');

describe('memory-graph workbench-hooks, shared matchers, and orchestration management', () => {
    beforeEach(() => {
        extensionSettingsMock.memory_graph = {
            enabled: true,
            autoExtractionEnabled: true,
            autoCompressionEnabled: false,
            recallEnabled: true,
            recallMethod: 'rag',
            llmVisibleRecentMessages: 14,
            nodeTypeSchema: null,
        };
        delete extensionSettingsMock.memory_lens;
    });

    test('normalizes deprecated recallMethod hybrid -> rag across backup and preset pack and notifies after import', () => {
        const normalizedBackup = hooksMod.memoryBackupHook.normalize(
            { memory_graph: { enabled: true, recallMethod: 'hybrid' } },
            { strict: true },
        );
        expect(normalizedBackup.memory_graph.recallMethod).toBe('rag');

        const errors = [];
        const validatedPack = hooksMod.memoryPresetPackHook.validate(
            { recallMethod: 'hybrid', recallEnabled: true },
            { path: 'payload', errors, warnings: [], stripped: [] },
        );
        expect(errors).toEqual([]);
        expect(validatedPack.recallMethod).toBe('rag');

        let notifiedCount = 0;
        const off = settingsEventsMod.subscribeMemorySettings(() => {
            notifiedCount += 1;
        });
        try {
            hooksMod.memoryBackupHook.import(null, {
                memory_graph: { enabled: true, recallMethod: 'hybrid', llmVisibleRecentMessages: 8 },
            });
            expect(extensionSettingsMock.memory_graph.recallMethod).toBe('rag');
            expect(notifiedCount).toBeGreaterThanOrEqual(1);

            const beforePackApply = notifiedCount;
            extensionSettingsMock.memory_graph.recallMethod = 'hybrid';
            const extracted = hooksMod.memoryPresetPackHook.extract(null);
            expect(extracted.recallMethod).toBe('rag');

            hooksMod.memoryPresetPackHook.apply(null, validatedPack);
            expect(extensionSettingsMock.memory_graph.recallMethod).toBe('rag');
            expect(notifiedCount).toBeGreaterThan(beforePackApply);
        } finally {
            off();
        }
    });

    test('setManagedByOrchestration uses explicit flag and snapshot without overwriting llmVisibleRecentMessages or turning on user-disabled switches', () => {
        expect(tiersMod.isManagedByOrchestration()).toBe(false);

        tiersMod.setManagedByOrchestration(true);
        expect(tiersMod.isManagedByOrchestration()).toBe(true);
        expect(extensionSettingsMock.memory_graph.managedByOrchestration).toBe(true);
        expect(extensionSettingsMock.memory_graph.autoExtractionEnabled).toBe(false);
        expect(extensionSettingsMock.memory_graph.autoCompressionEnabled).toBe(false);
        expect(extensionSettingsMock.memory_graph.recallEnabled).toBe(false);
        // Must NEVER overwrite user's floor-hiding / visible window setting
        expect(extensionSettingsMock.memory_graph.llmVisibleRecentMessages).toBe(14);

        tiersMod.setManagedByOrchestration(false);
        expect(tiersMod.isManagedByOrchestration()).toBe(false);
        // Restores user's original state: autoExtractionEnabled=true, autoCompressionEnabled=false (remains false!), recallEnabled=true
        expect(extensionSettingsMock.memory_graph.autoExtractionEnabled).toBe(true);
        expect(extensionSettingsMock.memory_graph.autoCompressionEnabled).toBe(false);
        expect(extensionSettingsMock.memory_graph.recallEnabled).toBe(true);
        expect(extensionSettingsMock.memory_graph.llmVisibleRecentMessages).toBe(14);
    });

    test('shares filter/template matchers and declares default schemaTemplate + plugin-only preset-ref builtins', () => {
        tiersMod.applyFilterMode('think-only');
        expect(tiersMod.detectFilterMode()).toBe('think-only');
        expect(presetsMod.matchMemoryFilterPreset(extensionSettingsMock.memory_lens?.tagFilter)).toBe('think-only');

        tiersMod.applyFilterMode('think-and-ui');
        expect(tiersMod.detectFilterMode()).toBe('think-and-ui');
        expect(presetsMod.matchMemoryFilterPreset(extensionSettingsMock.memory_lens?.tagFilter)).toBe('think-and-ui');

        const allFields = settingsDefMod.MEMORY_SETTINGS_DEF.groups.flatMap(g => g.fields || []);
        const schemaTplField = allFields.find(f => f.key === 'schemaTemplate');
        const tplValues = schemaTplField.options().map(opt => opt.value);
        expect(tplValues).toContain('default');

        const presetRefFields = allFields.filter(f => f.type === 'preset-ref');
        expect(presetRefFields.map(f => f.key)).toEqual([
            'extractPresetName',
            'recallPresetName',
            'ragRewriteLlmPresetName',
            'requestLlmPresetName',
        ]);
        for (const field of presetRefFields) {
            expect(field.builtin).toBe('plugin-only');
        }
    });
});
