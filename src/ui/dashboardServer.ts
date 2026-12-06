/**
 * MindGate Local Web Dashboard Server (v1.7.0)
 *
 * Provides a lightweight, zero-dependency, local-only HTTP dashboard for
 * visually inspecting, searching, editing, deprecating, resolving assumptions,
 * exploring decision/assumption graphs, and compacting project memories.
 *
 * Security: Strictly binds to 127.0.0.1 (loopback interface only). Never
 * listens on external network interfaces.
 */

import { randomBytes } from "node:crypto";
import http from "node:http";
import { MindGateStore, MemoryCategory, MemoryStatus } from "../db/memoryStore.js";
import { embedder, LocalEmbedder, scheduleMemoryEmbedding } from "../embeddings/embedder.js";
import {
  LIMITS,
  optionalCategory,
  optionalLimit,
  optionalMemoryStatus,
  optionalReviewDate,
  optionalString,
  optionalStringArray,
  requiredConfirmAction,
  ToolInputError,
} from "../validation.js";

function parseJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        // 1MB safety cap
        req.destroy();
        reject(new Error("Request body too large."));
      }
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(body);
        if (typeof parsed === "object" && parsed !== null) {
          resolve(parsed as Record<string, unknown>);
        } else {
          resolve({});
        }
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const json = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
  });
  res.end(json);
}

function sendHtml(res: http.ServerResponse): void {
  const nonce = randomBytes(16).toString("base64");
  const html = getDashboardHtml(nonce);
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Content-Security-Policy": [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      "style-src 'unsafe-inline'",
      "connect-src 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'none'",
    ].join("; "),
  });
  res.end(html);
}

