# Live reports v1: release and HTTP contracts

WP-1 owns this contract and `research_workbench.report_release`. WP-2 produces the
web encoding receipt. WP-3 imports the same installed backend package to validate,
publish, retain and garbage-collect snapshots. No runtime JSON files need to be
packaged in the wheel: all six schema documents are Python dictionaries in
`report_release.py`. The backend release builder hashes that module with the other
Python source modules. No new Python dependencies are required.

## Directory and publication contract

`WORKBENCH_REPORTS_DIR` is optional. It names an existing dedicated absolute
directory, with no `..` or symlink ancestors. It must neither contain nor be
contained by `data_dir`, `revocation_dir`, `artifact_root` or `web_dir`.

```text
reports/
  ACTIVE                           # 64 lowercase hex, optional one LF, <=65 bytes
  snapshots/
    <snapshot_id>/                 # SHA-256 of the raw release manifest bytes
      word-reports-release.json
      LEASE                        # regular, empty file
      static-encodings.json         # optional; must be declared below
      word-reports/
        catalog.json
        flow-index.json
        topics.json
        <day>/<version>/report.json
        <day>/<version>/flow.png
        topic-papers/<topic>/<version>/...
        topic-reports/<topic>/<version>/...
      encoded/                     # optional private gzip representations
  staging/                         # backend never reads this directory
```

The host must mount the stable `reports/` parent read-only, nosuid, nodev and
noexec. Do not bind-mount the `ACTIVE` inode or an individual snapshot. Published
snapshots are immutable: never edit them in place, reuse their IDs or share
mutable hardlinks between snapshots. Ownership must permit API reads without
API writes. Windows development rejects symlinks/reparse points and verifies
regular files before and after opening; Linux deployment uses directory FDs and
`openat` with `O_DIRECTORY|O_NOFOLLOW` at each ancestor and
`O_NOFOLLOW|O_NONBLOCK` on the final regular file.

WP-3 builds a complete candidate in staging, validates it, fsyncs its files and
directories, renames it into `snapshots/<id>`, and fsyncs `snapshots/`. It then
writes a new regular pointer file, fsyncs it, atomically replaces `ACTIVE` and
fsyncs the stable parent. Pointer publication and application activation are
different events; verify the latter through `/healthz`.

## `research-workbench-reports-v1`

Example (digest placeholders must be replaced by actual digests):

```json
{
  "format": "research-workbench-reports-v1",
  "api": "same-origin",
  "base": "/",
  "mode": "workbench",
  "sourceRepository": "intellistream/auto-research-report-website",
  "sourceCommit": "<40 lowercase hex>",
  "createdAt": "2026-12-01T00:00:00Z",
  "files": {
    "word-reports/catalog.json": {"sha256": "<64 lowercase hex>", "size": 123},
    "word-reports/flow-index.json": {"sha256": "<64 lowercase hex>", "size": 456},
    "word-reports/topics.json": {"sha256": "<64 lowercase hex>", "size": 789}
  },
  "encodings": {
    "word-reports/catalog.json": {
      "gzipPath": "encoded/word-reports/catalog.json.gz",
      "gzipSha256": "<64 lowercase hex>",
      "gzipSize": 100
    }
  },
  "retainedFrom": [],
  "rollbackOf": null,
  "encodingsManifest": null
}
```

The exported `REPORTS_MANIFEST_SCHEMA` requires every field above except
`rollbackOf` and `encodingsManifest`. Unknown manifest fields, including
`snapshotId` and `snapshot_id`, are rejected. `createdAt` must be UTC ISO-8601
(either `Z` or a zero offset). `files` must contain all three indexes and be
nonempty. Each entry declares the actual file SHA-256 and nonnegative size.
`retainedFrom` is a list of snapshot hashes. `rollbackOf` is null or a snapshot
hash and is audit information, not an exemption from validation.

