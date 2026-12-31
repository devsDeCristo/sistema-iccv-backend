# Quadrante

O quadrante é a lista de equipes do evento com os dados de contato de cada pessoa (celular, e-mail, aniversário), em tela e em PDF. O módulo gera o mesmo conteúdo dos dois jeitos: a rota `GET` alimenta a tela e a rota `GET .../pdf` devolve o PDF pronto para impressão.

Arquivos: `src/quadrante/quadrante.controller.ts`, `src/quadrante/quadrante.service.ts`, `src/quadrante/quadrante-pdf.ts`, `src/quadrante/quadrante.module.ts` (importa `TeamModule`, já que o quadrante é montado em cima das equipes do evento).

## Rotas

| Método | Caminho | Quem pode | O que devolve |
| --- | --- | --- | --- |
| `GET` | `/events/:idEvent/quadrante` | quem `assertPodeVer` libera (ver abaixo) | equipes já ordenadas, dados do evento (nome, período, cores, logo, capa) |
| `GET` | `/events/:idEvent/quadrante/pdf` | idem | o PDF gerado |

O controller não usa `@Roles` nem `EventTenantGuard`: quem pode ver não é definido por perfil administrativo, e sim por `QuadranteService.assertPodeVer`, chamado no início das duas rotas. Usar o `EventTenantGuard` aqui recortaria por engano o admin de outra igreja que esteja inscrito neste evento como participante comum — e é justamente esse caso que a checagem precisa aceitar.

## Quem pode gerar/ver

Regra em `QuadranteService.assertPodeVer`:

1. **Sem usuário autenticado:** `403` "Usuário não autenticado".
2. **Evento inexistente:** `404` "Evento não encontrado".
3. **Quadrante desligado no evento** (`quadranteAtivo(event.data)` falso): `403` "O quadrante está desligado nas configurações deste evento" — vale até para o admin da própria igreja.
4. **Quadrante ligado:** entram o super admin, o admin da igreja dona do evento (`perfilNaIgreja(...) === Role.ADMIN`), e qualquer pessoa **inscrita no evento** (linha em `EventOnUsers`). Quem não está em nenhuma dessas situações recebe `403` "O quadrante só pode ser visto por quem está inscrito no evento".
5. **Inscrito: inscrição confirmada.** Além de estar inscrito e de o evento já
   ter começado, o inscrito precisa:
   - **termo do responsável** aprovado ou não exigido (`minorApprovalStatus`
     `APPROVED` ou `NOT_REQUIRED`); `PENDING` e `REJECTED` recebem `403` "O
     quadrante abre depois que o termo do responsável for aprovado";
   - **inscrição paga:** nenhuma cobrança com valor maior que zero fora de
     `PAID` (a gratuita conta como quitada), **ou** crachá entregue pela
     recepção no check-in (`Checkin.badgeDeliveredAt`). A segunda saída cobre
     quem paga no local e a igreja com a cobrança online desligada. Sem
     nenhuma das duas, `403` "O quadrante abre depois que a inscrição for
     paga".

   **Por quê (09/10/2026):** a inscrição fica aberta até o fim do evento, e
   antes bastava a linha em `EventOnUsers`. Qualquer pessoa, de qualquer
   igreja, se inscrevia no primeiro dia sem pagar e levava telefone, e-mail e
   foto da equipe inteira. Admin e super admin não mudaram.

### Quando o quadrante está ativo (`src/event/event-quadrante.ts`)

- Controlado por `Event.data.showQuadrante`. Diferente dos módulos do evento (quartos, equipes, transporte), aqui **ausente é desligado** — o quadrante expõe e-mail, celular e data de nascimento de toda a equipe, e abrir esses dados é decisão explícita de quem organiza, nunca efeito de subir código novo.
- Mesmo com `showQuadrante: true`, o quadrante fica desligado se o módulo de equipes (`teams`) estiver desligado no evento: sem equipes cadastráveis não há o que mostrar.
- `generatePdf` também recusa (`400`) quando o evento não tem nenhuma equipe cadastrada: "Não é possível gerar o PDF: este evento ainda não possui equipes cadastradas."

## Conteúdo (`findQuadrante`)