export function getDashboardHtml(nonce = randomBytes(16).toString("base64")): string {
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>🧠 MindGate (بوابة العقل) — Dashboard</title>
  <style>
    :root {
      --bg: #0d1117;
      --card-bg: #161b22;
      --border: #30363d;
      --text: #c9d1d9;
      --text-muted: #8b949e;
      --text-heading: #f0f6fc;
      --primary: #58a6ff;
      --primary-hover: #1f6feb;
      --success: #238636;
      --danger: #da3633;
      --warning: #d29922;
      --badge-arch: #8957e5;
      --badge-dec: #1f6feb;
      --badge-bug: #f85149;
      --badge-conv: #3fb950;
      --badge-ctx: #db61a2;
      --font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    }
    [data-theme="light"] {
      --bg: #f6f8fa;
      --card-bg: #ffffff;
      --border: #d0d7de;
      --text: #24292f;
      --text-muted: #57606a;
      --text-heading: #1f2328;
      --primary: #0969da;
      --primary-hover: #0550ae;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background-color: var(--bg);
      color: var(--text);
      font-family: var(--font-family);
      line-height: 1.5;
      padding-bottom: 60px;
    }
    header {
      background-color: var(--card-bg);
      border-bottom: 1px solid var(--border);
      padding: 16px 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      position: sticky;
      top: 0;
      z-index: 100;
    }
    .logo-area { display: flex; align-items: center; gap: 12px; }
    .logo-area h1 { font-size: 1.25rem; color: var(--text-heading); font-weight: 700; }
    .badge {
      display: inline-block;
      font-size: 0.75rem;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 12px;
      border: 1px solid transparent;
    }
    .badge-status { background: #23863622; color: #3fb950; border-color: #23863666; }
    .controls { display: flex; gap: 8px; align-items: center; }
    button, .btn {
      background: var(--card-bg);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 6px 12px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.875rem;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.2s;
    }
    button:hover, .btn:hover { background: var(--border); color: var(--text-heading); }
    button.btn-primary { background: var(--primary); color: #ffffff; border-color: transparent; }
    button.btn-primary:hover { background: var(--primary-hover); }
    button.btn-danger { background: var(--danger); color: #ffffff; border-color: transparent; }
    .container { max-width: 1200px; margin: 24px auto; padding: 0 16px; }
    .nav-tabs { display: flex; gap: 8px; margin-bottom: 20px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
    .tab-btn { background: none; border: none; padding: 8px 16px; border-radius: 6px; color: var(--text-muted); cursor: pointer; font-size: 0.95rem; }
    .tab-btn.active { background: var(--border); color: var(--text-heading); font-weight: 600; }
    .workspace-bar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; align-items: center; }
    .ws-pill { background: var(--card-bg); border: 1px solid var(--border); padding: 4px 12px; border-radius: 16px; cursor: pointer; font-size: 0.85rem; }
    .ws-pill.active { background: var(--primary); color: #fff; border-color: transparent; }
    .search-box { display: flex; gap: 8px; margin-bottom: 20px; }
    .search-box input {
      flex: 1;
      background: var(--card-bg);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 10px 14px;
      border-radius: 6px;
      font-size: 0.95rem;
    }
    .search-box input:focus { outline: none; border-color: var(--primary); }
    .filter-group { display: flex; gap: 8px; }
    .filter-group select {
      background: var(--card-bg);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 8px 12px;
      border-radius: 6px;
      font-size: 0.85rem;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 16px; }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      position: relative;
    }
    .card.superseded { opacity: 0.65; border-style: dashed; }
    .card.deprecated { opacity: 0.5; border-color: var(--danger); }
    .card-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
    .card-title { font-size: 1.05rem; font-weight: 600; color: var(--text-heading); }
    .cat-badge { font-size: 0.75rem; padding: 2px 8px; border-radius: 10px; font-weight: 600; color: #ffffff; }
    .cat-architecture { background: var(--badge-arch); }
    .cat-decision { background: var(--badge-dec); }
    .cat-bugfix { background: var(--badge-bug); }
    .cat-convention { background: var(--badge-conv); }
    .cat-context { background: var(--badge-ctx); }
    .cat-assumption { background: #b45309; }
    .status-badge { font-size: 0.7rem; padding: 2px 6px; border-radius: 8px; }
    .status-active { background: #23863633; color: #3fb950; }
    .status-superseded { background: #d2992233; color: #d29922; }
    .status-deprecated { background: #da363333; color: #f85149; }
    .card-body { font-size: 0.875rem; color: var(--text); white-space: pre-wrap; word-break: break-word; max-height: 180px; overflow-y: auto; }
    .card-footer { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; border-top: 1px solid var(--border); padding-top: 10px; margin-top: auto; font-size: 0.75rem; color: var(--text-muted); }
    .card-actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .action-btn { padding: 4px 8px; font-size: 0.75rem; border-radius: 4px; }
    .action-btn.btn-confirm { background: #23863622; color: #3fb950; border-color: #23863666; }
    .action-btn.btn-confirm:hover { background: var(--success); color: #ffffff; }
    .action-btn.btn-replace { background: #d2992222; color: var(--warning); border-color: #d2992266; }
    .action-btn.btn-replace:hover { background: var(--warning); color: #0d1117; }
    [data-theme="light"] .action-btn.btn-confirm { color: #1a7f37; }
    [data-theme="light"] .action-btn.btn-replace { color: #9a6700; }
    .record-note { font-size: 0.75rem; color: var(--text-muted); }
    .record-note.warning { color: var(--warning); }
    .badge-source { background: #58a6ff22; color: #58a6ff; }
    .badge-preference { background: #23863622; color: #3fb950; }
    [data-theme="light"] .badge-status,
    [data-theme="light"] .badge-preference,
    [data-theme="light"] .status-active { color: #1a7f37; }
    [data-theme="light"] .status-superseded { color: #9a6700; }
    [data-theme="light"] .status-deprecated { color: #cf222e; }
    [data-theme="light"] .badge-source { color: #0969da; }
    .modal-overlay {
      position: fixed; top: 0; left: 0; right: 0; bottom: 0;
      background: rgba(0,0,0,0.7); display: none; justify-content: center; align-items: center; z-index: 1000;
    }
    .modal { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; width: 90%; max-width: 580px; max-height: 90vh; overflow-y: auto; padding: 20px; display: flex; flex-direction: column; gap: 14px; }
    .form-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    @media (max-width: 600px) { .form-row { grid-template-columns: 1fr; } }
    .form-group { display: flex; flex-direction: column; gap: 6px; }
    .form-group label { font-size: 0.85rem; font-weight: 600; color: var(--text-heading); }
    .form-group input, .form-group textarea, .form-group select {
      background: var(--bg); border: 1px solid var(--border); color: var(--text); padding: 8px 10px; border-radius: 6px; font-family: inherit;
    }
    .graph-toolbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; gap: 12px; flex-wrap: wrap; }
    .graph-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .metric-card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; display: flex; flex-direction: column; gap: 4px; }
    .metric-card.alert { border-color: var(--warning); }
    .metric-value { font-size: 1.6rem; font-weight: 700; color: var(--text-heading); }
    .metric-label { font-size: 0.8rem; color: var(--text-muted); }
    .graph-container { display: flex; flex-direction: column; gap: 20px; }
    .graph-section { display: flex; flex-direction: column; gap: 12px; }
    .graph-section-title { font-size: 1rem; font-weight: 600; color: var(--text-heading); display: flex; align-items: center; gap: 8px; }
    .chain-list { display: flex; flex-direction: column; gap: 12px; }
    .chain-card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    .chain-summary { font-size: 0.85rem; color: var(--text-muted); display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .chain-summary-link { color: var(--text-heading); font-weight: 600; }
    .chain-flow { display: flex; flex-wrap: wrap; align-items: stretch; gap: 10px; }
    .chain-arrow { align-self: center; font-size: 0.8rem; font-weight: 600; color: var(--warning); padding: 4px 10px; border-radius: 12px; background: #d299221a; border: 1px solid #d2992244; white-space: nowrap; }
    .graph-nodes-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
    .graph-node-card { background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 8px; min-width: 220px; flex: 1 1 240px; cursor: pointer; text-align: start; transition: border-color 0.15s; }
    .graph-node-card:hover { border-color: var(--primary); }
    .graph-node-card.overdue { border-color: var(--warning); }
    .graph-node-card.superseded { opacity: 0.72; border-style: dashed; }
    .graph-node-card.deprecated { opacity: 0.55; border-color: var(--danger); }
    .graph-inspector { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 16px; display: flex; flex-direction: column; gap: 10px; }
    .inspector-meta { display: flex; flex-wrap: wrap; gap: 8px; font-size: 0.8rem; color: var(--text-muted); align-items: center; }
    .inspector-links { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .empty-state { text-align: center; padding: 60px 20px; color: var(--text-muted); }
  </style>
</head>
<body>
  <header>
    <div class="logo-area">
      <h1>🧠 MindGate (بوابة العقل)</h1>
      <span class="badge badge-status">v1.7.0 Active</span>
      <span class="badge" style="background:#8957e522;color:#d2a8ff;border-color:#8957e566;">Node2Shell Shield Active</span>
    </div>
    <div class="controls">
      <button id="langBtn">🌐 English</button>
      <button id="themeBtn">🌓 Theme</button>
      <button class="btn btn-primary" id="addMemoryBtn">➕ <span id="lblAdd">إضافة قرار / ذكرى</span></button>
      <button id="exportBtn">💾 <span id="lblExport">تصدير Snapshot</span></button>
    </div>
  </header>

  <div class="container">
    <div class="nav-tabs">
      <button class="tab-btn active" id="tabMem">📌 الذكريات والقرارات</button>
      <button class="tab-btn" id="tabSes">🔄 سجل تسليم الجلسات (Handoffs)</button>
      <button class="tab-btn" id="tabPref">⚙️ تفضيلات المطور العامة</button>
      <button class="tab-btn" id="tabGraph">🕸️ خريطة القرارات (Graph)</button>
    </div>

    <!-- TAB 1: MEMORIES -->
    <div id="view-memories">
      <div class="workspace-bar" id="wsBar"></div>

      <div class="search-box">
        <input type="text" id="searchInput" placeholder="ابحث بالكلمات أو المعنى (FTS5 + ONNX)...">
        <div class="filter-group">
          <select id="catFilter">
            <option value="">جميع التصنيفات</option>
            <option value="architecture">معمارية (architecture)</option>
            <option value="decision">قرار (decision)</option>
            <option value="assumption">افتراض (assumption)</option>
            <option value="bugfix">حل مشكلة (bugfix)</option>
            <option value="convention">اتفاقية كود (convention)</option>
            <option value="context">سياق (context)</option>
          </select>
          <select id="statusFilter">
            <option value="active">النشطة فقط (Active)</option>
            <option value="all">الكل (شامل الملغى)</option>
            <option value="superseded">المستبدلة فقط</option>
            <option value="deprecated">المعطلة فقط</option>
          </select>
        </div>
      </div>

      <div class="grid" id="memoriesGrid"></div>
    </div>

    <!-- TAB 2: SESSIONS -->
    <div id="view-sessions" style="display:none;">
      <div style="display:flex; justify-content:space-between; margin-bottom:16px; align-items:center;">
        <h2 id="lblSesTitle" style="font-size:1.1rem; color:var(--text-heading);">سجل جلسات تسليم السياق</h2>
        <button class="btn btn-primary" id="compactBtn">🗜️ ضغط وتلخيص الجلسات القديمة (Compact)</button>
      </div>
      <div id="sessionsList" style="display:flex; flex-direction:column; gap:12px;"></div>
    </div>

    <!-- TAB 3: PREFERENCES -->
    <div id="view-preferences" style="display:none;">
      <div style="display:flex; justify-content:space-between; margin-bottom:16px; align-items:center;">
        <h2 id="lblPrefTitle" style="font-size:1.1rem; color:var(--text-heading);">تفضيلات المطور وقواعد الكود العامة</h2>
        <button class="btn btn-primary" id="addPreferenceBtn">➕ إضافة تفضيل جديد</button>
      </div>
      <div id="prefList" class="grid"></div>
    </div>

    <!-- TAB 4: DECISION & ASSUMPTION GRAPH -->
    <div id="view-graph" style="display:none;">
      <div class="graph-toolbar">
        <h2 id="lblGraphTitle" style="font-size:1.1rem; color:var(--text-heading);">خريطة القرارات والافتراضات (Decision &amp; Assumption Graph)</h2>
        <button id="refreshGraphBtn">🔄 تحديث الخريطة</button>
      </div>
      <div class="graph-metrics" id="graphSummary"></div>
      <div class="graph-container" id="graphContainer"></div>
    </div>
  </div>

  <!-- ADD / EDIT / REPLACE MEMORY MODAL -->
  <div class="modal-overlay" id="memoryModal">
    <div class="modal">
      <h3 id="modalTitle" style="color:var(--text-heading);">إضافة قرار معماري أو سياق جديد</h3>
      <input type="hidden" id="editId">
      <div class="form-row">
        <div class="form-group">
          <label for="mWorkspace">مساحة العمل (Workspace):</label>
          <input type="text" id="mWorkspace" value="global">
        </div>
        <div class="form-group">
          <label for="mCategory">التصنيف:</label>
          <select id="mCategory">
            <option value="architecture">معمارية (architecture)</option>
            <option value="decision" selected>قرار (decision)</option>
            <option value="assumption">افتراض (assumption)</option>
            <option value="bugfix">حل مشكلة (bugfix)</option>
            <option value="convention">اتفاقية كود (convention)</option>
            <option value="context">سياق (context)</option>
          </select>
        </div>
      </div>
      <div class="form-group">
        <label for="mTitle">العنوان:</label>
        <input type="text" id="mTitle" placeholder="مثال: اعتماد نمط Clean Architecture">
      </div>
      <div class="form-group">
        <label for="mContent">المحتوى والشرح:</label>
        <textarea id="mContent" rows="5" placeholder="التفاصيل والقيود والحل المعتمد..."></textarea>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label for="mOwner">المالك (Owner - اختياري):</label>
          <input type="text" id="mOwner" placeholder="مثال: backend-team">
        </div>
        <div class="form-group">
          <label for="mReviewDate">تاريخ المراجعة (YYYY-MM-DD):</label>
          <input type="date" id="mReviewDate" placeholder="YYYY-MM-DD">
        </div>
      </div>
      <div class="form-group">
        <label for="mTags">الوسوم (مفصولة بفاصلة):</label>
        <input type="text" id="mTags" placeholder="api, sqlite, auth">
      </div>
      <div class="form-group" id="supersedesGroup">
        <label for="mSupersedes">يلغي قرار سابق (Supersedes ID - اختياري):</label>
        <input type="number" id="mSupersedes" placeholder="رقم المعرف ID للقرار السابق الذي تم إلغاؤه">
      </div>
      <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
        <button id="cancelMemoryBtn">إلغاء</button>
        <button class="btn btn-primary" id="saveMemoryBtn">حفظ في الذاكرة</button>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    let currentWorkspace = 'all';
    let currentTab = 'memories';
    let modalMode = 'create';
    let isRtl = true;
    let searchTimer = null;

    function element(tag, className = '', text = '') {
      const node = document.createElement(tag);
      node.className = className;
      node.textContent = text;
      return node;
    }

    function button(className, label, onClick) {
      const node = element('button', className, label);
      node.type = 'button';
      node.addEventListener('click', onClick);
      return node;
    }

    function toggleTheme() {
      const isLight = document.body.getAttribute('data-theme') === 'light';
      document.body.setAttribute('data-theme', isLight ? 'dark' : 'light');
    }

    function toggleLang() {
      isRtl = !isRtl;
      document.documentElement.dir = isRtl ? 'rtl' : 'ltr';
      document.documentElement.lang = isRtl ? 'ar' : 'en';
      document.getElementById('langBtn').textContent = isRtl ? '🌐 English' : '🌐 العربية';
      document.getElementById('lblAdd').textContent = isRtl ? 'إضافة قرار / ذكرى' : 'Add Decision / Memory';
      document.getElementById('lblExport').textContent = isRtl ? 'تصدير Snapshot' : 'Export Snapshot';
      document.getElementById('tabMem').textContent = isRtl ? '📌 الذكريات والقرارات' : '📌 Memories & Decisions';
      document.getElementById('tabSes').textContent = isRtl ? '🔄 سجل تسليم الجلسات (Handoffs)' : '🔄 Session Handoffs';
      document.getElementById('tabPref').textContent = isRtl ? '⚙️ تفضيلات المطور العامة' : '⚙️ Preferences';
      document.getElementById('tabGraph').textContent = isRtl ? '🕸️ خريطة القرارات (Graph)' : '🕸️ Decision Graph';
      document.getElementById('refreshGraphBtn').textContent = isRtl ? '🔄 تحديث الخريطة' : '🔄 Refresh Graph';
    }

    function switchTab(tab) {
      currentTab = tab;
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.getElementById('view-memories').style.display = tab === 'memories' ? 'block' : 'none';
      document.getElementById('view-sessions').style.display = tab === 'sessions' ? 'block' : 'none';
      document.getElementById('view-preferences').style.display = tab === 'preferences' ? 'block' : 'none';
      document.getElementById('view-graph').style.display = tab === 'graph' ? 'block' : 'none';
      if (tab === 'memories') { document.getElementById('tabMem').classList.add('active'); loadMemories(); }
      if (tab === 'sessions') { document.getElementById('tabSes').classList.add('active'); loadSessions(); }
      if (tab === 'preferences') { document.getElementById('tabPref').classList.add('active'); loadPreferences(); }
      if (tab === 'graph') { document.getElementById('tabGraph').classList.add('active'); loadGraph(); }
    }

    async function loadWorkspaces() {
      const res = await fetch('/api/workspaces');
      const wsList = await res.json();
      const bar = document.getElementById('wsBar');
      const pill = (workspace, label) => button(
        currentWorkspace === workspace ? 'ws-pill active' : 'ws-pill',
        label,
        () => selectWorkspace(workspace)
      );
      bar.replaceChildren(pill('all', 'الكل (All)'));
      for (const w of wsList) {
        bar.append(pill(w.workspace, w.workspace + ' (' + w.memory_count + ')'));
      }
    }

    function selectWorkspace(ws) {
      currentWorkspace = ws;
      loadWorkspaces();
      if (currentTab === 'graph') loadGraph();
      else if (currentTab === 'sessions') loadSessions();
      else loadMemories();
    }

    async function loadMemories() {
      const q = document.getElementById('searchInput').value;
      const cat = document.getElementById('catFilter').value;
      const status = document.getElementById('statusFilter').value;
      const wsParam = currentWorkspace !== 'all' ? currentWorkspace : '';
      const params = new URLSearchParams({ workspace: wsParam, q, category: cat, status });
      const res = await fetch('/api/memories?' + params.toString());
      const data = await res.json();
      const grid = document.getElementById('memoriesGrid');
      grid.replaceChildren();
      const reviewItems = Array.isArray(data.assumptions_needing_review) ? data.assumptions_needing_review : [];
      const activeItems = Array.isArray(data.memories) ? data.memories : [];
      if (activeItems.length === 0 && reviewItems.length === 0) {
        grid.append(element('div', 'empty-state', 'لا توجد ذكريات تطابق هذا البحث.'));
        return;
      }
      function renderMemoryCard(m, needsReview) {
        const card = element('div', 'card ' + (m.status || 'active'));
        const header = element('div', 'card-header');
        header.append(
          element('span', 'card-title', '#' + m.id + ' ' + (m.title || '')),
          element('span', 'cat-badge cat-' + (m.category || 'decision'), m.category || 'decision')
        );
        const statusDetails = element('div');
        statusDetails.append(element('span', 'status-badge status-' + (m.status || 'active'), m.status || 'active'));
        if (needsReview) {
          statusDetails.append(element('div', 'record-note warning', '⚠️ افتراض منتهي الصلاحية ويحتاج إلى مراجعة قبل الاعتماد عليه'));
        }
        if (m.owner || m.review_date) {
          const metaParts = [];
          if (m.owner) metaParts.push('المالك: ' + m.owner);
          if (m.review_date) metaParts.push('تاريخ المراجعة: ' + m.review_date);
          statusDetails.append(element('div', 'record-note', metaParts.join(' • ')));
        }
        if (m.supersedes) {
          statusDetails.append(element('div', 'record-note warning', '⚡ يستبدل القرار #' + m.supersedes));
        }
        if (m.superseded_by) {
          statusDetails.append(element('div', 'record-note', 'تم استبداله بالقرار #' + m.superseded_by));
        }
        const actions = element('div', 'card-actions');
        actions.append(button('action-btn', 'تعديل', () => openEditModal(m)));
        if (m.category === 'assumption' && m.status === 'active') {
          actions.append(
            button('action-btn btn-confirm', 'تأكيد (+30 يوم)', () => confirmAssumptionMem(m.id)),
            button('action-btn btn-replace', 'استبدال', () => openReplaceModal(m))
          );
        }
        actions.append(
          button('action-btn', 'تعطيل', () => deprecateMem(m.id)),
          button('action-btn btn-danger', 'حذف', () => deleteMem(m.id))
        );
        const footer = element('div', 'card-footer');
        footer.append(element('div', '', (m.workspace || '') + ' • ' + (m.created_at || '')), actions);
        card.append(header, statusDetails, element('div', 'card-body', m.content || ''), footer);
        grid.append(card);
      }
      for (const m of reviewItems) {
        renderMemoryCard(m, true);
      }
      for (const m of activeItems) {
        renderMemoryCard(m, false);
      }
    }

    function debounceSearch() {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(loadMemories, 300);
    }

    async function confirmAssumptionMem(id) {
      const res = await fetch('/api/assumptions/' + id + '/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'confirm', source_agent: 'mindgate-ui' })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.error || 'تعذر تأكيد الافتراض.');
        return;
      }
      loadMemories();
      if (currentTab === 'graph') loadGraph();
    }

    async function deleteMem(id) {
      if (!confirm('هل أنت متأكد من حذف الذكرى #' + id + '؟')) return;
      await fetch('/api/memories/' + id, { method: 'DELETE' });
      loadMemories();
      loadWorkspaces();
      if (currentTab === 'graph') loadGraph();
    }

    async function deprecateMem(id) {
      const reason = prompt('سبب التعطيل (اختياري):');
      if (reason === null) return;
      await fetch('/api/memories/' + id + '/deprecate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason })
      });
      loadMemories();
      if (currentTab === 'graph') loadGraph();
    }

    function setModalMode(mode) {
      modalMode = mode;
      document.getElementById('mWorkspace').disabled = mode === 'replace';
      document.getElementById('mCategory').disabled = mode === 'replace';
      document.getElementById('mTags').disabled = mode === 'replace';
      document.getElementById('supersedesGroup').style.display = mode === 'create' ? 'flex' : 'none';
    }

    function openNewModal() {
      setModalMode('create');
      document.getElementById('editId').value = '';
      document.getElementById('modalTitle').textContent = 'إضافة قرار معماري أو سياق جديد';
      document.getElementById('saveMemoryBtn').textContent = 'حفظ في الذاكرة';
      document.getElementById('mWorkspace').value = currentWorkspace !== 'all' ? currentWorkspace : 'global';
      document.getElementById('mCategory').value = 'decision';
      document.getElementById('mTitle').value = '';
      document.getElementById('mContent').value = '';
      document.getElementById('mTags').value = '';
      document.getElementById('mOwner').value = '';
      document.getElementById('mReviewDate').value = '';
      document.getElementById('mSupersedes').value = '';
      document.getElementById('memoryModal').style.display = 'flex';
    }

    function openEditModal(m) {
      setModalMode('edit');
      document.getElementById('editId').value = String(m.id || '');
      document.getElementById('modalTitle').textContent = 'تعديل السجل #' + m.id;
      document.getElementById('saveMemoryBtn').textContent = 'حفظ التعديلات';
      document.getElementById('mWorkspace').value = m.workspace || 'global';
      document.getElementById('mCategory').value = m.category || 'decision';
      document.getElementById('mTitle').value = m.title || '';
      document.getElementById('mContent').value = m.content || '';
      document.getElementById('mTags').value = m.tags || '';
      document.getElementById('mOwner').value = m.owner || '';
      document.getElementById('mReviewDate').value = m.review_date || '';
      document.getElementById('mSupersedes').value = m.supersedes || '';
      document.getElementById('memoryModal').style.display = 'flex';
    }

    function openReplaceModal(m) {
      setModalMode('replace');
      document.getElementById('editId').value = String(m.id || '');
      document.getElementById('modalTitle').textContent = 'استبدال الافتراض #' + m.id + ' (يُحفظ القديم كـ superseded)';
      document.getElementById('saveMemoryBtn').textContent = 'اعتماد الاستبدال';
      document.getElementById('mWorkspace').value = m.workspace || 'global';
      document.getElementById('mCategory').value = 'assumption';
      document.getElementById('mTitle').value = m.title || '';
      document.getElementById('mContent').value = m.content || '';
      document.getElementById('mTags').value = m.tags || '';
      document.getElementById('mOwner').value = m.owner || '';
      document.getElementById('mReviewDate').value = '';
      document.getElementById('mSupersedes').value = String(m.id || '');
      document.getElementById('memoryModal').style.display = 'flex';
    }

    function closeModal(id) { document.getElementById(id).style.display = 'none'; }

    async function saveMemory() {
      const editId = document.getElementById('editId').value.trim();
      const workspace = document.getElementById('mWorkspace').value.trim() || 'global';
      const category = document.getElementById('mCategory').value;
      const title = document.getElementById('mTitle').value.trim();
      const content = document.getElementById('mContent').value.trim();
      const tags = document.getElementById('mTags').value.split(',').map(t => t.trim()).filter(Boolean);
      const owner = document.getElementById('mOwner').value.trim();
      const reviewDate = document.getElementById('mReviewDate').value.trim();
      const supersedesRaw = document.getElementById('mSupersedes').value;
      const supersedes = supersedesRaw ? Number(supersedesRaw) : undefined;

      if (!title || !content) { alert('العنوان والمحتوى حقول إلزامية.'); return; }

      let url = '/api/memories';
      let bodyPayload;
      if (modalMode === 'replace' && editId) {
        url = '/api/assumptions/' + editId + '/resolve';
        bodyPayload = {
          action: 'replace',
          title,
          content,
          owner,
          review_date: reviewDate || undefined,
          source_agent: 'mindgate-ui'
        };
      } else if (editId) {
        url = '/api/memories/' + editId + '/update';
        bodyPayload = {
          workspace,
          category,
          title,
          content,
          tags,
          owner,
          review_date: reviewDate || undefined,
          source_agent: 'mindgate-ui'
        };
      } else {
        bodyPayload = {
          workspace,
          category,
          title,
          content,
          tags,
          supersedes,
          owner: owner || undefined,
          review_date: reviewDate || undefined,
          source_agent: 'mindgate-ui'
        };
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload)
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.error || 'حدث خطأ أثناء الحفظ.');
        return;
      }
      closeModal('memoryModal');
      loadMemories();
      loadWorkspaces();
      if (currentTab === 'graph') loadGraph();
    }

    async function loadSessions() {
      const wsParam = currentWorkspace !== 'all' ? currentWorkspace : '';
      const res = await fetch('/api/sessions?' + new URLSearchParams({ workspace: wsParam }));
      const sessions = await res.json();
      const list = document.getElementById('sessionsList');
      list.replaceChildren();
      if (!sessions || sessions.length === 0) {
        list.append(element('div', 'empty-state', 'لا توجد جلسات مسجلة بعد.'));
        return;
      }
      for (const s of sessions) {
        const card = element('div', 'card');
        const header = element('div', 'card-header');
        header.append(
          element('span', 'card-title', 'جلسة #' + s.id + ' (' + s.workspace + ')'),
          element('span', 'badge badge-source', s.source_agent)
        );
        card.append(header, element('div', 'card-body', s.summary));
        if (s.active_files) {
          const note = element('div', 'record-note', 'ملفات نشطة: ');
          note.append(element('code', '', s.active_files));
          card.append(note);
        }
        card.append(element('div', 'card-footer', s.created_at));
        list.append(card);
      }
    }

    async function compactSessions() {
      const ws = currentWorkspace !== 'all' ? currentWorkspace : prompt('أدخل اسم الـ Workspace المراد ضغط جلساته:');
      if (!ws) return;
      const res = await fetch('/api/sessions/compact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: ws, max_sessions_to_keep: 5 })
      });
      const data = await res.json();
      alert(data.message);
      loadSessions();
    }

    async function loadPreferences() {
      const res = await fetch('/api/preferences');
      const prefs = await res.json();
      const list = document.getElementById('prefList');
      list.replaceChildren();
      for (const p of prefs) {
        const card = element('div', 'card');
        const header = element('div', 'card-header');
        header.append(
          element('span', 'card-title', p.key),
          element('span', 'badge badge-preference', p.category)
        );
        card.append(
          header,
          element('div', 'card-body', p.value),
          element('div', 'card-footer', 'محدث: ' + p.updated_at)
        );
        list.append(card);
      }
    }

    async function addPreference() {
      const key = prompt('اسم التفضيل:')?.trim();
      if (!key) return;
      const value = prompt('قيمة التفضيل:')?.trim();
      if (!value) return;
      const res = await fetch('/api/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value })
      });
      if (res.ok) loadPreferences();
    }

    async function loadGraph() {
      const wsParam = currentWorkspace !== 'all' ? currentWorkspace : '';
      const params = new URLSearchParams({ workspace: wsParam });
      const res = await fetch('/api/graph?' + params.toString());
      const data = await res.json();
      const nodes = Array.isArray(data.nodes) ? data.nodes : [];
      const edges = Array.isArray(data.edges) ? data.edges : [];
      const overdueSet = new Set(Array.isArray(data.overdue_ids) ? data.overdue_ids : []);

      const summaryEl = document.getElementById('graphSummary');
      const containerEl = document.getElementById('graphContainer');

      function metricCard(label, value, isAlert) {
        const card = element('div', isAlert ? 'metric-card alert' : 'metric-card');
        card.append(
          element('div', 'metric-value', String(value)),
          element('div', 'metric-label', label)
        );
        return card;
      }

      summaryEl.replaceChildren(
        metricCard('العقد (Nodes)', nodes.length, false),
        metricCard('روابط الاستبدال (Links)', edges.length, false),
        metricCard('تنبيهات التأخير (Overdue Alerts)', overdueSet.size, overdueSet.size > 0)
      );

      containerEl.replaceChildren();
      if (nodes.length === 0) {
        containerEl.append(element('div', 'empty-state', 'لا توجد عقد أو قرارات في هذه المساحة لعرضها في الخريطة.'));
        return;
      }

      const nodeMap = new Map();
      for (const n of nodes) {
        if (n && n.id !== undefined) nodeMap.set(n.id, n);
      }

      const inspector = element('div', 'graph-inspector');
      inspector.append(element('div', 'record-note', 'انقر على أي بطاقة عقدة في الخريطة لمعاينة التفاصيل الكاملة أو تنفيذ الإجراءات.'));

      function inspectNode(n) {
        if (!n) return;
        const isOverdue = overdueSet.has(n.id);
        const head = element('div', 'card-header');
        head.append(
          element('span', 'card-title', '#' + n.id + ' ' + (n.title || '')),
          element('span', 'cat-badge cat-' + (n.category || 'decision'), n.category || 'decision')
        );
        const meta = element('div', 'inspector-meta');
        meta.append(element('span', 'status-badge status-' + (n.status || 'active'), n.status || 'active'));
        if (isOverdue) meta.append(element('span', 'record-note warning', '⚠️ افتراض متأخر عن المراجعة'));
        if (n.workspace) meta.append(element('span', '', 'مساحة العمل: ' + n.workspace));
        if (n.owner) meta.append(element('span', '', 'المالك: ' + n.owner));
        if (n.review_date) meta.append(element('span', '', 'المراجعة: ' + n.review_date));
        if (n.tags) meta.append(element('span', '', 'الوسوم: ' + n.tags));
        if (n.source_agent) meta.append(element('span', 'badge badge-source', n.source_agent));

        const body = element('div', 'card-body', n.content || '');
        const linksRow = element('div', 'inspector-links');
        if (n.supersedes) {
          for (const rawId of String(n.supersedes).split(',')) {
            const targetId = Number(rawId.trim());
            const targetNode = nodeMap.get(targetId);
            if (targetNode) {
              linksRow.append(button('action-btn', '⚡ يستبدل #' + targetNode.id + ' ' + (targetNode.title || ''), () => inspectNode(targetNode)));
            }
          }
        }
        if (n.superseded_by) {
          const replacement = nodeMap.get(n.superseded_by);
          if (replacement) {
            linksRow.append(button('action-btn', '↪ استُبدل بـ #' + replacement.id + ' ' + (replacement.title || ''), () => inspectNode(replacement)));
          }
        }

        const actions = element('div', 'card-actions');
        actions.append(button('action-btn', 'تعديل', () => openEditModal(n)));
        if (n.category === 'assumption' && n.status === 'active') {
          actions.append(
            button('action-btn btn-confirm', 'تأكيد (+30 يوم)', () => confirmAssumptionMem(n.id)),
            button('action-btn btn-replace', 'استبدال', () => openReplaceModal(n))
          );
        }
        actions.append(
          button('action-btn', 'فتح في تبويب الذكريات', () => {
            const searchEl = document.getElementById('searchInput');
            if (searchEl) searchEl.value = n.title || '';
            const statusEl = document.getElementById('statusFilter');
            if (statusEl) statusEl.value = 'all';
            switchTab('memories');
          })
        );

        inspector.replaceChildren(head, meta, body);
        if (linksRow.children.length > 0) inspector.append(linksRow);
        inspector.append(actions);
        if (typeof inspector.scrollIntoView === 'function') {
          inspector.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }

      function buildNodeCard(n) {
        const isOverdue = overdueSet.has(n.id);
        const cardClass = 'graph-node-card ' + (n.status || 'active') + (isOverdue ? ' overdue' : '');
        const card = element('div', cardClass);
        const head = element('div', 'card-header');
        head.append(
          element('span', 'card-title', '#' + (n.id ?? '') + ' ' + (n.title || '')),
          element('span', 'cat-badge cat-' + (n.category || 'decision'), n.category || 'decision')
        );
        const meta = element('div', 'inspector-meta');
        meta.append(element('span', 'status-badge status-' + (n.status || 'active'), n.status || 'active'));
        if (isOverdue) {
          meta.append(element('span', 'record-note warning', '⚠️ متأخر'));
        }
        const preview = element('div', 'record-note', n.content || '');
        const footParts = [];
        if (n.workspace) footParts.push(n.workspace);
        if (n.owner) footParts.push(n.owner);
        if (n.review_date) footParts.push(n.review_date);
        const foot = element('div', 'record-note', footParts.join(' • '));
        card.append(head, meta, preview, foot);
        card.addEventListener('click', () => inspectNode(n));
        return card;
      }

      const outMap = new Map();
      const inSet = new Set();
      const linkedIds = new Set();
      for (const e of edges) {
        linkedIds.add(e.from);
        linkedIds.add(e.to);
        inSet.add(e.to);
        if (!outMap.has(e.from)) outMap.set(e.from, []);
        outMap.get(e.from).push(e.to);
      }

      const chains = [];
      const visitedEdges = new Set();
      function buildChainsFrom(startId) {
        const stack = [[startId]];
        while (stack.length > 0 && chains.length < 200) {
          const path = stack.pop();
          const tail = path[path.length - 1];
          const nexts = outMap.get(tail) || [];
          let extended = false;
          for (let i = nexts.length - 1; i >= 0; i--) {
            const nextId = nexts[i];
            const edgeKey = tail + '->' + nextId;
            if (!path.includes(nextId)) {
              visitedEdges.add(edgeKey);
              stack.push([...path, nextId]);
              extended = true;
            } else if (!visitedEdges.has(edgeKey)) {
              visitedEdges.add(edgeKey);
              chains.push([...path, nextId]);
              extended = true;
            }
          }
          if (!extended && path.length > 1) {
            chains.push(path);
          }
        }
      }

      for (const head of outMap.keys()) {
        if (!inSet.has(head)) buildChainsFrom(head);
      }
      for (const e of edges) {
        if (!visitedEdges.has(e.from + '->' + e.to)) {
          buildChainsFrom(e.from);
        }
      }

      const overdueNodes = nodes.filter(n => overdueSet.has(n.id));
      if (overdueNodes.length > 0) {
        const overdueSection = element('div', 'graph-section');
        overdueSection.append(element('div', 'graph-section-title', '⚠️ افتراضات متأخرة تحتاج إلى مراجعة (' + overdueNodes.length + ')'));
        const overdueGrid = element('div', 'graph-nodes-grid');
        for (const n of overdueNodes) {
          const card = buildNodeCard(n);
          if (n.category === 'assumption' && n.status === 'active') {
            const quickRow = element('div', 'card-actions');
            const confirmBtn = button('action-btn btn-confirm', 'تأكيد (+30 يوم)', (ev) => {
              if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
              confirmAssumptionMem(n.id);
            });
            const replaceBtn = button('action-btn btn-replace', 'استبدال', (ev) => {
              if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
              openReplaceModal(n);
            });
            quickRow.append(confirmBtn, replaceBtn);
            card.append(quickRow);
          }
          overdueGrid.append(card);
        }
        overdueSection.append(overdueGrid);
        containerEl.append(overdueSection);
      }

      if (chains.length > 0) {
        const chainsSection = element('div', 'graph-section');
        chainsSection.append(element('div', 'graph-section-title', '⚡ سلاسل الاستبدال والقرارات المرتبطة (' + chains.length + ')'));
        const chainList = element('div', 'chain-list');
        for (const path of chains) {
          const chainCard = element('div', 'chain-card');
          const summary = element('div', 'chain-summary');
          const flow = element('div', 'chain-flow');
          for (let i = 0; i < path.length; i++) {
            const nodeId = path[i];
            const nodeObj = nodeMap.get(nodeId) || { id: nodeId, title: '#' + nodeId };
            const labelText = '#' + nodeObj.id + ' ' + (nodeObj.title || '');
            summary.append(element('span', 'chain-summary-link', labelText));
            flow.append(buildNodeCard(nodeObj));
            if (i < path.length - 1) {
              summary.append(element('span', '', ' ⚡ يستبدل '));
              flow.append(element('span', 'chain-arrow', '⚡ يستبدل'));
            }
          }
          chainCard.append(summary, flow);
          chainList.append(chainCard);
        }
        chainsSection.append(chainList);
        containerEl.append(chainsSection);
      }

      const standaloneNodes = nodes.filter(n => !linkedIds.has(n.id));
      if (standaloneNodes.length > 0) {
        const standaloneSection = element('div', 'graph-section');
        standaloneSection.append(element('div', 'graph-section-title', '📌 عقد مستقلة (' + standaloneNodes.length + ')'));
        const standaloneGrid = element('div', 'graph-nodes-grid');
        for (const n of standaloneNodes) {
          standaloneGrid.append(buildNodeCard(n));
        }
        standaloneSection.append(standaloneGrid);
        containerEl.append(standaloneSection);
      }

      containerEl.append(inspector);
    }

    function exportSnapshot() {
      const wsParam = currentWorkspace !== 'all' ? currentWorkspace : '';
      window.open('/api/export?' + new URLSearchParams({ workspace: wsParam }), '_blank', 'noopener');
    }

    document.getElementById('langBtn').addEventListener('click', toggleLang);
    document.getElementById('themeBtn').addEventListener('click', toggleTheme);
    document.getElementById('addMemoryBtn').addEventListener('click', openNewModal);
    document.getElementById('exportBtn').addEventListener('click', exportSnapshot);
    document.getElementById('tabMem').addEventListener('click', () => switchTab('memories'));
    document.getElementById('tabSes').addEventListener('click', () => switchTab('sessions'));
    document.getElementById('tabPref').addEventListener('click', () => switchTab('preferences'));
    document.getElementById('tabGraph').addEventListener('click', () => switchTab('graph'));
    document.getElementById('refreshGraphBtn').addEventListener('click', loadGraph);
    document.getElementById('searchInput').addEventListener('input', debounceSearch);
    document.getElementById('catFilter').addEventListener('change', loadMemories);
    document.getElementById('statusFilter').addEventListener('change', loadMemories);
    document.getElementById('compactBtn').addEventListener('click', compactSessions);
    document.getElementById('addPreferenceBtn').addEventListener('click', addPreference);
    document.getElementById('cancelMemoryBtn').addEventListener('click', () => closeModal('memoryModal'));
    document.getElementById('saveMemoryBtn').addEventListener('click', saveMemory);
    document.getElementById('memoryModal').addEventListener('click', (e) => {
      if (e.target === document.getElementById('memoryModal')) closeModal('memoryModal');
    });

    // Init
    loadWorkspaces();
    loadMemories();
  </script>
</body>
</html>`;
}

export function startDashboardServer(options: {
  port?: number;
  store?: MindGateStore;
} = {}): Promise<{
  server: http.Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}> {
  const store = options.store || new MindGateStore();
  const desiredPort = options.port ?? 4242;

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

        const address = server.address();
        const port = typeof address === "object" && address ? address.port : desiredPort;
        const host = req.headers.host;
        // DNS rebinding can reach loopback with an attacker-controlled Host.
        if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
          sendJson(res, 403, { error: "Invalid dashboard host." });
          return;
        }

        const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
        const pathname = parsedUrl.pathname || "/";
        const method = req.method || "GET";
        const origin = req.headers.origin;
        const expectedOrigin = `http://${host}`;
        const fetchSite = req.headers["sec-fetch-site"];
        const writesData = method === "POST" || method === "DELETE";
        if (
          (origin !== undefined && origin !== expectedOrigin) ||
          (writesData && origin !== expectedOrigin) ||
          (pathname.startsWith("/api/") && (fetchSite === "cross-site" || fetchSite === "same-site"))
        ) {
          sendJson(res, 403, { error: "Dashboard API requests must come from the dashboard origin." });
          return;
        }
        if (method === "POST" && req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
          sendJson(res, 415, { error: "Expected Content-Type: application/json." });
          return;
        }

        // 1. Dashboard UI
        if (pathname === "/" && method === "GET") {
          sendHtml(res);
          return;
        }

        // 2. Workspaces
        if (pathname === "/api/workspaces" && method === "GET") {
          const workspaces = store.listWorkspaces();
          sendJson(res, 200, workspaces);
          return;
        }

        // 3. Memories API
        if (pathname === "/api/memories" && method === "GET") {
          const workspace = parsedUrl.searchParams.get("workspace") || undefined;
          const query = parsedUrl.searchParams.get("q") || undefined;
          const category = (parsedUrl.searchParams.get("category") as MemoryCategory) || undefined;
          const status = (parsedUrl.searchParams.get("status") as MemoryStatus | "all") || "all";
          let semanticVector: Float32Array | undefined;
          if (query && query.trim().length > 0 && LocalEmbedder.isAvailable()) {
            try {
              semanticVector = (await embedder.embed(query.trim())) ?? undefined;
            } catch {
              // graceful degradation to FTS5 only
            }
          }
          const result = store.recallContext({
            workspace,
            query,
            category,
            status,
            includeGlobal: !workspace || workspace === "global",
            limit: 50,
            semanticVector,
            semanticProfile: semanticVector ? embedder.getProfile() : undefined,
          });
          sendJson(res, 200, result);
          return;
        }

        if (pathname === "/api/memories" && method === "POST") {
          const body = await parseJsonBody(req);
          const category = typeof body.category === "string" ? (body.category as MemoryCategory) : undefined;
          const workspace = typeof body.workspace === "string" ? body.workspace : undefined;
          const title = String(body.title || "");
          const content = String(body.content || "");
          const tags = Array.isArray(body.tags) ? body.tags.map(String) : undefined;
          const sourceAgent = typeof body.source_agent === "string" ? body.source_agent : "mindgate-ui";

          if (category === "assumption") {
            const reviewDate = optionalReviewDate(body.review_date);
            const { record, redactions } = store.recordAssumption({
              workspace,
              title,
              content,
              tags,
              sourceAgent,
              owner: typeof body.owner === "string" ? body.owner : undefined,
              reviewDate,
            });
            scheduleMemoryEmbedding(store, record);
            sendJson(res, 201, { status: "created", record, redactions });
            return;
          }

          const { record, redactions } = store.rememberDecision({
            workspace,
            category,
            title,
            content,
            tags,
            sourceAgent,
            supersedes: typeof body.supersedes === "number" ? body.supersedes : undefined,
          });
          scheduleMemoryEmbedding(store, record);
          sendJson(res, 201, { status: "created", record, redactions });
          return;
        }

        // 4. Memory by ID (update, deprecate, delete) & Assumption resolve
        const updateMatch = pathname.match(/^\/api\/memories\/(\d+)\/update$/);
        if (updateMatch && method === "POST") {
          const id = parseInt(updateMatch[1], 10);
          const body = await parseJsonBody(req);
          const workspace = optionalString(body.workspace, "workspace", LIMITS.workspaceMax);
          const category = optionalCategory(body.category);
          const title = optionalString(body.title, "title", LIMITS.titleMax);
          const content = optionalString(body.content, "content", LIMITS.contentMax);
          const tags = optionalStringArray(body.tags, "tags", LIMITS.tagsMax, LIMITS.tagMax);
          const status = optionalMemoryStatus(body.status);
          const owner = optionalString(body.owner, "owner", LIMITS.ownerMax);
          const reviewDate = body.review_date === null
            ? null
            : optionalReviewDate(body.review_date);
          const sourceAgent = optionalString(body.source_agent, "source_agent", LIMITS.sourceAgentMax);

          const result = store.updateMemory({
            id,
            workspace,
            category,
            title,
            content,
            tags,
            status,
            owner,
            reviewDate,
            sourceAgent,
          });
          if (!result) {
            sendJson(res, 404, { error: "Memory not found." });
            return;
          }
          scheduleMemoryEmbedding(store, result.record);
          sendJson(res, 200, {
            status: "updated",
            record: result.record,
            redactions: result.redactions,
          });
          return;
        }

        const resolveAssumptionMatch = pathname.match(/^\/api\/assumptions\/(\d+)\/resolve$/);
        if (resolveAssumptionMatch && method === "POST") {
          const id = parseInt(resolveAssumptionMatch[1], 10);
          const body = await parseJsonBody(req);
          const action = requiredConfirmAction(body.action);
          const reviewDate = optionalReviewDate(body.review_date);
          const title = optionalString(body.title, "title", LIMITS.titleMax);
          const content = optionalString(body.content, "content", LIMITS.contentMax);
          const owner = optionalString(body.owner, "owner", LIMITS.ownerMax);
          const sourceAgent = optionalString(body.source_agent, "source_agent", LIMITS.sourceAgentMax);

          const result = store.confirmAssumption({
            id,
            action,
            reviewDate,
            title,
            content,
            owner,
            sourceAgent,
          });
          if (!result) {
            sendJson(res, 404, { error: "Assumption not found." });
            return;
          }
          if (result.action === "replaced") {
            scheduleMemoryEmbedding(store, result.record);
          }
          sendJson(res, 200, {
            status: result.action,
            record: result.record,
            redactions: result.redactions,
          });
          return;
        }

        const deprecateMatch = pathname.match(/^\/api\/memories\/(\d+)\/deprecate$/);
        if (deprecateMatch && method === "POST") {
          const id = parseInt(deprecateMatch[1], 10);
          const body = await parseJsonBody(req);
          const reason = typeof body.reason === "string" ? body.reason : undefined;
          const record = store.deprecateMemory(id, reason);
          if (record) {
            sendJson(res, 200, { status: "deprecated", record });
          } else {
            sendJson(res, 404, { error: "Memory not found." });
          }
          return;
        }

        const memoryIdMatch = pathname.match(/^\/api\/memories\/(\d+)$/);
        if (memoryIdMatch && method === "DELETE") {
          const id = parseInt(memoryIdMatch[1], 10);
          const deleted = store.deleteMemory(id);
          sendJson(res, deleted ? 200 : 404, { deleted, id });
          return;
        }

        // 5. Sessions API
        if (pathname === "/api/sessions" && method === "GET") {
          const workspace = parsedUrl.searchParams.get("workspace") || undefined;
          const sessions = store.getSessions({ workspace, limit: 30 });
          sendJson(res, 200, sessions);
          return;
        }

        if (pathname === "/api/sessions/compact" && method === "POST") {
          const body = await parseJsonBody(req);
          const workspace = typeof body.workspace === "string" ? body.workspace : undefined;
          const maxKeep = typeof body.max_sessions_to_keep === "number" ? body.max_sessions_to_keep : 5;
          const result = store.compactMemories({ workspace, maxSessionsToKeep: maxKeep });
          sendJson(res, 200, result);
          return;
        }

        // 6. Preferences API
        if (pathname === "/api/preferences" && method === "GET") {
          const prefs = store.getUserPreferences();
          sendJson(res, 200, prefs);
          return;
        }

        if (pathname === "/api/preferences" && method === "POST") {
          const body = await parseJsonBody(req);
          const { record, redactions } = store.setUserPreference(
            String(body.key || ""),
            String(body.value || ""),
            typeof body.category === "string" ? body.category : "coding-style"
          );
          sendJson(res, 200, { status: "saved", record, redactions });
          return;
        }

        // 7. Export Snapshot
        if (pathname === "/api/export" && method === "GET") {
          const workspace = parsedUrl.searchParams.get("workspace") || undefined;
          const snapshot = store.exportSnapshot(workspace);
          const json = JSON.stringify(snapshot, null, 2);
          const filename = `mindgate-snapshot-${workspace || "all"}-${Date.now()}.json`;
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="${filename}"`,
            "Content-Length": Buffer.byteLength(json),
          });
          res.end(json);
          return;
        }

        // 8. Decision & Assumption Relationship Graph
        if (pathname === "/api/graph" && method === "GET") {
          const workspace = parsedUrl.searchParams.get("workspace") || undefined;
          const limitRaw = parsedUrl.searchParams.get("limit");
          let limit: number | undefined;
          if (limitRaw !== null && limitRaw !== "") {
            const parsedNum = /^\d+$/.test(limitRaw) ? Number(limitRaw) : Number.NaN;
            limit = optionalLimit(parsedNum, "limit", 300);
          }
          const graph = store.getRelationshipGraph({ workspace, limit });
          sendJson(res, 200, graph);
          return;
        }

        sendJson(res, 404, { error: "Not Found" });
      } catch (err: unknown) {
        if (err instanceof ToolInputError) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        const errorMsg = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { error: errorMsg });
      }
    });

    server.on("error", reject);

    // Strictly bind to 127.0.0.1 for maximum local security
    server.listen(desiredPort, "127.0.0.1", () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : desiredPort;
      const dashboardUrl = `http://127.0.0.1:${actualPort}`;
      resolve({
        server,
        port: actualPort,
        url: dashboardUrl,
        close: () =>
          new Promise((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}
