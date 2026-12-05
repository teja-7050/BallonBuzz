-- 024 Several WhatsApp numbers (one per brand, e.g. Balloons Unlimited and Balloons Buzz).
-- Each number has its own brand name, short code and colour, and its own bot switch and extra
-- instructions for the AI. Prices, gallery and the cost book stay shared.

ALTER TABLE whatsapp_accounts
  ADD COLUMN brand_name          text,
  ADD COLUMN short_code          text,
  ADD COLUMN color               text,
  ADD COLUMN sort_order          integer NOT NULL DEFAULT 0,
  ADD COLUMN bot_enabled         boolean NOT NULL DEFAULT true,
  ADD COLUMN agent_instructions  text,
  ADD CONSTRAINT whatsapp_accounts_brand_check CHECK (
    (brand_name IS NULL OR length(brand_name) BETWEEN 1 AND 60)
    AND (short_code IS NULL OR short_code ~ '^[A-Z0-9]{1,6}$')
    AND (color IS NULL OR color ~ '^#[0-9a-fA-F]{6}$')
    AND (agent_instructions IS NULL OR length(agent_instructions) <= 4000));

-- The number that exists today is this studio's own.
UPDATE whatsapp_accounts wa
   SET brand_name = COALESCE(wa.brand_name, bs.business_name, 'BalloonsBuzz'),
       short_code = COALESCE(wa.short_code, 'BB'),
       color = COALESCE(wa.color, '#e0457b')
  FROM business_settings bs
 WHERE bs.tenant_id = wa.tenant_id;

-- A customer may enquire with both brands: one open lead per conversation (= customer × number,
-- uq_leads_open_per_conversation from 015) replaces one open lead per customer.
DROP INDEX IF EXISTS uq_leads_one_open_per_contact;
