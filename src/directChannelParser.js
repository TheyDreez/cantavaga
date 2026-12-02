const crypto = require('crypto');
const {
  canonicalizeUrl,
  buildCanonicalId,
  normalizeText,
  stripHtmlToText
} = require('./jobValidator');
const {
  inferLevels,
  inferWorkMode,
  extractTechs,
  parseDateSafe,
  decodeHtmlEntities,
  cleanSnippet,
  TECH_KEYWORDS_FALLBACK
} = require('./jobSources');
const {
  isBlocklistedCompany,
  sanitizeDashes
} = require('./gringaEngine');

const MAX_CHANNEL_JOBS = 400;

const FREE_WEBMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'hotmail.com',
  'hotmail.com.br',
  'outlook.com',
  'outlook.com.br',
  'live.com',
  'msn.com',
  'yahoo.com',
  'yahoo.com.br',
  'icloud.com',
  'me.com',
  'uol.com.br',
  'bol.com.br',
  'terra.com.br',
  'ig.com.br',
  'globo.com',
  'r7.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'aol.com',
  'zoho.com'
]);

const IGNORED_EMAIL_LOCALS = new Set([
  'noreply',
  'no-reply',
  'no_reply',
  'donotreply',
  'do-not-reply',
  'naoresponda',
  'nao-responda',
  'mailer-daemon',
  'postmaster',
  'bounce',
  'bounces',
  'support',
  'suporte',
  'help',
  'helpdesk',
  'abuse',
  'privacy',
  'privacidade',
  'lgpd',
  'dpo',
  'sac',
  'ouvidoria',
  'atendimento',
  'billing',
  'cobranca',
  'fiscal',
  'admin',
  'webmaster',
  'unsubscribe',
  'notifications',
  'notification',
  'alerta',
  'alertas',
  'bot',
  'example',
  'exemplo',
  'test',
  'teste',
  'seuemail',
  'seunome',
  'email',
  'nome'
]);

const IGNORED_EMAIL_DOMAINS = new Set([
  'example.com',
  'exemplo.com',
  'exemplo.com.br',
  'test.com',
  'teste.com',
  'domain.com',
  'dominio.com',
  'dominio.com.br',
  'email.com',
  'suaempresa.com',
  'suaempresa.com.br',
  'empresa.com',
  'sentry.io',
  'wixpress.com',
  'whatsapp.com',
  'telegram.org',
  'github.com',
  'users.noreply.github.com',
  'googleusercontent.com'
]);

const BLOCKLISTED_EMAIL_DOMAIN_STEMS = [
  'bairesdev',
  'turing.com',
  'outlier',
  'scale.com',
  'remotasks',
  'dataannotation',
  'mindrift',
  'crossover',
  'jobgether',
  'lensa',
  'canonical',
  'micro1',
  'mercor',
  'alignerr',
  'appen',
  'telusinternational',
  'telusdigital'
];

const SELF_OR_SOCIAL_URL_REGEX =
  /https?:\/\/(?:www\.)?(?:whatsapp\.com\/channel|chat\.whatsapp\.com|t\.me\/|telegram\.me\/|instagram\.com\/|facebook\.com\/|youtube\.com\/|youtu\.be\/|tiktok\.com\/)/i;

const ATS_URL_PRIORITY_REGEX =
  /(?:gupy\.io|solides\.com\.br|solides\.jobs|linkedin\.com\/jobs|greenhouse\.io|lever\.co|ashbyhq\.com|vagas\.com\.br|kenoby|inhire|quickin|recrutei|workable\.com|breezy\.hr|trampos\.co|programathor\.com\.br|remotar\.com\.br|totvs\.app|abler\.com\.br|pandape)/i;

const PROMO_SPAM_REGEX =
  /\b(compre agora|inscreva-se no curso|matriculas abertas|black friday|cupom de desconto|bootcamp gratuito|curso completo|aula gratuita|ebook gratuito|e-book gratuito|sorteio|fature|ganhe dinheiro|renda extra|desconto exclusivo|link na bio|grupo vip|adquira ja|vagas limitadas no curso)\b/i;

