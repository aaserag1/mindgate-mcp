import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { addDaysIso, MindGateStore, todayIso } from "../src/db/memoryStore.js";
import { getDashboardHtml, startDashboardServer } from "../src/ui/dashboardServer.js";

const tmpDir = path.join(os.tmpdir(), `mindgate-dashboard-test-${Date.now()}`);
const dbPath = path.join(tmpDir, "test-dashboard.db");
let store: MindGateStore;
let dashboard: Awaited<ReturnType<typeof startDashboardServer>>;

before(async () => {
  fs.mkdirSync(tmpDir, { recursive: true });
  store = new MindGateStore(dbPath);
  store.rememberDecision({
    workspace: "ui-test-ws",
    category: "architecture",
    title: "Test Dashboard Memory",
    content: "Content for dashboard test",
  });
  // Use port 0 for dynamic ephemeral port allocation
  dashboard = await startDashboardServer({ port: 0, store });
});

after(async () => {
  if (dashboard) {
    await dashboard.close();
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // cleanup
  }
});

test("dashboard serves HTML root page on 127.0.0.1", async () => {
  const res = await fetch(`${dashboard.url}/`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  const html = await res.text();
  assert.ok(html.includes("MindGate"));
  assert.ok(html.includes("بوابة العقل"));
  assert.ok(html.includes("v1.7.0 Active"));
  assert.ok(html.includes('id="tabGraph"'));
  assert.ok(html.includes('id="view-graph"'));
  assert.ok(html.includes('id="mOwner"'));
  assert.ok(html.includes('id="mReviewDate"'));
  assert.ok(!html.includes("innerHTML"));
  const csp = res.headers.get("content-security-policy") ?? "";
  const nonce = csp.match(/script-src 'nonce-([^']+)'/)?.[1];
  assert.ok(nonce);
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.doesNotMatch(html, /\son(?:click|input|change)=/i);
});

