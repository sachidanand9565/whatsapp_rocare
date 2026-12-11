'use client';
/**
 * Global WhatsApp softphone — mounted once in the root layout so a live call
 * SURVIVES navigation between sections (Inbox → Calls → Settings …).
 * Previously this lived inside the Inbox page; leaving the page unmounted the
 * WebRTC session and cut the call.
 *
 * Owns: SSE call events, incoming-call popup + ringtone, in-call bar,
 * WebRTC session, recording upload.
 *
 * Talks to pages via window CustomEvents:
 *   'wa:start-call'  (in)  detail {contactId?, name?, phone, workspaceId?} → place outbound call
 *   'wa:inbox-workspaces' (in) — combined inbox selection changed → re-subscribe to those projects
 *   'wa:open-chat'   (out) detail {contactId?, phone} — inbox listens & opens the chat
 *   'wa:call-state'  (out) detail {active: boolean}   — pages can disable their Call buttons
 */
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { apiFetch } from '@/hooks/useApi';
import { inWs, readInboxWorkspaceIds, workspaceName, INBOX_WS_EVENT } from '@/lib/inboxWorkspaces';
import { WhatsAppCallSession } from '@/lib/webrtcCall';
import { PhoneCall, PhoneMissed, Mic, MicOff, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';

interface IncomingCall {
  callId: string; contactId?: number; name: string; phone: string; startedAt: number; sdp?: string;
  workspaceId?: number;   // combined inbox: call kis project ki hai (undefined = current)
  project?: string;
}
interface ActiveCall {
  callId:    string;
  contactId?: number;
  workspaceId?: number;
  name:      string;
  phone:     string;
  direction: 'inbound' | 'outbound';
  phase:     'connecting' | 'ringing' | 'active' | 'ending';
  startedAt: number;        // when the call became active (for the timer)
}

// Ringtone via Web Audio (no asset needed): classic double-ring, repeats every 3s.
// Browsers block audio until the user has interacted with the page once —
// we still try; a muted ring is better than a crash.
function startRingtone(): () => void {
  let ctx: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  try {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx = new AC();
    const beep = (at: number, freq: number, dur: number) => {
      if (!ctx) return;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine'; osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.25, at + 0.02);
      gain.gain.setValueAtTime(0.25, at + dur - 0.04);
      gain.gain.linearRampToValueAtTime(0, at + dur);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at); osc.stop(at + dur);
    };
    const ring = () => {
      if (!ctx) return;
      const t = ctx.currentTime;
      beep(t, 880, 0.35); beep(t + 0.45, 880, 0.35);       // ring-ring
      beep(t + 0.0, 1320, 0.35); beep(t + 0.45, 1320, 0.35); // harmonic
    };
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    ring();
    timer = setInterval(ring, 3000);
  } catch { /* audio unsupported */ }
  return () => {
    if (timer) clearInterval(timer);
    try { ctx?.close(); } catch { /* ignore */ }
  };
}

function IncomingCallPopup({ call, ring, onDecline, onAnswer, onOpenChat, busy }: {
  call: IncomingCall; ring: boolean; onDecline: () => void; onAnswer: () => void; onOpenChat: () => void; busy: boolean;
}) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - call.startedAt) / 1000)), 1000);
    return () => clearInterval(t);
  }, [call.callId, call.startedAt]);
  // Several calls can ring at once — one ringtone is enough
  useEffect(() => {
    if (!ring) return;
    return startRingtone();
  }, [ring]);

  const initials = (call.name || call.phone || '?').replace(/[^\p{L}\p{N} ]/gu, '').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '#';

  return (
    <div>
      <div className="pointer-events-auto w-[340px] max-w-[calc(100vw-24px)] rounded-2xl shadow-2xl border border-emerald-700/40 overflow-hidden animate-[pulse_2s_ease-in-out_infinite]"
        style={{ background: 'linear-gradient(160deg,#064e3b 0%,#065f46 60%,#047857 100%)' }}>
        <div className="px-5 pt-5 pb-4 text-white">
          <p className="text-[11px] uppercase tracking-widest text-emerald-200 flex items-center gap-1.5">
            <PhoneCall size={12} className="animate-bounce" /> Incoming WhatsApp call
          </p>
          <div className="flex items-center gap-3 mt-3">
            <div className="w-14 h-14 rounded-full bg-white/15 flex items-center justify-center text-xl font-bold ring-4 ring-white/10">
              {initials}
            </div>
            <div className="min-w-0">
              <p className="font-semibold text-lg leading-tight truncate">{call.name || call.phone}</p>
              <p className="text-emerald-200 text-sm truncate">+{call.phone}</p>
              {call.project && <p className="text-emerald-100 text-xs font-medium truncate">{call.project}</p>}
              <p className="text-emerald-300/80 text-[11px] mt-0.5">Ringing… {elapsed}s</p>
            </div>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 px-4 pb-4">
          <button onClick={onDecline} disabled={busy}
            className="flex items-center justify-center gap-2 rounded-xl bg-red-500 hover:bg-red-600 disabled:opacity-60 text-white font-semibold py-2.5 transition-colors">
            <PhoneMissed size={16} /> Decline
          </button>
          <button onClick={onAnswer} disabled={busy || !call.sdp}
            title={call.sdp ? 'Answer in browser' : 'No media offer received for this call'}
            className="flex items-center justify-center gap-2 rounded-xl bg-emerald-400 hover:bg-emerald-300 disabled:opacity-60 disabled:cursor-not-allowed text-emerald-950 font-semibold py-2.5 transition-colors">
            {busy ? <Loader2 size={16} className="animate-spin" /> : <PhoneCall size={16} />} Answer
          </button>
        </div>
        <button onClick={onOpenChat}
          className="w-full text-center text-[11px] text-emerald-200 hover:text-white bg-black/15 py-2 transition-colors">
          Open chat →
        </button>
      </div>
    </div>
  );
}

