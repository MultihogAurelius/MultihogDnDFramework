/** View eligibility only: durable selection still resolves immutable message/variant IDs. */
export function canSwipeMessage({ position, lastPosition, editPosition = -1, editing = false, message, allowHistorical = false }) {
    if (!Number.isInteger(position) || position < 0 || position > lastPosition || position <= editPosition || editing || !message) return false;
    if (message.is_user || message.extra?.isSmallSys || message.extra?.swipeable === false) return false;
    return position === lastPosition || (allowHistorical && Array.isArray(message.swipes) && message.swipes.length > 1);
}
