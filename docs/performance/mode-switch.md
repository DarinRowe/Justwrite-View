# Mode switch rendering — 2026-12-10

## Scope and measured outcome

Desktop Obsidian, existing user vault, main-pane content area 769 × 693 CSS pixels;
14 Memos and 162 journal entries. No notes were written by the benchmark.
Four warm-up switches followed by six samples per mode; values below are medians.

| Target | First viewport before / after | First page before / after |
| --- | --- | --- |
| Memos (14 cards) | 63.4 / 43.8 ms | 63.4 / 43.8 ms |
| Journal (50-card page) | 190.6 / 65.4 ms | 387.8 / 363.4 ms |

Raw samples: `switch-before.json`, `switch-after.json`.
These are local warm-cache observations, not a performance guarantee or cold-launch results.
Earlier 18–31 ms call-only figures came from a compact sidebar view and are not comparable.

## Endpoint definition

The test clicks a visible source-mode tab in the main pane. It requires a new stream,
awaits each visible card's Markdown renderer and postprocessing, waits for image settlement,
and verifies readiness across two consecutive animation frames. It separately waits for
all entries on the first page. This represents rendering readiness with a paint opportunity,
not a GPU presentation timestamp or a camera measurement. Broken images count as settled;
remote image availability is not benchmarked. Screenshot inspection confirmed readable
Markdown and no blank-card placeholders after the run.

The benchmark temporarily wraps `populateMemoCardBody` and restores it and source mode
in `finally`. It does not persist instrumentation or copy private note text to reports.
Keep the window visible and avoid interacting during a run. Use a main-pane Justwrite view
with no active search/filter and no unsaved inline editor. Empty results time out intentionally.

## Changes

- A rendering batch yields after roughly 6 ms of synchronous work (at most 10 cards,
  always at least one). One expensive Markdown card can exceed this budget; it is not
  preempted. This prevents several expensive journals from blocking the first paint together.
- Switching modes immediately invalidates queued old-stream batches while new data loads.
  Already visible cards remain until replacement; old batches cannot consume further CPU.
- Regression tests use a deterministic clock to verify yielding, cancellation, complete
  card count, and replacement. No content or Markdown features were removed.

## Reproduce

Deploy the current production build to the intended vault and reload the plugin first.
Open Justwrite in its main pane, then from the repository:

```sh
npm run test:e2e:switch -- --vault=obsidian-vault-backup --output=docs/performance/switch-repeat.json
```

`OBSIDIAN_CLI` overrides the desktop CLI executable. The browser-side test is
`tests/e2e/mode-switch.cjs`; the desktop runner is `tests/e2e/run-mode-switch.cjs`.

Rapid-switch live check: Memos → Journal → All repeated with 5 ms intervals;
final view had one stream, 50 cards, 50 completed Markdown/disclosure bodies,
and no horizontal overflow. Unit tests additionally confirm canceled batches render no cards.

Android: connection established, but file access remained unavailable even after the user
reported enabling it. The user subsequently paused phone work. No Android performance
measurement or updated-build acceptance is claimed.

## Follow-up: rapid return and long-journal stress

Fixed a correctness/performance hole in the previous cancellation change: A → B → A
before B's snapshot returned canceled A's batches, but the same-snapshot fast path
reused that incomplete stream. The deterministic regression failed with 10/50 cards.
Invalidating the rendered settings key when canceling now forces a valid rebuild,
including a fresh working Load More callback. Both partial-page and completed-page
return scenarios are covered by the real view harness and live desktop test.
`rapid-switch.json` records the live results: 50 completed cards and successful load
more to 100, with delayed obsolete data unable to overwrite the final mode.

Search highlighting now rejects excluded element subtrees (pre/code/mark/input/textarea)
instead of traversing every text node and querying its ancestors. A regression verifies
10,000 excluded code text nodes are never visited/read, while literal `a+b` in prose
is highlighted correctly. The change preserves full Markdown rendering.

