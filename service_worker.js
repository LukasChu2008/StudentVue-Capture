const DEBUGGER_VERSION = "1.3";
const BSD_HOST = "wa-bsd405-psv.edupoint.com";
const IMPORT_URL = "https://gradeify25.onrender.com/api/import/studentvue";
const REQUIRED_CLASS_COUNT = 7;
const QUIET_MS = 7000;
const FINALIZE_CHECK_MS = 2500;

const sessions = new Map();

function createSession(tabId) {
  return {
    tabId,
    attached: false,
    pendingRequests: new Map(),
    capturedClasses: new Map(),
    discoveredClassIds: new Set(),
    attemptedClassIds: new Set(),
    successfulClickIds: new Set(),
    clickPassDone: false,
    importSent: false,
    finalizeTimer: null,
    lastActivityAt: Date.now()
  };
}

function resetSession(tabId) {
  const old = sessions.get(tabId);
  if (old?.finalizeTimer) clearTimeout(old.finalizeTimer);
  const fresh = createSession(tabId);
  sessions.set(tabId, fresh);
  return fresh;
}

function deleteSession(tabId) {
  const session = sessions.get(tabId);
  if (session?.finalizeTimer) clearTimeout(session.finalizeTimer);
  sessions.delete(tabId);
}

function touchSession(tabId) {
  const session = sessions.get(tabId);
  if (!session) return;
  session.lastActivityAt = Date.now();
  scheduleFinalize(tabId);
}

function sendStatus(message) {
  chrome.runtime.sendMessage(
    { type: "CAPTURE_STATUS", payload: message },
    () => void chrome.runtime.lastError
  );
}

function sendResult(payload = {}) {
  chrome.runtime.sendMessage(
    { type: "CAPTURE_RESULT", payload },
    () => void chrome.runtime.lastError
  );
}

function dbgTarget(tabId) {
  return { tabId };
}

function isBSDUrl(url = "") {
  try {
    return new URL(url).hostname === BSD_HOST;
  } catch {
    return false;
  }
}

function looksLikeBSDStudentVUE(url = "") {
  return (
    isBSDUrl(url) &&
    (
      url.includes("PXP2_Gradebook") ||
      url.includes("Gradebook") ||
      url.includes("PXPTemplates") ||
      url.includes("IAPlugins") ||
      url.includes("PXP2_Login")
    )
  );
}

function shouldTrackUrl(url = "") {
  return (
    isBSDUrl(url) &&
    (
      url.includes("GradebookFocusClassInfo") ||
      url.includes("genericdata.classdata-GetClassData")
    )
  );
}

function asClassId(value) {
  return String(value ?? "").trim();
}

function safeJsonParse(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function decodeBody(bodyObj) {
  if (!bodyObj?.body) return null;

  if (!bodyObj.base64Encoded) return bodyObj.body;

  try {
    return decodeURIComponent(escape(atob(bodyObj.body)));
  } catch {
    try {
      return atob(bodyObj.body);
    } catch {
      return null;
    }
  }
}

function extractAssignmentGrades(data) {
  const student = data?.students?.[0];
  const studentId = student?.id;

  const assignments = (data?.assignments || [])
    .filter((a) => !studentId || a.studentId === studentId)
    .map((a) => {
      const pointsPossible = Number(a.pointsPossible);
      const score = Number(a.score);

      const pct =
        Number.isFinite(pointsPossible) &&
        Number.isFinite(score) &&
        pointsPossible !== 0
          ? Math.round((score / pointsPossible) * 10000) / 100
          : null;

      return {
        assignmentId: a.resultID || a.assignmentId || null,
        title: a.title || a.measure || a.category || "Untitled Assignment",
        dueDate: a.dueDate || null,
        category: a.category || null,
        measureTypeId: a.measureTypeId || null,
        pointsEarned: Number.isFinite(score) ? score : (a.score ?? null),
        pointsPossible: Number.isFinite(pointsPossible)
          ? pointsPossible
          : (a.pointsPossible ?? null),
        percentage: pct,
        isMissing: !!a.isGradeBookMissingMark,
        isExcused: !!a.excused
      };
    });

  return {
    classId: data?.classId || null,
    className: data?.className || "Unknown Class",
    gradingPeriod: data?.GradingPeriodName || null,
    assignments
  };
}

async function attach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach(dbgTarget(tabId), DEBUGGER_VERSION, () => {
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || "";
        if (msg.includes("Another debugger is already attached")) {
          return resolve();
        }
        return reject(new Error(msg));
      }
      resolve();
    });
  });
}

