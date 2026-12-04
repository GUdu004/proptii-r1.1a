import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertTriangle, CalendarClock, CheckCircle2, Home, Loader2, MapPin, Video, XCircle } from 'lucide-react';
import { getResolvedApiBaseUrl } from '../config/apiBaseUrl';

const API = getResolvedApiBaseUrl();

export interface ViewingInvite {
  status: string;
  date: string;
  time: string;
  preference: string;
  property: { street: string; town: string; postcode: string };
  hostName: string;
  tenantFirstName: string;
  tenantResponse: 'attending' | 'reschedule_requested' | 'cancelled' | null;
  rescheduleRequest: { date: string; time: string; message?: string } | null;
}

type Mode = 'view' | 'reschedule' | 'cancel';

function formatDate(date: string): string {
  if (!date) return '';
  const parsed = new Date(`${date}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

function errorMessage(status: number, body: any): string {
  if (status === 410) return 'This viewing link has expired. Ask your landlord or agent to send a new one.';
  if (status === 404) return 'This viewing link is not valid. Ask your landlord or agent to send a new one.';
  if (status === 409) return body?.message || 'This viewing can no longer be changed.';
  if (status === 429) return 'Too many tries. Please wait a minute and try again.';
  const message = Array.isArray(body?.message) ? body.message[0] : body?.message;
  return message || 'Something went wrong. Please try again.';
}

/**
 * Public page behind the link in a viewing email. The tenant can confirm,
 * ask for another time or cancel without creating an account.
 */
export default function ViewingInvitePage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const token = searchParams.get('token') || '';

  const [invite, setInvite] = useState<ViewingInvite | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<Mode>('view');
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState('');
  const [proposedDate, setProposedDate] = useState('');
  const [proposedTime, setProposedTime] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token) {
      setError('This viewing link is missing its code. Open the link from your email again.');
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API}/viewing-invites/${encodeURIComponent(token)}`);
        const body = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) setError(errorMessage(res.status, body));
        else setInvite(body as ViewingInvite);
      } catch {
        if (!cancelled) setError('We could not load this viewing. Check your connection and try again.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const respond = async (action: 'attending' | 'reschedule' | 'cancel') => {
    setSaving(true);
    setActionError('');
    try {
      const payload: Record<string, string> = { action };
      if (action === 'reschedule') {
        payload.proposedDate = proposedDate;
        payload.proposedTime = proposedTime;
      }
      if (message.trim() && action !== 'attending') payload.message = message.trim();
      const res = await fetch(`${API}/viewing-invites/${encodeURIComponent(token)}/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setActionError(errorMessage(res.status, body));
        return;
      }
      setInvite(body as ViewingInvite);
      setMode('view');
      setMessage('');
    } catch {
      setActionError('We could not send that. Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex flex-col items-center justify-center p-4">
        <Loader2 className="w-10 h-10 animate-spin text-[#136C9E] mb-4" />
        <h1 className="text-lg font-bold text-gray-800">Loading your viewing…</h1>
      </div>
    );
  }

  if (error || !invite) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center p-4">
        <div className="bg-white rounded-3xl shadow-xl p-8 max-w-md w-full text-center border border-gray-100">
          <div className="w-16 h-16 bg-amber-50 rounded-2xl flex items-center justify-center mx-auto mb-4 text-amber-600">
            <AlertTriangle className="w-8 h-8" />
          </div>
          <h1 className="text-xl font-bold text-gray-900 mb-2">Viewing link unavailable</h1>
          <p className="text-sm text-gray-600 mb-6 leading-relaxed">{error}</p>
          <button
            onClick={() => navigate('/')}
            className="w-full py-3 rounded-xl bg-[#136C9E] text-white font-bold text-sm hover:bg-[#0D4E73] transition-colors"
          >
            Go to Proptii
          </button>
        </div>
      </div>
    );
  }

  const address = [invite.property.street, invite.property.town, invite.property.postcode].filter(Boolean).join(', ');
  const closed = invite.status === 'cancelled' || invite.status === 'completed';
  const isVirtual = /virtual/i.test(invite.preference);
  const today = new Date().toISOString().slice(0, 10);

  const replyBanner = (() => {
    if (invite.status === 'cancelled') {
      return { tone: 'bg-gray-50 border-gray-200 text-gray-700', icon: <XCircle className="w-5 h-5" />, text: 'This viewing is cancelled.' };
    }
    if (invite.status === 'completed') {
      return { tone: 'bg-gray-50 border-gray-200 text-gray-700', icon: <CheckCircle2 className="w-5 h-5" />, text: 'This viewing has taken place.' };
    }
    if (invite.tenantResponse === 'attending') {
      return { tone: 'bg-green-50 border-green-200 text-green-800', icon: <CheckCircle2 className="w-5 h-5" />, text: `You confirmed you'll be there. ${invite.hostName || 'Your landlord'} can see this.` };
    }
    if (invite.tenantResponse === 'reschedule_requested' && invite.rescheduleRequest) {
      return {
        tone: 'bg-blue-50 border-blue-200 text-blue-800',
        icon: <CalendarClock className="w-5 h-5" />,
        text: `You asked to move it to ${formatDate(invite.rescheduleRequest.date)} at ${invite.rescheduleRequest.time}. ${invite.hostName || 'Your landlord'} will confirm by email.`,
      };
    }
    return null;
  })();

  return (
    <div className="min-h-screen bg-[#F8FAFC] py-10 px-4">
      <div className="max-w-lg mx-auto">
        <Link to="/" className="flex items-center gap-2 mb-6 text-[#136C9E] font-bold">
          <Home className="w-5 h-5" /> Proptii
        </Link>

        <div className="bg-white rounded-3xl shadow-xl border border-gray-100 overflow-hidden">
          <div className="bg-[#136C9E] text-white px-6 py-5">
            <p className="text-sm opacity-90">{invite.tenantFirstName ? `Hi ${invite.tenantFirstName},` : 'Hi,'}</p>
            <h1 className="text-xl font-bold mt-1">Your property viewing</h1>
            {invite.hostName && <p className="text-sm opacity-90 mt-1">Arranged by {invite.hostName}</p>}
          </div>

          <div className="p-6 space-y-4">
            <div className="space-y-3 text-sm text-gray-800">
              <div className="flex gap-3">
                <MapPin className="w-5 h-5 text-[#136C9E] flex-shrink-0" />
                <span>{address || 'Property viewing'}</span>
              </div>
              <div className="flex gap-3">
                <CalendarClock className="w-5 h-5 text-[#136C9E] flex-shrink-0" />
                <span>
                  {formatDate(invite.date) || 'Date to be confirmed'}
                  {invite.time ? ` at ${invite.time}` : ''}
                </span>
              </div>
              <div className="flex gap-3">
                {isVirtual ? <Video className="w-5 h-5 text-[#136C9E] flex-shrink-0" /> : <Home className="w-5 h-5 text-[#136C9E] flex-shrink-0" />}
                <span>{invite.preference}</span>
              </div>
            </div>

            {replyBanner && (
              <div className={`flex gap-3 items-start border rounded-xl p-3 text-sm ${replyBanner.tone}`} role="status">
                {replyBanner.icon}
                <span>{replyBanner.text}</span>
              </div>
            )}

            {actionError && (
              <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl p-3" role="alert">
                {actionError}
              </p>
            )}

            {!closed && mode === 'view' && (
              <div className="space-y-2 pt-2">
                {invite.tenantResponse !== 'attending' && (
                  <button
                    disabled={saving}
                    onClick={() => respond('attending')}
                    className="w-full py-3 rounded-xl bg-[#136C9E] text-white font-bold text-sm hover:bg-[#0D4E73] disabled:opacity-60 transition-colors"
                  >
                    {saving ? 'Sending…' : "I'll be there"}
                  </button>
                )}
                <button
                  disabled={saving}
                  onClick={() => { setMode('reschedule'); setActionError(''); }}
                  className="w-full py-3 rounded-xl border border-gray-300 text-gray-800 font-bold text-sm hover:bg-gray-50 disabled:opacity-60"
                >
                  Ask for a different time
                </button>
                <button
                  disabled={saving}
                  onClick={() => { setMode('cancel'); setActionError(''); }}
                  className="w-full py-2 text-sm text-gray-600 hover:text-red-700 underline"
                >
                  Cancel this viewing
                </button>
              </div>
            )}

            {!closed && mode === 'reschedule' && (
              <form
                className="space-y-3 pt-2"
                onSubmit={(e) => { e.preventDefault(); respond('reschedule'); }}
              >
                <div className="grid grid-cols-2 gap-3">
                  <label className="text-sm text-gray-700">
                    New date
                    <input
                      type="date"
                      required
                      min={today}
                      value={proposedDate}
                      onChange={(e) => setProposedDate(e.target.value)}
                      className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2"
                    />
                  </label>
                  <label className="text-sm text-gray-700">
                    New time
                    <input
                      type="time"
                      required
                      value={proposedTime}
                      onChange={(e) => setProposedTime(e.target.value)}
                      className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2"
                    />
                  </label>
                </div>
                <label className="block text-sm text-gray-700">
                  Note (optional)
                  <textarea
                    maxLength={500}
                    rows={3}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2"
                  />
                </label>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setMode('view')} className="flex-1 py-3 rounded-xl border border-gray-300 text-sm font-bold">
                    Back
                  </button>
                  <button type="submit" disabled={saving} className="flex-1 py-3 rounded-xl bg-[#136C9E] text-white text-sm font-bold disabled:opacity-60">
                    {saving ? 'Sending…' : 'Send request'}
                  </button>
                </div>
              </form>
            )}

            {!closed && mode === 'cancel' && (
              <div className="space-y-3 pt-2">
                <p className="text-sm text-gray-700">Cancel this viewing? {invite.hostName || 'Your landlord'} will see that you cancelled.</p>
                <label className="block text-sm text-gray-700">
                  Reason (optional)
                  <textarea
                    maxLength={500}
                    rows={2}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2"
                  />
                </label>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setMode('view')} className="flex-1 py-3 rounded-xl border border-gray-300 text-sm font-bold">
                    Keep it
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => respond('cancel')}
                    className="flex-1 py-3 rounded-xl bg-red-600 text-white text-sm font-bold hover:bg-red-700 disabled:opacity-60"
                  >
                    {saving ? 'Cancelling…' : 'Cancel viewing'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="mt-6 bg-white rounded-2xl border border-gray-100 p-5 text-sm text-gray-700">
          <p className="font-semibold text-gray-900">Keep everything in one place</p>
          <p className="mt-1">
            A free Proptii account keeps your viewings, referencing and messages together. You don't need one to answer this viewing.
          </p>
          <Link to="/signup" className="inline-block mt-3 text-[#136C9E] font-bold hover:underline">
            Create a free account
          </Link>
        </div>
      </div>
    </div>
  );
}