test("dashboard API /api/workspaces lists workspaces", async () => {
  const res = await fetch(`${dashboard.url}/api/workspaces`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as Array<{ workspace: string; memory_count: number }>;
  assert.ok(Array.isArray(data));
  assert.ok(data.some((w) => w.workspace === "ui-test-ws"));
});

test("dashboard API /api/memories creates, searches, and deprecates memory", async () => {
  // 1. POST new memory
  const postRes = await fetch(`${dashboard.url}/api/memories`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({
      workspace: "ui-test-ws",
      category: "decision",
      title: "Created via Dashboard API",
      content: "Detailed rationale from UI",
      tags: ["api", "test"],
    }),
  });
  assert.equal(postRes.status, 201);
  const postData = (await postRes.json()) as { record: { id: number; title: string } };
  const memoryId = postData.record.id;
  assert.ok(memoryId > 0);

  // 2. GET /api/memories
  const getRes = await fetch(`${dashboard.url}/api/memories?workspace=ui-test-ws&q=Dashboard`);
  assert.equal(getRes.status, 200);
  const getData = (await getRes.json()) as { memories: Array<{ id: number }> };
  assert.ok(getData.memories.some((m) => m.id === memoryId));

  // 3. POST deprecate
  const depRes = await fetch(`${dashboard.url}/api/memories/${memoryId}/deprecate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({ reason: "Superseded in UI test" }),
  });
  assert.equal(depRes.status, 200);
  const depData = (await depRes.json()) as { record: { status: string } };
  assert.equal(depData.record.status, "deprecated");

  // 4. DELETE memory
  const delRes = await fetch(`${dashboard.url}/api/memories/${memoryId}`, {
    method: "DELETE",
    headers: { Origin: dashboard.url },
  });
  assert.equal(delRes.status, 200);
});

test("dashboard API /api/preferences round-trips", async () => {
  const postRes = await fetch(`${dashboard.url}/api/preferences`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({
      key: "ui.theme",
      value: "dark",
      category: "ui",
    }),
  });
  assert.equal(postRes.status, 200);

  const getRes = await fetch(`${dashboard.url}/api/preferences`);
  assert.equal(getRes.status, 200);
  const data = (await getRes.json()) as Array<{ key: string; value: string }>;
  assert.ok(data.some((p) => p.key === "ui.theme" && p.value === "dark"));
});

test("dashboard rejects DNS rebinding, cross-origin requests, and non-JSON writes", async () => {
  const reboundStatus = await new Promise<number | undefined>((resolve, reject) => {
    http.get(`${dashboard.url}/api/export`, {
      headers: { Host: `rebind.example:${dashboard.port}` },
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(reboundStatus, 403);

  const exportResponse = await fetch(`${dashboard.url}/api/export`, {
    headers: { Origin: "http://127.0.0.1:1" },
  });
  assert.equal(exportResponse.status, 403);
  assert.equal(exportResponse.headers.get("access-control-allow-origin"), null);

  const writeUrl = `${dashboard.url}/api/preferences`;
  const body = JSON.stringify({ key: "attack", value: "injected" });
  const foreign = await fetch(writeUrl, {
    method: "POST",
    headers: { Origin: "https://attacker.example", "Content-Type": "text/plain" },
    body,
  });
  assert.equal(foreign.status, 403);
  const missingOrigin = await fetch(writeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  assert.equal(missingOrigin.status, 403);
  const nonJson = await fetch(writeUrl, {
    method: "POST",
    headers: { Origin: dashboard.url, "Content-Type": "text/plain" },
    body,
  });
  assert.equal(nonJson.status, 415);
  assert.ok(!store.getUserPreferences().some((p) => p.key === "attack"));
});

test("dashboard renders saved HTML and workspace quotes as literal text", async () => {
  class Element {
    textContent = "";
    children: Element[] = [];
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren(...children: Element[]) { this.children = children; }
    addEventListener() {}
    set innerHTML(_value: string) { throw new Error("Dashboard tried to parse HTML"); }
  }

  const payload = `"'><img src=x onerror="alert(1)">`;
  const nodes = new Map<string, Element>();
  const document = {
    createElement: () => new Element(),
    getElementById(id: string) {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id);
    },
  };
  const fixtures: Record<string, unknown> = {
    "/api/workspaces": [{ workspace: payload, memory_count: 1 }],
    "/api/memories": { memories: [{ id: 1, workspace: payload, content: payload }] },
    "/api/sessions": [{ id: 1, summary: payload }],
    "/api/preferences": [{ key: "test", value: payload }],
    "/api/graph": {
      nodes: [
        {
          id: 1,
          workspace: payload,
          category: "assumption",
          title: payload,
          content: payload,
          status: "active",
          owner: payload,
          review_date: "2025-01-01",
        },
        {
          id: 2,
          workspace: payload,
          category: "decision",
          title: "Superseding " + payload,
          content: payload,
          status: "active",
          supersedes: "1",
        },
      ],
      edges: [{ from: 2, to: 1, type: "supersedes" }],
      overdue_ids: [1],
    },
  };
  const script = getDashboardHtml().match(/<script [^>]+>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  await runInNewContext(
    script + "\nPromise.all([loadWorkspaces(), loadMemories(), loadSessions(), loadPreferences(), loadGraph()])",
    {
      document,
      URLSearchParams,
      fetch: async (url: string) => ({ json: async () => fixtures[url.split("?")[0]] }),
    }
  );

  function textOf(element: Element): string {
    return element.textContent + element.children.map(textOf).join("");
  }
  for (const id of ["wsBar", "memoriesGrid", "sessionsList", "prefList", "graphContainer"]) {
    const node = nodes.get(id);
    assert.ok(node, id);
    assert.ok(textOf(node).includes(payload), id);
  }
  const graphSummary = nodes.get("graphSummary");
  assert.ok(graphSummary);
  assert.ok(textOf(graphSummary).includes("2"));
});

test("dashboard API /api/memories supports assumption creation and validation", async () => {
  const badRes = await fetch(`${dashboard.url}/api/memories`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({
      workspace: "ui-test-ws",
      category: "assumption",
      title: "Bad date assumption",
      content: "Should fail validation",
      review_date: "2026-02-30",
    }),
  });
  assert.equal(badRes.status, 400);

  const okRes = await fetch(`${dashboard.url}/api/memories`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({
      workspace: "ui-test-ws",
      category: "assumption",
      title: "UI assumption record",
      content: "Created directly from UI",
      owner: "ui-team",
      review_date: "2099-01-01",
    }),
  });
  assert.equal(okRes.status, 201);
  const created = (await okRes.json()) as { record: { category: string; owner: string; review_date: string } };
  assert.equal(created.record.category, "assumption");
  assert.equal(created.record.owner, "ui-team");
  assert.equal(created.record.review_date, "2099-01-01");
  assert.equal("embedding" in created.record, false);
});

