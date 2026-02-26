const statusEl = document.getElementById("status");

function setStatus(msg) {
  statusEl.textContent = msg;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

document.getElementById("start").addEventListener("click", async () => {
  const tab = await getActiveTab();
  if (!tab?.id) return setStatus("No active tab found.");

  chrome.runtime.sendMessage({ type: "START_CAPTURE", tabId: tab.id }, (res) => {
    if (chrome.runtime.lastError) return setStatus(chrome.runtime.lastError.message);
    setStatus(res?.ok ? "Capturing… go to Gradebook / refresh if needed." : `Error: ${res?.error}`);
  });
});

document.getElementById("stop").addEventListener("click", async () => {
  const tab = await getActiveTab();
  if (!tab?.id) return setStatus("No active tab found.");

  chrome.runtime.sendMessage({ type: "STOP_CAPTURE", tabId: tab.id }, (res) => {
    if (chrome.runtime.lastError) return setStatus(chrome.runtime.lastError.message);
    setStatus(res?.ok ? "Stopped capture." : `Error: ${res?.error}`);
  });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "CAPTURE_RESULT") {
    setStatus("Captured gradebook JSON ✅\n\n" + JSON.stringify(msg.payload.summary, null, 2));
  }
  if (msg.type === "CAPTURE_STATUS") {
    setStatus(msg.payload);
  }
});
