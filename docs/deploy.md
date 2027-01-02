# Deploy

Push na `main` gera a imagem, publica no GitHub Container Registry e troca a
imagem do serviço no Docker Swarm. Tudo em `.github/workflows/build-push.yml`.
O deploy do front, com as variáveis `VITE_*`, está no repositório `ic-front`,
em `docs/deploy.md`.

## Etapas

1. **Build e push:** imagem `linux/amd64` em `ghcr.io/<repositório>`, com as tags da branch, do commit (`main-<sha>`) e `latest`. `COMMIT_HASH` e `COMMIT_DATE` entram como build-arg.
2. **Secrets do serviço:** todas as secrets do repositório e da organização viram variáveis de ambiente do serviço (ver abaixo).
3. **Atualizar o serviço:** por SSH na VM (ver Acesso à VM), `docker service update` do `sistema-eventos-iccv_api` com a imagem nova. O comando só retorna quando o serviço convergiu; se o healthcheck falhar, o Swarm faz rollback e o passo falha.
4. **Limpeza:** mantém as 10 versões mais recentes do package, sem apagar as tags `latest`, `main` e `homolog`.

O deploy (etapas 2 e 3) só roda na `main` e com a secret `DEPLOY_HOST` cadastrada.

## Acesso à VM (02/01/2027)

O deploy do backend, do front e da landing page entra na VM como `deploy`, um
usuário sem senha e fora do grupo `docker`. Cada repositório tem a sua chave, na
secret `DEPLOY_SSH_KEY`, e ela só atualiza o serviço daquele repositório: o
comando que o GitHub mandar é ignorado.

- **`/home/deploy/.ssh/authorized_keys`:** uma linha por chave, `restrict,command="sudo -n /usr/local/sbin/deploy-servico <api|web|landing>" ssh-ed25519 … <repositório>`. O nome no fim é o que aparece no aviso do Discord (`/usr/local/sbin/avisa-login`). O arquivo é do root, para o `deploy` não poder mudá-lo.
- **`/etc/sudoers.d/deploy`:** libera só esses três comandos.
- **`/usr/local/sbin/deploy-servico`:** escolhe serviço e imagem (sempre `:latest`), roda o `docker service update` e avisa no Discord se deu certo. Falha também quando a versão nova não fica saudável e o Swarm volta para a anterior. Serviço novo entra nesses três arquivos.
- **Cancelar um acesso:** apague a linha da chave em `authorized_keys`.
- **`CHAVE_DA_VM`, no workflow:** é a chave pública da VM. Se ela for recriada, o deploy falha até o valor ser trocado.

## Secrets

- **Automáticas:** não é preciso declarar secret no workflow. Toda secret cadastrada em Settings > Secrets and variables > Actions > Secrets, do repositório ou da organização, é aplicada ao serviço no próximo deploy (`docker service update --env-add CHAVE=valor`).
- **Só do CI, não vão para o serviço:** `GITHUB_TOKEN`, `DEPLOY_HOST`, `DEPLOY_SSH_KEY` e as antigas `DEPLOY_USER` e `DEPLOY_PASSWORD`. Secret nova que for só do CI deve entrar em `SKIP_SECRETS` no workflow.
- **Variáveis que não estão no GitHub:** continuam como estão no serviço. O `--env-add` só cria ou atualiza as que vieram.
- **Secret vazia:** é ignorada, porque aplicá-la apagaria o valor em uso.
- **Secret apagada do GitHub:** continua no serviço até um `docker service update --env-rm CHAVE` manual.
- **Transporte:** as secrets ficam no job numa variável só, `SERVICE_SECRETS`, em base64 e mascarada no log, e vão para a VM pela entrada do SSH. São pares `CHAVE=valor` separados por NUL, porque há valores com quebra de linha, como chaves privadas.

### Por que não vão para a imagem

O package do GHCR é **público**. `ENV` no Dockerfile ou build-arg viram camada da imagem, e `docker pull` seguido de `docker inspect` entregaria a URL do banco, o `JWT_SECRET` e a `PAYMENT_CREDENTIALS_KEY`, a chave que abre as credenciais de gateway de todas as igrejas. Por isso as secrets entram no serviço, no deploy, e nunca no build.

Arquivo: `.github/workflows/build-push.yml`.
