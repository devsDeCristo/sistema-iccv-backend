# Inscrições

Como um usuário entra num evento: vagas por grupo, lista de espera, termo do
evento, aprovação de menor de idade, troca de grupo, remoção e o e-mail de
confirmação. A janela de abertura/fechamento de cada grupo tem regra própria
— ver `docs/inscricao-em-grupos.md` — aqui ela só é citada como um passo
anterior à contagem de vagas.

## Transação e concorrência

Toda inscrição passa por `_registerUserInEventTx`, chamada por
`registerUserInEvent` numa transação `Serializable`: duas pessoas podem
disputar a mesma última vaga do grupo ao mesmo tempo, e sem isolamento forte
as duas leriam "tem vaga" antes de qualquer uma escrever.

- **Retry automático:** conflito de serialização (`40001` cru ou `P2034` do
  Prisma) faz `registerUserInEvent` chamar a si mesma de novo, até **5
  tentativas**.
- **Sem retry com transação externa:** se quem chamou já passou uma `tx`
  (ex.: `updateUserFromEvent`), o conflito já abortou a transação do
  chamador — o erro sobe direto.
- **Vale para a waitlist também:** entrar na lista de espera passa pela
  mesma `_registerUserInEventTx`, sob a mesma trava.

Arquivo: `src/event/event.service.ts` (`registerUserInEvent`,
`_registerUserInEventTx`).

## Vagas e lista de espera

Dentro da transação: checa a janela do grupo (só para quem se inscreve
sozinho), conta uma vez, por grupo pedido, quantas
`EventOnUsersRolesRegistration` já existem, e então processa role por role.

- **Vaga livre:** upsert em `EventOnUsers`, cria a
  `EventOnUsersRolesRegistration` e o `Payment` da inscrição (gratuita nasce
  `PAID`/`CASH`; paga nasce `WAITING`/`OTHER`, aguardando o gateway — ciclo
  completo em `docs/pagamentos.md`).
- **Grupo cheio** (contagem ≥ `capacity`, quando `capacity` não é nulo):
  cria `Waitlist { userId, eventId, roleRegistrationId }` em vez de
  matricular.

### Lista de espera andando

| Rota | Método | Quem pode | Efeito |
| --- | --- | --- | --- |
| `:idEvent/waitlist/users` | GET | `ADMIN_ROLES` | Lista a waitlist, com posição por grupo (`createdAt`/`id`) |
| `:idEvent/waitlist/users/:idUser/rule/:roleRegistrationId` | DELETE | `ADMIN_ROLES` | Remove a entrada, sem mexer em vaga |
| `:eventId/waitlist/move` | PUT | `ADMIN_ROLES` | Move alguém da waitlist para o grupo, liberando a vaga de outro inscrito |

`movedUserFromWaitlistToEvent` (o PUT acima) roda em transação
`Serializable` própria: apaga a entrada da waitlist, remove a role do
usuário que sai do grupo (e a `EventOnUsers` dele, se não sobrar role
nenhuma no evento) e chama `registerUserInEvent` para matricular quem
estava esperando. Sem vaga mesmo assim, desfaz tudo com `400 - Não há vagas
disponíveis no evento para nesse grupo`. A inscrição criada guarda em
`waitlistedAt` quando a pessoa entrou na espera (desde 09/12/2026): o
relatório de inscrições a conta como reposição de vaga, e não como procura
nova (ver `docs/eventos.md`).

Arquivos: `src/event/event.service.ts` (`findUsersInWaitlist`,
`removeUserFromWaitlist`, `movedUserFromWaitlistToEvent`),
`src/event/event.controller.ts`.

## Uma inscrição por grupo

`_registerUserInEventTx` recusa com `400`:

- **Roles de grupos diferentes:** duas roles do mesmo grupo no pedido →
  "As regras devem pertencer a grupos diferentes".
