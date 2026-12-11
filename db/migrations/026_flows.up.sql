-- 026 Flows: step-by-step WhatsApp conversations built on a canvas (buttons, lists, questions,
-- conditions, waits…), started by a keyword, a customer's first message, a template button tap,
-- or by the team from the inbox. While a flow runs in a chat, the flow answers instead of the AI.

CREATE TABLE flows (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name            text NOT NULL,
  description     text,
  status          text NOT NULL DEFAULT 'draft',          -- draft | active | paused
  trigger_type    text NOT NULL DEFAULT 'manual',         -- keyword | first_message | template_button | manual
  trigger_config  jsonb NOT NULL DEFAULT '{}'::jsonb,     -- {keywords[], match, buttons[], once_per_contact}
  graph           jsonb NOT NULL DEFAULT '{"nodes":[]}'::jsonb,   -- {nodes:[{key,type,x,y,config}]}; arrows live in config
  settings        jsonb NOT NULL DEFAULT '{}'::jsonb,     -- {repeat, on_no_match, timeout_hours}
  version         integer NOT NULL DEFAULT 1,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  activated_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT flows_status_check CHECK (status = ANY (ARRAY['draft','active','paused'])),
  CONSTRAINT flows_trigger_check CHECK (trigger_type = ANY (ARRAY['keyword','first_message','template_button','manual'])),
  CONSTRAINT flows_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 80)
);
CREATE INDEX idx_flows_tenant_id ON flows (tenant_id, created_at);
CREATE INDEX idx_flows_active ON flows (tenant_id, trigger_type) WHERE status = 'active';
CREATE INDEX idx_flows_created_by ON flows (created_by);
CREATE INDEX idx_flows_updated_by ON flows (updated_by);
CREATE TRIGGER trg_flows_updated_at BEFORE UPDATE ON flows
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- One run per chat at a time. "active" = waiting for the customer's answer; "waiting" = on a Wait step.
CREATE TABLE flow_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  flow_id          uuid NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  contact_id       uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  status           text NOT NULL DEFAULT 'active',
  current_node     text,
  vars             jsonb NOT NULL DEFAULT '{}'::jsonb,
  repeats          integer NOT NULL DEFAULT 0,
  started_by       text NOT NULL DEFAULT 'trigger',       -- trigger | team | test
  started_by_user  uuid REFERENCES users(id) ON DELETE SET NULL,
  is_sandbox       boolean NOT NULL DEFAULT false,
  wake_at          timestamptz,
  started_at       timestamptz NOT NULL DEFAULT now(),
  last_step_at     timestamptz NOT NULL DEFAULT now(),
  ended_at         timestamptz,
  end_reason       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT flow_runs_status_check CHECK (status = ANY (ARRAY[
    'active','waiting','completed','handed_to_ai','handed_to_team','timed_out','stopped','failed'])),
  CONSTRAINT flow_runs_started_by_check CHECK (started_by = ANY (ARRAY['trigger','team','test']))
);
CREATE UNIQUE INDEX uq_flow_runs_one_live ON flow_runs (conversation_id) WHERE status IN ('active','waiting');
CREATE INDEX idx_flow_runs_conversation_id ON flow_runs (conversation_id, started_at DESC);
CREATE INDEX idx_flow_runs_flow_id ON flow_runs (flow_id, started_at DESC);
CREATE INDEX idx_flow_runs_tenant_id ON flow_runs (tenant_id, started_at DESC);
CREATE INDEX idx_flow_runs_contact_id ON flow_runs (contact_id, flow_id);
CREATE INDEX idx_flow_runs_started_by_user ON flow_runs (started_by_user);

CREATE TABLE flow_run_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id      uuid NOT NULL REFERENCES flow_runs(id) ON DELETE CASCADE,
  type        text NOT NULL,
  node        text,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_flow_run_events_run_id ON flow_run_events (run_id, id);
CREATE INDEX idx_flow_run_events_tenant_id ON flow_run_events (tenant_id);

-- Customer data: closed to the Supabase Data API like every table.
ALTER TABLE flows ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_run_events ENABLE ROW LEVEL SECURITY;
