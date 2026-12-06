/**
 * MindGate v1.6.1 — Semantic Search & Isolation Tests
 *
 * Tests the LocalEmbedder, cosineSimilarity, serialize/deserialize,
 * setEmbedding, hybridSearch threshold/profile safety, zero BLOB leaks,
 * and recallContext with semanticVector.
 */

import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { LocalEmbedder, cosineSimilarity, embedder, VECTOR_DIM, normalizeArabic } from "../src/embeddings/embedder.js";
import { MindGateStore } from "../src/db/memoryStore.js";

// Use a temp DB for isolation
function tmpDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mindgate-sem-"));
  return path.join(dir, "test.db");
}

describe("LocalEmbedder — availability & embedding", () => {
  it("model files should be available on disk", () => {
    assert.equal(LocalEmbedder.isAvailable(), true,
      "Model files missing — run: npm install mindgate-mcp");
  });

  it("embed() returns Float32Array of length VECTOR_DIM (384)", async () => {
    const vec = await embedder.embed("hello world semantic search");
    assert.ok(vec !== null, "embed() returned null — model failed to load");
    assert.ok(vec instanceof Float32Array, "embed() should return Float32Array");
    assert.equal(vec.length, VECTOR_DIM, `Expected ${VECTOR_DIM} dims, got ${vec!.length}`);
  });

  it("embed() returns unit-normalized vector (L2 norm ≈ 1.0)", async () => {
    const vec = await embedder.embed("unit normalization test");
    assert.ok(vec !== null);
    let norm = 0;
    for (const v of vec!) norm += v * v;
    norm = Math.sqrt(norm);
    assert.ok(Math.abs(norm - 1.0) < 1e-5, `L2 norm should be ~1.0, got ${norm}`);
  });

  it("cosineSimilarity of identical vectors = 1.0", async () => {
    const vec = await embedder.embed("test cosine identical");
    assert.ok(vec !== null);
    const sim = cosineSimilarity(vec!, vec!);
    assert.ok(Math.abs(sim - 1.0) < 1e-5, `Expected 1.0, got ${sim}`);
  });

  it("cosineSimilarity of similar sentences > dissimilar sentences", async () => {
    const [a, b, c] = await Promise.all([
      embedder.embed("machine learning neural network"),
      embedder.embed("deep learning artificial intelligence"),
      embedder.embed("Egyptian cuisine food recipes"),
    ]);
    assert.ok(a && b && c, "All embeddings should succeed");
    const simAB = cosineSimilarity(a!, b!);
    const simAC = cosineSimilarity(a!, c!);
    assert.ok(simAB > simAC,
      `Similar sentences (${simAB.toFixed(4)}) should score higher than dissimilar (${simAC.toFixed(4)})`);
  });
});

describe("LocalEmbedder — serialize / deserialize", () => {
  it("round-trips Float32Array through Buffer correctly", async () => {
    const original = await embedder.embed("serialize deserialize round trip");
    assert.ok(original !== null);
    const buf = LocalEmbedder.serialize(original!);
    assert.ok(buf instanceof Buffer);
    const restored = LocalEmbedder.deserialize(buf);
    assert.equal(restored.length, original!.length);
    // All values should match within float32 precision
    for (let i = 0; i < original!.length; i++) {
      assert.ok(Math.abs(restored[i] - original![i]) < 1e-6,
        `Mismatch at index ${i}: ${restored[i]} vs ${original![i]}`);
    }
  });
});

describe("MindGateStore — setEmbedding & hybridSearch", () => {
  let store: MindGateStore;

  before(() => {
    store = new MindGateStore(tmpDb());
  });

  it("setEmbedding stores vector without throwing", async () => {
    const { record } = store.rememberDecision({
      workspace: "test",
      category: "architecture",
      title: "Neural network architecture",
      content: "Deep learning with transformer models for NLP tasks",
      sourceAgent: "test",
    });
    const vec = await embedder.embed(`${record.title} ${record.content}`);
    assert.ok(vec !== null, "embed() returned null");
    assert.doesNotThrow(() => store.setEmbedding(record.id, vec!));
  });

  it("hybridSearch returns relevant results by cosine score", async () => {
    const store2 = new MindGateStore(tmpDb());

    // Insert multiple memories
    const records = [
      { title: "Database optimization", content: "SQL query performance tuning with indexes and query plans" },
      { title: "Machine learning pipeline", content: "Training neural networks with gradient descent and backpropagation" },
      { title: "Frontend React development", content: "React hooks and component lifecycle for web applications" },
    ];

    for (const r of records) {
      const { record } = store2.rememberDecision({ workspace: "test", category: "architecture", ...r, sourceAgent: "test" });
      const vec = await embedder.embed(`${r.title} ${r.content}`);
      if (vec) store2.setEmbedding(record.id, vec);
    }

    // Query about machine learning — should rank ML record highest
    const queryVec = await embedder.embed("deep learning neural network training");
    assert.ok(queryVec !== null);

    const results = store2.hybridSearch({
      queryVector: queryVec!,
      workspaces: ["test", "global"],
      workspace: "test",
      targetStatus: "active",
      limit: 3,
    });

    assert.ok(results.length > 0, "hybridSearch should return results");
    // The ML-related memory should appear first (or among top results)
    const topTitle = results[0].title;
    assert.ok(
      topTitle.toLowerCase().includes("machine") || topTitle.toLowerCase().includes("learn"),
      `Expected ML memory at top, got: "${topTitle}"`
    );
  });
});

