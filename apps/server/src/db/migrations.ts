import type Database from "better-sqlite3";
import { migrateAuditReceipts } from "./audit.js";

/**
 * SQL migrations kept in code (07 §1): each entry runs once, in order, and
 * `PRAGMA user_version` records how many have run. Never edit an entry that
 * has shipped; add a new one.
 */
const PROJECT_BUDGET_USAGE_V28 = `
CREATE TABLE IF NOT EXISTS project_budget_usage (
  project_id TEXT NOT NULL REFERENCES project(id), cycle_start TEXT NOT NULL,
  latest_seq INTEGER NOT NULL, state TEXT NOT NULL CHECK (json_valid(state)), PRIMARY KEY (project_id, cycle_start));
CREATE INDEX IF NOT EXISTS event_model_budget_seq ON event(project_id, seq) WHERE
  type = 'model.turn' AND trust = 'relay' AND actor_kind IN ('coordinator','orchestrator','worker');
`;

const PROJECT_BUDGET_RESUME_AUDIT_V30 = `CREATE TABLE project_budget_resume_audit (
  project_id TEXT NOT NULL REFERENCES project(id),
  cause_seq INTEGER NOT NULL REFERENCES event(seq),
  requested_at TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES actor(id),
  resumed_at TEXT NOT NULL,
  cycle_start TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('usd','tokens')),
  threshold TEXT NOT NULL,
  known_used TEXT NOT NULL,
  unknown_calls INTEGER NOT NULL CHECK (unknown_calls >= 0),
  unconfirmed_sessions INTEGER NOT NULL CHECK (unconfirmed_sessions >= 0),
  PRIMARY KEY (project_id,cause_seq,requested_at)
)`;

export const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE project (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  settings TEXT NOT NULL DEFAULT '{}',
  owner_id TEXT NOT NULL REFERENCES actor(id),
  coordinator_id TEXT NOT NULL REFERENCES actor(id),
  next_issue_number INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE actor (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'coordinator', 'orchestrator', 'worker', 'system')),
  handle TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  worker_spec TEXT,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE status (
  project_id TEXT NOT NULL REFERENCES project(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL
    CHECK (type IN ('backlog', 'unstarted', 'started', 'review', 'completed', 'canceled')),
  position INTEGER NOT NULL,
  PRIMARY KEY (project_id, id)
);

CREATE TABLE thread (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('working', 'blocked', 'review_ready', 'done', 'failed', 'stopped')),
  orchestrator_id TEXT NOT NULL REFERENCES actor(id),
  open_event_id TEXT NOT NULL,
  checklist TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE issue (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status_id TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  assignee_id TEXT REFERENCES actor(id),
  delegate_id TEXT REFERENCES actor(id),
  parent_id TEXT REFERENCES issue(id),
  thread_id TEXT REFERENCES thread(id),
  spec TEXT,
  branch TEXT UNIQUE,
  branch_worker_id TEXT REFERENCES actor(id),
  created_by TEXT NOT NULL REFERENCES actor(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, number),
  FOREIGN KEY (project_id, status_id) REFERENCES status(project_id, id)
);

CREATE TABLE comment (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES issue(id),
  parent_id TEXT REFERENCES comment(id),
  author_id TEXT NOT NULL REFERENCES actor(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  edited_at TEXT
);

CREATE TABLE agent_session (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES issue(id),
  worker_id TEXT NOT NULL REFERENCES actor(id),
  trigger TEXT NOT NULL,
  directive_comment_id TEXT REFERENCES comment(id),
  state TEXT NOT NULL CHECK (
    state IN ('pending', 'active', 'awaitingInput', 'complete', 'error', 'stale', 'canceled')
  ),
  writes INTEGER NOT NULL,
  branch TEXT,
  head_sha TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX agent_session_issue ON agent_session(issue_id);
CREATE INDEX agent_session_worker ON agent_session(worker_id, state);

CREATE TABLE decision (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES thread(id),
  issue_id TEXT REFERENCES issue(id),
  request TEXT NOT NULL,
  request_event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'withdrawn')),
  chosen INTEGER,
  answer_trust TEXT,
  answered_by TEXT REFERENCES actor(id),
  answered_at TEXT,
  executed_at TEXT,
  execution TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE idempotency (
  actor_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (actor_id, tool, key)
);

CREATE TABLE event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  thread_id TEXT,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  trust TEXT NOT NULL,
  payload TEXT NOT NULL,
  caused_by TEXT
);
CREATE INDEX event_project_seq ON event(project_id, seq);
CREATE INDEX event_thread_seq ON event(thread_id, seq);

-- 06 §1: the event log is never changed or deleted.
CREATE TRIGGER event_no_update BEFORE UPDATE ON event
BEGIN
  SELECT RAISE(ABORT, 'event log is append-only');
END;
CREATE TRIGGER event_no_delete BEFORE DELETE ON event
BEGIN
  SELECT RAISE(ABORT, 'event log is append-only');
END;
`,
  // 04 §1, 05 §1: a session runs as one role with one model and effort. A
  // session recorded before roles takes its role from whether it wrote to a
  // branch and has no model.
  // 04 §4 step 5, 02 P2: `finalized_at` is when the engine wrote the
  // finalization record that releases the branch. A writing session that
  // ended before that record existed released its branch when it ended.
  // 04 §1: a Worker registered before roles has no role settings, so it
  // cannot run. It stays on record, disabled, and gives up a role id it held
  // as its handle so that the role can be registered again: it becomes
  // `legacy-<id>`, with a random suffix when another actor has that handle.
  `
ALTER TABLE agent_session ADD COLUMN role_id TEXT NOT NULL DEFAULT 'worker'
  CHECK (role_id IN ('worker', 'explore', 'search', 'demo-tester'));
UPDATE agent_session SET role_id = 'explore' WHERE writes = 0;
ALTER TABLE agent_session ADD COLUMN model TEXT;
ALTER TABLE agent_session ADD COLUMN effort TEXT
  CHECK (effort IN ('low', 'medium', 'high', 'max'));
ALTER TABLE agent_session ADD COLUMN finalized_at TEXT;
UPDATE agent_session SET finalized_at = updated_at
  WHERE writes = 1 AND state IN ('complete', 'error', 'canceled');
UPDATE actor SET disabled = 1 WHERE kind = 'worker';
UPDATE actor SET handle = 'legacy-' || id || CASE
    WHEN EXISTS (SELECT 1 FROM actor AS taken WHERE taken.handle = 'legacy-' || actor.id)
    THEN '-' || lower(hex(randomblob(8)))
    ELSE ''
  END
  WHERE kind = 'worker' AND handle IN ('worker', 'explore', 'search', 'demo-tester');
`,
  // 05 §1, 02 R17: model assignments, groups and provider balance sources.
  `
CREATE TABLE model_assignment (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  target TEXT NOT NULL CHECK (
    target IN ('coordinator', 'orchestrator', 'worker', 'explore', 'search', 'demo-tester')
  ),
  model TEXT NOT NULL,
  effort TEXT CHECK (effort IN ('low', 'medium', 'high', 'max')),
  changed_by TEXT NOT NULL REFERENCES actor(id),
  changed_at TEXT NOT NULL,
  UNIQUE (project_id, target),
  CHECK (target <> 'coordinator' OR effort IS NULL)
);

CREATE TABLE model_group (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  name TEXT NOT NULL,
  targets TEXT NOT NULL
);

CREATE TABLE provider_account (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  provider TEXT NOT NULL,
  balance_source TEXT NOT NULL CHECK (balance_source IN ('provider_api', 'counted')),
  last_balance REAL,
  checked_at TEXT,
  UNIQUE (project_id, provider)
);
`,
  // Board data and default teams for projects that predate team ownership.
  `
CREATE TABLE team (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, key)
);

