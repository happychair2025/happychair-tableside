import { useEffect, useState, useRef, useCallback } from 'react'
import { supabase } from './lib/supabase'
import type {
  Venue,
  Asset,
  SentimentScore,
} from './types'
import {
  type GuestRequest,
  type ServerRequestState,
  requestStage,
  requestLabel,
  isOpen,
  blocksNewTap,
  applyServerState,
} from './lib/requestStatus'

/**
 * Upper bound on a guest write. fetch has no default timeout and supabase-js sets none, so a
 * half-open connection never settles — the guest would read "Sending…" forever and could not
 * retry. Past this bound the request is aborted and reported as NOT CONFIRMED (it may or may
 * not have landed; the guest is told only that we could not confirm it, and may retry).
 */
const SEND_TIMEOUT_MS = 10000
type WriteResult = { data: unknown; error: unknown }
async function bounded(make: (signal: AbortSignal) => PromiseLike<WriteResult>): Promise<WriteResult> {
  const ctl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // The timer only aborts and reports a failure; it can never produce a success.
  const timeout = new Promise<WriteResult>(resolve => {
    timer = setTimeout(() => { ctl.abort(); resolve({ data: null, error: { code: 'TIMEOUT', message: 'timed out' } }) }, SEND_TIMEOUT_MS)
  })
  try {
    return await Promise.race([Promise.resolve(make(ctl.signal)), timeout])
  } catch (e) {
    return { data: null, error: e ?? { code: 'ABORTED' } }
  } finally {
    clearTimeout(timer)
  }
}

// ══════════════════════════════════════════════════════════════
// ALLERGEN DATABASE
// ══════════════════════════════════════════════════════════════
const ALLERGEN_DB = [
  {n:'Milk',c:'Major 9'},{n:'Eggs',c:'Major 9'},{n:'Fish',c:'Major 9'},{n:'Shellfish',c:'Major 9'},
  {n:'Tree Nuts',c:'Major 9'},{n:'Peanuts',c:'Major 9'},{n:'Wheat',c:'Major 9'},{n:'Soy',c:'Major 9'},
  {n:'Sesame',c:'Major 9'},{n:'Salmon',c:'Fish'},{n:'Tuna',c:'Fish'},{n:'Cod',c:'Fish'},
  {n:'Shrimp',c:'Shellfish'},{n:'Crab',c:'Shellfish'},{n:'Lobster',c:'Shellfish'},{n:'Clams',c:'Shellfish'},
  {n:'Almonds',c:'Tree Nut'},{n:'Cashews',c:'Tree Nut'},{n:'Walnuts',c:'Tree Nut'},
  {n:'Pecans',c:'Tree Nut'},{n:'Pistachios',c:'Tree Nut'},{n:'Hazelnuts',c:'Tree Nut'},
  {n:'Butter',c:'Dairy'},{n:'Cream',c:'Dairy'},{n:'Cheese',c:'Dairy'},{n:'Yogurt',c:'Dairy'},
  {n:'Whey',c:'Dairy'},{n:'Casein',c:'Dairy'},{n:'Gluten',c:'Grain'},{n:'Barley',c:'Grain'},
  {n:'Rye',c:'Grain'},{n:'Oats',c:'Grain'},{n:'Corn',c:'Grain'},{n:'Mustard',c:'Spice'},
  {n:'Celery',c:'Vegetable'},{n:'Garlic',c:'Vegetable'},{n:'Onion',c:'Vegetable'},
  {n:'Tomato',c:'Vegetable'},{n:'Mushroom',c:'Vegetable'},{n:'Soy Sauce',c:'Sauce'},
  {n:'Fish Sauce',c:'Sauce'},{n:'Sulfites',c:'Additive'},{n:'MSG',c:'Additive'},
  {n:'Gelatin',c:'Meat'},{n:'Honey',c:'Other'},{n:'Alcohol',c:'Other'},
];
const PRESETS = ['Milk','Eggs','Fish','Shellfish','Tree Nuts','Peanuts','Wheat','Soy','Sesame'];
type AllergyStep = 'rehearsal' | 'name' | 'allergens' | 'severity' | 'cross' | 'note' | 'review'

/**
 * Identifies the exact disclosure text a guest accepted, stored on the declaration.
 *
 * A version, not a boolean: "they accepted" is worth little later, "they accepted THIS text"
 * can be answered. Bumped whenever a word of the disclosure below changes — an unchanged
 * identifier over changed text is worse than no identifier at all.
 *
 * "provisional" is load-bearing. This wording is for the controlled rehearsal and has not
 * been through counsel; it deliberately makes no statement about how information is handled,
 * because no guest-facing Privacy Policy or Terms exists to make one against. When approved
 * copy lands this string changes, and every declaration accepted under the provisional text
 * stays identifiable as exactly that rather than being mistaken for the approved one.
 */
const DISCLOSURE_VERSION = 'guest-allergy-share-2026-09-24-provisional'

/**
 * The four stored severity values are unchanged — only the words a guest reads.
 *
 * `tone` is a ROLE, not a colour: 'plain' carries no hue at all, because the two lower
 * levels are not warnings and dressing them as warnings is untrue. Words carry the meaning
 * on every level; colour only reinforces the top two, and nothing here is identifiable by
 * colour alone.
 */
const SEV = [
  {v:'unsure',      l:"I'm not sure",     d:"I don’t know how serious my reaction may be.", tone:'plain'},
  {v:'discomfort',  l:'Mild reaction',    d:'Uncomfortable, but not life-threatening.',     tone:'plain'},
  {v:'severe',      l:'Severe reaction',  d:'I can have a serious reaction.',               tone:'caution'},
  {v:'anaphylaxis', l:'Anaphylaxis',      d:'Life-threatening.',                            tone:'critical'},
];
// Ascending risk order, derived from SEV so the two can never drift apart.
// A declaration carries ONE severity, but the guest sets a risk PER allergen — the
// row must therefore carry the highest risk declared, not the first one entered.
const SEV_RANK: Record<string, number> = SEV.reduce(
  (acc, s, i) => { acc[s.v] = i; return acc },
  {} as Record<string, number>
);
// Highest-risk value among the declared allergens. Returns null when the list is
// empty or every risk is unrecognised — callers must treat null as "do not submit"
// rather than substituting a default, because no safe default exists for severity.
// Are two declarations the same statement? Used to tell an IDENTICAL retry (adopt the
// committed row) from a CHANGED retry (extend the chain). Allergen order is not meaning,
// so it is normalised out; notes null and '' are the same absence of a note.
function sameDeclaration(
  a: {allergens?: string[]|null, severity?: string|null, cross_contact?: boolean|null, notes?: string|null},
  b: {allergens: string[], severity: string, cross_contact: boolean, notes: string}
): boolean {
  const norm = (x?: string[]|null) => (x ?? []).map(v => String(v).trim().toLowerCase()).sort().join('\u0000')
  return norm(a.allergens) === norm(b.allergens)
    && (a.severity ?? '') === b.severity
    && !!a.cross_contact === b.cross_contact
    && ((a.notes ?? '').trim()) === b.notes.trim()
}

function maxSeverity(risks: string[]): string | null {
  let best: string | null = null;
  for (const r of risks) {
    if (!(r in SEV_RANK)) continue;
    if (best === null || SEV_RANK[r] > SEV_RANK[best]) best = r;
  }
  return best;
}

// ══════════════════════════════════════════════════════════════
// SVG COMPONENTS
// ══════════════════════════════════════════════════════════════
const Face = ({type,size}:{type:'ok'|'warn'|'danger',size:number}) => {
  const c = {ok:'#10b981',warn:'#f59e0b',danger:'#ef4444'}[type];
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10"/>
      {type==='ok' && <path d="M8 14s1.5 2 4 2 4-2 4-2"/>}
      {type==='warn' && <line x1="8" y1="15" x2="16" y2="15"/>}
      {type==='danger' && <path d="M16 16s-1.5-2-4-2-4 2-4 2"/>}
      <line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/>
    </svg>
  );
};

/**
 * MEDICAL EMERGENCY — reachable from every AllergyShield state.
 *
 * A guest having a reaction must never have to navigate backwards out of a form to find
 * help. Deliberately compact: it lives in the header that is already there, so it costs no
 * vertical space and does not compete with the question being asked.
 *
 * It does NOT alert anyone by itself. It opens the existing emergency screen, whose
 * press-and-hold is what actually summons staff — so a mis-tap while navigating cannot
 * raise a false alarm. Behaviour and semantics are the existing ones, unchanged.
 *
 * Not to be confused with declaring Anaphylaxis: that describes an allergy, this says
 * something is happening now.
 */
const EmergencyButton = ({onOpen}:{onOpen:()=>void}) => (
  <button className="emg" onClick={onOpen} aria-label="Medical Emergency" title="Medical Emergency">
    <span className="emg-i" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
        <path d="M12 5v14M5 12h14"/>
      </svg>
    </span>
    {/* The word carries it, so nothing here depends on the colour. */}
    <span className="emg-t">Emergency</span>
  </button>
)

/**
 * The single Passport entry point. One definition, used by every post-submit state, because
 * two different Passport pitches on two adjacent screens is how the copy drifts apart.
 *
 * Quiet by construction: what just happened is the guest telling this venue, and that is the
 * primary thing on the screen. This is a link, not an offer — it stores nothing, collects
 * nothing, and does not imply a profile exists.
 */
const PassportCard = ({onOpen}:{onOpen:()=>void}) => (
  <div className="psp">
    <div className="psp-t">Happy Chair Passport</div>
    <div className="psp-l">Don&rsquo;t enter this again next time.</div>
    <div className="psp-b">
      Save your allergies and review them before sharing at any participating Happy Chair venue.
    </div>
    <button className="psp-cta" onClick={onOpen}>
      Learn about Passport <span aria-hidden="true">→</span>
    </button>
  </div>
)

const ShieldIcon = ({size=20,color='#f59e0b'}:{size?:number,color?:string}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
  </svg>
);

const CloseX = ({onClick, label='Close'}:{onClick:()=>void, label?:string}) => (
  <button type="button" className="close-x" onClick={onClick} aria-label={label}>
    <svg viewBox="0 0 24 24" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
    </svg>
  </button>
);

const HandIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2"/><path d="M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2"/>
    <path d="M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8"/>
    <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>
  </svg>
);

// Service button icons
const SvcIcons: Record<string, JSX.Element> = {
  ck: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>,
  wa: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>,
  be: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>,
  cl: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8h1a4 4 0 0 1 0 8h-1"/><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"/></svg>,
};

// ══════════════════════════════════════════════════════════════
// APP
// ══════════════════════════════════════════════════════════════
type Screen = 'loading'|'error'|'main'|'happy'|'okay'|'sad'|'allergy'|'alwait'|'urgent'

