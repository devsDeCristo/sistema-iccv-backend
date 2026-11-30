import type {
  AuthenticationCreds,
  AuthenticationState,
  SignalDataTypeMap,
} from 'baileys';
import { PrismaService } from 'src/prisma';
import { loadBaileys } from './baileys.loader';
import { SecretCryptoService } from 'src/crypto/secret-crypto.service';

/**
 * Estado de autenticação do Baileys guardado no Postgres, **por igreja**.
 *
 * O equivalente pronto da biblioteca (`useMultiFileAuthState`) grava em disco,
 * o que não serve aqui: o container é recriado a cada deploy e a sessão iria
 * junto — alguém teria que parear o número de novo toda vez que subisse uma
 * versão.
 *
 * O formato é o mesmo que a biblioteca usa em arquivo: JSON serializado com o
 * `BufferJSON`, que é quem sabe transformar Buffer e Uint8Array em texto e
 * trazer de volta.
 *
 * Todas as funções daqui pedem o `churchId` e nenhuma tem versão sem ele. É de
 * propósito: a chave interna do Baileys (`creds`, `pre-key-3`) se repete entre
 * as sessões, e uma consulta que esquecesse a igreja leria — ou sobrescreveria
 * — a credencial da vizinha.
 */

const CHAVE_CREDENCIAIS = 'creds';

/**
 * A sessão vai cifrada para o banco, no mesmo cofre das credenciais de
 * gateway (`PAYMENT_CREDENTIALS_KEY`). Em claro, quem tivesse um dump ou um
 * backup do banco tomava o número de WhatsApp da igreja. Até 30/11/2026 ia em
 * claro; essas linhas antigas continuam legíveis e são cifradas na primeira
 * leitura (`abrir` + `gravar`), sem precisar parear de novo.
 *
 * Sem a chave configurada (ambiente local), grava em claro como antes.
 */
let cofre: SecretCryptoService | undefined;
const cofreDaSessao = () => (cofre ??= new SecretCryptoService());

/** O envelope do cofre começa por `v<versão>.`; o JSON em claro, nunca */
const ehEnvelope = (data: string) => /^v\d+\./.test(data);
const contextoDe = (churchId: string, id: string) =>
  `whatsapp:${churchId}:${id}`;

function selar(churchId: string, id: string, texto: string) {
  const c = cofreDaSessao();
  return c.disponivel ? c.cifrar(texto, contextoDe(churchId, id)) : texto;
}

/** O texto da linha, e se ela ainda está em claro (para cifrar de novo) */
function abrir(churchId: string, id: string, data: string) {
  if (ehEnvelope(data)) {
    return {
      texto: cofreDaSessao().decifrar<string>(data, contextoDe(churchId, id)),
      emClaro: false,
    };
  }
  return { texto: data, emClaro: cofreDaSessao().disponivel };
}

/** Chave de uma entrada do Signal: `pre-key-3`, `session-5511...`, etc. */
const chaveDe = (tipo: string, id: string) => `${tipo}-${id}`;

export interface WhatsappAuthState {
  state: AuthenticationState;
  /** Grava as credenciais; o Baileys chama a cada `creds.update`. */
  saveCreds: () => Promise<void>;
}

