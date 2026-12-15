/* Work in ordinary signed-in YouTube tabs. Only playback-authorized data is read. */
globalThis.YTLMYouTube = (() => {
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
  async function inPage(tab, id, action, extra = {}) {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab }, world: "MAIN", func: watchPage, args: [{ id, action, ...extra }]
    });
    if (!result?.result?.ok) throw Error(result?.result?.error || "Вкладка YouTube закрылась.");
    return result.result.value;
  }

  async function watchPage(request) {
    const { id, action } = request;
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
      if (!rows().length) {
        const expand = document.querySelector("ytd-watch-metadata #description-inline-expander #expand, ytd-watch-metadata tp-yt-paper-button#expand, ytd-text-inline-expander #expand");
        if (shown(expand)) expand.click();
        const button = await waitFor(() => [...document.querySelectorAll("button,[role=button]")].find(el =>
          shown(el) && (/^(show transcript|показать (?:текст видео|расшифровку(?: видео)?|транскрипт))$/i
            .test((el.getAttribute("aria-label") || el.textContent || "").trim())
            || el.closest("ytd-video-description-transcript-section-renderer,yt-video-description-transcript-section-view-model"))
        ), 10000);
        if (!button) return null;
        button.click();
      }
      first = await waitFor(() => rows()[0], 15000);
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
        const captions = (tracks || []).filter(track => typeof track.baseUrl === "string")
          .sort((a, b) => Number(a.kind === "asr") - Number(b.kind === "asr")).slice(0, 2).map(track => track.baseUrl);
        return { ok: true, value: { title: info.title || document.title, isPrivate: info.isPrivate === true,
          duration: Number(info.lengthSeconds) || null, captions } };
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

  return { videoId, url, inPage, readCaptions };
})();
