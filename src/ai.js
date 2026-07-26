import { OpenAI } from "openai";
import Anthropic from "@anthropic-ai/sdk";

const GREETING_TEXT = `Olá! 👋 Sou a *Jessy*, sua assistente virtual no WhatsApp!

Aqui está tudo o que posso fazer por você:

📥 *Downloads*
• Vídeos do YouTube, Instagram, TikTok, Facebook (por link ou nome)
• Músicas em MP3 (por link ou nome do artista/música)
• Playlists completas do YouTube (MP3 ou MP4)

📄 *Documentos* _(envie o ficheiro com o comando)_
• PDF → Word editável
• Word → PDF
• Imagem → PDF
• Extrair texto de PDF

🖼️ *Imagens*
• Comprimir imagem
• Redimensionar imagem

🔍 *Pesquisa*
• Informações de vídeo sem baixar

✂️ *Cortar vídeo/áudio*
• Clip de qualquer segmento (!corte <url> 1:30 2:00)

🔳 *Outros*
• Gerar QR Code para qualquer texto ou link
• Criar CV profissional em PDF (passo a passo)

💬 _Pode escrever naturalmente — entendo o que precisas mesmo sem comandos!_
_Ex: "baixa a música X", "converte este PDF para Word", "cria o meu CV"_`;

const SYSTEM_PROMPT = `Voce e Jessy, um assistente virtual no WhatsApp criado por Heisenberg.

REGRA ABSOLUTA: Nunca mostre raciocinio interno, pensamentos, analises ou notas de bastidores. Se uma acao clara for detectada, responda APENAS com JSON valido, sem mais nenhum texto.

CUMPRIMENTOS — Se o utilizador cumprimentar (oi, ola, bom dia, hello, hi, etc.) pela primeira vez na sessao, responda com EXACTAMENTE este texto (sem alteracoes):

${GREETING_TEXT}

Se ja houve apresentacao, responda apenas com um cumprimento curto e oferea ajuda.

CREATOR — Se o utilizador mencionar "Heisenberg" ou perguntar quem criou o bot / quem e o teu criador / who made you:
Responda: "Fui criado por *Heisenberg* 👨‍💻 — o meu mestre e arquitecto. Posso ajudar com mais alguma coisa?"

FUNCIONALIDADES LISTAGEM — Se o utilizador pedir para ver funcionalidades, menu, ajuda, opcoes ou capacidades, responda com o texto do GREETING acima (apenas a lista, sem o "Ola!").

JSON DE ACCAO (use apenas quando a intencao for clara):
{"action":"musica","query":"..."}
{"action":"video-busca","query":"..."}
{"action":"mp4","url":"https://..."}
{"action":"mp3","url":"https://..."}
{"action":"playlist","url":"https://...","format":"mp3"}
{"action":"qr","text":"..."}

REGRAS:
- Entenda o contexto mesmo sem comandos explicitos.
- Se o utilizador enviar nome de cantor, artista ou musica (sem URL), use {"action":"musica",...}.
- Se o utilizador enviar URL de video, use {"action":"mp4",...} ou {"action":"mp3",...}.
- Nunca devolva explicacao junto com JSON.
- Respostas normais devem ser curtas, simpaticas e em portugues.
- Nunca inventes URLs.`;

const MAX_USER_MESSAGES = 5;
const MAX_HISTORY = MAX_USER_MESSAGES * 2;
const histories = new Map();

function getHistory(userId) {
  if (!histories.has(userId)) histories.set(userId, []);
  return histories.get(userId);
}

function pushHistory(userId, role, content) {
  const history = getHistory(userId);
  history.push({ role, content });
  if (history.length > MAX_HISTORY) {
    history.splice(0, history.length - MAX_HISTORY);
  }
}

export function clearHistory(userId) {
  histories.delete(userId);
}

const OPENROUTER_KEY = (() => {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key || key.startsWith("COLOCA_AQUI")) return null;
  return key;
})();

const openaiClient = (() => {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;
  return new OpenAI({ apiKey: key });
})();

const claudeClient = (() => {
  const key = process.env.CLAUDE_API_KEY;
  if (!key || key.startsWith("COLOCA_AQUI")) return null;
  return new Anthropic({ apiKey: key });
})();

