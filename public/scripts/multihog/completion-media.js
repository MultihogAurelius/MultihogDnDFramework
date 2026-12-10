const VISION_MODELS = [
    'chatgpt-4o-latest', 'gpt-4-turbo', 'gpt-4-vision', 'gpt-4.1', 'gpt-4.5-preview', 'gpt-4o', 'gpt-5', 'o1', 'o3', 'o4-mini',
    'claude-3', 'claude-fable', 'claude-opus-4', 'claude-opus-5', 'claude-sonnet-4', 'claude-sonnet-5', 'claude-haiku-4',
    'c4ai-aya-vision', 'command-a-vision',
    'gemini-2.0', 'gemini-2.5', 'gemini-3', 'gemini-exp-1206', 'learnlm', 'gemini-robotics',
    'gemma-3-27b', 'gemma-3-12b', 'gemma-3-4b', 'gemma-4',
    'mistral-small-2503', 'mistral-small-2506', 'mistral-small-latest', 'mistral-medium-latest', 'mistral-medium-2505', 'mistral-medium-2508', 'pixtral',
    'grok-4', 'grok-2-vision',
    'moonshot-v1-8k-vision-preview', 'moonshot-v1-32k-vision-preview', 'moonshot-v1-128k-vision-preview', 'kimi-k2.5', 'kimi-latest',
    'glm-4.5v', 'glm-4.6v', 'glm-5v-turbo', 'autoglm-phone',
    'Qwen/Qwen3-VL-32B-Instruct', 'Qwen/Qwen3-VL-8B-Instruct', 'Qwen/Qwen3-VL-235B-A22B-Instruct', 'Qwen/Qwen3-VL-30B-A3B-Instruct', 'zai-org/GLM-4.5V',
];
const OPENAI_TEXT_ONLY_MODELS = ['gpt-4-turbo-preview', 'o1-mini', 'o3-mini'];
const OPENAI_AUDIO_MODELS = ['gpt-4o-audio', 'gpt-4o-realtime', 'gpt-4o-mini-audio', 'gpt-4o-mini-realtime', 'gpt-audio', 'gpt-realtime'];
const GEMINI_AUDIO_MODELS = ['gemini-2.0', 'gemini-2.5', 'gemini-3', 'gemini-exp-1206'];
const ZAI_VIDEO_MODELS = ['glm-4.5v', 'glm-4.6v', 'glm-5v-turbo'];

/** Undefined means the provider's catalog is needed to determine support. */
export function getCompletionMediaSupport(source, model, modelInfo) {
    const matches = fragments => typeof model === 'string' && fragments.some(fragment => model.includes(fragment));
    const includes = (values, value) => Array.isArray(values) ? values.includes(value) : undefined;
    const hasVision = () => matches(VISION_MODELS);
    switch (source) {
        case 'openai':
        case 'azure_openai':
            return { image: hasVision() && !matches(OPENAI_TEXT_ONLY_MODELS),
                audio: source === 'openai' && matches(OPENAI_AUDIO_MODELS), video: false };
        case 'makersuite':
        case 'vertexai':
            return { image: hasVision(), audio: matches(GEMINI_AUDIO_MODELS),
                video: matches(GEMINI_AUDIO_MODELS) || matches(['gemma-4']) };
        case 'openrouter': {
            const modalities = modelInfo?.architecture?.input_modalities;
            return { image: includes(modalities, 'image'), audio: includes(modalities, 'audio'), video: includes(modalities, 'video') };
        }
        case 'custom':
            return { image: true, audio: true, video: false };
        case 'zai':
            return { image: hasVision(), audio: false, video: matches(ZAI_VIDEO_MODELS) };
        case 'claude':
        case 'cohere':
        case 'xai':
        case 'siliconflow':
            return { image: hasVision(), audio: false, video: false };
        case 'mistralai':
        case 'nanogpt':
            return { image: modelInfo?.capabilities?.vision, audio: false, video: false };
        case 'aimlapi':
            return { image: includes(modelInfo?.features, 'openai/chat-completion.vision'), audio: false, video: false };
        case 'chutes':
        case 'pollinations':
            return { image: includes(modelInfo?.input_modalities, 'image'), audio: false, video: false };
        case 'electronhub':
            return { image: modelInfo?.metadata?.vision, audio: false, video: false };
        case 'moonshot':
            return { image: modelInfo?.supports_image_in, audio: false, video: false };
        case 'fireworks':
            return { image: modelInfo?.supports_image_input, audio: false, video: false };
        case 'workers_ai': {
            const properties = modelInfo?.properties;
            const image = Array.isArray(properties) ? properties.some(property => property.property_id === 'vision' && property.value === 'true') : undefined;
            return { image, audio: false, video: false };
        }
        case 'cometapi':
            return { image: true, audio: false, video: false };
        default:
            return { image: false, audio: false, video: false };
    }
}
