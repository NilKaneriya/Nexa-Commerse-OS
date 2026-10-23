-- Manual rollback for 006_orders_operations.sql. NOT run automatically. DESTROYS all orders, inventory, shipments, returns, complaints and summaries.
-- Take a backup first: npm run backup
-- Re-apply afterwards with: npm run db:migrate
BEGIN;
DROP TABLE IF EXISTS daily_summaries;
DROP TABLE IF EXISTS ops_events;
DROP TABLE IF EXISTS complaints;
DROP TABLE IF EXISTS return_items;
DROP TABLE IF EXISTS returns;
DROP TABLE IF EXISTS inventory_movements;
DROP TABLE IF EXISTS inventory_items;
DROP TABLE IF EXISTS shipments;
DROP TRIGGER IF EXISTS order_items_frozen_trg ON order_items;
DROP TABLE IF EXISTS order_items;
DROP FUNCTION IF EXISTS order_items_frozen();
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS order_counters;
DELETE FROM notifications WHERE kind IN ('low_stock','delayed_shipment','shipment_exception','order_awaiting_action','complaint_unresolved','return_pending','daily_summary');
DELETE FROM workflow_runs WHERE workflow_key IN ('ops-alerts','ops-daily-summary');
ALTER TABLE notifications DROP COLUMN IF EXISTS entity_type, DROP COLUMN IF EXISTS entity_id;
DELETE FROM schema_migrations WHERE name = '006_orders_operations.sql';
COMMIT;