CREATE TABLE label (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES team(id),
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (team_id, name)
);

CREATE TABLE issue_label (
  issue_id TEXT NOT NULL REFERENCES issue(id),
  label_id TEXT NOT NULL REFERENCES label(id),
  PRIMARY KEY (issue_id, label_id)
);

CREATE TABLE issue_relation (
  issue_id TEXT NOT NULL REFERENCES issue(id),
  related_id TEXT NOT NULL REFERENCES issue(id),
  type TEXT NOT NULL CHECK (type IN ('blocks', 'related', 'duplicate')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (issue_id, related_id, type),
  CHECK (issue_id <> related_id)
);

CREATE TABLE mention (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES issue(id),
  comment_id TEXT REFERENCES comment(id),
  actor_id TEXT NOT NULL REFERENCES actor(id),
  session_id TEXT REFERENCES agent_session(id),
  created_at TEXT NOT NULL
);

CREATE TABLE agent_activity (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_session(id),
  type TEXT NOT NULL CHECK (type IN ('thought', 'action', 'elicitation', 'response', 'error', 'prompt')),
  body TEXT,
  action TEXT,
  parameter TEXT,
  result TEXT,
  ephemeral INTEGER NOT NULL DEFAULT 0,
  author_id TEXT NOT NULL REFERENCES actor(id),
  created_at TEXT NOT NULL
);

CREATE TABLE link (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES issue(id),
  kind TEXT NOT NULL CHECK (kind IN ('pull_request', 'url')),
  url TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('closes', 'contributes', 'links')),
  external_state TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (issue_id, url)
);

