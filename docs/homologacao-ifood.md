# Homologação do iFood: roteiro de cadastro e testes

Data: 2026-12-29 · Desenho da integração: [2026-12-28-ifood-design.md](superpowers/specs/2026-12-28-ifood-design.md)

**Situação:** a integração está pronta e testada contra um iFood falso. Falta o cadastro no portal, um ensaio com a loja de teste do iFood e a homologação. **Não peça a homologação antes dos ajustes da [parte 3](#3-ajustes-antes-de-pedir-a-homologação)**: cada tentativa reprovada custa 4 horas de espera.

**Confiança:** o portal bloqueia leitura automática. As exigências abaixo vêm de trechos das páginas oficiais mostrados na busca e do seu resumo da API. O que está com **(conferir)** apareceu em conflito ou incompleto; olhe no portal antes de contar com ele.

## 1. Cadastro no portal

Só você pode fazer esta parte. Use o login que vai continuar responsável: **só o dono do aplicativo pode iniciar a homologação**.

- [ ] Criar uma **conta profissional, com CNPJ**, em developer.ifood.com.br. Conta pessoal ou de estudante (CPF) não é aceita.
- [ ] Em **Meus Apps**, abrir o **aplicativo de teste**, que o portal cria no cadastro junto com uma **loja de teste**.
- [ ] Na aba **Permissões** do aplicativo, conferir se a loja de teste aparece. Em **Ver detalhes**, copiar o **id da loja**.
- [ ] Guardar o Client ID e o Client Secret. **Não os envie por chat ou e-mail**: eles vão direto no `.env`.

O aplicativo de **produção** fica para a parte 4.

## 2. Ensaio com a loja de teste

Não precisa publicar nada: é o sistema que consulta o iFood, então o ensaio pode rodar no seu computador.

### Preparar
- [ ] No `.env`, preencher `IFOOD_CLIENT_ID` e `IFOOD_CLIENT_SECRET` com os dados do aplicativo de teste. Deixar `IFOOD_POLL_SECONDS` vazio.
- [ ] Ligar **um servidor só** com estas credenciais. Com dois, um rouba os pedidos do outro.
- [ ] Criar um restaurante só para isto, por exemplo "Loja de teste iFood". Os pedidos contam nos relatórios como vendas.
- [ ] Na ficha, aba **iFood**: ligação **iFood de verdade**, colar o id da loja e salvar ainda desligado.
- [ ] Clicar em **Testar conexão**. Se der certo, ligar e salvar.

### Testar
Gere os pedidos no portal, no menu **Testes → Gerar pedido de teste**. Cada resposta pode levar até 30 segundos, que é o intervalo da consulta. Se o portal não deixar criar algum caso, anote e siga.

| # | Teste | O que fazer | O que deve acontecer |
|---|---|---|---|
| 1 | Pedido chega | Gerar um pedido de entrega | Aparece em **Novos** em até 30 s, com som se você estiver em Pedidos |
| 2 | Conteúdo | Abrir o detalhe e comparar com o portal | Itens, complementos, observações, endereço, taxas e total iguais |
| 3 | Aceite | **Aceitar pedido** | "Aguardando o iFood" e depois **Em preparo** |
| 4 | Entrega da loja | Despachar | Muda quando o iFood responde |
| 5 | Entregador do iFood | Marcar como pronto | O código de coleta aparece |
| 6 | Retirada | Gerar para retirada e marcar como pronto | O cartão mostra **Retirada** |
| 7 | Conclusão | Concluir pelo portal, se houver a opção | O pedido sai do quadro sozinho |
| 8 | Cancelamento | Cancelar com um motivo da lista | **Cancelado** só depois da resposta do iFood |
| 9 | Cancelado por fora | Cancelar pelo portal | O pedido sai do quadro |
| 10 | Sem aceite | Deixar um pedido parado | Aviso com som faltando 3 min; o iFood cancela aos 8 |
| 11 | Dinheiro com troco | Gerar com pagamento em dinheiro | Valor a cobrar e troco certos |
| 12 | Cartão e pago pelo app | Gerar um de cada | O que é pago na entrega e o que já foi pago aparecem certos |
| 13 | Cupom | Gerar com cupom do iFood e da loja | Só o desconto da loja reduz a **Venda da loja** |
| 14 | Agendado | Gerar um pedido agendado | Data e hora em **Agendado para** e no prazo do aceite. Aceite logo; em outro, espere para ver quando o iFood cancela |
| 15 | Negociação | Abrir uma como cliente, aceitar uma e recusar outra | Aparece no alto de **Pedidos**, com prazo, e some depois da resposta |
| 16 | Servidor parado | Parar o servidor, gerar um pedido e ligar de novo | O pedido chega uma vez só |

Em cada teste, anote **horário, número do pedido e resultado**, e tire um print. Se algo falhar, guarde também o arquivo do dia em `data/ifood-log` (os horários estão em UTC, 3 horas à frente de Brasília).

### Nomes que este ensaio precisa confirmar
Foram escritos sem confirmação no resumo. Um valor vazio ou errado na tela aponta qual ajustar:

| Se aparecer assim | O nome a conferir |
|---|---|
| Endereço incompleto | Campos do endereço |
| Lista de motivos vazia ao cancelar | Código do motivo (`cancelCodeId`) |
| Cupom em "Outros descontos" | Nome de quem paga (`IFOOD`, `MERCHANT`) |
| Pedido agendado sem data | Campos do agendamento |
| Negociação sem prazo, ou que não aparece | Dados do evento de negociação |

## 3. Ajustes antes de pedir a homologação

Comparei as exigências com o código. Os itens 2, 4 e 6 foram feitos em 2026-12-29; os itens 1, 3 e 5 esperam a sua decisão ou a resposta do portal.

| # | O que o iFood pede | Como está hoje | Ajuste |
|---|---|---|---|
| 1 | Mostrar CPF ou CNPJ do cliente quando informado para a nota | Não aparece, de propósito, por causa dos termos de uso | Mostrar no detalhe, sem levar a contatos nem campanhas. **Precisa da sua decisão** |
| 2 | Mostrar a bandeira do cartão | **Feito:** aparece também no pago pelo app | Nenhum |
| 3 | Na entrega própria, enviar "pronto" e depois "despachado" **(conferir)** | Envia só "despachado" | Enviar os dois; o seu resumo mostra um ou outro |
| 4 | Pedido agendado: os 8 minutos contam do início do preparo **(conferir)** | **Feito:** o prazo usa `preparationStartDateTime`. Como a regra não foi confirmada, o painel também lembra de aceitar 5 minutos depois do pedido | Confirmar a regra no teste 14 |
| 5 | Concluir o pedido indicado na integração **(conferir)** | Só o iFood conclui; o painel não tem esse botão | Descobrir no portal o que a etapa espera |
| 6 | Registro para contestar uma reprovação (recomendação, não exigência) | **Feito:** horário (UTC), chamada, resposta e eventos em `data/ifood-log`, um arquivo por dia, por 30 dias, sem segredos nem o conteúdo dos pedidos | Nenhum |

O item 6 vem do [relato de um desenvolvedor](https://dev.to/felipebufelli/integracao-com-o-ifood-o-bug-que-ficou-escondido-por-semanas-e-a-investigacao-que-terminou-numa-30hf), reprovado mais de uma vez no cancelamento sem ver erro do lado dele. Só os registros com horário serviam para pedir revisão.

## 4. Homologação

Só comece com o ensaio completo e os ajustes prontos: aplicação incompleta é rejeitada.

### Preparar
- [ ] Em **Apps → Novo Aplicativo**, criar o aplicativo de **produção**: tipo **Centralizado**, categoria **PDV**. Outra categoria não tem homologação automática.
- [ ] Selecionar **Order** e **Events**, que são obrigatórios. Selecionar também o módulo da loja (**Merchant**), porque o botão **Testar conexão** depende dele. Catálogo e avaliações não são usados.
- [ ] Trocar as credenciais no `.env` pelas do aplicativo de produção, reiniciar o servidor e repetir **Testar conexão**.
- [ ] Separar uma hora sem interrupção e deixar o painel aberto em **Pedidos**.

### As cinco etapas
Em **Homologação → Nova homologação**. Cada etapa pede até 5 prints como prova.

| Etapa | No sistema | Print |
|---|---|---|
| 1. Conexão | iFood ligado; clicar em testar no portal | Resultado do **Testar conexão** |
| 2. Receber e confirmar | Aceitar cada pedido gerado, em até 8 min | Pedido em **Novos** e em **Em preparo** |
| 3. Cancelar | Cancelar **o pedido indicado**, com um motivo da lista | Lista de motivos e pedido cancelado |
| 4. Despachar | Despachar o pedido indicado (ajuste 3) | Pedido despachado |
| 5. Concluir | Depende do ajuste 5 | Pedido concluído |

### Resultado
- **Aprovado:** especialistas do iFood ainda revisam antes de liberar. Não achei um prazo garantido; uma página fala em cerca de uma semana **(conferir)**.
- **Reprovado:** o relatório lista os pontos. Só dá para tentar de novo **depois de 4 horas**.

## 5. Depois de aprovado: o primeiro restaurante

- [ ] Publicar a versão no servidor, com backup do banco, e pôr as credenciais no `.env` de lá. Tirar do computador.
- [ ] O **dono** da loja aceita a permissão do aplicativo no Portal do Parceiro. Se esse usuário for excluído, a integração para.
- [ ] Combinar o horário: **ligar a integração deixa a loja online no iFood**, e servidor parado também afeta a loja.
- [ ] Conferir se outro sistema da loja já recebe os pedidos do iFood e decidir qual fica.
- [ ] Ligar em horário calmo e acompanhar os primeiros pedidos ao lado do aplicativo do iFood.
- [ ] Se algo falhar, atender pelo aplicativo do iFood, inclusive os pedidos em andamento. Para desligar na ficha, encerre antes os pedidos abertos: os parados podem ser encerrados só no painel.

## 6. Perguntas para o portal ou o suporte

1. Na entrega própria, é preciso enviar "pronto" antes de "despachado"?
2. O que a etapa de conclusão espera, se não existe chamada para concluir?
3. No pedido agendado, de quando contam os 8 minutos?
4. Podemos mostrar e guardar CPF, telefone e endereço do cliente? Por quanto tempo?
5. Como o restaurante autoriza um aplicativo centralizado?
6. Quanto demora a revisão, e há custo?

## Fontes

Páginas oficiais, lidas só por trechos da busca:
- [Homologação de Order](https://developer.ifood.com.br/en-US/docs/food/guides/modules/order/homologation) e [de Events](https://developer.ifood.com.br/en-US/docs/food/guides/modules/events/homologation)
- [Criar aplicativo](https://developer.ifood.com.br/pt-BR/docs/getting-started/first-steps/create-app/) e [gerar pedido de teste](https://developer.ifood.com.br/en-US/docs/getting-started/first-steps/generate-test-order)
- [Primeiros passos (mercados)](https://developer.ifood.com.br/en-US/docs/guides/getting-started/groceries/), de onde vem a permissão pelo dono da loja
