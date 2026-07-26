import fs from "fs";
import path from "path";
import { downloadMediaMessage } from "@whiskeysockets/baileys";
import {
  closeDownloadRequest,
  createDownloadRequest,
  logCommand,
  logDownload,
  updateDownloadRequest,
  upsertUser,
} from "./db.js";

const API = process.env.FLASK_API_URL || "http://localhost:5000";
const AUTO_SEND_BYTES = 50 * 1024 * 1024;
const VIDEO_CONFIRM_BYTES = 100 * 1024 * 1024; // vídeo acima disto pede confirmação

function inferUserJid(msg) {
  return msg?.key?.participant || msg?.key?.remoteJid || null;
}

async function getUserIdForAudit(msg) {
  const userJid = inferUserJid(msg);
  if (!userJid) return null;
  return upsertUser(userJid, msg?.pushName || null);
}

async function auditCommand(msg, commandName, status, metadata = {}) {
  const userId = await getUserIdForAudit(msg);
  if (!userId) return;
  await logCommand(userId, commandName, {
    chatJid: msg?.key?.remoteJid || null,
    source: metadata.source || "manual",
    args: metadata.args || "",
    status,
    metadata,
  });
}

async function auditDownload(msg, type, query, metadata = {}) {
  const userId = await getUserIdForAudit(msg);
  if (!userId) return;
  await logDownload(userId, type, query, {
    chatJid: msg?.key?.remoteJid || null,
    metadata,
  });
}

async function flaskJSON(route, body) {
  const res = await fetch(`${API}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function flaskFile(route, body) {
  const res = await fetch(`${API}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const contentType = res.headers.get("content-type") || "";
  const disposition = res.headers.get("content-disposition") || "";
  const match = disposition.match(/filename="?([^"]+)"?/);
  const filename = match ? match[1] : "file";
  return { buffer, contentType, filename };
}

async function flaskUpload(route, fileBuffer, originalName, extraFields = {}) {
  const fd = new globalThis.FormData();
  fd.append("file", new globalThis.Blob([fileBuffer]), originalName);
  for (const [k, v] of Object.entries(extraFields)) {
    fd.append(k, v);
  }

  const res = await fetch(`${API}${route}`, { method: "POST", body: fd });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const contentType = res.headers.get("content-type") || "";
  const disposition = res.headers.get("content-disposition") || "";
  const match = disposition.match(/filename="?([^"]+)"?/);
  const filename = match ? match[1] : originalName;
  return { buffer, contentType, filename };
}

async function flaskUploadMulti(route, files) {
  const fd = new globalThis.FormData();
  for (const file of files) {
    fd.append("files[]", new globalThis.Blob([file.buffer]), file.name);
  }
  const res = await fetch(`${API}${route}`, { method: "POST", body: fd });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, filename: "resultado.pdf" };
}

function deleteFile(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (err) {
    console.warn("[cleanup]", err.message);
  }
}

async function downloadMedia(msg) {
  return downloadMediaMessage(msg, "buffer", {});
}

function mimeForExt(ext) {
  const map = {
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
  };
  return map[ext.toLowerCase()] || "application/octet-stream";
}

function isUrl(value) {
  return /^https?:\/\//i.test((value || "").trim());
}

