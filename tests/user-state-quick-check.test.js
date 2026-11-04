import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@jest/globals';
import { userStateQuickCheckFailures } from '../src/user-state/quick-check.js';

test('checks committed FTS state across connections and still reports persistent index damage', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'user-state-quick-check-'));
    const file = path.join(root, 'fixture.sqlite3');
    const writer = new DatabaseSync(file);
    const observer = new DatabaseSync(file);
    try {
        writer.exec(`PRAGMA journal_mode=WAL;
            CREATE TABLE messages(id INTEGER PRIMARY KEY, text TEXT);
            CREATE VIRTUAL TABLE search USING fts5(text, content=messages, content_rowid=id);
            CREATE TRIGGER search_insert AFTER INSERT ON messages BEGIN
                INSERT INTO search(rowid,text) VALUES(new.id,new.text);
            END;`);
        const insert = writer.prepare('INSERT INTO messages(text) VALUES (?)');
        writer.exec('BEGIN');
        for (let i = 0; i < 600; i++) {
            insert.run(createHash('sha512').update(String(i)).digest('hex').repeat(7));
        }
        writer.exec('COMMIT');
        expect(userStateQuickCheckFailures(observer)).toEqual([]);
        for (let i = 0; i < 20; i++) {
            insert.run(`A short new message ${i}`);
            expect(userStateQuickCheckFailures(observer)).toEqual([]);
        }
        expect(observer.prepare("SELECT count(*) AS n FROM search WHERE search MATCH 'short'").get().n).toBe(20);
        writer.enableDefensive(false);
        writer.exec("UPDATE search_data SET block=x'00' WHERE id>10");
        expect(userStateQuickCheckFailures(observer)).not.toHaveLength(0);
    } finally {
        observer.close();
        writer.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
