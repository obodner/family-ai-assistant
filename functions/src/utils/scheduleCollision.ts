import {GoogleGenAI, Type} from "@google/genai";
import {Firestore} from "firebase-admin/firestore";

export interface ExistingCalendarEvent {
  id?: string;
  summary: string;
  startIso: string;
  endIso: string;
  location?: string;
  isAllDay?: boolean;
  transparency?: string;
}

export interface CalendarEventCandidate {
  title: string;
  startIso: string;
  endIso: string;
  location?: string;
  excludeEventId?: string;
}

export type TravelEstimatorFn = (
  fromLocation: string,
  toLocation: string
) => Promise<number | null>;

const VIRTUAL_LOC_RE =
  /zoom|meet\.google|teams\.microsoft|webex|skype|online|וירטואלי|זום|אונליין/i;

const KNOWN_CITY_PAIRS: Array<[string[], string[], number]> = [
  [["תל אביב", "tel aviv", "ת\"א"], ["חיפה", "haifa"], 80],
  [["תל אביב", "tel aviv", "ת\"א"], ["ירושלים", "jerusalem"], 65],
  [["תל אביב", "tel aviv", "ת\"א"], ["באר שבע", "beer sheva"], 85],
  [["תל אביב", "tel aviv", "ת\"א"], ["אילת", "eilat"], 240],
  [["חיפה", "haifa"], ["ירושלים", "jerusalem"], 110],
  [["חיפה", "haifa"], ["באר שבע", "beer sheva"], 145],
  [["ירושלים", "jerusalem"], ["באר שבע", "beer sheva"], 85],
  [["חיפה", "haifa"], ["נתניה", "netanya"], 45],
  [["תל אביב", "tel aviv", "ת\"א"], ["נתניה", "netanya"], 35],
];

/**
 * Checks whether a location string represents a physical place rather than
 * an empty field or a virtual meeting link.
 * @param {string | undefined} loc Location string.
 * @return {boolean} True if physical location.
 */
export function isPhysicalLocation(loc?: string): boolean {
  if (!loc) return false;
  const trimmed = loc.trim();
  if (trimmed.length < 2) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  return !VIRTUAL_LOC_RE.test(trimmed);
}

/**
 * Normalizes a location string for comparison.
 * @param {string} loc Raw location.
 * @return {string} Normalized string.
 */
function normalizeLoc(loc: string): string {
  return loc.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Fast local lookup for well-known inter-city driving times in Israel.
 * @param {string} a Origin location.
 * @param {string} b Destination location.
 * @return {number | null} Estimated minutes or null if unknown.
 */
export function lookupKnownTravelMinutes(
  a: string,
  b: string
): number | null {
  const na = normalizeLoc(a);
  const nb = normalizeLoc(b);
  for (const [groupA, groupB, mins] of KNOWN_CITY_PAIRS) {
    const aIn1 = groupA.some((k) => na.includes(k));
    const bIn2 = groupB.some((k) => nb.includes(k));
    const aIn2 = groupB.some((k) => na.includes(k));
    const bIn1 = groupA.some((k) => nb.includes(k));
    if ((aIn1 && bIn2) || (aIn2 && bIn1)) {
      return mins;
    }
  }
  return null;
}

/**
 * Option A travel estimator: uses fast city-pair lookup first, then
 * falls back to gemini-3.8-flash geographic estimation.
 *
 * @param {string} fromLocation Origin address/city.
 * @param {string} toLocation Destination address/city.
 * @param {string} [projectId] GCP project ID.
 * @param {string} [vertexLocation] Vertex AI region.
 * @return {Promise<number | null>} Estimated driving minutes or null.
 */
export async function estimateTravelMinutesOptionA(
  fromLocation: string,
  toLocation: string,
  projectId?: string,
  vertexLocation?: string
): Promise<number | null> {
  const known = lookupKnownTravelMinutes(fromLocation, toLocation);
  if (known !== null) return known;

  try {
    const ai = new GoogleGenAI({
      vertexai: true,
      project: projectId || process.env.GCLOUD_PROJECT || "familyai-assistant",
      location: vertexLocation || process.env.VERTEX_LOCATION || "eu",
    });
    const res = await ai.models.generateContent({
      model: "gemini-3.8-flash",
      contents: [
        {
          role: "user",
          parts: [
            {
              text:
                "Estimate typical driving time in minutes between these two " +
                `locations: "${fromLocation}" and "${toLocation}". ` +
                "If they are in the same neighborhood or unknown, return 0.",
            },
          ],
        },
      ],
      config: {
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            minutes: {type: Type.INTEGER},
          },
          required: ["minutes"],
        },
      },
    });
    const parsed = JSON.parse(res.text || "{}") as {minutes?: number};
    if (typeof parsed.minutes === "number" && parsed.minutes > 0) {
      return Math.min(600, Math.round(parsed.minutes));
    }
  } catch {
    // Non-fatal fallback
  }
  return null;
}

