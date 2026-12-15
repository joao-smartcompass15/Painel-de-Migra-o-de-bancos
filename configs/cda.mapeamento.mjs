/**
 * FONTE ÚNICA do nome em inglês de cada tabela, coluna, constraint e índice do
 * esquema do serviço. Quem usa:
 *   - `gerar-migration.mjs`  → escreve `004_rename_schema_to_english.sql`;
 *   - o painel de migração   → copia do monólito (nomes em português) para o
 *                               serviço (nomes em inglês);
 *   - `aplicar-no-codigo.mjs` → troca os nomes dentro do SQL dos repositórios.
 *
 * SÓ identificadores do esquema. NÃO mudam: os valores de domínio gravados
 * ('inscricao', 'devido', 'composicao', 'humano'…) e o JSON da API (camelCase).
 *
 * `tenant_id`, `id`, `cda` e `credito_id`-like seguem a regra: a palavra em
 * português vira inglês; "cda" fica (é a sigla do documento).
 */

/** Tabela (português → inglês). */
export const TABELAS = {
  credito: "credit",
  credito_valor: "credit_value",
  credito_exercicio: "credit_fiscal_year",
  credito_composicao: "credit_composition",
  credito_execucao: "credit_enforcement",
  credito_constituicao: "credit_constitution",
  credito_parcelamento: "credit_installment_plan",
  credito_parcelamento_pagamento: "credit_installment_payment",
  credito_alteracao: "credit_change",
  situacao_evento: "status_event",
  credito_prescricao: "credit_limitation",
  prescricao_interrupcao: "limitation_interruption",
  credito_protesto: "credit_protest",
  garantia: "guarantee",
};

/** Colunas que se repetem em várias tabelas (mesmo nome → mesmo inglês). */
const COMUNS = {
  id: "id",
  tenant_id: "tenant_id",
  credito_id: "credit_id",
  processo_id: "case_id",
  criado_em: "created_at",
  atualizado_em: "updated_at",
  encerrado_em: "closed_at",
  exercicio: "fiscal_year",
  situacao_codigo: "status_code",
  situacao_id: "status_id",
  data_situacao: "status_date",
  data_ref: "reference_date",
  data_vencimento: "due_date",
  origem: "source",
  valor_atualizacao: "adjustment_amount",
  valor_multa: "penalty_amount",
  valor_juros: "interest_amount",
  parcelamento_id: "installment_plan_id",
};

