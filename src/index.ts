/**
 * Hevy -> Cloudflare Worker: double progression automation
 *
 * Flow: webhook (a workout was saved) -> authenticate -> reply 200 immediately -> in the background:
 *   catch up any missed workouts since the last successful run (needs the STATE KV binding),
 *   then for each workout: fetch workout + its routine -> evaluate each exercise ->
 *   write notes -> PUT the updated routine.
 *
 * Bindings / env:
 *   HEVY_API_KEY          (secret)  personal Hevy API key (Hevy Pro)
 *   HEVY_WEBHOOK_TOKEN    (secret)  token expected as ?key=... in the webhook URL (or Authorization header)
 *   HEVY_CLIENT_SECRET    (secret, optional) enables Hevy-Signature HMAC verification
 *   STATE                 (KV binding, optional) enables catch-up of missed workouts
 *   WEIGHT_UNIT           (var)     "lbs" (default) or "kg"
 *   TIMEZONE              (var)     IANA timezone for note dates (default America/New_York)
 *   DRY_RUN               (var)     "true" = log what would change, write nothing to Hevy or KV
 */

interface Env {
  HEVY_API_KEY: string;
  HEVY_CLIENT_SECRET?: string;
  HEVY_WEBHOOK_TOKEN?: string;
  WEIGHT_UNIT?: string;
  DRY_RUN?: string;
  STATE?: KVNamespace; // optional KV binding named STATE: enables catch-up of missed workouts
  TIMEZONE?: string; // IANA name for note dates, default America/New_York
}

interface HevyWebhook {
  type?: string;
  workoutId: string;
  userId: string;
}

type SetType = "warmup" | "normal" | "failure" | "dropset";

interface HevySet {
  index?: number;
  type: SetType;
  weight_kg: number | null;
  reps: number | null;
  distance_meters?: number | null;
  duration_seconds?: number | null;
  rpe?: number | null;
  custom_metric?: number | null;
  rep_range?: { start: number | null; end: number | null } | null;
}

interface HevyExercise {
  index?: number;
  title?: string;
  notes: string | null;
  exercise_template_id: string;
  superset_id?: number | null;
  supersets_id?: number | null; // workouts use this spelling
  rest_seconds?: number | null;
  sets: HevySet[];
}

interface HevyWorkout {
  id: string;
  title: string;
  description?: string | null;
  routine_id?: string | null;
  start_time: string;
  end_time: string;
  is_private?: boolean;
  exercises: HevyExercise[];
}

interface HevyRoutine {
  id: string;
  title: string;
  notes?: string | null;
  exercises: HevyExercise[];
}

type Decision =
  | { kind: "none" }
  | {
      kind: "increase" | "decrease";
      oldKg: number;
      newKg: number;
      loggedKg: number;
      rangeStart: number;
      rangeEnd: number;
      reason: string;
    };

/* ------------------------------ constants ------------------------------ */

const MARKER = "[AutoProg]"; // only notes starting with this are ever removed/replaced
const BASE_URL = "https://api.hevyapp.com/v1";
const KG_PER_LB = 0.45359237;
const DECREASE_FACTOR = 0.9;
const WEIGHT_EPS_KG = 0.05;