// Floating in-call bar: caller, live timer, mute, hang up
function ActiveCallBar({ call, muted, recording, onToggleMute, onHangup }: {
  call: ActiveCall; muted: boolean; recording: boolean; onToggleMute: () => void; onHangup: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const secs = call.phase === 'active' ? Math.max(0, Math.floor((now - call.startedAt) / 1000)) : 0;
  const mm = String(Math.floor(secs / 60)).padStart(2, '0'), ss = String(secs % 60).padStart(2, '0');
  const label = call.phase === 'connecting' ? 'Connecting…'
    : call.phase === 'ringing' ? 'Ringing…'
    : call.phase === 'ending' ? 'Ending…'
    : `${mm}:${ss}`;
  return (
    <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[100] pointer-events-none">
      <div className="pointer-events-auto flex items-center gap-3 rounded-full shadow-2xl border border-emerald-700/40 pl-4 pr-2 py-2 text-white"
        style={{ background: 'linear-gradient(90deg,#064e3b,#065f46)' }}>
        <span className={`w-2.5 h-2.5 rounded-full ${call.phase === 'active' ? 'bg-emerald-300 animate-pulse' : 'bg-amber-300 animate-pulse'}`} />
        <div className="min-w-0 max-w-[220px]">
          <p className="text-sm font-semibold truncate leading-tight">{call.name || call.phone}</p>
          <p className="text-[11px] text-emerald-200 leading-tight flex items-center gap-1.5">
            {call.direction === 'outbound' ? 'Outgoing' : 'Incoming'} · {label}
            {recording && (
              <span className="inline-flex items-center gap-1 text-[10px] font-bold text-red-200" title="This call is being recorded">
                <span className="w-1.5 h-1.5 rounded-full bg-red-400 animate-pulse" /> REC
              </span>
            )}
          </p>
        </div>
        <button onClick={onToggleMute} title={muted ? 'Unmute' : 'Mute'}
          className={`ml-2 w-9 h-9 rounded-full flex items-center justify-center transition-colors ${muted ? 'bg-amber-400 text-emerald-950' : 'bg-white/15 hover:bg-white/25'}`}>
          {muted ? <MicOff size={15} /> : <Mic size={15} />}
        </button>
        <button onClick={onHangup} title="Hang up"
          className="w-9 h-9 rounded-full bg-red-500 hover:bg-red-600 flex items-center justify-center transition-colors">
          <PhoneMissed size={15} />
        </button>
      </div>
    </div>
  );
}

/** Register the SW and sync this browser's push subscription with the server.
 *  Requires Notification.permission === 'granted'. Shared with Settings → Calling. */
export async function ensurePushSubscription(): Promise<void> {
  await navigator.serviceWorker.register('/sw.js');
  // First-ever registration: the SW may still be installing — pushManager
  // .subscribe() needs an ACTIVE worker or it throws (common on mobile).
  const reg = await navigator.serviceWorker.ready;
  const keyRes = await apiFetch('/api/push/subscribe');
  const publicKey = keyRes.data?.public_key as string;
  if (!publicKey) throw new Error('Push not set up on the server');
  // base64url → Uint8Array (applicationServerKey format)
  const pad = '='.repeat((4 - (publicKey.length % 4)) % 4);
  const raw = atob((publicKey + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const appKey = new Uint8Array([...raw].map((c) => c.charCodeAt(0)));
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
  }
  await apiFetch('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }) });
}

/** Show the incoming-call notification LOCALLY (no server round-trip).
 *  Android pages can't use `new Notification()` — only the service worker
 *  can display one — so prefer the SW registration; fall back on desktop.
 *  Same tag as the server push → the OS shows ONE notification, not two. */
function showCallNotification(callId: string, body: string) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const opts = {
    body, tag: `call-${callId}`, renotify: true,
    vibrate: [200, 100, 200, 100, 200],
    requireInteraction: true,           // stay visible for the whole ring
    data: { url: '/inbox' },
  } as NotificationOptions;
  const viaSW = 'serviceWorker' in navigator
    ? navigator.serviceWorker.getRegistration().then((reg) => {
        if (!reg) throw new Error('no sw');
        return reg.showNotification('📞 Incoming WhatsApp call', opts);
      })
    : Promise.reject(new Error('no sw support'));
  viaSW.catch(() => {
    try {
      const n = new Notification('📞 Incoming WhatsApp call', opts);
      n.onclick = () => { window.focus(); n.close(); };
    } catch { /* Android page context — SW path was the only option */ }
  });
}

/** Close call notifications (ours or the server-pushed one — same SW registration). */
function closeCallNotification(callId?: string) {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.getRegistration()
    .then((reg) => reg?.getNotifications(callId ? { tag: `call-${callId}` } : undefined))
    .then((ns) => ns?.forEach((n) => { if ((n.tag || '').startsWith('call-')) n.close(); }))
    .catch(() => { /* ignore */ });
}

export default function CallManager() {
  const pathname = usePathname();
  const router   = useRouter();
  // Several customers can ring at once — each gets its own popup. An agent on a
  // call doesn't see them (rendered only when idle); everyone else does.
  const [incomingCalls, setIncomingCalls] = useState<IncomingCall[]>([]);
  const [busyCallId, setBusyCallId] = useState<string | null>(null);
  const [activeCall, setActiveCall] = useState<ActiveCall | null>(null);
  const [callMuted, setCallMuted]   = useState(false);
  const callSessionRef  = useRef<WhatsAppCallSession | null>(null);
  const activeCallRef   = useRef<ActiveCall | null>(null);
  const incomingCallsRef = useRef<IncomingCall[]>([]);
  const lastSdpRef      = useRef<string>('');   // our SDP answer, re-sent with 'accept'
  const recordCallsRef  = useRef(false);        // Settings → Calling → Record calls
  const settingsLoadedRef = useRef(false);

  useEffect(() => { activeCallRef.current = activeCall; }, [activeCall]);

  // The call's audio lives in this page — a refresh / tab close / full-page
  // navigation drops it, and nothing can carry it over. So: ask before leaving,
  // and if they leave anyway, hang up properly so the customer isn't left on a
  // silent line until it times out.
  const callLive = !!activeCall && activeCall.phase !== 'ending';
  useEffect(() => {
    if (!callLive) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    const hangUp = () => {
      const ac = activeCallRef.current;
      if (!ac?.callId) return;
      const token = localStorage.getItem('token');
      fetch('/api/calling/action', {
        method: 'POST',
        keepalive: true,   // survives the page going away
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(ac.workspaceId ? { 'x-workspace-id': String(ac.workspaceId) } : {}),
        },
        body: JSON.stringify({ call_id: ac.callId, action: 'terminate' }),
      }).catch(() => {});
    };
    window.addEventListener('beforeunload', warn);
    window.addEventListener('pagehide', hangUp);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('pagehide', hangUp);
    };
  }, [callLive]);
  useEffect(() => { incomingCallsRef.current = incomingCalls; }, [incomingCalls]);
  const busyCallIdRef = useRef<string | null>(null);
  const pushWsRef     = useRef<Map<number, number>>(new Map());   // project → watch until (ms)
  useEffect(() => { busyCallIdRef.current = busyCallId; }, [busyCallId]);

  function addIncomingCall(call: IncomingCall) {
    setIncomingCalls(prev => prev.some((c) => c.callId === call.callId) ? prev : [...prev, call]);
  }
  /** callId omitted = clear every ringing popup */
  function removeIncomingCall(callId?: string) {
    setIncomingCalls(prev => callId ? prev.filter((c) => c.callId !== callId) : []);
  }

  // Let pages disable their Call buttons while a call is live
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('wa:call-state', { detail: { active: !!activeCall } }));
  }, [activeCall]);

  // ── Web Push: if this device already granted notifications, keep its
  // subscription registered so incoming calls ring even with the tab closed.
  // (First-time enabling is a button in Settings → Calling — permission
  // prompts need a user gesture, especially on mobile.)
  const pushSyncedRef = useRef(false);
  // Mobile nudge: agents on phones rarely open Settings — surface an
  // "enable call alerts" banner right where they are.
  const [pushBanner, setPushBanner] = useState<'enable' | 'ios-a2hs' | null>(null);
  const [bannerBusy, setBannerBusy] = useState(false);
  useEffect(() => {
    // Decide whether to nudge this device (mobile-first, but harmless on desktop)
    try {
      if (!localStorage.getItem('token')) { setPushBanner(null); return; }
      if (Number(localStorage.getItem('pushBannerDismissed') || 0) > Date.now() - 7 * 86400_000) return;
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
      const standalone = window.matchMedia('(display-mode: standalone)').matches
        || (navigator as Navigator & { standalone?: boolean }).standalone === true;
      if (isIOS && !standalone && !('PushManager' in window)) {
        setPushBanner('ios-a2hs');           // Safari tab can't push — needs Add to Home Screen
      } else if ('serviceWorker' in navigator && 'PushManager' in window
                 && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        setPushBanner('enable');
      }
    } catch { /* private mode etc. */ }
  }, [pathname]);

  function dismissPushBanner() {
    setPushBanner(null);
    try { localStorage.setItem('pushBannerDismissed', String(Date.now())); } catch { /* ignore */ }
  }
  async function enablePushFromBanner() {
    setBannerBusy(true);
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { toast.error('Notifications blocked — allow them in browser settings'); dismissPushBanner(); return; }
      await ensurePushSubscription();
      toast.success('This device will now ring for incoming calls 🎉');
      setPushBanner(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not enable', { duration: 7000 });
    } finally { setBannerBusy(false); }
  }

  useEffect(() => {
    if (pushSyncedRef.current) return;
    if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (!localStorage.getItem('token')) return;
    pushSyncedRef.current = true;
    ensurePushSubscription().catch(() => { pushSyncedRef.current = false; });
  }, [pathname]);

  // ── Wake Lock: keep the phone screen on during a live call so mobile
  // browsers don't throttle the WebRTC audio.
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  useEffect(() => {
    const live = activeCall && activeCall.phase !== 'ending';
    async function acquire() {
      try {
        const nav = navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } };
        if (!nav.wakeLock) return;
        wakeLockRef.current = await nav.wakeLock.request('screen');
      } catch { /* unsupported / low battery — fine */ }
    }
    function onVisible() {
      // The lock is auto-released when the tab hides; re-grab it on return
      if (document.visibilityState === 'visible' && activeCallRef.current) acquire();
    }
    if (live) {
      acquire();
      document.addEventListener('visibilitychange', onVisible);
    }
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      wakeLockRef.current?.release().catch(() => {});
      wakeLockRef.current = null;
    };
  }, [activeCall?.phase === 'active' || activeCall?.phase === 'connecting' || activeCall?.phase === 'ringing']);

  // ── SSE: call events only (messages are handled by the pages) ──
  // Connect once a token exists; re-check on every navigation (e.g. right
  // after login) without tearing down an existing connection.
  const esRef        = useRef<EventSource | null>(null);
  const retryRef     = useRef<ReturnType<typeof setTimeout> | null>(null);
  const destroyedRef = useRef(false);
  const connectRef   = useRef<(() => void) | null>(null);

  useEffect(() => {
    // Strict-mode dev remounts run cleanup then re-run this effect — reset the
    // destroyed flag or the connection would never come back (no popup, no ring).
    destroyedRef.current = false;
    if (esRef.current && esRef.current.readyState !== EventSource.CLOSED) return;
    esRef.current = null;
    const token = typeof window !== 'undefined' ? localStorage.getItem('token') : null;
    if (!token) return;

    // First connect only — also load the record-calls pref once
    if (!settingsLoadedRef.current) {
      settingsLoadedRef.current = true;
      loadRecordPref();
    }

    function connect() {
      if (destroyedRef.current) return;
      const t = localStorage.getItem('token');
      if (!t) return;
      const wsIds = readInboxWorkspaceIds();
      const es = new EventSource(`/api/events?token=${encodeURIComponent(t)}${wsIds.length ? `&workspaces=${wsIds.join(',')}` : ''}`);
      esRef.current = es;

      es.onmessage = (e) => {
        try {
          const data = JSON.parse(e.data) as {
            type?: string; contactId?: number; workspaceId?: number;
            callerName?: string; callerPhone?: string;
            callId?: string; sdp?: string; agentName?: string;
          };

          if (data.type === 'incoming_call' && data.callId) {
            // Kept even while this agent is on a call: hidden until they hang up,
            // so a call still ringing then pops; free agents see it right away.
            const combined = wsIds.length > 0 && !!data.workspaceId;
            addIncomingCall({
              callId:    data.callId,
              contactId: data.contactId,
              name:      data.callerName || '',
              phone:     data.callerPhone || '',
              startedAt: Date.now(),
              sdp:       data.sdp,
              workspaceId: combined ? data.workspaceId : undefined,
              project:     combined ? workspaceName(data.workspaceId!) : undefined,
            });
            // Local notification — instant even when the server push is being
            // throttled by the phone's battery saver (tab alive = we can show it)
            if (!activeCallRef.current) {
              showCallNotification(data.callId, `${data.callerName || data.callerPhone || ''} is calling — tap to answer`);
            }
          } else if (data.type === 'call_answer' && data.callId && data.sdp) {
            // Outbound call: customer picked up — finish WebRTC with their answer
            const ac = activeCallRef.current;
            if (ac && ac.callId === data.callId && callSessionRef.current) {
              callSessionRef.current.applyAnswer(data.sdp)
                .then(() => setActiveCall(prev => prev ? { ...prev, phase: 'connecting' } : prev))
                .catch((err) => { toast.error('Could not connect audio: ' + (err?.message || err)); endActiveCall(true); });
            }
          } else if (data.type === 'call_taken' && data.callId) {
            // Someone answered — take this call's popup off every other panel
            closeCallNotification(data.callId);
            if (incomingCallsRef.current.some((c) => c.callId === data.callId)) {
              removeIncomingCall(data.callId);
              if (!activeCallRef.current) toast(`Call answered by ${data.agentName || 'another agent'}`, { icon: '📞' });
            }
          } else if (data.type === 'call_ended') {
            // Customer hung up / rang out / declined — dismiss popup and tear down any live session
            closeCallNotification(data.callId);
            removeIncomingCall(data.callId);
            const ac = activeCallRef.current;
            if (ac && (!data.callId || ac.callId === data.callId)) endActiveCall(false);
          }
        } catch { /* bad payload */ }
      };

      es.onerror = () => {
        es.close();
        if (esRef.current === es) esRef.current = null;
        if (!destroyedRef.current) {
          if (retryRef.current) clearTimeout(retryRef.current);
          retryRef.current = setTimeout(connect, 4000);
        }
      };
    }
    connectRef.current = connect;
    connect();
    checkRingingRef.current();   // fresh panel: pick up a ring already in progress
    // No per-navigation cleanup — the connection must outlive route changes.
  }, [pathname]);

  // Record-calls pref har project ka apna — call shuru hote waqt uske project se lo
  function loadRecordPref(workspaceId?: number) {
    apiFetch('/api/calling/settings', inWs(workspaceId))
      .then((r) => { recordCallsRef.current = !!r.data?.record_calls && !!r.data?.recording_storage_ready; })
      .catch(() => {});
  }

  // Ask the server which calls are ringing right now — every selected project in
  // one request. Covers a panel opened AFTER the ring started (push-notification
  // tap, fresh tab) and, polled every few seconds, a call whose live event went
  // to another server instance (Vercel) — two calls at once must both pop up.
  async function checkRinging() {
    if (!localStorage.getItem('token')) return;
    const wsIds = readInboxWorkspaceIds();
    // A call alert tapped for a project this panel isn't showing — ask for it too
    const now = Date.now();
    pushWsRef.current.forEach((until, id) => { if (until < now) pushWsRef.current.delete(id); });
    const currentWs = Number(localStorage.getItem('workspaceId')) || 0;
    const extra = Array.from(pushWsRef.current.keys()).filter((id) => !wsIds.includes(id) && id !== currentWs);
    const ask = extra.length ? Array.from(new Set([...(wsIds.length ? wsIds : [currentWs]), ...extra])) : wsIds;
    const tagWs = (id?: number) => (id && (wsIds.length > 0 || extra.includes(id)) ? id : undefined);
    try {
      const r = await apiFetch('/api/calling/ringing' + (ask.length ? `?workspaces=${ask.join(',')}` : ''));
      // `calls` = every ringing call; older servers only send `ringing`
      const rings = (r.data?.calls ?? (r.data?.ringing ? [r.data.ringing] : [])) as {
        call_id: string; workspace_id?: number; contact_id: number | null; caller_name: string;
        caller_phone: string; sdp: string | null; started_at: number;
      }[];
      rings.forEach((ring) => addIncomingCall({
        callId:    ring.call_id,
        contactId: ring.contact_id ?? undefined,
        name:      ring.caller_name || '',
        phone:     ring.caller_phone || '',
        startedAt: ring.started_at || Date.now(),
        sdp:       ring.sdp || undefined,
        workspaceId: tagWs(ring.workspace_id),
        project:     tagWs(ring.workspace_id) ? workspaceName(ring.workspace_id!) : undefined,
      }));
      // Shared list (same on every instance): a popup whose call is gone from it
      // was answered elsewhere or ended — drop it even if that event never
      // reached us. A few seconds' grace for a ring that just arrived.
      if (r.data?.shared) {
        const ringing = new Set(rings.map((ring) => ring.call_id));
        incomingCallsRef.current
          .filter((c) => !ringing.has(c.callId) && c.callId !== busyCallIdRef.current && Date.now() - c.startedAt > 5_000)
          .forEach((c) => { removeIncomingCall(c.callId); closeCallNotification(c.callId); });
      }
    } catch { /* transient */ }
  }
  const checkRingingRef = useRef(checkRinging);
  checkRingingRef.current = checkRinging;

  // Tapped call alert: /inbox?callWs=<project> (fresh tab) or a message from the
  // service worker (tab already open). That project may not be the one this
  // panel shows — watch its ringing calls for the length of a ring.
  useEffect(() => {
    function watchWs(url: string | null | undefined) {
      try {
        const id = Number(new URL(url || '', window.location.origin).searchParams.get('callWs')) || 0;
        if (!id) return;
        pushWsRef.current.set(id, Date.now() + 90_000);
        checkRingingRef.current();
      } catch { /* bad url */ }
    }
    watchWs(window.location.href);
    const onMsg = (e: MessageEvent) => { if (e.data?.type === 'call-push') watchWs(e.data.url); };
    navigator.serviceWorker?.addEventListener('message', onMsg);
    return () => navigator.serviceWorker?.removeEventListener('message', onMsg);
  }, []);

  // Poll as a safety net for live events that never reach this panel
  useEffect(() => {
    const t = setInterval(() => checkRingingRef.current(), 4_000);
    return () => clearInterval(t);
  }, []);

  // Mobile browsers kill background SSE connections. The moment the tab is
  // visible again, reconnect immediately instead of waiting for the retry
  // timer — so the ringing popup appears as soon as the agent opens the browser.
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState !== 'visible') return;
      const es = esRef.current;
      if (!es || es.readyState === EventSource.CLOSED) {
        esRef.current = null;
        connectRef.current?.();
      }
      // Even if SSE survived, the ring may have arrived while suspended
      checkRingingRef.current();
    }
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
    };
  }, []);

  useEffect(() => {
    function onInboxWorkspaces() {
      if (retryRef.current) clearTimeout(retryRef.current);
      esRef.current?.close();
      esRef.current = null;
      connectRef.current?.();
    }
    window.addEventListener(INBOX_WS_EVENT, onInboxWorkspaces);
    return () => window.removeEventListener(INBOX_WS_EVENT, onInboxWorkspaces);
  }, []);

  useEffect(() => () => {
    destroyedRef.current = true;
    if (retryRef.current) clearTimeout(retryRef.current);
    esRef.current?.close();
    esRef.current = null;
    callSessionRef.current?.close();
  }, []);

  // ── Softphone: answer / call / hang up ─────────────────────
  async function declineIncomingCall(call: IncomingCall) {
    setBusyCallId(call.callId);
    try {
      await apiFetch('/api/calling/action', inWs(call.workspaceId, { method: 'POST', body: JSON.stringify({ call_id: call.callId, action: 'reject' }) }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not decline');
    } finally {
      setBusyCallId(null);
      removeIncomingCall(call.callId);
      closeCallNotification(call.callId);
    }
  }

  // Answer: mic → SDP answer (ICE complete) → pre_accept → (WebRTC connected) → accept
  async function answerIncomingCall(call: IncomingCall) {
    if (!call.sdp) return;
    if (activeCallRef.current) { toast.error('Already on a call'); return; }
    setBusyCallId(call.callId);
    loadRecordPref(call.workspaceId);
    const session = new WhatsAppCallSession({
      onConnected: () => {
        // Media path is up → tell Meta to start the call
        apiFetch('/api/calling/action', inWs(call.workspaceId, {
          method: 'POST',
          body: JSON.stringify({ call_id: call.callId, action: 'accept', sdp: lastSdpRef.current }),
        })).then(() => {
          setActiveCall(prev => prev ? { ...prev, phase: 'active', startedAt: Date.now() } : prev);
          if (recordCallsRef.current) callSessionRef.current?.startRecording();
        }).catch((err) => { toast.error('Accept failed: ' + (err?.message || err)); endActiveCall(true); });
      },
      onDisconnected: (reason) => {
        if (reason === 'failed') { toast.error('Call connection failed'); endActiveCall(true); }
        // 'disconnected' can be transient — the terminate webhook will clean up
      },
    });
    callSessionRef.current = session;
    try {
      const sdpAnswer = await session.answerOffer(call.sdp);
      lastSdpRef.current = sdpAnswer;
      removeIncomingCall(call.callId);
      closeCallNotification(call.callId);
      setActiveCall({
        callId: call.callId, contactId: call.contactId, workspaceId: call.workspaceId, name: call.name, phone: call.phone,
        direction: 'inbound', phase: 'connecting', startedAt: Date.now(),
      });
      setCallMuted(false);
      await apiFetch('/api/calling/action', inWs(call.workspaceId, {
        method: 'POST',
        body: JSON.stringify({ call_id: call.callId, action: 'pre_accept', sdp: sdpAnswer }),
      }));
      // 'accept' fires from onConnected once ICE/DTLS is up
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(/NotAllowed|Permission|denied/i.test(msg) ? 'Microphone permission denied — allow mic access to answer calls' : `Could not answer: ${msg}`);
      session.close();
      callSessionRef.current = null;
      setActiveCall(null);
      removeIncomingCall(call.callId);
    } finally {
      setBusyCallId(null);
    }
  }

  // Outbound: mic → SDP offer (ICE complete) → action=connect → wait for call_answer SSE
  async function startOutboundCall(contact: { contactId?: number; name?: string; phone: string; workspaceId?: number }) {
    if (activeCallRef.current) { toast.error('Already on a call'); return; }
    loadRecordPref(contact.workspaceId);
    const session = new WhatsAppCallSession({
      onConnected: () => {
        setActiveCall(prev => prev ? { ...prev, phase: 'active', startedAt: Date.now() } : prev);
        if (recordCallsRef.current) callSessionRef.current?.startRecording();
      },
      onDisconnected: (reason) => { if (reason === 'failed') { toast.error('Call connection failed'); endActiveCall(true); } },
    });
    callSessionRef.current = session;
    setActiveCall({
      callId: '', contactId: contact.contactId, workspaceId: contact.workspaceId, name: contact.name || contact.phone, phone: contact.phone,
      direction: 'outbound', phase: 'ringing', startedAt: Date.now(),
    });
    setCallMuted(false);
    try {
      const sdpOffer = await session.createOffer();
      const r = await apiFetch('/api/calling/action', inWs(contact.workspaceId, {
        method: 'POST',
        body: JSON.stringify({ action: 'connect', to: contact.phone, sdp: sdpOffer }),
      }));
      const callId = r.data?.call_id as string;
      if (!callId) throw new Error('No call id from Meta');
      setActiveCall(prev => prev ? { ...prev, callId } : prev);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(/NotAllowed|Permission denied/i.test(msg) ? 'Microphone permission denied' : msg, { duration: 7000 });
      session.close();
      callSessionRef.current = null;
      setActiveCall(null);
    }
  }

  // Hang up / clean up. sendTerminate=true tells Meta to end it (agent pressed hang up
  // or a local failure); false when Meta already told us the call ended.
  function endActiveCall(sendTerminate: boolean) {
    const ac = activeCallRef.current;
    if (ac && sendTerminate && ac.callId) {
      setActiveCall(prev => prev ? { ...prev, phase: 'ending' } : prev);
      apiFetch('/api/calling/action', inWs(ac.workspaceId, { method: 'POST', body: JSON.stringify({ call_id: ac.callId, action: 'terminate' }) }))
        .catch(() => {});
    }
    const session = callSessionRef.current;
    callSessionRef.current = null;
    setActiveCall(null);
    setCallMuted(false);
    if (!session) return;
    // Finish the recording (if any) and upload it in the background, then close
    const callId = ac?.callId || '';
    session.stopRecording()
      .then((rec) => {
        if (!rec || !callId) return;
        const fd = new FormData();
        fd.append('call_id', callId);
        fd.append('seconds', String(rec.seconds));
        fd.append('file', rec.blob, `call_${callId}.webm`);
        // raw fetch: apiFetch forces a JSON content-type which breaks multipart
        const token = localStorage.getItem('token');
        return fetch('/api/calling/recording', inWs(ac?.workspaceId, {
          method: 'POST', body: fd,
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        }))
          .then(async (res) => {
            if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || `HTTP ${res.status}`); }
            toast.success('Call recording saved', { duration: 2500 });
          })
          .catch((err) => toast.error('Recording upload failed: ' + (err?.message || err), { duration: 6000 }));
      })
      .catch(() => {})
      .finally(() => session.close());
  }

  function toggleCallMute() {
    const next = !callMuted;
    callSessionRef.current?.setMuted(next);
    setCallMuted(next);
  }

  function openIncomingCallChat(call: IncomingCall) {
    if (window.location.pathname.startsWith('/inbox')) {
      // Inbox is mounted — let it select the contact in place
      window.dispatchEvent(new CustomEvent('wa:open-chat', { detail: { contactId: call.contactId, phone: call.phone } }));
    } else {
      // Client-side navigation — a full page load would drop a live call
      router.push(call.contactId
        ? `/inbox?contact=${call.contactId}${call.workspaceId ? `&ws=${call.workspaceId}` : ''}`
        : '/inbox');
    }
  }

  // Pages ask us to place a call (e.g. inbox chat header "Call now")
  useEffect(() => {
    function onStartCall(e: Event) {
      const d = (e as CustomEvent).detail as { contactId?: number; name?: string; phone?: string; workspaceId?: number } | undefined;
      if (d?.phone) startOutboundCall({ contactId: d.contactId, name: d.name, phone: d.phone, workspaceId: d.workspaceId });
    }
    window.addEventListener('wa:start-call', onStartCall);
    return () => window.removeEventListener('wa:start-call', onStartCall);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ring-out safety: dismiss popups nobody touched (Meta rings ~60–90s)
  useEffect(() => {
    if (incomingCalls.length === 0) return;
    const t = setInterval(() => {
      setIncomingCalls(prev => {
        const next = prev.filter((c) => Date.now() - c.startedAt < 90_000);
        return next.length === prev.length ? prev : next;
      });
    }, 5_000);
    return () => clearInterval(t);
  }, [incomingCalls.length]);

  return (<>
    {pushBanner && (
      <div className="fixed bottom-3 left-1/2 -translate-x-1/2 z-[95] w-[min(560px,calc(100vw-16px))]">
        <div className="flex items-center gap-3 rounded-2xl shadow-2xl border border-emerald-700/40 px-4 py-3 text-white"
          style={{ background: 'linear-gradient(90deg,#064e3b,#065f46)' }}>
          <span className="text-xl flex-shrink-0">🔔</span>
          {pushBanner === 'enable' ? (<>
            <p className="text-xs flex-1 leading-snug">
              Get <b>call alerts on this device</b> — rings even when the browser is closed or the phone is locked.
            </p>
            <button onClick={enablePushFromBanner} disabled={bannerBusy}
              className="flex-shrink-0 rounded-xl bg-emerald-400 hover:bg-emerald-300 disabled:opacity-60 text-emerald-950 text-xs font-bold px-3 py-2 transition-colors">
              {bannerBusy ? <Loader2 size={14} className="animate-spin" /> : 'Enable'}
            </button>
          </>) : (<>
            <p className="text-xs flex-1 leading-snug">
              iPhone par call alerts ke liye: <b>Share&nbsp;→ Add to Home Screen</b>, phir wahan se panel kholo.
            </p>
          </>)}
          <button onClick={dismissPushBanner} title="Dismiss"
            className="flex-shrink-0 text-emerald-200 hover:text-white text-lg leading-none px-1">×</button>
        </div>
      </div>
    )}
    {incomingCalls.length > 0 && !activeCall && (
      <div className="fixed inset-0 z-[100] flex flex-col items-center gap-3 pt-16 pb-4 pointer-events-none overflow-y-auto">
        {incomingCalls.slice(0, 3).map((call, i) => (
          <IncomingCallPopup key={call.callId} call={call} ring={i === 0} busy={!!busyCallId}
            onDecline={() => declineIncomingCall(call)} onAnswer={() => answerIncomingCall(call)}
            onOpenChat={() => openIncomingCallChat(call)} />
        ))}
        {incomingCalls.length > 3 && (
          <p className="pointer-events-auto rounded-full bg-emerald-900/90 text-white text-xs font-semibold px-3 py-1.5 shadow-lg">
            +{incomingCalls.length - 3} more calls ringing
          </p>
        )}
      </div>
    )}
    {activeCall && (
      <ActiveCallBar call={activeCall} muted={callMuted}
        recording={activeCall.phase === 'active' && recordCallsRef.current}
        onToggleMute={toggleCallMute} onHangup={() => endActiveCall(true)} />
    )}
  </>);
}
