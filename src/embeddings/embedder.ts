/**
 * MindGate Local Embedder — Zero-network semantic embeddings (v1.6.1)
 *
 * Supports dual profiles:
 * 1. Default: all-MiniLM-L6-v2 (INT8 ONNX, ~23 MB, 384-dim)
 *    Loaded from ~/.mindgate/models/default (on-demand) or bundled model directory
 * 2. Multilingual: paraphrase-multilingual-MiniLM-L12-v2 (INT8 ONNX, ~118 MB, 384-dim)
 *    Downloaded on-demand via `mindgate-mcp download-model --multilingual`
 *
 * Uses @huggingface/tokenizers for robust WordPiece & Unigram subword tokenization
 * with native Arabic text normalization for cross-lingual (Arabic <-> English) search.
 * 100% offline during MCP runtime; zero cloud inference calls.
 */

import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Tokenizer } from "@huggingface/tokenizers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_MODEL_DIR = path.join(__dirname, "model");
export const DEFAULT_MODEL_DIR = path.join(os.homedir(), ".mindgate", "models", "default");
export const MULTILINGUAL_MODEL_DIR = path.join(os.homedir(), ".mindgate", "models", "multilingual");

// Backward compatibility export
export const MODEL_DIR = BUNDLED_MODEL_DIR;

export const VECTOR_DIM = 384;

/**
 * Minimum cosine similarity for semantic matches in hybridSearch().
 * Unrelated/gibberish queries typically score <= 0.22; valid semantic and
 * pure Arabic<->English cross-lingual matches typically score >= 0.38.
 */
export const DEFAULT_SEMANTIC_THRESHOLD = 0.28;

const MAX_SEQ_LEN = 128;

// ─── Arabic Text Normalization ───────────────────────────────────────────────

/**
 * Normalizes Arabic text for cross-lingual semantic embedding:
 * - Strips Tashkeel (harakat / diacritics) and Tatweel
 * - Normalizes Alef forms (أ, إ, آ, ٱ -> ا)
 * - Normalizes Yaa forms (ى -> ي)
 */
export function normalizeArabic(text: string): string {
  if (!text) return "";
  return text
    // remove diacritics: fatha, damma, kasra, sukun, shadda, tanween, dagger alef, tatweel
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    // unify alef variants to bare alef
    .replace(/[أإآٱ]/g, "ا")
    // unify alif maqsura to yaa
    .replace(/ى/g, "ي")
    .trim();
}

// ─── Types (inlined to avoid loading onnxruntime at module evaluation time) ──

interface OrtSession {
  readonly inputNames?: readonly string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
}
interface OrtTensor {
  data: Float32Array | BigInt64Array;
  dims: number[];
}
type OrtInference = {
  InferenceSession: {
    create(modelPath: string, opts?: object): Promise<OrtSession>;
  };
  Tensor: new (
    type: string,
    data: Float32Array | BigInt64Array,
    dims: number[]
  ) => OrtTensor;
};

// ─── Mean Pooling (average over non-padding token embeddings) ─────────────────

function meanPool(
  tokenEmbeddings: Float32Array,
  attentionMask: BigInt64Array,
  seqLen: number,
  dim: number
): Float32Array {
  const result = new Float32Array(dim);
  let count = 0;
  for (let t = 0; t < seqLen; t++) {
    if (Number(attentionMask[t]) === 0) continue;
    count++;
    for (let d = 0; d < dim; d++) {
      result[d] += tokenEmbeddings[t * dim + d];
    }
  }
  if (count > 0) {
    for (let d = 0; d < dim; d++) result[d] /= count;
  }
  return result;
}

// ─── Normalize to unit sphere (for cosine similarity via dot product) ─────────

function normalize(vec: Float32Array): Float32Array {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm) as Float32Array;
}

// ─── Cosine similarity ────────────────────────────────────────────────────────

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot; // Both are already unit-normalized
}

// ─── Embedder class ───────────────────────────────────────────────────────────

export type EmbeddingProfile = "default" | "multilingual";

function isProfileDirReady(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, "model.onnx")) &&
    fs.existsSync(path.join(dir, "tokenizer.json"))
  );
}

/**
 * Returns true if the default profile model files exist in either
 * the user download directory (~/.mindgate/models/default) or the bundled directory.
 */
export function isDefaultAvailable(): boolean {
  return isProfileDirReady(DEFAULT_MODEL_DIR) || isProfileDirReady(BUNDLED_MODEL_DIR);
}

