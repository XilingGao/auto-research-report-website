# Workbench authentication and admission

This website-owned package supplies identity, membership policy and revocable sessions.
It was migrated from T01's `intellistream/auto-research-report` PR #84,
commit `0ce15fbd8d4b922926907da142c6b837f78afd6e`, as present unchanged in the
complete pre-split backend `e485fd15571c5d7010518ff00352d37d8346ece4`.
The implementation and original author history remain credited to that source;
relative module imports and all persistent authentication semantics are retained.
The website installs this package from its own `server/` distribution; it does
not import the upstream package or require SAGE, model credentials or a running
research engine for authentication and existing-session reads. It does not mount
the old anonymous research API, read research tables, or keep a usage ledger.
It authenticates the current actor and exposes current administrator status;
content modules enforce each operation's approved read and write scope.

## Composition

The integration entry point owns configuration, the private data directory and
worker. Install the package into that app, before serving requests:

```python
from research_workbench.auth import (
    AuthConfig, AuthService, AuthStore, require_admin, require_member,
)

# These values must come from controlled deployment configuration. There are no
# built-in members, OAuth credentials, fake identity headers or first-login admin.
config = AuthConfig(
    workbench_origin=fixed_https_origin,
    github_client_id=oauth_client_id,
    github_client_secret=oauth_client_secret,
    bootstrap_github_id=verified_administrator_github_id,
)
auth = AuthService(config, AuthStore(private_database_path))
auth.install(app)
```

`install` initializes auth tables, performs the explicit one-time administrator
bootstrap, sets `app.state.workbench_auth`, includes `auth.router`, and installs
`AuthSecurityMiddleware`. For explicit lifecycle composition, use
`auth.initialize()`, set the same app state, include the router and add the
middleware separately. Do not initialize two auth services for one app.

Missing client ID, secret or bootstrap ID leaves authentication unavailable (503)
and creates no member. Invalid origins fail configuration. HTTPS is required;
`development_http=True` is restricted to an explicit loopback HTTP origin and
changes all cookie names. It is not a public HTTP fallback.

Use `Depends(require_member)` on private owner routes, including status, preview
and each download format. Use `Depends(require_admin)` on explicit management
read routes and other administrator operations. Both check the real cookie,
live actor qualification, revocation and idle/absolute expiry; unsafe methods
also check the fixed Origin and session-bound CSRF. `require_admin` additionally
requires the current actor's administrator flag.

The returned member is the actor, not the content owner. Content ownership must
come from the stored resource. An explicit management read may read another
member's retained, undeleted content under the approved policy below; this does
not grant ownership or permission to edit/delete that member's content. Keep
owner-route checks and administrator read routes separate. Missing service
wiring returns 503 instead of creating an anonymous principal.

`CurrentMember` has `user_id`, `github_id`, `github_login`, `is_admin`, `status`,
`daily_generation_limit`, and `active_job_limit`. Its internal user ID never
changes with GitHub login names or email addresses. GitHub ID is a positive
integer; names and email never identify the owner.

The research store must call
`auth.store.require_active_member(actor_user_id, connection=its_write_connection)`
inside the same SQLite `BEGIN IMMEDIATE` transaction that checks its only usage
ledger and accepts a job. This re-reads current actor qualification, role and quota.
Quota consumption and all cross-research concurrency accounting belong to the
research module. Daily quota zero leaves membership and existing content access
active. A reduced quota does not cancel already accepted work.

## Browser contract

| Request | Response / behavior |
| --- | --- |
| `GET /auth/github/login?return_to=/research` | 302 to GitHub; safe same-origin path and fragment retained, unsafe target replaced. Current device's previous session is revoked. |
| `GET /auth/github/callback` | Consume single-use state bound to a temporary HTTP-only cookie, exchange code with PKCE, re-read `/user`, then admit by stable ID. 303 to safe local path, no auth code/token in the target. |
| `GET /api/session` | 200 `{authenticated:true, member:{...}, csrf_token, expires_at}`; expiry is UTC ISO. No session: 401. Disabled: 403. |
| `POST /api/session/logout` | CSRF-protected current-session revocation, 204. |
| `POST /api/session/logout-all` | CSRF-protected all-device revocation, 204. |
| `GET /api/admin/members?limit=100&offset=0` | Admin-only `{members:[...], next_offset}`. Each item adds `created_at` and nullable `last_login_at` (Unix seconds); null means not yet logged in. No research fields. |
| `POST /api/admin/members/resolve` | `{github_login}` accepts a login or exact HTTPS GitHub profile. Returns `{identity:{github_id,github_login}, confirmation_token, expires_in}` without granting membership. |
| `POST /api/admin/members` | `{confirmation_token}` confirms the reviewed identity, once, for the resolving admin only. Returns `{member}`. Existing membership is returned unchanged, including disabled status. |
| `PATCH /api/admin/members/{user_id}` | `{status?:"active"|"disabled", daily_generation_limit?:0..100000, active_job_limit?:1..100}`. No role promotion operation. Last active administrator cannot be disabled. |

