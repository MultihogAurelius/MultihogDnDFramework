/** Pure in-world time formatting; callers supply the owning scheduler policy. */
export function formatInWorldTime(totalMins, { use24hTime: use24h = false, useDdMmYyFormat: useDdMmYy = false } = {}) {
    if (totalMins < 0) return 'Never';

    const dayIndex = Math.floor(totalMins / 1440) + 1;
    const remMinutes = totalMins % 1440;
    const h24 = Math.floor(remMinutes / 60);
    const m = remMinutes % 60;

    let dateStr = '';
    if (useDdMmYy) {
        // Fixed ancient epoch: 0001-01-01 — same reference as parseInWorldTime.
        const date = new Date(0, 0, 1);
        date.setFullYear(1, 0, 1 + (dayIndex - 1));
        const dd = String(date.getDate()).padStart(2, '0');
        const mm = String(date.getMonth() + 1).padStart(2, '0');
        let yyyy = String(date.getFullYear());
        if (yyyy.length < 4) yyyy = yyyy.padStart(4, '0');
        dateStr = `${dd}/${mm}/${yyyy}`;
    } else {
        dateStr = `Day ${dayIndex}`;
    }

    let timeStr = '';
    if (use24h) {
        timeStr = `${String(h24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    } else {
        const suffix = h24 >= 12 ? 'PM' : 'AM';
        let h12 = h24 % 12;
        if (h12 === 0) h12 = 12;
        timeStr = `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
    }

    return `${dateStr}, ${timeStr}`;
}
