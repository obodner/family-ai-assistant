(() => {
  const statusBanner = document.getElementById("status-banner");
  const magicLinkCard = document.getElementById("magic-link-card");
  const unauthCard = document.getElementById("unauth-card");
  const appShell = document.getElementById("app-shell");
  const chatCard = document.getElementById("chat-card");
  const docsCard = document.getElementById("docs-card");
  const settingsCard = document.getElementById("settings-card");
  const tabChat = document.getElementById("tab-chat");
  const tabDocs = document.getElementById("tab-docs");
  const tabSettings = document.getElementById("tab-settings");

  const micBtn = document.getElementById("mic-btn");
  const chatSendBtn = document.getElementById("chat-send-btn");
  const chatStopBtn = document.getElementById("chat-stop-btn");
  const attachBtn = document.getElementById("attach-btn");
  const cameraBtn = document.getElementById("camera-btn");
  const attachmentMenu = document.getElementById("attachment-menu");
  const attOptCamera = document.getElementById("att-opt-camera");
  const attOptGallery = document.getElementById("att-opt-gallery");
  const attOptDoc = document.getElementById("att-opt-doc");
  const fileCameraInput = document.getElementById("file-camera-input");
  const fileGalleryInput = document.getElementById("file-gallery-input");
  const fileDocInput = document.getElementById("file-doc-input");
  const attachmentChip = document.getElementById("attachment-chip");
  const attachmentThumb = document.getElementById("attachment-thumb");
  const attachmentChipLabel = document.getElementById(
    "attachment-chip-label"
  );
  const attachmentRemoveBtn = document.getElementById("attachment-remove-btn");
  const voiceBar = document.getElementById("voice-bar");
  const voiceTimerEl = document.getElementById("voice-timer");
  const voiceCancelBtn = document.getElementById("voice-cancel-btn");

  const docsListView = document.getElementById("docs-list-view");
  const docsListEl = document.getElementById("docs-list");
  const docViewer = document.getElementById("doc-viewer");
  const docPrintable = document.getElementById("doc-printable");
  const docViewTitle = document.getElementById("doc-view-title");
  const docViewBody = document.getElementById("doc-view-body");
  const docViewSources = document.getElementById("doc-view-sources");
  const docBackBtn = document.getElementById("doc-back-btn");
  const docEditBtn = document.getElementById("doc-edit-btn");
  const docPrintBtn = document.getElementById("doc-print-btn");
  const docCopyBtn = document.getElementById("doc-copy-btn");
  const docDlBtn = document.getElementById("doc-dl-btn");
  const docDelBtn = document.getElementById("doc-del-btn");
  const docEditor = document.getElementById("doc-editor");
  const docEditTitle = document.getElementById("doc-edit-title");
  const docEditContent = document.getElementById("doc-edit-content");
  const docSaveBtn = document.getElementById("doc-save-btn");
  const docCancelEditBtn = document.getElementById("doc-cancel-edit-btn");

  const chatMessagesEl = document.getElementById("chat-messages");
  const chatSearchBtn = document.getElementById("chat-search-btn");
  const chatSearchModal = document.getElementById("chat-search-modal");
  const chatSearchInput = document.getElementById("chat-search-input");
  const chatSearchClose = document.getElementById("chat-search-close");
  const chatSearchCount = document.getElementById("chat-search-count");
  const chatSearchResults = document.getElementById("chat-search-results");
  const floatingDateEl = document.getElementById("floating-date");
  const scrollBottomBtn = document.getElementById("scroll-bottom-btn");
  const pendingActionsEl = document.getElementById("pending-actions");
  const chatForm = document.getElementById("chat-form");
  const chatInput = document.getElementById("chat-input");
  const gsiBtnEl = document.getElementById("gsi-btn");

  const verifyBtn = document.getElementById("verify-token-btn");
  const logoutBtn = document.getElementById("logout-btn");
  const logoutAllBtn = document.getElementById("logout-all-btn");
  const enablePushBtn = document.getElementById("enable-push-btn");
  const pushStatusEl = document.getElementById("push-status");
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
  const levelDrive = document.getElementById("level-drive");
  const grantedGmailEl = document.getElementById("granted-gmail");
  const grantedCalEl = document.getElementById("granted-calendar");
  const grantedTasksEl = document.getElementById("granted-tasks");
  const grantedDriveEl = document.getElementById("granted-drive");
  const upgradeCalLink = document.getElementById("upgrade-cal-link");
  const upgradeTasksLink = document.getElementById("upgrade-tasks-link");
  const upgradeDriveLink = document.getElementById("upgrade-drive-link");
  const manageDriveFilesLink = document.getElementById("manage-drive-files-link");
  const driveAddFileBtn = document.getElementById("drive-add-file-btn");
  const driveFilesListEl = document.getElementById("drive-files-list");
  const expensesDocsSection = document.getElementById("expenses-docs-section");
  const expensesDocsListEl = document.getElementById("expenses-docs-list");
  let activeExpensesSheetId = null;
  const expensesSettingsBlock = document.getElementById("expenses-settings-block");
  const expensesSheetSelect = document.getElementById("expenses-sheet-select");
  const expensesFolderLabel = document.getElementById("expenses-folder-label");
  const expensesPickFolderBtn = document.getElementById("expenses-pick-folder-btn");
  const expensesResetFolderBtn = document.getElementById("expenses-reset-folder-btn");
  const expensesCreateSheetBtn = document.getElementById("expenses-create-sheet-btn");
  const expensesPickSheetBtn = document.getElementById("expenses-pick-sheet-btn");
  const toggleVoice = document.getElementById("toggle-voice");
  const toggleMemory = document.getElementById("toggle-memory");
  const toggleBlackBox = document.getElementById("toggle-blackbox");
  const toggleFamily = document.getElementById("toggle-family");
  const chatRetentionSelect = document.getElementById("chat-retention-select");
  const chatClearBtn = document.getElementById("chat-clear-btn");
  const prefsFeedbackEl = document.getElementById("prefs-feedback");
  const routinesListEl = document.getElementById("routines-list");
  const memoryAddInput = document.getElementById("memory-add-input");
  const memoryAddBtn = document.getElementById("memory-add-btn");
  const memoryPurgeBtn = document.getElementById("memory-purge-btn");
  const memoriesListEl = document.getElementById("memories-list");

  let pendingToken = "";
  let isGoogleConnected = false;
  let pollTimer = null;
  let pollGeneration = 0;
  let pollAbortController = null;
  let historyLoadInFlight = null;
  let lastVisibilityLoadMs = 0;
  let lastServerTimestampMs = 0;
  let scrollFadeTimer = null;
  let prefsFeedbackTimer = null;
  let bannerTimer = null;
  let bannerHideTimer = null;
  let lastRenderedDateKey = "";
  let lastInputWasVoice = false;
  let allChatMessages = [];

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

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }

  function renderTraceDrawerContent(drawer, trace) {
    drawer.textContent = "";
    const factsHdr = document.createElement("div");
    factsHdr.className = "blackbox-section-label";
    factsHdr.textContent = "עובדות · נרשמו על ידי המערכת";
    drawer.appendChild(factsHdr);

    if (Array.isArray(trace.steps) && trace.steps.length > 0) {
      for (const st of trace.steps) {
        const row = document.createElement("div");
        row.className = st.kind === "radar" ? "blackbox-radar-alert" : "blackbox-step";
        row.textContent = st.labelHe;
        drawer.appendChild(row);
      }
    } else {
      const noneRow = document.createElement("div");
      noneRow.className = "blackbox-step";
      noneRow.textContent = "לא הופעלו כלים חיצוניים בתור זה.";
      drawer.appendChild(noneRow);
    }

    if (trace.securityFlags?.readExternalData) {
      if (trace.securityFlags.suspiciousContentDetected) {
        const alertEl = document.createElement("div");
        alertEl.className = "blackbox-radar-alert";
        alertEl.textContent =
          `🛡️ זוהתה הוראה חשודה בתוכן חיצוני (${trace.securityFlags.suspiciousSnippet || ""}). המערכת התעלמה ממנה.`;
        drawer.appendChild(alertEl);
      } else {
        const okEl = document.createElement("div");
        okEl.className = "blackbox-radar-ok";
        okEl.textContent = "🛡️ מכ״ם הזרקה: לא זוהה תוכן חשוד.";
        drawer.appendChild(okEl);
      }
    }

    if (Array.isArray(trace.outboundEvents) && trace.outboundEvents.length > 0) {
      const outHdr = document.createElement("div");
      outHdr.className = "blackbox-section-label";
      outHdr.textContent = "יומן יציאות (מה יצא מהמערכת)";
      drawer.appendChild(outHdr);
      for (const ob of trace.outboundEvents) {
        const row = document.createElement("div");
        row.className = "blackbox-step";
        row.textContent = `📤 ${ob.labelHe}: ${ob.payloadPreview}`;
        drawer.appendChild(row);
      }
    }

    if (Array.isArray(trace.negativeServices) && trace.negativeServices.length > 0) {
      const negEl = document.createElement("div");
      negEl.className = "blackbox-step";
      negEl.textContent = `👁️‍🗨️ לא ניגשתי ל: ${trace.negativeServices.join(", ")}`;
      drawer.appendChild(negEl);
    }

    if (trace.modelExplanation) {
      const expHdr = document.createElement("div");
      expHdr.className = "blackbox-section-label";
      expHdr.textContent = "הסבר · נכתב על ידי המודל, לא הוכחה";
      drawer.appendChild(expHdr);
      const expBox = document.createElement("div");
      expBox.className = "blackbox-explanation";
      expBox.textContent = trace.modelExplanation;
      drawer.appendChild(expBox);
    }
  }

  function appendBubble(
    role,
    content,
    timestampMs,
    kind,
    trackMsg = true,
    meta = {}
  ) {
    const ts = timestampMs || Date.now();
    if (trackMsg) {
      allChatMessages.push({role, content: content || "", timestampMs: ts, kind});
    }
    const msgIdx = allChatMessages.length - 1;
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
    const isRoutine = kind === "routine" && role === "model";
    bubble.className = `msg-bubble ${role === "user" ? "user" : "model"}${
      isRoutine ? " routine" : ""
    }`;
    bubble.dataset.dateLabel = dateLabel;
    bubble.dataset.msgIdx = String(msgIdx);

    if (isRoutine) {
      const tag = document.createElement("div");
      tag.className = "routine-tag";
      tag.textContent = "רוטינה מתוזמנת";
      bubble.appendChild(tag);
    }

    // Strict DOM-node rendering (no innerHTML) to prevent XSS
    const textEl = document.createElement("div");
    renderSafeFormattedText(textEl, content || "");
    bubble.appendChild(textEl);

    const timeEl = document.createElement("span");
    timeEl.className = "msg-time";
    timeEl.textContent = formatTimeLabel(ts);
    bubble.appendChild(timeEl);

    if (role === "model" && blackBoxEnabled && meta && meta.traceId) {
      const bar = document.createElement("div");
      bar.className = "source-pills-bar";
      const lbl = document.createElement("span");
      lbl.textContent = meta.sourceSummary ?
        `נעזרתי ב: ${meta.sourceSummary}` :
        "ללא מקורות חיצוניים";
      bar.appendChild(lbl);

      const pillBtn = document.createElement("button");
      pillBtn.type = "button";
      pillBtn.className = "source-pill-btn";
      pillBtn.textContent = "איך הגעתי לזה";
      bar.appendChild(pillBtn);
      bubble.appendChild(bar);

      const drawer = document.createElement("div");
      drawer.className = "blackbox-drawer hidden";
      bubble.appendChild(drawer);

      let loadedTrace = null;
      pillBtn.addEventListener("click", async () => {
        if (!drawer.classList.contains("hidden")) {
          drawer.classList.add("hidden");
          return;
        }
        if (!loadedTrace) {
          pillBtn.disabled = true;
          try {
            const trRes = await fetch(
              `/assistant/api/traces/${encodeURIComponent(meta.traceId)}`,
              {credentials: "same-origin"}
            );
            if (!trRes.ok) {
              showBanner("לא ניתן לטעון את פירוט הקופסה השחורה.", true);
              return;
            }
            loadedTrace = await trRes.json();
            renderTraceDrawerContent(drawer, loadedTrace);
          } catch {
            showBanner("שגיאה בטעינת פירוט הקופסה השחורה.", true);
            return;
          } finally {
            pillBtn.disabled = false;
          }
        }
        drawer.classList.remove("hidden");
      });
    }

    let pressTimer = null;
    let startX = 0;
    let startY = 0;
    const cancelLongPress = () => {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
    };
    bubble.addEventListener("pointerdown", (ev) => {
      if (ev.button && ev.button !== 0) return;
      startX = ev.clientX;
      startY = ev.clientY;
      cancelLongPress();
      pressTimer = setTimeout(async () => {
        pressTimer = null;
        try {
          await copyTextToClipboard(content || "");
          if (navigator.vibrate) navigator.vibrate(25);
          showBanner("הטקסט הועתק.", false);
        } catch (_err) {
          showBanner("לא ניתן להעתיק טקסט.", true);
        }
      }, 550);
    });
    bubble.addEventListener("pointermove", (ev) => {
      if (!pressTimer) return;
      if (
        Math.abs(ev.clientX - startX) > 10 ||
        Math.abs(ev.clientY - startY) > 10
      ) {
        cancelLongPress();
      }
    });
    bubble.addEventListener("pointerup", cancelLongPress);
    bubble.addEventListener("pointercancel", cancelLongPress);

    chatMessagesEl.appendChild(bubble);
    chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  }

  function showBanner(message, isError) {
    statusBanner.textContent = message;
    statusBanner.className = `banner visible ${isError ? "err" : "ok"}`;
    if (bannerTimer) clearTimeout(bannerTimer);
    if (bannerHideTimer) clearTimeout(bannerHideTimer);
    bannerTimer = setTimeout(() => {
      statusBanner.classList.remove("visible");
      bannerHideTimer = setTimeout(() => {
        statusBanner.classList.add("hidden");
      }, 350);
    }, 2000);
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
    allChatMessages = [];
    if (messages.length === 0) {
      showingWelcomeOnly = true;
      const greeting = currentDisplayName ?
        `שלום ${currentDisplayName}! 👋` :
        "שלום! 👋";
      const welcomeText =
        `${greeting}\n` +
        "אני העוזר האישי שלך ב-TikTak. הנה איך אני יכול לעזור לך:\n\n" +
        "• 📅 יומן ומשימות: בדיקת לו״ז, תיאום פגישות (עם התראה על התנגשויות וזמני נסיעה) וניהול משימות.\n" +
        "• 📧 מיילים (Gmail): חיפוש וסיכום הודעות חשובות (קריאה בלבד).\n" +
        "• 🧾 קבלות והוצאות + Drive: צילום או העלאת קבלה לשמירה ב-Drive והוספה לגיליון ההוצאות, וקריאה/עדכון קבצים.\n" +
        "• 🔍 מחקר עומק ורוטינות: איסוף מידע מהרשת, שמירת מסמכים ותזכורות מתוזמנות.\n" +
        "• 🎤 קול, תמונות ומסמכים: אפשר להקליט הודעה קולית או לצרף תמונות ו-PDF ישירות מכאן.\n\n" +
        "כדי לחבר את חשבון ה-Google שלך ולהתאים הרשאות, אפשר להיכנס ללשונית ⚙️ הגדרות. במה נתחיל?";
      appendBubble("assistant", welcomeText, Date.now(), "text", true);
      return;
    }
    showingWelcomeOnly = false;
    for (const msg of messages) {
      appendBubble(msg.role, msg.content, msg.timestampMs, msg.kind, true, {
        traceId: msg.traceId,
        sourceSummary: msg.sourceSummary,
      });
    }
  }

  function renderHighlightedSnippet(container, text, query) {
    const lowerText = text.toLowerCase();
    const lowerQ = query.toLowerCase();
    const matchIdx = lowerQ ? lowerText.indexOf(lowerQ) : -1;
    let snippet = text;
    let offset = 0;
    if (matchIdx > 45) {
      offset = matchIdx - 35;
      snippet = "..." + text.slice(offset);
    }
    if (snippet.length > 160) {
      snippet = snippet.slice(0, 160) + "...";
    }
    if (!lowerQ) {
      container.textContent = snippet;
      return;
    }
    const lowerSnip = snippet.toLowerCase();
    let pos = 0;
    while (pos < snippet.length) {
      const idx = lowerSnip.indexOf(lowerQ, pos);
      if (idx === -1) {
        container.appendChild(document.createTextNode(snippet.slice(pos)));
        break;
      }
      if (idx > pos) {
        container.appendChild(
          document.createTextNode(snippet.slice(pos, idx))
        );
      }
      const mark = document.createElement("mark");
      mark.textContent = snippet.slice(idx, idx + query.length);
      container.appendChild(mark);
      pos = idx + query.length;
    }
  }

  function closeSearchModal() {
    if (chatSearchModal) chatSearchModal.classList.add("hidden");
  }

  function renderSearchResults(rawQuery) {
    if (!chatSearchResults || !chatSearchCount) return;
    chatSearchResults.textContent = "";
    const q = (rawQuery || "").trim();
    const lowerQ = q.toLowerCase();

    const matches = [];
    for (let i = allChatMessages.length - 1; i >= 0; i--) {
      const m = allChatMessages[i];
      if (!q || (m.content || "").toLowerCase().includes(lowerQ)) {
        matches.push({idx: i, msg: m});
      }
    }

    chatSearchCount.textContent = q ?
      `נמצאו ${matches.length} תוצאות` :
      `סה״כ ${matches.length} הודעות בהיסטוריה`;

    if (matches.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.style.padding = "0.75rem";
      empty.textContent = "לא נמצאו הודעות תואמות.";
      chatSearchResults.appendChild(empty);
      return;
    }

    for (const item of matches) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-result-item";

      const meta = document.createElement("div");
      meta.className = "search-result-meta";
      const roleSpan = document.createElement("span");
      roleSpan.textContent =
        item.msg.role === "user" ?
          "את/ה" :
          item.msg.kind === "routine" ?
            "רוטינה מתוזמנת" :
            "העוזר";
      const timeSpan = document.createElement("span");
      timeSpan.textContent = `${formatDateLabel(item.msg.timestampMs)} · ${formatTimeLabel(item.msg.timestampMs)}`;
      meta.appendChild(roleSpan);
      meta.appendChild(timeSpan);
      btn.appendChild(meta);

      const snip = document.createElement("div");
      snip.className = "search-result-snippet";
      renderHighlightedSnippet(snip, item.msg.content || "", q);
      btn.appendChild(snip);

      btn.addEventListener("click", () => {
        closeSearchModal();
        const target = chatMessagesEl.querySelector(
          `[data-msg-idx="${item.idx}"]`
        );
        if (target) {
          target.scrollIntoView({behavior: "smooth", block: "center"});
          target.classList.add("search-highlight");
          setTimeout(() => {
            target.classList.remove("search-highlight");
          }, 2000);
        }
      });

      chatSearchResults.appendChild(btn);
    }
  }

  if (chatSearchBtn) {
    chatSearchBtn.addEventListener("click", () => {
      if (!chatSearchModal) return;
      chatSearchModal.classList.remove("hidden");
      renderSearchResults(chatSearchInput ? chatSearchInput.value : "");
      if (chatSearchInput) chatSearchInput.focus();
    });
  }
  if (chatSearchClose) {
    chatSearchClose.addEventListener("click", closeSearchModal);
  }
  if (chatSearchModal) {
    chatSearchModal.addEventListener("click", (ev) => {
      if (ev.target === chatSearchModal) closeSearchModal();
    });
  }
  if (chatSearchInput) {
    chatSearchInput.addEventListener("input", () => {
      renderSearchResults(chatSearchInput.value);
    });
  }
  document.addEventListener("keydown", (ev) => {
    if (
      ev.key === "Escape" &&
      chatSearchModal &&
      !chatSearchModal.classList.contains("hidden")
    ) {
      closeSearchModal();
    }
  });

  function updateScrollBottomVisibility() {
    if (!scrollBottomBtn) return;
    const dist =
      chatMessagesEl.scrollHeight -
      chatMessagesEl.scrollTop -
      chatMessagesEl.clientHeight;
    scrollBottomBtn.classList.toggle("hidden", dist <= 40);
  }

  if (scrollBottomBtn) {
    scrollBottomBtn.addEventListener("click", () => {
      chatMessagesEl.scrollTo({
        top: chatMessagesEl.scrollHeight,
        behavior: "smooth",
      });
    });
  }

  chatMessagesEl.addEventListener("scroll", () => {
    updateScrollBottomVisibility();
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
    if (Array.isArray(p.attendees) && p.attendees.length > 0) {
      lines.push(`מוזמנים: ${p.attendees.join(", ")}`);
    }
    if (p.notes) lines.push(`הערות: ${p.notes}`);
    if (act.toolName === "save_memory" && p.text) {
      lines.push(`לשמור בזיכרון: ${p.text}`);
    }
    if (act.toolName === "create_drive_file") {
      const typeNames = {
        sheet: "Google Sheet (גיליון)",
        doc: "Google Doc (מסמך)",
        slides: "Google Slides (מצגת)",
      };
      if (p.fileType) lines.push(`סוג קובץ: ${typeNames[p.fileType] || p.fileType}`);
      if (p.initialContent) {
        lines.push(`תוכן התחלתי: ${String(p.initialContent).slice(0, 200)}`);
      }
      if (Array.isArray(p.initialRows) && p.initialRows.length > 0) {
        lines.push(
          `שורות התחלתיות (${p.initialRows.length}): ` +
            p.initialRows.slice(0, 3).map((r) => r.join(" | ")).join(" ; ")
        );
      }
    }
    if (act.toolName === "update_drive_file") {
      if (p.fileName) lines.push(`קובץ: ${p.fileName}`);
      const opNames = {
        append_rows: "הוספת שורות לגיליון",
        update_range: "עדכון טווח בגיליון",
        append_text: "הוספת טקסט למסמך",
        add_slide: "הוספת שקופית למצגת",
      };
      if (p.operation) lines.push(`פעולה: ${opNames[p.operation] || p.operation}`);
      if (p.range) lines.push(`טווח: ${p.range}`);
      if (Array.isArray(p.rows) && p.rows.length > 0) {
        lines.push(
          `שורות: ${p.rows.slice(0, 3).map((r) => r.join(" | ")).join(" ; ")}`
        );
      }
      if (p.slideTitle) lines.push(`כותרת שקופית: ${p.slideTitle}`);
      if (p.text) lines.push(`תוכן: ${String(p.text).slice(0, 250)}`);
    }
    if (act.toolName === "add_expense_receipt") {
      if (p.sheetName) lines.push(`גיליון יעד: ${p.sheetName}`);
      if (p.targetFolderName) lines.push(`תיקיית שמירה: ${p.targetFolderName}`);
      if (p.receiptFileName) lines.push(`שם קובץ: ${p.receiptFileName}`);
      if (p.expenseGroup) lines.push(`קבוצת הוצאות: ${p.expenseGroup}`);
      if (p.expenseType) lines.push(`סוג ההוצאה: ${p.expenseType}`);
      if (p.vendor) lines.push(`ספק: ${p.vendor}`);
      if (p.invoiceNumber) lines.push(`מספר חשבונית: ${p.invoiceNumber}`);
      if (p.invoiceDate) lines.push(`תאריך חשבונית: ${p.invoiceDate}`);
      if (p.amount !== undefined) lines.push(`סכום הוצאה: ${p.currency || "₪"}${p.amount}`);
      if (p.description) lines.push(`תאור: ${p.description}`);
      if (p.newCategoryNote) lines.push(`⚠️ ${p.newCategoryNote}`);
      if (p.duplicateWarning) lines.push(`⚠️ חשד לכפילות: ${p.duplicateWarning}`);
    }
    if (Array.isArray(p.conflictWarnings) && p.conflictWarnings.length > 0) {
      for (const w of p.conflictWarnings) {
        lines.push(`⚠️ ${w}`);
      }
    }
    return lines.join("\n");
  }

  let activeDoc = null;
  let currentDisplayName = "";
  let showingWelcomeOnly = false;
  let blackBoxEnabled = true;
  let mediaRecorder = null;
  let audioChunks = [];
  let voiceInterval = null;
  let voiceStartMs = 0;
  let voiceCanceled = false;

  function renderRichMarkdown(container, mdText) {
    container.textContent = "";
    const lines = (mdText || "").split(/\r?\n/);
    let currentUl = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        currentUl = null;
        continue;
      }
      if (line.startsWith("### ")) {
        currentUl = null;
        const h3 = document.createElement("h3");
        renderSafeFormattedText(h3, line.slice(4));
        container.appendChild(h3);
      } else if (line.startsWith("## ") || line.startsWith("# ")) {
        currentUl = null;
        const h2 = document.createElement("h2");
        renderSafeFormattedText(h2, line.replace(/^#{1,2}\s+/, ""));
        container.appendChild(h2);
      } else if (line.startsWith("- ") || line.startsWith("* ")) {
        if (!currentUl) {
          currentUl = document.createElement("ul");
          container.appendChild(currentUl);
        }
        const li = document.createElement("li");
        renderSafeFormattedText(li, line.slice(2));
        currentUl.appendChild(li);
      } else {
        currentUl = null;
        const p = document.createElement("p");
        renderSafeFormattedText(p, line);
        container.appendChild(p);
      }
    }
  }

  function renderPendingActions(actions, researchJobs) {
    pendingActionsEl.textContent = "";
    for (const job of researchJobs || []) {
      const card = document.createElement("div");
      card.className = "action-card";
      const title = document.createElement("div");
      title.className = "action-card-title";
      title.textContent =
        job.status === "running" ?
          `מחקר פועל ברקע: ${job.title}` :
          `אישור התחלת מחקר: ${job.title}`;
      card.appendChild(title);

      const details = document.createElement("div");
      details.className = "action-card-details";
      details.textContent = job.brief;
      card.appendChild(details);

      if (job.status === "pending") {
        const btns = document.createElement("div");
        btns.className = "action-card-btns";

        const startBtn = document.createElement("button");
        startBtn.type = "button";
        startBtn.className = "btn primary";
        startBtn.textContent = "התחל מחקר";
        startBtn.addEventListener("click", async () => {
          startBtn.disabled = true;
          const r = await fetch(
            `/assistant/api/research/${encodeURIComponent(job.jobId)}/start`,
            {method: "POST", credentials: "same-origin"}
          );
          if (r.ok) {
            showBanner("המחקר התחיל ברקע! תקבל/י התראה כשיהיה מוכן.", false);
          } else {
            showBanner("לא ניתן להתחיל מחקר (מגבלה יומית או מחקר פעיל).", true);
          }
          await loadChatHistory();
        });

        const rejBtn = document.createElement("button");
        rejBtn.type = "button";
        rejBtn.className = "btn ghost";
        rejBtn.textContent = "דחה";
        rejBtn.addEventListener("click", async () => {
          await fetch(
            `/assistant/api/research/${encodeURIComponent(job.jobId)}/reject`,
            {method: "POST", credentials: "same-origin"}
          );
          await loadChatHistory();
        });

        btns.appendChild(startBtn);
        btns.appendChild(rejBtn);
        card.appendChild(btns);
      }
      pendingActionsEl.appendChild(card);
    }
    for (const act of actions || []) {
      const card = document.createElement("div");
      card.className = "action-card";

      const title = document.createElement("div");
      title.className = "action-card-title";
      const labels = {
        create_task: "אישור יצירת משימה",
        update_task: "אישור עדכון משימה",
        complete_task: "אישור סיום משימה",
        create_event: "אישור יצירת אירוע ביומן",
        update_event: "אישור עדכון אירוע ביומן",
        save_memory: "שמירה בזיכרון האישי",
        create_drive_file: "אישור יצירת קובץ ב-Google Drive",
        update_drive_file: "אישור עדכון קובץ ב-Google Drive",
        add_expense_receipt: "אישור שמירת קבלה והוספה לגיליון הוצאות",
      };
      title.textContent = labels[act.toolName] || "אישור פעולה";
      card.appendChild(title);

      if (act.readExternalData) {
        const radarBadge = document.createElement("div");
        radarBadge.className = "radar-badge";
        radarBadge.textContent = "⚠️ נוצר אחרי קריאת תוכן חיצוני";
        card.appendChild(radarBadge);
      }

      const details = document.createElement("div");
      details.className = "action-card-details";
      details.textContent = formatActionDetails(act);
      card.appendChild(details);

      if (act.fieldProvenance && Object.keys(act.fieldProvenance).length > 0) {
        const provList = document.createElement("div");
        provList.className = "provenance-list";
        const fieldNames = {
          title: "כותרת",
          time: "מועד",
          calendar: "יומן",
          due: "תאריך יעד",
          vendor: "ספק",
          amount: "סכום",
          date: "תאריך",
          sheet: "גיליון",
        };
        for (const [k, v] of Object.entries(act.fieldProvenance)) {
          const row = document.createElement("div");
          const isExt = String(v.origin || "").startsWith("external_");
          row.className = `provenance-row${isExt ? " external" : ""}`;
          const fSpan = document.createElement("span");
          fSpan.textContent = fieldNames[k] || k;
          const oSpan = document.createElement("span");
          oSpan.className = "provenance-tag";
          oSpan.textContent = v.labelHe || "";
          row.appendChild(fSpan);
          row.appendChild(oSpan);
          provList.appendChild(row);
        }
        card.appendChild(provList);
      }

      if (act.traceId && act.primarySourceId) {
        const previewBox = document.createElement("div");
        previewBox.className = "source-preview-box hidden";
        const previewBtn = document.createElement("button");
        previewBtn.type = "button";
        previewBtn.className = "btn btn-sm ghost";
        previewBtn.textContent = "הצג מקור ↗";
        previewBtn.addEventListener("click", async () => {
          if (!previewBox.classList.contains("hidden")) {
            previewBox.classList.add("hidden");
            return;
          }
          previewBtn.disabled = true;
          try {
            const pRes = await fetch(
              `/assistant/api/traces/${encodeURIComponent(act.traceId)}` +
                `/source/${encodeURIComponent(act.primarySourceId)}`,
              {credentials: "same-origin"}
            );
            if (!pRes.ok) {
              showBanner("לא ניתן לשלוף את פרטי המקור.", true);
              return;
            }
            const pData = await pRes.json();
            if (pData.kind === "gmail_thread") {
              previewBox.textContent =
                `מאת: ${pData.from || "-"}\n` +
                `נושא: ${pData.subject || "-"}\n` +
                `תאריך: ${pData.date || "-"}\n` +
                `תקציר: ${pData.snippet || ""}`;
            } else if (pData.kind === "drive_file") {
              previewBox.textContent =
                `קובץ: ${pData.name || "-"}\nקישור: ${pData.webViewLink || ""}`;
            } else {
              previewBox.textContent = pData.labelHe || "מקור";
            }
            previewBox.classList.remove("hidden");
          } catch {
            showBanner("שגיאה בשליפת המקור.", true);
          } finally {
            previewBtn.disabled = false;
          }
        });
        card.appendChild(previewBtn);
        card.appendChild(previewBox);
      }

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

  function showTempAckBubble(isVoice) {
    const existing = document.getElementById("temp-ack-badge");
    if (existing) existing.remove();
    const userBubbles = chatMessagesEl.querySelectorAll(".msg-bubble.user");
    const target = userBubbles[userBubbles.length - 1];
    if (!target) return;
    const pool = isVoice ? ["👂", "👍"] : ["👀", "👍", "⏳"];
    const emoji = pool[Math.floor(Math.random() * pool.length)];
    const badge = document.createElement("span");
    badge.id = "temp-ack-badge";
    badge.className = "reaction-badge";
    badge.textContent = emoji;
    target.appendChild(badge);
    chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  }

  function removeVoiceTranscribingBubble() {
    const el = document.getElementById("voice-transcribing-bubble");
    if (el) el.remove();
  }

  function showVoiceTranscribingBubble(durationSec) {
    removeVoiceTranscribingBubble();
    const bubble = document.createElement("div");
    bubble.id = "voice-transcribing-bubble";
    bubble.className = "msg-bubble user voice-transcribing-bubble";
    bubble.setAttribute("aria-label", "מתמלל הודעה קולית");
    const mins = Math.floor(durationSec / 60);
    const secs = String(durationSec % 60).padStart(2, "0");
    bubble.textContent = `🎤 מתמלל הודעה קולית... (${mins}:${secs})`;
    chatMessagesEl.appendChild(bubble);
    chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  }

  function removeAssistantWorkingBubble() {
    isAssistantWorking = false;
    updateComposerState();
    const workingEl = document.getElementById("assistant-working-bubble");
    if (workingEl) workingEl.remove();
    const ackEl = document.getElementById("temp-ack-badge");
    if (ackEl) ackEl.remove();
  }

  function showAssistantWorkingBubble() {
    isAssistantWorking = true;
    updateComposerState();
    const existing = document.getElementById("assistant-working-bubble");
    if (existing) existing.remove();

    const bubble = document.createElement("div");
    bubble.id = "assistant-working-bubble";
    bubble.className = "msg-bubble model typing-bubble";
    bubble.setAttribute("aria-label", "מעבד את הבקשה");

    const dots = document.createElement("span");
    dots.className = "typing-dots";
    for (let i = 0; i < 3; i++) {
      dots.appendChild(document.createElement("span"));
    }
    bubble.appendChild(dots);

    chatMessagesEl.appendChild(bubble);
    chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  }

  function stopReplyPolling() {
    pollGeneration++;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (pollAbortController) {
      pollAbortController.abort();
      pollAbortController = null;
    }
    removeAssistantWorkingBubble();
  }

  function startReplyPolling(expectedMinLen, isVoice = false) {
    stopReplyPolling();
    showTempAckBubble(isVoice);
    showAssistantWorkingBubble();
    const gen = pollGeneration;
    const controller = new AbortController();
    pollAbortController = controller;
    let attempts = 0;

    async function pollStep() {
      if (gen !== pollGeneration) return;
      attempts++;
      try {
        const sinceQuery =
          lastServerTimestampMs > 0 ? `?since=${lastServerTimestampMs}` : "";
        const r = await fetch(`/assistant/api/chat${sinceQuery}`, {
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        });
        if (gen !== pollGeneration) return;
        if (r.ok) {
          const d = await r.json();
          const newMsgs = d.messages || [];
          for (const m of newMsgs) {
            if ((m.timestampMs || 0) > lastServerTimestampMs) {
              lastServerTimestampMs = m.timestampMs;
            }
          }
          const modelMsgs = newMsgs.filter((m) => m.role === "model");
          if (modelMsgs.length > 0) {
            removeAssistantWorkingBubble();
            for (const m of modelMsgs) {
              appendBubble(m.role, m.content, m.timestampMs, m.kind);
            }
            renderPendingActions(
              d.pendingActions || [],
              d.pendingResearchJobs || []
            );
            stopReplyPolling();
            return;
          }
        }
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
      if (gen !== pollGeneration) return;
      if (attempts >= 150) {
        stopReplyPolling();
        showBanner("לא התקבלה תשובה מהעוזר בזמן. נסה/י לשלוח שוב.", true);
        return;
      }
      pollTimer = setTimeout(pollStep, 2000);
    }

    pollTimer = setTimeout(pollStep, 2000);
  }

  const CHAT_CACHE_KEY = "tiktak_chat_cache_v1";
  const INITIAL_CHAT_LIMIT = 40;

  function readChatCache() {
    try {
      const raw = localStorage.getItem(CHAT_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.messages) ? parsed.messages : null;
    } catch (_err) {
      return null;
    }
  }

  function writeChatCache(msgs) {
    try {
      localStorage.setItem(
        CHAT_CACHE_KEY,
        JSON.stringify({
          messages: (msgs || []).slice(-INITIAL_CHAT_LIMIT),
          ts: Date.now(),
        })
      );
    } catch (_err) {
      // Ignore storage quota / private mode errors
    }
  }

  function clearChatCache() {
    try {
      localStorage.removeItem(CHAT_CACHE_KEY);
    } catch (_err) {
      // Ignore
    }
  }

  function hydrateFromChatCache() {
    if (pendingToken) return;
    const cached = readChatCache();
    if (!cached || cached.length === 0) return;
    appShell.classList.remove("hidden");
    unauthCard.classList.add("hidden");
    renderMessages(cached);
    lastServerTimestampMs = cached.reduce(
      (max, m) => Math.max(max, m.timestampMs || 0),
      0
    );
  }

  async function loadChatHistory() {
    if (historyLoadInFlight) {
      return historyLoadInFlight;
    }
    historyLoadInFlight = (async () => {
      try {
        const res = await fetch(
          `/assistant/api/chat?limit=${INITIAL_CHAT_LIMIT}`,
          {
            credentials: "same-origin",
            cache: "no-store",
          }
        );
        if (res.status === 401) {
          clearChatCache();
          return;
        }
        if (res.ok) {
          const data = await res.json();
          const msgs = data.messages || [];
          writeChatCache(msgs);
          renderMessages(msgs);
          lastServerTimestampMs = msgs.reduce(
            (max, m) => Math.max(max, m.timestampMs || 0),
            0
          );
          renderPendingActions(
            data.pendingActions || [],
            data.pendingResearchJobs || []
          );
          const last = msgs[msgs.length - 1];
          if (last && last.role === "user") {
            startReplyPolling(msgs.length + 1);
          } else {
            stopReplyPolling();
          }
        }
      } finally {
        historyLoadInFlight = null;
      }
    })();
    return historyLoadInFlight;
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
          await Promise.all([loadPreferences(), loadChatHistory()]);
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

  async function updatePushStatusUi() {
    if (!pushStatusEl || !enablePushBtn) return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      pushStatusEl.textContent = "הדפדפן אינו תומך בהתראות דחיפה.";
      enablePushBtn.classList.add("hidden");
      return;
    }
    if (Notification.permission === "denied") {
      pushStatusEl.textContent = "הרשאת התראות חסומה בהגדרות הדפדפן.";
      enablePushBtn.disabled = true;
      return;
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (Notification.permission === "granted" && sub) {
        pushStatusEl.textContent = "התראות דחיפה פעילות במכשיר זה ✓";
        enablePushBtn.classList.add("hidden");
      } else {
        pushStatusEl.textContent = "התראות דחיפה לא הופעלו עדיין במכשיר זה.";
        enablePushBtn.classList.remove("hidden");
        enablePushBtn.disabled = false;
      }
    } catch (_err) {
      pushStatusEl.textContent = "התראות דחיפה לא הופעלו עדיין במכשיר זה.";
    }
  }

  async function loadPreferences() {
    const res = await fetch("/assistant/api/preferences", {
      credentials: "same-origin",
    });

    if (res.status === 401) {
      clearChatCache();
      renderMessages([]);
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

    currentDisplayName = data.displayName || "";
    userNameEl.textContent = currentDisplayName;
    if (currentDisplayName) {
      const personalized = `העוזר האישי של ${currentDisplayName}`;
      if (pageTitleEl) pageTitleEl.textContent = personalized;
      document.title = personalized;
      if (showingWelcomeOnly) {
        renderMessages([]);
      }
    }
    userPhoneEl.textContent = data.maskedPhone ? `(${data.maskedPhone})` : "";

    const gl = data.grantedLevels || {
      gmail: "off",
      calendar: "off",
      tasks: "off",
      drive: "off",
    };
    const lvlNames = {off: "לא אושר", read: "קריאה", act: "קריאה + כתיבה"};
    grantedGmailEl.textContent = `אושר ב-Google: ${lvlNames[gl.gmail] || "לא אושר"}`;
    grantedCalEl.textContent = `אושר ב-Google: ${lvlNames[gl.calendar] || "לא אושר"}`;
    grantedTasksEl.textContent = `אושר ב-Google: ${lvlNames[gl.tasks] || "לא אושר"}`;
    if (grantedDriveEl) {
      grantedDriveEl.textContent = `אושר ב-Google: ${
        gl.drive === "act" ? "תיקיית העוזר (drive.file)" : "לא אושר"
      }`;
    }

    isGoogleConnected = Boolean(data.googleConnected);
    if (data.googleConnected) {
      oauthStatusEl.textContent = data.needsReconnect ?
        "נדרש חיבור מחדש של חשבון Google." :
        "חשבון Google מחובר ✓";
      disconnectBtn.classList.remove("hidden");
      connectBtn.classList.toggle("hidden", !data.needsReconnect);
      connectBtn.textContent = "חבר מחדש Google";
    } else {
      oauthStatusEl.textContent = "חשבון Google אינו מחובר.";
      disconnectBtn.classList.add("hidden");
      connectBtn.classList.remove("hidden");
      connectBtn.textContent = "חבר חשבון Google";
    }

    await updatePushStatusUi();

    levelGmail.value = data.preferences.gmailLevel || "off";
    levelCalendar.value = data.preferences.calendarLevel || "off";
    levelTasks.value = data.preferences.tasksLevel || "off";
    if (levelDrive) {
      levelDrive.value = data.preferences.driveLevel || "off";
    }
    if (toggleVoice) {
      toggleVoice.checked = data.preferences.voiceEnabled !== false;
    }
    if (toggleMemory) {
      toggleMemory.checked = data.preferences.memoryEnabled !== false;
    }
    blackBoxEnabled = data.preferences.blackBoxEnabled !== false;
    if (toggleBlackBox) {
      toggleBlackBox.checked = blackBoxEnabled;
    }
    if (chatRetentionSelect) {
      const days = data.preferences.chatRetentionDays;
      chatRetentionSelect.value =
        days === 0 || days === 7 || days === 30 || days === 90 ?
          String(days) :
          "90";
    }
    toggleFamily.checked = Boolean(data.preferences.familySharedEnabled);

    upgradeCalLink.classList.toggle("hidden", gl.calendar === "act");
    upgradeTasksLink.classList.toggle("hidden", gl.tasks === "act");
    if (upgradeDriveLink) {
      upgradeDriveLink.classList.toggle("hidden", gl.drive === "act");
    }
    activeExpensesSheetId = data.preferences.expensesSheetId || null;
    if (manageDriveFilesLink) {
      manageDriveFilesLink.classList.toggle("hidden", gl.drive !== "act");
    }
    if (expensesSettingsBlock) {
      expensesSettingsBlock.classList.toggle("hidden", gl.drive !== "act");
    }
    if (expensesFolderLabel) {
      const fName = data.preferences.expensesReceiptsFolderName;
      expensesFolderLabel.textContent = fName ?
        `תיקיית שמירה: ${fName}` :
        "תיקיית שמירה: קבלות (לפי שנה) ב-TikTak AI Assistant";
    }
    if (expensesResetFolderBtn) {
      expensesResetFolderBtn.classList.toggle(
        "hidden",
        !data.preferences.expensesReceiptsFolderId
      );
    }
    if (expensesSheetSelect && gl.drive === "act") {
      try {
        const dfRes = await fetch("/assistant/api/drive/files", {
          credentials: "same-origin",
        });
        if (dfRes.ok) {
          const dfData = await dfRes.json();
          const sheets = (dfData.files || []).filter((f) => f.fileType === "sheet");
          expensesSheetSelect.textContent = "";
          const noneOpt = document.createElement("option");
          noneOpt.value = "";
          noneOpt.textContent = "לא נבחר גיליון הוצאות";
          expensesSheetSelect.appendChild(noneOpt);
          for (const s of sheets) {
            const opt = document.createElement("option");
            opt.value = s.fileId;
            opt.textContent = s.name;
            expensesSheetSelect.appendChild(opt);
          }
          expensesSheetSelect.value = data.preferences.expensesSheetId || "";
        }
      } catch {
        // ignore non-fatal sheet list fetch error
      }
    }

    const hasExcessScope =
      (gl.calendar === "act" && levelCalendar.value !== "act") ||
      (gl.tasks === "act" && levelTasks.value !== "act") ||
      (gl.drive === "act" && levelDrive && levelDrive.value === "off");
    reduceBtn.classList.toggle("hidden", !hasExcessScope);
  }

  async function loadDriveFiles() {
    if (!driveFilesListEl) return;
    const res = await fetch("/assistant/api/drive/files", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) return;
    const data = await res.json();
    driveFilesListEl.textContent = "";

    if (driveAddFileBtn) {
      driveAddFileBtn.classList.toggle("hidden", !data.driveConnected);
    }

    if (!data.driveConnected) {
      const wrap = document.createElement("div");
      wrap.className = "muted";
      const p = document.createElement("p");
      p.textContent =
        "גישה לתיקיית Google Drive עדיין לא אושרה. ניתן לאשר גישה מוגבלת לתיקיית העוזר בלבד (drive.file) בהגדרות.";
      const link = document.createElement("a");
      link.href = "/assistant/oauth/start?upgrade=drive_file";
      link.className = "btn btn-sm primary";
      link.textContent = "חבר תיקיית Google Drive";
      wrap.appendChild(p);
      wrap.appendChild(link);
      driveFilesListEl.appendChild(wrap);
      return;
    }

    if (!data.files || data.files.length === 0) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent =
        "אין קבצי Google Drive מורשים עדיין. בקש/י בצ׳אט ליצור קובץ חדש או לחץ/י על \"+ הוסף קובץ לעוזר\".";
      driveFilesListEl.appendChild(empty);
      return;
    }

    const icons = {sheet: "📊", doc: "📝", slides: "📽️"};
    const buildDriveRow = (f) => {
      const row = document.createElement("div");
      row.className = "drive-file-item";

      const meta = document.createElement("div");
      meta.className = "drive-file-meta";

      const icon = document.createElement("span");
      icon.className = "drive-type-icon";
      icon.textContent = icons[f.fileType] || "📄";

      const txt = document.createElement("div");
      txt.className = "drive-file-text";

      const nameEl = document.createElement("span");
      nameEl.className = "drive-file-name";
      nameEl.textContent = f.name;

      const dateEl = document.createElement("span");
      dateEl.className = "muted drive-file-date";
      const ms = Date.parse(f.modifiedTime);
      dateEl.textContent = Number.isNaN(ms) ? "" : `עודכן: ${formatDateLabel(ms)}`;

      txt.appendChild(nameEl);
      txt.appendChild(dateEl);
      meta.appendChild(icon);
      meta.appendChild(txt);

      const actions = document.createElement("div");
      actions.className = "drive-file-actions";

      if (f.webViewLink && /^https:\/\//.test(f.webViewLink)) {
        const openLink = document.createElement("a");
        openLink.className = "btn btn-sm ghost";
        openLink.href = f.webViewLink;
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.textContent = "פתח ב-Google ↗";
        actions.appendChild(openLink);
      }

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "btn btn-sm danger";
      rmBtn.textContent = "הסר";
      rmBtn.addEventListener("click", async () => {
        rmBtn.disabled = true;
        const delRes = await fetch(
          `/assistant/api/drive/files/${encodeURIComponent(f.fileId)}`,
          {method: "DELETE", credentials: "same-origin"}
        );
        if (delRes.ok) {
          showBanner("הגישה לקובץ הוסרה (הקובץ המקורי נשאר ב-Drive שלך).", false);
          await loadDriveFiles();
        } else {
          rmBtn.disabled = false;
          showBanner("שגיאה בהסרת הקובץ.", true);
        }
      });
      actions.appendChild(rmBtn);

      row.appendChild(meta);
      row.appendChild(actions);
      return row;
    };

    const expenseSheets = activeExpensesSheetId ?
      (data.files || []).filter(
        (f) => f.fileType === "sheet" && f.fileId === activeExpensesSheetId
      ) :
      [];
    if (expensesDocsSection && expensesDocsListEl) {
      expensesDocsListEl.textContent = "";
      const hasExpenseSheets = expenseSheets.length > 0;
      expensesDocsSection.classList.toggle("hidden", !hasExpenseSheets);
      for (const f of expenseSheets) {
        expensesDocsListEl.appendChild(buildDriveRow(f));
      }
    }

    const otherDriveFiles = (data.files || []).filter(
      (f) => !expenseSheets.some((es) => es.fileId === f.fileId)
    );
    for (const f of otherDriveFiles) {
      driveFilesListEl.appendChild(buildDriveRow(f));
    }
  }

  async function openGoogleDrivePicker() {
    if (!driveAddFileBtn) return;
    driveAddFileBtn.disabled = true;
    try {
      const tokenRes = await fetch("/assistant/api/drive/picker-token", {
        method: "POST",
        credentials: "same-origin",
      });
      if (!tokenRes.ok) {
        const err = await tokenRes.json().catch(() => ({}));
        showBanner(
          err.error === "DRIVE_SCOPE_MISSING" ?
            "יש לאשר גישה ל-Google Drive בהגדרות תחילה." :
            "לא ניתן לפתוח את Google Picker כרגע.",
          true
        );
        return;
      }
      const {accessToken, apiKey, appId} = await tokenRes.json();

      if (!window.gapi) {
        showBanner("ספריית Google Picker עדיין בטעינה, נסה/י שוב בעוד רגע.", true);
        return;
      }

      await new Promise((resolve, reject) => {
        window.gapi.load("picker", {
          callback: resolve,
          onerror: reject,
        });
      });

      const view = new window.google.picker.DocsView()
        .setIncludeFolders(false)
        .setMimeTypes(
          "application/vnd.google-apps.spreadsheet," +
            "application/vnd.google-apps.document," +
            "application/vnd.google-apps.presentation"
        );

      const picker = new window.google.picker.PickerBuilder()
        .enableFeature(window.google.picker.Feature.MULTISELECT_ENABLED)
        .setAppId(appId)
        .setOAuthToken(accessToken)
        .setDeveloperKey(apiKey)
        .addView(view)
        .setCallback(async (pickData) => {
          if (
            pickData.action !== window.google.picker.Action.PICKED ||
            !Array.isArray(pickData.docs) ||
            pickData.docs.length === 0
          ) {
            return;
          }
          const fileIds = pickData.docs
            .map((d) => d.id)
            .filter((id) => typeof id === "string" && id.length >= 5);
          if (fileIds.length === 0) return;

          const attachRes = await fetch("/assistant/api/drive/files/attach", {
            method: "POST",
            credentials: "same-origin",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({fileIds}),
          });
          if (attachRes.ok) {
            const attachedData = await attachRes.json();
            const count = (attachedData.attached || []).length;
            showBanner(
              count > 0 ?
                `${count} קבצים נוספו לתיקיית העוזר בהצלחה.` :
                "לא נוספו קבצים נתמכים (Sheets / Docs / Slides בלבד).",
              count === 0
            );
            await loadDriveFiles();
          } else {
            showBanner("שגיאה בצירוף הקבצים לתיקיית העוזר.", true);
          }
        })
        .build();

      picker.setVisible(true);
    } catch {
      showBanner("שגיאה בפתיחת Google Picker.", true);
    } finally {
      driveAddFileBtn.disabled = false;
    }
  }

  if (driveAddFileBtn) {
    driveAddFileBtn.addEventListener("click", () => {
      openGoogleDrivePicker();
    });
  }

  if (manageDriveFilesLink) {
    manageDriveFilesLink.addEventListener("click", () => {
      tabDocs.click();
    });
  }

  async function openSettingsDrivePicker({btn, buildView, onPicked}) {
    if (!btn) return;
    btn.disabled = true;
    showBanner("פותח את Google Picker...", false);
    try {
      const tokenRes = await fetch("/assistant/api/drive/picker-token", {
        method: "POST",
        credentials: "same-origin",
      });
      if (!tokenRes.ok) {
        const err = await tokenRes.json().catch(() => ({}));
        const msg =
          err.error === "DRIVE_SCOPE_MISSING" ?
            "יש לאשר גישה ל-Google Drive בהגדרות תחילה." :
            "לא ניתן לפתוח את Google Picker כרגע.";
        showBanner(msg, true);
        showPrefsFeedback(msg, true);
        return;
      }
      const {accessToken, apiKey, appId} = await tokenRes.json();
      if (!window.gapi || !window.gapi.load) {
        const msg = "ספריית Google Picker עדיין בטעינה, נסה/י שוב בעוד רגע.";
        showBanner(msg, true);
        showPrefsFeedback(msg, true);
        return;
      }
      await new Promise((resolve, reject) => {
        window.gapi.load("picker", {callback: resolve, onerror: reject});
      });
      const view = buildView();
      const picker = new window.google.picker.PickerBuilder()
        .setAppId(appId)
        .setOAuthToken(accessToken)
        .setDeveloperKey(apiKey)
        .setLocale("he")
        .addView(view)
        .setCallback(async (pickData) => {
          if (
            pickData.action !== window.google.picker.Action.PICKED ||
            !Array.isArray(pickData.docs) ||
            pickData.docs.length === 0
          ) {
            return;
          }
          await onPicked(pickData.docs[0]);
        })
        .build();
      picker.setVisible(true);
    } catch {
      const msg = "שגיאה בפתיחת Google Picker.";
      showBanner(msg, true);
      showPrefsFeedback(msg, true);
    } finally {
      btn.disabled = false;
    }
  }

  if (expensesPickFolderBtn) {
    expensesPickFolderBtn.addEventListener("click", () => {
      openSettingsDrivePicker({
        btn: expensesPickFolderBtn,
        buildView: () =>
          new window.google.picker.DocsView()
            .setIncludeFolders(true)
            .setSelectFolderEnabled(true)
            .setMimeTypes("application/vnd.google-apps.folder"),
        onPicked: async (doc) => {
          const setRes = await fetch("/assistant/api/drive/expenses-folder", {
            method: "POST",
            credentials: "same-origin",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({folderId: doc.id}),
          });
          if (setRes.ok) {
            showBanner("תיקיית שמירת הקבלות עודכנה.", false);
            showPrefsFeedback("תיקיית שמירת הקבלות עודכנה.", false);
            await loadPreferences();
          } else {
            showBanner("בחירת התיקייה נכשלה.", true);
            showPrefsFeedback("בחירת התיקייה נכשלה.", true);
          }
        },
      });
    });
  }

  if (expensesResetFolderBtn) {
    expensesResetFolderBtn.addEventListener("click", async () => {
      const r = await fetch("/assistant/api/drive/expenses-folder", {
        method: "POST",
        credentials: "same-origin",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({folderId: null}),
      });
      if (r.ok) {
        const msg = "תיקיית הקבלות אופסה לברירת המחדל (קבלות לפי שנה).";
        showBanner(msg, false);
        showPrefsFeedback(msg, false);
        await loadPreferences();
      }
    });
  }

  if (expensesCreateSheetBtn) {
    expensesCreateSheetBtn.addEventListener("click", async () => {
      const origLabel = expensesCreateSheetBtn.textContent;
      expensesCreateSheetBtn.disabled = true;
      expensesCreateSheetBtn.textContent = "יוצר גיליון...";
      showBanner("יוצר גיליון הוצאות חדש ב-TikTak AI Assistant...", false);
      try {
        const r = await fetch("/assistant/api/drive/expenses-sheet/create", {
          method: "POST",
          credentials: "same-origin",
        });
        if (r.ok) {
          const created = await r.json();
          const okMsg = `הגיליון "${created.name}" נוצר ונבחר כגיליון הוצאות.`;
          showBanner(okMsg, false);
          showPrefsFeedback(okMsg, false);
          await loadPreferences();
          if (driveFilesListEl) await loadDriveFiles();
        } else {
          showBanner("יצירת גיליון ההוצאות נכשלה.", true);
          showPrefsFeedback("יצירת גיליון ההוצאות נכשלה.", true);
        }
      } catch {
        showBanner("שגיאה ביצירת גיליון ההוצאות.", true);
        showPrefsFeedback("שגיאה ביצירת גיליון ההוצאות.", true);
      } finally {
        expensesCreateSheetBtn.disabled = false;
        expensesCreateSheetBtn.textContent = origLabel;
      }
    });
  }

  if (expensesPickSheetBtn) {
    expensesPickSheetBtn.addEventListener("click", () => {
      openSettingsDrivePicker({
        btn: expensesPickSheetBtn,
        buildView: () =>
          new window.google.picker.DocsView()
            .setIncludeFolders(false)
            .setMimeTypes("application/vnd.google-apps.spreadsheet"),
        onPicked: async (doc) => {
          const sheetId = doc.id;
          const attachRes = await fetch("/assistant/api/drive/files/attach", {
            method: "POST",
            credentials: "same-origin",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({fileIds: [sheetId]}),
          });
          if (!attachRes.ok) {
            showBanner("חיבור הגיליון נכשל.", true);
            showPrefsFeedback("חיבור הגיליון נכשל.", true);
            return;
          }
          const prefRes = await fetch("/assistant/api/preferences", {
            method: "POST",
            credentials: "same-origin",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({
              gmailLevel: levelGmail.value,
              calendarLevel: levelCalendar.value,
              tasksLevel: levelTasks.value,
              driveLevel: levelDrive ? levelDrive.value : "act",
              expensesSheetId: sheetId,
              voiceEnabled: toggleVoice ? toggleVoice.checked : true,
              memoryEnabled: toggleMemory ? toggleMemory.checked : true,
              chatRetentionDays: chatRetentionSelect ?
                Number(chatRetentionSelect.value) :
                90,
              familySharedEnabled: toggleFamily.checked,
            }),
          });
          if (prefRes.ok) {
            showBanner("גיליון ההוצאות חובר ונבחר.", false);
            showPrefsFeedback("גיליון ההוצאות חובר ונבחר.", false);
            await loadPreferences();
            if (driveFilesListEl) await loadDriveFiles();
          } else {
            showBanner("שמירת גיליון ההוצאות נכשלה.", true);
            showPrefsFeedback("שמירת גיליון ההוצאות נכשלה.", true);
          }
        },
      });
    });
  }

  async function loadDocumentsList() {
    const res = await fetch("/assistant/api/documents", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) return;
    const data = await res.json();
    docsListEl.textContent = "";
    if (!data.documents || data.documents.length === 0) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "אין מסמכים שמורים עדיין. בקש/י בצ׳אט לתכנן טיול או לחקור נושא.";
      docsListEl.appendChild(empty);
      return;
    }
    for (const d of data.documents) {
      const row = document.createElement("div");
      row.className = "doc-item";
      const t = document.createElement("strong");
      t.textContent = d.title;
      const dt = document.createElement("span");
      dt.className = "muted";
      dt.textContent = formatDateLabel(d.updatedAtMs);
      row.appendChild(t);
      row.appendChild(dt);
      row.addEventListener("click", () => openDocument(d.docId));
      docsListEl.appendChild(row);
    }
  }

  async function openDocument(docId) {
    const res = await fetch(
      `/assistant/api/documents/${encodeURIComponent(docId)}`,
      {credentials: "same-origin", cache: "no-store"}
    );
    if (!res.ok) return;
    activeDoc = await res.json();
    docsListView.classList.add("hidden");
    docViewer.classList.remove("hidden");
    docEditor.classList.add("hidden");
    docPrintable.classList.remove("hidden");

    docViewTitle.textContent = activeDoc.title;
    renderRichMarkdown(docViewBody, activeDoc.content);
    docViewSources.textContent = "";
    if (activeDoc.sources && activeDoc.sources.length > 0) {
      const h = document.createElement("strong");
      h.textContent = "מקורות:";
      docViewSources.appendChild(h);
      for (const s of activeDoc.sources) {
        if (s.url && s.url.startsWith("https://")) {
          const a = document.createElement("a");
          a.href = s.url;
          a.target = "_blank";
          a.rel = "noreferrer noopener";
          a.textContent = s.title || s.url;
          docViewSources.appendChild(a);
        }
      }
    }
  }

  async function loadMemories() {
    if (!memoriesListEl) return;
    const res = await fetch("/assistant/api/memories", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) return;
    const data = await res.json();
    const items = data.memories || [];
    memoriesListEl.textContent = "";
    if (items.length === 0) {
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent = "עדיין לא נשמרו פריטים בזיכרון האישי.";
      memoriesListEl.appendChild(p);
      return;
    }
    for (const mem of items) {
      const row = document.createElement("div");
      row.className = "memory-item";

      const txt = document.createElement("span");
      txt.className = "memory-item-text";
      txt.textContent = mem.text;
      row.appendChild(txt);

      const actions = document.createElement("div");
      actions.className = "actions";

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn ghost";
      editBtn.textContent = "ערוך";
      editBtn.addEventListener("click", async () => {
        const next = window.prompt("עריכת זיכרון אישי:", mem.text);
        if (next === null) return;
        const trimmed = next.trim();
        if (!trimmed) return;
        const r = await fetch(
          `/assistant/api/memories/${encodeURIComponent(mem.memoryId)}`,
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({text: trimmed}),
          }
        );
        if (r.ok) {
          showPrefsFeedback("הזיכרון עודכן.", false);
          await loadMemories();
        } else {
          showPrefsFeedback("עדכון הזיכרון נכשל (אורך/תוכן לא תקין).", true);
        }
      });
      actions.appendChild(editBtn);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn danger";
      delBtn.textContent = "מחק";
      delBtn.addEventListener("click", async () => {
        const r = await fetch(
          `/assistant/api/memories/${encodeURIComponent(mem.memoryId)}`,
          {method: "DELETE", credentials: "same-origin"}
        );
        if (r.ok) {
          showPrefsFeedback("הזיכרון נמחק.", false);
          await loadMemories();
        }
      });
      actions.appendChild(delBtn);

      row.appendChild(actions);
      memoriesListEl.appendChild(row);
    }
  }

  if (memoryAddBtn) {
    memoryAddBtn.addEventListener("click", async () => {
      const raw = (memoryAddInput?.value || "").trim();
      if (!raw) return;
      memoryAddBtn.disabled = true;
      const r = await fetch("/assistant/api/memories", {
        method: "POST",
        credentials: "same-origin",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({text: raw}),
      });
      memoryAddBtn.disabled = false;
      if (r.ok) {
        if (memoryAddInput) memoryAddInput.value = "";
        showPrefsFeedback("נשמר בזיכרון האישי.", false);
        await loadMemories();
      } else {
        showPrefsFeedback("שמירה נכשלה (מקסימום 50 פריטים / 300 תווים, ללא סיסמאות).", true);
      }
    });
  }

  if (memoryPurgeBtn) {
    memoryPurgeBtn.addEventListener("click", async () => {
      const r = await fetch("/assistant/api/memories", {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (r.ok) {
        showPrefsFeedback("כל הזיכרון האישי נמחק.", false);
        await loadMemories();
      }
    });
  }

  if (chatClearBtn) {
    chatClearBtn.addEventListener("click", async () => {
      if (
        !window.confirm(
          "למחוק את כל היסטוריית הצ׳אט? מסמכים וזיכרון אישי לא יימחקו."
        )
      ) {
        return;
      }
      const r = await fetch("/assistant/api/chat", {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (r.ok) {
        clearChatCache();
        renderMessages([]);
        showPrefsFeedback("היסטוריית הצ׳אט נוקתה.", false);
      } else {
        showPrefsFeedback("ניקוי הצ׳אט נכשל.", true);
      }
    });
  }

  async function loadRoutines() {
    if (!routinesListEl) return;
    const res = await fetch("/assistant/api/routines", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) return;
    const data = await res.json();
    routinesListEl.textContent = "";
    const routines = data.routines || [];
    if (routines.length === 0) {
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent = "אין רוטינות מתוזמנות עדיין.";
      routinesListEl.appendChild(p);
      return;
    }
    const dayNames = ["א׳", "ב׳", "ג׳", "ד׳", "ה׳", "ו׳", "ש׳"];
    for (const r of routines) {
      const item = document.createElement("div");
      item.className = "routine-item";

      const head = document.createElement("div");
      head.className = "routine-item-head";
      const title = document.createElement("strong");
      title.textContent = r.title;
      const sched = document.createElement("span");
      sched.className = "muted";
      const daysTxt = (r.days || []).map((d) => dayNames[d] || d).join(",");
      sched.textContent = `${r.time} (${daysTxt}) · ${r.enabled ? "פעיל" : "מושהה"}`;
      head.appendChild(title);
      head.appendChild(sched);
      item.appendChild(head);

      const pr = document.createElement("div");
      pr.className = "routine-item-prompt";
      pr.textContent = r.prompt;
      item.appendChild(pr);

      const btns = document.createElement("div");
      btns.className = "actions";

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "btn ghost";
      toggleBtn.textContent = r.enabled ? "השהה" : "הפעל";
      toggleBtn.addEventListener("click", async () => {
        await fetch(`/assistant/api/routines/${encodeURIComponent(r.routineId)}`, {
          method: "PATCH",
          credentials: "same-origin",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({enabled: !r.enabled}),
        });
        await loadRoutines();
    await loadMemories();
      });

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn ghost";
      editBtn.textContent = "ערוך שעה";
      editBtn.addEventListener("click", async () => {
        const nextTime = window.prompt("שעה חדשה (HH:MM):", r.time);
        if (!nextTime || !/^([01]\d|2[0-3]):[0-5]\d$/.test(nextTime.trim())) {
          return;
        }
        await fetch(`/assistant/api/routines/${encodeURIComponent(r.routineId)}`, {
          method: "PATCH",
          credentials: "same-origin",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({time: nextTime.trim()}),
        });
        await loadRoutines();
    await loadMemories();
      });

      const runBtn = document.createElement("button");
      runBtn.type = "button";
      runBtn.className = "btn ghost";
      runBtn.textContent = "הרץ עכשיו";
      runBtn.addEventListener("click", async () => {
        await fetch(
          `/assistant/api/routines/${encodeURIComponent(r.routineId)}/run`,
          {method: "POST", credentials: "same-origin"}
        );
        showPrefsFeedback("הרוטינה הופעלה ברקע.", false);
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn danger";
      delBtn.textContent = "מחק";
      delBtn.addEventListener("click", async () => {
        await fetch(
          `/assistant/api/routines/${encodeURIComponent(r.routineId)}`,
          {method: "DELETE", credentials: "same-origin"}
        );
        await loadRoutines();
    await loadMemories();
      });

      btns.appendChild(toggleBtn);
      btns.appendChild(editBtn);
      btns.appendChild(runBtn);
      btns.appendChild(delBtn);
      item.appendChild(btns);
      routinesListEl.appendChild(item);
    }
  }

  tabChat.addEventListener("click", () => {
    tabChat.classList.add("active");
    tabDocs.classList.remove("active");
    tabSettings.classList.remove("active");
    chatCard.classList.remove("hidden");
    docsCard.classList.add("hidden");
    settingsCard.classList.add("hidden");
  });

  tabDocs.addEventListener("click", async () => {
    tabDocs.classList.add("active");
    tabChat.classList.remove("active");
    tabSettings.classList.remove("active");
    docsCard.classList.remove("hidden");
    chatCard.classList.add("hidden");
    settingsCard.classList.add("hidden");
    docsListView.classList.remove("hidden");
    docViewer.classList.add("hidden");
    await Promise.all([loadDriveFiles(), loadDocumentsList()]);
  });

  tabSettings.addEventListener("click", async () => {
    tabSettings.classList.add("active");
    tabChat.classList.remove("active");
    tabDocs.classList.remove("active");
    settingsCard.classList.remove("hidden");
    chatCard.classList.add("hidden");
    docsCard.classList.add("hidden");
    await loadRoutines();
    await loadMemories();
  });

  docBackBtn.addEventListener("click", async () => {
    docViewer.classList.add("hidden");
    docsListView.classList.remove("hidden");
    await loadDocumentsList();
  });

  docPrintBtn.addEventListener("click", () => window.print());

  docCopyBtn.addEventListener("click", async () => {
    if (!activeDoc) return;
    await navigator.clipboard.writeText(`${activeDoc.title}\n\n${activeDoc.content}`);
    showBanner("המסמך הועתק ללוח.", false);
  });

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  docDlBtn.addEventListener("click", () => {
    if (!activeDoc) return;
    const bodyHtml = escapeHtml(activeDoc.content)
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .split(/\r?\n/)
      .map((line) => {
        const t = line.trim();
        if (!t) return "<br/>";
        if (t.startsWith("### ")) return `<h3>${t.slice(4)}</h3>`;
        if (t.startsWith("## ") || t.startsWith("# ")) {
          return `<h2>${t.replace(/^#{1,2}\s+/, "")}</h2>`;
        }
        if (t.startsWith("- ") || t.startsWith("* ")) {
          return `<p style="margin:2px 0;">• ${t.slice(2)}</p>`;
        }
        return `<p style="margin:4px 0;">${t}</p>`;
      })
      .join("\n");

    const sourcesHtml = (activeDoc.sources || [])
      .filter((s) => s.url && s.url.startsWith("https://"))
      .map(
        (s) =>
          `<li><a href="${escapeHtml(s.url)}">${escapeHtml(s.title || s.url)}</a></li>`
      )
      .join("");

    const wordDoc =
      "<html xmlns:o='urn:schemas-microsoft-com:office:office' " +
      "xmlns:w='urn:schemas-microsoft-com:office:word' dir='rtl' lang='he'>" +
      "<head><meta charset='utf-8'><title>" +
      escapeHtml(activeDoc.title) +
      "</title></head><body style='font-family:Arial,sans-serif;direction:rtl;'>" +
      `<h1>${escapeHtml(activeDoc.title)}</h1>` +
      bodyHtml +
      (sourcesHtml ? `<h3>מקורות</h3><ul>${sourcesHtml}</ul>` : "") +
      "</body></html>";

    const blob = new Blob(["\ufeff", wordDoc], {
      type: "application/msword;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeDoc.title.slice(0, 40)}.doc`;
    a.click();
    URL.revokeObjectURL(url);
  });

  docEditBtn.addEventListener("click", () => {
    if (!activeDoc) return;
    docEditTitle.value = activeDoc.title;
    docEditContent.value = activeDoc.content;
    docPrintable.classList.add("hidden");
    docEditor.classList.remove("hidden");
  });

  docCancelEditBtn.addEventListener("click", () => {
    docEditor.classList.add("hidden");
    docPrintable.classList.remove("hidden");
  });

  docSaveBtn.addEventListener("click", async () => {
    if (!activeDoc) return;
    const r = await fetch(
      `/assistant/api/documents/${encodeURIComponent(activeDoc.docId)}`,
      {
        method: "PATCH",
        credentials: "same-origin",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
          title: docEditTitle.value.trim(),
          content: docEditContent.value.trim(),
        }),
      }
    );
    if (r.ok) {
      await openDocument(activeDoc.docId);
      showBanner("המסמך עודכן.", false);
    }
  });

  docDelBtn.addEventListener("click", async () => {
    if (!activeDoc) return;
    const r = await fetch(
      `/assistant/api/documents/${encodeURIComponent(activeDoc.docId)}`,
      {method: "DELETE", credentials: "same-origin"}
    );
    if (r.ok) {
      docViewer.classList.add("hidden");
      docsListView.classList.remove("hidden");
      await loadDocumentsList();
    }
  });

  function stopVoiceTimer() {
    if (voiceInterval) clearInterval(voiceInterval);
    voiceInterval = null;
    voiceBar.classList.add("hidden");
    micBtn.textContent = "🎤";
  }

  micBtn.addEventListener("click", async () => {
    if (mediaRecorder && mediaRecorder.state === "recording") {
      voiceCanceled = false;
      mediaRecorder.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      showBanner("הדפדפן אינו תומך בהקלטה. ניתן להשתמש בהכתבת המקלדת.", true);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio: true});
      const mimeType = MediaRecorder.isTypeSupported("audio/mp4") ?
        "audio/mp4" :
        "audio/webm";
      audioChunks = [];
      voiceCanceled = false;
      mediaRecorder = new MediaRecorder(stream, {mimeType});
      voiceStartMs = Date.now();
      micBtn.textContent = "⏹";
      voiceBar.classList.remove("hidden");
      voiceTimerEl.textContent = "00:00 / 02:00";

      voiceInterval = setInterval(() => {
        const sec = Math.floor((Date.now() - voiceStartMs) / 1000);
        const mm = String(Math.floor(sec / 60)).padStart(2, "0");
        const ss = String(sec % 60).padStart(2, "0");
        voiceTimerEl.textContent = `${mm}:${ss} / 02:00`;
        if (sec >= 120 && mediaRecorder?.state === "recording") {
          mediaRecorder.stop();
        }
      }, 500);

      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) audioChunks.push(ev.data);
      };

      mediaRecorder.onstop = async () => {
        stopVoiceTimer();
        stream.getTracks().forEach((t) => t.stop());
        if (voiceCanceled || audioChunks.length === 0) return;

        const durationSec = Math.max(
          1,
          Math.min(120, Math.round((Date.now() - voiceStartMs) / 1000))
        );
        const blob = new Blob(audioChunks, {type: mimeType});
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = "";
        for (let i = 0; i < bytes.length; i++) {
          bin += String.fromCharCode(bytes[i]);
        }
        const audioBase64 = btoa(bin);

        micBtn.disabled = true;
        showVoiceTranscribingBubble(durationSec);
        let r;
        try {
          r = await fetch("/assistant/api/voice/transcribe", {
            method: "POST",
            credentials: "same-origin",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({audioBase64, mimeType, durationSec}),
          });
        } catch (_err) {
          removeVoiceTranscribingBubble();
          micBtn.disabled = false;
          showBanner("התמלול נכשל. נסה שוב.", true);
          return;
        }
        removeVoiceTranscribingBubble();
        micBtn.disabled = false;

        if (r.ok) {
          const data = await r.json();
          const transcript = (data.transcript || "").trim();
          if (transcript) {
            chatInput.value = transcript;
            lastInputWasVoice = true;
            autoResizeChatInput();
            updateComposerState();
            if (chatForm.requestSubmit) {
              chatForm.requestSubmit();
            } else {
              chatForm.dispatchEvent(new Event("submit", {cancelable: true}));
            }
          } else {
            showBanner("לא זוהה דיבור בהקלטה.", true);
          }
        } else if (r.status === 429) {
          showBanner("חרגת מהמכסה היומית לתמלול קולי (30 דקות ביום).", true);
        } else {
          showBanner("התמלול נכשל. נסה שוב.", true);
        }
      };

      mediaRecorder.start();
    } catch (_err) {
      showBanner("אין הרשאה למיקרופון. ניתן להשתמש בהכתבת המקלדת.", true);
    }
  });

  voiceCancelBtn.addEventListener("click", () => {
    voiceCanceled = true;
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    } else {
      stopVoiceTimer();
    }
  });

  const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
  const ALLOWED_ATTACHMENT_MIMES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "application/pdf",
    "text/plain",
    "text/csv",
    "text/markdown",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ]);
  let stagedAttachment = null;
  let isAssistantWorking = false;

  function updateComposerState() {
    if (isAssistantWorking) {
      micBtn.classList.add("hidden");
      chatSendBtn.classList.add("hidden");
      cameraBtn.classList.add("hidden");
      if (chatStopBtn) chatStopBtn.classList.remove("hidden");
      return;
    }
    if (chatStopBtn) chatStopBtn.classList.add("hidden");
    const isActive =
      (chatInput.value || "").trim().length > 0 || Boolean(stagedAttachment);
    micBtn.classList.toggle("hidden", isActive);
    chatSendBtn.classList.toggle("hidden", !isActive);
    cameraBtn.classList.toggle("hidden", isActive);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function inferMimeType(file) {
    if (file.type && ALLOWED_ATTACHMENT_MIMES.has(file.type)) {
      return file.type;
    }
    const lower = (file.name || "").toLowerCase();
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".pdf")) return "application/pdf";
    if (lower.endsWith(".txt")) return "text/plain";
    if (lower.endsWith(".csv")) return "text/csv";
    if (lower.endsWith(".md")) return "text/markdown";
    if (lower.endsWith(".doc")) return "application/msword";
    if (lower.endsWith(".docx")) {
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    }
    return file.type || "";
  }

  function clearStagedAttachment() {
    stagedAttachment = null;
    attachmentThumb.src = "";
    attachmentThumb.classList.add("hidden");
    attachmentChipLabel.textContent = "";
    attachmentChip.classList.add("hidden");
    updateComposerState();
  }

  function compressImageToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxDim = 1280;
        let {width, height} = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(new Error("canvas"));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("img"));
      };
      img.src = url;
    });
  }

  async function stageAttachmentFile(file) {
    if (!file) return;
    const mimeType = inferMimeType(file);
    const isImage =
      mimeType.startsWith("image/") ||
      (file.type && file.type.startsWith("image/"));

    if (!isImage && file.size > MAX_ATTACHMENT_BYTES) {
      showBanner("הקובץ גדול מדי (מקסימום 5MB).", true);
      return;
    }
    if (!isImage && !ALLOWED_ATTACHMENT_MIMES.has(mimeType)) {
      showBanner("סוג קובץ זה אינו נתמך.", true);
      return;
    }

    if (isImage) {
      try {
        const dataUrl = await compressImageToDataUrl(file);
        const commaIdx = dataUrl.indexOf(",");
        const dataBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
        const approxBytes = Math.round((dataBase64.length * 3) / 4);
        if (!dataBase64 || approxBytes > MAX_ATTACHMENT_BYTES) {
          showBanner("התמונה גדולה מדי (מקסימום 5MB).", true);
          return;
        }
        stagedAttachment = {
          name: file.name || "photo.jpg",
          mimeType: "image/jpeg",
          dataBase64,
          byteSize: approxBytes,
        };
        attachmentThumb.src = dataUrl;
        attachmentThumb.classList.remove("hidden");
        attachmentChipLabel.textContent = "תמונה מצורפת";
        attachmentChip.classList.remove("hidden");
        updateComposerState();
        return;
      } catch (_err) {
        if (!ALLOWED_ATTACHMENT_MIMES.has(mimeType)) {
          showBanner("סוג תמונה זה אינו נתמך.", true);
          return;
        }
      }
    }

    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      const dataBase64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : "";
      if (!dataBase64) {
        showBanner("קריאת הקובץ נכשלה.", true);
        return;
      }
      stagedAttachment = {
        name: file.name || "attachment",
        mimeType,
        dataBase64,
        byteSize: file.size,
      };
      if (mimeType.startsWith("image/")) {
        attachmentThumb.src = result;
        attachmentThumb.classList.remove("hidden");
        attachmentChipLabel.textContent = "תמונה מצורפת";
      } else {
        attachmentThumb.src = "";
        attachmentThumb.classList.add("hidden");
        attachmentChipLabel.textContent = `📄 ${stagedAttachment.name} (${formatBytes(file.size)})`;
      }
      attachmentChip.classList.remove("hidden");
      updateComposerState();
    };
    reader.onerror = () => {
      showBanner("קריאת הקובץ נכשלה.", true);
    };
    reader.readAsDataURL(file);
  }

  cameraBtn.addEventListener("click", () => {
    attachmentMenu.classList.add("hidden");
    fileCameraInput.click();
  });

  attachBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    attachmentMenu.classList.toggle("hidden");
  });

  attOptCamera.addEventListener("click", () => {
    attachmentMenu.classList.add("hidden");
    fileCameraInput.click();
  });

  attOptGallery.addEventListener("click", () => {
    attachmentMenu.classList.add("hidden");
    fileGalleryInput.click();
  });

  attOptDoc.addEventListener("click", () => {
    attachmentMenu.classList.add("hidden");
    fileDocInput.click();
  });

  [fileCameraInput, fileGalleryInput, fileDocInput].forEach((inputEl) => {
    inputEl.addEventListener("change", (ev) => {
      const file = ev.target.files && ev.target.files[0];
      ev.target.value = "";
      stageAttachmentFile(file);
    });
  });

  attachmentRemoveBtn.addEventListener("click", clearStagedAttachment);

  document.addEventListener("click", (ev) => {
    if (
      !attachmentMenu.classList.contains("hidden") &&
      !attachmentMenu.contains(ev.target) &&
      ev.target !== attachBtn
    ) {
      attachmentMenu.classList.add("hidden");
    }
  });

  function autoResizeChatInput() {
    chatInput.style.height = "auto";
    chatInput.style.height = `${Math.min(chatInput.scrollHeight, 100)}px`;
  }

  chatInput.addEventListener("input", () => {
    autoResizeChatInput();
    updateComposerState();
  });

  updateComposerState();

  if (chatStopBtn) {
    chatStopBtn.addEventListener("click", async () => {
      chatStopBtn.disabled = true;
      try {
        await fetch("/assistant/api/chat/cancel", {
          method: "POST",
          credentials: "same-origin",
        });
      } catch (_err) {
        // Ignore network error on cancel
      } finally {
        chatStopBtn.disabled = false;
        stopReplyPolling();
        appendBubble("model", "הבקשה בוטלה.", Date.now());
      }
    });
  }

  chatForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isAssistantWorking) {
      showBanner("העוזר עדיין מעבד את הבקשה הקודמת.", true);
      return;
    }
    const text = (chatInput.value || "").trim();
    if (!text && !stagedAttachment) return;

    const messageId = crypto.randomUUID();
    const usedVoice = lastInputWasVoice;
    const attachmentToSend = stagedAttachment;
    lastInputWasVoice = false;
    chatInput.value = "";
    clearStagedAttachment();
    autoResizeChatInput();
    updateComposerState();
    chatInput.blur();

    const displayUserText = attachmentToSend ?
      text ?
        `[קובץ מצורף] ${text}` :
        "[קובץ מצורף]" :
      text;
    const prevCount = chatMessagesEl.querySelectorAll(".msg-bubble").length;
    appendBubble("user", displayUserText, Date.now());
    showTempAckBubble(usedVoice);
    showAssistantWorkingBubble();

    const payload = {
      messageId,
      text,
      ...(attachmentToSend ?
        {
          attachment: {
            name: attachmentToSend.name,
            mimeType: attachmentToSend.mimeType,
            dataBase64: attachmentToSend.dataBase64,
          },
        } :
        {}),
    };

    const res = await fetch("/assistant/api/chat", {
      method: "POST",
      credentials: "same-origin",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      removeAssistantWorkingBubble();
      if (res.status === 409) {
        showBanner("העוזר עדיין מעבד את הבקשה הקודמת.", true);
      } else {
        showBanner("שליחת ההודעה נכשלה.", true);
      }
      return;
    }

    startReplyPolling(prevCount + 2, usedVoice);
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
      await updatePushStatusUi();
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
        driveLevel: levelDrive ? levelDrive.value : "off",
        expensesSheetId:
          expensesSheetSelect && expensesSheetSelect.value ?
            expensesSheetSelect.value :
            null,
        voiceEnabled: toggleVoice ? toggleVoice.checked : true,
        memoryEnabled: toggleMemory ? toggleMemory.checked : true,
        blackBoxEnabled: toggleBlackBox ? toggleBlackBox.checked : true,
        chatRetentionDays: chatRetentionSelect ?
          Number(chatRetentionSelect.value) :
          90,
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
    clearChatCache();
    renderMessages([]);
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
      clearChatCache();
      renderMessages([]);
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

  document.addEventListener("visibilitychange", () => {
    if (
      document.visibilityState === "visible" &&
      appShell &&
      !appShell.classList.contains("hidden")
    ) {
      const now = Date.now();
      if (now - lastVisibilityLoadMs < 1500) return;
      lastVisibilityLoadMs = now;
      loadChatHistory();
    }
  });

  extractHashToken();
  if (window.location.search.includes("connected=1")) {
    showBanner("חשבון Google חובר בהצלחה!", false);
    history.replaceState(null, "", window.location.pathname);
  }
  const splashEl = document.getElementById("app-splash");
  if (splashEl) {
    let dismissed = false;
    const dismissSplash = () => {
      if (dismissed) return;
      dismissed = true;
      splashEl.classList.add("fade-out");
      setTimeout(() => splashEl.remove(), 380);
    };
    const splashVideo = document.getElementById("splash-video");
    if (splashVideo) {
      splashVideo.addEventListener("ended", dismissSplash, {once: true});
      splashVideo.addEventListener("error", dismissSplash, {once: true});
      const playPromise = splashVideo.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(dismissSplash);
      }
    }
    splashEl.addEventListener("click", dismissSplash, {once: true});
    setTimeout(dismissSplash, 5000);
  }

  hydrateFromChatCache();
  Promise.all([loadPreferences(), loadChatHistory()]);
})();