- **Equipes:** vêm de `TeamService.findAll`, ordenadas dentro de cada equipe com líderes primeiro e, dentro de cada grupo, ordem alfabética por nome — a mesma ordem que o PDF antigo gerado no front usava.
- **Evento:** nome, `startDate`/`endDate` (formatados como período em português, ex. "De 12 a 14 de março de 2026"), `logoUrl`, `coverUrl` e `colors` (`Event.data.colors`), usados tanto na tela quanto no PDF.

## PDF (`quadrante-pdf.ts` e `generatePdf`)

- **Dois documentos juntados em um (`pdf-lib`):** a arte (`htmlDaArte`: a capa e, na segunda página, a moldura das equipes) e as páginas das equipes (`htmlDasEquipes`), só com texto e fotos. A moldura entra uma vez no arquivo e vai por baixo de cada página (`src/pdf/camadas.ts`).
- **Capa:** A4 paisagem, com a capa do evento (sem ela, a padrão do sistema), a logo e as fitas cruzadas nas cores do evento, com o nome dele na da frente (`src/pdf/fitas.ts`, a mesma peça do crachá). Embaixo, "Quadrante", nome do evento, período, totais de equipes e pessoas e a marca do Purim. Sem logo, o nome do evento vai escrito sobre a capa.
- **Páginas de equipes:** A4 paisagem. No alto, uma faixa com um pedaço da capa, a logo, o nome do evento e o período (`quadrante-faixa.ts`); no pé, a marca e "Página X de Y", que conta só as páginas das equipes. Cada equipe é uma pasta com aba: nome e total de pessoas, repetidos no alto da página quando ela continua na seguinte. Quatro cartões por linha: foto (ou iniciais, sem foto), nome, selo de líder, celular, e-mail e aniversário — em destaque, com "no evento", para quem faz anos nos dias dele. Equipe sem ninguém aparece só com a aba.
- **"Página X de Y" é CSS (`@page { @bottom-right }`):** pede Chrome 131 ou mais novo; num anterior, o resto da página sai igual, sem o número.
- **Cores do evento (`coresDasEquipes`):** as três cores de `colors` (formato hex; as do Purim sem cor configurada), uma por equipe em rodízio, na mesma ordem da tela. A cor clara demais escurece até a aba aparecer no papel, e os ícones até o contraste de leitura (4,5:1); o texto da aba é claro ou escuro conforme a cor dela.
- **Formatação de dados:** `escapeHtml` em todo texto vindo do banco; celular formatado como `(DD) NNNNN-NNNN`; aniversário mostrado só como dia e mês (não a idade), lido em UTC porque a data é gravada à meia-noite UTC.

### Desempenho e memória

Reaproveita a mesma infraestrutura do crachá:

- **Só hosts do storage:** as fotos de perfil, que qualquer pessoa grava no
  próprio cadastro, passam pela allowlist de `src/common/imagem-externa.ts` antes
  do download — ver "Só hosts do storage" em `crachas-e-pdf.md`.
- **Imagens reduzidas e embutidas (`src/pdf/imagens.ts`):** fotos de perfil, capa e logo passam pelo mesmo pipeline de download com concorrência limitada (32 simultâneos), timeout de 10s por imagem e cache em memória por URL. Um evento real com 145 fotos somando 64 MB de originais vira ~850 KB de imagens já reduzidas ao tamanho de impressão — sem isso o Chrome estourava o timeout de 30s tentando baixar tudo, ou parte dos downloads simultâneos falhava.
- **Aquecimento (`aquecerImagens`):** disparado assim que a tela `GET` do quadrante é aberta, sem esperar a resposta — quando a pessoa clica em "Baixar PDF" as fotos já estão em cache ou a caminho.
- **Capa e faixa prontas em cache (`comCache`):** centenas de inscritos baixam o mesmo quadrante; a foto da capa com as fitas e a faixa são montadas uma vez por processo.
- **Chrome compartilhado (`src/pdf/navegador.ts`) e letra local:** mesmo mecanismo do crachá — ver `docs/crachas-e-pdf.md`.

- **Fila:** a geração do PDF entra na fila única de PDFs do servidor, um de
  cada vez, com a posição informada a quem espera — ver
  `docs/crachas-e-pdf.md`, "Fila de geração".

## Tela correspondente

Front (`ic-front/docs`): `quadrante.md`.
