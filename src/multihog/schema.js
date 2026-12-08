/**
 * Creates the first-party Multihog tables on an already configured user-state connection.
 * Kept shared because chat mutations and Multihog jobs must participate in the same transaction.
 * @param {import('node:sqlite').DatabaseSync} database
 */
export function ensureMultihogSchema(database) {
    database.exec(`
        CREATE TABLE IF NOT EXISTS multihog_visual_subjects (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            source_kind TEXT NOT NULL CHECK (source_kind IN ('player', 'lore', 'memo', 'scene')),
            source_key TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            UNIQUE(chat_id, source_kind, source_key)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS multihog_evolution_history (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            compressed_payload BLOB NOT NULL,
            checksum TEXT NOT NULL,
            raw_bytes INTEGER NOT NULL CHECK (raw_bytes >= 0),
            undone INTEGER NOT NULL CHECK (undone IN (0, 1)),
            created_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_evolution_history_chat ON multihog_evolution_history(chat_id, created_at);
        CREATE TABLE IF NOT EXISTS multihog_components (
            scope_type TEXT NOT NULL CHECK (scope_type IN ('global', 'campaign')),
            scope_id TEXT NOT NULL,
            component_name TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision > 0),
            payload TEXT NOT NULL CHECK (json_valid(payload)),
            checksum TEXT NOT NULL,
            mutation_id TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (scope_type, scope_id, component_name),
            CHECK ((scope_type = 'global' AND scope_id = 'current' AND component_name = 'global-config')
                OR (scope_type = 'campaign' AND component_name != 'global-config'))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_components_scope
            ON multihog_components(scope_type, scope_id, component_name);
        CREATE TABLE IF NOT EXISTS multihog_mutation_receipts (
            mutation_id TEXT PRIMARY KEY,
            scope_type TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            component_name TEXT NOT NULL,
            request_checksum TEXT NOT NULL,
            expected_revision INTEGER NOT NULL,
            response_json TEXT NOT NULL CHECK (json_valid(response_json)),
            committed_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_receipts_time ON multihog_mutation_receipts(committed_at);
        CREATE TABLE IF NOT EXISTS multihog_generation_receipts (
            mutation_id TEXT PRIMARY KEY,
            request_checksum TEXT NOT NULL,
            response_json TEXT NOT NULL CHECK (json_valid(response_json)),
            commit_sequence INTEGER NOT NULL,
            committed_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_generation_receipts_time
            ON multihog_generation_receipts(committed_at);
        CREATE TABLE IF NOT EXISTS multihog_lifecycle_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            event_type TEXT NOT NULL,
            chat_id TEXT,
            message_id TEXT,
            variant_id TEXT,
            generation_id TEXT,
            chat_revision INTEGER,
            component_revisions_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(component_revisions_json)),
            mutation_id TEXT NOT NULL,
            payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
            committed_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_events_chat ON multihog_lifecycle_events(chat_id, sequence DESC);

        CREATE TABLE IF NOT EXISTS multihog_generation_profiles (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            provider TEXT NOT NULL,
            config_json TEXT NOT NULL CHECK (json_valid(config_json)),
            secret_refs_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(secret_refs_json)),
            revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS multihog_generation_runs (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            user_message_id TEXT REFERENCES chat_messages(message_id) ON DELETE SET NULL,
            assistant_message_id TEXT,
            selected_variant_id TEXT,
            status TEXT NOT NULL CHECK (status IN (
                'queued', 'streaming', 'awaiting_client_tool', 'finalized', 'failed', 'aborted', 'barrier_failed'
            )),
            profile_snapshot_json TEXT NOT NULL CHECK (json_valid(profile_snapshot_json)),
            prompt_snapshot_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(prompt_snapshot_json)),
            input_revisions_json TEXT NOT NULL CHECK (json_valid(input_revisions_json)),
            draft_id TEXT REFERENCES chat_stream_drafts(draft_id) ON DELETE SET NULL,
            error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
            mutation_id TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            finalized_at INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_runs_chat ON multihog_generation_runs(chat_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS multihog_runs_status ON multihog_generation_runs(status, updated_at);
        CREATE TABLE IF NOT EXISTS multihog_rebuild_profiles (
            chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
            profile_json TEXT NOT NULL CHECK (json_valid(profile_json)),
            checksum TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS multihog_generation_jobs (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES multihog_generation_runs(id) ON DELETE CASCADE,
            chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1)),
            status TEXT NOT NULL CHECK (status IN (
                'queued', 'running', 'waiting_retry', 'awaiting_client_tool', 'succeeded', 'failed', 'waived', 'cancelled'
            )),
            dependencies_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(dependencies_json)),
            input_revisions_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(input_revisions_json)),
            payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
            output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
            attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0 AND attempt_count <= 4),
            next_attempt_at INTEGER,
            lease_token TEXT,
            lease_expires_at INTEGER,
            error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            completed_at INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_jobs_ready
            ON multihog_generation_jobs(status, next_attempt_at, created_at);
        CREATE INDEX IF NOT EXISTS multihog_jobs_chat
            ON multihog_generation_jobs(chat_id, required, status, created_at);
        CREATE INDEX IF NOT EXISTS multihog_jobs_run
            ON multihog_generation_jobs(run_id, status);
        CREATE TABLE IF NOT EXISTS multihog_narrator_tools (
            run_id TEXT NOT NULL REFERENCES multihog_generation_runs(id) ON DELETE CASCADE,
            call_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            call_json TEXT NOT NULL CHECK (json_valid(call_json)),
            call_checksum TEXT NOT NULL,
            result_json TEXT NOT NULL CHECK (json_valid(result_json)),
            result_checksum TEXT NOT NULL,
            effects BLOB,
            effects_checksum TEXT,
            effects_bytes INTEGER NOT NULL DEFAULT 0,
            committed_at INTEGER NOT NULL,
            PRIMARY KEY (run_id, call_id),
            UNIQUE (run_id, ordinal)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS multihog_utility_runs (
            id TEXT PRIMARY KEY,
            caller_id TEXT NOT NULL,
            purpose TEXT NOT NULL,
            scope_type TEXT NOT NULL CHECK (scope_type IN ('global', 'campaign')),
            scope_id TEXT NOT NULL,
            chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
            status TEXT NOT NULL CHECK (status IN (
                'queued', 'running', 'waiting_retry', 'succeeded', 'failed', 'cancelled'
            )),
            profile_id TEXT NOT NULL,
            profile_revision INTEGER NOT NULL CHECK (profile_revision > 0),
            profile_snapshot_json TEXT NOT NULL CHECK (json_valid(profile_snapshot_json)),
            messages_json TEXT NOT NULL CHECK (json_valid(messages_json)),
            tools_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tools_json)),
            policy_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(policy_json)),
            input_revisions_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(input_revisions_json)),
            output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
            attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0 AND attempt_count <= 4),
            next_attempt_at INTEGER,
            lease_token TEXT,
            lease_expires_at INTEGER,
            error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
            mutation_id TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            completed_at INTEGER,
            CHECK ((scope_type = 'global' AND scope_id = 'current' AND chat_id IS NULL)
                OR (scope_type = 'campaign' AND scope_id = chat_id AND chat_id IS NOT NULL))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_utility_ready
            ON multihog_utility_runs(status, next_attempt_at, created_at);
        CREATE INDEX IF NOT EXISTS multihog_utility_scope
            ON multihog_utility_runs(scope_type, scope_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS multihog_image_jobs (
            id TEXT PRIMARY KEY,
            chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
            request_json TEXT NOT NULL CHECK (json_valid(request_json)),
            status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_retry', 'succeeded', 'failed', 'cancelled')),
            revision INTEGER NOT NULL DEFAULT 1,
            attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 4),
            lease_token TEXT,
            lease_expires_at INTEGER,
            next_attempt_at INTEGER,
            output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
            error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
            mutation_id TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            completed_at INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_images_ready
            ON multihog_image_jobs(status, next_attempt_at, created_at);
        CREATE TABLE IF NOT EXISTS multihog_image_media (
            checksum TEXT PRIMARY KEY,
            content_type TEXT NOT NULL,
            content BLOB NOT NULL,
            created_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS multihog_message_variants (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            message_id TEXT NOT NULL REFERENCES chat_messages(message_id) ON DELETE CASCADE,
            source_run_id TEXT REFERENCES multihog_generation_runs(id) ON DELETE SET NULL,
            payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
            checksum TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            UNIQUE (message_id, checksum)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_variants_message
            ON multihog_message_variants(message_id, created_at);
        CREATE TABLE IF NOT EXISTS multihog_variant_selection (
            message_id TEXT PRIMARY KEY REFERENCES chat_messages(message_id) ON DELETE CASCADE,
            variant_id TEXT NOT NULL REFERENCES multihog_message_variants(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
            selected_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS multihog_variant_slots (
            message_id TEXT NOT NULL REFERENCES chat_messages(message_id) ON DELETE CASCADE,
            swipe_id INTEGER NOT NULL CHECK (swipe_id >= 0),
            variant_id TEXT NOT NULL REFERENCES multihog_message_variants(id) ON DELETE CASCADE,
            PRIMARY KEY (message_id, swipe_id),
            UNIQUE (variant_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS multihog_variant_tombstones (
            variant_id TEXT PRIMARY KEY REFERENCES multihog_message_variants(id) ON DELETE CASCADE,
            deleted_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS multihog_variant_effect_blobs (
            checksum TEXT PRIMARY KEY,
            compressed_json BLOB NOT NULL,
            raw_bytes INTEGER NOT NULL CHECK (raw_bytes >= 0)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS multihog_variant_effect_sets (
            variant_id TEXT PRIMARY KEY REFERENCES multihog_message_variants(id) ON DELETE CASCADE,
            chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            effect_json BLOB NOT NULL,
            checksum TEXT NOT NULL,
            raw_bytes INTEGER NOT NULL CHECK (raw_bytes >= 0),
            selected INTEGER NOT NULL DEFAULT 0 CHECK (selected IN (0, 1)),
            invalidated_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_effect_pruning
            ON multihog_variant_effect_sets(selected, created_at);
        CREATE INDEX IF NOT EXISTS multihog_effect_checksum ON multihog_variant_effect_sets(checksum);
        CREATE TABLE IF NOT EXISTS multihog_provider_accounting (
            id TEXT PRIMARY KEY,
            run_id TEXT REFERENCES multihog_generation_runs(id) ON DELETE CASCADE,
            utility_run_id TEXT REFERENCES multihog_utility_runs(id) ON DELETE CASCADE,
            job_id TEXT REFERENCES multihog_generation_jobs(id) ON DELETE CASCADE,
            footprint_json TEXT NOT NULL CHECK (json_valid(footprint_json)),
            usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
            status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
            usage_status TEXT NOT NULL CHECK (usage_status IN ('pending', 'reported', 'missing', 'invalid')),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            CHECK ((run_id IS NOT NULL AND job_id IS NOT NULL AND utility_run_id IS NULL)
                OR (run_id IS NULL AND job_id IS NULL AND utility_run_id IS NOT NULL))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS multihog_provider_accounting_run ON multihog_provider_accounting(run_id, created_at);
        CREATE INDEX IF NOT EXISTS multihog_provider_accounting_utility ON multihog_provider_accounting(utility_run_id, created_at);
        CREATE TABLE IF NOT EXISTS multihog_stale_waivers (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES multihog_generation_runs(id) ON DELETE CASCADE,
            chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            failed_job_ids_json TEXT NOT NULL CHECK (json_valid(failed_job_ids_json)),
            input_revisions_json TEXT NOT NULL CHECK (json_valid(input_revisions_json)),
            mutation_id TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL
        ) STRICT;
    `);
    const subjectTable = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'multihog_visual_subjects'").get();
    if (subjectTable?.sql && !subjectTable.sql.includes("'scene'")) {
        const ownTx = !database.isTransaction;
        if (ownTx) database.exec('BEGIN IMMEDIATE');
        try {
            database.exec(`
                CREATE TABLE multihog_visual_subjects_next (
                    id TEXT PRIMARY KEY,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    source_kind TEXT NOT NULL CHECK (source_kind IN ('player', 'lore', 'memo', 'scene')),
                    source_key TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    UNIQUE(chat_id, source_kind, source_key)
                ) STRICT;
                INSERT INTO multihog_visual_subjects_next(id, chat_id, source_kind, source_key, created_at)
                    SELECT id, chat_id, source_kind, source_key, created_at FROM multihog_visual_subjects;
                DROP TABLE multihog_visual_subjects;
                ALTER TABLE multihog_visual_subjects_next RENAME TO multihog_visual_subjects;
            `);
            if (ownTx) database.exec('COMMIT');
        } catch (error) {
            if (ownTx && database.isTransaction) database.exec('ROLLBACK');
            throw error;
        }
    }
}
