import {
  alertaDeUsoSimultaneo,
  alertasDaSessao,
  ehIpNovo,
  redeDoIp,
  SessaoParaAlerta,
} from './alertas-de-sessao';
import { juntarFontes } from './sessoes.service';

const CHROME_WIN =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const CHROME_WIN_NOVO = CHROME_WIN.replace('130.0.0.0', '131.0.0.0');
const FIREFOX_LINUX =
  'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0';

const sessao = (p: Partial<SessaoParaAlerta> = {}): SessaoParaAlerta => ({
  id: 's1',
  userId: 'u1',
  ip: '1.1.1.1',
  ips: ['1.1.1.1'],
  userAgents: [CHROME_WIN],
  lastIp: '1.1.1.1',
  lastSeenAt: Date.now(),
  ipNovo: false,
  ...p,
});
const tipos = (s: SessaoParaAlerta) => alertasDaSessao(s).map((a) => a.tipo);

describe('alertas de sessão', () => {
  it('sessão comum não alerta', () => {
    expect(tipos(sessao())).toEqual([]);
  });

  it('navegador atualizado no meio da sessão não é token copiado', () => {
    expect(
      tipos(sessao({ userAgents: [CHROME_WIN, CHROME_WIN_NOVO] })),
    ).toEqual([]);
  });

  it('outro navegador na mesma sessão é alto', () => {
    const [a] = alertasDaSessao(
      sessao({ userAgents: [CHROME_WIN, FIREFOX_LINUX] }),
    );
    expect(a).toMatchObject({ tipo: 'navegador_mudou', nivel: 'alta' });
  });

  it('IP que muda é baixo; mesmo /64 do IPv6 não muda', () => {
    expect(
      alertasDaSessao(sessao({ ips: ['1.1.1.1', '2.2.2.2'] }))[0],
    ).toMatchObject({
      tipo: 'ip_mudou',
      nivel: 'baixa',
    });
    expect(
      tipos(sessao({ ips: ['2804:14c:5b:1::a', '2804:14c:5b:1::b'] })),
    ).toEqual([]);
    expect(redeDoIp('::ffff:10.0.0.1')).toBe('10.0.0.1');
  });

  it('aba aberta de outra rede é média; da mesma rede, nada', () => {
    expect(tipos(sessao({ ipsDasAbas: ['9.9.9.9'] }))).toEqual(['aba_outra_rede']);
    expect(tipos(sessao({ ipsDasAbas: ['1.1.1.1'] }))).toEqual([]);
  });

  it('uso simultâneo só conta sessões em uso nos últimos 15 min', () => {
    const agora = Date.now();
    const a = sessao({
      id: 'a',
      lastIp: '1.1.1.1',
      lastSeenAt: agora - 60_000,
    });
    const b = sessao({
      id: 'b',
      lastIp: '2.2.2.2',
      lastSeenAt: agora - 120_000,
    });
    const parada = sessao({
      id: 'c',
      lastIp: '3.3.3.3',
      lastSeenAt: agora - 3_600_000,
    });
    expect(alertaDeUsoSimultaneo('u1', [a, b], agora)?.nivel).toBe('media');
    expect(alertaDeUsoSimultaneo('u1', [a, parada], agora)).toBeNull();
  });

  it('IP novo: só para quem já tinha login antes, de outra rede', () => {
    const agora = Date.now();
    const antes = agora - 10 * 86_400_000;
    expect(ehIpNovo({ ip: '9.9.9.9', createdAt: agora }, [])).toBe(false);
    expect(
      ehIpNovo({ ip: '9.9.9.9', createdAt: agora }, [
        { ip: '1.1.1.1', em: antes },
      ]),
    ).toBe(true);
    expect(
      ehIpNovo({ ip: '1.1.1.1', createdAt: agora }, [
        { ip: '1.1.1.1', em: antes },
      ]),
    ).toBe(false);
    // o próprio login desta sessão não conta como histórico
    expect(
      ehIpNovo({ ip: '9.9.9.9', createdAt: agora }, [
        { ip: '9.9.9.9', em: agora },
      ]),
    ).toBe(false);
  });
});

describe('juntarFontes (linha do tempo)', () => {
  const ev = (t: number) => ({
    id: String(t),
    em: new Date(t).toISOString(),
    tipo: 'acao' as const,
    titulo: String(t),
  });

  it('fonte cheia corta as outras no último evento dela', () => {
    const r = juntarFontes([
      { eventos: [ev(100), ev(80), ev(50)], cheia: true },
      { eventos: [ev(90), ev(60), ev(40), ev(10)], cheia: false },
    ]);
    expect(r.eventos.map((e) => e.titulo)).toEqual([
      '100',
      '90',
      '80',
      '60',
      '50',
    ]);
    expect(r.cursor).toBe(new Date(50).toISOString());
  });

  it('nenhuma cheia: tudo, sem cursor', () => {
    const r = juntarFontes([
      { eventos: [ev(5), ev(1)], cheia: false },
      { eventos: [ev(3)], cheia: false },
    ]);
    expect(r.eventos.map((e) => e.titulo)).toEqual(['5', '3', '1']);
    expect(r.cursor).toBeNull();
  });
});
