import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CheckCircle, CircleNotch, DeviceMobile, FacebookLogo, PencilSimple, Phone, Plugs, Plus, SimCard, Star, WarningCircle } from '@phosphor-icons/react';
import { PageHeader } from '@/components/layout/AppLayout';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { BrandBadge } from '@/components/BrandBadge';
import { api, errorMessage } from '@/lib/api';
import { loadFacebookSdk, openSignup } from '@/lib/facebook';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';
import { Field } from '@/pages/ai/fields';

const METHODS = [
  {
    key: 'coexistence', icon: DeviceMobile, title: 'Keep using the WhatsApp Business app',
    text: 'For a number already in the WhatsApp Business app. The phone keeps working, and the same chats appear here. Called “coexistence” by Meta.',
    before: ['The WhatsApp Business app (not the personal one), updated to version 2.24.17 or newer', 'The phone with you, to scan a QR code during setup', 'A Facebook login that manages the business'],
  },
  {
    key: 'new', icon: SimCard, title: 'Use a new number',
    text: 'For a number that is not on WhatsApp at all. It will work only here, not in the app on a phone.',
    before: ['A mobile or landline number that can receive an SMS or call', 'If it was on WhatsApp before: delete that account first (Settings → Account → Delete account)', 'A Facebook login that manages the business'],
  },
];

const STEP_LABEL = {
  subscribe: 'WhatsApp account linked to the app', webhook: 'Messages delivered to this dashboard', register: 'Number registered with Meta',
  sync_contacts: 'Phone contacts requested', sync_history: 'Chat history requested', check: 'Connection checked',
};
const SYNC_LABEL = { requested: 'Waiting for the phone', syncing: 'Importing', completed: 'Imported', failed: 'Failed', declined: 'Not shared from the phone' };

