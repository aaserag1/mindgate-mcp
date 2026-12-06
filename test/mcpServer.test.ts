import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { RULES_SENTINEL } from "../src/rulesSync.js";

interface MemoryRecordJson {
  id: number;
  workspace: string;
  category: string;
  title: string;
  content: string;
  tags: string;
  source_agent: string;
  status: string;
  supersedes: string;
  superseded_by: number | null;
  review_date: string | null;
  owner: string;
  created_at: string;
  updated_at: string;
}

interface SessionRecordJson {
  id: number;
  workspace: string;
  source_agent: string;
  summary: string;
  next_steps: string;
  active_files: string;
  created_at: string;
}

interface PreferenceRecordJson {
  key: string;
  value: string;
  category: string;
  updated_at: string;
}

function buildServerEnv(dbPath: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  // Ensure tests are isolated from ambient user/CI environment overrides.
  delete env.MINDGATE_STRICT_NODE2SHELL;
  delete env.MINDGATE_REDACT_SECRETS;
  delete env.MINDGATE_DEFAULT_WORKSPACE;
  delete env.MINDGATE_MODEL;
  env.MINDGATE_DB_PATH = dbPath;
  env.MINDGATE_EMBEDDING_PROFILE = "default";
  env.MINDGATE_STRICT_NODE2SHELL = "false";
  return env;
}

