import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import Database from "better-sqlite3";

import {
  MindGateStore,
  addDaysIso,
  todayIso,
} from "../src/db/memoryStore.js";
import { LocalEmbedder, VECTOR_DIM } from "../src/embeddings/embedder.js";
import { installGitHook } from "../src/gitHook.js";
import { formatDoctorReport, runDoctorReport } from "../src/doctor.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindgate-doctor-test-"));
const nonGitDir = path.join(tmpRoot, "plain-dir");

before(() => {
  fs.mkdirSync(nonGitDir, { recursive: true });
});

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function createUnitVector(dim: number = VECTOR_DIM): Float32Array {
  const vec = new Float32Array(dim);
  vec[0] = 1;
  return vec;
}

test("runDoctorReport handles missing database without creating it", () => {
  const missingDbPath = path.join(tmpRoot, "does-not-exist", "mindgate.db");
  const report = runDoctorReport({
    dbPath: missingDbPath,
    repoDir: nonGitDir,
  });

  assert.equal(fs.existsSync(missingDbPath), false);
  assert.equal(fs.existsSync(path.dirname(missingDbPath)), false);

  assert.equal(report.database.path, missingDbPath);
  assert.equal(report.database.exists, false);
  assert.equal(report.database.sizeBytes, 0);
  assert.equal(report.database.walExists, false);
  assert.equal(report.database.modeOctal, null);

  assert.deepEqual(report.memories, {
    total: 0,
    active: 0,
    superseded: 0,
    deprecated: 0,
  });
  assert.deepEqual(report.assumptions, {
    total: 0,
    overdue: 0,
    dueSoon: 0,
  });
  assert.equal(report.sessions, 0);
  assert.equal(report.preferences, 0);
  assert.deepEqual(report.workspaces, []);

  assert.equal(report.embeddings.activeProfile, LocalEmbedder.getActiveProfile());
  assert.equal(report.embeddings.defaultAvailable, LocalEmbedder.isBundledAvailable());
  assert.equal(
    report.embeddings.multilingualAvailable,
    LocalEmbedder.isMultilingualAvailable()
  );
  assert.equal(report.embeddings.runtimeAvailable, true);
  assert.equal(report.embeddings.indexedTotal, 0);
  assert.equal(report.embeddings.indexedDefault, 0);
  assert.equal(report.embeddings.indexedMultilingual, 0);
  assert.equal(report.embeddings.legacyUntagged, 0);
  assert.equal(report.embeddings.needingReindex, 0);

  assert.deepEqual(report.gitHook, {
    gitRoot: null,
    hookInstalled: false,
  });

  assert.ok(
    report.recommendations.some((rec) => rec.includes("not been created yet")),
    "Expected missing database recommendation"
  );

  const formatted = formatDoctorReport(report);
  for (const section of [
    "[Security / Runtime]",
    "[Database]",
    "[Embeddings]",
    "[Assumptions Ledger]",
    "[Git Hook]",
    "[Workspaces]",
    "[Recommendations]",
    "Not created yet",
  ]) {
    assert.ok(formatted.includes(section), `Formatted output missing: ${section}`);
  }
});

