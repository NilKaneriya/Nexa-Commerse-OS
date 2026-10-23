-- Manual rollback for 005_marketing.sql. NOT run automatically. DESTROYS all marketing data (campaigns, creatives, approvals, metrics).
-- Take a backup first: npm run backup
-- Run with psql, or through the rollback test helper, then re-apply with: npm run db:migrate
BEGIN;
DROP TABLE IF EXISTS campaign_daily_metrics;
DROP TABLE IF EXISTS campaign_status_events;
DROP TABLE IF EXISTS campaign_approvals;
DROP TABLE IF EXISTS creatives;
DROP TABLE IF EXISTS ad_sets;
DROP TABLE IF EXISTS campaigns;
DROP TABLE IF EXISTS audiences;
DROP TABLE IF EXISTS workspace_marketing_settings;
DELETE FROM notifications WHERE kind = 'budget_threshold';
DELETE FROM workflow_runs WHERE workflow_key = 'campaign-metrics';
DELETE FROM schema_migrations WHERE name = '005_marketing.sql';
COMMIT;
