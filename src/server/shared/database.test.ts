import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  COLOR_BACKFILL_MIGRATION,
  MODEL_SELECTION_MIGRATION,
  USAGE_ATTRIBUTION_MIGRATION,
  CODEX_ROLLUP_REPAIR_MIGRATION,
  INSTALL_LEVEL_USAGE_MIGRATION,
  ISSUE_RULES_MIGRATION,
  ISSUE_RULE_EVENTS_MIGRATION,
  STALE_PERMISSION_CARD_MIGRATION,
  DATA_RETENTION_MIGRATION,
  SCHEDULES_MIGRATION,
  SCHEDULE_NOTES_ACCESS_MIGRATION,
  SCHEDULE_PROPOSALS_MIGRATION,
  SCHEDULE_RUN_TIME_ZONE_MIGRATION,
  SELF_MERGE_WATCH_MIGRATION,
  AT_API_RATES_MIGRATION,
  OLD_QUESTIONS_MIGRATION,
  REVIEW_PATH_MIGRATION,
  SCHEDULE_CREDENTIALS_MIGRATION,
  FROM_SHIPIT_MIGRATION,
  DatabaseManager,
  MIGRATIONS,
} from "./database.js";
import { REPO_COLOR_ASSIGNMENT_ORDER } from "./repo-colors.js";

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shipit-migration-"));
  file = join(dir, "test.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A database as it was just before the migration at `index` ran. */
function databaseBefore(index: number): DatabaseManager["db"] {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS.slice(0, index)) migration(db, 0);
  return db;
}

describe("Migration 21 — agent review tables + AI-draft sweep", () => {
  const INDEX = 21;
  let db: DatabaseManager["db"];

  beforeEach(() => {
    db = databaseBefore(INDEX);
  });

  afterEach(() => {
    db.close();
  });

  it("creates the agent_reviews and agent_review_comments tables", () => {
    MIGRATIONS[INDEX](db, INDEX);
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'agent_review%'",
    ).all() as { name: string }[];
    expect(tables.map((t) => t.name).sort()).toEqual(["agent_review_comments", "agent_reviews"]);
  });

  it("deletes source='ai' rows from draft file_reviews and drops drafts left empty", () => {
    db.prepare(`
      INSERT INTO file_reviews (id, session_id, file_path, file_type, status, doc_snapshot_hash, section_headings, created_at, updated_at)
      VALUES
        ('draft-1', 's1', 'docs/a.md', 'markdown', 'draft', '', '[]', '2026-01-01', '2026-01-01'),
        ('draft-2', 's1', 'docs/b.md', 'markdown', 'draft', '', '[]', '2026-01-01', '2026-01-01'),
        ('sent-1',  's1', 'docs/c.md', 'markdown', 'sent',  '', '[]', '2026-01-01', '2026-01-01')
    `).run();
    db.prepare(`
      INSERT INTO file_review_comments (id, review_id, kind, quoted_text, context_before, context_after, text, source, created_at)
      VALUES
        ('c1', 'draft-1', 'selection', 'q', '', '', 'ai finding',    'ai',    '2026-01-01'),
        ('c2', 'draft-1', 'selection', 'q', '', '', 'human note',    'human', '2026-01-01'),
        ('c3', 'draft-2', 'selection', 'q', '', '', 'all-ai pile',   'ai',    '2026-01-01'),
        ('c4', 'sent-1',  'selection', 'q', '', '', 'kept sent ai',  'ai',    '2026-01-01'),
        ('c5', 'sent-1',  'selection', 'q', '', '', 'kept sent hum', 'human', '2026-01-01')
    `).run();

    for (const run of ["first run", "replay"]) {
      MIGRATIONS[INDEX](db, INDEX);
      expect(db.prepare("SELECT id, source, review_id FROM file_review_comments ORDER BY id").all(), run).toEqual([
        { id: "c2", source: "human", review_id: "draft-1" },
        { id: "c4", source: "ai", review_id: "sent-1" },
        { id: "c5", source: "human", review_id: "sent-1" },
      ]);
      expect(db.prepare("SELECT id, status FROM file_reviews ORDER BY id").all(), run).toEqual([
        { id: "draft-1", status: "draft" },
        { id: "sent-1", status: "sent" },
      ]);
    }
  });
});

describe("docs/201 — root_session_id backfill walk", () => {
  const INDEX = 39;
  let db: DatabaseManager["db"];

  beforeEach(() => {
    db = databaseBefore(INDEX);
  });

  afterEach(() => {
    db.close();
  });

  const seed = (id: string, parent: string | null) =>
    db
      .prepare(
        "INSERT INTO sessions (id, title, created_at, last_used_at, parent_session_id) VALUES (?, ?, '2026-01-01', '2026-01-01', ?)",
      )
      .run(id, id, parent);

  const rootOf = (id: string) =>
    (db.prepare("SELECT root_session_id FROM sessions WHERE id = ?").get(id) as { root_session_id: string | null })
      .root_session_id;

  it("stamps every descendant in a chain with the top-level ancestor", () => {
    seed("root", null);
    seed("child", "root");
    seed("grand", "child");
    seed("great", "grand");
    seed("sibling", "root");
    seed("other", null);

    MIGRATIONS[INDEX](db, INDEX);

    expect(rootOf("child")).toBe("root");
    expect(rootOf("grand")).toBe("root");
    expect(rootOf("great")).toBe("root");
    expect(rootOf("sibling")).toBe("root");
    expect(rootOf("root")).toBeNull();
    expect(rootOf("other")).toBeNull();
  });

  it("terminates on a legacy parent-link cycle instead of looping forever", () => {
    seed("a", "b");
    seed("b", "a");

    expect(() => MIGRATIONS[INDEX](db, INDEX)).not.toThrow();
    expect(rootOf("a")).not.toBeNull();
    expect(rootOf("b")).not.toBeNull();
  });
});

describe("docs/254 — repo color_index backfill (real migration)", () => {
  function rewindPastColorMigration(seed: (db: DatabaseManager["db"]) => void): void {
    const m = new DatabaseManager(file);
    m.db.exec("ALTER TABLE repos DROP COLUMN color_index");
    seed(m.db);
    // Replays all later migrations too; use a fixed index, never an offset from the tip.
    m.db.pragma(`user_version = ${COLOR_BACKFILL_MIGRATION}`);
    m.close();
  }
  const spread = (n: number) => REPO_COLOR_ASSIGNMENT_ORDER.slice(0, n);

  const seedRepo = (db: DatabaseManager["db"], url: string, displayOrder: number | null, lastUsedAt = "2026-01-01") =>
    db.prepare(
      "INSERT INTO repos (url, added_at, last_used_at, status, display_order) VALUES (?, '2026-01-01', ?, 'ready', ?)",
    ).run(url, lastUsedAt, displayOrder);

  function colorsAfterMigration(urls: string[]): (number | null)[] {
    const m = new DatabaseManager(file);
    const out = urls.map(
      (u) => (m.db.prepare("SELECT color_index FROM repos WHERE url = ?").get(u) as { color_index: number | null }).color_index,
    );
    m.close();
    return out;
  }

  it("gives every pre-existing repo a distinct color", () => {
    rewindPastColorMigration((db) => {
      seedRepo(db, "a", 0);
      seedRepo(db, "b", 1);
      seedRepo(db, "c", 2);
    });
    expect(colorsAfterMigration(["a", "b", "c"])).toEqual(spread(3));
  });

  it("assigns in sidebar display order, not insertion order", () => {
    rewindPastColorMigration((db) => {
      seedRepo(db, "last", 2);
      seedRepo(db, "first", 0);
      seedRepo(db, "middle", 1);
    });
    expect(colorsAfterMigration(["first", "middle", "last"])).toEqual(spread(3));
  });

  it("falls back to last-used order for never-reordered repos", () => {
    rewindPastColorMigration((db) => {
      seedRepo(db, "older", null, "2026-01-01");
      seedRepo(db, "newer", null, "2026-06-01");
    });
    expect(colorsAfterMigration(["newer", "older"])).toEqual(spread(2));
  });

  it("wraps past the palette size rather than writing an unrenderable index", () => {
    rewindPastColorMigration((db) => {
      for (let i = 0; i < 18; i++) seedRepo(db, `r${i}`, i);
    });
    expect(colorsAfterMigration(["r15", "r16", "r17"])).toEqual([
      REPO_COLOR_ASSIGNMENT_ORDER[15], REPO_COLOR_ASSIGNMENT_ORDER[0], REPO_COLOR_ASSIGNMENT_ORDER[1],
    ]);
    expect(colorsAfterMigration(["r0"])).toEqual([REPO_COLOR_ASSIGNMENT_ORDER[0]]);
  });

  it("leaves colors untouched when the database is re-opened", () => {
    rewindPastColorMigration((db) => {
      seedRepo(db, "a", 0);
      seedRepo(db, "b", 1);
    });
    expect(colorsAfterMigration(["a", "b"])).toEqual(spread(2));
    expect(colorsAfterMigration(["a", "b"])).toEqual(spread(2));
  });

  describe("re-spread gate", () => {
    function rewindPastRespread(colors: number[]): (number | null)[] {
      const urls = colors.map((_, i) => `r${i}`);
      const m = new DatabaseManager(file);
      colors.forEach((c, i) => {
        seedRepo(m.db, urls[i], i);
        m.db.prepare("UPDATE repos SET color_index = ? WHERE url = ?").run(c, urls[i]);
      });
      m.db.pragma(`user_version = ${COLOR_BACKFILL_MIGRATION + 1}`);
      m.close();
      return colorsAfterMigration(urls);
    }

    it("leaves a workspace that already had colors alone", () => {
      expect(rewindPastRespread([0, 1, 2])).toEqual([0, 1, 2]);
    });

    it("leaves a swapped pair alone", () => {
      expect(rewindPastRespread([1, 0, 2])).toEqual([1, 0, 2]);
    });
  });
});

