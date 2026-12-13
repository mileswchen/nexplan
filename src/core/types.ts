/** Domain types for NexPlan. */

/**
 * The *nature of the work*, not the artifact it produces. Bugs, test cases and
 * documents already have first-class records with their own tabs (`BUG-N`,
 * `TC-N`, versioned docs), so a work item needs no type for them: record that
 * work as `task` and tag it (`#testing`, `#docs`) when the extra signal matters.
 *
 * `'test' | 'bug' | 'docs'` are legacy values from earlier versions: they are
 * still read back and filtered unchanged, they are just no longer offered when
 * creating an item.
 */
export type WorkItemType = 'task' | 'feature' | 'refactor' | 'chore' | 'research';

/** Types earlier versions wrote; kept readable (and writable via raw JSON). */
export const LEGACY_WORK_ITEM_TYPES = ['test', 'bug', 'docs'] as const;

export type WorkItemStatus =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'review'
  | 'done'
  | 'blocked';

export type Priority = 'P0' | 'P1' | 'P2' | 'P3';

export type ItemSource = 'manual' | 'agent';

export interface Note {
  id: string;
  author: string;
  body: string;
  at: string;
}

/**
 * Maximum decomposition depth, in levels, counting the task itself as level 1:
 *
 *   depth 1  WI-1  task
 *   depth 2  WI-2  └─ subtask
 *   depth 3  WI-3      └─ sub-subtask   ← last level that may be decomposed
 *
 * `decomposeWorkItem` and `moveWorkItem` refuse to go past this. Reads stay
 * permissive: data written before the cap (or by hand) is still returned, with
 * `depth` / `overCap` telling the UI it sits below the limit.
 */
export const MAX_WORK_ITEM_DEPTH = 3;

/** Reserved doc slots every work item carries by default; `custom` = on-demand extra link. */
export type DocLinkKey = 'product' | 'system' | 'custom';

/** A labeled document link attached to a work item (product design, system design, or any extra). */
export interface WorkItemDocLink {
  key: DocLinkKey;
  label: string; // canonical for reserved slots; user-defined for extras
  url: string; // external URL or a NexPlan doc reference (slug / title / slug=…); '' = unfilled slot
}

/** Canonical labels of the two default slots (UI may localize by `key`). */
export const DEFAULT_DOC_LINK_LABELS: Record<'product' | 'system', string> = {
  product: '产品设计文档',
  system: '系统设计文档',
};

export interface WorkItem {
  id: string; // WI-N
  type: WorkItemType;
  title: string;
  description: string;
  status: WorkItemStatus;
  priority: Priority;
  assignee: string | null; // agent id or 'user'
  source: ItemSource;
  parent: string | null; // parent work item id (decomposition)
  children: string[]; // child work item ids
  tags: string[];
  estimate: number | null; // story points / hours
  fixesBug: string[]; // bug ids fixed by this item
  docLink: string | null; // legacy alias of the `system` slot url (kept for MCP/CLI/REST compat)
  /** Default product/system slots (always present) plus on-demand `custom` extras. */
  docLinks: WorkItemDocLink[];
  createdBy: string; // 'user' or agent name
  createdAt: string; // ISO
  updatedAt: string; // ISO
  completedAt: string | null;
  notes: Note[];
}

/** Rollup over a set of work items (direct children or a whole subtree). */
export interface WorkItemRollup {
  total: number;
  done: number;
  open: number;
}

/**
 * A work item rendered as a node of the decomposition tree. Derived, never
 * persisted — `children` (ids) stays the source of truth on disk.
 */
export interface WorkItemNode extends WorkItem {
  /** 1-based absolute depth: 1 = top-level task, 2 = subtask, 3 = sub-subtask. */
  depth: number;
  /** True when this item sits deeper than `MAX_WORK_ITEM_DEPTH` (legacy/hand-written data). */
  overCap: boolean;
  /** True for the tree root the caller asked for. */
  root: boolean;
  /** True when the item itself matched the query that produced this tree. */
  matched: boolean;
  /** Direct children, expanded as nodes (ordered as stored, i.e. creation order). */
  childNodes: WorkItemNode[];
  /** Rollup over direct children only. */
  childProgress: WorkItemRollup;
  /** Rollup over every descendant, excluding this item. */
  subtree: WorkItemRollup;
}

