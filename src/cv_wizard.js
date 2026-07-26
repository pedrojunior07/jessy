import { Blob } from "node:buffer";

import { enhanceCvData } from "./ai.js";
import {
  closeCvSession,
  createCvSession,
  getActiveCvSession,
  getCvData,
  logCommand,
  updateCvSession,
  upsertCvField,
} from "./db.js";

const API = process.env.FLASK_API_URL || "http://localhost:5000";

const CV_STEPS = [
  {
    key: "nome",
    prompt: "1/13. Qual e o seu nome completo?",
    optional: false,
  },
  {
    key: "titulo",
    prompt: "2/13. Qual e o titulo profissional que deve aparecer no CV? Se nao souber, escreva pular e eu completo com IA.",
    optional: true,
  },
  {
    key: "email",
    prompt: "3/13. Qual e o seu email profissional?",
    optional: false,
  },
  {
    key: "telefone",
    prompt: "4/13. Qual e o seu telefone?",
    optional: false,
  },
  {
    key: "localizacao",
    prompt: "5/13. Qual e a sua localizacao? Ex.: Luanda, Angola",
    optional: true,
  },
  {
    key: "links",
    prompt:
      "6/13. Envie LinkedIn, GitHub e website, um por linha. Se nao tiver algum, escreva pular.\nExemplo:\nLinkedIn: https://linkedin.com/in/seunome\nGitHub: https://github.com/seunome\nWebsite: https://seusite.com",
    optional: true,
  },
  {
    key: "resumo",
    prompt:
      "7/13. Escreva um resumo profissional curto em 3 a 6 linhas. Se preferir, envie apenas notas e eu reescrevo com IA. Tambem pode escrever pular.",
    optional: true,
  },
  {
    key: "experiencia",
    prompt:
      "8/13. Envie as experiencias profissionais, uma por linha, neste formato:\nCargo | Empresa | Periodo | Descricao 1; Descricao 2; Descricao 3",
    optional: true,
  },
  {
    key: "formacao",
    prompt:
      "9/13. Envie a formacao academica, uma por linha, neste formato:\nCurso | Instituicao | Periodo | Detalhes",
    optional: true,
  },
  {
    key: "competencias",
    prompt:
      "10/13. Envie as competencias por categoria, uma por linha, neste formato:\nLinguagens: JavaScript, Python\nFrameworks: React, Flask\nSe nao souber, escreva pular e eu sugiro com IA.",
    optional: true,
  },
  {
    key: "idiomas_certificacoes",
    prompt:
      "11/13. Envie primeiro os idiomas e depois as certificacoes.\nUse este formato:\nIdiomas:\nPortugues | Nativo\nIngles | Intermedio\nCertificacoes:\nAWS Cloud Practitioner\nGoogle Data Analytics",
    optional: true,
  },
  {
    key: "foto",
    prompt:
      "12/13. Agora envie uma foto/imagem sua para colocar no CV. Se nao quiser foto, escreva pular.",
    optional: true,
    expectsImage: true,
  },
  {
    key: "template",
    prompt:
      "13/13. Escolha o template do CV: executive, modern, minimal ou creative.\nSe nao escolher, vou usar modern.",
    optional: true,
  },
];

const SKIP_WORDS = new Set(["pular", "skip", "nenhum", "nenhuma", "-", "nao", "n/a"]);
const TEMPLATE_SET = new Set(["executive", "modern", "minimal", "creative"]);

function normalizeText(value) {
  return (value || "").trim();
}

function isSkip(value) {
  return SKIP_WORDS.has(normalizeText(value).toLowerCase());
}

function parseLinks(rawValue) {
  const result = {};
  for (const line of normalizeText(rawValue).split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    const [label, ...rest] = clean.split(":");
    if (!rest.length) continue;
    const url = rest.join(":").trim();
    const key = label.trim().toLowerCase();
    if (key.includes("linkedin")) result.linkedin = url;
    if (key.includes("github")) result.github = url;
    if (key.includes("website") || key.includes("site")) result.website = url;
  }
  return result;
}

