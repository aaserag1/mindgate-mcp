#!/usr/bin/env node
/**
 * MindGate (بوابة العقل) v1.7.0 — Model Context Protocol (MCP) Server
 *
 * A unified, local-first memory & context gateway for Antigravity, OpenCode,
 * Codex, Cursor, and Claude. Mitigates Node2Shell (CVE-2026-111497).
 */

// Step 1: Install the Node2Shell (CVE-2026-111497) hard-lock BEFORE any other
// module is evaluated. ESM imports are evaluated in order, so this MUST stay
// the first import in the file.
import { securityStatus } from "./security/bootstrap.js";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MindGateStore } from "./db/memoryStore.js";
import { writeRulesFile, RulesWriteError } from "./rulesSync.js";
import { startDashboardServer } from "./ui/dashboardServer.js";
import { launchDashboardCompanion, runDashboardCompanion } from "./ui/dashboardCompanion.js";
import {
  installGitHook,
  uninstallGitHook,
  captureCommitHandoff,
} from "./gitHook.js";
import { runDoctorReport, formatDoctorReport } from "./doctor.js";
import {
  embedder,
  LocalEmbedder,
  formatMemoryForEmbedding,
  scheduleMemoryEmbedding,
} from "./embeddings/embedder.js";
import {
  LIMITS,
  ToolInputError,
  ensureArgsObject,
  requiredString,
  optionalString,
  optionalBoolean,
  optionalPositiveInt,
  optionalLimit,
  optionalStringArray,
  optionalCategory,
  optionalMemoryStatus,
  optionalRecallStatus,
  optionalPositiveIntArray,
  optionalReviewDate,
  requiredConfirmAction,
} from "./validation.js";

const __filename = fileURLToPath(import.meta.url);

const ALLOWED_RULE_FILENAMES = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  ".cursorrules",
  ".windsurfrules",
  "MINDGATE_CONTEXT.md",
]);

function printInitGuide(): void {
  const scriptPath = path.resolve(__filename).replace(/\\/g, "/");
  console.log(`
=======================================================================
🧠 MindGate v1.7.0 (بوابة العقل) — Configuration Generator
🛡️ Security Status: ${securityStatus.advisory}
=======================================================================

Option A — Zero-Install via npx (Once published to npm):
-----------------------------------------------------------------------
{
  "mcpServers": {
    "mindgate": {
      "command": "npx",
      "args": ["-y", "mindgate-mcp"],
      "env": {
        "MINDGATE_DEFAULT_WORKSPACE": "my-project"
      }
    }
  }
}

Option B — Local Build (Antigravity / Cursor / Claude Desktop on Windows/macOS/Linux):
-----------------------------------------------------------------------
{
  "mcpServers": {
    "mindgate": {
      "command": "node",
      "args": ["${scriptPath}"],
      "env": {
        "MINDGATE_DEFAULT_WORKSPACE": "my-project"
      }
    }
  }
}

Option C — OpenCode (opencode.json):
-----------------------------------------------------------------------
{
  "mcp": {
    "mindgate": {
      "type": "local",
      "command": ["node", "${scriptPath}"],
      "enabled": true
    }
  }
}

Option D — Codex CLI (~/.codex/config.toml):
-----------------------------------------------------------------------
[mcp_servers.mindgate]
command = "node"
args = ["${scriptPath}"]
`);
}

if (process.argv.includes("init") || process.argv.includes("--init")) {
  printInitGuide();
  process.exit(0);
}

function dashboardPort(): number {
  const portIndex = process.argv.indexOf("--port");
  if (portIndex === -1) return 4242;
  const portArg = process.argv[portIndex + 1] ?? "";
  const port = Number(portArg);
  if (!/^\d+$/.test(portArg) || port > 65535) {
    throw new Error("--port must be an integer between 0 and 65535.");
  }
  return port;
}

