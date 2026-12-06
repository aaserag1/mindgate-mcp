/**
 * MindGate System Diagnostics Engine (`mindgate-mcp doctor`)
 *
 * Performs a read-only inspection of runtime security (Node2Shell),
 * SQLite storage state, local ONNX embeddings & reindex readiness,
 * assumptions ledger health, workspace summary, and git post-commit hook status.
 *
 * IMPORTANT: Does NOT import `./security/bootstrap.js` (which mutates `node:zlib`
 * at module evaluation time and is reserved exclusively for `src/index.ts`).
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { MindGateStore } from "./db/memoryStore.js";
import { LocalEmbedder, type EmbeddingProfile } from "./embeddings/embedder.js";
import { findGitRoot } from "./gitHook.js";
import {
  isBunVersionPatched,
  isNodeVersionPatched,
  type SecurityStatus,
} from "./security/node2shellGuard.js";

const MINDGATE_VERSION = "1.7.0";
const HOOK_START_MARKER = "# --- mindgate:post-commit:start ---";

export interface DoctorOptions {
  dbPath?: string;
  repoDir?: string;
  includeGlobal?: boolean;
  security?: SecurityStatus;
}

export interface DoctorDatabaseReport {
  path: string;
  exists: boolean;
  sizeBytes: number;
  walExists: boolean;
  modeOctal: string | null;
}

export interface DoctorMemoriesReport {
  total: number;
  active: number;
  superseded: number;
  deprecated: number;
}

export interface DoctorEmbeddingsReport {
  activeProfile: EmbeddingProfile;
  defaultAvailable: boolean;
  multilingualAvailable: boolean;
  runtimeAvailable: boolean;
  indexedTotal: number;
  indexedDefault: number;
  indexedMultilingual: number;
  legacyUntagged: number;
  needingReindex: number;
}

export interface DoctorAssumptionsReport {
  total: number;
  overdue: number;
  dueSoon: number;
}

export interface DoctorGitHookReport {
  gitRoot: string | null;
  hookInstalled: boolean;
}

export interface DoctorWorkspaceReport {
  workspace: string;
  memory_count: number;
  last_updated: string;
}

export interface DoctorReport {
  checkedAt: string;
  security: SecurityStatus;
  database: DoctorDatabaseReport;
  memories: DoctorMemoriesReport;
  embeddings: DoctorEmbeddingsReport;
  assumptions: DoctorAssumptionsReport;
  sessions: number;
  preferences: number;
  workspaces: DoctorWorkspaceReport[];
  gitHook: DoctorGitHookReport;
  recommendations: string[];
}

function isBrotliDecompressorLocked(): boolean {
  const keys: Array<keyof typeof zlib> = [
    "createBrotliDecompress",
    "brotliDecompress",
    "brotliDecompressSync",
    "BrotliDecompress",
  ];
  return keys.every((key) => {
    const desc = Object.getOwnPropertyDescriptor(zlib, key);
    return desc !== undefined && desc.writable === false && desc.configurable === false;
  });
}

function inspectRuntimeSecurity(): SecurityStatus {
  const bunVersion = (process.versions as Record<string, string | undefined>).bun;
  const brotliDecompressionLocked = isBrotliDecompressorLocked();

  if (bunVersion) {
    const isPatched = isBunVersionPatched(bunVersion);
    return {
      runtime: "bun",
      version: bunVersion,
      isPatchedRuntime: isPatched,
      brotliDecompressionLocked,
      advisory: isPatched
        ? brotliDecompressionLocked
          ? "Patched Bun runtime + Brotli decompression locked."
          : "Patched Bun runtime (in-process Brotli lock inactive outside CLI entrypoint)."
        : brotliDecompressionLocked
          ? "Unpatched Bun runtime mitigated via in-process Brotli lock. Upgrade to Bun >= 1.4.4 recommended."
          : "Unpatched Bun runtime (CVE-2026-111497) without in-process Brotli lock. Upgrade to Bun >= 1.4.4.",
    };
  }

  const nodeVersion = process.versions.node;
  if (nodeVersion) {
    const isPatched = isNodeVersionPatched(nodeVersion);
    return {
      runtime: "node",
      version: nodeVersion,
      isPatchedRuntime: isPatched,
      brotliDecompressionLocked,
      advisory: isPatched
        ? brotliDecompressionLocked
          ? "Patched Node.js runtime + Brotli decompression locked."
          : "Patched Node.js runtime (in-process Brotli lock inactive outside CLI entrypoint)."
        : brotliDecompressionLocked
          ? "Unpatched Node.js runtime mitigated via in-process Brotli lock. Upgrade to Node >=22.23.4, >=24.22.1, or >=26.12.1."
          : "Unpatched Node.js runtime (CVE-2026-111497) without in-process Brotli lock. Upgrade to Node >=22.23.4, >=24.22.1, or >=26.12.1.",
    };
  }

  return {
    runtime: "unknown",
    version: process.version || "0.0.0",
    isPatchedRuntime: false,
    brotliDecompressionLocked,
    advisory: "Unknown JavaScript runtime; unable to verify CVE-2026-111497 patch status.",
  };
}

function checkOnnxRuntimeAvailable(): boolean {
  try {
    const require = createRequire(import.meta.url);
    require.resolve("onnxruntime-node");
    return true;
  } catch {
    return false;
  }
}

function inspectDatabaseFile(dbPath: string): DoctorDatabaseReport {
  const walExists = fs.existsSync(`${dbPath}-wal`);
  if (!fs.existsSync(dbPath)) {
    return {
      path: dbPath,
      exists: false,
      sizeBytes: 0,
      walExists,
      modeOctal: null,
    };
  }

  const stat = fs.statSync(dbPath);
  if (!stat.isFile()) {
    return {
      path: dbPath,
      exists: false,
      sizeBytes: 0,
      walExists,
      modeOctal: null,
    };
  }

  const modeOctal =
    process.platform === "win32"
      ? null
      : (stat.mode & 0o777).toString(8).padStart(4, "0");

  return {
    path: dbPath,
    exists: true,
    sizeBytes: stat.size,
    walExists,
    modeOctal,
  };
}

function inspectGitHook(repoDir?: string): DoctorGitHookReport {
  const gitRoot = findGitRoot(repoDir || process.cwd());
  if (!gitRoot) {
    return { gitRoot: null, hookInstalled: false };
  }

  const hookPath = path.join(gitRoot, ".git", "hooks", "post-commit");
  if (!fs.existsSync(hookPath)) {
    return { gitRoot, hookInstalled: false };
  }

  try {
    const content = fs.readFileSync(hookPath, "utf8");
    return {
      gitRoot,
      hookInstalled: content.includes(HOOK_START_MARKER),
    };
  } catch {
    return { gitRoot, hookInstalled: false };
  }
}

function buildRecommendations(
  report: Omit<DoctorReport, "recommendations">
): string[] {
  const recommendations: string[] = [];

  if (!report.security.isPatchedRuntime) {
    if (report.security.runtime === "bun") {
      recommendations.push(
        `Runtime Bun v${report.security.version} is below the Node2Shell (CVE-2026-111497) fix. Upgrade to Bun >= 1.4.4.`
      );
    } else if (report.security.runtime === "node") {
      recommendations.push(
        `Runtime Node.js v${report.security.version} is below the Node2Shell (CVE-2026-111497) fix. Upgrade to Node >= 22.23.4, >= 24.22.1, or >= 26.12.1.`
      );
    } else {
      recommendations.push(
        `Unrecognized runtime (${report.security.version}). Run on a patched Node.js (>= 22.23.4 / >= 24.22.1 / >= 26.12.1) or Bun (>= 1.4.4) release.`
      );
    }
  }

  if (!report.database.exists) {
    recommendations.push(
      `Database has not been created yet at "${report.database.path}". It will be initialized on the first MCP tool call or when running \`mindgate-mcp ui\`.`
    );
  } else if (
    report.database.modeOctal !== null &&
    (parseInt(report.database.modeOctal, 8) & 0o077) !== 0
  ) {
    recommendations.push(
      `Database file permissions are ${report.database.modeOctal}; restrict to owner-only (0600) with: chmod 600 "${report.database.path}".`
    );
  }

  if (!report.embeddings.runtimeAvailable) {
    recommendations.push(
      `ONNX Runtime ("onnxruntime-node") could not be resolved. Run \`npm install\` to restore local semantic vector search.`
    );
  }

  if (
    !report.embeddings.defaultAvailable &&
    !report.embeddings.multilingualAvailable
  ) {
    recommendations.push(
      `No local embedding model found on disk. Run \`mindgate-mcp download-model\` (or \`mindgate-mcp download-model --multilingual\` for Arabic <-> English search).`
    );
  } else if (report.database.exists && report.embeddings.needingReindex > 0) {
    const legacyDetail =
      report.embeddings.legacyUntagged > 0
        ? ` (including ${report.embeddings.legacyUntagged} legacy untagged vector(s))`
        : "";
    recommendations.push(
      `${report.embeddings.needingReindex} active memory record(s) need embedding or reindexing for profile "${report.embeddings.activeProfile}"${legacyDetail}. Run \`mindgate-mcp reindex\`.`
    );
  }

  if (report.assumptions.overdue > 0) {
    recommendations.push(
      `${report.assumptions.overdue} overdue assumption(s) require review. Call \`review_assumptions\` and confirm or replace them via \`confirm_assumption\`.`
    );
  }

  if (report.assumptions.dueSoon > 0) {
    recommendations.push(
      `${report.assumptions.dueSoon} assumption(s) are due for review within 7 days. Verify them with \`review_assumptions\`.`
    );
  }

  if (report.gitHook.gitRoot && !report.gitHook.hookInstalled) {
    recommendations.push(
      `Git repository detected at "${report.gitHook.gitRoot}" without a MindGate post-commit hook. Run \`mindgate-mcp git-hook install\` to auto-capture commit handoffs.`
    );
  }

  return recommendations;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB (${bytes} B)`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB (${bytes} B)`;
}

/**
 * Inspect local MindGate installation health without creating a missing database
 * or mutating runtime state.
 */