/** Colunas de cada tabela, pelo nome em português. */
export const COLUNAS = {
  credito: {
    ...pick(COMUNS, ["id", "tenant_id", "origem", "situacao_codigo", "situacao_id", "data_situacao", "criado_em", "atualizado_em"]),
    lote_id: "batch_id",
    importacao_id: "import_id",
    criado_por_plataforma_id: "created_by_platform_id",
    criado_por_prefeitura_id: "created_by_city_hall_id",
    grupo_id: "group_id",
    serie_codigo: "series_code",
    serie_id: "series_id",
    numero_cda: "cda_number",
    numero_termo_divida: "debt_term_number",
    livro: "book",
    folha: "page",
    cpf_cnpj_contribuinte: "taxpayer_tax_id",
    nome_contribuinte: "taxpayer_name",
    domicilio_tributario: "tax_domicile",
    id_inscricao: "registration_number",
    inscricao_id: "registration_id",
    numero_processo_parcelamento: "installment_case_number",
    data_termo_divida: "debt_term_date",
    data_certidao: "certificate_date",
    data_inscricao_divida_ativa: "active_debt_registration_date",
    data_geracao: "generation_date",
    data_materializacao: "materialization_date",
    estagio_cobranca_codigo: "collection_stage_code",
    estagio_cobranca_id: "collection_stage_id",
    localizacao_codigo: "location_code",
    localizacao_id: "location_id",
    indice_correcao_codigo: "adjustment_index_code",
    indice_correcao_id: "adjustment_index_id",
    descricao_impedimento: "impediment_description",
    rating: "rating",
    igr: "igr",
    data_atualizacao_rating: "rating_update_date",
  },
  credito_valor: {
    ...pick(COMUNS, ["id", "tenant_id", "credito_id", "data_ref", "valor_atualizacao", "valor_multa", "valor_juros", "criado_em"]),
    momento: "stage",
    valor_principal: "principal_amount",
    valor_honorarios: "fees_amount",
    valor_custas: "costs_amount",
    valor_total: "total_amount",
  },
  credito_exercicio: pick(COMUNS, ["id", "tenant_id", "credito_id", "exercicio", "criado_em"]),
  credito_composicao: {
    ...pick(COMUNS, ["id", "tenant_id", "credito_id", "processo_id", "exercicio", "criado_em", "encerrado_em"]),
    valor_agregado: "aggregated_amount",
    criterio_agregacao: "aggregation_criterion",
  },
  credito_execucao: pick(COMUNS, ["id", "tenant_id", "credito_id", "processo_id", "criado_em", "encerrado_em"]),
  credito_constituicao: {
    ...pick(COMUNS, [
      "id", "tenant_id", "credito_id", "exercicio", "data_vencimento", "valor_atualizacao", "valor_multa",
      "valor_juros", "data_ref", "criado_em", "encerrado_em",
    ]),
    numero_processo_administrativo: "administrative_case_number",
    tributo_codigo: "tax_code",
    tributo_id: "tax_id",
    data_lancamento: "assessment_date",
    valor_original: "original_amount",
  },
  credito_parcelamento: {
    ...pick(COMUNS, ["id", "tenant_id", "credito_id", "situacao_codigo", "situacao_id", "criado_em", "atualizado_em", "encerrado_em"]),
    numero_processo: "case_number",
    data_parcelamento: "plan_date",
    quantidade_parcelas: "installment_count",
    remanescente_data_ref: "remainder_reference_date",
    remanescente_valor_original: "remainder_original_amount",
    remanescente_valor_atualizacao: "remainder_adjustment_amount",
    remanescente_valor_multa: "remainder_penalty_amount",
    remanescente_valor_juros: "remainder_interest_amount",
  },
  credito_parcelamento_pagamento: {
    ...pick(COMUNS, ["id", "tenant_id", "parcelamento_id", "credito_id", "data_vencimento", "criado_em", "encerrado_em"]),
    numero_parcela: "installment_number",
    valor_pago: "paid_amount",
    data_pagamento: "payment_date",
  },
  credito_alteracao: {
    ...pick(COMUNS, ["id", "tenant_id", "credito_id", "parcelamento_id", "criado_em"]),
    edicao_id: "edit_id",
    alvo: "target",
    operacao: "operation",
    constituicao_id: "constitution_id",
    pagamento_id: "payment_id",
    composicao_id: "composition_id",
    execucao_id: "enforcement_id",
    campo: "field",
    valor_anterior: "previous_value",
    valor_novo: "new_value",
    motivo: "reason",
    autor_plataforma_id: "author_platform_id",
    autor_prefeitura_id: "author_city_hall_id",
  },
  situacao_evento: {
    ...pick(COMUNS, ["id", "tenant_id", "processo_id", "credito_id", "situacao_codigo", "situacao_id", "data_situacao", "origem", "criado_em"]),
    situacao_anterior_codigo: "previous_status_code",
    data_hora_inclusao: "inclusion_at",
    empresa_inclusao: "inclusion_company",
    matricula_operador: "operator_registration",
    nome_operador: "operator_name",
    data_ciente: "acknowledged_date",
    data_hora_ciente: "acknowledged_at",
    empresa_ciente: "acknowledged_company",
    indicador_excluida: "deleted_flag",
    lote_inscricao: "registration_batch",
    evento_inscricao: "registration_event",
  },
  credito_prescricao: {
    ...pick(COMUNS, ["id", "tenant_id", "credito_id", "criado_em", "atualizado_em"]),
    marco_inicial: "start_milestone",
    data_marco: "milestone_date",
    data_limite_prescricao: "limitation_deadline_date",
    situacao_prescricional_codigo: "limitation_status_code",
    situacao_prescricional_id: "limitation_status_id",
    data_calculo: "calculation_date",
  },
  prescricao_interrupcao: {
    ...pick(COMUNS, ["id", "tenant_id", "credito_id", "criado_em"]),
    tipo_evento: "event_type",
    data_evento: "event_date",
    fundamento_legal: "legal_basis",
  },
  credito_protesto: {
    ...pick(COMUNS, ["id", "tenant_id", "credito_id", "criado_em", "atualizado_em"]),
    data_envio_cartorio: "notary_submission_date",
    data_protesto: "protest_date",
    data_pagamento_protesto: "protest_payment_date",
    valor_emolumentos: "notary_fees_amount",
  },
  garantia: {
    ...pick(COMUNS, ["id", "tenant_id", "credito_id", "processo_id", "criado_em", "atualizado_em"]),
    tipo: "type",
    descricao: "description",
    valor: "amount",
    data_garantia: "guarantee_date",
    data_vigencia: "validity_date",
  },
};