function resolveProfileDirectory(profile: EmbeddingProfile): string {
  if (profile === "multilingual") {
    return MULTILINGUAL_MODEL_DIR;
  }
  return isProfileDirReady(DEFAULT_MODEL_DIR) ? DEFAULT_MODEL_DIR : BUNDLED_MODEL_DIR;
}

export class LocalEmbedder {
  private session: OrtSession | null = null;
  private tokenizer: Tokenizer | null = null;
  private ort: OrtInference | null = null;
  private ready = false;
  private initPromise: Promise<void> | null = null;
  private activeProfile: EmbeddingProfile = "default";
  private readonly forcedProfile?: EmbeddingProfile;

  constructor(options: { profile?: EmbeddingProfile } = {}) {
    this.forcedProfile = options.profile;
  }

  /**
   * Determine active embedding profile based on config and available files.
   * Priority:
   * 1. Environment variable MINDGATE_EMBEDDING_PROFILE or MINDGATE_MODEL
   *    (e.g. "default"/"bundled"/"en" or "multilingual"/"multi")
   * 2. Multilingual model if present on disk (~/.mindgate/models/multilingual)
   * 3. Bundled default model (all-MiniLM-L6-v2)
   */
  static getActiveProfile(): EmbeddingProfile {
    const forced = (
      process.env.MINDGATE_EMBEDDING_PROFILE ||
      process.env.MINDGATE_MODEL ||
      ""
    )
      .trim()
      .toLowerCase();

    if (forced === "default" || forced === "bundled" || forced === "en") {
      if (LocalEmbedder.isDefaultAvailable()) return "default";
      if (LocalEmbedder.isMultilingualAvailable()) return "multilingual";
      return "default";
    }
    if (forced === "multilingual" || forced === "multi") {
      if (LocalEmbedder.isMultilingualAvailable()) return "multilingual";
      return "default";
    }
    if (LocalEmbedder.isMultilingualAvailable()) {
      return "multilingual";
    }
    return "default";
  }

  /** Returns true if the default model files exist in DEFAULT_MODEL_DIR or BUNDLED_MODEL_DIR */
  static isDefaultAvailable(): boolean {
    return isDefaultAvailable();
  }

  /** Returns true if the default/bundled model files exist on disk */
  static isBundledAvailable(): boolean {
    return isDefaultAvailable();
  }

  /** Returns true if the multilingual model files exist on disk */
  static isMultilingualAvailable(): boolean {
    return isProfileDirReady(MULTILINGUAL_MODEL_DIR);
  }

  /** Returns true if any embedding model (or a requested profile) is available */
  static isAvailable(profile?: EmbeddingProfile): boolean {
    if (profile === "default") {
      return LocalEmbedder.isDefaultAvailable();
    }
    if (profile === "multilingual") {
      return LocalEmbedder.isMultilingualAvailable();
    }
    if (profile) {
      return false;
    }
    return LocalEmbedder.isMultilingualAvailable() || LocalEmbedder.isDefaultAvailable();
  }

  /** Returns the storage directories inspected for embedding profiles */
  static getProfileStorageDirs(): {
    defaultUserDir: string;
    bundledDir: string;
    multilingualUserDir: string;
  } {
    return {
      defaultUserDir: DEFAULT_MODEL_DIR,
      bundledDir: BUNDLED_MODEL_DIR,
      multilingualUserDir: MULTILINGUAL_MODEL_DIR,
    };
  }

  /** Get model file paths for a given profile */
  static getModelPaths(profile: EmbeddingProfile): { modelPath: string; tokenizerPath: string; configPath?: string } {
    if (profile !== "default" && profile !== "multilingual") {
      throw new Error(`Unsupported embedding profile: ${String(profile)}`);
    }
    const dir = resolveProfileDirectory(profile);
    return {
      modelPath: path.join(dir, "model.onnx"),
      tokenizerPath: path.join(dir, "tokenizer.json"),
      configPath: path.join(dir, "tokenizer_config.json"),
    };
  }

  /** Lazy-init: loads model only on first embed() call */
  async init(): Promise<void> {
    if (this.ready) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._load();
    return this.initPromise;
  }