describe("MindGateStore.recallContext — semantic flag", () => {
  it("returns search.semantic=true when semanticVector is provided and matches", async () => {
    const store = new MindGateStore(tmpDb());

    const { record } = store.rememberDecision({
      workspace: "test",
      category: "architecture",
      title: "TypeScript strict mode",
      content: "Always enable strict TypeScript compilation flags for type safety",
      sourceAgent: "test",
    });
    const vec = await embedder.embed(`${record.title} ${record.content}`);
    if (vec) store.setEmbedding(record.id, vec);

    // Query with semantic vector
    const queryVec = await embedder.embed("TypeScript type checking configuration");
    const result = store.recallContext({
      query: "TypeScript type checking configuration",
      workspace: "test",
      semanticVector: queryVec ?? undefined,
    });

    assert.equal(result.search.semantic, true,
      "recallContext should report search.semantic=true when semanticVector matches");
  });

  it("returns search.semantic=false when no semanticVector is passed", () => {
    const store = new MindGateStore(tmpDb());
    store.rememberDecision({
      workspace: "test",
      category: "decision",
      title: "Plain keyword search",
      content: "FTS5 BM25 keyword search only",
      sourceAgent: "test",
    });

    const result = store.recallContext({
      query: "keyword search",
      workspace: "test",
      // no semanticVector
    });

    assert.equal(result.search.semantic, false,
      "recallContext should report search.semantic=false without semanticVector");
  });
});

describe("Cross-Lingual Arabic Normalization & Profiles", () => {
  it("normalizeArabic strips tashkeel and unifies alef and yaa", () => {
    const raw = "إِدَارَةُ قَوَاعِدِ البَيَانَاتِ وَالرَّسَائِلِ";
    const cleaned = normalizeArabic(raw);
    assert.equal(cleaned, "ادارة قواعد البيانات والرسائل");
  });

  it("LocalEmbedder.getActiveProfile returns valid profile", () => {
    const profile = LocalEmbedder.getActiveProfile();
    assert.ok(profile === "default" || profile === "multilingual");
  });

  it("Arabic query scores higher for related English architecture than unrelated concept", async () => {
    const [enDb, arDbQuery, enCooking] = await Promise.all([
      embedder.embed("Database connection pooling and SQL query optimization"),
      embedder.embed("إدارة الاتصال بقواعد البيانات وتحسين استعلامات SQL"),
      embedder.embed("Cooking traditional recipes and preparing dinner"),
    ]);
    assert.ok(enDb && arDbQuery && enCooking);
    const simRelevant = cosineSimilarity(enDb!, arDbQuery!);
    const simUnrelated = cosineSimilarity(enDb!, enCooking!);
    assert.ok(
      simRelevant > simUnrelated,
      `Cross-lingual relevant (${simRelevant.toFixed(4)}) should be higher than unrelated (${simUnrelated.toFixed(4)})`
    );
  });

  it("MINDGATE_EMBEDDING_PROFILE=default overrides multilingual auto-detection", () => {
    const prev = process.env.MINDGATE_EMBEDDING_PROFILE;
    try {
      process.env.MINDGATE_EMBEDDING_PROFILE = "default";
      assert.equal(LocalEmbedder.getActiveProfile(), "default");
    } finally {
      if (prev === undefined) {
        delete process.env.MINDGATE_EMBEDDING_PROFILE;
      } else {
        process.env.MINDGATE_EMBEDDING_PROFILE = prev;
      }
    }
  });

  it("pure cross-lingual match without shared ASCII words clears semantic threshold", async (t) => {
    if (!LocalEmbedder.isMultilingualAvailable()) {
      t.skip("Optional multilingual ONNX model not downloaded on this host");
      return;
    }
    const multiEmbedder = new LocalEmbedder({ profile: "multilingual" });
    const [enDoc, arQuery, arUnrelated] = await Promise.all([
      multiEmbedder.embed("Connection pooling and query optimization for relational storage"),
      multiEmbedder.embed("ادارة الاتصال بقواعد البيانات وتحسين الاستعلامات"),
      multiEmbedder.embed("طريقة عمل الأكل التقليدي وتحضير وجبة العشاء"),
    ]);
    assert.ok(enDoc && arQuery && arUnrelated);
    const simRel = cosineSimilarity(enDoc!, arQuery!);
    const simUnrel = cosineSimilarity(enDoc!, arUnrelated!);
    assert.ok(simRel > 0.30, `Expected cross-lingual score > 0.30, got ${simRel.toFixed(4)}`);
    assert.ok(simRel > simUnrel * 2, `Expected strong margin: ${simRel.toFixed(4)} vs ${simUnrel.toFixed(4)}`);
  });
});

