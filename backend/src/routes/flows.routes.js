// Flows: step-by-step WhatsApp conversations built on a canvas.
const express = require('express');
const { z } = require('zod');
const { ah, parse, badRequest } = require('../lib/errors');
const { requirePermission } = require('../middleware/auth');
const audit = require('../services/audit.service');
const flows = require('../flows/flows.service');
const engine = require('../flows/engine');
const graph = require('../flows/graph');

const router = express.Router();
const uuid = z.string().uuid();
const read = requirePermission('automations:read');
const write = requirePermission('automations:write');
const idParam = (req) => parse(uuid, req.params.id);

const node = z.object({
  key: z.string().regex(/^[a-z0-9_-]{1,40}$/i),
  type: z.enum(Object.keys(graph.TYPES)),
  x: z.number().finite(),
  y: z.number().finite(),
  config: z.record(z.string(), z.any()).default({}),
}).strict();
const graphSchema = z.object({ nodes: z.array(node).max(150) }).strict()
  .refine((g) => JSON.stringify(g).length <= 300_000, 'This flow is too large');
const triggerConfig = z.object({
  keywords: z.array(z.string().trim().max(40)).max(20).optional(),
  match: z.enum(['exact', 'contains']).optional(),
  buttons: z.array(z.string().trim().max(25)).max(10).optional(),
  once_per_contact: z.boolean().optional(),
}).strict();
const settings = z.object({
  repeat: z.number().int().min(0).max(3).optional(),
  on_no_match: z.enum(['ai', 'team']).optional(),
  timeout_hours: z.number().min(1).max(168).optional(),
}).strict();
const editable = {
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).nullable(),
  trigger_type: z.enum(['keyword', 'first_message', 'template_button', 'manual']),
  trigger_config: triggerConfig,
  graph: graphSchema,
  settings,
};

router.get('/', read, ah(async (req, res) => res.json({ flows: await flows.list(req.user.tenantId) })));
router.get('/options', read, ah(async (req, res) => res.json(await flows.options(req.user.tenantId))));

router.post('/', write, ah(async (req, res) => {
  const b = parse(z.object({ starter: z.string().max(40).optional(), name: z.string().trim().min(1).max(80).optional() }).strict(), req.body || {});
  const flow = await flows.create(req.user.tenantId, req.user.id, b);
  await audit.fromReq(req, { action: 'flow.create', entityType: 'flow', entityId: flow.id, after: { name: flow.name, starter: b.starter || 'blank' } });
  res.status(201).json({ flow });
}));

/** Check a draft without saving it (the editor calls this as you edit). */
router.post('/validate', read, ah(async (req, res) => {
  const b = parse(z.object({ trigger_type: editable.trigger_type, trigger_config: triggerConfig, graph: graphSchema, settings: settings.optional() }).strict(), req.body);
  res.json({ issues: await flows.issuesFor(req.user.tenantId, b) });
}));

router.get('/conversation/:id', requirePermission('inbox:read'), ah(async (req, res) => {
  res.json(await flows.forConversation(req.user.tenantId, idParam(req)));
}));

router.post('/runs/:id/stop', requirePermission('inbox:write'), ah(async (req, res) => {
  const id = idParam(req);
  const r = await engine.stopRun(req.user.tenantId, id, `Stopped by ${req.user.fullName || 'the team'}`);
  await audit.fromReq(req, { action: 'flow_run.stop', entityType: 'flow_run', entityId: id, after: r });
  res.json(r);
}));

router.get('/runs/:id/events', read, ah(async (req, res) => res.json({ events: await flows.events(req.user.tenantId, idParam(req)) })));

router.get('/:id', read, ah(async (req, res) => res.json({ flow: await flows.get(req.user.tenantId, idParam(req)) })));

router.put('/:id', write, ah(async (req, res) => {
  const id = idParam(req);
  const b = parse(z.object({ ...Object.fromEntries(Object.entries(editable).map(([k, v]) => [k, v.optional()])), version: z.number().int().optional() }).strict(), req.body);
  const flow = await flows.update(req.user.tenantId, req.user.id, id, b);
  await audit.fromReq(req, { action: 'flow.update', entityType: 'flow', entityId: id, after: { name: flow.name, version: flow.version, steps: flow.graph.nodes.length } });
  res.json({ flow });
}));

router.post('/:id/status', write, ah(async (req, res) => {
  const id = idParam(req);
  const { status } = parse(z.object({ status: z.enum(['active', 'paused', 'draft']) }).strict(), req.body);
  const flow = await flows.setStatus(req.user.tenantId, req.user.id, id, status);
  await audit.fromReq(req, { action: 'flow.status', entityType: 'flow', entityId: id, after: { status } });
  res.json({ flow });
}));

router.post('/:id/duplicate', write, ah(async (req, res) => {
  const flow = await flows.duplicate(req.user.tenantId, req.user.id, idParam(req));
  await audit.fromReq(req, { action: 'flow.create', entityType: 'flow', entityId: flow.id, after: { name: flow.name, copied_from: req.params.id } });
  res.status(201).json({ flow });
}));

router.delete('/:id', write, ah(async (req, res) => {
  const id = idParam(req);
  await flows.remove(req.user.tenantId, id);
  await audit.fromReq(req, { action: 'flow.delete', entityType: 'flow', entityId: id });
  res.status(204).end();
}));

router.get('/:id/runs', read, ah(async (req, res) => {
  const q = parse(z.object({ filter: z.enum(['all', 'live', 'ended']).default('all'), limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
  res.json({ runs: await flows.runs(req.user.tenantId, idParam(req), q) });
}));

/** The team starts a flow in a chat from the inbox. */
router.post('/:id/start', requirePermission('inbox:write'), ah(async (req, res) => {
  const id = idParam(req);
  const { conversation_id: conversationId } = parse(z.object({ conversation_id: uuid }).strict(), req.body);
  const r = await engine.startManual({ tenantId: req.user.tenantId, flowId: id, conversationId, user: req.user });
  await audit.fromReq(req, { action: 'flow.start', entityType: 'conversation', entityId: conversationId, after: { flow_id: id, run_id: r.run_id } });
  res.json(r);
}));

/** Try a flow (even a draft) in your own AI test chat. */
router.post('/:id/test', requirePermission('agent:write'), ah(async (req, res) => {
  const sandbox = require('../agent/sandbox');
  const flow = await flows.get(req.user.tenantId, idParam(req));
  const errors = flow.issues.filter((i) => i.severity === 'error');
  if (errors.length) throw badRequest('Fix the problems in this flow before trying it', errors);
  const conversationId = await sandbox.ensure(req.user);
  const r = await engine.startManual({ tenantId: req.user.tenantId, flowId: idParam(req), conversationId, user: req.user, test: true });
  await require('../realtime/bus').publish({ tenantId: req.user.tenantId, type: 'sandbox.updated', conversation_id: conversationId });
  res.json({ ...r, conversation_id: conversationId });
}));

module.exports = router;