/** A work item plus its ancestor chain, root-first, for breadcrumbs. */
export interface WorkItemPath {
  item: WorkItem;
  /** Ancestors, root-first, excluding `item` itself. */
  ancestors: WorkItem[];
  /** 1-based absolute depth (1 = top level). */
  depth: number;
  overCap: boolean;
}

export type BugSeverity = 'critical' | 'major' | 'minor' | 'trivial';
export type BugStatus = 'open' | 'in_progress' | 'fixed' | 'verified' | 'wontfix' | 'reopened';

export interface Bug {
  id: string; // BUG-N
  title: string;
  description: string;
  severity: BugSeverity;
  status: BugStatus;
  foundBy: ItemSource;
  foundByAgent: string | null;
  evidence: string; // stack trace, logs, repro
  assignee: string | null;
  workItem: string | null; // linked work item that fixes it
  tags: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  notes: Note[];
  /** Test case that discovered this bug (additive; absent on older records). */
  testCase?: string | null;
  /** Test run that discovered this bug (additive; absent on older records). */
  testRun?: string | null;
}

// ---- project plans (gantt) ---------------------------------------------------

export type PlanStatus = 'draft' | 'active' | 'done' | 'archived';
export type PlanTaskStatus = 'todo' | 'doing' | 'done';

/**
 * Where a task's progress number comes from. `manual` keeps the stored
 * `progress` editable by hand; `workitems` derives progress from the linked
 * work items' statuses at read time and stays read-only in the UI.
 */
export type ProgressSource = 'manual' | 'workitems';

/**
 * Work item status → percent progress, applied when a task's progressSource is
 * `workitems`. One table so the Gantt view, `nexplan_plan_get` and REST agree.
 */
export const WI_STATUS_PROGRESS: Record<WorkItemStatus, number> = {
  backlog: 0,
  todo: 0,
  in_progress: 50,
  review: 80,
  done: 100,
  blocked: 0,
};

export const PLAN_STATUSES: PlanStatus[] = ['draft', 'active', 'done', 'archived'];
export const PLAN_TASK_STATUSES: PlanTaskStatus[] = ['todo', 'doing', 'done'];
export const PROGRESS_SOURCES: ProgressSource[] = ['manual', 'workitems'];

/**
 * How a linked work item contributes to a `workitems`-mode task's progress.
 * - `status` (default): the WI's own status mapping (WI_STATUS_PROGRESS).
 * - `subtree`: done-ratio over the WI's descendants — for planning against
 *   top-level WIs whose own status stays `in_progress` while children land.
 *   Leaves fall back to the status mapping; a `done` WI always counts 100.
 */
export type WiProgressMode = 'status' | 'subtree';
export const WI_PROGRESS_MODES: WiProgressMode[] = ['status', 'subtree'];

/** Per-WI aggregation input for plan progress (derived, never persisted). */
export interface WiProgressInfo {
  status: WorkItemStatus;
  subtreeDone: number; // descendants with status done
  subtreeTotal: number; // all descendants (0 for a leaf)
}
export type WiProgressLookup = (id: string) => WiProgressInfo | undefined;

/** A finish-to-start dependency on another task of the same plan. */
export interface PlanDep {
  id: string; // predecessor task id (T-N)
  /** Reserved for SS/FF (post-v1); v1 only supports FS and ignores the value. */
  type?: 'FS';
}

export interface PlanTask {
  id: string; // T-N, unique inside its plan
  title: string;
  start: string; // YYYY-MM-DD
  end: string; // YYYY-MM-DD, >= start; a milestone requires start === end
  progressSource: ProgressSource;
  progress: number; // 0-100; only consulted in `manual` mode
  status: PlanTaskStatus;
  deps: PlanDep[]; // finish-to-start predecessors
  assignee: string | null; // agent id or 'user'
  milestone: boolean; // true → drawn as a diamond
  workItems: string[]; // soft links to WI-N ids (existence checked softly)
  /** workitems-mode aggregation per linked WI; absent = 'status' (legacy). */
  wiProgress?: WiProgressMode;
  note: string;
}