/** Constraints e índices NOMEADOS nas migrations 001–003. */
export const NOMES_DE_OBJETO = {
  // constraints
  credito_alteracao_item_do_alvo: "credit_change_item_matches_target",
  credito_alteracao_motivo_preenchido: "credit_change_reason_filled",
  credito_alteracao_no_tenant: "credit_change_in_tenant",
  credito_alteracao_operacao_coerente: "credit_change_operation_consistent",
  credito_alteracao_um_autor: "credit_change_one_author",
  credito_autoria_coerente: "credit_authorship_consistent",
  credito_composicao_no_tenant: "credit_composition_in_tenant",
  credito_constituicao_no_tenant: "credit_constitution_in_tenant",
  credito_execucao_no_tenant: "credit_enforcement_in_tenant",
  credito_exercicio_no_tenant: "credit_fiscal_year_in_tenant",
  credito_exercicio_unico: "credit_fiscal_year_unique",
  credito_id_tenant: "credit_id_tenant",
  credito_numero_unico: "credit_number_unique",
  credito_parcelamento_alvo: "credit_installment_plan_target",
  credito_parcelamento_no_tenant: "credit_installment_plan_in_tenant",
  credito_parcelamento_pagamento_no_parcelamento: "credit_installment_payment_in_plan",
  credito_parcelamento_remanescente_com_data: "credit_installment_plan_remainder_with_date",
  credito_prescricao_no_tenant: "credit_limitation_in_tenant",
  credito_prescricao_uma_por_credito: "credit_limitation_one_per_credit",
  credito_protesto_no_tenant: "credit_protest_in_tenant",
  credito_valor_no_tenant: "credit_value_in_tenant",
  credito_valor_um_por_data: "credit_value_one_per_date",
  garantia_do_credito_no_tenant: "guarantee_credit_in_tenant",
  garantia_um_alvo: "guarantee_one_target",
  prescricao_interrupcao_no_tenant: "limitation_interruption_in_tenant",
  situacao_evento_do_credito_no_tenant: "status_event_credit_in_tenant",
  situacao_evento_um_alvo: "status_event_one_target",
  // índices
  credito_alteracao_da_cda: "credit_change_by_cda",
  credito_composicao_do_processo: "credit_composition_by_case",
  credito_composicao_vigente_unica: "credit_composition_current_unique",
  credito_constituicao_do_credito: "credit_constitution_by_credit",
  credito_do_grupo: "credit_by_group",
  credito_execucao_do_processo: "credit_enforcement_by_case",
  credito_execucao_vigente_unica: "credit_enforcement_current_unique",
  credito_exercicio_por_ano: "credit_fiscal_year_by_year",
  credito_parcelamento_pagamento_do_credito: "credit_installment_payment_by_credit",
  credito_parcelamento_vigente_unico: "credit_installment_plan_current_unique",
  credito_por_contribuinte: "credit_by_taxpayer",
  credito_por_lote: "credit_by_batch",
  credito_por_numero_prefixo: "credit_by_number_prefix",
  credito_prescricao_por_limite: "credit_limitation_by_deadline",
  credito_protesto_do_credito: "credit_protest_by_credit",
  credito_situacao_nao_resolvida: "credit_status_unresolved",
  credito_valor_inscricao_unica: "credit_value_registration_unique",
  garantia_do_credito: "guarantee_by_credit",
  garantia_do_processo: "guarantee_by_case",
  prescricao_interrupcao_do_credito: "limitation_interruption_by_credit",
  situacao_evento_do_credito: "status_event_by_credit",
  situacao_evento_do_processo: "status_event_by_case",
  situacao_evento_nao_resolvida: "status_event_unresolved",
};

/** Nome de coluna em português → inglês, SEM olhar a tabela (usado no código). */
export function colunaEmIngles(tabelaPt, colunaPt) {
  const mapa = COLUNAS[tabelaPt];
  if (!mapa || !(colunaPt in mapa)) throw new Error(`coluna sem mapeamento: ${tabelaPt}.${colunaPt}`);
  return mapa[colunaPt];
}

function pick(origem, chaves) {
  return Object.fromEntries(chaves.map((k) => [k, origem[k]]));
}

/** Confere que nenhum mapa tem dois nomes iguais em inglês (colisão). */
export function validar() {
  const erros = [];
  for (const [tabela, mapa] of Object.entries(COLUNAS)) {
    if (!(tabela in TABELAS)) erros.push(`tabela sem mapeamento: ${tabela}`);
    const vistos = new Map();
    for (const [pt, en] of Object.entries(mapa)) {
      if (en === undefined) erros.push(`${tabela}.${pt} sem nome`);
      if (vistos.has(en)) erros.push(`${tabela}: ${pt} e ${vistos.get(en)} viram ${en}`);
      vistos.set(en, pt);
    }
  }
  const nomes = [...Object.values(TABELAS), ...Object.values(NOMES_DE_OBJETO)];
  if (new Set(nomes).size !== nomes.length) erros.push("nome de tabela/objeto repetido em inglês");
  return erros;
}
