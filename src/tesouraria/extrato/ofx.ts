import { StatementFormat } from '@prisma/client';
import {
  ArquivoInvalido,
  CORA,
  ExtratoLido,
  MovimentoDoArquivo,
  diaValido,
  emCentavos,
  limpar,
  soDigitos,
} from './tipos';

/** No OFX 1 (SGML) a etiqueta de valor pode não ter fechamento */
const valorDe = (bloco: string, etiqueta: string): string | null =>
  new RegExp(`<${etiqueta}>([^<\\r\\n]*)`, 'i').exec(bloco)?.[1].trim() || null;

const ENTIDADES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&nbsp;': ' ',
};
const semEntidades = (texto: string) =>
  texto.replace(/&(?:amp|lt|gt|quot|apos|nbsp);/g, (e) => ENTIDADES[e]);

/**
 * O dia e a hora de "20261227000000[0:GMT]".
 *
 * O Cora manda o dia certo com a hora zerada: `000000` quer dizer "sem hora",
 * e o dia se lê dos dígitos. Converter de GMT para Brasília jogaria a
 * meia-noite para as 21h da véspera, e todo lançamento cairia um dia antes.
 */
function diaEHora(texto: string | null) {
  const partes = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(
    texto ?? '',
  );
  if (!partes) return null;
  const [, ano, mes, doMes, h = '00', min = '00', s = '00'] = partes;
  const dia = `${ano}-${mes}-${doMes}`;
  if (!diaValido(dia)) return null;
  if (h === '00' && min === '00' && Number(s) === 0) return { dia, hora: null };

  // hora de verdade: o fuso vem entre colchetes, e sem ele é GMT
  const fuso = Number(/\[([+-]?\d+(?:\.\d+)?)/.exec(texto ?? '')?.[1] ?? 0);
  const instante = new Date(
    Date.parse(`${dia}T${h}:${min}:00.000Z`) - fuso * 3_600_000,
  );
  if (Number.isNaN(instante.getTime())) return { dia, hora: null };
  const emBrasilia = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(instante);
  return { dia: emBrasilia.slice(0, 10), hora: emBrasilia.slice(11, 16) };
}

/**
 * "Transf Pix recebida - MARIA SOUZA - 123.456.789-00" em suas partes.
 *
 * Corta no primeiro e no último separador, porque o nome pode ter um no meio
 * ("IGREJA X - BAIRRO"). Boleto de água e compra no débito vêm com o último
 * trecho vazio.
 */
export function partesDoMemo(memo: string) {
  const texto = semEntidades(memo);
  const primeiro = texto.indexOf(' - ');
  if (primeiro < 0) {
    return { operacao: limpar(texto), nome: null, documento: null };
  }
  const operacao = limpar(texto.slice(0, primeiro));
  // o fim do texto pode ter perdido o espaço depois do último separador
  const resto = `${texto.slice(primeiro + 3)} `;
  const ultimo = resto.lastIndexOf(' - ');
  const fim = ultimo < 0 ? '' : limpar(resto.slice(ultimo + 3));
  const documento = soDigitos(fim);
  // o que sobra depois do último separador só é documento se for um
  const temDocumento = documento.length === 11 || documento.length === 14;
  const nome =
    ultimo >= 0 && (temDocumento || !fim) ? resto.slice(0, ultimo) : resto;
  return {
    operacao,
    nome: limpar(nome) || null,
    documento: temDocumento ? documento : null,
  };
}

/**
 * O saldo no fim de um dia que já acabou.
 *
 * Quem exporta hoje até hoje recebe o saldo da hora da exportação, e o que se
 * mover depois no mesmo dia faria a conferência acusar uma diferença que não
 * existe. Nesse caso, desconta o que o arquivo traz do último dia e fica com o
 * saldo da véspera, que não muda mais.
 */
function saldoDeDiaCompleto(
  saldo: { centavos: number; dia: string },
  exportadoEm: string | undefined,
  movimentos: MovimentoDoArquivo[],
) {
  if (!exportadoEm || exportadoEm > saldo.dia) return saldo;
  const doDia = movimentos
    .filter((m) => m.dia >= saldo.dia)
    .reduce((total, m) => total + m.centavos, 0);
  const vespera = new Date(Date.parse(saldo.dia) - 86_400_000);
  return {
    centavos: saldo.centavos - doDia,
    dia: vespera.toISOString().slice(0, 10),
  };
}

/** Lê o OFX do Cora. Recusa, com a explicação, o que não for */
export function lerOfx(conteudo: string): ExtratoLido {
  if (!/<OFX>/i.test(conteudo)) {
    throw new ArquivoInvalido('Este arquivo não é um OFX');
  }
  const extratos = conteudo.match(/<STMTRS>/gi)?.length ?? 0;
  if (extratos === 0) {
    throw new ArquivoInvalido('O OFX não traz o extrato de uma conta');
  }
  if (extratos > 1) {
    throw new ArquivoInvalido(
      'O OFX traz mais de uma conta. Exporte uma conta por arquivo.',
    );
  }

  const banco = (valorDe(conteudo, 'BANKID') ?? '').replace(/^0+/, '');
  if (banco !== CORA) {
    throw new ArquivoInvalido(
      `Por enquanto o extrato por arquivo é só do Cora, e este é do banco ${
        banco || 'não informado'
      }`,
    );
  }
  const numero = valorDe(conteudo, 'ACCTID');
  if (!numero) {
    throw new ArquivoInvalido('O OFX não diz de qual conta é');
  }

  const blocos = conteudo.match(/<STMTTRN>[\s\S]*?<\/STMTTRN>/gi) ?? [];
  const abertos = conteudo.match(/<STMTTRN>/gi)?.length ?? 0;
  if (blocos.length !== abertos) {
    throw new ArquivoInvalido(
      'O OFX está incompleto. Exporte o extrato de novo no Cora.',
    );
  }

  const movimentos = blocos.map((bloco, i): MovimentoDoArquivo => {
    const quando = diaEHora(valorDe(bloco, 'DTPOSTED'));
    const centavos = emCentavos(valorDe(bloco, 'TRNAMT') ?? '');
    const codigo = valorDe(bloco, 'FITID');
    if (!quando || centavos === null || !codigo) {
      throw new ArquivoInvalido(
        `O lançamento ${i + 1} do OFX está sem data, valor ou código`,
      );
    }
    return {
      codigo,
      ...quando,
      centavos,
      ...partesDoMemo(valorDe(bloco, 'MEMO') ?? ''),
      mensagem: null,
    };
  });

  const dias = movimentos.map((m) => m.dia).sort();
  const de = diaEHora(valorDe(conteudo, 'DTSTART'))?.dia ?? dias[0];
  const ate = diaEHora(valorDe(conteudo, 'DTEND'))?.dia ?? dias.at(-1);
  if (!de || !ate) {
    throw new ArquivoInvalido('O OFX não diz o período do extrato');
  }

  const saldo = /<LEDGERBAL>[\s\S]*?<\/LEDGERBAL>/i.exec(conteudo)?.[0] ?? '';
  const valorDoSaldo = emCentavos(valorDe(saldo, 'BALAMT') ?? '');

  return {
    formato: StatementFormat.OFX,
    banco,
    agencia: valorDe(conteudo, 'BRANCHID'),
    numero,
    de,
    ate,
    saldo:
      valorDoSaldo === null
        ? null
        : saldoDeDiaCompleto(
            {
              centavos: valorDoSaldo,
              dia: diaEHora(valorDe(saldo, 'DTASOF'))?.dia ?? ate,
            },
            diaEHora(valorDe(conteudo, 'DTSERVER'))?.dia,
            movimentos,
          ),
    movimentos,
  };
}
