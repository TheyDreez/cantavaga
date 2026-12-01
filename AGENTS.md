# AGENTS.md (CantaVaga)

Guia rapido para qualquer agente de IA atuando neste repositorio. Leia isto primeiro em vez de varrer o projeto inteiro.

## Arquitetura
- `index.js`: entrypoint Node.js, servidor HTTP (`/health`, `/qr`, `/qr/auth`, `/api/gringa`, `/api/direct`, `/api/channels`, `/vaga/apinfo/:codvaga`), roteamento multi-transporte (`TRANSPORTS`) e loop do radar/outbox.
- `src/transports/`: contrato (`interface.js`), registro (`registry.js`) e adapter oficial de Telegram (`telegram.js`). WhatsApp (Baileys) e opcional via `TRANSPORTS=whatsapp` (BYO Number).
- `src/httpGuard.js`: rate limit por IP, semaforo isolado para `/api/*`, escape HTML, comparacao timing-safe e parsing de cookies/form.
- `src/shared/`: utilitarios compartilhados sem dependencia de dominio (`cache.js`, `text.js`).
- `src/jobSources.js`: coleta das 16 fontes BR/remoto.
- `src/gringaEngine.js`: motor de vagas internacionais (tracks `remote` e `visa`), `hotScore` e filtro configuravel de empresas e elegibilidade geografica (parse antes de cachear, sem HTML/XML bruto em memoria).
- `src/jobValidator.js`: validacao ativa de link com protecao anti-SSRF (bloqueia IPs privados/reservados e redirects internos), JSON-LD `validThrough`, `__NEXT_DATA__` Gupy e ponte POST do APInfo.
- `src/outbox.js` + `migrations/001_outbox.sql` + `migrations/002_hardening.sql`: fila duravel no PostgreSQL (`FOR UPDATE SKIP LOCKED`, prune automatico de 14 dias).
- `src/trafficGuard.js`: controle de acesso (`admin`, `group-admin`, `public`), cooldown 5s, limite de concorrencia e teto de memoria RSS com log.
- `src/commandTree.js` + `src/commandStore.js`: parser e persistencia de comandos (`!vagas`, `!gringa`, `!email`, `!salvas`, `!alertas`, `!reportar`).
- `src/storage.js` + `src/db.js` + `src/pgAuthState.js`: persistencia hibrida (JSON atomico local ou PostgreSQL com TLS configuravel e `WA_SESSION_ID`).

## Regras Operacionais
- **Testes:** rode `npm test` (`node --test`) antes de qualquer commit.
- **Producao 24/7:** NUNCA rode `npm start` localmente com `TRANSPORTS=whatsapp` enquanto uma instancia no Render estiver conectada ao mesmo numero (gera conflito de sessao Baileys).
- **Desvinculacao do numero pessoal:** prefira `TRANSPORTS=telegram` para instancias publicas. Nunca use numero pessoal com Baileys.
- **Seguranca:** NUNCA commite `auth_info/`, `.env`, `config.json` (com JIDs reais) ou `seen_jobs.json`. Use `.env.example` e `config.example.json`.
- **Estilo:** nao use travessao (em-dash ou en-dash) em mensagens do bot, docs ou codigo.
