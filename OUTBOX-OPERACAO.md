# Outbox e Operacao do Vaguinhas Zap

## Arquitetura de Entrega e Seguranca

1. Rode `npm test` com Node 22 ou superior para validar Traffic Guard, arvore de comandos, Outbox e validador de vagas.
2. Para testar a migracao e concorrencia real no PostgreSQL, use um banco descartavel: `TEST_DATABASE_URL="$URL_DO_BANCO_DE_TESTE" npm test`. O teste cria e remove um schema isolado.
3. No boot com `DATABASE_URL` configurado, o bot executa automaticamente `migrations/001_outbox.sql` (`vz_jobs`, `vz_alerts`, `vz_saved`, `vz_reports` e `vz_outbox`). Sem `DATABASE_URL`, o modo local continua operando normalmente com fallback em memoria.
4. Variaveis opcionais de controle fino no ambiente:
   - `WA_ADMIN_JIDS`: JIDs autorizados a rodar comandos globais no privado (alem de `fromMe`).
   - `WA_APPROVED_GROUP_JIDS`: lista opcional de grupos permitidos (quando vazia, usa `targetGroups` salvos na configuracao e permite ativar grupos pelo operador via `!vagas aqui` ou `!admin grupo ativar`).
   - `WA_AUTO_BROADCAST_ENABLED`: padrao `true` (defina `false` para desligar envios automaticos em grupos).
   - `WA_PRIVATE_ALERTS_ENABLED`: padrao `true` (envia apenas para quem ativou voluntariamente via `!alertas ligar`).
   - `WA_NEWSLETTER_ENABLED`: padrao `true` (defina `false` para pausar escuta de canais `@newsletter`).
   - `QR_TOKEN` e `WA_QR_WEB_ENABLED`: protegem a rota `/qr` com `Authorization: Bearer <token>` ou formulario `POST /qr/auth` (cookie `HttpOnly`, `SameSite=Strict`, `Max-Age=900`) e cabecalhos `no-store`.

## Arvore de Comandos Consolidada

- Publico (1 mensagem consolidada por busca, sem spam de mensagens soltas):
  - `!vagas`, `!vagas python remoto`, `!vagas sorocaba`, `!vagas sp`
  - `!gringa [stack]`, `!gringa visto [stack]`, `!vagas gringa python`, `!vagas visto europa`
  - `!email [stack]`, `!direto [stack]`, `!vagas direto python`
  - `!ajuda`
- Privado do usuario:
  - `!alertas`, `!alertas ligar python`, `!alertas desligar`
  - `!salvas`, `!salvas guardar ID`, `!salvas remover ID`
  - `!reportar ID fechou`, `!reportar ID pais`, `!reportar ID duplicada`, `!reportar ID suspeita`
- Operador (privado `fromMe` ou `WA_ADMIN_JIDS`):
  - `!admin status`, `!admin pausar`, `!admin retomar`, `!admin canais`
  - `!vagas status`, `!vagas filtro ...`, `!vagas fonte ...`, `!canais ...`
- Operador em grupo:
  - `!admin grupo ativar` / `!vagas aqui`
  - `!admin grupo pausar` / `!vagas parar`

## Inspecao da Fila no PostgreSQL

```sql
SELECT status, count(*) FROM vz_outbox GROUP BY status;
SELECT id, destination_id, delivery_kind, last_error, created_at
FROM vz_outbox WHERE status = 'unknown' ORDER BY id DESC LIMIT 30;
SELECT job_id, reason, count(*) FROM vz_reports GROUP BY job_id, reason;
```
