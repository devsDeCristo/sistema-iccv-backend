import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { isAdminRole } from 'src/auth/roles';
import { avisarDiscord, limpo } from 'src/common/discord';
import { runAsJob } from 'src/context/request.context';
import { Alerta } from './alertas-de-sessao';
import { SessoesService } from './sessoes.service';

const DIA_MS = 24 * 60 * 60 * 1000;
/** Linhas por mensagem: cabe no teto de 2000 caracteres do Discord */
const TETO_DE_LINHAS = 6;

/** Médios do dia a dia (Wi-Fi ↔ 4G, senha esquecida): só valem aviso em admin */
const COMUNS = ['ip_novo', 'uso_simultaneo', 'aba_outra_rede', 'senha_errada'];

/** O que sai do painel para o Discord; o resto só aparece na tela */
export function vaiParaODiscord(alerta: Alerta, role?: number | null) {
  // o próprio login avisa na hora (`AuthService`): o de 30 s nem chegaria aqui
  if (alerta.tipo === 'login_travado') return false;
  if (alerta.nivel === 'alta') return true;
  return (
    alerta.nivel === 'media' &&
    (isAdminRole(role) || !COMUNS.includes(alerta.tipo))
  );
}

@Injectable()
export class AlertasNoDiscordService {
  // shortcut: memória do processo — cada deploy repete os alertas ainda
  // ativos numa mensagem; com réplicas da API, vira tabela no banco
  private readonly enviados = new Map<string, number>();

  constructor(private readonly sessoes: SessoesService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  avisarAlertas() {
    if (!process.env.DISCORD_WEBHOOK_URL) return;
    return runAsJob('avisarAlertas', () => this.enviarNovos());
  }

  /** Os mesmos alertas do painel, cada um uma vez a cada 24h */
  async enviarNovos(agora = Date.now()) {
    for (const [chave, em] of this.enviados) {
      if (agora - em >= DIA_MS) this.enviados.delete(chave);
    }

    const { alertas } = await this.sessoes.painel();
    const novos = alertas
      .filter((a) => vaiParaODiscord(a, a.user?.role))
      .map((a) => ({
        ...a,
        // o nível entra: o alerta que piora avisa de novo
        chave: [a.tipo, a.nivel, a.sessionId ?? a.userId ?? a.alvo].join(),
      }))
      .filter((a) => !this.enviados.has(a.chave));
    if (!novos.length) return;

    const linhas = novos
      .slice(0, TETO_DE_LINHAS)
      .map(
        (a) =>
          `${a.nivel === 'alta' ? '🚨' : '⚠️'} **${a.titulo}**` +
          `${a.user ? ` — ${limpo(a.user.name)}` : ''}\n${limpo(
            a.detalhe,
            200,
          )}`,
      );
    const resto = novos.length - linhas.length;
    if (resto) linhas.push(`… e mais ${resto} no painel de sessões.`);

    // não entregue: fica para a próxima rodada
    if (await avisarDiscord(linhas.join('\n'))) {
      novos.forEach((a) => this.enviados.set(a.chave, agora));
    }
  }
}
