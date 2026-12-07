(() => {
  const statusBanner = document.getElementById("status-banner");
  const magicLinkCard = document.getElementById("magic-link-card");
  const unauthCard = document.getElementById("unauth-card");
  const appShell = document.getElementById("app-shell");
  const chatCard = document.getElementById("chat-card");
  const settingsCard = document.getElementById("settings-card");
  const tabChat = document.getElementById("tab-chat");
  const tabSettings = document.getElementById("tab-settings");

  const chatMessagesEl = document.getElementById("chat-messages");
  const floatingDateEl = document.getElementById("floating-date");
  const pendingActionsEl = document.getElementById("pending-actions");
  const chatForm = document.getElementById("chat-form");
  const chatInput = document.getElementById("chat-input");
  const gsiBtnEl = document.getElementById("gsi-btn");

  const verifyBtn = document.getElementById("verify-token-btn");
  const logoutBtn = document.getElementById("logout-btn");
  const logoutAllBtn = document.getElementById("logout-all-btn");
  const enablePushBtn = document.getElementById("enable-push-btn");
  const disconnectBtn = document.getElementById("disconnect-google-btn");
  const reduceBtn = document.getElementById("reduce-google-btn");
  const connectBtn = document.getElementById("connect-google-btn");
  const prefsForm = document.getElementById("preferences-form");

  const userNameEl = document.getElementById("user-name");
  const pageTitleEl = document.getElementById("page-title");
  const userPhoneEl = document.getElementById("user-phone");
  const oauthStatusEl = document.getElementById("oauth-status");

  const levelGmail = document.getElementById("level-gmail");
  const levelCalendar = document.getElementById("level-calendar");
  const levelTasks = document.getElementById("level-tasks");
  const grantedGmailEl = document.getElementById("granted-gmail");
  const grantedCalEl = document.getElementById("granted-calendar");
  const grantedTasksEl = document.getElementById("granted-tasks");
  const upgradeCalLink = document.getElementById("upgrade-cal-link");
  const upgradeTasksLink = document.getElementById("upgrade-tasks-link");
  const toggleFamily = document.getElementById("toggle-family");
  const prefsFeedbackEl = document.getElementById("prefs-feedback");

  let pendingToken = "";
  let isGoogleConnected = false;
  let pollTimer = null;
  let scrollFadeTimer = null;
  let prefsFeedbackTimer = null;
  let lastRenderedDateKey = "";

  function showPrefsFeedback(message, isError) {
    prefsFeedbackEl.textContent = message;
    prefsFeedbackEl.className = `prefs-feedback visible ${isError ? "err" : "ok"}`;
    if (prefsFeedbackTimer) clearTimeout(prefsFeedbackTimer);
    prefsFeedbackTimer = setTimeout(() => {
      prefsFeedbackEl.classList.remove("visible");
    }, 2000);
  }

  function toDateKey(tsMs) {
    const d = new Date(tsMs || Date.now());
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  }

  function formatDateLabel(tsMs) {
    const now = new Date();
    const target = new Date(tsMs || Date.now());
    const todayKey = toDateKey(now.getTime());
    const yestKey = toDateKey(now.getTime() - 86400000);
    const key = toDateKey(target.getTime());
    if (key === todayKey) return "היום";
    if (key === yestKey) return "אתמול";
    return target.toLocaleDateString("he-IL", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
  }

  function formatTimeLabel(tsMs) {
    return new Date(tsMs || Date.now()).toLocaleTimeString("he-IL", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  function renderSafeFormattedText(container, text) {
    const parts = (text || "").split(/(\*\*[^*\n]+\*\*)/g);
    for (const part of parts) {
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
        const strong = document.createElement("strong");
        strong.textContent = part.slice(2, -2);
        container.appendChild(strong);
      } else if (part) {
        container.appendChild(document.createTextNode(part));
      }
    }
  }

  function appendBubble(role, content, timestampMs) {
    const ts = timestampMs || Date.now();
    const dateKey = toDateKey(ts);
    const dateLabel = formatDateLabel(ts);
    if (dateKey !== lastRenderedDateKey) {
      lastRenderedDateKey = dateKey;
      const sep = document.createElement("div");
      sep.className = "date-separator";
      sep.dataset.dateLabel = dateLabel;
      const pill = document.createElement("span");
      pill.textContent = dateLabel;
      sep.appendChild(pill);
      chatMessagesEl.appendChild(sep);
    }

    const bubble = document.createElement("div");
    bubble.className = `msg-bubble ${role === "user" ? "user" : "model"}`;
    bubble.dataset.dateLabel = dateLabel;

    // Strict DOM-node rendering (no innerHTML) to prevent XSS
    const textEl = document.createElement("div");
    renderSafeFormattedText(textEl, content || "");
    bubble.appendChild(textEl);

    const timeEl = document.createElement("span");
    timeEl.className = "msg-time";
    timeEl.textContent = formatTimeLabel(ts);
    bubble.appendChild(timeEl);

    chatMessagesEl.appendChild(bubble);
    chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  }

  function showBanner(message, isError) {
    statusBanner.textContent = message;
    statusBanner.className = `banner ${isError ? "err" : "ok"}`;
  }

  function extractHashToken() {
    const hash = window.location.hash || "";
    const match = hash.match(/token=([^&]+)/);
    if (match && match[1]) {
      pendingToken = decodeURIComponent(match[1]);
      history.replaceState(null, "", window.location.pathname);
    }
  }

  function renderMessages(messages) {
    chatMessagesEl.textContent = "";
    lastRenderedDateKey = "";
    for (const msg of messages) {
      appendBubble(msg.role, msg.content, msg.timestampMs);
    }
  }

  chatMessagesEl.addEventListener("scroll", () => {
    const containerTop = chatMessagesEl.getBoundingClientRect().top;
    const bubbles = chatMessagesEl.querySelectorAll(".msg-bubble");
    let activeLabel = "";
    for (const b of bubbles) {
      const rect = b.getBoundingClientRect();
      if (rect.bottom >= containerTop + 8) {
        activeLabel = b.dataset.dateLabel || "";
        break;
      }
    }
    if (activeLabel) {
      floatingDateEl.textContent = activeLabel;
      floatingDateEl.classList.add("visible");
      if (scrollFadeTimer) clearTimeout(scrollFadeTimer);
      scrollFadeTimer = setTimeout(() => {
        floatingDateEl.classList.remove("visible");
      }, 1200);
    }
  });

  function formatIstDateTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso || "");
    const dateStr = d.toLocaleDateString("he-IL", {
      timeZone: "Asia/Jerusalem",
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    const timeStr = d.toLocaleTimeString("he-IL", {
      timeZone: "Asia/Jerusalem",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    return {dateStr, timeStr};
  }

  function formatActionDetails(act) {
    const p = act.payload || {};
    const lines = [];
    if (p.title) lines.push(`כותרת: ${p.title}`);
    if (p.startIso && p.endIso) {
      const s = formatIstDateTime(p.startIso);
      const e = formatIstDateTime(p.endIso);
      lines.push(`תאריך: ${s.dateStr}`);
      lines.push(`שעה: ${s.timeStr} – ${e.timeStr} (שעון ישראל)`);
    } else if (p.startIso) {
      const s = formatIstDateTime(p.startIso);
      lines.push(`התחלה: ${s.dateStr}, ${s.timeStr}`);
    } else if (p.endIso) {
      const e = formatIstDateTime(p.endIso);
      lines.push(`סיום: ${e.dateStr}, ${e.timeStr}`);
    }
    if (p.dueIso) {
      const due = formatIstDateTime(p.dueIso);
      lines.push(`תאריך יעד: ${due.dateStr}, ${due.timeStr}`);
    }
    if (p.location) lines.push(`מיקום: ${p.location}`);
    if (p.notes) lines.push(`הערות: ${p.notes}`);
    return lines.join("\n");
  }

  function renderPendingActions(actions) {
    pendingActionsEl.textContent = "";
    for (const act of actions || []) {
      const card = document.createElement("div");
      card.className = "action-card";

      const title = document.createElement("div");
      title.className = "action-card-title";
      const labels = {
        create_task: "אישור יצירת משימה",
        complete_task: "אישור סיום משימה",
        create_event: "אישור יצירת אירוע ביומן",
        update_event: "אישור עדכון אירוע ביומן",
      };
      title.textContent = labels[act.toolName] || "אישור פעולה";
      card.appendChild(title);

      const details = document.createElement("div");
      details.className = "action-card-details";
      details.textContent = formatActionDetails(act);
      card.appendChild(details);

      const btns = document.createElement("div");
      btns.className = "action-card-btns";

      const approveBtn = document.createElement("button");
      approveBtn.type = "button";
      approveBtn.className = "btn primary";
      approveBtn.textContent = "אשר ובצע";
      approveBtn.addEventListener("click", async () => {
        approveBtn.disabled = true;
        const r = await fetch(
          `/assistant/api/actions/${encodeURIComponent(act.actionId)}/approve`,
          {method: "POST", credentials: "same-origin"}
        );
        if (r.ok) {
          showBanner("הפעולה בוצעה בהצלחה.", false);
        } else {
          showBanner("אישור הפעולה נכשל.", true);
        }
        await loadChatHistory();
      });

      const rejectBtn = document.createElement("button");
      rejectBtn.type = "button";
      rejectBtn.className = "btn ghost";
      rejectBtn.textContent = "דחה";
      rejectBtn.addEventListener("click", async () => {
        await fetch(
          `/assistant/api/actions/${encodeURIComponent(act.actionId)}/reject`,
          {method: "POST", credentials: "same-origin"}
        );
        await loadChatHistory();
      });

      btns.appendChild(approveBtn);
      btns.appendChild(rejectBtn);
      card.appendChild(btns);
      pendingActionsEl.appendChild(card);
    }
  }

  function startReplyPolling(expectedMinLen) {
    if (pollTimer) clearInterval(pollTimer);
    let attempts = 0;
    pollTimer = setInterval(async () => {
      attempts++;
      const r = await fetch("/assistant/api/chat", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (r.ok) {
        const d = await r.json();
        const msgs = d.messages || [];
        const last = msgs[msgs.length - 1];
        if (msgs.length >= expectedMinLen && last && last.role === "model") {
          renderMessages(msgs);
          renderPendingActions(d.pendingActions || []);
          clearInterval(pollTimer);
          pollTimer = null;
          return;
        }
      }
      if (attempts >= 60) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }, 2000);
  }

  async function loadChatHistory() {
    const res = await fetch("/assistant/api/chat", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (res.ok) {
      const data = await res.json();
      const msgs = data.messages || [];
      renderMessages(msgs);
      renderPendingActions(data.pendingActions || []);
      const last = msgs[msgs.length - 1];
      if (last && last.role === "user") {
        startReplyPolling(msgs.length + 1);
      }
    }
  }

  async function initGoogleSignIn() {
    if (!gsiBtnEl || !window.google?.accounts?.id) return;
    const res = await fetch("/assistant/api/auth/config");
    if (!res.ok) return;
    const cfg = await res.json();
    if (!cfg.googleClientId) return;
    window.google.accounts.id.initialize({
      client_id: cfg.googleClientId,
      callback: async (resp) => {
        const r = await fetch("/assistant/auth/google", {
          method: "POST",
          credentials: "same-origin",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({idToken: resp.credential}),
        });
        if (r.ok) {
          await loadPreferences();
        } else {
          showBanner("המייל שלך אינו מאושר מראש במערכת.", true);
        }
      },
    });
    window.google.accounts.id.renderButton(gsiBtnEl, {
      theme: "outline",
      size: "large",
      text: "signin_with",
    });
  }

  async function loadPreferences() {
    const res = await fetch("/assistant/api/preferences", {
      credentials: "same-origin",
    });

    if (res.status === 401) {
      appShell.classList.add("hidden");
      if (pendingToken) {
        magicLinkCard.classList.remove("hidden");
      } else {
        unauthCard.classList.remove("hidden");
        initGoogleSignIn();
      }
      return;
    }

    if (!res.ok) {
      showBanner("שגיאה בטעינת ההגדרות.", true);
      return;
    }

    const data = await res.json();
    magicLinkCard.classList.add("hidden");
    unauthCard.classList.add("hidden");
    appShell.classList.remove("hidden");

    userNameEl.textContent = data.displayName || "";
    if (data.displayName) {
      const personalized = `העוזר האישי של ${data.displayName}`;
      if (pageTitleEl) pageTitleEl.textContent = personalized;
      document.title = personalized;
    }
    userPhoneEl.textContent = data.maskedPhone ? `(${data.maskedPhone})` : "";

    const gl = data.grantedLevels || {gmail: "off", calendar: "off", tasks: "off"};
    const lvlNames = {off: "לא אושר", read: "קריאה", act: "קריאה + כתיבה"};
    grantedGmailEl.textContent = `אושר ב-Google: ${lvlNames[gl.gmail] || "לא אושר"}`;
    grantedCalEl.textContent = `אושר ב-Google: ${lvlNames[gl.calendar] || "לא אושר"}`;
    grantedTasksEl.textContent = `אושר ב-Google: ${lvlNames[gl.tasks] || "לא אושר"}`;

    isGoogleConnected = Boolean(data.googleConnected);
    if (data.googleConnected) {
      oauthStatusEl.textContent = data.needsReconnect ?
        "נדרש חיבור מחדש של חשבון Google." :
        "חשבון Google מחובר.";
      disconnectBtn.classList.remove("hidden");
      connectBtn.textContent = "חבר מחדש Google";
    } else {
      oauthStatusEl.textContent = "חשבון Google אינו מחובר.";
      disconnectBtn.classList.add("hidden");
      connectBtn.textContent = "חבר חשבון Google";
    }

    levelGmail.value = data.preferences.gmailLevel || "off";
    levelCalendar.value = data.preferences.calendarLevel || "off";
    levelTasks.value = data.preferences.tasksLevel || "off";
    toggleFamily.checked = Boolean(data.preferences.familySharedEnabled);

    upgradeCalLink.classList.toggle("hidden", gl.calendar === "act");
    upgradeTasksLink.classList.toggle("hidden", gl.tasks === "act");

    const hasExcessScope =
      (gl.calendar === "act" && levelCalendar.value !== "act") ||
      (gl.tasks === "act" && levelTasks.value !== "act");
    reduceBtn.classList.toggle("hidden", !hasExcessScope);

    await loadChatHistory();
  }

  tabChat.addEventListener("click", () => {
    tabChat.classList.add("active");
    tabSettings.classList.remove("active");
    chatCard.classList.remove("hidden");
    settingsCard.classList.add("hidden");
  });

  tabSettings.addEventListener("click", () => {
    tabSettings.classList.add("active");
    tabChat.classList.remove("active");
    settingsCard.classList.remove("hidden");
    chatCard.classList.add("hidden");
  });

  chatForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = (chatInput.value || "").trim();
    if (!text) return;

    const messageId = crypto.randomUUID();
    chatInput.value = "";
    chatInput.blur();
    const prevCount = chatMessagesEl.querySelectorAll(".msg-bubble").length;
    appendBubble("user", text, Date.now());

    const res = await fetch("/assistant/api/chat", {
      method: "POST",
      credentials: "same-origin",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({messageId, text}),
    });

    if (!res.ok) {
      showBanner("שליחת ההודעה נכשלה.", true);
      return;
    }

    startReplyPolling(prevCount + 2);
  });

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding)
      .replace(/-/g, "+")
      .replace(/_/g, "/");
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; ++i) {
      out[i] = raw.charCodeAt(i);
    }
    return out;
  }

  enablePushBtn.addEventListener("click", async () => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      showBanner("הדפדפן אינו תומך בהתראות דחיפה.", true);
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm !== "granted") {
      showBanner("הרשאת ההתראות נדחתה.", true);
      return;
    }
    const reg = await navigator.serviceWorker.register("/sw.js");
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const keyRes = await fetch("/assistant/api/push/vapid-key", {
        credentials: "same-origin",
      });
      const keyData = keyRes.ok ? await keyRes.json() : {publicKey: ""};
      if (!keyData.publicKey) {
        showBanner("מפתח VAPID ציבורי לא הוגדר בשרת.", true);
        return;
      }
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
      });
    }
    const json = sub.toJSON();
    const deviceId = localStorage.getItem("assistant_device_id") || crypto.randomUUID();
    localStorage.setItem("assistant_device_id", deviceId);

    const res = await fetch("/assistant/api/push/subscribe", {
      method: "POST",
      credentials: "same-origin",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        deviceId,
        subscription: {endpoint: json.endpoint, keys: json.keys},
      }),
    });
    if (res.ok) {
      showBanner("התראות דחיפה הופעלו למכשיר זה.", false);
    }
  });

  verifyBtn.addEventListener("click", async () => {
    if (!pendingToken) return;
    verifyBtn.disabled = true;
    const res = await fetch("/assistant/auth/verify", {
      method: "POST",
      credentials: "same-origin",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({token: pendingToken}),
    });
    pendingToken = "";
    verifyBtn.disabled = false;

    if (!res.ok) {
      magicLinkCard.classList.add("hidden");
      unauthCard.classList.remove("hidden");
      showBanner("הקישור פג תוקף או שכבר נוצל.", true);
      return;
    }
    await loadPreferences();
  });

  prefsForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const res = await fetch("/assistant/api/preferences", {
      method: "POST",
      credentials: "same-origin",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        gmailLevel: levelGmail.value,
        calendarLevel: levelCalendar.value,
        tasksLevel: levelTasks.value,
        familySharedEnabled: toggleFamily.checked,
      }),
    });
    if (res.ok) {
      const savedData = await res.json();
      await loadPreferences();
      const anyGoogleSelected =
        savedData.preferences?.gmailLevel !== "off" ||
        savedData.preferences?.calendarLevel !== "off" ||
        savedData.preferences?.tasksLevel !== "off";
      if (!isGoogleConnected && anyGoogleSelected) {
        showPrefsFeedback("מעביר לחיבור חשבון Google...", false);
        window.location.href = "/assistant/oauth/start";
        return;
      }
      const needsCalUpgrade =
        savedData.preferences?.calendarLevel === "act" &&
        !upgradeCalLink.classList.contains("hidden");
      const needsTasksUpgrade =
        savedData.preferences?.tasksLevel === "act" &&
        !upgradeTasksLink.classList.contains("hidden");
      if (needsCalUpgrade) {
        showPrefsFeedback("מעביר לאישור כתיבה ליומן ב-Google...", false);
        window.location.href = "/assistant/oauth/start?upgrade=calendar_act";
        return;
      }
      if (needsTasksUpgrade) {
        showPrefsFeedback("מעביר לאישור כתיבה למשימות ב-Google...", false);
        window.location.href = "/assistant/oauth/start?upgrade=tasks_act";
        return;
      }
      showPrefsFeedback("ההגדרות נשמרו בהצלחה.", false);
    } else {
      showPrefsFeedback("שמירת ההגדרות נכשלה.", true);
    }
  });

  disconnectBtn.addEventListener("click", async () => {
    const res = await fetch("/assistant/oauth/disconnect", {
      method: "POST",
      credentials: "same-origin",
    });
    if (res.ok) {
      showBanner("חשבון Google נותק בהצלחה.", false);
      await loadPreferences();
    } else {
      showBanner("ניתוק דורש אימות מחדש (ב-10 הדקות האחרונות).", true);
    }
  });

  logoutBtn.addEventListener("click", async () => {
    await fetch("/assistant/auth/logout", {
      method: "POST",
      credentials: "same-origin",
    });
    appShell.classList.add("hidden");
    unauthCard.classList.remove("hidden");
    showBanner("התנתקת מהמערכת.", false);
  });

  logoutAllBtn.addEventListener("click", async () => {
    const res = await fetch("/assistant/auth/logout-all", {
      method: "POST",
      credentials: "same-origin",
    });
    if (res.ok) {
      appShell.classList.add("hidden");
      unauthCard.classList.remove("hidden");
      showBanner("נותקת מכל המכשירים.", false);
    } else {
      showBanner("ניתוק כל המכשירים דורש אימות מחדש.", true);
    }
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  }

  extractHashToken();
  if (window.location.search.includes("connected=1")) {
    showBanner("חשבון Google חובר בהצלחה!", false);
    history.replaceState(null, "", window.location.pathname);
  }
  loadPreferences();
})();
