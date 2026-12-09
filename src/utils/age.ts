/**
 * Idade completa (anos) que `birthday` tem em `atDate`. Não usa a data atual
 * como padrão de propósito: quem chama decide se a base é "hoje" (cadastro do
 * usuário) ou a data de um evento (elegibilidade de menor de idade para
 * aquela inscrição) — ver `MinorApprovalStatus`.
 */
export function calculateAge(birthday: Date, atDate: Date): number {
  let age = atDate.getFullYear() - birthday.getFullYear();
  const beforeBirthdayThisYear =
    atDate.getMonth() < birthday.getMonth() ||
    (atDate.getMonth() === birthday.getMonth() &&
      atDate.getDate() < birthday.getDate());

  if (beforeBirthdayThisYear) age -= 1;

  return age;
}

/**
 * Nascimento hoje ou depois, pelo calendário de Brasília. No celular o
 * seletor de data do site abre com hoje marcado, e muita gente confirmava sem
 * escolher: o cadastro saía com a data do dia.
 */
export function nascimentoNoFuturo(valor: Date | string): boolean {
  const dia = (d: Date) =>
    d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  return dia(new Date(valor)) >= dia(new Date());
}