Public file names start with `word-reports/`; the exact extension allowlist is
`.json`, `.png`, `.pdf`, `.md`, `.html`, `.docx`, `.tex`, `.bib`, `.zip`.
Dotfiles, empty path components, traversal, backslashes, NUL/control characters,
URL schemes and ambiguous URL metacharacters are rejected. JS, SVG, executable,
database, key and log files are not report assets. All files must be regular;
symlinks, junctions, devices, sockets and FIFOs are rejected. A strict walk rejects
any undeclared file, including undeclared encoding receipts or sidecars. Empty
directories anywhere inside a snapshot (including a rogue directory or empty
`encoded/`) are also rejected with `undeclared_file`. Only the release manifest,
empty `LEASE`, public files, declared gzip files and optional declared encoding
manifest may exist, with the directories needed to contain them.

Limits are 20,000 files, 64 MiB per file, 2 GiB total snapshot bytes, 32 MiB per
parsed JSON document and 64 levels of JSON/path nesting. Manifest and index JSON
parsing rejects duplicate keys and nonfinite values, including numeric overflow.
The same strict parsing applies to every daily `report.json`, including retained
daily versions. File hashes and sizes are verified before activation.

Every report HTML file must decode as UTF-8. Case-insensitive active-content
checks reject `<script\b`, `javascript:`, `\bon[a-z]+\s*=`, `<iframe\b`,
`<object\b`, `<embed\b`, `<base\b`, and `data:text/html`. This is a deliberately
restrictive publication boundary, not a general HTML sanitizer. Reports needing
new executable behavior require a reviewed application release. CSP is an
additional boundary on every response.

## Index and daily report schemas

The exported schema dictionaries use ordinary JSON Schema keywords. The stdlib
validator `validate_schema` implements only the vocabulary used in these six
documents. Semantic checks below supplement the schemas; validating a dictionary
against its schema alone does not validate an entire release.

| Export | Required structure and semantic checks |
|---|---|
| `CATALOG_SCHEMA` | `schemaVersion: 1`; nonempty `days` keyed by valid calendar dates. Each day has `current` and nonempty `versions`; unique version hashes, current present in versions. Each version has `sha256`, `path`, and nonnegative integer counts `upstream`, `ascend`, `papers`. Path is exactly `<day>/<sha256>/report.json` and is declared in `files`. |
| `DAILY_REPORT_SCHEMA` | `schemaVersion: 1`, matching `day` and `sha256`, string `title`, `intro` paragraphs, counts, string `warnings`, and `sections`. Sections have string `key`/`title`, typed `blocks`, optional string `intro` and local `figure`. Paragraph parts have text and optional URL; blocks are paragraphs, groups or numbered entries. Figure and optional original-file references stay under that daily version and exist in `files`. Catalog and report counts agree. Optional `originalName`, pipeline/publication status and source-review metadata have explicit types. |
| `FLOW_INDEX_SCHEMA` | `schemaVersion: 1`; entries contain `day`, `version`, `stage`, `number`, `workId`, `title`. Optional chapters contain `day`, `version`, `stage`, `title`, `intro`, string `sources` and `workIds`. Every day/version pair exists in catalog. |
| `TOPICS_SCHEMA` | `schemaVersion: 1` or `2`; nonempty topics with unique safe `id`, title, description, string label map, coverage, counts and entries. Coverage includes valid first/last dates and nonnegative day/PR counts. Entries have day/version, work ID, title, repository, URL, number, label, reason, method and summary; each day/version exists in catalog. Optional report, academicPaper and survey are objects. |

Every topic `report` reference (`manifestPath`, `htmlPath`, `markdownPath`,
`pdfPath`) stays under `topic-reports/<topic_id>/<64-hex>/...`. Every
`academicPaper.manifestPath` and `academicPaper.assets.*.path` stays under
`topic-papers/<topic_id>/<64-hex>/...`. All referenced files must be declared;
academic asset `sha256` and `bytes` must equal the sealed file metadata. Local
references cannot be absolute, traverse parents or use URL schemes. Ordinary
external literature links are distinct from these local file references.

