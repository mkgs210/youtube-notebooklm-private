globalThis.YTLMNotebook = (() => {
  const origin = "https://notebook.google.com";
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  const options = () => [2, null, null, [1, null, null, null, null, null, null, null, null, null, [1]]];

  async function authenticate(selectedAccount) {
    const saved = selectedAccount ?? "";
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

  return { authenticate, notebookURL, create, list, uuid,
    addLink: (session, notebook, url) => add(session, notebook, [[[null, null, null, null, null, null, null, [url]]], notebook]),
    addText: (session, notebook, title, text) => add(session, notebook, [
      [[null, [title, text], null, 2, null, null, null, null, null, null, 1]], notebook, options()
    ])
  };
})();
