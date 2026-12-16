-- Menor liberado sem termo porque os pais também estão no evento. As liberações
-- anteriores ficam falsas: todas tinham o termo anexado.
ALTER TABLE "EventOnUsers" ADD COLUMN "guardianAtEvent" BOOLEAN NOT NULL DEFAULT false;
