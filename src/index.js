import "dotenv/config";
import fs from "fs";
import qrcode from "qrcode-terminal";
import {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeWASocket,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";

import { askAI } from "./ai.js";
import {
  handlePendingDownloadReply,
  cmdClip,
  cmdDownloadAudio,
  cmdDownloadVideo,
  cmdFileConvert,
  cmdInfo,
  cmdMenu,
  cmdPlaylist,
  cmdQRCode,
  cmdSearchMusic,
  cmdSearchVideo,
} from "./commands.js";
import {
  getActiveCvSession,
  getPendingDownloadRequest,
  logAiInteraction,
  logCommand,
  logDownload,
  logMessage,
  runMigrations,
  upsertUser,
} from "./db.js";
import {
  cancelCvWizard,
  consumeCvWizardInput,
  generateCvPdf,
  getCvWizardStatus,
  shouldStartCvFlow,
  startCvWizard,
} from "./cv_wizard.js";
import { MENU_TEXT } from "./menu.js";
import { startMonitorServer } from "./monitor.js";
import { messageQueue } from "./queue.js";

const FILE_COMMANDS = new Set(["!pdf2docx", "!docx2pdf", "!img2pdf", "!extrair", "!comprimir", "!resize"]);
const ACTION_TO_COMMAND = {
  musica: "!musica",
  "video-busca": "!mp4",
  mp4: "!mp4",
  mp3: "!mp3",
  playlist: "!playlist",
  livro: "!livro",
  qr: "!qr",
};

// JID do bot — preenchido após ligação
let BOT_JID = null;

function isGroup(jid) {
  return String(jid).endsWith("@g.us");
}

// Normaliza JID removendo sufixo de device (ex: 244912345:10@s.whatsapp.net → 244912345@s.whatsapp.net)
function normalizeJid(jid) {
  return String(jid || "").replace(/:\d+@/, "@").trim();
}

function shouldRespondInGroup(msg, text, botJid) {
  const lower = (text || "").toLowerCase();

  // 1. Comandos — sempre responde
  if (lower.startsWith("!")) return { respond: true, stripMention: false };

  const ctx = (
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo ||
    msg.message?.documentMessage?.contextInfo ||
    {}
  );

  const botNorm = normalizeJid(botJid);

  // 2. Menção via @JID (forma mais fiável no Baileys)
  const mentioned = Array.isArray(ctx.mentionedJid) ? ctx.mentionedJid : [];
  const isMentioned = botJid && mentioned.some(j => normalizeJid(j) === botNorm);
  if (isMentioned) return { respond: true, stripMention: true };

  // 3. Resposta a uma mensagem do bot
  const quotedParticipant = normalizeJid(ctx.participant || "");
  if (ctx.quotedMessage && botJid && quotedParticipant === botNorm) {
    return { respond: true, stripMention: false };
  }

  // 4. Texto contém "jessy" (nome do bot)
  if (/\bjessy\b/i.test(lower)) return { respond: true, stripMention: true };

  return { respond: false, stripMention: false };
}

const runtimeState = {
  connection: "starting",
};

function startTyping(sock, jid) {
  sock.sendPresenceUpdate("composing", jid).catch(() => {});
  const interval = setInterval(() => {
    sock.sendPresenceUpdate("composing", jid).catch(() => {});
  }, 8000);
  return interval;
}

function stopTyping(sock, jid, interval) {
  clearInterval(interval);
  sock.sendPresenceUpdate("paused", jid).catch(() => {});
}

function getText(msg) {
  const message = msg.message || {};
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    ""
  ).trim();
}

function hasMedia(msg) {
  const message = msg.message || {};
  return Boolean(message.imageMessage || message.documentMessage || message.videoMessage || message.audioMessage);
}

function hasImageMedia(msg) {
  const message = msg.message || {};
  if (message.imageMessage) return true;
  if (message.documentMessage?.mimetype?.startsWith("image/")) return true;
  return false;
}

function getInboundMessageType(msg) {
  const message = msg.message || {};
  if (message.imageMessage) return "image";
  if (message.videoMessage) return "video";
  if (message.documentMessage) return "document";
  if (message.audioMessage) return "audio";
  return "text";
}

