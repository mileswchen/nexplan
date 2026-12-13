import { z } from 'zod';
import { Workspace } from '../core/workspace.js';
import { MAX_WORK_ITEM_DEPTH } from '../core/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// `as const` tuples keep zod's inferred types as literal unions, which match the
// store's domain types exactly (a `[string, ...string[]]` cast would widen them).
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;
const ITEM_TYPES = ['task', 'feature', 'refactor', 'chore', 'research'] as const;
const ITEM_STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'done', 'blocked'] as const;
const BUG_SEVERITIES = ['critical', 'major', 'minor', 'trivial'] as const;
const BUG_STATUSES = ['open', 'in_progress', 'fixed', 'verified', 'wontfix', 'reopened'] as const;
const DOC_TYPES = ['design', 'decision', 'adr', 'architecture', 'notes'] as const;
const DOC_STATUS = ['draft', 'review', 'approved', 'superseded'] as const;
const USER_ROLES = ['admin', 'member', 'viewer'] as const;
const USER_KINDS = ['human', 'agent'] as const;
const TESTCASE_TYPES = [
  'functional',
  'regression',
  'integration',
  'e2e',
  'performance',
  'security',
  'usability',
  'other',
] as const;
const TESTCASE_STATUSES = ['draft', 'active', 'deprecated'] as const;
const TEST_RESULTS = ['pass', 'fail', 'blocked', 'skipped'] as const;
const PLAN_STATUSES = ['draft', 'active', 'done', 'archived'] as const;
const PLAN_TASK_STATUSES = ['todo', 'doing', 'done'] as const;
const PROGRESS_SOURCES = ['manual', 'workitems'] as const;
const WI_PROGRESS_MODES = ['status', 'subtree'] as const;

const priorities = z.enum(PRIORITIES);
const itemTypes = z.enum(ITEM_TYPES);
const itemStatuses = z.enum(ITEM_STATUSES);
const bugSeverities = z.enum(BUG_SEVERITIES);
const bugStatuses = z.enum(BUG_STATUSES);
const docTypes = z.enum(DOC_TYPES);
const docStatus = z.enum(DOC_STATUS);
const userRoles = z.enum(USER_ROLES);
const userKinds = z.enum(USER_KINDS);
const testCaseTypes = z.enum(TESTCASE_TYPES);
const testCaseStatuses = z.enum(TESTCASE_STATUSES);
const testResults = z.enum(TEST_RESULTS);
const planStatuses = z.enum(PLAN_STATUSES);
const planTaskStatuses = z.enum(PLAN_TASK_STATUSES);
const progressSources = z.enum(PROGRESS_SOURCES);
const wiProgressModes = z.enum(WI_PROGRESS_MODES);
const planDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');
const docLinkEntry = z.object({
  key: z
    .enum(['product', 'system', 'custom'])
    .optional()
    .describe('product/system fill the two default slots (产品设计文档/系统设计文档); omit or custom for an extra link.'),
  label: z.string().optional().describe('Name of an extra link (required for custom entries; ignored for reserved slots).'),
  url: z.string().describe('External URL or a NexPlan doc reference (slug / title / slug=…); empty string clears a reserved slot.'),
});

