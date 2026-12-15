/* Work in ordinary signed-in YouTube tabs. Only playback-authorized data is read. */
globalThis.YTLMYouTube = (() => {
  const maxAudioBytes = 200000000;
  const maxWholeAudioSeconds = 3 * 3600 + 10 * 60;
  function videoId(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || !["www.youtube.com", "youtube.com", "youtu.be"].includes(url.hostname)) return null;
      const id = url.hostname === "youtu.be" ? url.pathname.slice(1)
        : url.pathname === "/watch" ? url.searchParams.get("v")
        : url.pathname.match(/^\/shorts\/([^/]+)\/?$/)?.[1];
      return /^[\w-]{11}$/.test(id ?? "") ? id : null;
    } catch { return null; }
  }

  const url = id => "https://www.youtube.com/watch?v=" + id;
  const playlistUrl = id => "https://www.youtube.com/playlist?list=" + id;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  function formatsFrom(data) {
    return (data.streamingData?.adaptiveFormats || [])
      .filter(item => typeof item.url === "string" && /^audio\/mp4\b/.test(item.mimeType ?? ""))
      .map(item => ({ url: item.url, size: Number(item.contentLength) }))
      .filter(item => !item.size || (Number.isSafeInteger(item.size) && item.size > 0 && item.size <= maxAudioBytes))
      .sort((a, b) => (a.size || Infinity) - (b.size || Infinity)).slice(0, 2);
  }

  function captionsFrom(data) {
    return (data.captions?.playerCaptionsTracklistRenderer?.captionTracks || [])
      .filter(track => typeof track.baseUrl === "string")
      .sort((a, b) => Number(a.kind === "asr") - Number(b.kind === "asr"))
      .slice(0, 2).map(track => track.baseUrl);
  }

  async function readWatch(id) {
    try {
      const reply = await fetch(url(id), { credentials: "include", signal: AbortSignal.timeout(7500) });
      if (!reply.ok || new URL(reply.url).hostname !== "www.youtube.com") return null;
      const html = await reply.text();
      const match = /(?:var\s+ytInitialPlayerResponse|window\["ytInitialPlayerResponse"\])\s*=\s*(\{[^\n]*?\});?\s*<\/script>/u.exec(html);
      if (!match) return null;
      const data = JSON.parse(match[1]);
      const details = data.videoDetails;
      if (data.playabilityStatus?.status !== "OK" || details?.videoId !== id || !details.title) return null;
      return { title: details.title, formats: formatsFrom(data), captions: captionsFrom(data),
        isPrivate: details.isPrivate === true, duration: Number(details.lengthSeconds) || null };
    } catch { return null; }
  }

  function formatCaptionEvents(events) {
    if (!Array.isArray(events)) return null;
    return events.flatMap(event => {
      if (!Array.isArray(event.segs) || !Number.isFinite(event.tStartMs)) return [];
      const text = event.segs.map(segment => segment.utf8 || "").join("").replace(/\s+/g, " ").trim();
      const seconds = Math.floor(event.tStartMs / 1000);
      const stamp = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
      return text ? ["[" + stamp + "] " + text] : [];
    }).join("\n") || null;
  }

  async function readCaptions(tracks, tab, id) {
    for (const track of tracks) {
      try {
        const target = new URL(track);
        if (target.origin !== "https://www.youtube.com" || target.pathname !== "/api/timedtext") continue;
        target.searchParams.set("fmt", "json3");
        let events;
        if (tab) {
          events = await inPage(tab, id, "captions", { captionURL: target.href });
        } else {
          const reply = await fetch(target, { credentials: "include", redirect: "error", signal: AbortSignal.timeout(7000) });
          if (!reply.ok) continue;
          events = (await reply.json()).events;
        }
        const text = formatCaptionEvents(events);
        if (text) return text;
      } catch { /* Fall back to the transcript displayed by the player. */ }
    }
    return null;
  }
  async function waitTab(tab, test, timeout = 30000) {
    const deadline = Date.now() + timeout;
    do {
      const value = await chrome.tabs.get(tab);
      if (value.status === "complete" && test(value.url)) return;
      await sleep(250);
    } while (Date.now() < deadline);
    throw Error("Не удалось открыть страницу в браузере.");
  }

  async function inPage(tab, id, action, extra = {}) {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab }, world: "MAIN", func: watchPage, args: [{ id, action, maxAudioBytes, ...extra }]
    });
    if (!result?.result?.ok) throw Error(result?.result?.error || "Вкладка YouTube закрылась.");
    return result.result.value;
  }

  async function playlist(tab, playlistId) {
    await waitTab(tab, value => {
      try {
        const page = new URL(value);
        return page.origin === "https://www.youtube.com" && page.pathname === "/playlist" && page.searchParams.get("list") === playlistId;
      } catch { return false; }
    });
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId: tab }, world: "MAIN", args: [playlistId],
      func: async id => {
        if (new URL(location.href).searchParams.get("list") !== id) return [];
        const found = new Set();
        const rows = "ytd-playlist-video-renderer,yt-playlist-video-renderer,ytd-playlist-video-list-renderer,yt-lockup-view-model";
        const nodes = [window.ytInitialData?.contents];
        while (nodes.length) {
          const node = nodes.pop();
          if (!node || typeof node !== "object") continue;
          const list = node.playlistVideoListRenderer;
          if (list?.playlistId === id) {
            for (const item of list.contents || []) {
              const video = item.playlistVideoRenderer?.videoId;
              if (/^[\w-]{11}$/.test(video ?? "")) found.add(video);
            }
            if (found.size && !(list.contents || []).some(item => item.continuationItemRenderer)) return [...found];
            break;
          }
          nodes.push(...Object.values(node));
        }
        let stable = 0;
        for (let page = 0; page < 75 && stable < 5; page++) {
          const before = found.size;
          const links = document.querySelectorAll(rows.split(",").map(row => row + ' a[href*="watch?"]').join(","));
          for (const link of links.length ? links : document.querySelectorAll('a[href*="watch?"][href*="list="]')) {
            const url = new URL(link.href);
            const video = url.searchParams.get("v");
            if (url.origin === location.origin && url.searchParams.get("list") === id && /^[\w-]{11}$/.test(video ?? "")) found.add(video);
          }
          stable = found.size === before ? stable + 1 : 0;
          if (found.size && !document.querySelector("ytd-continuation-item-renderer")) return [...found];
          window.scrollTo(0, document.documentElement.scrollHeight);
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        return [...found];
      }
    });
    return result ?? [];
  }

  async function clearAudioCache() {
    try {
      const root = await globalThis.navigator?.storage?.getDirectory();
      await root?.removeEntry("ytlm-audio", { recursive: true });
    } catch { /* The directory may not exist. */ }
  }

  async function download(formats, onProgress = () => {}) {
    for (const format of formats) {
      const { url } = format;
      let target;
      try { target = new URL(url); } catch { continue; }
      if (target.protocol !== "https:" || target.port || !target.hostname.endsWith(".googlevideo.com") ||
          target.pathname !== "/videoplayback") continue;
      const controller = new AbortController();
      let timeout = setTimeout(() => controller.abort(), 18000);
      const deadline = setTimeout(() => controller.abort(), 15 * 60000);
      let disk;
      let returned = false;
      try {
        const reply = await fetch(target, { credentials: "omit", redirect: "error", signal: controller.signal });
        if (!reply.ok || !reply.body) continue;
        const contentType = reply.headers.get("content-type");
        if (contentType && !/^(?:audio\/mp4|application\/octet-stream)\b/i.test(contentType)) continue;
        const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(reply.headers.get("content-range") || "");
        if (reply.status === 206 && (!range || Number(range[1]) + 1 !== Number(range[2]))) continue;
        const size = format.size || Number(range?.[2] || reply.headers.get("content-length"));
        if (!Number.isSafeInteger(size) || size < 0 || size > maxAudioBytes) continue;
        disk = await audioCache();
        if (!disk && size > 32 * 1024 * 1024) continue;
        const reader = reply.body.getReader();
        const chunks = [];
        const start = Date.now();
        let bytes = 0;
        for (;;) {
          clearTimeout(timeout);
          timeout = setTimeout(() => controller.abort(), 18000);
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > (size || maxAudioBytes) || (!disk && bytes > 32 * 1024 * 1024)) throw Error("Превышен размер аудиодорожки.");
          if (disk) await disk.writer.write(value);
          else chunks.push(value);
          onProgress(bytes, size, Math.max(1, Date.now() - start));
        }
        if (!bytes || (size && bytes !== size)) continue;
        if (disk) {
          await disk.writer.close();
          disk.writer = null;
        }
        const blob = disk ? await disk.file.getFile() : new Blob(chunks, { type: "audio/mp4" });
        returned = true;
        return { blob, close: disk?.remove };
      } catch {
        // A format may require the normal player. Let the caller try playback.
      } finally {
        clearTimeout(timeout);
        clearTimeout(deadline);
        controller.abort();
        if (!returned && disk) {
          if (disk.writer) await disk.writer.abort().catch(() => {});
          await disk.remove();
        }
      }
    }
    return null;
  }

  async function audioCache() {
    let remove;
    try {
      const root = await globalThis.navigator?.storage?.getDirectory();
      if (!root) return null;
      const directory = await root.getDirectoryHandle("ytlm-audio", { create: true });
      const name = crypto.randomUUID();
      const file = await directory.getFileHandle(name, { create: true });
      remove = () => directory.removeEntry(name).catch(() => {});
      return { file, writer: await file.createWritable(), remove };
    } catch {
      if (remove) await remove();
      return null;
    }
  }

  async function readChunk(blob, offset, length) {
    return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
  }

  async function downloadLocally(id, onProgress, mode = "original", blob = null) {
    if (!chrome.runtime.connectNative) return null;
    const port = chrome.runtime.connectNative("com.ytlm.audio_" + chrome.runtime.id);
    let pending;
    let activityTimer;
    const touch = () => {
      clearTimeout(activityTimer);
      activityTimer = setTimeout(() => pending?.reject(Error("YouTube не передал данные локальному загрузчику за 45 секунд.")), 45000);
    };
    function receive(message) {
      if (message.type === "progress") {
        touch();
        if (message.stage) onProgress(message.bytes, message.total, message.elapsed, message.eta, message.stage);
        else onProgress(message.bytes, message.total, message.elapsed, message.eta);
        return;
      }
      if (message.type === "error") pending?.reject(Error(message.error));
      else pending?.resolve(message);
    }
    function disconnect() {
      void chrome.runtime.lastError;
      pending?.reject(Error("Локальный загрузчик отключился. Повторно запустите INSTALL.cmd."));
    }
    function request(message) {
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        port.postMessage(message);
      }).finally(() => { pending = null; });
    }
    async function ask(message, timeout) {
      let deadline;
      try {
        return await Promise.race([request(message), new Promise((_, reject) => {
          deadline = setTimeout(() => reject(Error("Локальный загрузчик не ответил вовремя.")), timeout);
        })]);
      } finally { clearTimeout(deadline); }
    }
    function close() {
      clearTimeout(activityTimer);
      port.disconnect();
    }
    port.onMessage.addListener(receive);
    port.onDisconnect.addListener(disconnect);
    try {
      touch();
      const requestOptions = { id, mode, maxDuration: maxWholeAudioSeconds };
      let result;
      if (blob) {
        let ack = await ask({ type: "prepare", size: blob.size, ...requestOptions }, 10000);
        const start = Date.now();
        for (let offset = 0; offset < blob.size; offset += 512 * 1024) {
          if (ack.type !== "input-ready") throw Error("Локальный загрузчик не принял аудиодорожку из браузера.");
          const bytes = await readChunk(blob, offset, 512 * 1024);
          const blocks = [];
          for (let index = 0; index < bytes.length; index += 16384) {
            blocks.push(String.fromCharCode(...bytes.subarray(index, index + 16384)));
          }
          touch();
          ack = await ask({ type: "input", data: btoa(blocks.join("")) }, 10000);
          onProgress(offset + bytes.length, blob.size, Math.max(1, Date.now() - start), null, "copy");
        }
        if (ack.type !== "input-ready") throw Error("Локальный загрузчик не принял последний блок аудиодорожки.");
        touch();
        result = await ask({ type: "finish" }, 16 * 60000);
      } else {
        result = await ask({ type: "download", ...requestOptions }, 16 * 60000);
      }
      clearTimeout(activityTimer);
      if (result.maxDuration !== maxWholeAudioSeconds) {
        throw Error("Обновите локальный загрузчик через INSTALL.cmd для проверки длительности аудио.");
      }
      const isMp3 = result.type === "parts" && result.layout === "mp3" && result.ext === "mp3";
      const sizes = isMp3 ? result.sizes
        : !blob && result.type === "file" && mode === "original" && ["m4a", "opus"].includes(result.ext) ? [result.size] : null;
      if (!Array.isArray(sizes) || sizes.length < (mode === "split" ? 2 : 1) || sizes.length > 32 ||
          sizes.some(size => !Number.isSafeInteger(size) || size <= 0 || size > maxAudioBytes)) {
        throw Error(mode !== "original" ? "Локальный загрузчик не подготовил MP3. Проверьте установку через INSTALL.cmd."
          : "Локальный загрузчик не вернул аудио.");
      }
      const parts = sizes.map((size, partIndex) => ({
        size, ext: result.ext, mime: { opus: "audio/ogg", m4a: "audio/mp4", mp3: "audio/mpeg" }[result.ext],
        async read(offset, length) {
          const data = new Uint8Array(length);
          for (let index = 0; index < length; index += 512 * 1024) {
            const size = Math.min(length - index, 512 * 1024);
            const chunk = await ask({ type: "read", offset: offset + index, length: size,
              ...(isMp3 ? { part: partIndex } : {}) }, 10000);
            if (chunk.type !== "chunk" || typeof chunk.data !== "string") throw Error("Локальный загрузчик не вернул блок аудио.");
            const decoded = atob(chunk.data);
            if (decoded.length !== size) throw Error("Локальный аудиофайл прочитан не полностью.");
            for (let i = 0; i < size; i++) data[index + i] = decoded.charCodeAt(i);
          }
          return data;
        }
      }));
      async function release() {
        try { await ask({ type: "close" }, 1500); } catch { /* The host may have already shut down. */ }
        close();
      }
      return isMp3 ? { parts, title: result.title, close: release } : { ...parts[0], title: result.title, close: release };
    } catch (error) {
      close();
      throw error;
    }
  }

  async function watchPage(request) {
    const { id, action, maxAudioBytes } = request;
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const player = () => document.getElementById("movie_player");
    function response() {
      const active = player()?.getPlayerResponse?.() || window.ytInitialPlayerResponse;
      return active?.videoDetails?.videoId === id ? active : null;
    }
    async function waitFor(check, timeout) {
      const deadline = Date.now() + timeout;
      do {
        const result = check();
        if (result) return result;
        await sleep(200);
      } while (Date.now() < deadline);
      return null;
    }

    async function loadTranscript() {
      const rowSelector = "ytd-transcript-segment-renderer, transcript-segment-view-model, yt-transcript-segment-view-model";
      const shown = node => !!node?.getClientRects().length;
      const rows = () => [...document.querySelectorAll(rowSelector)];
      let first;
      let payload;
      if (!rows().length) {
        const expand = document.querySelector("ytd-watch-metadata #description-inline-expander #expand, ytd-watch-metadata tp-yt-paper-button#expand, ytd-text-inline-expander #expand");
        if (shown(expand)) expand.click();
        const button = await waitFor(() => [...document.querySelectorAll("button,[role=button]")].find(el =>
          shown(el) && (/^(show transcript|показать (?:текст видео|расшифровку(?: видео)?|транскрипт))$/i
            .test((el.getAttribute("aria-label") || el.textContent || "").trim())
            || el.closest("ytd-video-description-transcript-section-renderer,yt-video-description-transcript-section-view-model"))
        ), 10000);
        if (!button) return null;
        const originalFetch = window.fetch;
        const tap = function (input, options) {
          const response = originalFetch.apply(this, arguments);
          const address = typeof input === "string" ? input : input?.url || input?.href;
          if (typeof address === "string" && /\/youtubei\/v1\/(?:get_transcript|get_panel)(?:[?#]|$)/.test(address) &&
              new URL(address, location.href).origin === location.origin) {
            void response.then(reply => reply.ok ? reply.clone().json() : null)
              .then(data => { if (data) payload = data; }).catch(() => {});
          }
          return response;
        };
        window.fetch = tap;
        try {
          button.click();
          first = await waitFor(() => rows()[0] || payload, 15000);
          if (first && !payload) await waitFor(() => payload, 400);
        } finally {
          if (window.fetch === tap) window.fetch = originalFetch;
        }
      }
      const nodes = [payload];
      while (nodes.length) {
        const node = nodes.pop();
        if (!node || typeof node !== "object") continue;
        const segments = node.transcriptSegmentListRenderer?.initialSegments;
        if (Array.isArray(segments) && !segments.some(entry => entry.continuationItemRenderer)) {
          const text = segments.flatMap(entry => {
            const segment = entry.transcriptSegmentRenderer;
            const content = segment?.snippet?.runs?.map(run => run.text).join("").replace(/\s+/g, " ").trim();
            const time = Number(segment?.startMs);
            if (!content || !Number.isFinite(time)) return [];
            const seconds = Math.floor(time / 1000);
            return ["[" + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + "] " + content];
          }).join("\n");
          if (text) return text;
        }
        nodes.push(...Object.values(node));
      }
      first = rows()[0] || (first && await waitFor(() => rows()[0], 2500));
      if (!first) return null;
      let scroller = first.parentElement;
      while (scroller && scroller !== document.body) {
        if (/auto|scroll/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight + 4) break;
        scroller = scroller.parentElement;
      }
      if (scroller === document.body) scroller = null;
      const result = new Map();
      const time = /^\d{1,3}:\d{2}(?::\d{2})?$/;
      const seconds = stamp => stamp?.split(":").reduce((total, part) => total * 60 + Number(part), 0);
      const stampOf = row => row.querySelector('.segment-timestamp,[class*="segment-timestamp"],[class$="ViewModelTimestamp"]')?.textContent?.trim();
      function collect(segments) {
        for (const row of segments) {
          let stamp = stampOf(row);
          let content = row.querySelector('.segment-text,[class*="segment-text"],[class*="SegmentText"],span.ytAttributedStringHost')?.textContent?.trim();
          if (!stamp || !content) {
            const lines = (row.innerText || "").trim().split(/\n+/).map(line => line.trim()).filter(Boolean);
            stamp ||= lines.find(line => time.test(line));
            content ||= lines.filter(line => line !== stamp).join(" ");
          }
          if (stamp && time.test(stamp) && content) result.set(stamp + "\0" + content, [seconds(stamp), "[" + stamp + "] " + content.replace(/\s+/g, " ")]);
        }
      }
      const joined = () => [...result.values()].sort((a, b) => a[0] - b[0]).map(row => row[1]).join("\n") || null;
      const initial = rows();
      const duration = Number(response()?.videoDetails?.lengthSeconds) ||
        seconds(player()?.querySelector(".ytp-time-duration")?.textContent?.trim());
      if (!scroller || (initial.length > 1 && duration > 0 && seconds(stampOf(initial.at(-1))) >= duration - 120)) {
        collect(initial);
        return joined();
      }
      scroller.scrollTop = 0;
      await sleep(150);
      let atEnd = 0;
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        collect(rows());
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 3) {
          if (++atEnd >= 3) return joined();
        } else {
          atEnd = 0;
          scroller.scrollTop += Math.max(80, Math.floor(scroller.clientHeight * .8));
        }
        await sleep(100);
      }
      return null;
    }

    try {
      if (new URL(location.href).searchParams.get("v") !== id) throw Error("Открылась другая страница YouTube.");
      if (action === "info") {
        const data = await waitFor(() => response() || (player()?.querySelector(".ytp-error")?.innerText ? {} : null), 14000);
        const info = data?.videoDetails;
        if (!info || data?.playabilityStatus?.status !== "OK") throw Error(data?.playabilityStatus?.reason || "В этой сессии YouTube не открыл видео.");
        const tracks = data.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        const formats = (data.streamingData?.adaptiveFormats || [])
          .filter(item => typeof item.url === "string" && /^audio\/mp4\b/.test(item.mimeType ?? ""))
          .map(item => ({ url: item.url, size: Number(item.contentLength) }))
          .filter(item => !item.size || (Number.isSafeInteger(item.size) && item.size > 0 && item.size <= maxAudioBytes))
          .sort((a, b) => (a.size || Infinity) - (b.size || Infinity)).slice(0, 2);
        const captions = (tracks || []).filter(track => typeof track.baseUrl === "string")
          .sort((a, b) => Number(a.kind === "asr") - Number(b.kind === "asr")).slice(0, 2).map(track => track.baseUrl);
        return { ok: true, value: { title: info.title || document.title, isPrivate: info.isPrivate === true,
          duration: Number(info.lengthSeconds) || null, captions, formats } };
      }
      if (action === "transcript") return { ok: true, value: await loadTranscript() };
      if (action === "captions") {
        const target = new URL(request.captionURL);
        if (target.origin !== location.origin || target.pathname !== "/api/timedtext") throw Error("Некорректный адрес субтитров.");
        const reply = await fetch(target, { credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(7000) });
        return { ok: true, value: reply.ok ? (await reply.json()).events : null };
      }
      throw Error("Неизвестная команда импорта.");
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  return { videoId, url, playlistUrl, playlist, waitTab, inPage, sleep, readWatch, readCaptions, download, downloadLocally, readChunk, clearAudioCache, maxAudioBytes, maxWholeAudioSeconds };
})();
