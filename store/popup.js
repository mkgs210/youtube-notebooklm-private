const source = document.querySelector("#source");
const book = document.querySelector("#book");
const submit = document.querySelector("button");
const statusLine = document.querySelector("output");

chrome.tabs.query({active:true, currentWindow:true}).then(([tab]) => {
  if (!source.value && /^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(tab?.url)) source.value = tab.url;
});

document.querySelector("form").onsubmit = async event => {
  event.preventDefault();
  submit.disabled = true;
  statusLine.textContent = "Читаю субтитры. Оставьте видео открытым…";
  try {
    let notebookID = "";
    if (book.value) {
      const url = new URL(book.value);
      notebookID = url.pathname.match(/^\/notebook\/([a-f0-9-]+)\/?$/i)?.[1];
      if (!notebookID || !["https://notebook.google.com","https://notebooklm.google.com"].includes(url.origin)
          || !["0", null].includes(url.searchParams.get("authuser"))) {
        throw Error("Укажите ссылку на блокнот основного аккаунта.");
      }
    }
    const result = await chrome.runtime.sendMessage({
      type:"import", urls:[source.value], currentURL:source.value, notebookID, title:"Лекции YouTube"
    });
    if (result.err) throw Error(result.err);
    statusLine.textContent = "Текст отправлен. Открыл блокнот.";
  } catch (e) { statusLine.textContent = e.message; }
  finally { submit.disabled = false; }
};
