import React, { useState, useEffect } from 'react';
import { useSearchParams, useNavigate, Link } from 'react-router-dom';
import {
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Check
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { getResolvedApiBaseUrl } from '../config/apiBaseUrl';
import ReferencingModal from '../components/ReferencingModalLegacy';

const API = getResolvedApiBaseUrl();

interface InviteMeta {
  valid: boolean;
  requestId: string;
  inviteToken: string;
  tenantName: string;
  tenantEmail: string;
  propertyAddress: string;
  landlordName: string;
  landlordId: string;
  landlordEmail?: string;
  status: string;
  expiresAt: string;
}

/**
 * The page a tenant reaches from a landlord's referencing invite email. No
 * account is needed: it shows the same Referencing Passport form as the tenant
 * dashboard, in invite mode, which submits straight to the landlord.
 */
export const ReferencingInvitePage: React.FC = () => {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token') || '';
  const navigate = useNavigate();
  const { isAuthenticated, login } = useAuth();

  const [loadingInvite, setLoadingInvite] = useState(true);
  const [inviteMeta, setInviteMeta] = useState<InviteMeta | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [isSubmitted, setIsSubmitted] = useState(false);

  // ── Validate Invite Token ──────────────────────────────────────────────────
  useEffect(() => {
    if (!token) {
      setLoadingInvite(false);
      return;
    }

    const validateToken = async () => {
      try {
        setLoadingInvite(true);
        const res = await fetch(`${API}/referencing/invite/validate?token=${encodeURIComponent(token)}`);
        const json = await res.json();
        if (json.valid) {
          setInviteMeta(json);
        } else {
          setInviteError(json.error || 'This invitation link is invalid or has expired.');
        }
      } catch {
        setInviteError('We could not check this invitation. Please check your connection and try again.');
      } finally {
        setLoadingInvite(false);
      }
    };

    validateToken();
  }, [token]);

  // ── Render: Loading ────────────────────────────────────────────────────────
  if (loadingInvite) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex flex-col items-center justify-center p-4">
        <Loader2 className="w-10 h-10 animate-spin text-[#136C9E] mb-4" />
        <h2 className="text-lg font-bold text-gray-800">Loading Referencing Invitation…</h2>
        <p className="text-sm text-gray-500 mt-1">Connecting to Proptii Referencing Hub</p>
      </div>
    );
  }

  // ── Render: Error / Expired ────────────────────────────────────────────────
  if (inviteError || !inviteMeta) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center p-4">
        <div className="bg-white rounded-3xl shadow-xl p-8 max-w-md w-full text-center border border-gray-100">
          <div className="w-16 h-16 bg-amber-50 rounded-2xl flex items-center justify-center mx-auto mb-4 text-amber-600">
            <AlertTriangle className="w-8 h-8" />
          </div>
          <h2 className="text-xl font-bold text-gray-900 mb-2">Invitation Unavailable</h2>
          <p className="text-sm text-gray-600 mb-6 leading-relaxed">
            {inviteError || 'This referencing link is invalid or has expired.'}
          </p>
          <div className="space-y-2">
            <button
              onClick={() => navigate('/')}
              className="w-full py-3 rounded-xl bg-[#136C9E] text-white font-bold text-sm hover:bg-[#0D4E73] transition-colors"
            >
              Go to Proptii Homepage
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── Render: Submission Success & Account Claiming Prompt ───────────────────
  if (isSubmitted) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] py-12 px-4 flex items-center justify-center">
        <div className="max-w-xl w-full bg-white rounded-3xl shadow-2xl overflow-hidden border border-gray-100">
          {/* Header Banner */}
          <div 
            className="p-8 text-white text-center"
            style={{ background: 'linear-gradient(135deg, #136C9E 0%, #0D4E73 100%)' }}
          >
            <div className="w-16 h-16 rounded-full bg-white/20 backdrop-blur-md flex items-center justify-center mx-auto mb-4">
              <CheckCircle2 className="w-10 h-10 text-white" />
            </div>
            <h1 className="text-2xl font-bold">Referencing Submitted!</h1>
            <p className="text-sm text-blue-100 mt-1">
              Sent directly to <strong>{inviteMeta.landlordName}</strong>
            </p>
          </div>

          <div className="p-8 space-y-6">
            {/* Delivery Confirmation Box */}
            <div className="bg-green-50 border border-green-200 rounded-2xl p-4 text-sm text-green-900 space-y-2">
              <div className="flex items-center gap-2 font-semibold">
                <Check className="w-4 h-4 text-green-600" />
                <span>Application delivered securely</span>
              </div>
              <p className="text-xs text-green-700 leading-relaxed">
                Your referencing documents and information have been delivered to {inviteMeta.landlordName}, and they have been emailed to let them know.
              </p>
            </div>

            {/* Account Creation Card - Proptii Referencing Passport */}
            <div className="bg-gradient-to-br from-blue-50/80 to-indigo-50/80 border border-blue-200/70 rounded-2xl p-6 text-center space-y-4">
              <div className="w-12 h-12 rounded-xl bg-[#136C9E] text-white flex items-center justify-center mx-auto shadow-md">
                <ShieldCheck className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-lg font-bold text-gray-900">Save Your Referencing Passport</h3>
                <p className="text-xs sm:text-sm text-gray-600 mt-1 max-w-md mx-auto">
                  Create a free Proptii account so you never have to fill out referencing or re-upload your documents again for future rental applications.
                </p>
              </div>

              <div className="text-left space-y-2 bg-white/80 rounded-xl p-3 text-xs text-gray-700">
                <div className="flex items-center gap-2">
                  <Check className="w-4 h-4 text-green-600 flex-shrink-0" />
                  <span>Manage and update your referencing details anytime</span>
                </div>
                <div className="flex items-center gap-2">
                  <Check className="w-4 h-4 text-green-600 flex-shrink-0" />
                  <span>Share with any landlord or agent in 1 click</span>
                </div>
                <div className="flex items-center gap-2">
                  <Check className="w-4 h-4 text-green-600 flex-shrink-0" />
                  <span>Track verification status and direct messages</span>
                </div>
              </div>

              {!isAuthenticated ? (
                <div className="space-y-3 pt-2">
                  <button
                    onClick={() => {
                      sessionStorage.setItem('redirectAfterLogin', '/dashboard/tenant-referencing');
                      login('google');
                    }}
                    className="w-full flex items-center justify-center gap-3 py-3.5 px-4 rounded-xl bg-white border border-gray-300 text-gray-800 font-bold text-sm hover:bg-gray-50 shadow-sm transition-all cursor-pointer"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24">
                      <path fill="#EA4335" d="M12 5c1.6 0 3 .6 4.1 1.7l3.1-3.1C17.3 1.8 14.8 1 12 1 7.5 1 3.7 3.6 1.9 7.3l3.7 2.9C6.5 7.3 9 5 12 5z" />
                      <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.8-2.4 3.7l3.7 2.9c2.2-2 3.7-5 3.7-8.8z" />
                      <path fill="#FBBC05" d="M5.6 14.8c-.2-.7-.4-1.5-.4-2.3s.2-1.6.4-2.3L1.9 7.3C.7 9.7 0 12.3 0 15.2s.7 5.5 1.9 7.9l3.7-2.9c0-.4 0-.8 0-1.4z" />
                      <path fill="#34A853" d="M12 23.5c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3 0-5.5-2.3-6.4-5.2L1.9 16.5C3.7 20.2 7.5 23.5 12 23.5z" />
                    </svg>
                    Continue with Google (1-Click)
                  </button>
                  <button
                    onClick={() => {
                      sessionStorage.setItem('redirectAfterLogin', '/dashboard/tenant-referencing');
                      login();
                    }}
                    className="w-full py-3 rounded-xl bg-[#136C9E] text-white font-bold text-sm hover:bg-[#0D4E73] shadow-md transition-colors"
                  >
                    Sign In / Create Account with Email
                  </button>
                </div>
              ) : (
                <div className="pt-2">
                  <button
                    onClick={() => navigate('/dashboard/tenant-referencing')}
                    className="w-full py-3.5 rounded-xl bg-[#136C9E] text-white font-bold text-sm hover:bg-[#0D4E73] shadow-md transition-colors"
                  >
                    Go to Tenant Dashboard
                  </button>
                </div>
              )}
            </div>

            <div className="text-center">
              <Link to="/" className="text-xs text-gray-400 hover:text-gray-600 transition-colors">
                Return to Proptii Home
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }


  // ── Render: Referencing Passport form (invite mode) ───────────────────────
  return (
    <div className="min-h-screen bg-[#F8FAFC] pb-8 font-sans">
      <header className="bg-white border-b border-gray-200 sticky top-0 z-30">
        <div className="max-w-5xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
          <Link to="/" className="flex items-center gap-2 min-w-0">
            <img src="/images/proptii-logo.png" alt="Proptii" className="h-7 w-auto" onError={(e: any) => { e.target.style.display = 'none'; }} />
          </Link>
          <div className="flex items-center gap-2 text-xs text-gray-600 min-w-0">
            <ShieldCheck className="w-4 h-4 text-[#136C9E] flex-shrink-0" />
            <span className="truncate">
              Requested by <strong>{inviteMeta.landlordName}</strong>. No account needed.
            </span>
          </div>
        </div>
      </header>

      <div className="px-2 sm:px-4 pt-4 sm:pt-6">
        <ReferencingModal
          isOpen
          onClose={() => undefined}
          mode="invite"
          inviteToken={token}
          inviteMeta={inviteMeta}
          onInviteSubmitted={() => {
            setIsSubmitted(true);
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
        />
      </div>
    </div>
  );
};

export default ReferencingInvitePage;