CREATE TABLE document (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES actor(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE memory (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  subject TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES actor(id),
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, subject)
);

ALTER TABLE issue ADD COLUMN team_id TEXT REFERENCES team(id);
ALTER TABLE status ADD COLUMN team_id TEXT REFERENCES team(id);

INSERT INTO team (id, project_id, key, name, created_at)
  SELECT 'tem_' || id, id, key, name, created_at FROM project;
UPDATE issue SET team_id = 'tem_' || project_id;
UPDATE status SET team_id = 'tem_' || project_id;
`,
  `
CREATE TABLE external_effect (
  key TEXT PRIMARY KEY,
  input_hash TEXT NOT NULL,
  result TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE issue_pull (
  issue_id TEXT NOT NULL REFERENCES issue(id),
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL CHECK (pr > 0),
  url TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('closes', 'contributes')),
  state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
  head_sha TEXT NOT NULL,
  PRIMARY KEY (issue_id, repo, pr)
);
CREATE INDEX issue_pull_remote ON issue_pull(repo, pr);

CREATE TABLE worker_finish (
  session_id TEXT PRIMARY KEY REFERENCES agent_session(id),
  outcome TEXT NOT NULL CHECK (outcome IN ('done', 'error', 'canceled')),
  rejected INTEGER NOT NULL DEFAULT 0,
  plan TEXT,
  proposal TEXT,
  consumed TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE issue_unpushed (
  issue_id TEXT NOT NULL REFERENCES issue(id),
  ref TEXT PRIMARY KEY,
  sha TEXT NOT NULL
);
  `,
  `
ALTER TABLE worker_finish ADD COLUMN retain_only INTEGER NOT NULL DEFAULT 0;
ALTER TABLE worker_finish ADD COLUMN checkpoints_pending INTEGER NOT NULL DEFAULT 0;
UPDATE worker_finish SET checkpoints_pending = 1
  WHERE session_id IN (SELECT id FROM agent_session WHERE finalized_at IS NOT NULL);
`,
  `
ALTER TABLE external_effect ADD COLUMN project_id TEXT REFERENCES project(id);
CREATE INDEX external_effect_pending_project ON external_effect(project_id) WHERE result IS NULL;
`,
  `
ALTER TABLE agent_session ADD COLUMN last_activity_at TEXT;

WITH activity_times AS (
  SELECT session_id, created_at AS at FROM agent_activity
  UNION ALL
  SELECT coalesce(json_extract(payload, '$.activity.sessionId'), json_extract(payload, '$.sessionId')), ts
    FROM event WHERE type IN ('activity.created', 'session.action_completed')
), latest AS (
  SELECT session_id, max(strftime('%Y-%m-%dT%H:%M:%fZ', at)) AS at
    FROM activity_times GROUP BY session_id
)
UPDATE agent_session SET last_activity_at = (SELECT at FROM latest WHERE session_id = agent_session.id);
`,
  `
ALTER TABLE agent_session ADD COLUMN start_observed INTEGER NOT NULL DEFAULT 0;
UPDATE agent_session SET start_observed = 1 WHERE state <> 'pending';

CREATE TABLE board_dispatch (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL,
  post_event_id TEXT NOT NULL REFERENCES event(id),
  session_id TEXT NOT NULL REFERENCES agent_session(id),
  role_id TEXT NOT NULL,
  mention_id TEXT REFERENCES mention(id),
  source TEXT NOT NULL CHECK (source IN ('delegate', 'mention')),
  recipe TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('reserved', 'sending', 'settled')),
  outcome TEXT,
  UNIQUE (post_id, role_id)
);
CREATE INDEX board_dispatch_recovery ON board_dispatch(phase, id);

ALTER TABLE issue_pull ADD COLUMN status_basis TEXT;
`,
  `
ALTER TABLE board_dispatch ADD COLUMN sending_boot_id TEXT;
`,
  `
CREATE INDEX idempotency_board_post ON idempotency(json_extract(result, '$.boardPostId'));
`,
  // Answers from before the durable first-call fence are ambiguous. Append
  // audit entries inside the migration; never infer dispatch from old model turns.
  `
WITH answers AS MATERIALIZED (
  SELECT thread_id, json_extract(payload, '$.body.decisionId') AS decision_id, MAX(seq) AS seq
  FROM event WHERE type = 'message.decision.answer'
  GROUP BY thread_id, decision_id
), processed AS MATERIALIZED (
  SELECT thread_id, caused_by, json_extract(payload, '$.decisionId') AS decision_id
  FROM event WHERE type = 'decision.answer_processed'
)
INSERT INTO event
  (id, project_id, thread_id, ts, type, schema_version, actor_kind, actor_id, trust, payload, caused_by)
SELECT 'evt_0' || substr(upper(hex(randomblob(13))), 1, 25),
       t.project_id, t.id, strftime('%Y-%m-%dT%H:%M:%fZ','now'),
       'decision.answer_processed', COALESCE(a.schema_version, 1),
       CASE WHEN system.id IS NULL THEN 'coordinator' ELSE 'system' END,
       COALESCE(system.id, p.coordinator_id), 'relay',
       json_object('decisionId', d.id, 'reason', 'legacy_before_outbox'), a.id
FROM decision d
JOIN thread t ON t.id = d.thread_id
JOIN project p ON p.id = t.project_id
LEFT JOIN actor system ON system.kind = 'system' AND system.handle = 'engine'
LEFT JOIN answers latest ON latest.thread_id = d.thread_id AND latest.decision_id = d.id
LEFT JOIN event a ON a.seq = latest.seq
LEFT JOIN (SELECT DISTINCT thread_id, caused_by FROM processed) via_answer
  ON via_answer.thread_id = d.thread_id AND via_answer.caused_by = a.id
LEFT JOIN (SELECT DISTINCT thread_id, decision_id FROM processed) via_decision
  ON via_decision.thread_id = d.thread_id AND via_decision.decision_id = d.id
WHERE (d.status = 'answered' OR d.answered_at IS NOT NULL)
  AND via_answer.caused_by IS NULL AND via_decision.decision_id IS NULL;
`,
  `
CREATE INDEX IF NOT EXISTS event_decision_answer_marker
  ON event(project_id, thread_id, caused_by, type)
  WHERE type IN ('decision.answer_started', 'decision.answer_processed');
`,
  `
CREATE TABLE IF NOT EXISTS audit_installation (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  key BLOB NOT NULL CHECK (length(key) = 32)
);
INSERT OR IGNORE INTO audit_installation(singleton, key) VALUES (1, randomblob(32));
`,
  `
CREATE TABLE model_turn_input (
  sha TEXT PRIMARY KEY NOT NULL CHECK (length(sha) = 64 AND sha NOT GLOB '*[^0-9a-f]*'),
  json TEXT NOT NULL CHECK (json_valid(json))
);
`,
  `
ALTER TABLE agent_session ADD COLUMN publication_anchor TEXT;
ALTER TABLE external_effect ADD COLUMN attempt TEXT;
ALTER TABLE worker_finish ADD COLUMN publication_refusal TEXT;
`,
  `ALTER TABLE external_effect ADD COLUMN expected_head TEXT;`,
  `
CREATE TABLE agent_wake (
  agent_id TEXT NOT NULL REFERENCES actor(id),
  trigger_id TEXT NOT NULL REFERENCES event(id),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  queued_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  PRIMARY KEY (agent_id, trigger_id)
);
CREATE INDEX agent_wake_trigger ON agent_wake(trigger_id);
CREATE INDEX agent_wake_pending ON agent_wake(state) WHERE state IN ('queued', 'running');
CREATE INDEX event_wake_tool_call ON event(actor_id, caused_by) WHERE type = 'tool.call';
CREATE TABLE agent_wake_chain (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES project(id),
  count INTEGER NOT NULL CHECK (count >= 0)
);
`,
  `
CREATE INDEX IF NOT EXISTS agent_activity_latest_elicitation
  ON agent_activity(session_id, type, ephemeral, created_at DESC, id DESC);
`,
  `
CREATE INDEX IF NOT EXISTS event_model_usage_history
  ON event(project_id, unixepoch(ts, 'subsec') DESC, seq DESC)
  WHERE type = 'model.turn';
CREATE INDEX IF NOT EXISTS event_model_error_history
  ON event(project_id, unixepoch(ts, 'subsec') DESC, seq DESC)
  WHERE type = 'model.turn' AND json_type(payload, '$.error') = 'text';
`,
  `
ALTER TABLE thread ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0
  CHECK (hidden IN (0, 1) AND (hidden = 0 OR status = 'done'));
`,
  `
CREATE INDEX IF NOT EXISTS event_role_budget_alert_seen
  ON event(project_id, json_extract(payload, '$.role'), json_extract(payload, '$.cycle'))
  WHERE type = 'session.budget_alert';
CREATE INDEX IF NOT EXISTS event_worker_failure_history
  ON event(project_id, json_extract(payload, '$.issueId'), seq DESC, json_extract(payload, '$.sessionId'))
  WHERE type IN ('session.call_identity', 'session.failure_sample', 'session.failure_clear');
`,
  `
CREATE INDEX IF NOT EXISTS event_decision_memory_evidence
  ON event(project_id, type, json_extract(payload, '$.memoryId'), seq);
`,
  `
CREATE TABLE IF NOT EXISTS resume_generation (
  project_id TEXT NOT NULL REFERENCES project(id),
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, session_id, generation)
);
CREATE TABLE IF NOT EXISTS resume_checkpoint (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  event_seq INTEGER NOT NULL REFERENCES event(seq),
  summary_version INTEGER CHECK (summary_version > 0),
  PRIMARY KEY (project_id, session_id, generation, version),
  FOREIGN KEY (project_id, session_id, generation)
    REFERENCES resume_generation(project_id, session_id, generation)
);
CREATE TABLE IF NOT EXISTS resume_request_snapshot (
  project_id TEXT NOT NULL REFERENCES project(id),
  snapshot_id TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),
  verified_bytes INTEGER NOT NULL CHECK (verified_bytes BETWEEN 1 AND 8388608),
  created_at TEXT NOT NULL,
  format_version INTEGER NOT NULL DEFAULT 1 CHECK (format_version = 1),
  PRIMARY KEY (project_id, snapshot_id)
);
CREATE TABLE IF NOT EXISTS resume_snapshot_ref (
  project_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  event_seq INTEGER NOT NULL REFERENCES event(seq),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  content_bytes INTEGER NOT NULL CHECK (content_bytes > 0),
  PRIMARY KEY (project_id, snapshot_id, ordinal),
  FOREIGN KEY (project_id, snapshot_id)
    REFERENCES resume_request_snapshot(project_id, snapshot_id)
);
CREATE TABLE IF NOT EXISTS resume_model_request (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, session_id, generation, request_key),
  UNIQUE (project_id, snapshot_id),
  UNIQUE (project_id, request_key),
  FOREIGN KEY (project_id, session_id, generation)
    REFERENCES resume_generation(project_id, session_id, generation),
  FOREIGN KEY (project_id, snapshot_id)
    REFERENCES resume_request_snapshot(project_id, snapshot_id)
);
CREATE TABLE IF NOT EXISTS resume_model_attempt (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  started_at TEXT NOT NULL,
  outcome TEXT CHECK (outcome IN ('completed', 'failed', 'unknown')),
  usage_json TEXT CHECK (usage_json IS NULL OR (outcome IS NOT NULL AND json_valid(usage_json))),
  result_json TEXT CHECK (result_json IS NULL OR (outcome IS NOT NULL AND json_valid(result_json))),
  finished_at TEXT,
  CHECK ((outcome IS NULL AND finished_at IS NULL) OR
    (outcome IS NOT NULL AND finished_at IS NOT NULL)),
  PRIMARY KEY (project_id, session_id, generation, request_key, attempt),
  FOREIGN KEY (project_id, session_id, generation, request_key)
    REFERENCES resume_model_request(project_id, session_id, generation, request_key)
);
CREATE TRIGGER IF NOT EXISTS resume_checkpoint_project BEFORE INSERT ON resume_checkpoint
WHEN NOT EXISTS (SELECT 1 FROM event WHERE seq = NEW.event_seq AND project_id = NEW.project_id)
BEGIN SELECT RAISE(ABORT, 'invalid checkpoint event scope'); END;
CREATE TRIGGER IF NOT EXISTS resume_checkpoint_immutable BEFORE UPDATE ON resume_checkpoint
BEGIN SELECT RAISE(ABORT, 'immutable resume checkpoint'); END;
CREATE TRIGGER IF NOT EXISTS resume_ref_project BEFORE INSERT ON resume_snapshot_ref
WHEN NOT EXISTS (SELECT 1 FROM event WHERE seq = NEW.event_seq AND project_id = NEW.project_id)
  OR EXISTS (SELECT 1 FROM resume_model_request
    WHERE project_id = NEW.project_id AND snapshot_id = NEW.snapshot_id)