function getOutboundMessageType(content = {}) {
  if (content.document) return "document";
  if (content.video) return "video";
  if (content.audio) return "audio";
  if (content.image) return "image";
  return "text";
}

function describeInboundContent(msg, text) {
  if (text) return text;
  const type = getInboundMessageType(msg);
  return `[${type}]`;
}

function describeOutboundContent(content = {}) {
  if (typeof content.text === "string") return content.text;
  if (typeof content.caption === "string") return content.caption;
  if (typeof content.fileName === "string") return `[file:${content.fileName}]`;
  if (content.document) return `[document:${content.fileName || "file"}]`;
  if (content.video) return `[video:${content.fileName || "file"}]`;
  if (content.audio) return `[audio:${content.fileName || "file"}]`;
  if (content.image) return `[image]`;
  return JSON.stringify(Object.keys(content));
}

function inferUserJid(msg) {
  return msg.key.participant || msg.key.remoteJid;
}

async function downloadIncomingMedia(msg) {
  return downloadMediaMessage(msg, "buffer", {});
}

function extractResizeArgs(text) {
  const match = (text || "").match(/(\d{2,5})\s*[xX]\s*(\d{2,5})/);
  if (!match) return "";
  return `${match[1]}x${match[2]}`;
}

function detectNaturalCommand(text, msg) {
  const lower = (text || "").toLowerCase();
  const media = hasMedia(msg);
  const image = hasImageMedia(msg);
  const isPdf = Boolean(msg.message?.documentMessage?.fileName?.toLowerCase?.()?.endsWith?.(".pdf"));
  const isDocx = Boolean(msg.message?.documentMessage?.fileName?.toLowerCase?.()?.endsWith?.(".docx"));
  const url = text.match(/https?:\/\/[^\s]+/i)?.[0] || "";

  if (
    /\b(menu|ajuda|help|comandos|opcoes|opções|funcionalidades|capacidades)\b/.test(lower)
    || /\b(o que fazes|o que voce faz|o que você faz|o que consegues fazer)\b/.test(lower)
  ) {
    return { command: "!menu", args: "" };
  }

  if (!media) {
    if (/\b(playlist|lista)\b/.test(lower) && url) {
      return { command: "!playlist", args: `${url} ${/\bmp3\b/.test(lower) ? "mp3" : "mp4"}`.trim() };
    }
    if (/\b(mp3|audio|musica|m[uú]sica|som|cancao|canção)\b/.test(lower)) {
      return { command: "!mp3", args: url || text };
    }
    if (/\b(mp4|video|vídeo|clipe|filme|baixar video|baixar vídeo)\b/.test(lower)) {
      return { command: "!mp4", args: url || text };
    }
    if (/\b(livro|ebook|pdf)\b/.test(lower) && !url && !/\b(word|docx|texto|extrair|converter)\b/.test(lower)) {
      return { command: "!livro", args: text };
    }
    if (/\b(qr|qrcode)\b/.test(lower)) {
      return { command: "!qr", args: text.replace(/\b(qr|qrcode)\b/gi, "").trim() || url };
    }
    if (/\b(info|informacao|detalhes)\b/.test(lower) && /https?:\/\//i.test(text)) {
      return { command: "!info", args: text.match(/https?:\/\/[^\s]+/i)?.[0] || "" };
    }
    return null;
  }

  if (isPdf && /\b(docx|word|converter para word|converter para docx|passar para word)\b/.test(lower)) {
    return { command: "!pdf2docx", args: "" };
  }

  if (isDocx && /\b(pdf|converter para pdf|passar para pdf)\b/.test(lower)) {
    return { command: "!docx2pdf", args: "" };
  }

  if (image && /\b(pdf|imagem para pdf|converter para pdf)\b/.test(lower)) {
    return { command: "!img2pdf", args: "" };
  }

  if (isPdf && /\b(extrair|texto|ler pdf|tirar texto)\b/.test(lower)) {
    return { command: "!extrair", args: "" };
  }

  if (image && /\b(comprimir|compress|reduzir tamanho|diminuir tamanho)\b/.test(lower)) {
    return { command: "!comprimir", args: "" };
  }

  if (image && /\b(resize|redimensionar|mudar tamanho|alterar tamanho)\b/.test(lower)) {
    return { command: "!resize", args: extractResizeArgs(text) || "800x600" };
  }

  return null;
}

