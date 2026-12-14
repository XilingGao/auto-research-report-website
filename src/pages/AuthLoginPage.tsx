import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Github } from "lucide-react";
import { githubLoginHref, registerRouteFor } from "./workbench-navigation";
import { AuthCard, AuthNotices, PasswordField, StaticAuthCard, useAuthPage } from "./auth-page-ui";

export default function AuthLoginPage() {
  return import.meta.env.VITE_WORKBENCH_MODE === "enabled" ? <LoginForm /> : <StaticAuthCard />;
}
function LoginForm() {
  const { state, safeNext, submitting, disabled, error, setError, submit } = useAuthPage();
  const [username, setUsername] = useState(""), [password, setPassword] = useState("");
  function login(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    if (!username || !password) { setError("请输入用户名和密码。"); return; }
    if (username !== username.trim()) { setError("用户名不能包含首尾空格。"); return; }
    void submit(state => state.loginLocal(username, password));
  }
  return <AuthCard title="登录" description="欢迎回来，继续你的研究。">
    <AuthNotices state={state} />
    <form className="auth-form" aria-label="用户名密码登录" onSubmit={login} noValidate>
      <div className="auth-field"><label htmlFor="login-username">用户名</label><input id="login-username" name="username" autoComplete="username" required value={username} disabled={submitting} autoCapitalize="none" spellCheck={false} onChange={event => setUsername(event.target.value)} /></div>
      <PasswordField id="login-password" label="密码" value={password} onChange={setPassword} autoComplete="current-password" disabled={submitting} />
      {error && <p className="auth-notice auth-error" role="alert">{error}</p>}
      <button className="auth-button auth-primary" type="submit" disabled={disabled}>{submitting ? "正在登录…" : "登录"}</button>
    </form>
    <div className="auth-divider"><span>或</span></div>
    <a className="auth-button auth-github" href={githubLoginHref(safeNext)} onClick={state?.clearLoginResult}><Github size={18} aria-hidden="true" />使用 GitHub 账号登录</a>
    <p className="auth-footer">还没有账号？ <Link to={registerRouteFor(safeNext)}>立即注册</Link></p>
  </AuthCard>;
}
