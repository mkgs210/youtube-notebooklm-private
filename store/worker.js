importScripts("youtube.js", "notebook.js");
async function send(msg) {
  const [tab] = await chrome.tabs.query({active:true, lastFocusedWindow:true});
  const yt = YTLMYouTube;
  const nlm = YTLMNotebook;
  const id = yt.videoId(tab?.url);
  if (!id || id !== yt.videoId(msg.currentURL) || new URL(tab.url).pathname !== "/watch")
    throw Error("Откройте видео на www.youtube.com/watch и нажмите на расширение.");
  if (msg.notebookID && !nlm.uuid.test(msg.notebookID)) throw Error("Проверьте адрес блокнота.");
  const info = await yt.inPage(tab.id, id, "info");
  const text = await yt.readCaptions(info.captions, tab.id, id) || await yt.inPage(tab.id, id, "transcript");
  if (!text?.trim()) throw Error("У видео нет доступной расшифровки.");
  const session = await nlm.authenticate();
  const book = msg.notebookID || await nlm.create(session, info.title);
  if (!nlm.uuid.test(book)) throw Error("Не удалось создать блокнот.");
  await nlm.addText(session, book, info.title, [info.title,yt.url(id),text].join("\n\n"));
  await chrome.tabs.create({url:nlm.notebookURL(book,session.account)});
  return {ok:true};
}
chrome.runtime.onMessage.addListener((msg,sender,respond)=>{
  if (sender.url !== chrome.runtime.getURL("popup.html") || msg.type !== "import") return;
  send(msg).then(respond, e=>respond({err:e.message}));
  return true;
});
