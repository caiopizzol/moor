import { CRON_TIMEOUT_DEFAULT_MS, CRON_TIMEOUT_MAX_MS } from "@moor-sh/contract";
import { useCallback, useEffect, useState } from "react";
import { api, type Cron, type Run } from "../lib/api";

type Props = { projectId: number };

function savedOutput(text: string | null, totalBytes: number | null): string | null {
  if (!text || (totalBytes ?? 0) <= new TextEncoder().encode(text).length) return text;
  return `[earlier output was not kept]\n${text}`;
}

function describeCron(schedule: string): string | null {
  const [min, hour, dom, mon, dow, ...rest] = schedule.trim().split(/\s+/);
  if (
    min === undefined ||
    hour === undefined ||
    dom === undefined ||
    mon === undefined ||
    dow === undefined ||
    rest.length > 0
  )
    return null;

  if (min === "*" && hour === "*" && dom === "*" && mon === "*" && dow === "*")
    return "Every minute";

  const minStep = min.match(/^\*\/(\d+)$/);
  if (minStep && hour === "*" && dom === "*" && mon === "*" && dow === "*")
    return `Every ${minStep[1]} minutes`;

  const hourStep = hour.match(/^\*\/(\d+)$/);
  if (min === "0" && hourStep && dom === "*" && mon === "*" && dow === "*") {
    return `Every ${hourStep[1]} hours`;
  }

  if (min.match(/^\d+$/) && hour === "*" && dom === "*" && mon === "*" && dow === "*")
    return `Every hour at :${min.padStart(2, "0")}`;

  if (min.match(/^\d+$/) && hour.match(/^\d+$/) && dom === "*" && mon === "*" && dow === "*")
    return `Daily at ${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;

  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  if (
    min.match(/^\d+$/) &&
    hour.match(/^\d+$/) &&
    dom === "*" &&
    mon === "*" &&
    dow.match(/^[\d,]+$/)
  ) {
    const days = dow.split(",").map((d) => dayNames[Number(d)] || d);
    return `${days.join(", ")} at ${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
  }

  if (min.match(/^\d+$/) && hour.match(/^\d+$/) && dom.match(/^\d+$/) && mon === "*" && dow === "*")
    return `Monthly on day ${dom} at ${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;

  return null;
}

function isValidCron(schedule: string): boolean {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const fieldPattern = /^(\*|(\d+(-\d+)?(\/\d+)?)(,(\d+(-\d+)?(\/\d+)?))*|\*\/\d+)$/;
  return parts.every((p) => fieldPattern.test(p));
}

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  return `${mins}m ${remSecs}s`;
}

function formatTimeout(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes % 1440 === 0) return `${minutes / 1440}d timeout`;
  if (minutes % 60 === 0) return `${minutes / 60}h timeout`;
  return `${minutes}m timeout`;
}

type Frequency = "minutes" | "hourly" | "daily" | "weekly" | "monthly";

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function ScheduleBuilder({ onApply }: { onApply: (expr: string) => void }) {
  const [freq, setFreq] = useState<Frequency>("daily");
  const [every, setEvery] = useState(5);
  const [hour, setHour] = useState(0);
  const [minute, setMinute] = useState(0);
  const [days, setDays] = useState<number[]>([1]);
  const [dom, setDom] = useState(1);

  const toggleDay = (d: number) =>
    setDays((prev) =>
      prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort((a, b) => a - b),
    );

  const buildExpr = (): string => {
    switch (freq) {
      case "minutes":
        return `*/${every} * * * *`;
      case "hourly":
        return `${minute} * * * *`;
      case "daily":
        return `${minute} ${hour} * * *`;
      case "weekly":
        return `${minute} ${hour} * * ${days.join(",")}`;
      case "monthly":
        return `${minute} ${hour} ${dom} * *`;
    }
  };

  const expr = buildExpr();

  return (
    <div className="cron-builder">
      <div className="cron-builder-row">
        <select
          className="cron-builder-select"
          value={freq}
          onChange={(e) => {
            const value = e.target.value;
            if (isFrequency(value)) setFreq(value);
          }}
        >
          <option value="minutes">Every N minutes</option>
          <option value="hourly">Hourly</option>
          <option value="daily">Daily</option>
          <option value="weekly">Weekly</option>
          <option value="monthly">Monthly</option>
        </select>

        {freq === "minutes" && (
          <span className="cron-builder-inline">
            every
            <input
              type="number"
              min={1}
              max={59}
              value={every}
              onChange={(e) => setEvery(Number(e.target.value) || 1)}
              className="cron-builder-num"
            />
            min
          </span>
        )}

        {freq === "hourly" && (
          <span className="cron-builder-inline">
            at :
            <input
              type="number"
              min={0}
              max={59}
              value={minute}
              onChange={(e) => setMinute(Number(e.target.value) || 0)}
              className="cron-builder-num"
            />
          </span>
        )}

        {(freq === "daily" || freq === "weekly" || freq === "monthly") && (
          <span className="cron-builder-inline">
            at
            <input
              type="number"
              min={0}
              max={23}
              value={hour}
              onChange={(e) => setHour(Number(e.target.value) || 0)}
              className="cron-builder-num"
            />
            :
            <input
              type="number"
              min={0}
              max={59}
              value={minute}
              onChange={(e) => setMinute(Number(e.target.value) || 0)}
              className="cron-builder-num"
            />
          </span>
        )}

        {freq === "monthly" && (
          <span className="cron-builder-inline">
            on day
            <input
              type="number"
              min={1}
              max={31}
              value={dom}
              onChange={(e) => setDom(Number(e.target.value) || 1)}
              className="cron-builder-num"
            />
          </span>
        )}
      </div>

      {freq === "weekly" && (
        <div className="cron-builder-days">
          {DAY_LABELS.map((label, i) => (
            <button
              type="button"
              key={label}
              className={`cron-builder-day ${days.includes(i) ? "active" : ""}`}
              onClick={() => toggleDay(i)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      <div className="cron-builder-footer">
        <code className="cron-builder-expr">{expr}</code>
        <button type="button" className="btn btn-sm btn-run" onClick={() => onApply(expr)}>
          Apply
        </button>
      </div>
    </div>
  );
}

export function CronJobs({ projectId }: Props) {
  const [crons, setCrons] = useState<Cron[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Partial<Cron> | null>(null);
  const [saving, setSaving] = useState(false);
  const [showBuilder, setShowBuilder] = useState(false);
  const [expandedRun, setExpandedRun] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const [cronList, runData] = await Promise.all([
        api.crons.list(projectId),
        api.runs.list(projectId),
      ]);
      setCrons(cronList);

      const cronRuns = runData.runs.filter((r) => r.cron_id);
      const seenInProgress = new Set<number>();
      const deduped = cronRuns.filter((r) => {
        if (r.finished_at) return true;
        if (r.cron_id === null) return true;
        if (seenInProgress.has(r.cron_id)) return false;
        seenInProgress.add(r.cron_id);
        return true;
      });
      setRuns(deduped);
    } catch {
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
    const interval = setInterval(load, 5000);
    return () => clearInterval(interval);
  }, [load]);

  const handleSave = async () => {
    const schedule = editing?.schedule?.trim();
    if (!editing?.name?.trim() || !schedule || !editing.command?.trim()) return;
    if (!isValidCron(schedule)) return;
    setSaving(true);
    try {
      if (editing.id) {
        await api.crons.update(editing.id, {
          name: editing.name,
          schedule,
          command: editing.command,
          timeout_ms: editing.timeout_ms ?? CRON_TIMEOUT_DEFAULT_MS,
        });
      } else {
        await api.crons.create(projectId, {
          name: editing.name,
          schedule,
          command: editing.command,
          timeout_ms: editing.timeout_ms ?? CRON_TIMEOUT_DEFAULT_MS,
        });
      }
      setEditing(null);
      setShowBuilder(false);
      await load();
    } catch (e) {
      alert(`Failed to save: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (cron: Cron) => {
    try {
      await api.crons.update(cron.id, { enabled: cron.enabled ? 0 : 1 });
      await load();
    } catch (e) {
      alert(`Failed to update: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleStopRun = async (runId: number) => {
    try {
      await api.runs.stop(runId);
      await load();
    } catch (e) {
      alert(`Failed to stop: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleRunNow = async (cron: Cron) => {
    try {
      await api.crons.run(cron.id);
      await load();
    } catch (e) {
      alert(`Failed to run: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleDelete = async (cron: Cron) => {
    if (!confirm(`Delete cron "${cron.name}"?`)) return;
    try {
      await api.crons.delete(cron.id);
      await load();
    } catch (e) {
      alert(`Failed to delete: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const [initialLoad, setInitialLoad] = useState(true);
  useEffect(() => {
    if (!loading && initialLoad) {
      setInitialLoad(false);
      if (crons.length === 0) {
        setEditing({
          name: "",
          schedule: "",
          command: "",
          timeout_ms: CRON_TIMEOUT_DEFAULT_MS,
        });
      }
    }
  }, [loading, initialLoad, crons.length]);

  if (loading) return null;

  const schedule = editing?.schedule?.trim() || "";
  const valid = schedule ? isValidCron(schedule) : false;
  const description = schedule ? describeCron(schedule) : null;
  const timeoutMinutes = (editing?.timeout_ms ?? CRON_TIMEOUT_DEFAULT_MS) / 60_000;
  const timeoutValid =
    Number.isInteger(timeoutMinutes) &&
    timeoutMinutes >= 1 &&
    timeoutMinutes <= CRON_TIMEOUT_MAX_MS / 60_000;

  if (editing) {
    return (
      <div>
        <div className="cron-form-row">
          <input
            type="text"
            placeholder="name"
            value={editing.name || ""}
            onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            spellCheck={false}
            className="cron-input-name"
          />
          <input
            type="text"
            placeholder="command"
            value={editing.command || ""}
            onChange={(e) => setEditing({ ...editing, command: e.target.value })}
            spellCheck={false}
            className="cron-input-command"
          />
          <input
            type="text"
            placeholder="* * * * *"
            value={editing.schedule || ""}
            onChange={(e) => {
              setEditing({ ...editing, schedule: e.target.value });
              setShowBuilder(false);
            }}
            spellCheck={false}
            className={`cron-input-schedule ${schedule && !valid ? "invalid" : ""}`}
          />
          <input
            type="number"
            min={1}
            max={CRON_TIMEOUT_MAX_MS / 60_000}
            value={timeoutMinutes}
            onChange={(e) =>
              setEditing({ ...editing, timeout_ms: Number(e.target.value) * 60_000 })
            }
            className={`cron-input-timeout ${timeoutValid ? "" : "invalid"}`}
            title="Timeout in minutes"
          />
          <span className="cron-timeout-unit">min</span>
          {schedule && <span className={`cron-dot ${valid ? "valid" : "invalid"}`} />}
          <button
            type="button"
            className={`btn btn-sm cron-builder-toggle ${showBuilder ? "active" : ""}`}
            onClick={() => setShowBuilder(!showBuilder)}
            title="Schedule builder"
          >
            Builder
          </button>
        </div>
        {schedule && !valid ? (
          <div className="cron-hint invalid">Expected 5 fields: minute hour day month weekday</div>
        ) : valid && description ? (
          <div className="cron-hint">{description}</div>
        ) : null}

        {showBuilder && (
          <ScheduleBuilder
            onApply={(expr) => {
              setEditing({ ...editing, schedule: expr });
              setShowBuilder(false);
            }}
          />
        )}

        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <button
            type="button"
            className="btn btn-sm btn-run"
            disabled={
              saving || !editing.name?.trim() || !valid || !editing.command?.trim() || !timeoutValid
            }
            onClick={handleSave}
          >
            {saving ? "Saving..." : editing.id ? "Update" : "Create"}
          </button>
          {crons.length > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setEditing(null);
                setShowBuilder(false);
              }}
            >
              Cancel
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      {crons.length === 0 ? (
        <div className="log-empty">No scheduled jobs yet.</div>
      ) : (
        <div className="cron-rows">
          {crons.map((cron) => (
            <div key={cron.id} className="cron-row">
              <button
                type="button"
                className={`toggle ${cron.enabled ? "on" : ""}`}
                onClick={() => handleToggle(cron)}
                title={cron.enabled ? "Disable" : "Enable"}
              />
              <span className={`cron-row-name ${!cron.enabled ? "disabled" : ""}`}>
                {cron.name}
              </span>
              <span className="cron-row-command">{cron.command}</span>
              <span className="cron-row-schedule">
                {describeCron(cron.schedule) || cron.schedule}
              </span>
              <span className="cron-row-timeout">{formatTimeout(cron.timeout_ms)}</span>
              <button
                type="button"
                className="btn btn-sm btn-run"
                onClick={() => handleRunNow(cron)}
              >
                Run
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setEditing(cron)}>
                Edit
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => handleDelete(cron)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() =>
            setEditing({
              name: "",
              schedule: "",
              command: "",
              timeout_ms: CRON_TIMEOUT_DEFAULT_MS,
            })
          }
        >
          + Add
        </button>
      </div>

      {runs.length > 0 && (
        <div className="cron-runs-section">
          <h3>Recent Runs</h3>
          <div className="cron-runs-list">
            {runs.map((run) => {
              const inProgress = !run.finished_at;
              const failed = !inProgress && run.exit_code !== 0;
              const statusClass = inProgress ? "running" : failed ? "failed" : "success";
              const expanded = expandedRun === run.id;
              const output = [
                savedOutput(run.stdout, run.stdout_total_bytes),
                savedOutput(run.stderr, run.stderr_total_bytes),
              ]
                .filter(Boolean)
                .join("\n");

              return (
                <div key={run.id} className="cron-run-item">
                  <button
                    type="button"
                    className="cron-run-row"
                    onClick={() => setExpandedRun(expanded ? null : run.id)}
                  >
                    <span className={`cron-run-status ${statusClass}`}>
                      {inProgress ? <span className="spinner" /> : <span className="dot" />}
                    </span>
                    <span className="cron-run-name">{run.cron_name || "cron"}</span>
                    <span className="cron-run-cmd">{run.cron_command}</span>
                    <span className="cron-run-time">{timeAgo(run.started_at)}</span>
                    {run.duration_ms != null && (
                      <span className="cron-run-duration">{formatDuration(run.duration_ms)}</span>
                    )}
                    {inProgress ? (
                      <button
                        type="button"
                        className="cron-run-stop"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleStopRun(run.id);
                        }}
                      >
                        Stop
                      </button>
                    ) : (
                      <span className={`cron-run-exit ${failed ? "failed" : ""}`}>
                        exit {run.exit_code}
                      </span>
                    )}
                    <span className={`cron-run-chevron ${expanded ? "open" : ""}`}>&#9656;</span>
                  </button>
                  {expanded && <pre className="cron-run-output">{output || "No output."}</pre>}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function isFrequency(value: string): value is Frequency {
  return (
    value === "minutes" ||
    value === "hourly" ||
    value === "daily" ||
    value === "weekly" ||
    value === "monthly"
  );
}
