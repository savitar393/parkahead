import { useEffect, useState, type FormEvent } from "react";
import {
  KeyRound,
  LogIn,
  UserPlus,
  Clock,
  Copy,
  Check,
  Download,
  LogOut,
  Eye,
  EyeOff,
  ShieldCheck,
  AlertCircle,
  ArrowLeft,
} from "lucide-react";
import {
  API_BASE,
  api,
  getSessionRemainingSeconds,
  type AuthSession,
} from "../api";
import { AnimatePresence, motion } from "framer-motion";
import { BrandLogo } from "./BrandLogo";
import {
  SPRING_PANEL,
  SPRING_POP,
  SlidingSegmentButton,
  SlidingSegmentGroup,
} from "./MotionPrimitives";

interface Props {
  session: AuthSession | null;
  initialTab?: "login" | "register";
  expiredNotice?: boolean;
  lockedFeatureLabel?: string | null;
  onAuthenticated: (session: AuthSession) => void;
  onLogout: () => void;
  onBackToMap?: () => void;
}

function formatCountdown(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return `${String(hrs).padStart(2, "0")}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
}

export function BulkAccessView({
  session,
  initialTab = "register",
  expiredNotice = false,
  lockedFeatureLabel = null,
  onAuthenticated,
  onLogout,
  onBackToMap,
}: Props) {
  const [authTab, setAuthTab] = useState<"login" | "register">(
    expiredNotice ? "login" : initialTab
  );
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [organization, setOrganization] = useState("");
  const [purpose, setPurpose] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [remainingSec, setRemainingSec] = useState(() =>
    getSessionRemainingSeconds(session)
  );
  const [showToken, setShowToken] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [exporting, setExporting] = useState<"json" | "csv" | null>(null);
  const [exportMsg, setExportMsg] = useState<string | null>(null);

  useEffect(() => {
    setAuthTab(expiredNotice ? "login" : initialTab);
  }, [initialTab, expiredNotice]);

  useEffect(() => {
    if (!session) {
      setRemainingSec(0);
      return;
    }
    const tick = () => setRemainingSec(getSessionRemainingSeconds(session));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [session]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      const nextSession =
        authTab === "register"
          ? await api.register({ name, email, password, organization, purpose })
          : await api.login({ email, password });
      setPassword("");
      onAuthenticated(nextSession);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Authentication failed. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      /* ignore clipboard error */
    }
  }

  async function handleExport(fmt: "json" | "csv") {
    setExporting(fmt);
    setExportMsg(null);
    try {
      const res = await api.downloadBulkExport(fmt);
      const countText = res.count > 0 ? ` (${res.count.toLocaleString()} lots)` : "";
      setExportMsg(`Downloaded ${res.filename}${countText}.`);
    } catch (err) {
      setExportMsg(err instanceof Error ? err.message : "Could not export dataset.");
    } finally {
      setExporting(null);
    }
  }

  if (session) {
    const masked =
      session.token.length > 24
        ? `${session.token.slice(0, 14)}••••••••••••••••${session.token.slice(-10)}`
        : "••••••••••••••••";
    const curlSnippet = `curl -H "Authorization: Bearer ${session.token}" \\\n  "${API_BASE}/bulk/export?format=json" -o parkahead_bulk.json`;
    const pySnippet = `import requests\n\nheaders = {"Authorization": "Bearer ${session.token}"}\nr = requests.get("${API_BASE}/carparks?limit=2500", headers=headers)\nprint(r.status_code, len(r.json().get("items", [])))`;

    return (
      <div className="pa-page">
        <div className="pa-container" style={{ maxWidth: 880 }}>
          <section className="pa-card">
            <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 14, alignItems: "center" }}>
              <div>
                <div className="pill pill-high" style={{ marginBottom: 8 }}>
                  <ShieldCheck size={13} /> 12-hour session active
                </div>
                <h1 style={{ fontSize: 21, fontWeight: 800 }}>{session.user.name}</h1>
                <p style={{ margin: "3px 0 0", fontSize: 13, color: "var(--text-muted)" }}>
                  {session.user.email}
                  {session.user.organization ? ` · ${session.user.organization}` : ""}
                </p>
              </div>
              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <div className="mini-metric num" style={{ display: "flex", alignItems: "center", gap: 9, padding: "9px 13px" }}>
                  <Clock size={15} color="#38BDF8" />
                  <div>
                    <div className="mini-metric-label">Time left</div>
                    <div style={{ fontSize: 15, fontWeight: 700 }}>{formatCountdown(remainingSec)}</div>
                  </div>
                </div>
                <button type="button" className="btn-danger-soft" onClick={onLogout}>
                  <LogOut size={15} /> Sign out
                </button>
              </div>
            </div>
            <p style={{ margin: "12px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
              Valid until <strong>{new Date(session.expires_at_utc).toLocaleString()}</strong>. Sign in again anytime to renew.
            </p>
          </section>

          <section className="pa-card">
            <div className="pa-card-title" style={{ marginBottom: 8 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Download size={16} color="#BEF264" /> Full-Island Dataset Export
              </span>
            </div>
            <p style={{ margin: "0 0 14px", fontSize: 13, color: "var(--text-muted)" }}>
              Download live availability, facility specs, and +1h/+2h/+3h forecasts across Singapore HDB car parks.
            </p>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn-primary"
                disabled={exporting !== null}
                onClick={() => handleExport("json")}
              >
                <Download size={15} /> {exporting === "json" ? "Preparing JSON..." : "Export JSON"}
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={exporting !== null}
                onClick={() => handleExport("csv")}
              >
                <Download size={15} /> {exporting === "csv" ? "Preparing CSV..." : "Export CSV"}
              </button>
            </div>
            {exportMsg && (
              <div style={{ marginTop: 10, fontSize: 12.5, color: "var(--avail-high)" }}>{exportMsg}</div>
            )}
          </section>

          <section className="pa-card">
            <div className="pa-card-title" style={{ marginBottom: 10 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <KeyRound size={16} color="#A78BFA" /> API Access Token
              </span>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 14 }}>
              <code className="auth-code-block" style={{ flex: 1, whiteSpace: "nowrap" }}>
                {showToken ? session.token : masked}
              </code>
              <button
                type="button"
                className="btn-secondary"
                style={{ padding: "9px 11px" }}
                onClick={() => setShowToken((v) => !v)}
                aria-label={showToken ? "Hide token" : "Reveal token"}
              >
                {showToken ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => copyText("token", session.token)}
              >
                {copiedKey === "token" ? <Check size={14} color="#4ADE80" className="pa-icon-pop" /> : <Copy size={14} />}
                {copiedKey === "token" ? "Copied" : "Copy"}
              </button>
            </div>

            <div style={{ display: "grid", gap: 12 }}>
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 5, color: "var(--text-muted)" }}>
                  <span>cURL</span>
                  <button type="button" className="btn-ghost" style={{ padding: "2px 8px", color: "var(--historical)" }} onClick={() => copyText("curl", curlSnippet)}>
                    {copiedKey === "curl" ? "Copied" : "Copy"}
                  </button>
                </div>
                <pre className="auth-code-block">{curlSnippet}</pre>
              </div>
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 5, color: "var(--text-muted)" }}>
                  <span>Python</span>
                  <button type="button" className="btn-ghost" style={{ padding: "2px 8px", color: "var(--historical)" }} onClick={() => copyText("py", pySnippet)}>
                    {copiedKey === "py" ? "Copied" : "Copy"}
                  </button>
                </div>
                <pre className="auth-code-block">{pySnippet}</pre>
              </div>
            </div>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="pa-page">
      <section className="auth-shell">
        <motion.div layout transition={SPRING_PANEL} className="auth-card">
          <div className="auth-header">
            <motion.div
              className="auth-icon-badge"
              whileHover={{ scale: 1.06, rotate: -2 }}
              transition={SPRING_POP}
            >
              <BrandLogo size={24} />
            </motion.div>
            <div>
              <h1 style={{ fontSize: 20, fontWeight: 800, lineHeight: 1.25 }}>
                {lockedFeatureLabel
                  ? `Sign in for ${lockedFeatureLabel}`
                  : authTab === "login"
                    ? "Welcome back"
                    : "Create your ParkAhead account"}
              </h1>
              <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
                Unlock 1–3h AI parking forecasts, fee estimates, and full-island search.
              </p>
            </div>
          </div>

          <AnimatePresence>
            {expiredNotice && (
              <motion.div
                className="auth-notice auth-notice-warn"
                role="status"
                initial={{ opacity: 0, y: -6, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.98 }}
                transition={SPRING_POP}
              >
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>Your 12-hour session expired. Sign in again with your registered email.</span>
              </motion.div>
            )}
          </AnimatePresence>

          <SlidingSegmentGroup
            activeKey={authTab}
            tone="lime-soft"
            className="auth-switcher"
            role="tablist"
            aria-label="Authentication mode"
          >
            <SlidingSegmentButton
              slideKey="login"
              role="tab"
              aria-selected={authTab === "login"}
              className={`auth-tab ${authTab === "login" ? "active" : ""}`}
              onClick={() => {
                setAuthTab("login");
                setFormError(null);
              }}
            >
              <LogIn size={14} /> Sign in
            </SlidingSegmentButton>
            <SlidingSegmentButton
              slideKey="register"
              role="tab"
              aria-selected={authTab === "register"}
              className={`auth-tab ${authTab === "register" ? "active" : ""}`}
              onClick={() => {
                setAuthTab("register");
                setFormError(null);
              }}
            >
              <UserPlus size={14} /> Create account
            </SlidingSegmentButton>
          </SlidingSegmentGroup>

          <AnimatePresence mode="wait" initial={false}>
            <motion.form
              key={authTab}
              onSubmit={handleSubmit}
              className="auth-form"
              initial={{ opacity: 0, x: authTab === "register" ? 20 : -20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: authTab === "register" ? -20 : 20 }}
              transition={{
                x: { type: "spring", stiffness: 420, damping: 34, mass: 0.8 },
                opacity: { duration: 0.16 },
              }}
              style={{ gap: 13 }}
            >
            {authTab === "register" && (
              <label className="auth-field" htmlFor="auth-name">
                <span>Full name</span>
                <input
                  id="auth-name"
                  name="name"
                  type="text"
                  className="auth-input"
                  required
                  minLength={2}
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Alex Tan"
                />
              </label>
            )}

            <label className="auth-field" htmlFor="auth-email">
              <span>Email</span>
              <input
                id="auth-email"
                name="email"
                type="email"
                className="auth-input"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </label>

            <label className="auth-field" htmlFor="auth-password">
              <span>Password {authTab === "register" ? "(min. 6 characters)" : ""}</span>
              <div style={{ position: "relative" }}>
                <input
                  id="auth-password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  className="auth-input"
                  style={{ paddingRight: 40 }}
                  required
                  minLength={6}
                  autoComplete={authTab === "register" ? "new-password" : "current-password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  style={{
                    position: "absolute",
                    right: 6,
                    top: "50%",
                    transform: "translateY(-50%)",
                    border: "none",
                    background: "transparent",
                    color: "var(--text-muted)",
                    padding: 6,
                    display: "grid",
                    placeItems: "center",
                  }}
                >
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </label>

            {authTab === "register" && (
              <div className="auth-row-2">
                <label className="auth-field" htmlFor="auth-org">
                  <span>Organization (optional)</span>
                  <input
                    id="auth-org"
                    name="organization"
                    type="text"
                    className="auth-input"
                    value={organization}
                    onChange={(e) => setOrganization(e.target.value)}
                    placeholder="University / Team"
                  />
                </label>
                <label className="auth-field" htmlFor="auth-purpose">
                  <span>Use case (optional)</span>
                  <input
                    id="auth-purpose"
                    name="purpose"
                    type="text"
                    className="auth-input"
                    value={purpose}
                    onChange={(e) => setPurpose(e.target.value)}
                    placeholder="Commute / Research"
                  />
                </label>
              </div>
            )}

            <AnimatePresence>
              {formError && (
                <motion.div
                  className="auth-notice auth-notice-error"
                  role="alert"
                  initial={{ opacity: 0, y: -6, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -6, scale: 0.98 }}
                  transition={SPRING_POP}
                >
                  <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{formError}</span>
                </motion.div>
              )}
            </AnimatePresence>

            <motion.button
              type="submit"
              className="btn-primary"
              disabled={submitting}
              whileTap={{ scale: 0.98 }}
              transition={SPRING_POP}
              style={{ width: "100%", height: 42, marginTop: 4 }}
            >
              {authTab === "register" ? <UserPlus size={15} /> : <LogIn size={15} />}
              {submitting
                ? "Please wait..."
                : authTab === "register"
                  ? "Create account"
                  : "Sign in"}
            </motion.button>
          </motion.form>
          </AnimatePresence>

          <div className="auth-footer">
            <span>12-hour session · Free access</span>
            {onBackToMap && (
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: "4px 8px", fontSize: 12 }}
                onClick={onBackToMap}
              >
                <ArrowLeft size={13} /> Back to live map
              </button>
            )}
          </div>
        </motion.div>
      </section>
    </div>
  );
}