  private async _load(): Promise<void> {
    const requestedProfile = this.forcedProfile ?? LocalEmbedder.getActiveProfile();
    let resolvedProfile = requestedProfile;
    if (!LocalEmbedder.isAvailable(resolvedProfile)) {
      const fallback: EmbeddingProfile = resolvedProfile === "multilingual" ? "default" : "multilingual";
      if (!LocalEmbedder.isAvailable(fallback)) {
        throw new Error("[MindGate Embedder] Model files not found. Run: mindgate-mcp download-model");
      }
      resolvedProfile = fallback;
    }

    const paths = LocalEmbedder.getModelPaths(resolvedProfile);

    // Dynamic import keeps onnxruntime out of the main module graph when not used
    this.ort = (await import("onnxruntime-node")) as unknown as OrtInference;
    this.session = await this.ort.InferenceSession.create(paths.modelPath, {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
    });

    const tokenizerRaw = JSON.parse(fs.readFileSync(paths.tokenizerPath, "utf8"));
    const configRaw =
      paths.configPath && fs.existsSync(paths.configPath)
        ? JSON.parse(fs.readFileSync(paths.configPath, "utf8"))
        : undefined;

    this.tokenizer = new Tokenizer(tokenizerRaw, configRaw);
    this.activeProfile = resolvedProfile;
    this.ready = true;
  }

  /**
   * Embed a text into a 384-dim unit-normalized float32 vector.
   * Returns null if the embedder is not available or text is empty (graceful degradation).
   */
  async embed(text: string): Promise<Float32Array | null> {
    if (!LocalEmbedder.isAvailable(this.forcedProfile)) return null;
    try {
      await this.init();
    } catch {
      return null;
    }
    if (!this.session || !this.tokenizer || !this.ort) return null;

    const cleanText = normalizeArabic(text);
    if (!cleanText) return null;

    const encoded = this.tokenizer.encode(cleanText);
    if (!encoded.ids || encoded.ids.length === 0) return null;

    // Truncate long sequences while preserving the closing [SEP] / </s> token.
    let tokenIds: number[] = encoded.ids.map(Number);
    let attentionMask: number[] = encoded.attention_mask
      ? encoded.attention_mask.map(Number)
      : new Array<number>(tokenIds.length).fill(1);

    if (tokenIds.length > MAX_SEQ_LEN) {
      const endTokenId = tokenIds[tokenIds.length - 1];
      const endMask = attentionMask[attentionMask.length - 1] ?? 1;
      tokenIds = [...tokenIds.slice(0, MAX_SEQ_LEN - 1), endTokenId];
      attentionMask = [...attentionMask.slice(0, MAX_SEQ_LEN - 1), endMask];
    }

    const seqLen = tokenIds.length;
    const inputIdsBig = BigInt64Array.from(tokenIds.map((id) => BigInt(id)));
    const attMaskBig = BigInt64Array.from(attentionMask.map((m) => BigInt(m)));

    const feeds: Record<string, OrtTensor> = {
      input_ids: new this.ort.Tensor("int64", inputIdsBig, [1, seqLen]),
      attention_mask: new this.ort.Tensor("int64", attMaskBig, [1, seqLen]),
    };
    const inputNames = this.session.inputNames;
    if (!inputNames || inputNames.includes("token_type_ids")) {
      const tokenTypeIds = new BigInt64Array(seqLen);
      feeds.token_type_ids = new this.ort.Tensor("int64", tokenTypeIds, [1, seqLen]);
    }

    const output = await this.session.run(feeds);

    // last_hidden_state shape: [1, seqLen, 384]
    const hiddenState = output["last_hidden_state"] ?? output[Object.keys(output)[0]];
    const tokenEmbeddings = hiddenState.data as Float32Array;

    const pooled = meanPool(tokenEmbeddings, attMaskBig, seqLen, VECTOR_DIM);
    return normalize(pooled);
  }

  /** Returns current active embedding profile */
  getProfile(): EmbeddingProfile {
    return this.ready ? this.activeProfile : (this.forcedProfile ?? LocalEmbedder.getActiveProfile());
  }

  /** Serialize a float32 vector to a Buffer for SQLite BLOB storage */
  static serialize(vec: Float32Array): Buffer {
    return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
  }

  /** Deserialize a Buffer from SQLite back to float32 vector */
  static deserialize(buf: Buffer): Float32Array {
    return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  }
}

interface ModelFileSpec {
  name: string;
  url: string;
  minBytes: number;
}

interface ModelProfileDownloadConfig {
  dir: string;
  files: readonly ModelFileSpec[];
}

export interface DownloadModelOptions {
  /** Override target download directory (defaults to profile directory). */
  targetDir?: string;
  /** Override fetch implementation (defaults to globalThis.fetch). */
  fetchFn?: typeof fetch;
}

