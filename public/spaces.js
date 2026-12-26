/* Generic Spaces Engine (מרחבים) — Hebrew RTL PWA Renderer (Phase 1) */
(() => {
  "use strict";

  const SPACE_ICONS = [
    "📌", "💳", "📅", "🎂", "🛒", "💰", "✈️", "🏠",
    "🧵", "🎯", "📚", "💊", "🚗", "🧾", "⭐", "🗂️",
  ];

  const API_BASE = "/assistant/api/spaces";
  const SOURCE_LABELS = {
    gmail: "Gmail",
    calendar: "יומן",
    tasks: "משימות",
    user: "ידני",
  };
  const COLOR_CLASS = {
    green: "status-green",
    amber: "status-amber",
    red: "status-red",
    blue: "status-blue",
    gray: "status-gray",
  };
  const CURRENCY_SYM = {
    ILS: "₪",
    USD: "$",
    EUR: "€",
    OTHER: "",
  };

  const libraryView = document.getElementById("spaces-library-view");
  const detailView = document.getElementById("space-detail-view");
  const gridEl = document.getElementById("spaces-grid");
  const feedbackEl = document.getElementById("spaces-feedback");
  const createBtn = document.getElementById("spaces-create-btn");
  const backBtn = document.getElementById("space-back-btn");
  const addRecordBtn = document.getElementById("space-add-record-btn");
  const menuBtn = document.getElementById("space-menu-btn");
  const menuEl = document.getElementById("space-menu");
  const togglePauseBtn = document.getElementById("space-toggle-pause-btn");
  const deleteSpaceBtn = document.getElementById("space-delete-btn");
  const resumeInlineBtn = document.getElementById("space-resume-inline-btn");
  const titleRowEl = document.getElementById("space-detail-title-row");
  const pausedBannerEl = document.getElementById("space-paused-banner");
  const syncErrorBannerEl = document.getElementById("space-sync-error-banner");
  const syncPanelEl = document.getElementById("space-sync-panel");
  const summaryEl = document.getElementById("space-summary");
  const sectionsEl = document.getElementById("space-sections");
  const pillsEl = document.getElementById("space-status-pills");
  const recordsListEl = document.getElementById("space-records-list");
  const modalEl = document.getElementById("space-modal");
  const modalTitleEl = document.getElementById("space-modal-title");
  const modalBodyEl = document.getElementById("space-modal-body");
  const modalCloseBtn = document.getElementById("space-modal-close");

  let activeSpace = null;
  let activeRecords = [];
  let activeStatusFilter = "all";
  let feedbackTimer = null;
  let scanPollTimer = null;
  let wasScanActive = false;

  function stopScanPolling() {
    if (scanPollTimer) {
      clearTimeout(scanPollTimer);
      scanPollTimer = null;
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function showFeedback(message, isError) {
    if (!feedbackEl) return;
    feedbackEl.textContent = message;
    feedbackEl.className = `prefs-feedback visible ${isError ? "err" : "ok"}`;
    if (feedbackTimer) clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      feedbackEl.classList.remove("visible");
    }, 2800);
  }

  function buildQuery(space) {
    if (space && space.scope === "family_shared" && space.familyId) {
      return `?scope=family_shared&familyId=${encodeURIComponent(space.familyId)}`;
    }
    return "";
  }

  async function apiFetch(path, options) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: {"Content-Type": "application/json"},
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function sourceLabel(source) {
    return SOURCE_LABELS[source] || source || "מקור חיצוני";
  }

  function formatTimestamp(ts) {
    if (!ts) return "";
    const seconds = ts._seconds ?? ts.seconds;
    const d = typeof seconds === "number" ? new Date(seconds * 1000) : new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString("he-IL", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
  }

  function isPastIsoDate(iso) {
    if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return false;
    const today = new Date().toISOString().slice(0, 10);
    return iso.slice(0, 10) < today;
  }

  function daysUntilIso(iso) {
    if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return null;
    const target = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
    const todayStr = new Date().toISOString().slice(0, 10);
    const today = new Date(`${todayStr}T00:00:00Z`);
    return Math.round((target.getTime() - today.getTime()) / 86400000);
  }

  function openModal(title, builder) {
    modalTitleEl.textContent = title;
    modalBodyEl.textContent = "";
    builder(modalBodyEl);
    modalEl.classList.remove("hidden");
  }

  function closeModal() {
    modalEl.classList.add("hidden");
    modalBodyEl.textContent = "";
  }

  if (modalCloseBtn) modalCloseBtn.addEventListener("click", closeModal);
  if (modalEl) {
    modalEl.addEventListener("click", (e) => {
      if (e.target === modalEl) closeModal();
    });
  }

  function showLibraryView() {
    stopScanPolling();
    wasScanActive = false;
    activeSpace = null;
    activeRecords = [];
    menuEl.classList.add("hidden");
    detailView.classList.add("hidden");
    libraryView.classList.remove("hidden");
  }

  async function loadLibrary() {
    showLibraryView();
    gridEl.textContent = "";
    gridEl.appendChild(el("div", "muted", "טוען מרחבים..."));
    try {
      const data = await apiFetch(API_BASE);
      renderLibraryGrid(data.spaces || []);
    } catch (err) {
      gridEl.textContent = "";
      gridEl.appendChild(el("div", "space-empty", `שגיאה בטעינת מרחבים: ${err.message}`));
    }
  }

  function renderLibraryGrid(spaces) {
    gridEl.textContent = "";
    if (!spaces.length) {
      const empty = el("div", "space-empty");
      empty.appendChild(el("p", "", "עדיין אין מרחבים שמורים."));
      empty.appendChild(
        el("p", "muted", "לחץ/י על \"+ מרחב חדש\" כדי ליצור מרחב מעקב חי.")
      );
      gridEl.appendChild(empty);
      return;
    }

    for (const space of spaces) {
      const card = el("button", "space-lib-card");
      card.type = "button";
      const top = el("div", "space-lib-card-top");
      top.appendChild(el("span", "space-lib-icon", space.icon || "📌"));
      const badges = el("div", "space-lib-badges");
      if (space.newCount > 0) {
        badges.appendChild(el("span", "space-pill pill-new", `${space.newCount} חדש`));
      }
      if (space.flagCount > 0) {
        badges.appendChild(el("span", "space-pill pill-warn", `${space.flagCount} לבדיקה`));
      }
      if (space.isPaused) {
        badges.appendChild(el("span", "space-pill pill-gray", "מושהה"));
      }
      if (space.scope === "family_shared") {
        badges.appendChild(el("span", "space-pill pill-blue", "משפחתי"));
      }
      top.appendChild(badges);
      card.appendChild(top);
      card.appendChild(el("div", "space-lib-title", space.title));
      if (space.description) {
        card.appendChild(el("div", "space-lib-desc muted", space.description));
      }
      const meta = el("div", "space-lib-meta muted");
      const countText = `${space.recordCount || 0} פריטים`;
      meta.appendChild(el("span", "", countText));
      if (space.lastExternalUpdate && space.lastExternalUpdate.timestamp) {
        const dt = formatTimestamp(space.lastExternalUpdate.timestamp);
        if (dt) {
          meta.appendChild(
            el("span", "", `עודכן מ־${sourceLabel(space.lastExternalUpdate.source)}: ${dt}`)
          );
        }
      }
      card.appendChild(meta);
      card.addEventListener("click", () => openSpace(space));
      gridEl.appendChild(card);
    }
  }

  async function openSpace(space) {
    activeStatusFilter = "all";
    menuEl.classList.add("hidden");
    libraryView.classList.add("hidden");
    detailView.classList.remove("hidden");
    recordsListEl.textContent = "";
    recordsListEl.appendChild(el("div", "muted", "טוען נתונים..."));
    try {
      const qs = buildQuery(space);
      const data = await apiFetch(
        `${API_BASE}/${encodeURIComponent(space.id)}/records${qs}`
      );
      activeSpace = data.space;
      activeRecords = data.records || [];
      renderSpaceDetail();
    } catch (err) {
      recordsListEl.textContent = "";
      recordsListEl.appendChild(el("div", "space-empty", `שגיאה בטעינת מרחב: ${err.message}`));
    }
  }

  function findFieldByRole(space, role) {
    return (space.fields || []).find((f) => f.role === role);
  }

  function renderSummary(space, records) {
    const cfg = space.summaryConfig;
    if (!cfg || cfg.mode !== "sum_by_role") {
      summaryEl.classList.add("hidden");
      summaryEl.textContent = "";
      return;
    }

    const includedStatuses = new Set(cfg.includedStatuses || []);
    const archivedKeys = new Set(
      (space.statuses || []).filter((s) => s.isArchived).map((s) => s.key)
    );
    const reviewKeys = new Set(
      (space.statuses || []).filter((s) => s.isDefaultNew).map((s) => s.key)
    );

    let sum = 0;
    const buckets = {
      review: 0,
      yearly: 0,
      weekly: 0,
      foreign_currency: 0,
      usage_based: 0,
    };

    for (const rec of records) {
      if (archivedKeys.has(rec.status)) continue;
      const amt = rec.fields ? rec.fields[cfg.amountFieldKey] : null;
      const cur = cfg.currencyFieldKey && rec.fields ? rec.fields[cfg.currencyFieldKey] : cfg.primaryCurrency;
      const cad = cfg.cadenceFieldKey && rec.fields ? rec.fields[cfg.cadenceFieldKey] : cfg.includedCadence;

      const isIncluded =
        includedStatuses.has(rec.status) &&
        (!cfg.includedCadence || cad === cfg.includedCadence) &&
        (!cfg.primaryCurrency || cur === cfg.primaryCurrency) &&
        typeof amt === "number";

      if (isIncluded) {
        sum += amt;
        continue;
      }

      // Single-bucket precedence prevents double counting
      if (reviewKeys.has(rec.status)) {
        buckets.review += 1;
      } else if (cad === "usage-based") {
        buckets.usage_based += 1;
      } else if (cfg.primaryCurrency && cur && cur !== cfg.primaryCurrency) {
        buckets.foreign_currency += 1;
      } else if (cad === "yearly") {
        buckets.yearly += 1;
      } else if (cad === "weekly") {
        buckets.weekly += 1;
      }
    }

    const sym = CURRENCY_SYM[cfg.primaryCurrency || "ILS"] || "";
    summaryEl.textContent = "";
    summaryEl.classList.remove("hidden");
    const primary = el("div", "space-summary-primary");
    primary.textContent = `${cfg.primaryLabelHe}: ${sym}${Math.round(sum * 100) / 100}`;
    summaryEl.appendChild(primary);

    const parts = [];
    for (const b of cfg.excludedBuckets || []) {
      const count = buckets[b.key] || 0;
      if (count > 0) parts.push(`${count} ${b.labelHe}`);
    }
    if (parts.length > 0) {
      summaryEl.appendChild(
        el(
          "div",
          "space-summary-secondary muted",
          `+ ${parts.join(" / ")} — לא כלולים בסכום החודשי`
        )
      );
    }
  }

  function nearestDueDate(space, rec) {
    const d1Field = findFieldByRole(space, "dueDate");
    const d2Field = findFieldByRole(space, "secondaryDueDate");
    const d1 = d1Field && rec.fields ? rec.fields[d1Field.key] : null;
    const d2 = d2Field && rec.fields ? rec.fields[d2Field.key] : null;
    const vals = [d1, d2].filter((v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v));
    if (!vals.length) return null;
    vals.sort();
    return vals[0].slice(0, 10);
  }

  function renderSections(space, records) {
    sectionsEl.textContent = "";
    const defs = space.sections || [];
    if (!defs.length) return;

    const usedIds = new Set();
    for (const sec of defs) {
      let matched = records.filter((r) => {
        if (sec.excludeIdsFromPreviousSections !== false && usedIds.has(r.id)) {
          return false;
        }
        const statusOk = !sec.statuses || sec.statuses.includes(r.status);
        const flaggedOk =
          sec.includeFlagged &&
          (r.priceChanged || r.chargedAfterCancel || r.cancellationDetected);
        if (!statusOk && !flaggedOk) return false;
        if (sec.withinDays && sec.dateRole) {
          const dt = nearestDueDate(space, r);
          const diff = daysUntilIso(dt);
          if (diff === null || diff > sec.withinDays) return false;
        }
        return true;
      });

      if (!matched.length) continue;

      matched.sort((a, b) => {
        if (sec.sortOrder === "new_first") {
          return (b.isNew ? 1 : 0) - (a.isNew ? 1 : 0);
        }
        const da = nearestDueDate(space, a);
        const db = nearestDueDate(space, b);
        if (!da && !db) return 0;
        if (!da) return sec.nullDateOrder === "first" ? -1 : 1;
        if (!db) return sec.nullDateOrder === "first" ? 1 : -1;
        return sec.sortOrder === "date_desc" ? db.localeCompare(da) : da.localeCompare(db);
      });

      matched = matched.slice(0, sec.maxItems || 10);
      for (const m of matched) usedIds.add(m.id);

      const box = el("div", "space-section-box");
      box.appendChild(el("div", "space-section-title", sec.titleHe));
      const list = el("div", "space-section-items");
      for (const rec of matched) {
        const chip = el("div", "space-section-chip");
        chip.appendChild(el("strong", "", rec.name));
        const dt = nearestDueDate(space, rec);
        if (dt) {
          chip.appendChild(
            el(
              "span",
              isPastIsoDate(dt) ? "space-date-stale" : "muted",
              isPastIsoDate(dt) ? `${dt} (עבר התאריך)` : dt
            )
          );
        }
        list.appendChild(chip);
      }
      box.appendChild(list);
      sectionsEl.appendChild(box);
    }
  }

  function renderStatusPills(space, records) {
    pillsEl.textContent = "";
    const makePill = (key, label, count) => {
      const btn = el(
        "button",
        `space-filter-pill${activeStatusFilter === key ? " active" : ""}`,
        `${label} (${count})`
      );
      btn.type = "button";
      btn.addEventListener("click", () => {
        activeStatusFilter = key;
        renderStatusPills(space, records);
        renderRecordsList(space, records);
      });
      return btn;
    };

    pillsEl.appendChild(makePill("all", "הכל", records.length));
    for (const s of space.statuses || []) {
      const count = records.filter((r) => r.status === s.key).length;
      pillsEl.appendChild(makePill(s.key, s.label, count));
    }
  }

  function formatFieldValue(def, val, rec, space) {
    if (val === null || val === undefined || val === "") return "";
    if (def.type === "boolean") return val ? "כן" : "לא";
    if (def.type === "select" && def.options) {
      const opt = def.options.find((o) => o.value === val);
      return opt ? opt.label : String(val);
    }
    if (def.type === "currency") {
      const curField = findFieldByRole(space, "currency");
      const cur = curField && rec.fields ? rec.fields[curField.key] : "ILS";
      const sym = CURRENCY_SYM[cur] || "";
      return `${sym}${val}`;
    }
    return String(val);
  }

  function renderRecordsList(space, records) {
    recordsListEl.textContent = "";
    const filtered =
      activeStatusFilter === "all"
        ? records
        : records.filter((r) => r.status === activeStatusFilter);

    if (!filtered.length) {
      recordsListEl.appendChild(
        el("div", "space-empty muted", "אין פריטים להצגה בסינון זה.")
      );
      return;
    }

    const statusByKey = new Map((space.statuses || []).map((s) => [s.key, s]));
    const cardFields = (space.fields || []).filter((f) => f.showInCard !== false);

    for (const rec of filtered) {
      const card = el("div", "space-record-card");
      const top = el("div", "space-record-top");
      top.appendChild(el("div", "space-record-name", rec.name));

      const right = el("div", "space-record-top-right");
      if (rec.isNew) {
        const badgeWrap = el("span", "space-pill pill-new");
        badgeWrap.appendChild(el("span", "", `חדש מ־${sourceLabel(rec.createdSource)}`));
        const ackBtn = el("button", "space-ack-btn", "✓");
        ackBtn.type = "button";
        ackBtn.title = "סמן כנקרא";
        ackBtn.addEventListener("click", () => handleAcknowledge(rec.id, "new"));
        right.appendChild(badgeWrap);
        right.appendChild(ackBtn);
      }
      top.appendChild(right);
      card.appendChild(top);

      if (rec.priceChanged) {
        const banner = el("div", "space-flag-banner warn");
        const detSym = CURRENCY_SYM[rec.detectedCurrency || "ILS"] || "";
        banner.appendChild(
          el("span", "", `זוהתה חריגת מחיר חדשה: ${detSym}${rec.detectedAmount ?? ""}`)
        );
        const actions = el("div", "space-flag-actions");
        const acceptBtn = el("button", "btn btn-sm primary", "קבל מחיר חדש");
        acceptBtn.type = "button";
        acceptBtn.addEventListener("click", () => handleResolvePrice(rec.id, "accept"));
        const keepBtn = el("button", "btn btn-sm ghost", "השאר את שלי");
        keepBtn.type = "button";
        keepBtn.addEventListener("click", () => handleResolvePrice(rec.id, "keep"));
        actions.appendChild(acceptBtn);
        actions.appendChild(keepBtn);
        banner.appendChild(actions);
        card.appendChild(banner);
      }

      if (rec.chargedAfterCancel) {
        card.appendChild(
          el("div", "space-flag-banner danger", "זוהה חיוב חדש לאחר ביטול — מומלץ לבדוק.")
        );
      }

      if (rec.cancellationDetected) {
        const banner = el("div", "space-flag-banner info");
        banner.appendChild(el("span", "", "זוהה מייל ביטול — האם לעדכן לבוטל?"));
        const actions = el("div", "space-flag-actions");
        const dismissBtn = el("button", "btn btn-sm ghost", "התעלם");
        dismissBtn.type = "button";
        dismissBtn.addEventListener("click", () => handleAcknowledge(rec.id, "cancellation"));
        actions.appendChild(dismissBtn);
        banner.appendChild(actions);
        card.appendChild(banner);
      }

      const fieldsWrap = el("div", "space-record-fields");
      for (const f of cardFields) {
        const val = rec.fields ? rec.fields[f.key] : null;
        const formatted = formatFieldValue(f, val, rec, space);
        if (!formatted) continue;
        const row = el("div", "space-record-field");
        row.appendChild(el("span", "muted", `${f.label}: `));
        const valNode = el("span", "", formatted);
        if (f.role === "dueDate" && isPastIsoDate(val)) {
          valNode.className = "space-date-stale";
          valNode.textContent = `${formatted} (עבר התאריך — לבדיקה)`;
        }
        row.appendChild(valNode);
        fieldsWrap.appendChild(row);
      }
      if (rec.unknownNote) {
        fieldsWrap.appendChild(el("div", "space-record-note muted", rec.unknownNote));
      }
      card.appendChild(fieldsWrap);

      const foot = el("div", "space-record-foot");
      const statusSel = document.createElement("select");
      const curStatusDef = statusByKey.get(rec.status);
      statusSel.className = `space-status-select ${COLOR_CLASS[curStatusDef?.color] || "status-gray"}`;
      for (const s of space.statuses || []) {
        const opt = document.createElement("option");
        opt.value = s.key;
        opt.textContent = s.label;
        if (s.key === rec.status) opt.selected = true;
        statusSel.appendChild(opt);
      }
      statusSel.addEventListener("change", () => handleSetStatus(rec.id, statusSel.value));
      foot.appendChild(statusSel);

      const editBtn = el("button", "btn btn-sm ghost", "עריכה");
      editBtn.type = "button";
      editBtn.addEventListener("click", () => openRecordFormModal(rec));
      foot.appendChild(editBtn);

      card.appendChild(foot);
      recordsListEl.appendChild(card);
    }
  }

  async function renderSyncPanel(space, records) {
    if (!syncPanelEl) return;
    if (space.syncPipelineId !== "gmail_subscriptions") {
      syncPanelEl.classList.add("hidden");
      syncPanelEl.textContent = "";
      return;
    }

    syncPanelEl.classList.remove("hidden");
    syncPanelEl.textContent = "";
    syncPanelEl.appendChild(el("div", "muted", "בודק חיבור Gmail..."));

    try {
      const status = await apiFetch(`${API_BASE}/subscriptions/status`);
      syncPanelEl.textContent = "";

      if (!status.hasGmailReadonly || status.needsReconnect) {
        syncPanelEl.appendChild(
          el(
            "div",
            "",
            status.needsReconnect
              ? "פג תוקף החיבור ל־Gmail (חיבור בדיקה פג לאחר 7 ימים) — יש להתחבר מחדש כדי להמשיך בסנכרון."
              : "כדי לאתר מינויים מה־Gmail יש לחבר הרשאת gmail.readonly (קריאה בלבד)."
          )
        );
        const goBtn = el("button", "btn btn-sm primary", "התחבר מחדש ל־Gmail");
        goBtn.type = "button";
        goBtn.addEventListener("click", () => {
          const tabConn = document.getElementById("tab-connectors");
          if (tabConn) tabConn.click();
        });
        syncPanelEl.appendChild(goBtn);
        return;
      }

      const scan = status.latestScan;
      const isScanActive =
        scan && (scan.status === "queued" || scan.status === "running");
      if (isScanActive) {
        wasScanActive = true;
        syncPanelEl.appendChild(
          el("div", "", `סורק Gmail... (${scan.scanned || 0}/${scan.total || "..."})`)
        );
        stopScanPolling();
        scanPollTimer = setTimeout(() => {
          if (activeSpace && activeSpace.syncPipelineId === "gmail_subscriptions") {
            renderSyncPanel(activeSpace, activeRecords);
          }
        }, 3000);
      } else {
        stopScanPolling();
        if (wasScanActive && scan) {
          wasScanActive = false;
          if (scan.status === "completed") {
            const found = scan.createdCount || 0;
            showFeedback(
              found > 0
                ? `הסריקה הושלמה — נמצאו ${found} מינויים חדשים`
                : "הסריקה הושלמה — לא נמצאו מינויים חדשים",
              false
            );
          } else if (scan.errorMessageHe) {
            showFeedback(scan.errorMessageHe, true);
          }
          await refreshActiveSpace();
          return;
        }
        const hideStaleAuthErr =
          scan && scan.status === "auth_expired" && !status.needsReconnect;
        if (scan && scan.status === "completed" && records.length === 0) {
          syncPanelEl.appendChild(
            el("div", "muted", "הסריקה הושלמה — לא נמצאו מינויים בשנה האחרונה.")
          );
        } else if (scan && scan.errorMessageHe && !hideStaleAuthErr) {
          syncPanelEl.appendChild(el("div", "space-date-stale", scan.errorMessageHe));
        } else if (records.length === 0) {
          syncPanelEl.appendChild(
            el("div", "", "רוצה לסרוק את ה־Gmail מהשנה האחרונה כדי למלא את מעקב המינויים?")
          );
        }
      }

      const row = el("div", "space-flag-actions");
      const scanBtn = el(
        "button",
        records.length === 0 ? "btn btn-sm primary" : "btn btn-sm ghost",
        "סרוק Gmail מהשנה האחרונה"
      );
      scanBtn.type = "button";
      scanBtn.addEventListener("click", async () => {
        try {
          await apiFetch(`${API_BASE}/subscriptions/scan`, {
            method: "POST",
            body: JSON.stringify({}),
          });
          showFeedback("סריקת Gmail התחילה ברקע", false);
          wasScanActive = true;
          await renderSyncPanel(space, records);
        } catch (err) {
          showFeedback(`שגיאה בהפעלת סריקה: ${err.message}`, true);
        }
      });
      row.appendChild(scanBtn);

      if (!status.routineOptedIn) {
        const optInBtn = el(
          "button",
          "btn btn-sm ghost",
          "הפעל עדכון שבועי מ־Gmail"
        );
        optInBtn.type = "button";
        optInBtn.addEventListener("click", async () => {
          try {
            await apiFetch(`${API_BASE}/subscriptions/routine/opt-in`, {
              method: "POST",
              body: JSON.stringify({}),
            });
            showFeedback("העדכון השבועי הופעל (יום א׳ בבוקר)", false);
            await refreshActiveSpace();
          } catch (err) {
            showFeedback(err.message, true);
          }
        });
        row.appendChild(optInBtn);
      } else {
        row.appendChild(
          el("span", "space-pill pill-blue", "עדכון שבועי פעיל (א׳ 09:00)")
        );
      }
      syncPanelEl.appendChild(row);
      syncPanelEl.appendChild(
        el(
          "div",
          "muted space-last-update",
          "תקופות ניסיון קצרות מאוד (פחות משבוע) שנפתחו והסתיימו בין שני ימי ראשון עלולות לא להיתפס."
        )
      );
    } catch (err) {
      syncPanelEl.textContent = "";
      syncPanelEl.appendChild(el("div", "muted", `שגיאה בבדיקת Gmail: ${err.message}`));
    }
  }

  function renderSpaceDetail() {
    if (!activeSpace) return;
    titleRowEl.textContent = "";
    const titleHead = el("div", "space-detail-title-main");
    titleHead.appendChild(el("span", "space-detail-icon", activeSpace.icon || "📌"));
    titleHead.appendChild(el("h2", "", activeSpace.title));
    titleRowEl.appendChild(titleHead);
    if (activeSpace.lastExternalUpdate && activeSpace.lastExternalUpdate.timestamp) {
      const dt = formatTimestamp(activeSpace.lastExternalUpdate.timestamp);
      if (dt) {
        titleRowEl.appendChild(
          el(
            "div",
            "muted space-last-update",
            `עודכן לאחרונה מ־${sourceLabel(activeSpace.lastExternalUpdate.source)}: ${dt}`
          )
        );
      }
    }

    pausedBannerEl.classList.toggle("hidden", !activeSpace.isPaused);
    togglePauseBtn.textContent = activeSpace.isPaused ? "המשך עדכונים" : "השהה מרחב";

    const hideDupReconnectBanner =
      activeSpace.syncPipelineId === "gmail_subscriptions" &&
      activeSpace.lastSyncError &&
      activeSpace.lastSyncError.code === "gmail_reconnect_required";
    if (
      activeSpace.lastSyncError &&
      activeSpace.lastSyncError.messageHe &&
      !hideDupReconnectBanner
    ) {
      syncErrorBannerEl.textContent = activeSpace.lastSyncError.messageHe;
      syncErrorBannerEl.classList.remove("hidden");
    } else {
      syncErrorBannerEl.classList.add("hidden");
    }

    renderSummary(activeSpace, activeRecords);
    renderSections(activeSpace, activeRecords);
    renderStatusPills(activeSpace, activeRecords);
    renderRecordsList(activeSpace, activeRecords);
    renderSyncPanel(activeSpace, activeRecords);
  }

  async function refreshActiveSpace() {
    if (!activeSpace) return;
    const qs = buildQuery(activeSpace);
    const data = await apiFetch(
      `${API_BASE}/${encodeURIComponent(activeSpace.id)}/records${qs}`
    );
    activeSpace = data.space;
    activeRecords = data.records || [];
    renderSpaceDetail();
  }

  async function handleSetStatus(recordId, status) {
    try {
      await apiFetch(
        `${API_BASE}/${encodeURIComponent(activeSpace.id)}/records/${encodeURIComponent(recordId)}/status${buildQuery(activeSpace)}`,
        {method: "POST", body: JSON.stringify({status})}
      );
      await refreshActiveSpace();
    } catch (err) {
      showFeedback(`שגיאה בעדכון סטטוס: ${err.message}`, true);
    }
  }

  async function handleAcknowledge(recordId, target) {
    try {
      await apiFetch(
        `${API_BASE}/${encodeURIComponent(activeSpace.id)}/records/${encodeURIComponent(recordId)}/acknowledge${buildQuery(activeSpace)}`,
        {method: "POST", body: JSON.stringify({target})}
      );
      await refreshActiveSpace();
    } catch (err) {
      showFeedback(`שגיאה בסימון: ${err.message}`, true);
    }
  }

  async function handleResolvePrice(recordId, decision) {
    try {
      await apiFetch(
        `${API_BASE}/${encodeURIComponent(activeSpace.id)}/records/${encodeURIComponent(recordId)}/resolve-price${buildQuery(activeSpace)}`,
        {method: "POST", body: JSON.stringify({decision})}
      );
      await refreshActiveSpace();
    } catch (err) {
      showFeedback(`שגיאה בטיפול במחיר: ${err.message}`, true);
    }
  }

  function openRecordFormModal(existing) {
    if (!activeSpace) return;
    const isEdit = Boolean(existing);
    openModal(isEdit ? "עריכת פריט" : "הוספת פריט חדש", (body) => {
      const form = el("form", "space-form");
      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.required = true;
      nameInput.maxLength = 120;
      nameInput.value = existing?.name || "";
      const nameLabel = el("label", "space-form-field");
      nameLabel.appendChild(el("span", "", "שם"));
      nameLabel.appendChild(nameInput);
      form.appendChild(nameLabel);

      const inputs = new Map();
      for (const f of activeSpace.fields || []) {
        const lbl = el("label", "space-form-field");
        lbl.appendChild(el("span", "", f.label));
        const curVal = existing?.fields ? existing.fields[f.key] : "";
        let ctrl;
        if (f.type === "select") {
          ctrl = document.createElement("select");
          ctrl.appendChild(el("option", "", "—"));
          ctrl.firstChild.value = "";
          for (const opt of f.options || []) {
            const o = document.createElement("option");
            o.value = opt.value;
            o.textContent = opt.label;
            if (curVal === opt.value) o.selected = true;
            ctrl.appendChild(o);
          }
        } else if (f.type === "boolean") {
          ctrl = document.createElement("input");
          ctrl.type = "checkbox";
          ctrl.checked = Boolean(curVal);
        } else if (f.type === "note") {
          ctrl = document.createElement("textarea");
          ctrl.rows = 2;
          ctrl.maxLength = 500;
          ctrl.value = curVal || "";
        } else {
          ctrl = document.createElement("input");
          ctrl.type =
            f.type === "number" || f.type === "currency"
              ? "number"
              : f.type === "date"
                ? "date"
                : "text";
          if (ctrl.type === "number") ctrl.step = "any";
          ctrl.value = curVal !== null && curVal !== undefined ? String(curVal) : "";
        }
        inputs.set(f.key, {def: f, ctrl});
        lbl.appendChild(ctrl);
        form.appendChild(lbl);
      }

      const noteInput = document.createElement("textarea");
      noteInput.rows = 2;
      noteInput.maxLength = 300;
      noteInput.value = existing?.unknownNote || "";
      const noteLabel = el("label", "space-form-field");
      noteLabel.appendChild(el("span", "", "הערה כללית"));
      noteLabel.appendChild(noteInput);
      form.appendChild(noteLabel);

      const submitBtn = el("button", "btn primary", isEdit ? "שמור שינויים" : "הוסף פריט");
      submitBtn.type = "submit";
      form.appendChild(submitBtn);

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fieldsPayload = {};
        for (const [key, {def, ctrl}] of inputs.entries()) {
          if (def.type === "boolean") {
            fieldsPayload[key] = Boolean(ctrl.checked);
          } else if (def.type === "number" || def.type === "currency") {
            fieldsPayload[key] = ctrl.value === "" ? null : Number(ctrl.value);
          } else {
            fieldsPayload[key] = ctrl.value.trim() === "" ? null : ctrl.value.trim();
          }
        }
        const payload = {
          name: nameInput.value.trim(),
          unknownNote: noteInput.value.trim() || null,
          fields: fieldsPayload,
        };
        try {
          const qs = buildQuery(activeSpace);
          if (isEdit) {
            await apiFetch(
              `${API_BASE}/${encodeURIComponent(activeSpace.id)}/records/${encodeURIComponent(existing.id)}${qs}`,
              {method: "PATCH", body: JSON.stringify(payload)}
            );
          } else {
            await apiFetch(
              `${API_BASE}/${encodeURIComponent(activeSpace.id)}/records${qs}`,
              {method: "POST", body: JSON.stringify(payload)}
            );
          }
          closeModal();
          await refreshActiveSpace();
        } catch (err) {
          showFeedback(`שגיאה בשמירת פריט: ${err.message}`, true);
        }
      });

      body.appendChild(form);
    });
  }

  function openCreateSpaceModal() {
    openModal("יצירת מרחב חדש", (body) => {
      const form = el("form", "space-form");
      const titleInput = document.createElement("input");
      titleInput.type = "text";
      titleInput.required = true;
      titleInput.maxLength = 80;
      titleInput.placeholder = "לדוגמה: מעקב תפירה / רשימת קניות / ימי הולדת";
      const titleLbl = el("label", "space-form-field");
      titleLbl.appendChild(el("span", "", "שם המרחב"));
      titleLbl.appendChild(titleInput);
      form.appendChild(titleLbl);

      const descInput = document.createElement("input");
      descInput.type = "text";
      descInput.maxLength = 300;
      descInput.placeholder = "תיאור קצר (אופציונלי)";
      const descLbl = el("label", "space-form-field");
      descLbl.appendChild(el("span", "", "תיאור"));
      descLbl.appendChild(descInput);
      form.appendChild(descLbl);

      const iconSelect = document.createElement("select");
      for (const ic of SPACE_ICONS) {
        const o = document.createElement("option");
        o.value = ic;
        o.textContent = ic;
        iconSelect.appendChild(o);
      }
      const iconLbl = el("label", "space-form-field");
      iconLbl.appendChild(el("span", "", "אייקון"));
      iconLbl.appendChild(iconSelect);
      form.appendChild(iconLbl);

      const submitBtn = el("button", "btn primary", "צור מרחב");
      submitBtn.type = "submit";

      let scopeSelect = null;
      let familyIdSelect = null;
      const scopeWrap = el("div", "");
      apiFetch(`${API_BASE}/families`).then((famData) => {
        const fams = famData.families || [];
        if (!fams.length) return;
        const sLbl = el("label", "space-form-field");
        sLbl.appendChild(el("span", "", "שיתוף"));
        scopeSelect = document.createElement("select");
        const privOpt = el("option", "", "פרטי (שלי בלבד)");
        privOpt.value = "private";
        const famOpt = el("option", "", "משותף למשפחה");
        famOpt.value = "family_shared";
        scopeSelect.appendChild(privOpt);
        scopeSelect.appendChild(famOpt);
        sLbl.appendChild(scopeSelect);
        scopeWrap.appendChild(sLbl);

        if (fams.length > 0) {
          familyIdSelect = document.createElement("select");
          for (const fm of fams) {
            const fo = el("option", "", fm.name || fm.familyId);
            fo.value = fm.familyId;
            familyIdSelect.appendChild(fo);
          }
          const fLbl = el("label", "space-form-field hidden");
          fLbl.appendChild(el("span", "", "משפחה"));
          fLbl.appendChild(familyIdSelect);
          scopeSelect.addEventListener("change", () => {
            fLbl.classList.toggle("hidden", scopeSelect.value !== "family_shared");
          });
          scopeWrap.appendChild(fLbl);
        }
      }).catch(() => undefined);
      form.appendChild(scopeWrap);
      form.appendChild(submitBtn);

      const recreateBtn = el("button", "btn ghost", "💳 צור מחדש מעקב מינויים");
      recreateBtn.type = "button";
      recreateBtn.addEventListener("click", async () => {
        try {
          const data = await apiFetch(API_BASE, {
            method: "POST",
            body: JSON.stringify({
              reservedId: "subscriptions",
              title: "מעקב מינויים",
              description: "מעקב חי אחר מינויים, תקופות ניסיון וחידושים קרובים.",
              icon: "💳",
              scope: "private",
              syncPipelineId: "gmail_subscriptions",
              noHardDelete: true,
              fields: [
                {key: "amount", label: "סכום", type: "currency", role: "primaryAmount", showInCard: true},
                {key: "currency", label: "מטבע", type: "select", role: "currency", showInCard: false, options: [{value: "ILS", label: "₪"}, {value: "USD", label: "$"}, {value: "EUR", label: "€"}, {value: "OTHER", label: "אחר"}]},
                {key: "cadence", label: "תדירות", type: "select", role: "cadence", showInCard: true, options: [{value: "monthly", label: "חודשי"}, {value: "yearly", label: "שנתי"}, {value: "weekly", label: "שבועי"}, {value: "usage-based", label: "לפי שימוש"}]},
                {key: "nextRenewalDate", label: "חידוש הבא", type: "date", role: "dueDate", showInCard: true},
                {key: "freeTrialEndDate", label: "סיום תקופת ניסיון", type: "date", role: "secondaryDueDate", showInCard: true},
                {key: "lastReceiptDate", label: "קבלה אחרונה", type: "date", role: "receiptDate", showInCard: true},
              ],
              statuses: [
                {key: "active", label: "פעיל", color: "green", isDefaultManual: true},
                {key: "check", label: "לבדיקה", color: "amber", isDefaultNew: true},
                {key: "keep_as_is", label: "להשאיר כמו שהוא", color: "blue"},
                {key: "cancelled", label: "בוטל", color: "gray", isArchived: true},
              ],
              summaryConfig: {
                mode: "sum_by_role",
                amountFieldKey: "amount",
                currencyFieldKey: "currency",
                cadenceFieldKey: "cadence",
                includedStatuses: ["active", "keep_as_is"],
                includedCadence: "monthly",
                primaryCurrency: "ILS",
                primaryLabelHe: "סה״כ חודשי ידוע",
                excludedBuckets: [
                  {key: "review", labelHe: "בבחינה"},
                  {key: "yearly", labelHe: "שנתיים"},
                  {key: "weekly", labelHe: "שבועיים"},
                  {key: "foreign_currency", labelHe: "במט״ח"},
                  {key: "usage_based", labelHe: "לפי שימוש"},
                ],
              },
              sections: [
                {id: "decisions", titleHe: "החלטות קרובות", statuses: ["check"], includeFlagged: true, excludeIdsFromPreviousSections: true, sortOrder: "date_asc", nullDateOrder: "last", maxItems: 10},
                {id: "renewals", titleHe: "חידושים קרובים", statuses: ["active", "keep_as_is"], dateRole: "nearest_of_due_dates", withinDays: 14, excludeIdsFromPreviousSections: true, sortOrder: "date_asc", nullDateOrder: "last", maxItems: 10},
              ],
            }),
          });
          closeModal();
          await openSpace(data.space);
        } catch (err) {
          showFeedback(`לא ניתן ליצור מחדש: ${err.message}`, true);
        }
      });
      form.appendChild(recreateBtn);

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const data = await apiFetch(API_BASE, {
            method: "POST",
            body: JSON.stringify({
              title: titleInput.value.trim(),
              description: descInput.value.trim(),
              icon: iconSelect.value,
              scope: scopeSelect ? scopeSelect.value : "private",
              familyId:
                scopeSelect &&
                scopeSelect.value === "family_shared" &&
                familyIdSelect
                  ? familyIdSelect.value
                  : undefined,
              noHardDelete: true,
              fields: [
                {key: "details", label: "פרטים", type: "text", showInCard: true},
                {key: "targetDate", label: "תאריך", type: "date", role: "dueDate", showInCard: true},
                {key: "amount", label: "סכום", type: "currency", role: "primaryAmount", showInCard: true},
              ],
              statuses: [
                {key: "active", label: "פעיל", color: "green", isDefaultManual: true},
                {key: "check", label: "לבדיקה", color: "amber", isDefaultNew: true},
                {key: "done", label: "הושלם", color: "blue"},
                {key: "archived", label: "בארכיון", color: "gray", isArchived: true},
              ],
            }),
          });
          closeModal();
          await openSpace(data.space);
        } catch (err) {
          showFeedback(`שגיאה ביצירת מרחב: ${err.message}`, true);
        }
      });

      body.appendChild(form);
    });
  }

  async function togglePause(paused) {
    if (!activeSpace) return;
    menuEl.classList.add("hidden");
    try {
      await apiFetch(
        `${API_BASE}/${encodeURIComponent(activeSpace.id)}/pause${buildQuery(activeSpace)}`,
        {method: "POST", body: JSON.stringify({isPaused: paused})}
      );
      await refreshActiveSpace();
    } catch (err) {
      showFeedback(`שגיאה בעדכון השהייה: ${err.message}`, true);
    }
  }

  function openDeleteSpaceModal() {
    if (!activeSpace) return;
    menuEl.classList.add("hidden");
    openModal(`מחיקת מרחב: ${activeSpace.title}`, (body) => {
      body.appendChild(
        el(
          "p",
          "",
          "פעולה זו תמחק לצמיתות את המרחב ואת כל הפריטים שבו. לא ניתן לשחזר את הנתונים."
        )
      );
      let routineActionSelect = null;
      if (activeSpace.linkedRoutineId) {
        const lbl = el("label", "space-form-field");
        lbl.appendChild(el("span", "", "מה לעשות עם הרוטינה המקושרת?"));
        routineActionSelect = document.createElement("select");
        const pauseOpt = el("option", "", "השהה את הרוטינה (מומלץ)");
        pauseOpt.value = "pause";
        const delOpt = el("option", "", "מחק גם את הרוטינה");
        delOpt.value = "delete";
        routineActionSelect.appendChild(pauseOpt);
        routineActionSelect.appendChild(delOpt);
        lbl.appendChild(routineActionSelect);
        body.appendChild(lbl);
      }

      const actions = el("div", "space-flag-actions");
      const confirmBtn = el("button", "btn danger", "מחק לצמיתות");
      confirmBtn.type = "button";
      confirmBtn.addEventListener("click", async () => {
        try {
          await apiFetch(
            `${API_BASE}/${encodeURIComponent(activeSpace.id)}${buildQuery(activeSpace)}`,
            {
              method: "DELETE",
              body: JSON.stringify({
                confirm: true,
                linkedRoutineAction: routineActionSelect?.value || "pause",
              }),
            }
          );
          closeModal();
          await loadLibrary();
          showFeedback("המרחב נמחק", false);
        } catch (err) {
          showFeedback(`שגיאה במחיקת מרחב: ${err.message}`, true);
        }
      });
      const cancelBtn = el("button", "btn ghost", "ביטול");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", closeModal);
      actions.appendChild(confirmBtn);
      actions.appendChild(cancelBtn);
      body.appendChild(actions);
    });
  }

  if (createBtn) createBtn.addEventListener("click", openCreateSpaceModal);
  if (backBtn) backBtn.addEventListener("click", loadLibrary);
  if (addRecordBtn) addRecordBtn.addEventListener("click", () => openRecordFormModal(null));
  if (menuBtn) {
    menuBtn.addEventListener("click", () => menuEl.classList.toggle("hidden"));
  }
  if (togglePauseBtn) {
    togglePauseBtn.addEventListener("click", () => {
      if (activeSpace) togglePause(!activeSpace.isPaused);
    });
  }
  if (resumeInlineBtn) {
    resumeInlineBtn.addEventListener("click", () => togglePause(false));
  }
  if (deleteSpaceBtn) {
    deleteSpaceBtn.addEventListener("click", openDeleteSpaceModal);
  }

  async function openPromoteModal(routine, onLinked) {
    openModal(`קידום למרחב: ${routine.title}`, async (body) => {
      body.appendChild(el("div", "muted", "מנתח את הרוטינה ומכין הצעת סכמה..."));
      try {
        const preview = await apiFetch(
          `/assistant/api/routines/${encodeURIComponent(routine.routineId)}/promote/preview`,
          {method: "POST", body: JSON.stringify({})}
        );
        body.textContent = "";
        if (preview.alreadyLinked && preview.spaceId) {
          body.appendChild(el("p", "", "הרוטינה כבר מקושרת למרחב."));
          const openBtn = el("button", "btn primary", "פתח מרחב");
          openBtn.type = "button";
          openBtn.addEventListener("click", async () => {
            closeModal();
            if (typeof onLinked === "function") await onLinked();
            const tabSp = document.getElementById("tab-spaces");
            if (tabSp) tabSp.click();
            await openSpace({id: preview.spaceId});
          });
          body.appendChild(openBtn);
          return;
        }
        if (!preview.suitable || !preview.draft) {
          body.appendChild(
            el(
              "p",
              "",
              preview.reasonHe ||
                "שגרה זו מתאימה יותר כסיכום בצ׳אט או מסמך, ולא כמרחב מעקב חי."
            )
          );
          const okBtn = el("button", "btn ghost", "סגור");
          okBtn.type = "button";
          okBtn.addEventListener("click", closeModal);
          body.appendChild(okBtn);
          return;
        }

        const draft = preview.draft;
        const form = el("form", "space-form");
        const titleInput = document.createElement("input");
        titleInput.type = "text";
        titleInput.required = true;
        titleInput.value = draft.title;
        const tLbl = el("label", "space-form-field");
        tLbl.appendChild(el("span", "", `שם המרחב (${draft.icon || "📌"})`));
        tLbl.appendChild(titleInput);
        form.appendChild(tLbl);

        if (draft.description) {
          form.appendChild(el("p", "muted", draft.description));
        }

        const fieldsBox = el("div", "space-section-box");
        fieldsBox.appendChild(el("div", "space-section-title", "שדות מוצעים"));
        const fl = el("div", "space-section-items");
        for (const f of draft.fields || []) {
          fl.appendChild(el("span", "space-section-chip", `${f.label} (${f.type})`));
        }
        fieldsBox.appendChild(fl);
        form.appendChild(fieldsBox);

        const stBox = el("div", "space-section-box");
        stBox.appendChild(el("div", "space-section-title", "סטטוסים מוצעים"));
        const sl = el("div", "space-section-items");
        for (const s of draft.statuses || []) {
          sl.appendChild(
            el("span", `space-pill ${COLOR_CLASS[s.color] || "status-gray"}`, s.label)
          );
        }
        stBox.appendChild(sl);
        form.appendChild(stBox);

        const actions = el("div", "space-flag-actions");
        const confirmBtn = el("button", "btn primary", "צור מרחב");
        confirmBtn.type = "submit";
        const cancelBtn = el("button", "btn ghost", "ביטול");
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", closeModal);
        actions.appendChild(confirmBtn);
        actions.appendChild(cancelBtn);
        form.appendChild(actions);

        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          confirmBtn.disabled = true;
          try {
            const res = await apiFetch(
              `/assistant/api/routines/${encodeURIComponent(routine.routineId)}/promote/confirm`,
              {
                method: "POST",
                body: JSON.stringify({
                  draft: {...draft, title: titleInput.value.trim()},
                }),
              }
            );
            closeModal();
            if (typeof onLinked === "function") await onLinked();
            const tabSp = document.getElementById("tab-spaces");
            if (tabSp) tabSp.click();
            await openSpace({id: res.spaceId});
          } catch (err) {
            confirmBtn.disabled = false;
            showFeedback(`שגיאה בקידום רוטינה: ${err.message}`, true);
          }
        });
        body.appendChild(form);
      } catch (err) {
        body.textContent = "";
        body.appendChild(el("p", "space-date-stale", `שגיאה: ${err.message}`));
      }
    });
  }

  window.TikTakSpaces = {
    open: loadLibrary,
    openSpace,
    openPromoteModal,
  };
})();
