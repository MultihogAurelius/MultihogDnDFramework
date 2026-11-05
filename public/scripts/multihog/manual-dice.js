import { name1 } from '../../script.js';
import { Popup } from '../popup.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readDicePolicy } from './narrative-policy.js';
import { rollDiceFormula } from './dice-engine.js';
import { appendCommittedSystemMessage } from '../system-messages.js';

/** Manual slash-command rolls share the Narrator's bounded grammar, never its tool loop. */
export async function runManualDiceRoll(customFormula, quiet = false, {
    policy = readDicePolicy, identity = getChatIdentity, signal = getChatViewSignal,
    context = () => ({ Popup, name1 }), roll = rollDiceFormula, append = appendCommittedSystemMessage,
    warn = message => globalThis.toastr?.warning(message),
} = {}) {
    const d100 = !!policy().diceD100Mode, defaultFormula = d100 ? '1d100' : '1d20';
    const loaded = identity(), target = { state: loaded.state, chatId: loaded.chatId, revision: loaded.revision }, fence = signal();
    const assertTarget = () => {
        const current = identity();
        if (!quiet && (target.state !== 'loaded' || !target.chatId || fence.aborted || current.state !== 'loaded'
            || current.chatId !== target.chatId || current.revision !== target.revision)) {
            throw new Error('The dice chat changed. Run the command again in the intended chat.');
        }
    };
    assertTarget();
    const host = context();
    let formula = typeof customFormula === 'string' ? customFormula.trim() : defaultFormula;
    if (formula === 'custom') {
        formula = await host.Popup.show.input('Enter the dice formula:<br><i>(for example, <tt>2d6</tt>)</i>', '', 'Roll', { cancelButton: 'Cancel' });
    }
    if (!formula) return { total: '', rolls: [] };
    assertTarget();
    const result = roll(formula, { defaultFormula });
    if (result.invalidFormula !== undefined) warn(`Invalid dice formula "${result.invalidFormula}" — defaulting to ${defaultFormula}.`);
    if (!quiet) {
        assertTarget();
        await append('generic', `${host.name1} rolls a ${result.formula}. The result is: ${result.total} (${result.rolls.join(', ')})`, { isSmallSys: true });
    }
    return result;
}
