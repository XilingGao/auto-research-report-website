import { useEffect, useRef, useState, type ReactNode } from "react";
import { Eye, EyeOff, LockKeyhole } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useWorkbenchSession, type WorkbenchSessionState } from "./WorkbenchSession";
import { WorkbenchError, isAbort, workbenchLoginEntry, type Session } from "./workbench-api";
import { safeNextPath } from "./workbench-navigation";
import "./auth-pages.css";

export function AuthCard({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return <section className="auth-page" aria-labelledby="auth-title"><div className="auth-card">
    <div className="auth-heading"><span className="auth-emblem" aria-hidden="true"><LockKeyhole size={24} /></span><p className="auth-eyebrow">个人研究工作台</p><h1 id="auth-title">{title}</h1><p>{description}</p></div>
    {children}
  </div></section>;
}
export function StaticAuthCard({ register = false }: { register?: boolean }) {
  const entry = workbenchLoginEntry(import.meta.env.VITE_WORKBENCH_ORIGIN);
  return <AuthCard title={register ? "创建账号" : "登录"} description="使用用户名和密码或 GitHub 账号，继续你的研究。">
    {entry ? <><p className="auth-static-copy">前往研究工作台登录或注册，注册后即可开始研究。</p><a className="auth-button auth-primary" href={register ? entry.replace(/#\/login$/, "#/register") : entry}>{register ? "前往注册" : "前往登录"}</a></>
      : <p className="auth-notice" role="status">登录暂不可用，请联系管理员。</p>}
  </AuthCard>;
}
export function PasswordField({ id, label, value, onChange, autoComplete, disabled, hint, error }: {
  id: string; label: string; value: string; onChange: (value: string) => void; autoComplete: "current-password" | "new-password";
  disabled: boolean; hint?: string; error?: string;
}) {
  const [visible, setVisible] = useState(false);
  return <div className="auth-field"><label htmlFor={id}>{label}</label><div className="auth-password">
    <input id={id} name={id} type={visible ? "text" : "password"} autoComplete={autoComplete} required value={value} disabled={disabled}
      aria-invalid={!!error} aria-describedby={error ? `${id}-error` : hint ? `${id}-hint` : undefined} onChange={event => onChange(event.target.value)} />
    <button type="button" aria-label={`${visible ? "隐藏" : "显示"}${label}`} aria-pressed={visible} onClick={() => setVisible(old => !old)} disabled={disabled}>{visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}</button>
  </div>{hint && <small id={`${id}-hint`} className="auth-hint">{hint}</small>}{error && <p id={`${id}-error`} className="auth-field-error" role="alert">{error}</p>}</div>;
}
export function AuthNotices({ state }: { state: WorkbenchSessionState | null }) {
  if (!state) return <p className="auth-notice" role="status">正在确认登录状态…</p>;
  return <>{state.checking && <p className="auth-notice" role="status">正在确认登录状态…</p>}
    {state.message && <div className="auth-notice" role="status"><p>{state.message}</p>
      {state.loginDiagnosticId && <p>诊断号：{state.loginDiagnosticId}</p>}
      {state.logoutRetry === null && <button className="auth-text-button" type="button" aria-label="关闭登录提示" onClick={state.clearLoginResult}>关闭</button>}
    </div>}
    {state.checkError && <div className="auth-notice auth-error" role="alert"><p>{state.checkError}</p><button className="auth-text-button" type="button" disabled={state.validating} onClick={() => void state.checkSession()}>{state.validating ? "正在检查…" : "重试"}</button></div>}
    {state.logoutRetry !== null && <button className="auth-button" type="button" disabled={state.checking} onClick={() => void state.logout(state.logoutRetry!)}>重试退出</button>}
  </>;
}
export function useAuthPage() {
  const state = useWorkbenchSession(), [params] = useSearchParams(), navigate = useNavigate();
  const safeNext = safeNextPath(params.get("next"), "/research");
  const [submitting, setSubmitting] = useState(false), [error, setError] = useState("");
  const flight = useRef(false), alive = useRef(true);
  const cancelLocalAuth = state?.cancelLocalAuth;
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; if (flight.current) cancelLocalAuth?.(); };
  }, [cancelLocalAuth]);
  useEffect(() => { if (state?.session) navigate(safeNext, { replace: true }); }, [state?.session, safeNext, navigate]);
  const disabled = submitting || !state || state.checking || state.logoutRetry !== null;
  async function submit(request: (state: WorkbenchSessionState) => Promise<Session>) {
    if (flight.current || disabled || !state) return;
    flight.current = true; setSubmitting(true); setError("");
    try {
      await request(state);
      if (!alive.current) return;
      navigate(safeNext, { replace: true });
    } catch (failure) {
      if (alive.current) setError(isAbort(failure) ? "登录状态已变化，请检查后重试。" : failure instanceof WorkbenchError ? failure.message : "登录请求未完成，请稍后重试。");
    } finally { flight.current = false; if (alive.current) setSubmitting(false); }
  }
  return { state, safeNext, submitting, disabled, error, setError, submit };
}