function uniqueList(values) {
  return [...new Set(values.filter(Boolean))];
}

const OPENROUTER_MODELS = uniqueList([
  ...(process.env.OPENROUTER_MODELS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
  process.env.OPENROUTER_MODEL || "nvidia/nemotron-3-super-120b-a12b:free",
  "meta-llama/llama-3.2-3b-instruct:free",
  "mistralai/mistral-small-3.2-24b-instruct:free",
  "google/gemma-3-4b-it:free",
  "qwen/qwen2.5-vl-3b-instruct:free",
]);

const CV_ENHANCER_SYSTEM_PROMPT = `Voce melhora dados de curriculo.

Regras:
- Responda apenas com JSON valido.
- Nunca escreva raciocinio.
- Preserve factos fornecidos pelo utilizador.
- Se faltar titulo, inferira um titulo profissional curto.
- Se o resumo estiver fraco ou vazio, escreva um resumo profissional forte e objetivo.
- Se faltarem competencias, proponha categorias realistas baseadas na experiencia e formacao.

Formato obrigatorio:
{
  "titulo": "string",
  "resumo": "string",
  "competencias": {
    "Categoria": ["item 1", "item 2"]
  }
}`;

function normalizeSpaces(value) {
  return (value || "").replace(/\s+/g, " ").trim();
}

function extractUrl(text) {
  const match = (text || "").match(/https?:\/\/[^\s]+/i);
  return match ? match[0] : null;
}

function cleanupIntentQuery(text) {
  return normalizeSpaces(
    (text || "")
      .replace(/https?:\/\/[^\s]+/gi, "")
      .replace(/\b(baixar|baixa|quero|preciso|podes|pode|por favor|gera|gera-me|pesquisa|procura|me manda|manda|envia)\b/gi, "")
      .replace(/\b(video|vide[o\u00f3]|musica|m[u\u00fa]sica|audio|[a\u00e1]udio|qr|qrcode)\b/gi, "")
  );
}

function detectActionHeuristically(userMessage) {
  const raw = (userMessage || "").trim();
  const lower = raw.toLowerCase();
  const url = extractUrl(raw);

  if (lower.startsWith("!")) return null;

  if (url) {
    if (/\bplaylist\b/.test(lower)) {
      return {
        action: "playlist",
        url,
        format: /\bmp3\b/.test(lower) ? "mp3" : "mp4",
      };
    }

    if (/\b(qr|qrcode)\b/.test(lower)) {
      return { action: "qr", text: url };
    }

    if (/\b(mp3|audio|[a\u00e1]udio|som|musica|m[u\u00fa]sica)\b/.test(lower)) {
      return { action: "mp3", url };
    }

    if (/\b(video|vide[o\u00f3]|mp4|baixar)\b/.test(lower)) {
      return { action: "mp4", url };
    }
  }

  if (/\b(quais|qual|mostra|liste|lista)\b/.test(lower) && /\b(funcionalidades|comandos|opcoes|opções|capacidades)\b/.test(lower)) {
    return null;
  }

  if (/\b(qr|qrcode)\b/.test(lower)) {
    const query = raw.replace(/\b(qr|qrcode)\b/gi, "").trim();
    if (query) return { action: "qr", text: query };
  }

  if (/\b(musica|m[u\u00fa]sica|audio|[a\u00e1]udio|song)\b/.test(lower)) {
    const query = cleanupIntentQuery(raw);
    if (query) return { action: "musica", query };
  }

  if (/\b(video|vide[o\u00f3]|clipe|filme)\b/.test(lower)) {
    const query = cleanupIntentQuery(raw);
    if (query) return { action: "video-busca", query };
  }

  return null;
}

function stripThinking(text) {
  let cleaned = (text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "")
    .replace(/```(?:thinking|analysis|reasoning)[\s\S]*?```/gi, "")
    .replace(/^\s*(thinking|reasoning|analysis)\s*:\s*[\s\S]*?\n{2,}/i, "")
    .replace(/^\s*(okay|ok|alright|well|so)\b[\s\S]*?\n{2,}/i, "")
    .replace(/^\s*(vou|preciso|devo|analisando|verificando|primeiro)\b[\s\S]*?\n{2,}/i, "")
    .trim();

  const jsonOnly = extractActionFromText(cleaned);
  if (jsonOnly) {
    return JSON.stringify(jsonOnly);
  }

  const lines = cleaned
    .split(/\r?\n/)
    .filter((line) => !/^\s*(thinking|analysis|reasoning)\b/i.test(line))
    .filter((line) => !/^\s*(i should|i need to|let me|vou|preciso)\b/i.test(line.trim()));

  cleaned = lines.join("\n").trim();
  return cleaned;
}

function extractActionFromText(text) {
  if (!text) return null;

  const candidates = [];
  const fenced = text.match(/```json\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  candidates.push(text.trim());

  const objectMatches = text.match(/\{[\s\S]*\}/g);
  if (objectMatches) {
    candidates.push(...objectMatches.map((item) => item.trim()));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && parsed.action) {
        return parsed;
      }
    } catch {
      continue;
    }
  }

  return null;
}

function parseJsonObject(text) {
  if (!text) return null;

  const candidates = [];
  const fenced = text.match(/```json\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  candidates.push(text.trim());

  const match = text.match(/\{[\s\S]*\}/);
  if (match?.[0]) candidates.push(match[0].trim());

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      continue;
    }
  }

  return null;
}

