// Perfil "cda" do painel: monólito (origem) -> servico-CDA (destino).
//
// Cópia autônoma de servico-CDA/painel.config.mjs para rodar dentro da imagem do painel. O mapa de nomes
// (cda.mapeamento.mjs) é cópia de servico-CDA/scripts/esquema-ingles/mapeamento.mjs: se o esquema do
// serviço mudar, atualize os dois arquivos aqui também.

import { COLUNAS, TABELAS } from "./cda.mapeamento.mjs";

export default {
  textos: {
    titulo: "Migração de CDA",
    rotuloOrigem: "monólito",
    rotuloDestino: "serviço",
    rotuloMunicipio: "município",
    // Mostrado quando há migrations pendentes no destino.
    comandoMigrations: "npm run migrate:env",
  },

  // De onde vem a lista de "municípios" (o recorte do dado: tenant, cliente, empresa...).
  municipios: {
    tabela: "prefeitura", // lida na ORIGEM
    colunaId: "id",
    colunaRotulo: "municipio",
    colunaComplemento: "uf", // opcional (null = sem)
    tipoId: "uuid", // "uuid" ou "integer"
  },

  // Coluna que isola o recorte em TODAS as tabelas (existe nos dois lados).
  colunaMunicipio: "tenant_id",
  // Chave primária das tabelas copiadas (uma coluna só) e o tipo dela.
  colunaId: "id",
  tipoId: "uuid", // "uuid", "bigint", "integer" ou "text"

  // Tabela-raiz: permite copiar uma AMOSTRA e depois só as linhas das filhas que apontam para
  // ela. null = sem esse recurso (toda tabela-pai precisa estar completa antes da filha).
  raiz: { tabela: "credito", colunaNaFilha: "credito_id" },

  // Tabelas com destino, EM ORDEM DE DEPENDÊNCIA (pai antes de filha). `pais` só pode citar
  // tabelas anteriores desta lista.
  tabelas: [
    { nome: "credito", pais: [] },
    { nome: "credito_valor", pais: ["credito"] },
    { nome: "credito_exercicio", pais: ["credito"] },
    { nome: "credito_composicao", pais: ["credito"] },
    { nome: "credito_execucao", pais: ["credito"] },
    { nome: "credito_constituicao", pais: ["credito"] },
    { nome: "credito_parcelamento", pais: ["credito"] },
    { nome: "credito_parcelamento_pagamento", pais: ["credito", "credito_parcelamento"] },
    {
      nome: "credito_alteracao",
      pais: [
        "credito",
        "credito_constituicao",
        "credito_parcelamento",
        "credito_parcelamento_pagamento",
        "credito_composicao",
        "credito_execucao",
      ],
    },
    // Migration 003 do serviço. situacao_evento e garantia também têm linhas só de processo
    // (credito_id nulo): entram na cópia completa; a amostra por CDA pega só as de CDA.
    { nome: "situacao_evento", pais: ["credito"] },
    { nome: "credito_prescricao", pais: ["credito"] },
    { nome: "prescricao_interrupcao", pais: ["credito"] },
    { nome: "credito_protesto", pais: ["credito"] },
    { nome: "garantia", pais: ["credito"] },
  ],

  // Existem na origem e ainda NÃO têm tabela no destino. Só aparece a contagem.
  semDestino: [],

  // Controle de migrations do DESTINO. null = não mostrar o card.
  migrations: {
    // Dentro da imagem não há a pasta de migrations do serviço: mostra só o que o banco já aplicou.
    pasta: null,
    tabela: "schema_migrations",
    colunaNome: "nome",
  },

  // O monólito (origem) tem o esquema em português; o serviço (destino), em inglês (migration 004).
  // Tudo acima usa os nomes da ORIGEM; este mapa diz como o destino os chama. Fonte única:
  // scripts/esquema-ingles/mapeamento.mjs (a mesma que gera a migration).
  traducao: { tabelas: TABELAS, colunas: COLUNAS },

  // Variáveis de sessão publicadas em CADA leitura da origem (o monólito usa RLS por elas).
  // "{municipio}" vira o id escolhido na tela. Vazio ({}) se a origem não usa RLS.
  contextoOrigem: {
    "app.tenant_id": "{municipio}",
    "app.prestador_id": "",
  },
};