BEGIN SELECT RAISE(ABORT, 'invalid or sealed resume reference'); END;
CREATE TRIGGER IF NOT EXISTS resume_snapshot_immutable BEFORE UPDATE ON resume_request_snapshot
BEGIN SELECT RAISE(ABORT, 'immutable resume snapshot'); END;
CREATE TRIGGER IF NOT EXISTS resume_ref_immutable BEFORE UPDATE ON resume_snapshot_ref
BEGIN SELECT RAISE(ABORT, 'immutable resume reference'); END;
CREATE TRIGGER IF NOT EXISTS resume_ref_live BEFORE DELETE ON resume_snapshot_ref
WHEN EXISTS (SELECT 1 FROM resume_model_request
    WHERE project_id = OLD.project_id AND snapshot_id = OLD.snapshot_id)
BEGIN SELECT RAISE(ABORT, 'live resume reference'); END;
CREATE TRIGGER IF NOT EXISTS resume_request_immutable BEFORE UPDATE ON resume_model_request
BEGIN SELECT RAISE(ABORT, 'immutable resume request'); END;
CREATE TRIGGER IF NOT EXISTS resume_attempt_final BEFORE UPDATE ON resume_model_attempt
WHEN OLD.outcome IS NOT NULL OR NEW.outcome IS NULL OR NEW.started_at IS NOT OLD.started_at
  OR NEW.project_id IS NOT OLD.project_id OR NEW.session_id IS NOT OLD.session_id
  OR NEW.generation IS NOT OLD.generation OR NEW.request_key IS NOT OLD.request_key
  OR NEW.attempt IS NOT OLD.attempt