export interface Plan {
  id: string; // PLAN-N
  title: string;
  status: PlanStatus;
  createdBy: string; // 'user' or agent name
  createdAt: string; // ISO
  updatedAt: string; // ISO
  tasks: PlanTask[];
}

/** A plan task decorated with derived progress (never persisted). */
export interface PlanTaskView extends PlanTask {
  /** progressSource-aware progress: manual → stored (`done` → 100); workitems → WI aggregation. */
  effectiveProgress: number;
}

/** Derived, never-persisted plan rollups. */
export interface PlanSummary {
  start: string | null; // min task start
  end: string | null; // max task end
  progress: number; // duration-weighted effective progress across tasks
}

/** A plan decorated with per-task progress, derived dates and validation warnings. */
export interface PlanView extends Plan {
  tasks: PlanTaskView[];
  summary: PlanSummary;
  /** Non-blocking findings from validatePlan — FS conflicts and the like. */
  warnings: string[];
}

export type DocType = 'design' | 'decision' | 'adr' | 'architecture' | 'notes';
export type DocStatus = 'draft' | 'review' | 'approved' | 'superseded';

export interface DocMeta {
  title: string;
  type: DocType;
  status: DocStatus;
  version: number;
  tags: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

/** A fully loaded document: parsed meta + markdown body (frontmatter stripped). */
export interface Doc {
  slug: string;
  content: string; // markdown body, no frontmatter
  meta: DocMeta;
}

export interface DocVersion {
  sha: string;
  version: number;
  author: string;
  date: string; // ISO
  message: string;
}

/** A user/agent comment on a document (kept separate from the doc's versioned body). */
export interface DocComment {
  id: string;
  author: string;
  body: string;
  at: string; // ISO
}

export interface BoardSummary {
  workItems: Record<string, number>;
  bugs: Record<string, number>;
  docs: number;
  totalWorkItems: number;
  totalBugs: number;
  /** Test-case counts by their latest run result (includes a `notRun` key). Hot data only. */
  tests: Record<string, number>;
  totalTestCases: number;
  /** Runs currently in the hot directory (archived runs are not counted here). */
  totalTestRuns: number;
  recent: BoardActivity[];
}

export interface BoardActivity {
  kind: 'workitem' | 'bug' | 'doc' | 'testcase' | 'testrun';
  id: string;
  action: string;
  author: string;
  at: string;
}

// ---- multi-user / multi-project ---------------------------------------------

export type UserRole = 'admin' | 'member' | 'viewer';
export type UserKind = 'human' | 'agent';

export interface User {
  id: string; // e.g. "xiaomo", "claude-code"
  name: string;
  kind: UserKind;
  role: UserRole;
  createdAt: string;
  /** Scrypt hash (`scrypt$salt$hash`) for human logins. Absent for agent users. */
  passwordHash?: string;
  /** True when a default password was issued and must be changed on first login. */
  mustChangePassword?: boolean;
  /** Platform-level marker (multi-tenant): 'super' = platform admin. Org roles live in orgs/<org>/members.json. */
  platform?: 'super' | null;
}

/** Organization (tenant) lifecycle state. */
export type OrgStatus = 'active' | 'suspended' | 'deleted';

/** Organization metadata: `orgs/<key>/org.json`. */
/** Explicit cross-org read-only doc share (F14): token-scoped, expiring, audited. */
export interface DocShare {
  token: string;
  project: string;
  slug: string;
  createdAt: string;
  expiresAt: string;
  createdBy?: string;
  revokedAt?: string;
}

/** Append-only audit record (R6): platform events at root, member/settings per org. */
export interface AuditEvent {
  at: string;
  action: string;
  actor?: string;
  org?: string;
  target?: string;
  detail?: string;
}

export interface OrgMeta {
  key: string;
  name: string;
  status: OrgStatus;
  createdAt: string;
  updatedAt: string;
  /** Default project key inside this organization. */
  defaultProject: string;
  /** Org-level overrides (test policy etc.), applied between workspace and project. */
  settings?: { testPolicy?: TestPolicyOverride };
}

/** One membership entry: `orgs/<key>/members.json` maps userId → this. */
export interface OrgMember {
  role: UserRole;
  joinedAt: string;
}

export interface Project {
  key: string; // e.g. "nexplan"
  name: string; // display name
  description: string;
  members: string[]; // user ids
  createdAt: string;
  updatedAt: string;
  /** Project-level overrides of the workspace test policy. */
  testPolicy?: TestPolicyOverride;
}

/** Per-project board summary (same shape as BoardSummary, scoped to a project). */
export interface ProjectSummary extends BoardSummary {
  projectKey: string;
}

export interface ListFilter {
  status?: WorkItemStatus | WorkItemStatus[];
  type?: WorkItemType | WorkItemType[];
  priority?: Priority | Priority[];
  assignee?: string;
  tags?: string[];
  query?: string; // substring on title/description
  /** Restrict to the direct children of one item, or to top-level items (`null`). */
  parent?: string | null;
  /** Restrict to one absolute depth (1..MAX_WORK_ITEM_DEPTH); tree listings only. */
  depth?: number;
  limit?: number;
}

export interface BugFilter {
  status?: BugStatus | BugStatus[];
  severity?: BugSeverity | BugSeverity[];
  assignee?: string;
  tags?: string[];
  query?: string;
  limit?: number;
}

// ---- test cases & test runs --------------------------------------------------

export type TestCaseType =
  | 'functional'
  | 'regression'
  | 'integration'
  | 'e2e'
  | 'performance'
  | 'security'
  | 'usability'
  | 'other';

export type TestCaseStatus = 'draft' | 'active' | 'deprecated';

export type TestResult = 'pass' | 'fail' | 'blocked' | 'skipped';

export interface TestStep {
  action: string;
  expected: string;
}

export interface TestCase {
  id: string; // TC-N
  title: string;
  description: string;
  type: TestCaseType;
  priority: Priority;
  status: TestCaseStatus;
  preconditions: string;
  steps: TestStep[];
  tags: string[];
  workItem: string | null; // WI-N this case verifies
  bugs: string[]; // BUG-N this case guards
  automated: boolean;
  testFile: string | null; // automation locator, e.g. "test/store.test.ts::claims an item"
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  notes: Note[];
}

/** A test case decorated with derived run statistics (never persisted). */
export interface TestCaseWithStatus extends TestCase {
  lastResult: TestResult | null; // null = never run
  lastRunAt: string | null;
  lastBuild: string | null;
  /**
   * Number of hot runs for this case, or `null` when the caller did not ask for
   * counts (computing them requires a full scan, which the fast list path avoids).
   */
  runCount: number | null;
}

export interface TestRun {
  id: string; // TR-N
  caseId: string; // TC-N
  // ---- snapshot fields, frozen at write time: editing/deleting a case never
  // ---- rewrites history.
  caseTitle: string;
  workItem: string | null;
  // ---- result ----
  result: TestResult;
  actual: string;
  evidence: string;
  environment: string;
  build: string;
  batch: string;
  durationMs: number | null;
  bugIds: string[]; // bugs created by / linked to this run
  executedBy: string;
  executedAt: string;
  notes: Note[];
}

export interface TestCaseFilter {
  status?: TestCaseStatus | TestCaseStatus[];
  type?: TestCaseType | TestCaseType[];
  priority?: Priority | Priority[];
  workItem?: string;
  bug?: string;
  tags?: string[];
  automated?: boolean;
  /** Filter by the case's latest run result; `'notRun'` selects never-run cases. */
  lastResult?: TestResult | 'notRun';
  query?: string;
  limit?: number;
}

export interface TestRunFilter {
  caseId?: string;
  result?: TestResult | TestResult[];
  build?: string;
  batch?: string;
  environment?: string;
  workItem?: string;
  executedBy?: string;
  since?: string; // ISO, inclusive
  until?: string; // ISO, inclusive
  /** Merge archived (cold) runs into the result. Default true. */
  includeArchived?: boolean;
  limit?: number;
}

export interface TestReportFilter {
  batch?: string;
  build?: string;
  workItem?: string;
  since?: string;
  until?: string;
  /** Merge archived (cold) runs into the report. Default true. */
  includeArchived?: boolean;
}

export interface TestReport {
  scope: { project: string; batch?: string; build?: string; workItem?: string; from?: string; to?: string };
  totals: {
    cases: number; // active cases in scope
    runs: number;
    pass: number;
    fail: number;
    blocked: number;
    skipped: number;
    notRun: number; // active cases in scope with no qualifying run
  };
  passRate: number | null; // pass / (pass + fail); null when no pass/fail runs
  coverage: {
    itemsTotal: number;
    itemsWithCases: number;
    itemsWithoutCases: string[]; // capped at 20
    itemsWithoutCasesTotal: number;
  };
  failures: Array<{ caseId: string; title: string; runId: string; build: string; executedAt: string }>;
  notRunCases: Array<{ caseId: string; title: string }>;
  flaky: Array<{ caseId: string; title: string; pass: number; fail: number }>;
}

/** Result of recording one run, including all automatic side effects. */
export interface RecordRunResult {
  run: TestRun;
  testCase: TestCase;
  createdBugs: Bug[];
  updatedBugs: Bug[];
}

/** Verification summary for a work item (informational unless a gate is enabled). */
export interface WorkItemVerification {
  cases: number;
  pass: number;
  fail: number;
  notRun: number;
  failing: string[];
  notRunCases: string[];
  /** Direct children of this item (decomposition rollup). */
  childrenTotal: number;
  childrenDone: number;
  /** Children that are not `done` yet — the reason a parent is still open. */
  childrenOpen: number;
  childrenOpenIds: string[];
}

// ---- archive (cold storage) --------------------------------------------------

export interface ArchivePolicy {
  auto: boolean;
  hotDays: number;
  hotMax: number;
  hysteresisRatio: number;
  minIntervalHours: number;
  minRunsPerArchive: number;
  budgetMs: number;
  bundle: 'month' | 'week';
}

export interface ArchiveResult {
  archived: number;
  bundles: Array<{ file: string; runs: number }>;
  dryRun: boolean;
  /** Set when nothing was archived, explaining why. */
  skipped?: string;
  runs: TestRun[]; // the runs selected (dry-run) or moved (real run)
}

export interface ArchiveBundleInfo {
  file: string;
  runs: number;
  bytes: number;
  from: string | null;
  to: string | null;
  cases: number;
}

export interface ArchiveStatus {
  hotRuns: number;
  archivedRuns: number;
  oldestHotAt: string | null;
  lastEvalAt: string | null;
  lastArchiveAt: string | null;
  policy: ArchivePolicy;
  bundles: ArchiveBundleInfo[];
  indexFresh: boolean;
}

/** Counters-only view of archiving (cheap enough to attach to every query). */
export interface ArchiveSummary {
  hotRuns: number;
  archivedRuns: number;
  oldestHotAt: string | null;
  lastArchiveAt: string | null;
  hotDays: number;
  hotMax: number;
}

/** Per-project test policy (work item completion gate + archive settings). */
export interface TestPolicy {
  requirePassingOnComplete: boolean;
  allowForce: boolean;
  archive: ArchivePolicy;
}

/** Stored override: every field optional, archive settings merged field-wise. */
export interface TestPolicyOverride {
  requirePassingOnComplete?: boolean;
  allowForce?: boolean;
  archive?: Partial<ArchivePolicy>;
}

export const DEFAULT_ARCHIVE_POLICY: ArchivePolicy = {
  auto: true,
  hotDays: 90,
  hotMax: 5000,
  hysteresisRatio: 0.2,
  minIntervalHours: 24,
  minRunsPerArchive: 50,
  budgetMs: 2000,
  bundle: 'month',
};

export const DEFAULT_TEST_POLICY: TestPolicy = {
  requirePassingOnComplete: false,
  allowForce: true,
  archive: { ...DEFAULT_ARCHIVE_POLICY },
};
