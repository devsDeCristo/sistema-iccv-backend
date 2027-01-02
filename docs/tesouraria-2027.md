# Tesouraria ICCV no sistema eventos.iccidadeverde.com: o que falta para 2027

Revisão feita em 28/12/2026 e atualizada em 01/01/2027 sobre a branch **homolog** do GitHub (devsDeCristo/sistema-iccv-backend, commit 5e5e50a de 31/12, e sistema-iccv-frontend, commit 6f52e10), comparando com o jeito que a tesouraria trabalha hoje na planilha "Relatório de Movimentação Financeira 2026" e com as regras que montamos no fechamento de outubro.

Complementada em 01/01/2027 com a leitura do código, de extratos reais do Cora (OFX e CSV), da planilha em uso e do relatório de junho a agosto de 2026: seções 6 (importação de extrato), 7 (sugestão de dízimo), 8 (relatório em PDF), 9 (migração da planilha de 2026), 10 (regras configuráveis), 11 (observação e dúvidas) e 12 (de qual tesouraria é o dinheiro).

> Este arquivo fica no repositório: **não colocar nome, CPF nem valor de dízimo de pessoas**. As regras com nomes ficam na documentação interna da tesouraria.

## Nunca tocar em produção (regra deste plano)

**Nenhum trabalho da tesouraria toca em nada de produção: nem código, nem banco, nem configuração, nem dado. Vale para qualquer pessoa e para a IA, em qualquer etapa.**

- **Não enviar nem juntar nada na `main`.** O envio para a `main` publica sozinho: o GitHub gera a versão, atualiza o servidor e, ao subir, roda as migrations no banco de verdade (`build-push.yml` e `start.sh`). Também não disparar essa publicação à mão.
- **Não conectar no banco de produção**, nem só para consultar. Migration, script, seed e teste rodam apenas em banco local ou de teste, com a `DATABASE_URL` conferida antes.
- **Não mexer no servidor, nas secrets, nas variáveis nem nas integrações de produção** (Pluggy, pagamento, e-mail).
- **Não testar no sistema que a igreja usa.** Nada de criar, editar ou apagar lançamento lá para ver se funciona.
- **Se algo depender de produção** (conferir uma migration, publicar uma versão), a IA para, explica o que precisa e não faz. Quem decide e executa é a responsável pelo sistema.

## Branch dedicada (regra deste plano)

**Toda a alteração da tesouraria é feita numa branch só dela. Nada vai direto para `homolog` nem para `main`.**

- **Nome:** `feat/tesouraria-melhorias`, igual no backend e no frontend, criada a partir da `homolog` atualizada.
- Este documento também entra por ela. O primeiro commit da branch é o plano.
- Cada etapa da seção 5 é um conjunto pequeno de commits ou um PR **para dentro dessa branch**, com os testes passando.
- **Trazer a `homolog` para a branch com frequência**, para não acumular conflito.
- **Ida para a `homolog`:** só quando a etapa estiver completa nos dois projetos e a tesouraria tiver conferido. Backend e frontend vão juntos.
- **Ida para a `main`:** só depois de testada na `homolog`, e feita pela responsável pelo sistema, nunca pela IA (ver a regra acima).
- **Migrations:** enquanto a etapa não for aprovada, rodam só no banco de desenvolvimento. Antes da `homolog`, testar numa cópia do banco.
- **Dados reais** (extrato, planilha, nome, CPF) não entram na branch, nem como arquivo de teste.

## Situação (02/01/2027)

Na branch, sem ir para a `homolog`:

- **Feito:** contas e saldos (item 2), importação do Cora em OFX e CSV (seção 6), hora editável (6.5), confirmar dízimo (7.3), **categorias da igreja e grupos de categorias, com importação por CSV** (item 1), **caixa em espécie com contagem** (item 4) e **relatório em PDF e planilha** (seção 8, sem o fechamento e sem o CAEB).
- **Decidido pela tesouraria:** o que vem do banco é o que vale. Lançamentos é a tela principal e Conciliação é a última, só para o raro caso do lançado à mão que depois aparece no extrato. De fábrica, só as categorias Dízimo e Oferta. No relatório, a oferta com destino certo desconta da despesa que ela paga, como na planilha.
- **Falta:** fechamento do mês (item 5), regras configuráveis (seção 10), observação e dúvidas (seção 11), trazer para a Administrativa (seção 12), repasse do CAEB (8.6) e migração de 2026 (seção 9).

## Princípios

1. **Regra é configuração, nunca código.** O sistema atende várias igrejas. O que aqui aparece como "nossa regra" é a **configuração da Cidade Verde**, e cada igreja define a sua (seção 10).
2. **O sistema sugere, a pessoa confirma.**
3. **O Cora é o foco.** É a conta da Administrativa da Cidade Verde e entra por arquivo (OFX e CSV). Sicredi e PagBank são de projetos e eventos e entram pela Pluggy, que ainda não está conectada (seção 12.6).
4. **Todos os tesoureiros são iguais.** Não há tesoureiro-chefe nem etapa de validação: qualquer tesoureiro confirma, responde dúvida, fecha e reabre o mês, e tudo fica no log.

## 0. O que a homolog mudou na tesouraria

Nada muda o fluxo nem o modelo de dados da tesouraria. Todas as lacunas abaixo continuam valendo.

- **Frontend:** as telas da tesouraria ganharam o desenho novo (Purim): faixa do módulo, faixa de números, tabelas novas de lançamentos e de dízimos, dízimos no celular e o fechamento na faixa do módulo. As páginas agora carregam sob demanda.
- **Backend:**
  - um evento que muda de igreja leva a tesouraria junto, e a mudança é recusada (409) se houver movimento do banco alocado nela;
  - o valor do dízimo (`titheAmount`) não sai mais em `GET /users/:id`;
  - nova tabela `announcement_views` (avisos do sistema), sem relação com a tesouraria.

## 1. O que o sistema já tem (e está bem feito)

- **Tesouraria Administrativa** com três abas: Conciliação, Dízimos e Lançamentos.
- **Lançamentos** (entrada/saída) manuais e importados do banco pela **Pluggy** (Sicredi, Cora, PagBank), sem duplicar, com valores em `Decimal` (sem erro de centavo).
- **Conciliação banco × manual** com sugestão automática (mesmo valor, até 3 dias), "não consta no banco" para dinheiro em espécie.
- **Dizimistas = membros**, com valor do dízimo combinado, totais por mês e ano, famílias, e importação da planilha de dízimos (com busca de nomes tolerante a acento e erro de digitação).
- **Tesourarias de Evento e de Congregação**, com divisão dos bancos por tesouraria, rateio, fechamento e tesoureiro de evento.
- Acesso por perfil e por igreja, e log de auditoria.

A base é boa. O que falta é o **"jeito da tesouraria da ICCV"**: o plano de contas, o caixa em espécie, os saldos por conta, o fechamento mensal e o relatório.

## 2. Lacunas, por prioridade

### Prioridade 1: sem isso não dá para fechar janeiro/2027

1. **Plano de contas completo e configurável.** Hoje são 5 categorias de entrada e 9 de saída, fixas num `enum`. A planilha usa cerca de 19 receitas e 76 despesas (Energia, Água, Aluguéis, Zeladora, 13º, INSS, INSS do Pastor, FGTS, Renda eclesiástica, Dízimo CAEB, Material para Ceia, Oferta Círculo de oração, Repasse Círculo de oração, Projeto Cactus, missões, departamentos, etc.).
   - Trocar o `enum FinancialCategory` por uma **tabela de categorias por igreja** (nome, tipo, grupo, ativa, "entra na base do CAEB", "administrativa ou não").
   - Migração: mapear as categorias atuais para as novas.
   - As categorias também estão fixas no **frontend** (`features/admin/tesouraria/types.ts` e `constants.ts`): a mudança é nos dois projetos, e a tela passa a buscar a lista na API.
   - Importar o plano da aba "Plano de Contas" e as categorias usadas nas abas mensais: são 92 em 2026 (21 de entrada e 71 de saída), contando as que só mudam na grafia.
   - **Cor por categoria**, escolhida pela igreja.