/* ------------------------------ entrypoint ----------------------------- */

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Manual test: https://YOUR-WORKER.workers.dev/run?key=TOKEN[&workoutId=ID]
    // Runs the same logic on one workout (default: your latest) and prints what happened.
    // Respects DRY_RUN, so with DRY_RUN=true nothing is written to Hevy.
    const reqUrl = new URL(request.url);
    if (request.method === "GET" && reqUrl.pathname === "/run") {
      const key = reqUrl.searchParams.get("key");
      if (!env.HEVY_WEBHOOK_TOKEN || !key || !safeEqual(key, env.HEVY_WEBHOOK_TOKEN)) {
        return new Response("Unauthorized", { status: 401 });
      }
      const out: string[] = [];
      try {
        let id = reqUrl.searchParams.get("workoutId");
        if (!id) {
          const latest = await hevy<{ workouts?: HevyWorkout[] }>(env, "/workouts?page=1&pageSize=1");
          id = latest.workouts?.[0]?.id ?? null;
          out.push(`Using latest workout: ${id}`);
        }
        if (!id) throw new Error("No workouts found");
        await processWithCatchUp(env, id, out);
      } catch (err) {
        out.push("ERROR: " + String(err));
      }
      return new Response(out.join("\n") + "\n", { headers: { "content-type": "text/plain" } });
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (!env.HEVY_API_KEY || (!env.HEVY_CLIENT_SECRET && !env.HEVY_WEBHOOK_TOKEN)) {
      return new Response("Server configuration error", { status: 500 });
    }

    // Raw body first: the signature covers the exact bytes Hevy sent.
    const rawBody = await request.text();

    if (!(await isAuthentic(request, env, rawBody))) {
      return new Response("Unauthorized", { status: 401 });
    }

    let payload: HevyWebhook;
    try {
      payload = JSON.parse(rawBody) as HevyWebhook;
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    // Hevy's payload may be just {"workoutId": "..."}; only reject an explicit different event type.
    if (!payload.workoutId || (payload.type && payload.type !== "workout.created")) {
      return new Response("Invalid webhook payload", { status: 400 });
    }

    // Hevy wants a 200 within 5 seconds. Do the real work after responding.
    ctx.waitUntil(
      processWithCatchUp(env, payload.workoutId).catch((err) =>
        console.error(`processing failed for ${payload.workoutId}:`, String(err))
      )
    );

    return Response.json({ success: true, workoutId: payload.workoutId }, { status: 200 });
  },

  // Backup for webhooks Hevy never sends (e.g. workouts saved from a watch). Runs on the daily cron trigger.
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      pollForNewWorkouts(env).catch((err) => console.error("poll failed:", String(err)))
    );
  },
};