test("dashboard API /api/memories/:id/update updates records, validates inputs, and returns 404 when missing", async () => {
  const { record } = store.rememberDecision({
    workspace: "update-ws",
    category: "decision",
    title: "Initial title",
    content: "Initial content",
    tags: ["v1"],
  });

  const okRes = await fetch(`${dashboard.url}/api/memories/${record.id}/update`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({
      workspace: "update-ws-2",
      category: "assumption",
      title: "Updated title",
      content: "Updated content with token AKIAIOSFODNN7EXAMPLE",
      tags: ["v2", "edited"],
      status: "active",
      owner: "core-team",
      review_date: "2099-05-01",
    }),
  });
  assert.equal(okRes.status, 200);
  const okData = (await okRes.json()) as {
    status: string;
    redactions: number;
    record: {
      id: number;
      workspace: string;
      category: string;
      title: string;
      content: string;
      tags: string;
      owner: string;
      review_date: string;
    };
  };
  assert.equal(okData.status, "updated");
  assert.equal(okData.redactions, 1);
  assert.equal(okData.record.id, record.id);
  assert.equal(okData.record.workspace, "update-ws-2");
  assert.equal(okData.record.category, "assumption");
  assert.equal(okData.record.title, "Updated title");
  assert.ok(!okData.record.content.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.equal(okData.record.tags, "v2, edited");
  assert.equal(okData.record.owner, "core-team");
  assert.equal(okData.record.review_date, "2099-05-01");
  assert.equal("embedding" in okData.record, false);

  const badDateRes = await fetch(`${dashboard.url}/api/memories/${record.id}/update`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({ review_date: "2026-02-30" }),
  });
  assert.equal(badDateRes.status, 400);

  const badStatusRes = await fetch(`${dashboard.url}/api/memories/${record.id}/update`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({ status: "bogus" }),
  });
  assert.equal(badStatusRes.status, 400);

  const missingRes = await fetch(`${dashboard.url}/api/memories/999999/update`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({ title: "Should not exist" }),
  });
  assert.equal(missingRes.status, 404);
});