2. **Contas e saldos.** O sistema não sabe quanto tem em cada conta. A planilha controla Espécie, Pagbank, Cora, Sicredi e Capital social Sicredi.
   - Cadastro de **contas** (banco, espécie, capital social) com **saldo inicial** (o de 31/12/2026).
   - Saldo calculado por conta e por mês, e o campo **"saldo do extrato"** para comparar e mostrar a diferença (o "Resumo de saldos em contas" da OUT).
   - Hoje `bankAccount` é só um texto ("Sicredi · Conta corrente"); precisa virar uma referência à conta.

3. **Transferência entre contas.** Pagbank → Cora, depósito do dinheiro do caixa no Sicredi, integralização de capital. Hoje isso entraria como receita e despesa e inflaria os totais.
   - Um tipo **TRANSFER** (ou par de lançamentos ligados) que mexe nos saldos e fica fora de receitas, despesas e base do CAEB.

4. **Livro Caixa em espécie.** O lançamento manual existe, mas falta o caixa como conta própria:
   - saldo do caixa, data **e hora**, **conferentes** do gazofilácio (duas pessoas), anotação;
   - contagem de moedas e cédulas (a tabela "Caixa (Espécie)") para conferir o saldo físico.

5. **Fechamento mensal.** Não existe fechamento da Administrativa (só das tesourarias de evento/congregação).
   - Fechar o mês trava os lançamentos, grava os saldos finais de cada conta, e o saldo vira o "mês anterior" do seguinte.
   - **Qualquer tesoureiro** ou admin fecha e reabre. Ao reabrir, informa o motivo, que fica no log.
   - Pendências avisam ou impedem, conforme a configuração (seção 10.4).
   - Resolve o problema que tivemos em outubro: o saldo de setembro na planilha não batia com o extrato e ninguém percebeu.

6. **Relatório do mês** (o equivalente da aba OUT), exportável em PDF de apresentação e planilha (**detalhado na seção 8**):
   - Receitas e Despesas por categoria, Resumo do mês, saldo para o mês seguinte, saldo em contas, dizimistas do mês por número, Livro Caixa, observações;
   - **Cálculo do Dízimo CAEB**: 10% de (dízimos + ofertas), a repassar no mês seguinte, com o controle do que ficou faltando (seção 8.6);
   - **Balanço anual** (aba "Balanço Anual 2026").

### Prioridade 2: as regras que a gente aplica à mão hoje

7. **Regra de dízimo × oferta mais próxima da nossa (detalhada na seção 7).** Hoje: CPF de membro + valor igual ao combinado = dízimo, diferente = oferta, sem valor combinado = dízimo. A nossa regra é: **dízimo se o valor for de R$ 100 ou mais e se repetir em outros meses**, senão oferta. Sugestões:
   - usar o **histórico** do membro (valores já lançados como dízimo), não só um valor fixo;
   - configurar o **valor mínimo** por igreja;
   - **exceções por pessoa e por período** (ex.: "todas as entradas do membro A em out/2026 são dízimo", "membro B: valor próximo do habitual é dízimo");
   - marca de **"dízimo fora da regra"** (o nosso asterisco) que não altera somas.

8. **Dízimo de família.** Há casais que dizimam como família, com um número só. O sistema liga o dízimo a uma pessoa só. A tabela `Family` já existe: permitir **dízimo da família** (ou dizimista = família) e somar o Pix de qualquer um dos dois.

9. **Número do dizimista.** A planilha e o relatório usam o número (1, 2, 3…) para não expor nomes. Falta o campo **número do dizimista** por igreja, e o relatório por número.

10. **Identificação por nome, não só por CPF.** Muito Pix chega com nome truncado ("FULANO DE TAL DA SI…") ou do CPF do cônjuge. Usar a mesma busca de nomes da planilha também na importação do banco (marcando "para conferir"), e lembrar o par **pagador → pessoa** quando a tesouraria corrigir.

11. **Regras por favorecido e por dia da semana**, criadas pela própria igreja (seção 10). Exemplos da Cidade Verde:
    - favorecido → categoria (locador do templo → Aluguéis; locador da casa do pastor → Aluguéis; Neoenergia → Energia; responsável pela obra missionária → Oferta para implantação de igrejas; padaria, pelo nome fantasia ou pela razão social → Sala de oração…);
    - **quarta-feira à tarde → Oferta Círculo de oração**;
    - **primeiro domingo do mês, supermercado entre R$ 15 e R$ 45 → Material para Ceia**.
    - **Guardar o recebedor.** A importação só grava quem **pagou** (`payerName`); numa saída, quem recebeu se perde. Criar `counterpartyName` e `counterpartyDocument` (a outra ponta, na entrada e na saída). O OFX do Cora traz os dois; na Pluggy, conferir se vem `paymentData.receiver`.
    - Para a regra da quarta à tarde, **guardar a hora** da transação: hoje `date` é `@db.Date` e a hora que a Pluggy manda se perde. A hora fica num campo próprio, que pode ser vazio e preenchido à mão (seção 6.5).

12. **Fila "a identificar" e lista de dúvidas.** Hoje o que não casou vira "outra entrada/saída". Precisamos de:
    - status **IDENTIFICAR** explícito, com contador na tela;
    - **observação** e **dúvida**, dois campos separados em cada lançamento;
    - **fila de dúvidas**, com resposta e situação (seção 11). Hoje isso é o "??????" na coluna I da planilha: são 64 linhas de setembro a dezembro.

13. **Receitas não administrativas e fundos** (Projeto Cactus, 6º Cursilho, Missão Bahia, Missões 1real). O dinheiro fica na conta Sicredi mas tem dono. As contas `EVENT` e `CONGREGATION` não cobrem isso. Criar **fundos/projetos** com saldo próprio dentro de uma conta (a frase "Saldo da Sicredi = Administrativa + Cactus + Cursilho").

14. **Repasses.** Ofertas recebidas para repassar (Círculo de oração, Oferta Especial de Missão, UMIC): ligar a entrada ao repasse e mostrar o que ainda falta repassar.

### Prioridade 3: melhorias que poupam trabalho

15. **Fatura de cartão detalhada.** As faturas (Cora, Porto Seguro, Carrefour/CSF) são pagas pela conta, mas a tesouraria divide por item (prebenda, despesas da Regional, combustível, mídia). Hoje a fatura entra inteira. Permitir **desdobrar um lançamento em vários** (categoria e valor), somando o total, e marcar a parte "despesa não administrativa" que a Regional Leste reembolsa.

16. **Despesas recorrentes** (aba AGENDAMENTOS, que está oculta na planilha): aluguéis, LAE dia 5, CAEB, salário. Cadastrar e o sistema sugerir o par quando o débito chegar, e avisar o que venceu e não saiu.

17. **Folha da igreja**: zeladora (salário, 13º, INSS/DARF, FGTS), prebenda e INSS do pastor. Pode começar como categorias + recorrência.

18. **Comprovantes**: anexar nota/recibo ao lançamento (o sistema já tem storage do Firebase para eventos).

19. **Lançamentos fora da tesouraria** (ver também a seção 12). No Pagbank só parte do extrato é da igreja (vendas da maquininha e alguns pagadores ficaram de fora). Precisa de **"ignorar / não é da Administrativa"** sem apagar, ou mandar para outra tesouraria (Eventos).

20. **Importação automática** da Pluggy por rotina (hoje é só por botão).

