(() => {
  const statusBanner = document.getElementById("status-banner");
  const magicLinkCard = document.getElementById("magic-link-card");
  const unauthCard = document.getElementById("unauth-card");
  const settingsCard = document.getElementById("settings-card");
  const verifyBtn = document.getElementById("verify-token-btn");
  const logoutBtn = document.getElementById("logout-btn");
  const disconnectBtn = document.getElementById("disconnect-google-btn");
  const connectBtn = document.getElementById("connect-google-btn");
  const prefsForm = document.getElementById("preferences-form");

  const userNameEl = document.getElementById("user-name");
  const userPhoneEl = document.getElementById("user-phone");
  const oauthStatusEl = document.getElementById("oauth-status");

  const toggleGmail = document.getElementById("toggle-gmail");
  const toggleCalendar = document.getElementById("toggle-calendar");
  const toggleTasks = document.getElementById("toggle-tasks");
  const toggleFamily = document.getElementById("toggle-family");

  let pendingToken = "";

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

  async function loadPreferences() {
    const res = await fetch("/assistant/api/preferences", {
      credentials: "same-origin",
    });

    if (res.status === 401) {
      settingsCard.classList.add("hidden");
      if (pendingToken) {
        magicLinkCard.classList.remove("hidden");
      } else {
        unauthCard.classList.remove("hidden");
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
    settingsCard.classList.remove("hidden");

    userNameEl.textContent = data.displayName || "";
    userPhoneEl.textContent = data.maskedPhone ? `(${data.maskedPhone})` : "";

    const scopes = new Set(data.grantedScopes || []);
    const hasGmail = scopes.has("https://www.googleapis.com/auth/gmail.readonly");
    const hasCal = scopes.has("https://www.googleapis.com/auth/calendar.readonly");
    const hasTasks = scopes.has("https://www.googleapis.com/auth/tasks.readonly");

    if (data.googleConnected) {
      oauthStatusEl.textContent = "חשבון Google מחובר (הרשאות קריאה בלבד).";
      disconnectBtn.classList.remove("hidden");
      connectBtn.textContent = "חבר מחדש Google";
    } else {
      oauthStatusEl.textContent = "חשבון Google אינו מחובר.";
      disconnectBtn.classList.add("hidden");
      connectBtn.textContent = "חבר חשבון Google";
    }

    toggleGmail.checked = Boolean(data.preferences.gmailEnabled);
    toggleGmail.disabled = !hasGmail;

    toggleCalendar.checked = Boolean(data.preferences.calendarEnabled);
    toggleCalendar.disabled = !hasCal;

    toggleTasks.checked = Boolean(data.preferences.tasksEnabled);
    toggleTasks.disabled = !hasTasks;

    toggleFamily.checked = Boolean(data.preferences.familySharedEnabled);
  }

  verifyBtn.addEventListener("click", async () => {
    if (!pendingToken) {
      return;
    }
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
        gmailEnabled: toggleGmail.checked,
        calendarEnabled: toggleCalendar.checked,
        tasksEnabled: toggleTasks.checked,
        familySharedEnabled: toggleFamily.checked,
      }),
    });
    if (res.ok) {
      showBanner("ההגדרות נשמרו בהצלחה.", false);
    } else {
      showBanner("שמירת ההגדרות נכשלה.", true);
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
      showBanner("ניתוק החשבון נכשל.", true);
    }
  });

  logoutBtn.addEventListener("click", async () => {
    await fetch("/assistant/auth/logout", {
      method: "POST",
      credentials: "same-origin",
    });
    settingsCard.classList.add("hidden");
    unauthCard.classList.remove("hidden");
    showBanner("התנתקת מהמערכת.", false);
  });

  extractHashToken();
  if (window.location.search.includes("connected=1")) {
    showBanner("חשבון Google חובר בהצלחה!", false);
    history.replaceState(null, "", window.location.pathname);
  }
  loadPreferences();
})();
