import { useQuery } from '@tanstack/react-query';
import { useAuthStore, isSuperAdmin } from '../../stores/auth';
import api from '../../lib/api';

/** The quiz belongs to one client; show its screens only while viewing that client. */
export function useQuizEnabled() {
  const { user, selectedClientId } = useAuthStore();
  const viewing = isSuperAdmin(user) ? selectedClientId : user?.clientId;
  const { data } = useQuery({
    queryKey: ['quiz-config', viewing],
    queryFn: () => api.get('/quiz/config').then(r => r.data),
    enabled: !!viewing,
    retry: false,
    staleTime: 10 * 60_000,
  });
  return !!viewing && data?.client_id === viewing;
}

export const STATUS = {
  link:      { label: 'Quiz link made', color: '#94a3b8', bg: 'rgba(148,163,184,0.15)' },
  sent:      { label: 'Quiz sent',      color: '#94a3b8', bg: 'rgba(148,163,184,0.15)' },
  opened:    { label: 'Doing quiz',     color: '#60a5fa', bg: 'rgba(59,130,246,0.15)' },
  stopped:   { label: 'Stopped',        color: '#f59e0b', bg: 'rgba(245,158,11,0.18)' },
  left:      { label: 'Left',           color: '#f59e0b', bg: 'rgba(245,158,11,0.18)' },
  completed: { label: 'Quiz done',      color: '#34d399', bg: 'rgba(16,185,129,0.18)' },
};

export function statusText(s) {
  const base = STATUS[s.status]?.label || s.status;
  return ['stopped', 'left', 'opened'].includes(s.status) && s.total
    ? `${base} ${s.step_no}/${s.total}` : base;
}
