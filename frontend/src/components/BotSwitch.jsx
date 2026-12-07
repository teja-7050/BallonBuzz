import { useQueryClient } from '@tanstack/react-query';
import { Robot } from '@phosphor-icons/react';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';
import { useAgentConfig, useSaveConfig } from '@/pages/ai/useAgentConfig';

/** Starts or pauses the AI in every chat at once (each chat can still be paused on its own). */
export default function BotSwitch({ className }) {
  const { can } = useAuth();
  const allowed = can('agent:write');
  const qc = useQueryClient();
  const { data: cfg } = useAgentConfig({ enabled: allowed });
  const save = useSaveConfig();
  if (!allowed || !cfg) return null;
  const on = cfg.is_enabled;
  const toggle = (next) => {
    if (!next && !window.confirm('Pause the AI in all chats? New messages will wait for the team until you switch it back on.')) return;
    save.mutate({ version: cfg.version, is_enabled: next, change_note: next ? 'AI started for all chats' : 'AI paused for all chats' },
      { onSuccess: () => { qc.invalidateQueries({ queryKey: ['dashboard'] }); qc.invalidateQueries({ queryKey: ['conversations'] }); } });
  };
  return (
    <div className={cn('flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-bold',
      on ? 'border-brand-gold-200 bg-accent text-accent-foreground' : 'bg-muted text-muted-foreground', className)}>
      <Robot size={15} weight="bold" aria-hidden />
      <span className="flex-1">{on ? 'AI is replying in all chats' : 'AI is paused in all chats'}</span>
      <Switch checked={on} disabled={save.isPending} onCheckedChange={toggle} aria-label={on ? 'Pause the AI in all chats' : 'Start the AI in all chats'} />
    </div>
  );
}