The in-memory long-journal fixture contains 50 journals × 21,984 characters, each with
200 paragraphs, 300 code lines, and a table. It writes no synthetic vault files.
`long-before.json` and `long-after.json` record two samples each with/without search;
this is a stress/sanity check, not enough samples for a statistically reliable speedup.
Without search, whole-page time remained around 2.5 seconds. With search, observations
were 3.10–3.25 seconds before and 3.01–3.09 seconds after. No substantial universal
speedup is claimed: one very large Markdown card still cannot be preempted by the
between-card batch scheduler. No content truncation or unsafe HTML caching was added.
`long-after-validated.json` additionally exercises expanding/collapsing long entries,
checks tables/code/end-of-document markers, and verifies no marks enter code blocks.

Normal-vault follow-up (`switch-final.json`) remained at 44.5 ms Memos / 71.5 ms journal
first viewport, 365.3 ms for the complete journal page. These remain paint-opportunity
measurements, not exact compositor presentation timestamps.

```sh
npm run test:e2e:switch -- --scenario=rapid-switch --output=docs/performance/rapid-switch.json
npm run test:e2e:switch -- --scenario=long-journal --output=docs/performance/long-after-validated.json
```

## Single-document profiling and deployment — 2026-12-10

The project and running `obsidian-vault-backup` instance were re-verified after the
session location change. Deployment remains on Darin's MacBook Pro, not a new vault.

A separate one-document fixture now uses **219,084 characters**, 2,000 complete prose
paragraphs, 3,000 fenced-code lines, and a table. It checks every paragraph and code
line, the end marker, search exclusion of code, and expansion/collapse. No note files
are created and the original view functions/state are restored in `finally`.

Profiling via Obsidian's CDP CPU sampler identified a concrete extra layout trigger:
`render → updateStickyDayHead → getBoundingClientRect`. The newly mounted scroller
starts at zero, where the sticky date is hidden. Measuring the first Markdown batch
there forced document layout before the browser's normal paint. Across four fixture
runs this stack accumulated 664.5 ms of sampled self time, which includes native
layout; this is not pure Markdown parser time and must not be subtracted directly
from end-to-end measurements.

The production change removes this unnecessary initial measurement, and clears the
sticky date without header geometry queries at the scroll origin. User scrolling
still triggers the existing binary-search update. CPU sampling after the change no
longer showed that initial-render stack. Cumulative CDP LayoutDuration in the profiled
run changed from 0.530 to 0.426 seconds; metrics are whole-run observations, not a
cross-machine guarantee. The parser and Markdown postprocessors are unchanged.

| Single-document endpoint | Before (2 samples) | Final validation (2 samples) |
| --- | --- | --- |
| First viewport ready, no search | 468.6–532.4 ms | 451.6–474.5 ms |
| First viewport ready, search active | 610.4–612.3 ms | 542.1–561.6 ms |

These small samples show modest improvement, not a general percentage guarantee.
Native synchronous renderer work remained roughly 70–110 ms; other DOM/style/layout
work is still required. The retained body was not sliced, detached, cloned or replaced
with cached HTML. Initial clipping and layout containment experiments were measured
but **not shipped**: they did not demonstrate a consistent enough additional gain.

Evidence: `single-before.json`, `single-after-validated.json`,
`single-profile-before.json`, `single-profile-after.json`.
The earlier 50-document test remains a different workload and should not be confused
with the new single-document case.

Validation: 112 unit/integration tests, lint, build, view-performance harness, single
huge document, 50-document stress, normal mode switch, rapid-return/load-more tests,
and live scroll-to-sticky / return-to-top checks all passed. The built `main.js` was
byte-compared with the installed plugin after reload. No version bump or publication.

```sh
npm run test:e2e:switch -- --scenario=single-journal --output=docs/performance/single-repeat.json
node tests/e2e/profile-long.cjs docs/performance/single-profile-repeat.json --single
```

The profile tool temporarily enables CPU sampling and Performance metrics and disables
them after collection. Native profiler numbers perturb timings; use the non-profiled
end-to-end scripts for user-visible duration comparisons.