21. **Importar 2026** para ter histórico: lançamentos das abas mensais (não só os dízimos), para que a regra "valor se repete" funcione desde janeiro/2027.
    - **Risco de contar em dobro:** a primeira importação da Pluggy traz os últimos 90 dias. Se a planilha de dízimos de 2026 também entrar, os mesmos dízimos contam duas vezes: a planilha lança o total do mês no dia 1º, e isso não casa com cada Pix na conciliação. Definir uma **data de corte** por conta: antes dela vale a planilha, a partir dela vale o banco.
    - Para a regra de repetição, importar os lançamentos **um a um**. O total do mês esconde a repetição de quem dizima em mais de um Pix.

## 3. Cora não funciona pela Pluggy do jeito que o sistema usa

Pesquisa de 01/01/2027 na documentação da Pluggy e da Cora:

- **O Cora não está no Open Finance da Pluggy.** Na tabela de instituições Open Finance da Pluggy, o Cora aparece com "Nenhum" conector Open Finance e só um **conector direto Empresarial**.
- **O conector direto do Cora** lê só contas e transações (sem dados do pagador, sem atualização automática) e pede MFA. É o que aparece no painel da Pluggy, provavelmente o que a tesouraria viu na primeira configuração.
- **O sistema usa o MeuPluggy** (`itemIds` do meu.pluggy.ai). O MeuPluggy conecta os bancos pelo **Open Finance oficial**, por isso o Cora não aparece lá.
- **O MeuPluggy é para uso pessoal:** grátis, até 5 conexões e sem uso comercial. Vale confirmar com a Pluggy se uma conta PJ da igreja pode usar esse caminho.
- **Conector direto só no plano pago da Pluggy.** Um site de terceiros cita a partir de R$ 2.500/mês. Não vale a pena só para o Cora.
- O comentário em `prisma/schema.prisma` ("Uma conexão por banco no MeuPluggy (Sicredi, Cora, PagBank)") está errado e deve ser corrigido.

**Caminhos para o Cora:**

1. **API da própria Cora (Integração Direta)**, para depois. Dá saldo e extrato da conta PJ em tempo real. Pede `client_id` e **certificado** (mTLS, OAuth2 client credentials), gerados em Cora Web › Integrações via APIs › Integração Direta. Custo: o blog da Cora diz que é do **Cora Pro (R$ 44,90/mês)**, mas outra página de ajuda diz que o uso da API está incluso na conta, e já houve campanha "Integração Direta sem assinatura". Confirmar com a Cora (suporteapi@cora.com.br) antes de decidir.
   - No sistema: criar uma segunda **fonte de extrato** ao lado da Pluggy (`CORA`, além de `PLUGGY` e `BANK_FILE`, da seção 6.6), com a mesma regra de não duplicar (`externalId`) e a mesma conciliação.
2. **Importar o arquivo do extrato, em OFX ou CSV** — **caminho escolhido** pela tesouraria (seção 6). Serve para qualquer banco e é a saída de emergência quando uma integração cair.
3. Plano pago da Pluggy com o conector direto: caro, e o conector não traz o pagador (CPF), que é o que a importação usa para achar o dizimista.

Decisão: começar 2027 com o **item 2** (OFX e CSV). O **item 1** fica como melhoria, se a importação manual pesar.

## 4. Coisas para verificar antes de usar em produção

- Algumas migrations (`event_treasurers`, `nao_consta_no_banco`) estão marcadas na documentação como **"não aplicada em banco nenhum"**. O estado do banco de produção quem confere é a responsável pelo sistema.
- **Conectar e confirmar que a Pluggy lê o Sicredi e o PagBank da igreja** e se manda o **CPF do pagador** e a **hora** em cada banco (o Cora, ver seção 3). O plano conta com isso: se não ler, essas contas precisarão de arquivo.
- Confirmar que os **rendimentos diários** do Pagbank entram (são 13 a 15 por mês).
- Lembrar que o MeuPluggy atualiza os dados a cada 24 horas, mais ou menos, e não dá para forçar.
- Esta revisão foi feita pelo GitHub (homolog, 31/12). Se houver mudança local não enviada, ela não está aqui.

## 5. Ordem sugerida

| Etapa | O quê | Por quê |
|---|---|---|
| Antes de tudo | Criar a branch `feat/tesouraria-melhorias` nos dois projetos | Nada da tesouraria vai direto para a `homolog` |
| Jan/27, primeiro | 1 Plano de contas, 2 Contas e saldos, 3 Transferências, 4 Livro Caixa, **importação de OFX e CSV, com a hora editável (seção 6)**, já com o botão de confirmar dízimo (7.3), e **trazer lançamento para a Administrativa (seção 12)** | É o mínimo para lançar janeiro igual à planilha |
| Jan/27, para fechar o mês | 5 Fechamento mensal, **observação e fila de dúvidas (seção 11)**, 6 Relatório + CAEB (**seção 8**), 21 **Migração de 2026 (seção 9)** | Fechar janeiro no sistema e comparar com 2026 |
| Fev/27 | 7–12 **Regras configuráveis (seção 10)** e sugestão automática de dízimo (7.1 e 7.2), família, número, fila "a identificar" | Tira o trabalho manual de classificar |
| Mar/27 em diante | 13–20 Fundos, repasses, fatura, recorrentes, anexos, automação | Conforto |

Sugestão de transição: em **janeiro e fevereiro de 2027**, fazer em paralelo (sistema + planilha) e comparar os totais do relatório. Só abandonar a planilha quando os dois baterem.

## 6. Importação de extrato: OFX e CSV

**Foco desta etapa: o Cora.** Os outros bancos ficam para a Pluggy; a importação por arquivo deles fica em aberto, sem trabalho agora.

**O sistema aceita os dois formatos.** O OFX basta para lançar e fechar o saldo. O CSV do Cora completa com a **mensagem do Pix**, que ajuda a separar dízimo de oferta.

| O que o arquivo do Cora traz | OFX | CSV |
|---|---|---|
| Data, valor, operação, nome e CPF/CNPJ | sim | sim |
| Código único do lançamento | **sim** | não |
| Número da conta | **sim** | não: a pessoa escolhe a conta |
| Saldo do extrato | **sim** | não: não dá para conferir o saldo |
| Mensagem do Pix ("Dízimo", "Oferta", "Aluguel do templo") | não | **sim** |
| Hora | não | não |

**Recomendação na tela:** importar o OFX e, se quiser as mensagens, o CSV do mesmo período. A ordem não importa, e um não duplica o outro (seção 6.2).

### 6.1 Como ler cada formato

**OFX do Cora** (arquivos reais de 21 a 28/12 e de dezembro inteiro):

| Campo do OFX | O que traz | Uso no sistema |
|---|---|---|
| `BANKID`, `BRANCHID`, `ACCTID` | banco 0403, agência e número da conta | achar a **conta** cadastrada e recusar arquivo de conta desconhecida |
| `DTSTART` / `DTEND` | período do arquivo | mostrar o período e avisar se ficou buraco entre dois arquivos |
| `FITID` | código único de cada lançamento (UUID); os 18 são diferentes | **chave para não duplicar** |
| `DTPOSTED` | o dia, sempre com hora `000000[0:GMT]` | data do lançamento; a hora fica **vazia** |
| `TRNAMT` / `TRNTYPE` | valor com sinal, `CREDIT` ou `DEBIT` | valor e tipo |
| `MEMO` | `Operação - Nome - CPF ou CNPJ` | forma, nome e documento da outra ponta |
| `LEDGERBAL` | saldo no fim do período | preencher o **saldo do extrato** e conferir |

**Cuidados na leitura:**

