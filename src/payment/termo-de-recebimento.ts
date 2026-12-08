import { PDFDocument, PDFFont, StandardFonts, rgb } from 'pdf-lib';

/**
 * Pagamento em dinheiro não tem comprovante: quem recebeu em mãos é a única
 * prova. No lugar do arquivo, a baixa gera este termo, com os dados de quem
 * deu baixa e a declaração de que responde pelo valor até ele chegar à
 * tesouraria.
 */
export interface DadosDoTermo {
  pagamentoId: string;
  valor: number;
  evento: string;
  pagador: { nome: string; cpf?: string | null };
  recebedor: {
    nome: string;
    cpf?: string | null;
    email?: string | null;
    celular?: string | null;
  };
  em: Date;
}

const reais = (valor: number) =>
  valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const cpf = (valor?: string | null) => {
  const d = (valor ?? '').replace(/\D/g, '');
  return d.length === 11
    ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`
    : valor || 'não informado';
};

const dataHora = (data: Date) =>
  data.toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'short',
  });

/** Quebra o texto em linhas que cabem na largura, palavra por palavra */
function quebrar(
  texto: string,
  fonte: PDFFont,
  tamanho: number,
  largura: number,
) {
  const linhas: string[] = [];
  let atual = '';
  for (const palavra of texto.split(/\s+/)) {
    const tentativa = atual ? `${atual} ${palavra}` : palavra;
    if (atual && fonte.widthOfTextAtSize(tentativa, tamanho) > largura) {
      linhas.push(atual);
      atual = palavra;
    } else {
      atual = tentativa;
    }
  }
  if (atual) linhas.push(atual);
  return linhas;
}

export function textoDoTermo(dados: DadosDoTermo) {
  const { recebedor, pagador } = dados;
  return (
    `Eu, ${recebedor.nome}, CPF ${cpf(recebedor.cpf)}, declaro que recebi ` +
    `em dinheiro, em mãos, o valor de ${reais(dados.valor)} de ` +
    `${pagador.nome}, CPF ${cpf(pagador.cpf)}, referente ao evento ` +
    `${dados.evento}, e que dei baixa neste pagamento no sistema em ` +
    `${dataHora(dados.em)}. Assumo a responsabilidade pela guarda deste ` +
    `valor e pelo seu repasse à tesouraria da igreja.`
  );
}

export async function termoDeRecebimento(dados: DadosDoTermo): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Termo de recebimento em dinheiro · ${dados.pagador.nome}`);
  const pagina = pdf.addPage([595.28, 841.89]); // A4
  const normal = await pdf.embedFont(StandardFonts.Helvetica);
  const negrito = await pdf.embedFont(StandardFonts.HelveticaBold);

  const margem = 56;
  const largura = pagina.getWidth() - margem * 2;
  let y = pagina.getHeight() - margem;

  const escrever = (texto: string, fonte = normal, tamanho = 11, cor = 0) => {
    for (const linha of quebrar(texto, fonte, tamanho, largura)) {
      y -= tamanho * 1.5;
      pagina.drawText(linha, {
        x: margem,
        y,
        size: tamanho,
        font: fonte,
        color: rgb(cor, cor, cor),
      });
    }
  };

  escrever('Termo de recebimento em dinheiro', negrito, 18);
  y -= 8;
  escrever(
    'Gerado pelo sistema na baixa manual de um pagamento em dinheiro, no lugar do comprovante.',
    normal,
    9,
    0.4,
  );
  y -= 12;

  const campos: [string, string][] = [
    ['Evento', dados.evento],
    ['Pagador', `${dados.pagador.nome} (CPF ${cpf(dados.pagador.cpf)})`],
    ['Valor', reais(dados.valor)],
    ['Data da baixa', dataHora(dados.em)],
    ['Pagamento', dados.pagamentoId],
  ];
  for (const [rotulo, valor] of campos) escrever(`${rotulo}: ${valor}`);

  y -= 12;
  escrever('Quem recebeu e deu baixa', negrito, 12);
  escrever(`Nome: ${dados.recebedor.nome}`);
  escrever(`CPF: ${cpf(dados.recebedor.cpf)}`);
  escrever(`E-mail: ${dados.recebedor.email || 'não informado'}`);
  escrever(`Celular: ${dados.recebedor.celular || 'não informado'}`);

  y -= 16;
  escrever('Declaração', negrito, 12);
  escrever(textoDoTermo(dados));

  return Buffer.from(await pdf.save());
}
