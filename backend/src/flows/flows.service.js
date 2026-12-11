// Flows: list, edit, switch on/off, and the history of runs.
const { query, withTx } = require('../db/pool');
const { notFound, conflict, badRequest } = require('../lib/errors');
const graph = require('./graph');

const STATS = `
  SELECT flow_id,
         count(*)::int AS runs,
         count(*) FILTER (WHERE status IN ('active','waiting'))::int AS live,
         count(*) FILTER (WHERE status = 'completed')::int AS completed,
         count(*) FILTER (WHERE status = 'handed_to_ai')::int AS handed_to_ai,
         count(*) FILTER (WHERE status = 'handed_to_team')::int AS handed_to_team,
         count(*) FILTER (WHERE status IN ('timed_out','stopped'))::int AS dropped,
         count(*) FILTER (WHERE status = 'failed')::int AS failed,
         max(started_at) AS last_run_at
    FROM flow_runs WHERE tenant_id = $1 AND NOT is_sandbox GROUP BY flow_id`;

async function list(tenantId) {
  const { rows } = await query(
    `SELECT f.id, f.name, f.description, f.status, f.trigger_type, f.trigger_config, f.version, f.updated_at, f.activated_at,
            jsonb_array_length(f.graph->'nodes') AS steps, u.full_name AS updated_by_name,
            COALESCE(s.runs, 0) AS runs, COALESCE(s.live, 0) AS live, COALESCE(s.completed, 0) AS completed,
            COALESCE(s.handed_to_ai, 0) AS handed_to_ai, COALESCE(s.handed_to_team, 0) AS handed_to_team,
            COALESCE(s.dropped, 0) AS dropped, COALESCE(s.failed, 0) AS failed, s.last_run_at
       FROM flows f LEFT JOIN (${STATS}) s ON s.flow_id = f.id LEFT JOIN users u ON u.id = f.updated_by
      WHERE f.tenant_id = $1 ORDER BY f.status = 'active' DESC, f.updated_at DESC`, [tenantId]);
  return rows;
}

