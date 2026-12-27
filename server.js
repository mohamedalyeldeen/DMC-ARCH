require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const { readTab, readTabsBatch, readTabsBatchCached, updateTab, getConfig, setConfig } = require('./lib/sheets');
const { sign, requireAuth, requireLeader, requireOwner, requireAssigner, isLeader, isTeamWide } = require('./lib/auth');
const { sendMail, taskAssignedEmail } = require('./lib/mailer');
const scheduler = require('./lib/scheduler');
const achievements = require('./lib/achievements');
const dailyReport = require('./lib/dailyReport');
const vault = require('./lib/vault');
const gamesLib = require('./lib/games');

const app = express();
app.use(cors());
// The owner's data-sync uploads (/api/sync/*) are bigger than the 100 KB default;
// everything else keeps the default limit.
const jsonDefault = express.json();
const jsonSync = express.json({ limit: '3mb' });
app.use((req, res, next) => (req.path.startsWith('/api/sync/') ? jsonSync : jsonDefault)(req, res, next));
app.use(express.static(path.join(__dirname, 'public')));

// Holidays rarely change but every date-math route (task create/edit/move,
// capacity, etc.) needs them loaded into the scheduler before it runs —
// cached for 5 minutes so this doesn't add a Sheets read to every request.
// Only wired into /api/* routes below (skipping auth/status/login and
// anything else that never touches a date) to avoid needless work on
// requests that don't need it at all.
const holidaysReader = makeCachedReader(async () => {
  const rows = await readTab('Holidays').catch(() => []);
  return rows.map(r => r.date).filter(Boolean);
}, 5 * 60 * 1000);
async function ensureHolidaysLoaded() {
  const dates = await holidaysReader.get();
  scheduler.setHolidays(dates);
}
function invalidateHolidaysCache() { holidaysReader.invalidate(); }
app.use('/api', (req, res, next) => { ensureHolidaysLoaded().catch(() => {}).then(() => next()); });

const COLORS = ['#E2892B', '#3E7C74', '#7C6AA6', '#C4574B', '#4C7EA8', '#8A9A3B'];
const COLUMN_ORDER = ['todo', 'inprogress', 'submitted', 'done'];

// Task categorization taxonomy — replaces free-text task titles with a
// structured Zone → Project cascade, a free-text Building, and a fixed
// task-type dropdown. Validated server-side too (not just in the UI) so a
// bad request can't store an inconsistent zone/project pairing.
const ZONE_PROJECTS = {
  'October': ['Club District', 'Lagoon', 'Mountain Park', 'Commercial Building', 'COP', 'Kingsway'],
  'New Cairo': ['Old Lagoon', 'New Lagoon', 'Club District', 'Body', 'Heart Work', 'Aliva', 'MV1 Extension'],
  'North Coast': ['Evia', 'Skala', 'Crete', 'Rhodes', 'Levels']
};
const TASK_TYPES = ['Coordination', 'Modeling', 'RFI', 'RFP', 'SD', 'Study', 'QS', 'Clean Copy', 'As Built'];

function validateTaskCategorization(zone, project, taskType) {
  if (!zone || !project || !taskType) throw new Error('BAD_REQUEST');
  if (!ZONE_PROJECTS[zone] || !ZONE_PROJECTS[zone].includes(project)) throw new Error('BAD_REQUEST');
  if (!TASK_TYPES.includes(taskType)) throw new Error('BAD_REQUEST');
}

// Shop-drawing metadata used by the Log tab (productivity + project
// progress). All three are optional so existing tasks created before this
// feature just show blank/zero for them rather than breaking.
const SHEET_FORMATS = ['CAD', 'BIM'];
const REVISION_NUMBERS = ['Rev.0', 'Rev.1', 'Rev.2', 'Rev.3', 'Rev.4', 'Rev.5'];
function normalizeSheetFormat(sf) {
  if (sf === undefined || sf === null || sf === '') return '';
  if (!SHEET_FORMATS.includes(sf)) throw new Error('BAD_REQUEST');
  return sf;
}
function normalizeRevisionNo(rv) {
  if (rv === undefined || rv === null || rv === '') return '';
  if (!REVISION_NUMBERS.includes(rv)) throw new Error('BAD_REQUEST');
  return rv;
}
function normalizeNumDrawings(n) {
  if (n === undefined || n === null || n === '') return 0;
  const v = parseInt(n, 10);
  return (isNaN(v) || v < 0) ? 0 : v;
}

// Reads the ChecklistTemplates tab and groups it into { taskType: { item:
// [text, text, ...] } }. The set of "items" available for a given Task
// Title is derived entirely from whatever distinct (taskType, item) pairs
// exist in the sheet — an owner adding a new item name (or new taskType)
// there is all it takes for it to show up as selectable, no code change.
// Cached briefly: this gets read on every /api/state poll (every ~8s per
// open tab), but the owner editing it directly in the sheet is rare —
// re-reading it that often was needless load against the Sheets API quota.
// Cached briefly: this gets read on every /api/state poll (every ~8s per
// open tab), but the owner editing it directly in the sheet is rare —
// re-reading it that often was needless load against the Sheets API quota.
const checklistTemplatesReader = makeCachedReader(async () => {
  const rows = await readTab('ChecklistTemplates').catch(() => []);
  const map = {};
  rows.forEach(row => {
    if (!row.taskType || !row.item || !row.text) return;
    if (!map[row.taskType]) map[row.taskType] = {};
    if (!map[row.taskType][row.item]) map[row.taskType][row.item] = [];
    map[row.taskType][row.item].push(row);
  });
  Object.keys(map).forEach(tt => {
    Object.keys(map[tt]).forEach(item => {
      map[tt][item] = map[tt][item].sort((a, b) => (a.order || 0) - (b.order || 0)).map(r => r.text);
    });
  });
  // Clean Copy offers the same items as SD until it gets rows of its own.
  if (!map['Clean Copy'] && map['SD']) map['Clean Copy'] = map['SD'];
  return map;
}, 60000);
async function getChecklistTemplates() { return checklistTemplatesReader.get(); }

// Resolves the taskItem + checklist for a task being created or edited.
// Checklists are 100% template-driven — nobody types a checklist item by
// hand, ever; adding one means adding a row to ChecklistTemplates instead.
// - If the (possibly just-changed) taskType has no templates at all, there's
//   no Task Item and no checklist, full stop.
// - If it does, a valid taskItem is required, and picking one snapshots
//   the template's current text into fresh, unchecked checklist items.
// - If the taskItem hasn't actually changed, the existing checklist (with
//   whatever progress the assignee has made) is left untouched.
async function resolveTaskItemAndChecklist(taskType, taskItemRaw, currentTaskItem, currentChecklist) {
  const templates = await getChecklistTemplates();
  const availableItems = templates[taskType] ? Object.keys(templates[taskType]) : [];
  if (availableItems.length === 0) return { taskItem: '', checklist: [] };
  const taskItem = (taskItemRaw || '').trim();
  if (!taskItem || !availableItems.includes(taskItem)) throw new Error('BAD_REQUEST');
  if (taskItem === currentTaskItem && Array.isArray(currentChecklist) && currentChecklist.length > 0) {
    return { taskItem, checklist: currentChecklist };
  }
  return { taskItem, checklist: templates[taskType][taskItem].map(text => ({ id: genId('cl'), text, done: false })) };
}

// The display "title" everywhere else in the app (board cards, Gantt bars,
// notifications, achievements, dashboard, search) stays a single string —
// this composes it from the four structured fields so none of that other
// code needs to know about zone/project/building/taskType individually.
function composeTaskTitle({ zone, project, building, taskType }) {
  const parts = [taskType, zone, project];
  if (building) parts.push(building);
  return parts.filter(Boolean).join(' · ');
}

function genId(prefix) { return prefix + crypto.randomBytes(4).toString('hex'); }
function today() { return new Date().toISOString().slice(0, 10); }

// Only the owner or a team leader can delete a task, move it backward, or
// approve it forward past "submitted" — never a senior or plain member.
// A team leader's reach is anyone on any team — just picking the "Team
// Leader" checkbox is enough, no further configuration — except another
// team leader.
function canLeadAssignTo(user, assigneeId, membersCache) {
  if (user.role === 'owner') return true;
  if (!user.isTeamLead) return false;
  if (assigneeId === user.id) return true;
  const target = membersCache.find(m => m.id === assigneeId);
  return !!(target && !target.isTeamLead);
}

// Owner, team leader, or senior can create/edit a task's assignment — this
// is the "who am I allowed to hand this task to" check used by
// POST/PUT/duplicate on /api/tasks. Both tiers reach anyone on any team —
// no team boundary, no per-person configuration, just the checkbox:
// - Team leader: self, or anyone else (any team) who isn't another team
//   leader.
// - Senior: self, or anyone else (any team) who isn't a team leader or
//   another senior. The only difference from a team leader is that a
//   senior can never delete a task (see canLeadAssignTo above / the
//   requireLeader-gated delete/restore/approve endpoints).
// - Plain member / viewer: nobody — no assignment rights at all.
function canAssignTo(user, assigneeId, membersCache) {
  if (user.role === 'owner') return true;
  if (user.isViewer) return false;
  if (assigneeId === user.id) return !!(user.isTeamLead || user.isSenior);
  if (!user.isTeamLead && !user.isSenior) return false;
  const target = membersCache.find(m => m.id === assigneeId);
  if (!target) return false;
  if (user.isTeamLead) return !target.isTeamLead;
  return !target.isTeamLead && !target.isSenior;
}

function sendErr(res, e) {
  // Validation failures that carry their own specific, user-facing wording
  // (e.g. "Row 5: the date must be inside 2026-10.") — see lib/dailyReport.js.
  if (e.userMessage) return res.status(400).json({ error: e.userMessage });
  // A write to a tab that doesn't exist yet in the Google Sheet (e.g. someone
  // upgraded the server code but hasn't added the new tab) surfaces as a raw
  // Google API error, not one of our own thrown Error messages — catch that
  // pattern here so the person gets an actionable message instead of the
  // generic 500 fallback below.
  if (e.tabName) {
    return res.status(400).json({ error: `Your Google Sheet doesn't have a tab named exactly "${e.tabName}" yet. Add it (spelled exactly like that, case-sensitive) and try again — see the README.` });
  }
  const map = { NOT_FOUND: 404, FORBIDDEN: 403, USERNAME_TAKEN: 409, BAD_REQUEST: 400, OVERLAP: 409, WEEKEND_DATE: 400, CHECKLIST_INCOMPLETE: 400 };
  const status = map[e.message] || 500;
  const messages = {
    NOT_FOUND: 'That record no longer exists.',
    FORBIDDEN: "You don't have permission to do that.",
    USERNAME_TAKEN: 'That username is already taken.',
    BAD_REQUEST: 'Missing or invalid data.',
    OVERLAP: 'This overlaps with another task already scheduled for this person. Check "Allow Task Overlap" to schedule it anyway.',
    WEEKEND_DATE: 'Friday/Saturday and public holidays are non-working days — tasks can\'t start or end on one of those.',
    CHECKLIST_INCOMPLETE: 'Check off every checklist item before submitting this for review.'
  };
  console.error(e);
  res.status(status).json({ error: messages[e.message] || `Something went wrong: ${e.message || 'unknown error'}` });
}

// Friday/Saturday are non-working days: nobody gets assigned a task that
// starts or ends on one of them. Only checked against manually-picked dates
// — auto-scheduled dates are computed by lib/scheduler.js and always land
// on a working day by construction.
function assertWorkingDates(...dates) {
  dates.filter(Boolean).forEach(d => {
    if (scheduler.isNonWorkingDay(d)) throw new Error('WEEKEND_DATE');
  });
}

// Wraps updateTab so a write to a tab that doesn't exist yet in the Google
// Sheet (e.g. WorkDays/ProjectTargets before someone's added them) throws
// an error tagged with the tab name, instead of a raw, unreadable Google
// API error — sendErr() turns that into an actionable message.
async function updateTabSafe(tab, fn) {
  try {
    return await updateTab(tab, fn);
  } catch (e) {
    if (/Unable to parse range|Requested entity was not found|Invalid range/i.test(e.message || '')) {
      const err = new Error('SHEET_TAB_MISSING');
      err.tabName = tab;
      throw err;
    }
    throw e;
  }
}

async function notifyAssignment(task, actor) {
  try {
    const members = await readTab('Members');
    const member = members.find(m => m.id === task.assignee);
    if (!member || !member.email) return;
    const assignedBy = actorLabel(actor);
    const { subject, text, html } = taskAssignedEmail({
      memberName: member.name, taskTitle: task.title, description: task.description,
      due: task.due, assignedBy
    });
    await sendMail({ to: member.email, subject, text, html });
  } catch (e) {
    console.error('notifyAssignment failed:', e.message);
  }
}

// In-app notification (separate from, and in addition to, the optional email above).
async function addNotification(userId, taskId, type, message, actorName) {
  if (!userId) return;
  try {
    await updateTab('Notifications', rows => {
      rows.push({
        id: genId('n'), userId, taskId, type, message, actorName: actorName || '', read: false,
        createdAt: new Date().toISOString()
      });
      return rows;
    });
  } catch (e) {
    console.error('addNotification failed:', e.message);
  }
}

// Persists newly-earned achievements (from lib/achievements.evaluateAchievements)
// as rows in the Achievements tab. `celebration`-type ones start unseen so
// the owning member's client shows the modal once, then marks it seen.
async function persistAchievements(memberId, earned) {
  if (!earned.length) return [];
  const saved = [];
  await updateTab('Achievements', rows => {
    earned.forEach(a => {
      const row = {
        id: genId('ach'), memberId, type: a.type, triggerKey: a.triggerKey,
        icon: a.icon, title: a.title, message: a.message, celebration: a.celebration,
        seen: !a.celebration, // non-celebration milestones don't need a "seen" gate
        earnedAt: new Date().toISOString(), meta: {}
      };
      rows.push(row);
      saved.push(row);
    });
    return rows;
  });
  return saved;
}

// Re-evaluates achievements for one member after something about their
// tasks changed (a task completed) or just on a normal state read (for the
// once-a-day streak touch). Skips the Members-tab write entirely once
// today's streak check has already run for this member, so polling /api/state
// every few seconds doesn't turn into a sheet write every few seconds.
// Returns { newAchievements, member } — `member` is always the freshest
// row available (only re-read from the sheet if it was actually touched).
async function evaluateMemberAchievements(memberId, allTasks, justCompletedTask, membersCache) {
  const memberTasks = allTasks.filter(t => t.assignee === memberId);
  const todayStr = today();
  let member = (membersCache || []).find(m => m.id === memberId);
  const alreadyToday = member && member.streakLastCheckedDate === todayStr;

  // Only a completion event needs to run even when the streak was already
  // touched today (a task can complete more than once a day).
  if (alreadyToday && !justCompletedTask) {
    return { newAchievements: [], member };
  }

  await updateTab('Members', rows => {
    const m = rows.find(r => r.id === memberId);
    if (!m) return rows;
    const streak = achievements.touchOverdueStreak(m, memberTasks, todayStr);
    m.noOverdueStreak = streak.noOverdueStreak;
    m.streakLastCheckedDate = streak.streakLastCheckedDate;
    if (justCompletedTask && achievements.isFinishedEarly(justCompletedTask)) {
      m.tasksFinishedEarly = (m.tasksFinishedEarly || 0) + 1;
    }
    member = m;
    return rows;
  });
  if (!member) return { newAchievements: [], member: null };

  const existing = await readTab('Achievements').catch(() => []);
  const existingKeys = new Set(existing.filter(a => a.memberId === memberId).map(a => `${a.type}:${a.triggerKey}`));
  const ctx = { memberTasks, justCompletedTask, streak: { noOverdueStreak: member.noOverdueStreak }, todayStr };
  const earned = achievements.evaluateAchievements(ctx, existingKeys);
  const newAchievements = earned.length ? await persistAchievements(memberId, earned) : [];
  return { newAchievements, member };
}

