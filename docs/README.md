# Documentação dos módulos

Cada arquivo descreve um módulo do servidor: o que ele faz, as regras que
valem nele, as rotas e onde está no código. Serve de contexto para quem
(pessoa ou IA) for mexer no backend.

| Módulo | Pasta | Arquivo |
| --- | --- | --- |
| **Acesso** | | |
| Autenticação e permissões | `src/auth`, `src/decorators` | [autenticacao.md](autenticacao.md) |
| Sessões e controle de acesso | `src/auth/sessoes.ts`, `src/logs/sessoes.*` | [sessoes.md](sessoes.md) |
| Usuários | `src/user` | [usuarios.md](usuarios.md) |
| Igrejas | `src/church` | [igrejas.md](igrejas.md) |
| Planos (módulos por igreja) | `src/planos` | [planos.md](planos.md) |
| Membros e famílias | `src/membros` | [membros.md](membros.md) |
| Solicitações (pedidos dos membros à igreja) | `src/solicitacoes` | [solicitacoes.md](solicitacoes.md) |
| Oportunidades (vagas de emprego aos membros) | `src/oportunidades` | [oportunidades.md](oportunidades.md) |
| Termos de Uso | `src/terms` | [termos.md](termos.md) |
| Avisos do sistema (uma vez por pessoa) | `src/avisos` | [avisos.md](avisos.md) |
| **Eventos** | | |
| Eventos | `src/event` | [eventos.md](eventos.md) |
| Inscrições | `src/event` | [inscricoes.md](inscricoes.md) |
| Inscrição em grupos (janela) | `src/event/event-groups.ts` | [inscricao-em-grupos.md](inscricao-em-grupos.md) |
| Loja e produtos | `src/event/event-products.ts` | [loja-e-produtos.md](loja-e-produtos.md) |
| Check-in | `src/checkin` | [checkin.md](checkin.md) |
| Quartos, equipes e transporte | `src/bedrooms`, `src/team`, `src/transport` | [quartos-equipes-transporte.md](quartos-equipes-transporte.md) |
| Crachás e PDF | `src/cracha`, `src/pdf` | [crachas-e-pdf.md](crachas-e-pdf.md) |
| Certificado e lista de presença | `src/certificado` | [certificados.md](certificados.md) |
| Quadrante | `src/quadrante` | [quadrante.md](quadrante.md) |
| **Pagamentos** | | |
| Pagamentos | `src/payment`, `src/gateways` | [pagamentos.md](pagamentos.md) |
| Inscrição só com pagamento | `src/event/inscricao-paga.service.ts` | [inscricao-so-com-pagamento.md](inscricao-so-com-pagamento.md) |
| PagBank | `src/gateways/pagbank` | [pagbank.md](pagbank.md) |
| Mercado Pago | `src/gateways/mercadopago` | [mercadopago.md](mercadopago.md) |
| **Tesouraria** | | |
| Dizimistas, livro-caixa, Pluggy e tesoureiros de evento | `src/tesouraria`, `src/pluggy`, `src/auth/tesoureiro-do-evento.ts` | [tesouraria.md](tesouraria.md) |
| **Comunicação e operação** | | |
| Notícias e WhatsApp | `src/news`, `src/whatsapp` | [noticias-e-whatsapp.md](noticias-e-whatsapp.md) |
| Notificações (sininho) | `src/notificacoes` | [notificacoes.md](notificacoes.md) |
| E-mail | `src/mail` | [email.md](email.md) |
| Dashboard | `src/dashboard` | [dashboard.md](dashboard.md) |
| Logs e auditoria | `src/logs`, `src/context`, `src/prisma` | [logs-e-auditoria.md](logs-e-auditoria.md) |
| Rotinas agendadas | `src/cron` | [cron.md](cron.md) |
| Servidor HTTP (CORS, log e monitor do processo) | `src/main.ts`, `src/common` | [servidor.md](servidor.md) |
| Deploy (CI, imagem e secrets) | `.github/workflows` | [deploy.md](deploy.md) |

As telas estão documentadas no repositório `ic-front`, em `docs/` (índice em
`docs/README.md`).

O app mobile (`ic-app`, área do usuário) consome as mesmas rotas do site, sem
rotas próprias: login, cadastro e senha, `/auth/validate`, `/users/me`,
termos, eventos, inscrição, loja, pagamentos (inclusive o Pix do PayPal),
certificado, quadrante, notícias, notificações, solicitações e oportunidades.
Mudar o contrato dessas rotas afeta o app; a lista por tela está em
`ic-app/docs/`.

## Manter atualizado

Toda modificação, da mais simples à mais complexa, atualiza o `.md` do módulo
que ela toca, no mesmo commit. Módulo novo ganha arquivo próprio e uma linha na
tabela acima. Quando a regra vale também na tela, atualize o `.md` do mesmo
módulo no `ic-front`. Os `.md` não entram na imagem Docker (`**/*.md` no
`.dockerignore`).
