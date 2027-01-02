import { createHash } from 'crypto';
import { ExtratoLido, MovimentoDoArquivo } from './tipos';

/** O que já está no sistema, desta conta, nos dias do arquivo */
export interface JaImportado {
  id: string;
  /** O código do banco; nulo no que entrou por CSV e ainda não o recebeu */
  codigo: string | null;
  contentKey: string;
  pixMessage: string | null;
}

export interface PlanoDaImportacao {
  /** Entram. No CSV, `repeticao` distingue dois iguais no mesmo dia */
  novos: { movimento: MovimentoDoArquivo; chave: string; repeticao: number }[];
  /** Já estavam, e nada muda */
  existentes: number;
  /** Já estavam sem código (vieram por CSV) e recebem o do OFX */
  recebemCodigo: { id: string; movimento: MovimentoDoArquivo }[];
  /** Já estavam sem mensagem e recebem a do CSV */
  recebemMensagem: { id: string; mensagem: string }[];
  /**
   * Mesmo dia, valor, operação e pessoa de um que já existe com outro código e
   * não está neste arquivo. Pode ser um segundo Pix de verdade: quem decide é
   * a pessoa, e até lá não entra.
   */
  possiveisRepetidos: { movimento: MovimentoDoArquivo; chave: string }[];
}

const normal = (texto: string | null) =>
  (texto ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

/**
 * O resumo do conteúdo do lançamento, igual no OFX e no CSV do mesmo Pix. A
 * mensagem fica de fora porque só um deles traz.
 */
export const chaveDeConteudo = (m: MovimentoDoArquivo) =>
  createHash('sha256')
    .update(
      [
        m.dia,
        m.centavos,
        normal(m.operacao),
        normal(m.nome),
        m.documento ?? '',
      ].join('|'),
    )
    .digest('hex')
    .slice(0, 32);

const agrupar = <T>(lista: T[], por: (item: T) => string) => {
  const grupos = new Map<string, T[]>();
  for (const item of lista) {
    const k = por(item);
    grupos.set(k, [...(grupos.get(k) ?? []), item]);
  }
  return grupos;
};

/**
 * Compara o arquivo com o que já foi importado, lançamento por lançamento.
 *
 * Nunca por dia ou período: quem exporta no meio do dia 25 recebe o resto do
 * dia 25 no arquivo seguinte, e pular "dia já importado" perderia dinheiro.
 *
 * - **OFX:** o código do banco decide. Sem ele no sistema, vale o conteúdo:
 *   o que entrou por CSV recebe o código em vez de duplicar.
 * - **CSV:** não tem código, e vale a quantidade. Dois iguais no arquivo e um
 *   no sistema: entra um.
 */
export function planejar(
  extrato: Pick<ExtratoLido, 'movimentos'>,
  jaImportados: JaImportado[],
): PlanoDaImportacao {
  const plano: PlanoDaImportacao = {
    novos: [],
    existentes: 0,
    recebemCodigo: [],
    recebemMensagem: [],
    possiveisRepetidos: [],
  };
  const porChave = agrupar(jaImportados, (j) => j.contentKey);
  const codigosNoSistema = new Set(
    jaImportados.map((j) => j.codigo).filter(Boolean),
  );
  const codigosNoArquivo = new Set(
    extrato.movimentos.map((m) => m.codigo).filter(Boolean),
  );

  const semCodigo: MovimentoDoArquivo[] = [];
  const vistos = new Set<string>();
  const adotados = new Set<string>();
  for (const movimento of extrato.movimentos) {
    if (!movimento.codigo) {
      semCodigo.push(movimento);
      continue;
    }
    // o mesmo código duas vezes no arquivo é o mesmo lançamento
    if (vistos.has(movimento.codigo)) continue;
    vistos.add(movimento.codigo);
    if (codigosNoSistema.has(movimento.codigo)) {
      plano.existentes++;
      continue;
    }

    const chave = chaveDeConteudo(movimento);
    const iguais = porChave.get(chave) ?? [];
    const doCsv = iguais.find((j) => !j.codigo && !adotados.has(j.id));
    if (doCsv) {
      adotados.add(doCsv.id);
      plano.recebemCodigo.push({ id: doCsv.id, movimento });
      continue;
    }
    // iguais com outro código: se estão neste arquivo, o banco diz que são
    // dois; se não estão, a dúvida é da pessoa
    const duvidoso = iguais.some(
      (j) => j.codigo && !codigosNoArquivo.has(j.codigo),
    );
    if (duvidoso) plano.possiveisRepetidos.push({ movimento, chave });
    else plano.novos.push({ movimento, chave, repeticao: 0 });
  }

  for (const [chave, doArquivo] of agrupar(semCodigo, chaveDeConteudo)) {
    const noSistema = porChave.get(chave) ?? [];
    plano.existentes += Math.min(doArquivo.length, noSistema.length);
    doArquivo.slice(noSistema.length).forEach((movimento, i) =>
      plano.novos.push({
        movimento,
        chave,
        repeticao: noSistema.length + i,
      }),
    );

    // as mensagens que o sistema ainda não tem, para os que estão sem
    const faltam = doArquivo
      .slice(0, noSistema.length)
      .map((m) => m.mensagem)
      .filter((m): m is string => !!m);
    for (const j of noSistema) {
      const i = faltam.indexOf(j.pixMessage ?? '');
      if (i >= 0) faltam.splice(i, 1);
    }
    for (const j of noSistema) {
      if (j.pixMessage || !faltam.length) continue;
      plano.recebemMensagem.push({
        id: j.id,
        mensagem: faltam.shift() as string,
      });
    }
  }
  return plano;
}
