import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, setDoc, updateDoc, deleteDoc, onSnapshot
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";

// PASTE YOUR 6 FIREBASE CONFIG LINES HERE:
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyATWgb5uuSpL5g11g4sBayxk4T7PlSDrjM",
  authDomain: "daily-tracker-8ddca.firebaseapp.com",
  projectId: "daily-tracker-8ddca",
  storageBucket: "daily-tracker-8ddca.firebasestorage.app",
  messagingSenderId: "1005834651527",
  appId: "1:1005834651527:web:80787d73f21270c4937522"
};

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];
const DAYS_SHORT = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const DAYS_FULL = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const REPEAT_LABELS = {
  none: "Once",
  daily: "Daily",
  weekdays: "Weekdays (Mon–Fri)",
  weekly: "Weekly",
  monthly: "Monthly"
};
const OFFSET_LABELS = {
  0: "At time",
  5: "5m before",
  15: "15m before",
  30: "30m before",
  60: "1h before",
  1440: "1d before"
};

// Local-timezone safe date helpers
function toDateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function parseDateStr(str) {
  const [y, m, d] = str.split("-").map(Number);
  return new Date(y, m - 1, d);
}
function formatTime12(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
}
function sanitizeSyncKey(raw) {
  return String(raw || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

// App State
let db = null;
let unsubscribeSnapshot = null;
let items = JSON.parse(localStorage.getItem("gcal_tracker_v2") || "[]");
let selectedDateStr = toDateStr(new Date());
let viewMonthDate = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
let activeCategories = new Set(["Event", "Task", "Function"]);

// Modal State
let editingId = null;
let modalCategory = "Event";
let modalReminders = [0];

// Service Worker
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

// Theme Initialization
if (localStorage.getItem("gcal_theme") === "dark") {
  document.body.classList.add("dark");
  document.getElementById("themeBtn").textContent = "☀️";
}
document.getElementById("todayIconNum").textContent = new Date().getDate();

function syncThemeColor(isDark) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", isDark ? "#1e1f20" : "#ffffff");
}
syncThemeColor(document.body.classList.contains("dark"));

document.getElementById("themeBtn").onclick = () => {
  const isDark = document.body.classList.toggle("dark");
  localStorage.setItem("gcal_theme", isDark ? "dark" : "light");
  document.getElementById("themeBtn").textContent = isDark ? "☀️" : "🌙";
  syncThemeColor(isDark);
};

// Check if an item occurs on a target YYYY-MM-DD date
function occursOnDate(item, targetStr) {
  if (!item.date && item.day) {
    const targetDayName = DAYS_FULL[parseDateStr(targetStr).getDay()];
    return item.day === targetDayName;
  }
  if (!item.date) return false;
  if (targetStr < item.date) return false;
  if (item.date === targetStr) return true;

  const start = parseDateStr(item.date);
  const target = parseDateStr(targetStr);
  const repeat = item.repeat || "none";

  if (repeat === "daily") return true;
  if (repeat === "weekdays") {
    const dow = target.getDay();
    return dow >= 1 && dow <= 5;
  }
  if (repeat === "weekly") return start.getDay() === target.getDay();
  if (repeat === "monthly") return start.getDate() === target.getDate();
  return false;
}

function isCompletedOnDate(item, dateStr) {
  if ((item.repeat || "none") === "none") return Boolean(item.done);
  return Array.isArray(item.completedDates) && item.completedDates.includes(dateStr);
}

// Export item as native .ics calendar alarm for phone lock-screen reminders
function exportNativeAlarm(item, dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = (item.time || "09:00").split(":").map(Number);
  const start = new Date(y, m - 1, d, hh, mm, 0);
  const end = new Date(start.getTime() + 30 * 60000);

  const fmtICS = (dt) =>
    dt.getFullYear() +
    String(dt.getMonth() + 1).padStart(2, "0") +
    String(dt.getDate()).padStart(2, "0") + "T" +
    String(dt.getHours()).padStart(2, "0") +
    String(dt.getMinutes()).padStart(2, "0") + "00";

  const rruleMap = {
    daily: "RRULE:FREQ=DAILY",
    weekdays: "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
    weekly: "RRULE:FREQ=WEEKLY",
    monthly: "RRULE:FREQ=MONTHLY"
  };

  const alarms = (item.reminders && item.reminders.length > 0 ? item.reminders : [{ offset: 0 }])
    .map((r) => [
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${item.title}`,
      `TRIGGER:-PT${Number(r.offset) || 0}M`,
      "END:VALARM"
    ].join("\r\n"))
    .join("\r\n");

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//DailyTracker//LocalAlarm//EN",
    "BEGIN:VEVENT",
    `UID:${item.id}@dailytracker.local`,
    `DTSTAMP:${fmtICS(new Date())}`,
    `DTSTART:${fmtICS(start)}`,
    `DTEND:${fmtICS(end)}`,
    `SUMMARY:[${item.category}] ${item.title}`,
    item.repeat && rruleMap[item.repeat] ? rruleMap[item.repeat] : null,
    alarms,
    "END:VEVENT",
    "END:VCALENDAR"
  ].filter(Boolean).join("\r\n");

  const blob = new Blob([lines], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${item.title.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 30) || "reminder"}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Cloud Sync Setup with Offline Persistence
const syncPill = document.getElementById("syncPill");
const syncKeyField = document.getElementById("syncKeyField");

async function initCloud() {
  const configured = FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.apiKey !== "YOUR_API_KEY";
  if (!configured) {
    syncPill.textContent = "Local Mode";
    renderAll();
    return;
  }
  try {
    const app = initializeApp(FIREBASE_CONFIG);
    await signInAnonymously(getAuth(app));
    try {
      db = initializeFirestore(app, {
        localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
      });
    } catch {
      db = getFirestore(app);
    }

    let key = sanitizeSyncKey(localStorage.getItem("tracker_sync_key"));
    if (!key) {
      key = "ws_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      localStorage.setItem("tracker_sync_key", key);
    }
    syncKeyField.value = key;
    bindWorkspace(key);
  } catch (err) {
    syncPill.textContent = "Offline Mode";
    renderAll();
  }
}

function bindWorkspace(syncKey) {
  if (!db || syncKey.length < 8) return;
  if (unsubscribeSnapshot) unsubscribeSnapshot();
  syncPill.textContent = "Syncing...";

  const colRef = collection(db, "workspaces", syncKey, "items");
  unsubscribeSnapshot = onSnapshot(colRef, (snap) => {
    items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    localStorage.setItem("gcal_tracker_v2", JSON.stringify(items));
    syncPill.textContent = "● Cloud Synced";
    syncPill.classList.add("synced");
    renderAll();
  }, (err) => {
    syncPill.textContent = `Sync Blocked (${err.code || "rules"})`;
    syncPill.classList.remove("synced");
    renderAll();
  });
}

// Optimistic CRUD Operations (updates screen immediately, then syncs to cloud)
async function saveItem(item) {
  const idx = items.findIndex((x) => x.id === item.id);
  if (idx >= 0) items[idx] = item;
  else items.push(item);
  localStorage.setItem("gcal_tracker_v2", JSON.stringify(items));
  renderAll();

  const key = sanitizeSyncKey(syncKeyField.value);
  if (db && key.length >= 8) {
    try {
      await setDoc(doc(db, "workspaces", key, "items", item.id), item);
    } catch (err) {
      syncPill.textContent = `Save Sync Failed: ${err.code || "Update Rules"}`;
      syncPill.classList.remove("synced");
    }
  }
}

async function patchItem(id, updates) {
  const found = items.find((x) => x.id === id);
  if (found) Object.assign(found, updates);
  localStorage.setItem("gcal_tracker_v2", JSON.stringify(items));
  renderAll();

  const key = sanitizeSyncKey(syncKeyField.value);
  if (db && key.length >= 8) {
    try {
      await updateDoc(doc(db, "workspaces", key, "items", id), updates);
    } catch (err) {
      syncPill.textContent = `Update Sync Failed: ${err.code || "Update Rules"}`;
      syncPill.classList.remove("synced");
    }
  }
}

async function removeItem(id) {
  items = items.filter((x) => x.id !== id);
  localStorage.setItem("gcal_tracker_v2", JSON.stringify(items));
  renderAll();

  const key = sanitizeSyncKey(syncKeyField.value);
  if (db && key.length >= 8) {
    try {
      await deleteDoc(doc(db, "workspaces", key, "items", id));
    } catch (err) {
      syncPill.textContent = `Delete Sync Failed: ${err.code || "error"}`;
    }
  }
}

// Render Monthly Mini Calendar
function renderMiniCalendar() {
  const year = viewMonthDate.getFullYear();
  const month = viewMonthDate.getMonth();
  const label = `${MONTHS[month]} ${year}`;
  document.getElementById("miniCalMonth").textContent = label;
  document.getElementById("headerMonthLabel").textContent = label;

  const grid = document.getElementById("miniCalGrid");
  grid.textContent = "";

  const firstWeekday = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const prevMonthDays = new Date(year, month, 0).getDate();
  const todayStr = toDateStr(new Date());

  for (let i = 0; i < 42; i++) {
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = "cal-day";

    let cellDate;
    if (i < firstWeekday) {
      const dayNum = prevMonthDays - firstWeekday + i + 1;
      cellDate = new Date(year, month - 1, dayNum);
      cell.classList.add("other-month");
    } else if (i >= firstWeekday + daysInMonth) {
      const dayNum = i - (firstWeekday + daysInMonth) + 1;
      cellDate = new Date(year, month + 1, dayNum);
      cell.classList.add("other-month");
    } else {
      const dayNum = i - firstWeekday + 1;
      cellDate = new Date(year, month, dayNum);
    }

    const cellStr = toDateStr(cellDate);
    cell.textContent = cellDate.getDate();

    if (cellStr === todayStr) cell.classList.add("today");
    else if (cellStr === selectedDateStr) cell.classList.add("selected");

    const dayItems = items.filter((it) => activeCategories.has(it.category) && occursOnDate(it, cellStr));
    if (dayItems.length > 0) {
      const dots = document.createElement("div");
      dots.className = "cal-dots";
      const types = [...new Set(dayItems.map((x) => x.category))].slice(0, 3);
      types.forEach((cat) => {
        const dot = document.createElement("span");
        dot.className = "cal-dot";
        dot.style.background = cat === "Event" ? "var(--event-color)" : cat === "Task" ? "var(--task-color)" : "var(--func-color)";
        dots.appendChild(dot);
      });
      cell.appendChild(dots);
    }

    cell.onclick = () => {
      selectedDateStr = cellStr;
      viewMonthDate = new Date(cellDate.getFullYear(), cellDate.getMonth(), 1);
      renderAll();
    };

    grid.appendChild(cell);
  }
}

// Render Right Day Agenda
function renderAgenda() {
  const selDate = parseDateStr(selectedDateStr);
  document.getElementById("agendaDayShort").textContent = DAYS_SHORT[selDate.getDay()];
  document.getElementById("agendaDayNum").textContent = selDate.getDate();
  document.getElementById("agendaFullDate").textContent =
    `${DAYS_FULL[selDate.getDay()]}, ${MONTHS[selDate.getMonth()]} ${selDate.getDate()}, ${selDate.getFullYear()}`;

  const list = document.getElementById("agendaList");
  list.textContent = "";

  const dayItems = items
    .filter((it) => activeCategories.has(it.category) && occursOnDate(it, selectedDateStr))
    .sort((a, b) => (a.time || "00:00").localeCompare(b.time || "00:00"));

  const doneCount = dayItems.filter((it) => isCompletedOnDate(it, selectedDateStr)).length;
  document.getElementById("agendaSummary").textContent =
    dayItems.length === 0
      ? "Nothing scheduled for this day"
      : `${dayItems.length} scheduled • ${doneCount} completed`;

  if (dayItems.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const msg = document.createElement("p");
    msg.textContent = "Your schedule is clear on this date.";
    const addBtn = document.createElement("button");
    addBtn.className = "btn btn-primary";
    addBtn.textContent = "+ Schedule Event or Task";
    addBtn.onclick = () => openItemModal(null);
    empty.append(msg, addBtn);
    list.appendChild(empty);
    return;
  }

  dayItems.forEach((item) => {
    const done = isCompletedOnDate(item, selectedDateStr);
    const row = document.createElement("article");
    row.className = `agenda-item type-${item.category} ${done ? "completed" : ""}`;

    const timeCol = document.createElement("div");
    timeCol.className = "time-col";
    timeCol.textContent = formatTime12(item.time || "09:00");

    const body = document.createElement("div");
    body.className = "item-body";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "item-check";
    checkbox.checked = done;
    checkbox.onchange = () => {
      if ((item.repeat || "none") === "none") {
        patchItem(item.id, { done: checkbox.checked });
      } else {
        const set = new Set(item.completedDates || []);
        if (checkbox.checked) set.add(selectedDateStr);
        else set.delete(selectedDateStr);
        patchItem(item.id, { completedDates: [...set] });
      }
    };

    const details = document.createElement("div");
    const titleEl = document.createElement("div");
    titleEl.className = "item-title";
    titleEl.textContent = item.title;

    const tags = document.createElement("div");
    tags.className = "item-tags";

    const catTag = document.createElement("span");
    catTag.className = `tag ${item.category}`;
    catTag.textContent = item.category;
    tags.appendChild(catTag);

    if (item.repeat && item.repeat !== "none") {
      const repTag = document.createElement("span");
      repTag.className = "tag";
      repTag.textContent = `↻ ${REPEAT_LABELS[item.repeat] || item.repeat}`;
      tags.appendChild(repTag);
    }

    if (Array.isArray(item.reminders) && item.reminders.length > 0) {
      const remTag = document.createElement("span");
      remTag.className = "tag";
      const names = item.reminders.map((r) => OFFSET_LABELS[r.offset] || `${r.offset}m`).join(", ");
      remTag.textContent = `🔔 ${names}`;
      tags.appendChild(remTag);
    }

    details.append(titleEl, tags);
    body.append(checkbox, details);

    const actions = document.createElement("div");
    actions.className = "item-actions";

    const alarmBtn = document.createElement("button");
    alarmBtn.className = "btn";
    alarmBtn.title = "Add to Phone Calendar Alarm (works offline & when closed)";
    alarmBtn.textContent = "Alarm";
    alarmBtn.onclick = () => exportNativeAlarm(item, selectedDateStr);

    const editBtn = document.createElement("button");
    editBtn.className = "btn";
    editBtn.textContent = "Edit";
    editBtn.onclick = () => openItemModal(item);

    const delBtn = document.createElement("button");
    delBtn.className = "btn";
    delBtn.style.color = "var(--danger)";
    delBtn.textContent = "Delete";
    delBtn.onclick = () => removeItem(item.id);

    actions.append(alarmBtn, editBtn, delBtn);
    row.append(timeCol, body, actions);
    list.appendChild(row);
  });
}

function renderAll() {
  renderMiniCalendar();
  renderAgenda();
}

// Guided Create / Edit Modal Logic
const itemBackdrop = document.getElementById("itemModalBackdrop");

function renderModalReminders() {
  const wrap = document.getElementById("modalRemChips");
  wrap.textContent = "";
  if (modalReminders.length === 0) {
    const none = document.createElement("span");
    none.style.fontSize = "0.8rem";
    none.style.color = "var(--muted)";
    none.textContent = "No reminders set";
    wrap.appendChild(none);
    return;
  }
  modalReminders.forEach((off) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = OFFSET_LABELS[off] || `${off}m before`;
    const x = document.createElement("button");
    x.type = "button";
    x.textContent = "×";
    x.onclick = () => {
      modalReminders = modalReminders.filter((v) => v !== off);
      renderModalReminders();
    };
    chip.appendChild(x);
    wrap.appendChild(chip);
  });
}

function setModalCategory(cat) {
  modalCategory = cat;
  document.querySelectorAll("#typeSelector .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.type === cat);
  });
}

function openItemModal(existingItem) {
  editingId = existingItem ? existingItem.id : null;
  document.getElementById("modalTitle").textContent = existingItem ? "Edit Schedule Item" : "Create Event or Task";
  document.getElementById("fDate").value = existingItem?.date || selectedDateStr;
  setModalCategory(existingItem?.category || "Event");
  document.getElementById("fTitle").value = existingItem?.title || "";
  document.getElementById("fTime").value = existingItem?.time || "09:00";
  document.getElementById("fRepeat").value = existingItem?.repeat || "none";
  modalReminders = existingItem ? (existingItem.reminders || []).map((r) => r.offset) : [0];
  renderModalReminders();
  itemBackdrop.classList.add("open");
  document.getElementById("fTitle").focus();
}

document.getElementById("typeSelector").onclick = (e) => {
  if (e.target.dataset.type) setModalCategory(e.target.dataset.type);
};

document.getElementById("addRemBtn").onclick = () => {
  const off = Number(document.getElementById("fRemSelect").value);
  if (!modalReminders.includes(off) && modalReminders.length < 6) {
    modalReminders.push(off);
    modalReminders.sort((a, b) => b - a);
    renderModalReminders();
  }
};

document.getElementById("saveModalBtn").onclick = async () => {
  const date = document.getElementById("fDate").value;
  const title = document.getElementById("fTitle").value.trim().slice(0, 120);
  const time = document.getElementById("fTime").value;
  const repeat = document.getElementById("fRepeat").value;

  if (!date || !title || !time) {
    alert("Please choose a date, enter a title, and set a time.");
    return;
  }

  const existing = editingId ? items.find((x) => x.id === editingId) : null;
  const payload = {
    id: editingId || crypto.randomUUID(),
    category: modalCategory,
    title,
    date,
    day: DAYS_FULL[parseDateStr(date).getDay()],
    time,
    repeat,
    done: existing ? Boolean(existing.done) : false,
    completedDates: existing?.completedDates || [],
    reminders: modalReminders.map((offset) => ({ offset, firedKey: "" })),
    createdAt: existing?.createdAt || Date.now()
  };

  selectedDateStr = date;
  const dObj = parseDateStr(date);
  viewMonthDate = new Date(dObj.getFullYear(), dObj.getMonth(), 1);

  itemBackdrop.classList.remove("open");
  await saveItem(payload);
};

document.getElementById("openCreateBtn").onclick = () => openItemModal(null);
document.getElementById("quickAddDateBtn").onclick = () => openItemModal(null);
document.getElementById("closeModalBtn").onclick = () => itemBackdrop.classList.remove("open");
document.getElementById("cancelModalBtn").onclick = () => itemBackdrop.classList.remove("open");

// Navigation Controls
document.getElementById("todayBtn").onclick = () => {
  const now = new Date();
  selectedDateStr = toDateStr(now);
  viewMonthDate = new Date(now.getFullYear(), now.getMonth(), 1);
  renderAll();
};

document.getElementById("prevDayBtn").onclick = () => {
  const d = parseDateStr(selectedDateStr);
  d.setDate(d.getDate() - 1);
  selectedDateStr = toDateStr(d);
  viewMonthDate = new Date(d.getFullYear(), d.getMonth(), 1);
  renderAll();
};

document.getElementById("nextDayBtn").onclick = () => {
  const d = parseDateStr(selectedDateStr);
  d.setDate(d.getDate() + 1);
  selectedDateStr = toDateStr(d);
  viewMonthDate = new Date(d.getFullYear(), d.getMonth(), 1);
  renderAll();
};

document.getElementById("prevMonthBtn").onclick = () => {
  viewMonthDate = new Date(viewMonthDate.getFullYear(), viewMonthDate.getMonth() - 1, 1);
  renderMiniCalendar();
};

document.getElementById("nextMonthBtn").onclick = () => {
  viewMonthDate = new Date(viewMonthDate.getFullYear(), viewMonthDate.getMonth() + 1, 1);
  renderMiniCalendar();
};

// Category Filter Checkboxes
document.querySelectorAll(".filter-group input[type='checkbox']").forEach((cb) => {
  cb.onchange = () => {
    if (cb.checked) activeCategories.add(cb.dataset.cat);
    else activeCategories.delete(cb.dataset.cat);
    renderAll();
  };
});

// Sync Modal & Alerts
const syncBackdrop = document.getElementById("syncModalBackdrop");
syncPill.onclick = () => syncBackdrop.classList.add("open");
document.getElementById("closeSyncModalBtn").onclick = () => syncBackdrop.classList.remove("open");
document.getElementById("cancelSyncBtn").onclick = () => syncBackdrop.classList.remove("open");

document.getElementById("applySyncBtn").onclick = () => {
  const clean = sanitizeSyncKey(syncKeyField.value);
  if (clean.length < 8) {
    alert("Sync Key must be at least 8 alphanumeric characters.");
    return;
  }
  syncKeyField.value = clean;
  localStorage.setItem("tracker_sync_key", clean);
  syncBackdrop.classList.remove("open");
  bindWorkspace(clean);
};

document.getElementById("notifBtn").onclick = async () => {
  if (!("Notification" in window)) return alert("Notifications are not supported on this browser.");
  const perm = await Notification.requestPermission();
  alert(perm === "granted" ? "Browser reminders enabled!" : "Please allow notifications in browser settings.");
};

// Multi-Reminder Check (every 20s while open)
setInterval(() => {
  const now = new Date();
  const todayStr = toDateStr(now);

  items.forEach((item) => {
    if (!item.reminders || item.reminders.length === 0) return;
    if (isCompletedOnDate(item, todayStr)) return;
    if (!occursOnDate(item, todayStr)) return;

    const [hh, mm] = (item.time || "09:00").split(":").map(Number);

    item.reminders.forEach((rem, idx) => {
      const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm - rem.offset, 0, 0);
      const diffMs = now - target;
      const token = `${todayStr}_${rem.offset}`;

      if (diffMs >= 0 && diffMs < 60000 && rem.firedKey !== token) {
        rem.firedKey = token;
        if ("Notification" in window && Notification.permission === "granted") {
          new Notification(`[${item.category}] ${item.title}`, {
            body: `${formatTime12(item.time)} • ${OFFSET_LABELS[rem.offset] || rem.offset + "m before"}`
          });
        }
        const updated = [...item.reminders];
        updated[idx] = rem;
        patchItem(item.id, { reminders: updated });
      }
    });
  });
}, 20000);

renderAll();
initCloud();