function buildProfileDownloadConfig(
  dir: string,
  baseUrl: string,
  modelMinBytes: number
): ModelProfileDownloadConfig {
  return {
    dir,
    files: [
      { name: "tokenizer_config.json", url: `${baseUrl}/tokenizer_config.json`, minBytes: 100 },
      { name: "tokenizer.json", url: `${baseUrl}/tokenizer.json`, minBytes: 100_000 },
      { name: "model.onnx", url: `${baseUrl}/onnx/model_quantized.onnx`, minBytes: modelMinBytes },
    ],
  };
}

const MODEL_DOWNLOAD_CONFIGS: Record<EmbeddingProfile, ModelProfileDownloadConfig> = {
  default: buildProfileDownloadConfig(
    DEFAULT_MODEL_DIR,
    "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main",
    10_000_000
  ),
  multilingual: buildProfileDownloadConfig(
    MULTILINGUAL_MODEL_DIR,
    "https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/resolve/main",
    50_000_000
  ),
};

async function downloadModelFiles(
  files: readonly ModelFileSpec[],
  targetDir: string,
  onProgress?: (msg: string) => void,
  fetchFn: typeof fetch = globalThis.fetch
): Promise<void> {
  const { pipeline } = await import("node:stream/promises");
  const { Readable } = await import("node:stream");

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  }

  for (const file of files) {
    const dest = path.join(targetDir, file.name);
    if (fs.existsSync(dest) && fs.statSync(dest).size >= file.minBytes) {
      onProgress?.(`[MindGate] Already downloaded: ${file.name}`);
      continue;
    }
    onProgress?.(`[MindGate] Downloading ${file.name}...`);
    const res = await fetchFn(file.url, {
      headers: { "Accept-Encoding": "identity" },
    });
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download ${file.name}: HTTP ${res.status}`);
    }
    const tmpDest = `${dest}.tmp-${process.pid}-${Date.now()}`;
    try {
      const fileStream = fs.createWriteStream(tmpDest, { mode: 0o600 });
      // @ts-expect-error Node stream from Web stream
      await pipeline(Readable.fromWeb(res.body), fileStream);
      const writtenSize = fs.statSync(tmpDest).size;
      if (writtenSize < file.minBytes) {
        throw new Error(
          `Downloaded ${file.name} appears truncated (${writtenSize} bytes < expected ${file.minBytes}).`
        );
      }
      fs.renameSync(tmpDest, dest);
      onProgress?.(`[MindGate] Successfully saved: ${file.name}`);
    } catch (err) {
      try {
        if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
      } catch {
        // best effort temp cleanup
      }
      throw err;
    }
  }
}

/**
 * Downloads the ONNX model and tokenizer files for the requested profile
 * (`"default"` or `"multilingual"`) via atomic temp-file writes.
 */
export async function downloadModel(
  profile: EmbeddingProfile,
  onProgress?: (msg: string) => void,
  options?: DownloadModelOptions
): Promise<void> {
  if (!Object.hasOwn(MODEL_DOWNLOAD_CONFIGS, profile)) {
    throw new Error(`Unsupported embedding profile: ${String(profile)}`);
  }
  const config = MODEL_DOWNLOAD_CONFIGS[profile];
  const targetDir = options?.targetDir ?? config.dir;
  await downloadModelFiles(config.files, targetDir, onProgress, options?.fetchFn);
}

/**
 * Downloads the high-accuracy multilingual model (paraphrase-multilingual-MiniLM-L12-v2, INT8)
 * for cross-lingual (Arabic <-> English) semantic retrieval.
 * Stored locally in ~/.mindgate/models/multilingual/ via atomic temp-file writes.
 */
export async function downloadMultilingualModel(
  onProgress?: (msg: string) => void
): Promise<void> {
  return downloadModel("multilingual", onProgress);
}

export interface EmbeddingTarget {
  setEmbedding(memoryId: number, vector: Float32Array, profile?: EmbeddingProfile): void;
}

/** Build normalized embedding text from a memory record's title, content, and tags. */
export function formatMemoryForEmbedding(record: {
  title: string;
  content: string;
  tags?: string;
}): string {
  return [record.title, record.content, record.tags].filter(Boolean).join(" ");
}

// Singleton instance shared across the process
export const embedder = new LocalEmbedder();

/**
 * Best-effort non-blocking background embedding for newly created or updated memories.
 */
export function scheduleMemoryEmbedding(
  target: EmbeddingTarget,
  record: { id: number; title: string; content: string; tags?: string }
): void {
  if (!LocalEmbedder.isAvailable()) return;
  embedder
    .embed(formatMemoryForEmbedding(record))
    .then((vec) => {
      if (vec) target.setEmbedding(record.id, vec, embedder.getProfile());
    })
    .catch(() => {
      /* graceful degradation */
    });
}
