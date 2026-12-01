import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  getFirestore, collection, doc, setDoc, updateDoc, deleteDoc, onSnapshot
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";

// Paste your Firebase Web App config here for cross-device sync:
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyATWgb5uuSpL5g11g4sBayxk4T7PlSDrjM",
  authDomain: "daily-tracker-8ddca.firebaseapp.com",
  projectId: "daily-tracker-8ddca",
  storageBucket: "daily-tracker-8ddca.firebasestorage.app",
  messagingSenderId: "1005834651527",
  appId: "1:1005834651527:web:80787d73f21270c4937522"
};

const VALID_DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const VALID_CATEGORIES = ["Task", "Event", "Function"];
const OFFSET_LABELS = {
  0: "At exact time",
  5: "5m before",
  15: "15m before",
  30: "30m before",
  60: "1h before",
  1440: "1d before"
};

let db = null;
let unsubscribeSnapshot = null;
let currentFilter = "All";
let draftReminders = [0]; // Default: notify at exact time
let items = JSON.parse(localStorage.getItem("tracker_items_v1") || "[]");

// Elements
const syncStatus = document.getElementById("syncStatus");
const syncKeyInput = document.getElementById("syncKeyInput");
const draftRemindersEl = document.getElementById("draftReminders");
const container = document.getElementById("checklistContainer");

