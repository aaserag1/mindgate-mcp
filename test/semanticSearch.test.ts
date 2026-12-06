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
import {
  LocalEmbedder,
  cosineSimilarity,
  embedder,
  VECTOR_DIM,
  normalizeArabic,
  BUNDLED_MODEL_DIR,
  DEFAULT_MODEL_DIR,
  MULTILINGUAL_MODEL_DIR,
  MODEL_DIR,
  isDefaultAvailable,
  downloadModel,
  downloadMultilingualModel,
  type EmbeddingProfile,
} from "../src/embeddings/embedder.js";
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

describe("On-Demand Model Directories, Paths & Download Handling", () => {
  it("resolves DEFAULT_MODEL_DIR, MULTILINGUAL_MODEL_DIR, and getProfileStorageDirs() properly", () => {
    assert.equal(DEFAULT_MODEL_DIR, path.join(os.homedir(), ".mindgate", "models", "default"));
    assert.equal(MULTILINGUAL_MODEL_DIR, path.join(os.homedir(), ".mindgate", "models", "multilingual"));
    assert.equal(MODEL_DIR, BUNDLED_MODEL_DIR);

    assert.deepEqual(LocalEmbedder.getProfileStorageDirs(), {
      defaultUserDir: DEFAULT_MODEL_DIR,
      bundledDir: BUNDLED_MODEL_DIR,
      multilingualUserDir: MULTILINGUAL_MODEL_DIR,
    });
  });

  it("keeps isDefaultAvailable(), LocalEmbedder.isDefaultAvailable(), and isBundledAvailable() aligned", () => {
    const defaultAvail = isDefaultAvailable();
    assert.equal(typeof defaultAvail, "boolean");
    assert.equal(LocalEmbedder.isDefaultAvailable(), defaultAvail);
    assert.equal(LocalEmbedder.isBundledAvailable(), defaultAvail);
    assert.equal(LocalEmbedder.isAvailable("default"), defaultAvail);
    assert.equal(LocalEmbedder.isAvailable("unknown" as EmbeddingProfile), false);
  });

  it("LocalEmbedder.getModelPaths resolves default and multilingual cleanly and rejects invalid profile", () => {
    const defaultPaths = LocalEmbedder.getModelPaths("default");
    const hasUserDefault =
      fs.existsSync(path.join(DEFAULT_MODEL_DIR, "model.onnx")) &&
      fs.existsSync(path.join(DEFAULT_MODEL_DIR, "tokenizer.json"));
    const expectedDefaultDir = hasUserDefault ? DEFAULT_MODEL_DIR : BUNDLED_MODEL_DIR;

    assert.equal(defaultPaths.modelPath, path.join(expectedDefaultDir, "model.onnx"));
    assert.equal(defaultPaths.tokenizerPath, path.join(expectedDefaultDir, "tokenizer.json"));
    assert.equal(defaultPaths.configPath, path.join(expectedDefaultDir, "tokenizer_config.json"));

    const multiPaths = LocalEmbedder.getModelPaths("multilingual");
    assert.equal(multiPaths.modelPath, path.join(MULTILINGUAL_MODEL_DIR, "model.onnx"));
    assert.equal(multiPaths.tokenizerPath, path.join(MULTILINGUAL_MODEL_DIR, "tokenizer.json"));
    assert.equal(multiPaths.configPath, path.join(MULTILINGUAL_MODEL_DIR, "tokenizer_config.json"));

    assert.throws(
      () => LocalEmbedder.getModelPaths("invalid" as EmbeddingProfile),
      /Unsupported embedding profile/
    );
  });

  it("downloadModel rejects unsupported profile safely without network calls", async () => {
    let fetchCalled = false;
    const guardFetch = (async () => {
      fetchCalled = true;
      return new Response("ok");
    }) as typeof fetch;

    await assert.rejects(
      () => downloadModel("invalid" as EmbeddingProfile, undefined, { fetchFn: guardFetch }),
      /Unsupported embedding profile/
    );
    await assert.rejects(
      () => downloadModel("__proto__" as EmbeddingProfile, undefined, { fetchFn: guardFetch }),
      /Unsupported embedding profile/
    );
    assert.equal(fetchCalled, false);
  });

  it("downloadModel rejects HTTP error responses cleanly without leaving temp files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindgate-dl-http-"));
    try {
      const seenUrls: string[] = [];
      const seenHeaders: Array<Record<string, string>> = [];
      await assert.rejects(
        () =>
          downloadModel("default", undefined, {
            targetDir: tmpDir,
            fetchFn: (async (input, init) => {
              seenUrls.push(String(input));
              seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
              return new Response("Not Found", { status: 404 });
            }) as typeof fetch,
          }),
        /HTTP 404/
      );
      assert.equal(
        seenUrls[0],
        "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/tokenizer_config.json"
      );
      assert.equal(seenHeaders[0]["Accept-Encoding"], "identity");
      assert.deepEqual(fs.readdirSync(tmpDir), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("downloadModel rejects empty or null HTTP response bodies and cleans up temp files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindgate-dl-empty-"));
    try {
      await assert.rejects(
        () =>
          downloadModel("default", undefined, {
            targetDir: tmpDir,
            fetchFn: (async () =>
              new Response(
                new ReadableStream({
                  start(controller) {
                    controller.close();
                  },
                }),
                { status: 200 }
              )) as typeof fetch,
          }),
        /appears truncated \(0 bytes < expected 100\)/
      );
      assert.deepEqual(fs.readdirSync(tmpDir), []);

      await assert.rejects(
        () =>
          downloadModel("default", undefined, {
            targetDir: tmpDir,
            fetchFn: (async () => ({ ok: true, status: 200, body: null }) as unknown as Response) as typeof fetch,
          }),
        /HTTP 200/
      );
      assert.deepEqual(fs.readdirSync(tmpDir), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("downloadModel uses profile-specific URLs and minBytes thresholds for default vs multilingual", async () => {
    const tmpDirDefault = fs.mkdtempSync(path.join(os.tmpdir(), "mindgate-dl-def-"));
    const tmpDirMulti = fs.mkdtempSync(path.join(os.tmpdir(), "mindgate-dl-multi-"));
    try {
      for (const dir of [tmpDirDefault, tmpDirMulti]) {
        fs.writeFileSync(path.join(dir, "tokenizer_config.json"), "x".repeat(120));
        fs.writeFileSync(path.join(dir, "tokenizer.json"), "y".repeat(100_050));
      }

      const defaultUrls: string[] = [];
      await assert.rejects(
        () =>
          downloadModel("default", undefined, {
            targetDir: tmpDirDefault,
            fetchFn: (async (input) => {
              defaultUrls.push(String(input));
              return new Response("tiny-model-bytes", { status: 200 });
            }) as typeof fetch,
          }),
        /model\.onnx appears truncated \(\d+ bytes < expected 10000000\)/
      );
      assert.deepEqual(defaultUrls, [
        "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/onnx/model_quantized.onnx",
      ]);
      assert.equal(fs.existsSync(path.join(tmpDirDefault, "model.onnx")), false);
      assert.deepEqual(
        fs.readdirSync(tmpDirDefault).filter((f) => f.includes(".tmp-")),
        []
      );

      const multiUrls: string[] = [];
      await assert.rejects(
        () =>
          downloadModel("multilingual", undefined, {
            targetDir: tmpDirMulti,
            fetchFn: (async (input) => {
              multiUrls.push(String(input));
              return new Response("tiny-model-bytes", { status: 200 });
            }) as typeof fetch,
          }),
        /model\.onnx appears truncated \(\d+ bytes < expected 50000000\)/
      );
      assert.deepEqual(multiUrls, [
        "https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/resolve/main/onnx/model_quantized.onnx",
      ]);
      assert.equal(fs.existsSync(path.join(tmpDirMulti, "model.onnx")), false);
      assert.deepEqual(
        fs.readdirSync(tmpDirMulti).filter((f) => f.includes(".tmp-")),
        []
      );
    } finally {
      fs.rmSync(tmpDirDefault, { recursive: true, force: true });
      fs.rmSync(tmpDirMulti, { recursive: true, force: true });
    }
  });

  it("downloadModel saves downloaded files atomically and skips already-valid files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindgate-dl-ok-"));
    const originalFetch = globalThis.fetch;
    try {
      // Pre-create valid-sized sparse files for tokenizer.json and model.onnx to avoid large allocations
      const tokFd = fs.openSync(path.join(tmpDir, "tokenizer.json"), "w");
      fs.ftruncateSync(tokFd, 100_000);
      fs.closeSync(tokFd);

      const onnxFd = fs.openSync(path.join(tmpDir, "model.onnx"), "w");
      fs.ftruncateSync(onnxFd, 10_000_000);
      fs.closeSync(onnxFd);

      const progress: string[] = [];
      let fetchCount = 0;
      const payload = JSON.stringify({ model_max_length: 128, do_lower_case: true, pad: "x".repeat(80) });

      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        fetchCount++;
        assert.equal((init?.headers as Record<string, string>)?.["Accept-Encoding"], "identity");
        return new Response(payload, { status: 200 });
      }) as typeof fetch;

      await downloadModel("default", (msg) => progress.push(msg), { targetDir: tmpDir });
      assert.equal(fetchCount, 1);
      assert.equal(fs.readFileSync(path.join(tmpDir, "tokenizer_config.json"), "utf8"), payload);
      assert.ok(progress.some((m) => m.includes("Successfully saved: tokenizer_config.json")));
      assert.ok(progress.some((m) => m.includes("Already downloaded: tokenizer.json")));
      assert.ok(progress.some((m) => m.includes("Already downloaded: model.onnx")));
      assert.equal(typeof downloadMultilingualModel, "function");
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