export function runDoctorReport(options: DoctorOptions = {}): DoctorReport {
  const dbPath =
    options.dbPath ||
    process.env.MINDGATE_DB_PATH ||
    path.join(os.homedir(), ".mindgate", "mindgate.db");

  const security = options.security ?? inspectRuntimeSecurity();
  const database = inspectDatabaseFile(dbPath);

  const activeProfile = LocalEmbedder.getActiveProfile();
  const defaultAvailable = LocalEmbedder.isBundledAvailable();
  const multilingualAvailable = LocalEmbedder.isMultilingualAvailable();
  const runtimeAvailable = checkOnnxRuntimeAvailable();

  let memories: DoctorMemoriesReport = {
    total: 0,
    active: 0,
    superseded: 0,
    deprecated: 0,
  };
  let assumptions: DoctorAssumptionsReport = {
    total: 0,
    overdue: 0,
    dueSoon: 0,
  };
  let embeddings: DoctorEmbeddingsReport = {
    activeProfile,
    defaultAvailable,
    multilingualAvailable,
    runtimeAvailable,
    indexedTotal: 0,
    indexedDefault: 0,
    indexedMultilingual: 0,
    legacyUntagged: 0,
    needingReindex: 0,
  };
  let sessions = 0;
  let preferences = 0;
  let workspaces: DoctorWorkspaceReport[] = [];

  if (database.exists) {
    let store: MindGateStore | null = null;
    try {
      store = new MindGateStore(dbPath);
      const summary = store.getDiagnosticsSummary();
      const needingReindex = store.getMemoriesNeedingEmbedding({
        profile: activeProfile,
      }).length;

      memories = {
        total: summary.memories.total,
        active: summary.memories.active,
        superseded: summary.memories.superseded,
        deprecated: summary.memories.deprecated,
      };
      assumptions = {
        total: summary.memories.assumptions,
        overdue: summary.memories.overdue_assumptions,
        dueSoon: summary.memories.due_soon_assumptions,
      };
      embeddings = {
        activeProfile,
        defaultAvailable,
        multilingualAvailable,
        runtimeAvailable,
        indexedTotal: summary.embeddings.total_indexed,
        indexedDefault: summary.embeddings.default_indexed,
        indexedMultilingual: summary.embeddings.multilingual_indexed,
        legacyUntagged: summary.embeddings.legacy_untagged,
        needingReindex,
      };
      sessions = summary.sessions;
      preferences = summary.preferences;
      workspaces = summary.workspaces;
    } finally {
      store?.close();
    }
  }

  const gitHook = inspectGitHook(options.repoDir);
  const partial: Omit<DoctorReport, "recommendations"> = {
    checkedAt: new Date().toISOString(),
    security,
    database,
    memories,
    embeddings,
    assumptions,
    sessions,
    preferences,
    workspaces,
    gitHook,
  };

  return {
    ...partial,
    recommendations: buildRecommendations(partial),
  };
}