export async function useDatabaseAuthState(
  prisma: PrismaService,
  churchId: string,
): Promise<WhatsappAuthState> {
  const { BufferJSON, initAuthCreds, proto } = await loadBaileys();

  const ler = async (id: string) => {
    const linha = await prisma.whatsappAuth.findUnique({
      where: { churchId_id: { churchId, id } },
    });
    if (!linha) return null;

    const { texto, emClaro } = abrir(churchId, id, linha.data);
    const valor = JSON.parse(texto, BufferJSON.reviver);
    if (emClaro) await gravar(id, valor);
    return valor;
  };

  async function gravar(id: string, valor: unknown) {
    const data = selar(
      churchId,
      id,
      JSON.stringify(valor, BufferJSON.replacer),
    );

    await prisma.whatsappAuth.upsert({
      where: { churchId_id: { churchId, id } },
      create: { churchId, id, data },
      update: { data },
    });
  }

  const apagar = async (id: string) => {
    await prisma.whatsappAuth.deleteMany({ where: { churchId, id } });
  };

  const creds: AuthenticationCreds =
    (await ler(CHAVE_CREDENCIAIS)) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (tipo, ids) => {
          const encontrados: { [id: string]: any } = {};

          // Uma consulta para todas, e não uma por chave: mandar para um grupo
          // pede a sessão de cada aparelho de cada participante — num grupo
          // de mil pessoas, milhares de ids de uma vez.
          const linhas = await prisma.whatsappAuth.findMany({
            where: { churchId, id: { in: ids.map((id) => chaveDe(tipo, id)) } },
            select: { id: true, data: true },
          });
          const porChave = new Map(linhas.map((l) => [l.id, l.data]));

          for (const id of ids) {
            const chave = chaveDe(tipo, id);
            const data = porChave.get(chave);
            if (!data) continue;

            const { texto, emClaro } = abrir(churchId, chave, data);
            let valor = JSON.parse(texto, BufferJSON.reviver);
            // a linha antiga, em claro, sai daqui cifrada
            if (emClaro) await gravar(chave, valor);

            // A biblioteca espera este tipo já desempacotado; os outros ela
            // consome como vieram.
            if (tipo === 'app-state-sync-key') {
              valor = proto.Message.AppStateSyncKeyData.fromObject(valor);
            }

            encontrados[id] = valor;
          }

          return encontrados as {
            [id: string]: SignalDataTypeMap[typeof tipo];
          };
        },

        set: async (dados) => {
          // Uma escrita por chave, em sequência. Em registro novo isso chega a
          // ~100 pre-keys de uma vez, e é a única hora em que o volume importa;
          // no dia a dia são poucas por mensagem.
          for (const tipo in dados) {
            for (const id in dados[tipo]) {
              const valor = dados[tipo][id];
              const chave = chaveDe(tipo, id);

              if (valor) {
                await gravar(chave, valor);
              } else {
                await apagar(chave);
              }
            }
          }
        },
      },
    },

    saveCreds: () => gravar(CHAVE_CREDENCIAIS, creds),
  };
}

/** Apaga a sessão de uma igreja — usado quando o número dela é desconectado. */
export async function clearDatabaseAuthState(
  prisma: PrismaService,
  churchId: string,
) {
  await prisma.whatsappAuth.deleteMany({ where: { churchId } });
}

/**
 * Existe número pareado? É o que decide se o sistema reconecta sozinho ao subir.
 *
 * Não basta a linha existir: o Baileys grava credenciais assim que o QR é
 * gerado, e um pareamento abandonado no meio deixa esse rascunho para trás.
 * Subir com ele faria a API gerar QR atrás de ninguém, num laço sem fim — o que
 * vale é o `registered`, marcado só quando o celular confirma.
 */
export async function hasStoredCredentials(
  prisma: PrismaService,
  churchId: string,
) {
  const linha = await prisma.whatsappAuth.findUnique({
    where: { churchId_id: { churchId, id: CHAVE_CREDENCIAIS } },
  });

  return linhaEstaPareada(churchId, linha);
}

/**
 * As igrejas que têm número pareado, para o serviço reconectar todas ao subir.
 *
 * Uma consulta só em vez de uma por igreja: com o tempo o sistema terá mais
 * igrejas do que sessões, e perguntar uma a uma seria uma ida ao banco por
 * igreja para descobrir, na maioria, que não há nada para reconectar.
 */
export async function churchIdsComSessao(
  prisma: PrismaService,
): Promise<string[]> {
  const linhas = await prisma.whatsappAuth.findMany({
    where: { id: CHAVE_CREDENCIAIS },
    select: { churchId: true, data: true },
  });

  const pareadas: string[] = [];

  for (const linha of linhas) {
    if (await linhaEstaPareada(linha.churchId, linha)) {
      pareadas.push(linha.churchId);
    }
  }

  return pareadas;
}

/** Ver a nota de `hasStoredCredentials`: o que vale é o `registered`. */
async function linhaEstaPareada(
  churchId: string,
  linha: { data: string } | null,
) {
  if (!linha) return false;

  const { BufferJSON } = await loadBaileys();
  const { texto } = abrir(churchId, CHAVE_CREDENCIAIS, linha.data);
  const creds: AuthenticationCreds = JSON.parse(texto, BufferJSON.reviver);

  return !!creds?.registered;
}
