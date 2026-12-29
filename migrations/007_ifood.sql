-- iFood: pedidos direto no quadro. A configuração fica no restaurante; os dados que só o iFood tem, no pedido.

ALTER TABLE restaurants ADD COLUMN ifood jsonb;

ALTER TABLE orders
  ADD COLUMN external jsonb,
  DROP CONSTRAINT orders_source,
  ADD CONSTRAINT orders_source CHECK (source IN ('site', 'campaign', 'import', 'referral', 'ifood'));
