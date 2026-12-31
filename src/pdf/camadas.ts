import { PDFDocument, PDFEmbeddedPage, PDFName } from 'pdf-lib';

/**
 * Junta ao documento páginas impressas sem fundo, pondo o `fundo` por baixo de
 * cada uma. Ele entra uma vez só no arquivo e cada página o reusa: centenas de
 * folhas com moldura, capa e logo pesam quase o mesmo que os textos delas.
 *
 * `desenho` diz onde o fundo cai em cada página (operadores do PDF que chamam
 * `/Fundo Do`); sem ele, cobre a página inteira.
 */
export async function juntarSobreFundo(
  final: PDFDocument,
  fundo: PDFEmbeddedPage,
  impressas: Uint8Array,
  desenho: (pagina: number) => string = () => 'q /Fundo Do Q',
): Promise<void> {
  const { context } = final;
  const doc = await PDFDocument.load(impressas);
  const paginas = await final.copyPages(doc, doc.getPageIndices());
  // o q/Q em volta da página devolve a posição que o Chrome deixou mudada
  const fim = context.register(context.flateStream('\nQ'));
  const inicios = new Map<string, ReturnType<typeof context.register>>();

  paginas.forEach((pagina, i) => {
    const onde = desenho(i);
    if (!inicios.has(onde)) {
      inicios.set(onde, context.register(context.flateStream(`${onde}\nq\n`)));
    }
    final.addPage(pagina);
    pagina.node.normalize();
    pagina.node.setXObject(PDFName.of('Fundo'), fundo.ref);
    pagina.node.wrapContentStreams(inicios.get(onde)!, fim);
  });
}
