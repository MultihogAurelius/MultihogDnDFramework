import { MultihogStateError } from './errors.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { normalizeTemplateOutput } from '../../public/scripts/multihog/template-persona.js';
import { parseGeneratedTheme } from './theme-generation.js';
import { collectUtilityOutput } from './utility-model-output.js';
import { parseGeneratedCustomField } from './custom-field-generation.js';
import { parseGeneratedStockPrompt } from './module-generation.js';
import { parseGeneratedBiography } from './biography-generation.js';
import { parseGeneratedNpc } from './npc-generation.js';
import { parseGeneratedPortraitPrompt } from './portrait-generation.js';
import { parseGeneratedGameSystem } from './game-system-generation.js';
import { COMPANION_CONTRACT } from './companion-run.js';
import { executeCompanionStep } from './companion-executor.js';

export const UTILITY_GENERATION_LEASE_MS = 3 * 60 * 1_000;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function responseFormatFor(policy) {
    const schema = asObject(policy).jsonSchema;
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return null;
    return {
        type: 'json_schema',
        json_schema: {
            name: String(policy.schemaName || 'multihog_utility').replace(/[^a-z0-9_-]/gi, '_').slice(0, 64),
            strict: policy.strictSchema !== false,
            schema,
        },
    };
}

/** Execute one durable, non-turn-barrier Multihog model request. */
export async function executeUtilityGeneration({
    repository,
    run,
    provider,
    directories,
    readSecret,
    signal,
    chats,
}) {
    if (!provider || !directories) {
        throw new MultihogStateError('Server-owned utility generation is unavailable.',
            'UTILITY_PROVIDER_UNAVAILABLE', 503);
    }
    resolveProviderEndpoint(run.profile);
    const secrets = resolveGenerationSecrets(directories, run.profile.secretRefs, { readSecret });
    const policy = asObject(run.policy);
    const responseFormat = responseFormatFor(policy);
    const request = {
        purpose: run.purpose,
        runId: run.id,
        profile: run.profile,
        secrets,
        messages: run.messages,
        tools: run.tools,
        stream: policy.providerStreaming !== false,
        signal,
        responseFormat,
    };
    try {
        if (policy.resultContract === COMPANION_CONTRACT) {
            return await executeCompanionStep({ repository, chats, run, provider, request, secrets });
        }
        let output;
        try {
            output = await collectUtilityOutput(provider, request);
        } catch (error) {
            if (signal?.aborted || !responseFormat || policy.structuredOutput === 'required'
                || String(error.code || '').startsWith('UTILITY_OUTPUT_')
                || ['PROVIDER_STREAM_INCOMPLETE', 'PROVIDER_STREAM_INVALID', 'PROVIDER_RESPONSE_INVALID'].includes(error.code)) throw error;
            output = await collectUtilityOutput(provider, { ...request, responseFormat: null });
            output.structuredFallback = true;
        }
        if (signal?.aborted) throw new DOMException('Utility generation was aborted.', 'AbortError');
        if (policy.outputCleanup === 'template-persona') {
            output.content = normalizeTemplateOutput(output.content, policy.templatePersonaNames || []);
        }
        if (policy.resultContract === 'tracker-theme-v1') {
            output.theme = parseGeneratedTheme(output.content);
            output.content = JSON.stringify(output.theme);
        }
        if (policy.resultContract === 'custom-field-v1') {
            const parseField = () => parseGeneratedCustomField(output.content, policy.reservedTags, { editingTag: policy.targetTag || null });
            try {
                output.field = parseField();
            } catch (error) {
                if (error?.code !== 'INVALID_CUSTOM_FIELD_OUTPUT' || signal?.aborted) throw error;
                // One repair attempt: tell the model exactly what was wrong.
                const repaired = await collectUtilityOutput(provider, {
                    ...request,
                    messages: [...run.messages,
                        { role: 'assistant', content: output.content },
                        { role: 'user', content: `Your JSON was rejected: ${error.message} Return the corrected JSON object only. The "prompt" value must contain a line starting with "FORMAT:" and a later line starting with "EXAMPLE:" (uppercase, followed by a colon). Do not use asterisks.` }],
                });
                if (signal?.aborted) throw new DOMException('Utility generation was aborted.', 'AbortError');
                output = { ...repaired, structuredFallback: output.structuredFallback };
                output.field = parseField();
            }
            output.content = JSON.stringify(output.field);
        }
        if (policy.resultContract === 'stock-module-v1') {
            output.prompt = parseGeneratedStockPrompt(output.content);
            output.content = output.prompt;
        }
        if (policy.resultContract === 'biography-v1') {
            output.bio = parseGeneratedBiography(output.content, policy);
            output.content = output.bio;
        }
        if (policy.resultContract === 'npc-v1') {
            output.npc = parseGeneratedNpc(output.content, policy);
            output.content = JSON.stringify(output.npc);
        }
        if (policy.resultContract === 'visual-prompt-v1') {
            output.prompt = parseGeneratedPortraitPrompt(output.content);
            output.content = output.prompt;
        }
        if (policy.resultContract === 'game-system-v1') {
            output.gameSystem = parseGeneratedGameSystem(output.content, policy);
            output.content = JSON.stringify(output.gameSystem);
        }
        return repository.completeUtilityRun({ runId: run.id, leaseToken: run.leaseToken, output: redactSecrets(output, secrets) });
    } catch (error) {
        if (signal?.aborted) return { id: run.id, status: 'interrupted' };
        if (error?.name === 'AbortError') return repository.getUtilityRun(run.id);
        const trusted = error instanceof MultihogStateError;
        const safeError = trusted
            ? {
                code: /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'UTILITY_GENERATION_FAILED',
                message: redactSecrets(error.message, secrets),
            }
            : {
                code: 'UTILITY_GENERATION_FAILED',
                message: 'Utility generation failed unexpectedly; details withheld to protect credentials.',
            };
        if (trusted && error.details) safeError.details = redactSecrets(error.details, secrets);
        return repository.completeUtilityRun({ runId: run.id, leaseToken: run.leaseToken, error: safeError });
    }
}