/* ------------------------------ auth ----------------------------------- */

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function isAuthentic(request: Request, env: Env, rawBody: string): Promise<boolean> {
  // Option 0: secret key in the URL, e.g. https://your-worker.workers.dev/?key=LONGRANDOMTOKEN
  const urlKey = new URL(request.url).searchParams.get("key");
  if (env.HEVY_WEBHOOK_TOKEN && urlKey && safeEqual(urlKey, env.HEVY_WEBHOOK_TOKEN)) {
    return true;
  }

  // Option 1: static token in the Authorization header (if your webhook was registered that way)
  const authHeader = request.headers.get("Authorization");
  if (env.HEVY_WEBHOOK_TOKEN && authHeader && safeEqual(authHeader, env.HEVY_WEBHOOK_TOKEN)) {
    return true;
  }

  // Option 2: HMAC-SHA256 signature
  const received = (request.headers.get("Hevy-Signature") ?? "").replace(/^sha256=/, "");
  if (!env.HEVY_CLIENT_SECRET || !received) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(env.HEVY_CLIENT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const expected = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return safeEqual(received.toLowerCase(), expected);
}

/* ------------------------------ Hevy client ---------------------------- */

class HevyApiError extends Error {
  constructor(public status: number, public path: string, public body: string) {
    super(`Hevy API ${status} on ${path}: ${body.slice(0, 500)}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function hevy<T = any>(env: Env, path: string, init: RequestInit = {}, attempt = 0): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      "api-key": env.HEVY_API_KEY,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(init.headers ?? {}),
    },
  });

  // Retry transient failures (all calls here are safe to repeat: GETs and full-replace PUTs)
  if ((res.status === 429 || res.status >= 500) && attempt < 3) {
    await sleep(500 * 2 ** attempt);
    return hevy<T>(env, path, init, attempt + 1);
  }

  const text = await res.text();
  if (!res.ok) throw new HevyApiError(res.status, path, text);
  return (text ? JSON.parse(text) : {}) as T;
}

/** Hevy responses are sometimes wrapped ({workout: {...}}) and sometimes not. */
function unwrap<T>(data: any, key: string): T {
  const v = data?.[key] ?? data;
  return (Array.isArray(v) ? v[0] : v) as T;
}

async function findRoutineIdByTitle(env: Env, title: string): Promise<string | null> {
  for (let page = 1; page <= 10; page++) {
    const data = await hevy<{ routines?: HevyRoutine[]; page_count?: number }>(
      env,
      `/routines?page=${page}&pageSize=10`
    );
    const hit = data.routines?.find((r) => r.title === title);
    if (hit) return hit.id;
    if (!data.page_count || page >= data.page_count) break;
  }
  return null;
}

/* ------------------------------ units ---------------------------------- */

function unitConfig(env: Env) {
  const lbs = (env.WEIGHT_UNIT ?? "lbs").toLowerCase() !== "kg";
  const toDisplay = (kg: number) => (lbs ? kg / KG_PER_LB : kg);
  const fromDisplay = (v: number) => Math.round((lbs ? v * KG_PER_LB : v) * 1000) / 1000;
  const increment = lbs ? 5 : 2.5;
  const roundStep = lbs ? 2.5 : 1.25;
  const roundTo = (v: number, step: number) => Math.round(v / step) * step;
  const snap = (kg: number) => roundTo(toDisplay(kg), 0.5); // removes float noise like 134.9999

  return {
    label: lbs ? "lb" : "kg",
    fmt: (kg: number) => `${Number(toDisplay(kg).toFixed(1))} ${lbs ? "lb" : "kg"}`,
    up: (kg: number) => fromDisplay(snap(kg) + increment),
    /** Scale a weight by a ratio (used for warm-ups), rounded to the plate step, never below one step. */
    scale: (kg: number, ratio: number) => fromDisplay(Math.max(roundTo(toDisplay(kg) * ratio, roundStep), roundStep)),
    down: (kg: number) => {
      const d = snap(kg);
      let nd = roundTo(d * DECREASE_FACTOR, roundStep);
      if (nd >= d) nd = d - roundStep;
      return fromDisplay(Math.max(nd, roundStep));
    },
  };
}
type Units = ReturnType<typeof unitConfig>;

/* ------------------------------ progression logic ---------------------- */

/**
 * A session counts as a miss when at least MISS_SET_COUNT working sets fall below the minimum
 * (or the only working set, if there is just one). One bad set alone is not a miss.
 */
const MISS_SET_COUNT = 2;
function isMiss(sets: HevySet[], minReps: number): boolean {
  const under = sets.filter((s) => (s.reps ?? 0) < minReps).length;
  return under >= Math.min(MISS_SET_COUNT, sets.length);
}

// Only straight working sets are evaluated and get new targets. Drop sets are left alone; warm-ups are not
// evaluated but are scaled along with the working weight (see adjustSet).
const isAdjustable = (s: HevySet) => s.type === "normal" || s.type === "failure";

/** Rep target for one routine set: its rep range, else its fixed rep count, else null. */
function rangeOf(s: HevySet): { start: number; end: number } | null {
  const r = s.rep_range;
  if (r?.start != null && r?.end != null) return { start: r.start, end: r.end };
  if (s.reps != null && s.reps > 0) return { start: s.reps, end: s.reps };
  return null;
}

async function decide(
  env: Env,
  cfg: Units,
  routineEx: HevyExercise,
  loggedEx: HevyExercise,
  workout: HevyWorkout,
  routineId: string,
  cache: WorkoutCache
): Promise<Decision> {
  const target = routineEx.sets.filter(isAdjustable);
  const logged = loggedEx.sets.filter(isAdjustable);
  if (!target.length || !logged.length) return { kind: "none" };

  // Targets come from the routine itself: a rep range (e.g. 8-12), or a fixed rep count (e.g. 10),
  // which is treated as a range with the same min and max. Nothing here is hardcoded.
  const ranges = target.map(rangeOf);
  if (ranges.some((r) => r === null)) return { kind: "none" }; // no rep target on a working set
  const rs = ranges as Array<{ start: number; end: number }>;
  const rangeFor = (i: number) => rs[Math.min(i, rs.length - 1)];
  const minReps = Math.min(...rs.map((r) => r.start));

  const loggedKg = Math.max(...logged.map((s) => s.weight_kg ?? 0));
  const targetKg = Math.max(...target.map((s) => s.weight_kg ?? 0));
  if (Math.max(loggedKg, targetKg) <= 0) return { kind: "none" }; // bodyweight, no load to adjust

  const first = target[0];
  const oldKg = first.weight_kg ?? loggedKg;
  const range = rs[0];

  // ---- INCREASE: max reps on ALL working sets, at (or above) the target weight
  const hitMax =
    logged.length >= target.length &&
    logged.every((s, i) => (s.reps ?? 0) >= (rangeFor(i).end as number)) &&
    loggedKg >= targetKg - WEIGHT_EPS_KG;

  if (hitMax) {
    return {
      kind: "increase",
      oldKg,
      newKg: cfg.up(oldKg),
      loggedKg,
      rangeStart: range.start!,
      rangeEnd: range.end!,
      reason: `Hit the top of the rep range on all ${logged.length} sets at ${cfg.fmt(loggedKg)}.`,
    };
  }

  // ---- DECREASE: below min reps this session AND the previous session at the same weight
  const missedNow = isMiss(logged, minReps);
  if (!missedNow) return { kind: "none" };

  const prevSets = await previousRoutineSession(env, workout, routineId, loggedEx.exercise_template_id, cache);
  if (!prevSets) return { kind: "none" };

  const prevMissed = isMiss(prevSets, minReps);
  const prevKg = Math.max(...prevSets.map((s) => s.weight_kg ?? 0));
  const sameWeight = Math.abs(prevKg - loggedKg) <= WEIGHT_EPS_KG;

  if (prevMissed && sameWeight) {
    return {
      kind: "decrease",
      oldKg,
      newKg: cfg.down(oldKg),
      loggedKg,
      rangeStart: range.start!,
      rangeEnd: range.end!,
      reason: `Fell below ${minReps} reps in 2 consecutive sessions at ${cfg.fmt(loggedKg)}.`,
    };
  }
  return { kind: "none" };
}

const MAX_HISTORY_PAGES = 10; // 10 pages x 10 workouts: how far back to look for the previous session

interface WorkoutCache {
  pages: Map<number, HevyWorkout[]>;
  pageCount?: number;
}

/**
 * The most recent EARLIER workout from the SAME ROUTINE that included this exercise (working sets only).
 * Scoped by routine, not by exercise: the same lift in a different routine never counts as a prior session.
 * A past workout counts as this routine if its routine_id matches, or (when Hevy dropped the link) its title does.
 */
async function previousRoutineSession(
  env: Env,
  workout: HevyWorkout,
  routineId: string,
  templateId: string,
  cache: WorkoutCache
): Promise<HevySet[] | null> {
  const currentStart = Date.parse(workout.start_time);

  for (let page = 1; page <= MAX_HISTORY_PAGES; page++) {
    if (!cache.pages.has(page)) {
      const data = await hevy<{ workouts?: HevyWorkout[]; page_count?: number }>(
        env,
        `/workouts?page=${page}&pageSize=10`
      );
      cache.pages.set(page, data.workouts ?? []);
      cache.pageCount = data.page_count ?? page;
    }
    const batch = [...(cache.pages.get(page) ?? [])].sort(
      (a, b) => Date.parse(b.start_time) - Date.parse(a.start_time)
    );
    for (const w of batch) {
      if (w.id === workout.id || Date.parse(w.start_time) >= currentStart) continue;
      const sameRoutine = w.routine_id ? w.routine_id === routineId : w.title === workout.title;
      if (!sameRoutine) continue;
      const ex = w.exercises?.find((e) => e.exercise_template_id === templateId);
      const sets = (ex?.sets ?? []).filter(isAdjustable);
      if (sets.length) return sets;
    }
    if (page >= (cache.pageCount ?? page)) break;
  }
  return null;
}

function adjustSet(s: HevySet, d: Extract<Decision, { kind: "increase" | "decrease" }>, cfg: Units): HevySet {
  // Warm-ups keep their reps but follow the working weight by the same ratio (up or down).
  if (s.type === "warmup") {
    if (s.weight_kg == null || s.weight_kg <= 0 || d.oldKg <= 0) return s;
    return { ...s, weight_kg: cfg.scale(s.weight_kg, d.newKg / d.oldKg) };
  }
  if (!isAdjustable(s)) return s;
  const base = s.weight_kg ?? d.loggedKg;
  const weight_kg = d.kind === "increase" ? cfg.up(base) : cfg.down(base);
  // Both an increase and a reset restart the climb from the bottom of the rep range.
  // Hevy stores range-based sets as reps=null + rep_range, so keep that shape: the app then
  // shows the full range (e.g. 8-12) and the minimum is the implied starting target.
  const reps = s.rep_range?.start != null ? null : s.reps;
  return { ...s, weight_kg, reps };
}

/* ------------------------------ notes ---------------------------------- */

/** Removes our auto-generated lines, keeps anything the user wrote. Returns null if nothing is left. */
function stripAutoNote(notes: string | null | undefined): string | null {
  const weightLine = /^\s*[\d.]+ (lb|kg) -> [\d.]+ (lb|kg)\s*$/;
  const dateLine = /^\s*\d{4}-\d{2}-\d{2}\s*$/;
  const lines = (notes ?? "").split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimStart().startsWith(MARKER)) {
      // Drop our tag line plus the weight and date lines we wrote right under it. User text stays.
      if (i + 1 < lines.length && weightLine.test(lines[i + 1])) i++;
      if (i + 1 < lines.length && dateLine.test(lines[i + 1])) i++;
      continue;
    }
    kept.push(lines[i]);
  }
  const text = kept.join("\n").trim();
  return text || null;
}

const join = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join("\n") || null;

/* ------------------------------ payload builders ----------------------- */

const toRoutineSet = (s: HevySet) => ({
  type: s.type,
  weight_kg: s.weight_kg ?? null,
  reps: s.reps ?? null,
  distance_meters: s.distance_meters ?? null,
  duration_seconds: s.duration_seconds ?? null,
  custom_metric: s.custom_metric ?? null,
  ...(s.rep_range ? { rep_range: s.rep_range } : {}),
});

const toWorkoutSet = (s: HevySet) => ({
  type: s.type,
  weight_kg: s.weight_kg ?? null,
  reps: s.reps ?? null,
  distance_meters: s.distance_meters ?? null,
  duration_seconds: s.duration_seconds ?? null,
  custom_metric: s.custom_metric ?? null,
  rpe: s.rpe ?? null,
});

/* ------------------------------ main job ------------------------------- */

/* ------------------------------ catch-up ------------------------------- */

const DONE_TTL_SECONDS = 60 * 60 * 24 * 400;
const MAX_CATCHUP_PAGES = 30; // runaway guard only: 30 pages x 10 workouts

async function isDone(env: Env, id: string): Promise<boolean> {
  return env.STATE ? (await env.STATE.get(`done:${id}`)) !== null : false;
}

async function markDone(env: Env, id: string): Promise<void> {
  // Dry runs never mark anything done, so tests stay repeatable.
  if (env.STATE && env.DRY_RUN !== "true") {
    await env.STATE.put(`done:${id}`, "1", { expirationTtl: DONE_TTL_SECONDS });
  }
}

/**
 * Processes every workout since the last successful run that this Worker never finished (oldest first),
 * then the new one. KV (binding STATE) keeps a "watermark" (start time of the newest workout handled with
 * nothing failing before it) plus a done flag per workout, including no-change runs.
 * Without the KV binding it simply processes the one workout, as before.
 */
export async function processWithCatchUp(env: Env, workoutId: string, out: string[] = []): Promise<void> {
  const log = (m: string) => {
    console.log(m);
    out.push(m);
  };

  if (!env.STATE) {
    await processWorkout(env, workoutId, out);
    return;
  }
  if (await isDone(env, workoutId)) {
    log(`Workout ${workoutId} already handled, skipping`);
    return;
  }

  // Watermark: where the last successful run left off. First ever run starts "now" (no history is touched).
  const stored = (await env.STATE.get("watermark")) ?? (await env.STATE.get("since"));
  const dryRun = env.DRY_RUN === "true";
  const watermark = stored ? Date.parse(stored) : Date.now();
  if (!stored && !dryRun) await env.STATE.put("watermark", new Date(watermark).toISOString());
  const cutoff = watermark; // catch up only from the last successful run to this trigger

  // Collect unfinished workouts after the cutoff (newest first from Hevy), plus the current one.
  let queue: Array<{ id: string; start: number }> = [];
  for (let page = 1; page <= MAX_CATCHUP_PAGES; page++) {
    const data = await hevy<{ workouts?: HevyWorkout[]; page_count?: number }>(
      env,
      `/workouts?page=${page}&pageSize=10`
    );
    const batch = data.workouts ?? [];
    for (const w of batch) {
      const start = Date.parse(w.start_time);
      if (w.id === workoutId) queue.push({ id: w.id, start });
      else if (start > cutoff && !(await isDone(env, w.id))) queue.push({ id: w.id, start });
    }
    const oldest = batch.length ? Math.min(...batch.map((w) => Date.parse(w.start_time))) : 0;
    if (!batch.length || oldest <= cutoff || page >= (data.page_count ?? page)) break;
  }
  if (!queue.some((q) => q.id === workoutId)) queue.push({ id: workoutId, start: Date.now() });
  // Only the window between the last successful run and this trigger: anything newer than the current
  // workout gets handled by its own webhook.
  const currentStart = queue.find((q) => q.id === workoutId)!.start;
  queue = queue.filter((q) => q.id === workoutId || q.start < currentStart);
  queue.sort((a, b) => a.start - b.start);

  if (queue.length > 1) log(`Catching up ${queue.length - 1} earlier workout(s) before ${workoutId}`);

  const failedStarts: number[] = [];
  let newestHandled = 0;
  for (const item of queue) {
    try {
      if (item.id !== workoutId) log(`--- catch-up: ${item.id} ---`);
      await processWorkout(env, item.id, out);
      await markDone(env, item.id);
      newestHandled = Math.max(newestHandled, item.start);
    } catch (err) {
      failedStarts.push(item.start);
      log(`ERROR processing ${item.id}: ${String(err)}`);
    }
  }

  // Advance the watermark, but never past a failed workout, so it is retried next time.
  let next = failedStarts.length ? Math.min(...failedStarts) - 1 : newestHandled;
  next = Math.max(next, watermark);
  if (!dryRun && next > watermark) await env.STATE.put("watermark", new Date(next).toISOString());

  if (failedStarts.length) {
    throw new Error(`${failedStarts.length} workout(s) failed; they will be retried on the next webhook`);
  }
}

const POLL_SETTLE_MS = 2 * 60 * 1000; // give a real webhook two minutes to arrive before the poll steps in

/**
 * Backup poll: finds the newest saved workout that was never handled and runs the normal catch-up on it,
 * which also handles any older unfinished ones. Needs the STATE KV binding to know what is "handled".
 */
export async function pollForNewWorkouts(env: Env, out: string[] = []): Promise<void> {
  const log = (m: string) => {
    console.log(m);
    out.push(m);
  };
  if (!env.STATE) {
    log("Backup polling needs the STATE KV binding; skipping");
    return;
  }

  const stored = (await env.STATE.get("watermark")) ?? (await env.STATE.get("since"));
  if (!stored) {
    // Nothing has run yet: start from now so existing history is never touched.
    if (env.DRY_RUN !== "true") await env.STATE.put("watermark", new Date().toISOString());
    log("No watermark yet; starting from now");
    return;
  }
  const watermark = Date.parse(stored);

  const data = await hevy<{ workouts?: HevyWorkout[] }>(env, "/workouts?page=1&pageSize=10");
  const settled = Date.now() - POLL_SETTLE_MS;
  let newest: HevyWorkout | null = null;
  for (const w of data.workouts ?? []) {
    const start = Date.parse(w.start_time);
    if (start <= watermark) continue;
    if (Date.parse(w.end_time) > settled) continue; // too fresh: the webhook gets the first chance
    if (await isDone(env, w.id)) continue;
    if (!newest || start > Date.parse(newest.start_time)) newest = w;
  }
  if (!newest) return;

  log(`Poll found unhandled workout ${newest.id}`);
  await processWithCatchUp(env, newest.id, out);
}

export async function processWorkout(env: Env, workoutId: string, out: string[] = []): Promise<void> {
  const log = (m: string) => {
    console.log(m);
    out.push(m);
  };
  const cfg = unitConfig(env);
  const dryRun = env.DRY_RUN === "true";

  const workout = unwrap<HevyWorkout>(await hevy(env, `/workouts/${workoutId}`), "workout");
  if (!workout?.exercises) throw new Error(`Workout ${workoutId} missing or malformed`);

  log(`Workout "${workout.title}" (${workout.exercises.length} exercises), routine_id=${workout.routine_id ?? "none"}`);

  // Idempotency: a workout we already annotated has been processed. Prevents double increases on re-delivery.
  if (workout.exercises.some((e) => e.notes?.includes(MARKER))) {
    log(`Workout ${workoutId} already processed, skipping`);
    return;
  }

  const routineId = workout.routine_id ?? (await findRoutineIdByTitle(env, workout.title));
  if (!routineId) {
    log(`Workout ${workoutId} ("${workout.title}") has no matching routine, nothing to do`);
    return;
  }
  const routine = unwrap<HevyRoutine>(await hevy(env, `/routines/${routineId}`), "routine");
  if (!routine?.exercises) throw new Error(`Routine ${routineId} missing or malformed`);

  // Calendar date (YYYY-MM-DD) in your timezone, so an evening workout isn't dated tomorrow.
  const stamp = new Intl.DateTimeFormat("en-CA", {
    timeZone: env.TIMEZONE || "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const cache: WorkoutCache = { pages: new Map() };
  const usedLogged = new Set<number>();
  const workoutNoteByIndex = new Map<number, string>();
  const newExercises: HevyExercise[] = [];
  let routineDirty = false;

  for (const rex of routine.exercises) {
    const li = workout.exercises.findIndex(
      (e, i) => !usedLogged.has(i) && e.exercise_template_id === rex.exercise_template_id
    );
    if (li === -1) {
      newExercises.push(rex); // not performed this session: leave untouched
      continue;
    }
    usedLogged.add(li);

    let decision: Decision;
    try {
      decision = await decide(env, cfg, rex, workout.exercises[li], workout, routineId, cache);
    } catch (err) {
      log(`Could not evaluate "${rex.title ?? rex.exercise_template_id}", leaving it unchanged: ${String(err)}`);
      newExercises.push(rex);
      continue;
    }

    const userNotes = stripAutoNote(rex.notes);

    if (decision.kind === "none") {
      log(`${rex.title ?? rex.exercise_template_id}: no change`);
      // No change -> make sure our previous routine note is gone.
      if ((rex.notes || null) !== userNotes) routineDirty = true;
      newExercises.push({ ...rex, notes: userNotes });
      continue;
    }

    const up = decision.kind === "increase";
    const arrow = up ? "UP" : "DOWN";
    const change = `${cfg.fmt(decision.oldKg)} -> ${cfg.fmt(decision.newKg)}`;
    // Routine note: three lines (tag + direction, weights, date).
    const routineNote = `${MARKER} ${arrow}\n${change}\n${stamp}`;
    // Workout note: keeps the [AutoProg] tag, which doubles as the "already processed" marker.
    const workoutNote = `${MARKER} Next session ${arrow}: ${change}`;

    newExercises.push({
      ...rex,
      sets: rex.sets.map((s) => adjustSet(s, decision as any, cfg)),
      notes: join(userNotes, routineNote),
    });
    workoutNoteByIndex.set(li, workoutNote);
    routineDirty = true;

    log(`${rex.title ?? rex.exercise_template_id}: ${decision.kind} ${cfg.fmt(decision.oldKg)} -> ${cfg.fmt(decision.newKg)}`);
  }

  // 1) Historical workout note first. It doubles as the "already processed" marker, so a retry can
  //    never apply the same increase twice. (Worst case if step 2 fails: a missed update, not a double one.)
  if (workoutNoteByIndex.size > 0) {
    const body = {
      workout: {
        title: workout.title,
        description: workout.description ?? null,
        start_time: workout.start_time,
        end_time: workout.end_time,
        is_private: workout.is_private ?? false,
        exercises: workout.exercises.map((e, i) => ({
          exercise_template_id: e.exercise_template_id,
          superset_id: e.superset_id ?? e.supersets_id ?? null,
          notes: workoutNoteByIndex.has(i) ? join(e.notes, workoutNoteByIndex.get(i)) : e.notes ?? null,
          sets: e.sets.map(toWorkoutSet),
        })),
      },
    };
    if (dryRun) log("[DRY_RUN] PUT /workouts/" + workoutId + " " + JSON.stringify(body));
    else await hevy(env, `/workouts/${workoutId}`, { method: "PUT", body: JSON.stringify(body) });
  }

  // 2) Routine template: full replacement of the exercise list.
  if (routineDirty) {
    const body = {
      routine: {
        title: routine.title,
        notes: routine.notes ?? null,
        exercises: newExercises.map((e) => ({
          exercise_template_id: e.exercise_template_id,
          superset_id: e.superset_id ?? null,
          rest_seconds: e.rest_seconds ?? null,
          notes: e.notes ?? null,
          sets: e.sets.map(toRoutineSet),
        })),
      },
    };
    if (dryRun) log("[DRY_RUN] PUT /routines/" + routineId + " " + JSON.stringify(body));
    else await hevy(env, `/routines/${routineId}`, { method: "PUT", body: JSON.stringify(body) });
  }

  log(`Workout ${workoutId} processed (routine ${routineId}, dryRun=${dryRun})`);
}
