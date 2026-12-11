import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('first-party runtime', () => {
    const runtimeRoot = fileURLToPath(new URL('..', import.meta.url));

    function runtimeJavaScriptFiles(directory = runtimeRoot) {
        return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
            if (entry.isDirectory()) {
                if (['node_modules', 'tests'].includes(entry.name)) return [];
                return runtimeJavaScriptFiles(join(directory, entry.name));
            }
            return entry.name.endsWith('.js') ? [join(directory, entry.name)] : [];
        });
    }

    it('is mounted by core without an extension manifest', () => {
        const manifest = new URL('../manifest.json', import.meta.url);
        const core = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
        expect(existsSync(manifest)).toBe(false);
        expect(core).toMatch(/import\s*\{[^}]*\binitFirstPartyMultihog\b[^}]*}\s*from '\.\/scripts\/multihog\/runtime\.js';/s);
        expect(core).toContain('await initFirstPartyMultihog();');
    });

    it('does not publish the Multihog prompt interceptor on globalThis', () => {
        const hooks = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');
        expect(hooks).not.toContain('globalThis.rpgTrackerInterceptor');
        expect(hooks).not.toContain('runMultihogPromptContribution');
        expect(hooks).not.toContain('export function installInterceptor');
    });

    it('drops the obsolete browser-owned generation path', () => {
        const hooks = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');
        const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const runtime = readFileSync(new URL('../../../multihog/runtime.js', import.meta.url), 'utf8');
        const extensions = readFileSync(new URL('../../../extensions.js', import.meta.url), 'utf8');
        expect(existsSync(new URL('../map-updater.js', import.meta.url))).toBe(false);
        const updater = readFileSync(new URL('../../../../../src/multihog/map-updater-executor.js', import.meta.url), 'utf8');
        expect(runtime).not.toContain('installInterceptor');
        expect(runtime).not.toContain('registerPromptContribution');
        expect(runtime).not.toContain('runMultihogPromptContribution');
        expect(existsSync(new URL('../../../multihog/prompt-composer.js', import.meta.url))).toBe(false);
        expect(extensions).not.toContain('composeFirstPartyPrompt');
        expect(extensions).toContain('manifest.generate_interceptor');
        expect(hooks).not.toContain('export function onGenerationStarted');
        expect(hooks).not.toContain('export async function onGenerationEnded');
        expect(hooks).not.toContain('export async function onMapArchitectAssistantMessage');
        expect(hooks).not.toContain('maybeRunMapArchitectTextOpener');
        expect(hooks).not.toContain('maybeRunWorldProgression');
        expect(updater).not.toContain('export async function onMapUpdaterUserMessage');
        expect(index).not.toContain('onGenerationStarted');
        expect(index).not.toContain('onGenerationEnded');
        expect(index).not.toContain('onMapArchitectAssistantMessage');
        expect(index).not.toContain('onMapUpdaterUserMessage');
        expect(index).not.toContain('installInterceptor');
        expect(index).not.toContain('installRouterInterceptor');
        expect(index).not.toContain('catchUpMapArchitectFence');
    });

    it('submits first-party player actions without synthetic chat DOM input', () => {
        for (const file of ['../quickstart.js', '../adventure-companion.js', '../index.js']) {
            const source = readFileSync(new URL(file, import.meta.url), 'utf8');
            expect(source).not.toContain("getElementById('send_textarea')");
            expect(source).not.toContain("getElementById('send_but')");
        }
        const core = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
        const send = core.slice(
            core.indexOf('export async function sendTextareaMessage'),
            core.indexOf('const userInputGenerateMutex'),
        );
        expect(core).toContain('registerUserMessageSubmitter');
        expect(core).toContain('userInputGenerateMutex');
        expect(core).toContain('createGenerationSession');
        expect(core).toContain("from './scripts/generation-client.js'");
        expect(send).toContain('submitThroughServerGeneration');
        expect(send.indexOf('await processCommands(textareaText)')).toBeGreaterThan(-1);
        expect(send.indexOf('await processCommands(textareaText)')).toBeLessThan(send.indexOf('submitThroughServerGeneration'));
        expect(core).toContain('chatCompletionSettings: oai_settings');
        expect(core).toContain('clearSendTextarea()');
        expect(core).toContain('showStopButton()');
        expect(core).toContain("generationSession.act('stop')");
        expect(core).toContain('reportServerGenerationFailure');
        expect(core).toContain('cancelDebouncedChatSave()');
        expect(core).toContain('serverOwned: true');
        expect(core).not.toContain('using the browser generate path');
        const serverSubmission = core.slice(
            core.indexOf('async function submitThroughServerGeneration'),
            core.indexOf('registerUserMessageSubmitter(async'),
        );
        expect(serverSubmission).not.toContain('return null');
        expect(serverSubmission).toContain('await generationSession.submit({');
        expect(core).toContain('if (durableRun || !livePreview) syncFirstPartyServerRun(durableRun || run)');
        expect(core).toContain('invalidateChatView();');
        expect(core).toContain('await generationSession.open();');
        expect(core).not.toContain('reviewFailedTurnBarrier');
        expect(core).not.toContain('releaseForeground');
        expect(core).not.toContain('removeEmptyServerAssistant');
        const session = readFileSync(new URL('../../../multihog/generation-session.js', import.meta.url), 'utf8');
        expect(session).toContain('session.narratorCommitted = true;');
        expect(session).toContain('busy(session, false);');
        expect(session).toContain("renderMessage: run.mode !== 'manual' && !session.narratorCommitted");
        const submitter = core.slice(
            core.indexOf('registerUserMessageSubmitter(async'),
            core.indexOf('export function messageFormatting', core.indexOf('registerUserMessageSubmitter(async')),
        );
        expect(submitter).not.toContain('userInputGenerateMutex.update');
    });

    it('flushes pending Multihog edits before snapshotting generation profiles', () => {
        const runtime = readFileSync(new URL('../../../multihog/runtime.js', import.meta.url), 'utf8');
        const core = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
        expect(runtime).toContain('export async function flushFirstPartyMultihogState()');
        expect(runtime).toContain('await store.flushStateSaves();');
        const submission = core.slice(
            core.indexOf('async function submitThroughServerGeneration'),
            core.indexOf('registerUserMessageSubmitter(async'),
        );
        expect(submission.indexOf('await flushFirstPartyMultihogState();'))
            .toBeLessThan(submission.indexOf('await readFirstPartyGenerationConfiguration();'));
        expect(submission.indexOf('await flushFirstPartyMultihogState();'))
            .toBeLessThan(submission.indexOf('await generationSession.submit({'));
    });

    it('uses immutable lore scopes without slash-command activation', () => {
        const sources = runtimeJavaScriptFiles().map(file => readFileSync(file, 'utf8')).join('\n');
        expect(sources).not.toContain('disableManagedEntries');
        expect(sources).not.toMatch(/\/world\s+state=/i);
        expect(sources).not.toMatch(/executeSlashCommandsWithOptions[^\n]*world/i);
        const catalog = readFileSync(new URL('../../../multihog/lore-catalog.js', import.meta.url), 'utf8');
        expect(catalog).toContain('/api/worldinfo/catalog');
        expect(catalog).toContain('scopeId');
        expect(sources).toContain('scopeId');
    });

    it('uses imported runtime services instead of Multihog browser globals', () => {
        const sources = [
            '../index.js',
            '../router.js',
            '../immersion.js',
            '../narrative-hooks.js',
            '../src/state/chat-persistence.js',
            '../src/ui/panel/panel-agent-activity.js',
            '../src/ui/panel/panel-router-view.js',
            '../src/ui/panel/panel-scene-view.js',
        ].map(file => readFileSync(new URL(file, import.meta.url), 'utf8')).join('\n');
        for (const name of [
            '_rpgCurrentChatId',
            '_rpgRunStateModelPass',
            '_rpgRefreshAgentManifest',
            '_rpgRenderRouterUI',
            '_rpgRefreshImmersionView',
            '_rpgCheckRealtimeSceneArt',
            '_rpgGetAdventureCompanionSnapshot',
            '_rpgApplyAdventureCompanionSnapshot',
            '_rpgFlushAdventureCompanionForChat',
            '_rpgLoadAdventureCompanionForChat',
            '_rpgOnChatChangedForAdventureCompanion',
        ]) expect(sources).not.toContain(name);
        expect(sources).not.toContain('runtimeState.runStateModelPass');
        expect(sources).not.toContain('runtimeState.currentChatId');
        expect(sources).toContain('let displayedChatId = null');
        expect(sources).not.toContain('export async function onGenerationEnded');
    });

    it('publishes no Multihog runtime service through globalThis', () => {
        const source = runtimeJavaScriptFiles().map(file => readFileSync(file, 'utf8')).join('\n');
        expect(source).not.toContain('globalThis._rpg');
        expect(source).not.toContain('globalThis.__rpg');
        expect(source).not.toContain('window._rpg');
    });

    it('binds CYOA through the core message-render lifecycle without DOM observers', () => {
        const core = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
        const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const cyoa = index.slice(
            index.indexOf('// ── CYOA Clickable Choice Engine'),
            index.indexOf('// ── CYOA Settings Popup'),
        );
        expect(core).toContain("import { notifyMessageRendered } from './scripts/message-render-service.js';");
        expect(core).toContain('generationUpdate: true');
        expect(cyoa).toContain('registerMessageRenderHandler');
        expect(cyoa).not.toContain('new MutationObserver');
        expect(cyoa).not.toContain('scheduleCyoaBind');
        expect(cyoa).not.toContain('STREAM_TOKEN_RECEIVED');
        expect(index).not.toContain('new MutationObserver');
    });
});
