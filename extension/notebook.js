globalThis.YTLMNotebook = (() => {
  const origin = "https://notebook.google.com";
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  const options = () => [2, null, null, [1, null, null, null, null, null, null, null, null, null, [1]]];

  async function authenticate(selectedAccount) {
    const saved = selectedAccount ?? (await chrome.storage.local.get("selected_account")).selected_account;
    const account = /^\d+$/.test(String(saved)) ? String(saved) : "";
    const url = new URL("/", origin);
    if (account) url.searchParams.set("authuser", account);
    const response = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(20000) });
    const html = response.ok ? await response.text() : "";
    const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
    const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
    if (!at || !bl) throw Error("Please authorize Gemini Notebook to continue");
    return { at, bl, account, issuedAt: Date.now() };
  }

  function firstId(data, ignore) {
    if (typeof data === "string") return uuid.test(data) && data !== ignore ? data : null;
    if (!Array.isArray(data)) return null;
    for (const part of data) {
      const id = firstId(part, ignore);
      if (id) return id;
    }
    return null;
  }

  function notebookURL(notebook, account) {
    const url = new URL("/notebook/" + notebook, origin);
    if (account) url.searchParams.set("authuser", account);
    return url.href;
  }

  function decode(raw, method) {
    for (const line of raw.split("\n")) {
      if (!line.trimStart().startsWith("[")) continue;
      let frames;
      try { frames = JSON.parse(line); } catch { continue; }
      for (const frame of frames) {
        if (frame?.[0] !== "wrb.fr" || frame[1] !== method) continue;
        if (typeof frame[2] === "string") return JSON.parse(frame[2]);
        const error = Error("NotebookLM отклонил запрос " + method);
        error.rejected = Array.isArray(frame[5]) && Number.isInteger(frame[5][0]);
        error.code = frame[5]?.[0];
        if (error.code) error.message += " (код " + error.code + ")";
        throw error;
      }
    }
    throw Error("NotebookLM не подтвердил запрос " + method);
  }

  async function rpc(session, method, parameters, notebook = "") {
    const endpoint = new URL("/_/LabsTailwindUi/data/batchexecute", origin);
    endpoint.search = new URLSearchParams({
      rpcids: method, "source-path": notebook ? "/notebook/" + notebook : "/",
      bl: session.bl, _reqid: String(Math.floor(Math.random() * 900000) + 100000), rt: "c"
    });
    if (session.account) endpoint.searchParams.set("authuser", session.account);
    const body = new URLSearchParams({
      "f.req": JSON.stringify([[[method, JSON.stringify(parameters), null, "generic"]]]),
      at: session.at
    });
    const response = await fetch(endpoint, {
      method: "POST", credentials: "include", body, signal: AbortSignal.timeout(24000)
    });
    if (!response.ok) {
      const error = Error("NotebookLM ответил HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
    return decode(await response.text(), method);
  }

  async function create(session, title) {
    const result = await rpc(session, "CCqFvf", [title, null, null, options()]);
    const id = firstId(result);
    if (!id) throw Error("NotebookLM не подтвердил создание ноутбука.");
    return id;
  }

  async function list(session, notebook) {
    const result = await rpc(session, "rLM1Ne", [notebook, null, options(), null, 0], notebook);
    if (!Array.isArray(result?.[0]) || result[0].length < 2) throw Error("NotebookLM не вернул список источников.");
    const entries = result[0][1];
    if (entries == null) return [];
    if (!Array.isArray(entries)) throw Error("Формат списка источников NotebookLM изменился.");
    return entries.map(row => ({
      id: firstId(row?.[0], notebook),
      title: row?.[1],
      status: row?.[3]?.[1],
      url: [row?.[2]?.[7]?.[0], row?.[2]?.[5]?.[0], row?.[2]?.[0]].find(v => typeof v === "string" && v.startsWith("http"))
    })).filter(row => row.id);
  }

  async function add(session, notebook, parameters) {
    const result = await rpc(session, "izAoDd", parameters, notebook);
    const id = firstId(result, notebook);
    if (!id) throw Error("NotebookLM не подтвердил создание источника.");
    return id;
  }

  async function addAudio(session, notebook, file, readChunk, sourceId, onRegister, openUploadTab, onProgress = () => {}) {
    if (!sourceId) {
      const registered = await rpc(session, "o4cbdc", [[[file.name]], notebook, options()], notebook);
      sourceId = firstId(registered, notebook);
      if (!sourceId) throw Error("NotebookLM не подтвердил подготовку аудио.");
      await onRegister(sourceId);
    }
    const request = { id: sourceId, notebook, account: session.account, file };
    let transport = async args => (await uploadRequest(args)).value;
    let upload;
    let fromPage = false;
    try {
      upload = await transport({ ...request, action: "start" });
    } catch (error) {
      if (![400, 401, 403].includes(error.status) && !error.needsPage) throw error;
      // Some accounts require the request to originate on NotebookLM itself.
      const tabId = await openUploadTab();
      fromPage = true;
      transport = async args => {
        const [{ result } = {}] = await chrome.scripting.executeScript({
          target: { tabId }, world: "MAIN", func: uploadRequest, args: [args]
        });
        if (!result?.ok) throw Error(result?.error || "Фоновая вкладка NotebookLM закрылась.");
        return result.value;
      };
      upload = await transport({ ...request, action: "start" });
    }
    const alignment = upload.granularity || 256 * 1024;
    const block = Math.max(alignment, Math.floor(2 * 1024 * 1024 / alignment) * alignment);
    const started = Date.now();
    for (let offset = 0; offset < file.size; offset += block) {
      const size = Math.min(block, file.size - offset);
      let data = await readChunk(offset, size);
      const actual = typeof data === "string" ? atob(data).length : data?.byteLength;
      if (actual !== size) throw Error("Блок аудио прочитан не полностью (" + offset + " байт от начала).");
      if (fromPage && data instanceof Uint8Array) {
        const strings = [];
        for (let index = 0; index < data.length; index += 0x4000) strings.push(String.fromCharCode(...data.subarray(index, index + 0x4000)));
        data = btoa(strings.join(""));
      }
      await transport({ ...request, action: "part", uploadUrl: upload.url, offset, data,
        last: offset + size === file.size });
      onProgress(offset + size, file.size, Math.max(1, Date.now() - started));
    }
    return sourceId;
  }

  async function uploadRequest({ id, notebook, account, file, action, uploadUrl, offset, data, last }) {
    const host = "https://notebook.google.com";
    if (location.protocol !== "chrome-extension:" && (location.origin !== host || location.pathname !== "/notebook/" + notebook ||
        (new URL(location.href).searchParams.get("authuser") || "0") !== (account || "0"))) {
      throw Error("Фоновая вкладка NotebookLM перешла на другую страницу.");
    }
    const base = new URL("/upload/_/", host);
    base.searchParams.set("authuser", account || "0");
    const url = action === "start" ? base : new URL(uploadUrl);
    if (url.origin !== host || !url.pathname.startsWith("/upload/")) throw Error("Неизвестный адрес загрузки NotebookLM.");
    const headers = {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      "x-goog-authuser": account || "0"
    };
    let body;
    if (action === "start") {
      Object.assign(headers, {
        "x-goog-upload-command": "start",
        "x-goog-upload-header-content-length": String(file.size),
        "x-goog-upload-header-content-type": file.mime,
        "x-goog-upload-protocol": "resumable"
      });
      body = JSON.stringify({ PROJECT_ID: notebook, SOURCE_ID: id, SOURCE_NAME: file.name });
    } else {
      headers["x-goog-upload-command"] = last ? "upload, finalize" : "upload";
      headers["x-goog-upload-offset"] = String(offset);
      body = typeof data === "string" ? Uint8Array.from(atob(data), ch => ch.charCodeAt(0)) : data;
    }
    const response = await fetch(url, {
      method: "POST", credentials: "include", headers, body,
      redirect: "error", signal: AbortSignal.timeout(action === "start" ? 20000 : 28000)
    });
    if (!response.ok && !(action === "part" && !last && response.status === 308)) {
      const error = Error("NotebookLM отклонил загрузку аудио (HTTP " + response.status + ").");
      error.status = response.status;
      throw error;
    }
    if (action === "start") {
      const raw = response.headers.get("x-goog-upload-url");
      const next = raw && new URL(raw, host);
      if (!next || next.origin !== host || !next.pathname.startsWith("/upload/")) {
        const error = Error("NotebookLM не открыл загрузку аудио.");
        error.needsPage = !raw;
        throw error;
      }
      const granularity = Number(response.headers.get("x-goog-upload-chunk-granularity"));
      return { ok: true, value: { url: next.href, granularity: Number.isSafeInteger(granularity) && granularity > 0 ? granularity : null } };
    }
    const uploadStatus = response.headers.get("x-goog-upload-status");
    if (last && uploadStatus && uploadStatus !== "final") throw Error("NotebookLM не подтвердил завершение загрузки аудио.");
    const received = response.headers.get("x-goog-upload-size-received");
    if (received && /^\d+$/.test(received) && Number(received) !== offset + body.byteLength) {
      throw Error("NotebookLM подтвердил другой объём загруженного аудио.");
    }
    return { ok: true };
  }

  return { authenticate, notebookURL, create, list, addAudio, uuid,
    addLink: (session, notebook, url) => add(session, notebook, [[[null, null, null, null, null, null, null, [url]]], notebook]),
    addText: (session, notebook, title, text) => add(session, notebook, [
      [[null, [title, text], null, 2, null, null, null, null, null, null, 1]], notebook, options()
    ])
  };
})();
