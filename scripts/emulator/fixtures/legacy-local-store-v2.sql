-- Legacy Relay local derived store, schema version 2 at 01d5139.
-- Synthetic fixture for scripts/emulator/upgrade-check.sh; never edit to match a newer schema.
PRAGMA user_version = 2;
CREATE TABLE source_items (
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
    );
CREATE INDEX source_items_recent ON source_items (tenant_id, created_at DESC);
CREATE INDEX source_items_captured ON source_items (tenant_id, captured_at);
CREATE TABLE source_facts (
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
    );
CREATE INDEX source_facts_item ON source_facts (tenant_id, source_item_id);
CREATE TABLE relay_events (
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
    );
CREATE UNIQUE INDEX relay_events_extraction ON relay_events
      (tenant_id, source_item_id, normalizer_version, extractor_version, ordinal);
CREATE INDEX relay_events_recent ON relay_events (tenant_id, created_at DESC);
CREATE TABLE classifications (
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
    );
CREATE UNIQUE INDEX classifications_current_per_item ON classifications
      (tenant_id, source_item_id) WHERE superseded_at IS NULL;
CREATE TABLE categories (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
      quiet_by_default INTEGER NOT NULL DEFAULT 0 CHECK (quiet_by_default IN (0, 1)),
      sort_order INTEGER,
      archived_at TEXT,
      PRIMARY KEY (tenant_id, id)
    );
CREATE UNIQUE INDEX categories_slug ON categories (tenant_id, slug);
CREATE TABLE filter_rules (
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
    );
CREATE UNIQUE INDEX filter_rules_revision ON filter_rules (tenant_id, series_id, version);
CREATE TABLE hidden_inbox_events (
      tenant_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      hidden_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, event_id)
    );
CREATE TABLE ai_disclosures (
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
    );
CREATE INDEX ai_disclosures_recent ON ai_disclosures (tenant_id, created_at DESC);