test("dashboard API /api/assumptions/:id/resolve confirms, replaces, validates, and returns 404 for non-assumptions", async () => {
  const { record: assumption } = store.recordAssumption({
    workspace: "resolve-ws",
    title: "Rate limit assumption",
    content: "Vendor limit is 100 req/min",
    owner: "ops",
    reviewDate: "2020-01-01",
  });
  const { record: plainDecision } = store.rememberDecision({
    workspace: "resolve-ws",
    category: "decision",
    title: "Plain decision",
    content: "Not an assumption",
  });

  // 1. Confirm (+30 days default)
  const confirmRes = await fetch(`${dashboard.url}/api/assumptions/${assumption.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({ action: "confirm" }),
  });
  assert.equal(confirmRes.status, 200);
  const confirmData = (await confirmRes.json()) as {
    status: string;
    record: { id: number; review_date: string; status: string };
  };
  assert.equal(confirmData.status, "confirmed");
  assert.equal(confirmData.record.id, assumption.id);
  assert.equal(confirmData.record.review_date, addDaysIso(todayIso(), 30));

  // 2. Replace (creates new record & supersedes old)
  const replaceRes = await fetch(`${dashboard.url}/api/assumptions/${assumption.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({
      action: "replace",
      title: "Updated rate limit assumption",
      content: "Vendor raised limit to 500 req/min",
      owner: "platform",
      review_date: "2099-12-31",
    }),
  });
  assert.equal(replaceRes.status, 200);
  const replaceData = (await replaceRes.json()) as {
    status: string;
    record: { id: number; supersedes: string; title: string; owner: string; review_date: string; status: string };
  };
  assert.equal(replaceData.status, "replaced");
  assert.notEqual(replaceData.record.id, assumption.id);
  assert.equal(replaceData.record.supersedes, String(assumption.id));
  assert.equal(replaceData.record.title, "Updated rate limit assumption");
  assert.equal(replaceData.record.owner, "platform");
  assert.equal(replaceData.record.review_date, "2099-12-31");

  const history = store.recallContext({ workspace: "resolve-ws", status: "all", includeGlobal: false });
  const oldRow = history.memories.find((m) => m.id === assumption.id);
  assert.ok(oldRow);
  assert.equal(oldRow.status, "superseded");
  assert.equal(oldRow.superseded_by, replaceData.record.id);

  // 3. Validation errors -> 400
  const badActionRes = await fetch(`${dashboard.url}/api/assumptions/${assumption.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({ action: "invalid" }),
  });
  assert.equal(badActionRes.status, 400);

  const badDateRes = await fetch(`${dashboard.url}/api/assumptions/${assumption.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({ action: "confirm", review_date: "2026-02-30" }),
  });
  assert.equal(badDateRes.status, 400);

  // 4. Non-assumption and missing -> 404
  const nonAssumptionRes = await fetch(`${dashboard.url}/api/assumptions/${plainDecision.id}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({ action: "confirm" }),
  });
  assert.equal(nonAssumptionRes.status, 404);

  const missingRes = await fetch(`${dashboard.url}/api/assumptions/999999/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: dashboard.url },
    body: JSON.stringify({ action: "confirm" }),
  });
  assert.equal(missingRes.status, 404);
});

test("dashboard API /api/graph returns linked nodes, edges, overdue_ids and enforces host/origin checks", async () => {
  const ws = "graph-api-ws";
  const oldDec = store.rememberDecision({
    workspace: ws,
    category: "architecture",
    title: "Old architecture",
    content: "Legacy setup",
  });
  const newDec = store.rememberDecision({
    workspace: ws,
    category: "architecture",
    title: "New architecture",
    content: "Modern setup",
    supersedes: oldDec.record.id,
  });
  const overdue = store.recordAssumption({
    workspace: ws,
    title: "Expired graph assumption",
    content: "Needs review",
    owner: "sec",
    reviewDate: "2020-01-01",
  });

  const graphRes = await fetch(`${dashboard.url}/api/graph?workspace=${ws}`);
  assert.equal(graphRes.status, 200);
  const graph = (await graphRes.json()) as {
    nodes: Array<Record<string, unknown>>;
    edges: Array<{ from: number; to: number; type: string }>;
    overdue_ids: number[];
  };
  assert.equal(graph.nodes.length, 3);
  assert.ok(graph.nodes.every((n) => !("embedding" in n)));
  assert.ok(graph.edges.some((e) => e.from === newDec.record.id && e.to === oldDec.record.id && e.type === "supersedes"));
  assert.ok(graph.overdue_ids.includes(overdue.record.id));

  const limitedRes = await fetch(`${dashboard.url}/api/graph?workspace=${ws}&limit=1`);
  assert.equal(limitedRes.status, 200);
  const limited = (await limitedRes.json()) as { nodes: unknown[] };
  assert.equal(limited.nodes.length, 1);

  const badLimitRes = await fetch(`${dashboard.url}/api/graph?limit=abc`);
  assert.equal(badLimitRes.status, 400);

  const reboundStatus = await new Promise<number | undefined>((resolve, reject) => {
    http.get(`${dashboard.url}/api/graph`, {
      headers: { Host: `rebind.example:${dashboard.port}` },
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(reboundStatus, 403);

  const badOriginRes = await fetch(`${dashboard.url}/api/graph`, {
    headers: { Origin: "http://127.0.0.1:1" },
  });
  assert.equal(badOriginRes.status, 403);

  const crossSiteRes = await fetch(`${dashboard.url}/api/graph`, {
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal(crossSiteRes.status, 403);
});