- **Data:** usar os 8 primeiros dígitos de `DTPOSTED`. **Não** passar por `diaEmBrasilia`: meia-noite em GMT vira 21h do dia anterior, e todos os lançamentos cairiam um dia antes.
- **Hora:** o OFX do Cora não traz. `000000` quer dizer "sem hora", e não meia-noite (seção 6.5).
- **`MEMO`:** a operação é o trecho antes do primeiro ` - `, e o documento, o trecho depois do último. Na compra no débito o documento vem vazio. Boletos de água, telefone, DARF e GPS também vêm sem documento. O nome pode ter ` - ` no meio, por isso cortar só no primeiro e no último. Operações vistas: `Transf Pix recebida`, `Transf Pix enviada`, `Pgto QR Code Pix`, `Boleto pago`, `Compra no débito`, `Pagamento da fatura`. Operação nova entra com forma "Outra", sem travar a importação.
- **CPF completo:** acha o membro do mesmo jeito que a Pluggy. Vem também o **recebedor** nas saídas, que serve à regra por favorecido (item 11).
- **Transferência da própria igreja:** quando o documento da outra ponta é o CNPJ da igreja, sugerir **transferência entre contas**, e não receita.
- **Dados pessoais:** não guardar o arquivo original. Os testes usam arquivo inventado, nunca um extrato real.

**CSV do Cora** (arquivo real de 01 a 15/12/2026, 77 lançamentos):

- Colunas: `Data, Transação, Tipo Transação, Identificação, Valor, Documento Contraparte, Mensagem Pix`. UTF-8, separado por vírgula, data `DD/MM/AAAA` e valor com ponto e sinal (`-3120.64`).
- A mensagem veio em 36 dos 77 lançamentos. Guardar em `pixMessage`.
- A mensagem é texto de quem pagou: serve para **sugerir**, nunca para classificar sozinha.

**Para o Cora ser rápido de usar:**

- Arrastar **vários arquivos de uma vez**, OFX e CSV juntos.
- Reconhecer o Cora sozinho: no OFX pelo banco 0403; no CSV pelo cabeçalho. Se a igreja tem só uma conta Cora, ela já vem escolhida.
- O CSV não diz o período, mas o **nome do arquivo** diz (`..._01122026_a_16122026_...`). Usar como sugestão.
- Mostrar **até que dia o Cora já foi importado** e de qual dia exportar a seguir.
- Traduzir a operação em forma: `Transf Pix` e `Pgto QR Code Pix` → Pix; `Boleto pago` → boleto; `Compra no débito` → débito; `Pagamento da fatura` → oferecer o desdobramento (item 15).

**Outros bancos, em aberto:** o leitor é separado por banco, então dá para acrescentar depois sem mexer no resto. Arquivo de outro banco é **recusado com explicação**. Um cuidado já conhecido: o CSV "detalhado" do PagBank é o relatório de **vendas** da maquininha, e não o extrato.

### 6.2 Nunca duplicar

A comparação é **por lançamento, e não por dia ou período**. Pular dias já importados perderia dinheiro: quem exporta no meio do dia 25 só recebe o resto do dia 25 no arquivo seguinte.

1. **Chave principal, no OFX:** `externalId` = `ofx:<banco>:<conta>:<FITID>`. O banco de dados já impede repetição (`@@unique([churchId, externalId])` com `skipDuplicates`).
2. **Chave pelo conteúdo, no CSV:** conta + dia + valor + operação + nome + documento, sem diferença de espaços e maiúsculas. Se há repetidos iguais, vale a **quantidade**: o arquivo tem 2 e o sistema já tem 1, entra 1.
   - **CSV depois do OFX:** não cria nada; só acrescenta a mensagem do Pix.
   - **OFX depois do CSV:** o lançamento que já existe **recebe o código** do OFX. Não cria outro nem pergunta.
3. **Possível repetido:** lançamento com `FITID` novo, mas com o mesmo conteúdo de um que **já tem outro `FITID`** e veio de outro arquivo. Aparece desmarcado, e a pessoa decide.
   - Não descartar sozinho: dois Pix iguais da mesma pessoa no mesmo dia podem ser dois Pix de verdade. Dois iguais dentro do **mesmo arquivo**, com `FITID` diferentes, entram os dois, inclusive quando um deles já estava no sistema.
4. **O que já existe não muda:** categoria, pessoa, observação, dúvida, tesouraria dona, hora digitada e confirmação feitas pela tesouraria ficam como estão.
5. **Uma fonte por conta:** cada conta é lida **pela Pluggy ou por arquivo**. O mesmo Pix tem códigos diferentes nas duas, e a chave não pegaria a repetição. Para trocar de fonte, definir a data de corte.
6. **Lançamento importado não se apaga**, só se marca como "ignorado" (item 19). Apagado, ele voltaria no próximo arquivo.

**Confirmado com dois arquivos reais:** o OFX de 21 a 28/12 e o de dezembro inteiro, exportados em dias diferentes. Os 18 lançamentos do primeiro estão no segundo com o **mesmo `FITID`** e o mesmo conteúdo. Importando os dois, entram 137 lançamentos, e não 155. O segundo trouxe ainda um pagamento de 28/12 que não estava no primeiro: pular o dia 28 por "já importado" teria perdido esse lançamento.

**CSV × OFX, também com arquivos reais:** de 01 a 15/12, os 77 lançamentos do CSV são os mesmos 77 do OFX, pela chave de conteúdo, sem nenhuma sobra de um lado ou do outro.

| Situação | Resultado esperado |
|---|---|
| O mesmo arquivo duas vezes | 0 novos |
| 21 a 25, depois 25 a 30 | o dia 25 não se repete; entra só o que faltava dele |
| O mês inteiro, depois uma semana dele | 0 novos |
| Uma semana, depois o mês inteiro | entra só o resto do mês |
| Dois Pix iguais no mesmo dia, no mesmo arquivo | entram os dois |
| Lançamento já classificado volta em outro arquivo | continua classificado |
| OFX e depois CSV do mesmo período | 0 novos; entram as mensagens do Pix |
| CSV e depois OFX do mesmo período | 0 novos; os lançamentos recebem o código e o saldo é conferido |
| Arquivo de outro banco | recusado, com a explicação |
| OFX de outra conta ou de outra igreja | recusado, com a explicação |
| Duas pessoas importam ao mesmo tempo | não duplica |

### 6.3 A tela

1. A pessoa escolhe um ou mais arquivos `.ofx` ou `.csv`. No CSV, escolhe também a conta.
2. **Prévia, sem gravar:** conta, período, quantos são novos, quantos já existiam, quantos só ganham mensagem, possíveis repetidos, entradas, saídas e saldo.
3. **Importar**, com o resultado no fim.
4. **Conferência do saldo (só no OFX):** saldo anterior + entradas − saídas = saldo do extrato. No exemplo, R$ 16.835,18 + R$ 5.108,81 − R$ 4.564,82 = **R$ 17.379,17**, igual ao `LEDGERBAL`. Se não bater, avisar que falta período ou que há repetição. Mês com extrato só em CSV pede o saldo digitado antes de fechar.
5. **Histórico:** arquivo, período, quem importou, quando e quantos entraram.

### 6.4 O que pode e o que não pode mudar

O que veio do banco é fato e **fica travado**. O que o banco não mandou, a tesouraria completa.

| Campo | Veio do banco (OFX, CSV ou Pluggy) | Lançado à mão |
|---|---|---|
| **Data (dia)** | **travada** | editável |
| Valor, tipo, conta, forma, nome e documento da outra ponta | travados | editáveis |
| **Hora** que o banco mandou | **travada** | |
| **Hora** que o banco não mandou | **editável** | editável |
| Mensagem do Pix | travada | |
| Categoria, pessoa, número do dizimista, observação, dúvida, tesouraria dona | editáveis | editáveis |

- O backend já trava data, valor, tipo e forma do que veio da Pluggy (`TRAVADOS_NO_IMPORTADO`, em `lancamentos.service.ts`). A mesma trava passa a valer para OFX e CSV.
- A trava é no **backend**, e a tela só mostra o campo bloqueado, com o motivo: "veio do extrato".
- Com o mês fechado, nada disso muda sem reabrir. Exceção: abrir, responder e resolver dúvida, que não mexe em valor.

### 6.5 Hora do lançamento

**Decisão: sem hora, o campo fica vazio, e não 00:00.** Zero hora é um horário possível, e não daria para saber se é real ou se falta preencher.

