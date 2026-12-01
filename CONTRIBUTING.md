# Contribuindo com o CantaVaga

Obrigado pelo interesse em contribuir!

## Requisitos
- Node.js >= 22 (CommonJS, sem transpiler)
- Docker e Docker Compose (opcional, recomendado para testar com PostgreSQL)

## Como rodar localmente

1. Copie `.env.example` para `.env` e ajuste as variaveis.
2. Para rodar sem numero pessoal (recomendado), use `TRANSPORTS=telegram` com um `TELEGRAM_BOT_TOKEN` gerado no `@BotFather`, ou `TRANSPORTS=api` para testar apenas a API HTTP.
3. Com Docker:
   ```bash
   docker compose up --build
   ```
4. Sem Docker (modo JSON local):
   ```bash
   npm ci
   TRANSPORTS=api npm start
   ```

## Testes obrigatorios

Rode sempre antes de abrir um Pull Request:
```bash
npm test
```

## Diretrizes de codigo e seguranca
- Nunca commite `.env`, `config.json`, `auth_info/`, `seen_jobs.json`, tokens ou JIDs reais.
- Nao use travessao (em-dash ou en-dash) em mensagens do bot, docs ou codigo.
- Mantenha a compatibilidade com Node 22 sem adicionar dependencias externas desnecessarias.
- Novas fontes de vagas devem incluir testes unitarios de parsing/validacao e respeitar a protecao anti-SSRF em `src/jobValidator.js`.