BEGIN SELECT RAISE(ABORT, 'invalid attempt transition'); END;
`,
  `
CREATE TABLE IF NOT EXISTS read_worker_owner (
  project_id TEXT NOT NULL REFERENCES project(id),
  role_id TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE REFERENCES agent_session(id),
  boot_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  checkpoint INTEGER NOT NULL CHECK (checkpoint >= 0),
  phase TEXT NOT NULL CHECK (phase IN ('running', 'awaiting_approval', 'approved', 'finished')),
  expires_at INTEGER CHECK ((phase = 'awaiting_approval') = (expires_at IS NOT NULL)),
  PRIMARY KEY (project_id, role_id, session_id)
);
CREATE TABLE IF NOT EXISTS read_worker_receipt (
  project_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  request_key TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  slot INTEGER NOT NULL CHECK (slot >= 0),
  input_digest TEXT NOT NULL CHECK (length(input_digest) = 64),
  outcome TEXT NOT NULL CHECK (outcome IN ('started', 'unknown', 'confirmed')),
  result_json TEXT CHECK ((outcome = 'confirmed') = (result_json IS NOT NULL)
    AND (result_json IS NULL OR json_valid(result_json))),
  PRIMARY KEY (project_id, role_id, session_id, generation, request_key, attempt, slot),
  FOREIGN KEY (project_id, role_id, session_id)
    REFERENCES read_worker_owner(project_id, role_id, session_id)
);
`,
  `
CREATE TABLE IF NOT EXISTS read_recovery_batch (
  project_id TEXT NOT NULL REFERENCES project(id),
  boot_id TEXT NOT NULL,
  notice_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, boot_id)
);
CREATE TABLE IF NOT EXISTS read_recovery_ticket (
  project_id TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  checkpoint INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  choice TEXT CHECK (choice IS NULL OR choice IN ('continue', 'do_not_send')),
  chosen_by TEXT REFERENCES actor(id),
  chosen_at INTEGER,
  CHECK ((choice IS NULL AND chosen_by IS NULL AND chosen_at IS NULL)
    OR (choice IS NOT NULL AND chosen_by IS NOT NULL AND chosen_at IS NOT NULL)),
  PRIMARY KEY (project_id, session_id, generation, checkpoint),
  FOREIGN KEY (project_id, boot_id) REFERENCES read_recovery_batch(project_id, boot_id),
  FOREIGN KEY (project_id, role_id, session_id)
    REFERENCES read_worker_owner(project_id, role_id, session_id)
);
CREATE INDEX IF NOT EXISTS read_recovery_ticket_batch ON read_recovery_ticket(project_id, boot_id);
`,
  `