- Na lista, aparece só a data e um **"+ hora"** ao lado. A pessoa clica, digita `HH:MM` e salva ali mesmo.
- Só aparece **onde falta a hora**. Se o banco mandou, mostra a hora sem edição.
- A hora digitada leva a marca **"informada à mão"**, com quem e quando, e pode ser corrigida ou apagada.
- Se depois um arquivo trouxer a hora, **vale a do banco**, e a digitada fica no log.
- **Filtro "sem hora"** e preenchimento em sequência, para copiar do aplicativo do banco sem abrir um por um.
- **Preencher só o que importa:** a hora só faz diferença quando alguma regra da igreja usa horário. O filtro **"falta a hora para decidir"** mostra só esses. Na Cidade Verde, de setembro a outubro de 2026, são 28 ofertas do Círculo sem hora, num total de 364 lançamentos sem hora.
- **Regra com horário** (como a da quarta à tarde): com hora, compara com o início e o fim que a igreja configurou. Sem hora, sugere pelo dia e avisa que falta a hora. Ao preencher a hora, a sugestão **pendente** é refeita; a já confirmada não muda.
- Ordem da lista: por data e hora; os sem hora ficam no fim do dia, na ordem do extrato.

**Dados:** `date` continua como está; novos campos `time` (hora, pode ser nula), `timeSource` (`BANK` ou `MANUAL`), `timeSetById` e `timeSetAt`.

### 6.6 O que muda no código

- `FinancialEntrySource` ganha `BANK_FILE`, para OFX e CSV. Hoje "veio do banco" está escrito como `source === PLUGGY` em `lancamentos.service.ts`, `conciliacao.service.ts`, `tesourarias.service.ts` e, no front, em `modalLancamento.tsx`. Trocar por uma regra só (`veioDoBanco`). Sem isso, o lançamento do arquivo não aparece na conciliação nem na distribuição para eventos, e poderia ser apagado.
- No lançamento: `contentKey` (chave de conteúdo, com índice), `pixMessage` e os campos da hora.
- Nova tabela `bank_statement_imports` (formato, conta, período, saldo do extrato, totais, autor).
- Um leitor por formato (`ofx.ts` e `csv.ts`) que entrega a **mesma estrutura**; prévia, chave e gravação são comuns aos dois.
- Gravação numa transação só, com uma importação por conta de cada vez.
- Rotas: `POST lancamentos/extrato/previa` e `POST lancamentos/extrato`.
- Depende do cadastro de contas (item 2), com banco, agência e número.

## 7. Sugestão automática de dízimo

**Princípio: o sistema sugere, a pessoa confirma.** Nada vira dízimo sozinho. Hoje a importação já grava como dízimo direto (`lancamentoDaTransacao`), e isso precisa mudar.

### 7.1 Configuração geral (Configurações › Tesouraria)

Todos os valores são da igreja. A coluna da direita é a configuração da Cidade Verde.

| Opção | Cidade Verde |
|---|---|
| Sugerir dízimo automaticamente | desligado até a tesouraria ligar |
| Frequência | mensal |
| Valor mínimo | R$ 100 |
| Repetição: o mesmo valor em pelo menos quantos outros meses | 1 |
| Meses para trás que entram na busca | 12 |
| Diferença aceita entre os valores | R$ 0,00 (valor igual) |
| Usar a mensagem do Pix como pista | sim, quando houver CSV |

### 7.2 Exceções por membro

A exceção **substitui** a regra geral para aquela pessoa (ou família, item 8):

- **frequência:** mensal, quinzenal ou semanal;
- **faixa de valor:** de tanto até tanto;
- **modo:** pela faixa, "sugerir tudo como dízimo" ou "nunca sugerir";
- **validade:** sem fim ou só um período (ex.: só out/2026);
- **motivo**, opcional.

Exemplo: o membro B dizima **por semana, entre R$ 50 e R$ 90**. Cada Pix dele nessa faixa vira sugestão, mesmo abaixo do mínimo geral, e o dízimo do mês é a soma dos confirmados. Um segundo Pix na mesma semana também aparece, com o aviso "já há um nesta semana".

**Ordem de decisão:** exceção do membro, depois a **mensagem do Pix** ("dízimo", "oferta"), depois a regra geral, depois oferta. Essa ordem é a da Cidade Verde e pode ser mudada (seção 10). Uma pessoa não identificada vai para a fila "a identificar". O valor combinado que já existe (`titheAmount`) vira uma exceção de valor fixo na migração.

### 7.3 Confirmação

- Cada sugestão mostra o **motivo**: "R$ 200,00 se repete em ago, set e out", "a mensagem do Pix diz dízimo" ou "exceção: semanal, de R$ 50 a R$ 90".
- Botões **Confirmar dízimo**, **É oferta** e **Outra categoria**; e **Confirmar selecionados**, com total e quantidade, para não ser um a um.
- Antes da confirmação, o lançamento fica **"a confirmar"**. Ele entra no saldo da conta, porque o dinheiro está lá, mas **não conta como dízimo** nos totais, na base do CAEB nem no relatório.
- **Fechar com sugestão pendente:** avisa ou impede, conforme a configuração (seção 10.4).
- Fica gravado quem confirmou e quando. Sugestão recusada não volta.
- Mudar a regra refaz só o que está pendente. O que já foi confirmado não muda.
- Dízimo confirmado fora da regra recebe a marca "fora da regra" (o asterisco).

**Dados:** no lançamento, `classificationStatus` (`SUGGESTED`, `CONFIRMED`, `TO_IDENTIFY`), `suggestedCategory`, `suggestionReason`, `confirmedAt` e `confirmedById`. Novas tabelas `tithe_settings` (uma por igreja) e `tithe_exceptions`.

## 8. Relatório financeiro em PDF de apresentação

Modelo: "Relatório Financeiro, junho a agosto de 2026", 9 páginas em 16:9. Ele foi gerado pelo Chrome sem tela, o **mesmo tipo de motor que o backend já usa** para crachás e relatórios (`src/pdf/navegador.ts` e a fila em `fila.ts`). Dá para o sistema montar o PDF com o mesmo visual.

### 8.1 O que a pessoa escolhe

São só duas escolhas, e delas saem todas as opções pedidas: **quais meses detalhar** (nenhum, um ou vários) e **mostrar o resumo anual** (sim ou não).

| Opção na tela | Meses detalhados | Resumo anual |
|---|---|---|
| Anual resumido | nenhum | sim |
| Mensal com resumo anual (**padrão**) | 1 | sim |
| Vários meses com resumo anual | 2 ou mais | sim |
| Só o mês | 1 | não |
| Só os meses escolhidos | 2 ou mais | não |

Saídas: **PDF** para apresentar e **planilha** (.xlsx) com os mesmos números, para conferir. Os dois saem do mesmo cálculo.

### 8.2 As páginas

| Página | 1 mês | Vários meses | Anual |
|---|---|---|---|
| Capa, com os meses em destaque | sim | sim | sim |
| **Resumo do mês:** receitas, despesas, resultado e comparação com o mês anterior | sim | | |
| Dízimos, Ofertas e outras receitas mês a mês | se houver resumo anual | sim | sim |
| Receitas: composição (rosca) | sim | sim | sim |
| **Despesas por categoria** | **todas**, em mais páginas se precisar | principais + "Demais despesas" | principais + "Demais despesas" |
| **Maiores mudanças** em relação ao mês anterior | sim | | |
| Receitas × despesas mês a mês | se houver resumo anual | sim | sim |
| **Saldo em cada conta** no fim do período, com o que é da Administrativa em outros bancos (seção 12.4) | sim | sim | sim |
| **Dízimo CAEB:** base, 10%, repassado e a repassar | sim | sim | sim |
| Resultado final | sim | sim | sim |
| Acumulado do ano | se houver resumo anual | se houver resumo anual | sim |