if (process.argv.includes("ui") || process.argv.includes("dashboard")) {
  const port = dashboardPort();
  const store = new MindGateStore();
  const start = process.argv.includes("--mcp-companion")
    ? runDashboardCompanion(port, store)
    : startDashboardServer({ port, store }).then(({ url }) => {
      console.log(`
=======================================================================
🧠 MindGate Web Dashboard (بوابة العقل)
🚀 Running at: ${url} (Strictly bound to 127.0.0.1)
=======================================================================
Press Ctrl+C to stop the dashboard.
`);
    });
  start.catch((err) => {
    console.error("[MindGate UI Error]", err);
    process.exit(1);
  });
} else if (process.argv.includes("git-hook")) {
  const isInstall = process.argv.includes("install");
  const isUninstall = process.argv.includes("uninstall");
  const targetDir = process.argv.find(
    (a, i) =>
      i > 1 &&
      !a.startsWith("-") &&
      a !== "git-hook" &&
      a !== "install" &&
      a !== "uninstall"
  );
  if (isInstall) {
    const res = installGitHook(targetDir, __filename);
    console.log(res.message);
    process.exit(res.success ? 0 : 1);
  } else if (isUninstall) {
    const res = uninstallGitHook(targetDir);
    console.log(res.message);
    process.exit(res.success ? 0 : 1);
  } else {
    console.log("Usage: mindgate-mcp git-hook [install|uninstall] [repo-path]");
    process.exit(1);
  }
} else if (process.argv.includes("capture-commit")) {
  const repoDir = process.argv.find(
    (a, i) => i > 1 && !a.startsWith("-") && a !== "capture-commit"
  );
  const store = new MindGateStore();
  const res = captureCommitHandoff(repoDir, store);
  if (res.logged) {
    console.log(`[MindGate] ${res.message}`);
  }
  process.exit(0);
} else if (process.argv.includes("doctor")) {
  const asJson = process.argv.includes("--json");
  const repoIdx = process.argv.indexOf("--repo");
  const repoDir =
    repoIdx !== -1 && process.argv[repoIdx + 1] && !process.argv[repoIdx + 1].startsWith("-")
      ? process.argv[repoIdx + 1]
      : undefined;
  const dbIdx = process.argv.indexOf("--db");
  const dbPath =
    dbIdx !== -1 && process.argv[dbIdx + 1] && !process.argv[dbIdx + 1].startsWith("-")
      ? process.argv[dbIdx + 1]
      : undefined;
  const report = runDoctorReport({
    dbPath,
    repoDir,
    security: securityStatus,
  });
  console.log(asJson ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
  process.exit(0);
} else if (process.argv.includes("download-model")) {
  const isMultilingual = process.argv.includes("--multilingual") || process.argv.includes("-m");
  const isStatusOnly = process.argv.includes("--status") || process.argv.includes("--check");
  const forceDownload = process.argv.includes("--force");
  const {
    downloadModel,
    downloadMultilingualModel,
    DEFAULT_MODEL_DIR,
    BUNDLED_MODEL_DIR,
    MULTILINGUAL_MODEL_DIR,
  } = await import("./embeddings/embedder.js");

  if (isStatusOnly) {
    const dirs = LocalEmbedder.getProfileStorageDirs();
    console.log(`[MindGate] Active profile:     ${LocalEmbedder.getActiveProfile()}`);
    console.log(
      `[MindGate] Default model:      ${LocalEmbedder.isDefaultAvailable() ? "Available" : "Missing (run: mindgate-mcp download-model)"}`
    );
    console.log(`           User dir:           ${dirs.defaultUserDir}`);
    console.log(`           Bundled repo dir:   ${dirs.bundledDir}`);
    console.log(
      `[MindGate] Multilingual model: ${LocalEmbedder.isMultilingualAvailable() ? "Available" : "Not downloaded (run: mindgate-mcp download-model --multilingual)"}`
    );
    console.log(`           Multilingual dir:   ${dirs.multilingualUserDir}`);
  } else if (isMultilingual) {
    console.log("[MindGate] Downloading multilingual ONNX model (paraphrase-multilingual-MiniLM-L12-v2)...");
    try {
      await downloadMultilingualModel((msg) => console.log(msg));
      console.log(`[MindGate] ✅ Multilingual model ready in: ${MULTILINGUAL_MODEL_DIR}`);
      console.log("[MindGate] Cross-lingual search (Arabic <-> English) is now active!");
      console.log("[MindGate] Run `mindgate-mcp reindex` to re-embed existing memories with the multilingual profile.");
    } catch (err) {
      console.error("[MindGate] Download failed:", err);
      process.exit(1);
    }
  } else if (!forceDownload && LocalEmbedder.isDefaultAvailable()) {
    const activeDir = fs.existsSync(path.join(DEFAULT_MODEL_DIR, "model.onnx"))
      ? DEFAULT_MODEL_DIR
      : BUNDLED_MODEL_DIR;
    console.log(`[MindGate] Default model directory: ${activeDir}`);
    console.log(`[MindGate] Active profile: ${LocalEmbedder.getActiveProfile()}`);
    console.log("[MindGate] ✅ Default semantic search model is already available.");
    console.log("[MindGate] To enable high-accuracy multilingual (Arabic <-> English) search, run:");
    console.log("           mindgate-mcp download-model --multilingual");
  } else {
    console.log("[MindGate] Downloading default ONNX model (all-MiniLM-L6-v2, ~23 MB)...");
    try {
      await downloadModel("default", (msg) => console.log(msg));
      console.log(`[MindGate] ✅ Default model ready in: ${DEFAULT_MODEL_DIR}`);
      console.log(`[MindGate] Active profile: ${LocalEmbedder.getActiveProfile()}`);
      console.log("[MindGate] Run `mindgate-mcp reindex` to embed any existing memories.");
      console.log("[MindGate] For Arabic <-> English cross-lingual search, run: mindgate-mcp download-model --multilingual");
    } catch (err) {
      console.error("[MindGate] Download failed:", err);
      process.exit(1);
    }
  }
  process.exit(0);
} else if (process.argv.includes("reindex")) {
  const wsIndex = process.argv.indexOf("--workspace");
  const workspaceFilter = wsIndex !== -1 ? process.argv[wsIndex + 1] : undefined;
  const forceReindex = process.argv.includes("--force");
  if (!LocalEmbedder.isAvailable()) {
    console.error("[MindGate] ❌ No embedding model files available on disk.");
    console.error("[MindGate] Run `mindgate-mcp download-model` (or `mindgate-mcp download-model --multilingual`) first.");
    process.exit(1);
  }
  const store = new MindGateStore();
  try {
    await embedder.init();
    const profile = embedder.getProfile();
    const rows = store.getMemoriesNeedingEmbedding({
      profile,
      workspace: workspaceFilter,
      force: forceReindex,
    });
    console.log(`[MindGate] Reindexing ${rows.length} active memory record(s) under profile "${profile}"...`);
    let updated = 0;
    for (const row of rows) {
      const vec = await embedder.embed(formatMemoryForEmbedding(row));
      if (vec) {
        store.setEmbedding(row.id, vec, profile);
        updated++;
      }
    }
    console.log(`[MindGate] ✅ Reindexed ${updated}/${rows.length} memories for profile "${profile}".`);
  } finally {
    store.close();
  }
  process.exit(0);
} else {
  // Proceed with standard MCP Stdio Server
  runMcpServer().catch((err) => {
    console.error("[MindGate Fatal Error]", err);
    process.exit(1);
  });
}

async function runMcpServer(): Promise<void> {
  const store = new MindGateStore();

  const server = new Server(
    {
      name: "mindgate-mcp",
      version: "1.7.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    }
  );

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "remember_decision",
        description:
          "Save an architectural decision, coding convention, bug root-cause, or important context into MindGate (بوابة العقل) so all AI tools remember it.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description:
                "Project workspace identifier (e.g. 'ecommerce-api' or 'global'). Defaults to MINDGATE_DEFAULT_WORKSPACE or 'global'.",
            },
            category: {
              type: "string",
              enum: [
                "architecture",
                "decision",
                "bugfix",
                "convention",
                "context",
                "assumption",
              ],
              description: "Category of the memory record.",
            },
            title: {
              type: "string",
              description: "Concise title summarizing the decision or context.",
            },
            content: {
              type: "string",
              description:
                "Detailed explanation, rationale, code patterns, or constraints.",
            },
            tags: {
              type: "array",
              items: { type: "string" },
              description: "Optional searchable keywords/tags.",
            },
            source_agent: {
              type: "string",
              description:
                "Name of the AI tool recording this memory (e.g. 'antigravity', 'opencode', 'codex').",
            },
            supersedes: {
              type: "array",
              items: { type: "number" },
              description:
                "Optional numeric ID(s) of older memory records superseded/deprecated by this new decision.",
            },
          },
          required: ["title", "content"],
        },
      },
      {
        name: "update_memory",
        description:
          "Update an existing memory or architectural decision in-place by its ID without losing its record ID or creation timestamp.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "Numeric ID of the memory record to update.",
            },
            workspace: {
              type: "string",
              description: "Optional updated workspace identifier.",
            },
            category: {
              type: "string",
              enum: [
                "architecture",
                "decision",
                "bugfix",
                "convention",
                "context",
                "assumption",
              ],
              description: "Optional updated category.",
            },
            title: {
              type: "string",
              description: "Optional updated title.",
            },
            content: {
              type: "string",
              description: "Optional updated explanation or decision content.",
            },
            tags: {
              type: "array",
              items: { type: "string" },
              description: "Optional updated tags array.",
            },
            source_agent: {
              type: "string",
              description:
                "Name of the AI tool updating this memory (e.g. 'antigravity').",
            },
            status: {
              type: "string",
              enum: ["active", "superseded", "deprecated"],
              description: "Optional updated status.",
            },
            supersedes: {
              type: "array",
              items: { type: "number" },
              description: "Optional list of memory IDs this record supersedes.",
            },
            owner: {
              type: "string",
              description: "Optional updated assumption owner or team.",
            },
            review_date: {
              type: "string",
              description: "Optional updated ISO review date (YYYY-MM-DD), or null to clear.",
            },
          },
          required: ["id"],
        },
      },
      {
        name: "recall_context",
        description:
          "Search MindGate (بوابة العقل) using FTS5 BM25 full-text ranking merged with local offline ONNX semantic search (supports Arabic <-> English cross-lingual retrieval when the multilingual profile is active), returning active memories, latest cross-agent session handoff, developer preferences, and overdue assumptions needing review.",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description:
                "Search keywords or natural language topic (leave empty to fetch most recent memories).",
            },
            workspace: {
              type: "string",
              description: "Project workspace to search inside.",
            },
            category: {
              type: "string",
              enum: [
                "architecture",
                "decision",
                "bugfix",
                "convention",
                "context",
                "assumption",
              ],
              description: "Optional category filter.",
            },
            limit: {
              type: "number",
              description: "Maximum number of memories to return (default 10).",
            },
            include_global: {
              type: "boolean",
              description:
                "Whether to also include memories from the 'global' workspace (default true).",
            },
            status: {
              type: "string",
              enum: ["active", "superseded", "deprecated", "all"],
              description:
                "Filter by memory status (default 'active'). Pass 'all' to include superseded and deprecated memories.",
            },
          },
        },
      },
      {
        name: "log_session_summary",
        description:
          "Log a session handoff summary when finishing work in one AI agent (e.g. Antigravity) so the next agent (e.g. OpenCode or Codex) can continue seamlessly.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description: "Project workspace identifier.",
            },
            source_agent: {
              type: "string",
              description:
                "AI agent logging the session (e.g. 'antigravity', 'opencode', 'codex').",
            },
            summary: {
              type: "string",
              description: "Summary of what was accomplished in this session.",
            },
            next_steps: {
              type: "array",
              items: { type: "string" },
              description:
                "Actionable next steps for the next coding session or AI agent.",
            },
            active_files: {
              type: "array",
              items: { type: "string" },
              description:
                "List of file paths that were created or modified during this session.",
            },
          },
          required: ["summary"],
        },
      },
      {
        name: "sync_workspace_rules",
        description:
          "Generate a structured Markdown rules file (AGENTS.md, .cursorrules, or CLAUDE.md) from stored MindGate memories, conventions, preferences, and latest session handoff. Writes are atomic; existing files are backed up to <file>.bak-<timestamp> and hand-written files are never overwritten unless force=true.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description: "Project workspace identifier.",
            },
            project_dir: {
              type: "string",
              description:
                "Optional absolute path to the project directory where the rules file should be written. If omitted, returns the generated Markdown without writing to disk.",
            },
            target_file: {
              type: "string",
              enum: [
                "AGENTS.md",
                "CLAUDE.md",
                ".cursorrules",
                ".windsurfrules",
                "MINDGATE_CONTEXT.md",
              ],
              description:
                "Target filename to write inside project_dir (default: 'AGENTS.md').",
            },
            force: {
              type: "boolean",
              description:
                "Allow overwriting an existing target file that MindGate did not generate (e.g. a hand-written AGENTS.md). A timestamped .bak backup is always created before overwriting. Default false.",
            },
            include_global: {
              type: "boolean",
              description:
                "Whether to include global developer preferences and memories (default true).",
            },
          },
        },
      },
      {
        name: "export_memory_snapshot",
        description:
          "Export a portable JSON backup snapshot of MindGate memories, session handoffs, and developer preferences.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description:
                "Optional workspace filter (leave empty to export all workspaces).",
            },
          },
        },
      },
      {
        name: "set_user_preference",
        description:
          "Save a persistent developer preference or global coding rule (e.g., preferred test runner, naming conventions, forbidden packages).",
        inputSchema: {
          type: "object",
          properties: {
            key: {
              type: "string",
              description:
                "Unique preference key (e.g. 'typescript.strict_mode', 'db.orm_policy').",
            },
            value: {
              type: "string",
              description: "Preference rule or value.",
            },
            category: {
              type: "string",
              description:
                "Preference category (e.g. 'coding-style', 'stack', 'security').",
            },
          },
          required: ["key", "value"],
        },
      },
      {
        name: "get_user_preferences",
        description:
          "Retrieve all saved global developer preferences and coding rules.",
        inputSchema: {
          type: "object",
          properties: {
            category: {
              type: "string",
              description: "Optional category filter.",
            },
          },
        },
      },
      {
        name: "list_workspaces",
        description:
          "List all project workspaces stored in MindGate along with memory counts.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "delete_memory",
        description: "Delete an outdated or superseded memory record by its ID.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "Numeric ID of the memory to delete.",
            },
          },
          required: ["id"],
        },
      },
      {
        name: "deprecate_memory",
        description:
          "Mark an architectural decision or convention as deprecated so AI agents know not to follow it anymore, while preserving it for historical auditing.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "Numeric ID of the memory record to deprecate.",
            },
            reason: {
              type: "string",
              description: "Optional explanation of why this decision is deprecated.",
            },
          },
          required: ["id"],
        },
      },
      {
        name: "record_assumption",
        description:
          "Record a dated, owned assumption in the MindGate ledger (category 'assumption'). An assumption is a claim about the world that can go stale — it always carries a review_date and an owner. If review_date is omitted it defaults to 30 days from today. Expired assumptions are excluded from recall_context until confirmed or replaced.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description: "Project workspace identifier (defaults to MINDGATE_DEFAULT_WORKSPACE or 'global').",
            },
            title: {
              type: "string",
              description: "Concise title of the assumption (e.g. 'API rate limit is 100 req/min').",
            },
            content: {
              type: "string",
              description: "The assumption itself: what is believed, why, and what depends on it.",
            },
            owner: {
              type: "string",
              description: "Who owns this assumption and must confirm it at review time (e.g. a person or team).",
            },
            review_date: {
              type: "string",
              description: "ISO date (YYYY-MM-DD) by which this assumption must be re-checked. Defaults to 30 days from today.",
            },
            tags: {
              type: "array",
              items: { type: "string" },
              description: "Optional searchable keywords/tags.",
            },
            source_agent: {
              type: "string",
              description: "Name of the AI tool recording this assumption.",
            },
          },
          required: ["title", "content"],
        },
      },
      {
        name: "review_assumptions",
        description:
          "List assumptions whose review date has arrived (overdue, oldest first), plus a count of those due within 7 days. Overdue assumptions are excluded from recall_context until confirmed or replaced with confirm_assumption.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description: "Project workspace to review (defaults to MINDGATE_DEFAULT_WORKSPACE or 'global').",
            },
            include_global: {
              type: "boolean",
              description: "Whether to also include assumptions from the 'global' workspace (default true).",
            },
          },
        },
      },
      {
        name: "confirm_assumption",
        description:
          "Resolve an assumption that needs review. 'confirm' keeps the record and extends its review date (defaults to 30 days from today). 'replace' creates a new assumption record with the updated title/content/owner that supersedes the old one; the old record is kept for audit.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "Numeric ID of the assumption record to resolve.",
            },
            action: {
              type: "string",
              enum: ["confirm", "replace"],
              description: "'confirm' extends the review date; 'replace' supersedes the old record with a new one.",
            },
            review_date: {
              type: "string",
              description: "New ISO review date (YYYY-MM-DD) for the confirmed or replacement assumption. Defaults to 30 days from today.",
            },
            title: {
              type: "string",
              description: "Updated title (only used with action 'replace').",
            },
            content: {
              type: "string",
              description: "Updated content (only used with action 'replace').",
            },
            owner: {
              type: "string",
              description: "Updated owner (only used with action 'replace').",
            },
            source_agent: {
              type: "string",
              description: "Name of the AI tool resolving this assumption.",
            },
          },
          required: ["id", "action"],
        },
      },
      {
        name: "compact_memories",
        description:
          "Compact and consolidate historical cross-agent sessions in a workspace into a dense milestone record, preventing context window bloat in long-running projects.",
        inputSchema: {
          type: "object",
          properties: {
            workspace: {
              type: "string",
              description: "Project workspace identifier.",
            },
            max_sessions_to_keep: {
              type: "number",
              description:
                "Number of most recent sessions to keep uncompacted (default: 5).",
            },
          },
        },
      },
      {
        name: "get_dashboard_url",
        description:
          "Get the local URL and launch instructions for the MindGate visual web dashboard (localhost:4242).",
        inputSchema: {
          type: "object",
          properties: {
            port: {
              type: "number",
              description: "Preferred port (default: 4242).",
            },
          },
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;

  try {
    const args = ensureArgsObject(rawArgs);

    switch (name) {
    case "remember_decision": {
      const { record, redactions } = store.rememberDecision({
        workspace: optionalString(args.workspace, "workspace", LIMITS.workspaceMax),
        category: optionalCategory(args.category),
        title: requiredString(args.title, "title", LIMITS.titleMax),
        content: requiredString(args.content, "content", LIMITS.contentMax),
        tags: optionalStringArray(args.tags, "tags", LIMITS.tagsMax, LIMITS.tagMax) ?? [],
        sourceAgent: optionalString(args.source_agent, "source_agent", LIMITS.sourceAgentMax),
        supersedes: optionalPositiveIntArray(args.supersedes, "supersedes"),
      });
      // Async embedding — best-effort, non-blocking
      scheduleMemoryEmbedding(store, record);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "saved",
                message: "Memory stored in MindGate (بوابة العقل).",
                redacted_secrets: redactions,
                record,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    case "update_memory": {
      const id = optionalPositiveInt(args.id, "id");
      if (id === undefined) {
        throw new ToolInputError('Missing or invalid required field: "id" (positive integer expected).');
      }
      const result = store.updateMemory({
        id,
        workspace: optionalString(args.workspace, "workspace", LIMITS.workspaceMax),
        category: optionalCategory(args.category),
        title: optionalString(args.title, "title", LIMITS.titleMax),
        content: optionalString(args.content, "content", LIMITS.contentMax),
        tags: optionalStringArray(args.tags, "tags", LIMITS.tagsMax, LIMITS.tagMax),
        sourceAgent: optionalString(args.source_agent, "source_agent", LIMITS.sourceAgentMax),
        status: optionalMemoryStatus(args.status),
        supersedes: optionalPositiveIntArray(args.supersedes, "supersedes"),
        owner: optionalString(args.owner, "owner", LIMITS.ownerMax),
        reviewDate:
          args.review_date === null
            ? null
            : optionalReviewDate(args.review_date),
      });
      // Async re-embedding after update — best-effort, non-blocking
      if (result) {
        scheduleMemoryEmbedding(store, result.record);
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              result
                ? {
                    status: "updated",
                    message: `Memory #${id} updated in-place in MindGate (بوابة العقل).`,
                    redacted_secrets: result.redactions,
                    record: result.record,
                  }
                : {
                    status: "not_found",
                    message: `No memory found with ID #${id}.`,
                    id,
                  },
              null,
              2
            ),
          },
        ],
      };
    }

    case "recall_context": {
      const queryText = optionalString(args.query, "query", LIMITS.queryMax) ?? "";
      // Semantic embedding: async embed the query, then pass vector + profile to store
      let semanticVector: Float32Array | undefined;
      if (queryText.length > 0 && LocalEmbedder.isAvailable()) {
        try {
          semanticVector = (await embedder.embed(queryText)) ?? undefined;
        } catch {
          // graceful degradation — fall back to FTS5 only
        }
      }
      const result = store.recallContext({
        query: queryText || undefined,
        workspace: optionalString(args.workspace, "workspace", LIMITS.workspaceMax),
        category: optionalCategory(args.category),
        limit: optionalLimit(args.limit, "limit", 50) ?? 10,
        includeGlobal:
          optionalBoolean(args.include_global, "include_global") ?? true,
        status: optionalRecallStatus(args.status),
        semanticVector,
        semanticProfile: semanticVector ? embedder.getProfile() : undefined,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                security: securityStatus,
                ...result,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    case "log_session_summary": {
      const { record, redactions } = store.logSessionSummary({
        workspace: optionalString(args.workspace, "workspace", LIMITS.workspaceMax),
        sourceAgent: optionalString(args.source_agent, "source_agent", LIMITS.sourceAgentMax),
        summary: requiredString(args.summary, "summary", LIMITS.summaryMax),
        nextSteps: optionalStringArray(args.next_steps, "next_steps", LIMITS.nextStepsMax, LIMITS.contentMax) ?? [],
        activeFiles: optionalStringArray(args.active_files, "active_files", LIMITS.activeFilesMax, LIMITS.projectDirMax) ?? [],
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "logged",
                message:
                  "Session handoff logged. Ready for next AI agent to resume.",
                redacted_secrets: redactions,
                session: record,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    case "sync_workspace_rules": {
      const generated = store.generateWorkspaceRulesMarkdown({
        workspace: optionalString(args.workspace, "workspace", LIMITS.workspaceMax),
        includeGlobal:
          optionalBoolean(args.include_global, "include_global") ?? true,
      });

      const projectDir =
        optionalString(args.project_dir, "project_dir", LIMITS.projectDirMax)?.trim() ?? "";
      const targetFileArg = optionalString(args.target_file, "target_file", 100);
      let targetFile = "AGENTS.md";
      if (targetFileArg !== undefined) {
        if (!ALLOWED_RULE_FILENAMES.has(targetFileArg)) {
          throw new ToolInputError(
            `Invalid target_file "${targetFileArg}". Allowed: ${[...ALLOWED_RULE_FILENAMES].join(", ")}.`
          );
        }
        targetFile = targetFileArg;
      }
      const force = optionalBoolean(args.force, "force") ?? false;

      let writtenTo: string | null = null;
      let backupPath: string | null = null;
      if (projectDir) {
        const result = writeRulesFile({
          projectDir,
          targetFile,
          markdown: generated.markdown,
          force,
        });
        writtenTo = result.writtenTo;
        backupPath = result.backupPath;
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: writtenTo ? "synced_to_disk" : "generated",
                written_to: writtenTo,
                backup: backupPath,
                workspace: generated.workspace,
                memory_count: generated.memoryCount,
                preference_count: generated.preferenceCount,
                has_session_handoff: generated.hasSessionHandoff,
                markdown: generated.markdown,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    case "export_memory_snapshot": {
      const snapshot = store.exportSnapshot(
        optionalString(args.workspace, "workspace", LIMITS.workspaceMax)
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(snapshot, null, 2),
          },
        ],
      };
    }

    case "set_user_preference": {
      const key = requiredString(args.key, "key", LIMITS.preferenceKeyMax);
      const value = requiredString(args.value, "value", LIMITS.preferenceValueMax);
      const category =
        optionalString(args.category, "category", LIMITS.tagMax) || "coding-style";
      const { record, redactions } = store.setUserPreference(key, value, category);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { status: "saved", redacted_secrets: redactions, preference: record },
              null,
              2
            ),
          },
        ],
      };
    }

    case "get_user_preferences": {
      const prefs = store.getUserPreferences(
        optionalString(args.category, "category", LIMITS.tagMax)
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ preferences: prefs }, null, 2),
          },
        ],
      };
    }

    case "list_workspaces": {
      const workspaces = store.listWorkspaces();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ workspaces }, null, 2),
          },
        ],
      };
    }

    case "delete_memory": {
      const id = optionalPositiveInt(args.id, "id");
      if (id === undefined) {
        throw new ToolInputError('Missing or invalid required field: "id" (positive integer expected).');
      }
      const deleted = store.deleteMemory(id);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { status: deleted ? "deleted" : "not_found", id },
              null,
              2
            ),
          },
        ],
      };
    }

    case "deprecate_memory": {
      const id = optionalPositiveInt(args.id, "id");
      if (id === undefined) {
        throw new ToolInputError('Missing or invalid required field: "id" (positive integer expected).');
      }
      const reason = optionalString(args.reason, "reason", LIMITS.titleMax);
      const record = store.deprecateMemory(id, reason);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              record
                ? {
                    status: "deprecated",
                    message: `Memory #${id} marked as deprecated in MindGate (بوابة العقل).`,
                    record,
                  }
                : {
                    status: "not_found",
                    message: `No memory found with ID #${id}.`,
                    id,
                  },
              null,
              2
            ),
          },
        ],
      };
    }

    case "record_assumption": {
      const { record, redactions, defaulted_review_date } = store.recordAssumption({
        workspace: optionalString(args.workspace, "workspace", LIMITS.workspaceMax),
        title: requiredString(args.title, "title", LIMITS.titleMax),
        content: requiredString(args.content, "content", LIMITS.contentMax),
        tags: optionalStringArray(args.tags, "tags", LIMITS.tagsMax, LIMITS.tagMax) ?? [],
        sourceAgent: optionalString(args.source_agent, "source_agent", LIMITS.sourceAgentMax),
        owner: optionalString(args.owner, "owner", LIMITS.ownerMax),
        reviewDate: optionalReviewDate(args.review_date),
      });
      // Async embedding — best-effort, non-blocking
      scheduleMemoryEmbedding(store, record);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "saved",
                message: defaulted_review_date
                  ? `Assumption stored in MindGate (بوابة العقل). No review_date given — review due in 30 days (${record.review_date}).`
                  : "Assumption stored in MindGate (بوابة العقل).",
                redacted_secrets: redactions,
                record,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    case "review_assumptions": {
      const result = store.reviewAssumptions({
        workspace: optionalString(args.workspace, "workspace", LIMITS.workspaceMax),
        includeGlobal:
          optionalBoolean(args.include_global, "include_global") ?? true,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "ok",
                message:
                  result.overdue.length > 0
                    ? `${result.overdue.length} assumption(s) overdue for review — confirm or replace them with confirm_assumption before acting on them.`
                    : "No assumptions overdue for review.",
                ...result,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    case "confirm_assumption": {
      const id = optionalPositiveInt(args.id, "id");
      if (id === undefined) {
        throw new ToolInputError('Missing or invalid required field: "id" (positive integer expected).');
      }
      const result = store.confirmAssumption({
        id,
        action: requiredConfirmAction(args.action),
        reviewDate: optionalReviewDate(args.review_date),
        title: optionalString(args.title, "title", LIMITS.titleMax),
        content: optionalString(args.content, "content", LIMITS.contentMax),
        owner: optionalString(args.owner, "owner", LIMITS.ownerMax),
        sourceAgent: optionalString(args.source_agent, "source_agent", LIMITS.sourceAgentMax),
      });
      if (result && result.action === "replaced") {
        scheduleMemoryEmbedding(store, result.record);
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              result
                ? {
                    status: result.action,
                    message:
                      result.action === "confirmed"
                        ? `Assumption #${id} confirmed — next review due ${result.record.review_date}.`
                        : `Assumption #${id} replaced by #${result.record.id}; the old record is kept as superseded for audit.`,
                    redacted_secrets: result.redactions,
                    record: result.record,
                  }
                : {
                    status: "not_found",
                    message: `No assumption found with ID #${id}.`,
                    id,
                  },
              null,
              2
            ),
          },
        ],
      };
    }

    case "compact_memories": {
      const workspace = optionalString(args.workspace, "workspace", LIMITS.workspaceMax);
      const maxKeep = optionalPositiveInt(args.max_sessions_to_keep, "max_sessions_to_keep") ?? 5;
      const result = store.compactMemories({
        workspace,
        maxSessionsToKeep: maxKeep,
        sourceAgent: "mindgate-compact",
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }

    case "get_dashboard_url": {
      const port = optionalPositiveInt(args.port, "port") ?? 4242;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                dashboard_url: `http://127.0.0.1:${port}`,
                instructions:
                  "To launch the visual MindGate Dashboard, run in your terminal: mindgate-mcp ui (or npm run ui). It strictly binds to 127.0.0.1.",
              },
              null,
              2
            ),
          },
        ],
      };
    }

    default:
      throw new ToolInputError(`Unknown MindGate tool: ${name}`);
    }
  } catch (error) {
    // Tool-level failures are reported as MCP tool errors (isError: true),
    // not as JSON-RPC protocol errors, so agents can read and recover.
    const message =
      error instanceof RulesWriteError || error instanceof ToolInputError
        ? error.message
        : `MindGate internal error: ${error instanceof Error ? error.message : String(error)}`;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ status: "error", message }, null, 2),
        },
      ],
      isError: true,
    };
  }
});

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  return {
    resources: [
      {
        uri: "mindgate://context/latest",
        name: "MindGate Latest Project Context & Session Handoff",
        mimeType: "application/json",
        description:
          "Snapshot of recent architectural decisions, latest cross-agent session handoff, and developer preferences.",
      },
      {
        uri: "mindgate://rules/agents-md",
        name: "MindGate Auto-Generated AGENTS.md Rules",
        mimeType: "text/markdown",
        description:
          "Formatted AGENTS.md / .cursorrules Markdown compiled from MindGate memories and preferences.",
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri === "mindgate://context/latest") {
    const data = store.recallContext({ limit: 15, includeGlobal: true });
    return {
      contents: [
        {
          uri: request.params.uri,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              security: securityStatus,
              ...data,
            },
            null,
            2
          ),
        },
      ],
    };
  }
  if (request.params.uri === "mindgate://rules/agents-md") {
    const generated = store.generateWorkspaceRulesMarkdown({
      includeGlobal: true,
    });
    return {
      contents: [
        {
          uri: request.params.uri,
          mimeType: "text/markdown",
          text: generated.markdown,
        },
      ],
    };
  }
  throw new Error(`Resource not found: ${request.params.uri}`);
});

server.setRequestHandler(ListPromptsRequestSchema, async () => {
  return {
    prompts: [
      {
        name: "mindgate-bootstrap",
        description:
          "Load full project memory, coding preferences, and the latest session handoff from MindGate (بوابة العقل).",
        arguments: [
          {
            name: "workspace",
            description: "Project workspace name (optional).",
            required: false,
          },
        ],
      },
    ],
  };
});

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  if (request.params.name === "mindgate-bootstrap") {
    const workspace = request.params.arguments?.workspace;
    const context = store.recallContext({
      workspace,
      limit: 15,
      includeGlobal: true,
    });
    return {
      description: "MindGate Context Bootstrap",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please review my persistent project memory and preferences from MindGate (بوابة العقل) before proceeding. Assumptions listed under assumptions_needing_review are overdue for review — do not act on them until the operator confirms or replaces them.\n\n${JSON.stringify(
              context,
              null,
              2
            )}`,
          },
        },
      ],
    };
  }
  throw new Error(`Prompt not found: ${request.params.name}`);
});

  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (process.argv.includes("--open-dashboard")) {
    try {
      launchDashboardCompanion(__filename, dashboardPort());
    } catch (err) {
      console.error("[MindGate] Could not start dashboard:", err);
    }
  }
}
