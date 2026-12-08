export const MULTIHOG_IMAGE_RESOLUTIONS = {
    portrait: {
        setting: 'multihog_portrait_resolution',
        defaultSize: '1024x1024',
        sizes: ['512x512', '768x768', '1024x1024', '1280x1280'],
    },
    location: {
        setting: 'multihog_location_resolution',
        defaultSize: '1344x768',
        sizes: ['960x540', '1280x720', '1344x768', '1728x960', '1920x1088'],
    },
};

export function getMultihogImageResolution(settings, imageType) {
    if (!Object.hasOwn(MULTIHOG_IMAGE_RESOLUTIONS, imageType)) return undefined;
    const { setting, defaultSize, sizes } = MULTIHOG_IMAGE_RESOLUTIONS[imageType];
    return sizes.includes(settings[setting]) ? settings[setting] : defaultSize;
}
