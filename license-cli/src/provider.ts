/**
 * Contrato do provedor de pagamentos. O `sync` só conhece esta interface: trocar o Mercado
 * Pago por outro provedor é escrever outra classe que a implemente.
 */

/** Assinatura ativa (cobrança recorrente autorizada), já com os dados que a licença precisa. */
export interface ActiveSubscription {
  /** Identificador da assinatura no provedor. */
  id: string;
  /** Identificador do plano de assinatura no provedor. */
  planId: string;
  /** E-mail do pagador, em minúsculas. */
  payerEmail: string;
  /** Data da próxima cobrança (ISO 8601). */
  nextPaymentAt: string;
}

export interface ProviderListing {
  subscriptions: ActiveSubscription[];
  /** Assinaturas ativas que não puderam ser usadas (sem e-mail ou sem data de cobrança). */
  incomplete: number;
}

export interface PaymentProvider {
  /** Nome curto, gravado no campo `source` da licença. */
  readonly name: string;
  /**
   * Lista todas as assinaturas ativas de um plano, percorrendo todas as páginas.
   * Qualquer falha de rede ou resposta inesperada lança ProviderError: o `sync` aborta sem
   * alterar nenhum arquivo.
   */
  listActiveSubscriptions(planId: string): Promise<ProviderListing>;
}

/** Falha ao consultar o provedor. A mensagem nunca contém e-mails, tokens ou segredos. */
export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}