Historical daily and topic package files are allowed even when the newest indexes
do not select them. Version-directory hashes identify packages; each contained
file still has its own independent SHA-256.

## `research-workbench-encodings-v1`

```json
{
  "format": "research-workbench-encodings-v1",
  "files": {
    "assets/index-AbCd1234.js": {
      "identitySha256": "<64 lowercase hex>",
      "identitySize": 257325,
      "gzipPath": "encoded/assets/index-AbCd1234.js.gz",
      "gzipSha256": "<64 lowercase hex>",
      "gzipSize": 83655
    }
  },
  "immutableAssets": ["assets/index-AbCd1234.js"]
}
```

`ENCODINGS_MANIFEST_SCHEMA` requires format and files; `immutableAssets` is
optional. WP-2 keeps `research-workbench-web-v1` unchanged: its `files` values
remain SHA-256 strings. The original asset, `static-encodings.json` and every
gzip sidecar must appear in that receipt and pass hash validation. Encoding
identity sizes/hashes and gzip sizes/hashes must agree with those actual files.
Undeclared sidecars, or sidecars without matching encoding coverage, reject the
web artifact. Unrelated unlisted root files retain legacy behavior: they are not
served, but do not themselves invalidate the web build.

For snapshots, `encodings` maps public logical keys to gzip path/hash/size.
Optional identity hash/size fields must match `files`. An optional
`encodingsManifest` object has exactly `path: "static-encodings.json"`, `sha256`
and positive `size`; its sealed encoding receipt must describe precisely the same
logical keys, identities and gzip representations. Gzip paths are unique safe
relative paths under `encoded/`, ending in `.gz`. Validation decompresses at most
`identitySize + 1` bytes, then checks exact size and SHA-256. Publishers should use
deterministic gzip headers. Compression is performed at publication, never by a
global runtime compression middleware.

Legacy web builds without encoding files remain identity-only with strong ETags.
The following are always HTTP 404, even if sealed: `static-encodings.json`,
`workbench-release.json`, `word-reports-release.json`, `LEASE`, `ACTIVE`, `encoded`
and its descendants. The rule also applies under `/word-reports/` and nested
paths. Sealing an internal file never grants public routing permission.

## HTTP and cache boundary

`create_app` makes one opaque `StaticCacheToken`, privately shared by the static
handler and outer `RequestBoundary`. A frozen `StaticCacheMarker` carries token,
canonical path and `CacheTier` on the private ASGI response-start message. The
boundary removes it before forwarding. Client headers and downstream
`Cache-Control` cannot grant cache permission. The token is never put in
`app.state` or HTTP headers.

| Tier | Paths | Exact Cache-Control |
|---|---|---|
| `IMMUTABLE` | Verified hashed `/assets/*`; dated/hash daily files; topic-papers/topic-reports topic/hash files; `/group-research/versions/<64-hex>/*` | `public, max-age=31536000, immutable` |
| `INDEX_SHORT` | Three report indexes and `/group-research/index.json` | `public, max-age=0, s-maxage=60` |
| `STATIC_MEDIUM` | `/theme-init.js`, `/evidence/*`, `/data/*` | `public, max-age=0, s-maxage=300` |
| `HTML_ENTRY` | `/`, `/index.html` | `public, max-age=0, must-revalidate` |
| `NO_STORE` | All other paths, including unhashed assets | `no-store` |

No tier includes stale-while-revalidate. Asset immutability uses the sealed
`immutableAssets` set intersected with receipt `assets/*`, if supplied. Otherwise
it uses the frozen Vite hash filename pattern in `web.py`; a directory prefix
alone does not prove immutability. Daily dates are calendar-validated and topics
match `[a-z0-9][a-z0-9-]*`.