function assertNoEmbeddingKeys(value: unknown, trail = "root"): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoEmbeddingKeys(item, `${trail}[${idx}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(key, "embedding", `Unexpected raw "embedding" key at ${trail}.${key}`);
      assert.notEqual(
        key,
        "embedding_profile",
        `Unexpected raw "embedding_profile" key at ${trail}.${key}`
      );
      assertNoEmbeddingKeys(nested, `${trail}.${key}`);
    }
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindgate-mcp-e2e-"));
const tmpDbPath = path.join(tmpDir, "mindgate-e2e.db");
const tmpProjectDir = path.join(tmpDir, "project");
fs.mkdirSync(tmpProjectDir, { recursive: true });

let client: Client;
let transport: StdioClientTransport;
const stderrChunks: string[] = [];

async function callToolJson<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; data: T; rawText: string }> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  assert.ok(
    Array.isArray(content) && content.length > 0,
    `Expected non-empty content from tool "${name}"`
  );
  const first = content[0];
  assert.equal(first.type, "text");
  assert.equal(typeof first.text, "string");
  const rawText = first.text!;
  const data = JSON.parse(rawText) as T;
  return { isError: Boolean(result.isError), data, rawText };
}

before(async () => {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/index.ts"],
    cwd: process.cwd(),
    env: buildServerEnv(tmpDbPath),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer | string) => {
    stderrChunks.push(chunk.toString());
  });
  client = new Client(
    { name: "mindgate-e2e-test-client", version: "1.0.0" },
    { capabilities: {} }
  );
  try {
    await client.connect(transport);
  } catch (err) {
    const stderrLog = stderrChunks.join("");
    throw new Error(
      `Failed to connect to MindGate stdio server: ${err instanceof Error ? err.message : String(err)}\nStderr:\n${stderrLog}`
    );
  }
});

after(async () => {
  try {
    await client?.close();
  } catch {
    // best-effort client close
  }
  try {
    await transport?.close();
  } catch {
    // best-effort transport close
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // best-effort temp cleanup
  }
});

test("1. listTools returns all 16 MindGate MCP tools", async () => {
  const serverInfo = client.getServerVersion();
  assert.equal(serverInfo?.name, "mindgate-mcp");
  assert.equal(serverInfo?.version, "1.7.0");

  const { tools } = await client.listTools();
  const expectedTools = [
    "remember_decision",
    "update_memory",
    "recall_context",
    "deprecate_memory",
    "record_assumption",
    "review_assumptions",
    "confirm_assumption",
    "compact_memories",
    "log_session_summary",
    "get_dashboard_url",
    "sync_workspace_rules",
    "export_memory_snapshot",
    "set_user_preference",
    "get_user_preferences",
    "list_workspaces",
    "delete_memory",
  ];

  const actualNames = tools.map((t) => t.name);
  assert.equal(actualNames.length, 16);
  assert.deepEqual(new Set(actualNames), new Set(expectedTools));
  for (const tool of tools) {
    assert.ok(tool.description && tool.description.length > 0, `Tool ${tool.name} missing description`);
    assert.equal(tool.inputSchema.type, "object");
  }
});

test("2. listResources and readResource return valid JSON context and Markdown rules", async () => {
  const { resources } = await client.listResources();
  assert.deepEqual(
    new Set(resources.map((r) => r.uri)),
    new Set(["mindgate://context/latest", "mindgate://rules/agents-md"])
  );

  const latestCtx = await client.readResource({ uri: "mindgate://context/latest" });
  assert.equal(latestCtx.contents.length, 1);
  const ctxContent = latestCtx.contents[0];
  assert.equal(ctxContent.uri, "mindgate://context/latest");
  assert.equal(ctxContent.mimeType, "application/json");
  assert.ok("text" in ctxContent && typeof ctxContent.text === "string");
  const parsedCtx = JSON.parse(ctxContent.text) as Record<string, unknown>;
  assert.ok("security" in parsedCtx);
  assert.ok(Array.isArray(parsedCtx.memories));
  assert.ok(Array.isArray(parsedCtx.preferences));
  assert.ok(Array.isArray(parsedCtx.assumptions_needing_review));
  assertNoEmbeddingKeys(parsedCtx);

  const rulesRes = await client.readResource({ uri: "mindgate://rules/agents-md" });
  assert.equal(rulesRes.contents.length, 1);
  const rulesContent = rulesRes.contents[0];
  assert.equal(rulesContent.uri, "mindgate://rules/agents-md");
  assert.equal(rulesContent.mimeType, "text/markdown");
  assert.ok("text" in rulesContent && typeof rulesContent.text === "string");
  assert.ok(
    rulesContent.text.includes(RULES_SENTINEL),
    `Expected rules Markdown to include sentinel "${RULES_SENTINEL}"`
  );
});

test("3. listPrompts and getPrompt(mindgate-bootstrap) return user message with JSON context", async () => {
  const { prompts } = await client.listPrompts();
  const bootstrapPrompt = prompts.find((p) => p.name === "mindgate-bootstrap");
  assert.ok(bootstrapPrompt, "Expected mindgate-bootstrap prompt to be listed");

  const result = await client.getPrompt({
    name: "mindgate-bootstrap",
    arguments: { workspace: "e2e-roundtrip-ws" },
  });
  assert.ok(result.messages.length >= 1);
  const message = result.messages[0];
  assert.equal(message.role, "user");
  assert.equal(message.content.type, "text");
  const text = (message.content as { type: "text"; text: string }).text;
  const separatorIdx = text.indexOf("\n\n");
  assert.ok(separatorIdx > 0, "Expected instruction header followed by JSON context");
  const parsedContext = JSON.parse(text.slice(separatorIdx + 2)) as Record<string, unknown>;
  assert.ok(Array.isArray(parsedContext.memories));
  assert.ok(Array.isArray(parsedContext.preferences));
  assert.ok(Array.isArray(parsedContext.assumptions_needing_review));
  assert.ok("search" in parsedContext);
  assertNoEmbeddingKeys(parsedContext);
});

test("4. full tool round-trip over stdio", async () => {
  const ws = "e2e-roundtrip-ws";
  const fakeOpenAiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";

  // 4a. remember_decision with secret redaction
  const saved = await callToolJson<{
    status: string;
    redacted_secrets: number;
    record: MemoryRecordJson;
  }>("remember_decision", {
    workspace: ws,
    category: "architecture",
    title: "Adopt SQLite WAL mode for local storage",
    content: `Use better-sqlite3 in WAL mode. Token ${fakeOpenAiKey} must be redacted.`,
    tags: ["sqlite", "architecture"],
    source_agent: "e2e-test",
  });
  assert.equal(saved.isError, false);
  assert.equal(saved.data.status, "saved");
  assert.ok(saved.data.redacted_secrets >= 1);
  assert.ok(!saved.data.record.content.includes(fakeOpenAiKey));
  assert.ok(saved.data.record.content.includes("[REDACTED:openai_key]"));
  assert.equal(saved.data.record.workspace, ws);
  const decisionId = saved.data.record.id;

  // 4b. update_memory
  const updated = await callToolJson<{
    status: string;
    redacted_secrets: number;
    record: MemoryRecordJson;
  }>("update_memory", {
    id: decisionId,
    title: "Adopt SQLite WAL mode with FTS5",
    content: "Updated decision: use better-sqlite3 WAL + FTS5 + ONNX embeddings.",
    tags: ["sqlite", "fts5"],
  });
  assert.equal(updated.isError, false);
  assert.equal(updated.data.status, "updated");
  assert.equal(updated.data.record.id, decisionId);
  assert.equal(updated.data.record.title, "Adopt SQLite WAL mode with FTS5");
  assert.equal(updated.data.record.tags, "sqlite, fts5");

  // 4c. record_assumption (two overdue 2020-01-01 + one future 2099-01-01)
  const overdue1 = await callToolJson<{
    status: string;
    record: MemoryRecordJson;
  }>("record_assumption", {
    workspace: ws,
    title: "Overdue API rate limit assumption",
    content: "Vendor allows 100 req/min on starter tier.",
    owner: "platform-team",
    review_date: "2020-01-01",
    source_agent: "e2e-test",
  });
  assert.equal(overdue1.isError, false);
  assert.equal(overdue1.data.status, "saved");
  assert.equal(overdue1.data.record.category, "assumption");
  assert.equal(overdue1.data.record.review_date, "2020-01-01");
  const overdueConfirmId = overdue1.data.record.id;

  const overdue2 = await callToolJson<{
    status: string;
    record: MemoryRecordJson;
  }>("record_assumption", {
    workspace: ws,
    title: "Overdue seat quota assumption",
    content: "Vendor starter tier allows 5 seats.",
    owner: "billing-team",
    review_date: "2020-01-01",
    source_agent: "e2e-test",
  });
  assert.equal(overdue2.isError, false);
  const overdueReplaceId = overdue2.data.record.id;

  const futureAssump = await callToolJson<{
    status: string;
    record: MemoryRecordJson;
  }>("record_assumption", {
    workspace: ws,
    title: "Future Node LTS assumption",
    content: "Node 24 LTS stays supported through 2028.",
    owner: "infra-team",
    review_date: "2099-01-01",
    source_agent: "e2e-test",
  });
  assert.equal(futureAssump.isError, false);
  assert.equal(futureAssump.data.record.review_date, "2099-01-01");
  const futureAssumptionId = futureAssump.data.record.id;

  // Verify update_memory also supports owner and review_date updates
  const updatedFuture = await callToolJson<{
    status: string;
    record: MemoryRecordJson & { owner?: string };
  }>("update_memory", {
    id: futureAssumptionId,
    owner: "platform-infra-team",
    review_date: "2098-12-31",
  });
  assert.equal(updatedFuture.isError, false);
  assert.equal(updatedFuture.data.status, "updated");
  assert.equal(updatedFuture.data.record.owner, "platform-infra-team");
  assert.equal(updatedFuture.data.record.review_date, "2098-12-31");

  // 4d. review_assumptions before resolving overdue items
  const reviewedBefore = await callToolJson<{
    status: string;
    overdue: Array<MemoryRecordJson & { days_overdue: number }>;
    due_soon_count: number;
  }>("review_assumptions", { workspace: ws, include_global: false });
  assert.equal(reviewedBefore.isError, false);
  assert.equal(reviewedBefore.data.status, "ok");
  const overdueIds = reviewedBefore.data.overdue.map((a) => a.id);
  assert.ok(overdueIds.includes(overdueConfirmId));
  assert.ok(overdueIds.includes(overdueReplaceId));
  assert.ok(!overdueIds.includes(futureAssumptionId));
  assert.ok(reviewedBefore.data.overdue.every((a) => a.days_overdue > 0));

  // 4e. recall_context before resolving overdue items: verify quarantine + no embedding keys
  const recalledQuarantine = await callToolJson<{
    memories: MemoryRecordJson[];
    assumptions_needing_review: MemoryRecordJson[];
    assumptions_review_notice: string | null;
  }>("recall_context", { workspace: ws, include_global: false, limit: 50 });
  assert.equal(recalledQuarantine.isError, false);
  assertNoEmbeddingKeys(recalledQuarantine.data);
  assert.ok(
    recalledQuarantine.data.memories.some((m) => m.id === decisionId),
    "Expected updated decision in active memories"
  );
  assert.ok(
    recalledQuarantine.data.memories.some((m) => m.id === futureAssumptionId),
    "Expected future assumption in active memories"
  );
  assert.ok(
    !recalledQuarantine.data.memories.some(
      (m) => m.id === overdueConfirmId || m.id === overdueReplaceId
    ),
    "Overdue assumptions must be excluded from active memories"
  );
  assert.deepEqual(
    new Set(recalledQuarantine.data.assumptions_needing_review.map((a) => a.id)),
    new Set([overdueConfirmId, overdueReplaceId])
  );
  assert.ok(
    typeof recalledQuarantine.data.assumptions_review_notice === "string" &&
      recalledQuarantine.data.assumptions_review_notice.length > 0
  );

  // Also exercise query search path (FTS5 + local ONNX embedder) and verify no embedding keys leak
  const recalledQuery = await callToolJson<{
    memories: MemoryRecordJson[];
    search: { query: string | null; matched: boolean };
  }>("recall_context", { query: "FTS5", workspace: ws, include_global: false });
  assert.equal(recalledQuery.isError, false);
  assert.equal(recalledQuery.data.search.matched, true);
  assert.ok(recalledQuery.data.memories.some((m) => m.id === decisionId));
  assertNoEmbeddingKeys(recalledQuery.data);

  // 4f. confirm_assumption (confirm & replace)
  const confirmed = await callToolJson<{
    status: string;
    record: MemoryRecordJson;
  }>("confirm_assumption", {
    id: overdueConfirmId,
    action: "confirm",
    review_date: "2099-06-01",
  });
  assert.equal(confirmed.isError, false);
  assert.equal(confirmed.data.status, "confirmed");
  assert.equal(confirmed.data.record.id, overdueConfirmId);
  assert.equal(confirmed.data.record.review_date, "2099-06-01");

  const replaced = await callToolJson<{
    status: string;
    record: MemoryRecordJson;
  }>("confirm_assumption", {
    id: overdueReplaceId,
    action: "replace",
    content: "Vendor starter tier now allows 3 seats.",
    owner: "billing-team",
    review_date: "2099-06-01",
    source_agent: "e2e-test",
  });
  assert.equal(replaced.isError, false);
  assert.equal(replaced.data.status, "replaced");
  assert.notEqual(replaced.data.record.id, overdueReplaceId);
  assert.equal(replaced.data.record.supersedes, String(overdueReplaceId));
  assert.equal(replaced.data.record.review_date, "2099-06-01");
  const replacementId = replaced.data.record.id;

  // After confirmation/replacement, no overdue assumptions remain
  const reviewedAfter = await callToolJson<{
    overdue: Array<MemoryRecordJson & { days_overdue: number }>;
  }>("review_assumptions", { workspace: ws, include_global: false });
  assert.equal(reviewedAfter.isError, false);
  assert.equal(reviewedAfter.data.overdue.length, 0);

  const recalledAfterResolve = await callToolJson<{
    memories: MemoryRecordJson[];
    assumptions_needing_review: MemoryRecordJson[];
    assumptions_review_notice: string | null;
  }>("recall_context", { workspace: ws, include_global: false, limit: 50 });
  assert.equal(recalledAfterResolve.isError, false);
  assertNoEmbeddingKeys(recalledAfterResolve.data);
  assert.equal(recalledAfterResolve.data.assumptions_needing_review.length, 0);
  assert.equal(recalledAfterResolve.data.assumptions_review_notice, null);
  assert.ok(recalledAfterResolve.data.memories.some((m) => m.id === overdueConfirmId));
  assert.ok(recalledAfterResolve.data.memories.some((m) => m.id === replacementId));
  assert.ok(!recalledAfterResolve.data.memories.some((m) => m.id === overdueReplaceId));

  // 4g. log_session_summary -> compact_memories
  for (let i = 1; i <= 4; i++) {
    const logged = await callToolJson<{
      status: string;
      session: SessionRecordJson;
    }>("log_session_summary", {
      workspace: ws,
      source_agent: `e2e-agent-${i}`,
      summary: `Completed round-trip session #${i}`,
      next_steps: [`Proceed to step ${i + 1}`],
      active_files: [`src/step${i}.ts`],
    });
    assert.equal(logged.isError, false);
    assert.equal(logged.data.status, "logged");
    assert.ok(logged.data.session.id > 0);
  }

  const compacted = await callToolJson<{
    compacted: boolean;
    sessionsCompacted: number;
    retainedSessions: number;
    milestoneSession: SessionRecordJson | null;
  }>("compact_memories", {
    workspace: ws,
    max_sessions_to_keep: 2,
  });
  assert.equal(compacted.isError, false);
  assert.equal(compacted.data.compacted, true);
  assert.equal(compacted.data.sessionsCompacted, 2);
  assert.equal(compacted.data.retainedSessions, 3);
  assert.ok(compacted.data.milestoneSession);
  assert.ok(
    compacted.data.milestoneSession.summary.includes("Compacted Milestone: 2 historical sessions")
  );

  // 4h. set_user_preference & get_user_preferences
  const prefSaved = await callToolJson<{
    status: string;
    preference: PreferenceRecordJson;
  }>("set_user_preference", {
    key: "test.runner",
    value: "node:test with tsx",
    category: "testing",
  });
  assert.equal(prefSaved.isError, false);
  assert.equal(prefSaved.data.status, "saved");
  assert.equal(prefSaved.data.preference.key, "test.runner");

  const prefs = await callToolJson<{
    preferences: PreferenceRecordJson[];
  }>("get_user_preferences", { category: "testing" });
  assert.equal(prefs.isError, false);
  assert.ok(
    prefs.data.preferences.some(
      (p) => p.key === "test.runner" && p.value === "node:test with tsx"
    )
  );

  // 4i. list_workspaces
  const workspaces = await callToolJson<{
    workspaces: Array<{ workspace: string; memory_count: number; last_updated: string }>;
  }>("list_workspaces", {});
  assert.equal(workspaces.isError, false);
  const wsEntry = workspaces.data.workspaces.find((w) => w.workspace === ws);
  assert.ok(wsEntry, `Expected workspace "${ws}" in list_workspaces`);
  assert.ok(wsEntry.memory_count >= 5);

  // 4j. sync_workspace_rules (in-memory and writing to temp project_dir)
  const rulesInMem = await callToolJson<{
    status: string;
    written_to: string | null;
    backup: string | null;
    markdown: string;
  }>("sync_workspace_rules", { workspace: ws, include_global: true });
  assert.equal(rulesInMem.isError, false);
  assert.equal(rulesInMem.data.status, "generated");
  assert.equal(rulesInMem.data.written_to, null);
  assert.ok(rulesInMem.data.markdown.includes(RULES_SENTINEL));
  assert.ok(rulesInMem.data.markdown.includes("Adopt SQLite WAL mode with FTS5"));
  assert.ok(rulesInMem.data.markdown.includes("test.runner"));

  const rulesToDisk = await callToolJson<{
    status: string;
    written_to: string | null;
    backup: string | null;
    markdown: string;
  }>("sync_workspace_rules", {
    workspace: ws,
    project_dir: tmpProjectDir,
    target_file: "AGENTS.md",
    include_global: true,
  });
  assert.equal(rulesToDisk.isError, false);
  assert.equal(rulesToDisk.data.status, "synced_to_disk");
  const expectedRulesPath = path.join(tmpProjectDir, "AGENTS.md");
  assert.equal(rulesToDisk.data.written_to, expectedRulesPath);
  assert.equal(rulesToDisk.data.backup, null);
  assert.equal(fs.readFileSync(expectedRulesPath, "utf8"), rulesToDisk.data.markdown);

  // 4k. export_memory_snapshot
  const snapshot = await callToolJson<{
    workspace_filter: string;
    memories: MemoryRecordJson[];
    sessions: SessionRecordJson[];
    preferences: PreferenceRecordJson[];
  }>("export_memory_snapshot", { workspace: ws });
  assert.equal(snapshot.isError, false);
  assert.equal(snapshot.data.workspace_filter, ws);
  assert.ok(snapshot.data.memories.some((m) => m.id === decisionId));
  assert.ok(snapshot.data.memories.some((m) => m.id === overdueReplaceId));
  assert.ok(snapshot.data.sessions.length >= 1);
  assert.ok(snapshot.data.preferences.some((p) => p.key === "test.runner"));
  assertNoEmbeddingKeys(snapshot.data);

  // 4l. get_dashboard_url
  const dashboard = await callToolJson<{
    dashboard_url: string;
    instructions: string;
  }>("get_dashboard_url", { port: 4343 });
  assert.equal(dashboard.isError, false);
  assert.equal(dashboard.data.dashboard_url, "http://127.0.0.1:4343");
  assert.ok(dashboard.data.instructions.includes("127.0.0.1"));

  // 4m. deprecate_memory -> delete_memory
  const deprecated = await callToolJson<{
    status: string;
    record: MemoryRecordJson;
  }>("deprecate_memory", {
    id: decisionId,
    reason: "Deprecated at end of E2E round-trip",
  });
  assert.equal(deprecated.isError, false);
  assert.equal(deprecated.data.status, "deprecated");
  assert.equal(deprecated.data.record.status, "deprecated");
  assert.ok(
    deprecated.data.record.content.includes("[Deprecated: Deprecated at end of E2E round-trip]")
  );

  const deleted = await callToolJson<{ status: string; id: number }>("delete_memory", {
    id: decisionId,
  });
  assert.equal(deleted.isError, false);
  assert.equal(deleted.data.status, "deleted");
  assert.equal(deleted.data.id, decisionId);

  const deletedAgain = await callToolJson<{ status: string; id: number }>("delete_memory", {
    id: decisionId,
  });
  assert.equal(deletedAgain.isError, false);
  assert.equal(deletedAgain.data.status, "not_found");
});