test("runDoctorReport inspects populated DB, embeddings, assumptions, and git hook state", () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, "populated-"));
  const dbPath = path.join(caseDir, "mindgate.db");
  const repoDir = path.join(caseDir, "repo");
  const nestedRepoDir = path.join(repoDir, "packages", "core");
  fs.mkdirSync(path.join(repoDir, ".git", "hooks"), { recursive: true });
  fs.mkdirSync(nestedRepoDir, { recursive: true });

  const activeProfile = LocalEmbedder.getActiveProfile();

  const store = new MindGateStore(dbPath);
  let legacyId = 0;
  try {
    const { record: embeddedMem } = store.rememberDecision({
      workspace: "ws-alpha",
      category: "architecture",
      title: "Indexed architecture decision",
      content: "Stored with an embedding matching the active profile.",
      sourceAgent: "doctor-test",
    });
    store.setEmbedding(embeddedMem.id, createUnitVector(), activeProfile);

    store.rememberDecision({
      workspace: "ws-alpha",
      category: "decision",
      title: "Unembedded active memory",
      content: "Has no embedding yet and should count toward needingReindex.",
      sourceAgent: "doctor-test",
    });

    const { record: legacyMem } = store.rememberDecision({
      workspace: "ws-beta",
      category: "convention",
      title: "Legacy untagged embedding memory",
      content: "Simulates pre-v1.6.1 vector with NULL embedding_profile.",
      sourceAgent: "doctor-test",
    });
    legacyId = legacyMem.id;

    store.recordAssumption({
      workspace: "ws-alpha",
      title: "Overdue API assumption",
      content: "Needs review because review_date is in the past.",
      owner: "ops",
      reviewDate: addDaysIso(todayIso(), -3),
    });

    store.recordAssumption({
      workspace: "ws-alpha",
      title: "Due soon assumption",
      content: "Needs review within 7 days.",
      owner: "infra",
      reviewDate: addDaysIso(todayIso(), 2),
    });

    store.logSessionSummary({
      workspace: "ws-alpha",
      sourceAgent: "doctor-test",
      summary: "Populated DB fixture for doctor test.",
      nextSteps: ["Verify doctor output"],
      activeFiles: ["src/doctor.ts"],
    });

    store.setUserPreference("pkg_manager", "npm", "tooling");
  } finally {
    store.close();
  }

  // Write a legacy untagged embedding BLOB (embedding_profile = NULL) directly
  const rawDb = new Database(dbPath);
  try {
    const serialized = LocalEmbedder.serialize(createUnitVector());
    rawDb
      .prepare("UPDATE memories SET embedding = ?, embedding_profile = NULL WHERE id = ?")
      .run(serialized, legacyId);
  } finally {
    rawDb.close();
  }

  // 1) Before post-commit hook is installed
  const reportBeforeHook = runDoctorReport({ dbPath, repoDir });

  assert.equal(reportBeforeHook.database.exists, true);
  assert.ok(reportBeforeHook.database.sizeBytes > 0);
  if (process.platform === "win32") {
    assert.equal(reportBeforeHook.database.modeOctal, null);
  } else {
    assert.equal(reportBeforeHook.database.modeOctal, "0600");
  }

  assert.deepEqual(reportBeforeHook.memories, {
    total: 5,
    active: 5,
    superseded: 0,
    deprecated: 0,
  });
  assert.deepEqual(reportBeforeHook.assumptions, {
    total: 2,
    overdue: 1,
    dueSoon: 1,
  });
  assert.equal(reportBeforeHook.sessions, 1);
  assert.equal(reportBeforeHook.preferences, 1);
  assert.equal(reportBeforeHook.workspaces.length, 2);

  assert.equal(reportBeforeHook.embeddings.indexedTotal, 2);
  assert.equal(
    reportBeforeHook.embeddings.indexedDefault,
    activeProfile === "default" ? 1 : 0
  );
  assert.equal(
    reportBeforeHook.embeddings.indexedMultilingual,
    activeProfile === "multilingual" ? 1 : 0
  );
  assert.equal(reportBeforeHook.embeddings.legacyUntagged, 1);
  assert.equal(reportBeforeHook.embeddings.needingReindex, 4);

  assert.deepEqual(reportBeforeHook.gitHook, {
    gitRoot: path.resolve(repoDir),
    hookInstalled: false,
  });

  if (
    reportBeforeHook.embeddings.defaultAvailable ||
    reportBeforeHook.embeddings.multilingualAvailable
  ) {
    assert.ok(
      reportBeforeHook.recommendations.some((r) => r.includes("mindgate-mcp reindex")),
      "Expected reindex recommendation"
    );
  } else {
    assert.ok(
      reportBeforeHook.recommendations.some((r) => r.includes("mindgate-mcp download-model")),
      "Expected download-model recommendation when no embedding model is available"
    );
  }
  assert.ok(
    reportBeforeHook.recommendations.some((r) => r.includes("review_assumptions")),
    "Expected overdue assumption recommendation"
  );
  assert.ok(
    reportBeforeHook.recommendations.some((r) => r.includes("mindgate-mcp git-hook install")),
    "Expected git-hook install recommendation"
  );

  const formattedBefore = formatDoctorReport(reportBeforeHook);
  assert.ok(formattedBefore.includes("ws-alpha"));
  assert.ok(formattedBefore.includes("ws-beta"));
  assert.ok(formattedBefore.includes("Not installed"));

  // 2) After post-commit hook is installed via installGitHook
  const hookRes = installGitHook(repoDir, "D:/mock/dist/index.js");
  assert.equal(hookRes.success, true);

  const reportAfterHook = runDoctorReport({ dbPath, repoDir: nestedRepoDir });
  assert.deepEqual(reportAfterHook.gitHook, {
    gitRoot: path.resolve(repoDir),
    hookInstalled: true,
  });
  assert.equal(
    reportAfterHook.recommendations.some((r) => r.includes("mindgate-mcp git-hook install")),
    false
  );

  const formattedAfter = formatDoctorReport(reportAfterHook);
  assert.ok(formattedAfter.includes("Installed"));

  // Verify runDoctorReport released all SQLite handles cleanly (critical on Windows)
  fs.rmSync(caseDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(caseDir), false);
});

