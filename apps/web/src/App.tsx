import { useCallback, useEffect, useState } from "react";
import { LoginPage } from "./components/LoginPage";
import { Logo } from "./components/Logo";
import { ProjectDetail } from "./components/ProjectDetail";
import { ProjectList } from "./components/ProjectList";
import { ProjectModal } from "./components/ProjectModal";
import { ServerView } from "./components/ServerView";
import { api, type Project } from "./lib/api";

type AuthState = "loading" | "needs-setup" | "login" | "authenticated";

type View = { type: "project"; id: number } | { type: "server" } | null;

function getViewFromPath(): View {
  if (window.location.pathname === "/server") return { type: "server" };
  const match = window.location.pathname.match(/^\/projects\/(\d+)$/);
  if (match) return { type: "project", id: Number(match[1]) };
  return null;
}

export function App() {
  const [authState, setAuthState] = useState<AuthState>("loading");
  const [projects, setProjects] = useState<Project[]>([]);
  const [view, setView] = useState<View>(getViewFromPath);
  const [modal, setModal] = useState<
    { mode: "create" } | { mode: "edit"; project: Project } | null
  >(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem("moor:sidebar-collapsed") === "true",
  );
  const [actionError, setActionError] = useState<string | null>(null);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem("moor:sidebar-collapsed", String(next));
      return next;
    });
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      const result = await api.auth.status();
      if (result.needsSetup) setAuthState("needs-setup");
      else if (!result.authenticated) setAuthState("login");
      else setAuthState("authenticated");
    } catch {
      setAuthState("login");
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    const handler = () => setAuthState("login");
    window.addEventListener("moor:unauthorized", handler);
    return () => window.removeEventListener("moor:unauthorized", handler);
  }, []);

  const load = useCallback(async () => {
    try {
      setProjects(await api.projects.list());
    } catch (err) {
      setActionError(
        `Failed to load projects: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, []);

  useEffect(() => {
    if (authState === "authenticated") void load();
  }, [authState, load]);

  useEffect(() => {
    if (authState !== "authenticated") return;
    const interval = setInterval(load, 3000);
    return () => clearInterval(interval);
  }, [authState, load]);

  const navigate = useCallback((id: number | null) => {
    setView(id ? { type: "project", id } : null);
    const path = id ? `/projects/${id}` : "/";
    if (window.location.pathname !== path) {
      history.pushState(null, "", path);
    }
  }, []);

  const navigateServer = useCallback(() => {
    setView({ type: "server" });
    if (window.location.pathname !== "/server") {
      history.pushState(null, "", "/server");
    }
  }, []);

  useEffect(() => {
    const onPopState = () => setView(getViewFromPath());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === "n") {
        e.preventDefault();
        setModal({ mode: "create" });
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const selectedId = view?.type === "project" ? view.id : null;
  const serverSelected = view?.type === "server";
  const selected = projects.find((p) => p.id === selectedId) ?? null;

  if (authState === "loading") {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <Logo size={28} />
        </div>
      </div>
    );
  }

  if (authState === "needs-setup") {
    return (
      <div className="auth-page">
        <div className="auth-card">
          <Logo />
          <h1>Configuration required</h1>
          <p>
            No admin password is configured. Set <code>MOOR_INITIAL_PASSWORD</code> in the{" "}
            <code>.env</code> file next to <code>docker-compose.yml</code> and restart the
            container.
          </p>
          <pre>{`# .env
MOOR_INITIAL_PASSWORD=your-strong-password`}</pre>
          <p>
            Once an admin exists, this page becomes the login page. The env var is create-only -
            ignored on every subsequent boot - so it is safe to leave in place. Remove it after
            first login only if you want to keep the password out of the host's compose env.
          </p>
        </div>
      </div>
    );
  }

  if (authState === "login") {
    return <LoginPage onSuccess={() => setAuthState("authenticated")} />;
  }

  return (
    <div className="app">
      <ProjectList
        projects={projects}
        selectedId={selectedId}
        serverSelected={serverSelected}
        collapsed={sidebarCollapsed}
        onSelect={navigate}
        onServerSelect={navigateServer}
        onCreate={() => setModal({ mode: "create" })}
        onLogout={async () => {
          await api.auth.logout();
          setAuthState("login");
        }}
        onToggleCollapse={toggleSidebar}
      />
      {serverSelected ? (
        <ServerView />
      ) : selected ? (
        <ProjectDetail
          key={selected.id}
          project={selected}
          onUpdate={load}
          onEdit={() => setModal({ mode: "edit", project: selected })}
          onDelete={async () => {
            try {
              await api.projects.delete(selected.id);
              setActionError(null);
              navigate(null);
            } catch (err) {
              setActionError(err instanceof Error ? err.message : "Delete failed");
            }
            await load();
          }}
        />
      ) : (
        <div className="detail-empty">Select a project or press N to create one</div>
      )}
      {modal && (
        <ProjectModal
          project={modal.mode === "edit" ? modal.project : undefined}
          onClose={() => setModal(null)}
          onSave={async (data) => {
            if (modal.mode === "edit") {
              await api.projects.update(modal.project.id, data);
            } else {
              const created = await api.projects.create(data);
              navigate(created.id);
            }
            await load();
            setModal(null);
          }}
        />
      )}
      {actionError && (
        <div
          style={{
            position: "fixed",
            top: 16,
            right: 16,
            maxWidth: 420,
            background: "var(--surface-raised, #141414)",
            border: "1px solid var(--red, #f87171)",
            borderLeft: "3px solid var(--red, #f87171)",
            color: "var(--text, #e0e0e0)",
            padding: "12px 14px",
            fontSize: "0.85em",
            fontFamily: "var(--font-mono, monospace)",
            whiteSpace: "pre-wrap",
            zIndex: 1000,
            display: "flex",
            alignItems: "flex-start",
            gap: 12,
          }}
        >
          <span style={{ flex: 1 }}>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            style={{
              background: "none",
              border: "none",
              color: "var(--text-muted, #707070)",
              cursor: "pointer",
              fontSize: "1.2em",
              padding: 0,
              lineHeight: 1,
            }}
            aria-label="Dismiss"
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}
