import { SlashCommand } from '../slash-commands/SlashCommand.js';
import { SlashCommandParser } from '../slash-commands/SlashCommandParser.js';
import { ARGUMENT_TYPE, SlashCommandNamedArgument } from '../slash-commands/SlashCommandArgument.js';

/** Bind the command once to its mounted panel owner, without a mutable runtime lookup. */
export function registerLayoutResetCommand(resetTrackerUi) {
    if (typeof resetTrackerUi !== 'function') throw new TypeError('The layout command requires its panel owner.');
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'multihogresetui',
        aliases: ['rpgresetui', 'rtresetui'],
        callback: async args => resetTrackerUi({ quiet: String(args.quiet) === 'true' }),
        helpString: 'Emergency Multihog UI reset — rebuilds the State Tracker / Lorebook Agent panels and clears stuck layout (detached agent off-screen, missing tabs, hidden panel). Aliases: /rpgresetui, /rtresetui.',
        returns: 'status message',
        namedArgumentList: [SlashCommandNamedArgument.fromProps({
            name: 'quiet', description: 'Suppress the toast notification', isRequired: false,
            typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false',
        })],
    }));
}