describe("docs/252 — model-selection backfill (real migration)", () => {
  interface Seed {
    id: string;
    agentId: string | null;
    model: string | null;
    routeKind: string | null;
    routeId: string | null;
  }

  function rewindAndSeed(seeds: Seed[]): void {
    const m = new DatabaseManager(file);
    for (const column of [
      "service_id",
      "billing_mode",
      "provider_route_service_id",
      "provider_route_billing_mode",
    ]) {
      m.db.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
    }
    for (const seed of seeds) {
      m.db
        .prepare(
          `INSERT INTO sessions (id, title, created_at, last_used_at, agent_id, model,
                                 provider_route_kind, provider_route_id)
           VALUES (?, ?, '2026-01-01', '2026-01-01', ?, ?, ?, ?)`,
        )
        .run(seed.id, seed.id, seed.agentId, seed.model, seed.routeKind, seed.routeId);
    }
    m.db.pragma(`user_version = ${MODEL_SELECTION_MIGRATION}`);
    m.close();
  }

  function readBack(id: string) {
    const m = new DatabaseManager(file);
    const row = m.db
      .prepare(
        `SELECT service_id, billing_mode, provider_route_service_id, provider_route_billing_mode
         FROM sessions WHERE id = ?`,
      )
      .get(id) as {
      service_id: string | null;
      billing_mode: string | null;
      provider_route_service_id: string | null;
      provider_route_billing_mode: string | null;
    };
    m.close();
    return row;
  }

  const seed = (over: Partial<Seed> & { id: string }): Seed => ({
    agentId: null,
    model: null,
    routeKind: null,
    routeId: null,
    ...over,
  });

  it("places a row by its model id, with no agent needed", () => {
    rewindAndSeed([
      seed({ id: "a", model: "claude-sonnet-5" }),
      seed({ id: "c", model: "gpt-5.4" }),
    ]);
    expect(readBack("a").service_id).toBe("anthropic");
    expect(readBack("c").service_id).toBe("openai");
  });

  it("refuses to place a model the catalogue does not offer", () => {
    rewindAndSeed([
      seed({ id: "alias", agentId: "claude", model: "sonnet" }),
      seed({ id: "retired", agentId: "claude", model: "claude-opus-4-8" }),
      seed({ id: "versioned", agentId: "claude", model: "claude-sonnet-4-20250514" }),
    ]);
    for (const id of ["alias", "retired", "versioned"]) {
      expect(readBack(id).service_id, id).toBeNull();
      expect(readBack(id).billing_mode, id).toBeNull();
    }
  });

  it("places the retired unsuffixed GPT-5.6 slug, which the catalogue does carry", () => {
    rewindAndSeed([seed({ id: "a", agentId: "codex", model: "gpt-5.6" })]);
    expect(readBack("a").service_id).toBe("openai");
  });

  it("classifies by route ID, not by route KIND — an env OAuth token is a SUBSCRIPTION", () => {
    rewindAndSeed([
      seed({
        id: "envoauth",
        agentId: "claude",
        model: "claude-opus-5",
        routeKind: "reserved",
        routeId: "claude-env-oauth",
      }),
      seed({
        id: "apikey",
        agentId: "claude",
        model: "claude-opus-5",
        routeKind: "reserved",
        routeId: "claude-api-key",
      }),
      seed({
        id: "codexkey",
        agentId: "codex",
        model: "gpt-5.6-sol",
        routeKind: "reserved",
        routeId: "codex-api-key",
      }),
    ]);
    expect(readBack("envoauth").billing_mode).toBe("sub");
    expect(readBack("apikey").billing_mode).toBe("key");
    expect(readBack("codexkey").billing_mode).toBe("key");
    expect(readBack("codexkey").service_id).toBe("openai");
  });

  it("defaults an evidence-free row to `sub`, which fails in the safe direction", () => {
    rewindAndSeed([seed({ id: "a", agentId: "claude", model: "claude-opus-5" })]);
    expect(readBack("a").billing_mode).toBe("sub");
  });

  it("stamps a pinned route with the pair it belongs to, and leaves an unpinned row null", () => {
    rewindAndSeed([
      seed({
        id: "pinned",
        agentId: "claude",
        model: "claude-opus-5",
        routeKind: "account",
        routeId: "acct_1",
      }),
      seed({ id: "unpinned", agentId: "claude", model: "claude-opus-5" }),
    ]);
    expect(readBack("pinned").provider_route_service_id).toBe("anthropic");
    expect(readBack("pinned").provider_route_billing_mode).toBe("sub");
    expect(readBack("unpinned").provider_route_service_id).toBeNull();
  });

  it("leaves a row with no model at all entirely alone", () => {
    rewindAndSeed([seed({ id: "a", agentId: "claude" })]);
    const row = readBack("a");
    expect(row.service_id).toBeNull();
    expect(row.billing_mode).toBeNull();
  });
});

describe("docs/252 — usage attribution columns (real migration)", () => {
  const PRE_MIGRATION_COLUMNS = [
    "id",
    "session_id",
    "cost_usd",
    "duration_ms",
    "input_tokens",
    "output_tokens",
    "created_at",
    "cache_read_tokens",
    "cache_create_tokens",
    "model",
    "context_tokens",
    "sub_agent_id",
    "cumulative_cost_usd",
  ] as const;

  type TurnSeed = Record<(typeof PRE_MIGRATION_COLUMNS)[number], string | number>;

  /** Distinct values and non-contiguous IDs expose data lost or regenerated by a rebuild. */
  const turnSeed = (id: number): TurnSeed => ({
    id,
    session_id: `sess-${id}`,
    cost_usd: id + 0.25,
    duration_ms: id * 1000,
    input_tokens: id * 10,
    output_tokens: id * 11,
    created_at: `2026-01-0${id % 9}T00:00:00Z`,
    cache_read_tokens: id * 12,
    cache_create_tokens: id * 13,
    model: `model-${id}`,
    context_tokens: id * 14,
    sub_agent_id: `sub-${id}`,
    cumulative_cost_usd: id + 0.5,
  });

  function rewindAndSeed(turns: TurnSeed[]): void {
    const m = new DatabaseManager(file);
    m.db.exec(`
      DROP TABLE usage_turns;
      CREATE TABLE usage_turns (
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
        cumulative_cost_usd REAL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_turns(session_id);
    `);
    const insert = m.db.prepare(
      `INSERT INTO usage_turns (${PRE_MIGRATION_COLUMNS.join(", ")})
       VALUES (${PRE_MIGRATION_COLUMNS.map(() => "?").join(", ")})`,
    );
    for (const t of turns) insert.run(...PRE_MIGRATION_COLUMNS.map((c) => t[c]));
    m.db.pragma(`user_version = ${USAGE_ATTRIBUTION_MIGRATION}`);
    m.close();
  }

  it("carries every existing row and column across the rebuild, ids included", () => {
    const seeds = [turnSeed(3), turnSeed(7)];
    rewindAndSeed(seeds);

    const m = new DatabaseManager(file);
    const rows = m.db.prepare("SELECT * FROM usage_turns ORDER BY id").all() as Record<
      string,
      unknown
    >[];
    expect(rows).toHaveLength(2);
    for (const [i, seed] of seeds.entries()) {
      for (const column of PRE_MIGRATION_COLUMNS) {
        expect(rows[i][column], column).toBe(seed[column]);
      }
    }
    m.close();
  });

  it("gives every pre-existing row the all-null legacy attribution", () => {
    rewindAndSeed([turnSeed(1)]);

    const m = new DatabaseManager(file);
    expect(m.db.prepare("SELECT * FROM usage_turns").get()).toMatchObject({
      service_id: null,
      billing_mode: null,
      rate_input: null,
      rate_output: null,
      rate_cache_read: null,
      rate_cache_write: null,
    });
    m.close();
  });

  it("is a no-op when re-run, so an earlier migration's test rewind cannot drop attribution", () => {
    rewindAndSeed([turnSeed(1)]);
    const m = new DatabaseManager(file);
    m.db
      .prepare(
        `UPDATE usage_turns SET service_id = 'deepseek', billing_mode = 'key',
           rate_input = 1, rate_output = 2, rate_cache_read = 0.5, rate_cache_write = 1`,
      )
      .run();
    m.db.pragma(`user_version = ${MODEL_SELECTION_MIGRATION}`);
    m.close();

    const reopened = new DatabaseManager(file);
    expect(reopened.db.prepare("SELECT * FROM usage_turns").get()).toMatchObject({
      service_id: "deepseek",
      billing_mode: "key",
      rate_input: 1,
    });
    reopened.close();
  });

  it("rejects EVERY partially-attributed row at the write", () => {
    const ATTRIBUTION = [
      ["service_id", "'deepseek'"],
      ["billing_mode", "'key'"],
      ["rate_input", "0.28"],
      ["rate_output", "0.42"],
      ["rate_cache_read", "0.028"],
      ["rate_cache_write", "0"],
    ] as const;

    const m = new DatabaseManager(file);
    const insert = (present: readonly (readonly [string, string])[]) =>
      m.db
        .prepare(
          `INSERT INTO usage_turns (session_id, cost_usd, duration_ms${present.map(([c]) => `, ${c}`).join("")})
           VALUES ('s', 1, 1${present.map(([, v]) => `, ${v}`).join("")})`,
        )
        .run();

    for (let mask = 1; mask < (1 << ATTRIBUTION.length) - 1; mask++) {
      const present = ATTRIBUTION.filter((_, i) => mask & (1 << i));
      expect(() => insert(present), present.map(([c]) => c).join("+")).toThrow(/CHECK constraint/i);
    }

    expect(() => insert([])).not.toThrow();
    expect(() => insert(ATTRIBUTION)).not.toThrow();
    m.close();
  });
});

