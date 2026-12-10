/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';
import { attachWorkbench } from '../_wb-ctx.js';

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: class {},
    callGenericPopup: async () => null,
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 100 },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
}));

const {
    SEARCH_PROVIDERS,
    getSearchProviderDefinition,
    normalizeFieldValue,
    normalizeProviderConfig,
} = await import('../../public/scripts/extensions/search-tools/providers.js');
const { createSearchToolsSettingsUi } = await import('../../public/scripts/extensions/search-tools/settings-ui.js');

function buildSearchDefinition(root) {
    let captured = null;
    const ctx = attachWorkbench({
        extensionSettings: { search_tools: root },
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6 },
        },
        connectionProfiles: { list: () => [] },
        getPresetManager: () => ({ getAllPresets: () => [] }),
        workbench: {
            registerSettings(def) {
                captured = def;
                return { unregister() {} };
            },
        },
    });
    globalThis.Luker = { getContext: () => ctx };
    const ui = createSearchToolsSettingsUi({
        DEFAULT_SETTINGS: { agentSystemPrompt: 'Default search instructions', agentPresetName: '' },
        MODULE_NAME: 'search_tools',
        STATUS_ID: 'search_tools_status',
        STYLE_ID: 'search_tools_style',
        UI_BLOCK_ID: 'search_tools_settings',
        clampInteger: (v, min, max, fb) => {
            const n = Number.parseInt(String(v ?? ''), 10);
            return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb;
        },
        ensureSharedLorebook: async () => null,
        escapeHtml: (x) => String(x ?? ''),
        extension_prompt_roles: ctx.constants.promptRoles,
        getAvailableSearchProviders: () => SEARCH_PROVIDERS,
        getConnectionProfileOptions: () => '',
        getContext: () => ctx,
        getOpenAIPresetOptions: () => '',
        getProviderDefinition: getSearchProviderDefinition,
        getProviderSettings: (st, id) => normalizeProviderConfig(id || st.provider, st.providers?.[id || st.provider]),
        getSettings: () => root,
        hasConfiguredSecret: () => false,
        i18n: (x) => String(x ?? ''),
        listManagedEntries: () => [],
        manuallyDeleteManagedEntries: async () => {},
        manuallyResetManagedEntries: async () => {},
        getManagedEntriesSnapshot: () => [],
        POPUP_TYPE: { DISPLAY: 1 },
        Popup: { show: { confirm: async () => true } },
        normalizeFieldValue,
        normalizeLorebookPosition: (v) => Number(v),
        normalizeLorebookRole: (v) => Number(v),
        normalizeProvider: (v) => getSearchProviderDefinition(v).id,
        normalizeWhitespace: (x) => String(x ?? '').trim(),
        onEnabledChange: () => {},
        openSecretModal: async () => {},
        runConnectivityTest: async () => {},
        saveSettingsDebounced: () => {},
        setProviderSetting: () => {},
        showRunPanel: () => {},
        syncSharedLorebookForCurrentChat: async () => {},
        syncSharedLorebookForLoadedChat: async () => {},
        world_info_position: ctx.constants.wiPosition,
    });
    ui.ensureUi();
    ui.destroy?.();
    if (!captured) throw new Error('search-tools declaration was not captured');
    return captured;
}

describe('search-tools preset pack hook and settings schema contracts', () => {
    test('reads and writes real defaultMaxResults and defaultVisitMaxChars keys and accepts all SEARCH_PROVIDERS', () => {
        const root = {
            enabled: true,
            provider: 'tavily',
            defaultMaxResults: 12,
            defaultVisitMaxChars: 9500,
            autoIncludeInGeneration: true,
            safeSearch: 'moderate',
            agentPresetName: '',
        };
        const def = buildSearchDefinition(root);
        const hook = def.hooks.presetPack;

        // Every registered provider in SEARCH_PROVIDERS is accepted dynamically
        for (const provider of SEARCH_PROVIDERS) {
            const errors = [];
            const validated = hook.validate(
                {
                    provider: provider.id,
                    defaultMaxResults: 15,
                    defaultVisitMaxChars: 12000,
                },
                { path: 'payload', errors },
            );
            expect(errors).toEqual([]);
            expect(validated.provider).toBe(provider.id);
            expect(validated.defaultMaxResults).toBe(15);
            expect(validated.defaultVisitMaxChars).toBe(12000);
        }

        const extracted = hook.extract(def.store);
        expect(extracted.defaultMaxResults).toBe(12);
        expect(extracted.defaultVisitMaxChars).toBe(9500);
        expect(extracted.maxResults).toBeUndefined();
        expect(extracted.visitMaxChars).toBeUndefined();

        hook.apply(def.store, {
            enabled: true,
            provider: 'duckduckgo',
            defaultMaxResults: 6,
            defaultVisitMaxChars: 6000,
        });
        expect(root.provider).toBe('duckduckgo');
        expect(root.defaultMaxResults).toBe(6);
        expect(root.defaultVisitMaxChars).toBe(6000);
    });

    test('does not impose a max: 10 cap on toolCallRetryMax in search-tools settings schema', () => {
        const def = buildSearchDefinition({});
        const agentGroup = def.groups.find(g => g.id === 'agent');
        const retryField = agentGroup.fields.find(f => f.key === 'toolCallRetryMax');
        expect(retryField).toBeDefined();
        expect(retryField.min).toBe(0);
        expect(retryField.max).toBeUndefined();
    });
});