function formatBytes(size) {
  if (!size) return "desconhecido";
  const units = ["B", "KB", "MB", "GB"];
  let value = Number(size);
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(1)} ${units[index]}`;
}

function getCommandNameForKind(kind) {
  return kind === "mp3" ? "!mp3" : "!mp4";
}

function videoNeedsConfirm(option) {
  // Pede confirmação ao user se o tamanho estimado passar 100 MB
  if (!option) return false;
  const estimated = Number(option.estimated_size_bytes || 0);
  return estimated > VIDEO_CONFIRM_BYTES;
}

function parseSelectionNumber(text) {
  const match = String(text || "").trim().match(/^(\d{1,2})$/);
  return match ? Number(match[1]) : null;
}

function isCancelText(text) {
  return /^(cancelar|cancel|parar|anular|0)$/i.test(String(text || "").trim());
}

function isSendText(text) {
  return /^(enviar|manda|mandar|send|ok|sim|s|yes|y|1)$/i.test(String(text || "").trim());
}

function renderVideoConfirmText(title, option) {
  const quality = option.max_height ? `${option.max_height}p` : "melhor disponivel";
  const size = option.estimated_size_label || "desconhecido";
  return [
    `Encontrei: *${title}*`,
    "",
    `📹 Qualidade: *${quality}* (HD)`,
    `📦 Tamanho estimado: *~${size}*`,
    "",
    "O ficheiro e grande. Quer continuar?",
    "Responda *sim* para baixar ou *cancelar* para desistir.",
  ].join("\n");
}

function renderAudioOptionsText(title, options) {
  const lines = options.map((option, index) => {
    const quality = `${option.audio_bitrate_kbps || "auto"} kbps`;
    return `${index + 1}. ${quality} - ~${option.estimated_size_label || "desconhecido"}`;
  });

  return [
    `Encontrei: *${title}*`,
    "",
    "Escolha a qualidade do MP3:",
    ...lines,
    "",
    "Responda com o numero da opcao.",
    "Responda *cancelar* para desistir.",
  ].join("\n");
}

function renderCandidateChoices(kind, query, items) {
  const title = kind === "mp3" ? "musicas" : "videos";
  const lines = items.map((item, index) => {
    const meta = [item.uploader, item.duration_label].filter(Boolean).join(" | ");
    return `${index + 1}. ${item.title}${meta ? ` - ${meta}` : ""}`;
  });

  return [
    `Encontrei estas ${title} para: *${query}*`,
    "",
    ...lines,
    "",
    "Responda com o numero da opcao.",
    "Responda *cancelar* para desistir.",
  ].join("\n");
}

function shouldListCandidates(kind, query) {
  const words = String(query || "").trim().split(/\s+/).filter(Boolean);
  if (kind === "mp3") return words.length <= 3;
  return words.length <= 3;
}

async function sendAudio(sock, jid, buffer, filename, quotedMsg) {
  await sock.sendMessage(
    jid,
    { audio: buffer, mimetype: "audio/mpeg", fileName: filename },
    { quoted: quotedMsg }
  );
}

async function sendVideo(sock, jid, buffer, caption, filename, quotedMsg) {
  await sock.sendMessage(
    jid,
    { video: buffer, caption, fileName: filename },
    { quoted: quotedMsg }
  );
}

async function sendDocument(sock, jid, buffer, mimetype, filename, quotedMsg) {
  await sock.sendMessage(
    jid,
    { document: buffer, mimetype, fileName: filename },
    { quoted: quotedMsg }
  );
}

async function sendImage(sock, jid, buffer, caption, quotedMsg) {
  await sock.sendMessage(
    jid,
    { image: buffer, caption },
    { quoted: quotedMsg }
  );
}

async function deliverPreparedDownload(sock, msg, requestRecord) {
  const jid = msg.key.remoteJid;
  const kind = requestRecord.request_kind;
  const title = requestRecord.title || "download";
  const filePath = requestRecord.prepared_file_path;
  const filename = requestRecord.prepared_file_name || path.basename(filePath || "");
  const size = requestRecord.exact_size_bytes || (filePath && fs.existsSync(filePath) ? fs.statSync(filePath).size : null);
  const commandName = getCommandNameForKind(kind);

  if (!filePath || !fs.existsSync(filePath)) {
    await closeDownloadRequest(requestRecord.id, "expired");
    await sock.sendMessage(jid, {
      text: "O ficheiro preparado expirou. Escolha novamente a qualidade.",
    }, { quoted: msg });
    return true;
  }

  if (size && size > 2 * 1024 * 1024 * 1024) {
    deleteFile(filePath);
    await closeDownloadRequest(requestRecord.id, "too_large");
    await sock.sendMessage(jid, {
      text: "O ficheiro final excede 2 GB e nao pode ser enviado pelo WhatsApp.",
    }, { quoted: msg });
    return true;
  }

  try {
    const buffer = fs.readFileSync(filePath);
    if (kind === "mp3") {
      await sendAudio(sock, jid, buffer, filename || `${title}.mp3`, msg);
    } else {
      await sendVideo(sock, jid, buffer, title, filename || `${title}.mp4`, msg);
    }

    deleteFile(filePath);
    await closeDownloadRequest(requestRecord.id, "sent");
    await auditCommand(msg, commandName, "completed", {
      args: requestRecord.query || requestRecord.target_url || "",
      source: requestRecord.source,
      title,
      exactSizeBytes: size,
    });
    await auditDownload(msg, kind, requestRecord.query || requestRecord.target_url || "", {
      title,
      exactSizeBytes: size,
      selectedOption: requestRecord.selected_option || null,
    });
    return true;
  } catch (err) {
    await auditCommand(msg, commandName, "failed", {
      args: requestRecord.query || requestRecord.target_url || "",
      source: requestRecord.source,
      error: err.message,
    });
    await sock.sendMessage(jid, {
      text: "Nao foi possivel enviar o ficheiro preparado.",
    }, { quoted: msg });
    return true;
  }
}

async function prepareDownload(sock, msg, requestRecord, option, autoSendIfSmall = false, sendImmediately = false) {
  const jid = msg.key.remoteJid;
  const kind = requestRecord.request_kind;
  const commandName = getCommandNameForKind(kind);

  await sock.sendMessage(jid, {
    text: `A preparar ${kind.toUpperCase()} em ${option.label}...`,
  }, { quoted: msg });

  try {
    const data = await flaskJSON("/download-link", {
      target_url: requestRecord.target_url,
      kind,
      audio_bitrate_kbps: option.audio_bitrate_kbps,
      max_height: option.max_height,
    });

    if (data.error) throw new Error(data.error);

    const updated = await updateDownloadRequest(requestRecord.id, {
      status: "ready_to_send",
      selectedOption: option,
      preparedFilePath: data.file_path,
      preparedFileName: data.file_name || path.basename(data.file_path || ""),
      exactSizeBytes: data.file_size_bytes || null,
      title: data.title || requestRecord.title,
      targetUrl: requestRecord.target_url,
    });

    if (!updated) throw new Error("Falha ao atualizar pedido");

    if (sendImmediately) {
      await sock.sendMessage(jid, {
        text: `Ficheiro pronto (${formatBytes(updated.exact_size_bytes)}). Vou enviar agora.`,
      }, { quoted: msg });
      return deliverPreparedDownload(sock, msg, updated);
    }

    if (autoSendIfSmall && (updated.exact_size_bytes || 0) > 0 && updated.exact_size_bytes <= AUTO_SEND_BYTES) {
      await sock.sendMessage(jid, {
        text: `Ficheiro pequeno detectado (${formatBytes(updated.exact_size_bytes)}). Vou enviar diretamente.`,
      }, { quoted: msg });
      return deliverPreparedDownload(sock, msg, updated);
    }

    await sock.sendMessage(jid, {
      text: [
        `Ficheiro pronto: *${updated.title || "download"}*`,
        `Qualidade: ${option.label}`,
        `Tamanho final: *${formatBytes(updated.exact_size_bytes)}*`,
        "",
        "Responda *enviar* para mandar o ficheiro.",
        "Responda *cancelar* para desistir.",
      ].join("\n"),
    }, { quoted: msg });
    return true;
  } catch (err) {
    await closeDownloadRequest(requestRecord.id, "failed");
    await auditCommand(msg, commandName, "failed", {
      args: requestRecord.query || requestRecord.target_url || "",
      source: requestRecord.source,
      error: err.message,
    });
    await sock.sendMessage(jid, {
      text: `Nao foi possivel preparar o ficheiro: ${err.message}`,
    }, { quoted: msg });
    return true;
  }
}

async function fetchMediaOptionsForRequest(sock, msg, requestRecord, autoPrepare = true) {
  const jid = msg.key.remoteJid;
  const kind = requestRecord.request_kind;
  const data = await flaskJSON("/media-options", {
    input: requestRecord.target_url || requestRecord.query,
    kind,
  });
  if (data.error) throw new Error(data.error);

  const options = Array.isArray(data.options) ? data.options : [];
  if (!options.length) throw new Error("Nenhuma opcao de qualidade disponivel");

  // Para vídeo: sempre a melhor qualidade (primeiro item, ordenado desc na API)
  // Para áudio: o recomendado pela API
  const best = kind === "mp4"
    ? options[0]
    : (options.find((o) => o.id === data.recommended_option_id) || options[0]);

  const title = data.title || requestRecord.title || "resultado";
  const targetUrl = data.target_url || requestRecord.target_url;

  const updated = await updateDownloadRequest(requestRecord.id, {
    status: "options_shown",
    // Guardar apenas a melhor opção para vídeo; todas para áudio
    options: kind === "mp4" ? [best] : options,
    title,
    targetUrl,
  });
  if (!updated) throw new Error("Nao foi possivel atualizar pedido");

  // ── Vídeo ──────────────────────────────────────────────────────────────────
  if (kind === "mp4") {
    if (videoNeedsConfirm(best)) {
      // Tamanho >100MB → perguntar ao user antes de baixar
      await sock.sendMessage(jid, {
        text: renderVideoConfirmText(title, best),
      }, { quoted: msg });
      return true;
    }

    // ≤100MB → baixar HD directamente sem perguntar
    await sock.sendMessage(jid, {
      text: `A baixar *${title}* em ${best.max_height ? `${best.max_height}p` : "melhor qualidade"}...`,
    }, { quoted: msg });
    return prepareDownload(sock, msg, updated, best, false, true);
  }

  // ── Áudio ──────────────────────────────────────────────────────────────────
  if (best?.auto_send) {
    await sock.sendMessage(jid, {
      text: `A baixar *${title}* (~${best.estimated_size_label || "?"})...`,
    }, { quoted: msg });
    return prepareDownload(sock, msg, updated, best, true);
  }

  // Áudio grande → mostrar opções de qualidade
  await sock.sendMessage(jid, {
    text: renderAudioOptionsText(title, options),
  }, { quoted: msg });
  return true;
}

async function createMediaRequest(sock, msg, kind, input, source = "manual") {
  const jid = msg.key.remoteJid;
  const value = (input || "").trim();
  const commandName = getCommandNameForKind(kind);

  if (!value) {
    const usage = kind === "mp3"
      ? "Uso: *!mp3* <url>\nOu use *!musica* <nome>."
      : "Uso: *!mp4* <url>\nOu use *!mp4* <nome> para pesquisar.";
    await sock.sendMessage(jid, { text: usage }, { quoted: msg });
    return;
  }

  await sock.sendMessage(jid, {
    text: kind === "mp3" ? "A procurar opcoes de audio..." : "A procurar opcoes de video...",
  }, { quoted: msg });

  try {
    const userId = await getUserIdForAudit(msg);
    if (!userId) throw new Error("Utilizador nao identificado");

    if (!isUrl(value) && shouldListCandidates(kind, value)) {
      const searchData = await flaskJSON("/search-candidates", { query: value, limit: 10 });
      if (searchData.error) throw new Error(searchData.error);
      if (!Array.isArray(searchData.results) || !searchData.results.length) {
        throw new Error("Nenhum resultado encontrado");
      }

      const requestRecord = await createDownloadRequest(userId, {
        chatJid: jid,
        requestKind: kind,
        source,
        query: value,
        status: "awaiting_media_choice",
        options: searchData.results,
        title: value,
      });
      if (!requestRecord) throw new Error("Nao foi possivel guardar o pedido");

      await sock.sendMessage(jid, {
        text: renderCandidateChoices(kind, value, searchData.results),
      }, { quoted: msg });
      return;
    }

    const requestRecord = await createDownloadRequest(userId, {
      chatJid: jid,
      requestKind: kind,
      source,
      query: isUrl(value) ? null : value,
      targetUrl: isUrl(value) ? value : null,
      title: value,
      status: "options_shown",
      options: [],
    });

    if (!requestRecord) throw new Error("Nao foi possivel guardar o pedido");
    return fetchMediaOptionsForRequest(sock, msg, requestRecord, true);
  } catch (err) {
    await auditCommand(msg, commandName, "failed", {
      args: value,
      source,
      error: err.message,
    });
    await sock.sendMessage(jid, {
      text: `Nao foi possivel encontrar opcoes: ${err.message}`,
    }, { quoted: msg });
  }
}

export async function handlePendingDownloadReply(sock, msg, requestRecord, text) {
  const jid = msg.key.remoteJid;
  const normalized = String(text || "").trim();
  const looksLikeCommand = normalized.startsWith("!");

  if (!normalized) return false;

  if (isCancelText(normalized)) {
    deleteFile(requestRecord.prepared_file_path);
    await closeDownloadRequest(requestRecord.id, "cancelled");
    await sock.sendMessage(jid, {
      text: "Pedido cancelado.",
    }, { quoted: msg });
    return true;
  }

  if (requestRecord.status === "options_shown") {
    const kind = requestRecord.request_kind;
    const options = Array.isArray(requestRecord.options) ? requestRecord.options : [];

    // ── Vídeo: confirmar ou cancelar ────────────────────────────────────────
    if (kind === "mp4") {
      const best = options[0];
      if (!best) {
        await closeDownloadRequest(requestRecord.id, "failed");
        await sock.sendMessage(jid, { text: "Pedido expirado. Tente novamente." }, { quoted: msg });
        return true;
      }

      const isConfirm = /^(sim|s|yes|y|1|ok|confirmar|confirma)$/i.test(normalized);
      if (isConfirm) {
        await sock.sendMessage(jid, {
          text: `A baixar *${requestRecord.title}* em ${best.max_height ? `${best.max_height}p` : "melhor qualidade"}...`,
        }, { quoted: msg });
        return prepareDownload(sock, msg, requestRecord, best, false, true);
      }

      if (!looksLikeCommand) {
        // Mensagem inválida — relembrar
        const quality = best.max_height ? `${best.max_height}p` : "melhor disponivel";
        const size = best.estimated_size_label || "desconhecido";
        await sock.sendMessage(jid, {
          text: `📹 *${requestRecord.title}* — ${quality}, ~${size}\n\nResponda *sim* para baixar ou *cancelar* para desistir.`,
        }, { quoted: msg });
        return true;
      }
      return false;
    }

    // ── Áudio: escolher qualidade por número ────────────────────────────────
    const choice = parseSelectionNumber(normalized);
    if (!choice) {
      if (looksLikeCommand) return false;
      await sock.sendMessage(jid, {
        text: `Tenho um download pendente. Responda com um numero entre 1 e ${options.length}, ou *cancelar*.`,
      }, { quoted: msg });
      return true;
    }

    const selected = options[choice - 1];
    if (!selected) {
      await sock.sendMessage(jid, {
        text: `Opcao invalida. Escolha entre 1 e ${options.length}, ou responda *cancelar*.`,
      }, { quoted: msg });
      return true;
    }

    return prepareDownload(sock, msg, requestRecord, selected, true, false);
  }

  if (requestRecord.status === "awaiting_media_choice") {
    const choice = parseSelectionNumber(normalized);
    if (!choice) {
      if (looksLikeCommand) return false;
      const options = Array.isArray(requestRecord.options) ? requestRecord.options : [];
      await sock.sendMessage(jid, {
        text: `Escolha um numero entre 1 e ${options.length}, ou *cancelar*.`,
      }, { quoted: msg });
      return true;
    }

    const options = Array.isArray(requestRecord.options) ? requestRecord.options : [];
    const selected = options[choice - 1];
    if (!selected?.url) {
      await sock.sendMessage(jid, {
        text: `Opcao invalida. Escolha entre 1 e ${options.length}, ou responda *cancelar*.`,
      }, { quoted: msg });
      return true;
    }

    const updated = await updateDownloadRequest(requestRecord.id, {
      status: "options_shown",
      selectedOption: selected,
      title: selected.title || requestRecord.title,
      targetUrl: selected.url,
      options: [],
    });
    if (!updated) {
      await sock.sendMessage(jid, {
        text: "Nao consegui guardar a sua escolha.",
      }, { quoted: msg });
      return true;
    }

    try {
      return fetchMediaOptionsForRequest(sock, msg, updated, true);
    } catch (err) {
      await closeDownloadRequest(requestRecord.id, "failed");
      await sock.sendMessage(jid, {
        text: `Nao foi possivel continuar com o resultado escolhido: ${err.message}`,
      }, { quoted: msg });
      return true;
    }
  }

  if (requestRecord.status === "ready_to_send") {
    if (!isSendText(normalized)) {
      if (looksLikeCommand) return false;
      await sock.sendMessage(jid, {
        text: "Tenho um ficheiro pronto. Responda *enviar* para mandar ou *cancelar* para desistir.",
      }, { quoted: msg });
      return true;
    }
    return deliverPreparedDownload(sock, msg, requestRecord);
  }

  return false;
}

export async function cmdMenu(sock, msg) {
  const { MENU_TEXT } = await import("./menu.js");
  await sock.sendMessage(msg.key.remoteJid, { text: MENU_TEXT }, { quoted: msg });
}

export async function cmdInfo(sock, msg, url) {
  if (!url) {
    return sock.sendMessage(msg.key.remoteJid, {
      text: "Uso: *!info* <url>",
    }, { quoted: msg });
  }

  await sock.sendMessage(msg.key.remoteJid, { text: "A obter informacoes..." }, { quoted: msg });

  const data = await flaskJSON("/info", { url });
  if (data.error) {
    return sock.sendMessage(msg.key.remoteJid, { text: `Erro: ${data.error}` }, { quoted: msg });
  }

  const duration = data.duration ? `${Math.floor(data.duration / 60)}m${data.duration % 60}s` : "-";
  const views = data.view_count ? data.view_count.toLocaleString("pt") : "-";
  const reply = [
    `*${data.title}*`,
    "",
    `Plataforma: ${data.platform}`,
    `Canal: ${data.uploader || "-"}`,
    `Duracao: ${duration}`,
    `Views: ${views}`,
    "",
    "Use !mp4 ou !mp3 para baixar.",
  ].join("\n");

  await sock.sendMessage(msg.key.remoteJid, { text: reply }, { quoted: msg });
  await auditCommand(msg, "!info", "completed", { args: url, title: data.title });
}

export async function cmdDownloadVideo(sock, msg, url) {
  if (!url) {
    return sock.sendMessage(msg.key.remoteJid, {
      text: "Uso: *!mp4* <url>\nOu use *!mp4* <nome> para pesquisar pelo nome.",
    }, { quoted: msg });
  }
  if (!isUrl(url)) return cmdSearchVideo(sock, msg, url);
  return createMediaRequest(sock, msg, "mp4", url, "manual");
}

export async function cmdSearchVideo(sock, msg, query) {
  if (!query) {
    return sock.sendMessage(msg.key.remoteJid, {
      text: "Uso: *!mp4* <nome do video ou musica>",
    }, { quoted: msg });
  }
  return createMediaRequest(sock, msg, "mp4", query, "search");
}

export async function cmdDownloadAudio(sock, msg, arg) {
  if (!arg) {
    return sock.sendMessage(msg.key.remoteJid, {
      text: "Uso: *!mp3* <url>\nOu use *!musica* <nome> para pesquisar pelo nome.",
    }, { quoted: msg });
  }
  if (!isUrl(arg)) return cmdSearchMusic(sock, msg, arg);
  return createMediaRequest(sock, msg, "mp3", arg, "manual");
}

export async function cmdSearchMusic(sock, msg, query) {
  if (!query) {
    return sock.sendMessage(msg.key.remoteJid, {
      text: "Uso: *!musica* <nome da musica ou artista>",
    }, { quoted: msg });
  }
  return createMediaRequest(sock, msg, "mp3", query, "search");
}

export async function cmdPlaylist(sock, msg, args) {
  const jid = msg.key.remoteJid;
  const parts = (args || "").trim().split(/\s+/);

  let fmt = "mp4";
  let urlParts = parts;
  if (["mp3", "mp4"].includes(parts[parts.length - 1]?.toLowerCase())) {
    fmt = parts[parts.length - 1].toLowerCase();
    urlParts = parts.slice(0, -1);
  }
  const url = urlParts.join(" ").trim();

  if (!url || !url.startsWith("http")) {
    return sock.sendMessage(jid, {
      text: "Uso: *!playlist* <url da playlist> [mp3|mp4]\nExemplo: !playlist https://youtube.com/playlist?list=XXX mp3",
    }, { quoted: msg });
  }

  await sock.sendMessage(jid, { text: "A obter informacoes da playlist..." }, { quoted: msg });

  let infoData;
  try {
    infoData = await flaskJSON("/playlist-info", { url, limit: 50 });
    if (infoData.error) throw new Error(infoData.error);
  } catch (err) {
    console.error("[playlist-info]", err.message);
    return sock.sendMessage(jid, { text: "Nao foi possivel obter a playlist. Verifica o link." }, { quoted: msg });
  }

  const { playlist_title, total, videos } = infoData;

  await sock.sendMessage(jid, {
    text: `*${playlist_title}*\n${total} videos encontrados\nFormato: ${fmt.toUpperCase()}\n\nA baixar e enviar um a um...`,
  }, { quoted: msg });
  await auditCommand(msg, "!playlist", "started", { args, format: fmt, total, playlist: playlist_title });

  let sent = 0;
  let failed = 0;

  for (let i = 0; i < videos.length; i += 1) {
    const video = videos[i];
    try {
      const data = await flaskJSON("/playlist-download-item", { url: video.url, format: fmt });
      if (data.error) throw new Error(data.error);
      if (!fs.existsSync(data.file_path)) throw new Error("Ficheiro nao encontrado");

      const buffer = fs.readFileSync(data.file_path);
      deleteFile(data.file_path);
      const title = (data.title || video.title || `Faixa ${i + 1}`).slice(0, 60);

      if (fmt === "mp3") {
        const ext = path.extname(data.file_path) || ".mp3";
        await sendAudio(sock, jid, buffer, `${title}${ext}`, msg);
      } else {
        await sendVideo(sock, jid, buffer, title, `${title}.mp4`, msg);
      }

      sent += 1;
      await auditDownload(msg, `playlist-${fmt}`, video.url, {
        title,
        index: i + 1,
        playlist: playlist_title,
      });

      if (sent % 5 === 0 || i === videos.length - 1) {
        await sock.sendMessage(jid, {
          text: `Enviados ${sent}/${total}${failed > 0 ? ` (${failed} falharam)` : ""}`,
        });
      }
    } catch (err) {
      console.error(`[playlist] Item ${i + 1} falhou:`, err.message);
      failed += 1;
      await sock.sendMessage(jid, {
        text: `Nao foi possivel baixar: _${video.title}_`,
      });
    }
  }

  await sock.sendMessage(jid, {
    text: `Playlist concluida.\nEnviados: ${sent}${failed > 0 ? `\nFalharam: ${failed}` : ""}`,
  }, { quoted: msg });
  await auditCommand(msg, "!playlist", failed > 0 ? "partial" : "completed", {
    args,
    format: fmt,
    sent,
    failed,
    playlist: playlist_title,
  });
}


export async function cmdClip(sock, msg, args) {
  const jid = msg.key.remoteJid;

  // Uso: !corte <url> <inicio> <fim> [mp3|mp4]
  // Ex:  !corte https://youtu.be/xxx 00:01:30 00:02:00
  //      !corte https://youtu.be/xxx 1:30 2:00 mp3
  const parts = (args || "").trim().split(/\s+/);

  // Detectar formato no fim
  let fmt = "mp4";
  if (["mp3", "mp4"].includes((parts[parts.length - 1] || "").toLowerCase())) {
    fmt = parts.pop().toLowerCase();
  }

  const url   = parts[0] || "";
  const start = parts[1] || "";
  const end   = parts[2] || "";

  if (!url || !start || !end) {
    return sock.sendMessage(jid, {
      text: [
        "✂️ *Cortar vídeo/áudio*",
        "",
        "Uso: *!corte* <url> <início> <fim> [mp3|mp4]",
        "",
        "Exemplos:",
        "  !corte https://youtu.be/xxx 00:01:30 00:02:00",
        "  !corte https://youtu.be/xxx 1:30 2:00 mp3",
        "  !corte https://youtu.be/xxx 90 120 mp4",
        "",
        "_Os tempos podem ser em HH:MM:SS, MM:SS ou segundos._",
      ].join("\n"),
    }, { quoted: msg });
  }

  if (!isUrl(url)) {
    return sock.sendMessage(jid, {
      text: "Envie um link válido como primeiro argumento.\nEx: *!corte* https://youtu.be/xxx 1:30 2:00",
    }, { quoted: msg });
  }

  await sock.sendMessage(jid, {
    text: `✂️ A cortar de *${start}* até *${end}* em ${fmt.toUpperCase()}...\n_Pode demorar um pouco dependendo do tamanho do vídeo._`,
  }, { quoted: msg });

  try {
    const res = await fetch(`${API}/clip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, start, end, format: fmt }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    const disposition = res.headers.get("content-disposition") || "";
    const match = disposition.match(/filename="?([^"]+)"?/);
    const filename = match ? match[1] : `corte_${start.replace(/:/g, "-")}_${end.replace(/:/g, "-")}.${fmt}`;

    if (fmt === "mp3") {
      await sock.sendMessage(jid, {
        audio: buffer,
        mimetype: "audio/mpeg",
        fileName: filename,
      }, { quoted: msg });
    } else {
      await sock.sendMessage(jid, {
        video: buffer,
        caption: `✂️ Corte: ${start} → ${end}`,
        fileName: filename,
      }, { quoted: msg });
    }

    await auditDownload(msg, "clip", url, { start, end, fmt });
  } catch (err) {
    console.error("[corte]", err.message);
    await sock.sendMessage(jid, {
      text: `Não foi possível cortar o vídeo: ${err.message}`,
    }, { quoted: msg });
  }
}