function parseExperience(rawValue) {
  return normalizeText(rawValue)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [cargo = "", empresa = "", periodo = "", descricao = ""] = line.split("|").map((part) => part.trim());
      const bullets = descricao
        .split(";")
        .map((item) => item.trim())
        .filter(Boolean);

      return {
        cargo,
        empresa,
        periodo,
        descricao: bullets,
      };
    })
    .filter((item) => item.cargo || item.empresa || item.periodo || item.descricao.length);
}

function parseEducation(rawValue) {
  return normalizeText(rawValue)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [curso = "", instituicao = "", periodo = "", detalhes = ""] = line.split("|").map((part) => part.trim());
      return { curso, instituicao, periodo, detalhes };
    })
    .filter((item) => item.curso || item.instituicao || item.periodo || item.detalhes);
}

function parseSkills(rawValue) {
  const skills = {};
  for (const line of normalizeText(rawValue).split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || !clean.includes(":")) continue;
    const [category, ...rest] = clean.split(":");
    const values = rest
      .join(":")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (category.trim() && values.length) {
      skills[category.trim()] = values;
    }
  }
  return skills;
}

function parseLanguagesAndCertifications(rawValue) {
  const lines = normalizeText(rawValue).split(/\r?\n/);
  const languages = [];
  const certifications = [];
  let mode = "languages";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();

    if (lower.startsWith("idiomas")) {
      mode = "languages";
      continue;
    }
    if (lower.startsWith("certificacoes")) {
      mode = "certifications";
      continue;
    }

    if (mode === "languages" && line.includes("|")) {
      const [idioma = "", nivel = ""] = line.split("|").map((part) => part.trim());
      if (idioma) languages.push({ idioma, nivel });
      continue;
    }

    if (mode === "certifications") {
      certifications.push(line.replace(/^[-*]\s*/, ""));
    }
  }

  return { languages, certifications };
}

function decodePhoto(photoBase64) {
  if (!photoBase64) return null;
  try {
    return Buffer.from(photoBase64, "base64");
  } catch {
    return null;
  }
}

function mergeAiEnhancements(basePayload, aiData) {
  if (!aiData || typeof aiData !== "object") return basePayload;

  const merged = { ...basePayload };

  if (!merged.titulo && normalizeText(aiData.titulo)) {
    merged.titulo = normalizeText(aiData.titulo);
  }

  if ((!merged.resumo || merged.resumo.length < 80) && normalizeText(aiData.resumo)) {
    merged.resumo = normalizeText(aiData.resumo);
  }

  if ((!merged.competencias || !Object.keys(merged.competencias).length) && aiData.competencias && typeof aiData.competencias === "object") {
    const normalized = {};
    for (const [category, items] of Object.entries(aiData.competencias)) {
      if (!category) continue;
      const list = Array.isArray(items)
        ? items.map((item) => normalizeText(String(item))).filter(Boolean)
        : [];
      if (list.length) normalized[normalizeText(category)] = list;
    }
    if (Object.keys(normalized).length) {
      merged.competencias = normalized;
    }
  }

  return merged;
}

function buildCvPayload(data) {
  const links = parseLinks(data.links || "");
  const parsed = parseLanguagesAndCertifications(data.idiomas_certificacoes || "");

  return {
    nome: normalizeText(data.nome) || "Nome Nao Informado",
    titulo: normalizeText(data.titulo),
    email: normalizeText(data.email),
    telefone: normalizeText(data.telefone),
    localizacao: normalizeText(data.localizacao),
    linkedin: normalizeText(links.linkedin),
    github: normalizeText(links.github),
    website: normalizeText(links.website),
    resumo: normalizeText(data.resumo),
    experiencia: parseExperience(data.experiencia || ""),
    formacao: parseEducation(data.formacao || ""),
    competencias: parseSkills(data.competencias || ""),
    idiomas: parsed.languages,
    certificacoes: parsed.certifications,
    photoBase64: normalizeText(data.foto),
  };
}

