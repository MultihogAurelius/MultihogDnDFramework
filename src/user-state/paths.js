import path from 'node:path';

export const USER_STATE_DATABASE = 'user-state.sqlite3';

export function userStateDatabasePath(userRoot) {
    return path.join(userRoot, USER_STATE_DATABASE);
}