async function detach(tabId) {
  return new Promise((resolve) => {
    chrome.debugger.detach(dbgTarget(tabId), () => resolve());
  });
}

async function sendDbg(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(dbgTarget(tabId), method, params, (result) => {
      if (chrome.runtime.lastError) {
        return reject(new Error(chrome.runtime.lastError.message));
      }
      resolve(result);
    });
  });
}

function getExpectedCount(session) {
  return Math.max(
    REQUIRED_CLASS_COUNT,
    session.discoveredClassIds.size,
    session.attemptedClassIds.size,
    session.successfulClickIds.size
  );
}

function injectedBSDClassPass() {
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normalizeText(s) {
    return (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function getRuntimeClasses() {
    return (
      window.ko?.dataFor(document.body)?.Data?.Classes ||
      window.PXP?.Gradebook?.Data?.Classes ||
      []
    );
  }

  function getFocusedClassId() {
    return String(
      window.PXP?.Gradebook?.Data?.FocusClassID ||
        window.PXP?.Gradebook?.FocusClassID ||
        window.ko?.dataFor(document.body)?.Data?.FocusClassID ||
        ""
    );
  }

  function getClassName(cls) {
    return cls?.Description || cls?.ClassName || "Unknown Class";
  }

  function realClick(el) {
    try {
      el.scrollIntoView({ block: "center", behavior: "auto" });
    } catch {}

    ["pointerdown", "mousedown", "mouseup", "click"].forEach((type) => {
      try {
        el.dispatchEvent(
          new MouseEvent(type, {
            view: window,
            bubbles: true,
            cancelable: true
          })
        );
      } catch {}
    });
  }

  function findClickableForClass(cls) {
    const classId = String(cls?.ID || "");
    const className = normalizeText(getClassName(cls));

    const exactSelectors = [
      `[data-class-id="${classId}"]`,
      `[id*="${classId}"]`,
      `[onclick*="${classId}"]`,
      `[href*="${classId}"]`
    ];

    for (const selector of exactSelectors) {
      try {
        const el = document.querySelector(selector);
        if (el) return el;
      } catch {}
    }

    const candidates = Array.from(
      document.querySelectorAll("a, button, li, [role='button'], [tabindex]")
    );

    for (const el of candidates) {
      const text = normalizeText(el.textContent || "");
      if (className && text === className) return el;
    }

    for (const el of candidates) {
      const text = normalizeText(el.textContent || "");
      if (className && text.includes(className)) return el;
    }

    return null;
  }

  async function waitForClassesToExist(timeoutMs = 15000, intervalMs = 500) {
    const started = Date.now();

    while (Date.now() - started < timeoutMs) {
      const classes = getRuntimeClasses();
      if (Array.isArray(classes) && classes.length > 0) {
        return classes;
      }
      await sleep(intervalMs);
    }

    return [];
  }

  async function waitForFocusClass(classId, timeoutMs = 7000, intervalMs = 250) {
    const wanted = String(classId || "");
    const started = Date.now();

    while (Date.now() - started < timeoutMs) {
      const current = getFocusedClassId();
      if (current === wanted) return true;
      await sleep(intervalMs);
    }

    return false;
  }

  async function openClass(cls) {
    const classId = String(cls?.ID || "");
    const className = getClassName(cls);

    if (!classId) return false;

    try {
      const before = getFocusedClassId();

      if (before === classId) {
        await sleep(2000);
        return true;
      }

      if (window.PXP?.Gradebook?.SetFocusClass) {
        try {
          window.PXP.Gradebook.SetFocusClass(classId);
          const ok = await waitForFocusClass(classId, 7000, 250);
          if (ok) {
            await sleep(3000);
            return true;
          }
        } catch {}
      }

      if (
        window.self &&
        typeof window.self.LoadControl === "function" &&
        cls?.ClassDetailControl
      ) {
        try {
          window.self.LoadControl(cls.ClassDetailControl, { classId });
          const ok = await waitForFocusClass(classId, 7000, 250);
          if (ok) {
            await sleep(3000);
            return true;
          }
        } catch {}
      }

      for (let attempt = 1; attempt <= 3; attempt++) {
        const el = findClickableForClass(cls);
        if (el) {
          try {
            realClick(el);
            const ok = await waitForFocusClass(classId, 7000, 250);
            if (ok) {
              await sleep(3000);
              return true;
            }
          } catch {}
        }

        await sleep(1500);
      }
    } catch {}

    return false;
  }

  return (async () => {
    const classes = await waitForClassesToExist(15000, 500);

    if (!classes.length) {
      return {
        ok: false,
        error: "No runtime classes found.",
        runtimeCount: 0,
        attemptedIds: [],
        successfulIds: []
      };
    }

    const attemptedIds = [];
    const successfulIds = [];

    for (const cls of classes) {
      const id = String(cls?.ID || "");
      if (id) attemptedIds.push(id);

      const ok = await openClass(cls);
      if (ok && id) successfulIds.push(id);

      await sleep(3500);
    }

    return {
      ok: true,
      runtimeCount: classes.length,
      attemptedIds,
      successfulIds
    };
  })();
}

async function runBSDClassPass(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: injectedBSDClassPass
  });

  return results?.[0]?.result || null;
}