// Sanitize & validate Sync Key (alphanumeric + hyphen/underscore, 8-64 chars)
function sanitizeSyncKey(raw) {
  return String(raw || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

// Register Service Worker for PWA / APK support
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

// Initialize Firebase if configured
async function initCloud() {
  const isConfigured = FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.apiKey !== "YOUR_API_KEY";
  if (!isConfigured) {
    syncStatus.textContent = "Local Mode (Add Firebase config to sync)";
    render();
    return;
  }

  try {
    const app = initializeApp(FIREBASE_CONFIG);
    const auth = getAuth(app);
    await signInAnonymously(auth);
    db = getFirestore(app);

    let savedKey = sanitizeSyncKey(localStorage.getItem("tracker_sync_key"));
    if (!savedKey) {
      savedKey = "ws_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      localStorage.setItem("tracker_sync_key", savedKey);
    }
    syncKeyInput.value = savedKey;
    bindWorkspace(savedKey);
  } catch (err) {
    syncStatus.textContent = "Offline / Local Fallback";
    render();
  }
}

function bindWorkspace(syncKey) {
  if (!db || syncKey.length < 8) return;
  if (unsubscribeSnapshot) unsubscribeSnapshot();

  syncStatus.textContent = "Syncing...";
  const colRef = collection(db, "workspaces", syncKey, "items");

  unsubscribeSnapshot = onSnapshot(colRef, (snapshot) => {
    items = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
    localStorage.setItem("tracker_items_v1", JSON.stringify(items));
    syncStatus.textContent = "Cloud Synced";
    render();
  }, () => {
    syncStatus.textContent = "Sync Error (Check Rules)";
  });
}

// Draft Reminder Chips
function renderDraftReminders() {
  draftRemindersEl.textContent = "";
  draftReminders.forEach((offset) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = OFFSET_LABELS[offset] || `${offset}m before`;

    const rm = document.createElement("button");
    rm.type = "button";
    rm.textContent = "×";
    rm.onclick = () => {
      draftReminders = draftReminders.filter((o) => o !== offset);
      renderDraftReminders();
    };
    chip.appendChild(rm);
    draftRemindersEl.appendChild(chip);
  });
}

document.getElementById("addReminderChipBtn").onclick = () => {
  const offset = Number(document.getElementById("reminderOffset").value);
  if (!draftReminders.includes(offset) && draftReminders.length < 6) {
    draftReminders.push(offset);
    draftReminders.sort((a, b) => b - a);
    renderDraftReminders();
  }
};

// Persist helpers (Cloud + LocalStorage)
async function saveItem(item) {
  const syncKey = sanitizeSyncKey(syncKeyInput.value);
  if (db && syncKey.length >= 8) {
    await setDoc(doc(db, "workspaces", syncKey, "items", item.id), item);
  } else {
    const idx = items.findIndex((x) => x.id === item.id);
    if (idx >= 0) items[idx] = item;
    else items.push(item);
    localStorage.setItem("tracker_items_v1", JSON.stringify(items));
    render();
  }
}

async function patchItem(id, updates) {
  const syncKey = sanitizeSyncKey(syncKeyInput.value);
  if (db && syncKey.length >= 8) {
    await updateDoc(doc(db, "workspaces", syncKey, "items", id), updates);
  } else {
    const item = items.find((x) => x.id === id);
    if (item) Object.assign(item, updates);
    localStorage.setItem("tracker_items_v1", JSON.stringify(items));
    render();
  }
}

async function removeItem(id) {
  const syncKey = sanitizeSyncKey(syncKeyInput.value);
  if (db && syncKey.length >= 8) {
    await deleteDoc(doc(db, "workspaces", syncKey, "items", id));
  } else {
    items = items.filter((x) => x.id !== id);
    localStorage.setItem("tracker_items_v1", JSON.stringify(items));
    render();
  }
}

// Add new Task / Event / Function
document.getElementById("addItemBtn").onclick = async () => {
  const category = document.getElementById("itemCategory").value;
  const title = document.getElementById("itemTitle").value.trim().slice(0, 120);
  const day = document.getElementById("itemDay").value;
  const time = document.getElementById("itemTime").value;

  if (!title || !time || !VALID_DAYS.includes(day) || !VALID_CATEGORIES.includes(category)) {
    alert("Please enter a valid title, day, and time.");
    return;
  }

  const newItem = {
    id: crypto.randomUUID(),
    category,
    title,
    day,
    time,
    done: false,
    reminders: draftReminders.map((offset) => ({ offset, firedKey: "" })),
    createdAt: Date.now()
  };

  document.getElementById("itemTitle").value = "";
  draftReminders = [0];
  renderDraftReminders();
  await saveItem(newItem);
};

// Safe DOM Rendering (Zero innerHTML injection surface)
function render() {
  container.textContent = "";

  const filtered = items
    .filter((item) => {
      if (currentFilter === "All") return true;
      if (currentFilter === "Pending") return !item.done;
      if (currentFilter === "Done") return item.done;
      return item.category === currentFilter;
    })
    .sort((a, b) => VALID_DAYS.indexOf(a.day) - VALID_DAYS.indexOf(b.day) || a.time.localeCompare(b.time));

  filtered.forEach((item) => {
    const card = document.createElement("article");
    card.className = `card ${item.done ? "done" : ""}`;

    const top = document.createElement("div");
    top.className = "card-top";

    const main = document.createElement("div");
    main.className = "card-main";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = Boolean(item.done);
    checkbox.onchange = () => patchItem(item.id, { done: checkbox.checked });

    const textWrap = document.createElement("div");

    const titleLine = document.createElement("div");
    const badge = document.createElement("span");
    badge.className = `badge badge-${item.category}`;
    badge.textContent = item.category;

    const titleSpan = document.createElement("strong");
    titleSpan.className = "title";
    titleSpan.textContent = item.title;

    titleLine.append(badge, titleSpan);

    const meta = document.createElement("div");
    meta.className = "meta";
    const remText = (item.reminders || []).map((r) => OFFSET_LABELS[r.offset] || `${r.offset}m`).join(", ");
    meta.textContent = `${item.day} at ${item.time}${remText ? ` • Alerts: ${remText}` : ""}`;

    textWrap.append(titleLine, meta);
    main.append(checkbox, textWrap);

    const actions = document.createElement("div");
    actions.className = "actions";

    const editBtn = document.createElement("button");
    editBtn.className = "btn-warn";
    editBtn.textContent = "Edit";

    const delBtn = document.createElement("button");
    delBtn.className = "btn-danger";
    delBtn.textContent = "Delete";
    delBtn.onclick = () => removeItem(item.id);

    actions.append(editBtn, delBtn);
    top.append(main, actions);
    card.appendChild(top);

    // Inline Day, Time & Reminder Editor
    const editBox = document.createElement("div");
    editBox.className = "edit-box";
    editBox.style.display = "none";

    const daySel = document.createElement("select");
    VALID_DAYS.forEach((d) => {
      const opt = document.createElement("option");
      opt.value = d;
      opt.textContent = d;
      if (d === item.day) opt.selected = true;
      daySel.appendChild(opt);
    });

    const timeInp = document.createElement("input");
    timeInp.type = "time";
    timeInp.value = item.time;

    const addRemSel = document.createElement("select");
    Object.entries(OFFSET_LABELS).forEach(([val, label]) => {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = `+ ${label}`;
      addRemSel.appendChild(opt);
    });

    const addRemBtn = document.createElement("button");
    addRemBtn.className = "btn-secondary";
    addRemBtn.textContent = "Add Alert";
    addRemBtn.onclick = () => {
      const off = Number(addRemSel.value);
      const updated = [...(item.reminders || [])];
      if (!updated.some((r) => r.offset === off)) {
        updated.push({ offset: off, firedKey: "" });
        patchItem(item.id, { reminders: updated });
      }
    };

    const saveBtn = document.createElement("button");
    saveBtn.className = "btn-success";
    saveBtn.textContent = "Save";
    saveBtn.onclick = () => {
      if (!timeInp.value) return;
      // Reset firedKey on schedule edit so updated reminders fire properly
      const resetReminders = (item.reminders || []).map((r) => ({ offset: r.offset, firedKey: "" }));
      patchItem(item.id, { day: daySel.value, time: timeInp.value, reminders: resetReminders });
    };

    editBtn.onclick = () => {
      editBox.style.display = editBox.style.display === "none" ? "flex" : "none";
    };

    editBox.append(daySel, timeInp, addRemSel, addRemBtn, saveBtn);
    card.appendChild(editBox);
    container.appendChild(card);
  });
}

// Filter controls
document.getElementById("filterBar").onclick = (e) => {
  if (e.target.tagName !== "BUTTON") return;
  document.querySelectorAll("#filterBar button").forEach((b) => b.classList.remove("active"));
  e.target.classList.add("active");
  currentFilter = e.target.dataset.filter;
  render();
};

// Sync Key button
document.getElementById("saveSyncKeyBtn").onclick = () => {
  const clean = sanitizeSyncKey(syncKeyInput.value);
  if (clean.length < 8) {
    alert("Sync Key must be at least 8 alphanumeric characters.");
    return;
  }
  syncKeyInput.value = clean;
  localStorage.setItem("tracker_sync_key", clean);
  bindWorkspace(clean);
};

// Notification permission & Multi-Reminder Scheduler (checks every 20s)
document.getElementById("enableNotifBtn").onclick = async () => {
  if (!("Notification" in window)) return alert("Notifications not supported on this browser.");
  const perm = await Notification.requestPermission();
  alert(perm === "granted" ? "Alerts enabled!" : "Permission denied in browser settings.");
};

setInterval(() => {
  const now = new Date();
  const todayName = VALID_DAYS[(now.getDay() + 6) % 7]; // Convert Sun=0..Sat=6 to Mon=0..Sun=6
  const dateStamp = now.toISOString().slice(0, 10);

  items.forEach((item) => {
    if (item.done || !item.reminders) return;
    const [hh, mm] = item.time.split(":").map(Number);

    item.reminders.forEach((rem, idx) => {
      // Calculate target trigger time on the scheduled day
      const target = new Date(now);
      const dayDiff = VALID_DAYS.indexOf(item.day) - VALID_DAYS.indexOf(todayName);
      target.setDate(now.getDate() + dayDiff);
      target.setHours(hh, mm - rem.offset, 0, 0);

      const diffMs = now - target;
      const fireToken = `${dateStamp}_${rem.offset}`;

      if (diffMs >= 0 && diffMs < 60000 && rem.firedKey !== fireToken) {
        rem.firedKey = fireToken;
        if ("Notification" in window && Notification.permission === "granted") {
          new Notification(`[${item.category}] ${item.title}`, {
            body: `${item.day} at ${item.time} (${OFFSET_LABELS[rem.offset] || rem.offset + "m"})`
          });
        }
        const updated = [...item.reminders];
        updated[idx] = rem;
        patchItem(item.id, { reminders: updated });
      }
    });
  });
}, 20000);

renderDraftReminders();
initCloud();