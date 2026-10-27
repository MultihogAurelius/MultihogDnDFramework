import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildPanelMarkup } from '../src/ui/panel/panel-markup.js';
import {
    isCyoaEnabled,
    isLorebookAgentRuntimeActive,
    isLocationMappingEnabled,
    LOCATION_MAPPING_SECTION_TAG,
} from '../src/state/section-enabled.js';

const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const hooksSource = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');
const routerSource = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
const panelBuilderSource = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
const companionSource = readFileSync(new URL('../adventure-companion.js', import.meta.url), 'utf8');
const chatLoaderSource = readFileSync(new URL('../src/features/chat/chat-state-loader.js', import.meta.url), 'utf8');

describe('master framework power button', () => {
    it('exposes only one panel power button on the main header', () => {
        const markup = buildPanelMarkup({
            agentPanelCollapsedClass: '',
            settings: {
                enabled: true,
                routerEnabled: true,
                currentMemo: '',
                lastDelta: '',
            },
        });

        expect(markup).toContain('id="rpg-tracker-enable-btn"');
        expect(markup).toContain('Disable Multihog Framework');
        expect(markup).not.toContain('id="rt-agent-router-enable-btn"');
        expect(markup).not.toContain('Enable Lorebook Agent');
        expect(markup).not.toContain('Disable Lorebook Agent');
        expect(panelBuilderSource).not.toContain("queryAgentUi('#rt-agent-router-enable-btn')");
        expect(panelBuilderSource).not.toContain("s.routerEnabled = !s.routerEnabled");
    });

    it('requires both master power and LA preference for Lorebook Agent runtime', () => {
        expect(isLorebookAgentRuntimeActive({
            enabled: true,
            routerEnabled: true,
        })).toBe(true);
        expect(isLorebookAgentRuntimeActive({
            enabled: false,
            routerEnabled: true,
        })).toBe(false);
        expect(isLorebookAgentRuntimeActive({
            enabled: true,
            routerEnabled: false,
        })).toBe(false);
        expect(isLorebookAgentRuntimeActive({
            enabled: false,
            routerEnabled: false,
        })).toBe(false);
    });

    it('keeps CYOA and Persistent Maps dead when master power is off', () => {
        const settings = {
            enabled: false,
            routerEnabled: true,
            syspromptModules: {
                CYOA_mode: true,
                [LOCATION_MAPPING_SECTION_TAG]: true,
            },
        };
        expect(isCyoaEnabled(settings)).toBe(false);
        expect(isLocationMappingEnabled(settings)).toBe(false);
        expect(isLorebookAgentRuntimeActive(settings)).toBe(false);
    });

    it('no longer gates a browser interceptor or generation-ended LA after Stage 1D', () => {
        expect(hooksSource).not.toContain('const routerActive = isLorebookAgentRuntimeActive(settings)');
        expect(hooksSource).not.toContain('composition must be read-only');
        expect(hooksSource).not.toContain('if (isLorebookAgentRuntimeActive(settings) && !skipInjection)');
        expect(hooksSource).not.toContain('if (isLorebookAgentRuntimeActive(settings) && !settings.routerNativeKeywordActivation)');
        expect(hooksSource).not.toContain('if (!settings.worldProgressionEnabled || !isLorebookAgentRuntimeActive(settings)) return');
        expect(hooksSource).toContain('if (!isLorebookAgentRuntimeActive(settings))');
        expect(hooksSource).not.toMatch(/const routerActive = !!settings\.routerEnabled/);
    });

    it('keeps router passes and keyword scans server-owned without global book mutations during chat load', () => {
        expect(routerSource).toContain('return isLorebookTaskRunning()');
        expect(routerSource).not.toContain('_routerRunning');
        expect(routerSource).not.toContain('scanAssistantOutputForKeywords');
        const postTurn = readFileSync(new URL('../../../../../src/multihog/post-turn-executor.js', import.meta.url), 'utf8');
        expect(postTurn).toContain("if (job.kind === 'keyword-activation')");
        expect(companionSource).not.toContain('executeCompanionAction');
        expect(companionSource).toContain('capture: captureCompanionRequest');
        expect(chatLoaderSource).not.toContain('disableManagedEntries');
    });

    it('leaves managed Main unchanged and aborts agents when master power turns off', () => {
        expect(indexSource).not.toContain('handleTrackerEnabledChange');
        expect(panelBuilderSource).not.toContain('handleTrackerEnabledChange');
        expect(indexSource).toContain('bindRuntimePower(document)');
        expect(panelBuilderSource).toContain('bindRuntimePower(document)');
        const server = readFileSync(new URL('../../../../../src/multihog/repository.js', import.meta.url), 'utf8');
        const body = server.split('commitRuntimePower(input = {})')[1].split('abortGeneration(runId')[0];
        expect(body).toContain("json_extract(r.prompt_snapshot_json, '$.mode') = 'manual'");
        expect(body).toContain("j.kind IN ('lorebook-agent', 'map-updater', 'map-evolution')");
        expect(body).not.toContain('routerEnabled');
        expect(body).not.toContain('Sysprompt');
    });

    it('dims Lorebook Agent from master power without clearing the LA preference', () => {
        const renderer = readFileSync(new URL('../../../multihog/runtime-status.js', import.meta.url), 'utf8');
        expect(renderer).toContain("fields: ['enabled', 'paused', 'routerEnabled']");
        expect(renderer).toContain("classList.toggle('is-agent-disabled', !enabled || !state.routerEnabled)");
        expect(renderer).toContain('lore.checked = Boolean(state.routerEnabled)');
        expect(indexSource).not.toContain('updateAgentPanelDisabledRef');
        expect(panelBuilderSource).not.toContain('updateAgentPanelDisabledRef');
        expect(panelBuilderSource).toContain('renderRuntimeStatus()');
        expect(indexSource).not.toContain('syncCampaignPrefixAndWorldsForChat');
        expect(indexSource).not.toContain('refreshExtensionPrompt');
        expect(indexSource).not.toContain("setExtensionPrompt('rpg_tracker_lore'");
    });
});
