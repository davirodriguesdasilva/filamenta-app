/**
 * Contrato do provedor de pagamentos. O `sync` só conhece esta interface: trocar o Mercado
 * Pago por outro provedor é escrever outra classe que a implemente.
 */

/**
 * Pagamento de uma assinatura que foi aprovado em algum momento.
 *  - "paid": o dinheiro continua com o vendedor (aprovado, ou em disputa ainda sem resultado);
 *  - "reversed": foi devolvido (reembolso) ou contestado no cartão (chargeback).
 */
export interface SubscriptionPayment {
  /** Quando foi aprovado (ISO 8601). O período pago começa aqui. */
  approvedAt: string;
  state: 'paid' | 'reversed';
}

/**
 * Assinatura que tem pagamento recente, em qualquer situação: ativa, pausada ou cancelada.
 * Quem cancela continua com o que já pagou, então a situação não decide a licença; o que
 * decide são os pagamentos.
 */
export interface PaidSubscription {
  /** Identificador da assinatura no provedor. */
  id: string;
  /** Identificador do plano de assinatura no provedor. */
  planId: string;
  /** E-mail do pagador, em minúsculas; '' quando o provedor não informa. */
  payerEmail: string;
  /** A cobrança recorrente está autorizada hoje. */
  active: boolean;
  /** Pagamentos aprovados desde a data pedida, do mais novo para o mais antigo. */
  payments: SubscriptionPayment[];
}

export interface ProviderListing {
  /** Só as assinaturas com algum pagamento aprovado desde a data pedida. */
  subscriptions: PaidSubscription[];
  /** Assinaturas ativas do plano, com ou sem pagamento. */
  active: number;
  /**
   * Assinaturas cujo pagamento foi lido do resumo da própria assinatura, porque as faturas
   * dela não puderam ser lidas. Nessas, um estorno não é percebido.
   */
  fromSummary: number;
}

export interface PaymentProvider {
  /** Nome curto, gravado no campo `source` da licença. */
  readonly name: string;
  /**
   * Lista as assinaturas de um plano que têm pagamento aprovado desde `since`, percorrendo
   * todas as páginas. A data da próxima cobrança não entra: ela avança mesmo quando a
   * cobrança falha.
   * Qualquer falha de rede ou resposta inesperada lança ProviderError: o `sync` aborta sem
   * alterar nenhum arquivo.
   */
  listPaidSubscriptions(planId: string, since: Date): Promise<ProviderListing>;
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
   * Cria um plano igual ao modelo (preço, ciclo, textos), só com os meios de pagamento dos
   * termos de uso, e devolve o ID e o link de assinatura dele. `reference` identifica o
   * afiliado no painel do provedor.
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

/** Meios de pagamento que um plano aceita, como o provedor informa. */
export interface PlanPayments {
  planId: string;
  /** Situação do plano no provedor ("active", "canceled"...; '' se ele não informar). */
  status: string;
  /** Tipos de pagamento liberados, em ordem alfabética. Vazio junto com paymentMethods: todos. */
  paymentTypes: string[];
  /** Meios de pagamento liberados um a um, em ordem alfabética. */
  paymentMethods: string[];
  /** true quando o plano aceita só os meios dos termos de uso: cartão de crédito e saldo. */
  restricted: boolean;
}

export interface PlanProvider {
  /** Todos os planos de assinatura da conta, em qualquer situação. */
  listPlans(): Promise<PlanRecord[]>;
  /** Cria um plano, já só com os meios de pagamento dos termos, e devolve o ID e o link dele. */
  createPlan(plan: NewPlan): Promise<PlanCopy>;
  /** Meios de pagamento que o plano aceita hoje. */
  planPayments(planId: string): Promise<PlanPayments>;
  /** Deixa o plano só com os meios de pagamento dos termos e devolve como ele ficou. */
  restrictPayments(planId: string): Promise<PlanPayments>;
}

/** Falha ao consultar o provedor. A mensagem nunca contém e-mails, tokens ou segredos. */
export class ProviderError extends Error {
  /** Status HTTP da resposta, quando a falha foi uma recusa do provedor. */
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
  }
}