describe("planning#367 — Codex cumulative rollup repair (real migration)", () => {
  interface TurnSeed {
    id: number;
    session: string;
    input: number | null;
    output: number | null;
    cacheRead?: number | null;
    cacheWrite?: number | null;
    context?: number | null;
    cost?: number;
    cumulativeCost?: number | null;
    subAgentId?: string | null;
    billingMode?: "sub" | "key";
  }

  function rewindAndSeed(sessions: { id: string; agentId: string }[], turns: TurnSeed[]): void {
    const m = new DatabaseManager(file);
    m.db.exec("ALTER TABLE usage_turns DROP COLUMN cumulative_tokens_repaired");
    for (const s of sessions) {
      m.db
        .prepare(
          `INSERT INTO sessions (id, title, created_at, last_used_at, agent_id)
           VALUES (?, ?, '2026-01-01', '2026-01-01', ?)`,
        )
        .run(s.id, s.id, s.agentId);
    }
    for (const t of turns) {
      const attributed = t.billingMode !== undefined;
      m.db
        .prepare(
          `INSERT INTO usage_turns (
             id, session_id, cost_usd, duration_ms,
             input_tokens, output_tokens, cache_read_tokens, cache_create_tokens,
             context_tokens, cumulative_cost_usd, sub_agent_id,
             service_id, billing_mode, rate_input, rate_output, rate_cache_read, rate_cache_write)
           VALUES (?, ?, ?, 1000, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          t.id, t.session, t.cost ?? 0,
          t.input, t.output, t.cacheRead ?? null, t.cacheWrite ?? null,
          t.context ?? null, t.cumulativeCost ?? null, t.subAgentId ?? null,
          attributed ? "openai" : null,
          attributed ? t.billingMode! : null,
          attributed ? 1 : null, attributed ? 2 : null, attributed ? 0.5 : null, attributed ? 0 : null,
        );
    }
    m.db.pragma(`user_version = ${CODEX_ROLLUP_REPAIR_MIGRATION}`);
    m.close();
  }

  function readBack(): Record<string, number | null>[] {
    const m = new DatabaseManager(file);
    const rows = m.db
      .prepare(
        `SELECT id, input_tokens, output_tokens, cache_read_tokens, cache_create_tokens,
                cost_usd, cumulative_tokens_repaired
         FROM usage_turns ORDER BY id`,
      )
      .all() as Record<string, number | null>[];
    m.close();
    return rows;
  }

  const RESUMED_CHAIN: TurnSeed[] = [
    { id: 1, session: "codex-1", input: 200, output: 10, cacheRead: 800 },
    { id: 2, session: "codex-1", input: 400, output: 20, cacheRead: 1600 },
    { id: 3, session: "codex-1", input: 600, output: 30, cacheRead: 2400 },
  ];

  it("rebuilds the per-turn tokens of a resumed Codex chain", () => {
    rewindAndSeed([{ id: "codex-1", agentId: "codex" }], RESUMED_CHAIN);

    expect(readBack()).toEqual([
      { id: 1, input_tokens: 200, output_tokens: 10, cache_read_tokens: 800, cache_create_tokens: null, cost_usd: 0, cumulative_tokens_repaired: 1 },
      { id: 2, input_tokens: 200, output_tokens: 10, cache_read_tokens: 800, cache_create_tokens: null, cost_usd: 0, cumulative_tokens_repaired: 1 },
      { id: 3, input_tokens: 200, output_tokens: 10, cache_read_tokens: 800, cache_create_tokens: null, cost_usd: 0, cumulative_tokens_repaired: 1 },
    ]);
  });

  it("recomputes a metered row's cost from the corrected tokens", () => {
    rewindAndSeed(
      [{ id: "codex-1", agentId: "codex" }],
      RESUMED_CHAIN.map((t, i) => ({
        ...t,
        billingMode: "key" as const,
        cost: ((i + 1) * 200 * 1 + (i + 1) * 10 * 2 + (i + 1) * 800 * 0.5) / 1_000_000,
      })),
    );

    const perTurn = (200 * 1 + 10 * 2 + 800 * 0.5) / 1_000_000;
    expect(readBack().map((r) => r.cost_usd)).toEqual([perTurn, perTurn, perTurn]);
  });

  it("leaves a subscription row's cost alone — it spent nothing to begin with", () => {
    rewindAndSeed(
      [{ id: "codex-1", agentId: "codex" }],
      RESUMED_CHAIN.map((t) => ({ ...t, billingMode: "sub" as const })),
    );
    expect(readBack().map((r) => r.cost_usd)).toEqual([0, 0, 0]);
  });

  it("refuses a Claude session, whose rows were never cumulative", () => {
    rewindAndSeed([{ id: "claude-1", agentId: "claude" }],
      RESUMED_CHAIN.map((t) => ({ ...t, session: "claude-1" })));
    expect(readBack().map((r) => r.input_tokens)).toEqual([200, 400, 600]);
    expect(readBack().map((r) => r.cumulative_tokens_repaired)).toEqual([null, null, null]);
  });

  it("refuses a chain whose cost came from a harness running total", () => {
    rewindAndSeed([{ id: "codex-1", agentId: "codex" }],
      RESUMED_CHAIN.map((t, i) => ({ ...t, cumulativeCost: i + 1 })));
    expect(readBack().map((r) => r.input_tokens)).toEqual([200, 400, 600]);
  });

  it("refuses a chain that is not shaped like a running total", () => {
    rewindAndSeed([{ id: "codex-1", agentId: "codex" }], [
      { id: 1, session: "codex-1", input: 600, output: 30 },
      { id: 2, session: "codex-1", input: 400, output: 20 },
    ]);
    expect(readBack().map((r) => r.input_tokens)).toEqual([600, 400]);
  });

  it("refuses a lone turn, which has nothing to subtract", () => {
    rewindAndSeed([{ id: "codex-1", agentId: "codex" }], [RESUMED_CHAIN[0]]);
    expect(readBack()).toMatchObject([{ input_tokens: 200, cumulative_tokens_repaired: null }]);
  });

  it("refuses sub-agent consults", () => {
    rewindAndSeed([{ id: "codex-1", agentId: "codex" }],
      RESUMED_CHAIN.map((t) => ({ ...t, subAgentId: "codex" })));
    expect(readBack().map((r) => r.input_tokens)).toEqual([200, 400, 600]);
  });

  it("steps over a turn with no telemetry instead of breaking the chain", () => {
    rewindAndSeed([{ id: "codex-1", agentId: "codex" }], [
      RESUMED_CHAIN[0],
      { id: 2, session: "codex-1", input: null, output: null },
      { ...RESUMED_CHAIN[1], id: 3 },
    ]);
    expect(readBack().map((r) => r.input_tokens)).toEqual([200, null, 200]);
  });

  it("does not subtract across a fresh thread started mid-session", () => {
    rewindAndSeed([{ id: "codex-1", agentId: "codex" }], [
      { id: 1, session: "codex-1", input: 100, output: 10, context: 5_000 },
      { id: 2, session: "codex-1", input: 200, output: 20, context: 9_000 },
      { id: 3, session: "codex-1", input: 300, output: 30, context: 2_000 },
      { id: 4, session: "codex-1", input: 500, output: 40, context: 6_000 },
    ]);

    expect(readBack().map((r) => r.input_tokens)).toEqual([100, 100, 300, 200]);
  });

  it("errs toward leaving a row inflated at an occupancy drop it cannot explain", () => {
    rewindAndSeed([{ id: "codex-1", agentId: "codex" }], [
      { id: 1, session: "codex-1", input: 100, output: 10, context: 5_000 },
      { id: 2, session: "codex-1", input: 200, output: 20, context: 1_000 },
      { id: 3, session: "codex-1", input: 300, output: 30, context: 3_000 },
    ]);
    expect(readBack().map((r) => r.input_tokens)).toEqual([100, 200, 100]);
  });

  it("refuses a chain reaching back before any row carried a running total", () => {
    rewindAndSeed(
      [{ id: "codex-1", agentId: "codex" }, { id: "other", agentId: "claude" }],
      [
        ...RESUMED_CHAIN,
        { id: 9, session: "other", input: 50, output: 5, cumulativeCost: 1.5 },
      ],
    );
    expect(readBack().map((r) => r.input_tokens)).toEqual([200, 400, 600, 50]);
  });

  it("repairs a chain that begins after the cumulative column was in use", () => {
    rewindAndSeed(
      [{ id: "codex-1", agentId: "codex" }, { id: "other", agentId: "claude" }],
      [
        { id: 1, session: "other", input: 50, output: 5, cumulativeCost: 1.5 },
        ...RESUMED_CHAIN.map((t) => ({ ...t, id: t.id + 10 })),
      ],
    );
    expect(readBack().map((r) => r.input_tokens)).toEqual([50, 200, 200, 200]);
  });

  it("is a no-op when re-run, so an earlier step's rewind cannot diff a diffed chain", () => {
    rewindAndSeed([{ id: "codex-1", agentId: "codex" }], RESUMED_CHAIN);
    expect(readBack().map((r) => r.input_tokens)).toEqual([200, 200, 200]);

    const m = new DatabaseManager(file);
    m.db.pragma(`user_version = ${CODEX_ROLLUP_REPAIR_MIGRATION}`);
    m.close();

    expect(readBack().map((r) => r.input_tokens)).toEqual([200, 200, 200]);
  });
});

describe("planning#324 — transcript revision triggers", () => {
  let dir: string;
  let file: string;
  let manager: DatabaseManager;

  const revision = (sessionId: string): number => (manager.db
    .prepare("SELECT revision FROM transcript_revisions WHERE session_id = ?")
    .get(sessionId) as { revision: number } | undefined)?.revision ?? 0;

  const insert = (sessionId: string, content: string): void => {
    manager.db
      .prepare("INSERT INTO messages (session_id, role, content) VALUES (?, 'user', ?)")
      .run(sessionId, content);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "transcript-revision-"));
    file = join(dir, "test.db");
    manager = new DatabaseManager(file);
  });

  afterEach(() => {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("moves on raw SQL that never goes near ChatHistoryManager", () => {
    insert("s1", "hello");
    const afterInsert = revision("s1");
    expect(afterInsert).toBeGreaterThan(0);

    manager.db.prepare("UPDATE messages SET content = ? WHERE session_id = ?").run("edited", "s1");
    const afterUpdate = revision("s1");
    expect(afterUpdate).toBeGreaterThan(afterInsert);

    manager.db.prepare("DELETE FROM messages WHERE session_id = ?").run("s1");
    expect(revision("s1")).toBeGreaterThan(afterUpdate);
  });

  it("moves BOTH counters when a row is reassigned to another session", () => {
    insert("s1", "originally s1's");
    insert("s2", "already s2's");
    const s1 = revision("s1");
    const s2 = revision("s2");

    manager.db.prepare("UPDATE messages SET session_id = 's2' WHERE session_id = 's1'").run();

    expect(revision("s2")).toBeGreaterThan(s2);
    expect(revision("s1")).toBeGreaterThan(s1);
  });

  it("survives closing and reopening the database", () => {
    insert("s1", "hello");
    const before = revision("s1");
    expect(before).toBeGreaterThan(0);

    manager.close();
    manager = new DatabaseManager(file);

    expect(revision("s1")).toBe(before);
    insert("s1", "after the restart");
    expect(revision("s1")).toBeGreaterThan(before);
  });

  it("counts per session, not per database", () => {
    insert("s1", "mine");
    const mine = revision("s1");
    insert("s2", "theirs");
    insert("s2", "theirs again");
    expect(revision("s1")).toBe(mine);
    expect(revision("s2")).toBeGreaterThan(mine);
  });

  it("is emptied by clearAll, not resurrected by the messages delete", () => {
    insert("s1", "hello");
    insert("s2", "hello");
    expect(revision("s1")).toBeGreaterThan(0);

    manager.clearAll();

    const rows = manager.db.prepare("SELECT COUNT(*) AS n FROM transcript_revisions").get() as { n: number };
    expect(rows.n).toBe(0);
  });
});

describe("docs/299 — install-level usage rows (real migration)", () => {
  const PRE_MIGRATION_COLUMNS = [
    "id",
    "session_id",
    "cost_usd",
    "duration_ms",
    "input_tokens",
    "output_tokens",
    "created_at",
    "cache_read_tokens",
    "cache_create_tokens",
    "model",
    "context_tokens",
    "sub_agent_id",
    "cumulative_cost_usd",
    "service_id",
    "billing_mode",
    "rate_input",
    "rate_output",
    "rate_cache_read",
    "rate_cache_write",
    "credential_route_id",
    "cumulative_tokens_repaired",
  ] as const;

  type TurnSeed = Record<(typeof PRE_MIGRATION_COLUMNS)[number], string | number>;

  /** Distinct values and non-contiguous IDs expose data lost or regenerated by a rebuild. */
  const turnSeed = (id: number): TurnSeed => ({
    id,
    session_id: `sess-${id}`,
    cost_usd: id + 0.25,
    duration_ms: id * 1000,
    input_tokens: id * 10,
    output_tokens: id * 11,
    created_at: `2026-01-0${id % 9}T00:00:00Z`,
    cache_read_tokens: id * 12,
    cache_create_tokens: id * 13,
    model: `model-${id}`,
    context_tokens: id * 14,
    sub_agent_id: `sub-${id}`,
    cumulative_cost_usd: id + 0.5,
    service_id: "deepseek",
    billing_mode: "key",
    rate_input: id + 0.28,
    rate_output: id + 0.42,
    rate_cache_read: id + 0.028,
    rate_cache_write: id,
    credential_route_id: `route-${id}`,
    cumulative_tokens_repaired: 1,
  });

  /** The shipped shape immediately before the migration: NOT NULL, no classification. */
  function rewindAndSeed(turns: TurnSeed[]): void {
    const m = new DatabaseManager(file);
    m.db.exec(`
      DROP TABLE usage_turns;
      CREATE TABLE usage_turns (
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
        credential_route_id TEXT,
        cumulative_tokens_repaired INTEGER,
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
      CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_turns(session_id);
    `);
    const insert = m.db.prepare(
      `INSERT INTO usage_turns (${PRE_MIGRATION_COLUMNS.join(", ")})
       VALUES (${PRE_MIGRATION_COLUMNS.map(() => "?").join(", ")})`,
    );
    for (const t of turns) insert.run(...PRE_MIGRATION_COLUMNS.map((c) => t[c]));
    m.db.pragma(`user_version = ${INSTALL_LEVEL_USAGE_MIGRATION}`);
    m.close();
  }

  it("carries every existing row and column across the rebuild, ids included", () => {
    const seeds = [turnSeed(3), turnSeed(7)];
    rewindAndSeed(seeds);

    const m = new DatabaseManager(file);
    const rows = m.db.prepare("SELECT * FROM usage_turns ORDER BY id").all() as Record<
      string,
      unknown
    >[];
    expect(rows).toHaveLength(2);
    for (const [i, seed] of seeds.entries()) {
      for (const column of PRE_MIGRATION_COLUMNS) {
        expect(rows[i][column], column).toBe(seed[column]);
      }
    }
    m.close();
  });

  it("accepts a row belonging to no session, which the populated database could not hold", () => {
    rewindAndSeed([turnSeed(1)]);

    const m = new DatabaseManager(file);
    m.db
      .prepare("INSERT INTO usage_turns (session_id, cost_usd, duration_ms) VALUES (NULL, 0.5, 400)")
      .run();
    const row = m.db.prepare("SELECT * FROM usage_turns WHERE session_id IS NULL").get() as Record<
      string,
      unknown
    >;
    expect(row.cost_usd).toBe(0.5);
    m.close();
  });

  it("leaves every pre-existing row unclassified, since sub_agent_id cannot identify background work", () => {
    rewindAndSeed([turnSeed(1)]);

    const m = new DatabaseManager(file);
    expect(m.db.prepare("SELECT * FROM usage_turns").get()).toMatchObject({
      sub_agent_id: "sub-1",
      background_work: 0,
    });
    m.close();
  });

  it("keeps the session index, so the rebuild does not quietly deoptimize lookups", () => {
    rewindAndSeed([turnSeed(1)]);
    const m = new DatabaseManager(file);
    const indexes = m.db.prepare("PRAGMA index_list(usage_turns)").all() as { name: string }[];
    expect(indexes.map((i) => i.name)).toContain("idx_usage_session");
    m.close();
  });

  it("is a no-op when re-run, so an earlier migration's test rewind cannot drop a classification", () => {
    rewindAndSeed([turnSeed(1)]);
    const m = new DatabaseManager(file);
    m.db.prepare("UPDATE usage_turns SET background_work = 1").run();
    m.db.pragma(`user_version = ${INSTALL_LEVEL_USAGE_MIGRATION}`);
    m.close();

    const reopened = new DatabaseManager(file);
    expect(reopened.db.prepare("SELECT * FROM usage_turns").get()).toMatchObject({
      background_work: 1,
    });
    reopened.close();
  });
});

describe("docs/193 — permission cards left pending by older builds (real migration)", () => {
  function rewindAndSeed(prompts: (string | null)[]): void {
    const m = new DatabaseManager(file);
    const insert = m.db.prepare(
      "INSERT INTO messages (session_id, role, content, permission_prompt) VALUES ('s', 'assistant', '', ?)",
    );
    for (const prompt of prompts) insert.run(prompt);
    m.db.pragma(`user_version = ${STALE_PERMISSION_CARD_MIGRATION}`);
    m.close();
  }

  function prompts(m: DatabaseManager): (string | null)[] {
    return (m.db.prepare("SELECT permission_prompt FROM messages ORDER BY id").all() as {
      permission_prompt: string | null;
    }[]).map((r) => r.permission_prompt);
  }

  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

  it("denies a pending card past Claude's idle timeout and keeps the rest of it", () => {
    const createdAt = minutesAgo(31);
    rewindAndSeed([JSON.stringify({ requestId: "perm_1", phase: "pending", toolName: "Bash", summary: "Bash: curl x", createdAt })]);

    const m = new DatabaseManager(file);
    expect(JSON.parse(prompts(m)[0]!)).toEqual({
      requestId: "perm_1",
      phase: "denied",
      toolName: "Bash",
      summary: "Bash: curl x",
      createdAt,
    });
    m.close();
  });

  it("denies a pending card with no createdAt, which only an older build could write", () => {
    rewindAndSeed([JSON.stringify({ requestId: "perm_1", phase: "pending", toolName: "Bash" })]);

    const m = new DatabaseManager(file);
    expect(JSON.parse(prompts(m)[0]!)).toMatchObject({ phase: "denied" });
    m.close();
  });

  // A worker survives an orchestrator restart, so a recent card may still be answerable.
  it("leaves a pending card the agent may still be waiting on", () => {
    const recent = JSON.stringify({ requestId: "perm_3", phase: "pending", toolName: "Bash", createdAt: minutesAgo(5) });
    rewindAndSeed([recent]);

    const m = new DatabaseManager(file);
    expect(prompts(m)).toEqual([recent]);
    m.close();
  });

  it("leaves answered cards, rows without a card, and unreadable JSON untouched", () => {
    const approved = JSON.stringify({ requestId: "perm_2", phase: "approved", toolName: "Write", remembered: true, createdAt: minutesAgo(90) });
    rewindAndSeed([approved, null, "{not json"]);

    const m = new DatabaseManager(file);
    expect(prompts(m)).toEqual([approved, null, "{not json"]);
    m.close();
  });
});

describe("docs/323-archived-session-data-retention — the retention columns (real migration)", () => {
  it("starts the period of each older session at the migration (req 5, req 12)", () => {
    const m = new DatabaseManager(file);
    for (const column of ["archived_at", "retention_floor_at", "retained_data_bytes", "retained_data_measured_at"]) {
      m.db.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
    }
    const insert = m.db.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, user_archived) VALUES (?, ?, '2025-01-01', '2025-01-01', ?)",
    );
    insert.run("archived", "archived", 1);
    insert.run("active", "active", 0);
    m.db.pragma(`user_version = ${DATA_RETENTION_MIGRATION}`);
    m.close();

    const before = Date.now();
    const migrated = new DatabaseManager(file);
    const row = (id: string) => migrated.db.prepare(
      "SELECT archived_at, retention_floor_at, retained_data_bytes FROM sessions WHERE id = ?",
    ).get(id) as { archived_at: string | null; retention_floor_at: string | null; retained_data_bytes: number | null };

    expect(Date.parse(row("archived").retention_floor_at!)).toBeGreaterThanOrEqual(before - 1000);
    expect(row("archived").archived_at).toBe(row("archived").retention_floor_at);
    expect(row("active").archived_at).toBeNull();
    expect(row("active").retention_floor_at).toBe(row("archived").retention_floor_at);
    expect(row("active").retained_data_bytes).toBeNull();

    migrated.db.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at) VALUES ('new', 'new', '2026-10-02', '2026-10-02')",
    ).run();
    expect(row("new").retention_floor_at).toBeNull();
    migrated.close();
  });
});

describe("docs/324-scheduled-sessions — the schedule tables (real migration)", () => {
  const SESSION_COLUMNS = [
    "schedule_id",
    "schedule_run_id",
    "run_finished_at",
    "run_stopped_at",
    "last_turn_outcome",
    "schedule_notes_grants",
  ];
  const sessionColumns = (m: DatabaseManager) =>
    (m.db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map((c) => c.name);
  const tables = (m: DatabaseManager) =>
    (m.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'schedule%'").all() as
      { name: string }[]).map((t) => t.name).sort();

  it("adds the tables and the session columns to an older database", () => {
    const m = new DatabaseManager(file);
    m.db.exec("DROP TABLE schedule_runs; DROP TABLE schedules;");
    for (const column of SESSION_COLUMNS) m.db.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
    m.db.pragma(`user_version = ${SCHEDULES_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    expect(tables(migrated)).toEqual(["schedule_notes_requests", "schedule_proposals", "schedule_runs", "schedules"]);
    expect(sessionColumns(migrated)).toEqual(expect.arrayContaining(SESSION_COLUMNS));
    migrated.close();
  });

  it("replays over a database that already has them, keeping slot claims and session fields", () => {
    const m = new DatabaseManager(file);
    m.db.exec(`
      INSERT INTO schedules (id, name, timing, time_zone, spec, active_since, created_at, updated_at)
        VALUES ('s1', 'Daily', '{}', 'UTC', '{}', 'x', 'x', 'x');
      INSERT INTO schedule_runs (id, schedule_id, slot_at, outcome, created_at) VALUES
        ('r1', 's1', '2026-10-07T09:00:00.000Z', 'started', 'x'),
        ('r2', 's1', NULL, 'started', 'x');
      INSERT INTO sessions (id, title, created_at, last_used_at, ${SESSION_COLUMNS.join(", ")})
        VALUES ('run', 'Run', 'x', 'x', ${SESSION_COLUMNS.map((c) => `'${c}-value'`).join(", ")});
    `);
    const runs = () => m.db.prepare("SELECT id, slot_at FROM schedule_runs ORDER BY id").all();
    const session = (db: DatabaseManager) =>
      db.db.prepare(`SELECT ${SESSION_COLUMNS.join(", ")} FROM sessions WHERE id = 'run'`).get();
    const before = { runs: runs(), session: session(m) };
    m.db.pragma(`user_version = ${SCHEDULES_MIGRATION}`);
    m.close();

    const replayed = new DatabaseManager(file);
    expect(replayed.db.prepare("SELECT id FROM schedules").all()).toEqual([{ id: "s1" }]);
    expect(replayed.db.prepare("SELECT id, slot_at FROM schedule_runs ORDER BY id").all()).toEqual(before.runs);
    expect(session(replayed)).toEqual(before.session);
    expect(before.runs).toHaveLength(2);
    replayed.close();
  });
});

describe("docs/324-scheduled-sessions — the schedule proposal card (real migration)", () => {
  const hasProposalColumn = (m: DatabaseManager) =>
    (m.db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).some((c) => c.name === "schedule_proposal");

  it("adds the transcript column and the record table to an older database, and replays over them", () => {
    const m = new DatabaseManager(file);
    m.db.exec("DROP TABLE schedule_proposals; ALTER TABLE messages DROP COLUMN schedule_proposal;");
    m.db.pragma(`user_version = ${SCHEDULE_PROPOSALS_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    expect(hasProposalColumn(migrated)).toBe(true);
    migrated.db.exec(`
      INSERT INTO sessions (id, title, created_at, last_used_at) VALUES ('s1', 'S', 'x', 'x');
      INSERT INTO schedule_proposals (card_id, session_id, proposal, phase, created_at)
        VALUES ('sch-1', 's1', '{}', 'pending', 'x');
    `);
    migrated.db.pragma(`user_version = ${SCHEDULE_PROPOSALS_MIGRATION}`);
    migrated.close();

    const replayed = new DatabaseManager(file);
    expect(replayed.db.prepare("SELECT card_id, phase FROM schedule_proposals").all())
      .toEqual([{ card_id: "sch-1", phase: "pending" }]);
    replayed.close();
  });
});

describe("docs/324-scheduled-sessions — the notes access card (real migration)", () => {
  const hasCardColumn = (m: DatabaseManager) =>
    (m.db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).some((c) => c.name === "schedule_notes_access");

  it("adds the transcript column and the record table to an older database, and replays over them", () => {
    const m = new DatabaseManager(file);
    m.db.exec("DROP TABLE schedule_notes_requests; ALTER TABLE messages DROP COLUMN schedule_notes_access;");
    m.db.pragma(`user_version = ${SCHEDULE_NOTES_ACCESS_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    expect(hasCardColumn(migrated)).toBe(true);
    migrated.db.exec(`
      INSERT INTO sessions (id, title, created_at, last_used_at) VALUES ('s1', 'S', 'x', 'x');
      INSERT INTO schedule_notes_requests (card_id, session_id, schedule_id, phase, created_at)
        VALUES ('snr-1', 's1', 'sched-1', 'pending', 'x');
    `);
    migrated.db.pragma(`user_version = ${SCHEDULE_NOTES_ACCESS_MIGRATION}`);
    migrated.close();

    const replayed = new DatabaseManager(file);
    expect(replayed.db.prepare("SELECT card_id, phase FROM schedule_notes_requests").all())
      .toEqual([{ card_id: "snr-1", phase: "pending" }]);
    replayed.close();
  });
});

describe("docs/324-scheduled-sessions — a run's own time zone (real migration)", () => {
  const zones = (m: DatabaseManager) => ({
    run: m.db.prepare("SELECT time_zone FROM schedule_runs WHERE id = 'r1'").get(),
    session: m.db.prepare("SELECT run_time_zone FROM sessions WHERE id = 'run'").get(),
  });

  it("adds the columns to an older database, leaves its rows without a zone, and replays over them", () => {
    const m = new DatabaseManager(file);
    m.db.exec(`
      ALTER TABLE schedule_runs DROP COLUMN time_zone;
      ALTER TABLE sessions DROP COLUMN run_time_zone;
      INSERT INTO schedules (id, name, timing, time_zone, spec, active_since, created_at, updated_at)
        VALUES ('s1', 'Daily', '{}', 'UTC', '{}', 'x', 'x', 'x');
      INSERT INTO schedule_runs (id, schedule_id, slot_at, outcome, created_at)
        VALUES ('r1', 's1', '2026-10-07T09:00:00.000Z', 'started', 'x');
      INSERT INTO sessions (id, title, created_at, last_used_at, schedule_id, schedule_run_id)
        VALUES ('run', 'Daily · Oct 7, 09:00', 'x', 'x', 's1', 'r1');
    `);
    m.db.pragma(`user_version = ${SCHEDULE_RUN_TIME_ZONE_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    expect(zones(migrated)).toEqual({ run: { time_zone: null }, session: { run_time_zone: null } });
    migrated.db.exec(`
      UPDATE schedule_runs SET time_zone = 'Europe/Berlin';
      UPDATE sessions SET run_time_zone = 'Europe/Berlin';
    `);
    migrated.db.pragma(`user_version = ${SCHEDULE_RUN_TIME_ZONE_MIGRATION}`);
    migrated.close();

    const replayed = new DatabaseManager(file);
    expect(zones(replayed)).toEqual({ run: { time_zone: "Europe/Berlin" }, session: { run_time_zone: "Europe/Berlin" } });
    replayed.close();
  });
});

describe("docs/239-self-merge-wake — the self-watch gets its own column (real migration)", () => {
  const stored = (m: DatabaseManager) =>
    m.db.prepare("SELECT merge_watch, self_merge_watch FROM sessions WHERE id = 's1'").get();

  it("adds the column to an older database, keeps the rows as they are, and replays over a stored value", () => {
    const m = new DatabaseManager(file);
    m.db.exec(`
      ALTER TABLE sessions DROP COLUMN self_merge_watch;
      INSERT INTO sessions (id, title, created_at, last_used_at, merge_watch) VALUES ('s1', 'S', 'x', 'x', '{"a":1}');
    `);
    m.db.pragma(`user_version = ${SELF_MERGE_WATCH_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    expect(stored(migrated)).toEqual({ merge_watch: '{"a":1}', self_merge_watch: null });
    migrated.db.exec(`UPDATE sessions SET self_merge_watch = '{"b":2}' WHERE id = 's1'`);
    migrated.db.pragma(`user_version = ${SELF_MERGE_WATCH_MIGRATION}`);
    migrated.close();

    const replayed = new DatabaseManager(file);
    expect(stored(replayed)).toEqual({ merge_watch: '{"a":1}', self_merge_watch: '{"b":2}' });
    replayed.close();
  });
});

describe("docs/329-tiered-model-pricing — the stored at-API-rates figure (real migration)", () => {
  const stored = (m: DatabaseManager) =>
    (m.db.prepare("SELECT id, at_api_rates_usd AS usd FROM usage_turns ORDER BY id").all() as { id: number; usd: number | null }[]);

  function rewindAndSeed(): void {
    const m = new DatabaseManager(file);
    m.db.exec(`
      ALTER TABLE usage_turns DROP COLUMN at_api_rates_usd;
      INSERT INTO usage_turns (id, session_id, cost_usd, duration_ms, input_tokens, output_tokens,
        cache_read_tokens, cache_create_tokens, service_id, billing_mode,
        rate_input, rate_output, rate_cache_read, rate_cache_write) VALUES
        (1, 's', 0, 1, 1000000, 500000, 2000000, 100000, 'anthropic', 'sub', 3, 15, 0.3, 3.75),
        (2, 's', 0, 1, 1000000, NULL, NULL, NULL, 'anthropic', 'sub', 3, 15, 0.3, 3.75),
        (3, 's', 0.5, 1, 1000000, 0, 0, 0, 'deepseek', 'key', 0.3, 1.2, 0.006, 0.3),
        (4, 's', 2.0, 1, 1000, 1000, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    `);
    m.db.pragma(`user_version = ${AT_API_RATES_MIGRATION}`);
    m.close();
  }

  it("gives each subscription row the figure its flat rates and totals showed, and no other row one (req 5)", () => {
    rewindAndSeed();
    const m = new DatabaseManager(file);
    const rows = stored(m);
    expect(rows[0].usd).toBeCloseTo((1_000_000 * 3 + 500_000 * 15 + 2_000_000 * 0.3 + 100_000 * 3.75) / 1e6, 12);
    expect(rows[1].usd).toBeCloseTo(3, 12);
    expect(rows[2].usd).toBeNull();
    expect(rows[3].usd).toBeNull();
    m.close();
  });

  it("is a no-op when re-run, so a rewind cannot overwrite a figure a tier priced", () => {
    rewindAndSeed();
    const migrated = new DatabaseManager(file);
    migrated.db.exec("UPDATE usage_turns SET at_api_rates_usd = 99 WHERE id = 1");
    migrated.db.pragma(`user_version = ${AT_API_RATES_MIGRATION}`);
    migrated.close();

    const replayed = new DatabaseManager(file);
    expect(stored(replayed)[0].usd).toBe(99);
    replayed.close();
  });
});

describe("docs/350-issue-event-triggers — issue rules and attached sessions (real migration)", () => {
  const TABLES = [
    "agent_issue_changes", "agent_issue_comments", "issue_rule_events", "issue_rule_proposals", "issue_rule_starts",
    "issue_rules", "issue_sessions", "issue_tracker_checks",
  ];
  const tables = (m: DatabaseManager) =>
    (m.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%issue%'").all() as { name: string }[])
      .map((t) => t.name).sort();
  const dropAll = (m: DatabaseManager) => {
    for (const table of ["issue_rule_events", ...TABLES.filter((t) => t !== "issue_rule_events")]) m.db.exec(`DROP TABLE ${table}`);
    m.db.exec("ALTER TABLE messages DROP COLUMN issue_rule_proposal");
    m.db.exec("ALTER TABLE sessions DROP COLUMN issue_rule_id");
  };

  it("adds the tables and the card column to an older database, and replays over them", () => {
    const m = new DatabaseManager(file);
    dropAll(m);
    m.db.pragma(`user_version = ${ISSUE_RULES_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    expect(tables(migrated)).toEqual(TABLES);
    migrated.db.exec(`INSERT INTO issue_rules (id, repo_url, name, event, filters, trackers, accounts, created_at, updated_at)
      VALUES ('r1', 'r', 'n', '{}', '{}', '[]', '[]', 'x', 'x')`);
    migrated.db.pragma(`user_version = ${ISSUE_RULE_EVENTS_MIGRATION}`);
    migrated.close();

    const replayed = new DatabaseManager(file);
    expect(replayed.db.prepare("SELECT id FROM issue_rules").all()).toEqual([{ id: "r1" }]);
    expect(replayed.db.prepare("SELECT issue_rule_proposal FROM messages").all()).toEqual([]);
    replayed.close();
  });

  it("keeps the one rule of a repository, what it saw, and its open card (docs/350-issue-event-triggers req 45)", () => {
    const m = new DatabaseManager(file);
    dropAll(m);
    m.db.exec(`
      CREATE TABLE issue_rules (repo_url TEXT PRIMARY KEY, trackers TEXT, accounts TEXT, enabled INTEGER, created_at TEXT, updated_at TEXT);
      CREATE TABLE issue_rule_comments (
        repo_url TEXT REFERENCES issue_rules(repo_url) ON DELETE CASCADE, tracker_key TEXT, comment_id TEXT, issue_id TEXT,
        identifier TEXT, author TEXT, author_id TEXT, body TEXT, created_at TEXT, seen_at TEXT, state TEXT, session_id TEXT, handled_at TEXT);
      CREATE TABLE issue_rule_proposals (card_id TEXT PRIMARY KEY, session_id TEXT, repo_url TEXT, base_updated_at TEXT, proposal TEXT,
        phase TEXT, created_at TEXT, resolved_at TEXT, agent_notified INTEGER DEFAULT 0);
      INSERT INTO issue_rules VALUES ('r', '[]', '[]', 0, 'c', 'u');
      INSERT INTO issue_rule_comments VALUES ('r', 'github:o/p', '9', '7', 'p#7', 'me', '1', 'text', 'x', 'x', 'pending', NULL, NULL);
      INSERT INTO issue_rule_proposals (card_id, session_id, repo_url, base_updated_at, proposal, phase, created_at)
        VALUES ('card', 's', 'r', 'u', '{"trackers":[],"accounts":[],"enabled":true}', 'pending', 'x');
    `);
    m.db.pragma(`user_version = ${ISSUE_RULES_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    const rule = migrated.db.prepare("SELECT * FROM issue_rules").get() as Record<string, unknown>;
    expect(rule).toMatchObject({ repo_url: "r", event: '{"kind":"comment"}', start: null, enabled: 0, created_at: "c", updated_at: "u" });
    expect(migrated.db.prepare("SELECT rule_id, event_id, body, state FROM issue_rule_events").all())
      .toEqual([{ rule_id: rule.id, event_id: "9", body: "text", state: "pending" }]);
    const card = migrated.db.prepare("SELECT rule_id, proposal FROM issue_rule_proposals").get() as { rule_id: string; proposal: string };
    expect(card.rule_id).toBe(rule.id);
    expect(JSON.parse(card.proposal)).toMatchObject({ name: "Comments", event: { kind: "comment" }, enabled: true });
    migrated.close();
  });
});

describe("docs/316-done-sessions-return-memory req 12 — old questions on resolved sessions (real migration)", () => {
  it("clears the question only of an ordinary session its PR resolved, and keeps its held turns", () => {
    const m = new DatabaseManager(file);
    m.db.exec(`
      INSERT INTO sessions (id, title, created_at, last_used_at, merged_at, closed_at, schedule_id, awaiting_answer) VALUES
        ('merged', 'S', 'x', '2026-12-20T10:00:00.500Z', '2026-12-20T10:00:00.500Z', NULL, NULL, 1),
        ('merged-old-format', 'S', 'x', '2026-12-20T09:00:00.000Z', '2026-12-20 10:00:00', NULL, NULL, 1),
        ('closed', 'S', 'x', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T10:00:00.000Z', NULL, 1),
        ('unreadable-time', 'S', 'x', 'x', '2026-12-20T10:00:00.000Z', NULL, NULL, 1),
        ('reopened', 'S', 'x', '2026-12-20T10:00:00.501Z', '2026-12-20T10:00:00.500Z', NULL, NULL, 1),
        ('reopened-old-format', 'S', 'x', '2026-12-20 11:00:00', '2026-12-20T10:00:00.000Z', NULL, NULL, 1),
        ('open', 'S', 'x', '2026-12-20T09:00:00.000Z', NULL, NULL, NULL, 1),
        ('scheduled', 'S', 'x', '2026-12-20T09:00:00.000Z', '2026-12-20T10:00:00.000Z', NULL, 'sch', 1);
      INSERT INTO held_turns (session_id, delivery_id, entry, created_at) VALUES ('merged', 'w:1', '{"text":"Resume","execution":"dispatched"}', 'x');
    `);
    m.db.pragma(`user_version = ${OLD_QUESTIONS_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    expect(migrated.db.prepare("SELECT id FROM sessions WHERE awaiting_answer = 1 ORDER BY id").pluck().all())
      .toEqual(["open", "reopened", "reopened-old-format", "scheduled"]);
    expect(migrated.db.prepare("SELECT session_id, delivery_id, entry FROM held_turns").all())
      .toEqual([{ session_id: "merged", delivery_id: "w:1", entry: '{"text":"Resume","execution":"dispatched"}' }]);
    migrated.close();
  });
});

describe("file reviews kept under one path (real migration)", () => {
  it("moves reviews from ./docs/a.md to docs/a.md and merges two drafts of one file", () => {
    const m = new DatabaseManager(file);
    m.db.exec(`
      INSERT INTO file_reviews (id, session_id, file_path, file_type, status, created_at, updated_at) VALUES
        ('sent', 's', './docs/a.md', 'markdown', 'sent', 'x', 'x'),
        ('old', 's', './docs/a.md', 'markdown', 'draft', 'x', 'x'),
        ('empty', 's', 'docs/a.md', 'markdown', 'draft', 'x', 'x'),
        ('old-b', 's', './b.md', 'markdown', 'draft', 'x', 'x'),
        ('new-b', 's', 'b.md', 'markdown', 'draft', 'x', 'x');
      INSERT INTO file_review_comments (id, review_id, kind, quoted_text, text) VALUES
        ('c0', 'sent', 'selection', 'q', 't'), ('c1', 'old', 'selection', 'q', 't'),
        ('c2', 'old-b', 'selection', 'q', 't'), ('c3', 'new-b', 'selection', 'q', 't');
    `);
    m.db.pragma(`user_version = ${REVIEW_PATH_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    expect(migrated.db.prepare("SELECT id, file_path FROM file_reviews ORDER BY id").all()).toEqual([
      { id: "new-b", file_path: "b.md" },
      { id: "old", file_path: "docs/a.md" },
      { id: "sent", file_path: "docs/a.md" },
    ]);
    expect(migrated.db.prepare("SELECT id, review_id FROM file_review_comments ORDER BY id").all()).toEqual([
      { id: "c0", review_id: "sent" }, { id: "c1", review_id: "old" },
      { id: "c2", review_id: "new-b" }, { id: "c3", review_id: "new-b" },
    ]);
    migrated.close();
  });
});

describe("schedule addresses without credentials (real migration)", () => {
  const CLEAN = "https://github.com/o/r";
  const spec = (url: string, prompt = "p") => JSON.stringify({ target: { kind: "repo", repoUrl: url }, params: {}, prompt });
  const PLAIN_SNAPSHOT = JSON.stringify({ action: "chat", messages: [{ role: "user", text: "Look at scheduleProposal and https://a:tok1@github.com/o/r" }] }); // gitleaks:allow
  const targetOf = (json: string) => (JSON.parse(json) as { target: { repoUrl: string } }).target.repoUrl;

  function seed(m: DatabaseManager): void {
    const ins = (sql: string, ...args: unknown[]) => m.db.prepare(sql).run(...args);
    const schedule = "INSERT INTO schedules (id, name, timing, time_zone, spec, active_since, needs_user_reason, created_at, updated_at) VALUES (?, 'A', '{}', 'UTC', ?, 'x', ?, 'x', 'x')";
    ins(schedule, "s1", spec("https://a:tok1@github.com/o/r"), "The repository https://b:tok2@github.com/o/r?ref=dev is not trusted. Trust it."); // gitleaks:allow
    ins(schedule, "s2", spec("git@github.com:o/r.git", "See https://github.com/o/r?ref=development."), null);
    ins(schedule, "s3", spec("https://github.com/o/r?token=abc\\"), null);
    ins(schedule, "s4", spec("https://u:pass'word@github.com/o/r"), "The repository https://u:pass'word@github.com/o/r is not trusted."); // gitleaks:allow
    ins("INSERT INTO schedule_runs (id, schedule_id, spec, outcome, reason, created_at) VALUES ('r1', 's1', ?, 'failed', ?, 'x')",
      spec("https://b:tok2@github.com/o/r?ref=dev"), "Could not clone (https://b:tok2@github.com/o/r?ref=dev). See https://b:tok2@github.com/o/r?ref=development, https://b:tok2@github.com/o/r?ref=dev.2, https://b:tok2@github.com/o/r?ref=dev#setup and https://example.com/help?article=quota#billing."); // gitleaks:allow
    m.db.exec("INSERT INTO sessions (id, title, created_at, last_used_at) VALUES ('sess', 'S', 'x', 'x')");
    const proposal = "INSERT INTO schedule_proposals (card_id, session_id, proposal, phase, created_at) VALUES (?, 'sess', ?, 'pending', 'x')";
    ins(proposal, "sch-1", JSON.stringify({ kind: "create", spec: JSON.parse(spec("https://c:tok3@github.com/o/r")) })); // gitleaks:allow
    ins(proposal, "sch-2", JSON.stringify({ kind: "update", changes: { spec: JSON.parse(spec("https://d:tok4@github.com/o/r")) } })); // gitleaks:allow
    const card = {
      cardId: "sch-2",
      values: [{ label: "Target", before: "Repository https://e:tok5@github.com/o/r", after: "Repository https://h:tok8@github.com/o/other" }], // gitleaks:allow
      prompt: { after: "Keep https://f:tok6@example.com/x as written." }, // gitleaks:allow
      outcome: "The repository https://d:tok4@github.com/o/r is not added to ShipIt.", // gitleaks:allow
    };
    ins("INSERT INTO messages (session_id, role, content, schedule_proposal) VALUES ('sess', 'assistant', '', ?)", JSON.stringify(card));
    ins("INSERT INTO messages (session_id, role, content, notice_id) VALUES ('sess', 'assistant', ?, 'workspace-stale-code')",
      "ShipIt could not get the latest commits of https://b:tok2@github.com/o/r?ref=dev. Ask the agent to fetch."); // gitleaks:allow
    ins("INSERT INTO messages (session_id, role, content, notice_id) VALUES ('sess', 'assistant', ?, 'workspace-stale-code')",
      "ShipIt could not get the latest commits of https://gone:pa'ss@github.com/o/r. Ask the agent to fetch."); // gitleaks:allow
    ins("INSERT INTO messages (session_id, role, content, notice_id) VALUES ('sess', 'assistant', ?, 'workspace-stale-code')",
      "ShipIt could not get the latest commits of https://u:tok@dev.azure.com/org/My Project/_git/Repo. It has no access, or the repository is gone."); // gitleaks:allow
    const snapshot = "INSERT INTO rewind_snapshots (id, session_id, action, payload_json, created_at_ms, expires_at_ms) VALUES (?, 'sess', 'rewind', ?, 0, 9)";
    ins(snapshot, "with-card", JSON.stringify({ action: "chat", messages: [{ role: "assistant", text: "", scheduleProposal: card }] }));
    ins(snapshot, "with-notice", JSON.stringify({ action: "chat", messages: [
      { role: "assistant", text: "ShipIt could not get the latest commits of https://snap:tok9@github.com/o/r. Ask the agent to fetch.", noticeId: "workspace-stale-code" }, // gitleaks:allow
      { role: "assistant", text: "", scheduleProposal: { values: [{ label: "Target", before: "Repository https://rw:tok10@github.com/o/r", after: "Sandbox" }] } }, // gitleaks:allow
    ] }));
    ins(snapshot, "plain", PLAIN_SNAPSHOT);
  }

  it("cleans each stored address and the texts ShipIt wrote with one, and nothing else", () => {
    const m = new DatabaseManager(file);
    seed(m);
    m.db.pragma(`user_version = ${SCHEDULE_CREDENTIALS_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    const q = (sql: string) => migrated.db.prepare(sql).all() as Record<string, string>[];
    const schedules = q("SELECT spec, needs_user_reason FROM schedules ORDER BY id");
    expect(schedules.map((s) => targetOf(s.spec))).toEqual([CLEAN, "git@github.com:o/r.git", CLEAN, CLEAN]);
    expect(schedules[0].needs_user_reason).toBe(`The repository ${CLEAN} is not trusted. Trust it.`);
    expect(schedules[3].needs_user_reason).toBe(`The repository ${CLEAN} is not trusted.`);
    expect(JSON.parse(schedules[1].spec).prompt).toBe("See https://github.com/o/r?ref=development.");
    const [run] = q("SELECT spec, reason FROM schedule_runs");
    expect(targetOf(run.spec)).toBe(CLEAN);
    expect(run.reason).toBe(`Could not clone (${CLEAN}). See https://b:tok2@github.com/o/r?ref=development, https://b:tok2@github.com/o/r?ref=dev.2, https://b:tok2@github.com/o/r?ref=dev#setup and https://example.com/help?article=quota#billing.`); // gitleaks:allow
    const proposals = q("SELECT proposal FROM schedule_proposals ORDER BY card_id").map((p) => JSON.parse(p.proposal));
    expect(proposals[0].spec.target.repoUrl).toBe(CLEAN);
    expect(proposals[1].changes.spec.target.repoUrl).toBe(CLEAN);
    const [{ schedule_proposal }] = q("SELECT schedule_proposal FROM messages WHERE schedule_proposal IS NOT NULL");
    expect(JSON.parse(schedule_proposal)).toEqual({
      cardId: "sch-2",
      values: [{ label: "Target", before: `Repository ${CLEAN}`, after: "Repository https://github.com/o/other" }],
      prompt: { after: "Keep https://f:tok6@example.com/x as written." }, // gitleaks:allow
      outcome: `The repository ${CLEAN} is not added to ShipIt.`,
    });
    expect(q("SELECT content FROM messages WHERE notice_id = 'workspace-stale-code' ORDER BY id")).toEqual([
      { content: `ShipIt could not get the latest commits of ${CLEAN}. Ask the agent to fetch.` },
      { content: `ShipIt could not get the latest commits of ${CLEAN}. Ask the agent to fetch.` },
      { content: "ShipIt could not get the latest commits of https://dev.azure.com/org/My%20Project/_git/Repo. It has no access, or the repository is gone." },
    ]);
    const snapshots = Object.fromEntries(q("SELECT id, payload_json FROM rewind_snapshots").map((s) => [s.id, s.payload_json]));
    expect(JSON.parse(snapshots["with-card"]).messages[0].scheduleProposal).toEqual(JSON.parse(schedule_proposal));
    expect(JSON.parse(snapshots["with-notice"]).messages).toEqual([
      { role: "assistant", text: `ShipIt could not get the latest commits of ${CLEAN}. Ask the agent to fetch.`, noticeId: "workspace-stale-code" },
      { role: "assistant", text: "", scheduleProposal: { values: [{ label: "Target", before: `Repository ${CLEAN}`, after: "Sandbox" }] } },
    ]);
    expect(snapshots.plain).toBe(PLAIN_SNAPSHOT);
    migrated.close();
  });

  it("changes nothing when replayed", () => {
    const m = new DatabaseManager(file);
    seed(m);
    m.db.pragma(`user_version = ${SCHEDULE_CREDENTIALS_MIGRATION}`);
    m.close();
    const once = new DatabaseManager(file);
    const dump = (d: DatabaseManager) => JSON.stringify([
      d.db.prepare("SELECT * FROM schedules ORDER BY id").all(),
      d.db.prepare("SELECT * FROM schedule_runs").all(),
      d.db.prepare("SELECT * FROM schedule_proposals ORDER BY card_id").all(),
      d.db.prepare("SELECT id, content, schedule_proposal FROM messages ORDER BY id").all(),
      d.db.prepare("SELECT * FROM rewind_snapshots ORDER BY id").all(),
    ]);
    const first = dump(once);
    once.db.pragma(`user_version = ${SCHEDULE_CREDENTIALS_MIGRATION}`);
    once.close();
    const twice = new DatabaseManager(file);
    expect(dump(twice)).toBe(first);
    twice.close();
  });
});

describe("docs/322-question-holds-automatic-turns req 10 — who put a message in (real migration)", () => {
  it("keeps the messages of an older database without the mark, and the marks when replayed", () => {
    const rows = (m: DatabaseManager) =>
      m.db.prepare("SELECT content, from_shipit FROM messages ORDER BY id").all();
    const m = new DatabaseManager(file);
    m.db.exec("ALTER TABLE messages DROP COLUMN from_shipit");
    m.db.exec("INSERT INTO messages (session_id, role, content) VALUES ('s1', 'user', 'old')");
    m.db.pragma(`user_version = ${FROM_SHIPIT_MIGRATION}`);
    m.close();

    const migrated = new DatabaseManager(file);
    expect(rows(migrated)).toEqual([{ content: "old", from_shipit: 0 }]);
    migrated.db.exec("INSERT INTO messages (session_id, role, content, from_shipit) VALUES ('s1', 'user', 'new', 1)");
    migrated.db.pragma(`user_version = ${FROM_SHIPIT_MIGRATION}`);
    migrated.close();

    const replayed = new DatabaseManager(file);
    expect(rows(replayed)).toEqual([{ content: "old", from_shipit: 0 }, { content: "new", from_shipit: 1 }]);
    replayed.close();
  });
});