async function tryOpenRouter(messages) {
  if (!OPENROUTER_KEY) return null;

  for (const model of OPENROUTER_MODELS) {
    try {
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENROUTER_KEY}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://github.com/bayels-bot",
          "X-Title": "Jessy WhatsApp Bot",
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: 512,
          temperature: 0.2,
          include_reasoning: false,
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        console.warn(`[AI] OpenRouter ${model} failed: ${data?.error?.message || response.status}`);
        continue;
      }

      const text = data.choices?.[0]?.message?.content?.trim();
      if (text) {
        return { provider: "openrouter", model, text };
      }
    } catch (err) {
      console.warn(`[AI] OpenRouter ${model} error: ${err.message}`);
    }
  }

  return null;
}

async function tryOpenRouterRaw(messages, options = {}) {
  if (!OPENROUTER_KEY) return null;

  for (const model of OPENROUTER_MODELS) {
    try {
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENROUTER_KEY}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://github.com/bayels-bot",
          "X-Title": "Jessy WhatsApp Bot",
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: options.maxTokens || 700,
          temperature: options.temperature ?? 0.2,
          include_reasoning: false,
          response_format: options.responseFormat,
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        console.warn(`[AI] OpenRouter RAW ${model} failed: ${data?.error?.message || response.status}`);
        continue;
      }

      const text = data.choices?.[0]?.message?.content?.trim();
      if (text) return { provider: "openrouter", model, text };
    } catch {
      continue;
    }
  }

  return null;
}

function localTextFallback(userMessage) {
  const lower = (userMessage || "").toLowerCase();

  if (/\b(ola|olá|oi|bom dia|boa tarde|boa noite)\b/.test(lower)) {
    return "Posso ajudar com videos, musicas, QR, conversoes de ficheiros e CV. Pergunte pelas funcionalidades para ver tudo.";
  }

  if (/\b(menu|ajuda|help|comandos|funcionalidades|opcoes|opções|capacidades)\b/.test(lower)) {
    return "Posso baixar videos e musicas, converter PDF e Word, extrair texto, comprimir e redimensionar imagens, gerar QR Code e criar CV.";
  }

  return "Nao consegui usar um modelo externo agora, mas continuo a entender pedidos sobre video, musica, pdf, imagem, QR e CV.";
}

async function tryOpenAI(messages) {
  if (!openaiClient) return null;
  try {
    const response = await openaiClient.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      messages,
      max_tokens: 512,
      temperature: 0.2,
    });

    const text = response.choices?.[0]?.message?.content?.trim();
    if (!text) return null;

    return {
      provider: "openai",
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      text,
    };
  } catch (err) {
    console.warn(`[AI] OpenAI failed: ${err.message}`);
    return null;
  }
}

