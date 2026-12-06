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
  Lock,
} from "lucide-react";
import {
  API_BASE,
  api,
  getSessionRemainingSeconds,
  type AuthSession,
} from "../api";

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
  return `${String(hrs).padStart(2, "0")}j ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}d`;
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
    if (expiredNotice) setAuthTab("login");
  }, [expiredNotice]);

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
      setFormError(err instanceof Error ? err.message : "Gagal memproses autentikasi.");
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
      const countText = res.count > 0 ? ` (${res.count} parkiran)` : "";
      setExportMsg(`Berhasil mengunduh ${res.filename}${countText}.`);
    } catch (err) {
      setExportMsg(err instanceof Error ? err.message : "Gagal mengunduh bulk data.");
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
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", width: "100%" }}>
        <section style={{ maxWidth: 920, margin: "0 auto", padding: "24px 18px 88px" }}>
          <div
            style={{
              background: "var(--bg-surface, #111827)",
              border: "1px solid var(--border, #263142)",
              borderRadius: 16,
              padding: 22,
              marginBottom: 18,
            }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 14, alignItems: "center" }}>
              <div>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 700, color: "#4ade80", marginBottom: 6 }}>
                  <ShieldCheck size={15} /> SESI AKSES PENUH 12 JAM AKTIF
                </div>
                <h2 style={{ margin: 0, fontSize: 22 }}>{session.user.name}</h2>
                <p style={{ margin: "4px 0 0", fontSize: 13, opacity: 0.78 }}>
                  {session.user.email}
                  {session.user.organization ? ` · ${session.user.organization}` : ""}
                </p>
              </div>
              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <div
                  style={{
                    background: "rgba(56, 189, 248, 0.12)",
                    border: "1px solid rgba(56, 189, 248, 0.35)",
                    borderRadius: 12,
                    padding: "10px 14px",
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <Clock size={16} color="#38bdf8" />
                  <div>
                    <div style={{ fontSize: 11, opacity: 0.75 }}>Sisa Waktu Sesi</div>
                    <div style={{ fontSize: 16, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                      {formatCountdown(remainingSec)}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onLogout}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "10px 14px",
                    borderRadius: 10,
                    border: "1px solid rgba(248,113,113,0.45)",
                    background: "rgba(248,113,113,0.1)",
                    color: "#fca5a5",
                    cursor: "pointer",
                    fontWeight: 600,
                  }}
                >
                  <LogOut size={15} /> Keluar
                </button>
              </div>
            </div>

            <p style={{ margin: "14px 0 0", fontSize: 12.5, opacity: 0.75 }}>
              Berlaku hingga <strong>{new Date(session.expires_at_utc).toLocaleString()}</strong>. Jika sesi 12 jam berakhir, cukup <strong>login ulang</strong> dengan email &amp; password Anda tanpa perlu daftar ulang.
            </p>
          </div>

          {/* Bulk Export Card */}
          <div
            style={{
              background: "var(--bg-surface, #111827)",
              border: "1px solid var(--border, #263142)",
              borderRadius: 16,
              padding: 22,
              marginBottom: 18,
            }}
          >
            <h3 style={{ margin: "0 0 6px", fontSize: 17, display: "flex", alignItems: "center", gap: 8 }}>
              <Download size={18} /> Unduh Dataset Lengkap (Bulk Data)
            </h3>
            <p style={{ margin: "0 0 14px", fontSize: 13, opacity: 0.78 }}>
              Ekspor seluruh ~2.000 lokasi parkir HDB Singapura lengkap dengan ketersediaan live, klasifikasi status, metadata fasilitas, dan prediksi AI <code>+1h/+2h/+3h</code>.
            </p>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn-primary"
                disabled={exporting !== null}
                onClick={() => handleExport("json")}
                style={{ display: "inline-flex", alignItems: "center", gap: 7, padding: "10px 16px" }}
              >
                <Download size={15} /> {exporting === "json" ? "Menyiapkan JSON..." : "Download Bulk JSON"}
              </button>
              <button
                type="button"
                disabled={exporting !== null}
                onClick={() => handleExport("csv")}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 7,
                  padding: "10px 16px",
                  borderRadius: 10,
                  border: "1px solid var(--border, #334155)",
                  background: "rgba(255,255,255,0.04)",
                  color: "inherit",
                  cursor: "pointer",
                  fontWeight: 600,
                }}
              >
                <Download size={15} /> {exporting === "csv" ? "Menyiapkan CSV..." : "Download Bulk CSV"}
              </button>
            </div>
            {exportMsg && (
              <div style={{ marginTop: 10, fontSize: 12.5, color: "#86efac" }}>{exportMsg}</div>
            )}
          </div>

          {/* API Token & Code Snippets */}
          <div
            style={{
              background: "var(--bg-surface, #111827)",
              border: "1px solid var(--border, #263142)",
              borderRadius: 16,
              padding: 22,
            }}
          >
            <h3 style={{ margin: "0 0 8px", fontSize: 17, display: "flex", alignItems: "center", gap: 8 }}>
              <KeyRound size={18} /> Azure Functions API Token
            </h3>
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 16 }}>
              <code
                style={{
                  flex: 1,
                  padding: "10px 12px",
                  borderRadius: 10,
                  background: "rgba(0,0,0,0.35)",
                  border: "1px solid var(--border, #263142)",
                  fontSize: 12,
                  overflowX: "auto",
                  whiteSpace: "nowrap",
                }}
              >
                {showToken ? session.token : masked}
              </code>
              <button
                type="button"
                onClick={() => setShowToken((v) => !v)}
                title={showToken ? "Sembunyikan token" : "Tampilkan token"}
                style={{
                  padding: "9px 11px",
                  borderRadius: 10,
                  border: "1px solid var(--border, #334155)",
                  background: "transparent",
                  color: "inherit",
                  cursor: "pointer",
                }}
              >
                {showToken ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
              <button
                type="button"
                onClick={() => copyText("token", session.token)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  padding: "9px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--border, #334155)",
                  background: "rgba(255,255,255,0.05)",
                  color: "inherit",
                  cursor: "pointer",
                  fontSize: 12.5,
                  fontWeight: 600,
                }}
              >
                {copiedKey === "token" ? <Check size={14} color="#4ade80" /> : <Copy size={14} />}
                {copiedKey === "token" ? "Tersalin" : "Salin"}
              </button>
            </div>

            <div style={{ display: "grid", gap: 12 }}>
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4, opacity: 0.8 }}>
                  <span>Contoh cURL (Bulk Export)</span>
                  <button
                    type="button"
                    onClick={() => copyText("curl", curlSnippet)}
                    style={{ background: "none", border: "none", color: "#38bdf8", cursor: "pointer", fontSize: 12 }}
                  >
                    {copiedKey === "curl" ? "Tersalin!" : "Salin cURL"}
                  </button>
                </div>
                <pre style={{ margin: 0, padding: 12, borderRadius: 10, background: "rgba(0,0,0,0.35)", fontSize: 11.5, overflowX: "auto" }}>
                  {curlSnippet}
                </pre>
              </div>
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4, opacity: 0.8 }}>
                  <span>Contoh Python (Consume Azure Functions API)</span>
                  <button
                    type="button"
                    onClick={() => copyText("py", pySnippet)}
                    style={{ background: "none", border: "none", color: "#38bdf8", cursor: "pointer", fontSize: 12 }}
                  >
                    {copiedKey === "py" ? "Tersalin!" : "Salin Python"}
                  </button>
                </div>
                <pre style={{ margin: 0, padding: 12, borderRadius: 10, background: "rgba(0,0,0,0.35)", fontSize: 11.5, overflowX: "auto" }}>
                  {pySnippet}
                </pre>
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: "auto", width: "100%" }}>
      <section style={{ maxWidth: 540, margin: "0 auto", padding: "28px 18px 92px" }}>
        <div
          style={{
            background: "var(--bg-surface, #111827)",
            border: "1px solid var(--border, #263142)",
            borderRadius: 18,
            padding: 24,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
            <div
              style={{
                width: 38,
                height: 38,
                borderRadius: 11,
                background: "rgba(56,189,248,0.14)",
                display: "grid",
                placeItems: "center",
                color: "#38bdf8",
              }}
            >
              <Lock size={19} />
            </div>
            <div>
              <h2 style={{ margin: 0, fontSize: 20 }}>
                {lockedFeatureLabel
                  ? `Buka Fitur ${lockedFeatureLabel}`
                  : "Masuk atau Daftar ParkAhead"}
              </h2>
              <p style={{ margin: "2px 0 0", fontSize: 12.5, opacity: 0.75 }}>
                Daftar sekali, lalu gunakan sesi maksimal <strong>12 jam</strong>. Setelah habis, cukup login ulang.
              </p>
            </div>
          </div>

          {expiredNotice && (
            <div
              style={{
                margin: "12px 0",
                padding: "10px 12px",
                borderRadius: 10,
                background: "rgba(251, 191, 36, 0.12)",
                border: "1px solid rgba(251, 191, 36, 0.4)",
                color: "#fde68a",
                fontSize: 12.5,
                display: "flex",
                gap: 8,
                alignItems: "flex-start",
              }}
            >
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>
                Sesi 12 jam Anda telah berakhir. Silakan <strong>login ulang</strong> dengan email &amp; password terdaftar tanpa perlu daftar ulang.
              </span>
            </div>
          )}

          {/* Mode Switcher */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 6,
              padding: 4,
              borderRadius: 12,
              background: "rgba(0,0,0,0.28)",
              margin: "16px 0 18px",
            }}
          >
            <button
              type="button"
              onClick={() => {
                setAuthTab("login");
                setFormError(null);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                padding: "9px 12px",
                borderRadius: 9,
                border: "none",
                cursor: "pointer",
                fontWeight: 600,
                fontSize: 13,
                background: authTab === "login" ? "rgba(56,189,248,0.2)" : "transparent",
                color: authTab === "login" ? "#e0f2fe" : "inherit",
              }}
            >
              <LogIn size={15} /> Masuk (Login)
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthTab("register");
                setFormError(null);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                padding: "9px 12px",
                borderRadius: 9,
                border: "none",
                cursor: "pointer",
                fontWeight: 600,
                fontSize: 13,
                background: authTab === "register" ? "rgba(56,189,248,0.2)" : "transparent",
                color: authTab === "register" ? "#e0f2fe" : "inherit",
              }}
            >
              <UserPlus size={15} /> Daftar Akun
            </button>
          </div>

          <form onSubmit={handleSubmit} style={{ display: "grid", gap: 12 }}>
            {authTab === "register" && (
              <label style={{ display: "grid", gap: 4, fontSize: 12.5 }}>
                <span>Nama Lengkap *</span>
                <input
                  type="text"
                  required
                  minLength={2}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Contoh: Olivia Rodrigo"
                  style={{
                    padding: "10px 12px",
                    borderRadius: 10,
                    border: "1px solid var(--border, #334155)",
                    background: "rgba(0,0,0,0.25)",
                    color: "inherit",
                  }}
                />
              </label>
            )}

            <label style={{ display: "grid", gap: 4, fontSize: 12.5 }}>
              <span>Email *</span>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="nama@email.com"
                style={{
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--border, #334155)",
                  background: "rgba(0,0,0,0.25)",
                  color: "inherit",
                }}
              />
            </label>

            <label style={{ display: "grid", gap: 4, fontSize: 12.5 }}>
              <span>Password * {authTab === "register" ? "(min. 6 karakter)" : ""}</span>
              <input
                type="password"
                required
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                style={{
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--border, #334155)",
                  background: "rgba(0,0,0,0.25)",
                  color: "inherit",
                }}
              />
            </label>

            {authTab === "register" && (
              <>
                <label style={{ display: "grid", gap: 4, fontSize: 12.5 }}>
                  <span>Instansi / Organisasi (opsional)</span>
                  <input
                    type="text"
                    value={organization}
                    onChange={(e) => setOrganization(e.target.value)}
                    placeholder="Contoh: Universitas Sebelas Maret"
                    style={{
                      padding: "10px 12px",
                      borderRadius: 10,
                      border: "1px solid var(--border, #334155)",
                      background: "rgba(0,0,0,0.25)",
                      color: "inherit",
                    }}
                  />
                </label>
                <label style={{ display: "grid", gap: 4, fontSize: 12.5 }}>
                  <span>Keperluan Akses Data (opsional)</span>
                  <input
                    type="text"
                    value={purpose}
                    onChange={(e) => setPurpose(e.target.value)}
                    placeholder="Contoh: Riset prediksi parkir / integrasi API"
                    style={{
                      padding: "10px 12px",
                      borderRadius: 10,
                      border: "1px solid var(--border, #334155)",
                      background: "rgba(0,0,0,0.25)",
                      color: "inherit",
                    }}
                  />
                </label>
              </>
            )}

            {formError && (
              <div
                style={{
                  padding: "9px 12px",
                  borderRadius: 9,
                  background: "rgba(248,113,113,0.12)",
                  border: "1px solid rgba(248,113,113,0.4)",
                  color: "#fca5a5",
                  fontSize: 12.5,
                }}
              >
                {formError}
              </div>
            )}

            <button
              type="submit"
              className="btn-primary"
              disabled={submitting}
              style={{
                marginTop: 4,
                padding: "11px 16px",
                fontWeight: 700,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
              }}
            >
              {authTab === "register" ? <UserPlus size={16} /> : <LogIn size={16} />}
              {submitting
                ? "Memproses..."
                : authTab === "register"
                  ? "Daftar"
                  : "Masuk"}
            </button>
          </form>

          {onBackToMap && (
            <button
              type="button"
              onClick={onBackToMap}
              style={{
                width: "100%",
                marginTop: 12,
                padding: "9px 12px",
                borderRadius: 10,
                border: "1px solid var(--border, #334155)",
                background: "transparent",
                color: "inherit",
                opacity: 0.8,
                cursor: "pointer",
                fontSize: 12.5,
              }}
            >
              ← Kembali ke Peta Parkir &amp; Klasifikasi Publik
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