function mapActionToCommand(actionName) {
  return ACTION_TO_COMMAND[actionName] || `!${actionName}`;
}

function attachOutgoingLogger(sock) {
  const originalSendMessage = sock.sendMessage.bind(sock);

  sock.sendMessage = async (jid, content, options = {}) => {
    const response = await originalSendMessage(jid, content, options);

    try {
      const quoted = options?.quoted;
      const userJid = quoted?.key?.participant || quoted?.key?.remoteJid || jid;
      const userId = await upsertUser(userJid, quoted?.pushName || null, { last_chat_jid: jid });
      if (userId) {
        await logMessage(userId, "out", describeOutboundContent(content), {
          chatJid: jid,
          messageType: getOutboundMessageType(content),
          metadata: { keys: Object.keys(content || {}) },
        });
      }
    } catch (err) {
      console.error("[Bot] Outgoing log error:", err.message);
    }

    return response;
  };
}

async function runManualCommand(sock, msg, userId, command, args) {
  const jid = msg.key.remoteJid;

  await logCommand(userId, command, {
    chatJid: jid,
    source: "manual",
    args,
    status: "requested",
  });

  switch (command) {
    case "!menu":
    case "!ajuda":
    case "!help":
      return cmdMenu(sock, msg);
    case "!mp4":
      return cmdDownloadVideo(sock, msg, args);
    case "!mp3":
      return cmdDownloadAudio(sock, msg, args);
    case "!musica":
    case "!music":
      return cmdSearchMusic(sock, msg, args);
    case "!playlist":
      return cmdPlaylist(sock, msg, args);
    case "!info":
      return cmdInfo(sock, msg, args);
    case "!qr":
      return cmdQRCode(sock, msg, args);
    case "!corte":
    case "!clip":
    case "!cut":
      return cmdClip(sock, msg, args);
    default:
      await logCommand(userId, command, {
        chatJid: jid,
        source: "manual",
        args,
        status: "unknown",
      });
      return sock.sendMessage(jid, {
        text: "Comando nao reconhecido.\n\nDigite *!menu* para ver todas as funcionalidades.",
      }, { quoted: msg });
  }
}

async function runAiAction(sock, msg, userId, action) {
  const jid = msg.key.remoteJid;
  const commandName = mapActionToCommand(action.action);

  await logCommand(userId, commandName, {
    chatJid: jid,
    source: "ai",
    args: action.query || action.url || action.text || "",
    status: "requested",
    metadata: action,
  });

  switch (action.action) {
    case "musica":
      return cmdSearchMusic(sock, msg, action.query);
    case "video-busca":
      return cmdSearchVideo(sock, msg, action.query);
    case "mp4":
      return cmdDownloadVideo(sock, msg, action.url);
    case "mp3":
      return cmdDownloadAudio(sock, msg, action.url);
    case "playlist":
      return cmdPlaylist(sock, msg, `${action.url} ${action.format || "mp4"}`.trim());
    case "livro":
      return cmdLivro(sock, msg, action.query);
    case "qr":
      return cmdQRCode(sock, msg, action.text);
    default:
      return sock.sendMessage(jid, { text: "Nao consegui executar esta acao automaticamente." }, { quoted: msg });
  }
}

