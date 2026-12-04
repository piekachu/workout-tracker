// Date maths and repeat logic shared by /tasks/ and the Today screen.
// Dates are local-time "YYYY-MM-DD" strings, never UTC (toISOString and
// new Date("YYYY-MM-DD") drift a day in Asia/Seoul around midnight).
window.TasksCore = (function () {
  const pad = (n) => String(n).padStart(2, "0");
  const localISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parse = (iso) => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); };
  const addDays = (iso, n) => { const d = parse(iso); d.setDate(d.getDate() + n); return localISO(d); };
  const firstOf = (iso) => iso.slice(0, 8) + "01";
  const addMonths = (iso, n) => { const d = parse(iso); return localISO(new Date(d.getFullYear(), d.getMonth() + n, 1)); };
  const weekStart = (iso) => addDays(iso, -parse(iso).getDay());   // weeks run Sunday to Saturday
  const periodStart = (horizon, iso) => (horizon === "week" ? weekStart(iso) : horizon === "month" ? firstOf(iso) : iso);

  // Where a repeating task lands next, anchored to its own horizon.
  function nextPeriod(t) {
    let next = t.recur === "daily" ? addDays(t.period_start, 1)
      : t.recur === "weekly" ? addDays(t.period_start, 7)
      : addMonths(firstOf(t.period_start), 1);
    if (t.recur === "monthly" && t.horizon === "day") {
      const d = parse(t.period_start), target = new Date(d.getFullYear(), d.getMonth() + 1, 1);
      const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
      next = localISO(new Date(target.getFullYear(), target.getMonth(), Math.min(d.getDate(), last)));
    }
    next = periodStart(t.horizon, next);
    // a week task set to repeat daily would land in the same week: step a whole period instead
    if (next === t.period_start) next = periodStart(t.horizon, t.horizon === "week" ? addDays(next, 7) : addMonths(next, 1));
    return next;
  }

  // Insert the next occurrence of a just-completed repeating task. Resolves to
  // the new row, or null when it already exists or the insert failed.
  async function spawnNext(sb, t, existing) {
    if (!t.period_start) return null;          // backlog sub-tasks don't repeat
    const next = nextPeriod(t);
    if (existing.some((x) => x.title === t.title && x.horizon === t.horizon && x.period_start === next && x.recur === t.recur)) return null;
    const row = { title: t.title, notes: t.notes, horizon: t.horizon, period_start: next, start_time: t.start_time,
      end_time: t.end_time, priority: t.priority, recur: t.recur, end_on: t.end_on && t.period_start ? addDays(next, Math.round((parse(t.end_on) - parse(t.period_start)) / 86400000)) : null, color: t.color, parent_id: t.parent_id };
    if (usesSlider(t)) row.progress = 0;
    const { data, error } = await sb.from("tasks").insert(row).select().single();
    return error ? null : data;
  }

  // A task with sub-tasks is done exactly when all of them are. After a task changes,
  // walk up its ancestors and fix their done state. Works from the database alone, so the
  // Today screen (which only holds some tasks) can use it too. Resolves to the changed parents.
  async function syncParents(sb, t) {
    const changed = [];
    let pid = t.parent_id;
    while (pid) {
      const [kids, par] = await Promise.all([
        sb.from("tasks").select("id, done_at").eq("parent_id", pid),
        sb.from("tasks").select("id, done_at, parent_id").eq("id", pid).maybeSingle(),
      ]);
      if (kids.error || par.error || !par.data || !(kids.data || []).length) break;
      const allDone = kids.data.every((k) => k.done_at), isDone = !!par.data.done_at;
      if (allDone === isDone) break;           // nothing changes, so nothing above it changes either
      const next = allDone ? new Date().toISOString() : null;
      const { error } = await sb.from("tasks").update({ done_at: next }).eq("id", pid);
      if (error) break;
      changed.push({ id: pid, done_at: next });
      pid = par.data.parent_id;
    }
    return changed;
  }

  // Progress slider (t.progress is 0-100) vs the plain status button (t.progress is null).
  const usesSlider = (t) => t.progress !== null && t.progress !== undefined;
  const pctOf = (t) => (t.done_at ? 100 : t.progress || 0);
  // the columns to write when a task is ticked done or reopened; reopening keeps a partial value
  function statusPatch(t, st) {
    const patch = { done_at: st === "done" ? new Date().toISOString() : null, in_progress: false };
    if (st !== "done") { patch.progress = !t.progress || t.progress >= 100 ? 0 : t.progress; patch.in_progress = patch.progress > 0; }
    return patch;
  }
  // ...and when its progress ring is dragged to v
  const progressPatch = (t, v) => ({ progress: v, done_at: v >= 100 ? t.done_at || new Date().toISOString() : null, in_progress: v > 0 && v < 100 });
  // switching a task between the slider and the button keeps where it was
  const modePatch = (t, slider) => (slider ? { progress: t.done_at ? 100 : t.in_progress ? 50 : 0 } : { progress: null, in_progress: !t.done_at && (t.progress || 0) > 0 });

  // Remember how far a task got on a day: from where it started that day to where it is now.
  async function logProgress(sb, id, day, before, after) {
    const { data } = await sb.from("task_log").select("from_pct").eq("task_id", id).eq("done_on", day).maybeSingle();
    const from = data ? data.from_pct : before;
    const q = after > from ? sb.from("task_log").upsert({ task_id: id, done_on: day, from_pct: from, to_pct: after }, { onConflict: "task_id,done_on" })
      : sb.from("task_log").delete().eq("task_id", id).eq("done_on", day);         // undone again: nothing to remember
    const { error } = await q;
    return !error;
  }

  return { logProgress, usesSlider, pctOf, statusPatch, progressPatch, modePatch, syncParents, pad, localISO, parse, addDays, firstOf, addMonths, weekStart, periodStart, nextPeriod, spawnNext };
})();