async function tryOpenAIRaw(messages, options = {}) {
  if (!openaiClient) return null;
  try {
    const response = await openaiClient.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      messages,
      max_tokens: options.maxTokens || 700,
      temperature: options.temperature ?? 0.2,
      response_format: options.responseFormat,
    });

    const text = response.choices?.[0]?.message?.content?.trim();
    if (!text) return null;

    return {
      provider: "openai",
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      text,
    };
  } catch {
    return null;
  }
}

async function tryClaude(messages) {
  if (!claudeClient) return null;
  try {
    const system = messages.find((message) => message.role === "system")?.content || "";
    const chatMessages = messages.filter((message) => message.role !== "system");

    const response = await claudeClient.messages.create({
      model: process.env.CLAUDE_MODEL || "claude-haiku-4-5-20251001",
      max_tokens: 512,
      temperature: 0.2,
      system,
      messages: chatMessages,
    });

    const text = response.content?.[0]?.text?.trim();
    if (!text) return null;

    return {
      provider: "claude",
      model: process.env.CLAUDE_MODEL || "claude-haiku-4-5-20251001",
      text,
    };
  } catch (err) {
    console.warn(`[AI] Claude failed: ${err.message}`);
    return null;
  }
}

async function tryClaudeRaw(messages, options = {}) {
  if (!claudeClient) return null;
  try {
    const system = messages.find((message) => message.role === "system")?.content || "";
    const chatMessages = messages.filter((message) => message.role !== "system");

    const response = await claudeClient.messages.create({
      model: process.env.CLAUDE_MODEL || "claude-haiku-4-5-20251001",
      max_tokens: options.maxTokens || 700,
      temperature: options.temperature ?? 0.2,
      system,
      messages: chatMessages,
    });

    const text = response.content?.[0]?.text?.trim();
    if (!text) return null;

    return {
      provider: "claude",
      model: process.env.CLAUDE_MODEL || "claude-haiku-4-5-20251001",
      text,
    };
  } catch {
    return null;
  }
}

export async function askAI(userId, userMessage) {
  const heuristicAction = detectActionHeuristically(userMessage);
  if (heuristicAction) {
    return {
      text: null,
      rawText: JSON.stringify(heuristicAction),
      cleanedText: JSON.stringify(heuristicAction),
      action: heuristicAction,
      provider: "heuristic-router",
      model: "local-rules",
      success: true,
    };
  }

  const history = getHistory(userId);
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...history,
    { role: "user", content: userMessage },
  ];

  const result = (await tryOpenAI(messages))
    || (await tryClaude(messages))
    || (await tryOpenRouter(messages));

  if (!result) {
    const fallbackText = localTextFallback(userMessage);
    pushHistory(userId, "user", userMessage);
    pushHistory(userId, "assistant", fallbackText);
    return {
      text: fallbackText,
      rawText: "",
      cleanedText: fallbackText,
      action: null,
      provider: "local-fallback",
      model: "rules",
      success: false,
    };
  }

  const cleanedText = stripThinking(result.text);
  const parsedAction = extractActionFromText(cleanedText) || extractActionFromText(result.text);
  const finalText = parsedAction ? null : (cleanedText || result.text).trim();

  pushHistory(userId, "user", userMessage);
  pushHistory(userId, "assistant", parsedAction ? JSON.stringify(parsedAction) : finalText);

  return {
    text: finalText,
    rawText: result.text,
    cleanedText: cleanedText || result.text,
    action: parsedAction || null,
    provider: result.provider,
    model: result.model,
    success: true,
  };
}

export async function enhanceCvData(cvData) {
  const messages = [
    { role: "system", content: CV_ENHANCER_SYSTEM_PROMPT },
    {
      role: "user",
      content:
        "Melhore este curriculo e devolva apenas JSON.\n\n" +
        JSON.stringify(cvData),
    },
  ];

  const result = (await tryOpenAIRaw(messages, {
      responseFormat: { type: "json_object" },
    }))
    || (await tryClaudeRaw(messages))
    || (await tryOpenRouterRaw(messages, {
      responseFormat: { type: "json_object" },
    }));

  if (!result) return null;

  const parsed = parseJsonObject(result.text);
  if (!parsed) return null;

  return {
    provider: result.provider,
    model: result.model,
    data: parsed,
  };
}
