globalThis.YTLMPrivate = (() => {
  const youtube = globalThis.YTLMYouTube;
  const nlm = globalThis.YTLMNotebook;
  const active = new Map();
  const prefix = "ytlm-job:";
  const alarm = "ytlm-resume";
  const sleep = youtube.sleep;
  const submissions = new Map();
  const workerTabs = new Set();
  const laneLimit = 10;
  const splitRetryDelays = [30_000, 90_000];
  const audioCacheReady = youtube.clearAudioCache?.() || Promise.resolve();
  let recovering;

  function accepts(message) {
    return Boolean(playlistId(message.currentURL)) || (Array.isArray(message.urls) && message.urls.some(url => youtube.videoId(url)));
  }

  function playlistId(value) {
    try {
      const page = new URL(value || "", "https://www.youtube.com");
      const id = page.searchParams.get("list");
      if (page.hostname === "www.youtube.com" && page.pathname === "/playlist" && /^[\w-]{10,80}$/.test(id ?? "")) return id;
    } catch { /* Single-video import. */ }
    return null;
  }

  async function begin(message) {
    const key = message.notebookID || message.currentURL || message.urls?.join("|");
    if (submissions.has(key)) return submissions.get(key);
    const pending = submit(message);
    submissions.set(key, pending);
    try { return await pending; } finally { if (submissions.get(key) === pending) submissions.delete(key); }
  }

  async function submit(message) {
    try {
      const ids = [...new Set((message.urls || []).map(youtube.videoId).filter(Boolean))];
      const session = await nlm.authenticate();
      const notebook = message.notebookID || await nlm.create(session, String(message.title || "YouTube").trim());
      if (!nlm.uuid.test(notebook)) throw Error("NotebookLM вернул неверный адрес ноутбука.");
      const url = nlm.notebookURL(notebook, session.account);
      const key = prefix + notebook;
      const running = active.get(key);
      if (running) {
        await enqueue(running, ids, playlistId(message.currentURL));
        return { url, opened: true };
      }
      const saved = (await chrome.storage.local.get(key))[key];
      const state = saved || { notebook, account: session.account, url, items: {}, playlists: {} };
      state.paused = null;
      state.account = session.account;
      state.url = url;
      const existing = (await chrome.tabs.query({ url: "https://notebook.google.com/notebook/" + notebook + "*" }))
        .find(tab => !workerTabs.has(tab.id) && sameNotebook(tab.url, state));
      const tab = existing || await chrome.tabs.create({ url, active: false });
      state.tab = tab.id;
      const job = { key, state, session, tabs: new Set(), writes: Promise.resolve() };
      await enqueue(job, ids, playlistId(message.currentURL));
      launch(job);
      return { url, opened: true };
    } catch (error) {
      return { err: error.message || "Please authorize Gemini Notebook to continue" };
    }
  }

  function sameNotebook(value, state) {
    try {
      const page = new URL(value);
      return page.origin === "https://notebook.google.com" &&
        page.pathname === "/notebook/" + state.notebook &&
        (page.searchParams.get("authuser") || "0") === (state.account || "0");
    } catch { return false; }
  }

  function save(job) {
    // Serialize updates from workers, including checkpoint writes between
    // NotebookLM registration and upload.
    const next = job.writes.catch(() => {}).then(() => chrome.storage.local.set({ [job.key]: job.state }));
    job.writes = next;
    return next;
  }

  async function enqueue(job, ids, playlist) {
    const now = Date.now();
    for (const id of ids) {
      const entry = job.state.items[id] ||= { status: "queued" };
      if (entry.status === "error") delete entry.splitRetries;
      if (entry.status === "error" || (entry.status === "queued" && entry.retryAt)) {
        Object.assign(entry, { status: "queued", error: null, retryAt: 0, attempts: 0 });
      }
    }
    if (playlist) {
      job.state.playlists[playlist] = now;
      (job.state.playlistSeeds ||= {})[playlist] = ids.length;
      if (ids.length) job.state.playlistWarning = null;
    }
    await save(job);
    await ensureAlarm();
  }

  async function ensureAlarm() {
    if (!await chrome.alarms.get(alarm)) await chrome.alarms.create(alarm, { periodInMinutes: 1 });
  }

  function launch(job) {
    if (active.has(job.key)) return;
    active.set(job.key, job);
    void run(job).catch(async error => {
      job.state.paused = error.message;
      await save(job).catch(() => {});
      await report(job).catch(() => {});
    }).finally(() => { active.delete(job.key); });
  }

  async function resume() {
    if (recovering) return recovering;
    recovering = (async () => {
      const all = await chrome.storage.local.get(null);
      for (const [key, state] of Object.entries(all)) {
        if (!key.startsWith(prefix) || active.has(key) || !state?.items) continue;
        const work = Object.values(state.items).some(item =>
          ["queued", "working", "submitted"].includes(item.status) && (!item.retryAt || item.retryAt <= Date.now()));
        const playlists = Object.values(state.playlists || {}).some(next => next && next <= Date.now());
        if (!work && !playlists) continue;
        try {
          const session = await nlm.authenticate(state.account);
          const job = { key, state, session, tabs: new Set(), writes: Promise.resolve() };
          state.paused = null;
          for (const item of Object.values(state.items)) if (item.status === "working") item.status = "queued";
          launch(job);
        } catch (error) {
          if (state.paused !== error.message) await chrome.storage.local.set({ [key]: { ...state, paused: error.message } });
        }
      }
    })().finally(() => { recovering = undefined; });
    return recovering;
  }

  chrome.alarms.onAlarm.addListener(event => { if (event.name === alarm) void resume().catch(console.error); });
  chrome.runtime.onStartup.addListener(() => { void ensureAlarm().then(resume).catch(console.error); });
  chrome.runtime.onInstalled.addListener(() => { void ensureAlarm().then(resume).catch(console.error); });
  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    if (change.status !== "complete" || workerTabs.has(id) || !tab.url?.startsWith("https://notebook.google.com/notebook/")) return;
    const notebook = new URL(tab.url).pathname.split("/").at(-1);
    if (!nlm.uuid.test(notebook)) return;
    const key = prefix + notebook;
    void (async () => {
      const running = active.get(key);
      if (running) {
        if (!sameNotebook(tab.url, running.state)) return;
        running.state.tab = id;
        await report(running);
      } else {
        const state = (await chrome.storage.local.get(key))[key];
        if (!state || !sameNotebook(tab.url, state)) return;
        await report({ state: { ...state, tab: id } });
      }
    })().catch(console.error);
  });

  async function report(job) {
    const state = job.state;
    const tab = await chrome.tabs.get(state.tab).catch(() => null);
    if (!sameNotebook(tab?.url, state)) return;
    const entries = Object.values(state.items);
    const count = status => entries.filter(item => item.status === status).length;
    const queued = count("queued"), working = count("working"), submitted = count("submitted");
    const errors = entries.filter(item => item.status === "error");
    const brief = "YouTube → NotebookLM · готово " + count("done") + " из " + entries.length;
    const links = entries.filter(item => item.status === "submitted" && item.link).length;
    const stages = [queued && "в очереди " + queued, working && "в работе " + working,
      links && "NotebookLM импортирует ссылки " + links, submitted > links && "распознаётся " + (submitted - links),
      errors.length && "ошибок " + errors.length].filter(Boolean).join(" · ");
    const progress = entries.filter(item => item.status === "working").map(item => ({
      title: item.title || item.video || "Видео", label: item.detail || "Подготовка", fraction: item.progress,
      stageProgress: item.stageProgress, eta: item.eta, bytes: item.bytes
    }));
    const notes = [state.paused, state.playlistWarning, ...errors.map(item => (item.title || item.video || "Видео") + " · " + item.error)].filter(Boolean);
    for (const item of entries.filter(item => item.status === "queued" && item.retryAt > Date.now())) {
      notes.push((item.title || item.video) + " · Повторю попытку. " + item.error);
    }
    const ready = count("done");
    const total = entries.length;
    const overall = total ? (ready + submitted + progress.reduce((sum, item) => sum + (item.fraction ?? 0), 0)) / total : 0;
    const estimates = progress.map(item => item.eta).filter(Number.isFinite);
    const eta = estimates.length ? Math.max(...estimates) : null;
    const finalTransfer = !queued && progress.length > 0 && progress.every(item =>
      item.label === "Загружаю аудио в NotebookLM" && Number.isFinite(item.eta));
    const text = [brief, stages, ...notes].filter(Boolean).join("\n");
    await chrome.action.setTitle({ tabId: tab.id, title: text }).catch(() => {});
    await chrome.action.setBadgeText({ tabId: tab.id, text: queued + working + submitted ? String(count("done")) : errors.length ? "!" : "" }).catch(() => {});
    await chrome.scripting.executeScript({
      target: { tabId: tab.id }, args: [state.notebook, { brief, stages, notes, progress, overall, eta, finalTransfer, submitted: submitted - links, ready }],
      func: (notebook, model) => {
        if (location.pathname !== "/notebook/" + notebook || !document.body) return;
        let banner = document.getElementById("ytlm-private-status");
        if (!banner) {
          banner = document.createElement("div");
          banner.id = "ytlm-private-status";
          banner.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:10000;width:min(470px,calc(100vw - 40px));max-height:52vh;overflow:auto;box-sizing:border-box;padding:14px 16px;border-radius:12px;box-shadow:0 3px 12px #0004;color:white;background:#242632;font:13px/1.4 system-ui";
          document.body.append(banner);
        }
        const etaText = seconds => {
          if (!Number.isFinite(seconds)) return "";
          if (seconds < 60) return "~" + Math.max(1, Math.ceil(seconds)) + " сек";
          if (seconds < 3600) return "~" + Math.ceil(seconds / 60) + " мин";
          const minutes = Math.ceil(seconds / 60);
          return "~" + Math.floor(minutes / 60) + " ч " + minutes % 60 + " мин";
        };
        const line = (text, css = "") => {
          const row = document.createElement("div");
          row.textContent = text;
          row.style.cssText = css;
          banner.append(row);
        };
        const bar = (value, label) => {
          const progress = document.createElement("progress");
          progress.max = 1;
          if (Number.isFinite(value)) progress.value = Math.max(0, Math.min(1, value));
          progress.setAttribute("aria-label", label);
          progress.style.cssText = "display:block;width:100%;height:6px;margin:4px 0 7px;accent-color:#92b6ff";
          banner.append(progress);
        };
        const scroll = banner.scrollTop;
        banner.replaceChildren();
        line(model.brief, "font-weight:650");
        if (model.stages) line(model.stages, "color:#ccd2e4");
        bar(model.overall, "Передано в NotebookLM");
        if (Number.isFinite(model.eta)) {
          const label = model.finalTransfer ? "До окончания загрузки " : "Текущие операции · ещё до ";
          line(label + etaText(model.eta), "color:#ccd2e4");
        }
        if (model.submitted) line("Время распознавания NotebookLM неизвестно.", "color:#ccd2e4");
        for (const item of model.progress) {
          line(item.title, "font-weight:550;margin-top:7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap");
          const percent = Number.isFinite(item.stageProgress) ? " · " + Math.floor(item.stageProgress * 100) + "%"
            : item.bytes > 0 ? " · " + (item.bytes / 1000000).toFixed(1) + " МБ" : "";
          const eta = etaText(item.eta);
          line(item.label + percent + (eta ? " · " + eta : ""), "color:#ccd2e4");
          bar(item.stageProgress, item.title);
        }
        for (const note of model.notes) line(note, "margin-top:7px;color:#ffd0c9");
        if (model.ready) {
          const refresh = document.createElement("button");
          refresh.type = "button";
          refresh.textContent = "Обновить список источников";
          refresh.style.cssText = "margin-top:8px;padding:4px 9px;color:inherit;background:transparent;border:1px solid #8996af;border-radius:5px;cursor:pointer";
          refresh.addEventListener("click", () => location.reload());
          banner.append(refresh);
        }
        banner.scrollTop = scroll;
      }
    }).catch(() => {});
  }

  async function run(job) {
    const keepalive = setInterval(() => { void chrome.runtime.getPlatformInfo().catch(() => {}); }, 18000);
    const state = job.state;
    try {
      await audioCacheReady;
      await report(job);
      // Process video URLs already collected by the original menu immediately.
      // In parallel, read the full playlist for truncated/lazy-loaded batches.
      do {
        const discover = discoverPlaylists(job);
        const lanes = startLanes(job);
        const discoveryLanes = discover.then(() => Promise.allSettled(startLanes(job)));
        await settleWhileRunning(job, Promise.allSettled([...lanes, discoveryLanes]));
      } while (Object.values(state.playlists || {}).some(next => next && next <= Date.now()) || hasQueuedWork(job));
    } finally {
      clearInterval(keepalive);
      await Promise.allSettled([...job.tabs].map(id => closeTab(job, id)));
      if (job.window) {
        const id = await job.window.catch(() => null);
        const window = id == null ? null : await chrome.windows.get(id, { populate: true }).catch(() => null);
        if (window?.tabs?.length === 1 && window.tabs[0].id === job.placeholder) {
          await chrome.windows.remove(id).catch(() => {});
        }
      }
    }
  }

  async function settleWhileRunning(job, tasks) {
    let workersRunning = true;
    tasks.then(() => { workersRunning = false; });
    let pollsAfterWorkers = 0;
    for (;;) {
      const submitted = Object.values(job.state.items).filter(item => item.status === "submitted");
      if (workersRunning) {
        await Promise.race([tasks, sleep(submitted.length ? 8000 : 1500)]);
      } else if (!hasQueuedWork(job) && pollsAfterWorkers < 6 && submitted.some(item => item.link || item.parts?.file || item.parts?.mp3 || item.splitTotal)) {
        pollsAfterWorkers++;
        await sleep(3000);
      } else {
        break;
      }
      await settleSubmitted(job).then(() => { job.state.paused = null; }, error => { job.state.paused = error.message; });
      await report(job);
    }
    const finished = (await tasks).flatMap(result => result.status === "fulfilled" && Array.isArray(result.value) ? result.value : [result]);
    for (const result of finished) if (result.status === "rejected") throw result.reason;
  }

  function startLanes(job) {
    const queued = Object.values(job.state.items).filter(item => item.status === "queued" && (!item.retryAt || item.retryAt <= Date.now()));
    return Array.from({ length: Math.min(laneLimit - (job.lanes || 0), queued.length) }, () => drain(job));
  }

  function hasQueuedWork(job) {
    return Object.values(job.state.items).some(item => item.status === "queued" && (!item.retryAt || item.retryAt <= Date.now()));
  }

  async function backgroundWindow(job) {
    if (!job.window) {
      job.window = chrome.windows.create({ url: "about:blank", focused: false, state: "minimized" })
        .then(window => {
          job.placeholder = window?.tabs?.[0]?.id;
          return window?.id ?? null;
        }).catch(() => null);
    }
    return job.window;
  }

  async function createTab(job, url) {
    const windowId = await backgroundWindow(job);
    const properties = { url, active: false };
    let tab;
    if (windowId != null) tab = await chrome.tabs.create({ ...properties, windowId }).catch(() => null);
    if (!tab) tab = await chrome.tabs.create(properties);
    job.tabs.add(tab.id);
    workerTabs.add(tab.id);
    return tab.id;
  }

  async function closeTab(job, id) {
    if (!job.tabs.delete(id)) return;
    await chrome.tabs.remove(id).catch(() => {});
    workerTabs.delete(id);
  }

  async function discoverPlaylists(job) {
    const state = job.state;
    for (const [id, next] of Object.entries(state.playlists || {})) {
      if (!next || next > Date.now()) continue;
      // Read only on explicit imports or retries, not as a recurring subscription.
      let tab;
      try {
        tab = await createTab(job, youtube.playlistUrl(id));
        const ids = await youtube.playlist(tab, id);
        for (const video of ids) state.items[video] ||= { status: "queued" };
        if (!ids.length) throw Error("YouTube не вернул список видео. Откройте плейлист в Chrome и повторите импорт.");
        state.playlistWarning = null;
      } catch (error) {
        state.playlistWarning = state.playlistSeeds?.[id] ? null : error.message;
      } finally {
        if (state.playlists[id] === next) state.playlists[id] = 0;
        if (tab) await closeTab(job, tab);
      }
      await save(job);
    }
  }

  async function drain(job) {
    const state = job.state;
    job.lanes = (job.lanes || 0) + 1;
    try {
      await drainQueue(job, state);
    } finally {
      job.lanes--;
    }
  }

  async function drainQueue(job, state) {
    for (;;) {
      const found = Object.entries(state.items).find(([, item]) =>
        item.status === "queued" && (!item.retryAt || item.retryAt <= Date.now()));
      if (!found) return;
      const [id, item] = found;
      item.status = "working";
      item.attempts = (item.attempts || 0) + 1;
      item.video = id;
      stage(item, "Проверяю источники NotebookLM");
      let tab;
      try {
        await save(job);
        await report(job);
        await importOne(job, id, item, async () => {
          if (!tab) {
            tab = await createTab(job, youtube.url(id));
            await chrome.tabs.update(tab, { autoDiscardable: false, muted: true }).catch(() => {});
            await youtube.waitTab(tab, value => youtube.videoId(value) === id);
          }
          return tab;
        });
        item.error = null;
        item.retryAt = 0;
      } catch (error) {
        item.error = error.message;
        item.status = item.attempts < 2 ? "queued" : "error";
        item.retryAt = item.status === "queued" ? Date.now() + 45000 : 0;
      } finally {
        stage(item, null);
        if (tab) await closeTab(job, tab);
        await save(job);
        await report(job);
      }
    }
  }

  function stage(item, label) {
    item.detail = label;
    item.progress = null;
    item.stageProgress = null;
    item.eta = null;
    item.bytes = null;
  }

  function updateProgress(job, item, completed, total, elapsed, eta = null, base = 0, weight = 1) {
    if (Number.isFinite(completed) && total > 0) {
      item.stageProgress = Math.min(1, Math.max(0, completed / total));
      item.progress = base + weight * item.stageProgress;
      item.eta = Number.isFinite(eta) ? Math.max(0, eta)
        : (completed > 0 && elapsed > 0 ? Math.max(0, (total - completed) * elapsed / completed / 1000) : null);
    }
    if (Date.now() - (job.progressAt || 0) < 1200) return;
    job.progressAt = Date.now();
    void report(job).catch(() => {});
  }

  function audioProgress(job, item, bytes, total, elapsed, eta) {
    if (Number.isFinite(bytes)) item.bytes = bytes;
    updateProgress(job, item, bytes, total, elapsed, eta, 0, 0.65);
  }

  async function list(job) {
    try {
      return await nlm.list(job.session, job.state.notebook);
    } catch (error) {
      if (![401, 403].includes(error.status) && ![7, 16].includes(error.code)) throw error;
      job.session = await nlm.authenticate(job.state.account);
      return nlm.list(job.session, job.state.notebook);
    }
  }

  async function recentRows(job) {
    if (!job.rows || Date.now() - job.rows.at > 2000) {
      const snapshot = { at: Date.now() };
      snapshot.promise = list(job).catch(error => { if (job.rows === snapshot) job.rows = null; throw error; });
      job.rows = snapshot;
    }
    return job.rows.promise;
  }

  async function refreshSession(job) {
    if (!(Date.now() - job.session.issuedAt > 20 * 60000)) return;
    if (!job.refreshing) {
      job.refreshing = nlm.authenticate(job.state.account).then(session => { job.session = session; })
        .finally(() => { job.refreshing = null; });
    }
    await job.refreshing;
  }

  async function importOne(job, id, item, getTab) {
    const { state } = job;
    const rows = await recentRows(job);
    const old = (await chrome.storage.local.get("ytlm-private:" + state.notebook))["ytlm-private:" + state.notebook];
    item.parts ||= {};
    const existing = (item.sources?.length ? item.sources : old?.[id] || []).map(source => rows.find(row => row.id === source));
    if (existing.length && existing.every(row => row?.status === 2)) {
      item.status = "done";
      return;
    }
    if (existing.length && existing.every(row => [1, 2, 5].includes(row?.status))) {
      item.sources = existing.map(row => row.id);
      item.status = "submitted";
      item.submittedAt ||= Date.now();
      return;
    }
    const links = rows.filter(row => youtube.videoId(row.url) === id);
    const ready = links.find(row => row.status === 2);
    if (ready) { item.sources = [ready.id]; item.link = true; item.status = "done"; return; }
    const pending = links.find(row => [1, 5].includes(row.status));
    if (pending) {
      item.sources = [pending.id];
      item.link = true;
      return submitted(job, item);
    }
    const files = rows.filter(row => row.id === item.parts.file?.id ||
      (typeof row.title === "string" && ["m4a", "opus"].some(ext => row.title.endsWith(" [" + id + "]." + ext))));
    const uploadedFile = files.find(row => row.status === 2) || files.find(row => row.status === 1);
    if (uploadedFile) {
      item.sources = [uploadedFile.id];
      item.parts.file = { id: uploadedFile.id, sent: true };
      item.link = false;
      if (uploadedFile.status === 2) { item.status = "done"; return; }
      return submitted(job, item);
    }
    const fullMp3 = rows.filter(row => row.id === item.parts.mp3?.id ||
      (typeof row.title === "string" && row.title.endsWith(" [" + id + "].mp3")));
    const mp3 = fullMp3.find(row => row.status === 2) || fullMp3.find(row => row.status === 1);
    if (mp3?.status === 2 || mp3?.status === 1) {
      item.sources = [mp3.id];
      item.parts.mp3 = { id: mp3.id, sent: true };
      item.link = false;
      if (mp3.status === 2) { item.status = "done"; return; }
      return submitted(job, item);
    }
    const linkRejected = item.linkRejected || links.some(row => row.status === 3) ||
      (item.link && existing.some(row => row?.status === 3));
    if (!linkRejected) {
      stage(item, "Добавляю ссылку в NotebookLM");
      await report(job);
      await refreshSession(job);
      try {
        item.sources = [await nlm.addLink(job.session, state.notebook, youtube.url(id))];
        item.link = true;
        return submitted(job, item);
      } catch (error) {
        if (!error.rejected || error.code !== 9) throw error;
      }
    }
    item.linkRejected = true;
    if (files.some(row => row.status === 3)) item.audioRejected = true;
    if (fullMp3.some(row => row.status === 3)) {
      item.audioRejected = true;
      item.mp3Rejected = true;
    }
    item.link = false;
    await save(job);
    return importFallback(job, id, item, rows, getTab);
  }

  async function importFallback(job, id, item, rows, getTab) {
    const tryAudio = !item.audioRejected || item.splitTotal > 1;
    const preparation = {};
    stage(item, tryAudio ? "NotebookLM отклонил ссылку · ищу аудиодорожку"
      : "NotebookLM отклонил аудио · ищу субтитры");
    await report(job);
    let localError;
    const page = await youtube.readWatch(id);
    if (page) {
      item.title = page.title;
      item.duration = page.duration || item.duration;
      if (tryAudio && await importDirect(job, id, item, rows, page.formats || [], preparation)) return;
      if (!tryAudio && page.captions?.length) {
        const text = await youtube.readCaptions(page.captions);
        if (text) return importText(job, id, item, rows, text);
      }
    }
    if (tryAudio && !page?.isPrivate && youtube.downloadLocally) {
      stage(item, "Скачиваю аудио без плеера");
      await report(job);
      const result = await youtube.downloadLocally(id, (bytes, total, elapsed, eta, phase) =>
        localAudioProgress(job, item, bytes, total, elapsed, eta, phase),
        shouldSplitAudio(item) ? "split" : "original")
        .catch(error => { localError = error.message; return null; });
      if (result) {
        item.title = result.title || item.title || id;
        return result.parts ? importMp3(job, id, item, rows, result) : importAudio(job, id, item, rows, result);
      }
    }

    let tab, info;
    try {
      tab = await getTab();
      info = await youtube.inPage(tab, id, "info");
    } catch (error) {
      if (tryAudio && page?.captions?.length) {
        const text = await youtube.readCaptions(page.captions);
        if (text) return importText(job, id, item, rows, text);
      }
      if (!tryAudio && !page?.isPrivate && youtube.downloadLocally) {
        return retryAudioAsMp3(job, id, item, rows);
      }
      throw Error([item.audioRejected && "NotebookLM отклонил аудио. Не удалось проверить субтитры.", error.message, preparation.error || localError].filter(Boolean).join(" "));
    }
    item.title = info.title;
    item.duration = info.duration || item.duration;
    if (tryAudio && await importDirect(job, id, item, rows, info.formats || [], preparation)) return;
    stage(item, tryAudio ? "Аудиодорожка недоступна · ищу субтитры" : "NotebookLM отклонил аудио · ищу субтитры");
    await report(job);
    if (info.captions?.length) {
      const text = await youtube.readCaptions(info.captions, tab, id);
      if (text) return importText(job, id, item, rows, text);
    }
    if (tryAudio && page?.captions?.length) {
      const text = await youtube.readCaptions(page.captions);
      if (text) return importText(job, id, item, rows, text);
    }
    let transcriptError;
    const text = await youtube.inPage(tab, id, "transcript").catch(error => { transcriptError = error.message; return null; });
    if (text) return importText(job, id, item, rows, text);

    if (!tryAudio && !info.isPrivate && youtube.downloadLocally) return retryAudioAsMp3(job, id, item, rows);
    if (!tryAudio) throw Error(["NotebookLM отклонил аудио. Расшифровку извлечь не удалось.", transcriptError].filter(Boolean).join(" ") + audioDetails(item));
    throw Error(["Не удалось импортировать субтитры или аудиодорожку YouTube.", transcriptError, preparation.error || (!info.isPrivate && localError)].filter(Boolean).join(" "));
  }

  function localAudioProgress(job, item, bytes, total, elapsed, eta, phase) {
    if (phase === "encoding") {
      if (item.detail !== "Готовлю MP3") stage(item, "Готовлю MP3");
      void report(job).catch(() => {});
    } else {
      if (phase === "copy" && item.detail !== "Передаю аудио локальному загрузчику") {
        stage(item, "Передаю аудио локальному загрузчику");
      }
      audioProgress(job, item, bytes, total, elapsed, eta);
    }
  }

  function shouldSplitAudio(item) {
    return item.duration > youtube.maxWholeAudioSeconds || item.splitTotal > 1;
  }

  async function retryAudioAsMp3(job, id, item, rows) {
    const mode = shouldSplitAudio(item) || item.mp3Rejected ? "split" : "mp3";
    stage(item, "Скачиваю аудио для повторной попытки");
    await report(job);
    const result = await youtube.downloadLocally(id, (bytes, total, elapsed, eta, phase) =>
      localAudioProgress(job, item, bytes, total, elapsed, eta, phase), mode).catch(error => {
      throw Error("Не удалось подготовить MP3. " + error.message + audioDetails(item));
    });
    if (!result) throw Error("Для повторной попытки с MP3 нужен локальный загрузчик из INSTALL.cmd." + audioDetails(item));
    return importMp3(job, id, item, rows, result);
  }

  async function importMp3(job, id, item, rows, result) {
    try {
      item.title = result.title || item.title || id;
      item.link = false;
      item.splitTotal = result.parts.length;
      const sources = [];
      for (const [index, file] of result.parts.entries()) {
        sources.push(await upload(job, id, item, rows, file, file.read, result.parts.length > 1 ? index : undefined));
      }
      item.sources = sources;
      submitted(job, item);
    } finally {
      await result.close();
    }
  }

  async function importText(job, id, item, rows, text) {
    const name = item.title + " [" + id + "]";
    const source = rows.find(row => row.title === name && [1, 2, 5].includes(row.status));
    item.link = false;
    stage(item, "Отправляю текст");
    item.sources = [source?.id || await nlm.addText(job.session, job.state.notebook, name,
      item.title + "\n" + youtube.url(id) + "\n\n" + text)];
    return submitted(job, item);
  }

  async function importDirect(job, id, item, rows, formats, preparation) {
    if (!formats.length) return false;
    const split = shouldSplitAudio(item);
    const needsPreparation = split || !item.duration;
    if (needsPreparation && !youtube.downloadLocally) {
      preparation.error = "Для проверки длительности и подготовки MP3 нужен локальный загрузчик из INSTALL.cmd.";
      return false;
    }
    stage(item, "Скачиваю аудио");
    await report(job);
    const direct = await youtube.download(formats, (bytes, total, elapsed) => audioProgress(job, item, bytes, total, elapsed, null));
    if (!direct) return false;
    const { blob, close } = direct;
    if (needsPreparation) {
      try {
        const mode = split ? "split" : "mp3";
        const result = await youtube.downloadLocally(id, (bytes, total, elapsed, eta, phase) =>
          localAudioProgress(job, item, bytes, total, elapsed, eta, phase), mode, blob).catch(error => {
          preparation.error = error.message;
          return null;
        });
        if (!result?.parts) {
          preparation.error ||= "Для проверки длительности и подготовки MP3 нужен локальный загрузчик из INSTALL.cmd.";
          return false;
        }
        await importMp3(job, id, item, rows, result);
        return true;
      } finally {
        await close?.();
      }
    }
    await importAudio(job, id, item, rows, {
      size: blob.size, read: (offset, length) => youtube.readChunk(blob, offset, length), close
    });
    return true;
  }

  async function importAudio(job, id, item, rows, audio) {
    try {
      const file = { size: audio.size, mime: audio.mime || "audio/mp4", ext: audio.ext || "m4a" };
      item.originalAudio = { size: file.size, ext: file.ext };
      item.link = false;
      item.sources = [await upload(job, id, item, rows, file, audio.read)];
      submitted(job, item);
    } finally {
      await audio.close?.();
    }
  }

  function submitted(job, item) {
    item.status = "submitted";
    item.submittedAt = Date.now();
  }

  function audioDetails(item) {
    const details = [];
    if (item.originalAudio) details.push(item.originalAudio.ext.toUpperCase(), (item.originalAudio.size / 1000000).toFixed(1) + " МБ");
    if (item.duration > 0) details.push(Math.round(item.duration / 60) + " мин");
    return details.length ? " Исходник: " + details.join(", ") + "." : "";
  }

  async function settleSubmitted(job) {
    const submitted = Object.values(job.state.items).filter(item => item.status === "submitted");
    if (!submitted.length) return;
    const rows = await list(job);
    for (const item of submitted) {
      const status = (item.sources || []).map(id => rows.find(row => row.id === id)?.status);
      if (status.length && status.every(value => value === 2)) {
        item.status = "done";
      } else if (status.includes(3)) {
        const audio = item.sources?.includes(item.parts?.file?.id);
        const rejectedParts = Object.entries(item.parts || {}).flatMap(([key, part]) =>
          key.startsWith("mp3:") && status[item.sources.indexOf(part.id)] === 3 ? [Number(key.slice(4)) + 1] : []);
        const mp3 = item.sources?.includes(item.parts?.mp3?.id);
        if (item.link || (audio && !item.audioRejected) || (mp3 && !item.mp3Rejected)) {
          if (item.link) item.linkRejected = true;
          else item.audioRejected = true;
          if (mp3) item.mp3Rejected = true;
          job.rows = null;
          item.sources = [];
          item.status = "queued";
          item.retryAt = 0;
          item.attempts = 0;
        } else if (rejectedParts.length) {
          const rejected = "NotebookLM отклонил " + (rejectedParts.length === 1 ? "часть " : "части ") +
            rejectedParts.sort((a, b) => a - b).join(", ") + " из " + item.splitTotal + " (MP3).";
          const retries = item.splitRetries || 0;
          if (retries < splitRetryDelays.length) {
            item.splitRetries = retries + 1;
            item.status = "queued";
            item.retryAt = Date.now() + splitRetryDelays[retries];
            item.attempts = 0;
            item.error = rejected + " Автоповтор " + item.splitRetries + " из " + splitRetryDelays.length + ".";
            job.rows = null;
          } else {
            item.status = "error";
            item.error = rejected + " Автоповторы исчерпаны." + audioDetails(item);
          }
        } else {
          item.status = "error";
          item.error = mp3 ? "NotebookLM отклонил MP3 при обработке." + audioDetails(item)
            : audio ? "NotebookLM отклонил аудио при обработке." + audioDetails(item)
              : "NotebookLM отклонил текст субтитров при обработке.";
        }
      } else if (Date.now() - (item.submittedAt || 0) > 45 * 60000) {
        item.status = "error";
        item.error = "NotebookLM не подтвердил обработку за 45 минут.";
      }
    }
    await save(job);
  }

  async function upload(job, id, item, rows, file, readChunk, index) {
    if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > youtube.maxAudioBytes) {
      throw Error("Размер аудиофайла выходит за пределы лимита NotebookLM в 200 МБ.");
    }
    const { state } = job;
    const clean = item.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, " ").trim().slice(0, 125) || "Лекция";
    const split = Number.isInteger(index);
    const label = split ? " · " + (item.splitTotal === 2 ? "половина " : "часть ") + (index + 1) + " из " + item.splitTotal : "";
    const key = split ? "mp3:" + index : file.ext === "mp3" ? "mp3" : "file";
    const suffix = " [" + id + "]" + label + "." + file.ext;
    const name = clean + suffix;
    const previous = item.parts[key];
    const matches = rows.filter(row => split ? typeof row.title === "string" && row.title.endsWith(suffix) : row.title === name);
    const checkpoint = matches.find(row => row.id === previous?.id);
    const accepted = matches.find(row => row.status === 2) || matches.find(row => row.status === 1) ||
      (checkpoint?.status === 5 && previous.sent ? checkpoint : null);
    if (accepted) {
      item.parts[key] = { id: accepted.id, sent: true };
      return accepted.id;
    }
    const registered = checkpoint?.status === 5 ? checkpoint : matches.find(row => row.status === 5);
    stage(item, "Загружаю аудио в NotebookLM" + label);
    const weight = split ? 0.35 / item.splitTotal : 0.35;
    const base = 0.65 + (split ? index * weight : 0);
    item.progress = base;
    await report(job);
    await refreshSession(job);
    const sourceId = await nlm.addAudio(job.session, state.notebook, { ...file, name: registered?.title ?? name }, readChunk,
      registered?.id ?? null,
      async id => {
        item.parts[key] = { id, sent: false };
        await save(job);
      },
      () => uploadTab(job), (bytes, total, elapsed) => updateProgress(job, item, bytes, total, elapsed, null, base, weight));
    item.parts[key] = { id: sourceId, sent: true };
    await save(job);
    return sourceId;
  }

  async function uploadTab(job) {
    if (!job.uploadTab) {
      job.uploadTab = (async () => {
        const tab = await createTab(job, job.state.url);
        await youtube.waitTab(tab, url => sameNotebook(url, job.state));
        return tab;
      })().catch(error => { job.uploadTab = null; throw error; });
    }
    const tab = await job.uploadTab;
    if (await chrome.tabs.get(tab).catch(() => null)) return tab;
    job.uploadTab = null;
    return uploadTab(job);
  }

  return { accepts, begin };
})();
