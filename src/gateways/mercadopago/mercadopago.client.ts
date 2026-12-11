import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { criarHttp, falhaDoGateway } from '../core/gateway-http';

/**
 * Um endereço só para os dois ambientes.
 *
 * Quem separa sandbox de produção no Mercado Pago é a credencial, e não a URL
 * — por isso não há mapa de bases aqui como nos outros gateways. E a
 * credencial também não se anuncia: as de teste e as de produção começam com
 * o mesmo `APP_USR-…`, e só o painel sabe de qual aba cada uma saiu.
 */
const BASE = 'https://api.mercadopago.com';

export interface MercadoPagoCredenciais {
  accessToken: string;
  webhookSecret: string;
}

@Injectable()
export class MercadoPagoClient {
  private readonly logger = new Logger(MercadoPagoClient.name);

  private http(cred: MercadoPagoCredenciais) {
    return criarHttp(BASE, {
      headers: { Authorization: `Bearer ${cred.accessToken.trim()}` },
    });
  }

  /**
   * @param idempotencyKey a nossa referência. O Mercado Pago devolve a
   * preferência já criada quando a mesma chave chega de novo — é o que impede
   * que o duplo clique no botão de pagar abra duas cobranças para a mesma
   * inscrição.
   */
  async createPreference(
    payload: Record<string, unknown>,
    cred: MercadoPagoCredenciais,
    idempotencyKey: string,
  ) {
    try {
      const { data } = await this.http(cred).post(
        '/checkout/preferences',
        payload,
        { headers: { 'X-Idempotency-Key': idempotencyKey } },
      );
      return data;
    } catch (err: any) {
      falhaDoGateway(this.logger, 'Mercado Pago', 'criar preferência', err);
    }
  }

  /**
   * Encerra a preferência antes da hora.
   *
   * O Mercado Pago não tem "inativar": o que existe é a janela de validade, e
   * fechá-la no passado é o que derruba o link. Sem isso, o link antigo de um
   * checkout substituído continuaria pagável e a igreja receberia duas vezes.
   */
  async expirePreference(preferenceId: string, cred: MercadoPagoCredenciais) {
    try {
      const ontem = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

      await this.http(cred).put(`/checkout/preferences/${preferenceId}`, {
        expires: true,
        expiration_date_to: ontem,
      });
    } catch (err: any) {
      falhaDoGateway(this.logger, 'Mercado Pago', 'expirar preferência', err);
    }
  }

  /** Os pagamentos amarrados à nossa referência, do mais antigo para o mais novo */
  async searchPayments(
    externalReference: string,
    cred: MercadoPagoCredenciais,
  ): Promise<any[]> {
    try {
      const { data } = await this.http(cred).get('/v1/payments/search', {
        params: {
          external_reference: externalReference,
          sort: 'date_created',
          criteria: 'asc',
        },
      });

      return data?.results ?? [];
    } catch (err: any) {
      falhaDoGateway(this.logger, 'Mercado Pago', 'consultar pagamentos', err);
    }
  }

  /**
   * O pagamento inteiro, buscado pelo id que veio na notificação.
   *
   * A notificação do Mercado Pago traz só o id — de propósito. O status vem
   * daqui, de uma chamada autenticada, e não do corpo do POST: acreditar no
   * corpo seria acreditar em quem o enviou.
   */
  async getPayment(paymentId: string, cred: MercadoPagoCredenciais) {
    try {
      const { data } = await this.http(cred).get(`/v1/payments/${paymentId}`);
      return data;
    } catch (err: any) {
      if (err?.response?.status === 404) return null;
      falhaDoGateway(this.logger, 'Mercado Pago', 'obter pagamento', err);
    }
  }

  /**
   * Cria uma order — hoje, só a de Pix pago na nossa tela.
   *
   * @param idempotencyKey a nossa referência: a chave é obrigatória na API de
   * orders, e repetir o pedido devolve a mesma order em vez de abrir outra.
   */
  async createOrder(
    payload: Record<string, unknown>,
    cred: MercadoPagoCredenciais,
    idempotencyKey: string,
  ) {
    try {
      const { data } = await this.http(cred).post('/v1/orders', payload, {
        headers: { 'X-Idempotency-Key': idempotencyKey },
      });
      return data;
    } catch (err: any) {
      falhaDoGateway(this.logger, 'Mercado Pago', 'criar order', err);
    }
  }

  /** A order inteira; nula quando o Mercado Pago não a conhece */
  async getOrder(orderId: string, cred: MercadoPagoCredenciais) {
    try {
      const { data } = await this.http(cred).get(`/v1/orders/${orderId}`);
      return data;
    } catch (err: any) {
      if (err?.response?.status === 404) return null;
      falhaDoGateway(this.logger, 'Mercado Pago', 'obter order', err);
    }
  }

  /**
   * Cancela uma order ainda não paga. A API só aceita em `action_required` ou
   * `created`; paga, ela responde 409 — e aí não há o que cancelar mesmo.
   */
  async cancelOrder(orderId: string, cred: MercadoPagoCredenciais) {
    try {
      await this.http(cred).post(`/v1/orders/${orderId}/cancel`, undefined, {
        headers: { 'X-Idempotency-Key': `cancelar-${orderId}` },
      });
    } catch (err: any) {
      falhaDoGateway(this.logger, 'Mercado Pago', 'cancelar order', err);
    }
  }

  /** Estorno total: corpo vazio devolve tudo. A chave segura o repetido. */
  async refundPayment(paymentId: string, cred: MercadoPagoCredenciais) {
    try {
      await this.http(cred).post(
        `/v1/payments/${paymentId}/refunds`,
        {},
        {
          headers: { 'X-Idempotency-Key': `estorno-${paymentId}` },
        },
      );
    } catch (err: any) {
      falhaDoGateway(this.logger, 'Mercado Pago', 'estornar pagamento', err);
    }
  }

  /** Estorno total de uma order (o Pix na nossa tela) */
  async refundOrder(orderId: string, cred: MercadoPagoCredenciais) {
    try {
      await this.http(cred).post(`/v1/orders/${orderId}/refund`, undefined, {
        headers: { 'X-Idempotency-Key': `estorno-${orderId}` },
      });
    } catch (err: any) {
      falhaDoGateway(this.logger, 'Mercado Pago', 'estornar order', err);
    }
  }

  /** Quem é o dono deste access token */
  async me(cred: MercadoPagoCredenciais) {
    const { data } = await this.http(cred).get('/users/me');
    return data;
  }

  /** Chave de idempotência para quando não houver uma referência natural */
  chaveAvulsa() {
    return randomUUID();
  }
}