CREATE TABLE IF NOT EXISTS resume_model_boundary (
  project_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  owner_generation INTEGER NOT NULL CHECK (owner_generation > 0),
  checkpoint INTEGER NOT NULL CHECK (checkpoint >= 0),
  generation INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  settings_fingerprint TEXT NOT NULL CHECK (length(settings_fingerprint) = 64),
  PRIMARY KEY (project_id, session_id, generation, request_key, attempt),
  UNIQUE (project_id, session_id, owner_generation, checkpoint, attempt),
  FOREIGN KEY (project_id, role_id, session_id)
    REFERENCES read_worker_owner(project_id, role_id, session_id),
  FOREIGN KEY (project_id, session_id, generation, request_key, attempt)
    REFERENCES resume_model_attempt(project_id, session_id, generation, request_key, attempt)
);
CREATE TRIGGER IF NOT EXISTS resume_model_boundary_immutable BEFORE UPDATE ON resume_model_boundary
BEGIN SELECT RAISE(ABORT, 'immutable resume model boundary'); END;
CREATE TABLE IF NOT EXISTS read_recovery_send (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  checkpoint INTEGER NOT NULL,
  origin_generation INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  origin_attempt INTEGER NOT NULL,
  outcome TEXT CHECK (outcome IN ('completed', 'not_sent', 'unknown')),
  PRIMARY KEY (project_id, session_id, generation, checkpoint),
  UNIQUE (project_id, session_id, origin_generation, request_key),
  FOREIGN KEY (project_id, session_id, generation, checkpoint)
    REFERENCES read_recovery_ticket(project_id, session_id, generation, checkpoint),
  FOREIGN KEY (project_id, session_id, origin_generation, request_key, origin_attempt)
    REFERENCES resume_model_boundary(project_id, session_id, generation, request_key, attempt)
);
CREATE TRIGGER IF NOT EXISTS read_recovery_send_exact BEFORE INSERT ON read_recovery_send
WHEN NOT EXISTS (SELECT 1 FROM resume_model_boundary b JOIN read_recovery_ticket t
  ON t.project_id = b.project_id AND t.session_id = b.session_id AND t.checkpoint = b.checkpoint
  JOIN read_worker_owner o ON o.project_id = t.project_id AND o.role_id = t.role_id
    AND o.session_id = t.session_id AND o.boot_id = t.boot_id
    AND o.generation = t.generation AND o.checkpoint = t.checkpoint
  WHERE t.project_id = NEW.project_id AND t.session_id = NEW.session_id
    AND t.generation = NEW.generation AND t.checkpoint = NEW.checkpoint AND t.choice = 'continue'
    AND b.owner_generation < t.generation AND b.generation = NEW.origin_generation
    AND b.request_key = NEW.request_key AND b.attempt = NEW.origin_attempt
    AND NOT EXISTS (SELECT 1 FROM resume_model_attempt a
      WHERE a.project_id = b.project_id AND a.session_id = b.session_id
        AND a.generation = b.generation AND a.request_key = b.request_key
        AND a.outcome = 'completed'))
BEGIN SELECT RAISE(ABORT, 'wrong recovery boundary'); END;
CREATE TRIGGER IF NOT EXISTS read_recovery_send_final BEFORE UPDATE ON read_recovery_send
WHEN OLD.outcome IS NOT NULL OR NEW.outcome IS NULL OR NEW.project_id IS NOT OLD.project_id
  OR NEW.session_id IS NOT OLD.session_id OR NEW.generation IS NOT OLD.generation
  OR NEW.checkpoint IS NOT OLD.checkpoint OR NEW.origin_generation IS NOT OLD.origin_generation
  OR NEW.request_key IS NOT OLD.request_key OR NEW.origin_attempt IS NOT OLD.origin_attempt
BEGIN SELECT RAISE(ABORT, 'invalid recovery send transition'); END;
CREATE TABLE IF NOT EXISTS resume_attempt_usage (
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  event_seq INTEGER NOT NULL UNIQUE REFERENCES event(seq),
  PRIMARY KEY (project_id, session_id, generation, request_key, attempt),
  FOREIGN KEY (project_id, session_id, generation, request_key, attempt)
    REFERENCES resume_model_attempt(project_id, session_id, generation, request_key, attempt)
);
CREATE TRIGGER IF NOT EXISTS resume_attempt_usage_event BEFORE INSERT ON resume_attempt_usage
WHEN NOT EXISTS (SELECT 1 FROM event e JOIN agent_session s ON s.id = NEW.session_id
  WHERE e.seq = NEW.event_seq AND e.project_id = NEW.project_id AND e.type = 'model.turn'
    AND e.actor_kind = 'worker' AND e.actor_id = s.worker_id
    AND json_extract(e.payload, '$.refs.sessionId') = s.id
    AND json_extract(e.payload, '$.refs.issueId') = s.issue_id
    AND json_extract(e.payload, '$.role') = s.role_id)
BEGIN SELECT RAISE(ABORT, 'invalid resume usage event'); END;
CREATE TRIGGER IF NOT EXISTS resume_attempt_usage_immutable BEFORE UPDATE ON resume_attempt_usage
BEGIN SELECT RAISE(ABORT, 'immutable resume attempt usage'); END;
`,
  `
CREATE TABLE IF NOT EXISTS project_budget_stop (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES project(id),
  cause_seq INTEGER NOT NULL REFERENCES event(seq),
  mode TEXT NOT NULL CHECK (mode IN ('soft','hard')),
  requested_at TEXT NOT NULL,
  grace_until TEXT,
  settings TEXT NOT NULL CHECK (json_valid(settings)),
  evidence TEXT NOT NULL CHECK (json_valid(evidence)),
  CHECK ((mode = 'soft') = (grace_until IS NOT NULL))
);
CREATE TRIGGER IF NOT EXISTS project_budget_stop_cause BEFORE INSERT ON project_budget_stop
WHEN NOT EXISTS (SELECT 1 FROM event WHERE seq = NEW.cause_seq AND project_id = NEW.project_id
  AND type = 'model.turn' AND trust = 'relay' AND actor_kind IN ('coordinator','orchestrator','worker'))
BEGIN SELECT RAISE(ABORT, 'invalid project budget stop evidence'); END;
${PROJECT_BUDGET_USAGE_V28}`,
  `
