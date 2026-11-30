/**
 * Decides whether the bot itself is inside the Google Meet call.
 *
 * A tile that belongs to someone else is not evidence. The waiting room and the pre-join
 * screen can both render other people's tiles. Admission requires the bot's own tile, an
 * in-call control that the lobby does not show, no join button, and no waiting-room copy.
 */

export const WAITING_PHRASES = [
  "Asking to be let in",
  "You'll join the call when someone lets you in",
  "You'll join when someone lets you in",
  "Waiting for the host to join",
  "Waiting for the host to let you in",
  "Please wait until a meeting host brings you into the call",
  "Waiting for someone to let you in",
  "Someone will let you in soon",
  "Someone in the meeting will let you in",
  "You're in the waiting room",
  "You are in the waiting room",
  "The host will let you in",
  "Waiting to be let in",
  "Please wait to be admitted",
  "Asking to join",
  "Request sent",
  "Your request to join was sent",
] as const;

export const DENIED_PHRASES = [
  "denied your request",
  "You were denied",
  "not allowed to join",
] as const;

export const NO_RESPONSE_PHRASES = ["No one responded to your request to join"] as const;

export const NOT_FOUND_PHRASES = [
  "Check your meeting code",
  "Invalid video call name",
  "Your meeting code has expired",
] as const;

export const BLOCKED_PHRASES = ["You can't join this video call"] as const;

/** Aria-label fragments that exist on the in-call toolbar, not on the pre-join screen. */
export const IN_CALL_CONTROLS = [
  "raise hand",
  "lower hand",
  "present now",
  "share screen",
  "stop presenting",
  "caption",
  "chat with everyone",
  "show everyone",
  "people",
] as const;

export type AdmissionProbe = {
  waiting: boolean;
  /** "Connecting..." is not a waiting-room phrase, but it is not admission either. */
  connecting: boolean;
  denied: boolean;
  noResponse: boolean;
  notFound: boolean;
  blocked: boolean;
  /** A visible tile marked as the local participant (`data-self-name`). */
  selfPresent: boolean;
  /** Visible tiles that are not the local participant. Never sufficient on their own. */
  otherParticipantCount: number;
  inCallControl: boolean;
  joinButtonVisible: boolean;
};

export type AdmissionStatus =
  | "admitted"
  | "waiting"
  | "pending"
  | "denied"
  | "no-response"
  | "not-found"
  | "blocked";

export type AdmissionVerdict = { status: AdmissionStatus; reason: string };

const FAILURES: { key: keyof AdmissionProbe; status: AdmissionStatus; reason: string }[] = [
  { key: "denied", status: "denied", reason: "the host denied the request to join" },
  { key: "noResponse", status: "no-response", reason: "no one admitted the bot" },
  { key: "notFound", status: "not-found", reason: "the meeting does not exist" },
  {
    key: "blocked",
    status: "blocked",
    reason: 'Meet refused this browser ("You can\'t join this video call")',
  },
];

export function judgeAdmission(probe: AdmissionProbe): AdmissionVerdict {
  for (const failure of FAILURES) {
    if (probe[failure.key]) return { status: failure.status, reason: failure.reason };
  }
  if (probe.waiting) return { status: "waiting", reason: "the waiting room is still on screen" };
  if (probe.joinButtonVisible) {
    return { status: "pending", reason: "the join button is still visible" };
  }
  if (probe.connecting && !probe.selfPresent) {
    return { status: "pending", reason: "the call is still connecting" };
  }
  if (probe.selfPresent && probe.inCallControl) {
    return {
      status: "admitted",
      reason: "the bot's own tile and the in-call controls are visible",
    };
  }
  if (probe.otherParticipantCount > 0) {
    return {
      status: "pending",
      reason: "other people are visible, but the bot's own tile is not",
    };
  }
  return { status: "pending", reason: "the in-call controls are not visible yet" };
}

/**
 * Runs inside the Meet page. Returns flags only: the meeting text itself never leaves the tab.
 * Argument-free so it can be evaluated as a Playwright expression.
 */
export function admissionProbeScript(): string {
  const payload = JSON.stringify({
    waiting: WAITING_PHRASES,
    denied: DENIED_PHRASES,
    noResponse: NO_RESPONSE_PHRASES,
    notFound: NOT_FOUND_PHRASES,
    blocked: BLOCKED_PHRASES,
    controls: IN_CALL_CONTROLS,
  });
  return `() => {
    const phrases = ${payload};
    const body = ((document.body && document.body.innerText) || "").toLowerCase();
    const has = (list) => list.some((phrase) => body.includes(String(phrase).toLowerCase()));
    const shown = (el) => {
      if (!el) return false;
      for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
        if (node.hidden) return false;
        const style = window.getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden") return false;
      }
      return true;
    };
    let selfPresent = false;
    let otherParticipantCount = 0;
    for (const tile of document.querySelectorAll("[data-participant-id], [data-self-name]")) {
      if (!shown(tile)) continue;
      if (tile.hasAttribute("data-self-name")) selfPresent = true;
      else otherParticipantCount += 1;
    }
    let inCallControl = false;
    for (const el of document.querySelectorAll("button, [role='button']")) {
      if (!shown(el)) continue;
      const label = (el.getAttribute("aria-label") || "").toLowerCase();
      if (phrases.controls.some((hint) => label.includes(hint))) inCallControl = true;
    }
    return {
      waiting: has(phrases.waiting),
      connecting: body.includes("connecting..."),
      denied: has(phrases.denied),
      noResponse: has(phrases.noResponse),
      notFound: has(phrases.notFound),
      blocked: has(phrases.blocked),
      selfPresent,
      otherParticipantCount,
      inCallControl,
    };
  }`;
}
