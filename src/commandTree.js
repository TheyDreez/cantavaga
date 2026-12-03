'use strict';

const help =
  '*CantaVaga*\n' +
  '!vagas [termos] | Buscar vagas abertas\n' +
  '!vagas remoto / sp / sorocaba | Filtrar regiao\n' +
  '!gringa [stack] | Remoto USD/EUR elegivel ao Brasil\n' +
  '!gringa visto [stack] | Visto e relocacao na Europa\n' +
  '!email [stack] | Vagas com e-mail direto do recrutador\n' +
  '!alertas | Alertas diarios no privado\n' +
  '!salvas | Guardar ou ver vagas (no privado)\n' +
  '!reportar ID fechou | Sinalizar vaga encerrada/suspeita';

const reserved =
  /^(?:gringa\s+(?:on|off|ativar|desativar|toggle)\b|aqui\b|parar\b|pausar\b|silencio\b|retomar\b|autopost\b|status\b|limite\b|intervalo\b|idade\b|dias\b|linkcheck\b|validar\b|fontes?\b|filtro\b|nive(?:l|is)\b|techs?\b|keywords?\b|palavras\b|canais?\b)/i;

function parseCommand(input) {
  const text = String(input || '').trim().replace(/\s+/g, ' ');
  if (!text.startsWith('!')) return null;
  const [root, ...words] = text.split(' ');
  const args = words.join(' ');
  const scope = 'public';

  switch (root.toLowerCase()) {
    case '!ajuda':
    case '!help':
    case '!start':
    case '!menu':
      return { scope, action: 'help' };
    case '!alertas':
      return { scope, action: 'alerts', args };
    case '!salvas':
      return { scope, action: 'saved', args };
    case '!reportar':
      return { scope, action: 'report', args };
    case '!admin':
      if (/^grupo (ativar|pausar)$/i.test(args)) {
        return {
          scope: 'group-admin',
          action: 'admin',
          args: /ativar$/i.test(args) ? '!vagas aqui' : '!vagas parar'
        };
      }
      if (/^(status|pausar|retomar)$/i.test(args)) {
        return { scope: 'admin', action: 'admin', args: `!vagas ${args}` };
      }
      if (/^canais?( |$)/i.test(args)) {
        return { scope: 'admin', action: 'admin', args: `!${args}` };
      }
      return { scope: 'admin', action: 'adminHelp' };
    case '!canal':
    case '!canais':
      return { scope: 'admin', action: 'admin', args: text };
    case '!email':
    case '!direto':
      return { scope, action: 'search', mode: 'direct', args };
    case '!gringa':
    case '!vagagringa': {
      if (/^(portais|portals|fontes)$/i.test(args)) {
        return { scope, action: 'gringaPortals', args: '' };
      }
      if (/^(help|ajuda)$/i.test(args)) {
        return { scope, action: 'gringaHelp', args: '' };
      }
      if (/^(visto|europa|relocacao)( |$)/i.test(args)) {
        return {
          scope,
          action: 'search',
          mode: 'visa',
          args: args.replace(/^(visto|europa|relocacao)( |$)/i, '')
        };
      }
      return {
        scope,
        action: 'search',
        mode: 'gringa',
        args: args.replace(/^remoto(?: |$)/i, '')
      };
    }
    case '!vagas': {
      if (/^(aqui|parar)$/i.test(args)) {
        return { scope: 'group-admin', action: 'admin', args: text };
      }
      if (reserved.test(args)) {
        return { scope: 'admin', action: 'admin', args: text };
      }
      const [first = '', ...rest] = words;
      const token = first.toLowerCase();
      if (['help', 'ajuda'].includes(token)) {
        return { scope, action: 'help' };
      }
      const mode = { gringa: 'gringa', visto: 'visa', direto: 'direct', email: 'direct' }[token];
      if (typeof mode === 'string') {
        const subArgs = rest.join(' ');
        if (mode === 'gringa' && /^(portais|portals|fontes)$/i.test(subArgs)) {
          return { scope, action: 'gringaPortals', args: '' };
        }
        return { scope, action: 'search', mode, args: subArgs };
      }
      const query = ['agora', 'buscar'].includes(token) ? rest.join(' ') : args;
      return { scope, action: 'search', mode: 'local', args: query };
    }
    default:
      return null;
  }
}

module.exports = { parseCommand, help };