CREATE TABLE IF NOT EXISTS project_budget_stop_phase (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES project_budget_stop(project_id) ON DELETE CASCADE,
  phase TEXT NOT NULL CHECK (phase IN ('soft_requested','cancel_requested')),
  reason TEXT NOT NULL CHECK (reason IN ('soft_threshold','hard_threshold','grace_expired')),
  hard_observed INTEGER NOT NULL DEFAULT 0 CHECK (hard_observed IN (0,1)),
  changed_at TEXT NOT NULL,
  CHECK ((phase = 'soft_requested') = (reason = 'soft_threshold'))
);
CREATE TABLE IF NOT EXISTS project_budget_session_hold (
  project_id TEXT NOT NULL REFERENCES project_budget_stop_phase(project_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES agent_session(id),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  state TEXT NOT NULL CHECK (state IN ('requested','preserved')),
  PRIMARY KEY (project_id, session_id)
);
CREATE TRIGGER IF NOT EXISTS project_budget_session_hold_scope BEFORE INSERT ON project_budget_session_hold
WHEN NOT EXISTS (SELECT 1 FROM agent_session s JOIN issue i ON i.id = s.issue_id
  WHERE s.id = NEW.session_id AND i.project_id = NEW.project_id)
BEGIN SELECT RAISE(ABORT, 'invalid project budget session scope'); END;
CREATE TRIGGER IF NOT EXISTS project_budget_session_hold_scope_immutable
BEFORE UPDATE OF project_id, session_id ON project_budget_session_hold
WHEN NEW.project_id != OLD.project_id OR NEW.session_id != OLD.session_id
BEGIN SELECT RAISE(ABORT, 'immutable project budget session scope'); END;
`,
  `
ALTER TABLE project_budget_session_hold RENAME TO project_budget_session_hold_v29;
DROP TRIGGER project_budget_session_hold_scope;
DROP TRIGGER project_budget_session_hold_scope_immutable;
CREATE TABLE project_budget_session_hold (
  project_id TEXT NOT NULL REFERENCES project(id),
  session_id TEXT NOT NULL REFERENCES agent_session(id),
  generation INTEGER CHECK (generation >= 1),
  state TEXT NOT NULL CHECK (state IN ('requested','preserved')),
  cause_seq INTEGER NOT NULL REFERENCES event(seq),
  requested_at TEXT NOT NULL,
  CHECK (generation IS NOT NULL OR state = 'requested'),
  PRIMARY KEY (project_id, session_id)
);
-- Copy the original hold unchanged and attach the identity of its stop.
INSERT INTO project_budget_session_hold
SELECT h.project_id,h.session_id,h.generation,h.state,s.cause_seq,s.requested_at
FROM project_budget_session_hold_v29 h LEFT JOIN project_budget_stop s ON s.project_id=h.project_id;
DROP TABLE project_budget_session_hold_v29;
CREATE TRIGGER project_budget_session_hold_scope BEFORE INSERT ON project_budget_session_hold
WHEN NOT EXISTS (SELECT 1 FROM agent_session s JOIN issue i ON i.id=s.issue_id
  JOIN project_budget_stop b ON b.project_id=i.project_id
  WHERE s.id=NEW.session_id AND i.project_id=NEW.project_id
  AND b.cause_seq=NEW.cause_seq AND b.requested_at=NEW.requested_at)
BEGIN SELECT RAISE(ABORT, 'invalid project budget session scope'); END;
CREATE TRIGGER project_budget_session_hold_identity
BEFORE UPDATE OF project_id,session_id,generation,cause_seq,requested_at ON project_budget_session_hold
WHEN NEW.project_id IS NOT OLD.project_id OR NEW.session_id IS NOT OLD.session_id
  OR NEW.generation IS NOT OLD.generation OR NEW.cause_seq IS NOT OLD.cause_seq
  OR NEW.requested_at IS NOT OLD.requested_at
BEGIN SELECT RAISE(ABORT, 'immutable project budget session identity'); END;

${PROJECT_BUDGET_RESUME_AUDIT_V30.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS")};
`,
];

const AUDIT_RECEIPTS_VERSION = 14;
const TURN_INPUT_VERSION = 15;
const PUBLICATION_VERSION = 16;

// The unmerged mentions branch briefly used versions 7 and 8 before main
// shipped its own v7. The published sequence remains main v7 then the old
// branch entries as v8/v9. Recognize only the complete old schema signatures.
const MAIN_EFFECT_VERSION = 7;
const MENTIONS_TIME_VERSION = 8;
const MENTIONS_DISPATCH_VERSION = 9;

function recoverPreMergeMentions(sqlite: Database.Database, version: number): number {
  if (version !== MAIN_EFFECT_VERSION && version !== MENTIONS_TIME_VERSION) return version;
  const columns = (table: string) =>
    new Set((sqlite.pragma(`table_info(${table})`) as { name: string }[]).map(({ name }) => name));
  if (columns("external_effect").has("project_id")) return version;
  const session = columns("agent_session");
  if (!session.has("last_activity_at")) return version;
  const dispatch = columns("board_dispatch");
  const observed = session.has("start_observed");
  const statusBasis = columns("issue_pull").has("status_basis");
  const oldV7 = version === MAIN_EFFECT_VERSION && !observed && dispatch.size === 0 && !statusBasis;
  const oldV8 =
    version === MENTIONS_TIME_VERSION &&
    observed &&
    statusBasis &&
    [
      "id",
      "post_id",
      "post_event_id",
      "session_id",
      "role_id",
      "mention_id",
      "source",
      "recipe",
      "phase",
      "outcome",
    ].every((name) => dispatch.has(name)) &&
    (sqlite.pragma("index_list(board_dispatch)") as { name: string }[]).some(
      ({ name }) => name === "board_dispatch_recovery",
    );
  if (!oldV7 && !oldV8) return version;
  return sqlite.transaction(() => {
    const main = MIGRATIONS[MAIN_EFFECT_VERSION - 1];
    const dispatchSql = MIGRATIONS[MENTIONS_DISPATCH_VERSION - 1];
    if (main === undefined || dispatchSql === undefined)
      throw new Error("Migration sequence changed.");
    sqlite.exec(main);
    if (oldV7) sqlite.exec(dispatchSql);
    sqlite.pragma(`user_version = ${MENTIONS_DISPATCH_VERSION}`);
    return MENTIONS_DISPATCH_VERSION;
  })();
}

/**
 * Branch-only v8/v9 already ran the old outbox data migration. Preserve its
 * dispositions while installing main's v8–v11 schema before the relocated index.
 */
function recoverPreMergeLifecycle(sqlite: Database.Database, version: number): number {
  if (version !== 8 && version !== 9) return version;
  const hasColumn = (table: string, column: string) =>
    (sqlite.pragma(`table_info(${table})`) as { name: string }[]).some(
      ({ name }) => name === column,
    );
  if (!hasColumn("external_effect", "project_id") || hasColumn("agent_session", "last_activity_at"))
    return version;
  const oldIndex = (sqlite.pragma("index_list(event)") as { name: string }[]).some(
    ({ name }) => name === "event_decision_answer_marker",
  );
  if ((version === 9) !== oldIndex) return version;
  return sqlite.transaction(() => {
    for (const sql of MIGRATIONS.slice(7, 11)) sqlite.exec(sql);
    const answerIndex = MIGRATIONS[12];
    if (!answerIndex) throw new Error("Missing relocated decision answer index.");
    sqlite.exec(answerIndex);
    sqlite.pragma("user_version = 13");
    return 13;
  })();
}

// Unmerged PR3 used v8/v9 before mentions, v14/v15 before audit, and
// v15/v16 after audit but before main added model turn snapshots.
// Install the missing main schema and audit migration without recreating its
// publication fields or replaying an already completed lifecycle migration.
function recoverPreMergePublication(sqlite: Database.Database, version: number): number {
  if (![8, 9, 14, 15, 16].includes(version)) return version;
  const hasColumn = (table: string, column: string) =>
    (sqlite.pragma(`table_info(${table})`) as { name: string }[]).some(
      ({ name }) => name === column,
    );
  const hasTable = (name: string) =>
    sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined;
  const beforeMentions = version === 8 || version === 9;
  const hadAudit = hasTable("audit_installation");
  const hadExpected = hasColumn("external_effect", "expected_head");
  const anchorVersion = beforeMentions ? 8 : hadAudit ? 15 : 14;
  const expectedVersion = anchorVersion + Number(hadExpected);
  if (
    !hasColumn("external_effect", "project_id") ||
    !hasColumn("agent_session", "publication_anchor") ||
    !hasColumn("external_effect", "attempt") ||
    !hasColumn("worker_finish", "publication_refusal") ||
    beforeMentions === hasColumn("agent_session", "last_activity_at") ||
    version !== expectedVersion ||
    (beforeMentions && hadAudit) ||
    hasTable("model_turn_input") ||
    (!beforeMentions &&
      (!hasColumn("board_dispatch", "sending_boot_id") ||
        !(sqlite.pragma("index_list(event)") as { name: string }[]).some(
          ({ name }) => name === "event_decision_answer_marker",
        )))
  )
    return version;
  return sqlite.transaction(() => {
    if (beforeMentions) for (const sql of MIGRATIONS.slice(7, 13)) sqlite.exec(sql);
    if (!hadAudit) {
      const audit = MIGRATIONS[AUDIT_RECEIPTS_VERSION - 1];
      if (audit === undefined) throw new Error("Missing relocated audit migration.");
      sqlite.exec(audit);
      migrateAuditReceipts(sqlite);
    }
    const turnInput = MIGRATIONS[TURN_INPUT_VERSION - 1];
    if (turnInput === undefined) throw new Error("Missing model turn input migration.");
    sqlite.exec(turnInput);
    const integrated = hadExpected ? PUBLICATION_VERSION + 1 : PUBLICATION_VERSION;
    sqlite.pragma(`user_version = ${integrated}`);
    return integrated;
  })();
}

/** Runs the migrations that have not run yet, each in its own transaction. */
export function migrate(sqlite: Database.Database): void {
  const current = sqlite.pragma("user_version", { simple: true }) as number;
  if (current > MIGRATIONS.length) {
    throw new Error(
      `database schema version ${current} is newer than this engine (${MIGRATIONS.length})`,
    );
  }
  // Repair earlier v28 builds before advancing the schema version.
  if (current === 28) sqlite.transaction(() => sqlite.exec(PROJECT_BUDGET_USAGE_V28))();
  for (
    let version = recoverPreMergeLifecycle(
      sqlite,
      recoverPreMergeMentions(sqlite, recoverPreMergePublication(sqlite, current)),
    );
    version < MIGRATIONS.length;
    version++
  ) {
    const sql = MIGRATIONS[version] ?? "";
    sqlite.transaction(() => {
      if (version === 29) {
        const audit = sqlite
          .prepare("SELECT sql FROM sqlite_schema WHERE name='project_budget_resume_audit'")
          .get() as { sql: string | null } | undefined;
        if (audit !== undefined && audit.sql !== PROJECT_BUDGET_RESUME_AUDIT_V30)
          throw new Error("Incompatible project budget resume audit schema.");
      }
      sqlite.exec(sql);
      if (version + 1 === AUDIT_RECEIPTS_VERSION) migrateAuditReceipts(sqlite);
      sqlite.pragma(`user_version = ${version + 1}`);
    })();
  }
}
