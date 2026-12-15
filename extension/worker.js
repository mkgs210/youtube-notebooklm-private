importScripts("youtube.js", "notebook.js", "import.js");

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL("popup.html") || msg.type !== "import") return;
  if (!YTLMPrivate.accepts(msg) || (msg.notebookID && !YTLMNotebook.uuid.test(msg.notebookID))) {
    respond({err: "Проверьте ссылку на YouTube и адрес блокнота."});
    return;
  }
  YTLMPrivate.begin(msg).then(respond, e => respond({err: e.message}));
  return true;
});