- **Com resumo anual:** os meses anteriores aparecem claros e os do relatório em destaque, como no modelo. Só vão até o último mês do relatório; mês futuro não aparece como R$ 0,00.
- **Sem resumo anual:** os gráficos mostram só os meses escolhidos, e nada do acumulado aparece.
- **Receita sem movimento** no período não ganha página inteira: vai para a composição. No modelo, "Distribuição dos Resultados" ocupa uma página com tudo zerado.
- **Textos automáticos** acompanham a escolha: "do mês", "do trimestre", "do período".
- **Privacidade:** o PDF de apresentação não mostra dizimistas. A lista por número fica na planilha interna.

### 8.3 Conferência do modelo de junho a agosto

As receitas, os totais e os saldos fecham entre si. Três pontos para o sistema resolver:

1. **Faltam R$ 15.005,72 na página de despesas.** Os 9 grupos somam R$ 70.213,28 de R$ 85.219,00; os outros 17,6% não aparecem. Mostrar sempre a linha **"Demais despesas"**, para a lista fechar com o total.
2. **O Dízimo CAEB de junho e de julho foi pago em setembro**, por isso não aparece no trimestre. O relatório precisa separar **o que é devido pelo mês** do **que foi pago no mês** (seção 8.6).
3. **O acumulado do ano não bate com o balanço da planilha.** O PDF mostra saldo positivo de R$ 716,65 de janeiro a agosto; o balanço mostra R$ 3.729,09 negativos, e é ele que fecha com o saldo das contas. Achar a causa antes de usar o PDF como gabarito.

### 8.4 Regras dos números

- Transferência entre contas e lançamento ignorado ficam **fora** de receitas e despesas.
- O que ainda não foi confirmado ou identificado aparece numa linha própria, **"A classificar"**. Assim o resultado continua batendo com o saldo, e nada é contado como dízimo sem confirmação.
- O relatório da Administrativa inclui tudo o que é **dela**, mesmo que tenha caído em outro banco (seção 12).
- Receita não administrativa (fundos, item 13) aparece separada, e não some no total.
- **Mês aberto** pode gerar relatório, com a marca **"Prévia"** em todas as páginas. Definitivo, só com o mês fechado.
- O relatório definitivo **guarda os números do momento**. Se um mês for reaberto, o sistema avisa que o PDF antigo ficou desatualizado.
- Antes de gerar, o sistema confere: categorias = total; meses = período; receitas − despesas = resultado. Se não fechar, não gera e diz onde está a diferença.

### 8.5 O que é preciso para funcionar

- Plano de contas, contas e saldos, transferências e fechamento (itens 1, 2, 3 e 5).
- **Lançamentos de 2026**, que vêm da planilha (seção 9).
- Identidade visual por igreja: nome, cidade, ministério, logo e cores. O verde do modelo é o padrão da ICCV.
- No código: `relatorio.ts` (só o cálculo, com teste), `relatorio-pdf.ts` (as páginas) e a rota de geração na fila de PDF que já existe.
- **Primeiro teste:** gerar junho a agosto de 2026 pelo sistema e comparar com o balanço da planilha e com o PDF.

### 8.6 Repasse percentual (na Cidade Verde, o Dízimo CAEB)

No sistema, isto é um **repasse percentual configurável**: nome, quem recebe, percentual, categorias da base e vencimento. Uma igreja pode ter nenhum, um ou vários. "CAEB" é só o nome que a Cidade Verde dá ao dela. Os números abaixo são a configuração dela.

O sistema precisa da **regra** e do controle do que falta. O acerto dos valores de 2026 é feito fora deste plano e entra aqui só como saldo inicial.

**Cálculo**

- **Devido do mês** = 10% × (dízimos + ofertas do mês), arredondado ao centavo.
- **Entram na base** só as categorias marcadas com "entra na base do CAEB" (item 1). Padrão: **Dízimos** e **Ofertas**. Ofertas com destino certo, rendimentos, transferências e receitas não administrativas ficam fora.
- **Configurável por igreja:** percentual (10%), categorias da base e dia de vencimento no mês seguinte.
- Dízimo ainda não confirmado (seção 7.3) não entra na base.

**Repasses**

- Cada repasse aponta para o **mês de referência**, que não é o mês do pagamento. Um mês pode ter vários repasses, e um repasse pode ser dividido entre vários meses.
- **Situação do mês** = devido − repassado: em aberto, parcial, quitado ou pago a mais. O que foi pago a mais compensa o mês seguinte.
- **Saldo acumulado** = saldo inicial + devido dos meses fechados − repasses.
- **Saldo inicial do CAEB:** campo com valor, data e observação, preenchido na implantação com o resultado do acerto de 2026. Os repasses anteriores a essa data ficam no histórico e não entram de novo na conta.

**Mês aberto**

- Mostra o devido como **estimativa**.
- Dá para registrar um repasse antes do fechamento, como **adiantamento**. Ao fechar, o sistema calcula o complemento exato.
- Se um mês for reaberto e a base mudar, o sistema recalcula e mostra a diferença.

**Classificação:** pagamento ao Conselho **não é sempre** Dízimo CAEB, porque vão também outras ofertas e reembolsos. O sistema sugere, pergunta o mês de referência e a pessoa confirma.

**Tela:** uma tabela por mês com base, devido, repassado, situação e acumulado, e o aviso do que venceu e não foi pago.

**Exemplo inventado:** dízimos de R$ 10.000,00 e ofertas de R$ 500,00 dão um devido de R$ 1.050,00. Com adiantamento de R$ 900,00, o fechamento mostra **faltam R$ 150,00**.

**Dados:** `remittance_rules` (percentual, categorias, vencimento, saldo inicial) e `remittance_allocations` (lançamento do repasse, mês de referência, valor).

## 9. Migração da planilha de 2026 para o sistema

Objetivo: parar de usar a planilha.

**Origem:** a planilha em uso, "Relatório de Movimentação Financeira 2026", em Planilhas Google (a cópia editável). Lida em 01/01/2027, às 21h40, com as 16 abas e 2.692 lançamentos. Ela continua sendo ajustada, então a leitura é refeita no dia da migração.

### 9.1 O que está pronto

**Janeiro a agosto podem ser importados como meses fechados: 1.728 lançamentos.** Nos oito meses, a soma dos lançamentos é igual ao total da aba, e o saldo de Espécie, Pagbank, Cora e Sicredi fecha sem diferença. Nenhum lançamento desses meses mudou em relação à planilha antiga. Todos têm conta, forma e valor, e todo dízimo tem número ou "Anônimo".

Ajustes na leitura:

- **Janeiro tem colunas diferentes:** sem a coluna "Titular", o resto anda uma coluna para a esquerda.
- **Uma data como texto:** linha 54 de maio. A de abril já foi corrigida.
- **Hora:** quase todos já têm. Entra como hora "informada à mão"; 00:00 entra como vazia.
- **Nomes de categoria repetidos** só com maiúscula ou espaço diferente (5 casos): juntar.
- **Transferências, erros de operação e receitas não administrativas** estão nas mesmas tabelas: viram transferência ou fundo, e não receita e despesa.
- **Cartão:** a fatura já vem dividida por item, com o total na anotação. Manter o vínculo entre os itens.

### 9.2 O que falta fechar

| Mês | Situação na planilha em uso |
|---|---|
| Setembro | 12 saídas a identificar (R$ 7.387,06); diferença em Espécie e Pagbank |
| Outubro | 22 saídas a identificar (R$ 8.841,28); diferença em Espécie e Pagbank |
| Novembro | 21 entradas (R$ 2.009,50) e 29 saídas (R$ 24.535,47) a identificar; só um lançamento em espécie; uma linha com data de outubro (358) |
| Dezembro | 204 lançamentos; 13 entradas (R$ 2.350,41) e 27 saídas (R$ 9.307,94) a identificar; faltam o Sicredi de 15 a 31/12 e o dinheiro em espécie |

