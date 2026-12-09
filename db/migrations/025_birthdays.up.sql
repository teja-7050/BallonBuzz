-- 025 Birthdays: every birthday enquiry is kept (customer, phone, whose birthday, the date), so the
-- following years the studio can send a reminder drip from about 10 days before, and a birthday
-- wish on the day. A customer who answers "Not interested" is stopped.

CREATE TABLE birthdays (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contact_id    uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  lead_id       uuid REFERENCES leads(id) ON DELETE SET NULL,   -- the enquiry it came from
  person_name   text,                                          -- whose birthday, when known
  birth_month   smallint NOT NULL,
  birth_day     smallint NOT NULL,
  first_year    smallint NOT NULL,                             -- year of the enquiry: no drip that year
  age_then      smallint,                                      -- age celebrated that year, when known
  event         text,                                          -- e.g. "Birthday · Butterfly"
  source        text NOT NULL DEFAULT 'enquiry',
  status        text NOT NULL DEFAULT 'active',
  stopped_reason text,
  stopped_at    timestamptz,
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_birthdays_contact_date UNIQUE (tenant_id, contact_id, birth_month, birth_day),
  CONSTRAINT birthdays_date_check CHECK (birth_month BETWEEN 1 AND 12 AND birth_day BETWEEN 1 AND 31),
  CONSTRAINT birthdays_year_check CHECK (first_year BETWEEN 2000 AND 2100),
  CONSTRAINT birthdays_age_check CHECK (age_then IS NULL OR age_then BETWEEN 0 AND 120),
  CONSTRAINT birthdays_source_check CHECK (source = ANY (ARRAY['enquiry','manual'])),
  CONSTRAINT birthdays_status_check CHECK (status = ANY (ARRAY['active','stopped']))
);
CREATE INDEX idx_birthdays_date ON birthdays (tenant_id, birth_month, birth_day) WHERE status = 'active';
CREATE INDEX idx_birthdays_contact_id ON birthdays (contact_id);
CREATE INDEX idx_birthdays_lead_id ON birthdays (lead_id);
CREATE TRIGGER trg_birthdays_updated_at BEFORE UPDATE ON birthdays
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Customer data: closed to the Supabase Data API like every table.
ALTER TABLE birthdays ENABLE ROW LEVEL SECURITY;