describe("Semantic Safety — No BLOB Leak, Threshold Fallback & Profile Isolation", () => {
  it("never exposes binary embedding Buffer in recall/update/review/export JSON outputs", async () => {
    const store = new MindGateStore(tmpDb());
    try {
      const { record } = store.rememberDecision({
        workspace: "leak-ws",
        category: "architecture",
        title: "Use PostgreSQL pool",
        content: "Always reuse connections via pooler",
        sourceAgent: "test",
      });
      const vec = await embedder.embed(`${record.title} ${record.content}`);
      assert.ok(vec !== null);
      store.setEmbedding(record.id, vec!, embedder.getProfile());

      const recalled = store.recallContext({
        query: "PostgreSQL",
        workspace: "leak-ws",
        includeGlobal: false,
        semanticVector: vec!,
        semanticProfile: embedder.getProfile(),
      });
      assert.equal("embedding" in recalled.memories[0], false);
      assert.equal("embedding_profile" in recalled.memories[0], false);

      const updated = store.updateMemory({ id: record.id, content: "Pool max 20 connections" });
      assert.ok(updated && !("embedding" in updated.record));

      const assumption = store.recordAssumption({
        workspace: "leak-ws",
        title: "Vendor limit is 100 rps",
        content: "Vendor quota check",
        owner: "ops",
        reviewDate: "2020-01-01",
      });
      store.setEmbedding(assumption.record.id, vec!, embedder.getProfile());

      const reviewed = store.reviewAssumptions({ workspace: "leak-ws", includeGlobal: false });
      assert.equal("embedding" in reviewed.overdue[0], false);

      const overdueRecalled = store.recallContext({ workspace: "leak-ws", includeGlobal: false });
      assert.equal("embedding" in overdueRecalled.assumptions_needing_review[0], false);

      const confirmed = store.confirmAssumption({ id: assumption.record.id, action: "confirm" });
      assert.ok(confirmed && !("embedding" in confirmed.record));

      const snapshot = store.exportSnapshot("leak-ws");
      assert.ok(snapshot.memories.length >= 2);
      for (const m of snapshot.memories) {
        assert.equal("embedding" in m, false);
        assert.equal("embedding_profile" in m, false);
      }
    } finally {
      store.close();
    }
  });

  it("rejects gibberish semantic queries below threshold and preserves fallback flags", async () => {
    const store = new MindGateStore(tmpDb());
    try {
      const { record } = store.rememberDecision({
        workspace: "thresh-ws",
        category: "architecture",
        title: "Use PostgreSQL",
        content: "Relational store with connection pooling",
        sourceAgent: "test",
      });
      const vec = await embedder.embed(`${record.title} ${record.content}`);
      assert.ok(vec !== null);
      store.setEmbedding(record.id, vec!, embedder.getProfile());

      const gibberishVec = await embedder.embed("zzzzqqqxyxnotfoundtoken");
      assert.ok(gibberishVec !== null);

      const result = store.recallContext({
        query: "zzzzqqqxyxnotfoundtoken",
        workspace: "thresh-ws",
        includeGlobal: false,
        semanticVector: gibberishVec!,
        semanticProfile: embedder.getProfile(),
      });

      assert.equal(result.search.matched, false);
      assert.equal(result.search.fallback, true);
      assert.equal(result.search.semantic, false);
    } finally {
      store.close();
    }
  });

  it("isolates embeddings across profiles and detects records needing reindex", async () => {
    const store = new MindGateStore(tmpDb());
    try {
      const defaultEmbedder = new LocalEmbedder({ profile: "default" });
      const r1 = store.rememberDecision({
        workspace: "profile-ws",
        title: "Use SQLite WAL mode",
        content: "Write-ahead logging enables concurrent readers",
      });
      const vec = await defaultEmbedder.embed(`${r1.record.title} ${r1.record.content}`);
      assert.ok(vec !== null);
      store.setEmbedding(r1.record.id, vec!, "default");

      const r2 = store.rememberDecision({
        workspace: "profile-ws",
        title: "Pending embedding row",
        content: "Created without embedding yet",
      });

      // Default profile sees r2 missing embedding, r1 already indexed
      const needDefault = store.getMemoriesNeedingEmbedding({ profile: "default", workspace: "profile-ws" });
      assert.deepEqual(needDefault.map((r) => r.id), [r2.record.id]);

      // Multilingual profile sees BOTH r1 and r2 needing reindex
      const needMulti = store.getMemoriesNeedingEmbedding({ profile: "multilingual", workspace: "profile-ws" });
      assert.deepEqual(needMulti.map((r) => r.id), [r1.record.id, r2.record.id]);

      // Searching with a multilingual query profile does NOT match a "default"-indexed row
      const mismatchHits = store.hybridSearch({
        queryVector: vec!,
        workspaces: ["profile-ws"],
        workspace: "profile-ws",
        targetStatus: "active",
        limit: 5,
        profile: "multilingual",
      });
      assert.equal(mismatchHits.length, 0);
    } finally {
      store.close();
    }
  });
});