Caching additionally requires the exact same token and canonical path, a valid
non-NO_STORE enum, GET/HEAD, status 200/304, no Set-Cookie and no Vary: Cookie.
The deny check collapses repeated slashes and case-folds `/api`, `/auth`,
`/healthz`, `/readyz`, `/research` and all their descendants. Every other response
gets no-store, with conflicting Cache-Control, Expires, CDN-Cache-Control,
Cloudflare-CDN-Cache-Control, Surrogate-Control and Pragma removed.

Unexpected cookies on trusted static responses are preserved and logged with a
fixed safe message; caching is disabled. Raw header lists preserve all cookies
in order and other repeated headers. Vary tokens are deduplicated ignoring case;
`*` dominates. CSP, HSTS for HTTPS, nosniff, no-referrer, SAMEORIGIN and
Permissions-Policy are applied to successes, 304s and all errors. `RequestBoundary`
preserves an existing downstream Content-Security-Policy header, checking its name
case-insensitively, so private HTML report downloads retain their stricter sandbox
CSP. The default CSP is added only when absent; static responses, 304s and errors
without their own CSP receive that default.

`_BoundaryFastAPI` is a real FastAPI subclass. Its boundary wraps the complete
middleware stack outside ServerErrorMiddleware, covering unhandled-route 500s.
Exceptions are logged by type only; if no response has started, the boundary
sends a safe 503. Application-generated errors are covered; proxy/server errors
outside ASGI require the separate WP-4 edge rules.

Processing order is canonical path (ASGI already decoded it once), source
snapshot acquisition, safe file opening, encoding negotiation, representation
ETag, conditional evaluation, HEAD/range handling and FD streaming. Dot segments
and residual percent escapes are rejected, never decoded again. The original ASGI
`raw_path`, when bytes, is also checked for percent-encoded slash (`%2f`), backslash
(`%5c`) and NUL (`%00`), ignoring case; these requests return 404 with no-store.
Host validation takes precedence over invalid-path rejection, so invalid hosts
always receive 400. The route deny check uses the canonical path, preventing
repeated slashes from bypassing the jobs and API documentation route restrictions.

* Identity ETag: `"sha256-<identity hash>"`; gzip ETag:
  `"sha256-<gzip byte hash>-gzip"`. No static Last-Modified is sent.
* Accept-Encoding handles multiple fields, gzip/identity/wildcard quality values
  and unknown codings. An absent or empty field selects identity. Explicit gzip
  without identity or wildcard selects gzip when available and its quality is
  positive, including `gzip;q=0.5`; otherwise it selects identity. In all other
  cases, implicit identity takes the wildcard quality when present, or 1 when
  absent. Gzip uses its explicit quality, or the wildcard quality, or 0 when
  neither is present; an unavailable gzip variant has quality 0. Gzip wins equal
  positive quality. Invalid q-values are unacceptable and duplicate codings use
  their lowest quality. No acceptable representation returns safe JSON 406 with
  no-store. For example, `*;q=0.5, identity;q=0` selects gzip if available and 406
  otherwise. Vary: Accept-Encoding is sent for both representations exactly when
  a sealed gzip alternative exists, including absent Accept-Encoding, HEAD and 304.
* If-None-Match supports wildcard, lists and weak comparison for GET/HEAD. A
  match sends an empty 304 with the selected ETag, Vary when a gzip variant exists,
  Cache-Control and all security headers. It omits Content-Length, Content-Type,
  Content-Encoding and Accept-Ranges. The trusted marker is retained internally
  until the boundary applies the cache policy. A mismatch gives 200.
  If-Modified-Since alone also gives 200; it cannot override If-None-Match.
* HEAD uses the GET representation metadata, length and conditional semantics,
  without a body. A 200 HEAD preserves ETag, Content-Type, Content-Length,
  Content-Encoding, Vary, Accept-Ranges and Cache-Control exactly as for GET.
  Identity advertises Accept-Ranges: bytes.
