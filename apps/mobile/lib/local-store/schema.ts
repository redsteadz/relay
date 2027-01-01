/**
 * The device's own copy of the rows the inbox reads.
 *
 * Column names mirror what PostgREST returns rather than a friendlier local shape, because the
 * readers are the shipped feature modules: `features/inbox/api/inbox.ts` selects `raw_expires_at`
 * and `processed_at` and reads facts by `source_item_id`, and a local path has to answer the same
 * questions without a translation layer sitting between the two. Where the server scopes a row by
 * `user_id` under row-level security, this scopes it by `tenant_id` and every statement supplies one.
 *
 * What is deliberately absent is a `body` column, and `subject` and `sender` are deliberately
 * present. That split is not new: `source_items` already stores `sender`, `subject`,
 * `application_id` and `occurred_at` as ordinary columns and encrypts only the raw payload into
 * `raw_ciphertext` (`supabase/migrations/202608240001_initial_schema.sql`). The device keeps its
 * readable copy of what a capture said in `capture_content`, encrypted under a per-tenant
 * AndroidKeyStore key and read back through `getRetainedCaptureContent`. This store adds no second
 * home for that text, so nothing here weakens a protection the capture already has.
 */

/**
 * Bumped for every appended migration. `PRAGMA user_version` records how far a device has run, so a
 * partially migrated database resumes rather than being rebuilt.
 */
export const LOCAL_STORE_SCHEMA_VERSION = 10;

export const LOCAL_STORE_DATABASE_NAME = "relay-local.db";

/**
 * Columns this store must never hold.
 *
 * The privacy decision above is a property of the schema, so it is checked as one. A migration that
 * introduces a place to keep source text fails its test rather than being caught in review, or not.
 */
export const FORBIDDEN_LOCAL_COLUMNS: readonly string[] = [
  "body",
  "raw_ciphertext",
  "raw_nonce",
  "ciphertext",
  "wrapped_data_key",
  "access_token",
  "api_key",
];

/**
 * Every migration, in order, each a list of statements applied in one transaction.
 *
 * Index 0 produces schema version 1. Appending a migration is the only supported change; editing an
 * existing one would leave two devices claiming the same version with different tables.
 */
