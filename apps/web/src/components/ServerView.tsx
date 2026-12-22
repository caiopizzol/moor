import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";

type Stats = {
  hostname: string;
  os: string;
  uptime: string;
  cpu: { percent: number; cores: number };
  memory: { total: string; used: string; percent: number };
  disk: { total: string; used: string; percent: number };

  disks?: { mount: string; total: string; used: string; percent: number; label?: string }[];
  containers: { running: number; total: number };
};

export function ServerView() {
  const [stats, setStats] = useState<Stats | null>(null);

  const loadStats = useCallback(async () => {
    try {
      const data = await api.server.stats();
      setStats(data);
    } catch {}
  }, []);

  useEffect(() => {
    void loadStats();
    const interval = setInterval(loadStats, 10000);
    return () => clearInterval(interval);
  }, [loadStats]);

  return (
    <div className="detail">
      <div className="server-header">
        <h2>Server</h2>
        {stats ? (
          <div className="server-meta">
            {stats.hostname} &middot; {stats.os} &middot; up {stats.uptime}
          </div>
        ) : (
          <div className="skeleton" style={{ width: 260, height: 14, marginTop: 4 }} />
        )}
      </div>

      {stats ? (
        <div className="server-stats">
          <div className="server-stat">
            <div className="server-stat-label">CPU</div>
            <div className="server-stat-value">{stats.cpu.percent}%</div>
            <div className="server-stat-sub">{stats.cpu.cores} cores</div>
            <div className="server-stat-bar">
              <div className="server-stat-fill" style={{ width: `${stats.cpu.percent}%` }} />
            </div>
          </div>
          <div className="server-stat">
            <div className="server-stat-label">Memory</div>
            <div className="server-stat-value">{stats.memory.used}</div>
            <div className="server-stat-sub">of {stats.memory.total}</div>
            <div className="server-stat-bar">
              <div className="server-stat-fill" style={{ width: `${stats.memory.percent}%` }} />
            </div>
          </div>
          {(stats.disks?.length ? stats.disks : [{ mount: "/", ...stats.disk }]).map((d) => (
            <div className="server-stat" key={d.mount}>
              <div className="server-stat-label">{d.label ?? `Disk ${d.mount}`}</div>
              <div className="server-stat-value">{d.used}</div>
              <div className="server-stat-sub">
                {d.label ? `${d.mount} · ` : ""}of {d.total} &middot; {d.percent}%
              </div>
              <div className="server-stat-bar">
                <div className="server-stat-fill" style={{ width: `${d.percent}%` }} />
              </div>
            </div>
          ))}
          <div className="server-stat">
            <div className="server-stat-label">Containers</div>
            <div className="server-stat-value">
              {stats.containers.running} / {stats.containers.total}
            </div>
            <div className="server-stat-sub">running</div>
          </div>
        </div>
      ) : (
        <div className="server-stats">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="server-stat">
              <div className="skeleton" style={{ width: 32, height: 10, marginBottom: 8 }} />
              <div className="skeleton" style={{ width: 48, height: 20, marginBottom: 6 }} />
              <div className="skeleton" style={{ width: 56, height: 10, marginBottom: 10 }} />
              <div className="skeleton" style={{ width: "100%", height: 3 }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