* Identity GET supports one byte range (closed, open-ended or suffix), yielding
  206 or empty 416 with Content-Range. Both are no-store. Malformed/multiple
  ranges are ignored. If-Range must match the strong current ETag; dates and weak
  or mismatching tags cause a full response. Gzip ignores Range and sends full
  200 without advertising identity byte ranges.
* Bodies stream in 64 KiB chunks from already-open FDs, never FileResponse or
  `/proc/self/fd`. A finally block closes all representations and releases the
  snapshot even for HEAD, errors, disconnects and cancellation.

## Reload, retention and GC

The initial load runs in a thread during lifespan startup. Every second (or the
injected `live_reports_poll_interval` in tests), cheap ACTIVE stat checks compare
device/inode/mtime-ns/size. Only changes or expired retries start a validation
thread. One reload runs at a time. Before reading a candidate manifest the
manager opens and verifies empty LEASE and takes nonblocking shared flock. It
then validates the complete snapshot and rereads ACTIVE. A changed ID discards
the candidate and retries the latest pointer, at most three times per attempt.

An atomic swap under a short lock installs the candidate; the old snapshot keeps
its FD and lease until all request references finish. Any candidate error keeps
the last good snapshot. Identical failed pointer metadata backs off 30 seconds;
new pointer metadata retries immediately. Diagnostics expose only bounded reason
codes and capped counters, never paths, exception messages or report bodies.

Before first activation, report requests use the base web artifact and diagnostics
report `mode: "fallback"`. An absent ACTIVE in this initial state is healthy:
`degraded: false`, `lastReloadError: null` and no failure count increment (an empty
`reloadFailureCounts` on Day 0). The missing pointer is remembered without a timed
retry; `needs_reload()` stays false until pointer metadata changes. Creating ACTIVE
therefore triggers activation on the next poll without waiting for backoff.

After activation, diagnostics report `mode: "overlay"` and the live snapshot
exclusively owns `/word-reports/*`: missing files are 404. Deleting ACTIVE keeps
the last good overlay, sets `degraded: true` and `lastReloadError: "missing"`, and
increments `reloadFailureCounts["missing"]` with the normal retry backoff; it does
not revert to the web artifact. A corrupt pointer also keeps the last good overlay.
Other static content continues using web_dir. `/healthz.liveReports` includes mode,
activeSnapshotId, activeSourceCommit, lastActivationSuccessAt, degraded,
lastReloadError and reloadFailureCounts. Degradation alone does not fail
health/readiness. Existing worker/storage readiness gates still apply. Shutdown
cancels and awaits polling, waits out validation and closes the manager; in-flight
request references retain their own leases until finished. Windows lease locking
is a no-op; POSIX tests are required before deployment.

WP-3 GC must hold its publisher singleton lock, exclude ACTIVE, keep at least the
latest three snapshots and those younger than ten minutes, and acquire
`LOCK_EX|LOCK_NB` on LEASE before deletion. Shared leases protect both candidates
being validated and old snapshots still serving slow/disconnected requests.
Verify lock behavior across the actual bind mount before enabling GC.

Snapshot retention and URL retention are separate. WP-3 must call
`validate_snapshot_retention(previous_files, candidate_files)` before publication:
every previous immutable URL must still have identical metadata. Optionally pass
`previous_catalog` and `candidate_catalog` to reject removal of catalog versions.
A rollback builds a new snapshot with old indexes and the union of historical
immutable files; it does not repoint ACTIVE to an old incomplete file set.

Reusable publisher APIs:

```python
from research_workbench.report_release import (
    validate_snapshot, validate_snapshot_retention, validate_reports_dir_preflight,
)

candidate = validate_snapshot(staging_directory)  # computes raw-manifest ID
try:
    validate_snapshot_retention(previous_files, candidate.files)
    snapshot_id = candidate.snapshot_id
finally:
    candidate.release()  # caller owns one reference, even for validation-only use

validate_reports_dir_preflight(reports_directory)  # no writes; releases temporary leases
```

