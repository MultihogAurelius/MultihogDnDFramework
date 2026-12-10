import './renderer-fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { testExtensionSettings } from './setup.js';

vi.mock('../portrait-storage.js', () => ({
    lookupCustomPortraitSrc: () => '',
}));

import { renderMemoAsCards } from '../renderer.js';

describe('onboarding Player Card options', () => {
    beforeEach(() => {
        for (const key of Object.keys(testExtensionSettings)) delete testExtensionSettings[key];
    });

    it('offers a campaign Player Card in both setup views', () => {
        const html = renderMemoAsCards('', null, {});

        expect(html).toContain('id="rt-onboarding-player-card-cb"');
        expect(html).not.toContain('id="rt-onboarding-st-persona-cb"');
        expect(html).toContain('id="rt-cr-player-card-cb"');
        expect(html).not.toContain('id="rt-cr-st-persona-cb"');
        expect(html.match(/Create Player Card in Lorebook Agent \(Recommended\)/g)).toHaveLength(2);
        expect(html).not.toContain('Create ST Persona');
        expect(html).not.toContain('Import ST Persona');
        expect(html).not.toContain('Create Persona (Recommended)');
    });

    it('requires a name for Create Character and omits the legacy card importer', () => {
        const html = renderMemoAsCards('', null, {});

        expect(html).toContain('id="rt-onboarding-rolled-name" placeholder="Roll or enter a name"');
        expect(html).toContain('id="rt-onboarding-roll-name"');
        expect(html.match(/data-archetype="custom" data-name-required="true" disabled/g)).toHaveLength(1);
        expect(html).toContain('title="Roll or enter a character name first">Create Character</button>');
        expect(html).not.toMatch(/data-archetype="persona">/);
        expect(html).not.toContain('data-archetype="pc_import"');
        expect(html).not.toContain('rt-pc-import-panel');

        const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
        expect(css).toMatch(/\.rt-random-char-btn:disabled\s*\{[^}]*cursor:\s*not-allowed/);
        expect(css).toMatch(/\.rt-random-char-btn\.is-busy:disabled\s*\{[^}]*cursor:\s*wait/);
    });

    it('includes numbered onboarding help with embedded video and CHAT links', () => {
        const html = renderMemoAsCards('', null, {});

        expect(html).toContain('Need help? Try these:');
        expect(html).toContain('this basic video walkthrough');
        expect(html).toContain('href="https://www.youtube.com/watch?v=82Lt9pRYFS0"');
        expect(html).toContain('id="rt-onboarding-open-chat"');
        expect(html).toContain('Adventure Companion');
        expect(html).not.toContain('SillyTavern Discord');
        expect(html).not.toContain('Hell, head there anyway!');
        expect(html).not.toContain('Need help? Open');
    });

    it('keeps How It Works as system explainers, separate from Need Help', () => {
        const html = renderMemoAsCards('', null, {});
        const headingIndex = html.indexOf('<span>How It Works</span>');
        const noteIndex = html.indexOf('class="rt-onboarding-prompt-backup-note"');
        const howIndex = html.indexOf('class="rt-onboarding-how-it-works"');
        const autoIndex = html.indexOf('Auto-Tracking:');
        const mapEvoIndex = html.indexOf('Makes maps/locations dynamic');
        const helpHeadingIndex = html.indexOf('<span>Need Help</span>');
        const helpIndex = html.indexOf('class="rt-onboarding-chat-tip"');

        expect(headingIndex).toBeGreaterThanOrEqual(0);
        expect(noteIndex).toBeGreaterThan(headingIndex);
        expect(howIndex).toBeGreaterThan(noteIndex);
        expect(autoIndex).toBeGreaterThan(howIndex);
        expect(mapEvoIndex).toBeGreaterThan(autoIndex);
        expect(helpHeadingIndex).toBeGreaterThan(mapEvoIndex);
        expect(helpIndex).toBeGreaterThan(helpHeadingIndex);
        expect(html).toContain('Persistent Maps section of the settings');
        expect(html).toContain('Multihog ships with a D&amp;D-based system prompt that is suitable for all sorts of settings.');
        expect(html).toContain('Add, disable, or modify sections freely.');
        expect(html).toContain('<b>Summaryception</b> is included as a built-in extension');
        expect(html).toContain('id="rt-onboarding-open-control-room"');
        expect(html).toContain('id="rt-onboarding-open-summaryception"');
        expect(html).toContain('Summarizer Connection');
        expect(html).toContain('href="https://github.com/Lodactio/Extension-Summaryception"');
        expect(html).toContain('hides verbatim messages');
    });

    it('lists Chat Completion API before Function Calling in the Setup Guide', () => {
        const html = renderMemoAsCards('', null, {});
        const setupIndex = html.indexOf('<span>Setup Guide</span>');
        const apiIndex = html.indexOf('using <b>Chat Completion</b>');
        const functionIndex = html.indexOf('Function Calling');
        const narratorCardIndex = html.indexOf('Choose or create a narrator');
        const instantIndex = html.indexOf('Instant Action to get started quicker');

        expect(setupIndex).toBeGreaterThanOrEqual(0);
        expect(apiIndex).toBeGreaterThan(setupIndex);
        expect(functionIndex).toBeGreaterThan(apiIndex);
        expect(narratorCardIndex).toBeGreaterThan(functionIndex);
        expect(instantIndex).toBeGreaterThan(narratorCardIndex);
        expect(html).toContain('100,000 context tokens and a 20,000-token response limit');
        expect(html).toContain('Text command');
        expect(html).toContain('CreateAreaMap');
        expect(html).toContain('connection settings');
        expect(html).not.toContain('Leave the card fields empty');
    });

    it('offers a named narrator card creator in the Setup Guide', () => {
        const html = renderMemoAsCards('', null, {});

        expect(html).toContain('id="rt-onboarding-create-gm"');
        expect(html).toContain('id="rt-onboarding-gm-name"');
        expect(html).toContain('value="Game Master"');
        expect(html).toContain('Create narrator card');
        expect(html).toContain('attributed to a narrator, not a single character');
        expect(html).toContain('Choose or create a narrator in <b>Narrator Configuration</b>');
    });

    it('links the startup welcome note to the dev blogs in GitHub Discussions', () => {
        const html = renderMemoAsCards('', null, {});

        expect(html).toContain('Welcome to Multihog D&D Framework!');
        expect(html).toContain('href="https://github.com/MultihogAurelius/MultihogDnDFramework-Standalone/discussions"');
        expect(html).toContain('GitHub Discussions</a>');
    });

    it('omits the Discord invite from the startup menu', () => {
        const html = renderMemoAsCards('', null, {});

        expect(html).not.toContain('discord.gg');
        expect(html).not.toContain('rt-discord-btn');
        expect(html).toContain('class="rt-bmc-btn"');
    });
});