async function finalizeImport(tabId, reason = "quiet-period") {
  const session = sessions.get(tabId);
  if (!session || session.importSent) return;
  if (session.capturedClasses.size === 0) return;

  if (!session.clickPassDone) {
    sendStatus("Waiting for class pass to finish...");
    scheduleFinalize(tabId);
    return;
  }

  const expected = getExpectedCount(session);
  const captured = session.capturedClasses.size;

  if (captured < REQUIRED_CLASS_COUNT) {
    sendStatus(`Waiting for all 7 BSD classes... ${captured}/7 captured`);
    scheduleFinalize(tabId);
    return;
  }

  if (captured < expected) {
    sendStatus(`Waiting for more BSD classes... ${captured}/${expected} captured`);
    scheduleFinalize(tabId);
    return;
  }

  session.importSent = true;

  const payload = {
    source: "studentvue-extension-bsd",
    district: "Bellevue School District",
    reason,
    classes: Array.from(session.capturedClasses.values())
  };

  sendStatus(`Sending ${captured} class(es) to Gradeify...`);

  try {
    const { extensionToken } = await chrome.storage.local.get(["extensionToken"]);

    const headers = {
      "Content-Type": "application/json"
    };

    if (extensionToken) {
      headers.Authorization = `Bearer ${extensionToken}`;
    }

    const resp = await fetch(IMPORT_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });

    if (!resp.ok) {
      sendStatus(`Import failed (${resp.status}).`);
      session.importSent = false;
      scheduleFinalize(tabId);
      return;
    }

    sendStatus("Import complete ✅");
    sendResult({
      summary: {
        classCount: session.capturedClasses.size,
        discoveredCount: session.discoveredClassIds.size,
        attemptedCount: session.attemptedClassIds.size,
        successfulClickCount: session.successfulClickIds.size,
        reason
      }
    });
  } catch (err) {
    sendStatus(`Import failed: ${err.message}`);
    session.importSent = false;
    scheduleFinalize(tabId);
  }
}

function scheduleFinalize(tabId) {
  const session = sessions.get(tabId);
  if (!session || session.importSent) return;

  if (session.finalizeTimer) clearTimeout(session.finalizeTimer);

  session.finalizeTimer = setTimeout(async () => {
    const latest = sessions.get(tabId);
    if (!latest || latest.importSent) return;

    const msSinceActivity = Date.now() - latest.lastActivityAt;
    if (msSinceActivity >= QUIET_MS) {
      await finalizeImport(tabId, "quiet-period");
    } else {
      scheduleFinalize(tabId);
    }
  }, FINALIZE_CHECK_MS);
}