export const LOCAL_STORE_MIGRATIONS: readonly (readonly string[])[] = [
  [
    `CREATE TABLE source_items (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      source TEXT NOT NULL,
      application_id TEXT,
      sender TEXT,
      subject TEXT,
      occurred_at TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      processed_at TEXT,
      raw_expires_at TEXT,
      attributes TEXT NOT NULL DEFAULT '{}',
      content_fingerprint TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, id)
    )`,
    // The inbox orders by arrival and retention walks by capture time, so both get an index rather
    // than a scan that grows with history.
    `CREATE INDEX source_items_recent ON source_items (tenant_id, created_at DESC)`,
    `CREATE INDEX source_items_captured ON source_items (tenant_id, captured_at)`,

    `CREATE TABLE source_facts (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      source_item_id TEXT NOT NULL,
      normalizer_version INTEGER NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0 AND ordinal <= 63),
      kind TEXT NOT NULL,
      certainty TEXT NOT NULL CHECK (certainty IN ('certain', 'uncertain')),
      value TEXT,
      uncertainty_reason TEXT,
      provenance TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, source_item_id, normalizer_version, ordinal),
      -- An uncertain fact has no value: the normalizer records why it could not resolve one instead.
      -- Mirrors the paired constraint on public.source_facts, so a row that could never be stored
      -- server-side cannot be stored here either.
      CHECK (
        (certainty = 'certain' AND value IS NOT NULL AND uncertainty_reason IS NULL)
        OR (certainty = 'uncertain' AND value IS NULL AND uncertainty_reason IS NOT NULL)
      )
    )`,
    `CREATE INDEX source_facts_item ON source_facts (tenant_id, source_item_id)`,

    `CREATE TABLE relay_events (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      source_item_id TEXT NOT NULL,
      normalizer_version INTEGER NOT NULL,
      extractor_version INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT,
      starts_at TEXT,
      ends_at TEXT,
      due_at TEXT,
      temporal_status TEXT NOT NULL,
      date_ambiguity TEXT,
      time_zone TEXT,
      confidence REAL,
      requires_review INTEGER NOT NULL DEFAULT 0 CHECK (requires_review IN (0, 1)),
      provenance TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, id)
    )`,
    // Extraction is append-only by version, exactly as it is server-side, so one derivation of one
    // capture cannot be stored twice under the same versions.
    `CREATE UNIQUE INDEX relay_events_extraction ON relay_events
      (tenant_id, source_item_id, normalizer_version, extractor_version, ordinal)`,
    `CREATE INDEX relay_events_recent ON relay_events (tenant_id, created_at DESC)`,

    `CREATE TABLE classifications (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      source_item_id TEXT NOT NULL,
      category_id TEXT,
      method TEXT NOT NULL CHECK (method IN ('deterministic', 'semantic', 'manual')),
      confidence REAL,
      rationale TEXT,
      model TEXT,
      origin TEXT NOT NULL CHECK (origin IN ('server', 'device')),
      filter_rule_id TEXT,
      superseded_at TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, id),
      -- A device holds no model credential, so a device row claiming a semantic method would be a
      -- claim it could not have made. Mirrors classifications_device_is_deterministic.
      CHECK (origin <> 'device' OR method = 'deterministic')
    )`,
    // Mirrors classifications_current_per_item_idx: one current classification per capture, so
    // re-filing has to supersede rather than accumulate a second current row.
    `CREATE UNIQUE INDEX classifications_current_per_item ON classifications
      (tenant_id, source_item_id) WHERE superseded_at IS NULL`,

    `CREATE TABLE categories (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
      quiet_by_default INTEGER NOT NULL DEFAULT 0 CHECK (quiet_by_default IN (0, 1)),
      sort_order INTEGER,
      archived_at TEXT,
      PRIMARY KEY (tenant_id, id)
    )`,
    `CREATE UNIQUE INDEX categories_slug ON categories (tenant_id, slug)`,

    `CREATE TABLE filter_rules (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      series_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      name TEXT NOT NULL,
      intent TEXT NOT NULL,
      plan TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      category_id TEXT,
      compiler_version INTEGER,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, id)
    )`,
    // Revisions are immutable server-side and identified by series and version; the local mirror
    // keeps that identity so the newest revision of a series is a query rather than a guess.
    `CREATE UNIQUE INDEX filter_rules_revision ON filter_rules (tenant_id, series_id, version)`,

    `CREATE TABLE hidden_inbox_events (
      tenant_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      hidden_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, event_id)
    )`,
  ],
  [
    /*
     * What this device sent to a model, and where.
     *
     * The device now evaluates semantic clauses itself (ADR-0019), which creates the disclosure
     * obligation the pipeline already carries. Column names mirror `public.ai_disclosures` so the
     * privacy screen reads a device row and a server row through one shape.
     *
     * Metadata only, and that is the whole point: field *names*, redaction counts, the endpoint
     * host, the model, the decision. Never the prompt, never a disclosed value. `endpoint_host`
     * matters more here than server-side, because a device endpoint is frequently a machine on the
     * reader's own network and history has to say so rather than implying OpenAI.
     *
     * `disclosed` is false when a clause was refused before anything left the device, so an attempt
     * that sent nothing is distinguishable from one that sent something and got nothing back.
     */
    `CREATE TABLE ai_disclosures (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      source_item_id TEXT NOT NULL,
      filter_rule_id TEXT,
      provider TEXT NOT NULL DEFAULT 'openai',
      model TEXT NOT NULL,
      disclosed_fields TEXT NOT NULL,
      redactions TEXT NOT NULL DEFAULT '[]',
      purpose TEXT NOT NULL,
      decision TEXT NOT NULL DEFAULT 'undecided'
        CHECK(decision IN ('match','no-match','undecided')),
      disclosed INTEGER NOT NULL DEFAULT 1 CHECK(disclosed IN (0,1)),
      confidence REAL CHECK(confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
      failure_reason TEXT,
      endpoint_host TEXT,
      origin TEXT NOT NULL DEFAULT 'device' CHECK(origin = 'device'),
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, id)
    )`,
    /* The privacy screen reads newest-first for one tenant, which is the only query there is. */
    `CREATE INDEX ai_disclosures_recent ON ai_disclosures (tenant_id, created_at DESC)`,
  ],
  [
    /*
     * Step 1 of the local-first plan: the archive lives in the encrypted native store, so these
     * tables stay derived, metadata-only copies. This migration keeps their existing rows and gives
     * each one the link later slices need.
     *
     * `profile_id` starts equal to the legacy tenant id, so one local profile id can replace the
     * account id without rewriting or losing any row. `archive_id` links a capture-derived row to
     * its permanent archive record; derived-only rows use their own source item id so they can be
     * shown as "original text unavailable" rather than dropped.
     */
    `ALTER TABLE source_items ADD COLUMN profile_id TEXT`,
    `ALTER TABLE source_items ADD COLUMN archive_id TEXT`,
    `UPDATE source_items SET profile_id = tenant_id`,
    `UPDATE source_items SET archive_id = id`,

    `ALTER TABLE source_facts ADD COLUMN profile_id TEXT`,
    `ALTER TABLE source_facts ADD COLUMN archive_id TEXT`,
    `UPDATE source_facts SET profile_id = tenant_id`,
    `UPDATE source_facts SET archive_id = source_item_id`,

    `ALTER TABLE relay_events ADD COLUMN profile_id TEXT`,
    `ALTER TABLE relay_events ADD COLUMN archive_id TEXT`,
    `UPDATE relay_events SET profile_id = tenant_id`,
    `UPDATE relay_events SET archive_id = source_item_id`,

    `ALTER TABLE classifications ADD COLUMN profile_id TEXT`,
    `ALTER TABLE classifications ADD COLUMN archive_id TEXT`,
    `UPDATE classifications SET profile_id = tenant_id`,
    `UPDATE classifications SET archive_id = source_item_id`,

    `ALTER TABLE categories ADD COLUMN profile_id TEXT`,
    `UPDATE categories SET profile_id = tenant_id`,

    `ALTER TABLE filter_rules ADD COLUMN profile_id TEXT`,
    `UPDATE filter_rules SET profile_id = tenant_id`,

    `ALTER TABLE hidden_inbox_events ADD COLUMN profile_id TEXT`,
    `UPDATE hidden_inbox_events SET profile_id = tenant_id`,

    `ALTER TABLE ai_disclosures ADD COLUMN profile_id TEXT`,
    `UPDATE ai_disclosures SET profile_id = tenant_id`,
  ],
  [
    /*
     * Step 1 slice 3 follow-up: local lookup state for the archive.
     *
     * `hidden_archive_items` is the local "removed from inbox" record keyed by archive profile and
     * archive id, so a message can be removed or put back with no account and without needing a
     * derived event. The archive row and its text are never deleted.
     *
     * `archive_placeholder_sync` records which derived local rows have already been offered to the
     * native archive as derived-only placeholders, so a launch with an existing history does not
     * resend every identifier again. Rows are keyed by the archive profile and archive id.
     */
    `CREATE TABLE hidden_archive_items (
      tenant_id TEXT NOT NULL,
      archive_id TEXT NOT NULL,
      hidden_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, archive_id)
    )`,
    `CREATE TABLE archive_placeholder_sync (
      tenant_id TEXT NOT NULL,
      archive_id TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, archive_id)
    )`,
    `CREATE INDEX source_items_archive ON source_items (archive_id)`,
    `CREATE INDEX source_items_id ON source_items (id)`,
  ],
  [
    /*
     * Categories and filing move onto the phone.
     *
     * Classifications are rebuilt first because the old CHECK refused a device row with a semantic
     * method. ADR-0019 lets the phone evaluate semantic clauses against the reader's own endpoint,
     * so both deterministic and semantic device filings are valid now; manual filing is still not a
     * device path. Rebuilding before the category triggers are created keeps the delete trigger's
     * `classifications` reference pointing at the replacement table rather than the renamed v4 one.
     *
     * Categories gain the description and normalized name the screen and uniqueness rule need, and
     * SQLite triggers carry the server's invariants: built-in categories are read-only, names and
     * slugs are unique per profile, and deleting a custom category moves its classifications to
     * Unfiled and clears the rule target in the same transaction instead of refusing the delete.
     */
    `ALTER TABLE classifications RENAME TO classifications_v4`,
    `CREATE TABLE classifications (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      source_item_id TEXT NOT NULL,
      category_id TEXT,
      method TEXT NOT NULL CHECK (method IN ('deterministic', 'semantic', 'manual')),
      confidence REAL,
      rationale TEXT,
      model TEXT,
      origin TEXT NOT NULL CHECK (origin IN ('server', 'device')),
      filter_rule_id TEXT,
      superseded_at TEXT,
      created_at TEXT NOT NULL,
      profile_id TEXT,
      archive_id TEXT,
      PRIMARY KEY (tenant_id, id),
      -- A phone with a reader-configured endpoint can file semantically (ADR-0019); it has no
      -- manual filing path.
      CHECK (origin <> 'device' OR method IN ('deterministic', 'semantic'))
    )`,
    `INSERT INTO classifications (
       tenant_id, id, source_item_id, category_id, method, confidence, rationale, model, origin,
       filter_rule_id, superseded_at, created_at, profile_id, archive_id
     )
     SELECT tenant_id, id, source_item_id, category_id, method, confidence, rationale, model, origin,
            filter_rule_id, superseded_at, created_at, profile_id, archive_id
       FROM classifications_v4`,
    `DROP TABLE classifications_v4`,
    `CREATE UNIQUE INDEX classifications_current_per_item ON classifications
      (tenant_id, source_item_id) WHERE superseded_at IS NULL`,

    `ALTER TABLE categories ADD COLUMN description TEXT`,
    `ALTER TABLE categories ADD COLUMN normalized_name TEXT NOT NULL DEFAULT ''`,
    `UPDATE categories SET sort_order = 0 WHERE sort_order IS NULL`,
    `UPDATE categories SET normalized_name = lower(trim(name))`,
    `CREATE UNIQUE INDEX categories_normalized_name ON categories (tenant_id, normalized_name)`,

    `CREATE TRIGGER categories_guard_insert_validation
     BEFORE INSERT ON categories
     FOR EACH ROW
     WHEN trim(NEW.name) = ''
       OR length(NEW.name) > 60
       OR NEW.normalized_name = ''
       OR NEW.sort_order IS NULL
       OR NEW.sort_order < 0
       OR (NEW.description IS NOT NULL AND length(NEW.description) > 280)
       OR (NEW.is_system = 1 AND NEW.archived_at IS NOT NULL)
     BEGIN
       SELECT RAISE(ABORT, 'invalid-category');
     END`,

    `CREATE TRIGGER categories_guard_system_update
     BEFORE UPDATE ON categories
     FOR EACH ROW
     WHEN OLD.is_system = 1
     BEGIN
       SELECT RAISE(ABORT, 'protected-system-category');
     END`,

    `CREATE TRIGGER categories_guard_identity
     BEFORE UPDATE ON categories
     FOR EACH ROW
     WHEN NEW.tenant_id <> OLD.tenant_id
       OR NEW.id <> OLD.id
       OR NEW.is_system <> OLD.is_system
     BEGIN
       SELECT RAISE(ABORT, 'protected-system-category');
     END`,

    `CREATE TRIGGER categories_guard_update_validation
     BEFORE UPDATE ON categories
     FOR EACH ROW
     WHEN NEW.is_system = 0
       AND (
         trim(NEW.name) = ''
         OR length(NEW.name) > 60
         OR NEW.normalized_name = ''
         OR NEW.sort_order IS NULL
         OR NEW.sort_order < 0
         OR (NEW.description IS NOT NULL AND length(NEW.description) > 280)
       )
     BEGIN
       SELECT RAISE(ABORT, 'invalid-category');
     END`,

    `CREATE TRIGGER categories_unfile_on_delete
     AFTER DELETE ON categories
     FOR EACH ROW
     BEGIN
       UPDATE classifications
          SET category_id = NULL
        WHERE tenant_id = OLD.tenant_id AND category_id = OLD.id;
       UPDATE filter_rules
          SET category_id = NULL
        WHERE tenant_id = OLD.tenant_id AND category_id = OLD.id;
     END`,
  ],
  [
    /*
     * Rules and the one-time account import move onto the phone.
     *
     * `filter_rules` already mirrors the server table's identity and plan, but saving a rule locally
     * also has to carry the compiler's disclosures and the caller's creation key: the disclosures
     * are what the editor displays after saving, and the key is what makes a retried new rule return
     * the first revision instead of appending a second series. Both default safely so revisions
     * copied from older builds or inserted by tests stay valid.
     *
     * `local_imports` records which server-to-phone imports completed for a profile. It is cleared
     * with everything else by Delete all data, so a later signed-in phone can import again.
     */
    `ALTER TABLE filter_rules ADD COLUMN supported_predicates TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE filter_rules ADD COLUMN unsupported_clauses TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE filter_rules ADD COLUMN creation_key TEXT`,
    `CREATE UNIQUE INDEX filter_rules_creation_key ON filter_rules (tenant_id, creation_key)
      WHERE creation_key IS NOT NULL`,
    `CREATE TABLE local_imports (
      tenant_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      profile_id TEXT,
      PRIMARY KEY (tenant_id, kind)
    )`,
  ],
  [
    /*
     * Remembering what a filing pass already decided.
     *
     * `semantic_decisions` keeps each model answer for one capture and one rule revision, so a
     * no-match is not sent to the model again on every pass and the queue advances past the first
     * eight captures. A revision with an identical plan copies settled answers to its new rule
     * id; an edited plan starts clean. `undecided` rows record failed attempts only: they never
     * suppress a retry, they only move that capture behind ones that have never been asked.
     *
     * `filing_marks` records which rule set a capture was last fully evaluated against. A new
     * capture has no mark and is evaluated once; when the rules change, the key changes and every
     * capture is evaluated once against the new rules. Unchanged captures are skipped, so a body
     * rule does not decrypt every archived envelope on every pass.
     */
    `CREATE TABLE semantic_decisions (
      tenant_id TEXT NOT NULL,
      source_item_id TEXT NOT NULL,
      filter_rule_id TEXT NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('match', 'no-match', 'undecided')),
      model TEXT,
      updated_at TEXT NOT NULL,
      profile_id TEXT,
      PRIMARY KEY (tenant_id, source_item_id, filter_rule_id)
    )`,
    `CREATE INDEX semantic_decisions_item
      ON semantic_decisions (tenant_id, source_item_id)`,
    `CREATE TABLE filing_marks (
      tenant_id TEXT NOT NULL,
      source_item_id TEXT NOT NULL,
      rules_key TEXT NOT NULL,
      marked_at TEXT NOT NULL,
      profile_id TEXT,
      PRIMARY KEY (tenant_id, source_item_id)
    )`,
  ],
  [
    /*
     * Captures waiting on a model.
     *
     * A capture blocked by a semantic clause is not settled, so it cannot carry a filing mark, but
     * decrypting it again on every pass is wasted work when the model is absent or busy. This table
     * records the capture and the rule it is waiting on for one rules fingerprint, so the pass
     * selects only the handful of captures it will actually ask about and opens nothing at all when
     * no model is configured. A rule change produces a new key and every capture is evaluated once
     * against the new rules.
     */
    `CREATE TABLE filing_pending (
      tenant_id TEXT NOT NULL,
      source_item_id TEXT NOT NULL,
      filter_rule_id TEXT NOT NULL,
      rules_key TEXT NOT NULL,
      pending_at TEXT NOT NULL,
      profile_id TEXT,
      PRIMARY KEY (tenant_id, source_item_id)
    )`,
    `CREATE INDEX filing_pending_rules ON filing_pending (tenant_id, rules_key)`,
  ],
  [
    /*
     * Every skipped model rule is tracked, not only the first.
     *
     * `filing_waiting` holds one row per waiting rule for a capture. A first rule that is unsure,
     * failing or held back cannot hide the next eligible one, and a rule that returned a
     * low-confidence answer is settled separately instead of being asked again while another waits.
     * `filing_pending` keeps its original single-row shape so a phone still on the previous version
     * can roll back and keep writing its own waiting rows.
     *
     * `semantic_decisions` gains `not_sure` and `confidence` so a settled below-threshold answer is
     * distinguishable from a failed attempt: an `undecided` row with `not_sure = 1` is a result and
     * is not retried until the rule set changes, while `not_sure = 0` is a failure that remains
     * eligible for a retry.
     */
    `CREATE TABLE filing_waiting (
      tenant_id TEXT NOT NULL,
      source_item_id TEXT NOT NULL,
      filter_rule_id TEXT NOT NULL,
      rules_key TEXT NOT NULL,
      pending_at TEXT NOT NULL,
      profile_id TEXT,
      PRIMARY KEY (tenant_id, source_item_id, filter_rule_id)
    )`,
    `INSERT INTO filing_waiting (
       tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id
     )
     SELECT tenant_id, source_item_id, filter_rule_id, rules_key, pending_at, profile_id
       FROM filing_pending`,
    `CREATE INDEX filing_waiting_rules ON filing_waiting (tenant_id, rules_key)`,
    `ALTER TABLE semantic_decisions ADD COLUMN not_sure INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE semantic_decisions ADD COLUMN confidence REAL`,
  ],
  [
    /*
     * A deleted rule stays deleted.
     *
     * Removing a rule from the phone deletes its local revisions, while the hosted copy a signed-in
     * account holds is only ever read. The series id is recorded here so the one-time account import
     * does not put a rule the person deleted back on their phone. Cleared only with the rest of the
     * profile on Delete all data.
     */
    `CREATE TABLE deleted_filter_series (
      tenant_id TEXT NOT NULL,
      series_id TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      profile_id TEXT,
      PRIMARY KEY (tenant_id, series_id)
    )`,
  ],
];

/**
 * Tables holding rows derived from one capture, so retention can drop a capture and everything that
 * describes it together. Ordered child-first for deletion.
 */
export const CAPTURE_SCOPED_TABLES: readonly string[] = [
  "source_facts",
  "relay_events",
  "classifications",
  "source_items",
];

/** Every table, for clearing one tenant completely. */
export const LOCAL_STORE_TABLES: readonly string[] = [
  "source_facts",
  "relay_events",
  "classifications",
  "source_items",
  "categories",
  "filter_rules",
  "hidden_inbox_events",
  "hidden_archive_items",
  "archive_placeholder_sync",
  "ai_disclosures",
  "local_imports",
  "semantic_decisions",
  "filing_marks",
  "filing_pending",
  "filing_waiting",
  "deleted_filter_series",
];
