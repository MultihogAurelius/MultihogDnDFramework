import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { runManualTracker } from './tracker-actions.js';

/** Do not continue character onboarding after a failed, cancelled or detached committed task. */
export function captureCharacterSetupSession() {
    const identity = getChatIdentity();
    const signal = getChatViewSignal();
    if (identity.state !== 'loaded' || !identity.chatId) throw new Error('Load a campaign before creating a character.');
    const assertCurrent = () => {
        if (signal.aborted || getChatIdentity().chatId !== identity.chatId) {
            throw Object.assign(new Error('Character setup remains attached to its original campaign. Reopen that campaign before continuing.'), { code: 'CHARACTER_SETUP_DETACHED' });
        }
    };
    return { chatId: identity.chatId, assertCurrent };
}

export async function runCharacterSetupInstruction(instruction, { connectionSettings, systemPromptMode = 'modules_only', session = captureCharacterSetupSession() } = {}) {
    const { assertCurrent } = session;
    assertCurrent();
    const result = await runManualTracker({ mode: 'character-setup', instruction: String(instruction || ''), systemPromptMode }, connectionSettings);
    assertCurrent();
    if (!result.success) throw Object.assign(new Error(result.message || 'Character setup was not committed.'), { code: result.code || 'CHARACTER_SETUP_FAILED' });
    return { ...result, chatId: session.chatId, assertCurrent };
}