All mutations require exact `Origin: <configured origin>` and the current
session's `X-CSRF-Token` returned by `/api/session`. Tokens are bound to each
session, not shared across devices. JSON is required, bounded to 4096 bytes and
five seconds; errors do not echo body values. Body fields are strict and extra
fields are rejected. Ordinary members cannot resolve, admit, list or update
members.

After a failed callback a short-lived HTTP-only notice cookie causes the next
`GET /api/session` to return a safe `detail: {code,message}`. Verified login names
are included only for `member_not_allowed` / `member_disabled`. The notice is
consumed once, then subsequent unauthenticated reads return
`authentication_required`. Clients should display the admission/login result and
clear their previous private state; restart login to switch accounts. Other
machine codes include `session_expired`, `session_revoked`, `csrf_failed`,
`admin_required`, `github_unavailable`, `invitation_expired`, `input_invalid`,
`invalid_host`, `last_admin`, and `auth_unavailable`.

Cookies use `__Host-workbench_` names in HTTPS mode, `Secure`, `HttpOnly`,
`SameSite=Lax`, `Path=/`, and no Domain. Sessions are random 256-bit bearer secrets;
only SHA-256 fingerprints are stored. CSRF tokens are derived from each session
secret. OAuth states and browser bindings are fingerprinted; PKCE verifiers live
only in the short-lived pending OAuth row, consumed before exchange. Access
tokens are used only to re-read GitHub identity, then discarded. No repository or
email OAuth scope is requested.

Defaults are configurable suggestions: absolute session 7 days, idle 24 hours,
OAuth 10 minutes, invitation confirmation 5 minutes, daily generation quota 5,
active jobs 1. Membership is re-read on each request. Disabling a member and
revoking every session share one transaction. Re-enabling does not revive any
old session or change internal identity/quotas.

## Storage and operations boundary

`AuthStore` owns `wb_auth_schema`, `wb_auth_members`, `wb_auth_sessions`,
`wb_auth_oauth`, `wb_auth_invitations`, `wb_auth_notices`, and `wb_auth_audit`.
`initialize` is idempotent, rejects unknown auth schema versions, does not change
`PRAGMA user_version`, and does not copy or claim any legacy anonymous jobs. Pass
the same private database path to auth and research; use an access-controlled
persistent directory. The integration layer owns SQLite journal settings,
backup/restore and retention scheduling.

Audit records contain generated event ID, internal actor/target IDs, fixed action,
time and fixed result only. There is no question, study name, report, OAuth code,
access token, cookie or confirmation token in this audit table. The module emits
no raw exception or request logging. Integrators must choose audit retention and
purge expired auth rows as part of their housekeeping policy.

**Configure Uvicorn with `access_log=False` and configure the reverse proxy and
monitoring to omit query strings, request bodies, Cookie and Authorization.**
Auth middleware strips auth query strings from the outer ASGI logging scope and
keeps a private copy for the handler, and adds `no-store`, `no-referrer` and
`nosniff` to API/auth responses. It cannot change logs already recorded by an
upstream server or proxy. Do not attach debugging middleware that records the
inner callback scope.

Backups contain session fingerprints and private data. Before opening a restored
instance, revoke all restored sessions in the controlled restore procedure;
re-enabling a user or restoring old session rows must not revive access. The
integration task owns this offline procedure, old anonymous archive/cutover and
trusted proxy/host policy. Do not expose a direct anonymous port or mount the old
API as a fallback.

## Validation and remaining environment checks

`server/tests/test_workbench_auth.py` exercises actual HTTP routes, cookies and SQLite
with a constructor-injected controlled GitHub provider, plus the real provider
with `httpx.MockTransport`. There is no request-header login or production test
mode. These tests do not establish a real GitHub OAuth app, public callback,
fixed DNS/HTTPS host, production reverse proxy logs or the complete research
worker/browser flow. Those remain integration and controlled deployment checks.


## Compatibility with the original website database

No auth schema migration or account/session regeneration is required when moving
this Python code into the website repository. Keep the same fixed origin,
Cookie mode, persistent database and controlled OAuth configuration. Existing
`wb_auth_*` rows, internal user IDs, quota policy, fingerprints, CSRF derivation,
expiry and revocation facts remain authoritative. Routine code migration is not
an offline rollback/restore: it must not blanket-revoke valid existing sessions.
A restored historical backup still requires the separate controlled restore
review and revocation procedure described above.

`server/tests/fixtures/auth/legacy-auth-v1.{sql,json}` is a synthetic fixture
produced by the original pinned auth implementation, including two live devices,
revoked and disabled sessions, pending OAuth and an admission confirmation. It
contains only controlled test identities, generated test cookies and invented
report bytes. No production database, OAuth secret or private runtime file is
included; production startup never loads test fixtures.

`server/tests/test_auth_legacy_compatibility.py` opens that original schema through
the website module, checks all rows and the global database version are retained,
and then exercises original cookies/CSRF, stable IDs, revocation, pending login
and membership confirmation. Its representative private-history route exists
only in the test; T02 owns actual study/report isolation and full history migration.