O Cora e o Sicredi já fecham com o saldo informado em setembro, outubro e novembro.

**Setembro a dezembro entram pelo extrato, e a planilha completa a classificação.** Assim cada lançamento nasce com o código do banco, e um OFX importado depois não duplica. O lançamento do extrato é casado com a linha da planilha por conta, dia, valor e nome, e recebe dela **categoria, número do dizimista, hora, observação e dúvida**. O que não casar aparece numa lista para conferir.

**Cuidados:**

- **Livro Caixa de outubro e de novembro:** as linhas são de 2025, só com o ano trocado. **Não migrar**; refazer com os dados certos.
- **Coluna I:** o texto com "??????" vira **dúvida** aberta; o resto vira **observação**. As cores da planilha não são migradas.
- **Sicredi e PagBank:** o que está nas abas mensais é da Administrativa, mesmo estando nesses bancos, menos o que a planilha marca como "não administrativa". Migrar com essa posse (seção 12).
- Linhas em branco no meio da tabela são lançamentos repetidos que foram apagados.

### 9.3 Como migrar

1. Combinar um dia de **congelamento**: a partir dele, a planilha não muda mais. Baixar o `.xlsx` desse dia e repetir a análise da seção 9.1.
2. Cadastrar contas com o saldo de **31/12/2025**, categorias e números dos dizimistas.
3. Ligar cada número ao membro, com conferência (a busca de nomes da importação de dízimos já faz isso).
4. **Ensaio sem gravar:** mostrar, por mês, lançamentos, totais e saldos, ao lado dos da planilha.
5. Importar janeiro a agosto e fechar os meses, só se a diferença for zero.
6. Importar setembro a dezembro por extrato, trazer a classificação da planilha, resolver as pendências e fechar **na ordem**.
7. Informar o saldo inicial do CAEB (seção 8.6) e gerar o relatório anual. Depois disso, a planilha fica só para consulta.

**Sem duplicar:** chave `planilha2026:<aba>:<linha>`. Janeiro a agosto só pela planilha; de setembro em diante só por extrato, mais o Livro Caixa para o dinheiro em espécie. **Não usar** a importação atual da planilha de dízimos junto, porque os dízimos contariam duas vezes.

## 10. Regras configuráveis

### 10.1 O que é regra e o que é garantia

**Regra** muda de igreja para igreja e fica em **Configurações › Tesouraria**. **Garantia** protege o dinheiro e vale para todas, sem opção de desligar:

- não duplicar lançamento;
- não alterar o que veio do banco (dia, valor, tipo);
- mês fechado não muda sem reabrir;
- dízimo só conta depois de confirmado por uma pessoa;
- toda mudança fica no log.

### 10.2 Criador de regras

Cada regra é uma frase: **quando** (condições) **→ sugerir** (resultado).

| Condições (uma ou várias juntas) | O que a regra sugere |
|---|---|
| entrada ou saída; conta; operação (Pix, boleto, débito) | categoria |
| dia da semana; dia do mês; "primeiro domingo do mês" | pessoa ou família |
| horário, de / até | fundo ou projeto |
| valor, de / até | transferência entre contas |
| nome contém; CPF ou CNPJ; mensagem do Pix contém | trazer para a Administrativa (seção 12) |
| é membro; é dizimista | observação pronta |

Cada regra tem ainda: **ligada ou desligada**, **ordem** (a primeira que servir vale), **validade** opcional e **"aplicar sem pedir confirmação"**, desligado por padrão e indisponível para dízimo.

- **Testar antes de ligar:** mostra quais lançamentos já existentes a regra pegaria.
- **Criar a partir de um lançamento:** ao corrigir uma categoria, o sistema oferece "fazer sempre assim para este favorecido".
- O lançamento guarda **qual regra** sugeriu, e o motivo aparece na tela.
- Mudar uma regra refaz só o que está pendente. O confirmado e os meses fechados não mudam.

### 10.3 Igreja nova: modelos prontos, desligados

A igreja recebe uma lista de modelos e liga o que quiser, ajustando os valores: dízimo por repetição de valor, oferta por dia e horário de culto, favorecido → categoria, compra no primeiro domingo → ceia, transferência pelo CNPJ da própria igreja.

**Exemplo, a configuração da Cidade Verde:**

- quarta-feira, na faixa de horário que ela definir, entrada que não é dízimo → Oferta Círculo de oração;
- primeiro domingo do mês, supermercado, de R$ 15 a R$ 45 → Material para Ceia;
- dízimo: valor mínimo de R$ 100 que se repete em outro mês;
- repasse: CAEB, 10% de dízimos + ofertas, no mês seguinte.

### 10.4 Outras configurações

| Configuração | Cidade Verde |
|---|---|
| Fechar o mês com dúvida aberta | avisar |
| Fechar com dízimo sugerido sem confirmar | avisar |
| Fechar com lançamento a identificar | avisar |
| Fechar com saldo diferente do extrato | avisar |
| Categorias, grupos, cores e o que é administrativo | plano de contas dela |
| Repasses percentuais | CAEB |
| Relatório: opção padrão, páginas, logo e cores | mensal com resumo anual |
| Conciliação: diferença de dias aceita | 3 |
| Avisos no sininho | ligados |

As opções de fechamento são **avisar**, **impedir** ou **ignorar**. Ao fechar com avisos, a lista das pendências fica gravada no fechamento.

### 10.5 O que hoje está fixo no código e precisa sair

| Onde | O que está fixo |
|---|---|
| `enum FinancialCategory` e listas no front | categorias da Administrativa |
| `CATEGORIAS`, em `tesourarias.ts` | categorias de eventos e congregações |
| `lancamentoDaTransacao`, em `categorias.ts` | a regra de dízimo × oferta e a categoria das saídas (`SAIDAS_DA_PLUGGY`) |
| `TOLERANCIA_DIAS = 3`, em `conciliacao.ts` | diferença de dias na conciliação |
| `PRIMEIRA_JANELA_DIAS = 90`, em `lancamentos.service.ts` | quanto a primeira leitura da Pluggy volta (data de corte por conta) |

`SOBREPOSICAO_DIAS`, `JANELA_DIAS` e os limites de consulta são técnicos e ficam no código.

**Dados:** `treasury_settings` (uma por igreja), `classification_rules` (condições, resultado, ordem, validade, situação) e o catálogo de modelos no código. Os meses fechados guardam a configuração usada.

## 11. Observação e dúvida

### 11.1 Dois campos, duas funções

| | **Observação** | **Dúvida** |
|---|---|---|
| Para quê | informar: "oferta do culto de missões" | perguntar: "este Pix é dízimo ou oferta?" |
| Texto | livre | livre |
| Pede resposta | não | **sim** |
| Vai para a fila | não | **sim** |
| Muda valor ou total | não | não |

Um lançamento pode ter os dois. Nos dois casos o preenchimento é opcional e é feito na própria linha, sem abrir outra tela.

### 11.2 Como a dúvida funciona

1. **Abrir:** o tesoureiro escreve no campo Dúvida e salva. O lançamento ganha o ícone "?" e entra na fila. Ninguém abre dúvida automaticamente.
2. **Avisar:** os outros tesoureiros e os admins da igreja recebem no sininho, que já existe.
3. **Responder:** qualquer tesoureiro ou admin escreve a resposta. Quem perguntou é avisado. Pode haver mais de uma resposta.
4. **Resolver:** na mesma tela, quem responde pode corrigir a categoria, a pessoa ou a tesouraria e clicar em **"Responder e resolver"**.
5. **Reabrir**, se a resposta não bastou.

