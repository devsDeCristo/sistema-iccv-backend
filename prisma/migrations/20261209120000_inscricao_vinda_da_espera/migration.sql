-- Inscrição que veio da lista de espera guarda quando a pessoa entrou na
-- espera. As anteriores ficam nulas: o relatório as reconhece por terem
-- entrado depois de o grupo esgotar.
ALTER TABLE "EventOnUsersRolesRegistration" ADD COLUMN "waitlistedAt" TIMESTAMP(3);
