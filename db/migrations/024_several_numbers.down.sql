-- Fails if a customer has open leads with two numbers: close one of them first.
CREATE UNIQUE INDEX uq_leads_one_open_per_contact ON leads (tenant_id, contact_id)
  WHERE deleted_at IS NULL AND status IN ('new','qualifying','quoted','negotiating');
ALTER TABLE whatsapp_accounts
  DROP CONSTRAINT whatsapp_accounts_brand_check,
  DROP COLUMN agent_instructions,
  DROP COLUMN bot_enabled,
  DROP COLUMN sort_order,
  DROP COLUMN color,
  DROP COLUMN short_code,
  DROP COLUMN brand_name;