- **Role repetida:** pedir de novo uma role já registrada → "Usuário já
  registrado em grupos no evento".
- **Grupo já ocupado:** pedir role de um grupo em que a pessoa já tem outra
  role → "Usuário já registrado em uma regra do mesmo grupo neste evento".
- **Já na waitlist para a role:** "Usuário já está na lista de espera para
  algumas regras de grupo no evento".

Roda tudo na mesma transação serializable, então vale também contra uma
segunda inscrição disparada em paralelo.

## Termo do evento

Termo de inscrição vive em `data.registrationTerm` (HTML). `exigeAceiteDeTermo`
(`src/event/event-terms.ts`) decide se ele "existe de verdade" — string
vazia, `<p><br></p>` (caixa usada e apagada no editor) ou HTML sem texto e
sem `img`/`iframe`/`video` não exigem aceite.

- **Quando exige:** só para quem se inscreve a si mesmo. Admin inscrevendo
  outra pessoa não aceita termo em nome de ninguém, e a inscrição sai sem
  `termsAcceptedAt`.
- **Sem aceite:** corpo sem `acceptedTerms: true` num evento com termo →
  `400 - É preciso aceitar os termos do evento para se inscrever`.
- **Gravação:** `EventOnUsers.termsAcceptedAt` recebe a data só quando
  houve aceite nesta chamada — inscrever-se de novo em outro grupo sem
  marcar o termo de novo não apaga o carimbo anterior.

Arquivo: `src/event/event-terms.ts` (`termoDeInscricao`,
`exigeAceiteDeTermo`), testes em `event-terms.spec.ts`. DTO:
`roleEventDto.acceptedTerms`. Tela: `ic-front, docs/inscricao-no-evento.md`.

## Menor de idade e aprovação do responsável

Elegibilidade decidida na hora da inscrição, com a idade **na data de
início do evento** (`event.startDate`), não na data da inscrição.

- **Corte:** `calculateAge(user.birthday, event.startDate) < idadeDoTermo(event.data)`
  → `MinorApprovalStatus.PENDING`; caso contrário, `NOT_REQUIRED`.
- **Idade do corte por evento** (`idadeDoTermo`, `src/event/event-terms.ts`):
  16 ou 18, do switch "Exigir até os 18 anos" no cadastro do evento
  (`data.minorAgeLimit`). Ausente ou qualquer outro valor é 16 — a regra de
  antes do switch, então eventos antigos não mudam.
- **Troca do corte com inscritos:** ao salvar o evento com outro limite,
  `reclassificarMenores` revê as inscrições na mesma transação. Quem passou a
  precisar do termo (ex.: 17 anos, de 16 para 18) vira `PENDING`; quem deixou
  de precisar vira `NOT_REQUIRED` (revisão e motivo limpos; o termo enviado
  fica). Quem não muda de lado fica como está. Mudar só a data de início não
  reclassifica ninguém (comportamento de antes).
- **`calculateAge`** (`src/utils/age.ts`): idade completa em anos numa data
  de referência qualquer.

| Status | Significado |
| --- | --- |
| `NOT_REQUIRED` | Maior de idade na data do evento — não precisa de termo |
| `PENDING` | Menor; aguardando envio do termo ou revisão do admin |
| `APPROVED` | Admin liberou o participante: conferiu o termo, ou os pais estão no evento (`guardianAtEvent`) |
| `REJECTED` | Admin recusou o termo — o responsável pode reenviar |

**Envio do termo assinado** — `POST :idEvent/users/:idUser/guardian-term`
(multipart, campo `termFile`), sem `@Roles`: vale para o próprio usuário e
para quem tem permissão de inscrever terceiros (`assertPodeInscrever`). Recusa `404` sem inscrição, `400` se `NOT_REQUIRED`. O
arquivo vira data URI gravado em `signedTermUrl` (sem Storage — cada termo
é um arquivo só). Todo reenvio, mesmo após recusa, volta o status para
`PENDING` e limpa motivo, `guardianAtEvent` e dados de revisão anteriores.

