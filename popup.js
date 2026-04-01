const statusEl = document.getElementById("status");
const tokenInput = document.getElementById("token");

function setStatus(msg) {
  statusEl.textContent = msg;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function loadSavedToken() {
  const { extensionToken } = await chrome.storage.local.get(["extensionToken"]);
  if (tokenInput && extensionToken) {
    tokenInput.value = extensionToken;
  }
}

document.getElementById("saveToken")?.addEventListener("click", async () => {
  const token = tokenInput?.value?.trim();
  if (!token) return setStatus("Enter a token first.");

  chrome.runtime.sendMessage({ type: "SET_EXTENSION_TOKEN", token }, (res) => {
    if (chrome.runtime.lastError) {
      return setStatus(chrome.runtime.lastError.message);
    }
    setStatus(res?.ok ? "Token saved ✅" : `Error: ${res?.error}`);
  });
});

document.getElementById("start").addEventListener("click", async () => {
  const tab = await getActiveTab();
  if (!tab?.id) return setStatus("No active tab found.");

  chrome.runtime.sendMessage({ type: "START_CAPTURE", tabId: tab.id }, (res) => {
    if (chrome.runtime.lastError) {
      return setStatus(chrome.runtime.lastError.message);
    }
    setStatus(res?.ok ? "Manual sync started ✅" : `Error: ${res?.error}`);
  });
});

document.getElementById("stop").addEventListener("click", async () => {
  const tab = await getActiveTab();
  if (!tab?.id) return setStatus("No active tab found.");

  chrome.runtime.sendMessage({ type: "STOP_CAPTURE", tabId: tab.id }, (res) => {
    if (chrome.runtime.lastError) {
      return setStatus(chrome.runtime.lastError.message);
    }
    setStatus(res?.ok ? "Stopped capture." : `Error: ${res?.error}`);
  });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "CAPTURE_STATUS") {
    setStatus(msg.payload);
  }

  if (msg.type === "CAPTURE_RESULT") {
    setStatus("Import complete ✅");
  }
});

loadSavedToken();