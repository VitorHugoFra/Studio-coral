# iFood: pedidos direto no quadro (com simulador)

Data: 2026-12-28 · Branch: `feature/ifood-simulado` · Roteiro: [2026-10-10-roteiro-plataforma.md](2026-10-10-roteiro-plataforma.md)

## Objetivo

Os pedidos do iFood entram sozinhos no quadro do restaurante, junto com os do site, e as mudanças de status voltam para o iFood. Há dois provedores do mesmo contrato, escolhidos por restaurante: o **simulador** e a **API real**, escrita pelo resumo técnico e ainda não testada com o iFood.

### Fora do escopo
- Webhook e homologação.
- Cardápio, horário de funcionamento, avaliações e conciliação financeira do iFood.
- Comissão e taxas do iFood nos relatórios.

## Decisões

| Tema | Decisão | Motivo |
|---|---|---|
| Contrato | `IfoodGateway` (eventos, detalhe, aceitar, pronto, despachar, motivos, cancelar e negociação) | Igual ao pagamento e à mensageria |
| Recebimento | Consulta periódica (`IFOOD_POLL_SECONDS`; mínimo de 30 s no iFood, 3 s no simulador). O evento é gravado em `ifood_events`, a leitura é confirmada e só então ele é tratado | Nenhum pedido se perde, e o iFood não vê falhas nossas |
| Falhas | Até 6 tentativas por evento e 8 por pedido, com espera crescente e na ordem; erro 4xx não se repete. Quando desiste, avisa no painel | Insistir bloqueia o aplicativo |
| Repetição | `order_id = ifood-<id>`, com o índice único que já existe; status só avança | Evento repetido ou fora de ordem não estraga o pedido |
| Origem | `source = 'ifood'`, `channel = 'iFood'` | Separa da planilha nos filtros e no relatório |
| Dados próprios | `orders.external` (jsonb): id, número curto, quem entrega, taxa, total a pagar, forma de pagamento, agendamento, prazo, ação em andamento, negociação e erro | Não enche a tabela de colunas de um canal só |
| **Contatos** | O pedido **não cria nem liga contato**, e telefone e CPF não são guardados | Os termos da API proíbem usar os dados para outra finalidade; assim, eles não chegam às campanhas nem aos filtros de público |
| Valor | `value` = itens − desconto pago pela **loja** nos itens. Desconto do iFood, taxas, total e valor a cobrar ficam em `external` | O que o iFood subsidia, a loja recebe; a nota fiscal vai precisar da separação |
| Status | A ação vai ao iFood e o pedido fica "aguardando" (`external.pendingAction`); quem muda o status é o evento. Uma ação por vez; sem resposta em 2 min, dá para tentar de novo | O `202` do iFood não confirma nada |
| Prazo | 8 min para aceitar, com contagem no cartão e aviso sonoro faltando 3. No agendado, contam do início do preparo, com um lembrete 5 min depois do pedido | Depois disso, o iFood cancela |
| Concluir | Só pelo evento; o iFood ainda pode cancelar um concluído | Não existe chamada para concluir |
| Pedido parado | Desligar ou trocar a ligação com pedido aberto é recusado. Sem novidade há 2 h, com o iFood sem responder há 30 min, ou com a ligação desligada ou recusada, a agência encerra só no painel (entregue ou não), sem avisar o iFood; se o desfecho chegar depois, vale o do iFood | O evento pode nunca chegar, e ninguém mais conseguiria concluir |
| Aviso de leitura | Pedido que não abre gera aviso na segunda falha (cerca de 35 s), ou já na primeira se o iFood pedir para esperar mais de 1 min, e fica no alto de Pedidos. As tentativas não mudam | Desistir leva 15 min, e o aceite vence em 8 |
| Cancelar | A pessoa escolhe um motivo da lista do iFood; o pedido só é cancelado pelo evento, e a negativa aparece no detalhe | Código obrigatório; o iFood pode recusar |
| Negociação | Aparece no alto de Pedidos e no detalhe, com prazo; aceitar ou recusar com motivo. Contraproposta fica fora | Sem resposta, o iFood decide |
| Planilha | É recusado o pedido com o mesmo número (até 3 h de diferença, porque o número curto se repete) ou o mesmo minuto de um já recebido. O que foi feito com a API ligada e não tem correspondente só entra depois de 12 h e com a confirmação da agência; se chegar pela API mais tarde, com o mesmo número, não entra de novo; sem hora, o dia da ligação pede a hora. O simulador não conta | O número da planilha pode não ser o id da API, então não dá para comparar um a um |

## Esquema (`migrations/007_ifood.sql`)

