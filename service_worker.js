const DEBUGGER_VERSION = "1.3";

const attachedTabs = new Map();
const pendingRequests = new Map();
const capturedClasses = new Map();
let discoveredClassIds = new Set();
let focusInfoLoaded = false;

/* ---------- DEBUGGER UTILS ---------- */

function dbgTarget(tabId) {
  return { tabId };
}

async function attach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach(dbgTarget(tabId), DEBUGGER_VERSION, () => {
      if (chrome.runtime.lastError) {
        return reject(new Error(chrome.runtime.lastError.message));
      }
      resolve();
    });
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

/* ---------- EXTRACTION ---------- */

function extractAssignmentGrades(data) {
  const student = data.students?.[0];
  const studentId = student?.id;

  const assignments = (data.assignments || [])
    .filter(a => !studentId || a.studentId === studentId)
    .map(a => {
      const pointsPossible = Number(a.pointsPossible);
      const score = Number(a.score);

      const pct =
        Number.isFinite(pointsPossible) &&
        Number.isFinite(score) &&
        pointsPossible !== 0
          ? (score / pointsPossible) * 100
          : null;

      return {
        assignmentId: a.resultID,
        title: a.title || a.measure || a.category,
        dueDate: a.dueDate,
        category: a.category,
        measureTypeId: a.measureTypeId,
        pointsEarned: a.score,
        pointsPossible: a.pointsPossible,
        percentage: pct !== null ? Math.round(pct * 100) / 100 : null,
        isMissing: !!a.isGradeBookMissingMark,
        isExcused: !!a.excused
      };
    });

  return {
    classId: data.classId,
    className: data.className,
    gradingPeriod: data.GradingPeriodName,
    assignments
  };
}

/* ---------- MESSAGE LISTENER ---------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === "START_CAPTURE") {
      const tabId = msg.tabId;

      await attach(tabId);
      attachedTabs.set(tabId, { attached: true });

      await sendDbg(tabId, "Network.enable");
      await sendDbg(tabId, "Page.enable");

      capturedClasses.clear();
      discoveredClassIds.clear();
      focusInfoLoaded = false;

      await sendDbg(tabId, "Page.reload", { ignoreCache: true });

      sendResponse({ ok: true });
    }
  })();

  return true;
});

/* ---------- DEBUGGER EVENTS ---------- */

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const tabId = source?.tabId;
  if (!tabId || !attachedTabs.get(tabId)?.attached) return;

  try {
    if (
      method === "Network.responseReceived" &&
      (params.type === "XHR" || params.type === "Fetch")
    ) {
      const { response, requestId } = params;
      const url = response?.url || "";
      const mime = (response?.mimeType || "").toLowerCase();

      if (!mime.includes("application/json")) return;

      if (
        url.includes("GradebookFocusClassInfo") ||
        url.includes("genericdata.classdata-GetClassData")
      ) {
        pendingRequests.set(requestId, { tabId, url });
      }
    }

    if (method === "Network.loadingFinished") {
      const requestId = params.requestId;
      if (!pendingRequests.has(requestId)) return;

      const { tabId, url } = pendingRequests.get(requestId);
      pendingRequests.delete(requestId);

      const bodyObj = await sendDbg(tabId, "Network.getResponseBody", { requestId });
      if (!bodyObj?.body) return;

      const raw = bodyObj.base64Encoded ? atob(bodyObj.body) : bodyObj.body;

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }

      const actual = parsed.d || parsed;

      /* STEP 1: Capture full class list */
      if (url.includes("GradebookFocusClassInfo") && !focusInfoLoaded) {

        focusInfoLoaded = true;

        const focusData = actual.Data;

        if (focusData?.Classes?.length) {
          focusData.Classes.forEach(c => {
            if (c.ID) {
              discoveredClassIds.add(c.ID);   // ← FIXED HERE
            }
          });
        }

        console.log("Discovered class IDs:", discoveredClassIds.size);

        /* STEP 2: Trigger each class load */
        for (const id of discoveredClassIds) {
          await sendDbg(tabId, "Runtime.evaluate", {
  expression: `
    (function() {
      const classes = window.ko?.dataFor(document.body)?.Data?.Classes 
        || window.PXP?.Gradebook?.Data?.Classes 
        || [];

      if (!classes.length) {
        console.log("No classes found in runtime.");
        return;
      }

      let i = 0;

      function loadNext() {
        if (i >= classes.length) return;

        const c = classes[i++];
        
        if (window.self && typeof self.LoadControl === "function") {
          self.LoadControl(c.ClassDetailControl, { classId: c.ID });
        }

        setTimeout(loadNext, 1200);
      }

      loadNext();
    })();
  `
});

          await new Promise(r => setTimeout(r, 700));
        }
      }

      /* STEP 3: Capture each class payload */
      if (url.includes("genericdata.classdata-GetClassData")) {
        if (!actual.classId) return;

        if (!capturedClasses.has(actual.classId)) {
          capturedClasses.set(actual.classId, extractAssignmentGrades(actual));
          console.log("Captured class:", actual.className);
        }

        /* STEP 4: When done, send merged result */

        console.log(
  "Progress:",
  "discovered =", discoveredClassIds.size,
  "captured =", capturedClasses.size
);
        if (
          discoveredClassIds.size > 0 &&
          capturedClasses.size === discoveredClassIds.size
        ) {
          const merged = {
            classes: Array.from(capturedClasses.values())
          };

          console.log("🚀 Sending to Gradeify:", merged);

          await fetch("https://gradeify.org/api/import/gradebook", {
            method: "POST",
            credentials: "include",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify(merged)
          });

          console.log("✅ Sent gradebook to Gradeify backend");

          console.log("✅ All classes captured:", capturedClasses.size);
        }
      }
    }
  } catch (e) {
    console.warn("Debugger error:", e.message);
  }
});

console.log("SW loaded ✅");