function getStepPrompt(stepIndex) {
  return CV_STEPS[stepIndex]?.prompt || null;
}

async function saveAnswer(sessionId, step, input) {
  if (!step) return;

  if (step.key === "template") {
    const normalized = normalizeText(input.text).toLowerCase();
    const selected = TEMPLATE_SET.has(normalized) ? normalized : "modern";
    await upsertCvField(sessionId, "template", selected);
    await updateCvSession(sessionId, { template: selected });
    return;
  }

  if (step.key === "foto") {
    if (input.hasImage && input.imageBuffer) {
      await upsertCvField(sessionId, "foto", input.imageBuffer.toString("base64"));
      return;
    }

    if (isSkip(input.text)) {
      await upsertCvField(sessionId, "foto", "");
      return;
    }

    throw new Error("Neste passo preciso que envie uma imagem sua ou escreva pular.");
  }

  if (isSkip(input.text) && step.optional) {
    await upsertCvField(sessionId, step.key, "");
    return;
  }

  await upsertCvField(sessionId, step.key, normalizeText(input.text));
}

async function finalizeCvPayload(sessionId) {
  const data = await getCvData(sessionId);
  const template = TEMPLATE_SET.has((data.template || "").toLowerCase())
    ? data.template.toLowerCase()
    : "modern";

  const basePayload = buildCvPayload(data);
  let payload = basePayload;
  let aiEnhancement = null;
  const aiApplied = [];

  if (!basePayload.titulo || !basePayload.resumo || basePayload.resumo.length < 80 || !Object.keys(basePayload.competencias || {}).length) {
    aiEnhancement = await enhanceCvData({
      nome: basePayload.nome,
      titulo: basePayload.titulo,
      resumo: basePayload.resumo,
      experiencia: basePayload.experiencia,
      formacao: basePayload.formacao,
      competencias: basePayload.competencias,
      idiomas: basePayload.idiomas,
      certificacoes: basePayload.certificacoes,
    }).catch(() => null);

    payload = mergeAiEnhancements(basePayload, aiEnhancement?.data);

    if (payload.titulo && payload.titulo !== basePayload.titulo) {
      await upsertCvField(sessionId, "titulo", payload.titulo);
      aiApplied.push("titulo");
    }
    if (payload.resumo && payload.resumo !== basePayload.resumo) {
      await upsertCvField(sessionId, "resumo", payload.resumo);
      aiApplied.push("resumo");
    }
    if (payload.competencias && JSON.stringify(payload.competencias) !== JSON.stringify(basePayload.competencias)) {
      const lines = Object.entries(payload.competencias)
        .map(([category, items]) => `${category}: ${items.join(", ")}`)
        .join("\n");
      await upsertCvField(sessionId, "competencias", lines);
      aiApplied.push("competencias");
    }
  }

  return {
    payload,
    template,
    photoBuffer: decodePhoto(payload.photoBase64),
    aiEnhancement,
    aiApplied,
  };
}

export async function startCvWizard(userId, chatJid) {
  const existing = await getActiveCvSession(userId, chatJid);
  if (existing) {
    await closeCvSession(existing.id);
  }

  const sessionId = await createCvSession(userId, chatJid, "modern");
  if (!sessionId) {
    throw new Error("Nao foi possivel iniciar a sessao de CV.");
  }

  await updateCvSession(sessionId, {
    step: 0,
    lastPromptedField: CV_STEPS[0].key,
  });

  await logCommand(userId, "!cv", {
    chatJid,
    source: "manual",
    status: "started",
    metadata: { sessionId },
  });

  return {
    sessionId,
    text:
      "Vamos montar o seu CV passo a passo. Pode responder uma pergunta de cada vez. Campos opcionais podem ser saltados com pular. Onde fizer sentido, eu completo e reescrevo com IA.\n\n" +
      getStepPrompt(0),
  };
}

