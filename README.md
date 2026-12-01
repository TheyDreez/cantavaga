<p align="center">
  <img src="docs/assets/mascot-banner.gif" alt="Amarelinha e Azulao no radar do CantaVaga" width="840" />
</p>

<h1 align="center">CantaVaga</h1>

<p align="center">
  Radar open source de vagas tech (Brasil, Remoto em USD/EUR e Visto na Europa) guiado pela <strong>Amarelinha</strong> e pelo <strong>Azulão</strong>, com validação ativa anti-vaga-encerrada, proteção anti-SSRF, fila durável no PostgreSQL e entrega multi-transporte para <strong>Telegram</strong>, <strong>WhatsApp (BYO Number)</strong> e <strong>API HTTP JSON</strong>.
</p>

---

## Quem são os mascotes?

Os dois pássaros do banner existem de verdade aqui em casa e deram nome para as duas metades da arquitetura do bot:

* **Amarelinha (o radar):** é uma canarinha fêmea super mansa e curiosa que vive inclinando a cabeça pra olhar tudo. Em engenharia de software, canário (*canary*) é quem dá o primeiro alerta. No projeto, ela representa o motor que varre os portais, valida se o link continua aberto e filtra ruído antes de salvar.
* **Azulão (a entrega):** tem um canto forte que dá pra ouvir de longe. No projeto, ele representa a fila durável (`outbox`) e os adaptadores de mensagem, cantando a vaga boa no Telegram ou no grupo assim que ela passa na triagem.

---

## Principais Recursos

* **Multi-transporte sem depender de número pessoal:** escolha o modo via `TRANSPORTS=telegram`, `TRANSPORTS=api`, `TRANSPORTS=whatsapp` ou combinações (`telegram,whatsapp`).
* **Motor Brasil + Remoto Geral:** agrega vagas de ATS diretos (`br_ats`: Greenhouse, Lever e Ashby), repositórios tech brasileiros no GitHub, portais nacionais, canais públicos do Telegram e feeds remotos globais.
* **Motor Gringa Quente (`!gringa` / `/gringa`):** separa vagas em 2 trilhas (`remote` em USD/EUR elegível para quem mora no Brasil/LATAM e `visa` com relocação na Europa), pontua por `hotScore` (0 a 100), filtra vagas restritas (`US Only`, `W-2 only`) e aplica filtro configurável de empresas e modelos de contratação (`companyBlocklist`).
* **Vagas com e-mail direto (`!email` / `/email`):** busca vagas no bot com e-mail direto de recrutadores ou fundadores e assunto sugerido, descartando endereços `noreply`. Na API HTTP (`GET /api/direct`), o endpoint fica protegido por `API_KEY` por padrão (`PUBLIC_DIRECT_EMAIL_API=false`) para respeitar a LGPD e evitar coleta automatizada por terceiros.
* **Validação ativa de link aberto + proteção anti-SSRF:** verifica status HTTP, segue redirects manualmente bloqueando IPs privados/reservados e endpoints de metadata de nuvem (`src/jobValidator.js`), checa `JobPosting.validThrough` em JSON-LD e inspeciona estado estruturado em ATS (Gupy, Solides, Greenhouse, Lever, Ashby e outros).
* **Fila durável (Transactional Outbox) + Traffic Guard:** fila persistente no PostgreSQL com `FOR UPDATE SKIP LOCKED`, estados `pending`, `sending`, `sent`, `unknown` e `failed`, limpeza automática de registros antigos (14 dias), controle de acesso por escopo (`admin`, `group-admin`, `public`), rate limit por IP na API e teto de memória RSS (detalhes em `OUTBOX-OPERACAO.md`).

---

## Como Rodar (3 Modos)

### 1. Somente API HTTP (sem mensageiro)

```bash
cp .env.example .env
cp config.example.json config.json
npm install
TRANSPORTS=api npm start
```

