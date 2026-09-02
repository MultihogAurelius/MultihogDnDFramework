let locked = false;

export function isPortraitMigrationLocked() {
    return locked;
}

export function setPortraitMigrationLocked(value) {
    locked = Boolean(value);
}
