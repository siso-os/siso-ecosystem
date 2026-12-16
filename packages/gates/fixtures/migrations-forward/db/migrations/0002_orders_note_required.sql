-- Planted: SET NOT NULL on a table N-1 still writes.
ALTER TABLE orders ALTER COLUMN note SET NOT NULL;