- **Situações:** aberta, respondida e resolvida.
- **Uma dúvida em aberto por lançamento.** As antigas ficam no histórico, com pergunta, respostas, quem e quando.
- A dúvida **não trava** o lançamento: ele pode ser classificado e continua contando no saldo.
- **Mês fechado:** dá para responder. Se a resposta mudar a categoria, é preciso reabrir o mês.
- Quem abriu pode corrigir ou apagar a pergunta enquanto não houver resposta.
- Tesoureiro de evento não vê as dúvidas da Administrativa.
- Dúvida e observação **não saem no PDF** de apresentação. Na planilha exportada, são duas colunas.

### 11.3 A tela de Pendências

Uma aba **Pendências**, com contador, reúne o que precisa de ação:

| Lista | O que mostra |
|---|---|
| **Dúvidas** | pergunta, data, valor, nome, conta, quem perguntou e há quantos dias |
| **Dízimos a confirmar** | sugestão e motivo, com "confirmar selecionados" |
| **A identificar** | sem categoria ou sem pessoa |
| **Talvez da Administrativa** | dízimos prováveis em contas de projetos e eventos (seção 12) |

Filtros por mês, conta e situação. As mais antigas vêm primeiro. Essa mesma lista aparece ao fechar o mês.

**Dados:** `notes` no lançamento; tabelas `entry_questions` (pergunta, situação, autor, datas, quem resolveu) e `entry_question_replies`. Dois avisos novos no sininho: dúvida aberta e dúvida respondida.

## 12. De qual tesouraria é o dinheiro

### 12.1 O problema

Na Cidade Verde, só o **Cora** é da Administrativa; Sicredi e PagBank são de projetos e eventos. Mas muita gente manda o dízimo para a conta errada. Em 2026, de tudo o que entrou como dízimo e oferta:

| Onde caiu | Valor | Parte |
|---|---:|---:|
| Cora | R$ 273.352,35 | 70,6% |
| **Sicredi** | **R$ 71.522,84** | **18,5%** |
| Espécie | R$ 23.679,38 | 6,1% |
| **PagBank** | **R$ 18.703,01** | **4,8%** |

**Quase um quarto (23,3%) caiu no Sicredi ou no PagBank.** Sem corrigir, some do relatório da Administrativa e da base do CAEB.

### 12.2 O que o sistema faz hoje

- Já dá para dizer de qual tesouraria é cada banco da Pluggy (Administrativa, Eventos ou Congregações). Essa divisão vem **desligada**.
- Dá para levar um lançamento **para** um evento ou congregação.
- **Não dá para fazer o caminho contrário**, trazer para a Administrativa.
- O que entra por uma conta de Eventos **não é ligado ao membro** nem vira sugestão de dízimo, mesmo com o CPF dele.
- Se a divisão dos bancos for salva de novo, `recontarContas` recalcula a tesouraria de todos os lançamentos. Uma correção feita à mão seria **desfeita**.

### 12.3 Como vai funcionar

**Banco e dono são coisas diferentes.** O banco diz onde o dinheiro está; a tesouraria dona diz de quem ele é. A conta define o dono inicial, e a pessoa pode mudar lançamento por lançamento.

- Botão **"Trazer para a Administrativa"**, em um ou em vários lançamentos, de entrada ou de saída.
- Depois disso, o lançamento **é da Administrativa**: as outras tesourarias não o veem mais, nem na lista, nem nos totais, nem no "a distribuir".
- Ao chegar, o sistema procura o membro pelo CPF, aplica as regras da igreja e sugere dízimo ou oferta, para confirmar.
- Entra no relatório e na base do repasse no **mês em que o dinheiro entrou**. Se esse mês está fechado, avisa que é preciso reabrir.
- **Mudar a configuração do banco não desfaz** o que foi corrigido à mão.
- **Devolver** é possível, e as duas ações ficam no log, com quem e quando.
- Se o lançamento já está num evento, o sistema tira de lá e traz numa ação só. Se a tesouraria do evento está fechada ou o lançamento está conciliado lá, explica o que desfazer antes.
- **Quem pode:** tesoureiros e admins da igreja. Tesoureiro de evento, não.
- **Trazer só uma parte** (um Pix com dízimo e inscrição juntos) usa o desdobramento do item 15.

**Ajuda para achar:** a lista "Talvez da Administrativa" mostra os lançamentos das outras contas cujo CPF é de membro e que as regras apontam como dízimo ou oferta. A pessoa marca e traz. Nada muda de dono sozinho.

### 12.4 O dinheiro fica no banco onde caiu

Na Cidade Verde, o valor **não é transferido** para o Cora. Mudar o dono é só controle. Por isso o sistema mostra dois saldos, e eles não se misturam:

- **Saldo do banco:** tudo o que há na conta, de qualquer dono. É o que se compara com o extrato. Não muda quando o dono muda.
- **Saldo da tesouraria:** tudo o que é dela, em qualquer banco.

**Exemplo inventado:**

| | Cora | Sicredi | PagBank | Total da tesouraria |
|---|---:|---:|---:|---:|
| Administrativa | 10.000,00 | 2.000,00 | 500,00 | **12.500,00** |
| Projetos e eventos | 0,00 | 6.000,00 | 4.500,00 | **10.500,00** |
| **Saldo do banco** | **10.000,00** | **8.000,00** | **5.000,00** | **23.000,00** |

- Esse quadro aparece na tela de contas e no relatório da Administrativa, na página de saldos. Assim fica claro que a Administrativa tem R$ 12.500,00, mas só R$ 10.000,00 no Cora.
- **O sistema não cobra transferência**, nem mostra "a transferir".
- Se um dia alguém transferir entre contas, o lançamento é **transferência**, e não receita nova. Vale a regra geral do item 3, pelo CNPJ da igreja.

### 12.5 Aviso ao tesoureiro do evento

- Quando um lançamento sai de um evento para a Administrativa, o **tesoureiro daquele evento** recebe um aviso no sininho: data, valor e quem trouxe. O mesmo vale se for devolvido.
- O aviso **não mostra** a categoria nem diz que é dízimo, porque isso é informação da Administrativa.
- Vários lançamentos trazidos de uma vez geram **um aviso só**, com a quantidade e o total.
- Se o lançamento estava na conta de Eventos, mas ainda sem evento definido, não há tesoureiro a avisar.

### 12.6 Enquanto a Pluggy não estiver conectada

Em 01/01/2027, o Sicredi e o PagBank ainda **não estão conectados**. Isso não impede o começo, que depende só do Cora.

- **Até conectar:** o dízimo que cair no Sicredi ou no PagBank é lançado **à mão**, com a conta certa e a Administrativa como dona.
- **Depois de conectar:** a leitura traz o mesmo Pix, e a **conciliação** que já existe junta os dois. O dízimo conta uma vez só, e o do banco herda a categoria e a pessoa. A conciliação precisa funcionar também para lançamento manual que tem como par um movimento de conta de Eventos; hoje ela só olha a Administrativa. O par conciliado passa a ser da Administrativa.
- **Prazo:** a primeira leitura volta 90 dias. Conectar **até o fim de março** garante que ela alcance 1º de janeiro.
- Ao conectar, ligar a divisão dos bancos **antes** da primeira leitura.

### 12.7 O que muda no código

- O cadastro de contas (item 2) passa a ter a **tesouraria padrão**, valendo para conta por arquivo e por Pluggy. Substitui o `itemAccounts`, que só conhece bancos da Pluggy.
- No lançamento: `accountSetManually`, `accountSetById` e `accountSetAt`. `recontarContas` pula os marcados.
- A importação guarda nome e CPF da outra ponta também nas contas de Eventos, para a lista de sugestões. Hoje só guarda o nome, e o CPF se perde.
- Rotas: `POST lancamentos/trazer` e `POST lancamentos/devolver`, aceitando vários.
- **Testes:** trazer e conferir que o evento não vê mais; salvar a divisão dos bancos e conferir que não voltou; conferir que o saldo do banco não mudou; conciliar um dízimo manual com o que veio da conta de Eventos e conferir que conta uma vez só.
- **Avisos:** um tipo novo no sininho, para o tesoureiro do evento.