// A tool handler returns the MCP CallToolResult. `text` is the universal
// representation; `structuredContent` is an optional JSON view for typed clients.
// The MCP result schema requires structuredContent to be a record (not an array),
// so arrays are wrapped in `{ items }`.
function ok(data: unknown) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  const isArray = Array.isArray(data);
  const isObject = data !== null && typeof data === 'object' && !isArray;
  const structuredContent = isObject
    ? (data as Record<string, unknown>)
    : isArray
      ? { items: data }
      : undefined;
  return {
    content: [{ type: 'text' as const, text }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}

// Resolve the project + store + acting author for a tool call.
// `project` defaults to $NEXPLAN_PROJECT, then the workspace default. Access is
// gated by the project's member roster (and strict mode) via the workspace.
//
// The MCP config printed by `nexplan agent config <agent> --project X` scopes an
// agent through $NEXPLAN_PROJECT alone, so every tool call that can touch a
// project has to go through this one helper: an explicit `project` argument
// wins, then the environment, then the workspace default. Skipping the env step
// (or bypassing the helper, as `nexplan_status` used to) silently leaves reads
// and writes on the workspace default project — the wrong project, no error.
function requestedProject(args: Record<string, unknown>): string | undefined {
  return (args.project as string | undefined) || process.env.NEXPLAN_PROJECT;
}

function requestedOrg(args: Record<string, unknown>): string | undefined {
  const v = (args.org as string) || process.env.NEXPLAN_ORG;
  return v ? String(v) : undefined;
}

async function projectStore(workspace: Workspace, args: Record<string, unknown>, opts: { write?: boolean } = {}) {
  const org = requestedOrg(args);
  const project = await workspace.resolveProject(requestedProject(args), org);
  const store = workspace.getStore(project, org);
  const actor = (args.author as string) || process.env.NEXPLAN_AGENT || 'agent';
  await workspace.assertProjectAccess(project, actor, { write: opts.write, org });
  return { store, project, actor, org };
}

export function registerNexplanTools(server: McpServer, workspace: Workspace): void {
  const projectOpt = z
    .string()
    .optional()
    .describe('Project key. Defaults to $NEXPLAN_PROJECT, then the workspace default project.');
  const orgOpt = z
    .string()
    .optional()
    .describe('Organization (tenant) key. Defaults to $NEXPLAN_ORG, then the workspace default org.');

  // ---------------------------------------------------------------- backlog

  const addItemSchema = z.object({
    title: z.string().min(1).describe('Short title of the work item.'),
    type: itemTypes.optional().describe(
      'Nature of the work. Default: task. Bugs, test cases and documents have their own records '
        + '(nexplan_bug_add / nexplan_test_case_add / nexplan_docs_create) instead of a work item type.',
    ),
    description: z.string().optional(),
    priority: priorities.optional().describe('P0..P3. Default: P2.'),
    assignee: z.string().nullish(),
    source: z.enum(['manual', 'agent']).optional(),
    parent: z.string().optional().describe('Parent work item id — creates this item as its subtask.'),
    tags: z.array(z.string()).optional(),
    estimate: z.number().nullish().describe('Story points / hours.'),
    fixesBug: z.array(z.string()).optional().describe('Bug ids this item will fix.'),
    docLink: z.string().optional().describe('Legacy alias: fills the default 系统设计文档 slot.'),
    docLinks: z
      .array(docLinkEntry)
      .optional()
      .describe('Document links. Every item always carries the default 产品设计文档/系统设计文档 slots; use {key:"product"|"system",url} to fill them and {label,url} entries for extra links.'),
  });

  server.registerTool(
    'nexplan_backlog_add',
    {
      title: 'Add backlog items',
      description:
        'Add one or more work items to the backlog. Use this to enter decomposed tasks. ' +
        'Set `parent` to attach an item directly under another one, or `nexplan_backlog_decompose` ' +
        `to split an item into several subtasks at once. Decomposition is limited to ` +
        `${MAX_WORK_ITEM_DEPTH} levels (task → subtask → sub-subtask). ` +
        'Set `author` to your agent name for attribution. `project` selects the project.',
      inputSchema: z.object({
        items: z.array(addItemSchema).min(1),
        author: z.string().optional().describe('Attribution (agent or user name).'),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const created = [];
      for (const it of args.items) {
        created.push(
          await store.createWorkItem({
            ...it,
            author: actor,
            source: actor === 'user' ? 'manual' : it.source,
          }),
        );
      }
      return ok({ created, count: created.length });
    },
  );

  server.registerTool(
    'nexplan_backlog_list',
    {
      title: 'List backlog items',
      description:
        'List/filter work items in the backlog. Flattened list by default; pass `tree: true` to get ' +
        'the same filter as an attached forest where each node carries `depth`, `childNodes`, ' +
        '`childProgress` and `subtree` rollups.',
      inputSchema: z.object({
        status: z.union([itemStatuses, z.array(itemStatuses)]).optional(),
        type: z.union([itemTypes, z.array(itemTypes)]).optional(),
        priority: z.union([priorities, z.array(priorities)]).optional(),
        assignee: z.string().optional(),
        tags: z.array(z.string()).optional(),
        query: z.string().optional().describe('Substring match on title/description.'),
        parent: z.string().optional().describe('Only the subtasks of this item; "top" for top-level items.'),
        depth: z.number().int().positive().optional().describe('Only items at this absolute depth (1..3).'),
        tree: z.boolean().optional().describe('Return the attached tree instead of a flat list.'),
        limit: z.number().int().positive().optional(),
        project: projectOpt,
        org: orgOpt,
        author: z.string().optional().describe('Acting user id (defaults to $NEXPLAN_AGENT).'),
      }),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const { tree, parent, ...rest } = args;
      const filter = {
        ...rest,
        parent: parent === undefined ? undefined : parent === 'top' ? null : parent,
      } as never;
      if (tree) return ok(await store.listWorkItemTrees(filter));
      return ok(await store.listWorkItems(filter));
    },
  );

  server.registerTool(
    'nexplan_backlog_tree',
    {
      title: 'Show the decomposition tree',
      description:
        `Return work items as an attached tree (task → subtask → sub-subtask, max ${MAX_WORK_ITEM_DEPTH} levels). ` +
        'Pass `id` for one item: the response is that node with `childNodes` and rollups. ' +
        'Omit `id` to get a forest of the items matching the filters, each with its subtree as context ' +
        '(`matched: false` marks context nodes pulled in only to keep the attachment visible).',
      inputSchema: z.object({
        id: z.string().optional().describe('Work item id, e.g. WI-3. Omit for a filtered forest.'),
        status: z.union([itemStatuses, z.array(itemStatuses)]).optional(),
        type: z.union([itemTypes, z.array(itemTypes)]).optional(),
        priority: z.union([priorities, z.array(priorities)]).optional(),
        assignee: z.string().optional(),
        tags: z.array(z.string()).optional(),
        query: z.string().optional(),
        parent: z.string().optional().describe('Only the subtasks of this item; "top" for top-level items.'),
        depth: z.number().int().positive().optional().describe('Only items at this absolute depth (1..3).'),
        project: projectOpt,
        org: orgOpt,
        author: z.string().optional().describe('Acting user id (defaults to $NEXPLAN_AGENT).'),
      }),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const { id, project: _p, parent, ...rest } = args;
      if (id) {
        const node = await store.getWorkItemTree(id);
        if (!node) throw new Error(`work item not found: ${id}`);
        const path = await store.workItemPath(id);
        return ok({ ...node, ancestors: path?.ancestors ?? [], path: path ? [...path.ancestors.map((a) => a.id), id] : [id] });
      }
      const filter = {
        ...rest,
        parent: parent === undefined ? undefined : parent === 'top' ? null : parent,
      } as never;
      return ok(await store.listWorkItemTrees(filter));
    },
  );

  server.registerTool(
    'nexplan_backlog_move',
    {
      title: 'Re-attach a backlog item',
      description:
        'Move a work item (and its whole subtree) under another parent, or promote it to the top level ' +
        'with `parent: null`. Refuses cycles and anything that would exceed ' +
        `${MAX_WORK_ITEM_DEPTH} levels. Both sides of the link are updated together.`,
      inputSchema: z.object({
        id: z.string().describe('Work item id, e.g. WI-4.'),
        parent: z.string().nullish().describe('New parent id; null/omitted promotes the item to the top level.'),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      return ok(await store.moveWorkItem(args.id, args.parent ?? null, actor));
    },
  );

  server.registerTool(
    'nexplan_backlog_get',
    {
      title: 'Get a backlog item',
      description: 'Fetch a single work item by id (e.g. WI-3).',
      inputSchema: z.object({ id: z.string().describe('Work item id, e.g. WI-3.'), project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const item = await store.getWorkItem(args.id);
      if (!item) throw new Error(`work item not found: ${args.id}`);
      return ok(item);
    },
  );

  server.registerTool(
    'nexplan_backlog_claim',
    {
      title: 'Claim a backlog item',
      description:
        'Take ownership of a backlog item. Sets assignee and status to in_progress. ' +
        'Call before starting work on an item.',
      inputSchema: z.object({
        id: z.string().describe('Work item id, e.g. WI-3.'),
        assignee: z.string().describe('Who is claiming it (your agent name).'),
        status: itemStatuses.optional(),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      return ok(await store.claimWorkItem(args.id, args.assignee || actor, args.status ?? 'in_progress', actor));
    },
  );

  server.registerTool(
    'nexplan_backlog_update',
    {
      title: 'Update a backlog item',
      description: 'Update any fields of a work item (status, priority, title, description, assignee, tags, estimate).',
      inputSchema: z.object({
        id: z.string(),
        title: z.string().optional(),
        description: z.string().optional(),
        type: itemTypes.optional(),
        priority: priorities.optional(),
        status: itemStatuses.optional(),
        assignee: z.string().nullish(),
        tags: z.array(z.string()).optional(),
        estimate: z.number().nullish(),
        docLink: z.string().nullish().describe('Legacy alias: writes the default 系统设计文档 slot (null clears it).'),
        docLinks: z
          .array(docLinkEntry)
          .optional()
          .describe('Reserved-key entries (product/system) update the default slots in place; custom {label,url} entries replace the extras list; [] clears extras; a reserved-only patch leaves extras untouched.'),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const { id, author: _a, project: _p, ...patch } = args;
      return ok(await store.updateWorkItem(id, patch as never, actor));
    },
  );

  server.registerTool(
    'nexplan_backlog_complete',
    {
      title: 'Complete a backlog item',
      description:
        'Mark a work item as done. Optionally add a completion note and automatically ' +
        'transition bugs listed in fixesBug to fixed.',
      inputSchema: z.object({
        id: z.string(),
        note: z.string().optional().describe('Summary of what was done.'),
        closeLinkedBugs: z.boolean().optional().describe('Default true.'),
        force: z.boolean().optional().describe('Complete even when linked test cases are failing or not run.'),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { project, actor } = await projectStore(workspace, args, { write: true });
      return ok(
        await workspace.completeWorkItem(project, args.id, {
          note: args.note,
          closeLinkedBugs: args.closeLinkedBugs,
          force: args.force,
          author: actor,
        }),
      );
    },
  );

  server.registerTool(
    'nexplan_backlog_decompose',
    {
      title: 'Decompose a backlog item',
      description:
        'Split a parent item into child backlog items (linked to the parent: the child gets `parent`, ' +
        `the parent gets the child id in \`children\`). Maximum ${MAX_WORK_ITEM_DEPTH} levels deep — ` +
        'a level-3 sub-subtask cannot be decomposed any further.',
      inputSchema: z.object({
        parentId: z.string(),
        children: z
          .array(
            z.object({
              title: z.string().min(1),
              type: itemTypes.optional(),
              description: z.string().optional(),
              priority: priorities.optional(),
            }),
          )
          .min(1),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      return ok(await store.decomposeWorkItem(args.parentId, args.children, actor));
    },
  );

  server.registerTool(
    'nexplan_backlog_note',
    {
      title: 'Add a note to a backlog item',
      description: 'Append a progress/context note to a work item.',
      inputSchema: z.object({
        id: z.string(),
        body: z.string().min(1),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      return ok(await store.addWorkItemNote(args.id, args.body, actor));
    },
  );

  server.registerTool(
    'nexplan_backlog_delete',
    {
      title: 'Delete a backlog item',
      description:
        'Delete a work item. Only the item\'s creator or a project admin (role=admin) can ' +
        'delete it; members can edit but not remove. An item that still has child items ' +
        'cannot be deleted — delete the children first.',
      inputSchema: z.object({
        id: z.string().describe('Work item id, e.g. WI-3.'),
        author: z.string().optional().describe('Deleting actor (your agent/user name).'),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { project, actor } = await projectStore(workspace, args, { write: true });
      return ok(await workspace.deleteWorkItem(project, args.id, actor));
    },
  );

  // ------------------------------------------------------------------- docs

  server.registerTool(
    'nexplan_docs_list',
    { title: 'List documents', description: 'List design/decision documents with their metadata.', inputSchema: z.object({ project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}) },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      return ok(await store.listDocs());
    },
  );

  server.registerTool(
    'nexplan_docs_get',
    { title: 'Get a document', description: 'Fetch a document by slug (file name without .md).', inputSchema: z.object({ slug: z.string(), project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}) },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const doc = await store.getDoc(args.slug);
      if (!doc) throw new Error(`doc not found: ${args.slug}`);
      return ok(doc);
    },
  );

  server.registerTool(
    'nexplan_docs_create',
    {
      title: 'Create a document',
      description: 'Create a new design/decision/ADR document. Content is markdown; version starts at 1.',
      inputSchema: z.object({
        title: z.string().min(1),
        type: docTypes.optional(),
        body: z.string().optional().describe('Markdown content.'),
        status: docStatus.optional(),
        tags: z.array(z.string()).optional(),
        slug: z.string().optional(),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      return ok(await store.createDoc({ ...args, author: actor }));
    },
  );

  server.registerTool(
    'nexplan_docs_update',
    {
      title: 'Update a document',
      description: 'Update a document (content/status/title/type/tags). Bumps the version number and records a version in git.',
      inputSchema: z.object({
        slug: z.string(),
        content: z.string().optional().describe('Replacement markdown content.'),
        title: z.string().optional(),
        type: docTypes.optional(),
        status: docStatus.optional(),
        tags: z.array(z.string()).optional(),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const { slug, author: _a, project: _p, ...patch } = args;
      return ok(await store.updateDoc(slug, patch as never, actor));
    },
  );

  server.registerTool(
    'nexplan_docs_history',
    { title: 'Document version history', description: 'List the version history (git commits) of a document, newest first.', inputSchema: z.object({ slug: z.string(), limit: z.number().int().positive().optional(), project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}) },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      return ok(await store.docHistory(args.slug, args.limit ?? 100));
    },
  );

  server.registerTool(
    'nexplan_docs_diff',
    { title: 'Diff two document versions', description: 'Show a git diff of a document between two commits in a project.', inputSchema: z.object({ slug: z.string(), shaA: z.string(), shaB: z.string(), project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}) },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      return ok(await store.docDiff(args.slug, args.shaA, args.shaB));
    },
  );

  server.registerTool(
    'nexplan_docs_comment',
    {
      title: 'Comment on a document',
      description:
        'Append a comment to a document (kept separate from the versioned body). ' +
        'Only a project member or admin can comment.',
      inputSchema: z.object({
        slug: z.string(),
        body: z.string().min(1),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      return ok(await store.addDocComment(args.slug, args.body, actor));
    },
  );

  // ------------------------------------------------------------------- bugs

  server.registerTool(
    'nexplan_bug_add',
    {
      title: 'Add a bug',
      description: 'Report a bug. Use this when you discover a defect automatically. Include evidence such as stack traces/logs.',
      inputSchema: z.object({
        title: z.string().min(1),
        description: z.string().optional(),
        severity: bugSeverities.optional(),
        evidence: z.string().optional().describe('Stack trace, log lines, repro steps.'),
        tags: z.array(z.string()).optional(),
        workItem: z.string().nullish(),
        assignee: z.string().nullish(),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      return ok(await store.createBug({ ...args, author: actor }));
    },
  );

  server.registerTool(
    'nexplan_bug_list',
    { title: 'List bugs', description: 'List/filter bugs in a project.', inputSchema: z.object({ status: z.union([bugStatuses, z.array(bugStatuses)]).optional(), severity: z.union([bugSeverities, z.array(bugSeverities)]).optional(), assignee: z.string().optional(), query: z.string().optional(), limit: z.number().int().positive().optional(), project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}) },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      return ok(await store.listBugs(args as never));
    },
  );

  server.registerTool(
    'nexplan_bug_get',
    { title: 'Get a bug', description: 'Fetch a single bug by id (e.g. BUG-1).', inputSchema: z.object({ id: z.string(), project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}) },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const bug = await store.getBug(args.id);
      if (!bug) throw new Error(`bug not found: ${args.id}`);
      return ok(bug);
    },
  );

  server.registerTool(
    'nexplan_bug_update',
    { title: 'Update a bug', description: 'Update a bug (status, severity, assignee, workItem).', inputSchema: z.object({ id: z.string(), status: bugStatuses.optional(), severity: bugSeverities.optional(), assignee: z.string().nullish(), workItem: z.string().nullish(), author: z.string().optional(), project: projectOpt }) },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const { id, author: _a, project: _p, ...patch } = args;
      return ok(await store.updateBug(id, patch as never, actor));
    },
  );

  // ------------------------------------------------------------------ board

  server.registerTool(
    'nexplan_status',
    { title: 'Project status', description: 'Summary counts by status and recent activity for a project.', inputSchema: z.object({ project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}) },
    async (args) => ok(await workspace.summary(requestedProject(args), requestedOrg(args))),
  );

  server.registerTool(
    'nexplan_agent_next',
    {
      title: 'Suggest next item',
      description:
        'Suggest the next thing to pick up, in priority order: an open critical/major bug; then test-driven work ' +
        '(a failing case whose guarded bug is already marked fixed/verified → re-check the fix; otherwise a failing ' +
        'case → fix it, preferring its linked work item); then the highest-priority unowned backlog item; then any ' +
        'open bug.',
      inputSchema: z.object({ assignee: z.string().optional(), project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const assignee = args.assignee ?? 'agent';

      // 1. A known-severe open bug outranks everything else.
      const bugs = await store.listBugs({ status: ['open', 'in_progress', 'reopened'] });
      const critical = bugs.filter((b) => b.severity === 'critical' || b.severity === 'major').sort(bySeverity);
      if (critical.length > 0) return ok({ recommendation: 'bug', bug: critical[0], reason: 'an open critical/major bug needs attention' });

      // 2. Test-driven work: a failing case is a live signal that something is wrong.
      const cases = await store.listTestCases({ status: 'active' }, { withLastRun: true });
      const failing = cases.filter((c) => c.lastResult === 'fail');
      if (failing.length > 0) {
        const allBugs = await store.listBugs({ limit: 0 });
        const guarded = new Map<string, typeof allBugs>();
        for (const testCase of failing) {
          const linked = new Map<string, (typeof allBugs)[number]>();
          for (const id of testCase.bugs ?? []) {
            const found = allBugs.find((b) => b.id === id);
            if (found) linked.set(found.id, found);
          }
          for (const bug of allBugs) if (bug.testCase === testCase.id) linked.set(bug.id, bug);
          guarded.set(testCase.id, [...linked.values()]);
        }
        // The fix was already reported fixed/verified yet the case still fails:
        // that is a regression or a premature "fixed", so re-check it first.
        const toVerify = failing.find((c) => (guarded.get(c.id) ?? []).some((b) => b.status === 'fixed' || b.status === 'verified'));
        if (toVerify) {
          const bug = (guarded.get(toVerify.id) ?? []).find((b) => b.status === 'fixed' || b.status === 'verified')!;
          return ok({
            recommendation: 'test-verify',
            testCase: toVerify,
            bug,
            reason: `${toVerify.id} still fails while ${bug.id} is ${bug.status} — re-check that fix`,
          });
        }
        const first = failing[0];
        const item = first.workItem ? await store.getWorkItem(first.workItem) : null;
        if (item) {
          return ok({
            recommendation: 'workitem',
            item,
            testCase: first,
            reason: `test case ${first.id} is failing and verifies ${item.id}`,
          });
        }
        return ok({ recommendation: 'testcase', testCase: first, reason: `test case ${first.id} is failing` });
      }

      // 3. Ordinary backlog work.
      const items = await store.listWorkItems({ status: ['backlog', 'todo'] });
      const candidates = items.filter((i) => i.status !== 'done' && i.status !== 'in_progress').sort((a, b) => prioRank(a.priority) - prioRank(b.priority));
      if (candidates.length > 0) return ok({ recommendation: 'workitem', item: candidates[0], reason: 'highest-priority open backlog item' });
      if (bugs.length > 0) return ok({ recommendation: 'bug', bug: bugs.sort(bySeverity)[0], reason: 'no open backlog; report to next open bug' });
      return ok({ recommendation: 'none', reason: 'no open work remains' });
    },
  );

  // ------------------------------------------- multi-user / multi-project

  server.registerTool(
    'nexplan_project_list',
    { title: 'List projects', description: 'List projects in the current organization.', inputSchema: z.object({ org: orgOpt ,
        author: z.string().optional()}) },
    async (args) => ok(await workspace.listProjects(requestedOrg(args))),
  );

  server.registerTool(
    'nexplan_project_create',
    {
      title: 'Create a project',
      description: 'Create a new project with its own backlog, bugs and docs.',
      inputSchema: z.object({
        key: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/).describe('Unique project key, e.g. api.'),
        name: z.string().optional(),
        description: z.string().optional(),
        members: z.array(z.string()).optional().describe('User ids with access to this project.'),
        author: z.string().optional(),
        org: orgOpt,
      }),
    },
    async (args) => {
      const org = requestedOrg(args);
      await workspace.assertAdmin(args.author ?? 'agent', org);
      return ok(await workspace.createProject({ key: args.key, name: args.name, description: args.description, members: args.members, org }));
    },
  );

  server.registerTool(
    'nexplan_project_update',
    {
      title: 'Update a project',
      description:
        'Update a project: rename its key (the data directory moves with it, so every work item, ' +
        'bug, doc and test record follows) and/or change its display name, description or member roster. ' +
        'The old key stops resolving once the rename succeeds.',
      inputSchema: z.object({
        key: z.string().describe('Current project key.'),
        newKey: z
          .string()
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
          .optional()
          .describe('New project key ([a-zA-Z0-9_-]). Omit to keep the current one.'),
        name: z.string().optional().describe('Display name.'),
        description: z.string().optional(),
        members: z.array(z.string()).optional().describe('Replaces the member roster when given.'),
        author: z.string().optional(),
        org: orgOpt,
      }),
    },
    async (args) => {
      const org = requestedOrg(args);
      await workspace.assertAdmin(args.author ?? 'agent', org);
      return ok(
        await workspace.updateProjectFull(args.key, {
          newKey: args.newKey,
          name: args.name,
          description: args.description,
          members: args.members,
        }, org),
      );
    },
  );

  server.registerTool(
    'nexplan_project_set_default',
    { title: 'Set the default project', description: 'Set the org default project used when a call omits `project`.', inputSchema: z.object({ key: z.string(), author: z.string().optional(), org: orgOpt }) },
    async (args) => {
      const org = requestedOrg(args);
      await workspace.assertAdmin(args.author ?? 'agent', org);
      await workspace.setDefaultProject(args.key, org);
      return ok({ ok: true, defaultProject: args.key });
    },
  );

  server.registerTool(
    'nexplan_org_list',
    {
      title: 'List organizations',
      description: 'List organizations you belong to. Platform admins may pass all:true for the management-plane list of every org.',
      inputSchema: z.object({
        all: z.boolean().optional().describe('Platform admin only: list every organization.'),
        author: z.string().optional(),
      }),
    },
    async (args) => {
      const actor = (args.author as string) || process.env.NEXPLAN_AGENT || 'agent';
      if (args.all) {
        if (!(await workspace.isSuper(actor))) throw new Error('platform admin role required to list all organizations');
        return ok(await workspace.listAllOrgs());
      }
      return ok(await workspace.listOrgsFor(actor));
    },
  );

  server.registerTool(
    'nexplan_org_create',
    {
      title: 'Create an organization',
      description: 'Create a new tenant (platform admin only). The creator becomes org admin of it.',
      inputSchema: z.object({
        key: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/).describe('Org key (directory name).'),
        name: z.string().optional(),
        author: z.string().optional(),
      }),
    },
    async (args) => ok(await workspace.createOrg({ key: args.key, name: args.name }, (args.author as string) || process.env.NEXPLAN_AGENT || 'agent')),
  );

  server.registerTool(
    'nexplan_org_member_add',
    {
      title: 'Invite a member',
      description: 'Add an existing account to an org (org admin). With createAccount:true a new account is created that joins only this org and must change its password.',
      inputSchema: z.object({
        org: z.string().describe('Organization key.'),
        id: z.string().describe('Account id to invite.'),
        role: z.enum(['admin', 'member', 'viewer']).optional(),
        name: z.string().optional(),
        createAccount: z.boolean().optional(),
        password: z.string().optional().describe('Initial password when createAccount is set.'),
        author: z.string().optional(),
      }),
    },
    async (args) =>
      ok(
        await workspace.inviteMember(
          args.org,
          { id: args.id, role: args.role, name: args.name, createAccount: args.createAccount, password: args.password },
          (args.author as string) || process.env.NEXPLAN_AGENT || 'agent',
        ),
      ),
  );

  server.registerTool(
    'nexplan_org_member_remove',
    {
      title: 'Remove a member',
      description: 'Remove a member from an org (org admin). The last org admin cannot be removed.',
      inputSchema: z.object({
        org: z.string(),
        id: z.string(),
        author: z.string().optional(),
      }),
    },
    async (args) => {
      await workspace.removeMember(args.org, args.id, (args.author as string) || process.env.NEXPLAN_AGENT || 'agent');
      return ok({ ok: true });
    },
  );

  server.registerTool(
    'nexplan_org_member_set_role',
    {
      title: 'Change a member role',
      description: 'Set a member role within an org (org admin): admin | member | viewer.',
      inputSchema: z.object({
        org: z.string(),
        id: z.string(),
        role: z.enum(['admin', 'member', 'viewer']),
        author: z.string().optional(),
      }),
    },
    async (args) => ok(await workspace.setMember(args.org, args.id, args.role, (args.author as string) || process.env.NEXPLAN_AGENT || 'agent')),
  );

  server.registerTool(
    'nexplan_project_transfer',
    {
      title: 'Transfer a project across organizations',
      description: 'Move a project (with its whole Store) to another org (platform admin only). Zero-loss verified; three-segment doc links rewritten; project roster gains target-org membership.',
      inputSchema: z.object({
        fromOrg: z.string().describe('Source organization key.'),
        project: z.string().describe('Project key to move.'),
        toOrg: z.string().describe('Target organization key.'),
        author: z.string().optional(),
      }),
    },
    async (args) =>
      ok(await workspace.transferProject(args.fromOrg, args.project, args.toOrg, (args.author as string) || process.env.NEXPLAN_AGENT || 'agent')),
  );

  server.registerTool(
    'nexplan_user_list',
    { title: 'List users', description: 'List registered users (humans + agents).', inputSchema: z.object({
        author: z.string().optional(),
        org: z.string().optional()}) },
    async () => ok(await workspace.listUsers()),
  );

  server.registerTool(
    'nexplan_user_add',
    {
      title: 'Add a user',
      description: 'Register a user (human or agent) with a role: admin | member | viewer.',
      inputSchema: z.object({ id: z.string(), name: z.string().optional(), kind: userKinds.optional(), role: userRoles.optional(), author: z.string().optional() }),
    },
    async (args) => {
      await workspace.assertAdmin(args.author ?? 'agent');
      return ok(await workspace.createUser({ id: args.id, name: args.name, kind: args.kind, role: args.role }));
    },
  );

  server.registerTool(
    'nexplan_user_update',
    { title: 'Update a user', description: 'Change a user\'s name, kind or role.', inputSchema: z.object({ id: z.string(), name: z.string().optional(), kind: userKinds.optional(), role: userRoles.optional(), author: z.string().optional() }) },
    async (args) => {
      await workspace.assertAdmin(args.author ?? 'agent');
      return ok(await workspace.updateUser(args.id, { name: args.name, kind: args.kind, role: args.role }));
    },
  );

  // ---------------------------------------------- test cases / test runs

  const testCaseBody = z.object({
    title: z.string().min(1),
    description: z.string().optional().describe('Purpose / scope of the case.'),
    type: testCaseTypes.optional().describe('Default: functional.'),
    priority: priorities.optional().describe('P0..P3 (maps to bug severity when a run fails). Default: P2.'),
    status: testCaseStatuses.optional().describe('Default: draft; pass active to make it count in reports.'),
    preconditions: z.string().optional(),
    steps: z
      .array(z.object({ action: z.string(), expected: z.string() }))
      .optional()
      .describe('Ordered steps with their expected result.'),
    tags: z.array(z.string()).optional(),
    workItem: z.string().nullish().describe('Work item (WI-N) this case verifies.'),
    bugs: z.array(z.string()).optional().describe('Bug ids (BUG-N) this case guards.'),
    automated: z.boolean().optional(),
    testFile: z.string().nullish().describe('Automation locator, e.g. "test/store.test.ts::claims an item".'),
  });

  server.registerTool(
    'nexplan_test_case_add',
    {
      title: 'Add test cases',
      description:
        'Create one or more reusable test cases. Link them to a work item with `workItem` so ' +
        'verification and reports can trace them. Set status=active to include them in reports.',
      inputSchema: z.object({
        items: z.array(testCaseBody).min(1),
        author: z.string().optional().describe('Attribution (agent or user name).'),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const created = [];
      for (const item of args.items) created.push(await store.createTestCase({ ...item, author: actor }));
      return ok({ created, count: created.length });
    },
  );

  server.registerTool(
    'nexplan_test_case_list',
    {
      title: 'List test cases',
      description: 'List/filter test cases with their latest execution result (pass|fail|blocked|skipped|notRun).',
      inputSchema: z.object({
        status: z.union([testCaseStatuses, z.array(testCaseStatuses)]).optional(),
        type: z.union([testCaseTypes, z.array(testCaseTypes)]).optional(),
        priority: z.union([priorities, z.array(priorities)]).optional(),
        workItem: z.string().optional().describe('Only cases linked to this work item.'),
        bug: z.string().optional(),
        tags: z.array(z.string()).optional(),
        automated: z.boolean().optional(),
        lastResult: z.union([testResults, z.literal('notRun')]).optional(),
        query: z.string().optional(),
        limit: z.number().int().positive().optional(),
        project: projectOpt,
        org: orgOpt,
        author: z.string().optional().describe('Acting user id (defaults to $NEXPLAN_AGENT).'),
      }),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      return ok(await store.listTestCases(args as never));
    },
  );

  server.registerTool(
    'nexplan_test_case_get',
    {
      title: 'Get a test case',
      description: 'Fetch one test case plus its recent execution history (newest first).',
      inputSchema: z.object({
        id: z.string().describe('Test case id, e.g. TC-3.'),
        history: z.number().int().positive().optional().describe('How many recent runs to include. Default 10.'),
        project: projectOpt,
        org: orgOpt,
        author: z.string().optional().describe('Acting user id (defaults to $NEXPLAN_AGENT).'),
      }),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const testCase = await store.getTestCase(args.id);
      if (!testCase) throw new Error(`test case not found: ${args.id}`);
      const history = await store.testCaseHistory(args.id, args.history ?? 10);
      return ok({ testCase, history });
    },
  );

  server.registerTool(
    'nexplan_test_case_update',
    {
      title: 'Update a test case',
      description: 'Update any editable field of a test case (including status → deprecated).',
      inputSchema: z.object({
        id: z.string(),
        title: z.string().optional(),
        description: z.string().optional(),
        type: testCaseTypes.optional(),
        priority: priorities.optional(),
        status: testCaseStatuses.optional(),
        preconditions: z.string().optional(),
        steps: z.array(z.object({ action: z.string(), expected: z.string() })).optional(),
        tags: z.array(z.string()).optional(),
        workItem: z.string().nullish(),
        bugs: z.array(z.string()).optional(),
        automated: z.boolean().optional(),
        testFile: z.string().nullish(),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const { id, author: _a, project: _p, ...patch } = args;
      return ok(await store.updateTestCase(id, patch as never, actor));
    },
  );

  server.registerTool(
    'nexplan_test_case_delete',
    {
      title: 'Delete a test case',
      description:
        'Delete a test case. Only its creator or an admin can delete it. Refuses while execution ' +
        'records exist unless `force` is set (which deletes those runs too).',
      inputSchema: z.object({
        id: z.string(),
        force: z.boolean().optional(),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { project, actor } = await projectStore(workspace, args, { write: true });
      return ok(await workspace.deleteTestCase(project, args.id, actor, { force: args.force }));
    },
  );

  server.registerTool(
    'nexplan_test_run_record',
    {
      title: 'Record test executions',
      description:
        'Record one or more test executions (the whole suite in a single call). Each run is an ' +
        'immutable snapshot; a failing run can file a bug automatically (createBugOnFailure, default true), ' +
        'a passing run advances the guarded bugs (open→fixed, and fixed→verified with verifyBugs). ' +
        'Provide `caseId`, or `caseTitle` to reuse/auto-create a case.',
      inputSchema: z.object({
        runs: z
          .array(
            z.object({
              caseId: z.string().optional().describe('Existing test case id (TC-N).'),
              caseTitle: z.string().optional().describe('Case title; reused when it matches, otherwise auto-created.'),
              result: testResults,
              actual: z.string().optional().describe('Observed result.'),
              evidence: z.string().optional().describe('Logs, stack trace, artifact paths.'),
              environment: z.string().optional().describe('e.g. local | ci | staging.'),
              build: z.string().optional().describe('Build / version / commit.'),
              batch: z.string().optional().describe('Batch label, e.g. "v0.4.0 regression".'),
              durationMs: z.number().nonnegative().nullish(),
              executedAt: z.string().optional().describe('ISO timestamp; defaults to now.'),
            }),
          )
          .min(1),
        batch: z.string().optional().describe('Default batch label for every run in this call.'),
        createBugOnFailure: z.boolean().optional().describe('Default true.'),
        verifyBugs: z.boolean().optional().describe('Default false; advances fixed bugs to verified on pass.'),
        autoCreateCase: z.boolean().optional().describe('Default true.'),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const results = await store.recordTestRuns(
        args.runs.map((run) => ({
          ...run,
          batch: run.batch ?? args.batch,
          author: actor,
          createBugOnFailure: args.createBugOnFailure !== false,
          verifyBugs: args.verifyBugs === true,
          autoCreateCase: args.autoCreateCase !== false,
        })),
      );
      return ok({
        runs: results.map((r) => r.run),
        createdBugs: results.flatMap((r) => r.createdBugs),
        updatedBugs: results.flatMap((r) => r.updatedBugs),
        count: results.length,
      });
    },
  );

  server.registerTool(
    'nexplan_test_run_list',
    {
      title: 'List test executions',
      description: 'List execution records, hot and archived merged by default. Use hotOnly to skip archived runs. The result carries an `archive` summary (hot vs archived counts) so you can tell whether cold data exists.',
      inputSchema: z.object({
        caseId: z.string().optional(),
        result: z.union([testResults, z.array(testResults)]).optional(),
        build: z.string().optional(),
        batch: z.string().optional(),
        environment: z.string().optional(),
        workItem: z.string().optional(),
        executedBy: z.string().optional(),
        since: z.string().optional().describe('ISO lower bound on executedAt.'),
        until: z.string().optional().describe('ISO upper bound on executedAt.'),
        from: z.string().optional().describe('Alias of `since`.'),
        to: z.string().optional().describe('Alias of `until`.'),
        includeArchived: z.boolean().optional().describe('Default true.'),
        hotOnly: z.boolean().optional().describe('Default false; true = ignore archived runs.'),
        limit: z.number().int().positive().optional(),
        project: projectOpt,
        org: orgOpt,
        author: z.string().optional().describe('Acting user id (defaults to $NEXPLAN_AGENT).'),
      }),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const filter = {
        ...args,
        since: args.since ?? args.from,
        until: args.until ?? args.to,
        includeArchived: args.hotOnly ? false : args.includeArchived,
      };
      // `archive` tells the caller whether cold data exists beyond what came back.
      return ok({ items: await store.listTestRuns(filter as never), archive: await store.archiveSummary() });
    },
  );

  server.registerTool(
    'nexplan_test_report',
    {
      title: 'Test report',
      description:
        'Pass rate, not-run cases, failing cases, flaky cases and work-item coverage for a batch, ' +
        'build, work item or time range. The result carries an `archive` summary (hot vs archived counts).',
      inputSchema: z.object({
        batch: z.string().optional(),
        build: z.string().optional(),
        workItem: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        hotOnly: z.boolean().optional().describe('Default false; true = ignore archived runs.'),
        project: projectOpt,
        org: orgOpt,
        author: z.string().optional().describe('Acting user id (defaults to $NEXPLAN_AGENT).'),
      }),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      return ok({
        ...(await store.testReport({
          batch: args.batch,
          build: args.build,
          workItem: args.workItem,
          since: args.from,
          until: args.to,
          includeArchived: !args.hotOnly,
        })),
        archive: await store.archiveSummary(),
      });
    },
  );

  // ------------------------------------------------------------ project plans

  const planDeps = z
    .array(z.object({ id: z.string().min(1), type: z.literal('FS').optional() }))
    .describe('Finish-to-start predecessors (task ids of the same plan, e.g. [{id:"T1"}]).');

  const planTaskBody = {
    title: z.string().min(1),
    start: planDate.describe('Start date (YYYY-MM-DD).'),
    end: planDate.describe('End date (YYYY-MM-DD); must be >= start. A milestone needs start === end.'),
    progressSource: progressSources
      .optional()
      .describe("Where progress comes from: manual (editable) or workitems (derived from linked WI statuses, read-only). Default: manual."),
    progress: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe('Manual progress 0-100. Derived (ignored on write) in workitems mode.'),
    status: planTaskStatuses.optional().describe('Default: todo.'),
    deps: planDeps.optional(),
    assignee: z.string().nullish(),
    milestone: z.boolean().optional().describe('true renders a diamond and requires start === end.'),
    workItems: z
      .array(z.string())
      .optional()
      .describe('Soft-linked work items (WI-N); workitems mode aggregates their statuses (todo=0/in_progress=50/review=80/done=100, averaged).'),
    wiProgress: wiProgressModes
      .optional()
      .describe("Per-linked-WI aggregation in workitems mode: status (default, the WI's own status) or subtree (descendants' done-ratio — use when planning against top-level WIs; leaves fall back to status, done=100)."),
    note: z.string().optional(),
  };

  server.registerTool(
    'nexplan_plan_create',
    {
      title: 'Create a project plan',
      description:
        'Create a project plan (PLAN-N) to hold dated, dependent tasks rendered as a Gantt chart. ' +
        'Plans are never deleted; set status=archived instead.',
      inputSchema: z.object({
        title: z.string().min(1),
        status: planStatuses.optional().describe('Default: draft.'),
        author: z.string().optional().describe('Attribution (agent or user name).'),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      return ok(await store.createPlan({ title: args.title, status: args.status, author: actor }));
    },
  );

  server.registerTool(
    'nexplan_plan_list',
    {
      title: 'List project plans',
      description:
        'List the project\'s plans with derived values: span (min start / max end), ' +
        'duration-weighted progress, per-task effective progress and validation warnings (FS conflicts).',
      inputSchema: z.object({ project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const items = await store.listPlanViews();
      return ok({ items, count: items.length });
    },
  );

  server.registerTool(
    'nexplan_plan_get',
    {
      title: 'Get a project plan',
      description:
        'Get one plan with its tasks, each carrying the effective progress ' +
        '(manual → stored progress, done → 100; workitems → linked WI status aggregation) plus warnings.',
      inputSchema: z.object({ id: z.string().min(1).describe('Plan id (PLAN-N).'), project: projectOpt ,
        author: z.string().optional(),
        org: z.string().optional()}),
    },
    async (args) => {
      const { store } = await projectStore(workspace, args);
      const plan = await store.getPlanView(args.id);
      if (!plan) throw new Error(`plan not found: ${args.id}`);
      return ok(plan);
    },
  );

  server.registerTool(
    'nexplan_plan_update',
    {
      title: 'Update a project plan',
      description: 'Update a plan\'s meta (title, status). Tasks are managed via nexplan_plan_task_add/update/remove.',
      inputSchema: z.object({
        id: z.string().min(1).describe('Plan id (PLAN-N).'),
        title: z.string().optional(),
        status: planStatuses.optional().describe("draft | active | done | archived (archived replaces deletion)."),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      return ok(
        await store.updatePlan(args.id, { title: args.title, status: args.status }, actor),
      );
    },
  );

  server.registerTool(
    'nexplan_plan_task_add',
    {
      title: 'Add a task to a plan',
      description:
        'Add a dated task (T-N) to a plan with optional FS dependencies, milestone flag, assignee ' +
        'and linked work items. The whole plan is validated before the write (dates, end>=start, ' +
        'milestone start===end, deps exist, acyclic).',
      inputSchema: z.object({
        id: z.string().min(1).describe('Plan id (PLAN-N).'),
        ...planTaskBody,
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { id, author: _author, project: _project, ...task } = args;
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const plan = await store.addPlanTask(id, task, actor);
      return ok({ planId: plan.id, task: plan.tasks.at(-1) });
    },
  );

  server.registerTool(
    'nexplan_plan_task_update',
    {
      title: 'Update a plan task',
      description:
        'Update any task field (dates, progress, status, deps, milestone, work items…). The whole ' +
        'plan is re-validated before the write, so an edit that would create a cycle is refused.',
      inputSchema: z.object({
        id: z.string().min(1).describe('Plan id (PLAN-N).'),
        task: z.string().min(1).describe('Task id (T-N).'),
        title: z.string().optional(),
        start: planDate.optional(),
        end: planDate.optional(),
        progressSource: progressSources.optional(),
        progress: z.number().min(0).max(100).optional(),
        status: planTaskStatuses.optional(),
        deps: planDeps.optional(),
        assignee: z.string().nullish(),
        milestone: z.boolean().optional(),
        workItems: z.array(z.string()).optional(),
        wiProgress: wiProgressModes.optional(),
        note: z.string().optional(),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { id, task, author: _author, project: _project, org: _org, ...patch } = args;
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const plan = await store.updatePlanTask(id, task, patch, actor);
      return ok({ planId: plan.id, task: plan.tasks.find((t) => t.id === task) });
    },
  );

  server.registerTool(
    'nexplan_plan_task_remove',
    {
      title: 'Remove a task from a plan',
      description:
        'Remove a task from a plan. Refused while other tasks still depend on it — remove the ' +
        'dependents first. Plans themselves are archived, never deleted.',
      inputSchema: z.object({
        id: z.string().min(1).describe('Plan id (PLAN-N).'),
        task: z.string().min(1).describe('Task id (T-N).'),
        author: z.string().optional(),
        project: projectOpt,
        org: orgOpt,
      }),
    },
    async (args) => {
      const { store, actor } = await projectStore(workspace, args, { write: true });
      const plan = await store.removePlanTask(args.id, args.task, actor);
      return ok({ planId: plan.id, removed: args.task, taskCount: plan.tasks.length });
    },
  );
}

function prioRank(p: string): number {
  return { P0: 0, P1: 1, P2: 2, P3: 3 }[p] ?? 9;
}

function bySeverity(a: { severity: string }, b: { severity: string }): number {
  const rank: Record<string, number> = { critical: 0, major: 1, minor: 2, trivial: 3 };
  return (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9);
}