`runner --check` and normal startup run preflight. An absent ACTIVE passes; an
invalid existing ACTIVE or snapshot fails startup. Application hot reload never
crashes the API on bad candidates. WP-2 owns web build/frontend changes; WP-3
owns publication, history policies, mounts and GC; WP-4 owns edge cache and
compression isolation. None of those deployment changes are performed by WP-1.


## Paired reports-v2 publication and migration

`research-workbench-reports-v2` extends the same manifest filename, ACTIVE pointer,
manager and LEASE to **both** `word-reports/` and `feedback-pages/`. The v1 schema
remains frozen and rejects a v2 manifest. The upgraded validator reads both
formats; a new publisher always produces complete v2 snapshots. This format is
unrelated to private database v2. No database changes, feedback environment
variable, CSP change, or mount expansion is involved.

The only permitted feedback files are `index.json`, `release.json`,
`documents/<64 lowercase hex>.json`, and `media/<64 lowercase hex>.png` beneath
`feedback-pages/`. The publisher extracts only Git 100644 blobs, rejecting
symlinks, gitlinks and executable modes. Snapshot inventory rejects links,
special files, undeclared files, empty directories and **all regular hardlinks**,
including LEASE, both internal receipts and compressed sidecars. The hardlink
policy is explicitly enabled only for snapshot inventory. V2 public files also
reject POSIX execute bits. File count, individual and aggregate byte, JSON depth
and decompression budgets remain enforced.

Every document and PNG is checked, including historical orphans. Documents have
`page`, `route`, `title`, `blocks`; blocks contain text/context and optional
fingerprint/media/imageUrl. The document's raw bytes must hash to its filename;
media references must exist, hash to their filenames, and decode as valid PNG
with at most 16 million pixels. JSON rejects duplicate keys and nonfinite values.
`release.json` contains exactly `inputs` and `index` (two SHA-256 strings), and
`index` must equal the **raw** index.json digest. `inputs` describes the full
reader build, not just these two trees: the runtime does not claim to recompute
it. The frozen commit's normal frontend build/CI remains responsible for that.

The newest actual calendar date D comes from catalog.days, never the server
clock. `/reports/latest` aliases `/reports/D`, whose document has page reports-D
and canonical route `/reports/D`. The catalog current version must also have a
`/reports/D?version=<word version>` document with that canonical identity. The
word version, unversioned feedback document hash and versioned feedback document
hash are distinct. Other aliases may point to documents with canonical routes.

With an active v2 lease, HTTP and PublicSourceResolver exclusively read both
static groups from that lease. A missing file cannot fall back to the application
web package. No live activation or legacy v1 retains the whole feedback group
from web; analysis-text and other application assets always remain in web.
Content-addressed feedback document/image URLs are immutable and retained on
forward publication and rollback. Rollback selects target index.json **and**
release.json as one pair and copies the historical immutable union from all valid
snapshots. It never edits archives or uses hardlinks to save space.

V2 report catalog/flow-index/topics and feedback index/release use no-store;
legacy report indexes retain their v1 60-second CDN cache contract. Published
hash URLs use immutable caching. All error and range responses remain no-store.
`X-Reports-Snapshot-Id` identifies each live HTTP response, and healthz reports
liveReports.activeFormat and activeSnapshotId. healthz.webSourceCommit identifies
the sealed web build loaded by the running application. healthz.backendSourceCommit
comes from the installed wheel's _build-provenance.json, loaded once when the
application module starts; changing the host current link does not change it.

**Cross-request boundary:** a server activation swaps one complete pair, and
one bounded HTTP stream or resolver operation holds one lease. Several browser
HTTP requests can cross that swap. Neither a response header nor no-store makes
those requests a transaction. For acceptance, compare healthz snapshot IDs before
and after fetching both groups, and retry if they differ. Client batch pinning
would be additional work. After upgrade, expire old CDN index caches or wait out
the v1 TTL before declaring successful pairing.

### Repository publisher and state v2 runbook