const SAP_ERP_ONLY_REGEX =
  /\b(sap|abap|s\/4hana|s4hana|sap\s+fi|sap\s+co|sap\s+mm|sap\s+sd|sap\s+pp|sap\s+basis|sap\s+b1|protheus|advpl|datasul)\b/i;

const CORE_DEV_TECH_REGEX =
  /\b(node\.?js|python|react|next\.?js|angular|vue|java\b(?!script)|c#|\.net|golang|\bgo\b|php|laravel|ruby|rails|typescript|javascript|flutter|dart|kotlin|swift|aws|azure|gcp|docker|kubernetes|k8s|terraform|devops|sre|qa|cypress|playwright|selenium|data\s+engineer|machine\s+learning|llm|ia|ai|rust|elixir|postgresql|mysql|mongodb|backend|back-end|frontend|front-end|fullstack|full-stack|software\s+engineer|desenvolvedor|programador)\b/i;

const NON_IT_ROLE_REGEX =
  /\b(recepcionista|porteiro|copeiro|garcom|motorista|vendedor|caixa|telemarketing|balconista|faxineiro|auxiliar de limpeza|pedreiro|eletricista|mecanico|enfermeiro|farmaceutico|nutricionista|psicologo|advogado|contabilidade|auxiliar administrativo|representante comercial|executivo de vendas|promotor de vendas)\b/i;

const channelJobsStore = new Map();
const channelStats = {
  totalReceived: 0,
  ingested: 0,
  updated: 0,
  rejectedSpam: 0,
  rejectedBlocklist: 0,
  rejectedNoContact: 0,
  rejectedSapOrNonTech: 0,
  byChannel: {}
};

function isCorporateEmailDomain(email) {
  if (!email || typeof email !== 'string') return false;
  const parts = email.trim().toLowerCase().split('@');
  if (parts.length !== 2) return false;
  const domain = parts[1];
  return Boolean(domain && !FREE_WEBMAIL_DOMAINS.has(domain) && !IGNORED_EMAIL_DOMAINS.has(domain));
}

function isValidDirectRecruiterEmail(rawEmail) {
  if (!rawEmail || typeof rawEmail !== 'string') return false;
  const email = rawEmail.trim().toLowerCase().replace(/[.,;:!?)'"]+$/, '');
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || !domain || !domain.includes('.')) return false;
  if (/\.(png|jpg|jpeg|gif|svg|webp|css|js|pdf|wix)$/i.test(domain)) return false;

  const cleanLocal = local.replace(/\+.*$/, '');
  if (IGNORED_EMAIL_LOCALS.has(cleanLocal) || IGNORED_EMAIL_LOCALS.has(local)) return false;
  if (IGNORED_EMAIL_DOMAINS.has(domain)) return false;
  if (BLOCKLISTED_EMAIL_DOMAIN_STEMS.some((stem) => domain.includes(stem))) return false;
  if (local.includes('noreply') || local.includes('no-reply') || local.includes('naoresponda')) return false;

  return true;
}

function extractDirectEmailAndSubject(rawText) {
  const text = sanitizeDashes(decodeHtmlEntities(String(rawText || '').slice(0, 20000)));
  if (!text) return { applyEmail: null, applySubject: null, allEmails: [] };

  const mailtoMatches = [...text.matchAll(/mailto:([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})(?:\?([^ \n\r"'<>]+))?/gi)];
  const explicitContextMatches = [
    ...text.matchAll(
      /(?:envie|enviar|mande|encaminhe|candidat[a-z]*|curriculo|currículo|cv|resume|interessados|apply(?:\s+at|\s+to)?|send\s+(?:your\s+)?(?:cv|resume|application)\s+to|e-?mail\s+para\s+(?:candidatura|envio|cv))\b[^\n\r@]{0,65}?([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/gi
    )
  ];
  const trailingContextMatches = [
    ...text.matchAll(
      /([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})[^\n\r]{0,45}?\b(?:curriculo|currículo|cv|resume|candidat[a-z]*|assunto|subject)\b/gi
    )
  ];

  const cleanEmailAddr = (raw) => String(raw || '').trim().toLowerCase().replace(/[.,;:!?)'"]+$/, '');

  const candidates = [];
  const mailtoSubjectsByEmail = new Map();
  const explicitRecruiterSet = new Set();

  for (const mm of mailtoMatches) {
    const addr = cleanEmailAddr(mm[1]);
    if (!addr) continue;
    candidates.push(addr);
    explicitRecruiterSet.add(addr);
    if (mm[2] && !mailtoSubjectsByEmail.has(addr)) {
      try {
        const sp = new URLSearchParams(mm[2]);
        const sub = sp.get('subject');
        if (sub && sub.trim()) {
          mailtoSubjectsByEmail.set(addr, sanitizeDashes(sub.trim()).slice(0, 100));
        }
      } catch {
        // Ignore malformed mailto query
      }
    }
  }

  for (const em of explicitContextMatches) {
    const addr = cleanEmailAddr(em[1]);
    if (addr) {
      candidates.push(addr);
      explicitRecruiterSet.add(addr);
    }
  }

  for (const tm of trailingContextMatches) {
    const addr = cleanEmailAddr(tm[1]);
    if (addr) {
      candidates.push(addr);
      explicitRecruiterSet.add(addr);
    }
  }

  const validEmails = [];
  const seen = new Set();
  for (const cleaned of candidates) {
    if (cleaned && !seen.has(cleaned) && isValidDirectRecruiterEmail(cleaned)) {
      seen.add(cleaned);
      validEmails.push(cleaned);
    }
  }

  const rankEmail = (addr) =>
    (mailtoSubjectsByEmail.has(addr) ? 3 : explicitRecruiterSet.has(addr) ? 2 : 0) +
    (isCorporateEmailDomain(addr) ? 1 : 0);

  validEmails.sort((a, b) => rankEmail(b) - rankEmail(a));
  const applyEmail = validEmails[0] || null;

  let applySubject = (applyEmail && mailtoSubjectsByEmail.get(applyEmail)) || null;
  if (!applySubject) {
    const plainSubjectText = sanitizeDashes(
      decodeHtmlEntities(stripHtmlToText(text.replace(/<br\s*\/?>|<\/p>|<\/li>/gi, '\n')))
    );
    const subjectPatterns = [
      /(?:^|[\n\r.,;(\- ])(?:assunto\s+do\s+e-?mail|assunto|subject\s+line|subject)\s*[:=\-]\s*["'“”«»*]?([^"\n\r”»*]{3,90})/i,
      /(?:^|[\n\r.,;(\- ])(?:com\s+o\s+assunto|com\s+assunto|colocar\s+no\s+assunto|informar\s+no\s+assunto|mencionar\s+no\s+assunto)\s*[:=\-]?\s*["'“”«»*]?([^"\n\r”»*]{3,80})/i,
      /(?:with\s+the\s+subject|with\s+subject|subject\s+line)\s*[:=\-]?\s*["'“”«»]([^"\n\r”»]{3,80})["'“”«»]/i
    ];
    for (const pat of subjectPatterns) {
      const m = plainSubjectText.match(pat);
      if (m && m[1]) {
        let subj = m[1]
          .replace(/^(?:de|do|da|o|a)\s+/i, '')
          .replace(/["'“”«»*.,;<>\/]+$/g, '')
          .trim();
        if (
          subj.length >= 3 &&
          !/^https?:\/\//i.test(subj) &&
          !/^(?:or\s+body|to\s+|is\s+|of\s+|if\s+|when\s+|line\b|matter\b)/i.test(subj)
        ) {
          applySubject = sanitizeDashes(subj.slice(0, 90));
          break;
        }
      }
    }
  }

  return {
    applyEmail,
    applySubject: applySubject || null,
    allEmails: validEmails
  };
}

function extractExternalUrls(text, extraLinks = []) {
  const urls = [];
  const seen = new Set();

  const addCandidate = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const cleaned = raw.trim().replace(/[.,;!?)'"<>]+$/, '');
    if (!/^https?:\/\//i.test(cleaned)) return;
    if (SELF_OR_SOCIAL_URL_REGEX.test(cleaned)) return;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      urls.push(cleaned);
    }
  };

  for (const l of Array.isArray(extraLinks) ? extraLinks : []) {
    addCandidate(l);
  }

  const textMatches = String(text || '').match(/https?:\/\/[^\s"'<>()]+/gi) || [];
  for (const u of textMatches) {
    addCandidate(u);
  }

  urls.sort((a, b) => Number(ATS_URL_PRIORITY_REGEX.test(b)) - Number(ATS_URL_PRIORITY_REGEX.test(a)));
  return urls;
}

function extractSalaryFromChannelText(text) {
  const s = sanitizeDashes(String(text || ''));
  const brlMatch =
    s.match(/R\$\s?[\d.,]+(?:\s*(?:k|mil))?(?:\s*(?:a|ate|-)\s*R?\$?\s?[\d.,]+(?:\s*(?:k|mil))?)?/i) ||
    s.match(/~?\s*\d{1,2}(?:[.,]\d)?k\s*(?:a|ate|-)\s*\d{1,2}(?:[.,]\d)?k(?:\s*(?:PJ|CLT))?/i);
  if (brlMatch) return brlMatch[0].trim();

  const fxMatch = s.match(/(?:USD|EUR|US\$|€|£|\$)\s?[\d.,]+k?(?:\s*(?:-|to|a)\s*(?:USD|EUR|US\$|€|£|\$)?\s?[\d.,]+k?)?(?:\/(?:mo|mes|m[eê]s|yr|ano|h|hr))?/i);
  if (fxMatch) return fxMatch[0].trim();

  return null;
}

function inferChannelTitle(lines, rawText) {
  for (const line of lines) {
    const labeled = line.match(
      /^(?:[*_•\-\s]*(?:vaga|cargo|oportunidade|posicao|posição|role|position|titulo|título)\s*[:\-]\s*)(.+)$/i
    );
    if (labeled && labeled[1]) {
      const candidate = labeled[1].replace(/[*_#]+/g, '').trim();
      if (candidate.length >= 4) return candidate.slice(0, 120);
    }
  }

  for (const line of lines.slice(0, 5)) {
    const clean = line
      .replace(/^(?:[^\w\s[#*]|\uFE0F|\u200D)+/gu, '')
      .replace(/^\s*(?:\[?(?:vaga|oportunidade|urgente|remoto|hibrido|presencial)\]?\s*[:\-]?\s*)/i, '')
      .replace(/[*_`]+/g, '')
      .trim();

    const beforeEmail = clean
      .split(/\s*(?:[-|]|com\s+assunto)\s+(?:enviar|mande|envie|candidat|cv|curriculo|currículo|para\s+[A-Z0-9._%+-]+@)/i)[0]
      .replace(/\s*-\s*$/, '')
      .trim();
    const candidate = beforeEmail || clean;

    if (
      candidate.length >= 6 &&
      candidate.length <= 120 &&
      !/^(ola|oi|bom dia|boa tarde|boa noite|fala pessoal|pessoal|confira|inscreva-se|http|mailto:)/i.test(
        normalizeText(candidate)
      ) &&
      !/@/.test(candidate)
    ) {
      return candidate.slice(0, 120);
    }
  }

  const techMatch = extractTechs([], [rawText]);
  if (techMatch.length > 0) {
    return `Desenvolvedor(a) ${techMatch.slice(0, 2).join(' / ')}`;
  }
  return 'Vaga em Tecnologia';
}

function inferChannelCompany(lines, applyEmail, fallbackName) {
  for (const line of lines) {
    const m = line.match(/^(?:[*_•\-\s]*(?:empresa|company|cliente|consultoria|contratante)\s*[:\-]\s*)(.+)$/i);
    if (m && m[1]) {
      const comp = m[1].replace(/[*_]+/g, '').trim();
      if (comp.length >= 2 && comp.length <= 70) return comp;
    }
  }

  if (applyEmail && isCorporateEmailDomain(applyEmail)) {
    const domain = applyEmail.split('@')[1] || '';
    const stem = domain.split('.')[0] || '';
    if (stem && stem.length >= 2) {
      return stem.charAt(0).toUpperCase() + stem.slice(1);
    }
  }

  return fallbackName || 'Empresa via Canal';
}

function inferChannelLocation(lines, text, workMode) {
  for (const line of lines) {
    const m = line.match(/^(?:[*_•\-\s]*(?:local|localidade|cidade|location|modelo|regime)\s*[:\-]\s*)(.+)$/i);
    if (m && m[1]) {
      const loc = m[1].replace(/[*_]+/g, '').trim();
      if (loc.length >= 2 && loc.length <= 70) return loc;
    }
  }

  const cityUf = text.match(/\b([A-ZÀ-Ú][a-zà-ú]+(?:\s+[A-ZÀ-Ú][a-zà-ú]+){0,2})\s*[\/\-]\s*(SP|RJ|MG|PR|RS|SC|BA|CE|PE|DF|GO|ES|MT|MS)\b/);
  if (cityUf) {
    return `${cityUf[1]} - ${cityUf[2]}`;
  }

  return workMode === 'remoto' ? 'Remoto' : 'Brasil';
}

function analyzeChannelJobPost(rawText, meta = {}) {
  const decoded = sanitizeDashes(decodeHtmlEntities(stripHtmlToText(String(rawText || '').replace(/<br\s*\/?>/gi, '\n'))));
  const plainText = decoded.replace(/\r/g, '').trim();

  if (!plainText || plainText.length < 20) {
    return { accepted: false, reason: 'too_short', job: null };
  }

  const { applyEmail, applySubject } = extractDirectEmailAndSubject(
    `${plainText} ${(meta.links || []).join(' ')}`
  );
  const externalUrls = extractExternalUrls(plainText, meta.links || []);
  const primaryExternalUrl = externalUrls[0] || null;

  if (!applyEmail && !primaryExternalUrl) {
    return { accepted: false, reason: 'missing_contact_and_link', job: null };
  }

  const hasApplyIntent = /\b(enviar\s+cv|curriculo|currículo|candidatar|vaga|oportunidade|remoto|clt|pj|estagio|estágio|salario|salário|requisitos|assunto|subject|apply)\b/i.test(
    plainText
  );
  if (PROMO_SPAM_REGEX.test(plainText) && !applyEmail && (!primaryExternalUrl || !ATS_URL_PRIORITY_REGEX.test(primaryExternalUrl))) {
    return { accepted: false, reason: 'promo_or_spam', job: null };
  }
  if (!applyEmail && !hasApplyIntent && (!primaryExternalUrl || !ATS_URL_PRIORITY_REGEX.test(primaryExternalUrl))) {
    return { accepted: false, reason: 'non_job_announcement', job: null };
  }

  const lines = plainText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const title = inferChannelTitle(lines, plainText);
  const company = inferChannelCompany(lines, applyEmail, meta.defaultCompany);

  if (isBlocklistedCompany(company, `${title} ${plainText.slice(0, 400)}`, primaryExternalUrl || '')) {
    return { accepted: false, reason: 'blocklisted_company', job: null };
  }

  const hasSap = SAP_ERP_ONLY_REGEX.test(`${title} ${plainText}`);
  const hasCoreDev = CORE_DEV_TECH_REGEX.test(`${title} ${plainText}`);
  const isSapOnly = hasSap && !hasCoreDev;
  const allowSap = Boolean(meta.includeSap || (meta.query && /\bsap\b/i.test(meta.query)));

  if (isSapOnly && !allowSap) {
    return { accepted: false, reason: 'sap_only_filtered', job: null };
  }

  const hasTechSignal = TECH_KEYWORDS_FALLBACK.test(`${title} ${plainText}`) || hasCoreDev || (hasSap && allowSap);
  if (!hasTechSignal || (NON_IT_ROLE_REGEX.test(title) && !hasCoreDev)) {
    return { accepted: false, reason: 'non_tech_role', job: null };
  }

  const techs = extractTechs([], [title, plainText]);
  const workMode = inferWorkMode(null, [title, plainText]);
  const levels = inferLevels(title, [], plainText);
  const location = inferChannelLocation(lines, plainText, workMode);
  const salary = extractSalaryFromChannelText(plainText);

  const source = meta.source || 'whatsapp_channel';
  const channelId = meta.channelCode || meta.channel || meta.remoteJid || 'channel';
  const msgId =
    meta.postId ||
    meta.messageId ||
    crypto.createHash('sha1').update(`${channelId}:${plainText.slice(0, 200)}`).digest('hex').slice(0, 12);

  const permalink = meta.permalink || (source === 'telegram' ? `https://t.me/${channelId}/${msgId}` : null);
  const resolvedUrl = primaryExternalUrl || permalink || (applyEmail ? `mailto:${applyEmail}` : '');
  const canonicalUrl = primaryExternalUrl ? canonicalizeUrl(primaryExternalUrl) : permalink ? canonicalizeUrl(permalink) : null;

  const canonicalId =
    buildCanonicalId({
      canonicalUrl: primaryExternalUrl ? canonicalUrl : null,
      url: primaryExternalUrl || '',
      source,
      sourceId: `${channelId}:${msgId}`
    }) ||
    (applyEmail
      ? `email:${crypto
          .createHash('sha1')
          .update(`${applyEmail}:${normalizeText(title).slice(0, 60)}`)
          .digest('hex')
          .slice(0, 14)}`
      : `${source}:${channelId}:${msgId}`);

  const legacyIds = [`${source}:${channelId}:${msgId}`];
  if (canonicalId && !legacyIds.includes(canonicalId)) legacyIds.push(canonicalId);
  if (canonicalUrl && !legacyIds.includes(canonicalUrl)) legacyIds.push(canonicalUrl);

  const publishedAt = parseDateSafe(meta.publishedAt || meta.timestamp) || new Date().toISOString();
  const language = meta.language || (/\b(remote|salary|apply|requirements|years of experience)\b/i.test(plainText) && !/\b(vaga|curriculo|currículo|enviar|remoto|salario|salário)\b/i.test(plainText) ? 'en' : 'pt');

  const sourceLabel =
    meta.sourceLabel ||
    (source === 'telegram'
      ? `Telegram (@${channelId})`
      : meta.channelName
      ? `Canal WhatsApp (${meta.channelName})`
      : 'Canal WhatsApp');

  const levelDisplayMap = {
    estagio: 'Estágio',
    junior: 'Júnior',
    pleno: 'Pleno',
    senior: 'Sênior',
    geral: 'Geral'
  };
  const nivelText = levels.map((l) => levelDisplayMap[l] || l).join(' / ');
  const snippet = cleanSnippet(plainText, 420);

  const job = {
    id: `${source}:${channelId}:${msgId}`,
    sourceId: `${channelId}:${msgId}`,
    canonicalId,
    canonicalUrl,
    legacyIds,
    source,
    sourceLabel,
    channelCode: meta.channelCode || null,
    channelJid: meta.remoteJid || null,
    language,
    title: sanitizeDashes(title),
    company: sanitizeDashes(company),
    level: levels[0] || 'geral',
    levels,
    workMode,
    isRemote: workMode === 'remoto',
    location: sanitizeDashes(location),
    salary: salary ? sanitizeDashes(salary) : null,
    techs,
    isSapOnly,
    url: resolvedUrl,
    applyUrl: primaryExternalUrl,
    sourceUrl: permalink,
    applyEmail,
    applySubject,
    applyContact: applyEmail,
    hasDirectEmail: Boolean(applyEmail),
    isCorporateEmail: applyEmail ? isCorporateEmailDomain(applyEmail) : false,
    platform: primaryExternalUrl ? 'Canal / ATS' : source === 'telegram' ? 'Telegram' : 'WhatsApp Channel',
    publishedAt,
    createdAt: publishedAt,
    descriptionSnippet: snippet,
    highDemand: false,

    // Backward-compatible legacy aliases
    nano_id: canonicalId,
    titulo_vaga: sanitizeDashes(title),
    nome_empresa: sanitizeDashes(company),
    nivel_vaga: nivelText,
    nivel: nivelText,
    cargo: '',
    forma_trabalho: workMode,
    local: sanitizeDashes(location),
    salario: salary ? sanitizeDashes(salary) : null,
    plataforma: sourceLabel,
    link_vaga: resolvedUrl,
    requisitos_tecnicos: techs.join('; '),
    descricao_vaga: snippet,
    alto_indice_candidaturas: false,
    vaga_encerrada: false
  };

  return { accepted: true, reason: 'accepted', job };
}

function parseChannelJobPost(rawText, meta = {}) {
  const res = analyzeChannelJobPost(rawText, meta);
  return res.accepted ? res.job : null;
}

function extractTextFromBaileysPayload(msgPayload) {
  if (!msgPayload) return { text: '', remoteJid: null, id: null, timestamp: null };
  if (typeof msgPayload === 'string') {
    return { text: msgPayload, remoteJid: null, id: null, timestamp: null };
  }

  const m = msgPayload.message || msgPayload;
  const text =
    msgPayload.text ||
    msgPayload.caption ||
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    '';

  const remoteJid = msgPayload.key?.remoteJid || msgPayload.remoteJid || null;
  const id = msgPayload.key?.id || msgPayload.key?.server_id || msgPayload.id || null;
  const rawTs = msgPayload.messageTimestamp || msgPayload.timestamp || null;
  const timestamp =
    rawTs !== null && rawTs !== undefined
      ? typeof rawTs === 'object' && typeof rawTs.toNumber === 'function'
        ? rawTs.toNumber()
        : Number(rawTs)
      : null;

  return { text: String(text || '').trim(), remoteJid, id, timestamp };
}

function storeChannelJob(job) {
  if (!job || !job.canonicalId) return false;
  const existed = channelJobsStore.has(job.canonicalId);
  if (existed) {
    channelJobsStore.delete(job.canonicalId);
    channelStats.updated += 1;
  } else {
    channelStats.ingested += 1;
  }
  channelJobsStore.set(job.canonicalId, job);

  while (channelJobsStore.size > MAX_CHANNEL_JOBS) {
    const oldestKey = channelJobsStore.keys().next().value;
    if (oldestKey === undefined) break;
    channelJobsStore.delete(oldestKey);
  }
  return !existed;
}

function ingestWhatsAppChannelMessage(msgPayload, channelMeta = {}) {
  const extracted = extractTextFromBaileysPayload(msgPayload);
  const channelKey = channelMeta.code || channelMeta.jid || extracted.remoteJid || 'unknown';

  channelStats.totalReceived += 1;
  if (!channelStats.byChannel[channelKey]) {
    channelStats.byChannel[channelKey] = {
      name: channelMeta.name || channelKey,
      code: channelMeta.code || null,
      jid: channelMeta.jid || extracted.remoteJid || null,
      received: 0,
      ingested: 0,
      rejected: 0,
      lastIngestedAt: null
    };
  }
  const chStat = channelStats.byChannel[channelKey];
  chStat.received += 1;

  if (!extracted.text) {
    channelStats.rejectedNoContact += 1;
    chStat.rejected += 1;
    return { accepted: false, reason: 'empty_message', job: null };
  }

  const res = analyzeChannelJobPost(extracted.text, {
    source: 'whatsapp_channel',
    channel: channelMeta.code || extracted.remoteJid || 'whatsapp',
    channelCode: channelMeta.code || null,
    channelName: channelMeta.name || null,
    remoteJid: extracted.remoteJid || channelMeta.jid || null,
    postId: extracted.id,
    timestamp: extracted.timestamp,
    permalink: channelMeta.code ? `https://whatsapp.com/channel/${channelMeta.code}` : null,
    includeSap: Boolean(channelMeta.includeSap)
  });

  if (!res.accepted) {
    chStat.rejected += 1;
    if (res.reason === 'promo_or_spam' || res.reason === 'non_job_announcement') {
      channelStats.rejectedSpam += 1;
    } else if (res.reason === 'blocklisted_company') {
      channelStats.rejectedBlocklist += 1;
    } else if (res.reason === 'missing_contact_and_link') {
      channelStats.rejectedNoContact += 1;
    } else {
      channelStats.rejectedSapOrNonTech += 1;
    }
    return res;
  }

  storeChannelJob(res.job);
  chStat.ingested += 1;
  chStat.lastIngestedAt = new Date().toISOString();
  return res;
}

function getWhatsAppChannelJobs(filterOpts = {}) {
  const all = Array.from(channelJobsStore.values()).reverse();
  const maxAgeDays = Number(filterOpts.maxAgeDays) > 0 ? Number(filterOpts.maxAgeDays) : 0;
  const maxAgeMs = maxAgeDays * 86400000;
  const now = Date.now();

  const channelCode = filterOpts.channelCode ? String(filterOpts.channelCode).trim() : null;
  const channelJid = filterOpts.channelJid ? String(filterOpts.channelJid).trim() : null;
  const directEmailOnly = Boolean(filterOpts.directEmailOnly);
  const query = normalizeText(filterOpts.query || filterOpts.tech || '');
  const level = normalizeText(filterOpts.level || '');
  const limit = Number(filterOpts.limit) > 0 ? Number(filterOpts.limit) : all.length;

  const filtered = all.filter((j) => {
    if (channelCode && j.channelCode !== channelCode) return false;
    if (channelJid && j.channelJid !== channelJid) return false;
    if (directEmailOnly && !j.applyEmail) return false;
    if (j.isSapOnly && !filterOpts.includeSap && !query.includes('sap')) return false;
    if (maxAgeMs > 0 && j.publishedAt) {
      const ts = new Date(j.publishedAt).getTime();
      if (!Number.isNaN(ts) && now - ts > maxAgeMs) return false;
    }
    if (level && level !== 'all' && level !== 'todos') {
      if (!Array.isArray(j.levels) || !j.levels.includes(level)) return false;
    }
    if (query) {
      const hay = normalizeText(`${j.title} ${j.company} ${(j.techs || []).join(' ')} ${j.descriptionSnippet}`);
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  return filtered.slice(0, limit);
}

function getChannelIngestionStats() {
  return {
    storedCount: channelJobsStore.size,
    maxCapacity: MAX_CHANNEL_JOBS,
    totalReceived: channelStats.totalReceived,
    ingested: channelStats.ingested,
    updated: channelStats.updated,
    rejectedSpam: channelStats.rejectedSpam,
    rejectedBlocklist: channelStats.rejectedBlocklist,
    rejectedNoContact: channelStats.rejectedNoContact,
    rejectedSapOrNonTech: channelStats.rejectedSapOrNonTech,
    byChannel: { ...channelStats.byChannel }
  };
}

function exportChannelJobs() {
  return Array.from(channelJobsStore.values());
}

function hydrateChannelJobs(jobsArray = []) {
  if (!Array.isArray(jobsArray)) return 0;
  let loaded = 0;
  for (const job of jobsArray) {
    if (job && job.canonicalId && job.title) {
      channelJobsStore.set(job.canonicalId, job);
      loaded += 1;
    }
  }
  while (channelJobsStore.size > MAX_CHANNEL_JOBS) {
    const oldest = channelJobsStore.keys().next().value;
    if (oldest === undefined) break;
    channelJobsStore.delete(oldest);
  }
  return loaded;
}

function clearChannelJobs() {
  channelJobsStore.clear();
  channelStats.totalReceived = 0;
  channelStats.ingested = 0;
  channelStats.updated = 0;
  channelStats.rejectedSpam = 0;
  channelStats.rejectedBlocklist = 0;
  channelStats.rejectedNoContact = 0;
  channelStats.rejectedSapOrNonTech = 0;
  channelStats.byChannel = {};
}

module.exports = {
  MAX_CHANNEL_JOBS,
  FREE_WEBMAIL_DOMAINS,
  parseChannelJobPost,
  analyzeChannelJobPost,
  ingestWhatsAppChannelMessage,
  getWhatsAppChannelJobs,
  getChannelIngestionStats,
  exportChannelJobs,
  hydrateChannelJobs,
  clearChannelJobs,
  extractDirectEmailAndSubject,
  isCorporateEmailDomain,
  isValidDirectRecruiterEmail,
  extractExternalUrls
};