test("5. invalid tool arguments and unknown tools return isError without crashing the server", async () => {
  const missingTitle = await callToolJson<{ status: string; message: string }>(
    "remember_decision",
    { workspace: "e2e-roundtrip-ws", content: "Missing title should fail validation." }
  );
  assert.equal(missingTitle.isError, true);
  assert.equal(missingTitle.data.status, "error");
  assert.match(missingTitle.data.message, /title/i);

  const negativeId = await callToolJson<{ status: string; message: string }>(
    "update_memory",
    { id: -5, title: "Negative ID" }
  );
  assert.equal(negativeId.isError, true);
  assert.equal(negativeId.data.status, "error");
  assert.match(negativeId.data.message, /positive integer/i);

  const invalidDate = await callToolJson<{ status: string; message: string }>(
    "record_assumption",
    {
      title: "Impossible calendar date",
      content: "February 30 is invalid.",
      review_date: "2026-02-30",
    }
  );
  assert.equal(invalidDate.isError, true);
  assert.equal(invalidDate.data.status, "error");
  assert.match(invalidDate.data.message, /review_date|calendar date/i);

  const unknownTool = await callToolJson<{ status: string; message: string }>(
    "nonexistent_mindgate_tool",
    {}
  );
  assert.equal(unknownTool.isError, true);
  assert.equal(unknownTool.data.status, "error");
  assert.match(unknownTool.data.message, /Unknown MindGate tool/i);

  // Confirm the server remains healthy and processes subsequent requests normally
  const followUp = await callToolJson<{ dashboard_url: string }>("get_dashboard_url", {});
  assert.equal(followUp.isError, false);
  assert.equal(followUp.data.dashboard_url, "http://127.0.0.1:4242");
});
