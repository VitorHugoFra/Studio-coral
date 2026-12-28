-- iFood: registro dos eventos (gravados antes de confirmar a leitura; o id do iFood evita repetição) e consumo no local.

CREATE TABLE ifood_events (
  id text PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  restaurant_id uuid NOT NULL REFERENCES restaurants (id) ON DELETE CASCADE,
  order_ref text,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ifood_events_status CHECK (status IN ('pending', 'done', 'failed'))
);
CREATE INDEX ifood_events_restaurant ON ifood_events (restaurant_id);
CREATE INDEX ifood_events_order ON ifood_events (order_ref);
CREATE INDEX ifood_events_pending ON ifood_events (seq) WHERE status = 'pending';

ALTER TABLE orders
  DROP CONSTRAINT orders_fulfillment,
  ADD CONSTRAINT orders_fulfillment CHECK (fulfillment IN ('delivery', 'pickup', 'onsite'));