/**
 * Format a `DoctorReport` as a human-readable CLI diagnostics report.
 */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];

  lines.push("=======================================================================");
  lines.push(`MindGate v${MINDGATE_VERSION} (بوابة العقل) — System Diagnostics`);
  lines.push(`Checked at: ${report.checkedAt}`);
  lines.push("=======================================================================");
  lines.push("");

  lines.push("[Security / Runtime]");
  lines.push(`  Runtime:              ${report.security.runtime} v${report.security.version}`);
  lines.push(
    `  Node2Shell status:    ${report.security.isPatchedRuntime ? "Patched" : "Unpatched (CVE-2026-111497)"}`
  );
  lines.push(
    `  In-process Brotli lock: ${report.security.brotliDecompressionLocked ? "Active" : "Inactive"}`
  );
  lines.push(`  Advisory:             ${report.security.advisory}`);
  lines.push("");

  lines.push("[Database]");
  lines.push(`  Path:                 ${report.database.path}`);
  lines.push(
    `  Status:               ${report.database.exists ? `Exists (${formatBytes(report.database.sizeBytes)})` : "Not created yet"}`
  );
  lines.push(`  WAL file present:     ${report.database.walExists ? "Yes" : "No"}`);
  lines.push(
    `  Permissions:          ${report.database.modeOctal ?? (process.platform === "win32" ? "N/A (Windows ACL)" : "N/A")}`
  );
  lines.push(
    `  Memories:             ${report.memories.total} total (${report.memories.active} active, ${report.memories.superseded} superseded, ${report.memories.deprecated} deprecated)`
  );
  lines.push(
    `  Sessions / Prefs:     ${report.sessions} session(s), ${report.preferences} preference(s)`
  );
  lines.push("");

  lines.push("[Embeddings]");
  lines.push(`  Active profile:       ${report.embeddings.activeProfile}`);
  lines.push(
    `  ONNX Runtime:         ${report.embeddings.runtimeAvailable ? "Available" : "Missing"}`
  );
  lines.push(
    `  Default model:        ${report.embeddings.defaultAvailable ? "Available" : "Missing"}`
  );
  lines.push(
    `  Multilingual model:   ${report.embeddings.multilingualAvailable ? "Available" : "Not downloaded"}`
  );
  lines.push(
    `  Indexed vectors:      ${report.embeddings.indexedTotal} total (${report.embeddings.indexedDefault} default, ${report.embeddings.indexedMultilingual} multilingual, ${report.embeddings.legacyUntagged} legacy untagged)`
  );
  lines.push(`  Needing reindex:      ${report.embeddings.needingReindex}`);
  lines.push("");

  lines.push("[Assumptions Ledger]");
  lines.push(`  Total assumptions:    ${report.assumptions.total}`);
  lines.push(`  Overdue:              ${report.assumptions.overdue}`);
  lines.push(`  Due soon (<= 7d):     ${report.assumptions.dueSoon}`);
  lines.push("");

  lines.push("[Git Hook]");
  lines.push(
    `  Git repository:       ${report.gitHook.gitRoot ?? "Not inside a Git repository"}`
  );
  lines.push(
    `  Post-commit hook:     ${
      report.gitHook.gitRoot
        ? report.gitHook.hookInstalled
          ? "Installed"
          : "Not installed"
        : "N/A"
    }`
  );
  lines.push("");

  lines.push("[Workspaces]");
  if (report.workspaces.length === 0) {
    lines.push("  (none)");
  } else {
    for (const ws of report.workspaces) {
      lines.push(
        `  - ${ws.workspace}: ${ws.memory_count} memory record(s) (last updated: ${ws.last_updated})`
      );
    }
  }
  lines.push("");

  lines.push("[Recommendations]");
  if (report.recommendations.length === 0) {
    lines.push("  All checks look good — no action required.");
  } else {
    report.recommendations.forEach((rec, idx) => {
      lines.push(`  ${idx + 1}. ${rec}`);
    });
  }

  return lines.join("\n");
}