/**
 * Formats an ISO timestamp as HH:MM in Asia/Jerusalem.
 * @param {string} iso ISO datetime string.
 * @return {string} Formatted HH:MM string.
 */
function formatJerusalemTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleTimeString("he-IL", {
    timeZone: "Asia/Jerusalem",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/**
 * Returns the hour (0-23) in Asia/Jerusalem for an ISO timestamp.
 * @param {string} iso ISO datetime string.
 * @return {number | null} Local hour or null if invalid.
 */
function getJerusalemHour(iso: string): number | null {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jerusalem",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(dt);
  const hourStr = parts.find((p) => p.type === "hour")?.value;
  if (!hourStr) return null;
  const h = Number(hourStr);
  return Number.isNaN(h) ? null : h % 24;
}

/**
 * Runs all Calendar collision and feasibility checks:
 * 1. Overlapping timed events
 * 2. Infeasible travel time between physical locations (±2h window)
 * 3. All-day busy events on that date
 * 4. Unusual hours (23:00-06:00)
 * 5. Family shared events (if enabled) + same-turn batch events
 *
 * @param {CalendarEventCandidate} candidate Proposed event.
 * @param {ExistingCalendarEvent[]} existingEvents Events in day window.
 * @param {TravelEstimatorFn} [travelEstimator] Optional travel estimator.
 * @return {Promise<string[]>} List of Hebrew warning strings.
 */
export async function detectCalendarCollisions(
  candidate: CalendarEventCandidate,
  existingEvents: ExistingCalendarEvent[],
  travelEstimator: TravelEstimatorFn = (a, b) =>
    estimateTravelMinutesOptionA(a, b)
): Promise<string[]> {
  const warnings: string[] = [];
  const newStart = Date.parse(candidate.startIso);
  const newEnd = Date.parse(candidate.endIso);
  if (Number.isNaN(newStart) || Number.isNaN(newEnd)) {
    return warnings;
  }

  const newDateKey = new Date(newStart).toLocaleDateString("en-CA", {
    timeZone: "Asia/Jerusalem",
  });

  // Scenario 5: Unusual hours (23:00-06:00)
  const localHour = getJerusalemHour(candidate.startIso);
  if (localHour !== null && (localHour >= 23 || localHour < 6)) {
    warnings.push(
      `שעה חריגה (${formatJerusalemTime(candidate.startIso)}) — ` +
        "האם הכוונה הייתה לשעות היום?"
    );
  }

  const adjacentTravelChecks: Array<{
    other: ExistingCalendarEvent;
    gapMinutes: number;
    fromLoc: string;
    toLoc: string;
  }> = [];

  for (const ev of existingEvents) {
    if (candidate.excludeEventId && ev.id === candidate.excludeEventId) {
      continue;
    }
    if (ev.transparency === "transparent") {
      continue;
    }

    // Scenario 4: All-day busy events
    if (ev.isAllDay) {
      const evStartKey = ev.startIso.slice(0, 10);
      const evEndKey = ev.endIso.slice(0, 10);
      if (newDateKey >= evStartKey && newDateKey < evEndKey) {
        warnings.push(`אירוע יום שלם בתאריך זה: "${ev.summary}".`);
      }
      continue;
    }

    const evStart = Date.parse(ev.startIso);
    const evEnd = Date.parse(ev.endIso);
    if (Number.isNaN(evStart) || Number.isNaN(evEnd)) continue;

    // Scenario 1: Overlapping time slots
    if (newStart < evEnd && newEnd > evStart) {
      const sFmt = formatJerusalemTime(ev.startIso);
      const eFmt = formatJerusalemTime(ev.endIso);
      const range = `${sFmt}-${eFmt}`;
      warnings.push(
        `התנגשות ביומן: "${ev.summary}" (${range}) חופף לזמן המבוקש.`
      );
      continue;
    }

    // Scenario 2: Adjacent physical locations within 2 hours
    const bothPhysical =
      isPhysicalLocation(candidate.location) && isPhysicalLocation(ev.location);
    if (bothPhysical) {
      const locA = candidate.location as string;
      const locB = ev.location as string;
      if (normalizeLoc(locA) !== normalizeLoc(locB)) {
        if (evEnd <= newStart) {
          const gapMinutes = Math.round((newStart - evEnd) / 60_000);
          if (gapMinutes <= 120) {
            adjacentTravelChecks.push({
              other: ev,
              gapMinutes,
              fromLoc: locB,
              toLoc: locA,
            });
          }
        } else if (newEnd <= evStart) {
          const gapMinutes = Math.round((evStart - newEnd) / 60_000);
          if (gapMinutes <= 120) {
            adjacentTravelChecks.push({
              other: ev,
              gapMinutes,
              fromLoc: locA,
              toLoc: locB,
            });
          }
        }
      }
    }
  }

  for (const check of adjacentTravelChecks) {
    const estMins = await travelEstimator(check.fromLoc, check.toLoc);
    if (estMins !== null && check.gapMinutes < estMins) {
      warnings.push(
        `זמן נסיעה לא מספיק: מ"${check.fromLoc}" ל"${check.toLoc}" ` +
          `נדרשות כ-${estMins} דקות (יש רק ${check.gapMinutes} דקות ` +
          `לפני/אחרי "${check.other.summary}").`
      );
    }
  }

  return warnings;
}

/**
 * Fetches existing Google Calendar events for the candidate's day window
 * (±3 hours around day boundaries) plus any family_shared events if enabled.
 *
 * @param {string} accessToken Google OAuth access token.
 * @param {string} startIso Candidate start ISO.
 * @param {string} endIso Candidate end ISO.
 * @param {Function} fetchImpl Fetch implementation.
 * @param {Firestore} [db] Firestore instance for family_shared check.
 * @param {string} [familyId] Optional familyId when familySharedEnabled.
 * @return {Promise<ExistingCalendarEvent[]>} Existing events.
 */
export async function fetchEventsForCollisionWindow(
  accessToken: string,
  startIso: string,
  endIso: string,
  fetchImpl: typeof fetch = fetch,
  db?: Firestore,
  familyId?: string | null
): Promise<ExistingCalendarEvent[]> {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return [];

  // Query ±12h around event so all-day events and travel are caught
  const windowMin = new Date(startMs - 12 * 3600_000).toISOString();
  const windowMax = new Date(endMs + 12 * 3600_000).toISOString();

  const events: ExistingCalendarEvent[] = [];
  const url =
    "https://www.googleapis.com/calendar/v3/calendars/primary/events?" +
    `timeMin=${encodeURIComponent(windowMin)}` +
    `&timeMax=${encodeURIComponent(windowMax)}` +
    "&singleEvents=true&orderBy=startTime&maxResults=50";

  try {
    const res = await fetchImpl(url, {
      headers: {Authorization: `Bearer ${accessToken}`},
    });
    if (res.ok) {
      const data = (await res.json()) as {
        items?: Array<{
          id?: string;
          summary?: string;
          location?: string;
          transparency?: string;
          start?: {dateTime?: string; date?: string};
          end?: {dateTime?: string; date?: string};
        }>;
      };
      for (const item of data.items ?? []) {
        const isAllDay = Boolean(item.start?.date && !item.start?.dateTime);
        const sIso = item.start?.dateTime || item.start?.date || "";
        const eIso = item.end?.dateTime || item.end?.date || "";
        if (!sIso || !eIso) continue;
        events.push({
          id: item.id,
          summary: item.summary || "(ללא כותרת)",
          startIso: sIso,
          endIso: eIso,
          location: item.location,
          isAllDay,
          transparency: item.transparency,
        });
      }
    }
  } catch {
    // Non-fatal
  }

  if (db && familyId) {
    try {
      const famSnap = await db
        .collection("family_shared")
        .doc(familyId)
        .collection("events")
        .limit(50)
        .get();
      for (const doc of famSnap.docs) {
        const d = doc.data() as {
          title?: string;
          startIso?: string;
          endIso?: string;
          location?: string;
        };
        if (d.startIso && d.endIso) {
          events.push({
            id: `family_${doc.id}`,
            summary: `[משפחתי] ${d.title || "אירוע"}`,
            startIso: d.startIso,
            endIso: d.endIso,
            location: d.location,
          });
        }
      }
    } catch {
      // Non-fatal
    }
  }

  return events;
}

/**
 * Normalizes a task title into meaningful tokens for similarity matching.
 * @param {string} title Raw task title.
 * @return {string[]} Normalized tokens.
 */
function tokenizeTaskTitle(title: string): string[] {
  const cleaned = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(" ")
    .map((t) => (t.length > 3 && t.startsWith("ל") ? t.slice(1) : t))
    .filter((t) => t.length >= 2);
}

/**
 * Detects similar or duplicate open tasks against a proposed task title.
 * @param {string} candidateTitle New task title.
 * @param {Array<object>} openTasks Open tasks list.
 * @return {string[]} List of Hebrew duplicate warnings.
 */
export function detectSimilarTasks(
  candidateTitle: string,
  openTasks: Array<{title: string; due?: string}>
): string[] {
  const warnings: string[] = [];
  const normCandidate = candidateTitle.trim().toLowerCase();
  const candTokens = new Set(tokenizeTaskTitle(candidateTitle));
  if (!normCandidate || candTokens.size === 0) return warnings;

  for (const t of openTasks) {
    const existing = t.title.trim();
    const normExisting = existing.toLowerCase();
    if (!normExisting) continue;

    if (
      normExisting === normCandidate ||
      (normCandidate.length >= 5 && normExisting.includes(normCandidate)) ||
      (normExisting.length >= 5 && normCandidate.includes(normExisting))
    ) {
      warnings.push(`משימה פתוחה דומה כבר קיימת: "${existing}".`);
      continue;
    }

    const exTokens = new Set(tokenizeTaskTitle(existing));
    if (exTokens.size === 0) continue;
    let overlap = 0;
    for (const tok of candTokens) {
      if (exTokens.has(tok)) overlap++;
    }
    const minSize = Math.min(candTokens.size, exTokens.size);
    if (minSize > 0 && overlap / minSize >= 0.65) {
      warnings.push(`משימה פתוחה דומה כבר קיימת: "${existing}".`);
    }
  }

  return warnings;
}

/**
 * Fetches open (uncompleted) Google Tasks for duplicate checking.
 * @param {string} accessToken Google OAuth access token.
 * @param {Function} fetchImpl Fetch implementation.
 * @return {Promise<Array<object>>} Open tasks.
 */
export async function fetchOpenTasksForDuplicateCheck(
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<Array<{title: string; due?: string}>> {
  try {
    const res = await fetchImpl(
      "https://tasks.googleapis.com/tasks/v1/lists/@default/tasks" +
        "?showCompleted=false&maxResults=50",
      {headers: {Authorization: `Bearer ${accessToken}`}}
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      items?: Array<{title?: string; due?: string; status?: string}>;
    };
    return (data.items ?? [])
      .filter((i) => i.status !== "completed" && i.title)
      .map((i) => ({title: i.title as string, due: i.due}));
  } catch {
    return [];
  }
}