- `restaurants.ifood jsonb`: `{ enabled, provider, merchantId, connectedAt, past }` (`past`: períodos em que já esteve ligado, para a planilha não repetir vendas).
- `orders.external jsonb` e `'ifood'` em `orders_source`.
- `migrations/008_ifood_eventos.sql`: tabela `ifood_events` e `onsite` (consumo no local) em `orders_fulfillment`.

## Painel

- Ficha do restaurante, aba **iFood** (só a agência): ligar e **Receber pedido de teste**.
- Quadro, histórico e detalhe mostram `iFood #1234`, quem entrega e se já foi pago ou o valor a cobrar. O cartão do pedido agendado mostra para quando é, até ele sair.

## API real (`IfoodMerchantApi`)

| Tema | Decisão |
|---|---|
| Credenciais | `IFOOD_CLIENT_ID` e `IFOOD_CLIENT_SECRET`, da agência, só no `.env`. Token só na memória, uma renovação por vez, antes de vencer |
| Ritmo | Cada provedor tem o seu: 3 s no simulador, 30 s na API. Falha na consulta aumenta a espera até 5 min; na terceira seguida, avisa no painel |
| 401 | Renova o token e repete uma vez. Credencial recusada pausa as chamadas por 5 min, e os eventos esperam sem gastar tentativas |
| 404 no detalhe | Até 3 tentativas: o evento acabou de chegar, então pode ser atraso do iFood. O resumo manda não repetir em laço |
| Loja sem permissão | Sai da consulta por 30 min, com um aviso, para não calar as outras |
| Evento sem a loja | O resumo não lista `merchantId` no evento. Se faltar, a consulta passa a ser loja por loja |
| Registro | Rota, resposta e eventos em `data/ifood-log`, um arquivo por dia (UTC), por 30 dias. Sem segredos nem conteúdo dos pedidos |
| Troca de ligação | Recusada com pedido do iFood em andamento |

### Conferir com credenciais, antes de usar com um restaurante
Estes nomes não estão no resumo; foram escritos pelo que se conhece da API:
- `merchantId` no evento e `cancelCodeId` nos motivos de cancelamento;
- campos do endereço (`streetName`, `streetNumber`, `postalCode`, `reference`) e do agendamento (`schedule.deliveryDateTimeStart`);
- `metadata` dos eventos: `disputeId`, `action`, `message` e `status` na negociação; o motivo no cancelamento;
- nomes de quem paga o desconto (`IFOOD`, `MERCHANT`) e do alvo (`CART`, `ITEM`, `DELIVERY_FEE`); outro nome vira "outro" e **não reduz a venda**;
- unidade de `X-RateLimit-Reset`, e o que a consulta responde quando uma das lojas não autorizou o aplicativo.

## Regras do iFood

Regras conferidas em 2026-12-28 pelo resumo técnico que o Vitor trouxe da documentação do iFood (parte dele veio de cópia armazenada, então vale conferir na homologação). O portal bloqueia leitura automática.

### Já imitado pelo simulador
Consulta e confirmação de leitura, status só por evento, prazo de 8 min, motivos de cancelamento, negociação com prazo, complementos, quem paga cada desconto, valor pendente e troco, conclusão pelo iFood, coleta pelo entregador do iFood e consumo no local.

### O que ainda falta
- Tratar os eventos de alteração do pedido (`ORDER_PATCHED`) e os reembolsos parciais, que hoje não mudam o valor.

### Escolhas
- **Consulta periódica, não webhook.** No webhook, o evento é descartado depois de 15 min de falha; na consulta, fica disponível por até 8 h.
- **Aplicativo centralizado**, porque o segredo fica no nosso servidor. Token em memória, renovado por `expiresIn`, com uma renovação por vez.

### Atenção
- **A consulta mantém a loja online.** Ligar a integração afeta a presença da loja no iFood, e servidor parado também. Avisar o restaurante antes de ligar.
- **Nota fiscal (etapa 6):** desde 01/01/2027, o subsídio do iFood em itens e carrinho entra como desconto no cupom fiscal, e não como forma de pagamento. Por isso o item 8 precisa guardar quem paga cada desconto.

### Ainda sem confirmação
1. Como a loja autoriza um aplicativo centralizado.
2. Critérios detalhados e prazo da homologação. Confirmado: conta profissional com CNPJ, aplicação completa e módulos Order e Events.
3. Termos: por quanto tempo guardar nome e endereço, e se telefone e CPF podem ser mostrados para atender o pedido e emitir a nota.
4. Se o prazo do pedido agendado conta mesmo do início do preparo (visto só em trechos da documentação).
5. Se consumo no local usa mesmo `readyToPickup`.