export async function cancelCvWizard(userId, chatJid) {
  const session = await getActiveCvSession(userId, chatJid);
  if (!session) {
    return "Nao existe nenhuma sessao de CV ativa nesta conversa.";
  }

  await closeCvSession(session.id);
  return "Sessao de CV cancelada. Quando quiser recomecar, envie !cv.";
}

export async function getCvWizardStatus(userId, chatJid) {
  const session = await getActiveCvSession(userId, chatJid);
  if (!session) {
    return null;
  }

  const currentStep = CV_STEPS[session.step];
  return {
    session,
    text: `Sessao de CV ativa. Passo atual: ${session.step + 1}/${CV_STEPS.length}${currentStep ? ` (${currentStep.key})` : ""}.`,
  };
}

export async function consumeCvWizardInput(userId, chatJid, input) {
  const session = await getActiveCvSession(userId, chatJid);
  if (!session) return null;

  const text = normalizeText(input.text);
  const lower = text.toLowerCase();
  if (["cancelar", "!cv cancelar", "!cancelar"].includes(lower)) {
    await closeCvSession(session.id);
    return { completed: false, text: "Sessao de CV cancelada." };
  }

  const step = CV_STEPS[session.step];
  if (!step) {
    await closeCvSession(session.id);
    return { completed: false, text: "A sessao de CV ficou inconsistente e foi encerrada. Envie !cv para iniciar novamente." };
  }

  if (step.expectsImage && !input.hasImage && !isSkip(text)) {
    return {
      completed: false,
      text: "Neste passo preciso que envie uma foto sua ou escreva pular para continuar sem imagem.",
    };
  }

  if (!step.expectsImage && !text) {
    return {
      completed: false,
      text: `Ainda preciso da sua resposta para ${step.key}.`,
    };
  }

  try {
    await saveAnswer(session.id, step, input);
  } catch (err) {
    return {
      completed: false,
      text: err.message,
    };
  }

  const nextStepIndex = session.step + 1;
  if (nextStepIndex < CV_STEPS.length) {
    await updateCvSession(session.id, {
      step: nextStepIndex,
      lastPromptedField: CV_STEPS[nextStepIndex].key,
    });

    return {
      completed: false,
      text: `Guardado.\n\n${getStepPrompt(nextStepIndex)}`,
    };
  }

  const finalCv = await finalizeCvPayload(session.id);
  await closeCvSession(session.id);

  return {
    completed: true,
    sessionId: session.id,
    template: finalCv.template,
    payload: finalCv.payload,
    photoBuffer: finalCv.photoBuffer,
    aiEnhancement: finalCv.aiEnhancement,
    aiApplied: finalCv.aiApplied,
    text: "Todos os dados foram guardados. Estou a gerar o seu CV agora.",
  };
}

export async function generateCvPdf(payload, template = "modern", photoBuffer = null) {
  let response;

  if (photoBuffer) {
    const formData = new FormData();
    formData.append("data", JSON.stringify(payload));
    formData.append("template", template);
    formData.append("photo", new Blob([photoBuffer], { type: "image/jpeg" }), "cv-photo.jpg");

    response = await fetch(`${API}/generate-cv`, {
      method: "POST",
      body: formData,
    });
  } else {
    response = await fetch(`${API}/generate-cv`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        data: payload,
        template,
      }),
    });
  }

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || `HTTP ${response.status}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  const disposition = response.headers.get("content-disposition") || "";
  const match = disposition.match(/filename="?([^"]+)"?/i);
  const filename = match ? match[1] : "cv.pdf";

  return { buffer, filename, mimetype: "application/pdf" };
}

export function shouldStartCvFlow(text) {
  return /\b(cv|curriculo|resume)\b/i.test(normalizeText(text));
}