The authority is now `scripts/sync_live_reports.py`, imported against the same
reviewed installed backend wheel as the API. It never executes fetched repository
code. A single fetch freezes one commit; both full Git trees and their historical
archives are extracted from that commit. Only exact `public/word-reports/` and
`public/feedback-pages/` prefixes count as static changes. Similar prefixes,
application code, dependencies, scripts, docs and configuration require app
release. Rename detection is disabled for this check so both the removed and
added paths count, including moves into a hot content tree. Mixed commits return
`waiting_app_release` **without changing ACTIVE or
last_accepted_commit**, until an operator confirms the deployed application.

State v1 migrates idempotently to v2, preserving pause, failures, accepted commit,
sticky pending_app_release and any publication journal. The new fields record
active_feedback_tree_oid, active_format and explicit app-baseline evidence.
Same accepted head with a v1 active snapshot or missing/different feedback tree
marker forces a complete v2 rebuild. Noop requires both tree OIDs, the actual
active v2 contract and matching active state. An empty initial installation also
requires explicit application baseline confirmation before publishing.

Publication order is private staging, complete validation, file/directory fsync,
seal rename and parent fsync, durable pending_publication state, ACTIVE atomic
replace and parent fsync, accepted-ref/state bookkeeping. A crash before ACTIVE
retains the old batch; a crash after ACTIVE completes bookkeeping of the visible
batch on the next locked operation. Recovery does not undo a committed pointer.
Rollback persists pause before copying or publishing and remains paused through
recovery until an explicit `--resume`.

After deploying the reviewed API and web package, confirm its baseline explicitly:

```sh
/root/workbench/sync-venv/bin/python -I /root/workbench/scripts/sync_live_reports.py \
  --confirm-app-baseline <deployed-40-hex-commit> \
  --deployed-web-dir /root/workbench/releases/<reviewed-release>/web \
  --healthz-url https://<currently-serving-workbench>/healthz
```

`--healthz-transport urllib|curl` selects the shared transport for both baseline
confirmation and activation verification; the default remains `urllib`. On hosts
where the public health endpoint requires the watchdog's curl transport, enable
it explicitly for **both** commands (the selection is not persisted in state):

```sh
/root/workbench/sync-venv/bin/python -I /root/workbench/scripts/sync_live_reports.py \
  --confirm-app-baseline <deployed-40-hex-commit> \
  --deployed-web-dir /root/workbench/releases/<reviewed-release>/web \
  --healthz-url https://workbench.sage.org.ai/healthz --healthz-transport curl
/root/workbench/sync-venv/bin/python -I /root/workbench/scripts/sync_live_reports.py \
  --poll-seconds 300 \
  --healthz-url https://workbench.sage.org.ai/healthz --healthz-transport curl
```

Curl must be installed: Linux prefers `/usr/bin/curl`; otherwise an existing
absolute executable from `PATH` is required. It runs directly without a shell,
with `-q`, a minimal environment and `--noproxy '*'`: inherited proxies, curl
configuration, CA overrides and TLS key logging are removed. Only HTTP(S) is
allowed; URL globbing and redirects are disabled. TLS certificate validation
remains enabled, with no cookies or authentication. Both transports accept only
HTTP 200 and a strict JSON object, with a 65,536-byte response limit. Curl streams
at most one excess byte before aborting and bounds stderr independently to
4,096 bytes; response bodies, URLs and raw stderr are never logged. Connection,
transfer and Python subprocess budgets are 5 seconds for baseline confirmation
and 2 seconds per activation probe. Every failure or timeout reaps the child and
closes both pipes. Fixed diagnostics identify HTTP status, timeout, size or curl
exit category without exposing response contents. The same snapshot retains its
30-second retry interval and at most three activation probes per check.

