/**
 * monitor.js — Servidor HTTP de monitorização do bot Jessy
 * Porta: MONITOR_PORT (default 3001)
 * Rotas: GET / → dashboard HTML | GET /json → dados JSON | GET /health → ok
 */

import http from "http";

import { getDashboardData, pingDatabase } from "./db.js";
import { messageQueue } from "./queue.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

function esc(v) {
  return String(v ?? "—")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtDate(v) {
  if (!v) return "—";
  try {
    const d = v instanceof Date ? v : new Date(v);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleString("pt-PT", {
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit",
    });
  } catch { return "—"; }
}

function fmtUptime(seconds) {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}h ${m}m`
    : m > 0
    ? `${m}m ${sec}s`
    : `${sec}s`;
}

function fmtBytes(n) {
  if (!n) return "—";
  const v = Number(n);
  if (!v) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let val = v;
  while (val >= 1024 && i < units.length - 1) { val /= 1024; i++; }
  return `${val.toFixed(1)} ${units[i]}`;
}

function shortJid(jid) {
  if (!jid) return "—";
  return String(jid).replace(/@s\.whatsapp\.net$/, "").replace(/@.*$/, "");
}

function truncate(str, max = 60) {
  if (!str) return "—";
  const s = String(str);
  return s.length > max ? s.slice(0, max) + "…" : s;
}

// ── HTML Builders ─────────────────────────────────────────────────────────────

function badge(text, color = "#555") {
  return `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;background:${color};color:#fff">${esc(text)}</span>`;
}

function statusBadge(status) {
  const map = {
    open: ["online", "#16a34a"],
    connecting: ["conectando", "#d97706"],
    close: ["offline", "#dc2626"],
    starting: ["a iniciar", "#6366f1"],
  };
  const [label, color] = map[status] || [status, "#64748b"];
  return badge(label, color);
}

function successBadge(val) {
  return val === true || val === "true" || val === 1
    ? badge("OK", "#16a34a")
    : badge("FAIL", "#dc2626");
}

function stat(label, value, sub = "") {
  return `
    <div class="stat">
      <div class="stat-label">${esc(label)}</div>
      <div class="stat-value">${esc(String(value ?? 0))}</div>
      ${sub ? `<div class="stat-sub">${esc(sub)}</div>` : ""}
    </div>`;
}

