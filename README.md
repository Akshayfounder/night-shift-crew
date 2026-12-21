# Night Shift Crew

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=Akshayfounder_night-shift-crew&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=Akshayfounder_night-shift-crew)

A two-agent crew that takes one boring developer job and does it overnight: **triaging incoming
issue reports**. You go to sleep with a queue. You wake up with every issue labelled, prioritised
and summarised, a morning report that says what actually needs you today, and a log that shows
exactly what the agents did while nobody was watching.

Built for **Night Shift** (WeMakeDevs, December 2026): written with **Tirion** and run on **Omega**.


## What the morning actually looks like

The report is built from the records, not written by a model, so it cannot invent an issue or fail at 6am. It
leads with one number and every issue carries the date it comes back:

```
# Morning report

**1 issue needs you today.**

## Due today
- #118 bug P0 — Checkout double-charges when the retry fires (review 2026-12-22)
```

Each triaged issue gets a review date from its priority: P0 and P1 tomorrow, P2 in three days, P3 in a week. An
issue that is triaged but not resolved returns to the queue on that date instead of scrolling away, which is the
whole point of a night shift: you should be able to leave it and trust it comes back.

`runs/handover.html` is the same run as one static page for someone who was not there: a maintainer view (what was
triaged more than once, what has no record yet) and a manager view (counts by priority, what is due), both built
from the records with no model call.

## What this run did, exactly

Honest version, because the log alone is easy to misread. On 21 December the crew ran from 10:09 to 12:30 IST in
five starts with four resumes from checkpoint, each restart picking up at the issue it was on. It produced 15 real
triage records before OpenRouter's free tier ran out for the day (50 requests), which is why the queue is not
finished in that log. It did not run six uninterrupted hours and this README will not pretend it did.

## The quality gate is live, not a screenshot

SonarQube Cloud runs **automatic analysis** on this repository: every push to `main` is analysed and the badge at
the top of this file is the current gate result, not a captured image. There is no token, no scanner and no CI
step behind it, so nothing here can go stale: `https://sonarcloud.io/project/overview?id=Akshayfounder_night-shift-crew`.

## What it does

Each issue gets one label (`bug`, `docs`, `deps`, `tests`, `performance`, `security`, `question`),
one priority (`P0`-`P3`) and one plain sentence explaining the call.

- **Triage agent** reads one issue report and calls `record_triage`. It has no other tool, so it
  cannot edit code, open pull requests or touch anything else.
- **Reporter agent** reads the night's records and writes `runs/morning-report.md`: one line on the
  night, what needs a human today, and a count per label. It has no tools at all.

The crew is deliberately small. One issue in, one decision out, one line in the log.

## Why it survives being killed

The whole point of an overnight crew is that you are not watching it. So:

1. Omega's workflow runner emits a checkpoint after every superstep, and the checkpoint is written
   to disk with a temp-file-and-rename before the next step runs (`src/run.mjs`, `checkpointSaver`).
2. Progress across issues lives in `state/progress.json`, written atomically after each issue.
3. `record_triage` is idempotent by issue number: replaying an issue cannot produce a second record.
4. On start the crew reads `progress.json` and any per-issue checkpoint, and resumes at the issue it
   was on. It does not start the night again.

Kill it with `kill -9` in the middle of an issue and restart it: the log shows the resume, and the
issue is finished once, not twice.

## Run it

    npm install

    # a local scripted model, no key, no network: exercises the whole night including resume
    node src/run.mjs --dry-run --once
    node src/run.mjs --dry-run

    # the real thing: an OpenAI-compatible endpoint, one call per issue
    cp .env.example .env          # then point OMEGA_MODEL_API_KEY_FILE at your key file
    node src/run.mjs

Configuration (`src/run.mjs` reads `.env` or the environment):

| Variable | Meaning |
| --- | --- |
| `OMEGA_MODEL_BASE_URL` | OpenAI-compatible root, default `https://openrouter.ai/api/v1` |
| `OMEGA_MODEL` | model id, default `scaledown/toolcall-fast:free` |
| `OMEGA_MODEL_API_KEY_FILE` | path to a file holding the key. **Never put the key itself in a file that ships.** |
| `INTERVAL_MINUTES` | minutes between issues, default `10` |
| `DURATION_HOURS` | how long the night may run, default `6` |

## Budget

The crew is built to fit inside a free model allowance: one model call per issue, one issue every
`INTERVAL_MINUTES`. Forty issues at nine minutes is six hours and forty-one calls, with the morning
report as the last call. It never retries a model call in a loop, and a failed issue is logged and
skipped rather than retried all night.

## Files

    src/crew.mjs             the two agents, the record_triage tool, the workflow
    src/run.mjs              the night: cadence, checkpoints, resume, logging
    src/scripted-server.mjs  a local OpenAI-compatible model for --dry-run and tests
    issues/inbox.json        the queue the crew works through
    state/                   progress.json, per-issue checkpoints, triage.jsonl
    runs/night-shift.log     every step, timestamped
    runs/morning-report.md   what you read in the morning

## Licence

MIT. See `LICENSE`.