async function handleCvCompletion(sock, msg, userId, result) {
  const jid = msg.key.remoteJid;
  await sock.sendMessage(jid, { text: result.text }, { quoted: msg });

  try {
    if (result.aiApplied?.length) {
      await sock.sendMessage(jid, {
        text: `A IA refinou automaticamente: ${result.aiApplied.join(", ")}.`,
      }, { quoted: msg });
    }

    const pdf = await generateCvPdf(result.payload, result.template, result.photoBuffer);
    await sock.sendMessage(jid, {
      document: pdf.buffer,
      mimetype: pdf.mimetype,
      fileName: pdf.filename,
      caption: `CV gerado com sucesso no template ${result.template}.`,
    }, { quoted: msg });

    await logCommand(userId, "!cv", {
      chatJid: jid,
      source: "wizard",
      status: "completed",
      metadata: {
        template: result.template,
        sessionId: result.sessionId,
        photoIncluded: Boolean(result.photoBuffer),
        filename: pdf.filename,
      },
    });

    await logDownload(userId, "cv", result.payload.nome, {
      chatJid: jid,
      metadata: {
        template: result.template,
        sessionId: result.sessionId,
        photoIncluded: Boolean(result.photoBuffer),
      },
    });
  } catch (err) {
    console.error("[CV] Generate error:", err.message);
    await logCommand(userId, "!cv", {
      chatJid: jid,
      source: "wizard",
      status: "failed",
      metadata: {
        template: result.template,
        sessionId: result.sessionId,
        error: err.message,
      },
    });
    await sock.sendMessage(jid, {
      text: "Os dados do CV foram guardados, mas houve um erro ao gerar o PDF. Tente iniciar novamente com *!cv*.",
    }, { quoted: msg });
  }
}

