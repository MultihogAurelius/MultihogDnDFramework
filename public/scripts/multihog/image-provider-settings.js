import { getRequestHeaders, saveSettingsDebounced } from '../../script.js';
import { extension_settings } from '../extensions.js';
import { getMultihogImageResolution, MULTIHOG_IMAGE_RESOLUTIONS } from './native-image-resolutions.js';
import { IMAGE_PROVIDER_DEFAULTS, IMAGE_PROVIDERS } from './image-provider-config.js';

const WORKFLOW_API = '/api/multihog/images/workflows';
const webUi = ['hr_upscaler', 'hr_scale', 'denoising_strength', 'hr_second_pass_steps', 'clip_skip', 'restore_faces', 'enable_hr'];
const fieldsByProvider = {
    auto: ['auto_url', 'auto_auth', ...webUi, 'adetailer_face'],
    vlad: ['vlad_url', 'vlad_auth', ...webUi],
    sdcpp: ['sdcpp_url'],
    drawthings: ['drawthings_url', 'drawthings_auth', ...webUi],
    comfy: ['comfy_type', 'comfy_url', 'comfy_runpod_url', 'comfy_workflow', 'comfy_placeholders'],
    horde: ['horde_nsfw', 'horde_karras', 'horde_sanitize'],
    novel: ['novel_anlas_guard', 'novel_sm', 'novel_sm_dyn', 'novel_decrisper', 'novel_variety_boost'],
    openai: ['openai_style', 'openai_quality', 'openai_quality_gpt'],
    google: ['google_api', 'google_enhance'],
    huggingface: ['huggingface_model_id'],
    pollinations: ['pollinations_enhance'],
    stability: ['stability_style_preset'],
    bfl: ['bfl_upsampling'],
    electronhub: ['electronhub_quality'],
};
const labels = {
    source: 'Provider', scale: 'Image guidance scale', comfy_type: 'ComfyUI connection',
    comfy_url: 'ComfyUI URL', comfy_runpod_url: 'RunPod URL', comfy_workflow: 'Workflow',
    comfy_placeholders: 'Workflow placeholders (JSON)', vae: 'VAE', hf_model_id: 'Hugging Face model',
};
const choicesByField = {
    source: { '': 'Select a provider', ...IMAGE_PROVIDERS },
    comfy_type: { standard: 'ComfyUI server', runpod_serverless: 'RunPod Serverless' },
    google_api: { makersuite: 'Google AI Studio', vertexai: 'Google Vertex AI' },
};

function makeOption(value, label) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
}

async function requestWorkflow(action, body = {}) {
    const response = await fetch(WORKFLOW_API + action, {
        method: 'POST', headers: getRequestHeaders(), body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Unable to access the ComfyUI workflow.');
    return response.json();
}

export function bindImageProviderSettings(root) {
    if (!root) return;
    const fields = root.querySelector('[data-image-provider-fields]');
    const settings = extension_settings.sd;
    const preview = root.querySelector('[data-image-workflows]');
    const workflowList = root.querySelector('datalist');
    const workflowUpload = root.querySelector('input[type=file]');

    function render() {
        const source = settings.source || '';
        const common = ['model', 'sampler', 'scheduler', 'vae', 'prompt_prefix', 'negative_prompt', 'scale', 'steps', 'seed'];
        const resolutions = Object.fromEntries(Object.entries(MULTIHOG_IMAGE_RESOLUTIONS).map(([type, config]) => [config.setting, type]));
        fields.replaceChildren();
        for (const key of ['source', ...Object.keys(resolutions), ...(source ? common : []), ...(fieldsByProvider[source] || [])]) {
            const resolution = resolutions[key];
            const initial = resolution ? getMultihogImageResolution(settings, resolution) : (settings[key] ?? IMAGE_PROVIDER_DEFAULTS[key]);
            const choices = resolution
                ? Object.fromEntries(MULTIHOG_IMAGE_RESOLUTIONS[resolution].sizes.map(size => [size, size]))
                : choicesByField[key];
            const label = document.createElement('label');
            const caption = document.createElement('span');
            caption.textContent = labels[key] ?? key.replaceAll('_', ' ').replace(/^./, char => char.toUpperCase());
            const isArray = Array.isArray(initial);
            const input = document.createElement(choices ? 'select' : isArray ? 'textarea' : 'input');
            input.className = 'text_pole';
            const isBoolean = typeof initial === 'boolean';
            if (isBoolean) {
                label.className = 'checkbox_label';
                input.type = 'checkbox';
                input.checked = initial;
            } else if (choices) {
                for (const [value, name] of Object.entries(choices)) input.append(makeOption(value, name));
            } else if (typeof initial === 'number') {
                input.type = 'number';
                input.step = 'any';
            } else if (key.endsWith('_auth')) {
                input.type = 'password';
                input.autocomplete = 'off';
            }
            if (!isBoolean) input.value = isArray ? JSON.stringify(initial, null, 2) : initial;
            if (key === 'comfy_workflow') input.setAttribute('list', workflowList.id);
            input.addEventListener('change', () => {
                try {
                    let value = input.value;
                    if (isArray) {
                        value = JSON.parse(value);
                        if (!Array.isArray(value)) throw new Error('Enter an array of workflow placeholders.');
                    } else if (isBoolean) value = input.checked;
                    else if (typeof initial === 'number') value = input.valueAsNumber;
                    if (Number.isNaN(value)) throw new Error('Enter a number.');
                    settings[key] = value;
                    saveSettingsDebounced();
                    if (key === 'source') render();
                } catch (error) {
                    toastr.error(error.message, 'Image Generation extension');
                }
            });
            label.append(caption, input);
            fields.append(label);
        }
        preview.hidden = source !== 'comfy';
        if (source === 'comfy') {
            void requestWorkflow('/list').then(names => workflowList.replaceChildren(...names.map(name => makeOption(name, name))))
                .catch(error => toastr.error(error.message, 'ComfyUI'));
        }
    }

    workflowUpload.addEventListener('change', async () => {
        const file = workflowUpload.files[0];
        if (!file) return;
        try {
            const workflow = JSON.parse(await file.text());
            if (!workflow || Array.isArray(workflow) || typeof workflow !== 'object') throw new Error('Choose a ComfyUI workflow object.');
            await requestWorkflow('/save', { file_name: file.name, workflow: JSON.stringify(workflow, null, 2) });
            settings.comfy_workflow = file.name;
            saveSettingsDebounced();
            render();
        } catch (error) {
            toastr.error(error.message, 'ComfyUI');
        } finally {
            workflowUpload.value = '';
        }
    });
    render();
}