**Aprovação/recusa** — `PUT :idEvent/users/:idUser/guardian-approval`,
`ADMIN_ROLES`. Corpo `GuardianApprovalDto` (`status`: `APPROVED`/`REJECTED`;
`reason` obrigatório em `REJECTED`; `guardianAtEvent` opcional). Recusa `400`
se `NOT_REQUIRED`, se `APPROVED` sem `signedTermUrl` gravado e sem
`guardianAtEvent`, ou se `REJECTED` sem `reason`.
Grava `minorApprovalReviewedById`/`minorApprovalReviewedAt`.

**Pais no evento** (`EventOnUsers.guardianAtEvent`) — quando os
pais/responsáveis também estão no evento, o admin aprova sem termo. É o admin
quem afirma: o sistema não confere se os pais têm inscrição. A coluna guarda
por que não há termo, só vale em `APPROVED` e volta a `false` na recusa, no
envio de um termo ou quando a pessoa deixa de precisar de liberação.

Arquivo: `src/event/event.service.ts` (`uploadGuardianTerm`,
`reviewGuardianApproval`), `src/event/dto/event.dto.ts`
(`GuardianApprovalDto`).

## Troca de grupo

`PUT :idEvent/users/:idUser` (`ADMIN_ROLES`) chama `updateUserFromEvent`, numa
transação `Serializable` própria. A `EventOnUsers` **fica** (termo do menor,
aceite, certificado); só as regras mudam. Até 08/12/2026 a inscrição inteira
era apagada e refeita, e a cascata do banco levava junto o pagamento já
feito, o desconto e o termo.

1. Os pagamentos das regras que saem se soltam da inscrição
   (`roleRegistrationId` nulo) antes de a regra sair, para a cascata não
   apagá-los.
2. As regras que entram passam por `registerUserInEvent` na mesma `tx` (vaga,
   grupos diferentes, evento ligado).
3. Cada regra que sai é pareada com uma que entra (`parearTroca`: mesmo grupo
   primeiro, o resto na ordem). O pagamento antigo vai para a regra nova, no
   lugar do que a inscrição acabou de criar, e o desconto vai junto:
   - **em aberto:** passa a cobrar o ingresso novo (`valorDoIngresso`: preço
     mais os produtos que foram junto), e o checkout ativo dele, com o valor
     antigo, vira `INACTIVE`: o próximo "Pagar" gera um link novo, e a tela do
     Pix para de oferecer o código antigo;
   - **pago ou em análise:** fica como está. Se o ingresso novo custa mais,
     nasce uma **cobrança da diferença** (`Payment.differenceOfId` apontando
     para o pago; sem regra, como a compra avulsa), com o desconto já
     aplicado (`diferencaEmCentavos`). Diferença de troca anterior ainda em
     aberto é refeita; a paga abate. Mais barato, nada a cobrar: a sobra a
     organização devolve por fora;
   - **estornado:** só acompanha a regra nova;
   - **pago sem cobrança** (`pagoSemCobranca`: pago com `amount` zero, ou
     seja, ingresso gratuito ou desconto de 100% sem produto, e sem diferença
     de troca paga): ninguém pagou nada, então troca como o em aberto. O valor
     vira o da regra nova e, se ela custa, o status volta a `WAITING` (método
     `OTHER`). Não nasce cobrança de diferença. O `amount` é o devido de quando
     foi pago (preço e desconto de depois não mexem no pago), então um
     ingresso pago cuja regra ficou gratuita depois segue a regra do pago.
   - em aberto trocado por regra que sai de graça (valor zero) fica `PAID`
     (`CASH`), como a inscrição gratuita nasce.
4. A regra nova herda a data de entrada no grupo (`createdAt`, e
   `waitlistedAt`) da que saiu: o relatório de inscrições não conta a troca
   como procura nova. O desconto só vai junto quando há pagamento.