Rotas disponíveis:
* `GET /health` -> status do serviço, transportes conectados, fontes ativas e `uptimeSec` (sem expor erros internos brutos). Rotas inexistentes retornam `404`.
* `GET /api/gringa` -> vagas internacionais ranqueadas por `hotScore`.
* `GET /api/gringa/portals` -> catálogo dos portais internacionais e status de integração.
* `GET /api/direct` -> vagas com e-mail direto (exige `Authorization: Bearer <API_KEY>` ou `X-API-Key` quando `PUBLIC_DIRECT_EMAIL_API=false`).
* `GET /api/channels` -> contagem agregada dos canais monitorados (detalhes completos exigem `API_KEY`).

### 2. Bot Oficial no Telegram (recomendado para uso público, gratuito e sem risco de banimento)

1. Crie seu bot no [@BotFather](https://t.me/BotFather) com `/newbot` e copie o token.
2. Para o bot ler comandos com `!` dentro de grupos (além de `/`), envie `/setprivacy` no `@BotFather`, selecione o bot e marque **Disable** (aproveite `/setcommands` para registrar o menu).
3. Configure as variáveis de ambiente e inicie:

```bash
TRANSPORTS=telegram \
TELEGRAM_BOT_TOKEN="SEU_TOKEN" \
TELEGRAM_ADMIN_IDS="SEU_ID_NUMERICO" \
npm start
```

### 3. WhatsApp Self-Hosted (BYO Number com chip dedicado)

> **Aviso importante (Disclaimer):** a integração opcional com WhatsApp utiliza `@whiskeysockets/baileys` (cliente Web não oficial), o que contraria os Termos de Serviço da plataforma e pode causar bloqueio da conta. **Nunca utilize seu número pessoal.** Use exclusivamente um chip pré-pago/eSIM dedicado em instância própria, ou prefira o modo oficial do Telegram.

1. Defina `TRANSPORTS=whatsapp`, `DATABASE_URL` (opcional, com suporte a namespace `WA_SESSION_ID`), `QR_TOKEN` e `WA_QR_WEB_ENABLED=true` apenas durante o pareamento.
2. Autentique na rota `/qr` via header `Authorization: Bearer <QR_TOKEN>` ou pelo formulário `POST /qr/auth` (que grava cookie `HttpOnly; SameSite=Strict`). O token nunca é aceito na query string da URL nem impresso nos logs.
3. Após parear, volte `WA_QR_WEB_ENABLED=false`.

---

## Docker Compose (Ambiente Completo com PostgreSQL 16)

```bash
cp .env.example .env
cp config.example.json config.json
docker compose up --build
```

O `Dockerfile` executa com usuário não-root (`node`), `npm ci --omit=dev` e `HEALTHCHECK` apontando para `/health`.

---

## Deploy na Nuvem (Render Blueprint)

1. Faça fork deste repositório.
2. No [Render](https://render.com), crie um novo **Blueprint** apontando para o seu fork (`render.yaml`).
3. Preencha `DATABASE_URL`, `TRANSPORTS` (`telegram`, `api` ou `whatsapp`) e os tokens correspondentes.

---

## Comandos do Bot (Telegram `/` ou `!` e WhatsApp `!`)

* **Público:** `!vagas [termos]`, `!vagas remoto|sp|sorocaba`, `!gringa [stack]`, `!gringa visto [stack]`, `!gringa portais`, `!email [br|gringa] [stack]`, `!ajuda`
* **Privado:** `!alertas ligar [termos]`, `!alertas desligar`, `!salvas`, `!salvas guardar ID`, `!salvas remover ID`, `!reportar ID fechou|pais|duplicada|suspeita`
* **Operador:** `!admin status`, `!admin pausar`, `!admin retomar`, `!admin canais`, `!admin grupo ativar`, `!admin grupo pausar`, `!vagas fonte ...`, `!vagas filtro ...`

---

## Testes e Auditoria de Fontes

```bash
npm test
TEST_DATABASE_URL="postgresql://postgres:test@localhost:5432/vaguinhas" npm test
npm run audit:sources
```

## Licença

Distribuído sob a licença MIT. Consulte [LICENSE](LICENSE).
