(function(){
  const COLUMNS = [
    {key:'todo', label:'To Do', accent:'var(--text-dim-on-ink)'},
    {key:'inprogress', label:'In Progress', accent:'var(--amber)'},
    {key:'submitted', label:'Submitted for Review', accent:'var(--teal)'},
    {key:'done', label:'Done', accent:'#5C8F55'}
  ];

  let session = null;   // {token, role, name, id, teamId, isTeamLead}
  let state = {teams:[], members:[], tasks:[], dashboardTasks:[]};
  let filter = null;    // null | {type:'member'|'team', id}
  let activeTab = 'board';
  let evaFilters = { engineer:'', team:'', from:'', to:'' };
  let modalOpenFlag = false;
  // no working-copy needed anymore — checklists are 100% template-driven,
  // read directly from state.taxonomy.checklistTemplates / the task record
  let pollTimer = null;

  // Undo: an in-memory stack of {label, restore} for this browser tab only.
  // See pushUndo()/renderUndoButton() below for the one real limitation.
  const UNDO_LIMIT = 20;
  let undoStack = [];

  // Gantt view state
  let ganttGroupBy = 'engineer'; // 'engineer' | 'team'
  let ganttZoom = 'week';        // 'day' | 'week' | 'month'
  const GANTT_DAY_WIDTH = {day:36, week:14, month:5};

  function todayStr(){
    // Local calendar day (not UTC) — this is what "today" should mean to
    // whoever is looking at the board, and it's what overdue/today-line
    // comparisons against startDate/endDate are meant to line up with.
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
  }
  // Every YYYY-MM-DD string in this app (startDate/endDate/etc.) is a plain
  // calendar date with no timezone attached. Parsing it as local midnight
  // and then reading it back out via toISOString() (UTC) — the pattern this
  // codebase used to use — silently shifts by a day in any timezone ahead of
  // UTC, and can make "add one day" return the *same* day. That turns any
  // while-loop that advances by that amount into an infinite loop (this is
  // what froze the Gantt tab). Parsing and reading every date-only string in
  // UTC throughout keeps the arithmetic identical no matter what timezone
  // the browser is in.
  function parseIsoUTC(iso){ return new Date(iso + 'T00:00:00Z'); }
  function fmtDate(iso){ if(!iso) return '—'; return parseIsoUTC(iso).toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'}); }
  function escapeHtml(str){ const d=document.createElement('div'); d.textContent = str==null?'':String(str); return d.innerHTML; }
  function initials(name){ return (name||'').trim().split(/\s+/).map(w=>w[0]).slice(0,2).join('').toUpperCase(); }

  // ---------- WEEKEND + HOLIDAY POLICY (Friday/Saturday and owner-managed public holidays are non-working days) ----------
  function isWeekendIso(iso){
    if(!iso) return false;
    const dow = parseIsoUTC(iso).getUTCDay();
    if(dow===5 || dow===6) return true;
    const holidays = (state.taxonomy && state.taxonomy.holidays) || [];
    return holidays.includes(iso);
  }
  function addDaysIso(iso, days){ const d=parseIsoUTC(iso); d.setUTCDate(d.getUTCDate()+days); return d.toISOString().slice(0,10); }
  function daysBetweenIso(a,b){ return Math.round((parseIsoUTC(b) - parseIsoUTC(a))/86400000); }

  // ---------- API HELPER ----------
  async function api(method, url, body){
    const opts = { method, headers:{'Content-Type':'application/json'} };
    if(session) opts.headers['Authorization'] = 'Bearer ' + session.token;
    if(body) opts.body = JSON.stringify(body);
    const res = await fetch(url, opts);
    let data = null;
    try{ data = await res.json(); }catch(e){}
    if(!res.ok){ throw new Error((data && data.error) || 'Request failed.'); }
    return data;
  }

  // ---------- UNDO ----------
  // Scoped to task-board actions only (create/edit/delete/move/duplicate) —
  // that's where a slip costs the most. Each entry is a {label, restore}
  // pair; restore() calls the same REST endpoints a person would use to
  // manually fix their own mistake.
  //
  // The one real limitation: this stack lives only in memory, in this
  // browser tab, for this login session. Reload the page, log out, or close
  // the tab and it's gone — there's no server-side undo history. It's also
  // a best-effort replay against whatever the board looks like *right now*,
  // so if someone else edited the same task in the meantime, undo can fail
  // or produce a slightly different result than a perfect time-rewind would.
  // The tooltip on the button says as much.
  function pushUndo(label, restoreFn){
    undoStack.push({label, restore: restoreFn});
    if(undoStack.length > UNDO_LIMIT) undoStack.shift();
    renderUndoButton();
  }
  function clearUndo(){ undoStack = []; renderUndoButton(); }
  function renderUndoButton(){
    const btn = document.getElementById('undoBtn');
    if(!btn) return;
    if(undoStack.length===0){ btn.style.display='none'; return; }
    const top = undoStack[undoStack.length-1];
    btn.style.display = 'inline-flex';
    btn.textContent = '↺';
    btn.title = `Undo: ${top.label}\n\nOnly covers actions you've taken this session, on this device — it won't survive a page reload and can't undo changes someone else made in the meantime.`;
  }
  document.getElementById('undoBtn').addEventListener('click', async ()=>{
    if(undoStack.length===0) return;
    const action = undoStack.pop();
    renderUndoButton();
    try{
      await action.restore();
      await refreshState();
    }catch(e){
      alert(`Couldn't undo "${action.label}": ${e.message}\n\nThis usually means the board changed since then (e.g. someone else edited or moved the same task).`);
    }
  });

  // ---------- BOOT ----------
  async function boot(){
    try{
      const status = await api('GET', '/api/auth/status');
      document.getElementById('loadingScreen').style.display = 'none';
      if(status.setupNeeded){
        document.getElementById('setupPanel').style.display = 'block';
        document.getElementById('loginPanel').style.display = 'none';
      } else {
        document.getElementById('setupPanel').style.display = 'none';
        document.getElementById('loginPanel').style.display = 'block';
      }
      document.getElementById('authOverlay').classList.add('open');
    }catch(e){
      document.getElementById('loadingScreen').textContent = 'Could not reach the Click server. Check that it is running.';
    }
  }

  document.getElementById('setupBtn').addEventListener('click', async ()=>{
    const pw1 = document.getElementById('setupPw1').value;
    const pw2 = document.getElementById('setupPw2').value;
    const err = document.getElementById('setupError');
    if(!pw1 || pw1.length<3){ err.textContent='Choose a password (3+ characters).'; return; }
    if(pw1!==pw2){ err.textContent='Passwords do not match.'; return; }
    try{
      const data = await api('POST', '/api/auth/setup', {password: pw1, ownerName: document.getElementById('setupOwnerName').value});
      session = data;
      enterApp();
    }catch(e){ err.textContent = e.message; }
  });

  const AUTH_TABS = [
    { tabId: 'ownerTabBtn', formId: 'ownerLoginForm' },
    { tabId: 'memberTabBtn', formId: 'memberLoginForm' },
    { tabId: 'viewerTabBtn', formId: 'viewerLoginForm' }
  ];
  function activateAuthTab(activeTabId){
    AUTH_TABS.forEach(({tabId, formId})=>{
      document.getElementById(tabId).classList.toggle('active', tabId===activeTabId);
      document.getElementById(formId).style.display = tabId===activeTabId ? 'block' : 'none';
    });
    document.getElementById('loginError').textContent = '';
  }
  AUTH_TABS.forEach(({tabId})=>{
    document.getElementById(tabId).addEventListener('click', ()=> activateAuthTab(tabId));
  });

  document.getElementById('ownerLoginBtn').addEventListener('click', async ()=>{
    const pw = document.getElementById('ownerPwInput').value;
    const err = document.getElementById('loginError');
    try{
      const data = await api('POST', '/api/auth/login-owner', {password: pw});
      session = data;
      err.textContent = '';
      enterApp();
    }catch(e){ err.textContent = e.message; }
  });

  document.getElementById('memberLoginBtn').addEventListener('click', async ()=>{
    const username = document.getElementById('memberUserInput').value;
    const pw = document.getElementById('memberPwInput').value;
    const err = document.getElementById('loginError');
    try{
      const data = await api('POST', '/api/auth/login-member', {username, password: pw});
      session = data;
      err.textContent = '';
      enterApp();
    }catch(e){ err.textContent = e.message; }
  });

  // Viewer accounts are still Members under the hood (just with isViewer
  // set) so this hits the same login endpoint as the Team member tab —
  // the separate tab exists purely so a viewer isn't hunting for their
  // login under a label that says "Team member".
  document.getElementById('viewerLoginBtn').addEventListener('click', async ()=>{
    const username = document.getElementById('viewerUserInput').value;
    const pw = document.getElementById('viewerPwInput').value;
    const err = document.getElementById('loginError');
    try{
      const data = await api('POST', '/api/auth/login-member', {username, password: pw});
      session = data;
      err.textContent = '';
      enterApp();
    }catch(e){ err.textContent = e.message; }
  });

  async function enterApp(){
    document.getElementById('authOverlay').classList.remove('open');
    document.getElementById('appShell').style.display = 'flex';
    document.getElementById('chatBubbleBtn').style.display = isViewer() ? 'none' : 'flex';
    activeTab = 'board';
    clearUndo();
    await refreshState();
    playViewEnter();
    lastStatePollAt = Date.now();
    pollTimer = setInterval(statePollTick, STATE_POLL_MS);
    showGameTip(); // not awaited: a pop-up that must never hold up sign-in
  }

  // Every sign-in: a pop-up with one question (and its answer) from a finished Technical Game, so people
  // learn from it — see GET /api/games/tip. Prefers a question this person got wrong and shows what they
  // answered. Any problem (no closed games, a viewer, offline) just means no pop-up.
  async function showGameTip(){
    try{
      if(!session || isViewer()) return;
      let last = '';
      try{ last = localStorage.getItem('click-last-tip') || ''; }catch(e){}
      const d = await api('GET', '/api/games/tip?exclude=' + encodeURIComponent(last));
      const t = d && d.tip;
      if(!t || !session) return;
      try{ localStorage.setItem('click-last-tip', t.question.id); }catch(e){}
      const q = t.question, y = t.you;
      let body = '';
      if(q.type === 'mc'){
        body = (q.options || []).map((o, i) => {
          const right = i === q.correct, mineWrong = y && i === y.choice && !right;
          return `<div class="gt-opt ${right ? 'gt-correct' : ''} ${mineWrong ? 'gt-wrong' : ''}">${right ? '✓' : (mineWrong ? '✗' : '&nbsp;')} <span dir="auto">${escapeHtml(o)}</span>${y && i === y.choice ? ' <span class="gt-you">← your answer</span>' : ''}</div>`;
        }).join('');
        if(y && y.choice == null) body += `<div class="gt-note">${y.missed ? 'You ran out of time on this one.' : 'You didn\'t answer this one.'}</div>`;
      }else{
        if(y) body += `<div class="gt-note">Your answer: <span dir="auto">${y.text ? escapeHtml(y.text) : (y.missed ? '(ran out of time)' : '(none)')}</span></div>`;
        body += `<div class="gt-opt gt-correct"><b>Answer:</b> <span dir="auto">${q.modelAnswer ? escapeHtml(q.modelAnswer) : '(no model answer was written)'}</span></div>`;
      }
      const verdict = !y ? '' : (y.points === 0 ? '<div class="gt-verdict gt-v-wrong">You missed this one — here\'s the answer.</div>' : (y.points > 0 ? '<div class="gt-verdict gt-v-ok">You got this one right.</div>' : ''));
      const ov = document.createElement('div');
      ov.className = 'modal-overlay open';
      ov.innerHTML = `<div class="modal gt-modal" role="dialog" aria-label="Question from The Technical Games">
        <div class="gt-kicker">🎮 From The Technical Games · ${escapeHtml(t.gameTitle)}</div>
        <h3 dir="auto" style="margin:4px 0 14px;">${escapeHtml(q.text)}</h3>
        ${body}${verdict}
        <div class="modal-actions" style="justify-content:flex-end;"><button type="button" class="primary-btn" id="gtCloseBtn">Got it</button></div>
      </div>`;
      const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
      const onKey = e => { if(e.key === 'Escape') close(); };
      document.addEventListener('keydown', onKey);
      ov.addEventListener('click', e => { if(e.target === ov) close(); });
      document.body.appendChild(ov);
      ov.querySelector('#gtCloseBtn').addEventListener('click', close);
      ov.querySelector('#gtCloseBtn').focus();
    }catch(e){}
  }

  // Background refresh of the board. Every open tab used to hit /api/state
  // every 8s all day, which on Vercel's free plan burns the monthly
  // "Active CPU" allowance. So: no polling while the tab is hidden (it
  // refreshes the moment you come back), and a slow poll once you've been
  // idle for a few minutes. Your own actions still refresh immediately.
  const STATE_POLL_MS = 20000;        // visible and in use
  const STATE_POLL_IDLE_MS = 90000;   // visible but untouched for IDLE_AFTER_MS
  const IDLE_AFTER_MS = 5 * 60000;
  let lastStatePollAt = 0;
  let lastActivityAt = Date.now();
  ['mousemove','keydown','click','touchstart','scroll'].forEach(ev=> window.addEventListener(ev, ()=>{ lastActivityAt = Date.now(); }, {passive:true, capture:true}));
  function statePollTick(){
    if(!session || modalOpenFlag || document.hidden) return;
    const idle = Date.now() - lastActivityAt > IDLE_AFTER_MS;
    if(idle && Date.now() - lastStatePollAt < STATE_POLL_IDLE_MS - 1000) return;
    lastStatePollAt = Date.now();
    refreshState();
  }
  document.addEventListener('visibilitychange', ()=>{
    if(!document.hidden && session && !modalOpenFlag && Date.now() - lastStatePollAt > 10000){ lastStatePollAt = Date.now(); refreshState(); }
  });

  document.getElementById('logoutBtn').addEventListener('click', ()=>{
    session = null;
    if(pollTimer) clearInterval(pollTimer);
    if(firstLoadRetryTimer){ clearTimeout(firstLoadRetryTimer); firstLoadRetryTimer = null; }
    hasEverLoadedState = false;
    hideConnectionBanner();
    clearUndo();
    clearAnalysis(); // next login must not see the previous person's data
    clearEvaluation();
    clearGames();
    clearPcPasswords(); // next login must not see the previous person's device passwords
    drLoadedKey = null; drRows = []; drMemberId = null; drDirty = false; drMode = 'daily'; alLoadedKey = null; alData = null; // next login must not see the previous person's report
    closeChatFloat();
    document.getElementById('chatBubbleBtn').style.display = 'none';
    document.getElementById('appShell').style.display = 'none';
    document.getElementById('authOverlay').classList.add('open');
    document.getElementById('ownerPwInput').value='';
    document.getElementById('memberUserInput').value='';
    document.getElementById('memberPwInput').value='';
    document.getElementById('viewerUserInput').value='';
    document.getElementById('viewerPwInput').value='';
  });

  document.getElementById('changePwBtn').addEventListener('click', async ()=>{
    const np = prompt('Enter a new password:');
    if(!np) return;
    try{
      await api('POST', '/api/auth/change-password', {newPassword: np});
      alert('Password updated.');
    }catch(e){ alert(e.message); }
  });

  document.getElementById('saveCloseBtn').addEventListener('click', async ()=>{
    await refreshState();
    alert('Everything is saved to the shared Google Sheet. You can safely close this tab now.');
    try{ window.close(); }catch(e){}
  });

  // ---------- STATE / PERMISSIONS ----------
  function isOwner(){ return session && session.role==='owner'; }
  function isTeamLead(){ return session && session.role==='teamlead'; }
  function isSenior(){ return session && session.role==='senior'; }
  function isViewer(){ return session && session.role==='viewer'; }
  // Viewers see the full board like a leader would (whole-board visibility,
  // team filters, dashboard) but can never act on anything — see
  // canManageThisTask()/canAssignThisTask() below, which are the actual
  // permission gates and deliberately exclude them. Seniors get the same
  // team-wide read visibility as team leads (they need to see teammates to
  // assign to), even though their write rights are narrower.
  function isLeaderLike(){ return isOwner() || isTeamLead() || isSenior() || isViewer(); }
  // Matches the backend's requireLeader exactly — owner or team lead only,
  // never a senior. Used for actions that are lead-only (delete, approve,
  // logging leave), as opposed to isLeaderLike() which is a broader
  // read-visibility tier that includes seniors and viewers.
  function isLeader(){ return isOwner() || isTeamLead(); }
  function canManageMembers(){ return isOwner(); }
  // Whether this person can create a task assignment at all (used to show
  // the "New Task" button and gate the modal open/submit) — owner, team
  // leader, or senior. A plain member or viewer has no assignment rights.
  function canCreateTasks(){ return isOwner() || isTeamLead() || isSenior(); }
  // Whether `member` (by id) is someone this person is allowed to hand a
  // task to. Mirrors server.js's canAssignTo exactly — both tiers reach
  // anyone on any team, no team boundary, just the checkbox:
  // - Owner: anyone.
  // - Team leader: self, or anyone else (any team) who isn't another lead.
  // - Senior: self, or anyone else (any team) who isn't a lead or another
  //   senior. The only difference from a team leader is Seniors can never
  //   delete a task.
  // - Plain member / viewer: nobody.
  function canAssignToMember(memberId){
    if(isOwner()) return true;
    if(!memberId) return false;
    if(memberId===session.id) return isTeamLead() || isSenior();
    if(!isTeamLead() && !isSenior()) return false;
    const m = memberById(memberId);
    if(!m) return false;
    if(isTeamLead()) return !m.isTeamLead;
    return !m.isTeamLead && !m.isSenior;
  }
  // Whether this person can create/edit an assignment touching this task at
  // all (i.e. it's currently assigned to someone they're allowed to touch).
  function canAssignThisTask(t){
    if(isOwner()) return true;
    if(!isTeamLead() && !isSenior()) return false;
    return canAssignToMember(t.assignee);
  }
  // Delete/move-backward/approve rights: owner or team leader only, never a
  // senior or plain member, scoped to the team leader's own team.
  function canManageThisTask(t){
    if(isOwner()) return true;
    if(isTeamLead()) return canAssignToMember(t.assignee);
    return false;
  }
  function canAdvance(task, fromIdx){
    if(canManageThisTask(task)) return true;
    return session && task.assignee===session.id && fromIdx < 2;
  }
  function memberById(id){ return state.members.find(m=>m.id===id); }
  function teamById(id){ return state.teams.find(t=>t.id===id); }
  function teamTaskCount(teamId){
    const ids = state.members.filter(m=>m.teamId===teamId).map(m=>m.id);
    return state.tasks.filter(t=> ids.includes(t.assignee)).length;
  }

  let hasEverLoadedState = false;
  let firstLoadRetryTimer = null;
  function showConnectionBanner(message, isFirstLoad){
    const banner = document.getElementById('connectionBanner');
    document.getElementById('connectionBannerText').textContent = isFirstLoad
      ? `Couldn't load your board yet — ${message||'connection issue'}. Retrying…`
      : `Couldn't refresh just now — ${message||'connection issue'}. Your board may be a little out of date.`;
    banner.style.display = 'flex';
  }
  function hideConnectionBanner(){
    document.getElementById('connectionBanner').style.display = 'none';
  }
  document.getElementById('connectionRetryBtn').addEventListener('click', ()=>{
    if(firstLoadRetryTimer){ clearTimeout(firstLoadRetryTimer); firstLoadRetryTimer = null; }
    refreshState();
  });

  async function refreshState(){
    try{
      const data = await api('GET', '/api/state');
      state = data;
      hasEverLoadedState = true;
      hideConnectionBanner();
      if(firstLoadRetryTimer){ clearTimeout(firstLoadRetryTimer); firstLoadRetryTimer = null; }
      renderApp();
      maybeShowCelebration();
      maybeShowDueTodayReminder();
    }catch(e){
      if(e.message && e.message.toLowerCase().includes('session')){
        document.getElementById('logoutBtn').click();
        return;
      }
      // This used to fail completely silently for anything that wasn't a
      // session error — on the very first load after logging in, that
      // meant a transient API hiccup (e.g. a Sheets quota blip) left the
      // board looking permanently, silently empty with zero indication
      // anything had gone wrong, which read as "all my tasks disappeared."
      showConnectionBanner(e.message, !hasEverLoadedState);
      if(!hasEverLoadedState && !firstLoadRetryTimer){
        firstLoadRetryTimer = setTimeout(()=>{ firstLoadRetryTimer = null; refreshState(); }, 3000);
      }
    }
  }

  // ---------- APP RENDER ----------
  function renderApp(){
    renderRoleBadge();
    renderNotifBadge();
    renderChatBadge();
    renderSidebar();
    document.getElementById('tabAnalysisBtn').style.display = (isOwner() || isViewer()) ? 'inline-block' : 'none'; // owner + viewers only
    document.getElementById('tabEvaluationBtn').style.display = isOwner() ? 'inline-block' : 'none'; // owner only — personal HR data
    document.getElementById('tabPcPasswordBtn').style.display = isViewer() ? 'none' : 'inline-block';
    document.getElementById('tabGamesBtn').style.display = isViewer() ? 'none' : 'inline-block';
    document.getElementById('myStatsBtn').style.display = (isOwner() || isViewer()) ? 'none' : 'inline-block';
    document.getElementById('board').style.display='none';
    document.getElementById('doneFilterBar').style.display='none';
    document.getElementById('ganttView').style.display='none';
    document.getElementById('dashboardView').style.display='none';
    document.getElementById('logView').style.display='none';
    document.getElementById('prodDashboardView').style.display='none';
    document.getElementById('projectProgressView').style.display='none';
    document.getElementById('dailyReportView').style.display='none';
    document.getElementById('pcPasswordView').style.display='none';
    document.getElementById('gamesView').style.display='none';
    document.getElementById('analysisView').style.display='none';
    document.getElementById('evaluationView').style.display='none';
    document.getElementById('bulkAssignBtn').style.display='none';
    document.getElementById('dueTodayBtn').style.display='none';
    if(activeTab==='board'){
      document.getElementById('viewTitle').textContent = isLeaderLike() ? "This Week's Jobs" : 'My Tasks';
      document.getElementById('board').style.display='flex';
      document.getElementById('doneFilterBar').style.display='flex';
      document.getElementById('newTaskBtn').style.display = canCreateTasks() ? 'inline-block' : 'none';
      document.getElementById('bulkAssignBtn').style.display = canCreateTasks() ? 'inline-block' : 'none';
      updateDueTodayBtn();
      populateDoneMonthFilter();
      renderBoard();
    } else if(activeTab==='gantt'){
      document.getElementById('viewTitle').textContent = 'Gantt';
      document.getElementById('ganttView').style.display='flex';
      document.getElementById('newTaskBtn').style.display='none';
      renderGantt();
    } else if(activeTab==='dashboard'){
      document.getElementById('viewTitle').textContent = 'Tasks Dashboard';
      document.getElementById('dashboardView').style.display='block';
      document.getElementById('newTaskBtn').style.display='none';
      renderDashboard();
    } else if(activeTab==='log'){
      document.getElementById('viewTitle').textContent = 'Productivity';
      document.getElementById('logView').style.display='block';
      document.getElementById('newTaskBtn').style.display='none';
      loadAndRenderLog();
    } else if(activeTab==='proddash'){
      document.getElementById('viewTitle').textContent = 'Productivity Dashboard';
      document.getElementById('prodDashboardView').style.display='block';
      document.getElementById('newTaskBtn').style.display='none';
      renderProductivityDashboard();
    } else if(activeTab==='projectProgress'){
      document.getElementById('viewTitle').textContent = 'Project Progress';
      document.getElementById('projectProgressView').style.display='block';
      document.getElementById('newTaskBtn').style.display='none';
      loadAndRenderProjectProgress();
    } else if(activeTab==='dailyReport'){
      document.getElementById('viewTitle').textContent = 'Reports';
      document.getElementById('dailyReportView').style.display='block';
      document.getElementById('newTaskBtn').style.display='none';
      renderDailyReportTab();
    } else if(activeTab==='pcPassword'){
      document.getElementById('viewTitle').textContent = 'PC Password';
      document.getElementById('pcPasswordView').style.display='block';
      document.getElementById('newTaskBtn').style.display='none';
      renderPcPasswordTab();
    } else if(activeTab==='games'){
      document.getElementById('viewTitle').textContent = 'The Technical Games';
      document.getElementById('gamesView').style.display='block';
      document.getElementById('newTaskBtn').style.display='none';
      renderGamesTab();
    } else if(activeTab==='analysis' && (isOwner() || isViewer())){
      document.getElementById('viewTitle').textContent = 'Analysis';
      document.getElementById('analysisView').style.display='block';
      document.getElementById('newTaskBtn').style.display='none';
      renderAnalysisTab();
    } else if(activeTab==='evaluation' && isOwner()){
      document.getElementById('viewTitle').textContent = 'Evaluation';
      document.getElementById('evaluationView').style.display='block';
      document.getElementById('newTaskBtn').style.display='none';
      renderEvaluationTab();
    }
    renderStats();
  }

  function renderRoleBadge(){
    let label = '';
    if(isOwner()) label = (session.name || 'Owner') + ' (Owner)';
    else if(isViewer()) label = (session.name || 'Viewer') + ' (Viewer — read only)';
    else if(isTeamLead()) label = (session.name || 'Team Leader') + ' (Team Leader)';
    else if(isSenior()) label = (session.name || 'Senior') + ' (Senior)';
    else label = (session.name || 'Member') + ' (Member)';
    document.getElementById('roleBadge').textContent = label;
    document.getElementById('ownerNameBtn').style.display = isOwner() ? 'inline-block' : 'none';
  }
  document.getElementById('ownerNameBtn').addEventListener('click', async ()=>{
    const name = prompt('Enter your name (shown to your team instead of "The board owner"):', session.name || '');
    if(!name || !name.trim()) return;
    try{
      const data = await api('POST', '/api/auth/set-owner-name', {name: name.trim()});
      session.token = data.token;
      session.name = data.name;
      renderRoleBadge();
    }catch(e){ alert(e.message); }
  });

  let lastNotifCount = null, lastChatCount = null; // previous badge counts, so only an INCREASE pulses
  function renderNotifBadge(){
    const count = state.unreadCount || 0;
    const badge = document.getElementById('notifBadge');
    if(lastNotifCount!==null && count>lastNotifCount) popBadge(badge);
    lastNotifCount = count;
    if(count > 0){
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  }

  // Chat unread count comes from the server (see chatUnreadTotal in
  // GET /api/state) — it's already scoped to channels this user can see and
  // already excludes their own messages, so this just renders the number.
  function renderChatBadge(){
    const count = state.chatUnreadTotal || 0;
    const badge = document.getElementById('chatUnreadBadge');
    if(lastChatCount!==null && count>lastChatCount) popBadge(badge);
    lastChatCount = count;
    if(count > 0){
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  }

  function fmtDateTime(iso){
    if(!iso) return '';
    const d = new Date(iso);
    return d.toLocaleString('en-US', {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'});
  }

  function renderNotifList(){
    const list = document.getElementById('notifList');
    const notifs = state.notifications || [];
    if(notifs.length===0){
      list.innerHTML = '<div class="notif-empty">No notifications yet.</div>';
      return;
    }
    list.innerHTML = notifs.map(n => {
      const task = state.tasks.find(t=>t.id===n.taskId);
      const dateLine = task && task.startDate && task.endDate ? `${fmtDate(task.startDate)} → ${fmtDate(task.endDate)}` : 'No dates set';
      return `
      <div class="notif-row ${n.read?'':'unread'}" data-id="${n.id}">
        ${n.read?'':'<span class="notif-dot"></span>'}${escapeHtml(n.message)}
        <div class="notif-time">${n.actorName?`By ${escapeHtml(n.actorName)} · `:''}${dateLine} · ${fmtDateTime(n.createdAt)}</div>
      </div>
    `;
    }).join('');
    list.querySelectorAll('.notif-row').forEach(row=>{
      row.addEventListener('click', async ()=>{
        const id = row.dataset.id;
        const n = notifs.find(x=>x.id===id);
        if(n && !n.read){
          try{ await api('POST', `/api/notifications/${id}/read`); await refreshState(); openNotificationsPanel(); }
          catch(e){ /* ignore */ }
        }
      });
    });
  }

  function openNotificationsPanel(){
    modalOpenFlag = true;
    renderNotifList();
    document.getElementById('notificationsOverlay').classList.add('open');
  }
  function closeNotificationsPanel(){
    document.getElementById('notificationsOverlay').classList.remove('open');
    modalOpenFlag = false;
  }
  document.getElementById('notifBtn').addEventListener('click', openNotificationsPanel);
  document.getElementById('closeNotifBtn').addEventListener('click', closeNotificationsPanel);
  document.getElementById('notificationsOverlay').addEventListener('click', (e)=>{ if(e.target.id==='notificationsOverlay') closeNotificationsPanel(); });
  document.getElementById('markAllReadBtn').addEventListener('click', async ()=>{
    try{ await api('POST', '/api/notifications/read-all'); await refreshState(); renderNotifList(); }
    catch(e){ alert(e.message); }
  });

  const ALL_TAB_BTNS = ['tabBoardBtn','tabGanttBtn','tabDashBtn','tabLogBtn','tabProdDashBtn','tabProjectProgressBtn','tabDailyReportBtn','tabPcPasswordBtn','tabGamesBtn','tabAnalysisBtn','tabEvaluationBtn'];
  function activateTab(name, btnId){
    activeTab = name;
    pcShown.clear(); // revealed passwords re-mask whenever the tab changes
    ALL_TAB_BTNS.forEach(id=> document.getElementById(id).classList.toggle('active', id===btnId));
    closeSidebarDrawer(); // no-op on desktop; on mobile the sidebar is an overlay, so switching views should hide it
    renderApp();
    playViewEnter();
  }

  // ---------- MOTION ----------
  // Entrance animations are scoped to a short "view-enter" window on the
  // view that was just opened (tab switch / first load), NOT attached to the
  // elements themselves: the board and dashboards are rebuilt from scratch
  // on every ~8s poll, so animating the elements directly would replay the
  // whole entrance (and flicker) every few seconds. See the Motion section
  // of styles.css.
  const VIEW_IDS = ['board','ganttView','dashboardView','logView','prodDashboardView','projectProgressView','dailyReportView','pcPasswordView','gamesView','analysisView','evaluationView'];
  const COUNT_SELECTOR = '.dash-stat .num, .prod-rate, .donut-center-num';
  let enterUntil = 0;
  let enterTimer = null;
  const prefersReducedMotion = ()=> !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  function playViewEnter(){
    if(prefersReducedMotion()) return;
    const views = VIEW_IDS.map(id=>document.getElementById(id)).filter(Boolean);
    const el = views.find(v=> v.style.display !== 'none');
    if(!el) return;
    views.forEach(v=> v.classList.remove('view-enter'));
    void el.offsetWidth; // restart the animation if this view was entered a moment ago
    el.classList.add('view-enter');
    enterUntil = Date.now() + 1500;
    clearTimeout(enterTimer);
    enterTimer = setTimeout(()=> el.classList.remove('view-enter'), 1300);
    countUpWithin(el);
  }

  // Headline numbers tick up from 0 — only while a view is being entered (the
  // observer below checks the same window), so poll re-renders just show the
  // new value instead of re-counting.
  function countUpEl(el){
    if(el.dataset.counted) return;
    const m = (el.textContent||'').trim().match(/^([+\-]?)(\d+(?:\.\d+)?)(%?)$/);
    if(!m) return;
    const target = parseFloat(m[2]);
    if(!isFinite(target) || target===0) return;
    el.dataset.counted = '1';
    const decimals = (m[2].split('.')[1]||'').length;
    const start = performance.now(), dur = 800;
    el.textContent = m[1] + (0).toFixed(decimals) + m[3];
    const step = (now)=>{
      const t = Math.min(1, (now-start)/dur);
      const eased = 1 - Math.pow(1-t, 3);
      el.textContent = t<1 ? m[1] + (target*eased).toFixed(decimals) + m[3] : m[1] + m[2] + m[3];
      if(t<1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  function countUpWithin(root){ root.querySelectorAll(COUNT_SELECTOR).forEach(countUpEl); }
  (function watchForLateContent(){
    // Log / Project Progress / Analysis fill in after a fetch, a moment after
    // the tab opens — still inside the entrance window, so catch them here.
    const host = document.querySelector('.board-wrap');
    if(!host || !window.MutationObserver) return;
    new MutationObserver(()=>{ if(Date.now() < enterUntil) countUpWithin(host); })
      .observe(host, {childList:true, subtree:true});
  })();

  function skeletonHtml(){
    return '<div class="skeleton" aria-hidden="true"><i></i><i></i><i></i><i></i></div>';
  }
  function popBadge(badge){
    if(prefersReducedMotion()) return;
    badge.classList.remove('badge-pop');
    void badge.offsetWidth;
    badge.classList.add('badge-pop');
  }

  // ---------- MOBILE SIDEBAR DRAWER ----------
  // On desktop the sidebar is always visible, so these classes have no
  // visual effect there — only the mobile media query in styles.css gives
  // .sidebar.open/.sidebar-backdrop.open any styling.
  function openSidebarDrawer(){
    document.getElementById('sidebar').classList.add('open');
    document.getElementById('sidebarBackdrop').classList.add('open');
  }
  function closeSidebarDrawer(){
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebarBackdrop').classList.remove('open');
  }
  document.getElementById('sidebarToggleBtn').addEventListener('click', ()=>{
    const isOpen = document.getElementById('sidebar').classList.contains('open');
    if(isOpen) closeSidebarDrawer(); else openSidebarDrawer();
  });
  document.getElementById('sidebarBackdrop').addEventListener('click', closeSidebarDrawer);
  document.getElementById('tabBoardBtn').addEventListener('click', ()=> activateTab('board','tabBoardBtn'));
  document.getElementById('tabGanttBtn').addEventListener('click', ()=> activateTab('gantt','tabGanttBtn'));
  document.getElementById('tabDashBtn').addEventListener('click', ()=> activateTab('dashboard','tabDashBtn'));
  document.getElementById('tabLogBtn').addEventListener('click', ()=> activateTab('log','tabLogBtn'));
  document.getElementById('tabProdDashBtn').addEventListener('click', ()=> activateTab('proddash','tabProdDashBtn'));
  document.getElementById('tabProjectProgressBtn').addEventListener('click', ()=> activateTab('projectProgress','tabProjectProgressBtn'));
  document.getElementById('tabDailyReportBtn').addEventListener('click', ()=> activateTab('dailyReport','tabDailyReportBtn'));
  document.getElementById('tabPcPasswordBtn').addEventListener('click', ()=>{ pcLoaded = false; activateTab('pcPassword','tabPcPasswordBtn'); });
  document.getElementById('tabGamesBtn').addEventListener('click', ()=>{
    // Re-opening the tab refreshes the list — but never throws away a game in progress or an editor with typed-in questions.
    if(gmScreen==='list' || gmScreen==='detail' || gmScreen==='result'){ gmScreen = 'list'; gmDetail = null; gmResult = null; gmLoaded = false; }
    activateTab('games','tabGamesBtn');
  });
  document.getElementById('tabAnalysisBtn').addEventListener('click', ()=> activateTab('analysis','tabAnalysisBtn'));
  document.getElementById('tabEvaluationBtn').addEventListener('click', ()=> activateTab('evaluation','tabEvaluationBtn'));

  function renderStats(){
    const visible = isLeaderLike() ? state.tasks : state.tasks;
    const total = visible.length;
    const done = visible.filter(t=>t.status==='done').length;
    document.getElementById('statsLine').textContent = `${total} total · ${done} done`;
  }

  // ---------- SIDEBAR ----------
  function renderSidebar(){
    const el = document.getElementById('sidebar');
    if(isLeaderLike()){
      el.innerHTML = `
        <img src="/dmc-logo-white.png" class="brand-logo" alt="DMC Contracting"><div class="brand">Cli<span>ck</span></div>
        <div class="brand-sub">Team task ledger</div>
        <div class="side-section">
          <div class="side-label"><span>Teams</span>${canManageMembers()?'<button class="ghost-btn" id="addMemberBtn" style="padding:3px 8px;">+ Member</button>':''}</div>
          <div id="memberList"></div>
        </div>
        <div class="sidebar-foot">
          <button class="ghost-btn" id="exportBtn">↓ EXPORT SNAPSHOT (.json)</button>
          <button class="ghost-btn" id="fullBackupBtn">↓ FULL BACKUP (all data)</button>
          <div style="font-size:10.5px;color:var(--text-dim-on-ink);line-height:1.5;">Tasks are stored in your Google Sheet. Use File → Version history there for backups.</div>
        </div>
      `;
      renderTeamList();
      const addBtn = document.getElementById('addMemberBtn');
      if(addBtn) addBtn.addEventListener('click', ()=>openMemberModal(null));
      document.getElementById('exportBtn').addEventListener('click', doExport);
      document.getElementById('fullBackupBtn').addEventListener('click', doFullBackup);
    } else {
      const team = teamById(session.teamId);
      el.innerHTML = `
        <img src="/dmc-logo-white.png" class="brand-logo" alt="DMC Contracting"><div class="brand">Cli<span>ck</span></div>
        <div class="brand-sub">Team task ledger</div>
        <div class="info-panel">
          Signed in as<br><b>${escapeHtml(session.name)}</b><br>
          Team: <b>${escapeHtml(team?team.name:'—')}</b><br><br>
          You can see and update your own tasks. Only your team leader or the board owner can approve submitted work, or add/remove tasks and members.
        </div>
      `;
    }
  }

  function renderTeamList(){
    const list = document.getElementById('memberList');
    list.innerHTML = '';
    const allRow = document.createElement('div');
    allRow.className = 'team-head' + (filter===null ? ' active':'');
    allRow.innerHTML = `<div class="team-dot" style="background:var(--paper-dim);"></div><div class="team-name">Everyone</div><div class="team-count">${state.tasks.length}</div>`;
    allRow.addEventListener('click', ()=>{ filter=null; renderApp(); });
    list.appendChild(allRow);

    state.teams.forEach(team=>{
      const teamActive = filter && filter.type==='team' && filter.id===team.id;
      const block = document.createElement('div');
      block.className = 'team-block';
      const head = document.createElement('div');
      head.className = 'team-head' + (teamActive?' active':'');
      head.innerHTML = `<div class="team-dot" style="background:${team.color};"></div><div class="team-name" title="Click to rename">${escapeHtml(team.name)}</div><div class="team-count">${teamTaskCount(team.id)}</div>`;
      head.querySelector('.team-name').addEventListener('click', (e)=>{ e.stopPropagation(); if(isOwner()) renameTeam(team.id); });
      head.addEventListener('click', (e)=>{
        if(e.target.classList.contains('team-name')) return;
        filter = teamActive ? null : {type:'team', id:team.id};
        renderApp();
      });
      block.appendChild(head);

      const wrap = document.createElement('div');
      wrap.className = 'team-members';
      const teamMembers = state.members.filter(m=>m.teamId===team.id && !m.isViewer); // viewers have their own section below — one that also carries a teamId must not be listed twice
      if(teamMembers.length===0){
        const empty = document.createElement('div');
        empty.style.cssText = 'font-size:11px;color:var(--text-dim-on-ink);padding:4px 8px;';
        empty.textContent = 'No members yet';
        wrap.appendChild(empty);
      }
      teamMembers.forEach(m=>{
        const count = state.tasks.filter(t=>t.assignee===m.id).length;
        const active = filter && filter.type==='member' && filter.id===m.id;
        const row = document.createElement('div');
        row.className = 'member-row' + (active?' active':'');
        row.innerHTML = `
          <div class="avatar" style="background:${m.color};">${initials(m.name)}</div>
          ${m.isTeamLead? '<span class="lead-tag">LEAD</span>' : (m.isSenior? '<span class="lead-tag">SR</span>' : '')}
          <div class="member-name">${escapeHtml(m.name)}</div>
          <div class="member-count">${count}</div>
          ${canManageMembers()? `<div class="ed-x" data-id="${m.id}">✎</div><div class="rm-x" data-id="${m.id}">✕</div>`:''}
        `;
        row.addEventListener('click', (e)=>{
          if(e.target.classList.contains('rm-x')){ e.stopPropagation(); removeMember(m.id); return; }
          if(e.target.classList.contains('ed-x')){ e.stopPropagation(); openMemberModal(m.id); return; }
          filter = active ? null : {type:'member', id:m.id};
          renderApp();
        });
        wrap.appendChild(row);
      });
      block.appendChild(wrap);
      list.appendChild(block);
    });

    const viewers = state.members.filter(m=>m.isViewer);
    if(viewers.length>0){
      const block = document.createElement('div');
      block.className = 'team-block';
      const head = document.createElement('div');
      head.className = 'team-head';
      head.innerHTML = `<div class="team-dot" style="background:var(--text-dim-on-ink);"></div><div class="team-name">Viewers</div><div class="team-count">${viewers.length}</div>`;
      block.appendChild(head);
      const wrap = document.createElement('div');
      wrap.className = 'team-members';
      viewers.forEach(m=>{
        const row = document.createElement('div');
        row.className = 'member-row';
        row.innerHTML = `
          <div class="avatar" style="background:${m.color};">${initials(m.name)}</div>
          <span class="lead-tag" style="color:var(--text-dim-on-ink);border-color:var(--text-dim-on-ink);">VIEW</span>
          <div class="member-name">${escapeHtml(m.name)}</div>
          ${canManageMembers()? `<div class="ed-x" data-id="${m.id}">✎</div><div class="rm-x" data-id="${m.id}">✕</div>`:''}
        `;
        row.addEventListener('click', (e)=>{
          if(e.target.classList.contains('rm-x')){ e.stopPropagation(); removeMember(m.id); return; }
          if(e.target.classList.contains('ed-x')){ e.stopPropagation(); openMemberModal(m.id); return; }
        });
        wrap.appendChild(row);
      });
      block.appendChild(wrap);
      list.appendChild(block);
    }
  }

  async function renameTeam(teamId){
    const team = teamById(teamId);
    const name = prompt('Rename team:', team.name);
    if(name && name.trim()){
      try{ await api('PUT', '/api/teams/'+teamId, {name: name.trim()}); await refreshState(); }
      catch(e){ alert(e.message); }
    }
  }

  async function removeMember(id){
    if(!confirm('Remove this team member? Their tasks will become unassigned.')) return;
    try{
      await api('DELETE', '/api/members/'+id);
      if(filter && filter.type==='member' && filter.id===id) filter=null;
      await refreshState();
    }catch(e){ alert(e.message); }
  }

  // ---------- MEMBER MODAL ----------
  // Team leader and senior are mutually exclusive — checking one unchecks
  // the other (a person is at most one tier). No further configuration is
  // needed: the position alone determines their team-wide reach.
  function toggleRoleCheckboxes(changed){
    if(changed==='lead' && document.getElementById('mmLead').checked){
      document.getElementById('mmSenior').checked = false;
    }
    if(changed==='senior' && document.getElementById('mmSenior').checked){
      document.getElementById('mmLead').checked = false;
    }
  }
  function toggleViewerVisibility(){
    const isViewerAccount = document.getElementById('mmViewer').checked;
    document.getElementById('teamField').style.display = isViewerAccount ? 'none' : 'block';
    document.getElementById('mmLeadField').style.display = isViewerAccount ? 'none' : 'block';
    document.getElementById('mmSeniorField').style.display = isViewerAccount ? 'none' : 'block';
    if(isViewerAccount){
      document.getElementById('mmLead').checked = false;
      document.getElementById('mmSenior').checked = false;
    }
  }
  document.getElementById('mmLead').addEventListener('change', ()=>toggleRoleCheckboxes('lead'));
  document.getElementById('mmSenior').addEventListener('change', ()=>toggleRoleCheckboxes('senior'));
  document.getElementById('mmViewer').addEventListener('change', toggleViewerVisibility);

  function openMemberModal(memberId){
    modalOpenFlag = true;
    const form = document.getElementById('memberForm');
    form.reset();
    document.getElementById('mmId').value = memberId || '';
    const teamSel = document.getElementById('mmTeam');
    teamSel.innerHTML = state.teams.map(t=>`<option value="${t.id}">${escapeHtml(t.name)}</option>`).join('');
    if(memberId){
      const m = memberById(memberId);
      document.getElementById('memberModalTitle').textContent = 'Edit team member';
      document.getElementById('saveMemberBtn').textContent = 'Save changes';
      document.getElementById('deleteMemberBtn').style.display='inline';
      document.getElementById('mmName').value = m.name;
      document.getElementById('mmUsername').value = m.username;
      document.getElementById('mmPassword').value = '';
      document.getElementById('mmEmail').value = m.email || '';
      teamSel.value = m.teamId;
      document.getElementById('mmLead').checked = !!m.isTeamLead;
      document.getElementById('mmSenior').checked = !!m.isSenior;
      document.getElementById('mmViewer').checked = !!m.isViewer;
    } else {
      document.getElementById('memberModalTitle').textContent = 'Add team member';
      document.getElementById('saveMemberBtn').textContent = 'Add member';
      document.getElementById('deleteMemberBtn').style.display='none';
      document.getElementById('mmLead').checked = false;
      document.getElementById('mmSenior').checked = false;
      document.getElementById('mmViewer').checked = false;
    }
    toggleViewerVisibility();
    document.getElementById('memberModalOverlay').classList.add('open');
  }
  function closeMemberModal(){ document.getElementById('memberModalOverlay').classList.remove('open'); modalOpenFlag = false; }
  document.getElementById('cancelMemberModalBtn').addEventListener('click', closeMemberModal);
  document.getElementById('memberModalOverlay').addEventListener('click', (e)=>{ if(e.target.id==='memberModalOverlay') closeMemberModal(); });

  document.getElementById('memberForm').addEventListener('submit', async (e)=>{
    e.preventDefault();
    const id = document.getElementById('mmId').value;
    const name = document.getElementById('mmName').value.trim();
    const username = document.getElementById('mmUsername').value.trim();
    const password = document.getElementById('mmPassword').value;
    const isTeamLead = document.getElementById('mmLead').checked;
    const isSeniorAccount = document.getElementById('mmSenior').checked;
    const isViewerAccount = document.getElementById('mmViewer').checked;
    // The team dropdown is hidden for a viewer but still holds its default (the first team) — sending that
    // would file the viewer under a team as well as under "Viewers".
    const teamId = isViewerAccount ? '' : document.getElementById('mmTeam').value;
    const email = document.getElementById('mmEmail').value.trim();
    if(!name || !username) return;
    if(!id && !password){ alert('Set a password for the new member.'); return; }
    try{
      if(id){
        await api('PUT', '/api/members/'+id, {name, username, password, teamId, isTeamLead, isSenior: isSeniorAccount, isViewer: isViewerAccount, email});
      } else {
        await api('POST', '/api/members', {name, username, password, teamId, isTeamLead, isSenior: isSeniorAccount, isViewer: isViewerAccount, email});
      }
      closeMemberModal();
      await refreshState();
    }catch(e){ alert(e.message); }
  });
  document.getElementById('deleteMemberBtn').addEventListener('click', ()=>{
    const id = document.getElementById('mmId').value;
    closeMemberModal();
    if(id) removeMember(id);
  });

  // ---------- BOARD ----------
  // ---------- DONE COLUMN MONTH FILTER ----------
  // Only the Done column gets decluttered by this — To Do/In Progress/
  // Submitted always show everything (that's active work, not backlog).
  // Filters by completedAt (a single fixed date the task actually closed
  // on), never by startDate/endDate, so a task spanning a month boundary
  // is never ambiguous about which month it belongs to.
  let doneMonthFilter = 'auto'; // 'auto' = always the real current month (recomputed live, never stale), a specific 'YYYY-MM', or 'all'
  let dueTodayFilter = false; // when on, narrows the board to open tasks whose end date is today
  function currentMonthStr(){
    const d = new Date();
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0');
  }
  function formatMonthLabel(m){
    const [y,mo] = m.split('-').map(Number);
    return new Date(y, mo-1, 1).toLocaleDateString([], {month:'long', year:'numeric'});
  }
  // The month actually applied to the Done column right now — resolves
  // 'auto' to whatever today's real month is, computed fresh every call
  // rather than cached, so a task completed after midnight on the 1st (or
  // just after the browser tab has been open a while) shows up immediately
  // without needing a page reload.
  function effectiveDoneMonth(){
    return doneMonthFilter==='auto' ? currentMonthStr() : doneMonthFilter;
  }
  function populateDoneMonthFilter(){
    const doneTasks = (state.tasks||[]).filter(t=>t.status==='done' && t.completedAt);
    const months = new Set(doneTasks.map(t=>t.completedAt.slice(0,7)));
    const current = currentMonthStr();
    months.add(current);
    const sorted = Array.from(months).sort().reverse();
    const sel = document.getElementById('doneMonthFilter');
    sel.innerHTML = `<option value="auto">This month (${formatMonthLabel(current)})</option>` +
      sorted.filter(m=>m!==current).map(m=>`<option value="${m}">${formatMonthLabel(m)}</option>`).join('') +
      `<option value="all">All time</option>`;
    sel.value = doneMonthFilter;
    document.getElementById('doneShowAllBtn').style.display = doneMonthFilter==='all' ? 'none' : 'inline-block';
  }
  document.getElementById('doneMonthFilter').addEventListener('change', (e)=>{
    doneMonthFilter = e.target.value;
    document.getElementById('doneShowAllBtn').style.display = doneMonthFilter==='all' ? 'none' : 'inline-block';
    renderBoard();
  });
  document.getElementById('doneShowAllBtn').addEventListener('click', ()=>{
    doneMonthFilter = 'all';
    document.getElementById('doneMonthFilter').value = 'all';
    document.getElementById('doneShowAllBtn').style.display = 'none';
    renderBoard();
  });

  // Shows how many open tasks are due today right on the button (updates
  // every render, independent of whether the filter itself is on), so it's
  // useful as an at-a-glance count even before anyone clicks it.
  function updateDueTodayBtn(){
    const btn = document.getElementById('dueTodayBtn');
    btn.style.display = 'inline-block';
    const today = todayStr();
    const count = state.tasks.filter(t=> t.status!=='done' && t.endDate===today).length;
    btn.textContent = `📅 Due Today${count>0?` (${count})`:''}`;
    btn.classList.toggle('primary', dueTodayFilter);
  }
  document.getElementById('dueTodayBtn').addEventListener('click', ()=>{
    dueTodayFilter = !dueTodayFilter;
    updateDueTodayBtn();
    renderBoard();
  });

  function visibleTasks(){
    const q = document.getElementById('searchBox').value.trim().toLowerCase();
    let base = state.tasks;
    if(isLeaderLike() && filter){
      base = base.filter(t=>{
        if(filter.type==='member') return t.assignee===filter.id;
        if(filter.type==='team'){ const mem=memberById(t.assignee); return mem && mem.teamId===filter.id; }
        return true;
      });
    }
    if(q){
      base = base.filter(t=>{
        const assigneeName = (memberById(t.assignee)||{}).name || '';
        const checklistText = Array.isArray(t.checklist) ? t.checklist.map(c=>c.text).join(' ') : '';
        const haystack = [t.title, t.description, t.zone, t.project, t.building, t.taskType, t.taskItem, t.revisionNo, assigneeName, checklistText]
          .filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(q);
      });
    }
    if(dueTodayFilter){
      const today = todayStr();
      base = base.filter(t=> t.status!=='done' && t.endDate===today);
    }
    return base;
  }

  let lastBoardSignature = null;
  function boardSignature(tasks){
    // Captures everything that affects what renderBoard() draws. If this
    // comes out identical to last time, the DOM is left completely alone —
    // rebuilding it on every poll was what caused the comment thread (and
    // its focused input) to visibly blink and lose whatever was being typed.
    const taskPart = tasks.map(t=> [
      t.id, t.status, t.assignee, t.startDate, t.endDate, t.completedAt,
      JSON.stringify(t.checklist||[]),
      taskCommentsCache[t.id] ? taskCommentsCache[t.id].length : 'u'
    ].join(':')).join('|');
    return JSON.stringify({
      taskPart,
      expChk: Array.from(expandedChecklists).sort(),
      expCom: Array.from(expandedComments).sort(),
      doneMonth: doneMonthFilter,
      dueToday: dueTodayFilter,
      search: document.getElementById('searchBox').value,
      filter
    });
  }
  function renderBoard(){
    const tasks = visibleTasks();
    const sig = boardSignature(tasks);
    if(sig === lastBoardSignature) return; // nothing relevant changed — don't touch the DOM
    lastBoardSignature = sig;
    const board = document.getElementById('board');
    board.innerHTML = '';
    COLUMNS.forEach((col, colIdx)=>{
      let colBase = tasks.filter(t=>t.status===col.key);
      if(col.key==='done' && doneMonthFilter!=='all'){
        const month = effectiveDoneMonth();
        colBase = colBase.filter(t=> (t.completedAt||'').slice(0,7)===month);
      }
      const colTasks = colBase.sort((a,b)=>{
        const aEnd = a.endDate || '9999-99-99';
        const bEnd = b.endDate || '9999-99-99';
        return aEnd < bEnd ? -1 : aEnd > bEnd ? 1 : 0;
      });
      const column = document.createElement('div');
      column.className = 'column';
      const lockNote = col.key==='submitted' ? '<div class="lock-note">Approval: leaders only</div>' : '';
      column.innerHTML = `
        <div class="col-accent" style="background:${col.accent};"></div>
        <div class="column-head"><h2>${col.label}</h2>${lockNote}<div class="col-count">${colTasks.length}</div></div>
        <div class="cards" data-status="${col.key}"></div>
      `;
      const cardsEl = column.querySelector('.cards');
      if(colTasks.length===0){
        const empty=document.createElement('div'); empty.className='empty-col';
        empty.textContent = (col.key==='done' && doneMonthFilter!=='all') ? 'Nothing completed this month' : 'Nothing here yet';
        cardsEl.appendChild(empty);
      } else {
        colTasks.forEach(t=> cardsEl.appendChild(renderTicket(t, colIdx)));
      }
      cardsEl.addEventListener('dragover',(e)=>{ e.preventDefault(); cardsEl.classList.add('drag-over'); });
      cardsEl.addEventListener('dragleave',()=> cardsEl.classList.remove('drag-over'));
      cardsEl.addEventListener('drop', async (e)=>{
        e.preventDefault(); cardsEl.classList.remove('drag-over');
        const id = e.dataTransfer.getData('text/plain');
        await moveTask(id, col.key);
      });
      board.appendChild(column);
    });
  }

  let expandedChecklists = new Set(); // ticket ids currently showing their checklist detail
  let expandedComments = new Set();   // ticket ids currently showing their comment thread
  let taskCommentsCache = {};         // taskId -> [{...}] — loaded lazily, only when a thread is opened

  function renderTicket(t, colIdx){
    const el = document.createElement('div');
    el.className = 'ticket';
    el.draggable = canManageThisTask(t) || (session && t.assignee===session.id);
    el.dataset.id = t.id;
    const member = memberById(t.assignee);
    const overdue = t.endDate && t.endDate < todayStr() && t.status!=='done';
    let dots=''; for(let i=0;i<COLUMNS.length;i++){ dots += `<span class="${i<=colIdx?'done':''}"></span>`; }

    const checklist = Array.isArray(t.checklist) ? t.checklist : [];
    const checklistDoneCount = checklist.filter(c=>c.done).length;
    const checklistComplete = checklist.length===0 || checklistDoneCount===checklist.length;
    // Moving In Progress -> Submitted is blocked (server-enforced too) until
    // every checklist item is checked off.
    const blockedByChecklist = colIdx===1 && !checklistComplete;
    const canFwd = colIdx<COLUMNS.length-1 && canAdvance(t, colIdx) && !blockedByChecklist;
    const canBack = colIdx>0 && canManageThisTask(t);
    const canEdit = canAssignThisTask(t);
    const canToggleChecklist = (session && t.assignee===session.id) || canEdit;
    const expanded = expandedChecklists.has(t.id);
    const commentsExpanded = expandedComments.has(t.id);
    const cachedComments = taskCommentsCache[t.id];

    const checklistHtml = checklist.length===0 ? '' : `
      <div class="ticket-checklist-toggle ${checklistComplete?'complete':''}" data-act="toggle-checklist">
        <span class="cl-progress-bar"><span class="cl-progress-fill" style="width:${Math.round((checklistDoneCount/checklist.length)*100)}%;"></span></span>
        <span>${checklistDoneCount}/${checklist.length} checklist ${expanded?'▲':'▼'}</span>
      </div>
      ${expanded ? `
        <div class="ticket-checklist-list">
          ${canToggleChecklist ? `<button type="button" class="tk-btn back cl-check-all-btn" style="margin-bottom:6px;">${checklistComplete?'Uncheck all':'✓ Check all'}</button>` : ''}
          ${checklist.map(c=>`
            <label class="ticket-checklist-item ${c.done?'done':''}">
              <input type="checkbox" class="cl-toggle" data-item="${c.id}" ${c.done?'checked':''} ${canToggleChecklist?'':'disabled'}>
              <span>${escapeHtml(c.text)}</span>
            </label>
          `).join('')}
        </div>
      ` : ''}
    `;

    const commentsHtml = `
      <div class="ticket-comments-toggle" data-act="toggle-comments">
        <span>💬 Comments${cachedComments? ` (${cachedComments.length})` : ''} ${commentsExpanded?'▲':'▼'}</span>
      </div>
      ${commentsExpanded ? `
        <div class="ticket-comments-list" data-comments-list>
          ${cachedComments===undefined ? '<div class="notif-empty">Loading…</div>' : renderCommentsListHtml(cachedComments)}
        </div>
        ${isViewer() ? '' : `
          <div class="ticket-comment-input-row">
            <input type="text" class="ticket-comment-input" placeholder="Write a comment…" maxlength="1000">
            <button type="button" class="tk-btn back ticket-comment-send" style="max-width:50px;flex:0 0 50px;">Send</button>
          </div>
        `}
      ` : ''}
    `;

    el.innerHTML = `
      <div class="ticket-stub">
        <div class="ticket-num" title="Assigned by">${escapeHtml(t.assignedBy || '—')}</div>
      </div>
      <div class="ticket-body">
        ${t.taskType ? `<div class="ticket-location">${escapeHtml(t.zone||'')} · ${escapeHtml(t.project||'')}${t.building?' · '+escapeHtml(t.building):''}</div>` : ''}
        <div class="ticket-title">${escapeHtml(t.taskType || t.title)}</div>
        ${t.description? `<div class="ticket-desc">${escapeHtml(t.description)}</div>`:''}
        <div class="ticket-meta">
          <div class="ticket-assignee">${member? `<div class="avatar" style="width:18px;height:18px;font-size:8px;background:${member.color};">${initials(member.name)}</div><span>${escapeHtml(member.name)}</span>`:'<span style="color:var(--text-dim-on-paper);">Unassigned</span>'}</div>
          <div class="ticket-due ${overdue?'overdue':''}">${overdue?'⚠ ':''}${colIdx===3 ? (t.completedAt? 'Completed '+fmtDate(t.completedAt)+completionBadgeHtml(t) : 'Completed date unknown') : (t.startDate && t.endDate ? fmtDate(t.startDate)+' → '+fmtDate(t.endDate) : 'No dates set')}</div>
        </div>
        ${checklistHtml}
        ${commentsHtml}
        <div class="lifecycle">${dots}</div>
        ${overdue && colIdx!==3 && isLeader() && canManageThisTask(t) ? `
          <button type="button" class="tk-btn back" data-act="reschedule" style="width:100%;margin-top:6px;border-color:var(--rust);color:var(--rust);">↻ Reschedule remaining</button>
        ` : ''}
        <div class="ticket-actions">
          ${colIdx>0? `<button class="tk-btn back" data-act="back" ${canBack?'':'disabled'}>◂ Back</button>`:''}
          ${colIdx<COLUMNS.length-1? `<button class="tk-btn" data-act="forward" ${canFwd?'':'disabled'} title="${blockedByChecklist?'Check off every checklist item first':''}">${nextActionLabel(colIdx)}</button>`:''}
          ${canEdit? `<button class="tk-btn back" data-act="edit" style="max-width:34px;flex:0 0 34px;">✎</button>`:''}
          ${canEdit? `<button class="tk-btn back" data-act="duplicate" style="max-width:34px;flex:0 0 34px;">⧉</button>`:''}
        </div>
      </div>
    `;
    el.addEventListener('dragstart',(e)=>{ e.dataTransfer.setData('text/plain', t.id); setTimeout(()=>el.classList.add('dragging'),0); });
    el.addEventListener('dragend',()=> el.classList.remove('dragging'));
    el.querySelectorAll('[data-act]').forEach(btn=>{
      btn.addEventListener('click', async (e)=>{
        e.stopPropagation();
        const act = btn.dataset.act;
        if(act==='forward' && canFwd) await moveTask(t.id, COLUMNS[colIdx+1].key);
        else if(act==='forward' && blockedByChecklist) alert('Check off every checklist item before submitting this for review.');
        else if(act==='back' && canBack) await moveTask(t.id, COLUMNS[colIdx-1].key);
        else if(act==='edit') openTaskModal(t.id);
        else if(act==='duplicate') openDuplicateModal(t.id);
        else if(act==='toggle-checklist'){
          if(expandedChecklists.has(t.id)) expandedChecklists.delete(t.id); else expandedChecklists.add(t.id);
          renderBoard();
        }
        else if(act==='toggle-comments'){
          if(expandedComments.has(t.id)) expandedComments.delete(t.id);
          else {
            expandedComments.add(t.id);
            if(taskCommentsCache[t.id]===undefined) loadTaskComments(t.id);
          }
          renderBoard();
        }
        else if(act==='reschedule'){
          if(!confirm(`Push "${t.title}" and everything queued after it for ${member?member.name:'this engineer'} forward to catch up to today?`)) return;
          btn.disabled = true;
          try{
            const result = await api('POST', `/api/tasks/${t.id}/reschedule-remaining`, {});
            await refreshState();
            alert(`Rescheduled — pushed forward ${result.shiftedBy} working day${result.shiftedBy===1?'':'s'}.`);
          }catch(e){ alert(e.message); }
          finally{ btn.disabled = false; }
        }
      });
    });
    el.querySelectorAll('.cl-toggle').forEach(cb=>{
      cb.addEventListener('click', e=>e.stopPropagation());
      cb.addEventListener('change', async ()=>{
        try{
          const updatedTask = await api('POST', `/api/tasks/${t.id}/checklist/${cb.dataset.item}/toggle`, {});
          // Patch the task in place instead of re-fetching the whole board
          // from Google Sheets — refreshState() here was firing a burst of
          // Sheets API reads on every single checkbox click, which was
          // enough to trip the "reads per minute" quota when checking off
          // several items back to back.
          ['tasks','dashboardTasks'].forEach(key=>{
            const idx = state[key].findIndex(x=>x.id===updatedTask.id);
            if(idx>-1) state[key][idx] = updatedTask;
          });
          renderApp();
        }catch(e){ alert(e.message); cb.checked = !cb.checked; }
      });
    });
    const checkAllBtn = el.querySelector('.cl-check-all-btn');
    if(checkAllBtn){
      checkAllBtn.addEventListener('click', async (e)=>{
        e.stopPropagation();
        checkAllBtn.disabled = true;
        try{
          const updatedTask = await api('POST', `/api/tasks/${t.id}/checklist/check-all`, {});
          ['tasks','dashboardTasks'].forEach(key=>{
            const idx = state[key].findIndex(x=>x.id===updatedTask.id);
            if(idx>-1) state[key][idx] = updatedTask;
          });
          renderApp();
        }catch(e){ alert(e.message); checkAllBtn.disabled = false; }
      });
    }
    const commentInput = el.querySelector('.ticket-comment-input');
    const commentSendBtn = el.querySelector('.ticket-comment-send');
    if(commentInput) commentInput.addEventListener('click', e=>e.stopPropagation());
    if(commentSendBtn){
      commentSendBtn.addEventListener('click', async (e)=>{
        e.stopPropagation();
        const text = commentInput.value.trim();
        if(!text) return;
        commentSendBtn.disabled = true;
        try{
          await api('POST', `/api/tasks/${t.id}/comments`, {text});
          await loadTaskComments(t.id);
          renderBoard();
        }catch(e){ alert(e.message); }
        finally{ if(commentSendBtn) commentSendBtn.disabled = false; }
      });
      commentInput.addEventListener('keydown', (e)=>{
        e.stopPropagation();
        if(e.key==='Enter'){ e.preventDefault(); commentSendBtn.click(); }
      });
    }
    return el;
  }

  function renderCommentsListHtml(comments){
    if(!comments || comments.length===0) return '<div class="notif-empty">No comments yet.</div>';
    return comments.map(c=>`
      <div class="ticket-comment-row">
        <div class="ticket-comment-author">${escapeHtml(c.authorName||'Someone')}</div>
        <div class="ticket-comment-text">${escapeHtml(c.text)}</div>
        <div class="ticket-comment-time">${fmtDateTime(c.createdAt)}</div>
      </div>
    `).join('');
  }
  async function loadTaskComments(taskId){
    try{
      const data = await api('GET', `/api/tasks/${taskId}/comments`);
      taskCommentsCache[taskId] = data.comments || [];
      renderBoard();
    }catch(e){
      taskCommentsCache[taskId] = [];
    }
  }

  function nextActionLabel(colIdx){ return (['Start ▸','Submit ▸','Approve ▸'])[colIdx] || 'Next ▸'; }

  // On-time/Late is a purely visual comparison of completedAt vs the task's
  // planned endDate — it has no connection to the productivity formula
  // (taskProductivityWeight only ever looks at revision/type/drawings), so
  // a late delivery is never penalized in anyone's productivity numbers.
  function completionBadgeHtml(t){
    if(!t.completedAt || !t.endDate) return '';
    const onTime = t.completedAt <= t.endDate;
    return ` <span class="completion-badge ${onTime?'on-time':'late'}">${onTime?'On time':'Late'}</span>`;
  }

  // Asked when a task is approved after its due date, because the approval itself may be
  // what's late. Resolves true (late), false (on time) or null (cancelled).
  function askIfLate(t){
    // Same rule as the server's submittedOn: re-opening a Done task is not a hand-in.
    let handedIn = '';
    if(t.status==='submitted') (t.history||[]).forEach((h, i, all)=>{
      if(h.status==='submitted' && !(i>0 && all[i-1].status==='done')) handedIn = h.at;
    });
    const member = memberById(t.assignee);
    const overlay = document.getElementById('lateModalOverlay');
    document.getElementById('lateModalTask').textContent = t.title + (member ? ' — ' + member.name : '');
    document.getElementById('lateModalDates').textContent = `Due ${fmtDate(t.endDate)} · ${handedIn ? 'Submitted ' + fmtDate(handedIn) : 'Not submitted in Click'} · Approving ${fmtDate(todayStr())}`;
    return new Promise(resolve=>{
      const answer = late => { overlay.classList.remove('open'); modalOpenFlag=false; resolve(late); };
      document.getElementById('lateNoBtn').onclick = ()=> answer(false);
      document.getElementById('lateYesBtn').onclick = ()=> answer(true);
      document.getElementById('lateCancelBtn').onclick = ()=> answer(null);
      overlay.onclick = e=>{ if(e.target===overlay) answer(null); };
      modalOpenFlag = true;
      overlay.classList.add('open');
    });
  }

  async function moveTask(id, newStatus){
    const t = state.tasks.find(x=>x.id===id);
    const prevStatus = t ? t.status : null;
    const title = t ? t.title : 'task';
    const body = {status:newStatus};
    if(t && newStatus==='done' && prevStatus!=='done' && t.endDate && todayStr() > t.endDate && canManageThisTask(t)){
      const late = await askIfLate(t);
      if(late===null) return;
      body.late = late;
    }
    // Undoing a move out of Done keeps the on-time / late answer it had.
    const undoBody = {status:prevStatus};
    if(prevStatus==='done' && t.completedAt && t.endDate) undoBody.late = t.completedAt > t.endDate;
    try{
      await api('POST', `/api/tasks/${id}/move`, body);
      if(prevStatus && prevStatus!==newStatus){
        const colLabel = (COLUMNS.find(c=>c.key===prevStatus)||{}).label || prevStatus;
        pushUndo(`Moved "${title}" back to ${colLabel}`, async ()=>{
          await api('POST', `/api/tasks/${id}/move`, undoBody);
        });
      }
      await refreshState();
    }catch(e){ alert(e.message); }
  }

  // ---------- TASK MODAL ----------
  // Friday/Saturday are non-working days: the server is the source of truth
  // (it rejects these too), but checking here gives immediate feedback
  // instead of a round-trip error after hitting Save.
  function checkDateFieldsLive(){
    const auto = document.getElementById('fAutoSchedule').checked;
    const startEl = document.getElementById('fStartDate');
    const endEl = document.getElementById('fEndDate');
    const errEl = document.getElementById('dateFieldError');
    startEl.classList.remove('date-invalid');
    endEl.classList.remove('date-invalid');
    if(auto){ errEl.classList.remove('show'); return true; }
    let bad = false;
    if(isWeekendIso(startEl.value)){ startEl.classList.add('date-invalid'); bad = true; }
    if(isWeekendIso(endEl.value)){ endEl.classList.add('date-invalid'); bad = true; }
    errEl.classList.toggle('show', bad);
    return !bad;
  }
  function validateManualDates(){
    const auto = document.getElementById('fAutoSchedule').checked;
    if(auto) return true;
    const ok = checkDateFieldsLive();
    if(!ok){ document.getElementById('dateFieldError').classList.add('show'); }
    return ok;
  }
  document.getElementById('fStartDate').addEventListener('change', checkDateFieldsLive);
  document.getElementById('fEndDate').addEventListener('change', checkDateFieldsLive);

  function toggleAutoScheduleFields(){
    const auto = document.getElementById('fAutoSchedule').checked;
    document.getElementById('manualDatesFields').style.display = auto ? 'none' : 'block';
    document.getElementById('autoScheduleFields').style.display = auto ? 'block' : 'none';
  }
  document.getElementById('fAutoSchedule').addEventListener('change', toggleAutoScheduleFields);

  function populateInsertAfterOptions(assigneeId){
    const sel = document.getElementById('fInsertAfter');
    const queue = state.tasks
      .filter(t=>t.assignee===assigneeId && t.startDate && t.endDate)
      .sort((a,b)=>(a.sequence||0)-(b.sequence||0));
    sel.innerHTML = '<option value="">At the beginning of their queue</option>' +
      queue.map(t=>`<option value="${t.id}">After "${escapeHtml(t.title)}" (${fmtDate(t.endDate)})</option>`).join('');
  }
  document.getElementById('fAssignee').addEventListener('change', (e)=> populateInsertAfterOptions(e.target.value));

  function fillAssigneeOptions(selected){
    const sel = document.getElementById('fAssignee');
    let html = isOwner() ? '<option value="">Unassigned</option>' : '';
    state.teams.forEach(team=>{
      const members = assignableEngineers().filter(m=>m.teamId===team.id);
      if(members.length===0) return;
      html += `<optgroup label="${escapeHtml(team.name)}">` + members.map(m=>`<option value="${m.id}">${escapeHtml(m.name)}</option>`).join('') + '</optgroup>';
    });
    if(!html) html = '<option value="">No one you can assign to yet</option>';
    sel.innerHTML = html;
    sel.value = selected || '';
  }

  // Who this person is allowed to hand a task to — mirrors canAssignTo on
  // the server exactly (see canAssignToMember above), always excluding
  // viewer accounts (they never do task work).
  function assignableEngineers(){
    const pool = state.members.filter(m=>!m.isViewer);
    if(isOwner()) return pool;
    if(isTeamLead()) return pool.filter(m=> m.id===session.id || !m.isTeamLead);
    if(isSenior()) return pool.filter(m=> m.id===session.id || (!m.isTeamLead && !m.isSenior));
    return [];
  }

  function openDuplicateModal(taskId){
    modalOpenFlag = true;
    document.getElementById('dupTaskId').value = taskId;
    document.getElementById('dupSame').checked = true;
    document.getElementById('dupAllowOverlap').checked = true;
    const listEl = document.getElementById('dupEngineerList');
    const engineers = assignableEngineers();
    listEl.innerHTML = engineers.length ? engineers.map(m=>`
      <label style="display:flex;align-items:center;gap:8px;padding:4px 0;font-size:13px;">
        <input type="checkbox" class="dup-eng-checkbox" value="${m.id}"> ${escapeHtml(m.name)}
      </label>
    `).join('') : '<div style="font-size:12.5px;color:var(--text-dim-on-paper);">No one available to assign to.</div>';
    listEl.style.display = 'none';
    document.getElementById('duplicateModalOverlay').classList.add('open');
  }
  function closeDuplicateModal(){
    document.getElementById('duplicateModalOverlay').classList.remove('open');
    modalOpenFlag = false;
  }
  document.getElementById('dupSame').addEventListener('change', ()=>{
    document.getElementById('dupEngineerList').style.display='none';
    document.getElementById('dupAllowOverlap').checked = true; // duplicating to the same person always overlaps the original
  });
  document.getElementById('dupSelected').addEventListener('change', ()=>{
    document.getElementById('dupEngineerList').style.display='block';
    document.getElementById('dupAllowOverlap').checked = false;
  });
  document.getElementById('cancelDuplicateBtn').addEventListener('click', closeDuplicateModal);
  document.getElementById('duplicateModalOverlay').addEventListener('click', (e)=>{ if(e.target.id==='duplicateModalOverlay') closeDuplicateModal(); });

  document.getElementById('confirmDuplicateBtn').addEventListener('click', async ()=>{
    const taskId = document.getElementById('dupTaskId').value;
    let assignees = [];
    if(document.getElementById('dupSelected').checked){
      assignees = Array.from(document.querySelectorAll('.dup-eng-checkbox:checked')).map(cb=>cb.value);
      if(assignees.length===0){ alert('Select at least one engineer.'); return; }
    }
    try{
      const created = await api('POST', `/api/tasks/${taskId}/duplicate`, {
        assignees,
        allowOverlap: document.getElementById('dupAllowOverlap').checked
      });
      if(Array.isArray(created) && created.length){
        const label = created.length===1 ? `Duplicated "${created[0].title}"` : `Duplicated to ${created.length} tasks`;
        pushUndo(label, async ()=>{
          for(const t of created) await api('DELETE', '/api/tasks/'+t.id);
        });
      }
      closeDuplicateModal();
      await refreshState();
    }catch(e){ alert(e.message); }
  });

  // ---------- TASK CATEGORIZATION (Zone / Project / Building / Task title) ----------
  // The zone→project cascade and the task-type list come from the server
  // (state.taxonomy) rather than being duplicated here, so there's one place
  // to update if the list of zones/projects ever changes.
  let taxonomyPopulated = false;
  function populateTaxonomyOptions(){
    if(taxonomyPopulated || !state.taxonomy) return;
    const zoneSel = document.getElementById('fZone');
    Object.keys(state.taxonomy.zoneProjects).forEach(zone=>{
      const opt = document.createElement('option'); opt.value = zone; opt.textContent = zone;
      zoneSel.appendChild(opt);
    });
    const typeSel = document.getElementById('fTaskType');
    state.taxonomy.taskTypes.forEach(tt=>{
      const opt = document.createElement('option'); opt.value = tt; opt.textContent = tt;
      typeSel.appendChild(opt);
    });
    const revSel = document.getElementById('fRevisionNo');
    (state.taxonomy.revisionNumbers || []).forEach(rv=>{
      const opt = document.createElement('option'); opt.value = rv; opt.textContent = rv;
      revSel.appendChild(opt);
    });
    taxonomyPopulated = true;
  }
  function populateProjectOptions(zone, selectedProject){
    const projectSel = document.getElementById('fProject');
    projectSel.innerHTML = '';
    const projects = (state.taxonomy && state.taxonomy.zoneProjects[zone]) || [];
    if(!zone || projects.length===0){
      projectSel.innerHTML = '<option value="">Select a zone first…</option>';
      projectSel.disabled = true;
      return;
    }
    projectSel.disabled = false;
    projectSel.innerHTML = '<option value="">Select a project…</option>' +
      projects.map(p=>`<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
    if(selectedProject && projects.includes(selectedProject)) projectSel.value = selectedProject;
  }
  document.getElementById('fZone').addEventListener('change', (e)=>{
    populateProjectOptions(e.target.value, '');
  });
  ['fZone','fProject','fTaskType'].forEach(id=>{
    document.getElementById(id).addEventListener('change', checkTaskFieldsLive);
  });

  function checkTaskFieldsLive(){
    const zone = document.getElementById('fZone').value;
    const project = document.getElementById('fProject').value;
    const taskType = document.getElementById('fTaskType').value;
    const ok = !!(zone && project && taskType);
    document.getElementById('taskFieldsError').classList.toggle('show', false);
    return ok;
  }

  function openTaskModal(taskId){
    if(!canCreateTasks()) return;
    modalOpenFlag = true;
    populateTaxonomyOptions();
    const form = document.getElementById('taskForm');
    form.reset();
    document.getElementById('taskId').value = taskId || '';
    if(taskId){
      const t = state.tasks.find(x=>x.id===taskId);
      document.getElementById('modalTitle').textContent='Edit task';
      document.getElementById('saveTaskBtn').textContent='Save changes';
      document.getElementById('deleteTaskBtn').style.display='inline';
      document.getElementById('fZone').value = t.zone || '';
      populateProjectOptions(t.zone || '', t.project || '');
      document.getElementById('fBuilding').value = t.building || '';
      document.getElementById('fTaskType').value = t.taskType || '';
      document.getElementById('fNumDrawings').value = t.numDrawings || '';
      document.getElementById('fRevisionNo').value = t.revisionNo || '';
      document.getElementById('fSheetFormat').value = t.sheetFormat || '';
      document.getElementById('fDesc').value=t.description||'';
      fillAssigneeOptions(t.assignee);
      document.getElementById('fStartDate').value=t.startDate||'';
      document.getElementById('fEndDate').value=t.endDate||'';
      document.getElementById('fAllowOverlap').checked=false;
      document.getElementById('fAutoSchedule').checked=false;
      // Auto-schedule only applies when creating a brand new task.
      document.getElementById('autoScheduleField').style.display='none';
      updateTaskItemField();
      document.getElementById('fTaskItem').value = t.taskItem || '';
      renderChecklistPreview(Array.isArray(t.checklist) ? t.checklist : []);
    } else {
      document.getElementById('modalTitle').textContent='Assign a new task';
      document.getElementById('saveTaskBtn').textContent='Assign task';
      document.getElementById('deleteTaskBtn').style.display='none';
      document.getElementById('fZone').value = '';
      populateProjectOptions('', '');
      document.getElementById('fBuilding').value = '';
      document.getElementById('fTaskType').value = '';
      document.getElementById('fNumDrawings').value = '';
      document.getElementById('fRevisionNo').value = '';
      document.getElementById('fSheetFormat').value = '';
      fillAssigneeOptions('');
      document.getElementById('fStartDate').value='';
      document.getElementById('fEndDate').value='';
      document.getElementById('fAllowOverlap').checked=false;
      document.getElementById('fAutoSchedule').checked=false;
      document.getElementById('autoScheduleField').style.display='block';
      populateInsertAfterOptions(document.getElementById('fAssignee').value);
      updateTaskItemField();
    }
    toggleAutoScheduleFields();
    document.getElementById('taskFieldsError').classList.remove('show');
    document.getElementById('dateFieldError').classList.remove('show');
    document.getElementById('fStartDate').classList.remove('date-invalid');
    document.getElementById('fEndDate').classList.remove('date-invalid');
    document.getElementById('modalOverlay').classList.add('open');
  }
  function closeTaskModal(){ document.getElementById('modalOverlay').classList.remove('open'); modalOpenFlag=false; }

  // ---------- TASK ITEM + CHECKLIST PREVIEW (100% template-driven) ----------
  // Nobody types a checklist by hand — picking a Task Item snapshots
  // whatever's currently in that item's template (owner-managed via the
  // ChecklistTemplates sheet tab). The Task Item field only appears at all
  // when the selected Task Title has at least one item defined.
  function availableTaskItems(taskType){
    const templates = (state.taxonomy && state.taxonomy.checklistTemplates) || {};
    return templates[taskType] ? Object.keys(templates[taskType]) : [];
  }
  function updateTaskItemField(){
    const taskType = document.getElementById('fTaskType').value;
    const items = availableTaskItems(taskType);
    const itemField = document.getElementById('taskItemField');
    const previewField = document.getElementById('checklistPreviewField');
    const sel = document.getElementById('fTaskItem');
    if(items.length===0){
      itemField.style.display='none';
      previewField.style.display='none';
      sel.innerHTML = '<option value="">Select an item…</option>';
      sel.value = '';
      return;
    }
    itemField.style.display='block';
    previewField.style.display='block';
    sel.innerHTML = '<option value="">Select an item…</option>' + items.map(i=>`<option value="${escapeHtml(i)}">${escapeHtml(i)}</option>`).join('');
    sel.value = '';
    renderChecklistPreview([]);
  }
  function renderChecklistPreview(items){
    const wrap = document.getElementById('checklistPreview');
    if(!items || items.length===0){
      wrap.innerHTML = '<div style="font-size:11.5px;color:var(--text-dim-on-paper);">No checklist yet — pick a Task Item above.</div>';
      return;
    }
    wrap.innerHTML = items.map(it=>`
      <div class="checklist-preview-row ${it.done?'done':''}">
        <span class="cl-mark">${it.done?'✓':'○'}</span><span>${escapeHtml(it.text)}</span>
      </div>
    `).join('');
  }
  document.getElementById('fTaskType').addEventListener('change', updateTaskItemField);
  document.getElementById('fTaskItem').addEventListener('change', ()=>{
    const taskType = document.getElementById('fTaskType').value;
    const item = document.getElementById('fTaskItem').value;
    const templates = (state.taxonomy && state.taxonomy.checklistTemplates) || {};
    const texts = (templates[taskType] && templates[taskType][item]) || [];
    renderChecklistPreview(texts.map(text=>({text, done:false})));
  });

  // ---------- BULK ASSIGN MODAL ----------
  function populateBulkProjectOptions(zone, selectedProject){
    const projectSel = document.getElementById('bkProject');
    const projects = (state.taxonomy && state.taxonomy.zoneProjects[zone]) || [];
    if(!zone || projects.length===0){
      projectSel.innerHTML = '<option value="">Select a zone first…</option>';
      projectSel.disabled = true;
      return;
    }
    projectSel.disabled = false;
    projectSel.innerHTML = '<option value="">Select a project…</option>' +
      projects.map(p=>`<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
    if(selectedProject && projects.includes(selectedProject)) projectSel.value = selectedProject;
  }
  function updateBulkTaskItemField(){
    const taskType = document.getElementById('bkTaskType').value;
    const items = availableTaskItems(taskType);
    const itemField = document.getElementById('bkTaskItemField');
    const sel = document.getElementById('bkTaskItem');
    if(items.length===0){
      itemField.style.display='none';
      sel.innerHTML = '<option value="">Select an item…</option>';
      sel.value = '';
      return;
    }
    itemField.style.display='block';
    sel.innerHTML = '<option value="">Select an item…</option>' + items.map(i=>`<option value="${escapeHtml(i)}">${escapeHtml(i)}</option>`).join('');
    sel.value = '';
  }
  document.getElementById('bkZone').addEventListener('change', (e)=> populateBulkProjectOptions(e.target.value, ''));
  document.getElementById('bkTaskType').addEventListener('change', updateBulkTaskItemField);

  function openBulkModal(){
    modalOpenFlag = true;
    const zones = Object.keys((state.taxonomy && state.taxonomy.zoneProjects) || {});
    document.getElementById('bkZone').innerHTML = '<option value="">Select a zone…</option>' +
      zones.map(z=>`<option value="${escapeHtml(z)}">${escapeHtml(z)}</option>`).join('');
    document.getElementById('bkProject').innerHTML = '<option value="">Select a zone first…</option>';
    document.getElementById('bkProject').disabled = true;
    const taskTypes = (state.taxonomy && state.taxonomy.taskTypes) || [];
    document.getElementById('bkTaskType').innerHTML = '<option value="">Select a task type…</option>' +
      taskTypes.map(tt=>`<option value="${escapeHtml(tt)}">${escapeHtml(tt)}</option>`).join('');
    document.getElementById('bkTaskItemField').style.display='none';
    document.getElementById('bkTaskItem').innerHTML = '<option value="">Select an item…</option>';
    const engineers = assignableEngineers();
    document.getElementById('bkAssignee').innerHTML = engineers.length
      ? engineers.map(m=>`<option value="${m.id}">${escapeHtml(m.name)}</option>`).join('')
      : '<option value="">No one you can assign to yet</option>';
    document.getElementById('bkDuration').value = 1;
    document.getElementById('bkBuildings').value = '';
    document.getElementById('bkError').style.display='none';
    document.getElementById('bulkModalOverlay').classList.add('open');
  }
  function closeBulkModal(){ document.getElementById('bulkModalOverlay').classList.remove('open'); modalOpenFlag=false; }
  document.getElementById('bulkAssignBtn').addEventListener('click', openBulkModal);
  document.getElementById('cancelBulkBtn').addEventListener('click', closeBulkModal);
  document.getElementById('bulkModalOverlay').addEventListener('click', (e)=>{ if(e.target.id==='bulkModalOverlay') closeBulkModal(); });

  document.getElementById('confirmBulkBtn').addEventListener('click', async ()=>{
    const zone = document.getElementById('bkZone').value;
    const project = document.getElementById('bkProject').value;
    const taskType = document.getElementById('bkTaskType').value;
    const taskItem = document.getElementById('bkTaskItem').value;
    const assignee = document.getElementById('bkAssignee').value;
    const durationDays = parseInt(document.getElementById('bkDuration').value,10) || 1;
    const buildings = document.getElementById('bkBuildings').value.split('\n').map(s=>s.trim()).filter(Boolean);
    if(!zone || !project || !taskType || buildings.length===0){
      document.getElementById('bkError').style.display='block';
      return;
    }
    document.getElementById('bkError').style.display='none';
    const btn = document.getElementById('confirmBulkBtn');
    btn.disabled = true;
    try{
      const result = await api('POST','/api/tasks/bulk', {zone, project, taskType, taskItem, assignee, durationDays, buildings});
      closeBulkModal();
      await refreshState();
      alert(`Created ${result.created.length} task${result.created.length===1?'':'s'}.`);
    }catch(e){ alert(e.message); }
    finally{ btn.disabled = false; }
  });
  document.getElementById('newTaskBtn').addEventListener('click', ()=>openTaskModal(null));
  document.getElementById('cancelModalBtn').addEventListener('click', closeTaskModal);
  document.getElementById('modalOverlay').addEventListener('click', (e)=>{ if(e.target.id==='modalOverlay') closeTaskModal(); });

  document.getElementById('taskForm').addEventListener('submit', async (e)=>{
    e.preventDefault();
    if(!canCreateTasks()) return;
    const id = document.getElementById('taskId').value;
    const zone = document.getElementById('fZone').value;
    const project = document.getElementById('fProject').value;
    const building = document.getElementById('fBuilding').value.trim();
    const taskType = document.getElementById('fTaskType').value;
    if(!checkTaskFieldsLive()){
      document.getElementById('taskFieldsError').classList.add('show');
      return;
    }
    const description = document.getElementById('fDesc').value.trim();
    const assignee = document.getElementById('fAssignee').value || '';
    const numDrawings = document.getElementById('fNumDrawings').value;
    const revisionNo = document.getElementById('fRevisionNo').value;
    const sheetFormat = document.getElementById('fSheetFormat').value;
    const taskItem = document.getElementById('fTaskItem').value;
    const isAuto = document.getElementById('fAutoSchedule').checked && !id;
    if(!validateManualDates()) return;
    try{
      if(id){
        const prevTask = state.tasks.find(x=>x.id===id);
        const beforeSnapshot = prevTask ? {
          zone: prevTask.zone, project: prevTask.project, building: prevTask.building, taskType: prevTask.taskType,
          description: prevTask.description, assignee: prevTask.assignee,
          startDate: prevTask.startDate, endDate: prevTask.endDate,
          numDrawings: prevTask.numDrawings, revisionNo: prevTask.revisionNo, sheetFormat: prevTask.sheetFormat,
          taskItem: prevTask.taskItem || ''
        } : null;
        await api('PUT', '/api/tasks/'+id, {
          zone, project, building, taskType, description, assignee,
          numDrawings, revisionNo, sheetFormat, taskItem,
          startDate: document.getElementById('fStartDate').value || '',
          endDate: document.getElementById('fEndDate').value || '',
          allowOverlap: document.getElementById('fAllowOverlap').checked
        });
        if(beforeSnapshot){
          pushUndo(`Edited "${prevTask.title}"`, async ()=>{
            await api('PUT', '/api/tasks/'+id, Object.assign({}, beforeSnapshot, {allowOverlap:true}));
          });
        }
      } else if(isAuto){
        const created = await api('POST', '/api/tasks', {
          zone, project, building, taskType, description, assignee,
          numDrawings, revisionNo, sheetFormat, taskItem,
          mode: 'auto',
          durationDays: parseInt(document.getElementById('fDuration').value,10) || 1,
          insertAfterTaskId: document.getElementById('fInsertAfter').value || null
        });
        // Seniors can never delete a task (business rule), so Undo-after-
        // create — which works by deleting the task — would just fail with
        // a 403 for them. Skip offering it rather than show a broken button.
        if(!isSenior()) pushUndo(`Created "${created.title}"`, async ()=>{ await api('DELETE', '/api/tasks/'+created.id); });
      } else {
        const created = await api('POST', '/api/tasks', {
          zone, project, building, taskType, description, assignee,
          numDrawings, revisionNo, sheetFormat, taskItem,
          startDate: document.getElementById('fStartDate').value || '',
          endDate: document.getElementById('fEndDate').value || '',
          allowOverlap: document.getElementById('fAllowOverlap').checked
        });
        if(!isSenior()) pushUndo(`Created "${created.title}"`, async ()=>{ await api('DELETE', '/api/tasks/'+created.id); });
      }
      closeTaskModal();
      await refreshState();
    }catch(e){ alert(e.message); }
  });
  document.getElementById('deleteTaskBtn').addEventListener('click', async ()=>{
    if(!canCreateTasks()) return;
    const id = document.getElementById('taskId').value;
    if(!id || !confirm('Delete this task?')) return;
    const snapshot = state.tasks.find(x=>x.id===id);
    try{
      await api('DELETE', '/api/tasks/'+id);
      if(snapshot){
        const snap = JSON.parse(JSON.stringify(snapshot));
        pushUndo(`Deleted "${snap.title}"`, async ()=>{
          await api('POST', '/api/tasks/restore', {snapshot: snap});
        });
      }
      closeTaskModal();
      await refreshState();
    }catch(e){ alert(e.message); }
  });

  document.getElementById('searchBox').addEventListener('input', renderBoard);

  // ---------- GANTT ----------
  // Reuses the same task/member/team data as the board and the same
  // member/team sidebar filter — no separate backend endpoint needed.
  function ganttVisibleMembers(){
    let members = state.members.filter(m=>!m.isViewer);
    if(!isLeaderLike()) return members.filter(m=>m.id===session.id);
    if(filter){
      if(filter.type==='team') members = members.filter(m=>m.teamId===filter.id);
      else if(filter.type==='member') members = members.filter(m=>m.id===filter.id);
    }
    return members;
  }

  function ganttDateRange(tasks){
    if(tasks.length===0){
      const start = todayStr();
      return {start, end: addDaysIso(start, 27)};
    }
    let min = tasks[0].startDate, max = tasks[0].endDate;
    tasks.forEach(t=>{ if(t.startDate<min) min=t.startDate; if(t.endDate>max) max=t.endDate; });
    return {start: addDaysIso(min,-3), end: addDaysIso(max,3)};
  }

  function renderGanttHeader(range, dayWidth){
    let html = '';
    const rangeEndExclusive = addDaysIso(range.end,1);
    if(ganttZoom==='month'){
      let cursor = range.start;
      while(cursor < rangeEndExclusive){
        const d = parseIsoUTC(cursor);
        const monthLabel = d.toLocaleDateString('en-US',{month:'short',year:'numeric',timeZone:'UTC'});
        const firstOfNextMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth()+1, 1)).toISOString().slice(0,10);
        const segEnd = firstOfNextMonth < rangeEndExclusive ? firstOfNextMonth : rangeEndExclusive;
        const segDays = daysBetweenIso(cursor, segEnd);
        html += `<div class="gantt-head-cell" style="width:${segDays*dayWidth}px;">${monthLabel}</div>`;
        cursor = segEnd;
      }
    } else if(ganttZoom==='week'){
      let cursor = range.start;
      while(cursor < rangeEndExclusive){
        let segEnd = addDaysIso(cursor,7);
        if(segEnd > rangeEndExclusive) segEnd = rangeEndExclusive;
        const segDays = daysBetweenIso(cursor, segEnd);
        html += `<div class="gantt-head-cell" style="width:${segDays*dayWidth}px;">${fmtDate(cursor)}</div>`;
        cursor = segEnd;
      }
    } else {
      let cursor = range.start;
      while(cursor < rangeEndExclusive){
        const weekend = isWeekendIso(cursor);
        const d = parseIsoUTC(cursor);
        html += `<div class="gantt-head-cell gantt-day-cell ${weekend?'gantt-weekend':''}" style="width:${dayWidth}px;" title="${cursor}">${d.getUTCDate()}</div>`;
        cursor = addDaysIso(cursor,1);
      }
    }
    return html;
  }

  function renderGanttBar(t, range, dayWidth){
    const left = daysBetweenIso(range.start, t.startDate) * dayWidth;
    const width = Math.max(dayWidth - 4, (daysBetweenIso(t.startDate, t.endDate)+1) * dayWidth - 4);
    const overdue = t.endDate < todayStr() && t.status!=='done';
    const projectLabel = t.project || t.title;
    const label = `${projectLabel} (${fmtDate(t.startDate)}–${fmtDate(t.endDate)})`;
    return `<div class="gantt-bar status-${t.status} ${overdue?'overdue':''}" draggable="true" data-task-id="${t.id}" data-start="${t.startDate}" data-end="${t.endDate}" style="left:${left}px;width:${width}px;" title="${escapeHtml(label)}">${escapeHtml(projectLabel)}</div>`;
  }

  function renderGantt(){
    const el = document.getElementById('ganttView');
    const dayWidth = GANTT_DAY_WIDTH[ganttZoom];
    const allVisible = visibleTasks();
    const tasks = allVisible.filter(t=>t.startDate && t.endDate);
    const unscheduledCount = allVisible.length - tasks.length;
    const range = ganttDateRange(tasks);
    const totalDays = daysBetweenIso(range.start, range.end) + 1;
    const totalWidth = totalDays * dayWidth;
    const members = ganttVisibleMembers();

    let rowMeta = [];
    if(ganttGroupBy==='team'){
      const teams = (filter && filter.type==='team') ? state.teams.filter(t=>t.id===filter.id) : state.teams;
      teams.forEach(team=>{
        const teamMembers = members.filter(m=>m.teamId===team.id);
        if(teamMembers.length===0) return;
        rowMeta.push({type:'team', team});
        teamMembers.forEach(m=> rowMeta.push({type:'member', member:m}));
      });
    } else {
      members.forEach(m=> rowMeta.push({type:'member', member:m}));
    }

    const labelsHtml = rowMeta.map(row=>{
      if(row.type==='team') return `<div class="gantt-team-label">${escapeHtml(row.team.name)}</div>`;
      const m = row.member;
      return `<div class="gantt-row-label"><div class="avatar" style="width:20px;height:20px;font-size:9px;background:${m.color};">${initials(m.name)}</div>${escapeHtml(m.name)}</div>`;
    }).join('');

    let stripesHtml = '';
    let cursor = range.start;
    for(let i=0;i<totalDays;i++){
      if(isWeekendIso(cursor)) stripesHtml += `<div class="gantt-weekend-stripe" style="left:${i*dayWidth}px;width:${dayWidth}px;top:44px;bottom:0;"></div>`;
      cursor = addDaysIso(cursor,1);
    }
    const today = todayStr();
    const todayHtml = (today>=range.start && today<=range.end)
      ? `<div class="gantt-today-line" style="left:${daysBetweenIso(range.start,today)*dayWidth}px;"></div>` : '';

    const headerHtml = renderGanttHeader(range, dayWidth);

    const tracksHtml = rowMeta.map(row=>{
      if(row.type==='team') return `<div class="gantt-team-row"></div>`;
      const m = row.member;
      const bars = tasks.filter(t=>t.assignee===m.id).map(t=>renderGanttBar(t, range, dayWidth)).join('');
      return `<div class="gantt-row-track" data-member-id="${m.id}">${bars}</div>`;
    }).join('');

    el.innerHTML = `
      <div class="gantt-toolbar">
        <div class="gantt-toggle-group">
          <button class="gantt-toggle-btn ${ganttGroupBy==='engineer'?'active':''}" id="ganttByEngineerBtn">By engineer</button>
          <button class="gantt-toggle-btn ${ganttGroupBy==='team'?'active':''}" id="ganttByTeamBtn">By team</button>
        </div>
        <div class="gantt-toggle-group">
          <button class="gantt-toggle-btn ${ganttZoom==='day'?'active':''}" id="ganttZoomDayBtn">Day</button>
          <button class="gantt-toggle-btn ${ganttZoom==='week'?'active':''}" id="ganttZoomWeekBtn">Week</button>
          <button class="gantt-toggle-btn ${ganttZoom==='month'?'active':''}" id="ganttZoomMonthBtn">Month</button>
        </div>
        <div class="gantt-legend">
          <span><span class="gantt-legend-dot" style="background:#B9C2CE;"></span>To do</span>
          <span><span class="gantt-legend-dot" style="background:var(--amber);"></span>In progress</span>
          <span><span class="gantt-legend-dot" style="background:var(--teal);"></span>Submitted</span>
          <span><span class="gantt-legend-dot" style="background:#8FB588;"></span>Done</span>
          <span><span class="gantt-legend-dot overdue-dot"></span>Overdue</span>
        </div>
      </div>
      ${unscheduledCount>0 ? `<div class="gantt-note">${unscheduledCount} task${unscheduledCount===1?'':'s'} without a start/end date aren't shown here — set dates on them to see them on the timeline.</div>` : ''}
      <div class="gantt-body">
        <div class="gantt-labels">
          <div class="gantt-label-header">${ganttGroupBy==='team'?'Team / Engineer':'Engineer'}</div>
          ${labelsHtml}
        </div>
        <div class="gantt-timeline-scroll" id="ganttScroll">
          <div class="gantt-grid" style="width:${totalWidth}px;">
            <div class="gantt-header-row">${headerHtml}</div>
            ${stripesHtml}
            ${todayHtml}
            ${tracksHtml}
          </div>
        </div>
      </div>
    `;

    if(rowMeta.length===0){
      el.querySelector('.gantt-body').innerHTML = '<div class="gantt-empty">No one to show on the timeline yet.</div>';
    }

    document.getElementById('ganttByEngineerBtn').addEventListener('click', ()=>{ ganttGroupBy='engineer'; renderGantt(); });
    document.getElementById('ganttByTeamBtn').addEventListener('click', ()=>{ ganttGroupBy='team'; renderGantt(); });
    document.getElementById('ganttZoomDayBtn').addEventListener('click', ()=>{ ganttZoom='day'; renderGantt(); });
    document.getElementById('ganttZoomWeekBtn').addEventListener('click', ()=>{ ganttZoom='week'; renderGantt(); });
    document.getElementById('ganttZoomMonthBtn').addEventListener('click', ()=>{ ganttZoom='month'; renderGantt(); });

    const scrollEl = document.getElementById('ganttScroll');
    const labelsEl = el.querySelector('.gantt-labels');
    if(scrollEl && labelsEl){
      scrollEl.addEventListener('scroll', ()=>{ labelsEl.scrollTop = scrollEl.scrollTop; });
    }

    wireGanttDragScaffold();
    renderGanttDependencyLines();
  }

  // Dependencies aren't modeled yet (no `dependsOn` field on tasks), so this
  // is a deliberate no-op today. When that field exists, draw connector
  // lines here between a task's bar and the bars of the tasks it depends on
  // — the DOM already gives each bar a stable `data-task-id` and inline
  // left/width/top to compute endpoints from.
  function renderGanttDependencyLines(){ /* future work — see comment above */ }

  // Drag-and-drop-ready scaffold: bars are draggable and rows are drop
  // targets already, but a drop only computes and logs the target date
  // rather than actually rescheduling — real rescheduling should reuse the
  // task modal's PUT /api/tasks/:id call (with its overlap + weekend
  // checks) instead of writing a second code path here.
  function wireGanttDragScaffold(){
    document.querySelectorAll('.gantt-bar').forEach(bar=>{
      bar.addEventListener('dragstart', (e)=>{
        bar.classList.add('drag-ghost');
        e.dataTransfer.setData('text/plain', bar.dataset.taskId);
      });
      bar.addEventListener('dragend', ()=> bar.classList.remove('drag-ghost'));
    });
    document.querySelectorAll('.gantt-row-track').forEach(track=>{
      track.addEventListener('dragover', (e)=>{ e.preventDefault(); track.classList.add('drop-target'); });
      track.addEventListener('dragleave', ()=> track.classList.remove('drop-target'));
      track.addEventListener('drop', (e)=>{
        e.preventDefault();
        track.classList.remove('drop-target');
        const id = e.dataTransfer.getData('text/plain');
        if(!id) return;
        const dayWidth = GANTT_DAY_WIDTH[ganttZoom];
        const rect = track.getBoundingClientRect();
        const dropDayOffset = Math.round((e.clientX - rect.left) / dayWidth);
        console.log(`[Gantt drag scaffold] task ${id} dropped ~${dropDayOffset} day(s) into this row — hook this up to PUT /api/tasks/${id} to actually reschedule it.`);
      });
    });
  }

  // ---------- RECOGNITION & ACHIEVEMENTS ----------
  // Server sends this member's stats/Click Score/achievement history as
  // `state.me` on every /api/state read (see server.js). The only thing
  // this client needs to manage itself is: (a) showing the one-time
  // celebration when `state.me.pendingCelebration` is set, and (b)
  // rendering the "My Stats" panel on demand. Nothing here decides *whether*
  // an achievement was earned — that's entirely server-side, so reloading
  // the page or polling never re-triggers a celebration that's already been
  // marked seen.
  let celebrationActive = false;

  function maybeShowCelebration(){
    if(celebrationActive) return;
    const c = state.me && state.me.pendingCelebration;
    if(!c) return;
    celebrationActive = true;
    showCelebration(c);
  }

  function showCelebration(c){
    document.getElementById('celebrationIcon').textContent = c.icon;
    document.getElementById('celebrationTitle').textContent = c.title;
    const name = (session && session.name) ? session.name.split(/\s+/)[0] : 'there';
    document.getElementById('celebrationMessage').textContent =
      `Great job, ${name}! You completed all of your assigned tasks on time. Keep up the excellent work!`;
    const overlay = document.getElementById('celebrationOverlay');
    overlay.classList.add('open');
    const stopConfetti = launchConfetti(document.getElementById('celebrationCanvas'));
    const continueBtn = document.getElementById('celebrationContinueBtn');
    const onContinue = async () => {
      continueBtn.removeEventListener('click', onContinue);
      overlay.classList.remove('open');
      stopConfetti();
      celebrationActive = false;
      try{ await api('POST', `/api/achievements/${c.id}/seen`); }catch(e){ /* best-effort — worst case it's re-marked seen next load */ }
    };
    continueBtn.addEventListener('click', onContinue);
  }

  // ---------- DUE-TODAY REMINDER (popup, not just the bell) ----------
  // Server creates a `due_today` notification (see checkDueTodayReminders in
  // server.js) for the assignee and, separately, whoever created the task —
  // once per task per calendar day. It shows in the regular bell list like
  // any other notification, but also pops this modal automatically so it
  // can't be missed, mirroring the celebration flow above.
  let dueTodayPopupActive = false;
  function maybeShowDueTodayReminder(){
    if(dueTodayPopupActive || celebrationActive) return; // avoid stacking both modals at once — this one just waits for the next poll
    const n = (state.notifications || []).find(x=> x.type==='due_today' && !x.read);
    if(!n) return;
    dueTodayPopupActive = true;
    showDueTodayReminder(n);
  }
  function showDueTodayReminder(n){
    document.getElementById('dueTodayMessage').textContent = n.message;
    const overlay = document.getElementById('dueTodayOverlay');
    overlay.classList.add('open');
    const okBtn = document.getElementById('dueTodayOkBtn');
    const onOk = async () => {
      okBtn.removeEventListener('click', onOk);
      overlay.classList.remove('open');
      dueTodayPopupActive = false;
      try{
        await api('POST', `/api/notifications/${n.id}/read`);
        n.read = true;
        if(state.unreadCount > 0) state.unreadCount--;
        renderNotifBadge();
      }catch(e){ /* best-effort — worst case it pops again next poll */ }
      maybeShowDueTodayReminder(); // show the next one right away if there's more than one due today
    };
    okBtn.addEventListener('click', onOk);
  }

  // Lightweight canvas confetti — a fixed, small particle count, plain
  // fillRect/arc draws, and a hard stop after ~4s (it cancels its own
  // animation frame and clears the canvas rather than looping forever), so
  // this never becomes a background performance drain.
  function launchConfetti(canvas){
    const ctx = canvas.getContext('2d');
    function resize(){ canvas.width = window.innerWidth; canvas.height = window.innerHeight; }
    resize();
    window.addEventListener('resize', resize);
    const colors = ['#E2892B','#3E7C74','#BD5238','#7C6AA6','#F6F1E4','#4C7EA8'];
    const PARTICLE_COUNT = 90;
    const DURATION_MS = 4000;
    const particles = [];
    for(let i=0;i<PARTICLE_COUNT;i++){
      particles.push({
        x: Math.random()*canvas.width,
        y: -20 - Math.random()*canvas.height*0.4,
        vx: (Math.random()-0.5)*2.2,
        vy: 2.5 + Math.random()*3,
        size: 4 + Math.random()*5,
        color: colors[Math.floor(Math.random()*colors.length)],
        rotation: Math.random()*360,
        vr: (Math.random()-0.5)*12,
        round: Math.random() > 0.5
      });
    }
    let start = null, rafId = null;
    function frame(ts){
      if(start === null) start = ts;
      const elapsed = ts - start;
      ctx.clearRect(0,0,canvas.width,canvas.height);
      particles.forEach(p=>{
        p.x += p.vx; p.y += p.vy; p.vy += 0.02; p.rotation += p.vr;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rotation * Math.PI/180);
        ctx.fillStyle = p.color;
        if(p.round){ ctx.beginPath(); ctx.arc(0,0,p.size/2,0,Math.PI*2); ctx.fill(); }
        else{ ctx.fillRect(-p.size/2, -p.size/2, p.size, p.size*0.6); }
        ctx.restore();
      });
      if(elapsed < DURATION_MS){
        rafId = requestAnimationFrame(frame);
      }else{
        ctx.clearRect(0,0,canvas.width,canvas.height);
      }
    }
    rafId = requestAnimationFrame(frame);
    return function stop(){
      if(rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      ctx.clearRect(0,0,canvas.width,canvas.height);
    };
  }

  // ---------- My Stats panel ----------
  function renderStatsModal(){
    const me = state.me;
    const body = document.getElementById('statsModalBody');
    if(!me){
      body.innerHTML = `<p style="font-size:13px;color:var(--text-dim-on-paper);">Stats aren't available yet — try again after your next task update.</p>`;
      return;
    }
    const { stats, clickScore, achievements } = me;
    const starsFilled = '★'.repeat(clickScore.stars);
    const starsEmpty = '☆'.repeat(5 - clickScore.stars);
    const eva = stats.eva;
    const evaLabel = eva.actualDays > 0 ? `${eva.efficiencyPct}%` : '—';

    const achvHtml = achievements.length
      ? achievements.map(a => `
          <div class="achv-row">
            <span class="achv-icon">${a.icon}</span>
            <span class="achv-title">${escapeHtml(a.title)}</span>
            <span class="achv-date">${fmtDate((a.earnedAt||'').slice(0,10))}</span>
          </div>`).join('')
      : `<div class="achv-empty">No milestones yet — they'll show up here as you complete work.</div>`;

    body.innerHTML = `
      <div class="click-score-block">
        <div>
          <div class="click-score-num">${clickScore.score}<span> / 100</span></div>
          <div class="click-score-stars">${starsFilled}${starsEmpty}</div>
          <div class="click-score-rating">${escapeHtml(clickScore.rating)}</div>
        </div>
        <div style="margin-left:auto;font-size:11px;color:var(--text-dim-on-paper);line-height:1.7;font-family:'IBM Plex Mono',monospace;">
          On-time ${clickScore.breakdown.onTime}% · Est. vs actual ${clickScore.breakdown.eva}%<br>
          No overdue ${clickScore.breakdown.noOverdue}% · Consistency ${clickScore.breakdown.consistency}%
        </div>
      </div>
      <div class="stats-section-label">This month</div>
      <div class="stats-grid">
        <div class="stat-box"><div class="num">${stats.completedThisMonth}</div><div class="lbl">Completed</div></div>
        <div class="stat-box"><div class="num">${stats.onTimeRate}%</div><div class="lbl">On-time rate</div></div>
        <div class="stat-box"><div class="num">${stats.currentStreak}</div><div class="lbl">Day streak</div></div>
        <div class="stat-box"><div class="num">${stats.overdueCount}</div><div class="lbl">Overdue now</div></div>
        <div class="stat-box"><div class="num">${stats.avgCompletionDays ?? '—'}</div><div class="lbl">Avg. days/task</div></div>
        <div class="stat-box"><div class="num">${evaLabel}</div><div class="lbl">Est. vs actual</div></div>
      </div>
      <div class="stats-section-label">Milestones</div>
      <div class="achv-list">${achvHtml}</div>
    `;
  }

  document.getElementById('myStatsBtn').addEventListener('click', ()=>{
    renderStatsModal();
    document.getElementById('statsModalOverlay').classList.add('open');
  });
  document.getElementById('closeStatsBtn').addEventListener('click', ()=>{
    document.getElementById('statsModalOverlay').classList.remove('open');
  });

  // ---------- DASHBOARD ----------
  function memberStats(memberId, pool){
    const tasks = pool.filter(t=>t.assignee===memberId);
    const completed = tasks.filter(t=>t.status==='done');
    // endDate is always kept current by every scheduling operation (auto-
    // schedule shifts, leave pushes, reschedule-remaining); the legacy
    // `due` field is only updated on a direct manual edit, so it silently
    // drifts stale whenever a task's dates move for any other reason —
    // that mismatch is exactly what made this disagree with the Board's
    // on-time badge, which already correctly compares against endDate.
    const onTime = completed.filter(t=> !t.endDate || (t.completedAt && t.completedAt<=t.endDate));
    return {total:tasks.length, completed:completed.length, onTime:onTime.length, open:tasks.length-completed.length};
  }

  function diffDaysInclusiveLocal(startStr, endStr){
    const s = parseIsoUTC(startStr), e = parseIsoUTC(endStr);
    return Math.round((e-s)/86400000)+1;
  }

  function getActualStartDate(t){
    const hist = (t.history||[]).find(h=>h.status==='inprogress');
    return (hist && hist.at) || t.startDate || t.createdAt || null;
  }

  function computeEstimatedVsActual(tasks, filters){
    const rows = tasks.filter(t=>{
      if(t.status!=='done') return false;
      if(!t.startDate || !t.endDate || !t.completedAt) return false;
      if(filters.engineer && t.assignee!==filters.engineer) return false;
      if(filters.team){
        const m = memberById(t.assignee);
        if(!m || m.teamId!==filters.team) return false;
      }
      if(filters.from && t.completedAt < filters.from) return false;
      if(filters.to && t.completedAt > filters.to) return false;
      return true;
    });
    let estTotal=0, actTotal=0;
    rows.forEach(t=>{
      const est = diffDaysInclusiveLocal(t.startDate, t.endDate);
      const actualStart = getActualStartDate(t);
      // At least one day: "Start" can be pressed after the day the work is counted as done.
      const act = actualStart ? Math.max(1, diffDaysInclusiveLocal(actualStart, t.completedAt)) : est;
      estTotal += est; actTotal += act;
    });
    const diff = actTotal - estTotal;
    const efficiency = actTotal>0 ? Math.round((estTotal/actTotal)*100) : 100;
    return {count: rows.length, estTotal, actTotal, diff, efficiency};
  }

  function renderEstimatedVsActualCard(pool){
    const stats = computeEstimatedVsActual(pool, evaFilters);
    const engineerOptions = isLeaderLike() ? productivityVisibleMembers() : [];
    const filterRow = isLeaderLike() ? `
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
        <select id="evaEngineerFilter" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">All engineers</option>
          ${engineerOptions.map(m=>`<option value="${m.id}" ${evaFilters.engineer===m.id?'selected':''}>${escapeHtml(m.name)}</option>`).join('')}
        </select>
        <select id="evaTeamFilter" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">All teams</option>
          ${state.teams.map(t=>`<option value="${t.id}" ${evaFilters.team===t.id?'selected':''}>${escapeHtml(t.name)}</option>`).join('')}
        </select>
        <input type="date" id="evaFromDate" value="${evaFilters.from}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
        <input type="date" id="evaToDate" value="${evaFilters.to}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
      </div>
    ` : `
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
        <input type="date" id="evaFromDate" value="${evaFilters.from}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
        <input type="date" id="evaToDate" value="${evaFilters.to}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
      </div>
    `;
    return `
      <div class="dash-card">
        <h3>Estimated vs Actual (${stats.count} completed task${stats.count===1?'':'s'})</h3>
        ${filterRow}
        <div class="dash-stats-row">
          <div class="dash-stat"><div class="num">${stats.estTotal}</div><div class="lbl">Estimated days</div></div>
          <div class="dash-stat"><div class="num">${stats.actTotal}</div><div class="lbl">Actual days</div></div>
          <div class="dash-stat"><div class="num">${stats.diff>=0?'+':''}${stats.diff}</div><div class="lbl">Difference</div></div>
          <div class="dash-stat"><div class="num">${stats.efficiency}%</div><div class="lbl">Efficiency</div></div>
        </div>
      </div>
    `;
  }

  function wireEstimatedVsActualFilters(){
    const eng = document.getElementById('evaEngineerFilter');
    const team = document.getElementById('evaTeamFilter');
    const from = document.getElementById('evaFromDate');
    const to = document.getElementById('evaToDate');
    if(eng) eng.addEventListener('change', ()=>{ evaFilters.engineer = eng.value; renderDashboard(); });
    if(team) team.addEventListener('change', ()=>{ evaFilters.team = team.value; renderDashboard(); });
    if(from) from.addEventListener('change', ()=>{ evaFilters.from = from.value; renderDashboard(); });
    if(to) to.addEventListener('change', ()=>{ evaFilters.to = to.value; renderDashboard(); });
  }

  function renderOverdueWidget(pool){
    const todayD = todayStr();
    const overdue = pool.filter(t=> t.endDate && t.endDate<todayD && t.status!=='done')
      .sort((a,b)=> (a.endDate||'').localeCompare(b.endDate||''));
    if(!overdue.length) return '';
    const rows = overdue.map(t=>{
      const m = memberById(t.assignee);
      const daysLate = Math.max(1, Math.round((new Date(todayD)-new Date(t.endDate))/86400000));
      return `<tr>
        <td>${escapeHtml(t.title)}</td>
        <td>${m? escapeHtml(m.name) : '<span style="color:var(--text-dim-on-ink);">Unassigned</span>'}</td>
        <td>${fmtDate(t.endDate)}</td>
        <td style="color:var(--rust);">${daysLate} day${daysLate>1?'s':''} late</td>
      </tr>`;
    }).join('');
    return `
      <div class="dash-card" style="border-color:var(--rust);">
        <h3 style="color:var(--rust);">⚠ Overdue Now (${overdue.length})</h3>
        <table class="dash-table">
          <thead><tr><th>Task</th><th>Assignee</th><th>Was due</th><th>Status</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function renderDashboard(){
    const el = document.getElementById('dashboardView');
    if(isLeaderLike()){
      const pool = state.dashboardTasks || state.tasks;
      const visibleMembers = productivityVisibleMembers();
      let rows = visibleMembers.map(m=>{
        const s = memberStats(m.id, pool);
        const pct = s.completed>0 ? Math.round((s.onTime/s.completed)*100) : 0;
        const team = teamById(m.teamId);
        return `<tr>
          <td>${escapeHtml(m.name)}${m.isTeamLead?' <span class="lead-tag">LEAD</span>':(m.isSenior?' <span class="lead-tag">SR</span>':'')}</td>
          <td>${escapeHtml(team?team.name:'—')}</td>
          <td>${s.total}</td><td>${s.open}</td><td>${s.completed}</td>
          <td><div style="display:flex;align-items:center;gap:8px;"><div class="bar-track"><div class="bar-fill" style="width:${pct}%;"></div></div><span>${pct}%</span></div></td>
        </tr>`;
      }).join('');
      el.innerHTML = `
        ${renderOverdueWidget(pool)}
        <div class="dash-card">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:10px;">
            <h3 style="margin:0;">Team performance</h3>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="ghost-btn" id="openDailyReportBtn" style="font-size:11.5px;padding:6px 12px;">⬇ Daily report</button>
              ${isLeader() ? '<button type="button" class="ghost-btn" id="openLeaveModalBtn" style="font-size:11.5px;padding:6px 12px;">+ Log leave</button>' : ''}
            </div>
          </div>
          <table class="dash-table">
            <thead><tr><th>Name</th><th>Team</th><th>Assigned</th><th>Open</th><th>Completed</th><th>On-time rate</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="6">No members yet</td></tr>'}</tbody>
          </table>
        </div>
        ${renderEstimatedVsActualCard(pool)}
      `;
      wireEstimatedVsActualFilters();
      document.getElementById('openDailyReportBtn').addEventListener('click', openDailyReportModal);
      const leaveBtn = document.getElementById('openLeaveModalBtn');
      if(leaveBtn) leaveBtn.addEventListener('click', openLeaveModal);
    } else {
      const pool = state.dashboardTasks || state.tasks;
      const s = memberStats(session.id, pool);
      const pct = s.completed>0 ? Math.round((s.onTime/s.completed)*100) : 0;
      el.innerHTML = `
        ${renderOverdueWidget(pool)}
        <div class="dash-card">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
            <h3 style="margin:0;">Your performance</h3>
            <button type="button" class="ghost-btn" id="openDailyReportBtn" style="font-size:11.5px;padding:6px 12px;">⬇ Daily report</button>
          </div>
          <div class="dash-stats-row">
            <div class="dash-stat"><div class="num">${s.total}</div><div class="lbl">Assigned</div></div>
            <div class="dash-stat"><div class="num">${s.open}</div><div class="lbl">Open</div></div>
            <div class="dash-stat"><div class="num">${s.completed}</div><div class="lbl">Completed</div></div>
            <div class="dash-stat"><div class="num">${s.onTime}</div><div class="lbl">On time</div></div>
          </div>
          <div style="margin-top:16px;display:flex;align-items:center;gap:10px;">
            <div class="bar-track" style="width:200px;"><div class="bar-fill" style="width:${pct}%;"></div></div>
            <span style="font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--text-dim-on-ink);">${pct}% on-time completion</span>
          </div>
        </div>
        ${renderEstimatedVsActualCard(pool)}
      `;
      wireEstimatedVsActualFilters();
      document.getElementById('openDailyReportBtn').addEventListener('click', openDailyReportModal);
    }
  }

  // ---------- PRODUCTIVITY DASHBOARD (Power-BI-style charts) ----------
  // Pure client-side visuals over data already loaded for the board/Log tab
  // — no new API calls, so opening this tab adds no extra load either.
  const CHART_COLORS = ['#E2892B','#3E7C74','#7C6AA6','#C4574B','#4C7EA8','#8A9A3B','#D9A441','#5C8A99'];
  let prodDashFilters = { zone:'', project:'', sheetFormat:'', taskType:'', engineer:'', month:'' };
  let prodDashChartType = 'donut'; // 'donut' | 'pie' | 'column' | 'bar'

  function prodDashPool(){
    return doneTasksPool().filter(t=>{
      if(prodDashFilters.zone && t.zone!==prodDashFilters.zone) return false;
      if(prodDashFilters.project && t.project!==prodDashFilters.project) return false;
      if(prodDashFilters.sheetFormat && t.sheetFormat!==prodDashFilters.sheetFormat) return false;
      if(prodDashFilters.taskType && t.taskType!==prodDashFilters.taskType) return false;
      if(prodDashFilters.engineer && t.assignee!==prodDashFilters.engineer) return false;
      if(prodDashFilters.month && (t.completedAt||'').slice(0,7)!==prodDashFilters.month) return false;
      return true;
    });
  }

  function buildConicGradient(segments){
    const total = segments.reduce((s,x)=>s+x.value,0);
    if(total<=0) return 'var(--ink)';
    let acc = 0;
    const stops = segments.filter(s=>s.value>0).map(seg=>{
      const start = (acc/total*360).toFixed(2);
      acc += seg.value;
      const end = (acc/total*360).toFixed(2);
      return `${seg.color} ${start}deg ${end}deg`;
    }).join(', ');
    return `conic-gradient(${stops})`;
  }

  function renderDonutChart(segments, total, centerLabel, shape){
    const gradient = buildConicGradient(segments);
    const legend = segments.filter(s=>s.value>0).map(s=>{
      const pct = total>0 ? Math.round((s.value/total)*100) : 0;
      return `<div class="legend-row"><span class="legend-swatch" style="background:${s.color};"></span><span class="legend-label">${escapeHtml(s.label)}</span><span class="legend-val">${s.value} (${pct}%)</span></div>`;
    }).join('');
    const holeHtml = shape==='pie' ? '' : `
          <div class="donut-hole">
            <div class="donut-center-num">${total}</div>
            <div class="donut-center-lbl">${escapeHtml(centerLabel||'total')}</div>
          </div>`;
    return `
      <div class="donut-wrap">
        <div class="donut" style="background:${gradient};">${holeHtml}</div>
        <div class="donut-legend">${legend || '<div class="notif-empty">No drawings recorded yet.</div>'}</div>
      </div>
    `;
  }

  function renderColumnChart(segments){
    const items = segments.filter(s=>s.value>0);
    if(!items.length) return '<div class="notif-empty">No data yet.</div>';
    const max = Math.max(1, ...items.map(i=>i.value));
    const bars = items.map(s=>`
      <div class="column-bar-wrap">
        <div class="column-val">${s.value}</div>
        <div class="column-bar" style="height:${Math.max(2,Math.round((s.value/max)*100))}%;background:${s.color||'var(--teal)'};"></div>
        <div class="column-label" title="${escapeHtml(s.label)}">${escapeHtml(s.label)}</div>
      </div>
    `).join('');
    return `<div class="column-chart">${bars}</div>`;
  }

  function renderColoredBarChart(segments){
    const items = segments.filter(s=>s.value>0);
    if(!items.length) return '<div class="notif-empty">No data yet.</div>';
    const max = Math.max(1, ...items.map(i=>i.value));
    const rows = items.map(i=>`
      <div class="pbar-row">
        <div class="pbar-label" title="${escapeHtml(i.label)}"><span class="legend-swatch" style="background:${i.color||'var(--teal)'};margin-right:6px;"></span>${escapeHtml(i.label)}</div>
        <div class="bar-track" style="width:100%;"><div class="bar-fill" style="width:${Math.round((i.value/max)*100)}%;background:${i.color||'var(--teal)'};"></div></div>
        <div class="pbar-val">${i.value}</div>
      </div>
    `).join('');
    return `<div class="pbar-chart">${rows}</div>`;
  }

  function renderTypeChart(byType, totalDrawings){
    if(prodDashChartType==='pie') return renderDonutChart(byType, totalDrawings, 'drawings', 'pie');
    if(prodDashChartType==='column') return renderColumnChart(byType);
    if(prodDashChartType==='bar') return renderColoredBarChart(byType);
    return renderDonutChart(byType, totalDrawings, 'drawings', 'donut');
  }

  function renderBarChart(items){
    const max = Math.max(1, ...items.map(i=>i.value));
    const rows = items.map(i=>`
      <div class="pbar-row">
        <div class="pbar-label" title="${escapeHtml(i.label)}">${escapeHtml(i.label)}</div>
        <div class="bar-track" style="width:100%;"><div class="bar-fill" style="width:${Math.round((i.value/max)*100)}%;"></div></div>
        <div class="pbar-val">${i.value}</div>
      </div>
    `).join('');
    return `<div class="pbar-chart">${rows || '<div class="notif-empty">No data yet.</div>'}</div>`;
  }

  function renderProdDashFilters(){
    const taskTypes = (state.taxonomy && state.taxonomy.taskTypes) || [];
    const zones = Object.keys((state.taxonomy && state.taxonomy.zoneProjects) || {});
    const engineerOptions = isLeaderLike() ? productivityVisibleMembers() : [];
    return `
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
        <select id="pdZoneFilter" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">All zones</option>
          ${zones.map(z=>`<option value="${escapeHtml(z)}" ${prodDashFilters.zone===z?'selected':''}>${escapeHtml(z)}</option>`).join('')}
        </select>
        <select id="pdProjectFilter" ${prodDashFilters.zone?'':'disabled'} style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">${prodDashFilters.zone?'All projects':'Select a zone first…'}</option>
          ${prodDashFilters.zone ? (state.taxonomy.zoneProjects[prodDashFilters.zone]||[]).map(p=>`<option value="${escapeHtml(p)}" ${prodDashFilters.project===p?'selected':''}>${escapeHtml(p)}</option>`).join('') : ''}
        </select>
        <select id="pdFormatFilter" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">All formats</option>
          <option value="CAD" ${prodDashFilters.sheetFormat==='CAD'?'selected':''}>CAD</option>
          <option value="BIM" ${prodDashFilters.sheetFormat==='BIM'?'selected':''}>BIM</option>
        </select>
        <select id="pdTaskTypeFilter" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">All task titles</option>
          ${taskTypes.map(tt=>`<option value="${escapeHtml(tt)}" ${prodDashFilters.taskType===tt?'selected':''}>${escapeHtml(tt)}</option>`).join('')}
        </select>
        ${isLeaderLike() ? `
        <select id="pdEngineerFilter" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">All engineers</option>
          ${engineerOptions.map(m=>`<option value="${m.id}" ${prodDashFilters.engineer===m.id?'selected':''}>${escapeHtml(m.name)}</option>`).join('')}
        </select>` : ''}
        <input type="month" id="pdMonthFilter" value="${prodDashFilters.month}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
        ${prodDashFilters.month ? `<button type="button" class="mini-btn" id="pdClearMonthBtn" style="font-size:11px;padding:5px 10px;">Clear month</button>` : ''}
      </div>
    `;
  }

  function wireProdDashFilters(){
    const zone = document.getElementById('pdZoneFilter');
    const project = document.getElementById('pdProjectFilter');
    const format = document.getElementById('pdFormatFilter');
    const taskType = document.getElementById('pdTaskTypeFilter');
    const engineer = document.getElementById('pdEngineerFilter');
    const month = document.getElementById('pdMonthFilter');
    const clearMonth = document.getElementById('pdClearMonthBtn');
    if(zone) zone.addEventListener('change', ()=>{ prodDashFilters.zone=zone.value; prodDashFilters.project=''; renderProductivityDashboard(); });
    if(project) project.addEventListener('change', ()=>{ prodDashFilters.project=project.value; renderProductivityDashboard(); });
    if(format) format.addEventListener('change', ()=>{ prodDashFilters.sheetFormat=format.value; renderProductivityDashboard(); });
    if(taskType) taskType.addEventListener('change', ()=>{ prodDashFilters.taskType=taskType.value; renderProductivityDashboard(); });
    if(engineer) engineer.addEventListener('change', ()=>{ prodDashFilters.engineer=engineer.value; renderProductivityDashboard(); });
    if(month) month.addEventListener('change', ()=>{ prodDashFilters.month=month.value; renderProductivityDashboard(); });
    if(clearMonth) clearMonth.addEventListener('click', ()=>{ prodDashFilters.month=''; renderProductivityDashboard(); });
  }

  function renderProductivityDashboard(){
    const el = document.getElementById('prodDashboardView');
    const pool = prodDashPool();
    const taskTypes = (state.taxonomy && state.taxonomy.taskTypes) || [];
    const zoneProjects = (state.taxonomy && state.taxonomy.zoneProjects) || {};

    const byType = taskTypes.map((type,i)=>({
      label: type,
      value: pool.filter(t=>t.taskType===type).reduce((s,t)=> s+(parseInt(t.numDrawings,10)||0), 0),
      color: CHART_COLORS[i % CHART_COLORS.length]
    }));
    const totalDrawings = byType.reduce((s,x)=>s+x.value, 0);
    const sd = byType.find(x=>x.label==='SD') || {value:0};
    const sdPct = totalDrawings>0 ? Math.round((sd.value/totalDrawings)*100) : 0;

    const zones = Object.keys(zoneProjects);
    const byZone = zones.map(z=>({
      label: z,
      value: pool.filter(t=>t.zone===z).reduce((s,t)=> s+(parseInt(t.numDrawings,10)||0), 0)
    })).sort((a,b)=>b.value-a.value);

    const byProject = [];
    zones.forEach(z=>{
      (zoneProjects[z]||[]).forEach(p=>{
        const value = pool.filter(t=>t.zone===z && t.project===p).reduce((s,t)=> s+(parseInt(t.numDrawings,10)||0), 0);
        if(value>0) byProject.push({label:`${z} · ${p}`, value});
      });
    });
    byProject.sort((a,b)=>b.value-a.value);

    el.innerHTML = `
      <div class="dash-card">
        <h3>Filters</h3>
        ${renderProdDashFilters()}
      </div>
      <div class="dash-card">
        <h3>Overview</h3>
        <div class="dash-stats-row">
          <div class="dash-stat"><div class="num">${pool.length}</div><div class="lbl">Tasks delivered</div></div>
          <div class="dash-stat"><div class="num">${totalDrawings}</div><div class="lbl">Total drawings</div></div>
          <div class="dash-stat"><div class="num">${sd.value}</div><div class="lbl">SD drawings</div></div>
          <div class="dash-stat"><div class="num">${sdPct}%</div><div class="lbl">SD share of total</div></div>
        </div>
      </div>
      <div class="dash-card">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:${prodDashChartType?'0':'14px'};">
          <h3 style="margin:0;">Drawings by Task Type</h3>
          <select id="pdChartTypeSelect" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
            <option value="donut" ${prodDashChartType==='donut'?'selected':''}>Donut</option>
            <option value="pie" ${prodDashChartType==='pie'?'selected':''}>Pie</option>
            <option value="column" ${prodDashChartType==='column'?'selected':''}>Column</option>
            <option value="bar" ${prodDashChartType==='bar'?'selected':''}>Bar</option>
          </select>
        </div>
        <div style="margin-top:14px;">${renderTypeChart(byType, totalDrawings)}</div>
      </div>
      <div class="dash-card">
        <h3>Drawings by Zone</h3>
        ${renderBarChart(byZone)}
      </div>
      <div class="dash-card">
        <h3>Drawings by Project</h3>
        ${renderBarChart(byProject)}
      </div>
    `;
    wireProdDashFilters();
    const chartTypeSelect = document.getElementById('pdChartTypeSelect');
    if(chartTypeSelect) chartTypeSelect.addEventListener('change', ()=>{ prodDashChartType = chartTypeSelect.value; renderProductivityDashboard(); });
  }

  // ---------- LOG TAB (productivity) ----------
  // Fetched lazily, only while this tab is open — same pattern as Log —
  // so it adds no load to the regular board polling. WorkDays is
  // owner-entered and small, so re-fetching it on each ~8s poll while
  // the tab is open is cheap; the completed-tasks log itself reuses
  // state.dashboardTasks (already fetched for the Dashboard tab) instead of
  // hitting the sheet again.
  let logLoaded = false;
  let logWorkdays = [];
  let logFilters = { engineer:'', zone:'', project:'', from:'', to:'' };
  let logMonth = (()=>{ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0'); })();

  async function loadAndRenderLog(){
    const el = document.getElementById('logView');
    if(!logLoaded) el.innerHTML = skeletonHtml();
    try{
      const wd = await api('GET','/api/workdays');
      logWorkdays = wd.workdays || [];
      logLoaded = true;
      renderLogView();
    }catch(e){
      if(!logLoaded) el.innerHTML = `<div class="notif-empty">${escapeHtml(e.message)}</div>`;
    }
  }

  function doneTasksPool(){ return (state.dashboardTasks || state.tasks).filter(t=>t.status==='done'); }

  // ---------- CSV EXPORT ----------
  function csvEscape(val){
    const s = (val===undefined||val===null) ? '' : String(val);
    return /[",\n]/.test(s) ? '"'+s.replace(/"/g,'""')+'"' : s;
  }
  function downloadCsv(filename, rows){
    const csv = rows.map(row=> row.map(csvEscape).join(',')).join('\r\n');
    const blob = new Blob([csv], {type:'text/csv;charset=utf-8;'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
  function exportLogCsv(){
    const rows = filteredLogRows();
    const header = ['Completed','Engineer','Zone','Project','Building','Task Type','Task Item','Drawings','Revision','Format'];
    const body = rows.map(t=>{
      const m = memberById(t.assignee);
      return [fmtDate(t.completedAt), m?m.name:'', t.zone||'', t.project||'', t.building||'', t.taskType||'', t.taskItem||'', t.numDrawings||0, t.revisionNo||'', t.sheetFormat||''];
    });
    downloadCsv(`completed-tasks-${todayStr()}.csv`, [header, ...body]);
  }

  // ---------- DAILY REPORT EXPORT ----------
  // One row per calendar day (plus one per task completed that day),
  // matching the company's existing tracking-sheet format: attendance/
  // leave state, weekend/holiday marking, and the same productivity
  // weighting used everywhere else in the app (Value = the per-drawing
  // weight, Tot No of DWG = No of DWG × Value).
  function openDailyReportModal(){
    modalOpenFlag = true;
    const engineerField = document.getElementById('drEngineerField');
    if(isLeaderLike()){
      engineerField.style.display = 'block';
      const options = productivityVisibleMembers();
      document.getElementById('drEngineer').innerHTML = '<option value="all">All engineers (adds a name column)</option>' +
        options.map(m=>`<option value="${m.id}">${escapeHtml(m.name)}</option>`).join('');
    } else {
      engineerField.style.display = 'none';
    }
    const now = new Date();
    document.getElementById('drMonth').value = now.getFullYear()+'-'+String(now.getMonth()+1).padStart(2,'0');
    document.getElementById('dailyReportModalOverlay').classList.add('open');
  }
  function closeDailyReportModal(){ document.getElementById('dailyReportModalOverlay').classList.remove('open'); modalOpenFlag=false; }
  document.getElementById('cancelDailyReportBtn').addEventListener('click', closeDailyReportModal);
  document.getElementById('dailyReportModalOverlay').addEventListener('click', (e)=>{ if(e.target.id==='dailyReportModalOverlay') closeDailyReportModal(); });
  document.getElementById('confirmDailyReportBtn').addEventListener('click', async ()=>{
    const monthStr = document.getElementById('drMonth').value;
    if(!monthStr) return;
    const engineerSel = isLeaderLike() ? document.getElementById('drEngineer').value : session.id;
    const btn = document.getElementById('confirmDailyReportBtn');
    btn.disabled = true;
    try{
      const memberIds = engineerSel==='all' ? productivityVisibleMembers().map(m=>m.id) : [engineerSel];
      await generateDailyReportCsv(memberIds, monthStr);
      closeDailyReportModal();
    }catch(e){ alert(e.message); }
    finally{ btn.disabled = false; }
  });

  async function generateDailyReportCsv(memberIds, monthStr){
    // Leaves aren't part of the regular polled state (they're read rarely,
    // only when actually needed) — fetch fresh here.
    const leavesData = await api('GET', '/api/leaves');
    const leaves = leavesData.leaves || [];
    const holidays = (state.taxonomy && state.taxonomy.holidays) || [];
    const showNameCol = memberIds.length > 1;

    const [year, month] = monthStr.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

    const header = ['Date','Day','Weekend','State', ...(showNameCol?['Engineer']:[]),
      'Project','Area / Zone','Package','Item','TYPE','Subtype','REV NO','VALUE','NO OF DWG','TOT NO OF DWG','Task Description'];
    const rows = [];

    memberIds.forEach(memberId=>{
      const member = memberById(memberId);
      const memberName = member ? member.name : '';
      const memberLeaves = leaves.filter(l=>l.memberId===memberId);
      // Any status, not just Done — a task shows on every one of its
      // scheduled working days regardless of whether it's finished yet;
      // only the LAST day (its endDate — the delivery day) carries the
      // actual drawing count.
      const memberTasks = (state.tasks||[]).filter(t=>t.assignee===memberId && t.startDate && t.endDate);

      for(let d=1; d<=daysInMonth; d++){
        const iso = year+'-'+String(month).padStart(2,'0')+'-'+String(d).padStart(2,'0');
        const dayDate = new Date(Date.UTC(year, month-1, d));
        const dayName = dayDate.toLocaleDateString([], {weekday:'long', timeZone:'UTC'});
        const dow = dayDate.getUTCDay();
        const isWeekendDay = dow===5 || dow===6;
        const isHoliday = holidays.includes(iso);
        const weekendLabel = (isWeekendDay || isHoliday) ? 'Weekend' : '';

        const leaveHit = memberLeaves.find(l=> iso>=l.startDate && iso<=l.endDate);
        let stateLabel;
        if(leaveHit) stateLabel = leaveHit.type==='sick' ? 'Vacation' : 'Absent';
        else if(isWeekendDay || isHoliday) stateLabel = '';
        else stateLabel = 'At work';

        const nameCell = showNameCol ? [memberName] : [];

        // Weekends/holidays never carry task rows, even if a task's date
        // range technically spans over one in between its start and end
        // (e.g. a task running Wed-Tue crosses a weekend) — nobody's
        // actually working that day, so it stays a plain "Weekend" row.
        const dayTasks = (isWeekendDay || isHoliday) ? [] : memberTasks.filter(t=> iso>=t.startDate && iso<=t.endDate);

        if(dayTasks.length===0){
          rows.push([iso, dayName, weekendLabel, stateLabel, ...nameCell, '','','','','','','','','','','']);
        } else {
          dayTasks.forEach(t=>{
            const isDeliveryDay = iso === t.endDate;
            const value = isDeliveryDay ? taskProductivityUnitWeight(t) : '';
            const numDwg = isDeliveryDay ? (t.numDrawings||0) : '';
            const tot = isDeliveryDay ? taskProductivityWeight(t) : '';
            rows.push([
              iso, dayName, weekendLabel, stateLabel, ...nameCell,
              t.project||'', t.zone||'', t.building||'', t.taskItem||'', t.taskType||'',
              t.sheetFormat || 'INFO', t.revisionNo||'', value, numDwg, tot, t.description||''
            ]);
          });
        }
      }
    });

    downloadCsv(`daily-report-${monthStr}${showNameCol?'-all':'-'+((memberById(memberIds[0])||{}).name||'me')}.csv`, [header, ...rows]);
  }

  function filteredLogRows(){
    return doneTasksPool().filter(t=>{
      if(logFilters.engineer && t.assignee!==logFilters.engineer) return false;
      if(logFilters.zone && t.zone!==logFilters.zone) return false;
      if(logFilters.project && t.project!==logFilters.project) return false;
      if(logFilters.from && t.completedAt < logFilters.from) return false;
      if(logFilters.to && t.completedAt > logFilters.to) return false;
      return true;
    }).sort((a,b)=> (b.completedAt||'').localeCompare(a.completedAt||''));
  }

  function renderLogTable(){
    const rows = filteredLogRows();
    const zones = Object.keys((state.taxonomy && state.taxonomy.zoneProjects) || {});
    const filterRow = isLeaderLike() ? `
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
        <select id="logEngineerFilter" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">All engineers</option>
          ${productivityVisibleMembers().map(m=>`<option value="${m.id}" ${logFilters.engineer===m.id?'selected':''}>${escapeHtml(m.name)}</option>`).join('')}
        </select>
        <select id="logZoneFilter" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">All zones</option>
          ${zones.map(z=>`<option value="${escapeHtml(z)}" ${logFilters.zone===z?'selected':''}>${escapeHtml(z)}</option>`).join('')}
        </select>
        <select id="logProjectFilter" ${logFilters.zone?'':'disabled'} style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          <option value="">${logFilters.zone?'All projects':'Select a zone first…'}</option>
          ${logFilters.zone ? (state.taxonomy.zoneProjects[logFilters.zone]||[]).map(p=>`<option value="${escapeHtml(p)}" ${logFilters.project===p?'selected':''}>${escapeHtml(p)}</option>`).join('') : ''}
        </select>
        <input type="date" id="logFromDate" value="${logFilters.from}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
        <input type="date" id="logToDate" value="${logFilters.to}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
      </div>
    ` : `
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
        <input type="date" id="logFromDate" value="${logFilters.from}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
        <input type="date" id="logToDate" value="${logFilters.to}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
      </div>
    `;
    const tableRows = rows.map(t=>{
      const m = memberById(t.assignee);
      return `<tr>
        <td>${fmtDate(t.completedAt)}</td>
        <td>${escapeHtml(m?m.name:'—')}</td>
        <td>${escapeHtml(t.zone||'—')}</td>
        <td>${escapeHtml(t.project||'—')}</td>
        <td>${escapeHtml(t.building||'—')}</td>
        <td>${escapeHtml(t.taskType||'—')}</td>
        <td>${t.numDrawings||0}</td>
        <td>${escapeHtml(t.revisionNo||'—')}</td>
        <td>${escapeHtml(t.sheetFormat||'—')}</td>
      </tr>`;
    }).join('');
    return `
      <div class="dash-card">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
          <h3 style="margin:0;">Completed Tasks Log (${rows.length})</h3>
          <button type="button" class="ghost-btn" id="logExportCsvBtn" style="font-size:11.5px;padding:6px 12px;">⬇ Export CSV</button>
        </div>
        <div style="margin-top:14px;"></div>
        ${filterRow}
        <div style="overflow-x:auto;">
          <table class="dash-table">
            <thead><tr><th>Completed</th><th>Engineer</th><th>Zone</th><th>Project</th><th>Building</th><th>Task Type</th><th>Drawings</th><th>Rev.</th><th>Format</th></tr></thead>
            <tbody>${tableRows || '<tr><td colspan="9">No completed tasks match these filters.</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  // Owner/viewer/team-leader/senior all see everyone now (minus viewers) —
  // team leaders/seniors reach across every team, so they need full
  // visibility. A plain member sees just themselves.
  function productivityVisibleMembers(){
    if(isOwner() || isViewer() || isTeamLead() || isSenior()) return state.members.filter(m=>!m.isViewer);
    return state.members.filter(m=>m.id===session.id);
  }

  // Productivity formula: only Rev.0 drawings count at all, and only
  // certain task types count toward the rate — everything else (including
  // Coordination/RFI/Study/Modeling, and any non-Rev.0 revision) is 0.
  // RFP and QS count at face value; Clean Copy and As Built count at half
  // weight; SD depends on how it was made — CAD counts at face value, BIM
  // counts at 2.5x (BIM shop drawings represent proportionally more work).
  function taskProductivityUnitWeight(t){
    if(t.revisionNo !== 'Rev.0') return 0;
    switch(t.taskType){
      case 'RFP':
      case 'QS':
        return 1;
      case 'Clean Copy':
      case 'As Built':
        return 0.5;
      case 'SD':
        return t.sheetFormat==='BIM' ? 2.5 : 1;
      default:
        return 0;
    }
  }
  function taskProductivityWeight(t){
    const n = parseInt(t.numDrawings,10)||0;
    if(n<=0) return 0;
    return n * taskProductivityUnitWeight(t);
  }

  function computeProductivity(memberId, month){
    const weighted = doneTasksPool().filter(t=> t.assignee===memberId && (t.completedAt||'').slice(0,7)===month)
      .reduce((sum,t)=> sum + taskProductivityWeight(t), 0);
    const wd = logWorkdays.find(w=>w.memberId===memberId && w.month===month);
    const days = wd ? (parseInt(wd.days,10)||0) : 0;
    const rate = days>0 ? Math.round((weighted/days)*100)/100 : null;
    return {weighted, days, rate};
  }

  function renderProductivitySection(){
    const members = productivityVisibleMembers();
    let rows = members.map(m=> ({member:m, ...computeProductivity(m.id, logMonth)}));
    rows.sort((a,b)=> (b.rate??-1) - (a.rate??-1));
    const cardsHtml = rows.map((r,i)=>{
      const daysField = isOwner()
        ? `<input type="number" min="0" class="wd-input" data-member="${r.member.id}" value="${r.days}">`
        : `<span>${r.days}</span>`;
      return `
      <div class="prod-card">
        <div class="prod-rank">#${i+1}</div>
        <div class="prod-name">${escapeHtml(r.member.name)}</div>
        <div class="prod-rate">${r.rate!==null ? r.rate : '—'}</div>
        <div class="prod-rate-lbl">weighted score / day</div>
        <div class="prod-row"><span>Weighted score this month</span><span>${r.weighted}</span></div>
        <div class="prod-row"><span>Work days</span>${daysField}</div>
      </div>`;
    }).join('');
    return `
      <div class="dash-card">
        <h3>Engineer Productivity</h3>
        <div style="margin-bottom:14px;">
          <input type="month" id="logMonthPicker" value="${logMonth}" style="padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;">
          ${isOwner() ? '<span style="margin-left:10px;font-size:11px;color:var(--text-dim-on-ink);">Enter each engineer\'s work days for the selected month to compute their rate.</span>' : ''}
        </div>
        <div style="font-size:11px;color:var(--text-dim-on-ink);margin-bottom:14px;">Only Rev.0 drawings count, and only RFP/QS (×1), Clean Copy/As Built (×0.5), and SD (CAD ×1, BIM ×2.5) contribute to the score.</div>
        <div class="prod-grid">${cardsHtml || '<div class="notif-empty">No engineers to show.</div>'}</div>
      </div>
    `;
  }

  // ---------- DATA SYNC (owner only) ----------
  // Project Progress and Analysis are built from Excel files that live on the
  // owner's PC / network drive (the hosted server can't reach them). When the
  // owner presses a Sync button, THIS browser reads the files (File System
  // Access API — Chrome/Edge), summarises them, and uploads the summary.
  // The Excel reader (SheetJS) is only downloaded the first time Sync is used.
  const XLSX_URL = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
  const XLSX_SRI = 'sha384-vtjasyidUo0kW94K5MXDXntzOJpQgBKXmE7e2Ga4LG0skTTLeBi97eFAXsqewJjw';
  let xlsxPromise = null;
  function loadXlsxLib(){
    if(window.XLSX) return Promise.resolve(window.XLSX);
    if(!xlsxPromise) xlsxPromise = new Promise((resolve, reject)=>{
      const s = document.createElement('script');
      s.src = XLSX_URL; s.integrity = XLSX_SRI; s.crossOrigin = 'anonymous';
      s.onload = ()=> resolve(window.XLSX);
      s.onerror = ()=>{ xlsxPromise = null; reject(new Error('Could not load the Excel reader (it needs access to cdnjs.cloudflare.com).')); };
      document.head.appendChild(s);
    });
    return xlsxPromise;
  }
  // The chosen file/folder is remembered (IndexedDB) so the next Sync is one click.
  function idbOpen(){ return new Promise((res, rej)=>{ const r = indexedDB.open('click-sync', 1); r.onupgradeneeded = ()=> r.result.createObjectStore('h'); r.onsuccess = ()=> res(r.result); r.onerror = ()=> rej(r.error); }); }
  async function idbGet(k){ try{ const db = await idbOpen(); return await new Promise(res=>{ const q = db.transaction('h').objectStore('h').get(k); q.onsuccess = ()=> res(q.result || null); q.onerror = ()=> res(null); }); }catch(e){ return null; } }
  async function idbSet(k, v){ try{ const db = await idbOpen(); await new Promise(res=>{ const t = db.transaction('h', 'readwrite'); t.objectStore('h').put(v, k); t.oncomplete = ()=> res(); t.onerror = ()=> res(); }); }catch(e){} }
  async function syncPick(kind, forcePick, keyName){
    if(!(window.showOpenFilePicker && window.showDirectoryPicker)) throw new Error('Sync needs Chrome or Edge on a computer.');
    const key = keyName || (kind === 'file' ? 'dashboardFile' : 'teamDir');
    if(!forcePick){
      const saved = await idbGet(key);
      if(saved){
        try{
          let perm = await saved.queryPermission({mode: 'read'});
          if(perm !== 'granted') perm = await saved.requestPermission({mode: 'read'});
          if(perm === 'granted'){
            // The remembered file / folder may have been moved, renamed or its drive disconnected since:
            // check it still opens, otherwise fall through and ask for it again.
            if(saved.kind === 'file') await saved.getFile(); else await saved.entries().next();
            return saved;
          }
        }catch(e){}
      }
    }
    const h = kind === 'file'
      ? (await window.showOpenFilePicker({multiple: false, types: [{description: 'Excel workbook', accept: {'application/vnd.ms-excel.sheet.macroEnabled.12': ['.xlsm'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx']}}]}))[0]
      : await window.showDirectoryPicker({mode: 'read'});
    await idbSet(key, h);
    return h;
  }
  async function runSync(btn, fn){
    if(btn.disabled) return;
    const old = btn.textContent;
    btn.disabled = true;
    try{ await fn(msg=>{ btn.textContent = msg; }); }
    catch(e){
      if(e && e.name === 'AbortError') return;
      if(e && e.name === 'NotFoundError') alert('A file or folder this Sync needs could not be found (it was moved, renamed or deleted, or its drive is not connected).\n\nPress "change source" / "change salary file" next to the button and pick it again.');
      else alert((e && e.message) || String(e));
    }
    finally{ btn.disabled = false; btn.textContent = old; }
  }
  const xlNorm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const xlNum = v => { const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, '')); return isFinite(n) ? n : 0; };
  // Column positions by header name (case/space-insensitive) in an Excel table's first row.
  function xlColumns(headerRow, names){
    const idx = {};
    const lower = headerRow.map(h => xlNorm(h).toLowerCase());
    names.forEach(n => { idx[n] = lower.indexOf(n); });
    return idx;
  }
  // Excel date (a serial number, or text) -> 'YYYY-MM'.
  function xlMonth(v){
    if(typeof v === 'number' && v > 20000 && v < 80000){
      const d = new Date(Math.round((v - 25569) * 86400000));
      return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
    }
    if(typeof v === 'string' && v.trim()){
      const m = /^(\d{4})-(\d{2})/.exec(v.trim());
      if(m) return m[1] + '-' + m[2];
      const t = Date.parse(v);
      if(!isNaN(t)){ const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); }
    }
    return '';
  }
  const fmtHrs = h => (Math.round((h || 0) * 10) / 10).toLocaleString('en-US');
  const fmtMonthLabel = m => { const [y, mo] = m.split('-'); return ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+mo - 1] + ' ' + y; };
  const fmtSyncedAt = iso => iso ? new Date(iso).toLocaleString() : '';

  // Dashboard.xlsx -> one row per (Project, Package) summed from its "Database" sheet.
  async function syncProgress(setLabel, forcePick){
    const handle = await syncPick('file', forcePick);
    setLabel('Reading…');
    const file = await handle.getFile();
    const XLSX = await loadXlsxLib();
    const wb = XLSX.read(await file.arrayBuffer(), {type: 'array', sheets: 'Database'});
    const ws = wb.Sheets && wb.Sheets['Database'];
    if(!ws) throw new Error('That workbook has no "Database" sheet. Pick D:\\Production\\Dashboard.xlsx.');
    const aoa = XLSX.utils.sheet_to_json(ws, {header: 1, raw: true, defval: ''});
    const c = xlColumns(aoa[0] || [], ['project', 'package', 'no of drawings', 'submitted', 'approved', 'rejected', 'pending', 'remaining']);
    if(c['project'] < 0 || c['package'] < 0 || c['no of drawings'] < 0) throw new Error('The "Database" sheet doesn\'t have the Project / Package / No of drawings columns.');
    const by = {};
    for(let i = 1; i < aoa.length; i++){
      const r = aoa[i];
      const zone = xlNorm(r[c['project']]);
      if(!zone) continue;
      const project = xlNorm(r[c['package']]) || '(No package)';
      const k = zone.toLowerCase() + '|' + project.toLowerCase();
      const o = by[k] = by[k] || {zone, project, total: 0, submitted: 0, approved: 0, rejected: 0, pending: 0, remaining: 0};
      o.total += xlNum(r[c['no of drawings']]);
      ['submitted', 'approved', 'rejected', 'pending', 'remaining'].forEach(f => { if(c[f] >= 0) o[f] += xlNum(r[c[f]]); });
    }
    const rows = Object.values(by);
    setLabel('Uploading…');
    const res = await api('POST', '/api/sync/progress', {rows});
    alert('Synced ' + res.saved + ' projects from ' + file.name + '.');
  }

  // Weighted drawings, same idea as the Productivity formula: only REV.0 counts; SD BIM = 2.5,
  // SD CAD = 1, RFP / QS = 1, Clean Copy / As Built = 0.5; every other type (RFI, Modeling, Coordination,
  // Review, Design Check…) = 0. Drawings still "on progress" (DWGS Status) are not counted yet.
  function weightedDrawings(type, subtype, rev, n, status){
    if(!(n > 0)) return 0;
    if(!/^rev\.? ?0$/i.test(rev)) return 0;
    if(/on progress/i.test(status)) return 0;
    const t = type.toLowerCase().replace(/[^a-z]/g, '');
    if(t === 'shopdrawings') return n * (/bim/i.test(subtype) ? 2.5 : 1);
    if(t === 'rfp' || t === 'qs') return n;
    if(t === 'cleancopy' || t === 'asbuilt') return n * 0.5;
    return 0;
  }
  // Team folder of Daily Report workbooks -> Normal Hours + weighted drawings per (person, month, project, type, rev).
  // The picked folder is "Architectural", which holds "Team" (current engineers) and "OLD"
  // (people who left). If someone picks "Team" itself, just that folder is read.
  async function dailyReportDirs(root){
    let team = null;
    try{ team = await root.getDirectoryHandle('Team'); }catch(e){}
    if(!team) return [root];
    const dirs = [team];
    try{ dirs.push(await root.getDirectoryHandle('OLD')); }catch(e){}
    return dirs;
  }
  // Daily Report "Project" + "Area / Zone" -> the package name the Dashboard uses ('' = can't tell).
  function fcPackage(project, area){
    const p = xlNorm(project).toLowerCase(), a = xlNorm(area).toLowerCase();
    const direct = {evia: 'Evia', rhodes: 'Rhodes', skala: 'Skala', lvls: 'Levels', levels: 'Levels', aliva: 'Aliva', cop: 'COP', 'mv 1.1': 'MV1 Extension', kingsway: 'Kingsway'};
    if(direct[p]) return direct[p];
    const first = rules => { const hit = rules.find(r => r[0].test(a)); return hit ? hit[1] : ''; };
    if(/october/.test(p)) return first([[/king/, 'Kingsway'], [/mountain|moubtan/, 'Mountain park'], [/commercial/, 'Commercial building'], [/lagoon|ivl|ivp|ivb/, 'ICO-Lagoon'], [/skala/, 'Skala'],
      [/club|p0?o?[35]|podium|^al$|^ar$|^cr|^dr$|b\.(al|cr)|building (al|ar|cr|dr)|basement/, 'ICO-Club District']]);
    if(/new cairo/.test(p)) return first([[/heart/, 'Heart Work'], [/body/, 'Body'], [/club|2-4-6|^ug|d\*|sports/, 'ICNC-Club District'], [/old lagoon|podium 0?[345]\b|building b\b/, 'ICNC-Old Lagoon'],
      [/building [fghi]|podium (1[789]|20)|lagoon/, 'ICNC-New Lagoon']]);
    return '';
  }
  async function readHours(root, XLSX, setLabel){
    const handles = [];
    for(const dir of await dailyReportDirs(root)){
      for await (const [name, h] of dir.entries()){
        if(h.kind === 'file' && /\.xls[xm]$/i.test(name) && !name.startsWith('~$')) handles.push(h);
      }
    }
    if(!handles.length) throw new Error('No Excel files found. Pick the "Architectural" folder of the Daily Reports (the one that contains "Team" and "OLD").');
    handles.sort((a, b) => a.name.localeCompare(b.name));
    const by = {}, skipped = [], fcBy = {};
    // For the Forecast: per (month, package) hours, new SD sheets and who worked on it.
    const fcAdd = (month, pkg, person, hours, sheets) => {
      const o = fcBy[month + '|' + pkg] = fcBy[month + '|' + pkg] || {month, pkg, hours: 0, sheets: 0, who: new Set()};
      o.hours += hours; o.sheets += sheets; if(hours > 0) o.who.add(person);
    };
    for(let i = 0; i < handles.length; i++){
      const h = handles[i];
      setLabel('Reading ' + (i + 1) + '/' + handles.length + '…');
      try{
        const wb = XLSX.read(await (await h.getFile()).arrayBuffer(), {type: 'array', sheets: 'Database'});
        const ws = wb.Sheets && wb.Sheets['Database'];
        if(!ws){ skipped.push(h.name + ' (no Database sheet)'); continue; }
        const aoa = XLSX.utils.sheet_to_json(ws, {header: 1, raw: true, defval: ''});
        const c = xlColumns(aoa[0] || [], ['date', 'project', 'type', 'subtype', 'rev no.', 'normal hours', 'no of dwgs', 'dwgs status', 'area / zone']);
        if(c['date'] < 0 || c['normal hours'] < 0){ skipped.push(h.name + ' (columns not found)'); continue; }
        const person = h.name.replace(/\.[^.]+$/, '');
        for(let r = 1; r < aoa.length; r++){
          const row = aoa[r];
          const hours = xlNum(row[c['normal hours']]);
          const nDw = c['no of dwgs'] >= 0 ? xlNum(row[c['no of dwgs']]) : 0;
          if(!(hours > 0) && !(nDw > 0)) continue;
          const month = xlMonth(row[c['date']]);
          if(!month) continue;
          // Hours with no project (leave, absence, permission…) are charged to Engineering Building.
          const project = (c['project'] >= 0 ? xlNorm(row[c['project']]) : '') || 'Engineering Building';
          const type = c['type'] >= 0 ? xlNorm(row[c['type']]) : '';
          const rev = c['rev no.'] >= 0 ? xlNorm(row[c['rev no.']]) : '';
          const k = [person, month, project, type, rev].join('|').toLowerCase();
          const o = by[k] = by[k] || {person, month, project, type, rev, hours: 0, dwgs: 0};
          const sub = c['subtype'] >= 0 ? xlNorm(row[c['subtype']]) : '';
          const st = c['dwgs status'] >= 0 ? xlNorm(row[c['dwgs status']]) : '';
          o.hours += Math.max(0, hours); o.dwgs += weightedDrawings(type, sub, rev, nDw, st);
          fcAdd(month, '*', person, Math.max(0, hours), 0);
          if(project.toLowerCase() !== 'engineering building'){
            const sheets = weightedDrawings(type, '', rev, nDw, st) && /^shop ?drawings$/i.test(type) ? nDw : 0;
            fcAdd(month, fcPackage(project, c['area / zone'] >= 0 ? row[c['area / zone']] : '') || '?', person, Math.max(0, hours), sheets);
          }
        }
      }catch(e){ skipped.push(h.name + ' (' + ((e && e.message) || 'unreadable') + ')'); }
    }
    const fc = Object.values(fcBy).map(o => ({month: o.month, pkg: o.pkg, hours: Math.round(o.hours * 100) / 100, sheets: o.sheets, people: o.who.size}));
    return {rows: Object.values(by), fc, skipped};
  }

  async function syncHours(setLabel, forcePick){
    const dir = await syncPick('dir', forcePick, 'archDir');
    const XLSX = await loadXlsxLib();
    const {rows, fc, skipped} = await readHours(dir, XLSX, setLabel);
    if(!rows.length) throw new Error('No hours found in those files.' + (skipped.length ? '\n\nSkipped:\n' + skipped.join('\n') : ''));
    setLabel('Uploading…');
    const res = await api('POST', '/api/sync/hours', {rows});
    await api('POST', '/api/sync/forecast', {rows: fc});
    fcData = null;
    alert('Synced ' + res.people + ' people (' + res.saved + ' summary rows).' + (skipped.length ? '\n\nSkipped:\n' + skipped.join('\n') : ''));
  }

  // "Salay track.xlsx", sheet "2026": one row per engineer with salary blocks side by side
  // (Basic / Car / Inflation / Total Gross / Net / Last Increase), each block dated in the row
  // above its header (e.g. Jun-26, Sep-26). We use "Total Gross" only.
  async function readSalaries(file, XLSX){
    const wb = XLSX.read(await file.arrayBuffer(), {type: 'array', sheets: '2026'});
    const ws = wb.Sheets && wb.Sheets['2026'];
    if(!ws) throw new Error('That workbook has no "2026" sheet. Pick D:\\Salary adjustment\\Salay track.xlsx.');
    const aoa = XLSX.utils.sheet_to_json(ws, {header: 1, raw: true, defval: ''});
    const low = row => row.map(v => xlNorm(v).toLowerCase());
    const hi = aoa.findIndex(r => low(r).includes('name'));
    if(hi < 0) throw new Error('Couldn\'t find the "Name" header in the 2026 sheet.');
    const head = low(aoa[hi]), dates = hi > 0 ? aoa[hi - 1] : [];
    const nameCol = head.indexOf('name');
    const blocks = [];
    head.forEach((h, gc) => {
      if(h !== 'total gross') return;
      let bc = -1;
      for(let j = gc - 1; j >= Math.max(0, gc - 4); j--){ if(head[j] === 'basic'){ bc = j; break; } }
      let month = '';
      for(let j = Math.max(0, bc >= 0 ? bc : gc - 3); j <= gc && !month; j++) month = xlMonth(dates[j]);
      if(month) blocks.push({gc, bc, month});
    });
    if(!blocks.length) throw new Error('Couldn\'t find dated "Total Gross" columns in the 2026 sheet.');
    const people = [];
    for(let r = hi + 1; r < aoa.length; r++){
      const name = xlNorm(aoa[r][nameCol]);
      if(!name) continue;
      const mine = blocks.map(b => ({month: b.month, gross: xlNum(aoa[r][b.gc]), basic: b.bc >= 0 ? xlNum(aoa[r][b.bc]) : 1}))
        .filter(b => b.gross > 0 && b.basic > 0) // a block without a basic salary is an unfinished one
        .sort((a, b) => a.month.localeCompare(b.month));
      people.push({name, blocks: mine});
    }
    // Every month is costed with the NEWEST salaries in the sheet (Sep-26 today); an engineer
    // without a salary in that newest block has no salary for costing.
    const latest = people.reduce((mx, p) => p.blocks.reduce((m, b) => b.month > m ? b.month : m, mx), '');
    people.forEach(p => { p.blocks = p.blocks.filter(b => b.month === latest); });
    people.latest = latest;
    return people;
  }
  // Same person written differently in the daily-report file name and the salary sheet.
  const SALARY_ALIASES = {'shrouq hassan': 'sherouq ibrahim'};
  // A salary row for an hours person: same full name, an alias, or a one-word salary name ("Aya")
  // that is exactly one person's first name.
  function matchSalary(person, salaries, allPersons){
    const key = s => xlNorm(s).toLowerCase();
    const want = SALARY_ALIASES[key(person)] || key(person);
    const exact = salaries.find(s => key(s.name) === want);
    if(exact) return exact;
    const first = key(person).split(' ')[0];
    const same = salaries.filter(s => !key(s.name).includes(' ') && key(s.name) === first);
    const peopleWithFirst = allPersons.filter(p => key(p).split(' ')[0] === first);
    return same.length === 1 && peopleWithFirst.length === 1 ? same[0] : null;
  }

  // Paid months with no daily-report hours (paid maternity leave): Yasmin Ibrahim is counted as having
  // worked Jan → Sep 2026 (9 months); Jun → Sep have no hours, so her salary is charged to Engineering Building.
  const COST_COVER = {'Yasmin Ibrahim': {from: '2026-01', to: '2026-09'}};
  const nextMonth = m => { let y = +m.slice(0, 4), mo = +m.slice(5, 7) + 1; if(mo > 12){ y++; mo = 1; } return y + '-' + String(mo).padStart(2, '0'); };
  // Engineering cost = each engineer's gross monthly salary spread over the hours they logged
  // that month (so a month's payroll is fully assigned to the projects/types they worked on).
  // Only completed months of 2026 are costed. Uploads the SUMMED result only — no names, no salaries.
  async function syncCost(setLabel, forcePick){
    const salFile = await syncPick('file', forcePick, 'salaryFile');
    const dir = await syncPick('dir', false, 'archDir');
    const XLSX = await loadXlsxLib();
    setLabel('Reading salaries…');
    const salaries = await readSalaries(await salFile.getFile(), XLSX);
    const {rows, skipped} = await readHours(dir, XLSX, setLabel);
    const persons = Array.from(new Set(rows.map(r => r.person)));
    const sal = {};
    persons.forEach(p => { sal[p] = matchSalary(p, salaries, persons); });
    const now = new Date(), cur = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
    // People with hours but no row in the salary sheet (e.g. engineers who left): ask for their
    // gross monthly salary once. It is kept only in this browser, never in the code or the sheet.
    const extra = (await idbGet('extraSalaries')) || {};
    const needs = persons.filter(p => !sal[p] && rows.some(r => r.person === p && r.hours > 0 && r.month >= '2026-01' && r.month < cur));
    let extraChanged = false;
    for(const p of needs){
      let v = extra[p];
      if(!(v > 0) || forcePick){
        const ans = prompt('No salary found for "' + p + '" in the salary sheet.\nEnter their gross monthly salary (leave empty to skip them):', v > 0 ? String(v) : '');
        if(ans !== null){ const n = parseFloat(String(ans).replace(/,/g, '')); if(n > 0){ v = n; extra[p] = n; extraChanged = true; } }
      }
      if(v > 0) sal[p] = {name: p, blocks: [{month: '', gross: v, basic: v}]};
    }
    if(extraChanged) await idbSet('extraSalaries', extra);
    const tot = {};
    rows.forEach(r => { const k = r.person + '|' + r.month; tot[k] = (tot[k] || 0) + r.hours; });
    // The owner's own monthly salary is loaded onto production cost too (the owner has no hours in the
    // daily reports, so each month's salary is spread over that month's logged hours, like everyone else's).
    // Asked once and kept only in this browser; "change salary file" asks again.
    let ownerSal = await idbGet('ownerSalary');
    if(!(ownerSal >= 0) || forcePick){
      const ans = prompt('Your own gross monthly salary, to be loaded onto the production cost (leave empty for none):', ownerSal > 0 ? String(ownerSal) : '');
      if(ans !== null){ const n = parseFloat(String(ans).replace(/,/g, '')); ownerSal = n > 0 ? n : 0; await idbSet('ownerSalary', ownerSal); }
    }
    if(!(ownerSal > 0)) ownerSal = 0;
    const by = {}, missing = new Set(), months = new Set(), monthHours = {};
    let cost = 0, ownerCost = 0;
    rows.forEach(r => {
      if(r.month < '2026-01' || r.month >= cur || !(r.hours > 0)) return;
      const b = sal[r.person] ? sal[r.person].blocks[0] : null;
      if(!b){ missing.add(r.person); return; }
      const c = b.gross * r.hours / tot[r.person + '|' + r.month];
      const k = [r.month, r.project, r.type, r.rev].join('|').toLowerCase();
      const o = by[k] = by[k] || {month: r.month, project: r.project, type: r.type, rev: r.rev, cost: 0, hours: 0, dwgs: 0};
      o.cost += c; o.hours += r.hours; o.dwgs += r.dwgs;
      cost += c; months.add(r.month); monthHours[r.month] = (monthHours[r.month] || 0) + r.hours;
    });
    if(ownerSal > 0) Object.values(by).forEach(o => { const s = ownerSal * o.hours / monthHours[o.month]; o.cost += s; ownerCost += s; });
    // Months that are paid but have no logged hours (paid leave): the monthly salary is charged to
    // Engineering Building in every month of the range that has no hours for that person. Added after the
    // owner's salary is spread, so it adds cost only (no hours, no drawings).
    const covered = [];
    Object.keys(COST_COVER).forEach(person => {
      const b = sal[person] ? sal[person].blocks[0] : null;
      if(!b) return;
      const c = COST_COVER[person];
      for(let m = c.from; m <= c.to; m = nextMonth(m)){
        if(m < '2026-01' || m >= cur || tot[person + '|' + m] > 0) continue;
        const k = [m, 'Engineering Building', '', ''].join('|').toLowerCase();
        const o = by[k] = by[k] || {month: m, project: 'Engineering Building', type: '', rev: '', cost: 0, hours: 0, dwgs: 0};
        o.cost += b.gross; cost += b.gross; months.add(m); covered.push(person + ' ' + m);
      }
    });
    const out = Object.values(by);
    if(!out.length){
      const ms = Array.from(new Set(rows.map(r => r.month))).sort();
      throw new Error('No cost could be calculated for the completed months of 2026.\n\nFolder read: "' + dir.name + '"\nSummary rows read from the daily reports: ' + rows.length + (ms.length ? ' (months ' + ms[0] + ' → ' + ms[ms.length - 1] + ')' : '')
        + '\nPeople found: ' + (persons.length ? persons.join(', ') : 'none')
        + (missing.size ? '\n\nNo salary found for: ' + Array.from(missing).join(', ') : '')
        + (skipped.length ? '\n\nSkipped files:\n' + skipped.join('\n') : '')
        + (!rows.length ? '\n\nNo hours were read — press "change source" next to ⟳ Sync from Daily Reports and pick the "Architectural" folder (the one that contains Team and OLD), then run Sync cost again.' : ''));
    }
    setLabel('Uploading…');
    const res = await api('POST', '/api/sync/costs', {rows: out});
    const ms = Array.from(months).sort();
    alert('Cost synced for ' + ms[0] + ' → ' + ms[ms.length - 1] + ' (' + res.saved + ' rows).\nUsing the ' + fmtMonthLabel(salaries.latest) + ' salaries (gross) for every month.\nEngineering salaries in that period: ' + Math.round(cost).toLocaleString('en-US') + (ownerSal > 0 ? '\nPlus your own salary loaded on top: ' + Math.round(ownerCost).toLocaleString('en-US') + '\nTotal production cost: ' + Math.round(cost + ownerCost).toLocaleString('en-US') : '\nYour own salary was not added.') + '\n(The current month is left out until it ends.)'
      + (covered.length ? '\n\nPaid months with no hours, charged to Engineering Building: ' + covered.join(', ') : '')
      + (missing.size ? '\n\nNo salary found for: ' + Array.from(missing).join(', ') + '\nTheir hours are not included in the cost.' : '')
      + (skipped.length ? '\n\nSkipped files:\n' + skipped.join('\n') : ''));
  }

  const syncBtnsHtml = (id, label, changeId, changeLabel) => `<span style="display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap;"><button type="button" class="primary-btn" id="${id}" style="font-size:11.5px;padding:6px 12px;">${label}</button><button type="button" class="gm-link" id="${changeId}" title="Choose a different file/folder next time">${changeLabel || "change source"}</button></span>`;

  // ---------- PROJECT PROGRESS TAB (its own tab — split out of Productivity) ----------
  // Numbers come from D:\Production\Dashboard.xlsx (its "Database" sheet), uploaded by the
  // owner's Sync button. Fetched lazily, only while this tab is open, and not on every poll.
  let ppLoaded = false;
  let ppFetchedAt = 0;
  let ppSyncedAt = '';
  let ppRows = [];
  let ppViewMode = 'zone'; // 'cards' | 'table' | 'zone'

  async function loadAndRenderProjectProgress(force){
    const el = document.getElementById('projectProgressView');
    if(!force && ppLoaded && Date.now() - ppFetchedAt < 60000 && el.innerHTML) return;
    if(!ppLoaded) el.innerHTML = skeletonHtml();
    try{
      const d = await api('GET', '/api/progress');
      const changed = !ppLoaded || d.syncedAt !== ppSyncedAt;
      ppRows = d.rows || []; ppSyncedAt = d.syncedAt || ''; ppLoaded = true; ppFetchedAt = Date.now();
      if(changed || force) renderProjectProgressView();
    }catch(e){
      if(!ppLoaded) el.innerHTML = `<div class="notif-empty">${escapeHtml(e.message)}</div>`;
    }
  }

  function ppStats(r){
    const total = r.total || 0;
    const subPct = total > 0 ? Math.max(0, Math.min(100, Math.round(r.submitted / total * 100))) : 0;
    const apprPct = total > 0 ? Math.max(0, Math.min(100, Math.round(r.approved / total * 100))) : 0;
    return {subPct, apprPct};
  }
  function ppBar(p){
    return `<div class="bar-track pp-stack" style="width:100%;" title="${p.apprPct}% approved · ${p.subPct}% submitted"><div class="bar-fill pp-sub" style="width:${p.subPct}%;"></div><div class="bar-fill" style="width:${p.apprPct}%;"></div></div>`;
  }

  function renderProgressCards(rows){
    const cards = rows.map(r=>{
      const p = ppStats(r);
      return `
      <div class="prog-card">
        <div class="prog-zone">${escapeHtml(r.zone)}</div>
        <div class="prog-name">${escapeHtml(r.project)}</div>
        ${ppBar(p)}
        <div class="prog-stats" style="margin-top:10px;">
          <span>${r.submitted} of ${r.total} submitted</span>
          <span><b>${p.subPct}%</b></span>
        </div>
        <div class="prog-stats" style="margin-top:6px;">
          <span>Approved: <b>${r.approved}</b></span>
          <span>Pending: <b>${r.pending}</b></span>
          <span>Remaining: <b>${r.remaining}</b></span>
        </div>
        ${r.rejected ? `<div class="prog-stats" style="margin-top:6px;"><span>Rejected: <b>${r.rejected}</b></span></div>` : ''}
      </div>`;
    }).join('');
    return `<div class="prog-grid">${cards || '<div class="notif-empty">No projects to show yet.</div>'}</div>`;
  }

  function renderProgressTable(rows){
    if(!rows.length) return '<div class="notif-empty">No projects to show yet.</div>';
    const sum = k => rows.reduce((s, r) => s + (r[k] || 0), 0);
    const tot = {zone: '', project: 'Total', total: sum('total'), submitted: sum('submitted'), approved: sum('approved'), rejected: sum('rejected'), pending: sum('pending'), remaining: sum('remaining')};
    const line = (r, strong) => {
      const p = ppStats(r);
      return `<tr${strong ? ' style="font-weight:700;"' : ''}>
        <td>${escapeHtml(r.zone)}</td><td>${escapeHtml(r.project)}</td>
        <td>${r.total}</td><td>${r.submitted}</td><td>${r.approved}</td><td>${r.pending}</td><td>${r.rejected}</td><td>${r.remaining}</td>
        <td style="display:flex;align-items:center;gap:8px;"><div style="width:90px;">${ppBar(p)}</div>${p.subPct}%</td>
      </tr>`;
    };
    return `
      <div style="overflow-x:auto;">
        <table class="dash-table">
          <thead><tr><th>Zone</th><th>Project</th><th>Drawings</th><th>Submitted</th><th>Approved</th><th>Pending</th><th>Rejected</th><th>Remaining</th><th>Progress</th></tr></thead>
          <tbody>${rows.map(r => line(r)).join('')}${line(tot, true)}</tbody>
        </table>
      </div>
    `;
  }

  // One summary bar for a group of projects (a zone, or all of them). Weighted by drawing
  // count: all submitted drawings over all drawings, not the average of the project percentages.
  function renderProgressOverall(label, rows, main){
    const sum = k => rows.reduce((s, r) => s + (r[k] || 0), 0);
    const t = {total: sum('total'), submitted: sum('submitted'), approved: sum('approved'), pending: sum('pending'), rejected: sum('rejected'), remaining: sum('remaining')};
    const p = ppStats(t);
    return `
      <div class="pp-overall${main ? ' pp-main' : ''}">
        <div class="pp-overall-head">
          <span class="pp-overall-label">${escapeHtml(label)}</span>
          <span><b>${p.subPct}%</b> submitted · ${p.apprPct}% approved</span>
        </div>
        ${ppBar(p)}
        <div class="prog-stats" style="margin-top:8px;justify-content:flex-start;gap:18px;flex-wrap:wrap;">
          <span>${t.submitted} of ${t.total} submitted</span>
          <span>Approved: <b>${t.approved}</b></span>
          <span>Pending: <b>${t.pending}</b></span>
          <span>Remaining: <b>${t.remaining}</b></span>
          ${t.rejected ? `<span>Rejected: <b>${t.rejected}</b></span>` : ''}
        </div>
      </div>`;
  }

  function renderProgressByZone(rows){
    if(!rows.length) return '<div class="notif-empty">No projects to show yet.</div>';
    const zones = Array.from(new Set(rows.map(r=>r.zone)));
    return zones.map(zone=>{
      const zr = rows.filter(r=>r.zone===zone);
      return `
      <div style="margin-bottom:22px;">
        ${renderProgressOverall(zone, zr)}
        ${renderProgressCards(zr)}
      </div>`;
    }).join('');
  }

  // ---------- Forecast (owner + viewers: it is built from the daily reports) ----------
  // Remaining drawings come from the Dashboard; delivery rate and engineers per package come
  // from the daily reports, averaged over the last 3 complete months.
  let fcData = null;   // {rows, syncedAt} | {error}
  let fcLoading = false;
  let fcEng = {};      // what-if: engineers typed in per project key
  const fcRound = v => Math.round(v * 10) / 10;
  const canSeeForecast = () => isOwner() || isViewer();
  // Management instruction (Dec 2026): these packages stop from 1 Jan 2027 for up to 4 months
  // (`months` is the length assumed until another is chosen on screen) and their engineers move
  // to the `moveTo` packages meanwhile. `pace` = percentage of their engineers the stopped
  // packages keep (0 = a full stop).
  const FC_SLOWDOWN = {from: '2027-01-01', minMonths: 1, months: 4, pace: 0, packages: ['ICNC-New Lagoon', 'Kingsway', 'Body', 'ICNC-Club District'],
    moveTo: ['Levels', 'Evia', 'ICO-Club District', 'ICO-Lagoon']};
  const FC_MAX_MONTHS = 4;
  let fcPace = {};     // what-if: pace % typed in per project key
  let fcExtra = {};    // what-if: engineers moved onto a project during the stop
  let fcSlowMonths = FC_SLOWDOWN.months;

  async function loadForecast(){
    if(fcLoading) return;
    fcLoading = true;
    try{ fcData = await api('GET', '/api/forecast'); }
    catch(e){ fcData = {error: e.message}; }
    fcLoading = false;
    if(ppViewMode === 'forecast') renderProjectProgressView();
  }

  function fcModel(data, progress, today){
    const rows = data.rows || [];
    const complete = Array.from(new Set(rows.filter(r => r.pkg === '*' && r.month < today.slice(0, 7)).map(r => r.month))).sort();
    const months = complete.slice(-3);
    if(!months.length) return null;
    // Stopped and receiving packages are measured on the months before the stop, so the move
    // isn't counted twice once the daily reports start showing it.
    const before = complete.filter(m => m < FC_SLOWDOWN.from.slice(0, 7)).slice(-3);
    const sum = (list, k) => list.reduce((s, r) => s + r[k], 0);
    const inWin = rows.filter(r => months.includes(r.month));
    const all = inWin.filter(r => r.pkg === '*'), proj = inWin.filter(r => r.pkg !== '*');
    const hoursPerEng = sum(all, 'hours') / sum(all, 'people');       // one engineer for one month
    if(!(hoursPerEng > 0)) return null;
    const projEngMonths = sum(proj, 'hours') / hoursPerEng;
    const avgPerEng = projEngMonths > 0 ? sum(proj, 'sheets') / projEngMonths : 0;
    const items = progress.filter(r => r.remaining > 0).map(r => {
      const inList = list => before.length > 0 && list.some(p => p.toLowerCase() === r.project.toLowerCase());
      const slowed = inList(FC_SLOWDOWN.packages), receiver = inList(FC_SLOWDOWN.moveTo);
      const win = slowed || receiver ? before : months, last = win[win.length - 1];
      const mine = rows.filter(x => win.includes(x.month) && x.pkg.toLowerCase() === r.project.toLowerCase());
      const engMonths = sum(mine, 'hours') / hoursPerEng, sheets = sum(mine, 'sheets');
      const lastRow = mine.find(x => x.month === last);
      // Too little time on it to judge a per-engineer rate: borrow the team's.
      const ownRate = sheets > 0 && engMonths >= 1.5;
      return {key: r.zone + '|' + r.project, zone: r.zone, project: r.project, remaining: r.remaining,
        slowed, receiver, basePace: slowed ? FC_SLOWDOWN.pace : 100,
        eng: engMonths / win.length, rate: sheets / win.length,
        perEng: ownRate ? sheets / engMonths : avgPerEng, ownRate,
        fewSheets: sheets > 0 && sheets < 20, people: lastRow ? lastRow.people : 0, lastMonth: last};
    }).sort((a, b) => b.remaining - a.remaining);
    return {months, hoursPerEng, avgPerEng, items, teamRate: sum(proj, 'sheets') / months.length,
      teamEng: projEngMonths / months.length, unnamed: sum(proj.filter(x => x.pkg === '?'), 'hours') / hoursPerEng / months.length};
  }

  // Engineers, sheets/month and pace for one project, honouring what was typed in.
  function fcPlan(it){
    const typed = fcEng[it.key], pace = fcPace[it.key] !== undefined ? fcPace[it.key] : it.basePace;
    const plan = typed === undefined ? {eng: it.eng, speed: it.rate} : {eng: typed, speed: typed * it.perEng};
    plan.keep = pace / 100;
    return plan;
  }

  // Engineers taken off the stopped packages are split over the receiving ones by their remaining
  // drawings; a number typed for a project replaces its share.
  function fcPlans(items){
    const plans = items.map(fcPlan);
    const freed = plans.reduce((s, p) => s + p.eng * (1 - p.keep), 0);
    const base = items.reduce((s, it) => s + (it.receiver ? it.remaining : 0), 0);
    items.forEach((it, i) => {
      const share = it.receiver && base > 0 ? freed * it.remaining / base : 0;
      plans[i].extra = fcExtra[it.key] !== undefined ? fcExtra[it.key] : share;
      plans[i].extraSpeed = plans[i].extra * it.perEng;
    });
    return {plans, freed};
  }

  // When the stop starts and ends, in months from today.
  function fcWindow(today, lasts){
    const from = parseIsoUTC(FC_SLOWDOWN.from), to = parseIsoUTC(FC_SLOWDOWN.from);
    to.setUTCMonth(to.getUTCMonth() + lasts);
    const away = d => Math.max(0, (d - parseIsoUTC(today)) / 86400000 / 30.44);
    return {start: away(from), end: away(to)};
  }

  // Months to finish: today's crew, then the stop (less its own crew, plus any moved in), then
  // today's crew again.
  function fcMonths(remaining, plan, win){
    const early = plan.speed * win.start;
    if(plan.speed > 0 && remaining <= early) return remaining / plan.speed;
    const speed = plan.speed * plan.keep + plan.extraSpeed;
    const during = speed * (win.end - win.start), left = remaining - early;
    if(speed > 0 && left <= during) return win.start + left / speed;
    return plan.speed > 0 ? win.end + (left - during) / plan.speed : null;
  }

  // "If freed engineers move on": engineers leaving a finished or slowed project are shared
  // among the ones running at full pace, in proportion to the engineers already on them.
  function fcRedistribute(items, plans, win){
    const left = items.map(it => it.remaining), done = items.map(() => null);
    const all = items.map((_, i) => i);
    const can = i => left[i] > 1e-6 && ((plans[i].speed > 0 && plans[i].eng > 0) || plans[i].extraSpeed > 0);
    const pool = all.filter(i => can(i) && plans[i].speed > 0 && plans[i].eng > 0).reduce((s, i) => s + plans[i].eng, 0);
    let t = 0;
    for(;;){
      const run = all.filter(can);
      if(!run.length) break;
      const slowOn = t >= win.start - 1e-9 && t < win.end - 1e-9;
      const slow = slowOn ? run.filter(i => plans[i].keep < 1) : [];
      const crew = i => slowOn ? plans[i].eng * plans[i].keep + plans[i].extra : plans[i].eng;
      const pace = i => slowOn ? plans[i].speed * plans[i].keep + plans[i].extraSpeed : plans[i].speed;
      const act = run.filter(i => pace(i) > 0);
      const free = pool - slow.reduce((s, i) => s + crew(i), 0);
      const share = act.filter(i => !slow.includes(i)).reduce((s, i) => s + crew(i), 0);
      const speeds = act.map(i => pace(i) * (slow.includes(i) ? 1 : free / share));
      const boundary = t < win.start - 1e-9 ? win.start : slowOn ? win.end : Infinity;
      const step = Math.min(boundary - t, ...act.map((i, n) => left[i] / speeds[n]));
      if(!isFinite(step)) break;
      t += step;
      act.forEach((i, n) => { left[i] -= step * speeds[n]; if(left[i] <= 1e-6){ left[i] = 0; done[i] = t; } });
    }
    return done;
  }

  function fcWhen(months, today){
    if(months === null || !isFinite(months)) return '—';
    if(months > 60) return 'over 5 years';
    const d = parseIsoUTC(today);
    d.setUTCDate(d.getUTCDate() + Math.round(months * 30.44));
    return d.toLocaleDateString('en-US', {month: 'short', year: 'numeric', timeZone: 'UTC'});
  }

  // The numbers that change while engineers or pace are being typed in.
  function fcResults(model, today){
    const win = fcWindow(today, fcSlowMonths);
    const {plans, freed} = fcPlans(model.items);
    const moved = fcRedistribute(model.items, plans, win);
    const finishIf = (i, lasts) => fcWhen(fcMonths(model.items[i].remaining, plans[i], fcWindow(today, lasts)), today);
    const latest = isSlow => {
      const list = moved.filter((m, i) => m !== null && (plans[i].keep < 1) === isSlow);
      return list.length ? fcWhen(Math.max(...list), today) : '—';
    };
    return {
      rows: model.items.map((it, i) => {
        const months = fcMonths(it.remaining, plans[i], win);
        const slow = plans[i].keep < 1;
        const range = (slow || plans[i].extra > 0) && months !== null ? `stop ${FC_SLOWDOWN.minMonths} mo: ${finishIf(i, FC_SLOWDOWN.minMonths)} · ${FC_MAX_MONTHS} mo: ${finishIf(i, FC_MAX_MONTHS)}` : '';
        return {months: months === null ? '—' : fcRound(months), finish: fcWhen(months, today), range,
          moved: fcWhen(moved[i], today), pace: slow ? fcRound(plans[i].eng * plans[i].keep) + ' eng.' : '', extra: fcRound(plans[i].extra)};
      }),
      engTotal: plans.reduce((s, p) => s + p.eng, 0),
      freed: fcRound(plans.reduce((s, p) => s + p.extra, 0)) + ' of ' + fcRound(freed),
      fullDone: latest(false), slowDone: latest(true)
    };
  }

  function renderForecast(){
    if(!fcData){ loadForecast(); return '<div class="notif-empty">Loading…</div>'; }
    if(fcData.error) return `<div class="notif-empty">${escapeHtml(fcData.error)}</div>`;
    const today = todayStr();
    const model = fcModel(fcData, ppRows, today);
    const syncBtn = isOwner() ? syncBtnsHtml('fcSyncBtn', '⟳ Sync Daily Reports', 'fcChangeSrcBtn') : '';
    if(!model) return `<div class="notif-empty">${isOwner() ? 'No daily-report data for the forecast yet — press “Sync Daily Reports” and choose the Architectural folder.' : 'The forecast hasn\'t been synced yet.'}</div><div style="display:flex;gap:10px;">${syncBtn}</div>`;
    if(!model.items.length) return '<div class="notif-empty">Nothing is remaining on any project.</div>';
    const res = fcResults(model, today);
    const remaining = model.items.reduce((s, it) => s + it.remaining, 0);
    const slowedLeft = model.items.reduce((s, it) => s + (it.slowed ? it.remaining : 0), 0);
    const startLabel = fmtMonthLabel(FC_SLOWDOWN.from.slice(0, 7));
    const trs = model.items.map((it, i) => {
      const r = res.rows[i], typed = fcEng[it.key];
      const note = !(it.rate > 0) ? '<div class="fc-note">no new sheets lately — team average used if you add engineers</div>'
        : !it.ownRate ? '<div class="fc-note">very little time on it — rough estimate</div>'
        : it.fewSheets ? '<div class="fc-note">few sheets — rough estimate</div>' : '';
      return `<tr>
        <td><b>${escapeHtml(it.project)}</b>${it.slowed ? ` <span class="fc-slow">${it.basePace ? 'slow down' : 'stop'}</span>` : ''}${it.receiver ? ' <span class="fc-gets">gets engineers</span>' : ''}<div class="fc-note">${escapeHtml(it.zone)}</div>${note}</td>
        <td>${it.remaining}</td>
        <td>${fcRound(it.eng)}<div class="fc-note">${it.people} ${it.people === 1 ? 'person' : 'people'} in ${escapeHtml(fmtMonthLabel(it.lastMonth))}</div></td>
        <td>${fcRound(it.rate)}</td>
        <td>${it.ownRate ? fcRound(it.perEng) : '—'}</td>
        <td><input type="number" class="target-input fc-eng" min="0" max="50" step="0.5" data-key="${escapeHtml(it.key)}" value="${typed === undefined ? fcRound(it.eng) : typed}"></td>
        <td><input type="number" class="target-input fc-pace" min="0" max="100" step="10" data-key="${escapeHtml(it.key)}" value="${fcPace[it.key] !== undefined ? fcPace[it.key] : it.basePace}"><div class="fc-note fc-after">${r.pace}</div></td>
        <td><input type="number" class="target-input fc-extra" min="0" max="50" step="0.5" data-key="${escapeHtml(it.key)}" value="${fcExtra[it.key] !== undefined ? fcExtra[it.key] : r.extra}"></td>
        <td class="fc-months">${r.months}</td>
        <td class="fc-finish"><b>${r.finish}</b><div class="fc-note fc-range">${r.range}</div></td>
        <td class="fc-moved">${r.moved}</td>
      </tr>`;
    }).join('');
    return `
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px;">${syncBtn}
        <span class="fc-note">Stop lasts</span>
        <div class="gantt-toggle-group">${[1, 2, 3, 4].map(m => `<button type="button" class="gantt-toggle-btn fc-dur ${fcSlowMonths === m ? 'active' : ''}" data-months="${m}">${m} mo</button>`).join('')}</div>
        <button type="button" class="gantt-toggle-btn" id="fcResetBtn">Reset my changes</button>
      </div>
      <div class="pp-overall pp-main">
        <div class="pp-overall-head">
          <span class="pp-overall-label">If freed engineers move on — full-pace projects finished by</span>
          <span><b id="fcFullDone">${res.fullDone}</b></span>
        </div>
        <div class="prog-stats" style="justify-content:flex-start;gap:18px;flex-wrap:wrap;">
          <span>Stopped projects finished by: <b id="fcSlowDone">${res.slowDone}</b></span>
          <span>Engineers moved during the stop: <b id="fcMoved">${res.freed}</b></span>
          <span>Remaining: <b>${remaining}</b> drawings (${slowedLeft} in stopped projects)</span>
          <span>Team rate: <b>${fcRound(model.teamRate)}</b> sheets / month</span>
          <span>Engineers on projects: <b>${fcRound(model.teamEng)}</b> · in the table below: <b id="fcEngTotal">${fcRound(res.engTotal)}</b></span>
        </div>
      </div>
      <div style="overflow-x:auto;">
        <table class="dash-table">
          <thead><tr><th>Project</th><th>Remaining</th><th>Engineers now</th><th>Sheets / month</th><th>Sheets / engineer</th><th>Engineers (change me)</th><th>Pace % during stop</th><th>Extra eng. during stop</th><th>Months</th><th>Finish</th><th>If freed engineers move on</th></tr></thead>
          <tbody>${trs}</tbody>
        </table>
      </div>
      <div class="fc-note" style="margin-top:12px;">
        Based on the daily reports of ${model.months.map(m => escapeHtml(fmtMonthLabel(m))).join(', ')}${fcData.syncedAt ? ' (synced ' + escapeHtml(fmtSyncedAt(fcData.syncedAt)) + ')' : ''}.
        One engineer = ${Math.round(model.hoursPerEng)} logged hours a month. Sheets = new (Rev.0) shop-drawing sheets, which can run ahead of the Dashboard's submitted count.
        From ${escapeHtml(startLabel)} for ${fcSlowMonths} month${fcSlowMonths > 1 ? 's' : ''}: ${escapeHtml(FC_SLOWDOWN.packages.join(', '))} ${FC_SLOWDOWN.pace ? `keep ${FC_SLOWDOWN.pace}% of their engineers` : 'stop'}; the freed engineers work on ${escapeHtml(FC_SLOWDOWN.moveTo.join(', '))} (split by remaining drawings, at each project's usual rate from day one), then go back.
        ${model.unnamed >= 0.05 ? fcRound(model.unnamed) + ' engineers\' time names no package and is in no row (it still counts in the team rate). ' : ''}
        Remaining = not yet submitted; rework and new scope are not added. These are estimates, not commitments.
      </div>`;
  }

  function wireForecast(){
    const sync = document.getElementById('fcSyncBtn'), change = document.getElementById('fcChangeSrcBtn');
    const go = force => runSync(sync, async setLabel => { await syncHours(setLabel, force); await loadForecast(); });
    if(sync) sync.addEventListener('click', ()=> go(false));
    if(change) change.addEventListener('click', ()=> go(true));
    const reset = document.getElementById('fcResetBtn');
    if(reset) reset.addEventListener('click', ()=>{ fcEng = {}; fcPace = {}; fcExtra = {}; fcSlowMonths = FC_SLOWDOWN.months; renderProjectProgressView(); });
    document.querySelectorAll('#projectProgressView .fc-dur').forEach(b => b.addEventListener('click', ()=>{ fcSlowMonths = +b.dataset.months; renderProjectProgressView(); }));
    const inputs = Array.from(document.querySelectorAll('#projectProgressView .fc-eng, #projectProgressView .fc-pace, #projectProgressView .fc-extra'));
    inputs.forEach(inp => inp.addEventListener('input', ()=>{
      const isPace = inp.classList.contains('fc-pace');
      const store = isPace ? fcPace : inp.classList.contains('fc-extra') ? fcExtra : fcEng;
      const v = parseFloat(inp.value);
      if(v >= 0) store[inp.dataset.key] = Math.min(v, isPace ? 100 : 50); else delete store[inp.dataset.key];
      // Only the results are rewritten, so the box being typed in keeps its focus.
      const today = todayStr(), res = fcResults(fcModel(fcData, ppRows, today), today);
      Array.from(document.querySelectorAll('#projectProgressView .fc-eng')).forEach((box, i) => {
        const tr = box.closest('tr');
        tr.querySelector('.fc-months').textContent = res.rows[i].months;
        tr.querySelector('.fc-finish b').textContent = res.rows[i].finish;
        tr.querySelector('.fc-moved').textContent = res.rows[i].moved;
        tr.querySelector('.fc-after').textContent = res.rows[i].pace;
        tr.querySelector('.fc-range').textContent = res.rows[i].range;
        const extra = tr.querySelector('.fc-extra');
        if(extra !== inp && fcExtra[extra.dataset.key] === undefined) extra.value = res.rows[i].extra;
      });
      document.getElementById('fcEngTotal').textContent = fcRound(res.engTotal);
      document.getElementById('fcFullDone').textContent = res.fullDone;
      document.getElementById('fcSlowDone').textContent = res.slowDone;
      document.getElementById('fcMoved').textContent = res.freed;
    }));
  }


  function renderProjectProgressView(){
    const el = document.getElementById('projectProgressView');
    if(ppViewMode === 'forecast' && !canSeeForecast()) ppViewMode = 'zone';
    const rows = ppRows.slice();
    const body = !rows.length
      ? `<div class="notif-empty">${isOwner() ? 'No data yet — press “Sync from Dashboard” and choose D:\\Production\\Dashboard.xlsx.' : 'Project progress hasn\'t been synced yet.'}</div>`
      : ppViewMode==='forecast' ? renderForecast()
      : ppViewMode==='table' ? renderProgressTable(rows)
      : ppViewMode==='cards' ? renderProgressCards(rows)
      : renderProgressByZone(rows);
    el.innerHTML = `
      <div class="dash-card">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
          <h3 style="margin:0;">Project Progress</h3>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
            ${isOwner() ? syncBtnsHtml('ppSyncBtn', '⟳ Sync from Dashboard', 'ppChangeSrcBtn') : ''}
            <div class="gantt-toggle-group">
              <button class="gantt-toggle-btn ${ppViewMode==='cards'?'active':''}" id="ppModeCardsBtn">Cards</button>
              <button class="gantt-toggle-btn ${ppViewMode==='table'?'active':''}" id="ppModeTableBtn">Table</button>
              <button class="gantt-toggle-btn ${ppViewMode==='zone'?'active':''}" id="ppModeZoneBtn">By zone</button>
              ${canSeeForecast() ? `<button class="gantt-toggle-btn ${ppViewMode==='forecast'?'active':''}" id="ppModeForecastBtn">Forecast</button>` : ''}
            </div>
          </div>
        </div>
        <div style="font-size:11px;color:var(--text-dim-on-ink);margin:10px 0 14px;">From the Production Dashboard workbook (its Database sheet)${ppSyncedAt ? ' · last synced ' + escapeHtml(fmtSyncedAt(ppSyncedAt)) : ''}. The bar shows <b>submitted</b> drawings out of the total number of drawings; the darker part is <b>approved</b>.</div>
        ${rows.length ? renderProgressOverall('All projects', rows, true) : ''}
        ${body}
      </div>
    `;
    wireProjectProgressInteractions();
  }

  function wireProjectProgressInteractions(){
    document.getElementById('ppModeCardsBtn').addEventListener('click', ()=>{ ppViewMode='cards'; renderProjectProgressView(); });
    document.getElementById('ppModeTableBtn').addEventListener('click', ()=>{ ppViewMode='table'; renderProjectProgressView(); });
    document.getElementById('ppModeZoneBtn').addEventListener('click', ()=>{ ppViewMode='zone'; renderProjectProgressView(); });
    const forecastBtn = document.getElementById('ppModeForecastBtn');
    // Fetched again on each visit, so a sync done on the Analysis tab shows up.
    if(forecastBtn) forecastBtn.addEventListener('click', ()=>{ ppViewMode='forecast'; fcData=null; renderProjectProgressView(); });
    wireForecast();
    const sync = document.getElementById('ppSyncBtn'), change = document.getElementById('ppChangeSrcBtn');
    const go = force => runSync(sync, async setLabel => { await syncProgress(setLabel, force); await loadAndRenderProjectProgress(true); });
    if(sync) sync.addEventListener('click', ()=> go(false));
    if(change) change.addEventListener('click', ()=> go(true));
  }

  // ---------- ANALYSIS TAB: hours (and cost) per project, from the team's Daily Report workbooks ----------
  // Owner's Sync reads every workbook in the Team folder and uploads Normal Hours + drawings
  // summed per (person, month, project, type, rev). Visible to owner / viewers / leaders / seniors.
  // The OWNER also gets cost columns (see syncCost): gross salaries spread over logged hours.
  let anLoaded = false, anLoading = false, anFetchedAt = 0;
  let anData = {rows: [], syncedAt: ''};
  let anCost = null;       // {rows, syncedAt} — owner only
  let anFilters = {from: '', to: '', person: '', project: '', type: '', rev: ''};
  let anMode = 'project';  // 'project' | 'type' | 'month'
  let anMetric = 'hours';  // month view: 'hours' | 'dwgs' | 'hpd' | 'cost' | 'cpd'
  let anOpen = new Set();  // expanded rows
  const anInputStyle = 'padding:6px 8px;border-radius:3px;border:1px solid var(--line-on-ink);background:var(--ink);color:var(--text-on-ink);font-size:12px;';
  const anBlankFilters = () => ({from: '', to: '', person: '', project: '', type: '', rev: ''});
  const anTypeLabel = t => /^shop drawings$/i.test(t) ? 'Shop Drawings (SD)' : t;
  // Overhead / support work is reported as one "Engineering Building" type: rows with no type, plus
  // Review, Design Check, DR RF UP and As Built.
  const AN_OVERHEAD_TYPES = ['(no type)', 'review', 'design check', 'dr rf up', 'as built'];
  const anGroupType = t => AN_OVERHEAD_TYPES.indexOf(String(t || '').trim().toLowerCase()) >= 0 ? 'Engineering Building' : t;
  const anGroupRows = rows => (rows || []).map(r => Object.assign({}, r, {type: anGroupType(r.type)}));
  const fmtMoney = v => Math.round(v || 0).toLocaleString('en-US');
  const fmtRatio = v => v == null ? '—' : (Math.round(v * 10) / 10).toLocaleString('en-US');
  const fmtDwgs = v => v > 0 ? fmtHrs(v) : '—';

  function clearAnalysis(){
    anLoaded = false; anLoading = false; anFetchedAt = 0; anData = {rows: [], syncedAt: ''}; anCost = null;
    anFilters = anBlankFilters(); anMode = 'project'; anMetric = 'hours'; anOpen = new Set();
    ppLoaded = false; ppFetchedAt = 0; ppSyncedAt = ''; ppRows = [];
    fcData = null; fcEng = {}; fcPace = {}; fcExtra = {}; fcSlowMonths = FC_SLOWDOWN.months; ppViewMode = 'zone';
    const a = document.getElementById('analysisView'); if(a) a.innerHTML = '';
    const p = document.getElementById('projectProgressView'); if(p) p.innerHTML = '';
  }

  async function renderAnalysisTab(force){
    const el = document.getElementById('analysisView');
    if(anLoading) return;
    if(!force && anLoaded && Date.now() - anFetchedAt < 60000 && el.innerHTML) return;
    anLoading = true;
    if(!anLoaded) el.innerHTML = skeletonHtml();
    try{
      const [d, c] = await Promise.all([
        api('GET', '/api/hours'),
        (isOwner() || isViewer()) ? api('GET', '/api/costs').catch(() => null) : Promise.resolve(null)
      ]);
      const changed = !anLoaded || d.syncedAt !== anData.syncedAt || (c && c.syncedAt) !== (anCost && anCost.syncedAt);
      anData = {rows: anGroupRows(d.rows), syncedAt: d.syncedAt || ''}; anCost = c ? Object.assign({}, c, {rows: anGroupRows(c.rows)}) : null; anLoaded = true; anFetchedAt = Date.now();
      if(changed || force) drawAnalysis();
    }catch(e){
      if(!anLoaded) el.innerHTML = `<div class="notif-empty">${escapeHtml(e.message)}</div>`;
    }finally{ anLoading = false; }
  }

  // Cost is only shown to the owner, only when synced, and not when filtering to one person
  // (the cost data carries no names).
  const anCostOn = () => (isOwner() || isViewer()) && !!anCost && !!anCost.rows.length && !anFilters.person;
  function anPass(r, withPerson){
    const f = anFilters;
    return (!f.from || r.month >= f.from) && (!f.to || r.month <= f.to) && (!f.project || r.project === f.project)
      && (!f.type || r.type === f.type) && (!f.rev || r.rev === f.rev) && (!withPerson || !f.person || r.person === f.person);
  }
  // Groups the filtered hours (and cost) rows. keyFn maps a row to its group key.
  function anGroup(keyFn){
    const m = {};
    const slot = k => m[k] = m[k] || {key: k, hours: 0, dwgs: 0, people: {}, cost: 0, cHours: 0, cDwgs: 0};
    anData.rows.forEach(r => { if(!anPass(r, true)) return; const o = slot(keyFn(r)); o.hours += r.hours; o.dwgs += r.dwgs; o.people[r.person] = (o.people[r.person] || 0) + r.hours; });
    if(anCostOn()) anCost.rows.forEach(r => { if(!anPass(r, false)) return; const o = slot(keyFn(r)); o.cost += r.cost; o.cHours += r.hours; o.cDwgs += r.dwgs; });
    return m;
  }
  const anHpd = o => o.dwgs > 0 ? o.hours / o.dwgs : null;
  const anCpd = o => o.cDwgs > 0 ? o.cost / o.cDwgs : null;

  // One summary table: rows are projects or types; click a row to expand (people for a project,
  // revisions for a type). Returns {html, tsv}.
  function anSummary(){
    const byType = anMode === 'type';
    const groups = Object.values(anGroup(r => byType ? r.type : r.project)).sort((a, b) => (b.hours - a.hours) || (b.cost - a.cost));
    const subGroups = byType ? anGroup(r => r.type + '\u0001' + r.rev) : null;
    const cost = anCostOn();
    const total = groups.reduce((s, p) => s + p.hours, 0);
    const max = groups.length ? Math.max.apply(null, groups.map(g => g.hours)) : 0;
    const tot = groups.reduce((t, g) => { t.hours += g.hours; t.dwgs += g.dwgs; t.cost += g.cost; t.cHours += g.cHours; t.cDwgs += g.cDwgs; return t; }, {hours: 0, dwgs: 0, cost: 0, cHours: 0, cDwgs: 0});
    // The viewer sees Cost / drawing only; the absolute Cost column stays owner-only.
    const costCells = o => cost ? (isOwner() ? `<td>${o.cHours || o.cost ? fmtMoney(o.cost) : '—'}</td>` : '') + `<td>${fmtRatio(anCpd(o))}</td>` : '';
    const head = [byType ? 'Type' : 'Project', 'Hours', '% of total', '', 'Weighted drawings', 'Hours / drawing'].concat(cost ? (isOwner() ? ['Cost', 'Cost / drawing'] : ['Cost / drawing']) : [], byType ? [] : ['People']);
    const tsv = [head.filter(h => h).join('\t')];
    const body = groups.map(g => {
      const open = anOpen.has(g.key);
      const label = byType ? anTypeLabel(g.key) : g.key;
      tsv.push([label, round2(g.hours), total > 0 ? Math.round(g.hours / total * 100) + '%' : '', g.dwgs || '', fmtRatioRaw(anHpd(g))].concat(cost ? (isOwner() ? [Math.round(g.cost), fmtRatioRaw(anCpd(g))] : [fmtRatioRaw(anCpd(g))]) : [], byType ? [] : [Object.keys(g.people).length]).join('\t'));
      let html = `<tr class="an-row" data-an-key="${escAttr(g.key)}" style="cursor:pointer;">
        <td>${open ? '▾' : '▸'} <b>${escapeHtml(label)}</b></td>
        <td><b>${fmtHrs(g.hours)}</b></td>
        <td>${total > 0 ? Math.round(g.hours / total * 100) : 0}%</td>
        <td style="width:18%;"><div class="bar-track" style="width:100%;"><div class="bar-fill" style="width:${max > 0 ? Math.round(g.hours / max * 100) : 0}%;"></div></div></td>
        <td>${fmtDwgs(g.dwgs)}</td><td><b>${fmtRatio(anHpd(g))}</b></td>${costCells(g)}${byType ? '' : `<td>${Object.keys(g.people).length}</td>`}</tr>`;
      if(open){
        if(byType){
          Object.values(subGroups).filter(s => s.key.split('\u0001')[0] === g.key).sort((a, b) => b.hours - a.hours).forEach(s => {
            html += `<tr style="background:var(--ink);"><td style="padding-left:28px;color:var(--text-dim-on-ink);">${escapeHtml(s.key.split('\u0001')[1])}</td><td>${fmtHrs(s.hours)}</td><td>${g.hours > 0 ? Math.round(s.hours / g.hours * 100) : 0}%</td><td></td><td>${fmtDwgs(s.dwgs)}</td><td>${fmtRatio(anHpd(s))}</td>${costCells(s)}</tr>`;
          });
        }else{
          Object.keys(g.people).sort((a, b) => g.people[b] - g.people[a]).forEach(n => {
            html += `<tr style="background:var(--ink);"><td style="padding-left:28px;color:var(--text-dim-on-ink);">${escapeHtml(n)}</td><td>${fmtHrs(g.people[n])}</td><td>${g.hours > 0 ? Math.round(g.people[n] / g.hours * 100) : 0}%</td><td></td><td></td><td></td>${cost ? (isOwner() ? '<td></td><td></td>' : '<td></td>') : ''}<td></td></tr>`;
          });
        }
      }
      return html;
    }).join('');
    const totalRow = `<tr style="font-weight:700;"><td>Total</td><td>${fmtHrs(tot.hours)}</td><td></td><td></td><td>${fmtDwgs(tot.dwgs)}</td><td>${fmtRatio(anHpd(tot))}</td>${costCells(tot)}${byType ? '' : '<td></td>'}</tr>`;
    tsv.push(['Total', round2(tot.hours), '', tot.dwgs || '', fmtRatioRaw(anHpd(tot))].concat(cost ? (isOwner() ? [Math.round(tot.cost), fmtRatioRaw(anCpd(tot))] : [fmtRatioRaw(anCpd(tot))]) : [], byType ? [] : ['']).join('\t'));
    return {
      tsv: tsv.join('\n'),
      html: groups.length ? `<div style="overflow-x:auto;"><table class="dash-table"><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body}${totalRow}</tbody></table></div>
        <div class="dr-hint" style="margin-top:8px;">Click a row to see ${byType ? 'its revisions' : 'how the hours split between people'}. <b>Weighted drawings</b> follow the Productivity formula: REV.0 only — SD BIM ×2.5, SD CAD ×1, RFP / QS ×1, Clean Copy / As Built ×0.5; other types and revisions count 0. <b>Hours / drawing</b> = Normal Hours ÷ weighted drawings for the rows selected by the filters (so hours on revisions, Modeling, Coordination, RFI… add to the time but not to the drawing count; pick REV.0 for first-issue time only).</div>`
        : '<div class="notif-empty">No hours match these filters.</div>'
    };
  }
  const round2 = v => Math.round(v * 100) / 100;
  const fmtRatioRaw = v => v == null ? '' : Math.round(v * 100) / 100;

  const AN_METRICS = {
    hours: {label: 'Hours', val: o => o.hours, fmt: v => v ? fmtHrs(v) : '', cost: false},
    dwgs: {label: 'Weighted drawings', val: o => o.dwgs, fmt: v => v ? fmtHrs(v) : '', cost: false},
    hpd: {label: 'Hours / drawing', val: anHpd, fmt: v => v == null ? '' : fmtRatio(v), cost: false},
    cost: {label: 'Cost', val: o => o.cHours || o.cost ? o.cost : null, fmt: v => v == null ? '' : fmtMoney(v), cost: true},
    cpd: {label: 'Cost / drawing', val: anCpd, fmt: v => v == null ? '' : fmtMoney(v), cost: true}
  };
  function anMonthTable(){
    const cost = anCostOn();
    if((!cost || (!isOwner() && anMetric === 'cost')) && AN_METRICS[anMetric].cost) anMetric = 'hours';
    const M = AN_METRICS[anMetric];
    const cells = anGroup(r => r.project + '\u0001' + r.month);
    const byProj = anGroup(r => r.project), byMonth = anGroup(r => r.month);
    const months = Object.keys(byMonth).sort();
    const list = Object.values(byProj).sort((a, b) => (b.hours - a.hours) || (b.cost - a.cost));
    const cell = o => { const t = o ? M.fmt(M.val(o)) : ''; return t === '' ? '<span class="gm-note">–</span>' : t; };
    const tsv = [['Project'].concat(months.map(fmtMonthLabel), ['Total']).join('\t')]
      .concat(list.map(p => [p.key].concat(months.map(m => { const o = cells[p.key + '\u0001' + m]; const v = o ? M.val(o) : null; return v == null || v === 0 ? '' : round2(v); }), [round2(M.val(p) || 0)]).join('\t')));
    return {
      tsv: tsv.join('\n'),
      html: list.length ? `<div style="overflow-x:auto;"><table class="dash-table"><thead><tr><th>Project</th>${months.map(m => `<th>${fmtMonthLabel(m)}</th>`).join('')}<th>Total</th></tr></thead><tbody>${
        list.map(p => `<tr><td><b>${escapeHtml(p.key)}</b></td>${months.map(m => `<td>${cell(cells[p.key + '\u0001' + m])}</td>`).join('')}<td><b>${cell(p)}</b></td></tr>`).join('')
      }<tr style="font-weight:700;"><td>Total</td>${months.map(m => `<td>${cell(byMonth[m])}</td>`).join('')}<td>${cell(Object.values(byMonth).reduce((t, g) => { t.hours += g.hours; t.dwgs += g.dwgs; t.cost += g.cost; t.cHours += g.cHours; t.cDwgs += g.cDwgs; return t; }, {hours: 0, dwgs: 0, cost: 0, cHours: 0, cDwgs: 0}))}</td></tr></tbody></table></div>`
        : '<div class="notif-empty">No hours match these filters.</div>'
    };
  }

  function drawAnalysis(){
    const el = document.getElementById('analysisView');
    const all = anData.rows;
    const distinct = k => Array.from(new Set(all.map(r => r[k]))).sort((a, b) => a.localeCompare(b));
    const months = distinct('month'), people = distinct('person'), projects = distinct('project'), types = distinct('type'), revs = distinct('rev');
    const view = anMode === 'month' ? anMonthTable() : anSummary();
    const rows = all.filter(r => anPass(r, true));
    const totalHrs = rows.reduce((s, r) => s + r.hours, 0), totalDw = rows.reduce((s, r) => s + r.dwgs, 0);
    const nPeople = new Set(rows.map(r => r.person)).size, nProjects = new Set(rows.map(r => r.project)).size;
    const cost = anCostOn();
    const costMonths = cost ? Array.from(new Set(anCost.rows.map(r => r.month))).sort() : [];
    const sel = (id, label, opts, cur, allLabel) => `<label style="font-size:11.5px;color:var(--text-dim-on-ink);">${label} <select id="${id}" style="${anInputStyle}"><option value="">${allLabel}</option>${opts.map(([v, t]) => `<option value="${escAttr(v)}" ${cur === v ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}</select></label>`;
    const body = !all.length
      ? `<div class="notif-empty">${isOwner() ? 'No data yet — press “Sync from Daily Reports” and choose the Architectural folder (T:\\Eng.Tarek-work status\\Daily Reports\\Architectural — it holds Team and OLD).' : 'The hours haven\'t been synced yet.'}</div>`
      : `<div class="gm-chips" style="margin:0 0 12px;"><span class="dr-chip"><b>${fmtHrs(totalHrs)}</b> hours</span><span class="dr-chip"><b>${totalDw > 0 ? fmtHrs(totalDw) : '—'}</b> weighted drawings</span><span class="dr-chip"><b>${totalDw > 0 ? fmtRatio(totalHrs / totalDw) : '—'}</b> hours / drawing</span><span class="dr-chip"><b>${nProjects}</b> project${nProjects === 1 ? '' : 's'}</span><span class="dr-chip"><b>${nPeople}</b> ${nPeople === 1 ? 'person' : 'people'}</span></div>
        ${anMode === 'month' ? `<div style="margin:0 0 10px;"><label style="font-size:11.5px;color:var(--text-dim-on-ink);">Show <select id="anMetric" style="${anInputStyle}">${Object.keys(AN_METRICS).filter(k => (cost && (isOwner() || k !== 'cost')) || !AN_METRICS[k].cost).map(k => `<option value="${k}" ${anMetric === k ? 'selected' : ''}>${AN_METRICS[k].label}</option>`).join('')}</select></label></div>` : ''}
        ${view.html}`;
    el.innerHTML = `
      <div class="dash-card">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
          <h3 style="margin:0;">Analysis — hours per project</h3>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
            ${isOwner() ? syncBtnsHtml('anSyncBtn', '⟳ Sync from Daily Reports', 'anChangeSrcBtn') : ''}
            ${isOwner() ? syncBtnsHtml('anCostBtn', '💰 Sync cost', 'anCostSrcBtn', 'change salary file') : ''}
            <div class="gantt-toggle-group">
              <button class="gantt-toggle-btn ${anMode === 'project' ? 'active' : ''}" id="anModeProjectBtn">By project</button>
              <button class="gantt-toggle-btn ${anMode === 'type' ? 'active' : ''}" id="anModeTypeBtn">By type</button>
              <button class="gantt-toggle-btn ${anMode === 'month' ? 'active' : ''}" id="anModeMonthBtn">By month</button>
            </div>
            ${all.length ? '<button type="button" class="ghost-btn" id="anCopyBtn" style="font-size:11.5px;padding:6px 12px;">Copy table</button>' : ''}
          </div>
        </div>
        <div style="font-size:11px;color:var(--text-dim-on-ink);margin:10px 0 12px;">Read from every engineer's Daily Report workbook${anData.syncedAt ? ' · hours synced ' + escapeHtml(fmtSyncedAt(anData.syncedAt)) : ''}.${isOwner() ? (anCost ? ' Cost: each engineer\'s <b>gross</b> monthly salary (the latest salaries in the sheet, used for every month) spread over the hours they logged that month' + ', plus your own salary if you entered it when syncing (also spread over the same hours)' + ', for ' + (costMonths.length ? fmtMonthLabel(costMonths[0]) + ' – ' + fmtMonthLabel(costMonths[costMonths.length - 1]) : 'the synced months') + ' (completed months only; synced ' + escapeHtml(fmtSyncedAt(anCost.syncedAt)) + ').' : ' Press “Sync cost” to add salary-based cost.') : (anCost ? ' Cost / drawing = the team\'s salary cost ÷ weighted drawings, for ' + (costMonths.length ? fmtMonthLabel(costMonths[0]) + ' – ' + fmtMonthLabel(costMonths[costMonths.length - 1]) : 'the synced months') + ' (completed months only; synced ' + escapeHtml(fmtSyncedAt(anCost.syncedAt)) + ').' : '')}${(isOwner() || isViewer()) && anFilters.person && anCost && anCost.rows.length ? ' <b>Cost is hidden while a person is selected.</b>' : ''}</div>
        ${all.length ? `<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px;">
          ${sel('anFrom', 'From', months.map(m => [m, fmtMonthLabel(m)]), anFilters.from, 'Start')}
          ${sel('anTo', 'To', months.map(m => [m, fmtMonthLabel(m)]), anFilters.to, 'End')}
          ${sel('anProject', 'Project', projects.map(p => [p, p]), anFilters.project, 'All projects')}
          ${sel('anType', 'Type', types.map(t => [t, anTypeLabel(t)]), anFilters.type, 'All types (total)')}
          ${sel('anRev', 'Revision', revs.map(v => [v, v]), anFilters.rev, 'All revisions')}
          ${sel('anPerson', 'Person', people.map(n => [n, n]), anFilters.person, 'Everyone')}
          ${Object.values(anFilters).some(Boolean) ? '<button type="button" class="gm-link" id="anClearBtn">clear filters</button>' : ''}
        </div>` : ''}
        ${body}
      </div>`;
    wireAnalysis(view);
  }

  function wireAnalysis(view){
    const rerender = () => { const y = window.scrollY; drawAnalysis(); window.scrollTo(0, y); };
    const $ = id => document.getElementById(id);
    [['anModeProjectBtn', 'project'], ['anModeTypeBtn', 'type'], ['anModeMonthBtn', 'month']].forEach(([id, m]) => {
      $(id).addEventListener('click', () => { anMode = m; anOpen = new Set(); rerender(); });
    });
    [['anFrom', 'from'], ['anTo', 'to'], ['anProject', 'project'], ['anType', 'type'], ['anRev', 'rev'], ['anPerson', 'person']].forEach(([id, k]) => {
      const s = $(id); if(s) s.addEventListener('change', () => { anFilters[k] = s.value; rerender(); });
    });
    const metric = $('anMetric'); if(metric) metric.addEventListener('change', () => { anMetric = metric.value; rerender(); });
    const clr = $('anClearBtn'); if(clr) clr.addEventListener('click', () => { anFilters = anBlankFilters(); rerender(); });
    document.querySelectorAll('#analysisView .an-row').forEach(tr => tr.addEventListener('click', () => {
      const k = tr.dataset.anKey;
      if(anOpen.has(k)) anOpen.delete(k); else anOpen.add(k);
      rerender();
    }));
    const copy = $('anCopyBtn');
    if(copy) copy.addEventListener('click', () => {
      const done = () => { const t = copy.textContent; copy.textContent = 'Copied ✓'; setTimeout(() => { copy.textContent = t; }, 1500); };
      if(navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(view.tsv).then(done, () => alert('Couldn\'t copy.'));
      else alert('Copying isn\'t available in this browser.');
    });
    const sync = $('anSyncBtn'), change = $('anChangeSrcBtn');
    const go = force => runSync(sync, async setLabel => { await syncHours(setLabel, force); await renderAnalysisTab(true); });
    if(sync) sync.addEventListener('click', () => go(false));
    if(change) change.addEventListener('click', () => go(true));
    const cBtn = $('anCostBtn'), cChange = $('anCostSrcBtn');
    const goCost = force => runSync(cBtn, async setLabel => { await syncCost(setLabel, force); await renderAnalysisTab(true); });
    if(cBtn) cBtn.addEventListener('click', () => goCost(false));
    if(cChange) cChange.addEventListener('click', () => goCost(true));
  }

  // ---------- EVALUATION TAB (owner only — one-to-one meetings) ----------
  // One place to see what each team member did, mixed from four sources:
  //   • Productivity  — D:\Production\DME.xlsx, sheet "Production" (drawings + score per person)
  //   • Attendance    — D:\Evaluation\<year>\Attendence.xlsx
  //   • Incident rep. — D:\Evaluation\<year>\Incident report.xlsx (notes written about each person)
  //   • Dashboard     — D:\Production\Dashboard.xlsx, already synced as Project Progress (team level:
  //                     the Dashboard has no names in it, so it is shown as context, not per person)
  // The owner's browser reads the workbooks (same File System Access approach as Analysis) and
  // uploads summaries to the owner-only EvalProd / EvalAtt / EvalInc tabs.
  // The same person is written differently in each file (Magdy / Mohamed Magdy, Moshera /
  // Moshira Khalaf, Zainab Hegazy / Zainab Yassin…), so every name is mapped to one name here.
  // A name not in this list is kept as written and reported after the sync.
  const EV_PEOPLE = [
    {n: 'Abdelrahman Samy', a: ['abdelrahman samy', 'samy']},
    {n: 'Abdelrahman Shams', a: ['abdelrahman shams', 'shams', 'abdelrahman']},
    {n: 'Ahmed Emad', a: ['ahmed emad', 'emad']},
    {n: 'Ahmed Hassan', a: ['ahmed hassan', 'hassan']},
    {n: 'Ahmed Tarek', a: ['ahmed tarek', 'tarek']},
    {n: 'Aliaa Saad', a: ['aliaa saad', 'aliaa']},
    {n: 'Asmaa Nader', a: ['asmaa nader', 'asmaa dawood', 'asmaa']},
    {n: 'Aya Ali', a: ['aya ali', 'aya']},
    {n: 'Ereny Youssef', a: ['ereny youssef', 'ereny']},
    {n: 'Habiba Mohamed', a: ['habiba mohamed', 'habiba mahmoud', 'habiba']},
    {n: 'Mohamed Ghetas', a: ['mohamed ghetas', 'ghetas']},
    {n: 'Mohamed Magdy', a: ['mohamed magdy', 'magdy']},
    {n: 'Moshera Khalaf', a: ['moshera khalaf', 'moshira khalaf', 'moshera', 'moshira']},
    {n: 'Rehab Abdelreheem', a: ['rehab abdelreheem', 'rehab salah', 'rehab']},
    {n: 'Shahinaz Lotfy', a: ['shahinaz lotfy', 'shahinaz']},
    {n: 'Sherouq Hassan', a: ['sherouq hassan', 'sherouk hassan', 'shrouq hassan', 'sherouq', 'sherouk']},
    {n: 'Zainab Hegazy', a: ['zainab hegazy', 'zainab yassin', 'zainab ibrahim', 'zainab']},
    {n: 'Fatma Mohamed', a: ['fatma mohamed', 'fatma noaman', 'fatma noman', 'fatma'], former: true},
    {n: 'Hadeer Mohamed', a: ['hadeer mohamed', 'hadeer magdy', 'hadeer'], former: true},
    {n: 'Yasmin', a: ['yasmin', 'yasmin ibrahim'], former: true}
  ];
  const evKey = s => xlNorm(s).toLowerCase();
  const EV_ALIAS = {}; EV_PEOPLE.forEach(p => p.a.forEach(a => { EV_ALIAS[a] = p.n; }));
  const EV_FORMER = {}; EV_PEOPLE.forEach(p => { if(p.former) EV_FORMER[p.n] = true; });
  const evCanon = (name, unmatched) => {
    const t = xlNorm(name);
    if(!t) return '';
    const hit = EV_ALIAS[t.toLowerCase()];
    if(hit) return hit;
    if(unmatched) unmatched.add(t);
    return t;
  };
  const EV_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const evMonthKey = (year, idx) => year + '-' + String(idx + 1).padStart(2, '0');

  // Weighted drawings, the same rule as DME's monthly "Submitted" column (and Analysis): REV.0 only;
  // SD in BIM format x2.5, SD in CAD x1; RFP / QS x1; Clean Copy x0.5; every other type 0.
  function evWeighted(doc, format, rev, n){
    if(!(n > 0) || !/^rev\.? ?0$/i.test(rev)) return 0;
    const t = String(doc).toLowerCase().replace(/[^a-z]/g, '');
    if(t === 'sd') return n * (/bim/i.test(format) ? 2.5 : 1);
    if(t === 'rfp' || t === 'qs') return n;
    if(t === 'cleancopy') return n * 0.5;
    return 0;
  }
  // DME.xlsx "Production" sheet -> one row per (person, month, role, project, doc, rev). A row counts for
  // "Drawn by"; if it was also "Checked by" someone with a Rev. Score, that someone gets a 'checked' row.
  function readEvalProd(wbData, XLSX, year, unmatched){
    const wb = XLSX.read(wbData, {type: 'array', sheets: 'Production'});
    const ws = wb.Sheets && wb.Sheets['Production'];
    if(!ws) throw new Error('That workbook has no "Production" sheet. Pick D:\\Production\\DME.xlsx.');
    const aoa = XLSX.utils.sheet_to_json(ws, {header: 1, raw: true, defval: ''});
    const c = xlColumns(aoa[0] || [], ['date', 'year', 'month', 'project', 'doc.', 'revision', 'format', 'no. of sheets', 'score', 'drawn by', 'checked by', 'rev. score']);
    if(c['drawn by'] < 0 || c['no. of sheets'] < 0 || c['score'] < 0) throw new Error('The "Production" sheet doesn\'t have the Drawn by / No. of sheets / Score columns.');
    const out = [];
    for(let i = 1; i < aoa.length; i++){
      const r = aoa[i];
      let month = '';
      const my = c['year'] >= 0 ? xlNum(r[c['year']]) : 0, mi = c['month'] >= 0 ? EV_MONTHS.indexOf(xlNorm(r[c['month']]).toLowerCase()) : -1;
      if(my > 2000 && mi >= 0) month = evMonthKey(my, mi);
      if(!month && c['date'] >= 0) month = xlMonth(r[c['date']]);
      if(!month || month.slice(0, 4) !== String(year)) continue;
      const person = evCanon(r[c['drawn by']], unmatched);
      if(!person) continue;
      const project = c['project'] >= 0 ? xlNorm(r[c['project']]) : '', doc = c['doc.'] >= 0 ? xlNorm(r[c['doc.']]) : '', rev = c['revision'] >= 0 ? xlNorm(r[c['revision']]) : '';
      const sheets = xlNum(r[c['no. of sheets']]);
      const fmt = c['format'] >= 0 ? xlNorm(r[c['format']]) : '';
      out.push({person, month, role: 'drew', project, doc, rev, sheets, score: xlNum(r[c['score']]), count: 1, wdwgs: evWeighted(doc, fmt, rev, sheets)});
      const checker = c['checked by'] >= 0 ? evCanon(r[c['checked by']], unmatched) : '';
      const rs = c['rev. score'] >= 0 ? xlNum(r[c['rev. score']]) : 0;
      if(checker && /^sd$/i.test(doc)) out.push({person: checker, month, role: 'checked', project, doc, rev, sheets, score: rs, count: 1});
    }
    return out;
  }

  // Attendence.xlsx: people across the top, then one 7-row block per month (Required days / Required Hours /
  // Actual days / Actual Hours / Overtime / Dayoff / Medical). Positions are found from the content, so it
  // doesn't matter where the table starts. Rows below December (yearly totals) are ignored.
  function readEvalAttendance(wbData, XLSX, year, unmatched){
    const wb = XLSX.read(wbData, {type: 'array'});
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json(ws, {header: 1, raw: true, defval: ''});
    const isName = v => typeof v === 'string' && /[a-z]/i.test(v) && v.trim().length > 1;
    const hi = aoa.findIndex(r => r.filter(isName).length >= 5);
    if(hi < 0) throw new Error('Couldn\'t find the row of names in the attendance workbook.');
    const head = aoa[hi], nameCols = [];
    let first = -1;
    head.forEach((v, j) => { if(isName(v)){ if(first < 0) first = j; nameCols.push(j); } });
    const metricCol = first - 1, monthCol = first - 2;
    if(metricCol < 0 || monthCol < 0) throw new Error('The attendance workbook layout isn\'t what was expected (month and metric columns not found).');
    const KEYS = {'required days': 'reqDays', 'required hours': 'reqHours', 'actual days': 'actDays', 'actual hours': 'actHours', 'overtime': 'overtime', 'dayoff': 'dayoff', 'medical': 'medical'};
    const by = {};
    let cur = -1, n = 0;
    for(let r = hi + 1; r < aoa.length; r++){
      const row = aoa[r];
      const mi = EV_MONTHS.indexOf(xlNorm(row[monthCol]).toLowerCase());
      if(mi >= 0){ cur = mi; n = 0; }
      if(cur < 0) continue;
      const key = KEYS[xlNorm(row[metricCol]).toLowerCase()];
      if(!key || n >= 7){ if(n >= 7 && cur === 11) break; continue; }
      n++;
      nameCols.forEach(j => {
        const v = row[j];
        if(v === '' || v == null || typeof v !== 'number') return;
        const person = evCanon(head[j], unmatched), month = evMonthKey(year, cur), k = person + '|' + month;
        (by[k] = by[k] || {person, month})[key] = v;
      });
    }
    // A month nobody has any actual days / hours in yet (e.g. the month in progress) isn't a row.
    return Object.values(by).filter(o => o.actDays != null || o.actHours != null);
  }

  // "Incident report.xlsx", first sheet: a person's name (merged over their rows) next to one note per row.
  // The name column is the first used column; the note is the column next to it. Stops at the first blank
  // note after the list starts (anything further down is scratch work).
  function readEvalIncidents(wbData, XLSX, unmatched){
    const wb = XLSX.read(wbData, {type: 'array'});
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json(ws, {header: 1, raw: true, defval: ''});
    let nameCol = -1;
    aoa.forEach(r => r.forEach((v, j) => { if(v !== '' && v != null && (nameCol < 0 || j < nameCol)) nameCol = j; }));
    if(nameCol < 0) throw new Error('The incident report is empty.');
    const out = [];
    let person = '', started = false;
    for(let r = 0; r < aoa.length; r++){
      const nm = xlNorm(aoa[r][nameCol]), note = xlNorm(aoa[r][nameCol + 1]);
      if(!note){ if(started) break; continue; }
      if(nm) person = evCanon(nm, unmatched);
      if(!person) continue;
      started = true;
      out.push({person, note});
    }
    return out;
  }

  async function syncEval(setLabel, forcePick){
    const dmeFile = await syncPick('file', forcePick, 'dmeFile');
    const dir = await syncPick('dir', forcePick, 'evalDir');
    const XLSX = await loadXlsxLib();
    const year = /^\d{4}$/.test(dir.name) ? +dir.name : new Date().getFullYear();
    let attFile = null, incFile = null;
    for await (const [name, h] of dir.entries()){
      if(h.kind !== 'file' || !/\.xls[xm]$/i.test(name) || name.startsWith('~$')) continue;
      if(/attend/i.test(name)) attFile = h; else if(/incid|incedent/i.test(name)) incFile = h;
    }
    if(!attFile && !incFile) throw new Error('No "Attendence" or "Incident report" workbook was found in that folder. Pick D:\\Evaluation\\' + year + '.');
    const unmatched = new Set(), done = [], failed = [];
    const step = async (label, kind, fn) => {
      try{
        setLabel('Reading ' + label + '…');
        const rows = await fn();
        if(!rows.length){ failed.push(label + ': nothing found'); return; }
        setLabel('Uploading ' + label + '…');
        const res = await api('POST', '/api/sync/eval', {kind, rows});
        done.push(label + ': ' + res.saved + ' rows, ' + res.people + ' people');
      }catch(e){ failed.push(label + ': ' + ((e && e.message) || 'failed')); }
    };
    await step('productivity (DME)', 'prod', async () => readEvalProd(await (await dmeFile.getFile()).arrayBuffer(), XLSX, year, unmatched));
    if(attFile) await step('attendance', 'att', async () => readEvalAttendance(await (await attFile.getFile()).arrayBuffer(), XLSX, year, unmatched));
    else failed.push('attendance: no workbook in the folder');
    if(incFile) await step('incident report', 'inc', async () => readEvalIncidents(await (await incFile.getFile()).arrayBuffer(), XLSX, unmatched));
    else failed.push('incident report: no workbook in the folder');
    alert('Evaluation ' + year + ' synced.\n\n' + (done.length ? done.join('\n') : 'Nothing was saved.')
      + (failed.length ? '\n\nProblems:\n' + failed.join('\n') : '')
      + (unmatched.size ? '\n\nNames not recognised (kept as written — tell me so they can be mapped): ' + Array.from(unmatched).join(', ') : ''));
  }

  let evLoaded = false, evLoading = false, evFetchedAt = 0;
  let evData = {prod: [], att: [], inc: [], syncedAt: {}};
  let evProgress = null;
  let evPerson = '', evFrom = '', evTo = '', evFormer = false;
  function clearEvaluation(){
    evLoaded = false; evLoading = false; evFetchedAt = 0; evData = {prod: [], att: [], inc: [], syncedAt: {}}; evProgress = null;
    evPerson = ''; evFrom = ''; evTo = ''; evFormer = false;
    const e = document.getElementById('evaluationView'); if(e) e.innerHTML = '';
  }

  async function renderEvaluationTab(force){
    const el = document.getElementById('evaluationView');
    if(evLoading) return;
    if(!force && evLoaded && Date.now() - evFetchedAt < 60000 && el.innerHTML) return;
    evLoading = true;
    if(!evLoaded) el.innerHTML = skeletonHtml();
    try{
      const [d, p] = await Promise.all([api('GET', '/api/eval'), api('GET', '/api/progress').catch(() => null)]);
      evData = d; evProgress = p; evLoaded = true; evFetchedAt = Date.now();
      drawEvaluation();
    }catch(e){
      if(!evLoaded) el.innerHTML = `<div class="notif-empty">${escapeHtml(e.message)}</div>`;
    }finally{ evLoading = false; }
  }

  const evPct = (a, b) => b > 0 ? Math.round(a / b * 100) : null;
  const evSigned = v => v == null ? '—' : (v > 0 ? '+' : '') + fmtHrs(v);
  const evCell = (v, f) => v == null || v === '' ? '<span class="gm-note">–</span>' : (f ? f(v) : v);
  const evIsRev0 = r => /^rev\.? ?0$/i.test(r || '');
  const evDocKey = d => { const t = (d || '').toLowerCase().replace(/[^a-z]/g, ''); return t === 'sd' ? 'sd' : t === 'coordination' ? 'coord' : t === 'rfi' ? 'rfi' : t === 'rfp' ? 'rfp' : t === 'cleancopy' ? 'clean' : t === 'qs' ? 'qs' : 'other'; };

  // Everything the page shows is computed from the three uploaded datasets for the chosen month range.
  function evCompute(){
    const inRange = m => (!evFrom || m >= evFrom) && (!evTo || m <= evTo);
    const people = {};
    const slot = n => people[n] = people[n] || {name: n, att: {}, prod: {}, score: 0, sheets: 0, reviews: 0, reviewRev: 0, rev: 0, wdw: 0, docs: {}, projects: {}, att_t: {reqDays: 0, reqHours: 0, actDays: 0, actHours: 0, overtime: 0, dayoff: 0, medical: 0}, notes: []};
    const monthSet = new Set();
    evData.att.forEach(r => {
      monthSet.add(r.month);
      if(!inRange(r.month)) return;
      const p = slot(r.person); p.att[r.month] = r;
      ['reqDays', 'reqHours', 'actDays', 'actHours', 'overtime', 'dayoff', 'medical'].forEach(k => { p.att_t[k] += r[k] || 0; });
    });
    evData.prod.forEach(r => {
      monthSet.add(r.month);
      if(!inRange(r.month)) return;
      const p = slot(r.person);
      const m = p.prod[r.month] = p.prod[r.month] || {score: 0, sheets: 0, reviews: 0, reviewRev: 0, rev: 0, wdw: 0, docs: {}};
      if(r.role === 'checked'){ if(evIsRev0(r.rev)){ m.reviews += r.sheets; p.reviews += r.sheets; } else { m.reviewRev += r.sheets; p.reviewRev += r.sheets; } return; }
      m.score += r.score; m.sheets += r.sheets; p.score += r.score; p.sheets += r.sheets;
      m.wdw += r.wdwgs || 0; p.wdw += r.wdwgs || 0;
      const dk = evDocKey(r.doc);
      m.docs[dk] = (m.docs[dk] || 0) + r.sheets; p.docs[dk] = (p.docs[dk] || 0) + r.sheets;
      if(!evIsRev0(r.rev)){ m.rev += r.sheets; p.rev += r.sheets; }
      const pr = p.projects[r.project] = p.projects[r.project] || {sheets: 0, score: 0, docs: {}};
      pr.sheets += r.sheets; pr.score += r.score; pr.docs[r.doc] = (pr.docs[r.doc] || 0) + r.sheets;
    });
    evData.inc.forEach(r => { slot(r.person).notes.push(r); });
    // Team average score per month = mean over the people who scored that month (not zeros of people with no drawings).
    const teamAvg = {};
    Array.from(monthSet).forEach(m => {
      const v = Object.values(people).map(p => p.prod[m] ? p.prod[m].score : 0).filter(x => x > 0);
      if(v.length) teamAvg[m] = v.reduce((a, b) => a + b, 0) / v.length;
    });
    return {people, months: Array.from(monthSet).sort(), teamAvg, inRange};
  }

  // Productivity rate = weighted drawings per day worked (DME's "Rate", target 1.8 / day), using the attendance
  // workbook's Actual days. Only months that have both attendance days and drawings count, so a month still
  // in progress (drawings but no attendance yet) doesn't pull the rate down.
  const EV_TARGET_RATE = 1.8;
  function evRate(p, months){
    let w = 0, d = 0;
    (months || Object.keys(p.prod)).forEach(m => { const days = p.att[m] && p.att[m].actDays; if(days > 0 && p.prod[m]){ w += p.prod[m].wdw; d += days; } });
    return d > 0 ? w / d : null;
  }
  const evRework = (rev, sheets) => sheets > 0 ? Math.round(rev / sheets * 100) : null;
  const evRateCell = v => v == null ? '–' : '<b>' + (Math.round(v * 100) / 100) + '</b>';
  // Reviewer rework = SD sheets they checked that came back as Rev.1 or later ÷ SD Rev.0 sheets they checked.
  const evRevRework = (revSheets, rev0Sheets) => rev0Sheets > 0 ? Math.round(revSheets / rev0Sheets * 1000) / 10 + '%' : '–';
  function evBar(pct){
    return pct == null ? '' : `<div class="bar-track" style="width:100%;"><div class="bar-fill" style="width:${Math.max(0, Math.min(100, pct))}%;"></div></div>`;
  }

  function evOverview(ev){
    const list = Object.values(ev.people).filter(p => evFormer || !EV_FORMER[p.name]).sort((a, b) => a.name.localeCompare(b.name));
    const maxScore = list.reduce((m, p) => Math.max(m, p.score), 0);
    const body = list.map(p => {
      const a = p.att_t, pct = evPct(a.actHours, a.reqHours);
      return `<tr class="ev-row" data-ev-person="${escAttr(p.name)}" style="cursor:pointer;">
        <td><b>${escapeHtml(p.name)}</b>${EV_FORMER[p.name] ? ' <span class="gm-note">(left)</span>' : ''}</td>
        <td>${pct == null ? '<span class="gm-note">–</span>' : '<b>' + pct + '%</b> <span class="gm-note">' + fmtHrs(a.actHours) + ' / ' + fmtHrs(a.reqHours) + ' h</span>'}</td>
        <td>${pct == null ? '–' : evSigned(a.overtime)}</td><td>${pct == null ? '–' : a.dayoff}</td><td>${pct == null ? '–' : a.medical}</td>
        <td><b>${p.score ? fmtHrs(p.score) : '–'}</b></td><td style="width:12%;">${evBar(maxScore > 0 ? Math.round(p.score / maxScore * 100) : null)}</td>
        <td>${p.sheets ? fmtHrs(p.sheets) : '–'}</td><td>${evRateCell(evRate(p))}</td><td>${evRework(p.rev, p.sheets) == null ? '–' : evRework(p.rev, p.sheets) + '%'}</td><td>${p.reviews ? fmtHrs(p.reviews) : '–'}</td><td>${p.reviews ? '<b>' + evRevRework(p.reviewRev, p.reviews) + '</b> <span class="gm-note">' + fmtHrs(p.reviewRev) + ' / ' + fmtHrs(p.reviews) + '</span>' : '–'}</td>
        <td>${p.notes.length ? '<b>' + p.notes.length + '</b>' : '–'}</td></tr>`;
    }).join('');
    return list.length ? `<div style="overflow-x:auto;"><table class="dash-table"><thead><tr><th>Person</th><th>Attendance</th><th>Overtime h</th><th>Day off</th><th>Medical</th><th>Score</th><th></th><th>Sheets</th><th>Prod. rate / day</th><th>Rework</th><th>Reviewed sheets</th><th>Review rework</th><th>Notes</th></tr></thead><tbody>${body}</tbody></table></div>
      <div class="dr-hint" style="margin-top:8px;">Click a person to see their month-by-month attendance and productivity, the projects they worked on, and the notes written about them. <b>Attendance</b> = actual ÷ required hours. <b>Overtime</b> is actual minus required hours (negative = short). <b>Score</b> and <b>Sheets</b> are what they drew (DME "Production": sheets × factor × difficulty); <b>Reviewed sheets</b> = SD sheets on Rev.0 they checked ("Checked by"); <b>Review rework</b> = SD sheets they checked that came back as Rev.1 or later ÷ those Reviewed sheets. <b>Prod. rate / day</b> = weighted drawings (REV.0 only: SD BIM ×2.5, SD CAD ×1, RFP / QS ×1, Clean Copy ×0.5) ÷ days attended, like DME's "Rate" (target ${EV_TARGET_RATE}). <b>Rework</b> = sheets drawn on Rev.1 or later ÷ all sheets drawn.</div>`
      : '<div class="notif-empty">Nobody matches these filters.</div>';
  }

  function evDetail(ev, p){
    const a = p.att_t, pct = evPct(a.actHours, a.reqHours);
    const months = ev.months.filter(m => p.att[m] || p.prod[m]);
    const avgScore = (() => { const v = months.map(m => p.prod[m] ? p.prod[m].score : 0).filter(x => x > 0); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; })();
    const teamAvg = (() => { const v = months.map(m => ev.teamAvg[m]).filter(x => x > 0); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; })();
    const chips = [
      pct == null ? '' : `<span class="dr-chip"><b>${pct}%</b> attendance (${fmtHrs(a.actHours)} / ${fmtHrs(a.reqHours)} h)</span>`,
      pct == null ? '' : `<span class="dr-chip"><b>${evSigned(a.overtime)}</b> h vs required</span><span class="dr-chip"><b>${a.dayoff}</b> day off</span><span class="dr-chip"><b>${a.medical}</b> medical</span>`,
      `<span class="dr-chip"><b>${p.score ? fmtHrs(p.score) : '—'}</b> score</span>`,
      `<span class="dr-chip"><b>${avgScore == null ? '—' : fmtHrs(avgScore)}</b> avg / month${teamAvg == null ? '' : ' (team ' + fmtHrs(teamAvg) + ')'}</span>`,
      `<span class="dr-chip"><b>${p.sheets ? fmtHrs(p.sheets) : '—'}</b> sheets</span>`,
      `<span class="dr-chip"><b>${evRate(p, months) == null ? '—' : Math.round(evRate(p, months) * 100) / 100}</b> productivity rate / day (target ${EV_TARGET_RATE})</span>`,
      `<span class="dr-chip"><b>${evRework(p.rev, p.sheets) == null ? '—' : evRework(p.rev, p.sheets) + '%'}</b> rework</span>`,
      p.reviews ? `<span class="dr-chip"><b>${fmtHrs(p.reviews)}</b> SD sheets reviewed (Rev.0)</span><span class="dr-chip"><b>${evRevRework(p.reviewRev, p.reviews)}</b> review rework (${fmtHrs(p.reviewRev)} of ${fmtHrs(p.reviews)} came back as Rev.1+)</span>` : '',
      `<span class="dr-chip"><b>${p.notes.length}</b> note${p.notes.length === 1 ? '' : 's'}</span>`
    ].join('');
    const attRows = months.filter(m => p.att[m]).map(m => {
      const r = p.att[m], q = evPct(r.actHours, r.reqHours);
      return `<tr><td><b>${fmtMonthLabel(m)}</b></td><td>${evCell(r.reqDays)}</td><td>${evCell(r.actDays)}</td><td>${evCell(r.reqHours, fmtHrs)}</td><td>${evCell(r.actHours, fmtHrs)}</td><td>${q == null ? '–' : '<b>' + q + '%</b>'}</td><td>${r.overtime == null ? '–' : evSigned(r.overtime)}</td><td>${evCell(r.dayoff)}</td><td>${evCell(r.medical)}</td></tr>`;
    }).join('');
    const DOCS = [['sd', 'SD'], ['coord', 'Coordination'], ['rfi', 'RFI'], ['rfp', 'RFP'], ['clean', 'Clean Copy'], ['qs', 'QS'], ['other', 'Other']];
    const usedDocs = DOCS.filter(([k]) => p.docs[k]);
    const isReviewer = p.reviews > 0 || p.reviewRev > 0; // team leaders who check the SD sheets

    const prodRows = months.filter(m => p.prod[m]).map(m => {
      const r = p.prod[m];
      return `<tr><td><b>${fmtMonthLabel(m)}</b></td><td><b>${r.score ? fmtHrs(r.score) : '–'}</b></td><td>${ev.teamAvg[m] ? fmtHrs(ev.teamAvg[m]) : '–'}</td><td>${r.sheets ? fmtHrs(r.sheets) : '–'}</td>${usedDocs.map(([k]) => `<td>${r.docs[k] ? fmtHrs(r.docs[k]) : '–'}</td>`).join('')}<td>${r.rev ? fmtHrs(r.rev) : '–'}</td><td>${r.reviews ? fmtHrs(r.reviews) : '–'}</td>${isReviewer ? `<td>${r.reviewRev ? fmtHrs(r.reviewRev) : '–'}</td><td>${r.reviews ? evRevRework(r.reviewRev, r.reviews) : '–'}</td>` : ''}<td>${r.wdw ? fmtHrs(r.wdw) : '–'}</td><td>${evRateCell(evRate(p, [m]))}</td><td>${evRework(r.rev, r.sheets) == null ? '–' : evRework(r.rev, r.sheets) + '%'}</td></tr>`;
    }).join('');
    // Total rows. Team avg total = the team's monthly averages added up over the same months, so it is comparable to the person's total score.
    const prodMonths = months.filter(m => p.prod[m]);
    const attTotalRow = attRows ? `<tr style="font-weight:700;"><td>Total</td><td>${fmtHrs(a.reqDays)}</td><td>${fmtHrs(a.actDays)}</td><td>${fmtHrs(a.reqHours)}</td><td>${fmtHrs(a.actHours)}</td><td>${pct == null ? '–' : pct + '%'}</td><td>${evSigned(a.overtime)}</td><td>${fmtHrs(a.dayoff)}</td><td>${fmtHrs(a.medical)}</td></tr>` : '';
    const prodTotalRow = prodRows ? `<tr style="font-weight:700;"><td>Total</td><td>${p.score ? fmtHrs(p.score) : '–'}</td><td>${prodMonths.some(m => ev.teamAvg[m]) ? fmtHrs(prodMonths.reduce((s, m) => s + (ev.teamAvg[m] || 0), 0)) : '–'}</td><td>${p.sheets ? fmtHrs(p.sheets) : '–'}</td>${usedDocs.map(([k]) => `<td>${p.docs[k] ? fmtHrs(p.docs[k]) : '–'}</td>`).join('')}<td>${p.rev ? fmtHrs(p.rev) : '–'}</td><td>${p.reviews ? fmtHrs(p.reviews) : '–'}</td>${isReviewer ? `<td>${p.reviewRev ? fmtHrs(p.reviewRev) : '–'}</td><td>${evRevRework(p.reviewRev, p.reviews)}</td>` : ''}<td>${p.wdw ? fmtHrs(p.wdw) : '–'}</td><td>${evRateCell(evRate(p, months))}</td><td>${evRework(p.rev, p.sheets) == null ? '–' : evRework(p.rev, p.sheets) + '%'}</td></tr>` : '';
    const projRows = Object.keys(p.projects).sort((x, y) => p.projects[y].sheets - p.projects[x].sheets).map(k => {
      const o = p.projects[k];
      return `<tr><td><b>${escapeHtml(k || '(No project)')}</b></td><td>${fmtHrs(o.sheets)}</td><td>${fmtHrs(o.score)}</td><td class="gm-note">${Object.keys(o.docs).sort((x, y) => o.docs[y] - o.docs[x]).map(d => escapeHtml(d || '(No type)') + ' ' + fmtHrs(o.docs[d])).join(' · ')}</td></tr>`;
    }).join('');
    const notes = p.notes.length ? `<ol style="margin:8px 0 0;padding-inline-start:22px;font-size:13px;line-height:1.7;">${p.notes.slice().sort((x, y) => x.order - y.order).map(n => `<li dir="auto">${escapeHtml(n.note)}</li>`).join('')}</ol>` : '<div class="notif-empty">No notes written about this person.</div>';
    const table = (title, head, rows, empty) => `<div class="dash-card" style="margin-top:14px;"><h3 style="margin:0 0 4px;">${title}</h3>${rows ? `<div style="overflow-x:auto;"><table class="dash-table"><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="notif-empty">${empty}</div>`}</div>`;
    return `<div class="gm-chips" style="margin:0 0 4px;">${chips}</div>
      ${table('Productivity by month', ['Month', 'Score', 'Team avg'].concat(['Sheets'], usedDocs.map(([, l]) => l), ['Revisions', 'Reviewed sheets'], isReviewer ? ['Reviewed → Rev.1+', 'Review rework'] : [], ['Weighted dwgs', 'Rate / day', 'Rework']), prodRows + prodTotalRow, 'No productivity rows for this person in the selected months.')}
      ${table('Attendance by month', ['Month', 'Req. days', 'Actual days', 'Req. hours', 'Actual hours', 'Attendance', 'Overtime h', 'Day off', 'Medical'], attRows + attTotalRow, 'No attendance rows for this person in the selected months.')}
      ${table('Work by project', ['Project', 'Sheets', 'Score', 'By type'], projRows, 'No drawn sheets in the selected months.')}
      <div class="dash-card" style="margin-top:14px;"><h3 style="margin:0;">Incident report / notes</h3>${notes}</div>
      <div class="dr-hint" style="margin-top:8px;"><b>Revisions</b> = sheets drawn on Rev.1 or later (the first issue, Rev.0, is the rest); <b>Rework</b> = Revisions ÷ Sheets. <b>Weighted dwgs</b> = REV.0 drawings weighted (SD BIM ×2.5, SD CAD ×1, RFP / QS ×1, Clean Copy ×0.5); <b>Rate / day</b> = weighted dwgs ÷ days attended (target ${EV_TARGET_RATE}; a month with no attendance row yet shows –). <b>Team avg</b> = the average monthly score of the people who drew that month.${isReviewer ? ' <b>Reviewed sheets</b> = SD sheets on Rev.0 this person checked; <b>Reviewed → Rev.1+</b> = SD sheets they checked that came back on Rev.1 or later; <b>Review rework</b> = Rev.1+ ÷ Rev.0 reviewed sheets.' : ''}</div>`;
  }

  function drawEvaluation(){
    const el = document.getElementById('evaluationView');
    const ev = evCompute();
    const synced = evData.syncedAt || {};
    const has = evData.prod.length || evData.att.length || evData.inc.length;
    if(evPerson && !ev.people[evPerson]) evPerson = '';
    const sel = (id, label, opts, cur, allLabel) => `<label style="font-size:11.5px;color:var(--text-dim-on-ink);">${label} <select id="${id}" style="${anInputStyle}"><option value="">${allLabel}</option>${opts.map(([v, t]) => `<option value="${escAttr(v)}" ${cur === v ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}</select></label>`;
    const names = Object.keys(ev.people).filter(n => evFormer || !EV_FORMER[n] || n === evPerson).sort((a, b) => a.localeCompare(b));
    const prog = (() => {
      const rows = evProgress && evProgress.rows || [];
      if(!rows.length) return '';
      const t = rows.reduce((s, r) => { ['total', 'submitted', 'approved', 'rejected', 'pending', 'remaining'].forEach(k => { s[k] += r[k] || 0; }); return s; }, {total: 0, submitted: 0, approved: 0, rejected: 0, pending: 0, remaining: 0});
      return `<div class="gm-chips" style="margin:0 0 12px;"><span class="dr-chip">Project Progress (Dashboard, whole team):</span><span class="dr-chip"><b>${fmtHrs(t.total)}</b> drawings</span><span class="dr-chip"><b>${evPct(t.submitted, t.total) == null ? '—' : evPct(t.submitted, t.total) + '%'}</b> submitted</span><span class="dr-chip"><b>${evPct(t.approved, t.total) == null ? '—' : evPct(t.approved, t.total) + '%'}</b> approved</span><span class="dr-chip"><b>${fmtHrs(t.rejected)}</b> rejected</span><span class="dr-chip"><b>${fmtHrs(t.remaining)}</b> remaining</span></div>`;
    })();
    const syncInfo = ['prod', 'att', 'inc'].map(k => ({prod: 'productivity', att: 'attendance', inc: 'incident report'}[k]) + (synced[k] ? ' ' + escapeHtml(fmtSyncedAt(synced[k])) : ' — not synced')).join(' · ');
    const who = evPerson ? ev.people[evPerson] : null;
    el.innerHTML = `
      <div class="dash-card">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
          <h3 style="margin:0;">${who ? escapeHtml(who.name) + ' — one-to-one' : 'Evaluation — everyone at a glance'}</h3>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
            ${syncBtnsHtml('evSyncBtn', '⟳ Sync Evaluation', 'evChangeSrcBtn')}
          </div>
        </div>
        <div style="font-size:11px;color:var(--text-dim-on-ink);margin:10px 0 12px;">Mixed from DME.xlsx (productivity), Attendence.xlsx and Incident report.xlsx · visible to you only · ${syncInfo}.</div>
        ${prog}
        ${has ? `<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px;">
          ${sel('evPersonSel', 'Person', names.map(n => [n, n]), evPerson, 'Everyone')}
          ${sel('evFromSel', 'From', ev.months.map(m => [m, fmtMonthLabel(m)]), evFrom, 'Start')}
          ${sel('evToSel', 'To', ev.months.map(m => [m, fmtMonthLabel(m)]), evTo, 'End')}
          <label style="font-size:11.5px;color:var(--text-dim-on-ink);"><input type="checkbox" id="evFormerChk" ${evFormer ? 'checked' : ''}> include people who left</label>
          ${who ? '<button type="button" class="gm-link" id="evBackBtn">← everyone</button>' : ''}
        </div>
        ${who ? evDetail(ev, who) : evOverview(ev)}`
        : `<div class="notif-empty">No data yet — press “Sync Evaluation”, choose D:\\Production\\DME.xlsx, then the D:\\Evaluation\\2026 folder (it holds Attendence.xlsx and Incident report.xlsx).</div>`}
      </div>`;
    wireEvaluation();
  }

  function wireEvaluation(){
    const $ = id => document.getElementById(id);
    const rerender = () => { const y = window.scrollY; drawEvaluation(); window.scrollTo(0, y); };
    [['evPersonSel', v => { evPerson = v; }], ['evFromSel', v => { evFrom = v; }], ['evToSel', v => { evTo = v; }]].forEach(([id, set]) => {
      const s = $(id); if(s) s.addEventListener('change', () => { set(s.value); rerender(); });
    });
    const fm = $('evFormerChk'); if(fm) fm.addEventListener('change', () => { evFormer = fm.checked; rerender(); });
    const back = $('evBackBtn'); if(back) back.addEventListener('click', () => { evPerson = ''; rerender(); });
    document.querySelectorAll('#evaluationView .ev-row').forEach(tr => tr.addEventListener('click', () => { evPerson = tr.dataset.evPerson; rerender(); window.scrollTo(0, 0); }));
    const sync = $('evSyncBtn'), change = $('evChangeSrcBtn');
    const go = force => runSync(sync, async setLabel => { await syncEval(setLabel, force); await renderEvaluationTab(true); });
    if(sync) sync.addEventListener('click', () => go(false));
    if(change) change.addEventListener('click', () => go(true));
  }

  function wireLogInteractions(){
    const eng = document.getElementById('logEngineerFilter');
    const zone = document.getElementById('logZoneFilter');
    const project = document.getElementById('logProjectFilter');
    const from = document.getElementById('logFromDate');
    const to = document.getElementById('logToDate');
    if(eng) eng.addEventListener('change', ()=>{ logFilters.engineer=eng.value; renderLogView(); });
    if(zone) zone.addEventListener('change', ()=>{ logFilters.zone=zone.value; logFilters.project=''; renderLogView(); });
    if(project) project.addEventListener('change', ()=>{ logFilters.project=project.value; renderLogView(); });
    if(from) from.addEventListener('change', ()=>{ logFilters.from=from.value; renderLogView(); });
    if(to) to.addEventListener('change', ()=>{ logFilters.to=to.value; renderLogView(); });

    const exportBtn = document.getElementById('logExportCsvBtn');
    if(exportBtn) exportBtn.addEventListener('click', exportLogCsv);

    const monthPicker = document.getElementById('logMonthPicker');
    if(monthPicker) monthPicker.addEventListener('change', ()=>{ logMonth = monthPicker.value; renderLogView(); });

    document.querySelectorAll('.wd-input').forEach(inp=>{
      inp.addEventListener('change', async ()=>{
        const memberId = inp.dataset.member;
        const days = parseInt(inp.value,10)||0;
        try{
          await api('POST','/api/workdays',{memberId, month: logMonth, days});
          const existing = logWorkdays.find(w=>w.memberId===memberId && w.month===logMonth);
          if(existing) existing.days = days; else logWorkdays.push({memberId, month: logMonth, days});
          renderLogView();
        }catch(e){ alert(e.message); }
      });
    });
  }

  function renderLogView(){
    const el = document.getElementById('logView');
    el.innerHTML = renderProductivitySection() + renderLogTable();
    wireLogInteractions();
  }

  // ---------- DAILY REPORT TAB ----------
  // Staging area for the per-engineer monthly tracking workbook (see
  // lib/dailyReport.js). Engineers fill a month's rows in here, save once,
  // and export an .xlsx laid out exactly like the original's "Database"
  // table to paste into it. Unlike the other tabs this one holds unsaved
  // edits on screen, so the 8s poll must never rebuild it — see
  // renderDailyReportTab().
  let drLists = null;
  let drMonth = (()=>{ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0'); })();
  let drMemberId = null;   // whose report is open; null = not decided yet (decided on first render)
  let drMembers = [];      // who a team-wide viewer can switch between
  let drRows = [];         // working copy, edited in place
  let drCanEdit = false;
  let drDirty = false;
  let drLoadedKey = null;  // "month|member" currently on screen
  let drLoading = false;
  let drRowSeq = 0;
  let drSizeTop = ()=>{}; // re-measures the table so the top scrollbar matches it; set per render in wireDailyReport()
  const DR_FIELDS = ['date','status','project','area','package','item','type','subtype','revNo','numDwgs','description','notes','normalHours','dwgsStatus'];
  const DR_HEADERS = ['Date','Day','Weekend','Status','Project','Area / Zone','Package','Item','TYPE','Subtype','REV NO.','VALUE','NO OF DWGS','TOT NO OF DWGS','Task Description','Notes','Normal Hours','Day Fraction','DWGS Status'];

  window.addEventListener('resize', ()=> drSizeTop());
  window.addEventListener('beforeunload', (e)=>{ if(drDirty){ e.preventDefault(); e.returnValue=''; } });

  function escAttr(s){ return escapeHtml(s).replace(/"/g,'&quot;'); }
  function drTypeLabel(t){ return String(t||'').replace(/\s+/g,' '); } // the stored "CLEAN \nCOPY" has a real line break; show it on one line
  function drDayName(date){ return date ? parseIsoUTC(date).toLocaleDateString('en-US',{weekday:'long',timeZone:'UTC'}) : ''; }
  function drIsWeekendName(day){ return day==='Friday' || day==='Saturday'; } // same rule as the original's Weekend column
  function drValue(r){
    if(!drLists) return '';
    const row = drLists.valueTable.find(x=>x[0]===r.type && x[1]===r.subtype);
    const i = drLists.revNos.indexOf(r.revNo);
    return row && i>=0 ? row[2][i] : '';
  }
  // Mirrors the original: =IF(status="on progress",0,IFERROR(NO OF DWGS*VALUE,""))
  function drTot(r){
    if(r.dwgsStatus==='on progress') return 0;
    const v = drValue(r);
    if(v==='') return '';
    const n = (r.numDwgs===''||r.numDwgs==null) ? 0 : Number(r.numDwgs);
    return Math.round(n*v*1000)/1000;
  }
  function drFraction(r){ return (r.normalHours===''||r.normalHours==null) ? '' : Math.round(Number(r.normalHours)/8*1000)/1000; }
  function drMonthEnd(){ const [y,m]=drMonth.split('-').map(Number); return drMonth+'-'+String(new Date(Date.UTC(y,m,0)).getUTCDate()).padStart(2,'0'); }
  function drBlankRow(over){
    return Object.assign({_k:++drRowSeq, date:'', status:'At work', project:'', area:'', package:'', item:'', type:'', subtype:'', revNo:'', numDwgs:'', description:'', notes:'', normalHours:'', dwgsStatus:''}, over||{});
  }
  // Stable by date: rows entered for the same day keep the order they were typed in.
  function drSorted(rows){
    return rows.map((r,i)=>[r,i]).sort((a,b)=> a[0].date<b[0].date ? -1 : a[0].date>b[0].date ? 1 : a[1]-b[1]).map(x=>x[0]);
  }

  function renderDailyReportTab(){
    if(drMode==='allocation'){ renderAllocationTab(); return; }
    if(drMemberId===null) drMemberId = (!isOwner() && !isViewer()) ? session.id : '';
    if(drLoading) return;
    if(drLoadedKey === drMonth+'|'+drMemberId) return; // already on screen — never rebuild over unsaved edits
    loadDailyReport();
  }

  async function loadDailyReport(){
    const el = document.getElementById('dailyReportView');
    drLoading = true;
    if(!drLoadedKey) el.innerHTML = skeletonHtml();
    try{
      const data = await api('GET', '/api/daily-report?month='+encodeURIComponent(drMonth)+'&memberId='+encodeURIComponent(drMemberId||''));
      drLists = data.lists;
      drMembers = data.members || [];
      drCanEdit = !!data.canEdit;
      if(!drMemberId && drMembers.length){ // owner/viewer: no report of their own, start on the first engineer
        drMemberId = drMembers[0].id;
        return await loadDailyReport(); // awaited so the finally below can't clear drLoading while this is still in flight
      }
      drRows = (data.rows||[]).map(r=>Object.assign({}, r, {_k:++drRowSeq}));
      drDirty = false;
      drLoadedKey = drMonth+'|'+drMemberId;
      renderDailyReport();
    }catch(e){
      el.innerHTML = `<div class="dash-card"><div class="notif-empty">${escapeHtml(e.message)}</div></div>`;
    }finally{ drLoading = false; }
  }

  function drSelectHtml(field, options, current, labelFn){
    const opts = options.map(o=>`<option value="${escAttr(o)}" ${o===current?'selected':''}>${escapeHtml(labelFn?labelFn(o):o)}</option>`).join('');
    return `<select data-f="${field}" ${drCanEdit?'':'disabled'}><option value=""></option>${opts}</select>`;
  }
  function drSubtypeOptions(type){
    if(type) return drLists.subtypesByType[type] || [];
    return Array.from(new Set([].concat(...Object.values(drLists.subtypesByType)))); // no TYPE yet: offer every subtype
  }

  function drRowHtml(r){
    const dis = drCanEdit ? '' : 'disabled';
    const day = drDayName(r.date);
    const weekend = drIsWeekendName(day) ? 'Weekend' : '';
    const val = drValue(r), tot = drTot(r), frac = drFraction(r);
    return `
      <tr data-k="${r._k}" class="${weekend?'dr-row-weekend':''}">
        <td class="dr-actions">${drCanEdit ? `<button type="button" class="dr-row-btn" data-act="ins" title="Insert a new row right below this one">+</button><button type="button" class="dr-row-btn" data-act="dup" title="Duplicate this row">⧉</button><button type="button" class="dr-row-btn" data-act="del" title="Delete this row">✕</button>` : ''}</td>
        <td><input type="date" data-f="date" value="${escAttr(r.date)}" min="${drMonth}-01" max="${drMonthEnd()}" ${dis}></td>
        <td class="dr-calc" data-c="day">${day}</td>
        <td class="dr-calc" data-c="weekend">${weekend}</td>
        <td>${drSelectHtml('status', drLists.statuses, r.status)}</td>
        <td><input type="text" list="drProjects" data-f="project" value="${escAttr(r.project)}" ${dis}></td>
        <td><input type="text" data-f="area" value="${escAttr(r.area)}" ${dis}></td>
        <td><input type="text" list="drPackages" data-f="package" value="${escAttr(r.package)}" ${dis}></td>
        <td><input type="text" list="drItems" data-f="item" value="${escAttr(r.item)}" ${dis}></td>
        <td>${drSelectHtml('type', drLists.types, r.type, drTypeLabel)}</td>
        <td>${drSelectHtml('subtype', drSubtypeOptions(r.type), r.subtype)}</td>
        <td>${drSelectHtml('revNo', drLists.revNos, r.revNo)}</td>
        <td class="dr-calc" data-c="value">${val}</td>
        <td><input type="number" min="0" step="any" data-f="numDwgs" value="${escAttr(r.numDwgs)}" ${dis}></td>
        <td class="dr-calc" data-c="tot">${tot}</td>
        <td><input type="text" data-f="description" value="${escAttr(r.description)}" ${dis}></td>
        <td><input type="text" data-f="notes" value="${escAttr(r.notes)}" ${dis}></td>
        <td><input type="number" min="0" max="24" step="any" data-f="normalHours" value="${escAttr(r.normalHours)}" ${dis}></td>
        <td class="dr-calc" data-c="frac">${frac}</td>
        <td>${drSelectHtml('dwgsStatus', drLists.dwgsStatuses, r.dwgsStatus)}</td>
      </tr>`;
  }

  function drSummaryHtml(){
    const firstStatusByDate = {};
    drRows.forEach(r=>{ if(r.date && !(r.date in firstStatusByDate)) firstStatusByDate[r.date] = r.status; });
    const counts = {};
    Object.values(firstStatusByDate).forEach(s=>{ if(s) counts[s] = (counts[s]||0)+1; });
    const totalDwgs = drRows.reduce((s,r)=> s + (Number(r.numDwgs)||0), 0);
    const totalWeighted = Math.round(drRows.reduce((s,r)=> s + (Number(drTot(r))||0), 0)*1000)/1000;
    const hours = drRows.reduce((s,r)=> s + (Number(r.normalHours)||0), 0);
    const chips = Object.keys(counts).map(s=>`<span class="dr-chip"><b>${counts[s]}</b> ${escapeHtml(s)}</span>`);
    chips.push(`<span class="dr-chip"><b>${totalDwgs}</b> NO OF DWGS</span>`);
    chips.push(`<span class="dr-chip"><b>${totalWeighted}</b> TOT NO OF DWGS</span>`);
    chips.push(`<span class="dr-chip"><b>${Math.round(hours*100)/100}</b> hours</span>`);
    return chips.join('');
  }

  function drListsHtml(){
    const dl = (id, arr)=> `<datalist id="${id}">${arr.map(v=>`<option value="${escAttr(v)}"></option>`).join('')}</datalist>`;
    return dl('drProjects', drLists.projects) + dl('drPackages', drLists.packages) + dl('drItems', drLists.items);
  }

  function renderDailyReport(){
    const el = document.getElementById('dailyReportView');
    const memberPicker = drMembers.length ? `
      <select id="drMemberSel">${drMembers.map(m=>`<option value="${m.id}" ${m.id===drMemberId?'selected':''}>${escapeHtml(m.name)}</option>`).join('')}</select>
    ` : '';
    const editButtons = drCanEdit ? `
      <button type="button" class="ghost-btn" id="drAddBtn">+ Add row</button>
      <button type="button" class="ghost-btn" id="drFillBtn" title="Adds one row for every day of the month that doesn't have one yet (Fri/Sat and public holidays as Weekend)">+ Fill month days</button>
      <button type="button" class="primary-btn" id="drSaveBtn">Save</button>
    ` : '';
    const allBtn = isLeaderLike() ? `<button type="button" class="ghost-btn" id="drExportAllBtn">⬇ Export all engineers</button>` : '';
    el.innerHTML = `
      ${drListsHtml()}
      <div class="dash-card">
        <div class="dr-toolbar">
          ${reportsModeToggleHtml()}
          <div class="dr-controls">
            <input type="month" id="drMonthInput" value="${drMonth}">
            ${memberPicker}
            ${editButtons}
            <button type="button" class="ghost-btn" id="drExportBtn">⬇ Export Excel</button>
            ${allBtn}
          </div>
        </div>
        <div class="dr-hint">
          Enter each day's tasks, then press <b>Save</b> once. At the end of the month, <b>Export Excel</b> and paste into your original sheet:
          copy the data cells from the exported <i>Database</i> sheet and paste (<b>Ctrl+V</b>) on the first empty row of the original
          (Day / Weekend / VALUE / TOT / Day Fraction come as self-contained formulas, so they calculate after pasting).
          <span id="drDirtyNote" class="dr-unsaved" style="display:none;">&nbsp;● Unsaved changes</span>
        </div>
        <div class="dr-summary" id="drSummary">${drSummaryHtml()}</div>
        <div class="dr-hscroll-top" id="drHScrollTop" style="display:none;"><div id="drHScrollInner"></div></div>
        <div class="dr-table-wrap">
          <table class="dr-table">
            <thead><tr>
              <th class="dr-actions-th" style="min-width:108px;"></th><th style="min-width:128px;">Date</th><th style="min-width:84px;">Day</th><th style="min-width:84px;">Weekend</th><th style="min-width:116px;">Status</th>
              <th style="min-width:210px;">Project</th><th style="min-width:150px;">Area / Zone</th><th style="min-width:110px;">Package</th><th style="min-width:180px;">Item</th>
              <th style="min-width:140px;">TYPE</th><th style="min-width:96px;">Subtype</th><th style="min-width:116px;">REV NO.</th><th style="min-width:64px;">VALUE</th>
              <th style="min-width:96px;">NO OF DWGS</th><th style="min-width:96px;">TOT NO OF DWGS</th><th style="min-width:280px;">Task Description</th><th style="min-width:170px;">Notes</th>
              <th style="min-width:96px;">Normal Hours</th><th style="min-width:84px;">Day Fraction</th><th style="min-width:116px;">DWGS Status</th>
            </tr></thead>
            <tbody id="drBody">${drRows.map(drRowHtml).join('')}</tbody>
          </table>
          ${drRows.length ? '' : '<div class="notif-empty">No rows for this month yet.</div>'}
        </div>
      </div>
    `;
    drShowDirty();
    wireDailyReport();
  }

  function drShowDirty(){
    const n = document.getElementById('drDirtyNote');
    if(n) n.style.display = drDirty ? 'inline' : 'none';
  }
  function drMarkDirty(){ drDirty = true; drShowDirty(); }
  function drRefreshSummary(){ const s = document.getElementById('drSummary'); if(s) s.innerHTML = drSummaryHtml(); }

  // Map whatever the browser hands back for a <select> to the canonical list
  // entry — compared with whitespace collapsed so the "CLEAN \nCOPY" line
  // break can't make a valid pick look unknown.
  function drCanonical(list, raw){
    return list.find(o=>o===raw) || list.find(o=>drTypeLabel(o)===drTypeLabel(raw)) || '';
  }

  function drUpdateDerived(tr, r){
    const day = drDayName(r.date);
    const weekend = drIsWeekendName(day) ? 'Weekend' : '';
    tr.classList.toggle('dr-row-weekend', !!weekend);
    const set = (c, v)=>{ const cell = tr.querySelector(`[data-c="${c}"]`); if(cell) cell.textContent = v; };
    set('day', day); set('weekend', weekend); set('value', drValue(r)); set('tot', drTot(r)); set('frac', drFraction(r));
  }

  function wireDailyReport(){
    wireReportsModeToggle();
    document.getElementById('drMonthInput').addEventListener('change', (e)=>{
      if(!e.target.value) return;
      if(drDirty && !confirm('You have unsaved changes. Discard them and switch month?')){ e.target.value = drMonth; return; }
      drMonth = e.target.value; drLoadedKey = null; drDirty = false; loadDailyReport();
    });
    const sel = document.getElementById('drMemberSel');
    if(sel) sel.addEventListener('change', ()=>{
      if(drDirty && !confirm('You have unsaved changes. Discard them and switch engineer?')){ sel.value = drMemberId; return; }
      drMemberId = sel.value; drLoadedKey = null; drDirty = false; loadDailyReport();
    });
    document.getElementById('drExportBtn').addEventListener('click', ()=> exportDailyReport(false));
    const allBtn = document.getElementById('drExportAllBtn');
    if(allBtn) allBtn.addEventListener('click', ()=> exportDailyReport(true));

    const addBtn = document.getElementById('drAddBtn');
    if(addBtn) addBtn.addEventListener('click', ()=>{
      const last = drRows[drRows.length-1];
      const date = last && last.date ? last.date : (todayStr().slice(0,7)===drMonth ? todayStr() : drMonth+'-01');
      const row = drBlankRow({date});
      if(last && last.status==='At work'){ row.project = last.project; row.area = last.area; row.package = last.package; } // consecutive entries are usually the same project
      drRows.push(row);
      drMarkDirty(); drRerenderBody();
    });
    const fillBtn = document.getElementById('drFillBtn');
    if(fillBtn) fillBtn.addEventListener('click', drFillMonth);
    const saveBtn = document.getElementById('drSaveBtn');
    if(saveBtn) saveBtn.addEventListener('click', saveDailyReport);

    const body = document.getElementById('drBody');
    const rowOf = (el)=>{ const tr = el.closest('tr'); return tr ? drRows.find(r=>String(r._k)===tr.dataset.k) : null; };
    // Typing updates the model and the derived cells in place — a full
    // re-render on every keystroke would drop focus mid-word.
    body.addEventListener('input', (e)=>{
      const f = e.target.dataset.f; const r = rowOf(e.target);
      if(!f || !r || e.target.tagName==='SELECT') return;
      r[f] = e.target.value;
      drMarkDirty(); drUpdateDerived(e.target.closest('tr'), r); drRefreshSummary();
    });
    body.addEventListener('change', (e)=>{
      const f = e.target.dataset.f; const r = rowOf(e.target);
      if(!f || !r || e.target.tagName!=='SELECT') return;
      const lists = { status: drLists.statuses, type: drLists.types, subtype: drSubtypeOptions(r.type), revNo: drLists.revNos, dwgsStatus: drLists.dwgsStatuses };
      r[f] = drCanonical(lists[f], e.target.value);
      if(f==='type' && r.subtype && !drSubtypeOptions(r.type).includes(r.subtype)) r.subtype = '';
      drMarkDirty();
      const tr = e.target.closest('tr');
      if(f==='type'){ // the Subtype dropdown's options depend on TYPE, so rebuild this row
        const tmp = document.createElement('tbody'); tmp.innerHTML = drRowHtml(r);
        tr.replaceWith(tmp.firstElementChild);
        drSizeTop();
      } else drUpdateDerived(tr, r);
      drRefreshSummary();
    });
    body.addEventListener('click', (e)=>{
      const btn = e.target.closest('[data-act]'); if(!btn) return;
      const r = rowOf(btn); if(!r) return;
      const idx = drRows.indexOf(r);
      let focusKey = null;
      if(btn.dataset.act==='del'){ drRows.splice(idx,1); }
      else if(btn.dataset.act==='dup'){ drRows.splice(idx+1, 0, Object.assign({}, r, {_k:++drRowSeq})); }
      else if(btn.dataset.act==='ins'){ // a new task for the same day, placed right under this row instead of at the bottom of the month
        const row = drBlankRow({date: r.date});
        if(r.status==='At work'){ row.project = r.project; row.area = r.area; row.package = r.package; }
        drRows.splice(idx+1, 0, row);
        focusKey = row._k;
      }
      drMarkDirty(); drRerenderBody();
      if(focusKey){
        const input = document.querySelector(`#drBody tr[data-k="${focusKey}"] [data-f="${drRows.find(x=>x._k===focusKey).project ? 'description' : 'project'}"]`);
        if(input){ input.focus(); input.scrollIntoView({block:'nearest', inline:'nearest'}); }
      }
    });

    // A second horizontal scrollbar above the table, kept in step with the
    // one at the bottom — with ~20 columns and a tall table, the bottom bar
    // can be far out of reach.
    const wrap = document.querySelector('#dailyReportView .dr-table-wrap');
    const top = document.getElementById('drHScrollTop');
    const inner = document.getElementById('drHScrollInner');
    const table = wrap.querySelector('table');
    drSizeTop = ()=>{ inner.style.width = wrap.scrollWidth+"px"; top.style.display = wrap.scrollWidth > wrap.clientWidth ? "block" : "none"; };
    top.addEventListener('scroll', ()=>{ if(wrap.scrollLeft !== top.scrollLeft) wrap.scrollLeft = top.scrollLeft; });
    wrap.addEventListener('scroll', ()=>{ if(top.scrollLeft !== wrap.scrollLeft) top.scrollLeft = wrap.scrollLeft; });
    drSizeTop();
    if(window.ResizeObserver){ const ro = new ResizeObserver(()=>drSizeTop()); ro.observe(table); ro.observe(wrap); }
  }

  function drRerenderBody(){
    document.getElementById('drBody').innerHTML = drRows.map(drRowHtml).join('');
    drRefreshSummary();
    drSizeTop(); // new rows can make the columns wider than before
  }

  function drFillMonth(){
    const ans = prompt('Normal hours to prefill on working days (leave empty to skip):', '');
    if(ans===null) return;
    const hours = ans.trim()==='' ? '' : Number(ans);
    if(hours!=='' && (!isFinite(hours) || hours<0 || hours>24)){ alert('Enter a number between 0 and 24.'); return; }
    const [y,m] = drMonth.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(y,m,0)).getUTCDate();
    const have = new Set(drRows.map(r=>r.date));
    const holidays = new Set((state.taxonomy && state.taxonomy.holidays) || []);
    let added = 0;
    for(let d=1; d<=daysInMonth; d++){
      const date = drMonth+'-'+String(d).padStart(2,'0');
      if(have.has(date)) continue;
      const off = drIsWeekendName(drDayName(date)) || holidays.has(date);
      drRows.push(drBlankRow({date, status: off?'Weekend':'At work', normalHours: off?'':hours}));
      added++;
    }
    if(!added){ alert('Every day of this month already has a row.'); return; }
    drRows = drSorted(drRows);
    drMarkDirty(); drRerenderBody();
  }

  async function saveDailyReport(){
    const btn = document.getElementById('drSaveBtn');
    btn.disabled = true;
    try{
      const rows = drSorted(drRows).map(r=>{ const o = {}; DR_FIELDS.forEach(f=>{ o[f] = r[f]; }); return o; });
      await api('PUT', '/api/daily-report', {month: drMonth, memberId: drMemberId, rows});
      drDirty = false; drLoadedKey = null;
      await loadDailyReport();
    }catch(e){ alert(e.message); btn.disabled = false; }
  }

  // ---- export ----
  // Day, Weekend, VALUE, TOT NO OF DWGS and Day Fraction are formulas in the
  // original workbook. We export them as SELF-CONTAINED formulas: they only
  // reference cells on the same row (no other sheet), and the VALUE lookup
  // table is embedded, so a plain Ctrl+V into the original works without
  // creating external links to the exported file. With no row number (CSV
  // fallback) they are left empty. Empty cells are null (truly blank), never
  // '' — an empty string is a real cell and defeats "Skip blanks".
  const xq = s => '"' + String(s).replace(/"/g,'""') + '"';
  function drValueFormula(n){
    const vt = (drLists && drLists.valueTable) || [];
    const revs = (drLists && drLists.revNos) || [];
    if(!vt.length || !revs.length) return null;
    const keys = '{' + vt.map(v=> xq(v[0]+'|'+v[1])).join(';') + '}';
    const matrix = '{' + vt.map(v=> v[2].join(',')).join(';') + '}';
    const heads = '{' + revs.map(xq).join(',') + '}';
    return `IFERROR(INDEX(${matrix},MATCH(I${n}&"|"&J${n},${keys},0),MATCH(K${n},${heads},0)),"")`;
  }
  function drExportRow(r, n){
    const f = formula => (n && formula) ? {formula} : null;
    const num = v => (v===''||v==null) ? null : Number(v);
    return [
      r.date ? parseIsoUTC(r.date) : null,
      f(`TEXT(A${n},"[$-en-US]dddd")`),
      f(`IF(OR($B${n}="Friday",$B${n}="Saturday"),"Weekend","")`),
      r.status||null, r.project||null, r.area||null, r.package||null, r.item||null,
      r.type||null, r.subtype||null, r.revNo||null,
      f(drValueFormula(n)),
      num(r.numDwgs),
      f(`IF(S${n}="on progress",0,IFERROR(M${n}*L${n},""))`),
      r.description||null, r.notes||null, num(r.normalHours),
      f(`IFERROR($Q${n}/8,"")`),
      r.dwgsStatus||null
    ];
  }

  function loadExcelJs(){
    if(window.ExcelJS) return Promise.resolve(window.ExcelJS);
    const urls = ['https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js', 'https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js'];
    return urls.reduce((p,u)=> p.catch(()=> new Promise((resolve,reject)=>{
      const s = document.createElement('script');
      s.src = u;
      s.onload = ()=> window.ExcelJS ? resolve(window.ExcelJS) : reject(new Error('ExcelJS missing'));
      s.onerror = ()=> reject(new Error('could not load '+u));
      document.head.appendChild(s);
    })), Promise.reject(new Error('start')));
  }

  function drAddSheet(wb, name, rows){
    let title = (name||'Database').replace(/[\[\]:*?\/\\]/g,' ').trim().slice(0,31) || 'Sheet';
    let n = 2;
    while(wb.getWorksheet(title)) title = title.slice(0,28)+' '+(n++);
    const ws = wb.addWorksheet(title);
    ws.addRow(DR_HEADERS);
    rows.forEach(r=> ws.addRow(drExportRow(r, ws.rowCount + 1)));
    const head = ws.getRow(1);
    head.font = {bold:true, color:{argb:'FF161616'}};
    head.eachCell(c=>{ c.fill = {type:'pattern', pattern:'solid', fgColor:{argb:'FFC6E0B4'}}; c.alignment = {vertical:'middle', wrapText:true}; });
    [12,11,10,12,34,18,12,26,16,11,12,8,12,14,40,22,12,11,13].forEach((w,i)=>{ ws.getColumn(i+1).width = w; });
    for(let i=2; i<=ws.rowCount; i++) ws.getCell(i,1).numFmt = '[$-409]d-mmm-yy;@';
    ws.views = [{state:'frozen', ySplit:1}];
    ws.autoFilter = {from:{row:1,column:1}, to:{row:1,column:DR_HEADERS.length}};
  }

  function drAddReadme(wb, who){
    const ws = wb.addWorksheet('README');
    ws.getColumn(1).width = 110;
    [
      `Generated by Click — Daily Report — ${who} — ${drMonth}`,
      '',
      'HOW TO PASTE INTO THE ORIGINAL SHEET',
      '1. Select the data cells on the "Database" sheet here (A2 down to the last row, all columns) and copy.',
      '2. In the original workbook, click the first empty row of the Database table.',
      '3. Press Ctrl+V (normal paste).',
      '',
      'Day, Weekend, VALUE, TOT NO OF DWGS and Day Fraction are exported as formulas that only use the same row,',
      'so they calculate correctly after pasting and do not link back to this file.',
      'Note: the VALUE weights are built into the formula (same table as the Lists sheet at export time).',
      '',
      'طريقة اللصق: انسخ الصفوف من تاب Database هنا ← في الشيت الأصلي اضغط أول صف فاضي في الجدول ← Ctrl+V عادي.',
      'أعمدة Day / Weekend / VALUE / TOT NO OF DWGS / Day Fraction بتتحسب لوحدها بعد اللصق ومش بتعمل link للملف ده.'
    ].forEach(t=> ws.addRow([t]));
    ws.getRow(1).font = {bold:true};
    ws.getRow(3).font = {bold:true};
  }

  function downloadBlobFile(blob, filename){
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  async function exportDailyReport(all){
    const btn = document.getElementById(all ? 'drExportAllBtn' : 'drExportBtn');
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Preparing…';
    try{
      let groups; // [{name, rows}]
      if(all){
        const data = await api('GET', '/api/daily-report?month='+encodeURIComponent(drMonth)+'&memberId=all');
        const byMember = {};
        (data.rows||[]).forEach(r=>{ (byMember[r.memberId] = byMember[r.memberId] || {name:r.memberName||'Engineer', rows:[]}).rows.push(r); });
        groups = Object.values(byMember).map(g=>({name:g.name, rows:drSorted(g.rows)})).sort((a,b)=>a.name.localeCompare(b.name));
        if(!groups.length){ alert('Nobody has saved any rows for '+drMonth+' yet.'); return; }
      } else {
        if(!drRows.length){ alert('There are no rows to export for '+drMonth+'.'); return; }
        const m = drMembers.find(x=>x.id===drMemberId);
        groups = [{name: (m && m.name) || (session && session.name) || 'Engineer', rows: drSorted(drRows)}];
      }
      const fileName = all ? `Daily Report - All engineers - ${drMonth}` : `Daily Report - ${groups[0].name} - ${drMonth}`;
      try{
        const ExcelJS = await loadExcelJs();
        const wb = new ExcelJS.Workbook();
        groups.forEach(g=> drAddSheet(wb, all ? g.name : 'Database', g.rows));
        drAddReadme(wb, all ? 'All engineers' : groups[0].name);
        const buf = await wb.xlsx.writeBuffer();
        downloadBlobFile(new Blob([buf], {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}), fileName+'.xlsx');
      }catch(libErr){
        // Couldn't load the spreadsheet library (blocked CDN, offline): a
        // CSV opens in Excel and pastes exactly the same way.
        const lines = [DR_HEADERS].concat(...groups.map(g=> g.rows.map(r=>{
          const row = drExportRow(r); if(r.date) row[0] = r.date; return all ? row.concat([g.name]) : row;
        })));
        if(all) lines[0] = DR_HEADERS.concat(['Engineer']);
        const csv = '﻿' + lines.map(row=> row.map(csvEscape).join(',')).join('\r\n');
        downloadBlobFile(new Blob([csv], {type:'text/csv;charset=utf-8;'}), fileName+'.csv');
        alert('The Excel library could not be loaded, so a CSV was downloaded instead — it opens in Excel and pastes the same way.');
      }
    }catch(e){ alert(e.message); }
    finally{ btn.disabled = false; btn.textContent = label; }
  }

  // ---------- PC PASSWORD ----------
  // Each person's own device logins (see the PC PASSWORDS section of
  // server.js — the server only ever returns the caller's own rows, stored
  // encrypted; the owner also gets everyone's, read-only). Passwords stay masked until "Show" is pressed and are
  // dropped from memory/DOM on logout. Loaded fresh each time the tab is
  // opened, and NOT rebuilt by the 8s poll, so a half-typed form survives.
  let pcItems = [];
  let pcLoaded = false;
  let pcLoading = false;
  let pcCanSeeAll = false; // owner: also gets everyone else's entries (read-only)
  let pcEditId = null; // id being edited, 'new' for the add form, null for none
  const pcShown = new Set();

  function renderPcPasswordTab(){
    if(pcLoaded || pcLoading) return;
    loadPcPasswords();
  }
  async function loadPcPasswords(){
    const el = document.getElementById('pcPasswordView');
    pcLoading = true;
    if(!el.innerHTML) el.innerHTML = skeletonHtml();
    try{
      const data = await api('GET', '/api/pc-passwords');
      pcItems = data.items || [];
      pcCanSeeAll = !!data.canSeeAll;
      pcLoaded = true;
      renderPcPassword();
    }catch(e){
      el.innerHTML = `<div class="dash-card"><div class="notif-empty">${escapeHtml(e.message)}</div></div>`;
    }finally{ pcLoading = false; }
  }
  function clearPcPasswords(){
    pcItems = []; pcLoaded = false; pcEditId = null; pcShown.clear();
    document.getElementById('pcPasswordView').innerHTML = '';
  }

  function pcFormHtml(it){
    const v = it || {pcName:'', username:'', password:''};
    return `<form class="pc-form" id="pcForm" autocomplete="off">
      <input type="text" id="pcNameInput" placeholder="PC name (e.g. DMC-PC-014)" maxlength="80" value="${escAttr(v.pcName)}" required>
      <input type="text" id="pcUserInput" placeholder="Windows username" maxlength="80" value="${escAttr(v.username)}" autocomplete="off">
      <input type="text" id="pcPwInput" placeholder="Password" maxlength="200" value="${escAttr(v.password||'')}" autocomplete="off" spellcheck="false" required>
      <button type="submit" class="primary-btn" id="pcSaveBtn">Save</button>
      <button type="button" class="ghost-btn" id="pcCancelBtn">Cancel</button>
    </form>`;
  }

  function renderPcPassword(){
    const el = document.getElementById('pcPasswordView');
    const mineItems = pcItems.filter(it=> it.mine!==false);
    const othersByPerson = {};
    pcItems.filter(it=> it.mine===false).forEach(it=>{ (othersByPerson[it.ownerName] = othersByPerson[it.ownerName] || []).push(it); });
    const itemHtml = it=>{
      if(pcEditId===it.id) return `<div class="pc-item">${pcFormHtml(it)}</div>`;
      const mine = it.mine!==false;
      const shown = pcShown.has(it.id);
      const pw = it.password==null ? '<span class="pc-bad">Can\'t be decrypted (server key changed)'+(mine?' — edit to set it again':' — they need to set it again')+'</span>'
        : `<span class="pc-pw ${shown?'':'masked'}">${shown ? escapeHtml(it.password) : '••••••••••'}</span>`;
      return `<div class="pc-item" data-id="${escAttr(it.id)}">
        <div class="pc-main">
          <div class="pc-name">🖥 ${escapeHtml(it.pcName)}</div>
          <div class="pc-meta">${it.username ? 'User: <b>'+escapeHtml(it.username)+'</b>' : '<span class="pc-dim">no username</span>'}</div>
          <div class="pc-meta">Password: ${pw}</div>
        </div>
        <div class="pc-btns">
          ${it.password==null ? '' : `<button type="button" class="ghost-btn" data-act="show">${shown?'Hide':'Show'}</button><button type="button" class="ghost-btn" data-act="copy">Copy</button>`}
          ${mine ? '<button type="button" class="ghost-btn" data-act="edit">Edit</button><button type="button" class="ghost-btn" data-act="del">Delete</button>' : ''}
        </div>
      </div>`;
    };
    const rows = mineItems.map(itemHtml).join('');
    const othersHtml = Object.keys(othersByPerson).sort((a,b)=>a.localeCompare(b)).map(name=>
      `<div class="pc-person">${escapeHtml(name)}</div>${othersByPerson[name].map(itemHtml).join('')}`).join('');
    const hint = pcCanSeeAll
      ? 'Your own devices are below, followed by every team member\'s (read-only). Each person can see their own; as owner you can see all. Stored encrypted, never in plain text.'
      : 'Your own device passwords — <b>only you and the owner can see them</b>. They\'re stored encrypted, never in plain text.';
    el.innerHTML = `<div class="dash-card">
      <div class="dr-hint">${hint}</div>
      ${pcCanSeeAll ? '<div class="pc-person">Your devices</div>' : ''}
      ${rows || (pcEditId==='new' ? '' : '<div class="notif-empty">No devices saved yet.</div>')}
      ${pcEditId==='new' ? `<div class="pc-item">${pcFormHtml(null)}</div>` : ''}
      ${pcEditId===null ? '<button type="button" class="primary-btn" id="pcAddBtn" style="margin-top:12px;">+ Add device</button>' : ''}
      ${othersHtml}
    </div>`;
    wirePcPassword();
  }

  function wirePcPassword(){
    const el = document.getElementById('pcPasswordView');
    const add = document.getElementById('pcAddBtn');
    if(add) add.addEventListener('click', ()=>{ pcEditId='new'; renderPcPassword(); document.getElementById('pcNameInput').focus(); });
    const form = document.getElementById('pcForm');
    if(form){
      document.getElementById('pcCancelBtn').addEventListener('click', ()=>{ pcEditId=null; renderPcPassword(); });
      form.addEventListener('submit', async (e)=>{
        e.preventDefault();
        const body = {pcName:document.getElementById('pcNameInput').value, username:document.getElementById('pcUserInput').value, password:document.getElementById('pcPwInput').value};
        const btn = document.getElementById('pcSaveBtn'); btn.disabled = true;
        try{
          if(pcEditId==='new') await api('POST', '/api/pc-passwords', body);
          else await api('PUT', '/api/pc-passwords/'+encodeURIComponent(pcEditId), body);
          pcEditId = null; pcLoaded = false; await loadPcPasswords();
        }catch(err){ alert(err.message); btn.disabled = false; }
      });
    }
    el.querySelectorAll('.pc-item[data-id]').forEach(row=>{
      const id = row.dataset.id;
      const it = pcItems.find(x=>x.id===id);
      row.querySelectorAll('[data-act]').forEach(b=> b.addEventListener('click', async ()=>{
        const act = b.dataset.act;
        if(act==='show'){ pcShown.has(id) ? pcShown.delete(id) : pcShown.add(id); renderPcPassword(); }
        else if(act==='edit'){ pcEditId = id; renderPcPassword(); document.getElementById('pcPwInput').focus(); }
        else if(act==='copy'){
          try{ await navigator.clipboard.writeText(it.password); b.textContent = 'Copied ✓'; setTimeout(()=>{ b.textContent='Copy'; }, 1500); }
          catch(e){ alert('Couldn\'t copy — press Show and copy it manually.'); }
        } else if(act==='del'){
          if(!confirm('Delete "'+it.pcName+'"?')) return;
          try{ await api('DELETE', '/api/pc-passwords/'+encodeURIComponent(id)); pcShown.delete(id); pcLoaded = false; await loadPcPasswords(); }
          catch(err){ alert(err.message); }
        }
      }));
    });
  }

  // ---------- THE TECHNICAL GAMES ----------
  // A quiz for the department (see lib/games.js). The owner builds and runs
  // games; everyone else plays each one once, 30 seconds per question. The
  // server owns the clock and the answers — this file only shows the current
  // question and counts down from the server's issue time. Nothing here is
  // rebuilt by the 8s poll: the list loads when the tab is opened, and a
  // running game keeps its own screen.
  let gmData = null;          // GET /api/games
  let gmLoaded = false;
  let gmLoading = false;
  let gmScreen = 'list';      // list | detail | editor | play | result
  let gmDetail = null;        // GET /api/games/:id
  let gmEditor = null;        // {id, title, prize, questions:[...]} while editing
  let gmPlay = null;          // the running attempt
  let gmResult = null;
  let gmMarks = {};           // owner's unsaved paragraph marks: 'playId|qid' -> 0|1|null
  let gmShowAllAnswers = false; // owner's "what each player got wrong": also list the right ones
  let gmAud = null;          // owner's audience editor for the open game: {mode:'all'|'selected', ids:Set, dirty}
  let gmTimer = null;
  const gmEl = ()=> document.getElementById('gamesView');
  const gmStoreKey = id => 'click.game.' + id + '.' + ((session && session.id) || '');
  function gmSaveProgress(){ try{ localStorage.setItem(gmStoreKey(gmPlay.gameId), JSON.stringify(gmPlay)); }catch(e){} }
  function gmLoadProgress(id){ try{ return JSON.parse(localStorage.getItem(gmStoreKey(id)) || 'null'); }catch(e){ return null; } }
  function gmClearProgress(id){ try{ localStorage.removeItem(gmStoreKey(id)); }catch(e){} }
  const gmFmt = ms => { const s = Math.round((ms||0)/1000); return Math.floor(s/60) + ':' + String(s%60).padStart(2,'0'); };
  const gmTimeText = s => s.textSeconds===s.seconds ? s.seconds + 's per question' : s.seconds + 's per question (' + s.textSeconds + 's for paragraph ones)';
  const gmMedal = r => r===1 ? '🥇' : r===2 ? '🥈' : r===3 ? '🥉' : String(r);

  function renderGamesTab(){
    if(gmLoaded || gmLoading) return;
    loadGames();
  }
  function clearGames(){
    clearInterval(gmTimer); gmTimer = null;
    gmData = null; gmLoaded = false; gmScreen = 'list'; gmDetail = null; gmEditor = null; gmPlay = null; gmResult = null; gmMarks = {}; gmAud = null;
    gmEl().innerHTML = '';
  }
  async function loadGames(){
    const el = gmEl();
    gmLoading = true;
    if(!el.innerHTML) el.innerHTML = skeletonHtml();
    try{
      gmData = await api('GET', '/api/games');
      gmLoaded = true;
      if(gmScreen==='list') renderGmList();
    }catch(e){
      el.innerHTML = `<div class="dash-card"><div class="notif-empty">${escapeHtml(e.message)}</div></div>`;
    }finally{ gmLoading = false; }
  }
  function gmGoList(){
    clearInterval(gmTimer); gmTimer = null;
    gmScreen = 'list'; gmDetail = null; gmEditor = null; gmPlay = null; gmResult = null; gmMarks = {};
    gmLoaded = false; loadGames();
  }
  function gmBadge(s){ return `<span class="gm-badge gm-${s}">${s==='draft'?'Draft':s==='open'?'Open':'Closed'}</span>`; }
  function gmBack(label, act){ return `<button type="button" class="ghost-btn gm-back" data-gm="${act||'list'}">← ${label||'All games'}</button>`; }

  // ----- list -----
  function renderGmList(){
    const d = gmData, el = gmEl();
    const cards = d.games.map(g=>{
      const m = g.mine;
      let action = `<button type="button" class="ghost-btn" data-gm="view" data-id="${escAttr(g.id)}">${g.status==='draft'?'Edit / manage':'Leaderboard'}</button>`;
      if(d.canHost) action += `<button type="button" class="ghost-btn" data-gm="dup" data-id="${escAttr(g.id)}" title="Make a fresh copy to run again">⧉ Run again</button>`;
      if(d.canHost) action += `<button type="button" class="ghost-btn gm-del" data-gm="delete" data-id="${escAttr(g.id)}" title="Delete this game">🗑 Delete</button>`;
      if(d.canPlay && g.status==='open' && !m) action =`<button type="button" class="primary-btn" data-gm="play" data-id="${escAttr(g.id)}">▶ Play now</button>` + action;
      if(d.canPlay && g.status==='open' && m && m.state==='started'){
        action = (gmLoadProgress(g.id)
          ? `<button type="button" class="primary-btn" data-gm="resume" data-id="${escAttr(g.id)}">▶ Resume</button>`
          : '<span class="gm-note">Started — can\'t be restarted</span>') + action;
      }
      let status = '';
      if(m && m.state==='finished') status = `<span class="dr-chip">You played · <b>${m.score}</b> pts${m.pending?' (+'+m.pending+' pending)':''}${m.rank?' · rank <b>'+m.rank+'</b>':''}</span>`;
      else if(g.status==='closed' && g.winnerName) status = `<span class="dr-chip">🏆 Winner: <b>${escapeHtml(g.winnerName)}</b></span>`;
      const extra = d.canHost ? `<span class="dr-chip">${g.boardVisible?'👁 Leaderboard visible':'🔒 Leaderboard hidden'}</span><span class="dr-chip">👥 <b>${g.audienceCount==null?'Everyone':g.audienceCount+' selected'}</b></span><span class="dr-chip"><b>${g.playersFinished}</b> finished${g.pendingGrades?' · <b>'+g.pendingGrades+'</b> to grade':''}</span>` : `<span class="dr-chip"><b>${g.playersFinished}</b> played</span>`;
      return `<div class="gm-card">
        <div class="gm-card-main">
          <div class="gm-card-title">${escapeHtml(g.title)} ${gmBadge(g.status)}</div>
          <div class="gm-meta">${g.questionCount} questions · ${gmTimeText(g.settings)}${g.prize?' · 🎁 '+escapeHtml(g.prize):''}</div>
          <div class="gm-chips">${status}${extra}</div>
        </div>
        <div class="gm-card-actions">${action}</div>
      </div>`;
    }).join('');
    el.innerHTML = `<div class="dash-card">
      <div class="gm-head">
        <div>
          <div class="gm-title">🎮 The Technical Games</div>
          <div class="dr-hint" style="margin:4px 0 0;">Take a break from work: technical questions against the clock, one attempt per game — the winner takes the prize.</div>
        </div>
        ${d.canHost ? '<div class="gm-tools" style="margin:0;"><button type="button" class="ghost-btn" data-gm="standings">📊 Overall standings</button><button type="button" class="primary-btn" data-gm="new">+ New game</button></div>' : ''}
      </div>
      ${cards || `<div class="notif-empty">${d.canHost ? 'No games yet — create the first one.' : 'No games yet. Check back soon!'}</div>`}
    </div>`;
    wireGames();
  }

  // ----- owner: overall standings across all rounds -----
  let gmStand = null;
  async function openGmStandings(){
    const el = gmEl();
    el.innerHTML = skeletonHtml();
    try{
      gmStand = await api('GET', '/api/games/standings');
      gmScreen = 'standings';
      renderGmStandings();
    }catch(e){ alert(e.message); gmGoList(); }
  }
  function renderGmStandings(){
    const s = gmStand, el = gmEl();
    const cell = (r, g)=>{ const x = r.scores[g.id]; return x ? '<b>'+x.score+'</b>'+(x.pending?' <span class="gm-pending" title="Paragraph answers still to be graded">+'+x.pending+'</span>':'') : '<span class="gm-note">–</span>'; };
    const table = s.rows.length
      ? `<div style="overflow-x:auto;"><table class="gm-table"><thead><tr><th>#</th><th>Player</th>${s.rounds.map(g=>`<th title="${escAttr(g.title)}">${escapeHtml(g.title)}<div class="gm-note">/ ${g.maxScore}</div></th>`).join('')}<th>Total</th><th>Rounds</th><th>Time</th></tr></thead><tbody>${
        s.rows.map(r=>`<tr><td>${gmMedal(r.rank)}</td><td>${escapeHtml(r.userName)}</td>${s.rounds.map(g=>`<td>${cell(r,g)}</td>`).join('')}<td><b>${r.total}</b>${r.pending?' <span class="gm-pending" title="Paragraph answers still to be graded">+'+r.pending+' pending</span>':''}</td><td>${r.played} / ${s.rounds.length}</td><td>${gmFmt(r.totalMs)}</td></tr>`).join('')
      }</tbody></table></div><div class="dr-hint" style="margin-top:8px;">Total = the sum of each player's points in every round they played. Ties are broken by total time. “+n” = paragraph answers you haven't graded yet.</div>`
      : '<div class="notif-empty">Nobody has finished a round yet.</div>';
    el.innerHTML = `<div class="dash-card">
      ${gmBack()}
      <div class="gm-head"><div><div class="gm-title">📊 Overall standings</div>
        <div class="gm-meta">${s.rounds.length} round${s.rounds.length===1?'':'s'} · ${s.rows.length} player${s.rows.length===1?'':'s'}</div></div>
        ${s.rows.length ? '<button type="button" class="ghost-btn" data-gm="copyStandings">Copy table</button>' : ''}</div>
      ${table}
    </div>`;
    wireGames();
  }
  function gmCopyStandings(b){
    const s = gmStand;
    const lines = [['#','Player'].concat(s.rounds.map(g=>g.title), ['Total','Pending','Rounds played','Time']).join('\t')]
      .concat(s.rows.map(r=>[r.rank, r.userName].concat(s.rounds.map(g=>r.scores[g.id] ? r.scores[g.id].score : ''), [r.total, r.pending, r.played, gmFmt(r.totalMs)]).join('\t')));
    const done = ()=>{ const t = b.textContent; b.textContent = 'Copied ✓'; setTimeout(()=>{ b.textContent = t; }, 1500); };
    if(navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(lines.join('\n')).then(done, ()=>alert('Couldn\'t copy.'));
    else alert('Copying isn\'t available in this browser.');
  }

  // ----- detail: leaderboard / review / owner tools -----
  async function openGmDetail(id){
    const el = gmEl();
    el.innerHTML = skeletonHtml();
    try{
      gmDetail = await api('GET', '/api/games/' + encodeURIComponent(id));
      gmScreen = 'detail'; gmMarks = {};
      gmAud = gmDetail.members ? {mode: gmDetail.audience ? 'selected' : 'all', ids: new Set(gmDetail.audience || []), dirty: false} : null;
      renderGmDetail();
    }catch(e){ alert(e.message); gmGoList(); }
  }
  function gmGradeOf(sub, qid){
    const k = sub.playId + '|' + qid;
    return (k in gmMarks) ? gmMarks[k] : (sub.grades && sub.grades[qid] !== undefined ? sub.grades[qid] : undefined);
  }
  // How one player did on one question: 'right' | 'wrong' | 'timeout' | 'blank' | 'pending'.
  function gmMarkOf(q, sub){
    const a = (sub.answers||[]).find(x=>x.q===q.id);
    if(!a || a.missed) return 'timeout';
    if(q.type==='mc') return a.c==null ? 'blank' : (a.c===q.correct ? 'right' : 'wrong');
    if(!a.t) return 'blank';
    const g = gmGradeOf(sub, q.id);
    return g===1 ? 'right' : g===0 ? 'wrong' : 'pending';
  }
  // Owner view: what each player got wrong, plus which questions caught people out.
  function gmAnswersHtml(d){
    if(!d.submissions || !d.submissions.length) return '';
    const qs = d.questions;
    const order = d.leaderboard.map(r=>d.submissions.find(s=>s.playId===r.playId)).filter(Boolean);
    const perQ = qs.map(()=>({right:0, wrong:0, pending:0}));
    const players = order.map(sub=>{
      const marks = qs.map(q=>gmMarkOf(q, sub));
      marks.forEach((m,i)=>{ if(m==='right') perQ[i].right++; else if(m==='pending') perQ[i].pending++; else perQ[i].wrong++; });
      const row = d.leaderboard.find(r=>r.playId===sub.playId);
      const wrongN = marks.filter(m=>m==='wrong'||m==='timeout'||m==='blank').length;
      const items = qs.map((q,i)=>{
        const m = marks[i];
        if(m==='right' && !gmShowAllAnswers) return '';
        const a = (sub.answers||[]).find(x=>x.q===q.id) || {};
        let yours, correct = '';
        if(q.type==='mc'){
          yours = a.missed||!a ? 'ran out of time' : (a.c==null ? 'no answer' : escapeHtml(q.options[a.c]));
          correct = 'Correct: <b>' + escapeHtml(q.options[q.correct]) + '</b>';
        } else {
          yours = a.missed ? 'ran out of time' : (a.t ? escapeHtml(a.t) : 'no answer');
          correct = q.answer ? 'Model answer: <b>' + escapeHtml(q.answer) + '</b>' : '';
        }
        const tag = {right:'✓',wrong:'✗',timeout:'⏱',blank:'✗',pending:'…'}[m];
        return `<div class="gm-ans gm-ans-${m}"><span class="gm-ans-tag">${tag}</span><div><div class="gm-ans-q">Q${i+1}. ${escapeHtml(q.text)}</div><div class="gm-ans-line">Their answer: <i>${yours}</i>${correct?' · '+correct:''}${m==='pending'?' · <span class="gm-pending">waiting for your grade</span>':''}</div></div></div>`;
      }).join('');
      return `<details class="gm-player"><summary><span class="gm-player-name">${gmMedal(row.rank)} ${escapeHtml(sub.userName)}</span><span class="gm-player-sum"><b>${row.score}</b> pts · ${wrongN?'<span class="gm-bad">'+wrongN+' wrong</span>':'<span class="gm-good">all right</span>'}</span></summary>${items || '<div class="gm-note" style="padding:8px 0;">Nothing wrong here. 🎉</div>'}</details>`;
    }).join('');
    const hard = qs.map((q,i)=>({i, q, n:perQ[i].wrong, total:order.length}))
      .filter(x=>x.n>0).sort((a,b)=>b.n-a.n || a.i-b.i).slice(0,5)
      .map(x=>`<div class="gm-hard"><span>Q${x.i+1}. ${escapeHtml(x.q.text)}</span><b>${x.n} of ${x.total} got it wrong</b></div>`).join('');
    return `<div class="gm-section"><div class="gm-section-title">What each player got wrong</div>
      <label class="gm-aud-mode" style="margin:0 0 8px;"><input type="checkbox" id="gmShowAll" ${gmShowAllAnswers?'checked':''}> Also list the questions they got right</label>
      ${hard ? `<div class="gm-hard-box"><div class="gm-hard-title">Hardest questions</div>${hard}</div>` : ''}
      ${players}</div>`;
  }
  function renderGmDetail(){
    const d = gmDetail, g = d.game, host = gmData.canHost, el = gmEl();
    const hidden = !g.boardVisible; // hidden from players; the owner still sees it
    const hiddenForMe = hidden && !host;
    const board = hiddenForMe
      ? `<div class="notif-empty">🔒 The leaderboard is hidden for now — the host will reveal it.</div>${d.you ? `<div class="gm-you">Your result: <b>${d.you.score}</b> pts${d.you.pending?' (+'+d.you.pending+' pending)':''} · ${gmFmt(d.you.totalMs)}</div>` : ''}`
      : d.leaderboard.length ? `<table class="gm-table"><thead><tr><th>#</th><th>Player</th><th>Score</th><th>Time</th></tr></thead><tbody>${
      d.leaderboard.map(r=>`<tr class="${r.mine?'gm-me':''}"><td>${gmMedal(r.rank)}</td><td>${escapeHtml(r.userName)}${r.mine?' (you)':''}</td><td><b>${r.score}</b>${r.pending?' <span class="gm-pending" title="Paragraph answers still to be graded">+'+r.pending+' pending</span>':''}</td><td>${gmFmt(r.totalMs)}</td></tr>`).join('')
    }</tbody></table><div class="dr-hint" style="margin-top:8px;">Ties are broken by total time. Paragraph answers are graded by the host, so scores can still rise while some show “pending”.</div>`
      : '<div class="notif-empty">Nobody has finished yet.</div>';

    let tools = '';
    if(host){
      tools = `<div class="gm-tools">
        ${g.status==='draft' ? '<button type="button" class="ghost-btn" data-gm="edit">✎ Edit questions</button><button type="button" class="primary-btn" data-gm="open">Open the game</button>' : ''}
        ${g.status==='open' ? '<button type="button" class="primary-btn" data-gm="close">Close the game</button>' : ''}
        <button type="button" class="ghost-btn" data-gm="dup" title="Make a fresh copy to run again — this game and its results stay as they are">⧉ Run again (copy)</button>
        <button type="button" class="ghost-btn" data-gm="delete">Delete</button>
      </div>`;
    } else if(gmData.canPlay && g.status==='open'){
      const mine = gmData.games.find(x=>x.id===g.id);
      if(mine && !mine.mine) tools = `<div class="gm-tools"><button type="button" class="primary-btn" data-gm="play" data-id="${escAttr(g.id)}">▶ Play now</button></div>`;
    }

    // Only the time limits can still change once a game is open (not the questions).
    let timing = '';
    if(host && g.status==='open'){
      const s = g.settings;
      timing = `<div class="gm-section"><div class="gm-section-title">Time per question</div>
        <div class="dr-hint">Questions are locked now, but you can still give people more (or less) time. Best used to give MORE time: people who already finished keep the time they had, and shortening it could cut off someone who is playing right now.</div>
        <div class="gm-set-grid" style="max-width:420px;">
          <label>Seconds per question<input type="number" id="gmTimeSec" min="${gmData.limits.minSeconds}" max="${gmData.limits.maxSeconds}" value="${escAttr(s.seconds)}"></label>
          <label>Seconds per paragraph question<input type="number" id="gmTimeTextSec" min="${gmData.limits.minSeconds}" max="${gmData.limits.maxSeconds}" value="${escAttr(s.textSeconds)}"></label>
        </div>
        <div class="gm-tools"><button type="button" class="primary-btn" data-gm="saveTiming">Save time</button></div>
      </div>`;
    }

    let audience = '';
    if(host && gmAud && d.members){
      const byTeam = {};
      d.members.forEach(m=>{ (byTeam[m.team] = byTeam[m.team] || []).push(m); });
      const selected = gmAud.mode==='selected';
      const teams = Object.keys(byTeam).sort((a,b)=>a.localeCompare(b)).map(t=>`<div class="gm-aud-team">
          <div class="gm-aud-team-head"><b>${escapeHtml(t)}</b>
            <span><button type="button" class="gm-link" data-gm="audteam" data-team="${escAttr(t)}" data-on="1">all</button> · <button type="button" class="gm-link" data-gm="audteam" data-team="${escAttr(t)}" data-on="0">none</button></span></div>
          ${byTeam[t].sort((a,b)=>a.name.localeCompare(b.name)).map(m=>`<label class="gm-aud-m"><input type="checkbox" data-gm-aud="${escAttr(m.id)}" ${gmAud.ids.has(m.id)?'checked':''}> ${escapeHtml(m.name)}</label>`).join('')}
        </div>`).join('');
      audience = `<div class="gm-section"><div class="gm-section-title">Who can play</div>
        <div class="dr-hint">People who aren't invited don't see this game at all. You can change this any time — even while the game is open — for example to open it to a few people first and add more later.</div>
        <label class="gm-aud-mode"><input type="radio" name="gmAudMode" value="all" ${selected?'':'checked'}> Everyone</label>
        <label class="gm-aud-mode"><input type="radio" name="gmAudMode" value="selected" ${selected?'checked':''}> Only the people I choose</label>
        ${selected ? `<div class="gm-aud-list">${teams || '<div class="notif-empty">No team members yet.</div>'}</div>
        <div class="gm-aud-foot"><span id="gmAudCount">${gmAud.ids.size} of ${d.members.length} selected</span>
          <button type="button" class="gm-link" data-gm="audall">select everyone</button> · <button type="button" class="gm-link" data-gm="audnone">clear</button></div>` : ''}
        <div class="gm-tools"><button type="button" class="primary-btn" data-gm="saveAud" ${gmAud.dirty?'':'disabled'}>Save audience</button>${gmAud.dirty?'<span class="gm-note">Unsaved changes</span>':''}</div>
      </div>`;
    }

    let unfinished = '';
    if(host && d.unfinished && d.unfinished.length){
      unfinished = `<div class="gm-section"><div class="gm-section-title">Started but not finished</div>
        <div class="dr-hint">If someone started but couldn't continue (closed the page, lost connection) they see “already started”. Reset their attempt so they can start again.</div>
        ${d.unfinished.map(u=>`<div class="gm-board-ctl"><span><b>${escapeHtml(u.userName)}</b> — started ${escapeHtml(u.startedAt ? new Date(u.startedAt).toLocaleString() : '')}</span>
          <button type="button" class="ghost-btn" data-gm="resetPlay" data-play="${escAttr(u.playId)}" data-name="${escAttr(u.userName)}">Reset attempt</button></div>`).join('')}
      </div>`;
    }

    let grading = '';
    if(host && d.questions){
      const textQs = d.questions.filter(q=>q.type==='text');
      if(textQs.length && d.submissions.length){
        const nMarks = Object.keys(gmMarks).length;
        grading = `<div class="gm-section"><div class="gm-section-title">Grade paragraph answers</div>
          <div class="dr-hint">Mark each written answer right (✓) or wrong (✗), then save. Empty answers count as zero automatically.</div>
          ${textQs.map((q,qi)=>`<div class="gm-gq">
            <div class="gm-gq-title">Q${d.questions.indexOf(q)+1}. ${escapeHtml(q.text)}</div>
            ${q.answer?`<div class="gm-model">Model answer: ${escapeHtml(q.answer)}</div>`:''}
            ${d.submissions.map(s=>{
              const a = (s.answers||[]).find(x=>x.q===q.id) || {};
              const cur = gmGradeOf(s, q.id);
              return `<div class="gm-sub"><div class="gm-sub-who">${escapeHtml(s.userName)}</div>
                <div class="gm-sub-text ${a.t?'':'gm-empty'}">${a.t?escapeHtml(a.t):(a.missed?'(ran out of time)':'(no answer)')}</div>
                ${a.t?`<div class="gm-sub-btns"><button type="button" class="gm-mark ${cur===1?'on-yes':''}" data-gm="mark" data-play="${escAttr(s.playId)}" data-q="${escAttr(q.id)}" data-pts="1" title="Right">✓</button><button type="button" class="gm-mark ${cur===0?'on-no':''}" data-gm="mark" data-play="${escAttr(s.playId)}" data-q="${escAttr(q.id)}" data-pts="0" title="Wrong">✗</button></div>`:''}
              </div>`;
            }).join('')}
          </div>`).join('')}
          <button type="button" class="primary-btn" id="gmSaveMarks" data-gm="saveMarks" ${nMarks?'':'disabled'}>Save grades${nMarks?' ('+nMarks+')':''}</button>
        </div>`;
      }
    }

    let review = '';
    if(d.review){
      review = `<div class="gm-section"><div class="gm-section-title">Your answers & the correct ones</div>${d.review.map((q,i)=>{
        let body;
        if(q.type==='mc'){
          body = q.options.map((o,oi)=>`<div class="gm-opt ${oi===q.correct?'gm-correct':''} ${oi===q.yourChoice && oi!==q.correct?'gm-wrong':''}">${oi===q.correct?'✓':(oi===q.yourChoice?'✗':'&nbsp;')} ${escapeHtml(o)}${oi===q.yourChoice?' <i>(your answer)</i>':''}</div>`).join('');
          if(q.yourChoice==null) body += `<div class="gm-note">${q.missed?'You ran out of time on this one.':'No answer.'}</div>`;
        } else {
          body = `<div class="gm-sub-text ${q.yourText?'':'gm-empty'}">Your answer: ${q.yourText?escapeHtml(q.yourText):(q.missed?'(ran out of time)':'(none)')}</div>${q.modelAnswer?`<div class="gm-model">Model answer: ${escapeHtml(q.modelAnswer)}</div>`:''}<div class="gm-note">${q.points===1?'✓ Marked right':q.points===0?'✗ Marked wrong':'Not graded yet'}</div>`;
        }
        return `<div class="gm-gq"><div class="gm-gq-title">Q${i+1}. ${escapeHtml(q.text)}</div>${body}</div>`;
      }).join('')}</div>`;
    }

    el.innerHTML = `<div class="dash-card">
      ${gmBack()}
      <div class="gm-head">
        <div>
          <div class="gm-title">${escapeHtml(g.title)} ${gmBadge(g.status)}</div>
          <div class="gm-meta">${g.questionCount} questions · ${gmTimeText(g.settings)}${g.prize?' · 🎁 Prize: <b>'+escapeHtml(g.prize)+'</b>':''}</div>
        </div>
      </div>
      ${g.status==='closed' && !hiddenForMe ? `<div class="gm-winner">🏆 ${g.winnerName?'Winner: <b>'+escapeHtml(g.winnerName)+'</b>'+(g.prize?' — wins '+escapeHtml(g.prize):''):'This game closed with no finishers.'}</div>` : ''}
      ${tools}
      <div class="gm-section"><div class="gm-section-title">Leaderboard</div>
        ${host ? `<div class="gm-board-ctl"><span>${hidden ? '🔒 <b>Hidden</b> from players — only you can see this.' : '👁 <b>Visible</b> to everyone invited.'}</span>
          <button type="button" class="${hidden?'primary-btn':'ghost-btn'}" data-gm="toggleBoard">${hidden?'Show leaderboard to players':'Hide it again'}</button></div>` : ''}
        ${board}</div>
      ${timing}${audience}${unfinished}${grading}${host && d.questions ? gmAnswersHtml(d) : ''}${review}
    </div>`;
    wireGames();
  }

  // ----- owner editor -----
  function gmBlankQuestion(type){
    return type==='text' ? {type:'text', text:'', answer:''} : {type:'mc', text:'', options:['',''], correct:0};
  }
  async function openGmEditor(id){
    if(id){
      const d = gmDetail && gmDetail.game.id===id ? gmDetail : await api('GET', '/api/games/' + encodeURIComponent(id));
      gmEditor = {id, title:d.game.title, prize:d.game.prize||'', settings:Object.assign({}, d.game.settings), questions: JSON.parse(JSON.stringify(d.questions||[]))};
    } else {
      gmEditor = {id:null, title:'', prize:'', settings:Object.assign({}, gmData.defaults), questions: []};
    }
    gmScreen = 'editor';
    renderGmEditor();
  }
  function renderGmEditor(){
    const e = gmEditor, el = gmEl(), min = Number(e.settings.minQuestions), max = Number(e.settings.maxQuestions) || gmData.limits.maxQuestions;
    const n = e.questions.length;
    const qs = e.questions.map((q,i)=>{
      const opts = q.type==='mc' ? `<div class="gm-ed-opts">${q.options.map((o,oi)=>`<div class="gm-ed-opt">
          <input type="radio" name="gmc${i}" data-gm-correct="${i}:${oi}" ${q.correct===oi?'checked':''} title="Correct answer">
          <input type="text" maxlength="150" placeholder="Option ${oi+1}" value="${escAttr(o)}" data-gm-opt="${i}:${oi}">
          ${q.options.length>2?`<button type="button" class="dr-row-btn" data-gm="rmopt" data-i="${i}" data-oi="${oi}" title="Remove option">✕</button>`:''}
        </div>`).join('')}${q.options.length<6?`<button type="button" class="ghost-btn" data-gm="addopt" data-i="${i}" style="margin-top:4px;">+ option</button>`:''}</div>`
        : `<input type="text" maxlength="300" placeholder="Model answer (only you see this — used when grading)" value="${escAttr(q.answer||'')}" data-gm-ans="${i}" class="gm-ed-wide">`;
      return `<div class="gm-ed-q">
        <div class="gm-ed-qhead"><b>Q${i+1}</b> <span class="gm-badge gm-${q.type==='mc'?'open':'draft'}">${q.type==='mc'?'Multiple choice':'Paragraph'}</span>
          <span class="gm-ed-qbtns"><button type="button" class="dr-row-btn" data-gm="qup" data-i="${i}" ${i===0?'disabled':''} title="Move up">↑</button><button type="button" class="dr-row-btn" data-gm="qdown" data-i="${i}" ${i===n-1?'disabled':''} title="Move down">↓</button><button type="button" class="dr-row-btn" data-gm="qdel" data-i="${i}" title="Delete question">✕</button></span></div>
        <textarea maxlength="400" rows="2" placeholder="Question" data-gm-text="${i}" class="gm-ed-wide">${escapeHtml(q.text)}</textarea>
        ${opts}
      </div>`;
    }).join('');
    el.innerHTML = `<div class="dash-card">
      ${gmBack(e.id?'Back to game':'All games', e.id?'detail':'list')}
      <div class="gm-title">${e.id?'Edit game':'New game'}</div>
      <div class="gm-ed-top">
        <input type="text" id="gmEdTitle" maxlength="80" placeholder="Game title (e.g. The Technical Games — Round 1)" value="${escAttr(e.title)}">
        <input type="text" id="gmEdPrize" maxlength="120" placeholder="Prize (e.g. Gift card)" value="${escAttr(e.prize)}">
      </div>
      <div class="gm-settings">
        <div class="gm-section-title" style="margin:0 0 8px;">Game settings</div>
        <div class="gm-set-grid">
          <label>Seconds per question<input type="number" id="gmSetSeconds" min="${gmData.limits.minSeconds}" max="${gmData.limits.maxSeconds}" value="${escAttr(e.settings.seconds)}"></label>
          <label>Seconds per paragraph question<input type="number" id="gmSetTextSeconds" min="${gmData.limits.minSeconds}" max="${gmData.limits.maxSeconds}" value="${escAttr(e.settings.textSeconds)}"></label>
          <label>Minimum questions to open<input type="number" id="gmSetMin" min="1" max="${gmData.limits.maxQuestions}" value="${escAttr(e.settings.minQuestions)}"></label>
          <label>Maximum questions<input type="number" id="gmSetMax" min="1" max="${gmData.limits.maxQuestions}" value="${escAttr(e.settings.maxQuestions)}"></label>
        </div>
        <div class="gm-set-checks">
          <label><input type="checkbox" id="gmSetShuffleQ" ${e.settings.shuffleQuestions?'checked':''}> Shuffle questions — each player gets them in a different order</label>
          <label><input type="checkbox" id="gmSetShuffleO" ${e.settings.shuffleOptions?'checked':''}> Shuffle options — multiple-choice options are mixed up per player</label>
        </div>
        <div class="dr-hint" style="margin:8px 0 0;">Time limits are ${gmData.limits.minSeconds}–${gmData.limits.maxSeconds} seconds (give paragraph answers longer). Settings and questions lock once the game is opened.</div>
      </div>
      <div class="dr-hint">${n} question${n===1?'':'s'} — a game needs ${min}–${max} to be opened. Tick the radio next to the correct option of each multiple-choice question.</div>
      ${qs || '<div class="notif-empty">No questions yet.</div>'}
      <div class="gm-tools">
        <button type="button" class="ghost-btn" data-gm="addq-mc" ${n>=max?'disabled':''}>+ Multiple choice</button>
        <button type="button" class="ghost-btn" data-gm="addq-text" ${n>=max?'disabled':''}>+ Paragraph</button>
        <button type="button" class="primary-btn" id="gmEdSave" data-gm="saveEditor">Save</button>
      </div>
    </div>`;
    wireGames();
  }

  // ----- playing -----
  async function gmStartPlay(id){
    const g = gmData.games.find(x=>x.id===id);
    if(!confirm('Start "' + (g ? g.title : 'this game') + '"?\n\n' + (g ? g.questionCount : '') + ' questions, ' + (g ? gmTimeText(g.settings) : '') + '. The clock keeps running if you leave, you can\'t pause, and you only get one attempt.')) return;
    try{
      const r = await api('POST', '/api/games/' + encodeURIComponent(id) + '/start');
      gmPlay = gmPlayFrom(id, g ? g.title : '', r);
      gmSaveProgress();
      gmScreen = 'play';
      renderGmPlay();
    }catch(e){ alert(e.message); gmGoList(); }
  }
  function gmPlayFrom(id, title, r){
    return {gameId:id, title, token:r.token, question:r.question, index:r.index, total:r.total, issuedAt:r.issuedAt, offset:r.serverNow - Date.now(), seconds:r.secondsPerQuestion || 30, choice:null};
  }
  function gmResume(id){
    const p = gmLoadProgress(id);
    if(!p){ alert('This attempt can\'t be resumed.'); return; }
    gmPlay = p; gmScreen = 'play';
    renderGmPlay();
  }
  const gmRemaining = ()=> gmPlay.seconds*1000 - (Date.now() + gmPlay.offset - gmPlay.issuedAt);

  function renderGmPlay(){
    clearInterval(gmTimer);
    const p = gmPlay, q = p.question, el = gmEl();
    p.choice = null; p.submitting = false;
    const body = q.type==='mc'
      ? `<div class="gm-play-opts">${q.options.map((o,i)=>`<button type="button" class="gm-play-opt" data-gm="pick" data-i="${i}"><span class="gm-key">${i+1}</span>${escapeHtml(o)}</button>`).join('')}</div>`
      : '<textarea id="gmPlayText" class="gm-play-text" rows="5" maxlength="600" placeholder="Type your answer…"></textarea>';
    el.innerHTML = `<div class="dash-card gm-play">
      <div class="gm-play-top"><span>${escapeHtml(p.title)}</span><span>Question <b>${p.index+1}</b> / ${p.total}</span></div>
      <div class="gm-timer"><div class="gm-timer-bar" id="gmBar"></div></div>
      <div class="gm-timer-text" id="gmTimeText"></div>
      <div class="gm-play-q">${escapeHtml(q.text)}</div>
      ${body}
      <div class="gm-tools"><button type="button" class="primary-btn" id="gmSubmit" data-gm="submit">${p.index+1===p.total?'Finish':'Next'} →</button></div>
    </div>`;
    wireGames();
    const tick = ()=>{
      const left = gmRemaining();
      const bar = document.getElementById('gmBar'), txt = document.getElementById('gmTimeText');
      if(!bar){ clearInterval(gmTimer); return; }
      const frac = Math.max(0, Math.min(1, left / (p.seconds*1000)));
      bar.style.width = (frac*100) + '%';
      bar.className = 'gm-timer-bar' + (frac<0.34 ? ' gm-low' : '');
      txt.textContent = Math.max(0, Math.ceil(left/1000)) + 's';
      if(left <= 0 && (!p.retryAt || Date.now() > p.retryAt)) gmSubmit(true);
    };
    tick();
    gmTimer = setInterval(tick, 200);
    const ta = document.getElementById('gmPlayText'); if(ta) ta.focus();
  }
  async function gmSubmit(auto){
    const p = gmPlay;
    if(!p || p.submitting) return;
    p.submitting = true;
    const btn = document.getElementById('gmSubmit'); if(btn) btn.disabled = true;
    const q = p.question;
    const body = {token: p.token};
    if(q.type==='mc') body.choice = p.choice; else { const ta = document.getElementById('gmPlayText'); body.text = ta ? ta.value : ''; }
    try{
      const r = await api('POST', '/api/games/' + encodeURIComponent(p.gameId) + '/answer', body);
      clearInterval(gmTimer);
      if(r.done){
        gmClearProgress(p.gameId);
        gmResult = {title:p.title, gameId:p.gameId, r};
        gmPlay = null; gmScreen = 'result';
        renderGmResult();
      } else {
        gmPlay = gmPlayFrom(p.gameId, p.title, r);
        gmSaveProgress();
        renderGmPlay();
      }
    }catch(e){
      p.submitting = false; p.retryAt = Date.now() + 3000;
      if(btn) btn.disabled = false;
      if(/not valid|already|closed|not open/i.test(e.message)){
        clearInterval(gmTimer); gmClearProgress(p.gameId); gmPlay = null;
        alert(e.message); gmGoList();
      } else if(!auto) alert(e.message + ' — try again.');
      // an auto-submit that failed on the network is retried by the next tick
    }
  }
  function renderGmResult(){
    const r = gmResult.r;
    gmEl().innerHTML = `<div class="dash-card gm-result">
      <div class="gm-result-emoji">🎉</div>
      <div class="gm-title">You finished!</div>
      <div class="gm-result-score"><b>${r.mcScore}</b> / ${r.mcQuestions} <span>multiple choice correct</span></div>
      ${r.pending ? `<div class="gm-meta">${r.pending} paragraph answer${r.pending===1?'':'s'} will be graded by the host — your final score may go up.</div>` : ''}
      <div class="gm-meta">Total time: ${gmFmt(r.totalMs)}</div>
      <div class="gm-tools" style="justify-content:center;"><button type="button" class="primary-btn" data-gm="resultBoard" data-id="${escAttr(gmResult.gameId)}">${(gmData.games.find(x=>x.id===gmResult.gameId)||{}).boardVisible ? 'See the leaderboard' : 'Back to the game'}</button></div>
    </div>`;
    wireGames();
  }

  // ----- wiring -----
  function gmCollectEditor(){
    const e = gmEditor;
    e.title = document.getElementById('gmEdTitle').value;
    e.prize = document.getElementById('gmEdPrize').value;
    e.settings = {
      seconds: document.getElementById('gmSetSeconds').value,
      textSeconds: document.getElementById('gmSetTextSeconds').value,
      minQuestions: document.getElementById('gmSetMin').value,
      maxQuestions: document.getElementById('gmSetMax').value,
      shuffleQuestions: document.getElementById('gmSetShuffleQ').checked,
      shuffleOptions: document.getElementById('gmSetShuffleO').checked
    };
  }
  function wireGames(){
    const el = gmEl();
    el.querySelectorAll('[data-gm-text]').forEach(t=> t.addEventListener('input', ()=>{ gmEditor.questions[+t.dataset.gmText].text = t.value; }));
    el.querySelectorAll('[data-gm-ans]').forEach(t=> t.addEventListener('input', ()=>{ gmEditor.questions[+t.dataset.gmAns].answer = t.value; }));
    el.querySelectorAll('[data-gm-opt]').forEach(t=> t.addEventListener('input', ()=>{ const [i,oi] = t.dataset.gmOpt.split(':').map(Number); gmEditor.questions[i].options[oi] = t.value; }));
    const showAll = document.getElementById('gmShowAll');
    if(showAll) showAll.addEventListener('change', ()=>{
      gmShowAllAnswers = showAll.checked;
      const open = Array.from(el.querySelectorAll('.gm-player')).map(p=>p.open); // keep expanded players expanded
      const y = window.scrollY; renderGmDetail();
      el.querySelectorAll('.gm-player').forEach((p,i)=>{ p.open = !!open[i]; });
      window.scrollTo(0, y);
    });
    el.querySelectorAll('[name=gmAudMode]').forEach(r=> r.addEventListener('change', ()=>{
      gmAud.mode = r.value; gmAud.dirty = true;
      const y = window.scrollY; renderGmDetail(); window.scrollTo(0, y);
    }));
    el.querySelectorAll('[data-gm-aud]').forEach(c=> c.addEventListener('change', ()=>{
      if(c.checked) gmAud.ids.add(c.dataset.gmAud); else gmAud.ids.delete(c.dataset.gmAud);
      gmAud.dirty = true;
      const cnt = document.getElementById('gmAudCount'); if(cnt) cnt.textContent = gmAud.ids.size + ' of ' + gmDetail.members.length + ' selected';
      const save = el.querySelector('[data-gm=saveAud]'); if(save) save.disabled = false;
    }));
    el.querySelectorAll('[data-gm-correct]').forEach(t=> t.addEventListener('change', ()=>{ const [i,oi] = t.dataset.gmCorrect.split(':').map(Number); gmEditor.questions[i].correct = oi; }));
    el.querySelectorAll('[data-gm]').forEach(b=> b.addEventListener('click', ()=> gmAction(b)));
  }
  async function gmAction(b){
    const act = b.dataset.gm, id = b.dataset.id;
    const i = b.dataset.i != null ? +b.dataset.i : null;
    const ed = gmEditor;
    if(act==='list') return gmGoList();
    if(act==='view') return openGmDetail(id);
    if(act==='standings') return openGmStandings();
    if(act==='copyStandings') return gmCopyStandings(b);
    if(act==='detail') return openGmDetail(ed.id);
    if(act==='resultBoard') return openGmDetail(id);
    if(act==='play') return gmStartPlay(id || gmDetail.game.id);
    if(act==='resume') return gmResume(id);
    if(act==='new') return openGmEditor(null);
    if(act==='edit') return openGmEditor(gmDetail.game.id);
    if(act==='pick'){
      gmPlay.choice = i;
      document.querySelectorAll('.gm-play-opt').forEach((o,oi)=> o.classList.toggle('on', oi===i));
      return;
    }
    if(act==='submit') return gmSubmit(false);
    // editor structure changes
    if(act.startsWith('addq-')){ gmCollectEditor(); ed.questions.push(gmBlankQuestion(act.slice(5))); return renderGmEditor(); }
    if(act==='qdel'){ gmCollectEditor(); ed.questions.splice(i,1); return renderGmEditor(); }
    if(act==='qup' || act==='qdown'){ gmCollectEditor(); const j = act==='qup' ? i-1 : i+1; const t = ed.questions[i]; ed.questions[i] = ed.questions[j]; ed.questions[j] = t; return renderGmEditor(); }
    if(act==='addopt'){ gmCollectEditor(); ed.questions[i].options.push(''); return renderGmEditor(); }
    if(act==='rmopt'){
      gmCollectEditor();
      const q = ed.questions[i], oi = +b.dataset.oi;
      q.options.splice(oi,1);
      if(q.correct===oi) q.correct = 0; else if(q.correct>oi) q.correct--;
      return renderGmEditor();
    }
    if(act==='saveEditor'){
      gmCollectEditor();
      b.disabled = true;
      const payload = {title:ed.title, prize:ed.prize, settings:ed.settings, questions:ed.questions};
      try{
        if(ed.id) await api('PUT', '/api/games/' + encodeURIComponent(ed.id), payload);
        else { const r = await api('POST', '/api/games', payload); ed.id = r.id; }
        gmLoaded = false;
        await loadGamesQuiet();
        return openGmDetail(ed.id);
      }catch(e){ alert(e.message); b.disabled = false; }
      return;
    }
    // owner actions on a game
    if(act==='saveTiming'){
      b.disabled = true;
      try{
        await api('PUT', '/api/games/' + encodeURIComponent(gmDetail.game.id) + '/timing', {seconds: document.getElementById('gmTimeSec').value, textSeconds: document.getElementById('gmTimeTextSec').value});
        await loadGamesQuiet();
        await openGmDetail(gmDetail.game.id);
        alert('Saved — new players will get the new time.');
      }catch(e){ alert(e.message); b.disabled = false; }
      return;
    }
    if(act==='resetPlay'){
      if(!confirm('Reset ' + b.dataset.name + '\'s unfinished attempt?\n\nThey will be able to start the game again from question 1. (They have already seen the first question.)')) return;
      b.disabled = true;
      try{
        await api('DELETE', '/api/games/' + encodeURIComponent(gmDetail.game.id) + '/plays/' + encodeURIComponent(b.dataset.play));
        await loadGamesQuiet();
        await openGmDetail(gmDetail.game.id);
      }catch(e){ alert(e.message); b.disabled = false; }
      return;
    }
    if(act==='toggleBoard'){
      const show = !gmDetail.game.boardVisible;
      if(show && !confirm('Show the leaderboard' + (gmDetail.game.status==='closed' ? ' and the winner' : '') + ' to everyone invited? Paragraph answers you haven\'t graded yet will show as pending.')) return;
      b.disabled = true;
      try{
        await api('PUT', '/api/games/' + encodeURIComponent(gmDetail.game.id) + '/board', {visible: show});
        await loadGamesQuiet();
        await openGmDetail(gmDetail.game.id);
      }catch(e){ alert(e.message); b.disabled = false; }
      return;
    }
    if(act==='audteam' || act==='audall' || act==='audnone'){
      gmDetail.members.filter(m=> act==='audall' || (act==='audteam' && m.team===b.dataset.team)).forEach(m=>{
        if(act==='audnone' || b.dataset.on==='0') gmAud.ids.delete(m.id); else gmAud.ids.add(m.id);
      });
      if(act==='audnone') gmAud.ids.clear();
      gmAud.dirty = true;
      const y = window.scrollY; renderGmDetail(); window.scrollTo(0, y);
      return;
    }
    if(act==='saveAud'){
      if(gmAud.mode==='selected' && !gmAud.ids.size && !confirm('Nobody is selected, so nobody will be able to see or play this game. Save anyway?')) return;
      b.disabled = true;
      try{
        await api('PUT', '/api/games/' + encodeURIComponent(gmDetail.game.id) + '/audience', {memberIds: gmAud.mode==='all' ? null : Array.from(gmAud.ids)});
        await loadGamesQuiet();
        await openGmDetail(gmDetail.game.id);
      }catch(e){ alert(e.message); b.disabled = false; }
      return;
    }
    if(act==='open' || act==='close'){
      const g = gmDetail.game;
      if(act==='open' && gmAud && gmAud.dirty){ alert('You have unsaved changes to "Who can play" — save them first.'); return; }
      const who = gmDetail.audience ? gmDetail.audience.length + ' selected ' + (gmDetail.audience.length===1 ? 'person' : 'people') : 'everyone';
      const msg = act==='open'
        ? 'Open "' + g.title + '" to ' + who + ' now? Its questions and settings will be locked.'
        : 'Close "' + g.title + '"? Players can\'t finish after this, so grade the paragraph answers first. The leaderboard and winner stay hidden from players until you show them.';
      if(!confirm(msg)) return;
      try{
        const r = await api('POST', '/api/games/' + encodeURIComponent(g.id) + '/status', {status: act==='open' ? 'open' : 'closed'});
        await loadGamesQuiet();
        await openGmDetail(g.id);
        if(act==='close') alert(r.winnerName ? '🏆 Winner: ' + r.winnerName : 'Closed — nobody finished the game.');
      }catch(e){ alert(e.message); }
      return;
    }
    if(act==='dup'){
      const g = id ? gmData.games.find(x=>x.id===id) : gmDetail.game;
      if(!g) return;
      if(!confirm('Make a fresh copy of "' + g.title + '" to run again?\n\nThe copy starts as a draft with the same questions, settings and invited people, and no results — so you can change the time and then open it. "' + g.title + '" and its results are not touched.')) return;
      try{
        const r = await api('POST', '/api/games/' + encodeURIComponent(g.id) + '/duplicate');
        await loadGamesQuiet();
        await openGmDetail(r.id);
      }catch(e){ alert(e.message); }
      return;
    }
    if(act==='delete'){
      // From the list the button carries the game id; on a game's own page it's the open game.
      const g = id ? gmData.games.find(x=>x.id===id) : gmDetail.game;
      if(!g) return;
      const live = g.status==='open' ? '\n\nIt is open right now — anyone playing it will lose their attempt.' : '';
      if(!confirm('Delete "' + g.title + '" and every player\'s result? This can\'t be undone.' + live)) return;
      try{ await api('DELETE', '/api/games/' + encodeURIComponent(g.id)); gmGoList(); }catch(e){ alert(e.message); }
      return;
    }
    if(act==='mark'){
      const k = b.dataset.play + '|' + b.dataset.q, pts = +b.dataset.pts;
      const sub = gmDetail.submissions.find(s=>s.playId===b.dataset.play);
      const cur = gmGradeOf(sub, b.dataset.q);
      const next = cur===pts ? null : pts; // clicking the active mark clears it
      if((sub.grades||{})[b.dataset.q] === (next===null ? undefined : next)) delete gmMarks[k]; else gmMarks[k] = next;
      const y = window.scrollY;
      renderGmDetail();
      window.scrollTo(0, y);
      return;
    }
    if(act==='saveMarks'){
      const grades = Object.keys(gmMarks).map(k=>{ const [playId,qid] = k.split('|'); return {playId, qid, points:gmMarks[k]}; });
      if(!grades.length) return;
      b.disabled = true;
      try{
        await api('PUT', '/api/games/' + encodeURIComponent(gmDetail.game.id) + '/grades', {grades});
        await loadGamesQuiet();
        await openGmDetail(gmDetail.game.id);
      }catch(e){ alert(e.message); b.disabled = false; }
      return;
    }
  }
  // Refreshes the list data without touching the screen.
  async function loadGamesQuiet(){
    try{ gmData = await api('GET', '/api/games'); gmLoaded = true; }catch(e){}
  }
  document.addEventListener('keydown', (ev)=>{
    if(gmScreen!=='play' || !gmPlay || gmPlay.question.type!=='mc' || (ev.target.closest && ev.target.closest('input,textarea'))) return;
    if(activeTab!=='games') return;
    if(ev.key==='Enter'){ gmSubmit(false); return; }
    const n = parseInt(ev.key, 10);
    if(n>=1 && n<=gmPlay.question.options.length){
      const o = document.querySelectorAll('.gm-play-opt')[n-1];
      if(o) o.click();
    }
  });

  // ---------- REPORTS › ALLOCATION ----------
  // The second view of the Reports tab. Mirrors the "Allocation of Hours"
  // sheet of the Architectural Data Consolidation workbook: for one month,
  // each engineer's share of their expected hours that went to each project.
  //   cell  = Σ Normal Hours logged on that project / (working days × 8)
  //   Total = the row's share of the month accounted for (≈100% when the
  //           month is fully logged; under = unallocated, over = overtime)
  // The numbers come straight from the Daily report rows, so nothing is
  // entered twice. Working days are the same per-engineer/per-month figure
  // the Productivity tab uses (WorkDays); where the owner hasn't entered one
  // it falls back to the calendar (Fri/Sat and public holidays off).
  let drMode = 'daily';      // 'daily' | 'allocation' — the two views inside Reports
  let alMonth = drMonth;
  let alUnit = 'percent';    // 'percent' | 'hours'
  let alShowAll = false;     // include projects nobody logged hours on
  let alData = null;         // {rows, lists, members, workdays}
  let alLoadedKey = null;
  let alLoading = false;

  function reportsModeToggleHtml(){
    return `<div class="gantt-toggle-group">
      <button type="button" class="gantt-toggle-btn ${drMode==='daily'?'active':''}" id="drModeDailyBtn">Daily report</button>
      <button type="button" class="gantt-toggle-btn ${drMode==='allocation'?'active':''}" id="drModeAllocBtn">Allocation</button>
    </div>`;
  }
  function wireReportsModeToggle(){
    document.getElementById('drModeDailyBtn').addEventListener('click', ()=> setReportsMode('daily'));
    document.getElementById('drModeAllocBtn').addEventListener('click', ()=> setReportsMode('allocation'));
  }
  function alKey(){ return alMonth + '|' + (isLeaderLike() ? 'all' : session.id); }

  function setReportsMode(mode){
    if(mode===drMode) return;
    drMode = mode;
    // Each view keeps its data in memory, so flipping between them never
    // loses unsaved daily-report edits.
    if(mode==='daily'){
      if(drLoadedKey && drLists) renderDailyReport(); else { drLoadedKey = null; renderDailyReportTab(); }
    } else {
      if(alLoadedKey===alKey() && alData) renderAllocation(); else loadAllocation();
    }
  }

  function renderAllocationTab(){
    if(alLoading) return;
    if(alLoadedKey===alKey() && alData) return; // already on screen; the Refresh button re-fetches
    loadAllocation();
  }

  async function loadAllocation(){
    const el = document.getElementById('dailyReportView');
    alLoading = true;
    if(!alData) el.innerHTML = `<div class="dash-card">${skeletonHtml()}</div>`;
    try{
      const all = isLeaderLike();
      const [dr, wd] = await Promise.all([
        api('GET', '/api/daily-report?month='+encodeURIComponent(alMonth)+'&memberId='+encodeURIComponent(all ? 'all' : session.id)),
        api('GET', '/api/workdays')
      ]);
      alData = {
        rows: dr.rows || [], lists: dr.lists,
        members: all ? (dr.members || []) : [{id: session.id, name: session.name}],
        workdays: wd.workdays || []
      };
      alLoadedKey = alKey();
      renderAllocation();
    }catch(e){
      el.innerHTML = `<div class="dash-card"><div style="margin-bottom:12px;">${reportsModeToggleHtml()}</div><div class="notif-empty">${escapeHtml(e.message)}</div></div>`;
      wireReportsModeToggle();
    }finally{ alLoading = false; }
  }

  function alCalendarDays(){
    const [y,m] = alMonth.split('-').map(Number);
    const n = new Date(Date.UTC(y,m,0)).getUTCDate();
    const holidays = new Set((state.taxonomy && state.taxonomy.holidays) || []);
    let c = 0;
    for(let d=1; d<=n; d++){
      const iso = alMonth+'-'+String(d).padStart(2,'0');
      if(!drIsWeekendName(drDayName(iso)) && !holidays.has(iso)) c++;
    }
    return c;
  }

  function alCompute(){
    const projects = alData.lists.projects;
    const byLower = {}; projects.forEach(p=>{ byLower[p.toLowerCase()] = p; });
    const calendarDays = alCalendarDays();
    return alData.members.map(m=>{
      const hrs = {}; let other = 0, total = 0;
      alData.rows.forEach(r=>{
        if(r.memberId !== m.id) return;
        const h = Number(r.normalHours) || 0;
        if(!h) return;
        total += h;
        const p = byLower[String(r.project||'').toLowerCase()];
        if(p) hrs[p] = (hrs[p]||0) + h; else other += h; // a project not in the list still counts toward the total
      });
      const wd = alData.workdays.find(w=> w.memberId===m.id && w.month===alMonth);
      const days = wd ? (parseInt(wd.days,10)||0) : calendarDays;
      return {member: m, hrs, other, total, days, manual: !!wd, expected: days*8};
    }).sort((a,b)=> a.member.name.localeCompare(b.member.name));
  }

  const alPct = (x)=> (Math.round(x*1000)/10) + '%';
  const alHrs = (x)=> String(Math.round(x*100)/100);

  function renderAllocation(){
    const el = document.getElementById('dailyReportView');
    const oldWrap = el.querySelector('.al-wrap');
    const keepLeft = oldWrap ? oldWrap.scrollLeft : 0, keepTop = oldWrap ? oldWrap.scrollTop : 0;
    const rows = alCompute();
    const projects = alData.lists.projects;
    const isPct = alUnit==='percent';
    const cols = alShowAll ? projects : projects.filter(p=> rows.some(r=> r.hrs[p] > 0));
    const showOther = rows.some(r=> r.other > 0);
    const anyHours = rows.some(r=> r.total > 0);

    const cell = (hours, expected)=>{
      if(!hours) return '<td class="al-cell"></td>';
      const share = expected > 0 ? hours/expected : null;
      const text = isPct ? (share===null ? '—' : alPct(share)) : alHrs(hours);
      const heat = share===null ? 0 : Math.min(.55, share*.9);
      return `<td class="al-cell has" style="background:rgba(226,137,43,${heat.toFixed(3)});" title="${alHrs(hours)} h">${text}</td>`;
    };
    const body = rows.map(r=>{
      const daysCell = isOwner()
        ? `<input type="number" min="0" max="31" class="al-days ${r.manual?'':'al-days-default'}" data-id="${r.member.id}" value="${r.days}" title="${r.manual?'Entered by the owner':'Calendar working days — type a number to override'}">`
        : `<span class="${r.manual?'':'al-days-default'}">${r.days}</span>`;
      let totalText = '', totalCls = '';
      if(r.total > 0){
        totalText = isPct ? (r.expected>0 ? alPct(r.total/r.expected) : '—') : alHrs(r.total);
        if(r.expected > 0){ const t = r.total/r.expected; totalCls = t < .98 ? 'low' : t > 1.02 ? 'high' : ''; }
      }
      return `<tr>
        <td class="al-name">${escapeHtml(r.member.name)}</td>
        <td class="al-daycell">${daysCell}</td>
        ${cols.map(p=> cell(r.hrs[p], r.expected)).join('')}
        ${showOther ? cell(r.other, r.expected) : ''}
        <td class="al-total ${totalCls}">${totalText}</td>
        <td class="al-daycell al-dim">${r.expected}</td>
      </tr>`;
    }).join('');
    const sumFor = (p)=> rows.reduce((s,r)=> s + (r.hrs[p]||0), 0);
    const foot = `<tr class="al-foot">
      <td class="al-name">Team hours</td><td></td>
      ${cols.map(p=>{ const s = sumFor(p); return `<td class="al-cell">${s ? alHrs(s) : ''}</td>`; }).join('')}
      ${showOther ? `<td class="al-cell">${alHrs(rows.reduce((s,r)=>s+r.other,0)) || ''}</td>` : ''}
      <td class="al-cell">${alHrs(rows.reduce((s,r)=>s+r.total,0))}</td><td></td>
    </tr>`;

    el.innerHTML = `
      <div class="dash-card">
        <div class="dr-toolbar">
          ${reportsModeToggleHtml()}
          <div class="dr-controls">
            <input type="month" id="alMonthInput" value="${alMonth}">
            <div class="gantt-toggle-group">
              <button type="button" class="gantt-toggle-btn ${isPct?'active':''}" id="alUnitPctBtn">% of month</button>
              <button type="button" class="gantt-toggle-btn ${isPct?'':'active'}" id="alUnitHrsBtn">Hours</button>
            </div>
            <label class="al-check"><input type="checkbox" id="alShowAll" ${alShowAll?'checked':''}> All projects</label>
            <button type="button" class="ghost-btn" id="alRefreshBtn">↻ Refresh</button>
            <button type="button" class="ghost-btn" id="alExportBtn">⬇ Export Excel</button>
          </div>
        </div>
        <div class="dr-hint">
          Each engineer's <b>Normal Hours</b> from the Daily report, split across the projects they worked on, as a share of their expected hours
          (<b>Days × 8</b>). Days default to the calendar (Friday/Saturday and public holidays off)${isOwner() ? ' — type a number in the Days column to override it for one engineer' : ''}.
          <b>Total</b> turns <span class="al-low-note">amber</span> when part of the month isn't allocated and <span class="al-high-note">red</span> when it's over.
        </div>
        ${anyHours ? '' : `<div class="notif-empty">No Normal Hours have been entered for ${escapeHtml(alMonth)} yet — they come from the Daily report view.</div>`}
        <div class="al-wrap">
          <table class="dr-table al-table">
            <thead><tr>
              <th class="al-name-th">Engineer</th><th>Days</th>
              ${cols.map(p=>`<th class="al-proj" title="${escAttr(p)}">${escapeHtml(p.trim())}</th>`).join('')}
              ${showOther ? '<th class="al-proj" title="Projects not in the list">Other</th>' : ''}
              <th>Total</th><th>Expected h</th>
            </tr></thead>
            <tbody>${body}${foot}</tbody>
          </table>
        </div>
      </div>`;
    const wrap = el.querySelector('.al-wrap');
    wrap.scrollLeft = keepLeft; wrap.scrollTop = keepTop;
    wireAllocation();
  }

  function wireAllocation(){
    wireReportsModeToggle();
    document.getElementById('alMonthInput').addEventListener('change', (e)=>{
      if(!e.target.value) return;
      alMonth = e.target.value; alLoadedKey = null; loadAllocation();
    });
    document.getElementById('alUnitPctBtn').addEventListener('click', ()=>{ alUnit='percent'; renderAllocation(); });
    document.getElementById('alUnitHrsBtn').addEventListener('click', ()=>{ alUnit='hours'; renderAllocation(); });
    document.getElementById('alShowAll').addEventListener('change', (e)=>{ alShowAll = e.target.checked; renderAllocation(); });
    document.getElementById('alRefreshBtn').addEventListener('click', ()=>{ alLoadedKey = null; loadAllocation(); });
    document.getElementById('alExportBtn').addEventListener('click', exportAllocation);
    document.querySelectorAll('.al-days').forEach(input=>{
      input.addEventListener('change', async ()=>{
        const memberId = input.dataset.id;
        const days = Math.max(0, Math.min(31, parseInt(input.value,10) || 0));
        try{
          await api('POST', '/api/workdays', {memberId, month: alMonth, days});
          const existing = alData.workdays.find(w=> w.memberId===memberId && w.month===alMonth);
          if(existing) existing.days = days; else alData.workdays.push({memberId, month: alMonth, days});
          renderAllocation();
        }catch(e){ alert(e.message); }
      });
    });
  }

  // Same layout as the original sheet — Year/Month, "Allocation of Hours",
  // Engineer × project shares — plus a second sheet with the raw hours.
  async function exportAllocation(){
    const btn = document.getElementById('alExportBtn');
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Preparing…';
    try{
      const rows = alCompute();
      const projects = alData.lists.projects;
      const [y, m] = alMonth.split('-').map(Number);
      const share = (h, exp)=> (h && exp > 0) ? Math.round(h/exp*1e6)/1e6 : '';
      const header = ['Engineer', ...projects, 'Other', 'Total', 'Days', 'Expected hours'];
      const shareRows = rows.map(r=> [r.member.name, ...projects.map(p=> share(r.hrs[p], r.expected)), share(r.other, r.expected), share(r.total, r.expected), r.days, r.expected]);
      const hourRows = rows.map(r=> [r.member.name, ...projects.map(p=> r.hrs[p] || ''), r.other || '', r.total || '']);
      const fileName = `Allocation - ${alMonth}`;
      try{
        const ExcelJS = await loadExcelJs();
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Allocation');
        ws.addRow(['Year', y]); ws.addRow(['Month', m]); ws.addRow([]);
        ws.addRow(['Allocation of Hours']); ws.addRow([]);
        ws.addRow(header);
        shareRows.forEach(r=> ws.addRow(r));
        const styleHeader = (row)=>{
          row.font = {bold:true, color:{argb:'FF161616'}};
          row.alignment = {vertical:'middle', wrapText:true};
          row.eachCell(c=>{ c.fill = {type:'pattern', pattern:'solid', fgColor:{argb:'FFC6E0B4'}}; });
        };
        styleHeader(ws.getRow(6));
        ws.getRow(4).font = {bold:true, size:13};
        ws.getColumn(1).width = 26;
        for(let c = 2; c <= header.length; c++) ws.getColumn(c).width = 14;
        for(let r = 7; r <= ws.rowCount; r++) for(let c = 2; c <= projects.length + 3; c++) ws.getCell(r,c).numFmt = '0.0%';
        ws.views = [{state:'frozen', xSplit:1, ySplit:6}];
        const wh = wb.addWorksheet('Hours');
        wh.addRow(['Engineer', ...projects, 'Other', 'Total']);
        hourRows.forEach(r=> wh.addRow(r));
        styleHeader(wh.getRow(1));
        wh.getColumn(1).width = 26;
        for(let c = 2; c <= projects.length + 3; c++) wh.getColumn(c).width = 14;
        wh.views = [{state:'frozen', xSplit:1, ySplit:1}];
        const buf = await wb.xlsx.writeBuffer();
        downloadBlobFile(new Blob([buf], {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}), fileName+'.xlsx');
      }catch(libErr){
        // Couldn't load the spreadsheet library (blocked CDN, offline): a CSV opens in Excel too.
        const csv = '﻿' + [['Year', y], ['Month', m], [], ['Allocation of Hours'], [], header, ...shareRows].map(row=> row.map(csvEscape).join(',')).join('\r\n');
        downloadBlobFile(new Blob([csv], {type:'text/csv;charset=utf-8;'}), fileName+'.csv');
        alert('The Excel library could not be loaded, so a CSV was downloaded instead — it opens in Excel.');
      }
    }catch(e){ alert(e.message); }
    finally{ btn.disabled = false; btn.textContent = label; }
  }

  // ---------- CHAT (floating widget — team channels + direct messages) ----------
  // Available from any tab via the floating bubble button — not a page you
  // have to navigate to. Team channels: regular members/leads/seniors only
  // ever see their own team's; owner can switch between all four for
  // oversight. Direct messages: open to anyone (any non-viewer to any other
  // non-viewer, no team restriction) via the "Direct" tab. Viewers get no
  // chat access at all, same as before. Polls a bit faster than the rest of
  // the app (every 4s) but only while the panel is actually open.
  let chatChannelType = 'team'; // 'team' | 'dm'
  let chatTeamId = null;
  let chatDmWith = null;        // member id, or 'owner', of the open DM partner
  let chatDmThreads = [];       // [{userId,name,lastMessageAt,lastMessageText,unreadCount}]
  let chatEveryone = [];        // [{id,name}] — everyone this user can start a new DM with
  let chatMentionable = [];     // [{id,name}] for whichever channel is currently open
  let chatPollTimer = null;
  let chatPanelOpen = false;
  let chatLastSignature = null; // used to skip re-rendering the message list when nothing changed (avoids flicker)
  let chatCountKey = null, chatCountN = 0; // message count last rendered per channel, to animate only genuinely new ones

  function chatChannelOptions(){
    if(isOwner()) return state.teams;
    return state.teams.filter(t=>t.id===session.teamId);
  }

  async function loadDmThreads(){
    if(isViewer()) return;
    try{
      const data = await api('GET', '/api/messages/dm-threads');
      chatDmThreads = data.threads || [];
      chatEveryone = data.everyone || [];
    }catch(e){ /* best-effort — the thread list just won't be fresh this time */ }
  }

  function toggleChatFloat(){
    if(chatPanelOpen) closeChatFloat(); else openChatFloat();
  }
  function openChatFloat(){
    chatPanelOpen = true;
    document.getElementById('chatFloatPanel').style.display = 'flex';
    document.getElementById('chatBubbleBtn').style.display = 'none';
    const options = chatChannelOptions();
    if(!chatTeamId || !options.some(t=>t.id===chatTeamId)){
      chatTeamId = options[0] ? options[0].id : null;
    }
    chatLastSignature = null;
    loadDmThreads().then(()=>{ if(chatChannelType==='dm') renderChatShell(); });
    renderChatShell();
    loadChatMessages(true);
    if(chatPollTimer) clearInterval(chatPollTimer);
    chatPollTimer = setInterval(()=>{ if(!document.hidden) loadChatMessages(false); }, 6000); // paused while the tab is hidden
  }
  function closeChatFloat(){
    chatPanelOpen = false;
    document.getElementById('chatFloatPanel').style.display = 'none';
    if(session && !isViewer()) document.getElementById('chatBubbleBtn').style.display = 'flex';
    if(chatPollTimer){ clearInterval(chatPollTimer); chatPollTimer = null; }
  }
  document.getElementById('chatBubbleBtn').addEventListener('click', toggleChatFloat);
  document.getElementById('chatFloatCloseBtn').addEventListener('click', closeChatFloat);

  function renderDmThreadList(){
    const newRowHtml = chatEveryone.length ? `
      <select id="chatNewDmSelect" class="chat-new-dm-select">
        <option value="">+ New message…</option>
        ${chatEveryone.map(p=>`<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('')}
      </select>
    ` : '';
    const listHtml = chatDmThreads.length ? chatDmThreads.map(t=>`
      <div class="chat-dm-item" data-user="${t.userId}">
        <div class="chat-dm-item-main">
          <span class="chat-dm-item-name">${escapeHtml(t.name)}</span>
          <span class="chat-dm-item-preview">${escapeHtml((t.lastMessageText||'').slice(0,40))}</span>
        </div>
        ${t.unreadCount>0 ? `<span class="chat-dm-item-badge">${t.unreadCount>99?'99+':t.unreadCount}</span>` : ''}
      </div>
    `).join('') : '<div class="notif-empty">No direct messages yet.</div>';
    return `<div class="chat-channel-row">${newRowHtml}</div><div class="chat-dm-list">${listHtml}</div>`;
  }

  function renderChatShell(){
    const el = document.getElementById('chatFloatBody');
    const typeTabsHtml = `
      <div class="chat-type-tabs">
        <button type="button" class="chat-type-tab ${chatChannelType==='team'?'active':''}" id="chatTypeTeamBtn">Teams</button>
        <button type="button" class="chat-type-tab ${chatChannelType==='dm'?'active':''}" id="chatTypeDmBtn">Direct</button>
      </div>
    `;

    let channelRow, showingConversation;
    if(chatChannelType==='team'){
      const options = chatChannelOptions();
      const showSwitcher = isOwner();
      channelRow = showSwitcher ? `
        <div class="chat-channel-row">
          ${options.map(t=>`<button type="button" class="chat-channel-btn ${t.id===chatTeamId?'active':''}" data-team="${t.id}">${escapeHtml(t.name)}</button>`).join('')}
        </div>
      ` : `<div class="chat-channel-row"><span style="font-size:12.5px;color:var(--text-dim-on-paper);">${escapeHtml((options[0]&&options[0].name)||'Your team')} channel</span></div>`;
      showingConversation = true;
    } else if(!chatDmWith){
      channelRow = renderDmThreadList();
      showingConversation = false;
    } else {
      const other = chatEveryone.find(p=>p.id===chatDmWith) || chatDmThreads.find(t=>t.userId===chatDmWith) || {name:'Direct message'};
      channelRow = `<div class="chat-channel-row"><button type="button" class="chat-back-btn" id="chatDmBackBtn">‹ ${escapeHtml(other.name)}</button></div>`;
      showingConversation = true;
    }

    const inputRow = (isViewer() || !showingConversation) ? '' : `
      <div class="chat-input-wrap">
        <div class="chat-mention-dropdown" id="chatMentionDropdown" style="display:none;"></div>
        <div class="chat-input-row">
          <textarea id="chatInput" placeholder="${chatChannelType==='dm'?'Message them…':'Message your team…'}" maxlength="2000"></textarea>
          <button type="button" class="chat-send-btn" id="chatSendBtn">Send</button>
        </div>
      </div>
    `;

    el.innerHTML = `
      <div class="dash-card">
        ${typeTabsHtml}
        ${channelRow}
        ${showingConversation ? '<div class="chat-messages" id="chatMessages"></div>' : ''}
        ${inputRow}
      </div>
    `;

    document.getElementById('chatTypeTeamBtn').addEventListener('click', ()=>{
      if(chatChannelType==='team') return;
      chatChannelType='team'; chatLastSignature=null; renderChatShell(); loadChatMessages(true);
    });
    document.getElementById('chatTypeDmBtn').addEventListener('click', ()=>{
      if(chatChannelType==='dm') return;
      chatChannelType='dm'; chatLastSignature=null;
      loadDmThreads().then(renderChatShell);
    });

    if(chatChannelType==='team' && isOwner()){
      el.querySelectorAll('.chat-channel-btn').forEach(btn=>{
        btn.addEventListener('click', ()=>{
          chatTeamId = btn.dataset.team;
          chatLastSignature = null;
          renderChatShell();
          loadChatMessages(true);
        });
      });
    }
    if(chatChannelType==='dm'){
      if(!chatDmWith){
        const sel = document.getElementById('chatNewDmSelect');
        if(sel) sel.addEventListener('change', ()=>{
          if(!sel.value) return;
          chatDmWith = sel.value; chatLastSignature = null;
          renderChatShell(); loadChatMessages(true);
        });
        el.querySelectorAll('.chat-dm-item').forEach(row=>{
          row.addEventListener('click', ()=>{
            chatDmWith = row.dataset.user; chatLastSignature = null;
            renderChatShell(); loadChatMessages(true);
          });
        });
      } else {
        document.getElementById('chatDmBackBtn').addEventListener('click', ()=>{
          chatDmWith = null; chatLastSignature = null;
          loadDmThreads().then(renderChatShell);
        });
      }
    }

    wireChatInput();
  }

  function wireChatInput(){
    const sendBtn = document.getElementById('chatSendBtn');
    const input = document.getElementById('chatInput');
    if(!sendBtn || !input) return;
    const send = async ()=>{
      const text = input.value.trim();
      if(!text) return;
      if(chatChannelType==='team' && !chatTeamId) return;
      if(chatChannelType==='dm' && !chatDmWith) return;
      sendBtn.disabled = true;
      try{
        const body = chatChannelType==='dm' ? {dmWith: chatDmWith, text} : {teamId: chatTeamId, text};
        await api('POST','/api/messages', body);
        input.value='';
        hideMentionDropdown();
        chatLastSignature = null;
        await loadChatMessages(true);
        if(chatChannelType==='dm') loadDmThreads();
      }catch(e){ alert(e.message); }
      finally{ sendBtn.disabled = false; input.focus(); }
    };
    sendBtn.addEventListener('click', send);
    input.addEventListener('keydown', (e)=>{
      if(mentionDropdownVisible()){
        if(e.key==='ArrowDown'){ e.preventDefault(); moveMentionSelection(1); return; }
        if(e.key==='ArrowUp'){ e.preventDefault(); moveMentionSelection(-1); return; }
        if(e.key==='Enter' || e.key==='Tab'){ e.preventDefault(); chooseMentionSelection(); return; }
        if(e.key==='Escape'){ hideMentionDropdown(); return; }
      }
      if(e.key==='Enter' && !e.shiftKey){ e.preventDefault(); send(); }
    });
    input.addEventListener('input', ()=> updateMentionDropdown(input));
    input.addEventListener('blur', ()=> setTimeout(hideMentionDropdown, 150)); // delayed so a suggestion click still registers first
  }

  // ---------- @MENTION AUTOCOMPLETE ----------
  // chatMentionable (set from the last GET /api/messages response) is who's
  // eligible to be @mentioned in whichever channel is currently open — the
  // server independently re-derives and validates mentions from the raw
  // text on send, this is purely the typing UX.
  let mentionMatches = [];
  let mentionSelIndex = 0;
  let mentionTriggerStart = -1;

  function mentionDropdownVisible(){
    const dd = document.getElementById('chatMentionDropdown');
    return !!dd && dd.style.display !== 'none';
  }
  function hideMentionDropdown(){
    const dd = document.getElementById('chatMentionDropdown');
    if(dd){ dd.style.display='none'; dd.innerHTML=''; }
    mentionMatches = []; mentionTriggerStart = -1;
  }
  function updateMentionDropdown(input){
    const dd = document.getElementById('chatMentionDropdown');
    if(!dd || !chatMentionable.length){ hideMentionDropdown(); return; }
    const cursor = input.selectionStart;
    const match = input.value.slice(0, cursor).match(/(?:^|\s)@([^\s@]*)$/);
    if(!match){ hideMentionDropdown(); return; }
    const partial = match[1].toLowerCase();
    mentionTriggerStart = cursor - match[1].length - 1;
    mentionMatches = chatMentionable.filter(m=> m.name.toLowerCase().includes(partial)).slice(0,6);
    if(!mentionMatches.length){ hideMentionDropdown(); return; }
    mentionSelIndex = 0;
    renderMentionDropdown();
  }
  function renderMentionDropdown(){
    const dd = document.getElementById('chatMentionDropdown');
    dd.innerHTML = mentionMatches.map((m,i)=>`<div class="chat-mention-option ${i===mentionSelIndex?'active':''}" data-idx="${i}">${escapeHtml(m.name)}</div>`).join('');
    dd.style.display = 'block';
    dd.querySelectorAll('.chat-mention-option').forEach(opt=>{
      // mousedown (not click) + preventDefault so this fires before the
      // textarea's blur handler would otherwise close the dropdown first.
      opt.addEventListener('mousedown', (e)=>{ e.preventDefault(); mentionSelIndex = parseInt(opt.dataset.idx,10); chooseMentionSelection(); });
    });
  }
  function moveMentionSelection(delta){
    mentionSelIndex = (mentionSelIndex + delta + mentionMatches.length) % mentionMatches.length;
    renderMentionDropdown();
  }
  function chooseMentionSelection(){
    const m = mentionMatches[mentionSelIndex];
    const input = document.getElementById('chatInput');
    if(!m || mentionTriggerStart<0 || !input) return;
    const before = input.value.slice(0, mentionTriggerStart);
    const after = input.value.slice(input.selectionStart);
    const insertion = '@'+m.name+' ';
    input.value = before + insertion + after;
    const newPos = (before+insertion).length;
    input.setSelectionRange(newPos, newPos);
    hideMentionDropdown();
    input.focus();
  }

  // Wraps every "@Full Name" occurrence (for anyone mentionable in this
  // channel) in a highlighted span. Longest names first so "Mohamed Ali"
  // isn't shadowed by a shorter "Mohamed" also being mentionable.
  function renderMessageText(text, mentionNames){
    if(!mentionNames || !mentionNames.length) return escapeHtml(text||'');
    const names = mentionNames.slice().sort((a,b)=>b.length-a.length).map(n=> n.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
    const re = new RegExp('(@(?:'+names.join('|')+'))', 'gi');
    return (text||'').split(re).map((part,i)=> i%2===1 ? `<span class="chat-mention">${escapeHtml(part)}</span>` : escapeHtml(part)).join('');
  }

  async function loadChatMessages(forceScroll){
    if(!chatPanelOpen) return;
    if(chatChannelType==='team' && !chatTeamId) return;
    if(chatChannelType==='dm' && !chatDmWith) return; // browsing the thread list — nothing open to poll
    const listEl = document.getElementById('chatMessages');
    if(!listEl) return;
    const qs = chatChannelType==='dm' ? 'dmWith='+encodeURIComponent(chatDmWith) : 'teamId='+encodeURIComponent(chatTeamId);
    try{
      const data = await api('GET', '/api/messages?'+qs);
      const msgs = data.messages || [];
      chatMentionable = data.mentionable || [];
      // Skip touching the DOM entirely if nothing actually changed — this
      // is what was causing the visible "blinking": re-rendering identical
      // content on every 4s poll retriggers layout/paint for no reason.
      const channelKey = chatChannelType+':'+(chatChannelType==='dm'?chatDmWith:chatTeamId);
      const signature = channelKey+'|'+msgs.length+'|'+(msgs[msgs.length-1] ? msgs[msgs.length-1].id : '');
      if(signature === chatLastSignature && !forceScroll) return;
      chatLastSignature = signature;
      const wasAtBottom = listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 20;
      const myChatId = session && (session.role==='owner' ? 'owner' : session.id);
      const mentionNames = chatMentionable.map(m=>m.name);
      const prevCount = chatCountKey===channelKey ? chatCountN : null; // null = first load of this channel: nothing should animate
      listEl.innerHTML = msgs.map(m=>{
        const own = m.senderId===myChatId;
        return `
          <div class="chat-msg ${own?'own':''}">
            ${own?'':`<div class="chat-msg-sender">${escapeHtml(m.senderName||'Someone')}</div>`}
            <div class="chat-msg-text">${renderMessageText(m.text||'', mentionNames)}</div>
            <div class="chat-msg-time">${fmtDateTime(m.createdAt)}</div>
          </div>
        `;
      }).join('') || '<div class="notif-empty">No messages yet — say hi.</div>';
      if(prevCount!==null && msgs.length>prevCount && !prefersReducedMotion()){
        [...listEl.children].slice(-(msgs.length-prevCount)).forEach(k=> k.classList.add('chat-msg-new'));
      }
      chatCountKey = channelKey; chatCountN = msgs.length;
      if(forceScroll || wasAtBottom) listEl.scrollTop = listEl.scrollHeight;
    }catch(e){
      if(chatLastSignature===null) listEl.innerHTML = `<div class="notif-empty">${escapeHtml(e.message)}</div>`;
    }
  }

  function fmtDateTime(iso){
    if(!iso) return '';
    const d = new Date(iso);
    if(isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay = d.toDateString()===now.toDateString();
    const timeStr = d.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'});
    return sameDay ? timeStr : d.toLocaleDateString([], {month:'short', day:'numeric'}) + ' ' + timeStr;
  }

  function doExport(){
    const blob = new Blob([JSON.stringify(state, null, 2)], {type:'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `click-snapshot-${todayStr()}.json`; a.click();
    URL.revokeObjectURL(url);
  }

  async function doFullBackup(){
    try{
      const backup = await api('GET', '/api/backup/export');
      const blob = new Blob([JSON.stringify(backup, null, 2)], {type:'application/json'});
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `click-full-backup-${todayStr()}.json`; document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }catch(e){ alert(e.message); }
  }

  // ---------- LOG LEAVE MODAL ----------
  // Owner and team leader only, in both cases scoped by their own team-
  // membership visibility (state.members is already scoped that way for a
  // team lead) — this is a deliberately narrower, purely team-based rule,
  // separate from the cross-team reach a lead/senior has for assignments.
  function openLeaveModal(){
    modalOpenFlag = true;
    const members = state.members.filter(m=>!m.isViewer);
    document.getElementById('lvMember').innerHTML = members.length
      ? members.map(m=>`<option value="${m.id}">${escapeHtml(m.name)}</option>`).join('')
      : '<option value="">No one to log leave for</option>';
    document.getElementById('lvType').value = 'sick';
    document.getElementById('lvStartDate').value = '';
    document.getElementById('lvEndDate').value = '';
    document.getElementById('lvError').style.display = 'none';
    document.getElementById('leaveModalOverlay').classList.add('open');
  }
  function closeLeaveModal(){ document.getElementById('leaveModalOverlay').classList.remove('open'); modalOpenFlag=false; }
  document.getElementById('cancelLeaveBtn').addEventListener('click', closeLeaveModal);
  document.getElementById('leaveModalOverlay').addEventListener('click', (e)=>{ if(e.target.id==='leaveModalOverlay') closeLeaveModal(); });
  document.getElementById('confirmLeaveBtn').addEventListener('click', async ()=>{
    const memberId = document.getElementById('lvMember').value;
    const type = document.getElementById('lvType').value;
    const startDate = document.getElementById('lvStartDate').value;
    const endDate = document.getElementById('lvEndDate').value;
    if(!memberId || !startDate || !endDate || endDate<startDate){
      document.getElementById('lvError').style.display='block';
      return;
    }
    document.getElementById('lvError').style.display='none';
    const btn = document.getElementById('confirmLeaveBtn');
    btn.disabled = true;
    try{
      const saved = await api('POST','/api/leaves',{memberId, type, startDate, endDate});
      closeLeaveModal();
      if(type==='sick' && saved.shiftedDays>0){
        alert(`Logged. Their open tasks were pushed back ${saved.shiftedDays} working day${saved.shiftedDays===1?'':'s'}.`);
      }
      await refreshState();
    }catch(e){ alert(e.message); }
    finally{ btn.disabled = false; }
  });

  // ---------- CUSTOM CALENDAR DATE PICKER ----------
  // Replaces native <input type="date"> for scheduling fields so we can
  // grey out and block picking days that can't be a task's start/end (past
  // days, Friday/Saturday, public holidays) — something a native date
  // input's browser-controlled popup can't be customized to do at all.
  // Kept as plain text inputs holding the same ISO string a date input
  // would, so every existing .value read/write elsewhere still works
  // unchanged; this only replaces how the value gets picked.
  let calActiveInput = null;
  let calViewYear = 0;
  let calViewMonth = 0; // 0-11
  function openCalendarFor(inputEl, disableFn){
    calActiveInput = inputEl;
    calActiveInput._calDisableFn = disableFn;
    let seedValue = inputEl.value;
    // If End Date is still empty, open on Start Date's month instead of
    // today's — saves clicking forward through months by hand when the
    // task is scheduled well into the future.
    if(!seedValue && inputEl.id==='fEndDate'){
      const startEl = document.getElementById('fStartDate');
      if(startEl && startEl.value) seedValue = startEl.value;
    }
    const current = seedValue ? parseIsoUTC(seedValue) : new Date();
    calViewYear = current.getUTCFullYear();
    calViewMonth = current.getUTCMonth();
    renderCalendarPopup();
    const popup = document.getElementById('calPopup');
    // Has to be actually displayed (even if invisible) before its size can
    // be measured for positioning — offsetWidth/Height are always 0 while
    // display:none.
    popup.style.visibility = 'hidden';
    popup.style.display = 'block';
    positionCalendarPopup(inputEl);
    popup.style.visibility = 'visible';
  }
  function closeCalendarPopup(){
    document.getElementById('calPopup').style.display = 'none';
    calActiveInput = null;
  }
  function positionCalendarPopup(inputEl){
    const popup = document.getElementById('calPopup');
    const rect = inputEl.getBoundingClientRect();
    const popupWidth = popup.offsetWidth || 260;
    const popupHeight = popup.offsetHeight || 320;

    let left = rect.left;
    if(left + popupWidth > window.innerWidth - 10) left = Math.max(10, window.innerWidth - popupWidth - 10);

    // Prefer opening below the field; if there isn't room before the
    // bottom of the viewport, flip to above it instead — this is what was
    // cutting the calendar off when the field sat low in a tall form.
    let top = rect.bottom + 6;
    if(top + popupHeight > window.innerHeight - 10){
      const above = rect.top - popupHeight - 6;
      top = above >= 10 ? above : Math.max(10, window.innerHeight - popupHeight - 10);
    }
    popup.style.left = left+'px';
    popup.style.top = top+'px';
  }
  function renderCalendarPopup(){
    const monthLabel = new Date(Date.UTC(calViewYear, calViewMonth, 1)).toLocaleDateString([], {month:'long', year:'numeric', timeZone:'UTC'});
    document.getElementById('calMonthLabel').textContent = monthLabel;
    const weekdayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    document.getElementById('calWeekdays').innerHTML = weekdayNames.map(w=>`<div>${w}</div>`).join('');

    const firstDay = new Date(Date.UTC(calViewYear, calViewMonth, 1));
    const startWeekday = firstDay.getUTCDay(); // 0=Sun
    const daysInMonth = new Date(Date.UTC(calViewYear, calViewMonth+1, 0)).getUTCDate();
    const todayIso = todayStr();
    const selectedIso = calActiveInput ? calActiveInput.value : '';
    const disableFn = (calActiveInput && calActiveInput._calDisableFn) || null;

    let cells = [];
    for(let i=0;i<startWeekday;i++) cells.push('<div class="cal-day empty"></div>');
    for(let d=1; d<=daysInMonth; d++){
      const iso = calViewYear+'-'+String(calViewMonth+1).padStart(2,'0')+'-'+String(d).padStart(2,'0');
      const disabled = disableFn ? disableFn(iso) : false;
      const classes = ['cal-day'];
      if(iso===todayIso) classes.push('today');
      if(iso===selectedIso) classes.push('selected');
      cells.push(`<button type="button" class="${classes.join(' ')}" data-iso="${iso}" ${disabled?'disabled':''}>${d}</button>`);
    }
    document.getElementById('calGrid').innerHTML = cells.join('');
    document.getElementById('calGrid').querySelectorAll('.cal-day[data-iso]').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        if(!calActiveInput) return;
        calActiveInput.value = btn.dataset.iso;
        calActiveInput.dispatchEvent(new Event('change', {bubbles:true}));
        closeCalendarPopup();
      });
    });
    const legend = document.getElementById('calLegend');
    if(disableFn){
      legend.style.display = 'block';
      legend.textContent = 'Greyed out: past days, Friday/Saturday, and public holidays.';
    } else {
      legend.style.display = 'none';
    }
  }
  document.getElementById('calPrevBtn').addEventListener('click', ()=>{
    calViewMonth--; if(calViewMonth<0){ calViewMonth=11; calViewYear--; }
    renderCalendarPopup();
  });
  document.getElementById('calNextBtn').addEventListener('click', ()=>{
    calViewMonth++; if(calViewMonth>11){ calViewMonth=0; calViewYear++; }
    renderCalendarPopup();
  });
  document.addEventListener('mousedown', (e)=>{
    const popup = document.getElementById('calPopup');
    if(popup.style.display==='none') return;
    if(popup.contains(e.target)) return;
    if(calActiveInput && e.target===calActiveInput) return;
    closeCalendarPopup();
  });
  window.addEventListener('resize', ()=>{
    if(calActiveInput && document.getElementById('calPopup').style.display==='block'){
      positionCalendarPopup(calActiveInput);
    }
  });

  // Disable-day logic for task scheduling fields: past days, weekend
  // (Fri/Sat), and public holidays — isWeekendIso already covers both the
  // weekend rule and the taxonomy.holidays list.
  function isSchedulingDayDisabled(iso){
    if(iso < todayStr()) return true;
    return isWeekendIso(iso);
  }
  function attachCalendarPicker(inputId, disableFn){
    const el = document.getElementById(inputId);
    if(!el) return;
    el.addEventListener('click', ()=> openCalendarFor(el, disableFn));
    el.addEventListener('focus', ()=> openCalendarFor(el, disableFn));
  }
  // Task scheduling: restrict to valid working days. Leave logging: any
  // calendar day is a legitimate start/end (the app already extracts just
  // the working days from within whatever range is picked), so no
  // restriction there — same picker, just without the disable rule.
  attachCalendarPicker('fStartDate', isSchedulingDayDisabled);
  attachCalendarPicker('fEndDate', isSchedulingDayDisabled);
  attachCalendarPicker('lvStartDate', null);
  attachCalendarPicker('lvEndDate', null);

  boot();
})();