// Owner password hash + display name rarely change but /api/auth/status
// gets hit on every single page load (before anyone's even logged in), and
// login-owner on every attempt — caching these briefly matters most when
// many people are opening the app around the same time (e.g. start of day).
const ownerConfigReader = makeCachedReader(async () => {
  const [hash, name] = await Promise.all([getConfig('ownerPasswordHash'), getConfig('ownerName')]);
  return { hash, name };
}, 60000);
function invalidateOwnerConfigCache() { ownerConfigReader.invalidate(); }

app.post('/api/auth/set-owner-name', requireAuth, requireOwner, async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Enter a name.' });
    await setConfig('ownerName', name);
    invalidateOwnerConfigCache();
    const token = sign({ role: 'owner', name });
    res.json({ token, role: 'owner', name });
  } catch (e) { sendErr(res, e); }
});

function actorLabel(actor) {
  return actor.name || (actor.role === 'owner' ? 'The board owner' : 'A team leader');
}

// ---------- AUTH ----------
app.get('/api/auth/status', async (req, res) => {
  try {
    const { hash } = await ownerConfigReader.get();
    res.json({ setupNeeded: !hash });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/auth/setup', async (req, res) => {
  try {
    const { hash: existingHash } = await ownerConfigReader.get();
    if (existingHash) return res.status(400).json({ error: 'Setup was already completed.' });
    const { password, ownerName } = req.body;
    if (!password || password.length < 3) return res.status(400).json({ error: 'Choose a password with at least 3 characters.' });
    const h = await bcrypt.hash(password, 10);
    await setConfig('ownerPasswordHash', h);
    await setConfig('ownerName', (ownerName || 'Board Owner').trim());
    invalidateOwnerConfigCache();
    const existingTeams = await readTab('Teams');
    if (existingTeams.length === 0) {
      await updateTab('Teams', () => ([
        { id: 'team1', name: 'Team Alpha', color: '#E2892B' },
        { id: 'team2', name: 'Team Beta', color: '#3E7C74' },
        { id: 'team3', name: 'Team Gamma', color: '#7C6AA6' },
        { id: 'team4', name: 'Team Delta', color: '#4C7EA8' }
      ]));
      invalidateTeamsCache();
    }
    const finalName = (ownerName || 'Board Owner').trim();
    const token = sign({ role: 'owner', name: finalName });
    res.json({ token, role: 'owner', name: finalName });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/auth/login-owner', async (req, res) => {
  try {
    const { hash, name } = await ownerConfigReader.get();
    if (!hash) return res.status(400).json({ error: 'Board has not been set up yet.' });
    const ok = await bcrypt.compare(req.body.password || '', hash);
    if (!ok) return res.status(401).json({ error: 'Incorrect owner password.' });
    const ownerName = name || 'Board Owner';
    const token = sign({ role: 'owner', name: ownerName });
    res.json({ token, role: 'owner', name: ownerName });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/auth/login-member', async (req, res) => {
  try {
    const { username, password } = req.body;
    const members = await readTab('Members');
    const m = members.find(x => (x.username || '').toLowerCase() === (username || '').trim().toLowerCase());
    if (!m) return res.status(401).json({ error: 'Incorrect username or password.' });
    const ok = await bcrypt.compare(password || '', m.passwordHash);
    if (!ok) return res.status(401).json({ error: 'Incorrect username or password.' });
    const token = sign({ role: 'member', id: m.id, teamId: m.teamId, isTeamLead: m.isTeamLead, isSenior: m.isSenior, isViewer: m.isViewer, name: m.name });
    res.json({ token, role: m.isViewer ? 'viewer' : (m.isTeamLead ? 'teamlead' : (m.isSenior ? 'senior' : 'member')), name: m.name, teamId: m.teamId, isTeamLead: m.isTeamLead, isSenior: m.isSenior, isViewer: m.isViewer, id: m.id });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  try {
    const { newPassword } = req.body;
    if (!newPassword || newPassword.length < 3) return res.status(400).json({ error: 'Choose a password with at least 3 characters.' });
    const hash = await bcrypt.hash(newPassword, 10);
    if (req.user.role === 'owner') {
      await setConfig('ownerPasswordHash', hash);
      invalidateOwnerConfigCache();
    } else {
      await updateTab('Members', rows => {
        const m = rows.find(r => r.id === req.user.id);
        if (!m) throw Object.assign(new Error('NOT_FOUND'), {});
        m.passwordHash = hash;
        return rows;
      });
    }
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// ---------- STATE ----------
// ---------- WORK DAYS (productivity) ----------
// Owner-only entry of monthly attendance per engineer. Read access is
// scoped the same way as everywhere else — a team leader only sees their
// own reports' entries, a plain member only sees their own — so the Log
// tab's productivity ranking never leaks data across teams.
app.get('/api/workdays', requireAuth, async (req, res) => {
  try {
    const rowsAll = await readTab('WorkDays').catch(() => []);
    // Owner, viewer, team leader, and senior all see every entry now — team
    // leaders/seniors reach across every team, so they need full
    // visibility to plan around it. Only a plain member is limited to
    // their own entry.
    let rows = rowsAll;
    if (req.user.role === 'member' && !req.user.isViewer && !req.user.isTeamLead && !req.user.isSenior) {
      rows = rowsAll.filter(r => r.memberId === req.user.id);
    }
    res.json({ workdays: rows });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/workdays', requireAuth, requireOwner, async (req, res) => {
  try {
    const { memberId, month } = req.body;
    if (!memberId || !month) throw new Error('BAD_REQUEST');
    const days = Math.max(0, parseInt(req.body.days, 10) || 0);
    let saved;
    await updateTabSafe('WorkDays', rows => {
      let row = rows.find(r => r.memberId === memberId && r.month === month);
      if (row) { row.days = days; } else { row = { id: genId('wd'), memberId, month, days }; rows.push(row); }
      saved = row;
      return rows;
    });
    res.json(saved);
  } catch (e) { sendErr(res, e); }
});

// ---------- DATA SYNC: Project Progress + Analysis ----------
// The numbers live in Excel workbooks on the owner's PC / network drive
// (D:\Production\Dashboard.xlsx and the team's daily-report workbooks), which
// the hosted server can't reach. The owner's browser reads them when the owner
// presses a Sync button, summarises them, and uploads the summary here; each
// upload replaces the whole tab. Only the owner can upload.
const syncFail = msg => { const err = new Error('BAD_REQUEST'); err.userMessage = msg; return err; };
const syncText = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const syncNum = (v, lo, hi) => { const n = Number(v); return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : 0; };
// Same project written in different ways across workbooks ("EVIA" / "Evia",
// stray spaces) — match the Daily Report list case-insensitively so it groups as one.
const canonProject = name => {
  const t = syncText(name, 120);
  const hit = dailyReport.PROJECTS.find(p => p.trim().toLowerCase() === t.toLowerCase());
  return hit ? hit.trim() : t;
};

// Project Progress (readable by everyone signed in — members benefit from
// seeing overall progress; only the upload is restricted).
app.get('/api/progress', requireAuth, async (req, res) => {
  try {
    const rows = await readTab('ProgressSync').catch(() => []);
    res.set('Cache-Control', 'no-store');
    res.json({ rows, syncedAt: rows.length ? rows[0].syncedAt : '' });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/sync/progress', requireAuth, requireOwner, async (req, res) => {
  try {
    const raw = req.body.rows;
    if (!Array.isArray(raw) || !raw.length) throw syncFail('No project rows found in that file.');
    if (raw.length > 500) throw syncFail('Too many projects in that file.');
    const syncedAt = new Date().toISOString();
    const byKey = {};
    raw.forEach(r => {
      const zone = syncText(r && r.zone, 80), project = syncText(r && r.project, 120);
      if (!zone || !project) return;
      const o = byKey[zone.toLowerCase() + '|' + project.toLowerCase()] = byKey[zone.toLowerCase() + '|' + project.toLowerCase()]
        || { zone, project, total: 0, submitted: 0, approved: 0, rejected: 0, pending: 0, remaining: 0, syncedAt };
      ['total', 'submitted', 'approved', 'rejected', 'pending', 'remaining'].forEach(k => { o[k] += syncNum(r[k], -1e7, 1e7); });
    });
    const rows = Object.values(byKey);
    if (!rows.length) throw syncFail('No project rows found in that file.');
    await updateTab('ProgressSync', () => rows);
    res.json({ saved: rows.length, syncedAt });
  } catch (e) { sendErr(res, e); }
});

// Analysis: Normal Hours per person / month / project from the Daily Report
// workbooks. Owner and viewers only — not team leaders, seniors or members.
app.get('/api/hours', requireAuth, async (req, res) => {
  try {
    if (req.user.role !== 'owner' && !req.user.isViewer) throw new Error('FORBIDDEN');
    const rows = await readTab('HoursSync').catch(() => []);
    res.set('Cache-Control', 'no-store');
    res.json({ rows: rows.map(r => ({ person: r.person, month: r.month, project: r.project, type: r.type || '(No type)', rev: r.rev || '(No rev)', hours: r.hours, dwgs: r.dwgs })), syncedAt: rows.length ? rows[0].syncedAt : '' });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/sync/hours', requireAuth, requireOwner, async (req, res) => {
  try {
    const raw = req.body.rows;
    if (!Array.isArray(raw) || !raw.length) throw syncFail('No hours found in those files.');
    if (raw.length > 15000) throw syncFail('Too many rows in that upload.');
    const syncedAt = new Date().toISOString();
    const byKey = {};
    raw.forEach(r => {
      const person = syncText(r && r.person, 80), month = syncText(r && r.month, 7), project = canonProject(r && r.project) || '(No project)';
      const type = syncText(r && r.type, 40) || '(No type)', rev = syncText(r && r.rev, 40) || '(No rev)';
      if (!person || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return;
      const k = [person, month, project, type, rev].join('|').toLowerCase();
      const o = byKey[k] = byKey[k] || { person, month, project, type, rev, hours: 0, dwgs: 0, syncedAt };
      o.hours += syncNum(r.hours, 0, 1e5); o.dwgs += syncNum(r.dwgs, 0, 1e6);
    });
    const rows = Object.values(byKey).map(o => Object.assign(o, { hours: Math.round(o.hours * 100) / 100 }));
    if (!rows.length) throw syncFail('No hours found in those files.');
    await updateTab('HoursSync', () => rows);
    res.json({ saved: rows.length, people: new Set(rows.map(r => r.person)).size, syncedAt });
  } catch (e) { sendErr(res, e); }
});

// Project Progress → Forecast: hours and new sheets per (month, package, engineer) from the
// daily reports, plus who is planned on which package. Viewers get the numbers without names.
app.get('/api/forecast', requireAuth, async (req, res) => {
  try {
    if (req.user.role !== 'owner' && !req.user.isViewer) throw new Error('FORBIDDEN');
    const [rows, plan] = await Promise.all([readTab('ForecastSync').catch(() => []), readTab('ForecastPlan').catch(() => [])]);
    const aliases = new Map();
    const who = name => {
      if (!name || req.user.role === 'owner') return name;
      if (!aliases.has(name)) aliases.set(name, 'Engineer ' + (aliases.size + 1));
      return aliases.get(name);
    };
    res.set('Cache-Control', 'no-store');
    res.json({
      rows: rows.map(r => ({ month: r.month, pkg: r.pkg, person: who(r.person), hours: r.hours, sheets: r.sheets })),
      plan: plan.map(p => ({ pkg: p.pkg, person: who(p.person), share: p.share })),
      syncedAt: rows.length ? rows[0].syncedAt : ''
    });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/forecast/plan', requireAuth, requireOwner, async (req, res) => {
  try {
    const raw = req.body.plan;
    if (!Array.isArray(raw) || raw.length > 200) throw syncFail('That team list could not be read.');
    const plan = raw.map(p => ({ pkg: syncText(p && p.pkg, 120), person: syncText(p && p.person, 80), share: syncNum(p && p.share, 0, 1) }))
      .filter(p => p.pkg && p.person && p.share > 0);
    await updateTab('ForecastPlan', () => plan);
    res.json({ saved: plan.length });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/sync/forecast', requireAuth, requireOwner, async (req, res) => {
  try {
    const raw = req.body.rows;
    if (!Array.isArray(raw) || !raw.length) throw syncFail('No hours found in those files.');
    if (raw.length > 15000) throw syncFail('Too many rows in that upload.');
    const syncedAt = new Date().toISOString();
    const rows = raw.map(r => ({
      month: syncText(r && r.month, 7), pkg: syncText(r && r.pkg, 120), person: syncText(r && r.person, 80),
      hours: syncNum(r && r.hours, 0, 1e6), sheets: syncNum(r && r.sheets, 0, 1e6), people: 1, syncedAt
    })).filter(r => r.pkg && r.person && /^\d{4}-(0[1-9]|1[0-2])$/.test(r.month));
    if (!rows.length) throw syncFail('No hours found in those files.');
    await updateTab('ForecastSync', () => rows);
    res.json({ saved: rows.length, syncedAt });
  } catch (e) { sendErr(res, e); }
});

// Engineering cost per (month, project, type, rev), computed in the owner's
// browser from the salary workbook (gross salaries) and the daily-report hours.
// Only the summed result is uploaded — no names, no individual salaries — and
// ONLY the owner can read or write it.
// Readable by the owner and viewers (viewers see Cost / drawing in Analysis); only the owner can write.
app.get('/api/costs', requireAuth, async (req, res) => {
  try {
    if (req.user.role !== 'owner' && !req.user.isViewer) throw new Error('FORBIDDEN');
    const rows = await readTab('CostSync').catch(() => []);
    res.set('Cache-Control', 'no-store');
    res.json({ rows: rows.map(r => ({ month: r.month, project: r.project, type: r.type || '(No type)', rev: r.rev || '(No rev)', cost: r.cost, hours: r.hours, dwgs: r.dwgs })), syncedAt: rows.length ? rows[0].syncedAt : '' });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/sync/costs', requireAuth, requireOwner, async (req, res) => {
  try {
    const raw = req.body.rows;
    if (!Array.isArray(raw) || !raw.length) throw syncFail('No cost rows were calculated.');
    if (raw.length > 15000) throw syncFail('Too many rows in that upload.');
    const syncedAt = new Date().toISOString();
    const byKey = {};
    raw.forEach(r => {
      const month = syncText(r && r.month, 7), project = canonProject(r && r.project) || '(No project)';
      const type = syncText(r && r.type, 40) || '(No type)', rev = syncText(r && r.rev, 40) || '(No rev)';
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return;
      const k = [month, project, type, rev].join('|').toLowerCase();
      const o = byKey[k] = byKey[k] || { month, project, type, rev, cost: 0, hours: 0, dwgs: 0, syncedAt };
      o.cost += syncNum(r.cost, 0, 1e10); o.hours += syncNum(r.hours, 0, 1e6); o.dwgs += syncNum(r.dwgs, 0, 1e6);
    });
    const rows = Object.values(byKey).map(o => Object.assign(o, { cost: Math.round(o.cost), hours: Math.round(o.hours * 100) / 100 }));
    if (!rows.length) throw syncFail('No cost rows were calculated.');
    await updateTab('CostSync', () => rows);
    res.json({ saved: rows.length, syncedAt });
  } catch (e) { sendErr(res, e); }
});

// Evaluation (one-to-one meetings): per-person productivity (DME.xlsx), attendance and
// incident notes (D:\Evaluation\<year>). Personal HR data, so it is readable and writable by
// the OWNER ONLY — not viewers, team leaders or members. Each kind is replaced whole on sync.
const EVAL_KINDS = { prod: 'EvalProd', att: 'EvalAtt', inc: 'EvalInc' };
app.get('/api/eval', requireAuth, requireOwner, async (req, res) => {
  try {
    const [prod, att, inc] = await Promise.all(['EvalProd', 'EvalAtt', 'EvalInc'].map(t => readTab(t).catch(() => [])));
    const at = rows => (rows.length ? rows[0].syncedAt : '');
    const strip = rows => rows.map(r => { const o = Object.assign({}, r); delete o.syncedAt; return o; });
    res.set('Cache-Control', 'no-store');
    res.json({ prod: strip(prod), att: strip(att), inc: strip(inc), syncedAt: { prod: at(prod), att: at(att), inc: at(inc) } });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/sync/eval', requireAuth, requireOwner, async (req, res) => {
  try {
    const kind = req.body.kind, tab = EVAL_KINDS[kind];
    const raw = req.body.rows;
    if (!tab) throw syncFail('Unknown evaluation data type.');
    if (!Array.isArray(raw) || !raw.length) throw syncFail('No rows found for that evaluation file.');
    if (raw.length > 15000) throw syncFail('Too many rows in that upload.');
    const syncedAt = new Date().toISOString();
    const isMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
    const num = (v, lo, hi) => (v === null || v === undefined || v === '') ? '' : Math.round(syncNum(v, lo, hi) * 100) / 100;
    let rows = [];
    if (kind === 'prod') {
      const byKey = {};
      raw.forEach(r => {
        const person = syncText(r && r.person, 80), month = syncText(r && r.month, 7);
        const role = r && r.role === 'checked' ? 'checked' : 'drew';
        const project = syncText(r && r.project, 120) || '(No project)', doc = syncText(r && r.doc, 40) || '(No type)', rev = syncText(r && r.rev, 40) || '(No rev)';
        if (!person || !isMonth(month)) return;
        const k = [person, month, role, project, doc, rev].join('|').toLowerCase();
        const o = byKey[k] = byKey[k] || { person, month, role, project, doc, rev, sheets: 0, score: 0, count: 0, syncedAt, wdwgs: 0 };
        o.sheets += syncNum(r.sheets, 0, 1e6); o.score += syncNum(r.score, -1e6, 1e6); o.count += syncNum(r.count, 0, 1e6); o.wdwgs += syncNum(r.wdwgs, 0, 1e6);
      });
      rows = Object.values(byKey).map(o => Object.assign(o, { sheets: Math.round(o.sheets * 100) / 100, score: Math.round(o.score * 100) / 100, wdwgs: Math.round(o.wdwgs * 100) / 100 }));
    } else if (kind === 'att') {
      const byKey = {};
      raw.forEach(r => {
        const person = syncText(r && r.person, 80), month = syncText(r && r.month, 7);
        if (!person || !isMonth(month)) return;
        byKey[person.toLowerCase() + '|' + month] = { person, month, reqDays: num(r.reqDays, 0, 366), reqHours: num(r.reqHours, 0, 1e5), actDays: num(r.actDays, 0, 366), actHours: num(r.actHours, 0, 1e5), overtime: num(r.overtime, -1e5, 1e5), dayoff: num(r.dayoff, 0, 366), medical: num(r.medical, 0, 366), syncedAt };
      });
      rows = Object.values(byKey);
    } else {
      raw.forEach((r, i) => {
        const person = syncText(r && r.person, 80), note = syncText(r && r.note, 1200);
        if (person && note) rows.push({ person, order: i + 1, note, syncedAt });
      });
    }
    if (!rows.length) throw syncFail('No usable rows found for that evaluation file.');
    await updateTab(tab, () => rows);
    res.json({ saved: rows.length, people: new Set(rows.map(r => r.person)).size, syncedAt });
  } catch (e) { sendErr(res, e); }
});

// ---------- DAILY REPORT (staging area for the monthly tracking workbook) ----------
// Engineers enter a month's rows here once (see lib/dailyReport.js for what
// a row is and why the lists look the way they do); the client exports them
// in the original workbook's column order for pasting into it. Saved as one
// batch per (engineer, month) rather than row by row — every save is a full
// tab rewrite, so per-edit saves would burn through the Sheets write quota.
// Everyone sees/edits their own report; the owner can edit anyone's;
// owner/viewers/leaders/seniors can read anyone's (viewers read-only).
const dailyReportsReader = makeCachedReader(() => readTab('DailyReports').catch(() => []), 10000);

function isValidMonth(m) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(m || ''); }

app.get('/api/daily-report', requireAuth, async (req, res) => {
  try {
    const month = req.query.month;
    if (!isValidMonth(month)) throw new Error('BAD_REQUEST');
    const teamWide = isTeamWide(req.user);
    const membersAll = teamWide ? await readTab('Members') : [];
    const selectable = membersAll.filter(m => !m.isViewer).map(m => ({ id: m.id, name: m.name }));

    let wanted = teamWide ? (req.query.memberId || '') : (req.user.id || '');
    if (teamWide && wanted !== 'all' && wanted && !selectable.some(m => m.id === wanted)) throw new Error('NOT_FOUND');

    const all = await dailyReportsReader.get();
    const inMonth = all.filter(r => (r.date || '').slice(0, 7) === month);
    const nameOf = id => (selectable.find(m => m.id === id) || {}).name || '';
    const rows = !wanted ? [] : inMonth
      .filter(r => wanted === 'all' || r.memberId === wanted)
      .map(r => ({ ...r, memberName: nameOf(r.memberId) }));

    res.json({
      month, memberId: wanted, rows,
      canEdit: !req.user.isViewer && wanted !== 'all' && !!wanted && (req.user.role === 'owner' || wanted === req.user.id),
      members: selectable,
      lists: {
        statuses: dailyReport.STATUSES, dwgsStatuses: dailyReport.DWGS_STATUSES, packages: dailyReport.PACKAGES,
        projects: dailyReport.PROJECTS, items: dailyReport.ITEMS, types: dailyReport.TYPES, revNos: dailyReport.REV_NOS,
        subtypesByType: dailyReport.SUBTYPES_BY_TYPE, valueTable: dailyReport.VALUE_TABLE
      }
    });
  } catch (e) { sendErr(res, e); }
});

app.put('/api/daily-report', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const { month, rows } = req.body;
    if (!isValidMonth(month) || !Array.isArray(rows)) throw new Error('BAD_REQUEST');
    if (rows.length > dailyReport.MAX_ROWS_PER_SAVE) {
      const err = new Error('BAD_REQUEST');
      err.userMessage = `That's ${rows.length} rows — a single month can hold at most ${dailyReport.MAX_ROWS_PER_SAVE}.`;
      throw err;
    }
    let memberId = req.user.id;
    if (req.user.role === 'owner') {
      memberId = req.body.memberId;
      const membersAll = await readTab('Members');
      if (!membersAll.some(m => m.id === memberId && !m.isViewer)) throw new Error('NOT_FOUND');
    }
    const clean = rows.map((r, i) => dailyReport.normalizeRow(r || {}, month, i + 1));
    await updateTab('DailyReports', existing => {
      const others = existing.filter(r => !(r.memberId === memberId && (r.date || '').slice(0, 7) === month));
      return others.concat(clean.map(r => ({ id: genId('dr'), memberId, ...r })));
    });
    dailyReportsReader.invalidate();
    res.json({ saved: clean.length });
  } catch (e) { sendErr(res, e); }
});

// ---------- PC PASSWORDS (each person's own device logins) ----------
// Everyone reads and manages only their own rows — except the owner, who can
// additionally READ everyone's (read-only: others' entries can't be changed
// or deleted by the owner). Passwords are stored encrypted (lib/vault.js) and
// are NOT part of /api/state or the backup export. Viewers have no access.
const MAX_PCS_PER_USER = 10;
const pcUserId = req => req.user.id || 'owner';

function cleanPcField(v, max, label, required) {
  const s = String(v == null ? '' : v).trim();
  if (required && !s) { const err = new Error('BAD_REQUEST'); err.userMessage = `${label} is required.`; throw err; }
  if (s.length > max) { const err = new Error('BAD_REQUEST'); err.userMessage = `${label} is too long (max ${max} characters).`; throw err; }
  return s;
}

app.get('/api/pc-passwords', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const me = pcUserId(req);
    const isOwner = req.user.role === 'owner';
    let rows = await readTab('PCPasswords').catch(() => []);
    if (!isOwner) rows = rows.filter(r => r.userId === me);
    const names = {};
    if (isOwner) (await readTab('Members')).forEach(m => { names[m.id] = m.name; });
    res.set('Cache-Control', 'no-store');
    res.json({
      canSeeAll: isOwner,
      items: rows.map(r => ({
        id: r.id, pcName: r.pcName, username: r.username, password: vault.decrypt(r.passwordEnc), updatedAt: r.updatedAt,
        mine: r.userId === me, ownerName: r.userId === me ? 'You' : (names[r.userId] || 'Former member')
      }))
    });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/pc-passwords', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const pcName = cleanPcField(req.body.pcName, 80, 'PC name', true);
    const username = cleanPcField(req.body.username, 80, 'Username', false);
    const password = cleanPcField(req.body.password, 200, 'Password', true);
    const id = genId('pc');
    const uid = pcUserId(req);
    await updateTab('PCPasswords', existing => {
      if (existing.filter(r => r.userId === uid).length >= MAX_PCS_PER_USER) {
        const err = new Error('BAD_REQUEST'); err.userMessage = `You can store up to ${MAX_PCS_PER_USER} devices.`; throw err;
      }
      return existing.concat([{ id, userId: uid, pcName, username, passwordEnc: vault.encrypt(password), updatedAt: new Date().toISOString() }]);
    });
    res.json({ id });
  } catch (e) { sendErr(res, e); }
});

app.put('/api/pc-passwords/:id', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const pcName = cleanPcField(req.body.pcName, 80, 'PC name', true);
    const username = cleanPcField(req.body.username, 80, 'Username', false);
    const password = cleanPcField(req.body.password, 200, 'Password', true);
    const uid = pcUserId(req);
    await updateTab('PCPasswords', existing => {
      const row = existing.find(r => r.id === req.params.id && r.userId === uid);
      if (!row) throw new Error('NOT_FOUND');
      Object.assign(row, { pcName, username, passwordEnc: vault.encrypt(password), updatedAt: new Date().toISOString() });
      return existing;
    });
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

app.delete('/api/pc-passwords/:id', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const uid = pcUserId(req);
    await updateTab('PCPasswords', existing => {
      if (!existing.some(r => r.id === req.params.id && r.userId === uid)) throw new Error('NOT_FOUND');
      return existing.filter(r => r.id !== req.params.id);
    });
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// ---------- THE TECHNICAL GAMES ----------
// See lib/games.js for how a game works and why play timing is carried in a
// signed token instead of being written to the sheet on every answer.
// Hosting (create/edit/open/close/grade/delete) is owner-only; the owner is
// the host, so doesn't play. Viewers are excluded entirely. Everyone else
// plays each game once. Correct answers are only sent to the owner — and,
// once a game is closed, back to the people who played it (for review).
const gamesReader = makeCachedReader(() => readTab('Games').catch(() => []), 10000);
const gamePlaysReader = makeCachedReader(() => readTab('GamePlays').catch(() => []), 10000);
function invalidateGames() { gamesReader.invalidate(); gamePlaysReader.invalidate(); }
const isGameHost = req => req.user.role === 'owner';
const canPlayGames = req => req.user.role !== 'owner' && !req.user.isViewer && !!req.user.id;

// Cached lookup first; a miss (the game was created/opened a moment ago, on
// another server instance) falls through to a fresh read.
async function findGame(id, fresh) {
  if (!fresh) {
    const hit = (await gamesReader.get()).find(g => g.id === id);
    if (hit) return hit;
  }
  return (await readTab('Games').catch(() => [])).find(g => g.id === id) || null;
}

// The leaderboard (and so the winner and anyone's rank) is hidden from players
// until the owner shows it (PUT /api/games/:id/board); the owner always sees it.
function gameHead(g, host) {
  return { id: g.id, title: g.title, prize: g.prize, status: g.status, questionCount: g.questions.length, openedAt: g.openedAt, closedAt: g.closedAt, winnerName: (host || g.showBoard) ? g.winnerName : '', boardVisible: !!g.showBoard, settings: gamesLib.settingsOf(g) };
}

// Who may see and play a game: `audience` is null for everyone, or the list
// of member ids the owner picked (changeable at any time, even once the game
// is open). The owner always sees everything. Someone who already played
// stays on the leaderboard even if they're later taken off the list.
const inAudience = (g, userId) => !Array.isArray(g.audience) || g.audience.includes(userId);

function cleanGameFields(body) {
  const title = String(body.title == null ? '' : body.title).trim();
  const prize = String(body.prize == null ? '' : body.prize).trim();
  if (!title) throw gamesLib.fail('Give the game a title.');
  if (title.length > 80) throw gamesLib.fail('The title is too long (max 80 characters).');
  if (prize.length > 120) throw gamesLib.fail('The prize text is too long (max 120 characters).');
  return { title, prize };
}

app.get('/api/games', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const host = isGameHost(req);
    const [games, plays] = await Promise.all([gamesReader.get(), gamePlaysReader.get()]);
    const list = games.filter(g => host || (g.status !== 'draft' && inAudience(g, req.user.id))).map(g => {
      const gp = plays.filter(p => p.gameId === g.id);
      const board = gamesLib.leaderboard(g.questions, gp);
      const mine = host ? null : gp.find(p => p.userId === req.user.id);
      const mineRow = mine && mine.finishedAt ? board.find(r => r.playId === mine.id) : null;
      return Object.assign(gameHead(g, host), {
        createdAt: g.createdAt,
        audienceCount: host ? (Array.isArray(g.audience) ? g.audience.length : null) : undefined, // null = everyone
        playersStarted: gp.length,
        playersFinished: board.length,
        pendingGrades: host ? board.reduce((s, r) => s + r.pending, 0) : undefined,
        mine: !mine ? null : { state: mine.finishedAt ? 'finished' : 'started', score: mineRow ? mineRow.score : null, pending: mineRow ? mineRow.pending : 0, rank: mineRow && g.showBoard ? mineRow.rank : null }
      });
    }).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    res.set('Cache-Control', 'no-store');
    res.json({ canHost: host, canPlay: canPlayGames(req), defaults: gamesLib.DEFAULT_SETTINGS, limits: { minSeconds: gamesLib.MIN_SECONDS, maxSeconds: gamesLib.MAX_SECONDS, maxQuestions: gamesLib.ABS_MAX_QUESTIONS }, games: list });
  } catch (e) { sendErr(res, e); }
});

// Owner-only overall table: every player's score in each round (every game that
// has been opened) and the total. Must be declared before '/api/games/:id'.
app.get('/api/games/standings', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    const [games, plays] = await Promise.all([readTab('Games').catch(() => []), readTab('GamePlays').catch(() => [])]);
    const rounds = games.filter(g => g.status !== 'draft')
      .sort((a, b) => (a.openedAt || a.createdAt || '').localeCompare(b.openedAt || b.createdAt || ''))
      .map(g => ({ id: g.id, title: g.title, status: g.status, questions: g.questions }));
    const byUser = {};
    rounds.forEach(g => {
      plays.filter(p => p.gameId === g.id && p.finishedAt).forEach(p => {
        const u = byUser[p.userId] = byUser[p.userId] || { userId: p.userId, userName: p.userName, scores: {}, total: 0, pending: 0, totalMs: 0, played: 0 };
        const pending = gamesLib.pendingCount(g.questions, p);
        const score = gamesLib.playScore(p);
        u.userName = p.userName || u.userName;
        u.scores[g.id] = { score, pending };
        u.total += score; u.pending += pending; u.totalMs += p.totalMs || 0; u.played++;
      });
    });
    const rows = Object.values(byUser)
      .sort((a, b) => b.total - a.total || a.totalMs - b.totalMs || a.userName.localeCompare(b.userName))
      .map((r, i) => Object.assign(r, { rank: i + 1 }));
    res.set('Cache-Control', 'no-store');
    res.json({ rounds: rounds.map(g => ({ id: g.id, title: g.title, status: g.status, maxScore: g.questions.length })), rows });
  } catch (e) { sendErr(res, e); }
});

// "Question of the day" shown in a pop-up when someone signs in: one question WITH its answer from a game
// that is already closed (closing is when the answers are revealed to the people who played), so everyone
// can learn from it. Never a question that also appears in a draft / open game (a duplicated game re-uses
// its questions), so a re-run can't be spoiled. A question this person got wrong is preferred, and their own
// answer comes back too. Declared before '/api/games/:id'. Viewers are excluded from games entirely.
app.get('/api/games/tip', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const [games, plays] = await Promise.all([gamesReader.get(), gamePlaysReader.get()]);
    const norm = t => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().toLowerCase();
    const live = new Set();
    games.filter(g => g.status !== 'closed').forEach(g => (g.questions || []).forEach(q => live.add(norm(q.text))));
    const mine = {};
    plays.filter(p => p.userId === req.user.id && p.finishedAt).forEach(p => { mine[p.gameId] = p; });
    const pool = [];
    games.filter(g => g.status === 'closed').forEach(g => (g.questions || []).forEach(q => {
      if (live.has(norm(q.text))) return;
      const p = mine[g.id];
      let you = null, wrong = false;
      if (p) {
        const a = (p.answers || []).find(x => x.q === q.id) || {};
        const points = q.type === 'mc' ? (a.c === q.correct ? 1 : 0) : (p.grades || {})[q.id];
        you = { choice: a.c, text: a.t, missed: !!a.missed, points };
        wrong = points === 0;
      }
      pool.push({ gameTitle: g.title, wrong, you, q });
    }));
    res.set('Cache-Control', 'no-store');
    if (!pool.length) return res.json({ tip: null });
    const exclude = String(req.query.exclude || '');
    let cand = pool.filter(x => x.q.id !== exclude);
    if (!cand.length) cand = pool;
    const wrongOnes = cand.filter(x => x.wrong);
    const from = wrongOnes.length ? wrongOnes : cand;
    const pick = from[Math.floor(Math.random() * from.length)];
    const q = pick.q;
    res.json({ tip: { gameTitle: pick.gameTitle, question: { id: q.id, type: q.type, text: q.text, options: q.options, correct: q.correct, modelAnswer: q.answer }, you: pick.you } });
  } catch (e) { sendErr(res, e); }
});

app.get('/api/games/:id', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const host = isGameHost(req);
    const g = await findGame(req.params.id, true);
    if (!g || (!host && (g.status === 'draft' || !inAudience(g, req.user.id)))) throw new Error('NOT_FOUND');
    const plays = (await readTab('GamePlays').catch(() => [])).filter(p => p.gameId === g.id);
    const board = gamesLib.leaderboard(g.questions, plays);
    const showBoard = host || g.showBoard;
    const myRow = host ? null : board.find(r => r.userId === req.user.id);
    const out = {
      game: gameHead(g, host),
      leaderboard: !showBoard ? [] : board.map(r => ({ rank: r.rank, userName: r.userName, score: r.score, pending: r.pending, totalMs: r.totalMs, mine: r.userId === req.user.id, playId: host ? r.playId : undefined })),
      // With the board hidden a player still sees their own result, just not the ranking.
      you: !showBoard && myRow ? { score: myRow.score, pending: myRow.pending, totalMs: myRow.totalMs } : undefined
    };
    if (host) {
      out.questions = g.questions;
      out.submissions = plays.filter(p => p.finishedAt).map(p => ({ playId: p.id, userName: p.userName, answers: p.answers, grades: p.grades }));
      // Started but never finished (closed the tab, lost connection, ...): the owner can reset these so the person can start again.
      out.unfinished = plays.filter(p => !p.finishedAt).map(p => ({ playId: p.id, userName: p.userName, startedAt: p.startedAt }));
      // The people who could be invited (everyone who plays: no viewers), grouped by team on the client.
      const [membersAll, teamsAll] = await Promise.all([readTab('Members'), getTeamsCached()]);
      const teamName = id => (teamsAll.find(t => t.id === id) || {}).name || 'No team';
      out.audience = Array.isArray(g.audience) ? g.audience : null; // null = everyone
      out.members = membersAll.filter(m => !m.isViewer).map(m => ({ id: m.id, name: m.name, team: teamName(m.teamId) }));
    } else if (g.status === 'closed') {
      const mine = plays.find(p => p.userId === req.user.id && p.finishedAt);
      if (mine) out.review = g.questions.map(q => {
        const a = (mine.answers || []).find(x => x.q === q.id) || {};
        return { id: q.id, type: q.type, text: q.text, options: q.options, correct: q.correct, modelAnswer: q.answer, yourChoice: a.c, yourText: a.t, missed: !!a.missed, points: q.type === 'mc' ? (a.c === q.correct ? 1 : 0) : (mine.grades || {})[q.id] };
      });
    }
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (e) { sendErr(res, e); }
});

// Owner chooses who can see/play a game: memberIds = null for everyone, or
// the list of people. Allowed in any status — e.g. open it to a few people
// first and widen it later.
app.put('/api/games/:id/audience', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    let audience = null;
    if (req.body.memberIds !== null) {
      if (!Array.isArray(req.body.memberIds)) throw new Error('BAD_REQUEST');
      const valid = new Set((await readTab('Members')).filter(m => !m.isViewer).map(m => m.id));
      audience = Array.from(new Set(req.body.memberIds)).filter(id => valid.has(id));
    }
    await updateTab('Games', rows => {
      const g = rows.find(r => r.id === req.params.id);
      if (!g) throw new Error('NOT_FOUND');
      g.audience = audience;
      return rows;
    });
    invalidateGames();
    res.json({ ok: true, audienceCount: audience ? audience.length : null });
  } catch (e) { sendErr(res, e); }
});

// Owner shows or hides the leaderboard (and the winner) for players. Allowed
// in any status; the owner always sees it themselves.
// Owner changes the per-question time limits of a game that is already open
// (e.g. players found the time too short). Everything else in a game's
// settings stays locked once it's opened. Meant for giving MORE time: the new
// limit is what the server judges every later answer by, so shortening it could
// mark someone already mid-question as late.
app.put('/api/games/:id/timing', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    await updateTab('Games', rows => {
      const g = rows.find(r => r.id === req.params.id);
      if (!g) throw new Error('NOT_FOUND');
      if (g.status === 'closed') throw gamesLib.fail('This game is closed — its time limits can\'t be changed any more.');
      g.settings = gamesLib.normalizeSettings(Object.assign({}, gamesLib.settingsOf(g), { seconds: req.body.seconds, textSeconds: req.body.textSeconds }));
      return rows;
    });
    invalidateGames();
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

app.put('/api/games/:id/board', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    if (typeof req.body.visible !== 'boolean') throw new Error('BAD_REQUEST');
    await updateTab('Games', rows => {
      const g = rows.find(r => r.id === req.params.id);
      if (!g) throw new Error('NOT_FOUND');
      g.showBoard = req.body.visible;
      return rows;
    });
    invalidateGames();
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// Runs a game again: copies its questions, settings and audience into a new
// DRAFT (fresh results, leaderboard hidden), so the original and its results
// stay untouched. The owner then tweaks it (e.g. more time) and opens it.
app.post('/api/games/:id/duplicate', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    const src = await findGame(req.params.id, true);
    if (!src) throw new Error('NOT_FOUND');
    const id = genId('g');
    const title = (src.title + ' (replay)').slice(0, 80);
    await updateTab('Games', rows => rows.concat([{
      id, title, prize: src.prize, status: 'draft', questions: src.questions, settings: gamesLib.settingsOf(src),
      audience: Array.isArray(src.audience) ? src.audience : null, showBoard: false,
      createdAt: new Date().toISOString(), openedAt: '', closedAt: '', winnerName: ''
    }]));
    invalidateGames();
    res.json({ id });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/games', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    const { title, prize } = cleanGameFields(req.body);
    const settings = gamesLib.normalizeSettings(req.body.settings);
    const questions = gamesLib.normalizeQuestions(req.body.questions || [], genId, settings);
    const id = genId('g');
    await updateTab('Games', rows => rows.concat([{ id, title, prize, status: 'draft', questions, settings, createdAt: new Date().toISOString(), openedAt: '', closedAt: '', winnerName: '' }]));
    invalidateGames();
    res.json({ id });
  } catch (e) { sendErr(res, e); }
});

app.put('/api/games/:id', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    const { title, prize } = cleanGameFields(req.body);
    const settings = gamesLib.normalizeSettings(req.body.settings);
    const questions = gamesLib.normalizeQuestions(req.body.questions || [], genId, settings);
    await updateTab('Games', rows => {
      const g = rows.find(r => r.id === req.params.id);
      if (!g) throw new Error('NOT_FOUND');
      if (g.status !== 'draft') throw gamesLib.fail('Only a draft game can be edited — its questions and settings are locked once it is opened.');
      Object.assign(g, { title, prize, questions, settings });
      return rows;
    });
    invalidateGames();
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// draft -> open -> closed. Closing crowns the current leader.
app.post('/api/games/:id/status', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    const next = req.body.status;
    if (next !== 'open' && next !== 'closed') throw new Error('BAD_REQUEST');
    const plays = next === 'closed' ? (await readTab('GamePlays').catch(() => [])).filter(p => p.gameId === req.params.id) : [];
    let winnerName = '';
    await updateTab('Games', rows => {
      const g = rows.find(r => r.id === req.params.id);
      if (!g) throw new Error('NOT_FOUND');
      if (next === 'open') {
        if (g.status !== 'draft') throw gamesLib.fail('Only a draft game can be opened.');
        gamesLib.assertCanOpen(g.questions, gamesLib.settingsOf(g));
        g.status = 'open';
        g.openedAt = new Date().toISOString();
      } else {
        if (g.status !== 'open') throw gamesLib.fail('Only an open game can be closed.');
        const board = gamesLib.leaderboard(g.questions, plays);
        winnerName = board.length ? board[0].userName : '';
        g.status = 'closed';
        g.closedAt = new Date().toISOString();
        g.winnerName = winnerName;
      }
      return rows;
    });
    invalidateGames();
    res.json({ ok: true, winnerName });
  } catch (e) { sendErr(res, e); }
});

app.delete('/api/games/:id', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    await updateTab('Games', rows => {
      if (!rows.some(r => r.id === req.params.id)) throw new Error('NOT_FOUND');
      return rows.filter(r => r.id !== req.params.id);
    });
    await updateTab('GamePlays', rows => rows.filter(r => r.gameId !== req.params.id));
    invalidateGames();
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// Owner marks paragraph answers in bulk (one sheet write for the whole batch,
// since every write is 3 API calls): each entry is {playId, qid, points}
// with points 1 (right), 0 (wrong), or null to clear the mark again.
app.put('/api/games/:id/grades', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    const marks = req.body.grades;
    if (!Array.isArray(marks) || !marks.length || marks.length > 500) throw new Error('BAD_REQUEST');
    const g = await findGame(req.params.id, true);
    if (!g) throw new Error('NOT_FOUND');
    const textIds = new Set(g.questions.filter(q => q.type === 'text').map(q => q.id));
    marks.forEach(m => {
      if (!m || !textIds.has(m.qid) || (m.points !== 0 && m.points !== 1 && m.points !== null)) throw new Error('BAD_REQUEST');
    });
    await updateTab('GamePlays', rows => {
      marks.forEach(m => {
        const p = rows.find(r => r.id === m.playId && r.gameId === g.id && r.finishedAt);
        if (!p) return;
        p.grades = p.grades || {};
        if (m.points === null) delete p.grades[m.qid]; else p.grades[m.qid] = m.points;
      });
      return rows;
    });
    invalidateGames();
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// Owner clears someone's UNFINISHED attempt (they started but couldn't continue —
// closed the tab, lost connection, switched device) so they can start again.
// Finished attempts can't be reset here, which keeps the leaderboard honest;
// the old play id is gone, so a leftover session of theirs can't submit anymore.
app.delete('/api/games/:id/plays/:playId', requireAuth, async (req, res) => {
  try {
    if (!isGameHost(req)) throw new Error('FORBIDDEN');
    await updateTab('GamePlays', rows => {
      const p = rows.find(r => r.id === req.params.playId && r.gameId === req.params.id);
      if (!p) throw new Error('NOT_FOUND');
      if (p.finishedAt) throw gamesLib.fail('This player already finished, so it can\'t be reset.');
      return rows.filter(r => r !== p);
    });
    invalidateGames();
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// Begins a player's one attempt. The attempt is recorded in the sheet right
// away so closing the tab can't be used to peek at the questions and retry.
app.post('/api/games/:id/start', requireAuth, async (req, res) => {
  try {
    if (!canPlayGames(req)) throw new Error('FORBIDDEN');
    const g = await findGame(req.params.id, true);
    if (!g || g.status !== 'open') throw gamesLib.fail('This game is not open right now.');
    if (!inAudience(g, req.user.id)) throw gamesLib.fail('This game is not open to you.');
    const playId = genId('gp');
    await updateTab('GamePlays', rows => {
      const mine = rows.find(r => r.gameId === g.id && r.userId === req.user.id);
      if (mine) throw gamesLib.fail(mine.finishedAt ? 'You have already played this game.' : 'You already started this game — it can\'t be restarted.');
      rows.push({ id: playId, gameId: g.id, userId: req.user.id, userName: req.user.name || 'Engineer', startedAt: new Date().toISOString(), finishedAt: '', answers: [], mcScore: 0, grades: {}, totalMs: 0 });
      return rows;
    });
    invalidateGames();
    const now = Date.now();
    const settings = gamesLib.settingsOf(g);
    const first = gamesLib.playOrder(g.questions, settings, playId)[0];
    res.json({
      token: gamesLib.signState({ p: playId, g: g.id, u: req.user.id, i: 0, at: now, a: [] }),
      issuedAt: now, serverNow: now, index: 0, total: g.questions.length,
      secondsPerQuestion: gamesLib.questionSeconds(first, settings), question: gamesLib.publicQuestion(first, gamesLib.optionPerm(first, settings, playId))
    });
  } catch (e) { sendErr(res, e); }
});

// One answer per call. Checks the clock against the token, appends the
// answer, and either issues the next question or — after the last one —
// saves the whole attempt and returns the player's result.
app.post('/api/games/:id/answer', requireAuth, async (req, res) => {
  try {
    if (!canPlayGames(req)) throw new Error('FORBIDDEN');
    const st = gamesLib.verifyState(req.body.token);
    if (!st || st.g !== req.params.id || st.u !== req.user.id || !Array.isArray(st.a)) throw gamesLib.fail('This game session is not valid.');
    const g = await findGame(st.g, false);
    if (!g) throw new Error('NOT_FOUND');
    const settings = gamesLib.settingsOf(g);
    const order = gamesLib.playOrder(g.questions, settings, st.p); // this player's question order
    const q = order[st.i];
    if (!q || st.a.length !== st.i) throw gamesLib.fail('This game session is not valid.');
    const now = Date.now();
    const answers = st.a.concat([gamesLib.recordAnswer(q, now - st.at, req.body, settings, gamesLib.optionPerm(q, settings, st.p))]);
    if (st.i + 1 < order.length) {
      const nextQ = order[st.i + 1];
      return res.json({
        done: false, token: gamesLib.signState({ p: st.p, g: st.g, u: st.u, i: st.i + 1, at: now, a: answers }),
        issuedAt: now, serverNow: now, index: st.i + 1, total: order.length,
        secondsPerQuestion: gamesLib.questionSeconds(nextQ, settings), question: gamesLib.publicQuestion(nextQ, gamesLib.optionPerm(nextQ, settings, st.p))
      });
    }
    if (g.status === 'closed') throw gamesLib.fail('This game was closed before you finished, so your attempt was not counted.');
    let saved;
    await updateTab('GamePlays', rows => {
      const row = rows.find(r => r.id === st.p && r.userId === req.user.id);
      if (!row) throw new Error('NOT_FOUND');
      if (row.finishedAt) throw gamesLib.fail('This attempt was already submitted.');
      Object.assign(row, { finishedAt: new Date().toISOString(), answers, mcScore: gamesLib.mcScore(g.questions, answers), totalMs: gamesLib.totalMs(answers) });
      saved = row;
      return rows;
    });
    invalidateGames();
    res.json({ done: true, total: g.questions.length, mcQuestions: g.questions.filter(x => x.type === 'mc').length, mcScore: saved.mcScore, pending: gamesLib.pendingCount(g.questions, saved), totalMs: saved.totalMs });
  } catch (e) { sendErr(res, e); }
});

// ---------- CHAT (team channels + direct messages) ----------
// Team channels: one per team (the 4 existing groups). Any member of a team
// can read/post in their own team's channel; the owner can read/switch
// between all four for oversight. Viewers get no chat access at all —
// read-only oversight elsewhere in the app, but chat is excluded entirely.
function allowedChatTeamIds(user, teamsAll) {
  if (user.isViewer) return [];
  if (user.role === 'owner') return teamsAll.map(t => t.id);
  return user.teamId ? [user.teamId] : [];
}

// Direct messages: open to anyone who isn't a viewer, to anyone else who
// isn't a viewer — no team restriction, unlike channels above. Resolves and
// permission-checks either addressing mode (teamId XOR dmWith) for both the
// GET and POST handlers below, and returns who's @mentionable in that
// channel: for a team channel, that's the team's own roster plus the owner
// and every team lead/senior (everyone who can already read that channel
// per allowedChatTeamIds — mentioning someone who couldn't otherwise see
// the message would just notify them of something they can't open).
function resolveChatChannel(req, teamId, dmWith, teamsAll, membersAll) {
  if (req.user.isViewer) throw new Error('FORBIDDEN');
  const myId = req.user.id || 'owner';
  if (dmWith) {
    if (dmWith === myId) throw new Error('BAD_REQUEST');
    const targetMember = dmWith === 'owner' ? null : membersAll.find(m => m.id === dmWith);
    if (dmWith !== 'owner' && (!targetMember || targetMember.isViewer)) throw new Error('NOT_FOUND');
    const targetName = dmWith === 'owner' ? 'Owner' : targetMember.name;
    const myName = req.user.role === 'owner' ? 'Owner' : (req.user.name || 'Someone');
    return { teamId: '', dmId: makeDmId(myId, dmWith), mentionable: [{ id: myId, name: myName }, { id: dmWith, name: targetName }] };
  }
  if (!teamId) throw new Error('BAD_REQUEST');
  if (!allowedChatTeamIds(req.user, teamsAll).includes(teamId)) throw new Error('FORBIDDEN');
  const seen = new Set();
  const mentionable = [{ id: 'owner', name: 'Owner' }]
    .concat(membersAll.filter(m => !m.isViewer && (m.teamId === teamId || m.isTeamLead || m.isSenior)).map(m => ({ id: m.id, name: m.name })))
    .filter(m => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  return { teamId, dmId: '', mentionable };
}

app.get('/api/messages', requireAuth, async (req, res) => {
  try {
    const teamId = req.query.teamId || '';
    const dmWith = req.query.dmWith || '';
    if (!teamId && !dmWith) throw new Error('BAD_REQUEST');
    const [teamsAll, membersAll] = await Promise.all([getTeamsCached(), getMembersCached()]);
    const channel = resolveChatChannel(req, teamId, dmWith, teamsAll, membersAll);
    const all = await getMessagesCached();
    const messages = all.filter(m => channel.dmId ? m.dmId === channel.dmId : m.teamId === channel.teamId)
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''))
      .slice(-200); // cap history so the channel doesn't grow unbounded per poll
    // Opening/polling this channel means the user is actively looking at
    // it — catch their read bookmark up, but only when there's genuinely
    // something newer than it, so a caught-up chat panel sitting open
    // doesn't write to the sheet on every ~4s poll.
    const latest = messages[messages.length - 1];
    if (latest) {
      const myId = req.user.id || 'owner';
      const reads = await getChatReadsCached();
      const existing = reads.find(r => r.userId === myId && (channel.dmId ? r.dmId === channel.dmId : r.teamId === channel.teamId));
      if (!existing || existing.lastReadAt < latest.createdAt) {
        await upsertChatRead(myId, channel.teamId, channel.dmId);
      }
    }
    res.json({ messages, teams: teamsAll, mentionable: channel.mentionable });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/messages', requireAuth, async (req, res) => {
  try {
    const { teamId, dmWith, text } = req.body;
    if (!text || !text.trim()) throw new Error('BAD_REQUEST');
    const trimmed = text.trim().slice(0, 2000);
    const [teamsAll, membersAll] = await Promise.all([getTeamsCached(), getMembersCached()]);
    const channel = resolveChatChannel(req, teamId || '', dmWith || '', teamsAll, membersAll);
    const myId = req.user.id || 'owner';
    const myName = req.user.role === 'owner' ? 'Owner' : (req.user.name || 'Someone');

    // @mentions — matched against whoever's mentionable in this channel,
    // longest name first so "Mohamed Ali" isn't shadowed by a shorter
    // "Mohamed" also being mentionable.
    const candidates = channel.mentionable.filter(m => m.id !== myId).sort((a, b) => b.name.length - a.name.length);
    const mentions = [];
    candidates.forEach(c => {
      const re = new RegExp('@' + c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      if (re.test(trimmed) && !mentions.includes(c.id)) mentions.push(c.id);
    });

    let saved;
    await updateTabSafe('Messages', rows => {
      saved = {
        id: genId('msg'), teamId: channel.teamId, dmId: channel.dmId,
        senderId: myId, senderName: myName, text: trimmed, mentions,
        createdAt: new Date().toISOString()
      };
      rows.push(saved);
      return rows;
    });
    invalidateMessagesCache();
    await upsertChatRead(myId, channel.teamId, channel.dmId); // sending it means you've obviously seen the channel up to now
    for (const uid of mentions) {
      await addNotification(uid, '', 'mentioned', `${myName} mentioned you in chat: "${trimmed.slice(0, 120)}"`, myName);
    }
    res.json(saved);
  } catch (e) { sendErr(res, e); }
});

// Lists this user's existing DM threads (derived from message history —
// there's no separate "conversation" record) with an unread count and last
// message preview each, plus everyone they could start a NEW DM with.
// Only fetched when the chat panel's Direct tab is actually opened, not on
// every poll — GET /api/messages already carries the per-channel unread
// count that matters for the bubble badge (see GET /api/state).
app.get('/api/messages/dm-threads', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const myId = req.user.id || 'owner';
    const [messagesAll, chatReadsAll, membersAll] = await Promise.all([getMessagesCached(), getChatReadsCached(), getMembersCached()]);
    const myDmIds = Array.from(new Set(messagesAll.filter(m => m.dmId && dmParticipants(m.dmId).includes(myId)).map(m => m.dmId)));
    const threads = myDmIds.map(did => {
      const otherId = dmParticipants(did).find(id => id !== myId);
      const otherName = otherId === 'owner' ? 'Owner' : ((membersAll.find(m => m.id === otherId) || {}).name || 'Someone');
      const msgs = messagesAll.filter(m => m.dmId === did).sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
      const last = msgs[msgs.length - 1];
      const lastReadAt = (chatReadsAll.find(r => r.userId === myId && r.dmId === did) || {}).lastReadAt || '';
      const unreadCount = msgs.filter(m => m.senderId !== myId && m.createdAt > lastReadAt).length;
      return { userId: otherId, name: otherName, lastMessageAt: last ? last.createdAt : '', lastMessageText: last ? last.text : '', unreadCount };
    }).sort((a, b) => (b.lastMessageAt || '').localeCompare(a.lastMessageAt || ''));
    const everyone = (req.user.role !== 'owner' ? [{ id: 'owner', name: 'Owner' }] : [])
      .concat(membersAll.filter(m => !m.isViewer && m.id !== myId).map(m => ({ id: m.id, name: m.name })));
    res.json({ threads, everyone });
  } catch (e) { sendErr(res, e); }
});

// A tiny cached-read helper with in-flight de-duplication: if the cache is
// expired and several requests ask for it in the same instant (very
// plausible under real concurrent traffic — many open tabs, many users),
// they all share the ONE underlying Sheets read instead of each firing
// their own. Without this, a cache "just barely expired" moment could
// multiply reads by however many requests land in that window.
function makeCachedReader(loader, ttlMs) {
  let cache = null;
  let cacheAt = 0;
  let inFlight = null;
  return {
    async get() {
      if (cache && (Date.now() - cacheAt) < ttlMs) return cache;
      if (inFlight) return inFlight;
      inFlight = loader().then(result => {
        cache = result;
        cacheAt = Date.now();
        inFlight = null;
        return result;
      }).catch(e => { inFlight = null; throw e; });
      return inFlight;
    },
    peek() { return cache; },
    invalidate() { cache = null; }
  };
}

// Teams rarely change (a handful of rows, edited only via settings) but get
// read on every single /api/state poll from every open tab.
const teamsReader = makeCachedReader(() => readTab('Teams'), 30000);
async function getTeamsCached() { return teamsReader.get(); }
function invalidateTeamsCache() { teamsReader.invalidate(); }

// Chat messages — read on every ~4s chat poll while a panel is open AND now
// also consulted by every /api/state call (every open tab, every ~8s) for
// the unread-badge count. A short cache keeps both cheap no matter how many
// people have chat open or how many tabs are just sitting on the board.
const messagesReader = makeCachedReader(() => readTab('Messages').catch(() => []), 15000);
async function getMessagesCached() { return messagesReader.get(); }
function invalidateMessagesCache() { messagesReader.invalidate(); }

// Per-user "last read" bookmarks for chat, one row per (userId, teamId-or-dmId).
// Small and rarely written (see upsertChatRead below), but still cached
// since /api/state reads it on every poll.
const chatReadsReader = makeCachedReader(() => readTab('ChatReads').catch(() => []), 15000);
async function getChatReadsCached() { return chatReadsReader.get(); }
function invalidateChatReadsCache() { chatReadsReader.invalidate(); }

// Members, cached briefly — only used for chat's DM/mention lookups (who
// can I DM, who's mentionable in this channel), which now run on every
// ~4s chat poll. Everywhere else that needs up-to-the-second freshness
// (assignment permission checks, etc.) keeps using the uncached readTab.
const chatMembersReader = makeCachedReader(() => readTab('Members'), 20000);
async function getMembersCached() { return chatMembersReader.get(); }
function invalidateMembersCache() { chatMembersReader.invalidate(); }

// A direct-message thread's id is deterministic — both participants land on
// the same 'dm:<idA>::<idB>' key (ids sorted) regardless of who opens it
// first, and there's no separate "conversation" row to create.
function makeDmId(a, b) { return 'dm:' + [a, b].sort().join('::'); }
function dmParticipants(dmId) { return dmId.slice(3).split('::'); }

// Marks (userId, teamId-or-dmId) as read as of right now. Callers should
// only call this when there's actually something newer than the existing
// bookmark — this does a real Sheets write, and GET /api/messages calls it
// on every ~4s chat poll, so an unconditional call here would turn a
// passive "is there anything new" check into a write storm.
async function upsertChatRead(userId, teamId, dmId) {
  try {
    await updateTab('ChatReads', rows => {
      const now = new Date().toISOString();
      const row = rows.find(r => r.userId === userId && (dmId ? r.dmId === dmId : r.teamId === teamId));
      if (row) row.lastReadAt = now;
      else rows.push({ id: genId('cr'), userId, teamId: teamId || '', dmId: dmId || '', lastReadAt: now });
      return rows;
    });
    invalidateChatReadsCache();
  } catch (e) {
    // Best-effort, like addNotification above — a missing ChatReads tab (not
    // created yet in an existing deployment's Sheet) should never break
    // actually reading/sending chat messages, just leave the unread badge
    // inaccurate until the tab is added.
    console.error('upsertChatRead failed (has the ChatReads tab been created in the Sheet yet?):', e.message);
  }
}

// ---------- TASK COMMENTS ----------
// Per-task discussion — separate from the team group chat. Visibility
// mirrors task visibility: owner/viewer/team-leader/senior can see any
// task's comments (their board reach spans everything); a plain member
// only their own tasks'.
function canSeeTask(user, task) {
  if (user.role === 'owner' || user.isViewer || user.isTeamLead || user.isSenior) return true;
  return task.assignee === user.id;
}

app.get('/api/tasks/:id/comments', requireAuth, async (req, res) => {
  try {
    const tasks = await readTab('Tasks');
    const task = tasks.find(t => t.id === req.params.id);
    if (!task) throw new Error('NOT_FOUND');
    if (!canSeeTask(req.user, task)) throw new Error('FORBIDDEN');
    const all = await readTab('Comments').catch(() => []);
    const comments = all.filter(c => c.taskId === req.params.id)
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
    res.json({ comments });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/tasks/:id/comments', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN'); // read-only everywhere, including here
    const text = (req.body.text || '').trim();
    if (!text) throw new Error('BAD_REQUEST');
    const tasks = await readTab('Tasks');
    const task = tasks.find(t => t.id === req.params.id);
    if (!task) throw new Error('NOT_FOUND');
    if (!canSeeTask(req.user, task)) throw new Error('FORBIDDEN');
    let saved;
    await updateTabSafe('Comments', rows => {
      saved = {
        id: genId('cm'), taskId: req.params.id, authorId: req.user.id || 'owner',
        authorName: req.user.name || 'Someone', text: text.slice(0, 1000), createdAt: new Date().toISOString()
      };
      rows.push(saved);
      return rows;
    });
    if (task.assignee && task.assignee !== req.user.id) {
      await addNotification(task.assignee, task.id, 'commented', `${req.user.name || 'Someone'} commented on "${task.title}"`, actorLabel(req.user));
    }
    res.json(saved);
  } catch (e) { sendErr(res, e); }
});

// There's no persistent background scheduler in this app (it's a plain
// request-driven Node server, not a cron host) — so instead of a true cron
// job, this piggybacks on regular polling: every /api/state call gives it a
// chance to run, but it self-throttles to at most once every 6 hours via a
// Config timestamp, so it doesn't do real work on every single poll.
// Notifies the assignee AND every team leader about tasks whose end date
// has passed while they're still stuck in To Do/In Progress (never
// submitted for review).
// In-memory only (not persisted to Config) — this used to read the Config
// tab on every single /api/state poll just to check "has it been 6 hours
// yet", which meant every open tab, from every user, was firing an
// unconditional Sheets read every ~8 seconds regardless of whether the
// actual check ever ran. That was hammering the read quota far harder than
// the escalation logic itself ever did.
let lastOverdueCheckAtMs = 0;
async function checkOverdueEscalations() {
  try {
    if (Date.now() - lastOverdueCheckAtMs < 6 * 60 * 60 * 1000) return;
    lastOverdueCheckAtMs = Date.now();
    const [tasksAll, membersAll] = await Promise.all([readTab('Tasks'), readTab('Members')]);
    const todayStr = today();
    const overdue = tasksAll.filter(t => t.assignee && t.endDate && t.endDate < todayStr && (t.status === 'todo' || t.status === 'inprogress'));
    if (!overdue.length) return;
    const leads = membersAll.filter(m => m.isTeamLead);
    for (const t of overdue) {
      await addNotification(t.assignee, t.id, 'overdue', `Overdue: "${t.title}" was due ${t.endDate}`, 'System');
      const assigneeName = (membersAll.find(m => m.id === t.assignee) || {}).name || 'Someone';
      for (const lead of leads) {
        if (lead.id !== t.assignee) {
          await addNotification(lead.id, t.id, 'overdue_escalation', `${assigneeName}'s task "${t.title}" is overdue (was due ${t.endDate})`, 'System');
        }
      }
    }
  } catch (e) {
    console.error('overdue escalation check failed:', e.message);
  }
}

// Same self-throttling, piggyback-on-polling approach as the overdue check
// above, but keyed by the calendar day rather than a rolling window — this
// is meant as a one-time same-day nudge, not a repeating alarm, so it only
// ever sends once per task per day (checked against today's existing
// Notifications rows) no matter how many times this function itself runs.
// Notifies the assignee and, separately, whoever originally created the
// task (see createdById in lib/sheets.js) — unless that's the owner, who
// doesn't participate in the notification system at all (see GET
// /api/state, which always returns an empty list for them), or is the same
// person as the assignee.
let lastDueTodayCheckAtMs = 0;
async function checkDueTodayReminders() {
  try {
    if (Date.now() - lastDueTodayCheckAtMs < 60 * 60 * 1000) return;
    lastDueTodayCheckAtMs = Date.now();
    const todayStr = today();
    const [tasksAll, notificationsAll, membersAll] = await Promise.all([
      readTab('Tasks'), readTab('Notifications').catch(() => []), readTab('Members')
    ]);
    const dueToday = tasksAll.filter(t => t.assignee && t.endDate === todayStr && t.status !== 'done');
    if (!dueToday.length) return;
    const alreadySent = (userId, taskId) => notificationsAll.some(n =>
      n.userId === userId && n.taskId === taskId && n.type === 'due_today' && (n.createdAt || '').slice(0, 10) === todayStr
    );
    for (const t of dueToday) {
      if (!alreadySent(t.assignee, t.id)) {
        await addNotification(t.assignee, t.id, 'due_today', `Today is the delivery day for "${t.title}"`, 'System');
      }
      if (t.createdById && t.createdById !== 'owner' && t.createdById !== t.assignee && !alreadySent(t.createdById, t.id)) {
        const assigneeName = (membersAll.find(m => m.id === t.assignee) || {}).name || 'Someone';
        await addNotification(t.createdById, t.id, 'due_today', `Today is the delivery day for "${t.title}" (assigned to ${assigneeName})`, 'System');
      }
    }
  } catch (e) {
    console.error('due-today reminder check failed:', e.message);
  }
}

// Owner-only full data export — a manual substitute for a true automatic
// backup, since this is a plain request-driven Node server with no
// persistent scheduler to run one on a timer. Returns every tab's raw data
// (minus password hashes) as one JSON payload the browser turns into a
// downloadable file; the owner can re-run this any time (e.g. weekly).
// ---------- LEAVE (sick leave pushes deadlines; other leave is record-only) ----------
// Owner or team leader only — a team leader is restricted to their own
// team's members (a narrower, purely team-based rule, separate from the
// cross-team task-assignment reach they have elsewhere in the app).
app.post('/api/leaves', requireAuth, requireLeader, async (req, res) => {
  try {
    const { memberId, startDate, endDate } = req.body;
    if (!memberId || !startDate || !endDate || endDate < startDate) throw new Error('BAD_REQUEST');
    const leaveType = req.body.type === 'sick' ? 'sick' : 'other';
    const members = await readTab('Members');
    const target = members.find(m => m.id === memberId);
    if (!target) throw new Error('NOT_FOUND');
    if (req.user.role !== 'owner' && target.teamId !== req.user.teamId) throw new Error('FORBIDDEN');

    let shiftedDays = 0;
    if (leaveType === 'sick') {
      shiftedDays = scheduler.workingDaysInclusive(startDate, endDate);
      if (shiftedDays > 0) {
        await updateTab('Tasks', rows => {
          scheduler.pushEngineerQueueForLeave(rows, memberId, shiftedDays);
          return rows;
        });
      }
    }
    let saved;
    await updateTabSafe('Leaves', rows => {
      saved = {
        id: genId('lv'), memberId, type: leaveType, startDate, endDate, shiftedDays,
        registeredBy: req.user.name || 'Owner', createdAt: new Date().toISOString()
      };
      rows.push(saved);
      return rows;
    });
    if (leaveType === 'sick' && shiftedDays > 0) {
      await addNotification(memberId, '', 'leave', `Sick leave logged (${startDate} to ${endDate}) — your open tasks were pushed back ${shiftedDays} working day${shiftedDays===1?'':'s'}.`, actorLabel(req.user));
    }
    res.json(saved);
  } catch (e) { sendErr(res, e); }
});

app.get('/api/leaves', requireAuth, async (req, res) => {
  try {
    const rows = await readTab('Leaves').catch(() => []);
    let visible = rows;
    if (req.user.role === 'member' && !req.user.isViewer) {
      if (req.user.isTeamLead) {
        const members = await readTab('Members');
        const teamIds = new Set(members.filter(m => m.teamId === req.user.teamId).map(m => m.id));
        visible = rows.filter(r => teamIds.has(r.memberId));
      } else {
        visible = rows.filter(r => r.memberId === req.user.id);
      }
    }
    res.json({ leaves: visible });
  } catch (e) { sendErr(res, e); }
});

app.get('/api/backup/export', requireAuth, requireOwner, async (req, res) => {
  try {
    const tabs = ['Teams', 'Members', 'Tasks', 'Notifications', 'Achievements', 'WorkDays', 'ProjectTargets', 'Messages', 'ChatReads', 'DailyReports', 'Games', 'GamePlays', 'ChecklistTemplates', 'Comments', 'Holidays', 'Leaves', 'ProjectScope'];
    const data = {};
    for (const tab of tabs) {
      const rows = await readTab(tab).catch(() => []);
      data[tab] = tab === 'Members' ? rows.map(({ passwordHash, ...rest }) => rest) : rows;
    }
    res.json({ exportedAt: new Date().toISOString(), data });
  } catch (e) { sendErr(res, e); }
});

app.get('/api/state', requireAuth, async (req, res) => {
  try {
    checkOverdueEscalations().catch(() => {}); // fire-and-forget, self-throttled, never blocks the response
    checkDueTodayReminders().catch(() => {}); // same — fire-and-forget, self-throttled
    // Members+Tasks+Notifications+Achievements in ONE Sheets read instead of
    // up to 4 — this is the hottest endpoint in the app (polled every ~8s by
    // every open tab), so batching here is what actually keeps it under the
    // "read requests per minute" quota. Falls back to individual reads (same
    // as before) if any of those tabs doesn't exist yet in the Sheet, since
    // batchGet fails the whole call rather than just the missing range.
    let teamsAll, membersRaw, tasksAll, notificationsAll, achievementsBatch;
    try {
      const [teams, batch] = await Promise.all([
        getTeamsCached(),
        readTabsBatchCached(['Members', 'Tasks', 'Notifications', 'Achievements'], 4000)
      ]);
      teamsAll = teams;
      membersRaw = batch.Members;
      tasksAll = batch.Tasks;
      notificationsAll = batch.Notifications;
      achievementsBatch = batch.Achievements;
    } catch (e) {
      console.error('Batched /api/state read failed, falling back to individual reads:', e.message);
      [teamsAll, membersRaw, tasksAll] = await Promise.all([getTeamsCached(), readTab('Members'), readTab('Tasks')]);
      notificationsAll = await readTab('Notifications').catch(() => {
        console.error('Notifications tab unavailable (has it been created in the Sheet yet?):', e.message);
        return [];
      });
    }
    let tasks, dashboardTasks, teams, visibleMembersRaw;
    if (req.user.role === 'owner' || req.user.isViewer || req.user.isTeamLead || req.user.isSenior) {
      // Owner and viewers always saw the whole board. Team leaders and
      // seniors now do too — their assignment reach spans every team (see
      // canAssignTo above), so they need full visibility to pick assignees
      // and monitor the resulting work. Their own names are filtered out of
      // dashboard-ish rosters client-side only for viewers (they never do
      // task work, so they'd just be an empty, meaningless row there).
      tasks = tasksAll;
      dashboardTasks = tasksAll;
      teams = teamsAll;
      visibleMembersRaw = membersRaw;
    } else {
      tasks = tasksAll.filter(t => t.assignee === req.user.id);
      dashboardTasks = tasks;
      teams = teamsAll.filter(t => t.id === req.user.teamId);
      visibleMembersRaw = membersRaw.filter(m => m.teamId === req.user.teamId);
    }
    const members = visibleMembersRaw.map(({ passwordHash, ...rest }) => rest);
    const myUserId = req.user.role === 'owner' ? null : req.user.id;
    const notifications = myUserId
      ? notificationsAll.filter(n => n.userId === myUserId).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).slice(0, 50)
      : [];
    const unreadCount = notifications.filter(n => !n.read).length;

    // Personal recognition data — additive, and only for an actual engineer
    // account (owner and viewers aren't assigned tasks, so there's nothing
    // to score).
    let me = null;
    if (req.user.role !== 'owner' && !req.user.isViewer) {
      try {
        const { member } = await evaluateMemberAchievements(req.user.id, tasksAll, null, membersRaw);
        const memberForStats = member || membersRaw.find(m => m.id === req.user.id) || {};
        const stats = achievements.computeMemberStats(tasksAll.filter(t => t.assignee === req.user.id), memberForStats, today());
        const clickScore = achievements.computeClickScore(stats);
        const achievementsAll = achievementsBatch !== undefined ? achievementsBatch : await readTab('Achievements').catch(() => []);
        const mine = achievementsAll.filter(a => a.memberId === req.user.id).sort((a, b) => (b.earnedAt || '').localeCompare(a.earnedAt || ''));
        const pendingCelebration = mine.find(a => a.celebration && !a.seen) || null;
        me = { stats, clickScore, achievements: mine.slice(0, 20), pendingCelebration };
      } catch (e) {
        console.error('personal achievement data failed (has the Achievements tab been created in the Sheet yet?):', e.message);
      }
    }

    // Chat unread badge — how many messages across every team channel and
    // DM thread this user is part of are newer than their own last-read
    // bookmark for that channel (see ChatReads in lib/sheets.js). All reads
    // here are cached, so this costs nothing extra on top of the existing
    // per-poll Sheets traffic.
    const chatTeamIds = allowedChatTeamIds(req.user, teamsAll);
    let chatUnreadTotal = 0;
    if (!req.user.isViewer) {
      const myChatId = req.user.id || 'owner';
      const [messagesAll, chatReadsAll] = await Promise.all([getMessagesCached(), getChatReadsCached()]);
      chatTeamIds.forEach(tid => {
        const lastReadAt = (chatReadsAll.find(r => r.userId === myChatId && r.teamId === tid) || {}).lastReadAt || '';
        chatUnreadTotal += messagesAll.filter(m => m.teamId === tid && m.senderId !== myChatId && m.createdAt > lastReadAt).length;
      });
      const myDmIds = Array.from(new Set(messagesAll.filter(m => m.dmId && dmParticipants(m.dmId).includes(myChatId)).map(m => m.dmId)));
      myDmIds.forEach(did => {
        const lastReadAt = (chatReadsAll.find(r => r.userId === myChatId && r.dmId === did) || {}).lastReadAt || '';
        chatUnreadTotal += messagesAll.filter(m => m.dmId === did && m.senderId !== myChatId && m.createdAt > lastReadAt).length;
      });
    }

    const checklistTemplates = await getChecklistTemplates().catch(() => ({}));
    res.json({ teams, members, tasks, dashboardTasks, notifications, unreadCount, chatUnreadTotal, you: req.user, me, taxonomy: { zoneProjects: ZONE_PROJECTS, taskTypes: TASK_TYPES, revisionNumbers: REVISION_NUMBERS, checklistTemplates, holidays: holidaysReader.peek() || [] } });
  } catch (e) { sendErr(res, e); }
});

// Marks one of the current user's own achievements as seen — called right
// after the celebration modal is shown/dismissed so it never appears again.
app.post('/api/achievements/:id/seen', requireAuth, async (req, res) => {
  try {
    let result;
    await updateTab('Achievements', rows => {
      const a = rows.find(r => r.id === req.params.id && r.memberId === req.user.id);
      if (!a) throw new Error('NOT_FOUND');
      a.seen = true;
      result = a;
      return rows;
    });
    res.json(result);
  } catch (e) { sendErr(res, e); }
});

app.post('/api/notifications/:id/read', requireAuth, async (req, res) => {
  try {
    if (req.user.role === 'owner') return res.json({ ok: true }); // owner has no notifications
    try {
      await updateTab('Notifications', rows => {
        const n = rows.find(r => r.id === req.params.id && r.userId === req.user.id);
        if (n) n.read = true;
        return rows;
      });
    } catch (e) {
      console.error('Notifications tab unavailable:', e.message);
    }
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

app.post('/api/notifications/read-all', requireAuth, async (req, res) => {
  try {
    if (req.user.role === 'owner') return res.json({ ok: true });
    try {
      await updateTab('Notifications', rows => {
        rows.forEach(n => { if (n.userId === req.user.id) n.read = true; });
        return rows;
      });
    } catch (e) {
      console.error('Notifications tab unavailable:', e.message);
    }
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// ---------- TEAMS ----------
app.put('/api/teams/:id', requireAuth, requireOwner, async (req, res) => {
  try {
    let updated;
    await updateTab('Teams', rows => {
      const t = rows.find(r => r.id === req.params.id);
      if (!t) throw new Error('NOT_FOUND');
      if (req.body.name) t.name = req.body.name.trim().slice(0, 30);
      updated = t;
      return rows;
    });
    invalidateTeamsCache();
    res.json(updated);
  } catch (e) { sendErr(res, e); }
});

// ---------- MEMBERS ----------
app.post('/api/members', requireAuth, requireOwner, async (req, res) => {
  try {
    const { name, username, password, teamId, isTeamLead, isSenior, reportsTo, email, isViewer } = req.body;
    // Viewers are read-only accounts for oversight — they see the whole
    // board but can't assign, edit, move, or approve anything, so a team
    // (which only matters for assignment/scoping) isn't required for them.
    if (!name || !username || !password || (!teamId && !isViewer)) throw new Error('BAD_REQUEST');
    const hash = await bcrypt.hash(password, 10);
    let newMember;
    await updateTab('Members', rows => {
      if (rows.find(r => r.username.toLowerCase() === username.trim().toLowerCase())) throw new Error('USERNAME_TAKEN');
      const lead = isViewer ? false : !!isTeamLead;
      newMember = {
        id: genId('m'), name, username: username.trim(), passwordHash: hash,
        teamId: isViewer ? '' : (teamId || ''), color: COLORS[rows.length % COLORS.length],
        isTeamLead: lead, isSenior: (isViewer || lead) ? false : !!isSenior, isViewer: !!isViewer,
        reportsTo: (isViewer || isTeamLead) ? '' : (reportsTo || ''), email: (email || '').trim(),
        managedMemberIds: []
      };
      rows.push(newMember);
      return rows;
    });
    invalidateMembersCache();
    const { passwordHash, ...safe } = newMember;
    res.json(safe);
  } catch (e) { sendErr(res, e); }
});

app.put('/api/members/:id', requireAuth, requireOwner, async (req, res) => {
  try {
    const { name, username, password, teamId, isTeamLead, isSenior, reportsTo, email, isViewer } = req.body;
    let updated;
    await updateTab('Members', async rows => {
      const m = rows.find(r => r.id === req.params.id);
      if (!m) throw new Error('NOT_FOUND');
      if (username && rows.find(r => r.username.toLowerCase() === username.trim().toLowerCase() && r.id !== m.id)) throw new Error('USERNAME_TAKEN');
      if (name) m.name = name;
      if (username) m.username = username.trim();
      if (password) m.passwordHash = await bcrypt.hash(password, 10);
      if (teamId) m.teamId = teamId;
      m.isViewer = !!isViewer;
      if (m.isViewer) m.teamId = ''; // a viewer isn't on any team — they have their own sidebar section
      m.isTeamLead = m.isViewer ? false : !!isTeamLead;
      m.isSenior = (m.isViewer || m.isTeamLead) ? false : !!isSenior;
      m.reportsTo = (m.isViewer || m.isTeamLead) ? '' : (reportsTo || '');
      if (email !== undefined) m.email = (email || '').trim();
      m.managedMemberIds = [];
      updated = m;
      return rows;
    });
    invalidateMembersCache();
    const { passwordHash, ...safe } = updated;
    res.json(safe);
  } catch (e) { sendErr(res, e); }
});

app.delete('/api/members/:id', requireAuth, requireOwner, async (req, res) => {
  try {
    await updateTab('Members', rows => rows.filter(r => r.id !== req.params.id));
    await updateTab('Tasks', rows => { rows.forEach(t => { if (t.assignee === req.params.id) t.assignee = ''; }); return rows; });
    invalidateMembersCache();
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// ---------- TASKS ----------
app.post('/api/tasks', requireAuth, requireAssigner, async (req, res) => {
  try {
    const { zone, project, building, taskType, description, assignee, allowOverlap, mode, durationDays, insertAfterTaskId } = req.body;
    const bodyStart = req.body.startDate;
    const bodyEnd = req.body.endDate;
    validateTaskCategorization(zone, project, taskType);
    const numDrawings = normalizeNumDrawings(req.body.numDrawings);
    const revisionNo = normalizeRevisionNo(req.body.revisionNo);
    const sheetFormat = normalizeSheetFormat(req.body.sheetFormat);
    const { taskItem, checklist } = await resolveTaskItemAndChecklist(taskType, req.body.taskItem, '', []);
    const title = composeTaskTitle({ zone, project, building, taskType });
    if (req.user.role !== 'owner') {
      if (!assignee) throw new Error('FORBIDDEN');
      const members = await readTab('Members');
      if (!canAssignTo(req.user, assignee, members)) throw new Error('FORBIDDEN');
    }
    let newTask;
    await updateTab('Tasks', rows => {
      let startDate = '', endDate = '', sequence = 0;
      if (assignee) {
        if (mode === 'auto') {
          const dur = Math.max(1, parseInt(durationDays, 10) || 1);
          const computed = scheduler.insertWithShift(rows, assignee, { afterTaskId: insertAfterTaskId || null, durationDays: dur });
          startDate = computed.startDate;
          endDate = computed.endDate;
          sequence = computed.sequence;
        } else if (bodyStart) {
          startDate = bodyStart;
          endDate = bodyEnd || bodyStart;
          assertWorkingDates(startDate, endDate);
          if (!allowOverlap && scheduler.detectOverlap(rows, assignee, startDate, endDate)) {
            throw new Error('OVERLAP');
          }
          sequence = scheduler.nextSequence(rows, assignee);
        }
      }
      newTask = {
        id: genId('t'), title, description: description || '', assignee: assignee || '',
        due: endDate || '', status: 'todo', completedAt: '',
        startDate, endDate, sequence,
        zone, project, building: building || '', taskType,
        numDrawings, revisionNo, sheetFormat, checklist, taskItem,
        assignedBy: actorLabel(req.user), createdById: req.user.id || 'owner',
        history: [{ status: 'todo', at: today() }], createdAt: today()
      };
      rows.push(newTask);
      return rows;
    });
    if (newTask.assignee) {
      await notifyAssignment(newTask, req.user);
      await addNotification(newTask.assignee, newTask.id, 'assigned', `New task assigned: "${newTask.title}"`, actorLabel(req.user));
    }
    res.json(newTask);
  } catch (e) { sendErr(res, e); }
});

// Creates many tasks at once for a new project — same zone/project/task
// type/assignee, one task per "building" line, auto-scheduled back to back
// for the assignee. Meant for spinning up a fresh project's worth of
// similar tasks (e.g. one per building) without repeating the same form
// twenty times.
app.post('/api/tasks/bulk', requireAuth, requireAssigner, async (req, res) => {
  try {
    const { zone, project, taskType, assignee } = req.body;
    const buildings = Array.isArray(req.body.buildings)
      ? req.body.buildings.filter(b => typeof b === 'string' && b.trim()).slice(0, 100)
      : [];
    if (!buildings.length) throw new Error('BAD_REQUEST');
    validateTaskCategorization(zone, project, taskType);
    if (req.user.role !== 'owner') {
      if (!assignee) throw new Error('FORBIDDEN');
      const members = await readTab('Members');
      if (!canAssignTo(req.user, assignee, members)) throw new Error('FORBIDDEN');
    }
    const { taskItem, checklist: templateChecklist } = await resolveTaskItemAndChecklist(taskType, req.body.taskItem, '', []);
    const dur = Math.max(1, parseInt(req.body.durationDays, 10) || 1);
    let created = [];
    await updateTab('Tasks', rows => {
      let lastId = req.body.insertAfterTaskId || null;
      buildings.forEach(buildingRaw => {
        const building = buildingRaw.trim();
        let startDate = '', endDate = '', sequence = 0;
        if (assignee) {
          const computed = scheduler.insertWithShift(rows, assignee, { afterTaskId: lastId, durationDays: dur });
          startDate = computed.startDate; endDate = computed.endDate; sequence = computed.sequence;
        }
        // Each task gets its own independent checklist copy (own done-state).
        const checklist = templateChecklist.map(c => ({ id: genId('cl'), text: c.text, done: false }));
        const title = composeTaskTitle({ zone, project, building, taskType });
        const newTask = {
          id: genId('t'), title, description: '', assignee: assignee || '',
          due: endDate || '', status: 'todo', completedAt: '',
          startDate, endDate, sequence,
          zone, project, building, taskType,
          numDrawings: 0, revisionNo: '', sheetFormat: '', checklist, taskItem,
          assignedBy: actorLabel(req.user), createdById: req.user.id || 'owner',
          history: [{ status: 'todo', at: today() }], createdAt: today()
        };
        rows.push(newTask);
        created.push(newTask);
        lastId = newTask.id;
      });
      return rows;
    });
    for (const t of created) {
      if (t.assignee) {
        await notifyAssignment(t, req.user);
        await addNotification(t.assignee, t.id, 'assigned', `New task assigned: "${t.title}"`, actorLabel(req.user));
      }
    }
    res.json({ created });
  } catch (e) { sendErr(res, e); }
});

app.put('/api/tasks/:id', requireAuth, requireAssigner, async (req, res) => {
  try {
    const { zone, project, building, taskType, description, assignee, allowOverlap } = req.body;
    const bodyStart = req.body.startDate;
    const bodyEnd = req.body.endDate;
    const numDrawings = req.body.numDrawings !== undefined ? normalizeNumDrawings(req.body.numDrawings) : undefined;
    const revisionNo = req.body.revisionNo !== undefined ? normalizeRevisionNo(req.body.revisionNo) : undefined;
    const sheetFormat = req.body.sheetFormat !== undefined ? normalizeSheetFormat(req.body.sheetFormat) : undefined;
    const taskItemRaw = req.body.taskItem; // undefined = fall back to the task's current taskItem (see resolveTaskItemAndChecklist)
    let membersCache = null;
    if (req.user.role !== 'owner') membersCache = await readTab('Members');
    let updated;
    let wasReassigned = false;
    let wasUpdated = false;
    await updateTab('Tasks', async rows => {
      const t = rows.find(r => r.id === req.params.id);
      if (!t) throw new Error('NOT_FOUND');
      if (req.user.role !== 'owner') {
        if (!canAssignTo(req.user, t.assignee, membersCache)) throw new Error('FORBIDDEN');
        if (assignee) {
          if (!canAssignTo(req.user, assignee, membersCache)) throw new Error('FORBIDDEN');
        }
      }
      const prevAssignee = t.assignee;
      const prevSnapshot = { id: t.id, sequence: t.sequence, startDate: t.startDate, endDate: t.endDate };
      const before = { title: t.title, description: t.description, startDate: t.startDate, endDate: t.endDate };
      const newAssignee = assignee !== undefined ? (assignee || '') : t.assignee;
      let newStart = t.startDate;
      let newEnd = t.endDate;
      if (bodyStart !== undefined) {
        newStart = bodyStart;
        newEnd = bodyEnd || bodyStart;
      } else if (bodyEnd !== undefined) {
        newEnd = bodyEnd;
      }

      if (newAssignee && newStart) {
        assertWorkingDates(newStart, newEnd);
        if (!allowOverlap && scheduler.detectOverlap(rows, newAssignee, newStart, newEnd, t.id)) {
          throw new Error('OVERLAP');
        }
      }

      if (newAssignee !== prevAssignee) {
        if (prevAssignee) scheduler.removeAndCompact(rows, prevAssignee, prevSnapshot);
      }

      const prevTaskType = t.taskType;
      if (zone !== undefined || project !== undefined || building !== undefined || taskType !== undefined) {
        const nextZone = zone !== undefined ? zone : t.zone;
        const nextProject = project !== undefined ? project : t.project;
        const nextBuilding = building !== undefined ? building : t.building;
        const nextTaskType = taskType !== undefined ? taskType : t.taskType;
        validateTaskCategorization(nextZone, nextProject, nextTaskType);
        t.zone = nextZone; t.project = nextProject; t.building = nextBuilding || ''; t.taskType = nextTaskType;
        t.title = composeTaskTitle({ zone: nextZone, project: nextProject, building: nextBuilding, taskType: nextTaskType });
      }
      // Task Item + checklist always tracks the (possibly just-changed)
      // taskType. If neither the taskType nor the taskItem is actually
      // changing, resolveTaskItemAndChecklist just hands back the existing
      // checklist untouched (preserving whatever progress was checked off).
      // A task created before its Task Title had any items stays editable
      // without one, as long as the title isn't being changed.
      if (t.taskItem || taskItemRaw || t.taskType !== prevTaskType) {
        const resolved = await resolveTaskItemAndChecklist(
          t.taskType, taskItemRaw !== undefined ? taskItemRaw : t.taskItem, t.taskItem, t.checklist
        );
        t.taskItem = resolved.taskItem;
        t.checklist = resolved.checklist;
      }
      t.description = description || '';
      t.assignee = newAssignee;
      t.startDate = newStart || '';
      t.endDate = newEnd || '';
      if (newEnd) t.due = newEnd; // keep legacy due date untouched if this task still has no dates
      if (numDrawings !== undefined) t.numDrawings = numDrawings;
      if (revisionNo !== undefined) t.revisionNo = revisionNo;
      if (sheetFormat !== undefined) t.sheetFormat = sheetFormat;

      if (newAssignee !== prevAssignee) {
        t.sequence = newAssignee ? scheduler.nextSequence(rows, newAssignee) : 0;
        if (newAssignee) t.assignedBy = actorLabel(req.user); // whoever most recently (re)assigned it
      }

      updated = t;
      wasReassigned = !!(newAssignee && newAssignee !== prevAssignee);
      wasUpdated = !wasReassigned && !!newAssignee && (
        before.title !== t.title || before.description !== t.description ||
        before.startDate !== t.startDate || before.endDate !== t.endDate
      );
      return rows;
    });
    if (wasReassigned) {
      await notifyAssignment(updated, req.user);
      await addNotification(updated.assignee, updated.id, 'reassigned', `Task reassigned to you: "${updated.title}"`, actorLabel(req.user));
    } else if (wasUpdated) {
      await addNotification(updated.assignee, updated.id, 'updated', `Task updated: "${updated.title}"`, actorLabel(req.user));
    }
    res.json(updated);
  } catch (e) { sendErr(res, e); }
});

// Toggles a single checklist item's done state. Unlike editing the task
// itself (assigner-only via PUT), this is also open to the task's own
// assignee — they're the one actually doing the work and checking things
// off, and they may well be a plain team member with no other edit rights
// on the task at all.
app.post('/api/tasks/:id/checklist/:itemId/toggle', requireAuth, async (req, res) => {
  try {
    let membersCache = null;
    if (req.user.role !== 'owner') membersCache = await readTab('Members');
    let updated;
    await updateTab('Tasks', rows => {
      const t = rows.find(r => r.id === req.params.id);
      if (!t) throw new Error('NOT_FOUND');
      const isSelf = !req.user.isViewer && t.assignee === req.user.id;
      const canManage = req.user.role === 'owner' || (membersCache && canAssignTo(req.user, t.assignee, membersCache));
      if (!isSelf && !canManage) throw new Error('FORBIDDEN');
      const item = (t.checklist || []).find(c => c.id === req.params.itemId);
      if (!item) throw new Error('NOT_FOUND');
      item.done = !item.done;
      updated = t;
      return rows;
    });
    res.json(updated);
  } catch (e) { sendErr(res, e); }
});

// Marks every checklist item on a task done (or, if they're all already
// done, unchecks them all) in one atomic write — same permission rule as
// the single-item toggle above.
app.post('/api/tasks/:id/checklist/check-all', requireAuth, async (req, res) => {
  try {
    let membersCache = null;
    if (req.user.role !== 'owner') membersCache = await readTab('Members');
    let updated;
    await updateTab('Tasks', rows => {
      const t = rows.find(r => r.id === req.params.id);
      if (!t) throw new Error('NOT_FOUND');
      const isSelf = !req.user.isViewer && t.assignee === req.user.id;
      const canManage = req.user.role === 'owner' || (membersCache && canAssignTo(req.user, t.assignee, membersCache));
      if (!isSelf && !canManage) throw new Error('FORBIDDEN');
      const checklist = t.checklist || [];
      if (!checklist.length) throw new Error('NOT_FOUND');
      const allDone = checklist.every(c => c.done);
      checklist.forEach(c => { c.done = !allDone; });
      updated = t;
      return rows;
    });
    res.json(updated);
  } catch (e) { sendErr(res, e); }
});

// Manually pushes an overdue task (and everything still open after it in
// that same engineer's queue) forward by however many working days it's
// currently late — a deliberate, one-click decision by whoever's managing
// it, never automatic. Same reach as delete/approve: owner, or a team
// leader acting on a task within their canLeadAssignTo scope (their own
// team, or anyone they've been granted, per the app's cross-team model —
// never another team leader).
app.post('/api/tasks/:id/reschedule-remaining', requireAuth, requireLeader, async (req, res) => {
  try {
    let membersCache = null;
    if (req.user.role !== 'owner') membersCache = await readTab('Members');
    let updated;
    let shiftedBy = 0;
    await updateTab('Tasks', rows => {
      const t = rows.find(r => r.id === req.params.id);
      if (!t) throw new Error('NOT_FOUND');
      if (req.user.role !== 'owner' && !canLeadAssignTo(req.user, t.assignee, membersCache)) throw new Error('FORBIDDEN');
      if (!t.assignee || !t.endDate || t.status === 'done') throw new Error('BAD_REQUEST');
      const todayStr = today();
      if (t.endDate >= todayStr) throw new Error('BAD_REQUEST'); // not actually overdue — nothing to reschedule
      shiftedBy = scheduler.workingDaysInclusive(scheduler.addDays(t.endDate, 1), todayStr);
      if (shiftedBy > 0) {
        scheduler.pushEngineerQueueFrom(rows, t.assignee, t.sequence || 0, shiftedBy);
      }
      updated = t;
      return rows;
    });
    res.json({ task: updated, shiftedBy });
  } catch (e) { sendErr(res, e); }
});

app.delete('/api/tasks/:id', requireAuth, requireLeader, async (req, res) => {
  try {
    let membersCache = null;
    if (req.user.role !== 'owner') membersCache = await readTab('Members');
    await updateTab('Tasks', rows => {
      const t = rows.find(r => r.id === req.params.id);
      if (!t) throw new Error('NOT_FOUND');
      if (req.user.role !== 'owner') {
        if (!canLeadAssignTo(req.user, t.assignee, membersCache)) throw new Error('FORBIDDEN');
      }
      const remaining = rows.filter(r => r.id !== req.params.id);
      if (t.assignee) scheduler.removeAndCompact(remaining, t.assignee, t);
      return remaining;
    });
    res.json({ ok: true });
  } catch (e) { sendErr(res, e); }
});

// Used by the client-side Undo stack to reverse a delete: re-inserts the
// exact task snapshot the client had cached (same id, dates, sequence,
// status, history) and re-opens the gap in that engineer's queue the same
// way removeAndCompact closed it. This only lines up cleanly if nothing else
// touched that engineer's queue between the delete and the undo — see the
// Undo section in the README for that caveat.
app.post('/api/tasks/restore', requireAuth, requireLeader, async (req, res) => {
  try {
    const snapshot = req.body.snapshot;
    if (!snapshot || !snapshot.id || !snapshot.title) throw new Error('BAD_REQUEST');
    let membersCache = null;
    if (req.user.role !== 'owner') membersCache = await readTab('Members');
    let restored;
    await updateTab('Tasks', rows => {
      if (rows.find(r => r.id === snapshot.id)) throw new Error('BAD_REQUEST');
      if (req.user.role !== 'owner' && snapshot.assignee && !canLeadAssignTo(req.user, snapshot.assignee, membersCache)) {
        throw new Error('FORBIDDEN');
      }
      const restoredTask = {
        id: snapshot.id, title: snapshot.title, description: snapshot.description || '',
        assignee: snapshot.assignee || '', due: snapshot.due || '',
        status: snapshot.status || 'todo', completedAt: snapshot.completedAt || '',
        startDate: snapshot.startDate || '', endDate: snapshot.endDate || '',
        sequence: snapshot.sequence || 0, history: snapshot.history || [], createdAt: snapshot.createdAt || today(),
        zone: snapshot.zone || '', project: snapshot.project || '', building: snapshot.building || '', taskType: snapshot.taskType || '',
        numDrawings: snapshot.numDrawings || 0, revisionNo: snapshot.revisionNo || '', sheetFormat: snapshot.sheetFormat || '',
        checklist: Array.isArray(snapshot.checklist) ? snapshot.checklist : [],
        taskItem: snapshot.taskItem || '', assignedBy: snapshot.assignedBy || '', createdById: snapshot.createdById || ''
      };
      if (restoredTask.assignee) {
        scheduler.restoreRemovedTask(rows, restoredTask.assignee, restoredTask);
      } else {
        rows.push(restoredTask);
      }
      restored = restoredTask;
      return rows;
    });
    res.json(restored);
  } catch (e) { sendErr(res, e); }
});

// Duplicates a task's title/description to one assignee or several.
// Dates are intentionally left blank on duplicates (copying the original's
// dates would just trigger an overlap against the original itself) — the
// person assigning sets fresh dates on each copy afterward.
app.post('/api/tasks/:id/duplicate', requireAuth, requireAssigner, async (req, res) => {
  try {
    const assignees = Array.isArray(req.body.assignees) ? req.body.assignees.filter(Boolean) : [];
    const allowOverlap = !!req.body.allowOverlap;
    let membersCache = null;
    if (req.user.role !== 'owner') membersCache = await readTab('Members');

    let created = [];
    await updateTab('Tasks', rows => {
      const original = rows.find(r => r.id === req.params.id);
      if (!original) throw new Error('NOT_FOUND');
      if (req.user.role !== 'owner' && !canAssignTo(req.user, original.assignee, membersCache)) throw new Error('FORBIDDEN');

      const targets = assignees.length > 0 ? assignees : [original.assignee];
      targets.forEach(assigneeId => {
        if (assigneeId && req.user.role !== 'owner' && !canAssignTo(req.user, assigneeId, membersCache)) {
          throw new Error('FORBIDDEN');
        }
        const startDate = original.startDate || '';
        const endDate = original.endDate || '';
        if (assigneeId && startDate && !allowOverlap && scheduler.detectOverlap(rows, assigneeId, startDate, endDate)) {
          throw new Error('OVERLAP');
        }
        const dup = {
          id: genId('t'), title: original.title, description: original.description,
          assignee: assigneeId || '', due: endDate,
          status: 'todo', completedAt: '', startDate, endDate,
          sequence: assigneeId ? scheduler.nextSequence(rows, assigneeId) : 0,
          history: [{ status: 'todo', at: today() }], createdAt: today(),
          zone: original.zone || '', project: original.project || '', building: original.building || '', taskType: original.taskType || '',
          numDrawings: original.numDrawings || 0, revisionNo: original.revisionNo || '', sheetFormat: original.sheetFormat || '',
          checklist: Array.isArray(original.checklist) ? original.checklist.map(c => ({ id: genId('cl'), text: c.text, done: false })) : [],
          taskItem: original.taskItem || '', assignedBy: actorLabel(req.user), createdById: req.user.id || 'owner'
        };
        rows.push(dup);
        created.push(dup);
      });
      return rows;
    });

    for (const t of created) {
      if (t.assignee) {
        await notifyAssignment(t, req.user);
        await addNotification(t.assignee, t.id, 'assigned', `New task assigned: "${t.title}"`, actorLabel(req.user));
      }
    }
    res.json(created);
  } catch (e) { sendErr(res, e); }
});

// Notifies the relevant person for the transitions that matter most to
// someone waiting on a decision: a team member submitting work for review
// notifies their team leader (so it doesn't just sit there unnoticed), and
// a leader approving or sending work back notifies the assignee either way
// — right now they only find out by reloading the board.
async function notifyMoveTransition(fromStatus, toStatus, task, actor) {
  if (!task.assignee) return;
  try {
    const members = await readTab('Members');
    const assigneeMember = members.find(m => m.id === task.assignee);
    if (fromStatus === 'inprogress' && toStatus === 'submitted') {
      // Any team leader can now approve any non-lead's task (cross-team
      // reach), so every team leader gets notified of every submission —
      // matches the actual approval scope.
      const managers = members.filter(m => m.isTeamLead);
      for (const manager of managers) {
        if (manager.id !== actor.id) {
          await addNotification(manager.id, task.id, 'submitted', `${(assigneeMember && assigneeMember.name) || 'A team member'} submitted "${task.title}" for review`, actorLabel(actor));
        }
      }
    } else if (fromStatus === 'submitted' && toStatus === 'inprogress') {
      if (task.assignee !== actor.id) {
        await addNotification(task.assignee, task.id, 'sent_back', `"${task.title}" was sent back to In Progress`, actorLabel(actor));
      }
    } else if (fromStatus === 'submitted' && toStatus === 'done') {
      if (task.assignee !== actor.id) {
        await addNotification(task.assignee, task.id, 'approved', `"${task.title}" was approved and marked Done`, actorLabel(actor));
      }
    }
  } catch (e) {
    console.error('notifyMoveTransition failed:', e.message);
  }
}

// The day the engineer last handed the work in. A leader re-opening a Done task also
// writes a 'submitted' entry, which isn't a hand-in, so those are skipped.
function submittedOn(history) {
  let day = '';
  (history || []).forEach((h, i) => {
    if (h.status === 'submitted' && !(i > 0 && history[i - 1].status === 'done')) day = h.at;
  });
  return day;
}

app.post('/api/tasks/:id/move', requireAuth, async (req, res) => {
  try {
    if (req.user.isViewer) throw new Error('FORBIDDEN');
    const { status } = req.body;
    const toIdx = COLUMN_ORDER.indexOf(status);
    if (toIdx < 0) throw new Error('BAD_REQUEST');
    let membersCache = null;
    if (req.user.role === 'member' && req.user.isTeamLead) membersCache = await readTab('Members');
    let result;
    let becameDone = false;
    let fromStatus = null;
    const updatedRows = await updateTab('Tasks', rows => {
      const t = rows.find(r => r.id === req.params.id);
      if (!t) throw new Error('NOT_FOUND');
      const fromIdx = COLUMN_ORDER.indexOf(t.status);
      fromStatus = t.status;
      if (fromStatus === 'inprogress' && status === 'submitted') {
        const incomplete = Array.isArray(t.checklist) && t.checklist.some(c => !c.done);
        if (incomplete) throw new Error('CHECKLIST_INCOMPLETE');
      }
      let isLeaderForThis = req.user.role === 'owner';
      if (!isLeaderForThis && req.user.isTeamLead) {
        isLeaderForThis = canLeadAssignTo(req.user, t.assignee, membersCache);
      }
      if (toIdx > fromIdx) {
        // The assignee can take their own work as far as Submitted; Done is an approval.
        const canAdvance = isLeaderForThis || (req.user.id === t.assignee && status !== 'done');
        if (!canAdvance) throw new Error('FORBIDDEN');
      } else if (toIdx < fromIdx) {
        if (!isLeaderForThis) throw new Error('FORBIDDEN');
      } else {
        return rows;
      }
      t.status = status;
      const entry = { status, at: today() };
      if (status === 'done') {
        // Approval can come days after the work was finished (leader busy or on leave), so
        // past the due date the leader says whether the task really was late.
        let doneAt = today();
        const late = req.body.late;
        if (t.endDate && doneAt > t.endDate && typeof late === 'boolean') {
          const handedIn = fromStatus === 'submitted' ? submittedOn(t.history) : '';
          if (!late) doneAt = handedIn && handedIn < t.endDate ? handedIn : t.endDate;
          else if (handedIn > t.endDate) doneAt = handedIn;
          entry.late = late;
        }
        t.completedAt = doneAt;
      } else if (status !== 'submitted') {
        t.completedAt = '';
      }
      t.history.push(entry);
      result = t;
      becameDone = status === 'done';
      return rows;
    });
    if (result && fromStatus !== status) {
      notifyMoveTransition(fromStatus, status, result, req.user).catch(e => console.error('move notification failed:', e.message));
    }
    // Recognition check: only worth doing the moment a task actually
    // becomes done, since that's the only transition that can newly
    // satisfy "every assigned task is complete."
    if (becameDone && result && result.assignee) {
      evaluateMemberAchievements(result.assignee, updatedRows, result, null).catch(e => console.error('achievement check failed:', e.message));
    }
    res.json(result);
  } catch (e) { sendErr(res, e); }
});

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, () => console.log(`Click server running on port ${PORT}`));
}
module.exports = app;