The browser paths, member response fields, safe errors, administrator table data
and two editable limits are unchanged. `AuthStore.require_active_member` is still
the same-transaction source of qualification and limits for T02's sole usage
ledger. Research execution credentials are never accepted as a website session.


## Approved administrator read scope (2026-11-29)

The current archive policy replaces the earlier blanket restriction on
administrator content reads. The existing dependencies and persistent identity
format are sufficient; no new role, visitor table, session format or auth schema
is introduced.

| Operation | Current actor requirement | Resource rule owned by the content module |
| --- | --- | --- |
| Explicit management read | `require_admin` | Read retained queued/running/failed/complete questions and undeleted online or cold-archived reports across members; never fabricate a missing answer. |
| Ordinary member read | `require_member` | Owner only, within the report's verified completion time plus 30 days; deletion overrides all reads. |
| Owner modification/deletion | `require_member` plus existing CSRF | Owner only, including the approved deletion of online/archived reports; administrator status grants no other-member write permission. |
| Minimal archive deletion catalog | `require_member` | Owner-scoped metadata and deletion only, without expired body, quality details or artifact links. |

Authentication always validates the **operator**. A disabled target member does
not invalidate an active administrator's authorized read of that member's
undeleted retained content. Do not call `require_active_member(target_owner_id)`
as the admission gate for this read. The administrator's own disabled, expired
or revoked session still fails immediately; restoring membership does not revive
an old session. A zero generation quota does not disable otherwise authorized
reads or owner deletion.

When rechecking inside a content transaction, call
`require_active_member(actor.user_id, connection=connection)` and check the fresh
`is_admin` value for a management read. This method returns current qualification,
role and both limits without opening another transaction. It does not replace
content checks for parent relationships, deadlines, cancellation or deletion.
T02 remains the only generation usage ledger owner.

Content read/delete audits must record the actual `CurrentMember.user_id` as
actor and derive the distinct target member/owner and resource IDs from storage.
A system cleanup event must remain a system event. Do not use the target as the
actor, put report text or credentials in audit, or copy content into
`wb_auth_audit`; that auth table continues to describe login and membership
operations. T02/T04 own durable content audit and file/deadline enforcement.

`server/tests/test_auth_read_scope.py` validates real session dependencies and
current actor identity with a test-only ID probe, plus actual website owner-route
write denials, disable/re-enable, logout and current-policy behavior. The probe
is not a browser API proposal and never returns report content. Existing owner
isolation assertions remain; they are no longer described as a blanket ban on
explicit administrator reads. Archive file/30-day/delete behavior and actual
content audit require the separate T02/T04 integration tests.

### Precise member operation facts

The member admission transaction records member.admit only when a member is
actually inserted; the management UI labels it 新增用户. Existing-member admission
does not create a false new-member event. New status changes record member.disable
or member.enable; changed daily/concurrency limits record member.limits.update.
A patch containing both changed status and limits records both operations
atomically. An unchanged patch records member.update / unchanged. Existing
member.update history is retained without guessing the old patch.
Audit records keep the actual operator and target member, without private
question/report content, session secrets or access tokens. This adds operation
values only and does not migrate the auth schema or restore revoked sessions.

### GitHub 登录故障诊断与安全重试

登录失败只记录 `github_unavailable` 事件和七个脱敏元数据字段：
`diag_id`、`stage`、`error_kind`、`http_status`、`oauth_error`、
`attempts`、`duration_ms`。生产 `MetadataOnlyFormatter` 按独立白名单输出；
不插值异常、URL、响应正文、Cookie、授权码、PKCE verifier、密钥、令牌或身份。
短诊断号通过一次性通知返回为可选 `detail.diagnosticId`；
原有 `detail.code` / `detail.message` 不变。

数据库**不增加列或表**。历史版本对 `wb_auth_notices` 使用四列位置 INSERT，
控制库又执行严格 schema 校验，因此加可空列仍会破坏软件回滚。
仅对 `github_unavailable` 这个尚未获得身份、原 `github_login` 必为空的通知类型，
复用其可空槽保存严格匹配 `gh-[0-9a-f]{8}` 的诊断号；读取时转换成
`AuthNotice.diagnostic_id`，不作为身份返回。其他通知的登录名语义不变。
旧记录正常读取（诊断号为空），旧软件仍能写入、消费并展示原有不可用文案。

读取 `/user` 最多重试一次：仅限指定瞬时传输错误与 502/503/504。
交换令牌的 POST 仅对发包前的 ConnectError / ConnectTimeout 重连一次，
证书/TLS 错误、ProxyError（公共接口不保证所有实现都只发生在 CONNECT）、
读写/协议异常、任何 HTTP 响应错误与 OAuth 错误均不重试。
两步共用 20 秒墙钟预算（包含 0.2–0.5 秒抖动退避），单次阶段超时至多 8 秒，
保留代理、TLS 校验及禁止重定向的设置。管理员身份查询保持单次调用契约，
独立标记 `admin_user_lookup` 阶段。