function App() {
  // ── CORE STATE ──
  const [screen, setScreen] = useState<Screen>('loading')
  const [venue, setVenue] = useState<Venue | null>(null)
  const [asset, setAsset] = useState<Asset | null>(null)
  const [errorMessage, setErrorMessage] = useState('')
  const [submitError, setSubmitError] = useState('')
  // Snapshot of what was ACTUALLY accepted by the database, captured at the moment the
  // INSERT succeeds. The receipt screen echoes this rather than re-reading `decl`, so the
  // guest is shown what Happy Chair holds, not what happens to be in the form afterwards.
  const [receipt, setReceipt] = useState<{id:string,allergens:string[],severity:string}|null>(null)
  // Timestamp of a DATABASE-PERSISTED kitchen_ack_at. Null means only "venue review has not
  // yet been proven" — never an error, and never a reason to retract the proven receipt.
  const [reviewedAt, setReviewedAt] = useState<string|null>(null)
  // Id of the declaration a correction will supersede. Non-null only while the guest is
  // editing a declaration Happy Chair has already accepted.
  const [correcting, setCorrecting] = useState<string|null>(null)
  // True once a correction has been accepted, so the receipt can say "updated".
  const [wasCorrected, setWasCorrected] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [sentimentRowId, setSentimentRowId] = useState<string | null>(null)
  const [notesSubmitting, setNotesSubmitting] = useState(false)
  const [appError, setAppError] = useState<string | null>(null)
  const [rehearsal, setRehearsal] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const refreshInFlight = useRef(false)
  const [loading, setLoading] = useState(true)
  const [toast, setToast] = useState<string|null>(null)

  // ── SERVICE BUTTON STATE ──
  // One entry per service button. Only ever advanced by a confirmed write (phase) or by
  // timestamps read back from the server (acceptedAt / completedAt) — see lib/requestStatus.
  const [btnStates, setBtnStates] = useState<Record<number, GuestRequest>>({})
  // Set once guest_request_state is found not to exist (client shipped before the RPC).
  // Buttons then stay at "Sent", which is true, and polling stops.
  const requestStateUnavailable = useRef(false)

  // ── SENTIMENT STATE ──
  const [okayNote, setOkayNote] = useState('')
  const [sadNote, setSadNote] = useState('')
  // True once the guest's note is confirmed written. Deliberately NOT a timeline: the
  // sentiment row has no acknowledgement or resolution fields a guest can read, so nothing
  // beyond "your note was added" can be shown truthfully.
  const [noteSent, setNoteSent] = useState(false)

  // ── ALLERGY STATE ──
  const [decl, setDecl] = useState<Array<{name:string,risk:string,xc:boolean}>>([])
  // The guest's first name, so the server looking after them knows who they are.
  // Optional — a guest who does not want to give it still gets a full declaration.
  const [guestFirstName, setGuestFirstName] = useState('')
  // Index into `decl` of the allergy whose details are open for editing. There is no
  // staging area any more: an allergy the guest has selected is ALREADY in the declaration,
  // and this only says which one's severity/cross-contact panel is showing. A highlighted
  // chip therefore always means "this is in my declaration", never "this is a candidate".
  /**
   * THE GUIDED FLOW.
   *
   * One question per screen, in the order a guest can answer them. The long single page
   * this replaces put the next required action below two sections the guest had already
   * finished with, so the interface had to instruct ("Tap to set severity") rather than
   * lead. Each step below owns exactly one decision and hands over to the next.
   */
  const [step, setStep] = useState<AllergyStep>('name')
  /** Which allergy severity is being asked about — index into decl. */
  const [sevIdx, setSevIdx] = useState(0)
  /**
   * One answer for the whole declaration, because the record holds one boolean. Asking it
   * per allergy would imply a precision the row cannot keep. null = not answered yet, which
   * is a flow state only — it is never submitted.
   */
  const [crossContact, setCrossContact] = useState<boolean|null>(null)
  /** The rehearsal explanation is shown in full once, then lives in the header. */
  const [rehearsalAck, setRehearsalAck] = useState(false)
  /** Passport preview only. Nothing is collected, nothing is stored, nothing is claimed. */
  const [passportOpen, setPassportOpen] = useState(false)
  /**
   * Where the emergency screen goes back to.
   *
   * Someone reaching for help mid-flow must not be punished for it by losing six answers.
   * The flow's own state is untouched while the emergency screen is up, so returning puts
   * them back on the exact step they left.
   */
  const [urgentReturn, setUrgentReturn] = useState<Screen>('main')
  /**
   * Affirmative acknowledgment that this visit's allergy information may be shared with THIS
   * restaurant. Starts unchecked every time and is never remembered: it is permission for one
   * submission, not a setting. It is explicitly NOT consent to save an Allergy Passport —
   * that is a separate decision the guest has not been asked for.
   */
  const [shareAck, setShareAck] = useState(false)

  /** Set when a step was opened from Review, so Continue returns there instead of onward. */
  const [fromReview, setFromReview] = useState(false)
  const [allergenSearch, setAllergenSearch] = useState('')
  const [showSearchResults, setShowSearchResults] = useState(false)
  const [allergenNotes, setAllergenNotes] = useState('')
  const searchRef = useRef<HTMLDivElement>(null)

  // ── URGENT STATE ──
  const [holdProgress, setHoldProgress] = useState(0)
  // 0 idle · 1 holding · 2 still holding · 3 sending (hold complete, write in flight)
  // · 4 sent (write confirmed) · 5 failed (write did not succeed).
  // Nothing past 3 is reachable except through the result of the write.
  const [holdPhase, setHoldPhase] = useState(0)
  const urgentInFlight = useRef(false)
  const holdRAF = useRef<number|null>(null)

  // ── SPLASH STATE ──
  const [showSplash, setShowSplash] = useState(true)
  const [appVisible, setAppVisible] = useState(false)

  const params = new URLSearchParams(window.location.search)
  /**
   * PERMANENT PHYSICAL IDENTITY — /t/<opaque-code>.
   *
   * The code identifies an immutable service point. It carries no venue id, no table
   * number and no restaurant name, so renaming any of those leaves the marker meaning
   * exactly what it always meant. The hostname in front of it is configuration; only the
   * code is identity.
   *
   * ?c= is accepted as an equivalent so the same string works if a link is ever pasted
   * rather than scanned.
   */
  const pathCode = window.location.pathname.match(/^\/t\/([0-9A-Za-z]+)\/?$/)?.[1] ?? null
  const permanentCode = (pathCode || params.get('c') || '').toUpperCase() || null

  const venueId = params.get('venue') || params.get('v')
  const tableParam = params.get('table') || params.get('t') || params.get('asset')
  const [assetId, setAssetId] = useState<string | null>(tableParam)
  const [resolvedVenueId, setResolvedVenueId] = useState<string | null>(venueId)
  // The venue's own logo. Held apart from `venue` because it is deliberately NOT part of the
  // boot query: the stored value is a base64 data URL (Happy Bistro's is 1.2 MB), and putting
  // it on the critical path would delay the first screen a guest sees. Fetched once the venue
  // has resolved and the app is already usable; until it arrives the initial badge stands.
  const [venueLogo, setVenueLogo] = useState<string | null>(null)

  /**
   * Which identifier the guest arrived on.
   *
   * There is ONE guest experience. On the permanent-code path the browser holds no venue
   * or asset id, so writes go through server functions that resolve the service point
   * from the code; on the legacy path the ids are already known and the existing direct
   * writes are used unchanged. Both land the same rows, fire the same triggers and feed
   * the same downstream workflow.
   */
  const viaCode = !!permanentCode

  const go = (id: Screen) => {
    setScreen(id)
    setSubmitError('')
    // Each visit to the emergency screen starts from the hold, never from a previous result.
    if (id === 'urgent' && !urgentInFlight.current) { setHoldPhase(0); setHoldProgress(0) }
    // Reset sentiment session state on return to main so each new sentiment
    // attempt starts clean (no stale row id, no leftover note text).
    if (id === 'main') {
      setSentimentRowId(null)
      setNoteSent(false)
      setOkayNote('')
      setSadNote('')
    }
  }

  const showToast = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(null), 2400)
  }

  // ── SPLASH TIMER ──
  useEffect(() => {
    const t1 = setTimeout(() => { setShowSplash(false); setAppVisible(true) }, 2600)
    return () => clearTimeout(t1)
  }, [])

  /**
   * The visible height, measured.
   *
   * dvh covers this on Safari 15.4 and up; below that it falls back to vh, which is the
   * height with the toolbars HIDDEN, and the bottom of the app ends up behind the toolbar
   * where nothing can scroll to it. visualViewport reports what is actually visible right
   * now, including while the toolbars are collapsing and while the keyboard is open, so the
   * app box always matches the area the guest can see. Nothing here assumes a device size.
   */
  useEffect(() => {
    const vv = window.visualViewport
    const apply = () => {
      const h = vv?.height ?? window.innerHeight
      if (h > 0) document.documentElement.style.setProperty('--app-h', `${Math.round(h)}px`)
    }
    apply()
    vv?.addEventListener('resize', apply)
    vv?.addEventListener('scroll', apply)
    window.addEventListener('resize', apply)
    window.addEventListener('orientationchange', apply)
    return () => {
      vv?.removeEventListener('resize', apply)
      vv?.removeEventListener('scroll', apply)
      window.removeEventListener('resize', apply)
      window.removeEventListener('orientationchange', apply)
    }
  }, [])

  /**
   * Deliberate freshness.
   *
   * This app owns scrolling — the document does not scroll — so Safari's native
   * pull-to-refresh can never fire, and until now nothing re-read server state at all: a
   * phone left on a table showed whatever it had when it loaded. That matters here because
   * what it is showing can change underneath it: a zone can be taken out of service, a
   * rehearsal can start or finish, a marker can be retired.
   *
   * Re-reads the SERVER, and deliberately through the read-only state function rather than
   * the resolver: resolving records a scan, and coming back to a tab is not a scan. It
   * performs no writes of any kind, so it cannot duplicate a request or a declaration, and
   * a single in-flight guard stops overlapping calls.
   */
  const refreshState = useCallback(async () => {
    if (refreshInFlight.current) return
    if (!permanentCode) return   // legacy entry has no read-only equivalent; left untouched
    refreshInFlight.current = true
    setRefreshing(true)
    try {
      const { data, error } = await supabase.rpc('guest_service_point_state', { p_code: permanentCode })
      const row = Array.isArray(data) ? data[0] : null
      if (error || !row) return
      if (!row.available) { setAppError('code_unavailable'); return }
      setVenue({ id: '', name: row.venue_name ?? '' })
      setAsset({ label: row.table_label ?? '', zone: row.zone_name ?? '' } as never)
      setRehearsal(row.service_mode === 'rehearsal')
    } finally {
      refreshInFlight.current = false
      setRefreshing(false)
    }
  }, [permanentCode])

  /**
   * Pull-to-refresh on the surface that scrolls.
   *
   * Not a re-implementation of Safari's gesture for its own sake — Safari's cannot run here,
   * because the document does not scroll. This binds the same intent to .scr: a drag down
   * that begins at the very top, past a deliberate threshold, runs the same read-only
   * refresh. Below the threshold nothing happens, so an ordinary overscroll bounce does not
   * fire a request.
   */
  useEffect(() => {
    const el = document.querySelector('.sc.on .scr') as HTMLElement | null
    if (!el) return
    let startY = 0, pulling = false
    const THRESHOLD = 64
    const indicator = () => document.querySelector('.sc.on .ptr') as HTMLElement | null
    const onStart = (e: TouchEvent) => {
      pulling = el.scrollTop <= 0
      startY = e.touches[0].clientY
    }
    const onMove = (e: TouchEvent) => {
      if (!pulling) return
      const dy = e.touches[0].clientY - startY
      const ind = indicator()
      if (ind) ind.classList.toggle('on', dy > 24)
    }
    const onEnd = (e: TouchEvent) => {
      const ind = indicator()
      if (!pulling) { ind?.classList.remove('on'); return }
      const dy = (e.changedTouches[0]?.clientY ?? startY) - startY
      pulling = false
      if (dy > THRESHOLD) {
        ind?.classList.add('on', 'spin')
        void refreshState().finally(() => setTimeout(() => ind?.classList.remove('on', 'spin'), 350))
      } else {
        ind?.classList.remove('on')
      }
    }
    el.addEventListener('touchstart', onStart, { passive: true })
    el.addEventListener('touchmove', onMove, { passive: true })
    el.addEventListener('touchend', onEnd, { passive: true })
    return () => {
      el.removeEventListener('touchstart', onStart)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', onEnd)
    }
  }, [screen, refreshState])

  // Back in the foreground, or back on the network: both mean what is on screen may be stale.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') void refreshState() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    window.addEventListener('online', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
      window.removeEventListener('online', onVisible)
    }
  }, [refreshState])

  // ── CLICK OUTSIDE SEARCH ──
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setShowSearchResults(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // ══════════════════════════════════════════════════════════════
  // SUPABASE DATA LOADING — PRESERVED EXACTLY
  // ══════════════════════════════════════════════════════════════
  useEffect(() => {
    // A permanent code resolves through a server function that returns DISPLAY metadata
    // only — never a venue id, an asset id or a code id. Nothing internal crosses to the
    // guest, and there is no pattern to walk from one restaurant's code to another's.
    if (permanentCode) {
      ;(async () => {
        setLoading(true)
        const { data, error } = await supabase.rpc('resolve_service_point_code', { p_code: permanentCode })
        const row = Array.isArray(data) ? data[0] : null
        if (error || !row || !row.available) {
          // Guest-safe. It never implies the restaurant has accepted anything.
          setAppError('code_unavailable')
          setLoading(false)
          return
        }
        // Display metadata only. No venue id and no asset id ever reach this browser —
        // every write goes back through the opaque code and the server resolves the
        // service point itself.
        setVenue({ id: '', name: row.venue_name ?? '' })
        setAsset({ label: row.table_label ?? '', zone: row.zone_name ?? '' } as never)
        // The restaurant is testing Happy Chair at this table before opening it. Whoever
        // is holding the phone is a member of staff, and everything they send is real — it
        // is simply not a guest. Saying so is the only thing that keeps the two apart.
        setRehearsal(row.service_mode === 'rehearsal')
        setScreen('main')
        setLoading(false)
      })()
      return
    }

    if (!tableParam) {
      setAppError('invalid_qr')
      setLoading(false)
      return
    }
    async function loadData() {
      setLoading(true)
      try {
        // Try lookup by UUID first, then by label within this venue
        const tp = tableParam as string // guarded by early return above
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tp)
        let resolvedVenueId = venueId
        if (!resolvedVenueId && isUuid) {
          const { data: assetForVenue } = await supabase.from('assets').select('venue_id').eq('id', tp).maybeSingle()
          if (assetForVenue?.venue_id) resolvedVenueId = assetForVenue.venue_id
        }
        if (!resolvedVenueId) { setAppError('venue_not_found'); setLoading(false); return }
        setResolvedVenueId(resolvedVenueId)
        // select('id,name') — exactly the two columns used: id for this filter, name
        // for the header. Previously select('*'), which pulled all 47 venue columns
        // (tenant_id, owner_user_id, stripe_customer_id, plan_status, address, phone…)
        // to an unauthenticated client that renders none of them. Narrowing here is
        // what allows anon to be restricted to (id, name) at the grant level — under
        // column-scoped grants Postgres denies a select('*') outright rather than
        // returning the permitted subset, so this must ship BEFORE that grant applies.
        const venueResult = await supabase.from('venues').select('id,name').eq('id', resolvedVenueId).maybeSingle()
        if (venueResult.error || !venueResult.data) { setAppError('venue_not_found'); setLoading(false); return }
        setVenue(venueResult.data)
        let assetResult
        if (isUuid) {
          assetResult = await supabase.from('assets').select('*').eq('id', tp).maybeSingle()
        }
        if (!assetResult?.data) {
          assetResult = await supabase.from('assets').select('*').eq('venue_id', resolvedVenueId).eq('label', tp).maybeSingle()
        }
        if (!assetResult?.data) {
          // Try case-insensitive label match
          assetResult = await supabase.from('assets').select('*').eq('venue_id', resolvedVenueId).ilike('label', tp).maybeSingle()
        }
        if (!assetResult?.data) { setAppError('asset_not_found'); setLoading(false); return }

        setAssetId(assetResult.data.id)
        setAsset(assetResult.data)
        // Which physical identifier the guest actually used. Legacy markers keep working
        // and are counted, so we can later see what is still stuck to tables — without
        // migrating anything or inventing permanent-code attribution for an old scan.
        void supabase.rpc('record_legacy_scan', {
          p_venue_id: resolvedVenueId,
          p_asset_id: assetResult.data.id,
          p_method: isUuid ? 'legacy_asset_uuid' : 'legacy_venue_table',
        })
        setScreen('main')
        setLoading(false)
      } catch (err) {
        console.error('Load error:', err)
        setErrorMessage('Something went wrong — please try again')
        setScreen('error')
        setLoading(false)
      }
    }
    loadData()
  }, [venueId, tableParam])

  // ══════════════════════════════════════════════════════════════
  // SUPABASE HANDLERS — PRESERVED EXACTLY
  // ══════════════════════════════════════════════════════════════
  /**
   * Writes one request. Returns whether the write was CONFIRMED and, on the code path, the
   * server's request id — the guest's only handle for reading its progress back. Callers
   * decide what to show; this function sets no guest-visible state.
   */
  const sendRequest = async (category: string): Promise<{ ok: boolean; requestId: string | null }> => {
    if (viaCode) {
      const { data, error } = await bounded(signal => supabase.rpc('guest_create_request',
        { p_code: permanentCode, p_category: category, p_custom_type: null }).abortSignal(signal))
      const r = data as { ok?: boolean; request_id?: string } | null
      if (error || !r?.ok) return { ok: false, requestId: null }
      return { ok: true, requestId: typeof r.request_id === 'string' ? r.request_id : null }
    }
    if (!resolvedVenueId || !assetId) return { ok: false, requestId: null }
    // Legacy entry: anon can insert but cannot read requests back, so no id is kept and no
    // progress is ever claimed for it.
    const { error } = await bounded(signal => supabase.from('requests').insert({
      venue_id: resolvedVenueId, asset_id: assetId, category, status: 'pending',
    }).abortSignal(signal))
    return { ok: !error, requestId: null }
  }

  /**
   * ONE browser session at ONE table.
   *
   * This used to be `crypto.randomUUID()` computed inside the submit handler, so every
   * submission — including a correction of the guest's own declaration — received a brand
   * new value. The column was named guest_session_id but was functionally a second copy of
   * the row id: 5 rows in production held 5 distinct values, and nothing could be grouped
   * by it.
   *
   * Persisted in sessionStorage and keyed by table, it now means what its name says. It
   * survives a page reload, so a guest who reloads and edits still edits THEIR declaration
   * instead of silently creating a second one. It dies when the tab closes, which is the
   * right lifetime: the next guest seated at that table is a different person and must get
   * a different context.
   *
   * It is NOT an identity. It never crosses tables, never crosses devices, and is never
   * used to decide that two declarations are the same human — only that they came from the
   * same browser at the same table.
   */
  const guestSessionFor = (asset: string): string => {
    const key = `hc_guest_session_${asset}`
    try {
      const existing = sessionStorage.getItem(key)
      if (existing) return existing
      const fresh = crypto.randomUUID()
      sessionStorage.setItem(key, fresh)
      return fresh
    } catch {
      // Private mode, storage disabled, or a browser that throws on access. Degrade to the
      // previous per-submission behaviour rather than blocking the declaration.
      return crypto.randomUUID()
    }
  }

  const handleAllergenSubmit = async () => {
    if ((!viaCode && (!resolvedVenueId || !assetId)) || decl.length === 0) {
      // Previously a silent `return` that still navigated the guest to a success screen.
      setSubmitError(correcting
        ? "We couldn't confirm your updated allergy information was received. Please tell a member of staff about the change directly."
        : "We couldn't confirm your allergy information was received. Please tell a member of staff about your allergy directly.")
      return null
    }
    setSubmitError('')
    // Keyed by whatever identifies this table on this entry path. The permanent code is
    // the table's identity, so it is the right session key when the browser has no asset id.
    const guestSessionId = guestSessionFor(permanentCode ?? assetId ?? 'unknown')
    // Severity is the HIGHEST risk declared, not the first entered. Previously this
    // read decl[0]?.risk: a guest declaring lactose (discomfort) then peanut
    // (anaphylaxis) wrote 'discomfort'. The kitchen board gates its anaphylaxis
    // chime and its lockout screen on this exact field, so the escalation silently
    // did not fire — a row was written, it looked correct, and nothing downstream
    // knew it was wrong.
    const severity = maxSeverity(decl.map(d => d.risk))
    // No safe default exists for severity, so refuse to submit rather than guess.
    // The prior `|| 'unknown'` was not a valid value either — the DB CHECK allows
    // only {unsure, discomfort, severe, anaphylaxis}, so it would have failed as an
    // opaque 23514 after the guest thought they had sent it.
    if (!severity) { setSubmitError('Please set a risk level for each allergy.'); return null }
    const fields = {
      allergens: decl.map(d => d.name),
      severity,
      // One question, one boolean — the shape the row has always had. It was previously
      // gathered per allergen and OR'd at this point; asking it once is the same value
      // arrived at honestly, and null is impossible here because submit refuses above.
      cross_contact: crossContact === true,
      notes: allergenNotes || '',
      // Written to the existing guest_name column so a server sees "SP20 · Priya" rather
      // than two indistinguishable cards for the same table.
      guest_name: guestFirstName.trim() || null,
    }
    // .select('id').single() so the declaration can be re-read by id afterwards. anon holds
    // both the INSERT and SELECT grant, and the select policy qual
    // (created_at >= now() - 36h) is satisfied by a row created moments ago.
    // supersedes_id: NULL for a first declaration; on a correction it names the revision
    // being replaced, so history is traversable in both directions.
    // Same table, same columns, same supersession semantics, same triggers on both paths.
    // The safety workflow downstream cannot tell which identifier the guest arrived on.
    const insertRevision = async (supersedesId: string | null) => {
      if (viaCode) {
        const { data, error } = await supabase.rpc('guest_submit_declaration', {
          p_code: permanentCode,
          p_allergens: fields.allergens,
          p_severity: fields.severity,
          p_cross_contact: fields.cross_contact,
          p_notes: fields.notes || null,
          p_guest_name: fields.guest_name,
          p_guest_session_id: guestSessionId,
          p_supersedes_id: supersedesId,
          // Not a boolean. Which text they agreed to is the part worth keeping.
          p_disclosure_version: DISCLOSURE_VERSION,
        })
        const r = data as { ok?: boolean; declaration_id?: string } | null
        if (error || !r?.ok) {
          return { data: null as { id: string } | null, error: error ?? { code: 'UNAVAILABLE', message: 'unavailable' } }
        }
        return { data: { id: r.declaration_id as string }, error: null }
      }
      return supabase.from('allergen_declarations').insert({
        venue_id: resolvedVenueId, asset_id: assetId,
        ...fields,
        notes: fields.notes || undefined,
        guest_session_id: guestSessionId,
        status: 'pending',
        supersedes_id: supersedesId ?? undefined,
      }).select('id').single()
    }

    const markSuperseded = async (id: string) => {
      const { error: e } = viaCode
        ? { error: (await supabase.rpc('guest_supersede_declaration',
            { p_code: permanentCode, p_declaration_id: id })).error }
        : await supabase.from('allergen_declarations')
            .update({ superseded_at: new Date().toISOString() }).eq('id', id)
      // The correction itself is already durable; a failed marking is an audit-tidiness
      // problem, not a safety one, and must not be reported to the guest as a failure.
      // Consumers also derive supersession from the chain, so currency stays correct.
      if (e) console.error('[tableside] supersede marking failed:', e)
    }

    // `correcting` is React state and does not survive a reload. The durable session id
    // does, so a guest who reloads and re-declares at the same table is recognised as
    // editing their own declaration rather than adding a second guest's. A DIFFERENT
    // session at this table is deliberately NOT matched here — that is a different guest
    // context and gets its own independent workflow.
    let target = correcting
    if (!target) {
      let mineId: string | null = null
      if (viaCode) {
        const { data } = await supabase.rpc('guest_open_declaration_for_session',
          { p_code: permanentCode, p_guest_session_id: guestSessionId })
        mineId = (data as { declaration_id?: string | null } | null)?.declaration_id ?? null
      } else {
        const { data: mine } = await supabase.from('allergen_declarations')
          .select('id')
          .eq('asset_id', assetId)
          .eq('guest_session_id', guestSessionId)
          .is('superseded_at', null).is('served_at', null).is('closed_at', null)
          .order('created_at', { ascending: false }).limit(1).maybeSingle()
        mineId = (mine?.id as string | undefined) ?? null
      }
      if (mineId) target = mineId
    }
    let { data: row, error } = await insertRevision(target)

    // AMBIGUOUS-SUCCESS RECOVERY.
    // A correction whose INSERT committed but whose response was lost leaves this client
    // believing it failed. A retry would fork the chain — two rows superseding the same
    // prior declaration, both current, no deterministic winner. That was reproduced against
    // the live table and is now rejected by a unique index on supersedes_id, so the retry
    // arrives here as 23505 and is resolved rather than duplicated.
    if (error && (error as {code?: string}).code === '23505' && target) {
      const { data: existing } = viaCode
        ? await (async () => {
            const r = await supabase.rpc('guest_find_correction_target',
              { p_code: permanentCode, p_supersedes_id: target })
            const v = r.data as { ok?: boolean; declaration_id?: string; allergens?: string[];
              severity?: string; cross_contact?: boolean; notes?: string } | null
            return { data: v?.ok ? { id: v.declaration_id as string, allergens: v.allergens,
              severity: v.severity, cross_contact: v.cross_contact, notes: v.notes } : null }
          })()
        : await supabase.from('allergen_declarations')
            .select('id,allergens,severity,cross_contact,notes').eq('supersedes_id', target).maybeSingle()
      if (existing) {
        if (sameDeclaration(existing, fields)) {
          // Identical retry: the earlier attempt IS this correction. Adopt it — idempotent,
          // no second row, no fork.
          row = { id: existing.id as string }; error = null
        } else {
          // Changed retry: the guest's latest intent must win, so extend the chain instead
          // of forking it — the committed intermediate is superseded and kept as history.
          await markSuperseded(target)
          target = existing.id as string
          const again = await insertRevision(target)
          row = again.data; error = again.error
        }
      }
    }
    // A failed declaration must fail toward a human. "Try again" alone leaves a guest with
    // an allergy believing the restaurant has something it does not.
    if (error) {
      // Nothing has been superseded at this point — the prior declaration is untouched and
      // remains current and truthful. No partial replacement of current state.
      setSubmitError(correcting
        ? "We couldn't confirm your updated allergy information was received. Please tell a member of staff about the change directly."
        : "We couldn't confirm your allergy information was received. Please tell a member of staff about your allergy directly.")
      return null
    }
    // Only the database accepting the row establishes receipt. Returned so the caller can
    // gate navigation on it — see trySubmit.
    // Order is deliberate: the replacement is INSERTED FIRST, then the prior row is marked
    // superseded. The reverse order would leave a window with no current declaration at all
    // — the kitchen would briefly see no allergy for this guest, which is the one outcome
    // that must never happen. This order's failure mode is two rows briefly un-superseded,
    // and the consumer resolves that safely by also treating a row as superseded when it is
    // named by another row's supersedes_id.
    if (target) await markSuperseded(target)
    return { id: row!.id as string, allergens: fields.allergens, severity }
  }

  const submitSentiment = async (score: SentimentScore) => {
    if ((!viaCode && (!resolvedVenueId || !assetId)) || submitting) return
    setSubmitting(true)
    setSubmitError('')
    const payload = score === 3
      // google_review_prompted is false: no review prompt is shown to the guest any more, and
      // recording one would fabricate the admin "review prompts" metric.
      ? { venue_id: resolvedVenueId, asset_id: assetId, score, google_review_prompted: false, manager_intervention_needed: false, notification_priority: null }
      : score === 2
      ? { venue_id: resolvedVenueId, asset_id: assetId, score, google_review_prompted: false, manager_intervention_needed: false, notification_priority: 'normal' }
      : { venue_id: resolvedVenueId, asset_id: assetId, score, google_review_prompted: false, manager_intervention_needed: true, notification_priority: 'urgent' }
    // .select('id').single() so we can UPDATE this row later with optional notes.
    const { data, error } = viaCode
      ? await (async () => {
          const r = await supabase.rpc('guest_submit_sentiment', { p_code: permanentCode, p_score: score })
          const v = r.data as { ok?: boolean; sentiment_id?: string } | null
          return { data: v?.ok ? { id: v.sentiment_id as string } : null,
                   error: r.error ?? (v?.ok ? null : { message: 'unavailable' }) }
        })()
      : await supabase
          .from('sentiment_ratings')
          .insert(payload)
          .select('id')
          .single()
    if (error || !data) {
      console.error('[tableside] sentiment submit failed:', error)
      setSubmitError("Couldn't send feedback — try again.")
      setSubmitting(false)
      return
    }
    // Reset any leftover note state from a prior sentiment session before
    // capturing the new row id.
    setOkayNote('')
    setSadNote('')
    setNoteSent(false)
    setSentimentRowId(data.id)
    setSubmitting(false)
    go(score === 3 ? 'happy' : score === 2 ? 'okay' : 'sad')
  }

  // Returns true on success so the caller can gate the success toast/navigation.
  // The hold mechanism in the urgent surface acts as the in-flight guard, so no
  // submitting flag is needed here.
  const handleUrgentSubmit = async (): Promise<boolean> => {
    if (!viaCode && (!resolvedVenueId || !assetId)) return false
    const { ok } = await sendRequest('critical')
    const error = ok ? null : new Error('request_failed')
    if (error) {
      console.error('[tableside] urgent submit failed:', error)
      setSubmitError("Couldn't reach staff — please wave for help.")
      return false
    }
    return true
  }

  // ══════════════════════════════════════════════════════════════
  // SERVICE BUTTON TAP + UBER STATES
  // ══════════════════════════════════════════════════════════════
  const svcCategories = ['check_please', 'water', 'waiter', 'clear']
  const svcLabels = ['Request Check', 'Refill Water', 'Get Server', 'Clear Plates']
  const svcIcons = ['ck', 'wa', 'be', 'cl']

  /**
   * A service button tap. The button says "Sending…" while the write is in flight, and only
   * a CONFIRMED write moves it to "Sent" and shows the toast. A failed or timed-out write says
   * so on the button itself and a second tap retries. Nothing advances on a timer: "Accepted"
   * and "Done" appear only when the server reports accepted_at / completed_at (see the poll
   * below). The simulated accept/complete timers that used to live here are gone.
   *
   * Sending again. A request this client cannot track (legacy entry, or the read-only RPC not
   * deployed) may be sent again after a short double-tap debounce — otherwise every button
   * would be usable once per page load. A tracked request may be sent again once it has gone
   * STILL_WAITING_MS with no acceptance. A re-send keeps the earlier ids in the episode, so an
   * acceptance of the first request still shows; a failed re-send never retracts "Sent".
   */
  const handleSvcTap = async (idx: number) => {
    const prev = btnStates[idx]
    if (blocksNewTap(prev, Date.now())) return
    // Continue the episode only while an earlier send is confirmed and not finished.
    const prevStage = prev ? requestStage(prev) : null
    const resend = !!prev && (prevStage === 'sent' || prevStage === 'sent_untracked')
    const base: GuestRequest = resend ? { ...prev!, resendFailed: false } : {
      phase: 'sent', requestIds: [], tracked: false, acceptedAt: null, completedAt: null,
      at: Date.now(), sentAt: null, sends: 0, resendFailed: false,
    }
    setBtnStates(p => ({...p, [idx]: { ...base, phase: 'sending' }}))
    const { ok, requestId } = await sendRequest(svcCategories[idx])
    setBtnStates(p => {
      const cur = p[idx] ?? base
      if (!ok) {
        // A re-send that did not confirm leaves the earlier, confirmed send standing.
        return {...p, [idx]: resend ? { ...cur, phase: 'sent', resendFailed: true } : { ...cur, phase: 'failed' }}
      }
      const requestIds = requestId ? [...cur.requestIds, requestId] : cur.requestIds
      return {...p, [idx]: {
        ...cur,
        phase: 'sent',
        requestIds,
        sentAt: Date.now(),
        sends: cur.sends + 1,
        resendFailed: false,
        // Progress is readable only on the code path, with an id, and while the RPC exists.
        tracked: viaCode && requestIds.length > 0 && !requestStateUnavailable.current,
      }}
    })
    if (ok) showToast(resend ? `${svcLabels[idx]} sent again` : `${svcLabels[idx]} sent`)
  }

  // ── REQUEST PROGRESS POLL ──
  // Same shape as the venue-review poll: an immediate read, then every 5 s, and again when
  // the page comes back to the foreground. Runs only while some request is still open and
  // stops by itself once every request is Done. Read-only: guest_request_state writes
  // nothing, so it cannot duplicate a request. A failed read changes nothing on screen.
  const openRequestIds = Object.values(btnStates).filter(isOpen).flatMap(r => r.requestIds)
  const openKey = openRequestIds.slice().sort().join(',')
  useEffect(() => {
    if (!viaCode || !openKey || requestStateUnavailable.current) return
    const ids = openKey.split(',')
    let cancelled = false
    const check = async () => {
      if (requestStateUnavailable.current) return
      const { data, error } = await supabase.rpc('guest_request_state',
        { p_code: permanentCode, p_request_ids: ids })
      if (cancelled) return
      if (error) {
        // The client can ship before the function exists. PGRST202 = function not found;
        // stop asking, and leave every button at "Sent", which remains true.
        if ((error as { code?: string }).code === 'PGRST202') {
          requestStateUnavailable.current = true
          setBtnStates(p => {
            const n = { ...p }
            for (const k of Object.keys(n)) n[Number(k)] = { ...n[Number(k)], tracked: false }
            return n
          })
        }
        return
      }
      const v = data as { ok?: boolean; requests?: ServerRequestState[] } | null
      if (!v?.ok || !Array.isArray(v.requests)) return
      setBtnStates(p => applyServerState(p, v.requests as ServerRequestState[]))
    }
    void check()
    const t = setInterval(check, 5000)
    const onVisible = () => { if (document.visibilityState === 'visible') void check() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      clearInterval(t)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [openKey, viaCode, permanentCode])

  // ── BUTTON TIMER ──
  // Re-renders the elapsed counter once a second while a request is waiting. It changes the
  // NUMBER of seconds shown and whether a re-send is offered — never the status.
  const [, setTick] = useState(0)
  useEffect(() => {
    const waiting = Object.values(btnStates).some(b => { const s = requestStage(b); return s === 'sent' || s === 'sent_untracked' || s === 'sending' })
    if (!waiting) return
    const iv = setInterval(() => setTick(t => t+1), 1000)
    return () => clearInterval(iv)
  }, [btnStates])

  const fmtTime = (ms: number) => {
    const sec = Math.floor((Date.now() - ms) / 1000)
    return sec < 60 ? `${sec}s` : `${Math.floor(sec/60)}:${String(sec%60).padStart(2,'0')}`
  }

  // ══════════════════════════════════════════════════════════════
  // SENTIMENT FEEDBACK
  // ══════════════════════════════════════════════════════════════
  // Attaches the guest's note to the sentiment row created at the tap, through the
  // server function that scopes the write to this table's code (contract C8: ratings and
  // notes are written only through server functions). `ok` is checked, not just `error`:
  // the function reports ok:false when no row matched, and that is a failure to the guest.
  //
  // Only the code path can do this. The legacy path used an anon direct UPDATE that RLS
  // matched to zero rows — PostgREST returns success for that, so the guest was told the
  // note was sent while it was silently discarded. The note box is not shown there at all.
  const canAddNote = viaCode
  const sendFeedback = async (type: 'okay'|'sad') => {
    if (!canAddNote || !sentimentRowId || notesSubmitting) return
    const noteText = (type === 'okay' ? okayNote : sadNote).trim()
    if (!noteText) return
    setNotesSubmitting(true)
    setSubmitError('')
    const { data, error } = await supabase.rpc('guest_add_sentiment_note',
      { p_code: permanentCode, p_sentiment_id: sentimentRowId, p_notes: noteText })
    if (error || !(data as { ok?: boolean } | null)?.ok) {
      console.error('[tableside] note write failed:', error ?? data)
      setSubmitError("Couldn't send your note. Please try again.")
      setNotesSubmitting(false)
      // Textarea text intentionally preserved so the guest can retry without retyping.
      return
    }
    setNotesSubmitting(false)
    setNoteSent(true)
  }

  // ══════════════════════════════════════════════════════════════
  // ALLERGY HELPERS
  // ══════════════════════════════════════════════════════════════
  /**
   * Selecting an allergy puts it IN the declaration immediately and opens its details.
   *
   * The old flow staged a candidate and required a separate "Add" tap to commit it, so a
   * guest swapping Tree Nuts for Peanuts had to remove, select, set severity, notice Add,
   * then submit — and a highlighted chip looked identical whether or not the allergy was
   * actually declared. Selection and inclusion are now the same act.
   */
  const selectAllergen = (name: string) => {
    if (decl.some(d => d.name === name)) return   // already chosen; selection is idempotent
    setDecl(prev => [...prev, {name, risk: '', xc: false}])
  }

  /** Details are edited in place on the declared allergy — nothing to commit afterwards. */
  const updateDecl = (idx: number, patch: Partial<{risk:string,xc:boolean}>) =>
    setDecl(prev => prev.map((d,i) => i === idx ? {...d, ...patch} : d))

  const removeDecl = (idx: number) => {
    setDecl(prev => prev.filter((_,i) => i !== idx))
    // Keep the severity question pointed at a real allergy after one is taken out.
    setSevIdx(cur => cur >= idx && cur > 0 ? cur - 1 : cur)
  }

  /** Declared but with no severity chosen yet. Severity is per-allergen and never guessed. */
  const incomplete = decl.filter(d => !d.risk)

  /**
   * Entering AllergyShield. The rehearsal explanation is shown in full the first time only;
   * a correction re-enters at Review with everything the guest already said intact, so they
   * change one thing rather than walk the whole flow again.
   */
  const openAllergyFlow = (correctingExisting: boolean) => {
    setSevIdx(0)
    setFromReview(false)
    setStep(rehearsal && !rehearsalAck ? 'rehearsal'
      : correctingExisting && decl.length > 0 ? 'review'
      : 'name')
  }

  /** Advance. From an edit opened at Review, every step returns to Review. */
  const advance = (from: AllergyStep) => {
    if (fromReview) { setFromReview(false); setStep('review'); return }
    if (from === 'rehearsal') { setRehearsalAck(true); setStep('name'); return }
    if (from === 'name')      { setStep('allergens'); return }
    if (from === 'allergens') { setSevIdx(0); setStep('severity'); return }
    if (from === 'severity')  {
      // One allergy at a time, in the order they were chosen.
      if (sevIdx < decl.length - 1) { setSevIdx(sevIdx + 1); return }
      setStep('cross'); return
    }
    if (from === 'cross')     { setStep('note'); return }
    if (from === 'note')      { setStep('review'); return }
  }

  /** Back never discards anything the guest has entered. */
  const back = () => {
    if (fromReview) { setFromReview(false); setStep('review'); return }
    if (step === 'name')      { go('main'); return }
    if (step === 'allergens') { setStep('name'); return }
    if (step === 'severity')  {
      if (sevIdx > 0) { setSevIdx(sevIdx - 1); return }
      setStep('allergens'); return
    }
    if (step === 'cross')     { setSevIdx(Math.max(0, decl.length - 1)); setStep('severity'); return }
    if (step === 'note')      { setStep('cross'); return }
    if (step === 'review')    { setStep('note'); return }
    go('main')
  }

  /** Open one section from Review and come straight back to it. */
  const editFromReview = (target: AllergyStep, idx = 0) => {
    setFromReview(true); setSevIdx(idx); setStep(target)
  }

  /** The single level the record actually carries — shown to the guest, not hidden. */
  const sentSeverity = maxSeverity(decl.map(d => d.risk))
  const sevLabel = (v: string) => SEV.find(x => x.v === v)?.l ?? ''

  /**
   * What to call this place, in the guest's copy.
   *
   * Happy Chair is used by cafés, bars, hotels and clubs as well as restaurants, and telling
   * a guest in a hotel lounge that "the restaurant" will be told is simply wrong. Its actual
   * name is the truest thing available and needs no taxonomy; "venue" is the fallback when
   * the name has not resolved, chosen because it assumes nothing.
   */
  /** Open emergency help from wherever the guest is, and remember where to put them back. */
  const openUrgent = (from: Screen) => { setUrgentReturn(from); go('urgent') }

  // Venue branding, resolved the same way every other guest-facing fact is: server-side from
  // the opaque code. A client-side `venues` read is not available here and should not be — the
  // /t/<code> path deliberately never gives this browser a venue id, and a logo is not a reason
  // to change that. Fetched after the venue has resolved rather than during boot, because the
  // stored value is a base64 data URL (1.2 MB at Happy Bistro) and the first screen must not
  // wait on it. Silent on failure: the venue initial is a complete fallback, not a placeholder.
  useEffect(() => {
    if (!permanentCode || !venue) return
    let cancelled = false
    ;(async () => {
      const { data } = await supabase.rpc('guest_venue_branding', { p_code: permanentCode })
      const row = Array.isArray(data) ? data[0] : data
      const url = row?.logo_url
      if (!cancelled && typeof url === 'string' && url.trim()) setVenueLogo(url.trim())
    })()
    return () => { cancelled = true }
  }, [permanentCode, venue])

  const venueName = venue?.name?.trim() || 'this venue'
  const venueOrThe = venue?.name?.trim() || 'the venue'

  /**
   * Keep the focused control inside the part of the scroll container the guest can actually
   * see.
   *
   * The previous version scrolled the whole STEP into view with block:'end'. With the
   * keyboard open the step is taller than the port, so aligning its bottom pushed its top —
   * the label and the input — above the top of the scroll container, where it is clipped
   * and reads as sitting under the header.
   *
   * The usable region is the scroll container's own box, which already begins below the
   * persistent header, intersected with what the keyboard leaves visible. Both are measured:
   * the container from its rect, the keyboard from visualViewport, which is also what sizes
   * the app. Nothing here assumes a device, a header height or a keyboard height.
   */
  const focusedField = useRef<HTMLElement | null>(null)
  const ensureVisible = useCallback((el: HTMLElement | null) => {
    if (!el) return
    const scr = el.closest('.scr') as HTMLElement | null
    if (!scr) return
    const GAP = 14
    const port = scr.getBoundingClientRect()
    const vv = window.visualViewport
    // The keyboard is not part of the visible area even when the container still extends
    // behind it.
    const visibleBottom = Math.min(port.bottom, (vv ? vv.offsetTop + vv.height : window.innerHeight))
    const top = port.top + GAP
    const bottom = visibleBottom - GAP
    const r = el.getBoundingClientRect()
    if (r.top < top) scr.scrollTop -= (top - r.top)
    else if (r.bottom > bottom) scr.scrollTop += (r.bottom - bottom)
  }, [])

  const keepInView = (e: React.FocusEvent<HTMLElement>) => {
    const el = e.currentTarget
    focusedField.current = el
    // Once now, then again as the keyboard actually arrives — iOS reports the new viewport
    // over several frames, and a single pass lands on the pre-keyboard geometry.
    ensureVisible(el)
    requestAnimationFrame(() => ensureVisible(el))
    setTimeout(() => ensureVisible(el), 200)
    setTimeout(() => ensureVisible(el), 450)
  }

  // The viewport changes when the keyboard opens, closes or the toolbars move. While a field
  // is focused, that is a reason to re-check where it sits.
  useEffect(() => {
    const vv = window.visualViewport
    const onChange = () => { if (focusedField.current) ensureVisible(focusedField.current) }
    vv?.addEventListener('resize', onChange)
    vv?.addEventListener('scroll', onChange)
    return () => { vv?.removeEventListener('resize', onChange); vv?.removeEventListener('scroll', onChange) }
  }, [ensureVisible])

  const searchResults = allergenSearch.length > 0
    ? ALLERGEN_DB.filter(a => a.n.toLowerCase().includes(allergenSearch.toLowerCase()) && !decl.some(d => d.name === a.n)).slice(0, 6)
    : []

  // VENUE-REVIEW POLL. One declaration row, one guest-facing state.
  //
  // Deliberately a poll and NOT a realtime subscription. A subscription would satisfy only
  // the case where the acknowledgement happens while the guest is watching; it would still
  // need a read for an acknowledgement that landed BEFORE the guest got here, and another
  // for one missed during a drop — two mechanisms doing one job, plus channel lifecycle and
  // reconnect handling this app has never had. The leading immediate read below covers all
  // three cases with a single code path.
  //
  // Bounded by the screen: it runs only while the receipt is on screen and stops the moment
  // review is proven. Leaving the screen clears it; returning re-runs the immediate read, so
  // an acknowledgement that landed in between is picked up at once.
  //
  // A failed read is swallowed. Receipt is already proven and must not be retracted because
  // a later read failed, and a missing kitchen_ack_at is not an error — see AC-5.
  useEffect(() => {
    if (screen !== 'alwait' || !receipt || reviewedAt) return
    let cancelled = false
    const check = async () => {
      const { data, error } = viaCode
        ? await (async () => {
            const r = await supabase.rpc('guest_declaration_state',
              { p_code: permanentCode, p_declaration_id: receipt.id })
            const v = r.data as { ok?: boolean; kitchen_ack_at?: string | null } | null
            return { data: v?.ok ? { kitchen_ack_at: v.kitchen_ack_at ?? null } : null, error: r.error }
          })()
        : await supabase
            .from('allergen_declarations').select('kitchen_ack_at').eq('id', receipt.id).maybeSingle()
      if (cancelled || error || !data) return
      if (data.kitchen_ack_at) setReviewedAt(data.kitchen_ack_at as string)
    }
    check()
    const t = setInterval(check, 5000)
    return () => { cancelled = true; clearInterval(t) }
  }, [screen, receipt, reviewedAt])

  const trySubmit = async () => {
    if (decl.length === 0) { setStep('allergens'); return }
    if (!guestFirstName.trim()) { setFromReview(true); setStep('name'); return }
    // Severity is per-allergen and there is no safe default, so an allergy without one
    // blocks the whole declaration — and sends the guest to that exact question.
    if (incomplete.length > 0) {
      setFromReview(true)
      setSevIdx(decl.findIndex(d => !d.risk))
      setStep('severity')
      return
    }
    if (crossContact === null) { setFromReview(true); setStep('cross'); return }
    // Never submit without the acknowledgment, regardless of how submit was reached.
    if (!shareAck) { setStep('review'); return }
    if (submitting) return
    // The receipt screen is reachable ONLY through a successful INSERT. Previously this
    // called handleAllergenSubmit() without awaiting it and then navigated
    // unconditionally, so the guest saw a confirmation before — and regardless of —
    // whether the declaration was ever stored, and the failure message rendered on a
    // screen they had already left.
    setSubmitting(true)
    const result = await handleAllergenSubmit()
    setSubmitting(false)
    if (!result) return          // stay put; submitError is rendered on this screen
    // The venue-review state resets with the revision. A review of the PRIOR declaration
    // cannot establish that the venue has seen this one, so the poll restarts against the
    // new row id — whose kitchen_ack_at is null until the venue reviews the correction.
    setReviewedAt(null)
    setWasCorrected(!!correcting)
    setCorrecting(null)
    setReceipt(result)
    go('alwait')
  }

  // ══════════════════════════════════════════════════════════════
  // URGENT HOLD
  // ══════════════════════════════════════════════════════════════
  /**
   * Press-and-hold for emergency help.
   *
   * The hold itself only ever says "Keep holding…". Completing it moves to "Sending…", and
   * only the RESULT of the write may move past that: "Sent to staff" on a confirmed insert,
   * a plain failure line otherwise. Previously the button read "Alerting staff…" at 50% of
   * the hold — before anything had been written — and "Help Is On the Way" the moment the
   * hold completed, whether or not the request ever landed.
   */
  const startHold = () => {
    // In flight, or already sent: a touch must not start a second emergency request. A
    // repeat is only possible through the explicit "Send again" control below.
    if (urgentInFlight.current || holdPhase === 4) return
    const start = Date.now()
    setHoldPhase(0)
    const tick = () => {
      const p = Math.min((Date.now() - start) / 3000, 1)
      setHoldProgress(p)
      if (p >= 0.5) setHoldPhase(2)
      else if (p >= 0.15) setHoldPhase(1)
      if (p >= 1) {
        urgentInFlight.current = true
        setHoldPhase(3)
        handleUrgentSubmit().then(ok => {
          urgentInFlight.current = false
          setHoldPhase(ok ? 4 : 5)
          if (!ok) setHoldProgress(0)
          if (ok) showToast('Emergency request sent to staff')
          // On failure submitError is set and the guest stays here, told to wave for help;
          // nothing claims anyone was reached.
        })
        return
      }
      holdRAF.current = requestAnimationFrame(tick)
    }
    holdRAF.current = requestAnimationFrame(tick)
  }

  /** Explicit, separate choice to raise another emergency request after one was sent. */
  const resetHoldForResend = () => { setHoldPhase(0); setHoldProgress(0) }

  const endHold = () => {
    if (holdRAF.current) cancelAnimationFrame(holdRAF.current)
    // Lifting the finger after the hold completed must not wipe the result off the screen.
    if (urgentInFlight.current) return
    setHoldPhase(ph => (ph >= 4 ? ph : 0))
    setHoldProgress(pr => (pr >= 1 ? pr : 0))
  }

  // ══════════════════════════════════════════════════════════════
  // ERROR SCREENS
  // ══════════════════════════════════════════════════════════════
  if (appError) {
    const msgs: Record<string,{title:string,body:string}> = {
      invalid_qr: {title:'Invalid QR Code', body:'Please scan the QR code at your table again.'},
      // A valid code for a service point that cannot take part in service right now —
      // retired, replaced, not yet verified, or a table taken out of service. Honest, and
      // careful not to suggest anything has been sent anywhere.
      code_unavailable: {title:"Happy Chair isn't available at this table right now",
        body:'Please ask your server for assistance.'},
      // Phase 2A ships permanent identity and resolution. Guest actions keyed by a
      // permanent code arrive with the guest flow, so a recognised marker says what is
      // true rather than offering buttons that cannot work yet.
      code_recognised: {title:'This table is recognised',
        body:'Happy Chair service is not enabled for this marker yet. Please ask your server for assistance.'},
      venue_not_found: {title:'Venue Not Found', body:'We could not find this venue. Please alert your server.'},
      asset_not_found: {title:'Table Not Found', body:'Please scan the QR code at your table again or alert your server.'},
    }
    const m = msgs[appError] || msgs.invalid_qr
    return (
      <div className="card" style={{textAlign:'center',padding:'40px 24px'}}>
        <div style={{marginBottom:'12px',display:'flex',justifyContent:'center'}} aria-hidden="true">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
            <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
          </svg>
        </div>
        <div className="ot">{m.title}</div>
        <div className="os">{m.body}</div>
      </div>
    )
  }

  if (loading || screen === 'loading') {
    return (
      <div className="card" style={{padding:'22px 16px 20px'}}>
        <div className="sk" style={{width:'76px',height:'76px',borderRadius:'16px',margin:'0 auto 6px'}}/>
        <div className="sk" style={{width:'140px',height:'18px',borderRadius:'6px',margin:'0 auto'}}/>
        <div className="sk" style={{width:'100px',height:'12px',borderRadius:'4px',margin:'0 auto 8px'}}/>
        <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'8px'}}>
          {[1,2,3,4].map(i => <div key={i} className="sk" style={{height:'88px',borderRadius:'14px'}}/>)}
        </div>
      </div>
    )
  }

  if (screen === 'error') {
    return <div className="card" style={{padding:'32px 20px',textAlign:'center'}}><div style={{color:'var(--t1)'}}>{errorMessage}</div></div>
  }

  // ══════════════════════════════════════════════════════════════
  // RENDER
  // ══════════════════════════════════════════════════════════════
  return (
    <>
      {/* SPLASH */}
      {showSplash && (
        <div id="splash" style={{position:'fixed',inset:0,zIndex:9999,background:'var(--hc-canvas)',display:'flex',alignItems:'center',justifyContent:'center',transition:'opacity .7s,transform .7s',...(!showSplash?{opacity:0,transform:'scale(1.08)',pointerEvents:'none' as const}:{})}}>
          <svg width="90" height="112" viewBox="0 0 72.71 90.04" style={{animation:'logoIn .9s cubic-bezier(.34,1.2,.64,1) both'}}>
            <path fill="#22d3ee" d="M36.36,0C16.28,0,.6,16.3.01,36.36c-.64,21.77,29.31,48.22,35.31,53.29.61.52,1.48.52,2.08,0,5.96-4.98,35.31-30.65,35.31-53.31C72.71,16.27,56.43,0,36.36,0z" style={{opacity:0,animation:'fade .5s .4s forwards'}}/>
            <path fill="#fff" d="M25.11,17.28c0-1.61,1.3-2.91,2.91-2.91s2.91,1.3,2.91,2.91v12.86h13.77c1.61,0,2.91,1.3,2.91,2.91v14.3c0,1.6-1.3,2.91-2.91,2.91s-2.91-1.31-2.91-2.91v-11.4h-10.86v11.98c0,1.6-1.31,2.91-2.91,2.91s-2.91-1.31-2.91-2.91v-30.65z" style={{opacity:0,animation:'fade .4s .7s forwards'}}/>
            <path fill="#fff" d="M56.41,54.42c-3.84,7.64-11.53,12.39-20.07,12.39s-16.31-4.87-20.07-12.4c-.71-1.44-.12-3.18,1.31-3.9,1.44-.71,3.18-.12,3.9,1.31,2.77,5.57,8.61,9.18,14.86,9.18s12.02-3.52,14.87-9.19c.73-1.43,2.47-2.01,3.9-1.28,1.44.71,2.02,2.47,1.3,3.9z" style={{opacity:0,animation:'fade .4s .7s forwards'}}/>
          </svg>
        </div>
      )}

      {/* TOAST */}
      {toast && <div className="toast">{toast}</div>}

      {/* APP */}
      <div id="app" className={screen === 'main' ? 'guest-entry' : undefined} style={{opacity: appVisible ? 1 : 0, transition:'opacity .5s .15s'}}>

        {/* The restaurant is rehearsing at this table. Shown on every screen, not just the
            first, because whoever picks the phone up mid-flow has to know too. */}
        {/* AllergyShield carries its own rehearsal treatment: the full explanation once at
            entry, then the compact pill in its header. Rendering this banner as well put both
            on screen at the same time and ate the vertical space the flow needs. */}
        {rehearsal && screen !== 'allergy' && (
          <div className="rehearsal-bar">
            <span className="rehearsal-tag">REHEARSAL</span>
            <span>{venue?.name?.trim() || 'This venue'} is testing Happy Chair at this table. Anything you send reaches real staff.</span>
          </div>
        )}

        {/* ══ MAIN ══ */}
        {screen === 'main' && (
          <div className="card">
            <div className="guest-entry-controls">
              <label className="hc-appearance">
                Appearance
                <select data-hc-appearance defaultValue={document.documentElement.dataset.hcAppearance}>
                  <option value="device">Device setting</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </select>
              </label>
              <div className="ci-wrap">
                <button type="button" className="ci" onClick={() => go('urgent')} title="Urgent Help" aria-label="Urgent help">
                  <span className="hand" aria-hidden="true"><HandIcon/></span>
                </button>
              </div>
            </div>

            {/* Venue header */}
            <div className="vh">
              <div className="ib">
                {venueLogo
                  ? <img className="ib-img" src={venueLogo} alt="" onError={() => setVenueLogo(null)}/>
                  : venue?.name?.charAt(0) || 'H'}
              </div>
              {/* The demo venue's name used to render here whenever the venue row had not
                  loaded — so a guest at any restaurant could be shown "Happy Bistro" on
                  their own table's screen. When we do not know whose dining room this is,
                  the only honest thing to show is the product. */}
              <div className="vn">{venue?.name || 'Happy Chair'}</div>
              {/* Same defect, adjacent line: a guest whose table had not resolved was told
                  they were at "T1 · Dining Room" — a table number that may not exist here,
                  which they could then repeat to a server. Show the table only when we
                  actually know it. */}
              {(asset?.label || asset?.zone) && (
                <div className="vt">{[asset?.label, asset?.zone].filter(Boolean).join(' · ')}</div>
              )}
            </div>

            {/* Service buttons */}
            <div className="bg">
              {svcLabels.map((label, i) => {
                const bs = btnStates[i]
                const stage = bs ? requestStage(bs) : null
                const cls = stage === 'sending' || stage === 'sent' || stage === 'sent_untracked' ? 'sb pending'
                  : stage === 'accepted' || stage === 'done' ? 'sb accepted'
                  : stage === 'failed' ? 'sb failed' : 'sb'
                const text = bs ? requestLabel(bs, Date.now()) : ''
                // Elapsed time is shown only beside a plain "Sent" / "Sent again".
                const withElapsed = !!bs && (stage === 'sent' || stage === 'sent_untracked') && /^Sent( again)?$/.test(text)
                return (
                  <button key={i} className={cls} onClick={() => handleSvcTap(i)}
                    aria-label={stage ? `${label}: ${text}` : label}>
                    <div aria-hidden="true">{SvcIcons[svcIcons[i]]}</div>
                    <span className="sb-l">{label}</span>
                    <div className="sb-st" role="status">
                      {stage === 'sending' && <><div className="spinner"/>{text}</>}
                      {(stage === 'sent' || stage === 'sent_untracked') && bs && <>{withElapsed ? `${text} · ${fmtTime(bs.sentAt ?? bs.at)}` : text}</>}
                      {(stage === 'accepted' || stage === 'done') && <><div className="ck"><svg width="7" height="7" viewBox="0 0 12 12" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="10 3 5 9 2 6"/></svg></div>{text}</>}
                      {stage === 'failed' && <>{text}</>}
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Escalation */}
            <div className="esc">
              <button className="eb" onClick={() => { openAllergyFlow(false); go('allergy') }}>
                <ShieldIcon size={16}/> Food Allergy
              </button>
            </div>

            {/* Sentiment */}
            <div className="sent">
              <div className="sent-q">How's Everything?</div>
              <div className="sr">
                <button className="fx pos" disabled={submitting} onClick={() => submitSentiment(3)}><Face type="ok" size={20}/><span className="fx-t">I'm Happy</span></button>
                <button className="fx neu" disabled={submitting} onClick={() => submitSentiment(2)}><Face type="warn" size={20}/><span className="fx-t">It Was Okay</span></button>
                <button className="fx neg" disabled={submitting} onClick={() => submitSentiment(1)}><Face type="danger" size={20}/><span className="fx-t">Disappointed</span></button>
              </div>
            </div>

            {submitError && <div className="guest-entry-error">{submitError}</div>}
          </div>
        )}

        {/* ══ SENTIMENT RESULT ══
            One component for all three answers. Every line here states only what the write
            established: the rating is with the team. It used to promise "A server is coming
            by" (2) and "A manager is on the way now" (1) — nothing dispatches anyone from a
            rating, and no guest-readable state exists that could show it. It also offered a
            "Leave a Review" button with no action. Progress is shown only once real
            ownership/resolution timestamps are exposed to the guest (contract C8). */}
        {(screen === 'happy' || screen === 'okay' || screen === 'sad') && (() => {
          const kind = screen
          const face = kind === 'happy' ? 'ok' : kind === 'okay' ? 'warn' : 'danger'
          const tone = kind === 'happy' ? 'var(--ok)' : kind === 'okay' ? '#f59e0b' : 'var(--danger)'
          const glow = kind === 'happy' ? 'rgba(16,185,129,.35)' : kind === 'okay' ? 'rgba(245,158,11,.35)' : 'rgba(239,68,68,.35)'
          const title = kind === 'happy' ? "Glad You're Enjoying It" : kind === 'okay' ? 'Thanks for Telling Us' : "We're Sorry"
          const note = kind === 'okay' ? okayNote : sadNote
          const setNote = kind === 'okay' ? setOkayNote : setSadNote
          return (
            <div className="sc on" style={{position:'relative'}}>
              <CloseX onClick={() => go('main')}/>
              <div className="ob">
                <div className="of" style={{filter:`drop-shadow(0 0 24px ${glow})`}}><Face type={face} size={56}/></div>
                <div className="ot" style={{color:tone}}>{title}</div>
                <div className="os">Thanks — your feedback is with the team.</div>
                {kind !== 'happy' && (
                  <div className="os" style={{marginTop:'6px'}}>If you need something now, please ask any member of staff.</div>
                )}
                {kind !== 'happy' && canAddNote && (!noteSent ? (
                  <div className="ac" style={{borderColor: kind === 'okay' ? 'rgba(245,158,11,.25)' : 'rgba(239,68,68,.25)'}}>
                    <div className="ac-t">Want to Tell Us More?</div>
                    <div className="ac-s">Add a note to your feedback.</div>
                    <textarea className="ac-ta" aria-label="Your note" value={note} onChange={e=>setNote(e.target.value)}
                      placeholder={kind === 'okay' ? 'What could be better?' : 'What went wrong?'}/>
                    {submitError && <div role="alert" style={{color:'#fca5a5',fontSize:'13px',margin:'0 0 10px',textAlign:'center'}}>{submitError}</div>}
                    <button className="ac-btn" style={{background:tone,color: kind === 'okay' ? 'var(--bg)' : '#fff',width:'100%',border:'none',borderRadius:'10px',padding:'13px',minHeight:'44px',fontSize:'14px',fontWeight:700,cursor:notesSubmitting||!note.trim()?'not-allowed':'pointer',display:'flex',alignItems:'center',justifyContent:'center',gap:'7px',opacity:notesSubmitting||!note.trim()?.6:1}}
                      disabled={notesSubmitting||!note.trim()} onClick={() => sendFeedback(kind)}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
                      {notesSubmitting ? 'Sending…' : 'Send Note'}
                    </button>
                  </div>
                ) : (
                  <div className="ac" style={{borderColor: kind === 'okay' ? 'rgba(245,158,11,.25)' : 'rgba(239,68,68,.25)',textAlign:'center'}}>
                    <div style={{width:'40px',height:'40px',borderRadius:'50%',border:`2px solid ${tone}`,display:'flex',alignItems:'center',justifyContent:'center',margin:'0 auto 8px'}}>
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={tone} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
                    </div>
                    {/* Exactly what the write established — no acknowledgement or resolution
                        timeline, because the guest has no way to read either. */}
                    <div style={{color:tone,fontSize:'16px',fontWeight:700}}>Note added to your feedback</div>
                  </div>
                ))}
              </div>
            </div>
          )
        })()}

        {/* ══ ALLERGY — GUIDED FLOW ══ */}
        {screen === 'allergy' && (
          <div className="sc on">
            {/* The only persistent region. Back, where the guest is, and — while the venue
                is rehearsing — a compact marker that costs no vertical space. */}
            <div className="sc-head">
              <button className="sc-back" onClick={back} aria-label="Back">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
                Back
              </button>
              <span className="sc-head-title">
                {step === 'severity' && decl.length > 1
                  ? `${sevIdx + 1} of ${decl.length}`
                  : step === 'review' ? 'Review' : 'Allergies'}
              </span>
              {rehearsal && <span className="reh-pill">REHEARSAL</span>}
              <EmergencyButton onOpen={() => openUrgent('allergy')}/>
            </div>

            <div className="scr">
              <div className={`ptr${refreshing ? ' on spin' : ''}`}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="2" strokeLinecap="round"><path d="M21 12a9 9 0 11-3-6.7"/><path d="M21 3v6h-6"/></svg>
                {refreshing ? 'Checking for updates…' : 'Release to refresh'}
              </div>

              {/* ── 0 · REHEARSAL, in full, once ── */}
              {step === 'rehearsal' && (
                <div className="stp">
                  <div className="reh-mark">REHEARSAL</div>
                  <h1 className="stp-q">{venueName} is testing Happy Chair at this table.</h1>
                  <p className="stp-s">
                    Anything you send will reach real staff, but it will not be treated as a
                    guest visit.
                  </p>
                  <button className="sbtn" onClick={() => advance('rehearsal')}>Got it</button>
                </div>
              )}

              {/* ── 1 · FIRST NAME ── */}
              {step === 'name' && (
                <div className="stp">
                  <h1 className="stp-q">What&rsquo;s your first name?</h1>
                  <p className="stp-s">So {venueOrThe} knows who to look after.</p>
                  <input
                    className="fld" type="text" inputMode="text" autoComplete="given-name"
                    maxLength={40} placeholder="First name" value={guestFirstName}
                    onFocus={keepInView}
                    onBlur={() => { focusedField.current = null }}
                    onChange={e => setGuestFirstName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur() }}
                  />
                  <button
                    className="sbtn" disabled={!guestFirstName.trim()}
                    onClick={e => {
                      // Dismiss the keyboard BEFORE moving, so the next screen is not drawn
                      // into a viewport that is about to change size under it.
                      ;(e.currentTarget as HTMLButtonElement).blur()
                      const f = document.querySelector('.fld') as HTMLElement | null
                      f?.blur()
                      setTimeout(() => advance('name'), 60)
                    }}>
                    Continue
                  </button>
                  {!guestFirstName.trim() && <p className="stp-hint">Please add your first name to continue.</p>}
                </div>
              )}

              {/* ── 2 · ALLERGENS ── */}
              {step === 'allergens' && (
                <div className="stp">
                  <h1 className="stp-q">What are you allergic to?</h1>
                  <p className="stp-s">Choose as many as you need.</p>

                  <div className="srw" ref={searchRef}>
                    <svg className="sri" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                    <input className="srb" type="text" placeholder="Search — butter, fish stock, gluten…" maxLength={60} autoComplete="off"
                      value={allergenSearch}
                      onFocus={keepInView}
                      onBlur={() => { focusedField.current = null }}
                      onChange={e => { setAllergenSearch(e.target.value); setShowSearchResults(true) }}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && allergenSearch.trim()) {
                          const match = ALLERGEN_DB.find(a => a.n.toLowerCase() === allergenSearch.toLowerCase())
                          if (match) selectAllergen(match.n)
                          else { selectAllergen(allergenSearch.charAt(0).toUpperCase() + allergenSearch.slice(1)); showToast(`"${allergenSearch}" — will be reviewed for database`) }
                          setAllergenSearch(''); setShowSearchResults(false)
                        }
                      }}
                    />
                    {showSearchResults && allergenSearch.length > 0 && (
                      <div className="srl open">
                        {searchResults.map(m => (
                          <div className="srl-i" key={m.n} onClick={() => { selectAllergen(m.n); setAllergenSearch(''); setShowSearchResults(false) }}>
                            <span className="srl-n">{m.n}</span><span className="srl-c">{m.c}</span>
                          </div>
                        ))}
                        {!ALLERGEN_DB.some(a => a.n.toLowerCase() === allergenSearch.toLowerCase()) && allergenSearch.length > 1 && (
                          <div className="srl-new" onClick={() => {
                            const cap = allergenSearch.charAt(0).toUpperCase() + allergenSearch.slice(1)
                            selectAllergen(cap); setAllergenSearch(''); setShowSearchResults(false)
                            showToast(`"${cap}" — will be reviewed for database`)
                          }}>
                            Add &ldquo;{allergenSearch.charAt(0).toUpperCase() + allergenSearch.slice(1)}&rdquo;
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Selection happens on the control the guest touched. Nothing opens
                      elsewhere and nothing has to be found. */}
                  <div className="chips">
                    {PRESETS.map(p => {
                      const added = decl.some(d => d.name === p)
                      return (
                        <button key={p} className={`chip${added ? ' added' : ''}`}
                          aria-pressed={added}
                          onClick={() => {
                            const i = decl.findIndex(d => d.name === p)
                            if (i >= 0) removeDecl(i); else selectAllergen(p)
                          }}>
                          {added && <span className="chip-tick" aria-hidden="true">✓</span>}{p}
                        </button>
                      )
                    })}
                  </div>

                  {decl.length > 0 && (
                    <div className="seld">
                      <div className="seld-h">Selected</div>
                      {decl.map((d, i) => (
                        <div className="seld-i" key={d.name}>
                          <span>{d.name}</span>
                          <button className="seld-x" aria-label={`Remove ${d.name}`}
                            onClick={() => removeDecl(i)}>✕</button>
                        </div>
                      ))}
                    </div>
                  )}

                  <button className="sbtn" disabled={decl.length === 0} onClick={() => advance('allergens')}>
                    Continue{decl.length > 0 ? ` (${decl.length})` : ''}
                  </button>
                  {decl.length === 0 && <p className="stp-hint">Choose at least one to continue.</p>}
                </div>
              )}

              {/* ── 3 · SEVERITY, one allergy at a time ── */}
              {step === 'severity' && decl[sevIdx] && (
                <div className="stp">
                  {decl.length > 1 && <div className="stp-prog">{sevIdx + 1} of {decl.length}</div>}
                  <h1 className="stp-q">How serious is your {decl[sevIdx].name.toLowerCase()} allergy?</h1>
                  <div className="opts">
                    {SEV.map(r => {
                      const on = decl[sevIdx].risk === r.v
                      return (
                        <button key={r.v} className={`opt opt--${r.tone}${on ? ' on' : ''}`}
                          aria-pressed={on}
                          onClick={() => updateDecl(sevIdx, { risk: r.v })}>
                          <span className="opt-tick" aria-hidden="true">{on ? '✓' : ''}</span>
                          <span className="opt-body">
                            <span className="opt-l">{r.l}</span>
                            <span className="opt-d">{r.d}</span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                  {/* Deliberately not auto-advancing: this is a safety answer and the guest
                      confirms it. */}
                  <button className="sbtn" disabled={!decl[sevIdx].risk} onClick={() => advance('severity')}>
                    Continue
                  </button>
                  {!decl[sevIdx].risk && <p className="stp-hint">Choose one to continue.</p>}
                </div>
              )}

              {/* ── 4 · CROSS-CONTACT, its own question ── */}
              {step === 'cross' && (
                <div className="stp">
                  <h1 className="stp-q">Do you need {venueName} to avoid cross-contact?</h1>
                  <p className="stp-s">
                    This means keeping your food away from the allergen during preparation,
                    including shared surfaces, utensils or equipment.
                  </p>
                  <div className="opts">
                    <button className={`opt${crossContact === true ? ' on' : ''}`}
                      aria-pressed={crossContact === true} onClick={() => setCrossContact(true)}>
                      <span className="opt-tick" aria-hidden="true">{crossContact === true ? '✓' : ''}</span>
                      <span className="opt-body"><span className="opt-l">Yes, avoid cross-contact</span></span>
                    </button>
                    <button className={`opt${crossContact === false ? ' on' : ''}`}
                      aria-pressed={crossContact === false} onClick={() => setCrossContact(false)}>
                      <span className="opt-tick" aria-hidden="true">{crossContact === false ? '✓' : ''}</span>
                      <span className="opt-body"><span className="opt-l">No</span></span>
                    </button>
                  </div>
                  <button className="sbtn" disabled={crossContact === null} onClick={() => advance('cross')}>
                    Continue
                  </button>
                  {crossContact === null && <p className="stp-hint">Choose one to continue.</p>}
                </div>
              )}

              {/* ── 5 · ANYTHING ELSE ── */}
              {step === 'note' && (
                <div className="stp">
                  <h1 className="stp-q">Anything else {venueOrThe} should know?</h1>
                  <p className="stp-s">Optional.</p>
                  <textarea className="fld fld--area" value={allergenNotes}
                    onFocus={keepInView}
                    onBlur={() => { focusedField.current = null }}
                    placeholder="Example: I react to shared fryer oil."
                    onChange={e => setAllergenNotes(e.target.value)}/>
                  <button className="sbtn" onClick={() => advance('note')}>Continue</button>
                  <button className="lbtn" onClick={() => { setAllergenNotes(''); advance('note') }}>Skip</button>
                </div>
              )}

              {/* ── 6 · REVIEW ── */}
              {step === 'review' && (
                <div className="stp">
                  <h1 className="stp-q">Review what you&rsquo;re telling {venueName}</h1>

                  <div className="rv">
                    <div className="rv-h">Your name<button className="rv-e" onClick={() => editFromReview('name')}>Edit</button></div>
                    <div className="rv-v">{guestFirstName.trim() || '—'}</div>
                  </div>

                  <div className="rv">
                    <div className="rv-h">What you told us<button className="rv-e" onClick={() => editFromReview('allergens')}>Edit</button></div>
                    {decl.map((d, i) => (
                      <div className="rv-row" key={d.name}>
                        <span className="rv-n">{d.name}</span>
                        <span className="rv-sev">{sevLabel(d.risk) || 'Not set'}</span>
                        <button className="rv-e" onClick={() => editFromReview('severity', i)}>Edit</button>
                      </div>
                    ))}
                  </div>

                  <div className="rv">
                    <div className="rv-h">Cross-contact<button className="rv-e" onClick={() => editFromReview('cross')}>Edit</button></div>
                    <div className="rv-v">{crossContact === true ? 'Yes, avoid cross-contact' : crossContact === false ? 'No' : '—'}</div>
                  </div>

                  <div className="rv">
                    <div className="rv-h">Anything else<button className="rv-e" onClick={() => editFromReview('note')}>Edit</button></div>
                    <div className="rv-v">{allergenNotes.trim() || 'Nothing added'}</div>
                  </div>

                  {/* The record holds ONE level for the whole thing. Said out loud rather
                      than left for the guest to discover, or not discover. */}
                  <div className="rv rv--sent">
                    <div className="rv-h">What {venueOrThe} is told</div>
                    <div className="rv-sent">{sevLabel(sentSeverity || '') || '—'}</div>
                    <div className="rv-note">
                      Happy Chair sends one level for your table — the most serious one you chose.
                    </div>
                  </div>

                  {correcting && <div className="stp-note">Updating this will mean {venueOrThe} looks at it again.</div>}
                  {submitError && <div className="stp-err">{submitError}</div>}

                  {/* Short, read where the decision is made. Not a scrolling agreement:
                      a wall of text immediately before a safety action is read by nobody,
                      and consent nobody read is not consent. */}
                  <div className="dsc">
                    <div className="dsc-h">Before you send</div>
                    <p className="dsc-p">
                      Happy Chair will share the allergy information you provided with {venueName}{' '}
                      to help its staff respond to your request.
                    </p>
                    <p className="dsc-p">
                      Happy Chair does not determine whether food is safe for you and cannot
                      guarantee that a venue can prevent allergen exposure or cross-contact.
                      Always communicate directly with staff about your allergy.
                    </p>
                    <label className="dsc-ack">
                      <input type="checkbox" checked={shareAck} onChange={e => setShareAck(e.target.checked)}/>
                      <span className="dsc-box" aria-hidden="true">{shareAck ? '✓' : ''}</span>
                      <span className="dsc-ack-t">I understand and want to share this information with {venueName}.</span>
                    </label>
                  </div>

                  <div className="sbtn-note">Happy Chair will send this to {venueName}.</div>
                  <button className="sbtn" onClick={trySubmit} disabled={submitting || !shareAck}>
                    <ShieldIcon size={18} color="var(--bg)"/> {submitting ? 'Sending…' : `Tell ${venueName}`}
                  </button>
                  {!shareAck && <p className="stp-hint">Please tick the box above to send.</p>}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ══ ALLERGY RECEIPT ══ */}
        {/* Reachable ONLY after a successful INSERT (see trySubmit). States exactly one
            fact: Happy Chair durably holds the declaration for this venue. It deliberately
            does NOT claim a server was notified, a kitchen display received it, or any
            venue employee has seen it — none of those events has occurred, and two of them
            have no implementation at all. The previous copy read "Your server has been
            notified" above a spinner reading "Waiting for confirmation…", which promised a
            state change that could never arrive: this app holds no realtime subscription
            and never re-reads the row. */}
        {screen === 'alwait' && (
          <div className="sc on" style={{position:'relative'}}>
            <div className="sc-head sc-head--bare">
              <span className="sc-head-title">Allergies</span>
              <EmergencyButton onOpen={() => openUrgent('alwait')}/>
            </div>
            <CloseX onClick={() => go('main')}/>
            <div className="ob">
              <div className="wi"><ShieldIcon size={28}/></div>
              {/* Two provenance states, one screen. State 1 is proven by the INSERT; state 2
                  only by a database-persisted kitchen_ack_at. State 2 says REVIEW and nothing
                  more — no employee name (attribution is a device string until Track B), no
                  server notification, no preparation, no verification, no safety claim. */}
              <div className="ot" style={{color:'#f59e0b'}}>{reviewedAt ? `Reviewed by ${venueName}` : wasCorrected ? 'Update Sent' : 'Allergy Information Sent'}</div>
              <div className="os">{reviewedAt
                ? `${venueOrThe} has reviewed your allergy information.`
                : wasCorrected
                  ? `Happy Chair received your updated allergy information for ${venueName}.`
                  : `Happy Chair received your allergy information for ${venueName}.`}</div>
              {/* Faithful echo of what the database accepted — the guest's own allergen
                  names and their own severity wording from the picker (SEV[].l). No new
                  safety vocabulary is introduced here. */}
              {receipt && (
                <div style={{marginTop:'18px',background:'var(--s1)',border:'1px solid var(--b)',borderRadius:'12px',padding:'14px 18px',maxWidth:'320px',width:'100%'}}>
                  <div style={{fontSize:'15px',fontWeight:600,color:'var(--t1)',textAlign:'center',lineHeight:1.5}}>
                    {receipt.allergens.join(', ')}
                    <span style={{color:'var(--t2)',margin:'0 6px'}}>·</span>
                    <span className={`sev-txt sev-txt--${SEV.find(x => x.v === receipt.severity)?.tone ?? 'plain'}`}>
                      {SEV.find(x => x.v === receipt.severity)?.l ?? receipt.severity}
                    </span>
                  </div>
                </div>
              )}
              {/* A correction does not edit the declaration Happy Chair holds — it creates a
                  new current one and supersedes the old, which stays in the record along
                  with every action taken against it. */}
              <div
                onClick={() => { if (receipt) { setCorrecting(receipt.id); openAllergyFlow(true); go('allergy') } }}
                style={{marginTop:'20px',fontSize:'14px',color:'var(--t2)',cursor:'pointer',textDecoration:'underline',textUnderlineOffset:'3px'}}
              >
                Need to make a change? Update your allergy information
              </div>

              {/* PASSPORT — entry point only.
                  Deliberately below the receipt and visually secondary: what just happened is
                  the guest telling this venue, and that must not be crowded by a pitch. It
                  stores nothing, collects nothing and claims nothing has been saved, because
                  nothing has. Passport data must never become a declaration on its own — a
                  guest tells a venue, explicitly, every visit. */}
              <PassportCard onOpen={() => setPassportOpen(true)}/>
            </div>
          </div>
        )}

        {/* PASSPORT OVERVIEW — a preview of something not yet built.
            It takes no input and writes nothing. The one thing it must not do is imply a
            profile now exists, so it says plainly that setup is not available yet. */}
        {passportOpen && (
          <div className="sc on" style={{position:'fixed',inset:0,zIndex:80,background:'var(--bg)'}}>
            <div className="sc-head">
              <button className="sc-back" onClick={() => setPassportOpen(false)} aria-label="Back">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
                Back
              </button>
              <span className="sc-head-title">Passport</span>
              {/* Reachable only from the receipt, so that is where the emergency screen returns. */}
              <EmergencyButton onOpen={() => { setPassportOpen(false); openUrgent('alwait') }}/>
            </div>
            <div className="scr">
              <div className="stp">
                <h1 className="stp-q">Happy Chair Passport</h1>
                <p className="stp-s">Your allergies. Ready when you are.</p>

                <p className="psp-body">
                  Save your allergy information once. At participating Happy Chair venues,
                  review it and choose when to share it.
                </p>
                <p className="psp-body">
                  You stay in control. Nothing is shared automatically.
                </p>

                {/* A state, not an action — there is no set-up affordance here because there is
                    nothing to set up yet. The line beneath it says so outright rather than
                    leaving a guest to infer it from the absence of a button. One line, no box. */}
                <div className="psp-soon">Coming soon</div>
                <p className="psp-yet">Nothing is saved to Passport yet.</p>

                <button className="sbtn" onClick={() => setPassportOpen(false)}>Back to your confirmation</button>
              </div>
            </div>
          </div>
        )}

        {/* ══ URGENT ══ */}
        {screen === 'urgent' && (
          <div className="sc on" style={{position:'relative'}}>
            <CloseX onClick={() => { endHold(); go(urgentReturn); setUrgentReturn('main') }}/>
            <div className="ob">
              <div className="alert-icon"><HandIcon/></div>
              <div className="ot" style={{color:'var(--danger)'}}>Need Help Right Now?</div>
              <div className="os">Holding the button sends an emergency request to staff.</div>
              <div style={{maxWidth:'320px',width:'100%',margin:'24px auto 0'}}>
                <div style={{position:'relative',marginBottom:'8px'}}>
                  <button className="hld" style={{background:'var(--danger)',color:'#fff'}}
                    onMouseDown={startHold} onMouseUp={endHold} onMouseLeave={endHold}
                    onTouchStart={startHold} onTouchEnd={endHold} onTouchCancel={endHold}>
                    <div className="hld-fill" style={{width:`${holdProgress*100}%`}}/>
                    <span style={{position:'relative',zIndex:1}}>
                      {holdPhase === 5 ? "Couldn't confirm. Hold to try again."
                        : holdPhase === 4 ? 'Sent to Staff'
                        : holdPhase === 3 ? 'Sending…'
                        : holdPhase >= 1 ? 'Keep holding…'
                        : 'Press and Hold for Immediate Help'}
                    </span>
                  </button>
                  <div className="hld-progress"><div className="hld-bar" style={{width:`${holdProgress*100}%`}}/></div>
                </div>
                {/* Says only what is true at each moment: nothing about who is alerted, and
                    nothing past "Sending…" until the write has answered. */}
                <div role="status" style={{color: holdPhase === 5 ? 'var(--danger)' : holdPhase >= 1 ? 'var(--t1)' : 'var(--t2)', fontSize:'14px',textAlign:'center',fontWeight:500,minHeight:'20px',transition:'color .2s'}}>
                  {holdPhase === 5 ? "Couldn't confirm it reached staff. Please wave for help."
                    : holdPhase === 4 ? 'Sent to staff as an emergency request.'
                    : holdPhase === 3 ? 'Sending your emergency request…'
                    : holdPhase >= 1 ? 'Keep holding…'
                    : 'Hold for 3 seconds.'}
                </div>
                {/* The sent result stays until the guest leaves this screen. Sending another
                    emergency request is a deliberate second choice, then a second hold. */}
                {holdPhase === 4 && (
                  <button type="button" className="txt-link" style={{display:'block',margin:'14px auto 0',minHeight:'44px'}}
                    onClick={resetHoldForResend}>
                    Send again
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

      </div>
    </>
  )
}

export default App