export default function ConnectNumberPage() {
  const { can } = useAuth();
  const canWrite = can('settings:write');
  const wa = useQuery({
    queryKey: ['wa-settings'], queryFn: async () => (await api.get('/settings/whatsapp')).data,
    refetchInterval: (q) => ((q.state.data?.accounts || []).some((a) => ['requested', 'syncing'].includes(a.history_sync_status)) ? 10_000 : false),
  });
  const config = useQuery({ queryKey: ['wa-signup-config'], queryFn: async () => (await api.get('/settings/whatsapp/signup-config')).data, staleTime: Infinity });
  const all = wa.data?.accounts || [];
  const live = all.filter((a) => a.status !== 'disconnected');
  const off = all.filter((a) => a.status === 'disconnected');
  // null: just the list · 'new': add a number · an account: connect that number again
  const [adding, setAdding] = useState(null);
  const showConnect = adding || !live.length;

  return (
    <>
      <PageHeader title="WhatsApp numbers" description="One number per brand (e.g. Balloons Buzz and Balloons Unlimited). Each has its own chats, templates and bot settings."
        actions={canWrite && live.length > 0 && !adding && <Button onClick={() => setAdding('new')}><Plus size={16} /> Add another number</Button>} />
      {wa.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p>
        : wa.error ? <p className="text-sm text-destructive">{errorMessage(wa.error)}</p> : (
          <div className="space-y-4">
            {live.map((a) => <NumberCard key={a.id} account={a} canWrite={canWrite} several={live.length > 1} />)}
            {showConnect && (canWrite
              ? <ConnectCard config={config.data} error={config.error} again={adding && adding !== 'new' ? adding : null} adding={live.length > 0}
                  onDone={() => setAdding(null)} onCancel={live.length ? () => setAdding(null) : null} />
              : <p className="rounded-xl border bg-card p-6 text-sm text-muted-foreground">No number is connected. Ask the owner to connect one.</p>)}
            {off.length > 0 && (
              <section className="rounded-xl border bg-card p-4">
                <h2 className="mb-2 text-sm font-extrabold">Disconnected numbers</h2>
                <p className="mb-3 text-xs text-muted-foreground">Their chats and bookings are kept. Connect one again to use it.</p>
                <ul className="divide-y">
                  {off.map((a) => (
                    <li key={a.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                      <BrandBadge account={a} />
                      <span className="font-bold">{a.brand_name || a.display_name}</span>
                      <span className="text-muted-foreground">+{a.display_phone}</span>
                      {canWrite && <Button size="sm" variant="outline" className="ml-auto" onClick={() => setAdding(a)}>Connect again</Button>}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
    </>
  );
}

function ConnectCard({ config, error, again, adding, onDone, onCancel }) {
  const qc = useQueryClient();
  const [method, setMethod] = useState('coexistence');
  const [FB, setFB] = useState(null);
  const [sdkError, setSdkError] = useState(null);
  const [pin, setPin] = useState('');
  const chosen = METHODS.find((m) => m.key === method);

  // Loaded ahead of the click: a popup opened after a network wait gets blocked.
  useEffect(() => {
    if (!config?.enabled) return;
    loadFacebookSdk(config).then((fb) => setFB(() => fb), (e) => setSdkError(e.message));
  }, [config]);

  const connect = useMutation({
    mutationFn: async (popup) => {
      const result = await popup;
      const body = { ...result, mode: method, ...(method === 'new' && pin ? { pin } : {}) };
      return (await api.post('/settings/whatsapp/embedded-signup', body, { timeout: 90_000 })).data.account;
    },
    onSuccess: (a) => {
      qc.invalidateQueries({ queryKey: ['wa-settings'] });
      if (a.status === 'connected') toast.success(`+${a.display_phone} is connected`);
      else toast.warning('The number is linked, but one step still needs attention.');
      onDone();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const badPin = pin !== '' && !/^\d{6}$/.test(pin);
  const start = () => connect.mutate(openSignup(FB, config.config_id, method === 'coexistence'));

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {again ? `Connect +${again.display_phone} again` : adding ? 'Add another number' : 'How will you use this number?'}
            {onCancel && <Button variant="ghost" size="sm" className="ml-auto" onClick={onCancel}>Cancel</Button>}
          </CardTitle>
          <CardDescription>
            {again ? 'Choose the same number in the Facebook window: its chats stay with it.'
              : adding ? 'The numbers already connected keep working. Pick the new number in the Facebook window; you can name its brand afterwards.'
                : 'Both options work with the inbox, the AI agent, templates and broadcasts.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Connection method">
            {METHODS.map((m) => (
              <button key={m.key} type="button" role="radio" aria-checked={method === m.key} disabled={connect.isPending} onClick={() => setMethod(m.key)}
                className={cn('flex flex-col items-start rounded-xl border p-4 text-left transition-colors', method === m.key ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'hover:bg-muted/50')}>
                <m.icon size={24} className={method === m.key ? 'text-primary' : 'text-muted-foreground'} />
                <span className="mt-2 block font-bold">{m.title}</span>
                <span className="mt-1 block text-sm text-muted-foreground">{m.text}</span>
              </button>
            ))}
          </div>

          <div className="rounded-lg bg-muted/60 p-3">
            <p className="mb-1.5 text-sm font-bold">Before you start</p>
            <ul className="space-y-1">
              {chosen.before.map((t) => <li key={t} className="flex gap-2 text-sm"><CheckCircle size={17} className="mt-0.5 shrink-0 text-success" />{t}</li>)}
            </ul>
          </div>

          {method === 'new' && (
            <Field id="signup_pin" label="Two-step PIN (optional)" error={badPin ? 'The PIN is 6 digits' : undefined}
              hint="Only if the number already has a WhatsApp two-step verification PIN. Otherwise one is created and kept safely.">
              <Input id="signup_pin" inputMode="numeric" maxLength={6} autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value)} className="max-w-40" />
            </Field>
          )}

          {(error || sdkError) && <Notice>{sdkError || errorMessage(error)}</Notice>}
          {config && !config.enabled && <Notice>Connecting is not set up on the server yet. Missing settings: <b>{config.missing.join(', ')}</b></Notice>}
          {config?.enabled && window.location.origin !== config.dashboard_origin && (
            <Notice>Facebook only allows connecting from <b>{config.dashboard_origin}</b>. Open the dashboard there.</Notice>
          )}

          <Button size="lg" disabled={!FB || badPin || connect.isPending} onClick={start} className="bg-[#1877F2] text-white hover:bg-[#1567d3]">
            {connect.isPending ? <CircleNotch size={18} className="animate-spin" /> : <FacebookLogo size={18} weight="fill" />}
            {connect.isPending ? 'Connecting…' : 'Continue with Facebook'}
          </Button>
          <p className="text-xs text-muted-foreground">
            Already have an access token? <Link to="/settings" className="font-bold text-primary underline-offset-2 hover:underline">Enter the details by hand</Link>
          </p>
        </CardContent>
      </Card>

      <Card className="h-fit">
        <CardHeader><CardTitle>What happens next</CardTitle></CardHeader>
        <CardContent>
          <ol className="space-y-3 text-sm">
            {['Sign in to Facebook and choose the business', 'Choose or create the WhatsApp Business account',
              method === 'coexistence' ? 'Enter the number and scan the QR code with the WhatsApp Business app' : 'Enter the number and confirm it by SMS or call',
              method === 'coexistence' ? 'Choose “share chat history” to see past chats here' : 'Press Finish: the number is registered automatically'].map((t, i) => (
                <li key={t} className="flex gap-2.5"><span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-extrabold text-primary">{i + 1}</span>{t}</li>
            ))}
          </ol>
        </CardContent>
      </Card>
    </div>
  );
}

function NumberCard({ account, canWrite, several }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [editing, setEditing] = useState(false);
  const [pin, setPin] = useState('');
  const steps = account.setup_steps || [];
  const failed = steps.filter((s) => !s.ok);
  const refresh = () => qc.invalidateQueries({ queryKey: ['wa-settings'] });

  const finish = useMutation({
    mutationFn: async () => (await api.post('/settings/whatsapp/finish-setup', { account_id: account.id, ...(pin ? { pin } : {}) }, { timeout: 90_000 })).data.account,
    onSuccess: (a) => { refresh(); setPin(''); a.setup_steps.every((s) => s.ok) ? toast.success('Setup finished') : toast.warning('One step still needs attention'); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const disconnect = useMutation({
    mutationFn: async () => (await api.delete('/settings/whatsapp/connection', { params: { account_id: account.id } })).data,
    onSuccess: () => { refresh(); setConfirm(false); toast.success('Number disconnected'); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const makeDefault = useMutation({
    mutationFn: async () => (await api.patch(`/settings/whatsapp/accounts/${account.id}`, { is_default: true })).data,
    onSuccess: () => { refresh(); toast.success(`${account.brand_name || 'This number'} is now the default`); },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <Card style={account.color ? { borderLeft: `4px solid ${account.color}` } : undefined}>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex size-11 items-center justify-center rounded-xl bg-success/15 text-success"><Phone size={22} weight="fill" /></span>
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-2 font-bold">
              {account.brand_name || account.display_name || 'WhatsApp number'} <BrandBadge account={account} />
              {several && account.is_primary && <span className="rounded-full bg-muted px-2 py-px text-[11px] font-bold text-muted-foreground">Default</span>}
              {account.bot_enabled === false && <span className="rounded-full bg-accent px-2 py-px text-[11px] font-bold text-accent-foreground">Bot off</span>}
            </p>
            <p className="text-sm">+{account.display_phone}{account.display_name && account.display_name !== account.brand_name && <span className="text-muted-foreground"> · {account.display_name}</span>}</p>
            <p className="text-xs text-muted-foreground">Phone ID {account.phone_number_id} · WhatsApp account {account.waba_id}</p>
          </div>
          <span className={cn('rounded-full px-2.5 py-0.5 text-xs font-extrabold capitalize', account.status === 'connected' ? 'bg-success/15 text-success' : account.status === 'error' ? 'bg-destructive/10 text-destructive' : 'bg-accent text-accent-foreground')}>
            {account.status === 'error' ? 'Needs attention' : account.status}
          </span>
          {account.is_coexistence && <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-extrabold text-primary">Also on phone app</span>}
        </div>

        {steps.length > 0 && (
          <ul className="grid gap-1.5 sm:grid-cols-2">
            {steps.map((s) => (
              <li key={s.key} className="flex items-start gap-2 text-sm">
                {s.ok ? <CheckCircle size={18} weight="fill" className="mt-px shrink-0 text-success" /> : <WarningCircle size={18} weight="fill" className="mt-px shrink-0 text-destructive" />}
                <span>{STEP_LABEL[s.key] || s.key}{s.error && <span className="block text-xs text-destructive">{s.error}</span>}</span>
              </li>
            ))}
          </ul>
        )}

        {account.is_coexistence && (account.contacts_sync_status || account.history_sync_status) && (
          <dl className="grid gap-x-6 gap-y-1 rounded-lg bg-muted/60 p-3 text-sm sm:grid-cols-2">
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Phone contacts</dt><dd className="font-bold">{SYNC_LABEL[account.contacts_sync_status] || '—'}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Chat history</dt>
              <dd className="font-bold">{SYNC_LABEL[account.history_sync_status] || '—'}{account.history_sync_status === 'syncing' && account.history_sync_progress != null && ` ${account.history_sync_progress}%`}</dd></div>
          </dl>
        )}

        {canWrite && (
          <div className="flex flex-wrap items-end gap-2">
            {account.connection_type === 'embedded' && failed.length > 0 && (
              <>
                {failed.some((s) => s.key === 'register') && (
                  <Field id="finish_pin" label="Two-step PIN">
                    <Input id="finish_pin" inputMode="numeric" maxLength={6} autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value)} className="w-32" />
                  </Field>
                )}
                <Button disabled={finish.isPending || (pin !== '' && !/^\d{6}$/.test(pin))} onClick={() => finish.mutate()}>{finish.isPending ? 'Working…' : 'Finish setup'}</Button>
              </>
            )}
            <Button variant="outline" onClick={() => setEditing(true)}><PencilSimple size={16} /> Brand &amp; bot</Button>
            {several && !account.is_primary && <Button variant="outline" disabled={makeDefault.isPending} onClick={() => makeDefault.mutate()}><Star size={16} /> Make default</Button>}
            <Button variant="outline" className="text-destructive" onClick={() => setConfirm(true)}><Plugs size={16} /> Disconnect</Button>
          </div>
        )}
      </CardContent>

      {editing && <BrandDialog account={account} onClose={() => setEditing(false)} />}
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disconnect +{account.display_phone}?</DialogTitle>
            <DialogDescription>The bot and the team stop sending and receiving on this number here. Chats, contacts and bookings are kept, and you can connect again any time.
              {account.is_coexistence && ' The WhatsApp Business app on the phone keeps working.'}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>Cancel</Button>
            <Button variant="destructive" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>{disconnect.isPending ? 'Disconnecting…' : 'Disconnect'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

const SWATCHES = ['#e0457b', '#1d4ed8', '#059669', '#d97706', '#7c3aed', '#0891b2'];

/** Brand name, short code and colour of a number, and how the bot behaves on it. */
function BrandDialog({ account, onClose }) {
  const qc = useQueryClient();
  const [f, setF] = useState({
    brand_name: account.brand_name || account.display_name || '', short_code: account.short_code || '', color: account.color || SWATCHES[0],
    bot_enabled: account.bot_enabled !== false, agent_instructions: account.agent_instructions || '',
  });
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e?.target ? e.target.value : e }));
  const save = useMutation({
    mutationFn: async () => (await api.patch(`/settings/whatsapp/accounts/${account.id}`, {
      brand_name: f.brand_name.trim() || null, short_code: f.short_code.trim().toUpperCase() || null, color: f.color,
      bot_enabled: f.bot_enabled, agent_instructions: f.agent_instructions.trim() || null,
    })).data,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['wa-settings'] }); toast.success('Saved'); onClose(); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const badCode = f.short_code && !/^[A-Za-z0-9]{1,6}$/.test(f.short_code);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>+{account.display_phone}</DialogTitle>
          <DialogDescription>How this number appears in the inbox and dashboards, and what the AI calls itself on it.</DialogDescription>
        </DialogHeader>
        <form id="brand-form" className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          <div className="grid gap-4 sm:grid-cols-[1fr_110px]">
            <Field id="brand_name" label="Brand name" hint="The AI introduces itself with this name.">
              <Input id="brand_name" required maxLength={60} placeholder="Balloons Unlimited" value={f.brand_name} onChange={set('brand_name')} />
            </Field>
            <Field id="short_code" label="Short code" error={badCode ? '1–6 letters or digits' : undefined}>
              <Input id="short_code" maxLength={6} placeholder="BU" value={f.short_code} onChange={set('short_code')} className="uppercase" />
            </Field>
          </div>
          <div>
            <p className="mb-1.5 text-sm font-bold">Colour</p>
            <div className="flex flex-wrap items-center gap-2">
              {SWATCHES.map((c) => (
                <button key={c} type="button" aria-label={`Colour ${c}`} aria-pressed={f.color === c} onClick={() => setF((x) => ({ ...x, color: c }))}
                  className={cn('size-7 rounded-full ring-offset-2 ring-offset-background', f.color === c && 'ring-2 ring-foreground')} style={{ backgroundColor: c }} />
              ))}
              <input type="color" aria-label="Other colour" value={f.color} onChange={set('color')} className="h-7 w-10 cursor-pointer rounded border bg-transparent" />
              <BrandBadge account={{ ...account, ...f, short_code: f.short_code.toUpperCase() }} className="ml-2" />
            </div>
          </div>
          <label className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
            <span><span className="block text-sm font-bold">AI replies on this number</span><span className="text-xs text-muted-foreground">Off: only the team answers this number’s chats</span></span>
            <Switch checked={f.bot_enabled} onCheckedChange={set('bot_enabled')} aria-label="AI replies on this number" />
          </label>
          <Field id="agent_instructions" label="Extra instructions for the AI on this number (optional)"
            hint="Added to the main prompt, and they win over it: e.g. this brand’s address, timings or offers.">
            <Textarea id="agent_instructions" rows={4} maxLength={4000} value={f.agent_instructions} onChange={set('agent_instructions')}
              placeholder="Our studio for this brand is in Kukatpally, near the metro station." />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="brand-form" disabled={save.isPending || badCode || !f.brand_name.trim()}>{save.isPending ? 'Saving…' : 'Save'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Notice({ children }) {
  return <p className="flex gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"><WarningCircle size={18} className="mt-px shrink-0" /><span>{children}</span></p>;
}