5. Regra que sai sem outra no lugar leva a cobrança junto, **menos a paga**
   (o pago sem cobrança sai como o em aberto):
   `400 - O ingresso de <grupo> já foi pago. Troque por um ingresso de outro
   grupo em vez de só retirar.`

6. Quarto e transporte restritos (`groupTags`) a grupos em que a pessoa não
   está mais saem (`alocacoesForaDosGrupos`). Sem tag, ou com algum grupo dela
   na tag, ficam. Equipe não tem restrição e fica. A resposta é
   `{ inscricoes, saiuDosQuartos, saiuDosTransportes }`, com os nomes, para a
   tela avisar.

- A inscrição das regras novas usa `registerUserInEvent` com `semEmail`: o
  e-mail saía antes do commit, e com o grupo cheio dizia "lista de espera"
  numa troca que ia ser desfeita.
- Se a nova inscrição cair na waitlist em algum grupo, desfaz tudo: `400 -
  Não há vagas disponíveis no evento para o grupo selecionado`.
- Roda com `tx` própria, então não entra no retry automático — conflito de
  serialização aqui sobe direto.
- A passagem da lista de espera para o grupo (`movedUserFromWaitlistToEvent`)
  não mudou: quem sai do grupo para dar a vaga sai como na remoção, com o
  pagamento.

Arquivos: `src/event/event.service.ts` (`updateUserFromEvent`),
`src/event/troca-de-ingresso.ts`. Testes em `troca-de-ingresso.spec.ts`.

## Evento desligado

`_registerUserInEventTx` recusa inscrição em evento `INACTIVE` (`400 - As
inscrições deste evento estão fechadas`), para todo mundo: quem se inscreve,
o admin pelo painel, a lista de espera andando e a troca de grupo. Vale para o
evento recém-clonado, que nasce desligado enquanto é configurado. A loja já
fechava assim. Desde 08/12/2026.

## Remoção do inscrito

`DELETE :idEvent/users/:idUser/rule/:roleRegistrationId` (`ADMIN_ROLES`)
chama `removeUserFromEvent`. Desde 10/12/2026 a remoção é **do grupo** da
regra, não do evento: inscrita em outros grupos, a pessoa sai só deste — apaga
as `EventOnUsersRolesRegistration` das regras desse grupo e o
`PaymentCheckout`/`Payment` desses ingressos; quarto, ônibus, equipe,
check-in e os outros grupos ficam. Antes, remover numa aba tirava a pessoa
de todos os grupos.

Sendo o último grupo dela, sai do evento inteiro, e a transação apaga, para
aquele usuário naquele evento:

- `PaymentCheckout`/`Payment` **só do ingresso** (`roleRegistrationId`
  preenchido) — compra avulsa da loja fica, é dinheiro já recebido, e o
  checkout dela precisa continuar existindo para o retorno do gateway achar
  a quem dar baixa.
- `BedroomsOnUsers` e `TransportOnUsers` do evento — sai da inscrição, sai
  do quarto e do ônibus.
- `TeamOnUsers` do evento, `Waitlist` do usuário, o `Checkin` do evento, e
  por fim `EventOnUsersRolesRegistration`/`EventOnUsers`. O check-in não tem
  cascata: até 08/12/2026 ficava órfão — na fila, "chamar próximo" o pegava e
  dava erro, e reinscrita a pessoa voltava com o check-in antigo concluído. A
  troca pela lista de espera, quando tira alguém do evento, também apaga o
  check-in dele.