test("runDoctorReport does not mutate node:zlib and reports unpatched runtime advisories", () => {
  const beforeDesc = Object.getOwnPropertyDescriptor(zlib, "createBrotliDecompress");
  const missingDbPath = path.join(tmpRoot, "never-created.db");

  const report = runDoctorReport({
    dbPath: missingDbPath,
    repoDir: nonGitDir,
    security: {
      runtime: "node",
      version: "22.23.3",
      isPatchedRuntime: false,
      brotliDecompressionLocked: true,
      advisory: "Unpatched Node.js runtime mitigated via in-process Brotli lock.",
    },
  });

  const afterDesc = Object.getOwnPropertyDescriptor(zlib, "createBrotliDecompress");
  assert.equal(afterDesc?.writable, beforeDesc?.writable);
  assert.equal(afterDesc?.configurable, beforeDesc?.configurable);

  assert.equal(report.security.isPatchedRuntime, false);
  assert.ok(
    report.recommendations.some((r) => r.includes("22.23.4")),
    "Expected Node upgrade recommendation for unpatched runtime"
  );

  const formatted = formatDoctorReport(report);
  assert.ok(formatted.includes("Unpatched (CVE-2026-111497)"));
  assert.ok(formatted.includes("Active"));
});

test("formatDoctorReport renders missing model recommendation cleanly", () => {
  const report = runDoctorReport({
    dbPath: path.join(tmpRoot, "missing-model.db"),
    repoDir: nonGitDir,
  });

  const syntheticNoModel = {
    ...report,
    embeddings: {
      ...report.embeddings,
      defaultAvailable: false,
      multilingualAvailable: false,
      runtimeAvailable: false,
    },
    recommendations: [
      ...report.recommendations,
      "No local embedding model found on disk. Run `mindgate-mcp download-model`.",
    ],
  };

  const formatted = formatDoctorReport(syntheticNoModel);
  assert.ok(formatted.includes("ONNX Runtime:         Missing"));
  assert.ok(formatted.includes("Default model:        Missing"));
  assert.ok(formatted.includes("Not downloaded"));
  assert.ok(formatted.includes("mindgate-mcp download-model"));
});

test("runDoctorReport respects MINDGATE_DB_PATH when options.dbPath is omitted", () => {
  const envDbPath = path.join(tmpRoot, "env-configured", "mindgate.db");
  const prevEnv = process.env.MINDGATE_DB_PATH;
  process.env.MINDGATE_DB_PATH = envDbPath;
  try {
    const report = runDoctorReport({ repoDir: nonGitDir });
    assert.equal(report.database.path, envDbPath);
    assert.equal(report.database.exists, false);
    assert.equal(fs.existsSync(envDbPath), false);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.MINDGATE_DB_PATH;
    } else {
      process.env.MINDGATE_DB_PATH = prevEnv;
    }
  }
});
