import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import { PREVIEW_MEDIA } from "./preview-media.js";

export type DatabaseInstance = BetterSqlite3.Database;

/** fromVersion is fixed at pass start, so migrations can identify same-pass backfills. */
export type Migration = (db: DatabaseInstance, fromVersion: number) => void;

// Append only; indices are persisted as user_version. Keep historical inputs frozen.
export const MIGRATIONS: Migration[] = [
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_use TEXT,
        images TEXT,
        files TEXT,
        is_error INTEGER DEFAULT 0,
        commit_hash TEXT,
        parent_commit_hash TEXT,
        in_progress INTEGER DEFAULT 0,
        tool_results TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);

      CREATE TABLE IF NOT EXISTS usage_turns (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        cost_usd REAL NOT NULL,
        duration_ms INTEGER NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_turns(session_id);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        agent_session_id TEXT,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        workspace_dir TEXT,
        remote_url TEXT,
        conversation_replay TEXT,
        archived INTEGER DEFAULT 0,
        warm INTEGER DEFAULT 0,
        branch TEXT,
        session_type TEXT,
        branch_renamed INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_remote ON sessions(remote_url);
      CREATE INDEX IF NOT EXISTS idx_sessions_warm ON sessions(warm) WHERE warm = 1;

      CREATE TABLE IF NOT EXISTS repos (
        url TEXT PRIMARY KEY,
        added_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'cloning',
        warm_session_id TEXT
      );

    `);
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN merged_at TEXT");
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS secrets (
        repo_url TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (repo_url, key)
      );
      CREATE INDEX IF NOT EXISTS idx_secrets_repo ON secrets(repo_url);
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS doc_reviews (
        id TEXT PRIMARY KEY,
        feature_id TEXT NOT NULL,
        plan_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        doc_snapshot_hash TEXT NOT NULL,
        section_headings TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sent_at TEXT,
        sent_to_session_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_doc_reviews_feature ON doc_reviews(feature_id);
      CREATE INDEX IF NOT EXISTS idx_doc_reviews_status ON doc_reviews(feature_id, status);

      CREATE TABLE IF NOT EXISTS review_comments (
        id TEXT PRIMARY KEY,
        review_id TEXT NOT NULL,
        section_heading TEXT NOT NULL,
        section_index INTEGER NOT NULL,
        text TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'human',
        FOREIGN KEY (review_id) REFERENCES doc_reviews(id)
      );
      CREATE INDEX IF NOT EXISTS idx_review_comments_review ON review_comments(review_id);
    `);
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN model TEXT");
  },
  (db) => {
    db.exec("DROP TABLE IF EXISTS deploy_history");
    db.exec("DROP TABLE IF EXISTS deploy_configs");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN upload_paths TEXT");
  },
  (db) => {
    db.exec(`
      DROP TABLE IF EXISTS review_comments;
      DROP TABLE IF EXISTS doc_reviews;

      CREATE TABLE IF NOT EXISTS file_reviews (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        doc_snapshot_hash TEXT NOT NULL DEFAULT '',
        section_headings TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_file_reviews_session_file
        ON file_reviews(session_id, file_path);
      CREATE INDEX IF NOT EXISTS idx_file_reviews_draft
        ON file_reviews(session_id, file_path, status);

      CREATE TABLE IF NOT EXISTS file_review_comments (
        id TEXT PRIMARY KEY,
        review_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        line INTEGER,
        section_heading TEXT,
        section_index INTEGER,
        text TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'human',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (review_id) REFERENCES file_reviews(id)
      );
      CREATE INDEX IF NOT EXISTS idx_file_review_comments_review
        ON file_review_comments(review_id);
    `);
  },
  (db) => {
    db.exec("ALTER TABLE usage_turns ADD COLUMN cache_read_tokens INTEGER");
    db.exec("ALTER TABLE usage_turns ADD COLUMN cache_create_tokens INTEGER");
    db.exec("ALTER TABLE usage_turns ADD COLUMN model TEXT");
    db.exec("ALTER TABLE messages ADD COLUMN turn_usage TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN pr_status TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN subagent_events TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT");
    db.exec("ALTER TABLE sessions ADD COLUMN spawned_by_turn TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)");
  },
  (db) => {
    db.exec("ALTER TABLE usage_turns ADD COLUMN context_tokens INTEGER");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN agent_id TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN agent_pinned INTEGER DEFAULT 0");
  },
  (db) => {
    db.exec("ALTER TABLE repos ADD COLUMN display_order INTEGER");
  },
  (db) => {
    db.exec(`
      ALTER TABLE file_review_comments ADD COLUMN quoted_text TEXT;
      ALTER TABLE file_review_comments ADD COLUMN context_before TEXT;
      ALTER TABLE file_review_comments ADD COLUMN context_after TEXT;

      UPDATE file_review_comments
         SET quoted_text = TRIM(REPLACE(COALESCE(section_heading, ''), '## ', '')),
             context_before = '',
             context_after = '',
             kind = 'selection'
       WHERE kind = 'section';
    `);
  },
  (db) => {
    db.exec(`
      ALTER TABLE messages ADD COLUMN rolled_back INTEGER DEFAULT 0;
      ALTER TABLE messages ADD COLUMN notice INTEGER DEFAULT 0;
      ALTER TABLE messages ADD COLUMN notice_level TEXT;
      ALTER TABLE messages ADD COLUMN fork_child TEXT;
      ALTER TABLE messages ADD COLUMN code_rollback_hash TEXT;
    `);
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN provider_route_kind TEXT");
    db.exec("ALTER TABLE sessions ADD COLUMN provider_route_id TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_provider_route ON sessions(provider_route_kind, provider_route_id)");
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rewind_snapshots (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rewind_snapshots_session_expires
        ON rewind_snapshots(session_id, expires_at_ms);
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS marketplaces (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        auto_update INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'loading',
        last_fetched_at TEXT,
        fetch_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_marketplaces_agent ON marketplaces(agent_id);
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_reviews (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_type TEXT NOT NULL,
        snapshot_content TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        summary TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_reviews_session_file
        ON agent_reviews(session_id, file_path);

      CREATE TABLE IF NOT EXISTS agent_review_comments (
        id TEXT PRIMARY KEY,
        agent_review_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        line INTEGER,
        quoted_text TEXT,
        context_before TEXT,
        context_after TEXT,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (agent_review_id) REFERENCES agent_reviews(id)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_review_comments_review
        ON agent_review_comments(agent_review_id);

      DELETE FROM file_review_comments
       WHERE source = 'ai'
         AND review_id IN (
           SELECT id FROM file_reviews WHERE status = 'draft'
         );

      DELETE FROM file_reviews
       WHERE status = 'draft'
         AND id NOT IN (SELECT review_id FROM file_review_comments);
    `);
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN kind TEXT");
  },
  // Legacy merged archives may be automatic; keep ambiguous ones user-visible.
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN disk_tier TEXT NOT NULL DEFAULT 'hot'");
    db.exec("ALTER TABLE sessions ADD COLUMN user_archived INTEGER NOT NULL DEFAULT 0");
    db.exec("ALTER TABLE sessions ADD COLUMN last_viewed_at TEXT");
    db.exec(
      "UPDATE sessions SET user_archived = 1, disk_tier = 'evicted' WHERE archived = 1 AND merged_at IS NULL",
    );
    db.exec(
      "UPDATE sessions SET user_archived = 0, disk_tier = 'evicted' WHERE archived = 1 AND merged_at IS NOT NULL",
    );
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN voice_note TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN bug_report TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN issue_write TEXT");
  },
  // Existing repositories already ran setup; only new ones need first-use trust.
  (db) => {
    db.exec("ALTER TABLE repos ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE repos SET trusted = 1");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN compaction TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN closed_at TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN last_turn_errored INTEGER NOT NULL DEFAULT 0");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN auto_fix_ci_paused INTEGER NOT NULL DEFAULT 0");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN issue_ref TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN spawned_session TEXT");
    db.exec("ALTER TABLE messages ADD COLUMN spawn_failed TEXT");
    db.exec("ALTER TABLE messages ADD COLUMN agent_review TEXT");
    db.exec("ALTER TABLE messages ADD COLUMN user_review TEXT");
    db.exec("ALTER TABLE messages ADD COLUMN notice_id TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN pinned_at TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN permission_prompt TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE usage_turns ADD COLUMN sub_agent_id TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN merge_watch TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN child_merged TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN root_session_id TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root_session_id)");
    const spawned = db
      .prepare("SELECT id, parent_session_id FROM sessions WHERE parent_session_id IS NOT NULL")
      .all() as { id: string; parent_session_id: string }[];
    const parentOf = new Map<string, string>();
    for (const r of spawned) parentOf.set(r.id, r.parent_session_id);
    const update = db.prepare("UPDATE sessions SET root_session_id = ? WHERE id = ?");
    for (const r of spawned) {
      const seen = new Set<string>([r.id]);
      let cursor = r.parent_session_id;
      let root = cursor;
      while (parentOf.has(cursor) && !seen.has(cursor)) {
        seen.add(cursor);
        cursor = parentOf.get(cursor)!;
        root = cursor;
      }
      update.run(root, r.id);
    }
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN merge_issue_effects TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN sub_agent_consult TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN previous_merged_pr TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN ai_review TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN egress_prompt TEXT");
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS egress_allowlist (
        scope TEXT NOT NULL,
        host TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope, host)
      );
      CREATE INDEX IF NOT EXISTS idx_egress_allowlist_scope ON egress_allowlist(scope);

      CREATE TABLE IF NOT EXISTS egress_settings (
        scope TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL
      );
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS presentations (
        id INTEGER PRIMARY KEY,
        present_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        resolved_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        title TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_presentations_session ON presentations(session_id);
    `);
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN action_checklist TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN capabilities TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN release_card TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN merged_head_sha TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN branch_auto_reset TEXT");
  },
  // No backfill: legacy cost_usd values may still contain cumulative totals.
  (db) => {
    db.exec("ALTER TABLE usage_turns ADD COLUMN cumulative_cost_usd REAL");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN branch_synced TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE repos ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN session_report TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE repos ADD COLUMN default_branch TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN self_merge_watch TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN keep_preview_running INTEGER NOT NULL DEFAULT 0");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN agent_interface TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN message_origin TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN title_source TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE messages ADD COLUMN session_renamed TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN secret_block TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN pending_agent_notice TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE repos ADD COLUMN color_index INTEGER");
    const rows = db
      .prepare(
        `SELECT url FROM repos
         ORDER BY CASE WHEN display_order IS NULL THEN 1 ELSE 0 END,
                  display_order ASC,
                  last_used_at DESC,
                  rowid DESC`,
      )
      .all() as { url: string }[];
    const update = db.prepare("UPDATE repos SET color_index = ? WHERE url = ?");
    rows.forEach((row, i) => update.run(i % 16, row.url));
  },
  // Only recolor same-pass backfills; older values may be deliberate user choices.
  (db, fromVersion) => {
    if (fromVersion > COLOR_BACKFILL_MIGRATION) return;
    const ORDER = [6, 12, 3, 9, 1, 4, 10, 5, 15, 8, 11, 2, 14, 0, 13, 7];
    const rows = db.prepare("SELECT url, color_index FROM repos").all() as {
      url: string;
      color_index: number;
    }[];
    const update = db.prepare("UPDATE repos SET color_index = ? WHERE url = ?");
    for (const row of rows) update.run(ORDER[row.color_index], row.url);
  },
  (db) => {
    addSessionColumnIfMissing(db, "service_id");
    addSessionColumnIfMissing(db, "billing_mode");
    addSessionColumnIfMissing(db, "provider_route_service_id");
    addSessionColumnIfMissing(db, "provider_route_billing_mode");

    // Frozen historical catalogue; leave unrecognized IDs unassigned.
    const ANTHROPIC_MODELS = ["claude-opus-5", "claude-sonnet-5", "haiku", "claude-fable-5"];
    const OPENAI_MODELS = [
      "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.4",
      "gpt-5.4-mini", "gpt-5.5", "gpt-5.3-codex", "gpt-5.2",
      "gpt-5.6",
    ];
    const placeholders = (n: number) => Array(n).fill("?").join(", ");
    db.prepare(
      `UPDATE sessions SET service_id = 'anthropic'
       WHERE model IN (${placeholders(ANTHROPIC_MODELS.length)})`,
    ).run(...ANTHROPIC_MODELS);
    db.prepare(
      `UPDATE sessions SET service_id = 'openai'
       WHERE model IN (${placeholders(OPENAI_MODELS.length)})`,
    ).run(...OPENAI_MODELS);

    // Route kind describes storage, not billing: env OAuth is a subscription.
    db.exec(
      `UPDATE sessions SET billing_mode = 'key'
       WHERE service_id IS NOT NULL
         AND provider_route_id IN ('claude-api-key', 'codex-api-key')`,
    );
    db.exec(
      "UPDATE sessions SET billing_mode = 'sub' WHERE service_id IS NOT NULL AND billing_mode IS NULL",
    );

    db.exec(
      `UPDATE sessions
       SET provider_route_service_id = service_id,
           provider_route_billing_mode = billing_mode
       WHERE provider_route_id IS NOT NULL AND service_id IS NOT NULL`,
    );
  },
  // Rebuild to add the all-or-none attribution CHECK; ALTER cannot add it.
  // Guard replays from migration tests, which rewind user_version.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(usage_turns)").all() as { name: string }[];
    if (columns.some((c) => c.name === "service_id")) return;
    db.exec(`
      CREATE TABLE usage_turns_new (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        cost_usd REAL NOT NULL,
        duration_ms INTEGER NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        created_at TEXT DEFAULT (datetime('now')),
        cache_read_tokens INTEGER,
        cache_create_tokens INTEGER,
        model TEXT,
        context_tokens INTEGER,
        sub_agent_id TEXT,
        cumulative_cost_usd REAL,
        service_id TEXT,
        billing_mode TEXT,
        rate_input REAL,
        rate_output REAL,
        rate_cache_read REAL,
        rate_cache_write REAL,
        CHECK (
          (service_id IS NULL AND billing_mode IS NULL
           AND rate_input IS NULL AND rate_output IS NULL
           AND rate_cache_read IS NULL AND rate_cache_write IS NULL)
          OR
          (service_id IS NOT NULL AND billing_mode IS NOT NULL
           AND rate_input IS NOT NULL AND rate_output IS NOT NULL
           AND rate_cache_read IS NOT NULL AND rate_cache_write IS NOT NULL)
        )
      );
      INSERT INTO usage_turns_new (
        id, session_id, cost_usd, duration_ms, input_tokens, output_tokens,
        created_at, cache_read_tokens, cache_create_tokens, model,
        context_tokens, sub_agent_id, cumulative_cost_usd
      )
      SELECT
        id, session_id, cost_usd, duration_ms, input_tokens, output_tokens,
        created_at, cache_read_tokens, cache_create_tokens, model,
        context_tokens, sub_agent_id, cumulative_cost_usd
      FROM usage_turns;
      DROP TABLE usage_turns;
      ALTER TABLE usage_turns_new RENAME TO usage_turns;
      CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_turns(session_id);
    `);
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (columns.some((c) => c.name === "non_turn_failure")) return;
    db.exec("ALTER TABLE messages ADD COLUMN non_turn_failure TEXT");
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(file_reviews)").all() as { name: string }[];
    if (columns.some((c) => c.name === "note")) return;
    db.exec("ALTER TABLE file_reviews ADD COLUMN note TEXT");
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(usage_turns)").all() as { name: string }[];
    if (columns.some((c) => c.name === "credential_route_id")) return;
    db.exec("ALTER TABLE usage_turns ADD COLUMN credential_route_id TEXT");
  },
  // Repair only identifiable cumulative Codex chains; subtracting valid per-turn data loses history.
  // The added column prevents a replay from subtracting twice.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(usage_turns)").all() as { name: string }[];
    if (columns.some((c) => c.name === "cumulative_tokens_repaired")) return;
    db.exec("ALTER TABLE usage_turns ADD COLUMN cumulative_tokens_repaired INTEGER");

    interface RepairRow {
      id: number;
      session_id: string;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_create_tokens: number | null;
      context_tokens: number | null;
      cost_usd: number;
      cumulative_cost_usd: number | null;
      billing_mode: string | null;
      rate_input: number | null;
      rate_output: number | null;
      rate_cache_read: number | null;
      rate_cache_write: number | null;
    }
    const rows = db
      .prepare(
        `SELECT u.id, u.session_id,
                u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_create_tokens,
                u.context_tokens, u.cost_usd, u.cumulative_cost_usd, u.billing_mode,
                u.rate_input, u.rate_output, u.rate_cache_read, u.rate_cache_write
         FROM usage_turns u
         JOIN sessions s ON s.id = u.session_id
         WHERE s.agent_id = 'codex' AND u.sub_agent_id IS NULL
         ORDER BY u.id`,
      )
      .all() as RepairRow[];

    // Earlier NULLs cannot identify a harness: this column had no backfill.
    const firstCumulative = (db
      .prepare("SELECT MIN(id) AS id FROM usage_turns WHERE cumulative_cost_usd IS NOT NULL")
      .get() as { id: number | null }).id;

    const chains = new Map<string, RepairRow[]>();
    for (const row of rows) {
      const reported = [row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_create_tokens];
      if (reported.every((v) => v === null)) continue;
      const chain = chains.get(row.session_id);
      if (chain) chain.push(row);
      else chains.set(row.session_id, [row]);
    }

    const classes = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_create_tokens"] as const;
    const update = db.prepare(
      `UPDATE usage_turns
       SET input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_create_tokens = ?,
           cost_usd = ?, cumulative_tokens_repaired = 1
       WHERE id = ?`,
    );
    for (const chain of chains.values()) {
      if (chain.length < 2) continue;
      if (chain.some((row) => row.cumulative_cost_usd !== null)) continue;
      if (firstCumulative !== null && chain.some((row) => row.id < firstCumulative)) continue;

      // Occupancy drops can mark new threads. Compaction cuts conservatively, leaving one inflated row.
      const segments: RepairRow[][] = [];
      for (const row of chain) {
        const open = segments[segments.length - 1];
        const previous = open?.[open.length - 1];
        const continues = previous !== undefined
          && !(previous.context_tokens !== null && row.context_tokens !== null
            && row.context_tokens < previous.context_tokens);
        if (continues) open.push(row);
        else segments.push([row]);
      }

      for (const segment of segments) {
        if (segment.length < 2) continue;
        const cumulative = segment.every((row, i) =>
          i === 0 || classes.every((c) => (row[c] ?? 0) >= (segment[i - 1][c] ?? 0)));
        if (!cumulative) continue;

        for (const [i, row] of segment.entries()) {
          const previous = i === 0 ? null : segment[i - 1];
          const perTurn = Object.fromEntries(
            classes.map((c) => [c, row[c] === null ? null : Math.max(0, row[c] - (previous?.[c] ?? 0))]),
          ) as Record<(typeof classes)[number], number | null>;
          const metered = row.billing_mode === "key" ? row.rate_input : null;
          const costUsd = metered !== null
            ? ((perTurn.input_tokens ?? 0) * metered
              + (perTurn.output_tokens ?? 0) * (row.rate_output ?? 0)
              + (perTurn.cache_read_tokens ?? 0) * (row.rate_cache_read ?? 0)
              + (perTurn.cache_create_tokens ?? 0) * (row.rate_cache_write ?? 0)) / 1_000_000
            : row.cost_usd;
          update.run(
            perTurn.input_tokens, perTurn.output_tokens,
            perTurn.cache_read_tokens, perTurn.cache_create_tokens,
            costUsd, row.id,
          );
        }
      }
    }
  },
  (db) => {
    addSessionColumnIfMissing(db, "origin_role_name");
  },
  // Never reuse a UID after session deletion; MAX over surviving sessions is unsafe.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_uid_allocation (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_uid INTEGER NOT NULL
      );
    `);
  },
  (db) => {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_bug_report ON messages(session_id) WHERE bug_report IS NOT NULL",
    );
  },
  (db) => {
    addSessionColumnIfMissing(db, "role_name");
  },
  (db) => {
    addSessionColumnIfMissing(db, "muted_at");
  },
  // Triggers cover every write, including in-place edits. Revisions outlive deleted messages.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS transcript_revisions (
        session_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL
      );

      CREATE TRIGGER IF NOT EXISTS messages_revision_insert AFTER INSERT ON messages BEGIN
        INSERT INTO transcript_revisions (session_id, revision) VALUES (NEW.session_id, 1)
          ON CONFLICT(session_id) DO UPDATE SET revision = transcript_revisions.revision + 1;
      END;

      CREATE TRIGGER IF NOT EXISTS messages_revision_update AFTER UPDATE ON messages BEGIN
        INSERT INTO transcript_revisions (session_id, revision) VALUES (NEW.session_id, 1)
          ON CONFLICT(session_id) DO UPDATE SET revision = transcript_revisions.revision + 1;
      END;

      CREATE TRIGGER IF NOT EXISTS messages_revision_delete AFTER DELETE ON messages BEGIN
        INSERT INTO transcript_revisions (session_id, revision) VALUES (OLD.session_id, 1)
          ON CONFLICT(session_id) DO UPDATE SET revision = transcript_revisions.revision + 1;
      END;

      -- The UPDATE trigger bumps only the new owner; a reassigned row must also
      -- invalidate the transcript of the session it left.
      CREATE TRIGGER IF NOT EXISTS messages_revision_reassign AFTER UPDATE OF session_id ON messages
        WHEN OLD.session_id <> NEW.session_id
      BEGIN
        INSERT INTO transcript_revisions (session_id, revision) VALUES (OLD.session_id, 1)
          ON CONFLICT(session_id) DO UPDATE SET revision = transcript_revisions.revision + 1;
      END;
    `);
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (columns.some((c) => c.name === "session_settings_change")) return;
    db.exec("ALTER TABLE messages ADD COLUMN session_settings_change TEXT");
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (columns.some((c) => c.name === "present_inline")) return;
    db.exec("ALTER TABLE messages ADD COLUMN present_inline TEXT");
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(presentations)").all() as { name: string }[];
    if (columns.some((c) => c.name === "inline")) return;
    db.exec("ALTER TABLE presentations ADD COLUMN inline INTEGER NOT NULL DEFAULT 0");
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (columns.some((c) => c.name === "client_request_id")) return;
    db.exec("ALTER TABLE messages ADD COLUMN client_request_id TEXT");
  },
  // No backfill: existing repositories have not granted this new capability.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(repos)").all() as { name: string }[];
    if (columns.some((c) => c.name === "allow_agent_merge")) return;
    db.exec("ALTER TABLE repos ADD COLUMN allow_agent_merge INTEGER NOT NULL DEFAULT 0");
  },
  // Do not backfill from pr_status: it can hold a PR the user created.
  (db) => {
    addSessionColumnIfMissing(db, "pr_repo_id");
    const columns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
    if (columns.some((c) => c.name === "pr_number")) return;
    db.exec("ALTER TABLE sessions ADD COLUMN pr_number INTEGER");
  },
  // Write before the REST call; a rejected response can follow an accepted merge.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_merge_claims (
        session_id   TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        repo_id      TEXT NOT NULL,
        pr_number    INTEGER NOT NULL,
        expected_sha TEXT NOT NULL,
        state        TEXT NOT NULL,
        created_at   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_merge_claims_state ON agent_merge_claims(state);
    `);
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(agent_merge_claims)").all() as { name: string }[];
    const has = (name: string): boolean => columns.some((c) => c.name === name);
    if (!has("origin")) {
      db.exec("ALTER TABLE agent_merge_claims ADD COLUMN origin TEXT NOT NULL DEFAULT 'direct'");
    }
    if (!has("method")) {
      db.exec("ALTER TABLE agent_merge_claims ADD COLUMN method TEXT NOT NULL DEFAULT 'merge'");
    }
  },
  // docs/154 — last goal the CLI reported for the session's thread, as JSON.
  (db) => {
    addSessionColumnIfMissing(db, "agent_goal");
  },
  // docs/298 — why the checkout cannot be made durable, as JSON.
  (db) => {
    addSessionColumnIfMissing(db, "workspace_block");
  },
  // docs/218 — identifies the merge whose continuation the user declined; the
  // offer is not made again for it.
  (db) => {
    addSessionColumnIfMissing(db, "merge_continue_declined_anchor");
  },
  // docs/299-direct-provider-calls req 7 — a null session_id is install-level
  // spend, and `background_work` classifies a run without consulting a harness
  // id. SQLite cannot drop NOT NULL in place, so the nullable column needs a
  // rebuild; the flag joins it here rather than in an ALTER of its own.
  //
  // No backfill of the flag: `sub_agent_id` cannot tell background work from a
  // sub-agent consult (`services/sub-agent.ts` writes it too), and every read
  // path still excludes both, so historical rows lose nothing by staying 0.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(usage_turns)").all() as { name: string }[];
    if (columns.some((c) => c.name === "background_work")) return;
    db.exec(`
      CREATE TABLE usage_turns_new (
        id INTEGER PRIMARY KEY,
        session_id TEXT,
        cost_usd REAL NOT NULL,
        duration_ms INTEGER NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        created_at TEXT DEFAULT (datetime('now')),
        cache_read_tokens INTEGER,
        cache_create_tokens INTEGER,
        model TEXT,
        context_tokens INTEGER,
        sub_agent_id TEXT,
        cumulative_cost_usd REAL,
        service_id TEXT,
        billing_mode TEXT,
        rate_input REAL,
        rate_output REAL,
        rate_cache_read REAL,
        rate_cache_write REAL,
        credential_route_id TEXT,
        cumulative_tokens_repaired INTEGER,
        background_work INTEGER NOT NULL DEFAULT 0,
        CHECK (
          (service_id IS NULL AND billing_mode IS NULL
           AND rate_input IS NULL AND rate_output IS NULL
           AND rate_cache_read IS NULL AND rate_cache_write IS NULL)
          OR
          (service_id IS NOT NULL AND billing_mode IS NOT NULL
           AND rate_input IS NOT NULL AND rate_output IS NOT NULL
           AND rate_cache_read IS NOT NULL AND rate_cache_write IS NOT NULL)
        )
      );
      INSERT INTO usage_turns_new (
        id, session_id, cost_usd, duration_ms, input_tokens, output_tokens,
        created_at, cache_read_tokens, cache_create_tokens, model,
        context_tokens, sub_agent_id, cumulative_cost_usd,
        service_id, billing_mode,
        rate_input, rate_output, rate_cache_read, rate_cache_write,
        credential_route_id, cumulative_tokens_repaired
      )
      SELECT
        id, session_id, cost_usd, duration_ms, input_tokens, output_tokens,
        created_at, cache_read_tokens, cache_create_tokens, model,
        context_tokens, sub_agent_id, cumulative_cost_usd,
        service_id, billing_mode,
        rate_input, rate_output, rate_cache_read, rate_cache_write,
        credential_route_id, cumulative_tokens_repaired
      FROM usage_turns;
      DROP TABLE usage_turns;
      ALTER TABLE usage_turns_new RENAME TO usage_turns;
      CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_turns(session_id);
    `);
  },
  // docs/299-agent-settings-access req 4 — the transcript card the user clicks.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (columns.some((c) => c.name === "settings_proposal")) return;
    db.exec("ALTER TABLE messages ADD COLUMN settings_proposal TEXT");
  },
  // The private half of a proposal, keyed by card id and never projected to a
  // viewer: transcript projection returns a message's fields unless something
  // strips them, so a baseline carried on the card would reach every viewer and
  // every replay. The phase is duplicated here on purpose — this row is what a
  // decision loads and claims, and the card is what the user reads.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS settings_proposals (
        card_id      TEXT PRIMARY KEY,
        session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        setting_key  TEXT NOT NULL,
        repo_url     TEXT,
        item         TEXT,
        phase        TEXT NOT NULL,
        from_json    TEXT,
        proposed_json TEXT,
        baseline_json TEXT,
        created_at   TEXT NOT NULL,
        resolved_at  TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_settings_proposals_target
        ON settings_proposals(setting_key, repo_url, item, created_at);
    `);
  },
  // docs/303 — the cross-repository session proposal card.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (columns.some((c) => c.name === "repo_session_proposal")) return;
    db.exec("ALTER TABLE messages ADD COLUMN repo_session_proposal TEXT");
  },

  // Which operation the card proposed. A decision runs what the card described
  // and never what the client's message says, so the row has to carry it: a
  // setting whose item can be added and removed has two opposite changes under
  // one key, and the value alone does not tell them apart.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(settings_proposals)").all() as { name: string }[];
    if (columns.some((c) => c.name === "operation")) return;
    db.exec("ALTER TABLE settings_proposals ADD COLUMN operation TEXT NOT NULL DEFAULT 'set'");
  },

  // docs/299-agent-settings-access req 8 — whether the agent has been told this
  // proposal was resolved. It lives on the private row rather than the card
  // because it is ShipIt's own bookkeeping about a delivery, not something a
  // viewer reads; existing rows default to "not told", which at worst costs one
  // notice naming a card the user already forgot about.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(settings_proposals)").all() as { name: string }[];
    if (columns.some((c) => c.name === "agent_notified")) return;
    db.exec("ALTER TABLE settings_proposals ADD COLUMN agent_notified INTEGER NOT NULL DEFAULT 0");
  },

  // docs/305 — SSH host grants, and the host-key fingerprint card.
  (db) => {
    addSessionColumnIfMissing(db, "ssh_hosts");
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (columns.some((c) => c.name === "ssh_host_key")) return;
    db.exec("ALTER TABLE messages ADD COLUMN ssh_host_key TEXT");
  },

  // docs/303-session-status-card — the card the agent writes, as JSON. Never a
  // transcript row, so it rides the session record and every viewer, reload and
  // restart reads the same card with no extra request.
  (db) => {
    addSessionColumnIfMissing(db, "session_status");
  },

  // docs/314 — a message proposed for a session the agent cannot address.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (columns.some((c) => c.name === "session_message_proposal")) return;
    db.exec("ALTER TABLE messages ADD COLUMN session_message_proposal TEXT");
  },

  // docs/318-compose-remaining-escapes req 8 — no backfill: `compose.docker-socket`
  // in a repository file no longer grants the socket on its own.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(repos)").all() as { name: string }[];
    if (columns.some((c) => c.name === "allow_docker_socket")) return;
    db.exec("ALTER TABLE repos ADD COLUMN allow_docker_socket INTEGER NOT NULL DEFAULT 0");
  },

  // docs/193 — permission cards stuck pending by builds before the worker denied abandoned
  // requests. Past Claude's 30-minute MCP idle timeout no agent still waits; a younger card
  // may be live in a worker that outlived this restart. CASE keeps bad JSON from failing boot.
  (db) => {
    db.exec(`
      UPDATE messages SET permission_prompt = json_set(permission_prompt, '$.phase', 'denied')
      WHERE CASE WHEN json_valid(permission_prompt) THEN
        json_extract(permission_prompt, '$.phase') = 'pending'
        AND COALESCE(json_extract(permission_prompt, '$.createdAt'), '')
          < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 minutes')
      END
    `);
  },

  // docs/321-agent-requested-restart — persisted so an orchestrator restart keeps the request.
  (db) => {
    addSessionColumnIfMissing(db, "pending_restart_note");
  },

  // docs/322-question-holds-automatic-turns — the agent's last turn ended waiting for the
  // user's answer, and the automatic turns held until the user replies (req 8: they
  // outlive a restart).
  (db) => {
    const columns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "awaiting_answer")) {
      db.exec("ALTER TABLE sessions ADD COLUMN awaiting_answer INTEGER NOT NULL DEFAULT 0");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS held_turns (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        delivery_id TEXT,
        entry       TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_held_turns_session ON held_turns(session_id, id);
    `);
  },

  // docs/242-stale-session-container-indicator req 9 — the user's "Restart after turn".
  (db) => {
    addSessionColumnIfMissing(db, "pending_user_restart");
  },

  // docs/323-archived-session-data-retention req 5, req 12 — a session older than the
  // feature starts its retention period at this migration, never before it.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
    if (columns.some((c) => c.name === "archived_at")) return;
    db.exec(`
      ALTER TABLE sessions ADD COLUMN archived_at TEXT;
      ALTER TABLE sessions ADD COLUMN retention_floor_at TEXT;
      ALTER TABLE sessions ADD COLUMN retained_data_bytes INTEGER;
      ALTER TABLE sessions ADD COLUMN retained_data_measured_at TEXT;
      UPDATE sessions SET retention_floor_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
      UPDATE sessions SET archived_at = retention_floor_at WHERE user_archived = 1;
    `);
  },

  // docs/324-scheduled-sessions — a run row is the claim of its slot, so the unique
  // (schedule_id, slot_at) stops a second start of one slot; Run now rows have a NULL
  // slot, which SQLite never counts as a duplicate. A run's session_id and a session's
  // schedule ids carry no foreign key: the history outlives a deleted session, and a run
  // session outlives its deleted schedule (req 32).
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedules (
        id                TEXT PRIMARY KEY,
        name              TEXT NOT NULL,
        enabled           INTEGER NOT NULL DEFAULT 1,
        timing            TEXT NOT NULL,
        time_zone         TEXT NOT NULL,
        spec              TEXT NOT NULL,
        active_since      TEXT NOT NULL,
        needs_user_reason TEXT,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS schedule_runs (
        id          TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        slot_at     TEXT,
        spec        TEXT,
        outcome     TEXT NOT NULL,
        reason      TEXT,
        session_id  TEXT,
        result      TEXT,
        started_at  TEXT,
        created_at  TEXT NOT NULL,
        UNIQUE (schedule_id, slot_at)
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_history ON schedule_runs(schedule_id, created_at);
    `);
    for (const column of [
      "schedule_id",
      "schedule_run_id",
      "run_finished_at",
      "run_stopped_at",
      "last_turn_outcome",
      "schedule_notes_grants",
    ]) {
      addSessionColumnIfMissing(db, column);
    }
  },

  // docs/324-agent-requested-compaction — the request, and what it hands back to the agent's next
  // turn. Persisted so an orchestrator restart keeps both.
  (db) => {
    addSessionColumnIfMissing(db, "pending_compaction");
    addSessionColumnIfMissing(db, "pending_compaction_notice");
  },
  // docs/324-scheduled-sessions req 9 — the schedule proposal card, and its private record: what
  // Confirm writes is loaded from here, never taken from the browser.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "schedule_proposal")) {
      db.exec("ALTER TABLE messages ADD COLUMN schedule_proposal TEXT");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedule_proposals (
        card_id         TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        schedule_id     TEXT,
        base_updated_at TEXT,
        proposal        TEXT NOT NULL,
        phase           TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        resolved_at     TEXT,
        agent_notified  INTEGER NOT NULL DEFAULT 0
      );
    `);
  },
  // docs/324-scheduled-sessions reqs 28, 30 — the notes access card, and its private record of
  // which schedule Allow grants.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "schedule_notes_access")) {
      db.exec("ALTER TABLE messages ADD COLUMN schedule_notes_access TEXT");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedule_notes_requests (
        card_id        TEXT PRIMARY KEY,
        session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        schedule_id    TEXT NOT NULL,
        phase          TEXT NOT NULL,
        created_at     TEXT NOT NULL,
        resolved_at    TEXT,
        agent_notified INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_notes_requests_session
        ON schedule_notes_requests(session_id, schedule_id);
    `);
  },
  // docs/324-scheduled-sessions — the zone a run's title names its time in, so its banner and its
  // history time keep that zone after the schedule's zone changes. Older rows stay NULL.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(schedule_runs)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "time_zone")) {
      db.exec("ALTER TABLE schedule_runs ADD COLUMN time_zone TEXT");
    }
    addSessionColumnIfMissing(db, "run_time_zone");
  },
  // docs/239-self-merge-wake — a session's own merge-watch gets its own column. Both kinds used
  // to share `merge_watch`, so a parent's arm overwrote the self-watch of the child it watched.
  // The rows are moved by SessionManager on every start, not here: see adoptLegacySelfMergeWatches.
  (db) => {
    addSessionColumnIfMissing(db, "self_merge_watch");
  },
  // docs/328-session-message-inbox — every message sent to a session, and how far its agent
  // has read and has been told.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_inbox (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        from_session_id TEXT,
        from_title      TEXT,
        relation        TEXT,
        body            TEXT NOT NULL,
        created_at      TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_inbox_session ON session_inbox(session_id, id);
      CREATE TABLE IF NOT EXISTS session_inbox_state (
        session_id       TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        read_through     INTEGER NOT NULL DEFAULT 0,
        notified_through INTEGER NOT NULL DEFAULT 0
      );
    `);
  },
  // docs/218 req 6 — identifies the merge whose compaction offer is spent (started, or unticked).
  (db) => {
    addSessionColumnIfMissing(db, "merge_continue_compacted_anchor");
  },
  // docs/329-tiered-model-pricing — a subscription row's at-API-rates figure is stored, because a
  // long-prompt price makes it depend on each request and not only on the totals. Existing rows
  // get the figure they showed before, their flat rates times their totals (req 5).
  (db) => {
    const columns = db.prepare("PRAGMA table_info(usage_turns)").all() as { name: string }[];
    if (columns.some((c) => c.name === "at_api_rates_usd")) return;
    db.exec(`
      ALTER TABLE usage_turns ADD COLUMN at_api_rates_usd REAL;
      UPDATE usage_turns SET at_api_rates_usd = (
        COALESCE(input_tokens, 0) * rate_input
        + COALESCE(output_tokens, 0) * rate_output
        + COALESCE(cache_read_tokens, 0) * rate_cache_read
        + COALESCE(cache_create_tokens, 0) * rate_cache_write
      ) / 1000000.0
      WHERE billing_mode = 'sub' AND rate_input IS NOT NULL;
    `);
  },
  // docs/306-quota-continuation — a session that ShipIt resumes once quota returns. Persisted, so
  // a restart during the wait does not leave the session stopped.
  (db) => {
    addSessionColumnIfMissing(db, "quota_resume");
  },
  // docs/007-threads-checkpoints reqs 4, 5 — the CLI's id of each chat message, and the message
  // a rewind left for the next spawn to fork the stored conversation at.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "agent_message_id")) {
      db.exec("ALTER TABLE messages ADD COLUMN agent_message_id TEXT");
    }
    addSessionColumnIfMissing(db, "agent_resume_at");
  },
  // docs/295-compact-context-on-merge req 5 — the user's compaction choice, kept for the session.
  (db) => {
    addSessionColumnIfMissing(db, "compact_after_merge_off", "INTEGER NOT NULL DEFAULT 0");
  },
  // docs/333-idle-compaction — the lifetime of the cache a turn wrote, and when its last model
  // request started and on which harness and model: the record an idle compaction's deadline is
  // derived from, also at boot.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(usage_turns)").all() as { name: string }[];
    for (const [column, type] of [
      ["cache_ttl", "TEXT"],
      ["cache_anchor_at", "INTEGER"],
      ["cache_agent_id", "TEXT"],
      ["cache_model", "TEXT"],
    ] as const) {
      if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE usage_turns ADD COLUMN ${column} ${type}`);
    }
  },
  // planning#222 — why the last turn ended with no reply and no tool call.
  (db) => {
    addSessionColumnIfMissing(db, "last_turn_empty_reason");
  },
  // docs/337-waiting-card-stays-last req 1 — the user row of a turn that ran while a question waits.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "while_answer_waits")) {
      db.exec("ALTER TABLE messages ADD COLUMN while_answer_waits INTEGER NOT NULL DEFAULT 0");
    }
  },
  // docs/338-pause-conflict-resolve-per-session req 3 — persisted beside the docs/186 CI pause.
  (db) => {
    addSessionColumnIfMissing(db, "auto_resolve_conflicts_paused", "INTEGER NOT NULL DEFAULT 0");
  },
  // docs/341-code-mode-setting req 7 — Claude Code's Code Mode, as the conversation started.
  (db) => {
    addSessionColumnIfMissing(db, "agent_code_mode", "INTEGER");
  },
  // docs/350-issue-event-triggers — the session attached to each issue, the rules on issue
  // comments with their proposal card, and what each rule has seen.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "issue_rule_proposal")) {
      db.exec("ALTER TABLE messages ADD COLUMN issue_rule_proposal TEXT");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS issue_sessions (
        tracker_key TEXT NOT NULL,
        issue_id    TEXT NOT NULL,
        session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        identifier  TEXT NOT NULL,
        title       TEXT NOT NULL,
        attached_at TEXT NOT NULL,
        PRIMARY KEY (tracker_key, issue_id)
      );
      CREATE INDEX IF NOT EXISTS idx_issue_sessions_session ON issue_sessions(session_id);
      CREATE TABLE IF NOT EXISTS issue_rules (
        repo_url   TEXT PRIMARY KEY,
        trackers   TEXT NOT NULL,
        accounts   TEXT NOT NULL,
        enabled    INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS issue_rule_proposals (
        card_id         TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL,
        repo_url        TEXT NOT NULL,
        base_updated_at TEXT,
        proposal        TEXT NOT NULL,
        phase           TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        resolved_at     TEXT,
        agent_notified  INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_issue_rule_proposals_session ON issue_rule_proposals(session_id);
      CREATE TABLE IF NOT EXISTS issue_rule_comments (
        repo_url    TEXT NOT NULL REFERENCES issue_rules(repo_url) ON DELETE CASCADE,
        tracker_key TEXT NOT NULL,
        comment_id  TEXT NOT NULL,
        issue_id    TEXT NOT NULL,
        identifier  TEXT NOT NULL,
        author      TEXT NOT NULL,
        author_id   TEXT NOT NULL,
        body        TEXT,
        created_at  TEXT NOT NULL,
        seen_at     TEXT NOT NULL,
        state       TEXT NOT NULL,
        session_id  TEXT,
        handled_at  TEXT,
        PRIMARY KEY (repo_url, tracker_key, comment_id)
      );
      CREATE INDEX IF NOT EXISTS idx_issue_rule_comments_state ON issue_rule_comments(state, tracker_key);
      CREATE TABLE IF NOT EXISTS issue_tracker_checks (
        tracker_key TEXT PRIMARY KEY,
        cursor      TEXT,
        checked_at  TEXT NOT NULL,
        failures    INTEGER NOT NULL DEFAULT 0,
        error       TEXT
      );
      CREATE TABLE IF NOT EXISTS agent_issue_comments (
        tracker_key TEXT NOT NULL,
        comment_id  TEXT NOT NULL,
        PRIMARY KEY (tracker_key, comment_id)
      );
    `);
  },
  // docs/316-done-sessions-return-memory req 12 — an open question now keeps a merged session
  // active, so one left open when this first runs is closed. The rows in held_turns stay:
  // merge-watch counts a saved wake as in flight, and can send a deleted one again.
  (db) => {
    db.exec(`
      UPDATE sessions SET awaiting_answer = 0
      WHERE awaiting_answer = 1
        AND schedule_id IS NULL
        AND COALESCE(merged_at, closed_at) IS NOT NULL
        AND COALESCE(julianday(last_used_at) <= julianday(COALESCE(merged_at, closed_at)), 1)
    `);
  },
  // docs/349-start-session-assigns-issue — the issue a session took, for giving it back.
  (db) => {
    addSessionColumnIfMissing(db, "issue_claim");
  },
  // docs/350-issue-event-triggers reqs 29-48 — several rules for a repository, on more than comments,
  // and the sessions that a rule starts.
  (db) => {
    addSessionColumnIfMissing(db, "issue_rule_id");
    db.exec(`
      CREATE TABLE IF NOT EXISTS issue_rule_starts (
        session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        rule_id     TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        prompt      TEXT NOT NULL,
        params      TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_issue_changes (
        tracker_key TEXT NOT NULL,
        issue_id    TEXT NOT NULL,
        change      TEXT NOT NULL,
        at          TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_issue_changes ON agent_issue_changes(tracker_key, issue_id);
    `);
    const columnsOf = (table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (!columnsOf("issue_tracker_checks").includes("change_cursor")) {
      db.exec("ALTER TABLE issue_tracker_checks ADD COLUMN change_cursor TEXT");
    }
    if (columnsOf("issue_rules").includes("id")) return;

    const rules = db.prepare("SELECT * FROM issue_rules").all() as Record<string, string | number>[];
    const comments = db.prepare("SELECT * FROM issue_rule_comments").all() as Record<string, string | null>[];
    const proposals = db.prepare("SELECT card_id, repo_url, base_updated_at, proposal FROM issue_rule_proposals")
      .all() as { card_id: string; repo_url: string; base_updated_at: string | null; proposal: string }[];
    db.exec(`
      DROP TABLE issue_rule_comments;
      DROP TABLE issue_rules;
      CREATE TABLE issue_rules (
        id            TEXT PRIMARY KEY,
        repo_url      TEXT NOT NULL,
        name          TEXT NOT NULL,
        event         TEXT NOT NULL,
        filters       TEXT NOT NULL,
        start         TEXT,
        trackers      TEXT NOT NULL,
        accounts      TEXT NOT NULL,
        enabled       INTEGER NOT NULL DEFAULT 1,
        problem TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE INDEX idx_issue_rules_repo ON issue_rules(repo_url);
      CREATE TABLE issue_rule_events (
        rule_id     TEXT NOT NULL REFERENCES issue_rules(id) ON DELETE CASCADE,
        tracker_key TEXT NOT NULL,
        event_id    TEXT NOT NULL,
        issue_id    TEXT NOT NULL,
        identifier  TEXT NOT NULL,
        event       TEXT NOT NULL,
        author      TEXT NOT NULL,
        author_id   TEXT NOT NULL,
        body        TEXT,
        created_at  TEXT NOT NULL,
        seen_at     TEXT NOT NULL,
        state       TEXT NOT NULL,
        session_id  TEXT,
        handled_at  TEXT,
        PRIMARY KEY (rule_id, tracker_key, event_id)
      );
      CREATE INDEX idx_issue_rule_events_state ON issue_rule_events(state, tracker_key);
    `);
    if (!columnsOf("issue_rule_proposals").includes("rule_id")) {
      db.exec("ALTER TABLE issue_rule_proposals ADD COLUMN rule_id TEXT");
    }

    const commentRule = { name: "Comments", event: { kind: "comment" }, filters: { labels: [], statuses: [] } };
    const ids = new Map<string, string>();
    for (const rule of rules) {
      const id = randomUUID();
      ids.set(rule.repo_url as string, id);
      db.prepare(
        `INSERT INTO issue_rules (id, repo_url, name, event, filters, trackers, accounts, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, rule.repo_url, commentRule.name, JSON.stringify(commentRule.event), JSON.stringify(commentRule.filters),
        rule.trackers, rule.accounts, rule.enabled, rule.created_at, rule.updated_at,
      );
    }
    const addEvent = db.prepare(
      `INSERT INTO issue_rule_events (rule_id, tracker_key, event_id, issue_id, identifier, event, author, author_id, body,
         created_at, seen_at, state, session_id, handled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of comments) {
      addEvent.run(
        ids.get(c.repo_url!), c.tracker_key, c.comment_id, c.issue_id, c.identifier, JSON.stringify(commentRule.event),
        c.author, c.author_id, c.body, c.created_at, c.seen_at, c.state, c.session_id, c.handled_at,
      );
    }
    for (const p of proposals) {
      db.prepare("UPDATE issue_rule_proposals SET proposal = ?, rule_id = ? WHERE card_id = ?").run(
        JSON.stringify({ ...commentRule, ...(JSON.parse(p.proposal) as object) }),
        p.base_updated_at ? (ids.get(p.repo_url) ?? null) : null,
        p.card_id,
      );
    }
  },

  // docs/351-preview-browser-permissions req 2 — no backfill: nobody has agreed yet.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(repos)").all() as { name: string }[];
    for (const { column } of PREVIEW_MEDIA) {
      if (columns.some((c) => c.name === column)) continue;
      db.exec(`ALTER TABLE repos ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    }
  },
  // docs/354-session-timers — timers, what the user disarmed and the agent was not told yet, the
  // user's time zone, and an id for each armed merge request.
  (db) => {
    addSessionColumnIfMissing(db, "timer_due_at");
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_timers (
        id         TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        due_at     TEXT NOT NULL,
        note       TEXT NOT NULL,
        created_at TEXT NOT NULL,
        retry_at   TEXT,
        told_count INTEGER NOT NULL DEFAULT 0,
        told_at    TEXT,
        read_at    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_timers_session ON session_timers(session_id, due_at);
      CREATE INDEX IF NOT EXISTS idx_session_timers_due ON session_timers(due_at) WHERE read_at IS NULL;
      CREATE TABLE IF NOT EXISTS session_disarm_notices (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        what       TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_disarm_notices ON session_disarm_notices(session_id, id);
      CREATE TABLE IF NOT EXISTS user_time_zone (
        id        INTEGER PRIMARY KEY CHECK (id = 1),
        time_zone TEXT NOT NULL
      );
    `);
    const columnsOf = (table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (!columnsOf("messages").includes("timer_card")) db.exec("ALTER TABLE messages ADD COLUMN timer_card TEXT");
    if (!columnsOf("agent_merge_claims").includes("arm_id")) {
      db.exec("ALTER TABLE agent_merge_claims ADD COLUMN arm_id TEXT NOT NULL DEFAULT ''");
      db.exec("UPDATE agent_merge_claims SET arm_id = lower(hex(randomblob(16)))");
    }
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(repos)").all() as { name: string }[];
    if (columns.some((c) => c.name === "clone_error")) return;
    db.exec("ALTER TABLE repos ADD COLUMN clone_error TEXT");
  },
  (db) => {
    const columns = db.prepare("PRAGMA table_info(transcript_revisions)").all() as { name: string }[];
    if (columns.some((c) => c.name === "in_progress_seq")) return;
    db.exec("ALTER TABLE transcript_revisions ADD COLUMN in_progress_seq INTEGER");
  },
  (db) => {
    addSessionColumnIfMissing(db, "managed_auto_merge");
    addSessionColumnIfMissing(db, "published_branch");
  },
  (db) => {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_release_card ON messages(session_id) WHERE release_card IS NOT NULL",
    );
  },
  // A review is kept under the workspace-relative path, so `./docs/a.md` becomes `docs/a.md`.
  // Drafts under both names are merged, because a file has one draft.
  (db) => {
    db.exec(`
      DELETE FROM file_reviews
       WHERE status = 'draft'
         AND id NOT IN (SELECT review_id FROM file_review_comments)
         AND (file_path LIKE './%' OR EXISTS (
           SELECT 1 FROM file_reviews old
            WHERE old.session_id = file_reviews.session_id
              AND old.status = 'draft'
              AND old.file_path = './' || file_reviews.file_path
         ));
      UPDATE file_review_comments
         SET review_id = (
           SELECT kept.id FROM file_reviews old JOIN file_reviews kept
             ON kept.session_id = old.session_id AND kept.status = 'draft'
            AND kept.file_path = substr(old.file_path, 3)
            WHERE old.id = file_review_comments.review_id
         )
       WHERE review_id IN (
         SELECT old.id FROM file_reviews old JOIN file_reviews kept
           ON kept.session_id = old.session_id AND kept.status = 'draft'
          AND kept.file_path = substr(old.file_path, 3)
          WHERE old.status = 'draft' AND old.file_path LIKE './%'
       );
      DELETE FROM file_reviews
       WHERE status = 'draft' AND file_path LIKE './%'
         AND id NOT IN (SELECT review_id FROM file_review_comments);
      UPDATE file_reviews SET file_path = substr(file_path, 3) WHERE file_path LIKE './%';
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS repo_notices (
        repo_url  TEXT NOT NULL REFERENCES repos(url) ON UPDATE CASCADE ON DELETE CASCADE,
        source    TEXT NOT NULL,
        problem   TEXT NOT NULL,
        notice    TEXT NOT NULL,
        dismissed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (repo_url, source)
      );
    `);
  },
  // docs/359-agent-cards-per-session — the user turned the agent cards off here, and so below.
  (db) => {
    addSessionColumnIfMissing(db, "agent_cards_off", "INTEGER NOT NULL DEFAULT 0");
  },
  // docs/360-session-instructions
  (db) => {
    addSessionColumnIfMissing(db, "instructions");
  },
  // Schedule addresses are saved without credentials; this cleans the ones saved before, where
  // ShipIt stored or repeated them. The strip is a frozen copy of stripRemoteUrlCredentials.
  (db) => {
    const strip = (url: string): string => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return url;
      }
      const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
      if (!((isHttp && parsed.username) || parsed.password || parsed.search || parsed.hash)) return url;
      if (isHttp) parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString();
    };
    const read = (json: string): Record<string, unknown> | null => {
      try {
        const value: unknown = JSON.parse(json);
        return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    };
    const targetOf = (spec: unknown) => {
      const target = (spec as { target?: { kind?: unknown; repoUrl?: unknown } } | null | undefined)?.target;
      return target?.kind === "repo" && typeof target.repoUrl === "string" ? target as { repoUrl: string } : null;
    };
    const specOf = (proposal: Record<string, unknown>) =>
      proposal.kind === "update" ? (proposal.changes as { spec?: unknown } | undefined)?.spec : proposal.spec;
    const TARGET_PREFIX = "Repository ";
    const cardTargets = (card: Record<string, unknown>) =>
      (Array.isArray(card.values) ? card.values as Record<string, unknown>[] : []).filter((v) => v?.label === "Target");

    const specRows = (sql: string) => db.prepare(sql).all() as { key: string; value: string }[];
    const schedules = specRows("SELECT id AS key, spec AS value FROM schedules");
    const runs = specRows("SELECT id AS key, spec AS value FROM schedule_runs WHERE spec IS NOT NULL");
    const proposals = specRows("SELECT card_id AS key, proposal AS value FROM schedule_proposals");
    const cards = db.prepare("SELECT id AS key, schedule_proposal AS value FROM messages WHERE schedule_proposal IS NOT NULL")
      .all() as { key: number; value: string }[];
    const STALE_CODE = "workspace-stale-code";
    const notices = db.prepare(`SELECT id AS key, content AS value FROM messages WHERE notice_id = '${STALE_CODE}'`)
      .all() as { key: number; value: string }[];
    const snapshots = db.prepare("SELECT id AS key, payload_json AS value FROM rewind_snapshots").all() as { key: string; value: string }[];
    // A snapshot holds chat rows as PersistedMessage objects.
    const snapshotMessages = (payload: Record<string, unknown> | null) =>
      (Array.isArray(payload?.messages) ? payload.messages as unknown[] : [])
        .filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null);
    const asObject = (value: unknown) => (typeof value === "object" && value !== null ? value as Record<string, unknown> : null);

    // Every address ShipIt stored; the texts below repeat only these.
    const addresses = new Set<string>();
    for (const { value } of [...schedules, ...runs]) {
      const target = targetOf(read(value));
      if (target) addresses.add(target.repoUrl.trim());
    }
    for (const { value } of proposals) {
      const proposal = read(value);
      const target = proposal && targetOf(specOf(proposal));
      if (target) addresses.add(target.repoUrl.trim());
    }
    const noteCard = (card: Record<string, unknown> | null) => {
      for (const target of card ? cardTargets(card) : []) {
        for (const side of [target.before, target.after]) {
          if (typeof side === "string" && side.startsWith(TARGET_PREFIX)) addresses.add(side.slice(TARGET_PREFIX.length).trim());
        }
      }
    };
    // The notice's own wording, since a deleted schedule takes its runs' copies with it.
    const noteNotice = (text: unknown) => {
      const match = typeof text === "string" ? /could not get the latest commits of (.+?)\. (?:It has no access|Ask the agent)/.exec(text) : null;
      if (match) addresses.add(match[1]);
    };
    for (const { value } of cards) noteCard(read(value));
    for (const { value } of notices) noteNotice(value);
    for (const { value } of snapshots) {
      for (const message of snapshotMessages(read(value))) {
        noteCard(asObject(message.scheduleProposal));
        if (message.noticeId === STALE_CODE) noteNotice(message.text);
      }
    }
    const dirty = [...addresses].filter((url) => strip(url) !== url).sort((a, b) => b.length - a.length);
    if (dirty.length === 0) return;
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Not inside a longer address: `?ref=dev` stays in `?ref=development`.
    const pattern = new RegExp(`(?:${dirty.map(escape).join("|")})(?![\\w~%&=+/#?-]|\\.[\\w~%&=+/#?-])`, "g");
    const cleanText = (text: string) => text.replace(pattern, (url) => strip(url));

    const cleanSpec = (spec: unknown): boolean => {
      const target = targetOf(spec);
      if (!target) return false;
      const clean = strip(target.repoUrl.trim());
      if (clean === target.repoUrl) return false;
      target.repoUrl = clean;
      return true;
    };
    const cleanField = (holder: Record<string, unknown>, key: string): boolean => {
      const value = holder[key];
      if (typeof value !== "string") return false;
      const next = cleanText(value);
      holder[key] = next;
      return next !== value;
    };
    const cleanCard = (card: Record<string, unknown>): boolean =>
      [...cardTargets(card).flatMap((t) => [cleanField(t, "before"), cleanField(t, "after")]), cleanField(card, "outcome")]
        .includes(true);
    const cleanMessage = (message: Record<string, unknown>): boolean => {
      const card = asObject(message.scheduleProposal);
      const cardChanged = card !== null && cleanCard(card);
      const noticeChanged = message.noticeId === STALE_CODE && cleanField(message, "text");
      return cardChanged || noticeChanged;
    };

    const write = (sql: string, rows: { key: unknown; value: string }[], clean: (value: string) => string) => {
      const update = db.prepare(sql);
      for (const row of rows) {
        const next = clean(row.value);
        if (next !== row.value) update.run(next, row.key);
      }
    };
    const json = (edit: (value: Record<string, unknown>) => boolean) => (text: string) => {
      const value = read(text);
      return value && edit(value) ? JSON.stringify(value) : text;
    };
    const texts = (sql: string) => db.prepare(sql).all() as { key: unknown; value: string }[];

    write("UPDATE schedules SET spec = ? WHERE id = ?", schedules, json(cleanSpec));
    write("UPDATE schedule_runs SET spec = ? WHERE id = ?", runs, json(cleanSpec));
    write("UPDATE schedule_proposals SET proposal = ? WHERE card_id = ?", proposals, json((p) => cleanSpec(specOf(p))));
    write("UPDATE messages SET schedule_proposal = ? WHERE id = ?", cards, json(cleanCard));
    write("UPDATE schedules SET needs_user_reason = ? WHERE id = ?",
      texts("SELECT id AS key, needs_user_reason AS value FROM schedules WHERE needs_user_reason IS NOT NULL"), cleanText);
    write("UPDATE schedule_runs SET reason = ? WHERE id = ?",
      texts("SELECT id AS key, reason AS value FROM schedule_runs WHERE reason IS NOT NULL"), cleanText);
    write("UPDATE messages SET content = ? WHERE id = ?", notices, cleanText);
    // Undoing a rewind writes the snapshot's rows back.
    write("UPDATE rewind_snapshots SET payload_json = ? WHERE id = ?", snapshots,
      json((payload) => snapshotMessages(payload).map(cleanMessage).includes(true)));
  },
  // docs/362-agent-merge-per-session
  (db) => {
    addSessionColumnIfMissing(db, "agent_merge");
  },
  // docs/363-child-session-limit
  (db) => {
    addSessionColumnIfMissing(db, "child_limit");
  },
  // docs/316-done-sessions-return-memory req 13.
  (db) => addSessionColumnIfMissing(db, "marked_done_at"),
  // docs/322-question-holds-automatic-turns req 10 — a user row that ShipIt put in by itself.
  (db) => {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "from_shipit")) {
      db.exec("ALTER TABLE messages ADD COLUMN from_shipit INTEGER NOT NULL DEFAULT 0");
    }
  },
];

/** Guard tests that rewind user_version and replay later migrations. */
function addSessionColumnIfMissing(db: DatabaseInstance, column: string, type = "TEXT"): void {
  const columns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
  if (columns.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE sessions ADD COLUMN ${column} ${type}`);
}

/** Frozen zero-based indices; tests must not count backward from the changing tip. */
export const COLOR_BACKFILL_MIGRATION = 66;

export const MODEL_SELECTION_MIGRATION = 68;

export const USAGE_ATTRIBUTION_MIGRATION = 69;

export const CODEX_ROLLUP_REPAIR_MIGRATION = 73;

export const INSTALL_LEVEL_USAGE_MIGRATION = 91;

export const STALE_PERMISSION_CARD_MIGRATION = 101;

export const DATA_RETENTION_MIGRATION = 105;

export const SCHEDULES_MIGRATION = 106;

export const SCHEDULE_PROPOSALS_MIGRATION = 108;

export const SCHEDULE_NOTES_ACCESS_MIGRATION = 109;

export const SCHEDULE_RUN_TIME_ZONE_MIGRATION = 110;

export const SELF_MERGE_WATCH_MIGRATION = 111;

export const AT_API_RATES_MIGRATION = 114;

export const ISSUE_RULES_MIGRATION = 123;

export const OLD_QUESTIONS_MIGRATION = 124;
export const REVIEW_PATH_MIGRATION = 133;

export const ISSUE_RULE_EVENTS_MIGRATION = 126;

export const SCHEDULE_CREDENTIALS_MIGRATION = 137;

export const FROM_SHIPIT_MIGRATION = 141;

export class DatabaseManager {
  readonly db: DatabaseInstance;

  constructor(dbPath = "/workspace/.shipit.db") {
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.runMigrations();
  }

  private runMigrations(): void {
    const currentVersion = this.db.pragma("user_version", {
      simple: true,
    }) as number;

    if (currentVersion >= MIGRATIONS.length) return;

    const migrate = this.db.transaction(() => {
      for (let i = currentVersion; i < MIGRATIONS.length; i++) {
        MIGRATIONS[i](this.db, currentVersion);
      }
      this.db.pragma(`user_version = ${MIGRATIONS.length}`);
    });

    migrate();
  }

  clearAll(): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM messages").run();
      // Delete revisions after messages, whose triggers would recreate them.
      this.db.prepare("DELETE FROM transcript_revisions").run();
      this.db.prepare("DELETE FROM usage_turns").run();
      this.db.prepare("DELETE FROM held_turns").run();
      this.db.prepare("DELETE FROM sessions").run();
      this.db.prepare("DELETE FROM repos").run();
      this.db.prepare("DELETE FROM secrets").run();
      this.db.prepare("DELETE FROM file_review_comments").run();
      this.db.prepare("DELETE FROM file_reviews").run();
      this.db.prepare("DELETE FROM agent_review_comments").run();
      this.db.prepare("DELETE FROM agent_reviews").run();
      this.db.prepare("DELETE FROM rewind_snapshots").run();
      this.db.prepare("DELETE FROM egress_allowlist").run();
      this.db.prepare("DELETE FROM egress_settings").run();
      this.db.prepare("DELETE FROM presentations").run();
      this.db.prepare("DELETE FROM agent_merge_claims").run();
      this.db.prepare("DELETE FROM schedule_runs").run();
      this.db.prepare("DELETE FROM schedules").run();
      this.db.prepare("DELETE FROM issue_rules").run();
      this.db.prepare("DELETE FROM issue_rule_proposals").run();
      this.db.prepare("DELETE FROM issue_tracker_checks").run();
      this.db.prepare("DELETE FROM agent_issue_comments").run();
      this.db.prepare("DELETE FROM agent_issue_changes").run();
      this.db.prepare("DELETE FROM user_time_zone").run();
    })();
  }

  close(): void {
    if (this.db.open) this.db.close();
  }
}