A remoção **não confere pagamento**: quem já pagou também pode ser removido, e
o `Payment` pago do ingresso some junto (a trilha em `payment_logs` fica). O
aviso é da tela: `GET :idEvent/users` devolve o status do pagamento de cada
ingresso em `groupsRegistration[].roles[].paymentStatus` (só o status, para
quem já vê a Tesouraria), e a confirmação muda quando algum está pago ou em
análise — ver `ic-front docs/admin-inscritos.md`. O aviso olha só os
ingressos do grupo da aba, e diz se a pessoa sai do evento (último grupo) ou
continua nos outros.

A resposta traz a contagem de cada apagamento. Existe também `removeRelation`,
que apaga só a `EventOnUsers` — sem rota no controller chamando-a hoje.

Arquivo: `src/event/event.service.ts` (`removeUserFromEvent`,
`removeRelation`).

## E-mail de confirmação

Depois de inscrição bem-sucedida (exceto ao mover alguém da waitlist, que
não reenvia e-mail), `registerUserInEvent` dispara `sendEmailConfirmation`
**fire-and-forget**: o `.catch` só loga o erro, falha de e-mail nunca
derruba a inscrição.

Contém: um cartão por ingresso/role pedida (grupo, role, status `INSCRITO`
ou `LISTA DE ESPERA`, local do evento), faixa com capa/logo do evento,
data e endereço completo, e assinatura do líder espiritual da igreja
organizadora — sem líder vinculado, sai sem assinatura.

Arquivo: `src/event/event.service.ts` (`sendEmailConfirmation`,
`renderTickets`, `renderEventBanner`, `renderSignature`). Tela relacionada:
`ic-front, docs/minhas-inscricoes.md`.

## Inscrição em nome de outra pessoa (`assertPodeInscrever`)

Vale para inscrever, comprar na loja e anexar termo por outra pessoa
(`POST :idEvent/users/:idUser`, `…/products`, `…/guardian-term`). Para fazer
isso é preciso ser admin deste evento ou ter perfil de painel efetivo
(`ADMIN_AREA_ROLES`, o perfil calculado dos vínculos que valem, e não o
gravado) na igreja do evento, o que o `EventTenantGuard` confere.

**A pessoa inscrita pode ser qualquer uma do sistema, de qualquer igreja**
(02/01/2027). O que limita é a busca da tela: CPF completo ou pelo menos dois
nomes. De 09/10/2026 até aqui o servidor exigia também que ela já estivesse no
cadastro da igreja, e recusava gente que a própria busca oferecia. Inscrita, a
pessoa passa a ser alcançada pela igreja (`userChurchScope`); a tomada de conta
que motivou aquela exigência é barrada na edição: e-mail e CPF de outra pessoa
só o super admin troca (ver `docs/usuarios.md`).

## Lista de inscritos sem dado a mais (30/11/2026)

`GET /events/:idEvent/users` (`findUsers`) não devolve mais a linha inteira do
usuário. Saem sempre de fora os campos da conta (`CAMPOS_DA_CONTA`: hash e data
da senha, data do consentimento, bloqueio e o valor do dízimo). A ficha de
cuidado (`CAMPOS_DA_FICHA`: saúde, religião, contato de emergência,
observações, responsável) e o termo assinado do menor (`signedTermUrl`) só
saem para quem administra o evento: super admin, admin da igreja do evento ou
admin deste evento (`administraOEvento`). A tesouraria cuida de pagamento e
recebe a lista sem nada disso. A regra fica em `paraLista`
(`src/user/dados-sensiveis.ts`).

## Inscrição só com pagamento (10/12/2026)

Com a chave da igreja ligada, `registerUserInEvent` chamado pela própria pessoa
(`requesterId === userId`, sem `tx`) passa `{ intencao: true }` a
`_registerUserInEventTx`: as verificações são as de sempre, mas o ingresso pago
vira só uma cobrança (`PENDING_PAYMENT`), sem `EventOnUsers` nem vaga. A
confirmação usa a mesma função com `{ pagamentos, semEspera }`. Painel, lista
de espera e troca de grupo não mudam. Ver `docs/inscricao-so-com-pagamento.md`.
