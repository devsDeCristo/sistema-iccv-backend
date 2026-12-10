/**
 * Download de imagem por URL gravada no banco (logo e capa do evento, foto de
 * perfil). Essas URLs são texto livre vindo da API — `event.data` é JSON do
 * painel e `profilePhotoUrl` qualquer pessoa grava no próprio perfil —, então
 * o servidor só busca nos hosts do storage. Sem isso, uma "foto" apontando
 * para `http://169.254.169.254/...` ou `http://10.0.0.5:porta` fazia a API
 * requisitar a rede interna ao gerar um PDF (SSRF).
 */
const HOSTS_PADRAO = [
  'firebasestorage.googleapis.com',
  'storage.googleapis.com',
  'lh3.googleusercontent.com',
];

/** Hosts liberados (troca via IMAGE_FETCH_ALLOWED_HOSTS, separados por vírgula) */
function hostsPermitidos(): string[] {
  const doEnv = (process.env.IMAGE_FETCH_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  return doEnv.length ? doEnv : HOSTS_PADRAO;
}

export function podeBaixarImagem(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:') return false;
    const host = hostname.toLowerCase();
    return hostsPermitidos().some(
      (permitido) => host === permitido || host.endsWith(`.${permitido}`),
    );
  } catch {
    return false;
  }
}

const SALTOS_MAXIMOS = 3;

/**
 * `fetch` que confere cada destino **antes** de requisitar, inclusive os
 * redirects: conferir `response.url` depois não adianta, a requisição ao
 * destino do redirect já saiu. Devolve `null` quando algum salto é bloqueado.
 */
export async function buscarImagem(
  url: string,
  signal?: AbortSignal,
): Promise<Response | null> {
  let atual = url;
  for (let salto = 0; salto <= SALTOS_MAXIMOS; salto++) {
    if (!podeBaixarImagem(atual)) return null;
    const resposta = await fetch(atual, { signal, redirect: 'manual' });
    const destino = resposta.headers.get('location');
    if (resposta.status < 300 || resposta.status >= 400 || !destino) {
      return resposta;
    }
    // corpo do 3xx não lido prende a conexão do undici até o GC
    await resposta.body?.cancel();
    atual = new URL(destino, atual).toString();
  }
  return null;
}
