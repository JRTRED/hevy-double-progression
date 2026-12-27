# hevy-double-progression

A Cloudflare Worker that automates **double progression** for your [Hevy](https://www.hevyapp.com/) routines.

Every time you save a workout, Hevy calls this Worker. It compares what you lifted against the routine the workout came from, raises (or reduces) the target weight when you've earned it, and leaves short notes so you can see what changed.

```
Hevy (workout saved)  ──POST──▶  Cloudflare Worker  ──▶  Hevy API
                                  verify · reply 200       fetch workout + routine
                                  then work in background  update notes + routine weights
```

## How progression works

Rep targets come from your routine itself: either a **rep range** (e.g. 8–12) or a **fixed rep count** (e.g. 15, treated as a range with the same min and max). Nothing is hardcoded.

| Situation | Result |
|---|---|
| Every working set reached the **top** of its target at the target weight or heavier | Weight **+5 lb** (or **+2.5 kg**) |
| **At least two working sets** fell below the minimum this session **and** in the previous session of the same routine, at the same weight | Weight **−10%**, rounded to 2.5 lb (1.25 kg) |
| Anything else | No change; any old Worker note is removed from the routine |

Details:

- Only `normal` and `failure` sets are evaluated. Warm-up and drop sets never count toward hitting a max or missing a minimum.
- **Warm-ups follow the working weight.** When the working weight goes up or down, each warm-up set in the routine is scaled by the same ratio (rounded to 2.5 lb / 1.25 kg, never below one step), so a 135 lb warm-up before 225 lb becomes 137.5 lb when the working weight goes to 230 lb. Warm-up reps are unchanged. Drop sets are left as they are.
- **A "miss" needs two sets.** A session is a miss when at least two working sets fall below the minimum (or the only working set, for single-set exercises). One bad set, like 10, 10, 7, is not a miss.
- Each set is judged against its own target, so mixed targets work. Every set has to hit its maximum for an increase.
- Both an increase and a decrease restart you at the bottom of the rep range. Rep ranges are never changed; only the weight is.
- Exercises you didn't log, exercises with no rep target, and bodyweight exercises with no load are left untouched.
- The "previous session" for a decrease is the most recent earlier workout **of the same routine** that included the exercise. The same lift in a different routine doesn't count.

### Notes

On a change, two notes are written.

Routine note on the exercise (replaced on the next change, removed when an exercise has no change):

```
[AutoProg] UP
225 lb -> 230 lb
2026-12-16
```

Note on the exercise in the completed workout:

```
[AutoProg] Next session UP: 225 lb -> 230 lb
```

Decreases read `DOWN`. Only text starting with `[AutoProg]` (and the two lines under it) is ever removed. Notes you write yourself are kept.

## Features

- **Instant acknowledgement.** Replies `200` right away (Hevy wants it within 5 seconds) and does the work after.
- **Duplicate-safe.** A workout that already has an `[AutoProg]` note is skipped, so re-delivered webhooks can't raise the weight twice.
- **Catch-up (optional, needs KV).** If a run fails or a webhook never arrives, the next workout first processes everything since the last successful run, oldest first, then the new workout. Failures hold the starting point back so they are retried.
- **Daily backup poll (needs KV).** Hevy may not send a webhook for every workout (for example, ones saved from a watch). Once a day a cron trigger checks Hevy for saved workouts that were never handled and runs the same catch-up on them. Cron triggers are free (5 per account on the Workers Free plan). The schedule is in `wrangler.jsonc` (`0 6 * * *`, UTC); change it there, or in the dashboard under the Worker's Triggers settings.
- **Dry run.** With `DRY_RUN=true` it logs exactly what it would write and changes nothing in Hevy or KV.
- **Manual run link.** `GET /run?key=TOKEN` processes your latest workout and prints a readable log. Add `&workoutId=ID` for a specific one.

## Requirements

- A Hevy account with API access (Hevy Pro) and an API key
- A free Cloudflare account
- Node.js 18+

## Setup

### 1. Install

```bash
git clone <your-repo-url> hevy-webhook
cd hevy-webhook
npm install
npx wrangler login
```

### 2. Create the KV namespace (for catch-up)

```bash
npx wrangler kv namespace create STATE
```

Paste the returned `id` into `kv_namespaces` in `wrangler.jsonc`. If you don't want catch-up, delete the `kv_namespaces` block; the Worker then just processes each workout as it arrives.

### 3. Set secrets

Secrets are stored encrypted by Cloudflare. They are **not** in this repo.

```bash
npx wrangler secret put HEVY_API_KEY        # your Hevy API key
npx wrangler secret put HEVY_WEBHOOK_TOKEN  # a long random string you make up
```

Generate a token with `openssl rand -hex 32`.

For local development, copy `.dev.vars.example` to `.dev.vars` and fill it in. `.dev.vars` is git-ignored.

### 4. Deploy

```bash
npx wrangler deploy
```

Note the Worker URL it prints, e.g. `https://hevy-webhook.<your-subdomain>.workers.dev`.

### 5. Point Hevy at it

In Hevy's developer/webhook settings, set the webhook URL to:

```
https://hevy-webhook.<your-subdomain>.workers.dev/?key=YOUR_HEVY_WEBHOOK_TOKEN
```

The key in the URL must exactly match the `HEVY_WEBHOOK_TOKEN` secret. Hevy sends a `POST` with `{"workoutId": "..."}`, expects `200` within 5 seconds, and retries or removes the webhook on other responses.

### 6. Test, then go live

1. Leave `DRY_RUN` as `"true"` in `wrangler.jsonc`.
2. Save a workout that was started from a routine.
3. Open `https://<worker-url>/run?key=YOUR_TOKEN` and read the output, or run `npx wrangler tail`.
4. When the output looks right, **back up your routines** (a screenshot is fine), set `DRY_RUN` to `"false"`, and run `npx wrangler deploy` again.

> The Worker overwrites the whole routine on each change. Don't skip the backup.

## Configuration

| Name | Type | Default | Purpose |
|---|---|---|---|
| `HEVY_API_KEY` | secret | required | Hevy API access |
| `HEVY_WEBHOOK_TOKEN` | secret | required* | Expected as `?key=` in the URL (or in the `Authorization` header) |
| `HEVY_CLIENT_SECRET` | secret | optional | Enables `Hevy-Signature` HMAC-SHA256 verification |
| `STATE` | KV binding | optional | Enables catch-up of missed workouts |
| `WEIGHT_UNIT` | var | `lbs` | `lbs` or `kg` (increments, rounding and note text) |
| `TIMEZONE` | var | `America/New_York` | Timezone for the date in routine notes |
| `DRY_RUN` | var | `false` | `true` = log only, write nothing |

\* Set `HEVY_WEBHOOK_TOKEN`, `HEVY_CLIENT_SECRET`, or both. A request is accepted if it matches either.

If you change vars in the Cloudflare dashboard and also deploy with Wrangler, keep them in sync: a Wrangler deploy applies the values in `wrangler.jsonc`.

## Catch-up in detail

With the `STATE` KV binding, the Worker stores:

- `watermark`: the start time of the newest workout handled with nothing failing before it. The first live webhook sets it to "now", so your existing history is never touched.
- `done:<workoutId>`: a flag for every workout it finished, including runs with no change. Flags expire after 400 days.

When a workout arrives, the Worker handles every unfinished workout between the watermark and that workout (oldest first), then the workout itself. A failed workout holds the watermark back just before it, so it is retried on the next webhook. Workouts newer than the one that triggered the run are left to their own webhooks.

To restart catch-up from scratch, delete the `watermark` key in the KV namespace.

## Security

- Treat the webhook URL as a secret: it contains your token. Anyone who has it can trigger a run, though they can only make the Worker re-evaluate a workout using your own API key.
- Rotate by changing `HEVY_WEBHOOK_TOKEN` and the URL in Hevy together.
- Never commit `.dev.vars`, API keys or tokens. The `.gitignore` already excludes `.dev.vars`.
- Remove or ignore the `/run` link when you're not testing; it requires the same key.

## Cost

Runs on Cloudflare's free tier: Workers includes 100,000 requests per day, and Workers KV includes 100,000 reads and 1,000 writes per day with 1 GB of storage. This Worker uses a few writes per workout.

## Known limitations

- **Free-plan request cap.** Workers Free allows 50 outbound requests (Hevy calls and KV operations) per run. Normal use (one or two workouts) is far below that. A large backlog may take more than one run; unfinished workouts keep the watermark back and resume on the next run.
- **No alerts.** A failure after the `200` reply shows up only in the logs; the next webhook retries it (with catch-up enabled).
- **Lighter than target.** An increase needs you to lift at least the routine's target weight. A decrease is calculated from the routine's target weight, not the weight you actually lifted, so a decrease after lifting below target can land above what you lifted.
- **Routines are overwritten whole.** Hevy's update endpoint replaces the entire exercise list.
- **Editing a finished workout.** Writing the workout note updates the saved workout. Check in the app that it stays linked to its routine. If the link is dropped, the Worker falls back to matching by workout title.
- **Simultaneous webhooks.** Two workouts saved within seconds of each other could overwrite each other's routine update.
- **API drift.** This relies on Hevy's public API response shapes. If Hevy changes them, check the logs first.

## Project structure

```
hevy-webhook/
├── src/index.ts        Worker: webhook handler, progression logic, catch-up
├── wrangler.jsonc      Worker config (vars, KV binding)
├── package.json
├── tsconfig.json
├── .dev.vars.example   Template for local secrets
└── .gitignore
```

Useful commands: `npm run dev` (local), `npm run typecheck`, `npm run deploy`, `npm run logs` (live log tail).

## License

Add a license of your choice before publishing (for example MIT).
