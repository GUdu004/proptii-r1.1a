import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import adminDashboardService, { type AdminDesignPartner } from '../../services/adminDashboardService';

const ADMIN_PATH = '/ProptiiAdmin';

function day(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

const OUTCOME_TEXT: Record<string, string> = {
  sent: 'Sent',
  refused: 'Not sent',
  failed: 'Failed',
  skipped: 'Skipped',
};

const REASON_TEXT: Record<string, string> = {
  no_consent: 'no consent recorded',
  no_email: 'no email on the account',
  no_booking_link: 'booking link not set up',
};

/**
 * Design partners and their feedback reminders. Staff record consent here
 * once a partner agrees; until then each reminder is refused and recorded.
 */
export function DesignPartnersView() {
  const [rows, setRows] = useState<AdminDesignPartner[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [newUid, setNewUid] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      setRows(await adminDashboardService.designPartners());
    } catch (err: any) {
      setError(err?.message || 'Could not load design partners');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const update = async (uid: string, patch: { designPartner?: boolean; feedbackReminderConsent?: boolean }) => {
    setBusy(uid);
    setError('');
    try {
      await adminDashboardService.updateDesignPartner(uid, patch);
      await load();
    } catch (err: any) {
      setError(err?.message || 'Could not save');
    } finally {
      setBusy(null);
    }
  };

  const toggleConsent = (row: AdminDesignPartner) => {
    const next = !row.consent;
    const question = next
      ? `Record that ${row.name || 'this partner'} agreed to feedback reminders?`
      : `Stop feedback reminders for ${row.name || 'this partner'}?`;
    if (window.confirm(question)) update(row.uid, { feedbackReminderConsent: next });
  };

  const addPartner = async (e: React.FormEvent) => {
    e.preventDefault();
    const uid = newUid.trim();
    if (!uid) return;
    await update(uid, { designPartner: true });
    setNewUid('');
  };

  return (
    <>
      <div className="pa-header">
        <div>
          <h1>Design partners</h1>
          <p>
            Feedback reminders go out weekly in a partner's first month, then monthly for five months, with a link to book a
            session. Nothing is sent until consent is recorded here; a reminder without consent is refused and logged.
          </p>
        </div>
      </div>

      {error && <div className="pa-error" role="alert">{error}</div>}

      <div className="pa-card">
        <h2>Partners</h2>
        {rows === null ? (
          <p>Loading…</p>
        ) : rows.length === 0 ? (
          <p>No design partners yet. They appear here when they sign up through a design partner link, or when you add them below.</p>
        ) : (
          <div className="pa-table-wrap" style={{ border: 0 }}>
          <table className="pa-table pa-table-static">
            <thead>
              <tr>
                <th>Partner</th>
                <th>Since</th>
                <th>Consent to reminders</th>
                <th>Next reminder</th>
                <th>Last reminder</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.uid}>
                  <td>
                    <Link to={`${ADMIN_PATH}/customers/${encodeURIComponent(row.uid)}`}>{row.name || row.uid}</Link>
                    <small style={{ display: 'block', color: '#64748b' }}>
                      {row.inChannel ? 'Joined via design partner link' : 'Added by staff'}
                    </small>
                  </td>
                  <td>{day(row.since)}</td>
                  <td>
                    <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <input
                        type="checkbox"
                        checked={row.consent}
                        disabled={busy === row.uid}
                        onChange={() => toggleConsent(row)}
                      />
                      {row.consent ? `Yes, recorded ${day(row.consentAt)}` : 'Not recorded'}
                    </label>
                  </td>
                  <td>{row.nextReminder ? `${row.nextReminder.slot}, ${day(row.nextReminder.due)}` : 'Schedule finished'}</td>
                  <td>
                    {row.lastReminder ? (
                      <>
                        {OUTCOME_TEXT[row.lastReminder.outcome] || row.lastReminder.outcome} ({row.lastReminder.slot}, {day(row.lastReminder.at)})
                        {row.lastReminder.reason && (
                          <small style={{ display: 'block', color: '#64748b' }}>
                            {REASON_TEXT[row.lastReminder.reason] || row.lastReminder.reason}
                          </small>
                        )}
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </div>

      <div className="pa-card" style={{ marginTop: 16 }}>
        <h2>Add a design partner</h2>
        <p>For a partner who signed up without a design partner link. Paste their account ID from the customer list.</p>
        <form onSubmit={addPartner} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            aria-label="Account ID"
            className="pa-select"
            placeholder="Account ID"
            value={newUid}
            onChange={(e) => setNewUid(e.target.value)}
            style={{ minWidth: 260 }}
          />
          <button type="submit" className="pa-btn" disabled={!newUid.trim() || busy !== null}>
            Add
          </button>
        </form>
      </div>
    </>
  );
}
