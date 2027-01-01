# Avisos do sistema

O modal que aparece depois do login, uma vez por pessoa ("Estamos de cara
nova"). O texto e o desenho de cada aviso moram no `ic-front`
(`docs/avisos.md`); o servidor guarda só quem já viu qual. Aviso novo não pede
mudança aqui.

## Banco (`AnnouncementView`)

- Chave `(userId, announcement)`: uma linha por pessoa e aviso. `announcement`
  é o identificador escolhido no front (`cara-nova`).
- Por conta, e não por aparelho: fechou no celular, não aparece no computador.
- Sai junto com a conta (`onDelete: Cascade`) e fica fora da auditoria (ver
  [logs-e-auditoria.md](logs-e-auditoria.md)).

## Rotas (`/avisos`, qualquer logado)

| Método | Rota | O que faz |
| --- | --- | --- |
| `GET` | `/avisos/status` | `{ contaCriadaEm, vistos }` da pessoa logada |
| `POST` | `/avisos/vistos` | `{ aviso }` (minúsculas, números e hífen, até 60) marca como visto; repetir não dá erro |

`contaCriadaEm` serve para o front não mostrar a uma conta nova os avisos
publicados antes de ela existir. As duas rotas usam o `userId` do token.

## Testes

`src/avisos/avisos.spec.ts`: visto vale só para quem viu, repetir não duplica,
e o formato do identificador.