export async function cmdQRCode(sock, msg, text) {
  if (!text) {
    return sock.sendMessage(msg.key.remoteJid, {
      text: "Uso: *!qr* <texto ou url>",
    }, { quoted: msg });
  }

  await sock.sendMessage(msg.key.remoteJid, { text: "A gerar QR Code..." }, { quoted: msg });

  try {
    const { buffer } = await flaskFile("/qrcode", { text, size: 10 });
    await sendImage(sock, msg.key.remoteJid, buffer, `QR: ${text.slice(0, 50)}`, msg);
    await auditCommand(msg, "!qr", "completed", { args: text });
  } catch (err) {
    console.error("[qr]", err.message);
    await auditCommand(msg, "!qr", "failed", { args: text, error: err.message });
    await sock.sendMessage(msg.key.remoteJid, {
      text: "Nao foi possivel gerar o QR Code. Tente novamente.",
    }, { quoted: msg });
  }
}

export async function cmdFileConvert(sock, msg, command, args) {
  const jid = msg.key.remoteJid;
  const msgContent = msg.message || {};

  const docMsg = msgContent.documentMessage;
  const imgMsg = msgContent.imageMessage;

  if (!docMsg && !imgMsg && !["!img2pdf"].includes(command)) {
    return sock.sendMessage(jid, {
      text: `Envie o ficheiro com a legenda *${command}*`,
    }, { quoted: msg });
  }

  await sock.sendMessage(jid, { text: "A processar..." }, { quoted: msg });

  try {
    const mediaBuffer = await downloadMedia(msg);
    const originalName = docMsg?.fileName || imgMsg?.title || "upload.bin";

    let result;

    if (command === "!pdf2docx") {
      if (!originalName.toLowerCase().endsWith(".pdf")) {
        return sock.sendMessage(jid, { text: "Envie um ficheiro PDF" }, { quoted: msg });
      }
      result = await flaskUpload("/convert/pdf-to-docx", mediaBuffer, originalName);
      await sendDocument(
        sock,
        jid,
        result.buffer,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        result.filename,
        msg
      );
      await auditCommand(msg, command, "completed", { args: originalName });
    } else if (command === "!docx2pdf") {
      if (!originalName.toLowerCase().endsWith(".docx")) {
        return sock.sendMessage(jid, { text: "Envie um ficheiro DOCX" }, { quoted: msg });
      }
      result = await flaskUpload("/convert/docx-to-pdf", mediaBuffer, originalName);
      await sendDocument(sock, jid, result.buffer, "application/pdf", result.filename, msg);
      await auditCommand(msg, command, "completed", { args: originalName });
    } else if (command === "!img2pdf") {
      const imageBuffer = await downloadMedia(msg);
      const imgName = imgMsg?.title || "imagem.jpg";
      result = await flaskUploadMulti("/convert/image-to-pdf", [{ buffer: imageBuffer, name: imgName }]);
      await sendDocument(sock, jid, result.buffer, "application/pdf", "imagem.pdf", msg);
      await auditCommand(msg, command, "completed", { args: imgName });
    } else if (command === "!extrair") {
      if (!originalName.toLowerCase().endsWith(".pdf")) {
        return sock.sendMessage(jid, { text: "Envie um ficheiro PDF" }, { quoted: msg });
      }
      const fd = new globalThis.FormData();
      fd.append("file", new globalThis.Blob([mediaBuffer]), originalName);
      const res = await fetch(`${API}/text/extract-from-pdf`, { method: "POST", body: fd });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      const preview = (data.full_text || "").slice(0, 2000);
      await sock.sendMessage(jid, {
        text: `Texto extraido (${data.total_pages} paginas):\n\n${preview}${data.full_text?.length > 2000 ? "\n\n...texto cortado..." : ""}`,
      }, { quoted: msg });
      await auditCommand(msg, command, "completed", { args: originalName, pages: data.total_pages });
    } else if (command === "!comprimir") {
      result = await flaskUpload("/image/compress", mediaBuffer, originalName, { quality: "70" });
      await sendDocument(sock, jid, result.buffer, mimeForExt(path.extname(result.filename)), result.filename, msg);
      await auditCommand(msg, command, "completed", { args: originalName });
    } else if (command === "!resize") {
      const [w, h] = (args || "").split("x").map(Number);
      if (!w && !h) {
        return sock.sendMessage(jid, {
          text: "Uso: *!resize* 800x600 _(envie a imagem com esta legenda)_",
        }, { quoted: msg });
      }
      const extra = {};
      if (w) extra.width = String(w);
      if (h) extra.height = String(h);
      result = await flaskUpload("/image/resize", mediaBuffer, originalName, extra);
      await sendImage(sock, jid, result.buffer, `Redimensionado: ${w || "auto"}x${h || "auto"}`, msg);
      await auditCommand(msg, command, "completed", { args: `${originalName} ${args}`.trim() });
    }
  } catch (err) {
    await auditCommand(msg, command, "failed", { args, error: err.message });
    await sock.sendMessage(jid, { text: `Erro: ${err.message}` }, { quoted: msg });
  }
}
