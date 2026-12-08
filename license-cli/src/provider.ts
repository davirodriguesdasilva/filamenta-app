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

/* ---------- Afiliados ---------- */

/** Plano criado para um afiliado: o ID e o link de assinatura dele. */
export interface PlanCopy {
  planId: string;
  url: string;
}

/** Assinatura de qualquer situação (ativa, cancelada, pausada...), sem dados pessoais. */
export interface SubscriptionRecord {
  id: string;
  planId: string;
  /** Situação no provedor, como ele informa. */
  status: string;
  /** Identificador da conta de quem paga ('' se o provedor não informar). Não é o e-mail. */
  payerId: string;
  /** Quando a assinatura foi criada (ISO 8601). */
  createdAt: string;
}

/** Pagamento de uma assinatura. */
export interface PaymentRecord {
  id: string;
  /** Situação atual: "approved", "refunded", "charged_back", "in_mediation"... */
  status: string;
  amountCents: number;
  /** Quando foi aprovado (ISO 8601). Continua preenchido se depois houver estorno. */
  approvedAt: string;
}

export interface AffiliateProvider {
  /**
   * Cria um plano igual ao modelo (preço, ciclo, meios de pagamento, textos) e devolve o ID e
   * o link de assinatura dele. `reference` identifica o afiliado no painel do provedor.
   */
  copyPlan(templatePlanId: string, reference: string): Promise<PlanCopy>;
  /** Todas as assinaturas do plano, em qualquer situação. */
  listSubscriptions(planId: string): Promise<SubscriptionRecord[]>;
  /** Primeiro pagamento aprovado da assinatura (mesmo que estornado depois), ou null. */
  firstPayment(subscriptionId: string): Promise<PaymentRecord | null>;
}

/* ---------- Planos padrão ---------- */

/** Plano de assinatura que o license-cli cria, sem período grátis. */
export interface NewPlan {
  /** Nome que o cliente vê no pagamento, por exemplo "Filamenta Pro mensal". */
  reason: string;
  /** Meses entre as cobranças: 1 (mensal) ou 12 (anual). */
  months: number;
  amountCents: number;
  /** Página para onde o cliente volta depois de assinar. */
  backUrl: string;
  /** Referência externa que identifica o plano no painel do provedor. */
  reference: string;
}

/** Plano de assinatura que já existe no provedor. */
export interface PlanRecord {
  planId: string;
  /** Link de assinatura ('' se o provedor não trouxer um link válido). */
  url: string;
  /** Referência externa ('' se não houver). */
  reference: string;
  /** Situação no provedor, como ele informa ("active", "canceled"...). */
  status: string;
  /** Meses entre as cobranças, ou null se o ciclo não for contado em meses. */
  months: number | null;
  /** Valor de cada cobrança em reais, em centavos, ou null se não houver. */
  amountCents: number | null;
}

export interface PlanProvider {
  /** Todos os planos de assinatura da conta, em qualquer situação. */
  listPlans(): Promise<PlanRecord[]>;
  /** Cria um plano e devolve o ID e o link de assinatura dele. */
  createPlan(plan: NewPlan): Promise<PlanCopy>;
}

/** Falha ao consultar o provedor. A mensagem nunca contém e-mails, tokens ou segredos. */
export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}