This verifies the supplied absolute directory and ancestors without symlinks,
validates the sealed web artifact and source commit, and requires the **running**
API's webSourceCommit **and backendSourceCommit** to match. Use the currently serving origin, not a staged
candidate or a supplied JSON response. Requests inherit no proxy/credentials and
follow no redirects. One fetch then verifies the deployed commit is an ancestor
of head and no non-static Git differences remain. Otherwise confirmation fails
without clearing pending. Success records deployed commit, checked head, UTC time
and receipt SHA-256, then clears sticky pending. It neither deploys application
code nor publishes content. A newly built app not yet installed is insufficient.
The wheel build hook in server/setup.py writes package-local build provenance
without dirtying the source tree; build-backend.py rejects a wheel whose stamp
does not equal the reviewed clean source commit. Editable/source installs attest
no wheel and cannot acknowledge a deployment. A web-only update against an old
API wheel is rejected even when the web receipt and webSourceCommit match. The
production publisher also requires its own installed sync wheel to attest that
same commit. The operator still verifies both wheels have the reviewed wheel
SHA-256 and dependencies; metadata is not a defense against deliberate root
tampering. Baseline evidence survives pure-static publications, recovery and rollback.

### Controlled upgrade and two rollback levels

Project evidence reads an excerpt and its identity fields from the same acquired
publication, including the v1 web fallback during migration. Current searchable
topic mappings share the activation validator: the canonical route must point
back to the same hash and path; same-path query aliases remain valid. PNG source
verification streams under the 64 MiB media limit rather than the 32 MiB JSON
limit.

Unconfirmed activation is checked again on a later noop, at most once per 30
seconds for the same snapshot in a running publisher. Recovery may check
immediately; restarting the publisher also resets this in-memory limit. Each
check has at most three probes and requires an exact snapshot ID and literal
`degraded: false`. It updates diagnostic state without rebuilding the snapshot.
Rollback skips only proven snapshot-contract violations: an indeterminate I/O
failure aborts with pause preserved and leaves ACTIVE unchanged, so an operator
can retry without silently dropping historical URLs.

1. Freeze reviewed app/content SHAs, existing ACTIVE/state, old API and sync
   wheels, script hashes and current release. Run offline tests first. Stop the
   old publisher for the entire transition; never run two publisher versions.
2. Install the new script and **the same reviewed backend wheel** in API and
   sync-venv. Do not merely replace script text against the old sync validator.
   Rebuild the existing isolated application environment for the new web release;
   keep the stable live-reports parent mount ro,nosuid,nodev,noexec. Do not expose
   state/Git/staging to the API or add mounts.
3. Before public cutover, migrate state and publish/validate the first complete
   v2 pair, including the same-head v1 case. New API accepts legacy v1 during
   transition; old API must never serve against v2. Verify health, response IDs,
   latest catalog date, receipt/index hash, documents/media, strict CSP and
   leases. Clear only the verified historical app warning using the explicit
   baseline command. Resume the reviewed publisher afterward.
4. For content-only rollback, keep the new backend and use `--rollback <id>` for
   a complete **v2 target**. Check the paired target indexes and retained hash
   URLs. The publisher stays paused until `--resume`; v1 targets cannot supply a
   feedback pair and are rejected by v2 validation.
5. For application/publisher rollback, stop publisher, restore the saved v1
   snapshot/ACTIVE and corresponding state plus old script/sync wheel, then
   restore the compatible application release and its isolated environment.
   Rolling back current alone or letting an old validator see v2 is invalid.
   The existing private DB v2 compatibility floor remains mandatory: never point
   an old private DB v1 backend at the current private store. Static rollback
   never migrates or downgrades the database.

CI discovers `server/tests/test_live_reports_sync.py` through the existing backend
pytest collection and shards. It uses real temporary local Git repositories and
no production network or private store. The static tests build and validate the
entire repository dataset, including all 2,133 feedback files (1,933 documents,
198 PNGs, 2 index/receipt files; 52,855,007 raw bytes at the audited base). Linux
runs exercise real flock/fsync/openat; Windows publishing tests do not substitute
for deployment mount/identity and ARM64 validation, which remain rollout gates.