function table(headers, rows) {
  const ths = headers.map(h => `<th>${esc(h)}</th>`).join("");
  const trs = rows.length
    ? rows.join("")
    : `<tr><td colspan="${headers.length}" class="empty">Sem dados</td></tr>`;
  return `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
}

function card(title, content, wide = false) {
  return `<div class="card${wide ? " wide" : ""}"><h3>${esc(title)}</h3>${content}</div>`;
}

// ── Dashboard HTML ────────────────────────────────────────────────────────────

function renderDashboard(data, runtime) {
  const {
    stats = {},
    recentUsers = [],
    recentDownloads = [],
    recentCommands = [],
    recentAi = [],
    activeCvSessions = [],
    conversations = [],
    contacts = [],
    pendingDownloadRequests = [],
  } = data || {};

  const q = messageQueue.stats();
  const waCon = runtime.connection || "—";

  // ── Cards de estatísticas ──
  const statsHtml = `
    <div class="stats-grid">
      ${stat("Utilizadores", stats.users ?? 0)}
      ${stat("Mensagens", stats.messages ?? 0)}
      ${stat("Downloads", stats.downloads ?? 0)}
      ${stat("Comandos", stats.commands ?? 0)}
      ${stat("Ativos 24h", stats.activeToday ?? 0)}
      ${stat("CVs ativos", stats.activeCvSessions ?? 0)}
      ${stat("IA 24h", stats.aiToday ?? 0)}
      ${stat("Pendentes", stats.pendingDownloads ?? 0)}
      ${stat("Fila ativa", q.active ?? 0)}
      ${stat("Fila espera", q.totalPending ?? 0)}
    </div>`;

  // ── Conversas recentes ──
  const convRows = conversations.map(r => `<tr>
    <td>${esc(truncate(r.title || shortJid(r.chat_jid), 30))}</td>
    <td>${esc(truncate(r.last_message, 45))}</td>
    <td>${badge(r.last_direction === "in" ? "↙ entrada" : "↗ saída", r.last_direction === "in" ? "#0369a1" : "#6d28d9")}</td>
    <td>${esc(r.total_messages ?? 0)}</td>
    <td>${fmtDate(r.last_message_at)}</td>
  </tr>`);

  // ── Contactos ──
  const contactRows = contacts.map(r => `<tr>
    <td>${esc(shortJid(r.jid))}</td>
    <td>${esc(r.name || "—")}</td>
    <td>${esc(r.total_messages ?? 0)}</td>
    <td>${fmtDate(r.last_seen)}</td>
  </tr>`);

  // ── Utilizadores recentes ──
  const userRows = recentUsers.map(r => `<tr>
    <td>${esc(shortJid(r.jid))}</td>
    <td>${esc(r.name || "—")}</td>
    <td>${fmtDate(r.first_seen)}</td>
    <td>${fmtDate(r.last_seen)}</td>
  </tr>`);

  // ── Downloads recentes ──
  const dlRows = recentDownloads.map(r => `<tr>
    <td>${badge(r.type, "#0369a1")}</td>
    <td>${esc(truncate(r.query, 40))}</td>
    <td>${esc(shortJid(r.jid))}</td>
    <td>${fmtDate(r.created_at)}</td>
  </tr>`);

  // ── Comandos recentes ──
  const cmdRows = recentCommands.map(r => `<tr>
    <td><code>${esc(r.command_name)}</code></td>
    <td>${badge(r.source, r.source === "ai" ? "#7c3aed" : "#0f766e")}</td>
    <td>${badge(r.status, r.status === "completed" ? "#16a34a" : r.status === "failed" ? "#dc2626" : "#64748b")}</td>
    <td>${esc(truncate(r.args, 30))}</td>
    <td>${esc(shortJid(r.jid))}</td>
    <td>${fmtDate(r.created_at)}</td>
  </tr>`);

  // ── Interações IA ──
  const aiRows = recentAi.map(r => `<tr>
    <td>${badge(r.provider, "#7c3aed")}</td>
    <td>${esc(truncate(r.model, 30))}</td>
    <td>${successBadge(r.success)}</td>
    <td>${esc(truncate(r.cleaned_output, 50))}</td>
    <td>${esc(shortJid(r.jid))}</td>
    <td>${fmtDate(r.created_at)}</td>
  </tr>`);

  // ── Sessões de CV ativas ──
  const cvRows = activeCvSessions.map(r => `<tr>
    <td>${esc(shortJid(r.jid))}</td>
    <td>${badge(r.template, "#0369a1")}</td>
    <td>${esc(r.step ?? 0)}/13</td>
    <td>${esc(r.last_prompted_field || "—")}</td>
    <td>${fmtDate(r.started_at)}</td>
  </tr>`);

  // ── Downloads pendentes ──
  const pendingRows = pendingDownloadRequests.map(r => `<tr>
    <td>${badge(r.request_kind, "#d97706")}</td>
    <td>${esc(truncate(r.title, 35))}</td>
    <td>${badge(r.status, "#0369a1")}</td>
    <td>${fmtBytes(r.exact_size_bytes)}</td>
    <td>${esc(shortJid(r.jid))}</td>
    <td>${fmtDate(r.updated_at)}</td>
  </tr>`);

  return `<!DOCTYPE html>
<html lang="pt">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Jessy Monitor</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: "Segoe UI", system-ui, sans-serif;
    font-size: 14px;
    background: #0f172a;
    color: #e2e8f0;
    min-height: 100vh;
  }
  a { color: inherit; text-decoration: none; }
  code { font-family: "Consolas", monospace; background: #1e293b; padding: 1px 5px; border-radius: 4px; font-size: 12px; }

  /* ── Header ── */
  .header {
    background: linear-gradient(135deg, #1e3a5f 0%, #0f2b4c 100%);
    border-bottom: 1px solid #1e3a5f;
    padding: 18px 24px;
    display: flex;
    align-items: center;
    gap: 16px;
    flex-wrap: wrap;
  }
  .header-logo { font-size: 22px; font-weight: 800; color: #38bdf8; letter-spacing: -0.5px; }
  .header-meta { font-size: 12px; color: #94a3b8; display: flex; gap: 14px; flex-wrap: wrap; margin-left: auto; }
  .header-meta span { display: flex; align-items: center; gap: 5px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #16a34a; display: inline-block; }
  .dot.off { background: #dc2626; }
  .dot.warn { background: #d97706; }

  /* ── Layout ── */
  .main { max-width: 1440px; margin: 0 auto; padding: 24px 20px 48px; }

  /* ── Stats ── */
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
    gap: 12px;
    margin-bottom: 28px;
  }
  .stat {
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 12px;
    padding: 14px 16px;
  }
  .stat-label { font-size: 11px; color: #64748b; text-transform: uppercase; letter-spacing: .06em; font-weight: 600; }
  .stat-value { font-size: 26px; font-weight: 800; color: #f1f5f9; margin-top: 4px; }
  .stat-sub { font-size: 11px; color: #475569; margin-top: 2px; }

  /* ── Cards ── */
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(420px, 1fr));
    gap: 16px;
  }
  .card {
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 14px;
    padding: 18px;
    overflow: hidden;
  }
  .card.wide { grid-column: 1 / -1; }
  .card h3 {
    font-size: 13px;
    font-weight: 700;
    color: #94a3b8;
    text-transform: uppercase;
    letter-spacing: .07em;
    margin-bottom: 12px;
  }

  /* ── Tables ── */
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  thead tr { border-bottom: 1px solid #334155; }
  th { padding: 8px 10px; text-align: left; color: #64748b; font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; white-space: nowrap; }
  td { padding: 9px 10px; border-bottom: 1px solid #1e3a5f; color: #cbd5e1; vertical-align: top; max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  tbody tr:last-child td { border-bottom: none; }
  tbody tr:hover td { background: rgba(51,65,85,.4); }
  td.empty { color: #475569; text-align: center; padding: 20px; }

  /* ── Refresh bar ── */
  .refresh-bar {
    position: fixed;
    bottom: 0; left: 0; right: 0;
    background: #0f172a;
    border-top: 1px solid #1e293b;
    padding: 8px 20px;
    font-size: 12px;
    color: #475569;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .refresh-bar a { color: #38bdf8; }
  #countdown { color: #94a3b8; }

  @media (max-width: 700px) {
    .grid { grid-template-columns: 1fr; }
    .card.wide { grid-column: auto; }
    .stats-grid { grid-template-columns: repeat(auto-fill, minmax(90px, 1fr)); }
    .header-meta { display: none; }
    td { white-space: normal; }
  }
</style>
</head>
<body>

<div class="header">
  <div class="header-logo">🤖 Jessy Monitor</div>
  <div class="header-meta">
    <span>
      <span class="dot${waCon === "open" ? "" : waCon === "connecting" ? " warn" : " off"}"></span>
      WhatsApp: ${statusBadge(waCon)}
    </span>
    <span>
      <span class="dot${runtime.dbOk ? "" : " off"}"></span>
      DB: <strong>${runtime.dbOk ? "online" : "offline"}</strong>
    </span>
    <span>⏱ Uptime: <strong>${fmtUptime(process.uptime())}</strong></span>
    <span>🕐 ${new Date().toLocaleString("pt-PT")}</span>
  </div>
</div>

<div class="main">
  ${statsHtml}

  <div class="grid">

    ${card("Conversas recentes", table(
      ["Conversa", "Última mensagem", "Dir.", "Total", "Quando"],
      convRows
    ), true)}

    ${card("Contactos", table(
      ["Número", "Nome", "Mensagens", "Última atividade"],
      contactRows
    ))}

    ${card("Utilizadores recentes", table(
      ["Número", "Nome", "Primeiro acesso", "Último acesso"],
      userRows
    ))}

    ${card("Downloads recentes", table(
      ["Tipo", "Consulta", "Utilizador", "Quando"],
      dlRows
    ))}

    ${card("Comandos recentes", table(
      ["Comando", "Origem", "Estado", "Args", "Utilizador", "Quando"],
      cmdRows
    ))}

    ${card("Interações com IA", table(
      ["Provider", "Modelo", "Result.", "Resposta", "Utilizador", "Quando"],
      aiRows
    ))}

    ${activeCvSessions.length > 0 ? card("Sessões de CV ativas", table(
      ["Utilizador", "Template", "Passo", "Campo atual", "Iniciado"],
      cvRows
    )) : ""}

    ${pendingDownloadRequests.length > 0 ? card("Downloads pendentes", table(
      ["Tipo", "Título", "Estado", "Tamanho", "Utilizador", "Atualizado"],
      pendingRows
    )) : ""}

  </div>
</div>

<div class="refresh-bar">
  <span>Jessy Bot — <a href="/json" target="_blank">Ver JSON</a></span>
  <span id="countdown">A actualizar em <strong id="secs">30</strong>s</span>
</div>

<script>
  let secs = 30;
  const el = document.getElementById("secs");
  setInterval(() => {
    secs--;
    if (el) el.textContent = secs;
    if (secs <= 0) location.reload();
  }, 1000);
</script>
</body>
</html>`;
}

// ── HTTP Server ───────────────────────────────────────────────────────────────

export function startMonitorServer(options = {}) {
  const port = parseInt(process.env.MONITOR_PORT || "3001", 10);
  const getRuntime = options.getRuntime || (() => ({}));

  const server = http.createServer(async (req, res) => {
    const url = req.url?.split("?")[0] || "/";

    // Health check
    if (url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", uptime: process.uptime() }));
      return;
    }

    // JSON API
    if (url === "/json") {
      try {
        const [dbOk, data] = await Promise.all([pingDatabase(), getDashboardData()]);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ...data,
          queue: messageQueue.stats(),
          runtime: { ...getRuntime(), uptime: process.uptime(), dbOk },
          generatedAt: new Date().toISOString(),
        }, null, 2));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // Dashboard HTML
    if (url === "/" || url === "/monitor") {
      try {
        const [dbOk, data] = await Promise.all([pingDatabase(), getDashboardData()]);
        const runtime = { ...getRuntime(), dbOk };
        const html = renderDashboard(data, runtime);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<pre style="color:red;padding:20px">Erro no monitor:\n${err.stack}</pre>`);
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  server.on("error", (err) => {
    console.error("[Monitor] Server error:", err.message);
  });

  server.listen(port, "0.0.0.0", () => {
    console.log(`[Monitor] Dashboard em http://localhost:${port}`);
  });

  return server;
}