async function handleMessage(sock, msg) {
  const jid = msg.key.remoteJid;
  const group = isGroup(jid);
  let text = getText(msg);
  const userJid = inferUserJid(msg);
  const userId = await upsertUser(userJid, msg.pushName || null, { last_chat_jid: jid });

  // ── Filtro de grupos ───────────────────────────────────────────────────────
  if (group) {
    const { respond, stripMention } = shouldRespondInGroup(msg, text, BOT_JID);
    if (!respond) return;
    if (stripMention) {
      if (BOT_JID) {
        const num = BOT_JID.replace("@s.whatsapp.net", "");
        text = text.replace(new RegExp(`@${num}\\s*`, "g"), "");
      }
      text = text.replace(/\bjessy[,!]?\s*/gi, "").trim();
    }
  }

  const activeCv = await getActiveCvSession(userId, jid);
  const pendingDownload = await getPendingDownloadRequest(userId, jid);

  await logMessage(userId, "in", describeInboundContent(msg, text), {
    chatJid: jid,
    messageKey: msg.key.id || null,
    messageType: getInboundMessageType(msg),
    metadata: {
      fromMe: Boolean(msg.key.fromMe),
      pushName: msg.pushName || null,
      hasMedia: hasMedia(msg),
      hasImage: hasImageMedia(msg),
      group,
    },
  });

  if (!text && !activeCv) return;

  await sock.readMessages([msg.key]).catch(() => {});
  const typingInterval = startTyping(sock, jid);
  const done = () => stopTyping(sock, jid, typingInterval);

  try {
    const lower = text.toLowerCase();

    if (pendingDownload && text) {
      const handledPending = await handlePendingDownloadReply(sock, msg, pendingDownload, text);
      if (handledPending) {
        done();
        return;
      }
    }

    if (activeCv) {
      done();
      const result = await consumeCvWizardInput(userId, jid, {
        text,
        hasImage: hasImageMedia(msg),
        imageBuffer: hasImageMedia(msg) ? await downloadIncomingMedia(msg).catch(() => null) : null,
      });
      if (!result) return;
      if (result.completed) {
        return handleCvCompletion(sock, msg, userId, result);
      }
      return sock.sendMessage(jid, { text: result.text }, { quoted: msg });
    }

    if (lower.startsWith("!")) {
      const [cmd, ...rest] = text.trim().split(/\s+/);
      const command = cmd.toLowerCase();
      const args = rest.join(" ");

      if (command === "!cv") {
        done();
        if (args.toLowerCase() === "cancelar") {
          const response = await cancelCvWizard(userId, jid);
          await logCommand(userId, "!cv", {
            chatJid: jid,
            source: "manual",
            args,
            status: "cancelled",
          });
          return sock.sendMessage(jid, { text: response }, { quoted: msg });
        }

        if (args.toLowerCase() === "estado") {
          const status = await getCvWizardStatus(userId, jid);
          return sock.sendMessage(jid, {
            text: status?.text || "Nao existe nenhuma sessao de CV ativa nesta conversa.",
          }, { quoted: msg });
        }

        const wizard = await startCvWizard(userId, jid);
        return sock.sendMessage(jid, { text: wizard.text }, { quoted: msg });
      }

      if (FILE_COMMANDS.has(command)) {
        done();
        if (!hasMedia(msg)) {
          return sock.sendMessage(jid, {
            text: `Envie o ficheiro com a legenda *${command}*${command === "!resize" ? " 800x600" : ""}`,
          }, { quoted: msg });
        }
        return cmdFileConvert(sock, msg, command, args);
      }

      done();
      return runManualCommand(sock, msg, userId, command, args);
    }

    const naturalCommand = detectNaturalCommand(text, msg);
    if (naturalCommand) {
      done();
      if (FILE_COMMANDS.has(naturalCommand.command) && !hasMedia(msg)) {
        return sock.sendMessage(jid, {
          text: `Envie o ficheiro com a legenda *${naturalCommand.command}*${naturalCommand.command === "!resize" ? ` ${naturalCommand.args}` : ""}`,
        }, { quoted: msg });
      }
      if (FILE_COMMANDS.has(naturalCommand.command)) {
        return cmdFileConvert(sock, msg, naturalCommand.command, naturalCommand.args);
      }
      return runManualCommand(sock, msg, userId, naturalCommand.command, naturalCommand.args);
    }

    // ── Easter egg — criador ─────────────────────────────────────────────
    if (/heisenberg/i.test(lower)) {
      done();
      return sock.sendMessage(jid, {
        text: "Fui criado por *Heisenberg* 👨‍💻 — o meu mestre e arquitecto. Posso ajudar com mais alguma coisa?",
      }, { quoted: msg });
    }

    if (shouldStartCvFlow(text)) {
      done();
      const wizard = await startCvWizard(userId, jid);
      return sock.sendMessage(jid, { text: wizard.text }, { quoted: msg });
    }

    const aiResult = await askAI(userJid, text);
    done();

    if (!aiResult) {
      await logAiInteraction(userId, {
        chatJid: jid,
        provider: "none",
        model: "none",
        userInput: text,
        rawOutput: "",
        cleanedOutput: "",
        success: false,
        metadata: { fallback: "menu" },
      });
      return sock.sendMessage(jid, { text: MENU_TEXT }, { quoted: msg });
    }

    await logAiInteraction(userId, {
      chatJid: jid,
      provider: aiResult.provider,
      model: aiResult.model,
      userInput: text,
      rawOutput: aiResult.rawText,
      cleanedOutput: aiResult.cleanedText,
      action: aiResult.action,
      success: aiResult.success,
    });

    if (aiResult.action) {
      return runAiAction(sock, msg, userId, aiResult.action);
    }

    if (!aiResult.text) {
      return sock.sendMessage(jid, { text: MENU_TEXT }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: aiResult.text }, { quoted: msg });
  } catch (err) {
    done();
    console.error("[Bot] Error:", err.message);
    await sock.sendMessage(jid, {
      text: "Ocorreu um problema. Tente novamente ou use *!menu* para ver as opcoes.",
    }, { quoted: msg });
  }
}

const authDir = process.env.BAILEYS_AUTH_DIR || "auth";

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    shouldIgnoreJid: (jid) => jid.includes("broadcast"),
  });

  attachOutgoingLogger(sock);

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) qrcode.generate(qr, { small: true });

    if (connection) {
      runtimeState.connection = connection;
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.log("[Bot] Session closed. Clearing auth and starting a new one...");
        try {
          fs.rmSync(authDir, { recursive: true, force: true });
        } catch {}
      } else {
        console.log("[Bot] Reconnecting...");
      }
      start().catch((err) => console.error("[Bot] Restart failed:", err.message));
    }

    if (connection === "open") {
      BOT_JID = normalizeJid(sock.user?.id || "");
      console.log(`[Bot] Connected to WhatsApp${BOT_JID ? ` as ${BOT_JID}` : ""}`);
    }
  });

  sock.ev.on("messages.upsert", ({ messages }) => {
    const msg = messages?.[0];
    if (!msg || !msg.message || msg.key.fromMe) return;
    const userId = inferUserJid(msg);
    messageQueue.enqueue(userId, () => handleMessage(sock, msg));
  });
}

await runMigrations();
startMonitorServer({
  getRuntime: () => ({ connection: runtimeState.connection }),
});
await start();