async function startCapture(tabId) {
  const session = resetSession(tabId);

  await attach(tabId);
  session.attached = true;

  await sendDbg(tabId, "Network.enable");
  await sendDbg(tabId, "Page.enable");

  sendStatus("Capture started...");
  touchSession(tabId);

  try {
    await sendDbg(tabId, "Page.reload", { ignoreCache: true });
  } catch {}

  setTimeout(async () => {
    try {
      const result = await runBSDClassPass(tabId);
      const liveSession = sessions.get(tabId);
      if (!liveSession) return;

      if (!result?.ok) {
        sendStatus(result?.error || "Could not run BSD class pass.");
        liveSession.clickPassDone = true;
        touchSession(tabId);
        return;
      }

      for (const id of result.attemptedIds || []) {
        const normalized = asClassId(id);
        if (normalized) liveSession.attemptedClassIds.add(normalized);
      }

      for (const id of result.successfulIds || []) {
        const normalized = asClassId(id);
        if (normalized) liveSession.successfulClickIds.add(normalized);
      }

      liveSession.clickPassDone = true;

      sendStatus(
        `BSD class pass done... runtime ${result.runtimeCount}, attempted ${liveSession.attemptedClassIds.size}, successful ${liveSession.successfulClickIds.size}`
      );

      touchSession(tabId);
      await finalizeImport(tabId, "class-pass-complete");
    } catch (err) {
      sendStatus(`BSD class pass failed: ${err.message}`);
    }
  }, 8000);
}

async function stopCapture(tabId) {
  const session = sessions.get(tabId);
  if (session?.finalizeTimer) clearTimeout(session.finalizeTimer);

  try {
    await detach(tabId);
  } catch {}

  deleteSession(tabId);
  sendStatus("Stopped capture.");
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "START_CAPTURE") {
        const tabId = msg.tabId || sender?.tab?.id;
        if (!tabId) {
          sendResponse({ ok: false, error: "Missing tabId" });
          return;
        }

        await startCapture(tabId);
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === "STOP_CAPTURE") {
        const tabId = msg.tabId || sender?.tab?.id;
        if (!tabId) {
          sendResponse({ ok: false, error: "Missing tabId" });
          return;
        }

        await stopCapture(tabId);
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === "SET_EXTENSION_TOKEN") {
        await chrome.storage.local.set({ extensionToken: msg.token });
        sendResponse({ ok: true });
        return;
      }

      sendResponse({ ok: false, error: "Unknown message type" });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  })();

  return true;
});

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const tabId = source?.tabId;
  if (!tabId) return;

  const session = sessions.get(tabId);
  if (!session?.attached) return;

  try {
    if (
      method === "Network.responseReceived" &&
      (params.type === "XHR" || params.type === "Fetch")
    ) {
      const requestId = params.requestId;
      const url = params.response?.url || "";

      if (shouldTrackUrl(url)) {
        const reqKey = `${tabId}:${requestId}`;
        session.pendingRequests.set(reqKey, { requestId, url });
        touchSession(tabId);
      }
    }

    if (method === "Network.loadingFinished") {
      const requestId = params.requestId;
      const reqKey = `${tabId}:${requestId}`;
      const tracked = session.pendingRequests.get(reqKey);

      if (!tracked) return;
      session.pendingRequests.delete(reqKey);

      let bodyObj;
      try {
        bodyObj = await sendDbg(tabId, "Network.getResponseBody", { requestId });
      } catch {
        return;
      }

      const raw = decodeBody(bodyObj);
      if (!raw) return;

      const parsed = safeJsonParse(raw);
      if (!parsed) return;

      const actual = parsed.d || parsed;
      const url = tracked.url;

      if (url.includes("GradebookFocusClassInfo")) {
        const classes = actual?.Data?.Classes || [];
        for (const c of classes) {
          const id = asClassId(c?.ID);
          if (id) session.discoveredClassIds.add(id);
        }

        sendStatus(`BSD discovered ${session.discoveredClassIds.size} classes...`);
        touchSession(tabId);
      }

      if (url.includes("genericdata.classdata-GetClassData")) {
        const classId = asClassId(actual?.classId);
        if (!classId) return;

        session.capturedClasses.set(classId, extractAssignmentGrades(actual));

        sendStatus(
          `Captured ${session.capturedClasses.size}/${Math.max(REQUIRED_CLASS_COUNT, getExpectedCount(session))} classes...`
        );

        touchSession(tabId);

        if (
          session.clickPassDone &&
          session.capturedClasses.size >= REQUIRED_CLASS_COUNT &&
          session.capturedClasses.size >= getExpectedCount(session)
        ) {
          await finalizeImport(tabId, "all-classes-captured");
        }
      }
    }
  } catch {}
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab?.url) return;
  if (!looksLikeBSDStudentVUE(tab.url)) return;
});

chrome.debugger.onDetach.addListener((source) => {
  const tabId = source?.tabId;
  if (!tabId) return;

  const session = sessions.get(tabId);
  if (session) session.attached = false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  deleteSession(tabId);
});

console.log("BSD service worker loaded ✅");