/** What validation needs from the database: template statuses and the gallery photos used. */
async function validationContext(tenantId, flow) {
  const { rows: tpls } = await query(
    `SELECT name, bool_or(status = 'approved') AS approved, max(status) AS status FROM templates WHERE tenant_id = $1 GROUP BY name`, [tenantId]);
  const templates = new Map(tpls.map((t) => [t.name, t.approved ? 'approved' : t.status]));
  const ids = (flow.graph?.nodes || []).map((n) => n.config?.gallery_item_id).filter(Boolean);
  const { rows: g } = ids.length
    ? await query(`SELECT id FROM gallery_items WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantId, ids.filter((x) => /^[0-9a-f-]{36}$/i.test(x))])
    : { rows: [] };
  return { templates, galleryIds: new Set(g.map((r) => r.id)) };
}

async function issuesFor(tenantId, flow) {
  return graph.validate(flow, await validationContext(tenantId, flow));
}

async function get(tenantId, id) {
  const { rows: [f] } = await query(`SELECT * FROM flows WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
  if (!f) throw notFound('Flow not found');
  // How many real customers reached each step (shown on the canvas).
  const { rows: reached } = await query(
    `SELECT e.node, count(DISTINCT e.run_id)::int AS n FROM flow_run_events e JOIN flow_runs r ON r.id = e.run_id
      WHERE r.flow_id = $1 AND NOT r.is_sandbox AND e.type = 'step' GROUP BY e.node`, [id]);
  const { rows: [stats] } = await query(`${STATS.replace('GROUP BY flow_id', 'AND flow_id = $2 GROUP BY flow_id')}`, [tenantId, id]);
  return { ...f, settings: graph.settingsOf(f), issues: await issuesFor(tenantId, f), reached: Object.fromEntries(reached.map((r) => [r.node, r.n])), stats: stats || null };
}

async function create(tenantId, userId, { starter = 'blank', name } = {}) {
  const s = graph.STARTERS[starter];
  if (!s) throw badRequest('Unknown starting point');
  const { rows: [f] } = await query(
    `INSERT INTO flows (tenant_id, name, description, trigger_type, trigger_config, graph, settings, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id`,
    [tenantId, (name || s.name).slice(0, 80), s.description || null, s.trigger_type, JSON.stringify(s.trigger_config),
      JSON.stringify(s.graph), JSON.stringify(graph.DEFAULT_SETTINGS), userId]);
  return get(tenantId, f.id);
}

/** Save an edit. `version` guards against two people overwriting each other. A live flow can't be saved with errors. */
async function update(tenantId, userId, id, b) {
  return withTx(async (c) => {
    const { rows: [f] } = await c.query(`SELECT * FROM flows WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [id, tenantId]);
    if (!f) throw notFound('Flow not found');
    if (b.version != null && b.version !== f.version) {
      throw conflict('Someone else saved this flow while you were editing. Reload to see their changes.', { code: 'version_conflict', version: f.version });
    }
    const next = {
      ...f,
      ...(b.name != null ? { name: b.name } : {}),
      ...(b.description !== undefined ? { description: b.description } : {}),
      ...(b.trigger_type ? { trigger_type: b.trigger_type } : {}),
      ...(b.trigger_config ? { trigger_config: b.trigger_config } : {}),
      ...(b.graph ? { graph: b.graph } : {}),
      ...(b.settings ? { settings: { ...graph.settingsOf(f), ...b.settings } } : {}),
    };
    const issues = await issuesFor(tenantId, next);
    if (f.status === 'active' && issues.some((i) => i.severity === 'error')) {
      throw badRequest('This flow is switched on, so it can only be saved without errors. Fix them, or switch the flow off first.', issues.filter((i) => i.severity === 'error'));
    }
    await c.query(
      `UPDATE flows SET name = $2, description = $3, trigger_type = $4, trigger_config = $5, graph = $6, settings = $7,
              version = version + 1, updated_by = $8 WHERE id = $1`,
      [id, next.name, next.description, next.trigger_type, JSON.stringify(next.trigger_config), JSON.stringify(next.graph), JSON.stringify(next.settings), userId]);
    return null;
  }).then(() => get(tenantId, id));
}

async function setStatus(tenantId, userId, id, status) {
  const f = await get(tenantId, id);
  if (status === 'active') {
    const errors = f.issues.filter((i) => i.severity === 'error');
    if (errors.length) throw badRequest('Fix the problems in this flow before switching it on', errors);
    if (['keyword', 'template_button'].includes(f.trigger_type)) {
      // The same keyword in two live flows: only the older one would ever run.
      const words = (f.trigger_type === 'keyword' ? f.trigger_config.keywords : f.trigger_config.buttons || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
      const { rows: clash } = await query(
        `SELECT name FROM flows WHERE tenant_id = $1 AND id <> $2 AND status = 'active' AND trigger_type = $3
            AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(trigger_config->$4, '[]'::jsonb)) k WHERE lower(btrim(k)) = ANY($5))`,
        [tenantId, id, f.trigger_type, f.trigger_type === 'keyword' ? 'keywords' : 'buttons', words]);
      if (clash.length) throw conflict(`"${clash[0].name}" is already on with the same ${f.trigger_type === 'keyword' ? 'keyword' : 'button'}. Change one of them first.`);
    }
    if (f.trigger_type === 'first_message') {
      const { rows: clash } = await query(
        `SELECT name FROM flows WHERE tenant_id = $1 AND id <> $2 AND status = 'active' AND trigger_type = 'first_message'`, [tenantId, id]);
      if (clash.length) throw conflict(`"${clash[0].name}" already greets new customers. Only one first-message flow can be on.`);
    }
  }
  await query(
    `UPDATE flows SET status = $3, updated_by = $4, activated_at = CASE WHEN $3 = 'active' THEN now() ELSE activated_at END WHERE id = $1 AND tenant_id = $2`,
    [id, tenantId, status, userId]);
  return get(tenantId, id);
}

async function duplicate(tenantId, userId, id) {
  const f = await get(tenantId, id);
  const { rows: [copy] } = await query(
    `INSERT INTO flows (tenant_id, name, description, trigger_type, trigger_config, graph, settings, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id`,
    [tenantId, `${f.name} (copy)`.slice(0, 80), f.description, f.trigger_type, JSON.stringify(f.trigger_config), JSON.stringify(f.graph), JSON.stringify(f.settings), userId]);
  return get(tenantId, copy.id);
}

async function remove(tenantId, id) {
  const { rows: [f] } = await query(`SELECT status FROM flows WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
  if (!f) throw notFound('Flow not found');
  if (f.status === 'active') throw conflict('Switch the flow off before deleting it');
  await query(`DELETE FROM flows WHERE id = $1`, [id]);
}

const RUN_FILTER = { live: `r.status IN ('active','waiting')`, ended: `r.status NOT IN ('active','waiting')`, all: 'true' };

async function runs(tenantId, flowId, { filter = 'all', limit = 100 } = {}) {
  const { rows } = await query(
    `SELECT r.id, r.status, r.current_node, r.started_by, r.is_sandbox, r.started_at, r.last_step_at, r.ended_at, r.end_reason, r.vars,
            r.conversation_id, ct.name AS contact_name, ct.phone AS contact_phone, u.full_name AS started_by_name
       FROM flow_runs r JOIN contacts ct ON ct.id = r.contact_id LEFT JOIN users u ON u.id = r.started_by_user
      WHERE r.tenant_id = $1 AND r.flow_id = $2 AND ${RUN_FILTER[filter] || 'true'}
      ORDER BY r.started_at DESC LIMIT $3`, [tenantId, flowId, limit]);
  return rows.map((r) => ({ ...r, vars: Object.fromEntries(Object.entries(r.vars || {}).filter(([k]) => !k.startsWith('_'))) }));
}

async function events(tenantId, runId) {
  const { rows: [r] } = await query(`SELECT id FROM flow_runs WHERE id = $1 AND tenant_id = $2`, [runId, tenantId]);
  if (!r) throw notFound('Flow run not found');
  const { rows } = await query(`SELECT id, type, node, detail, created_at FROM flow_run_events WHERE run_id = $1 ORDER BY id`, [runId]);
  return rows;
}

/** For the inbox: the flow running in a chat, and the flows the team can start there. */
async function forConversation(tenantId, conversationId) {
  const { rows: [run] } = await query(
    `SELECT r.id, r.status, r.current_node, r.started_at, r.wake_at, f.id AS flow_id, f.name AS flow_name, f.graph
       FROM flow_runs r JOIN flows f ON f.id = r.flow_id
      WHERE r.conversation_id = $1 AND r.tenant_id = $2 AND r.status IN ('active','waiting')`, [conversationId, tenantId]);
  const { rows: startable } = await query(
    `SELECT id, name, trigger_type FROM flows WHERE tenant_id = $1 AND status = 'active' ORDER BY name`, [tenantId]);
  let live = null;
  if (run) {
    const node = (run.graph?.nodes || []).find((n) => n.key === run.current_node);
    live = { id: run.id, status: run.status, flow_id: run.flow_id, flow_name: run.flow_name, started_at: run.started_at, wake_at: run.wake_at,
      step: node ? graph.TYPES[node.type]?.label : null };
  }
  return { run: live, flows: startable };
}

/** Picker data for the editor: templates and tags. */
async function options(tenantId) {
  const { rows: templates } = await query(
    `SELECT DISTINCT ON (name) name, status, category, components FROM templates WHERE tenant_id = $1
      ORDER BY name, (status = 'approved') DESC, updated_at DESC`, [tenantId]);
  const { rows: tags } = await query(`SELECT name, color FROM tags WHERE tenant_id = $1 ORDER BY lower(name)`, [tenantId]);
  return { templates, tags, starters: Object.entries(graph.STARTERS).map(([key, s]) => ({ key, name: s.name, description: s.description || null })) };
}

module.exports = { list, get, create, update, setStatus, duplicate, remove, runs, events, forConversation, options, issuesFor };
