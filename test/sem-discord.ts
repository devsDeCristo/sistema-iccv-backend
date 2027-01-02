// o @prisma/client carrega o .env ao ser importado: sem isto, rodar os testes
// com o webhook preenchido publicava no Discord de verdade
process.env.DISCORD_WEBHOOK_URL = '';
