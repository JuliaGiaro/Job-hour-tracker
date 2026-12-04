// Stämpelklockan: Firebase Authentication (e-post/lösenord) + Cloud Firestore.
// Datamodell (se firestore.rules):
//   users/{uid}                 inställningar: target, lunch, updatedAt (+ valfritt breakfastOn, breakfast)
//   users/{uid}/days/{datum}    en dag: date, clockIn, clockOut, lunch, updatedAt (+ valfritt breakfast)
// Frukostfälten är valfria: gamla dokument utan dem läses som 0 minuter och skrivs aldrig om automatiskt.
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, sendPasswordResetEmail, signOut
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";
import {
  initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, collection, setDoc, deleteDoc, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyAq3aNwHL4f4hR1u2ku9F5D5KZAP04nLL4",
  authDomain: "job-hour-tracker.firebaseapp.com",
  projectId: "job-hour-tracker",
  storageBucket: "job-hour-tracker.firebasestorage.app",
  messagingSenderId: "985842776564",
  appId: "1:985842776564:web:e6f664f6c2d99d20b5e1a1",
  measurementId: "G-G4K2Q0J4RK"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
auth.languageCode = "sv";

// Lokal cache gör att stämplingar fungerar utan nät och skickas när telefonen är online igen.
let db;
try {
  db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
} catch (e) {
  db = getFirestore(app);
}

/* ---------- hjälpfunktioner ---------- */
const $ = id => document.getElementById(id);
const pad = n => String(n).padStart(2, "0");
const keyOf = d => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const hm = d => pad(d.getHours()) + ":" + pad(d.getMinutes());
const toMin = s => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
const DEFAULTS = { target: 8, lunch: 30, breakfastOn: false, breakfast: 30 };

let uid = null;
let settings = { ...DEFAULTS };
let days = {};            // datum -> { date, clockIn, clockOut, lunch, breakfast }
let loaded = false;
let viewPeriod = null;
let lastStamp = null;
let editingKey = null;
let unsubs = [];

/* ---------- perioder: 26:e till 25:e ---------- */
function periodEnd(key) {
  let [y, m, d] = key.split("-").map(Number);
  if (d > 25) { m++; if (m > 12) { m = 1; y++; } }
  return y + "-" + pad(m) + "-25";
}
function shiftPeriod(endKey, n) {
  let [y, m] = endKey.split("-").map(Number);
  m += n; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; }
  return y + "-" + pad(m) + "-25";
}
const periodStart = endKey => shiftPeriod(endKey, -1).slice(0, 8) + "26";
const shortDate = key => new Date(key + "T12:00").toLocaleDateString("sv-SE", { day: "numeric", month: "short" });
const dayName = key => new Date(key + "T12:00").toLocaleDateString("sv-SE", { weekday: "short", day: "numeric" });

/* ---------- timmar ---------- */
function dayHours(day) {
  if (!day || !day.clockIn || !day.clockOut) return null;
  let mins = toMin(day.clockOut) - toMin(day.clockIn);
  if (mins < 0) mins += 1440;
  return (mins - breakMins(day)) / 60;
}
const breakMins = day => (Number(day.lunch) || 0) + (Number(day.breakfast) || 0);
function fmt(h, signed) {
  const neg = h < 0; const t = Math.round(Math.abs(h) * 60);
  const s = Math.floor(t / 60) + " h " + pad(t % 60) + " min";
  if (!signed) return s;
  return (t === 0 ? "" : neg ? "−" : "+") + s;
}
const sortedDays = () => Object.keys(days).sort().map(k => [k, days[k]]);
function openShift() {
  const list = sortedDays().filter(([, d]) => d.clockIn && !d.clockOut);
  return list.length ? list[list.length - 1] : null;
}

/* ---------- rasttimer ---------- */
// While a break runs, the planned length (e.g. 30 min) is taken off the day. When the break is
// ended ("Tillbaka från …", starting the other break, or clocking out) the real length replaces it.
// A break nobody ends keeps the planned length.
const BREAKS = [
  { f: "breakfast", the: "Frukosten", back: "Tillbaka från frukost" },
  { f: "lunch", the: "Lunchen", back: "Tillbaka från lunch" }
];
const BREAK_TIME_FIELDS = ["breakfastStart", "breakfastEnd", "lunchStart", "lunchEnd"];
const hms = d => hm(d) + ":" + pad(d.getSeconds());
const OVERRUN_SHOWN_MIN = 60;   // forgot to press "Tillbaka"? the timer disappears an hour after the break ended
function clockAt(k, clockIn, t) {
  // a time on the shift's day; after midnight if it is earlier than the clock-in
  const d = new Date(k + "T" + (t.length === 5 ? t + ":00" : t));
  return t.slice(0, 5) < clockIn ? new Date(d.getTime() + 86400000) : d;
}
function activeBreak(k, d, now = new Date()) {
  for (const b of BREAKS) {
    const start = d[b.f + "Start"], mins = Number(d[b.f]) || 0;
    if (!start || d[b.f + "End"] || mins <= 0) continue;
    const startAt = clockAt(k, d.clockIn, start), endsAt = new Date(startAt.getTime() + mins * 60000);
    if (now - endsAt < OVERRUN_SHOWN_MIN * 60000) return { ...b, startAt, endsAt };
  }
  return null;
}
// Ends a break: saves the return time and replaces the planned minutes with the real ones.
function finishBreak(d, ab, now) {
  const real = Math.min(180, Math.max(0, Math.round((now - ab.startAt) / 60000)));
  return { ...d, [ab.f + "End"]: hms(now), [ab.f]: real };
}
// ends whatever break is running (when another break starts, or at clock-out)
function endBreaks(k, d, now) {
  const ab = activeBreak(k, d, now);
  return ab ? finishBreak(d, ab, now) : { ...d };
}
const mmss = ms => { const s = Math.floor(Math.abs(ms) / 1000); return Math.floor(s / 60) + ":" + pad(s % 60); };
function showBreak(ab, now) {
  const left = ab.endsAt - now, big = $("big");
  if (left > 0) {
    $("status").textContent = ab.the + " började " + hm(ab.startAt) + ", slut " + hm(ab.endsAt);
    big.textContent = mmss(left); big.className = "big onbreak";
  } else {
    $("status").textContent = ab.the + " slutade " + hm(ab.endsAt) + ". Du är över med";
    big.textContent = "+" + mmss(left); big.className = "big over";
  }
}

/* ---------- Firestore ---------- */
const dayRef = key => doc(db, "users", uid, "days", key);

function saveDay(key, day) {
  // Uppdatera skärmen direkt; Firestore köar skrivningen om nätet saknas.
  if (day) {
    const data = { date: key, clockIn: day.clockIn, clockOut: day.clockOut || null, lunch: Number(day.lunch) || 0 };
    if (Number(day.breakfast) > 0) data.breakfast = Math.round(Number(day.breakfast));
    // Valfria rasttider (bara för timern, påverkar inte uträkningen): sparas bara om de finns
    for (const f of BREAK_TIME_FIELDS) if (typeof day[f] === "string" && day[f]) data[f] = day[f];
    days[key] = data;
    setDoc(dayRef(key), { ...data, updatedAt: serverTimestamp() }).catch(fail);
  } else {
    delete days[key];
    deleteDoc(dayRef(key)).catch(fail);
  }
  render();
}
function saveSettings() {
  setDoc(doc(db, "users", uid), {
    target: Number(settings.target), lunch: Math.round(Number(settings.lunch)),
    breakfastOn: !!settings.breakfastOn, breakfast: Math.round(Number(settings.breakfast)),
    updatedAt: serverTimestamp()
  }).catch(fail);
}
function fail(e) {
  console.error(e);
  const code = e && e.code;
  toast(code === "permission-denied"
    ? "Servern nekade sparningen. Kontrollera att säkerhetsreglerna är publicerade."
    : "Kunde inte spara just nu. Försök igen om en stund.");
}

function listen() {
  unsubs.push(onSnapshot(doc(db, "users", uid), snap => {
    const d = snap.exists() ? snap.data() : {};
    settings = {
      target: d.target ?? DEFAULTS.target, lunch: d.lunch ?? DEFAULTS.lunch,
      breakfastOn: d.breakfastOn ?? DEFAULTS.breakfastOn, breakfast: d.breakfast ?? DEFAULTS.breakfast
    };
    render();
  }, fail));
  unsubs.push(onSnapshot(collection(db, "users", uid, "days"), { includeMetadataChanges: true }, snap => {
    const fresh = {};
    snap.forEach(d => {
      const v = d.data();
      fresh[d.id] = { date: d.id, clockIn: v.clockIn, clockOut: v.clockOut || null, lunch: v.lunch || 0, breakfast: v.breakfast || 0 };
      for (const f of BREAK_TIME_FIELDS) if (v[f]) fresh[d.id][f] = v[f];
    });
    days = fresh; loaded = true;
    $("sync").textContent = snap.metadata.hasPendingWrites
      ? "Sparat på telefonen. Skickas när du har nät."
      : snap.metadata.fromCache ? "Visar sparade tider. Ansluter…" : "";
    render();
  }, fail));
}
function stopListening() { unsubs.forEach(u => u()); unsubs = []; }

/* ---------- inloggning ---------- */
let signUpMode = false;
function setAuthMode(up) {
  signUpMode = up;
  $("authTitle").textContent = up ? "Skapa konto" : "Logga in";
  $("aSubmit").textContent = up ? "Skapa konto" : "Logga in";
  $("aToggle").textContent = up ? "Jag har redan ett konto" : "Skapa konto";
  $("aPass").autocomplete = up ? "new-password" : "current-password";
  $("aReset").hidden = up;
  $("aError").textContent = "";
}
const authMessages = {
  "auth/invalid-credential": "Fel e-post eller lösenord.",
  "auth/invalid-email": "E-postadressen ser inte rätt ut.",
  "auth/missing-password": "Skriv ett lösenord.",
  "auth/email-already-in-use": "Det finns redan ett konto med den e-postadressen. Logga in i stället.",
  "auth/weak-password": "Lösenordet måste vara minst 6 tecken.",
  "auth/too-many-requests": "För många försök. Vänta en stund och försök igen.",
  "auth/network-request-failed": "Ingen anslutning. Kontrollera nätet.",
  "auth/operation-not-allowed": "Inloggning med e-post är inte aktiverad i Firebase än."
};
$("aToggle").onclick = () => setAuthMode(!signUpMode);
$("authForm").onsubmit = async e => {
  e.preventDefault();
  const email = $("aEmail").value.trim(), pass = $("aPass").value;
  $("aError").textContent = ""; $("aSubmit").disabled = true;
  try {
    if (signUpMode) await createUserWithEmailAndPassword(auth, email, pass);
    else await signInWithEmailAndPassword(auth, email, pass);
  } catch (err) {
    $("aError").textContent = authMessages[err.code] || "Något gick fel. Försök igen.";
  } finally { $("aSubmit").disabled = false; }
};
$("aReset").onclick = async () => {
  const email = $("aEmail").value.trim();
  if (!email) { $("aError").textContent = "Skriv din e-post först, tryck sedan här igen."; return; }
  try {
    await sendPasswordResetEmail(auth, email);
    $("aError").textContent = "";
    toast("Om kontot finns har ett mejl skickats till " + email + ".");
  } catch (err) { $("aError").textContent = authMessages[err.code] || "Kunde inte skicka mejlet."; }
};
$("signOut").onclick = () => signOut(auth);

onAuthStateChanged(auth, user => {
  stopListening();
  days = {}; settings = { ...DEFAULTS }; loaded = false; viewPeriod = null;
  uid = user ? user.uid : null;
  $("authView").hidden = !!user;
  $("appView").hidden = !user;
  if (user) {
    $("whoEmail").textContent = user.email || "";
    $("aPass").value = "";
    listen();
  } else {
    setAuthMode(false);
  }
  render();
});

/* ---------- knappar ---------- */
$("primary").onclick = () => {
  const now = new Date(), open = openShift();
  if (open) {
    lastStamp = open[0] + ":out";
    saveDay(open[0], { ...endBreaks(open[0], open[1], now), clockOut: hm(now) });
  } else {
    const k = keyOf(now);
    if (days[k] && days[k].clockOut) return;
    lastStamp = k + ":in";
    saveDay(k, { clockIn: hm(now), clockOut: null, lunch: 0 });
  }
};
function breakButton(f, stampId, defaultMins) {
  const open = openShift(); if (!open) return;
  const [k, d] = open, now = new Date(), ab = activeBreak(k, d, now);
  if (ab && ab.f === f) {                       // "Tillbaka från …": stop the timer, count the real minutes
    lastStamp = stampId;
    const done = finishBreak(d, ab, now);
    saveDay(k, done);
    toast((f === "lunch" ? "Lunch: " : "Frukost: ") + done[f] + " min");
    return;
  }
  if (d[f]) return;                             // already taken today
  lastStamp = stampId;
  const next = { ...endBreaks(k, d, now), [f]: defaultMins, [f + "Start"]: hms(now) };
  delete next[f + "End"];                       // a new start replaces an earlier, cancelled one
  saveDay(k, next);
}
$("breakfast").onclick = () => breakButton("breakfast", openShift() && openShift()[0] + ":break", Number(settings.breakfast) || 30);
$("lunch").onclick = () => breakButton("lunch", openShift() && openShift()[0] + ":lunch", Number(settings.lunch) || 30);
$("undo").onclick = () => {
  const k = keyOf(new Date()); if (!days[k]) return;
  lastStamp = null; saveDay(k, { ...days[k], clockOut: null });
};
$("prev").onclick = () => { viewPeriod = shiftPeriod(viewPeriod, -1); render(); };
$("next").onclick = () => { viewPeriod = shiftPeriod(viewPeriod, 1); render(); };

$("sTarget").onchange = e => { const v = parseFloat(e.target.value); if (v >= 1 && v <= 24) { settings.target = v; saveSettings(); render(); } else render(); };
$("sBreakfastOn").onchange = e => { settings.breakfastOn = e.target.checked; saveSettings(); render(); };
$("sBreakfast").onchange = e => { const v = parseInt(e.target.value, 10); if (v >= 0 && v <= 180) { settings.breakfast = v; saveSettings(); } else render(); };
$("sLunch").onchange = e => { const v = parseInt(e.target.value, 10); if (v >= 0 && v <= 180) { settings.lunch = v; saveSettings(); } else render(); };

/* ---------- rätta / lägga till dag ---------- */
function openEdit(key) {
  editingKey = key;
  const d = key ? days[key] : null;
  $("editTitle").textContent = key ? "Rätta " + dayName(key) : "Lägg till dag";
  $("dateField").hidden = !!key;
  $("eDate").value = keyOf(new Date());
  $("eIn").value = d ? d.clockIn || "" : "08:00";
  $("eOut").value = d ? d.clockOut || "" : "16:30";
  $("eLunch").value = d ? (d.lunch || 0) : settings.lunch;
  $("eBreakfast").value = d ? (d.breakfast || 0) : (settings.breakfastOn ? settings.breakfast : 0);
  $("eDelete").hidden = !key;
  $("edit").showModal();
}
$("addDay").onclick = () => openEdit(null);
$("eCancel").onclick = () => $("edit").close();
$("eSave").onclick = () => {
  const key = editingKey || $("eDate").value;
  const lunch = parseInt($("eLunch").value, 10) || 0;
  const breakfast = parseInt($("eBreakfast").value, 10) || 0;
  if (!key || !$("eIn").value) { toast("Fyll i datum och intid."); return; }
  if (lunch < 0 || lunch > 180) { toast("Lunch kan vara 0 till 180 minuter."); return; }
  if (breakfast < 0 || breakfast > 180) { toast("Frukost kan vara 0 till 180 minuter."); return; }
  if (!editingKey && days[key]) { toast("Den dagen finns redan. Tryck på raden för att rätta den."); return; }
  lastStamp = null;
  saveDay(key, { ...(editingKey ? days[key] : {}), clockIn: $("eIn").value, clockOut: $("eOut").value || null, lunch, breakfast });
  $("edit").close();
};
$("eDelete").onclick = () => {
  if (editingKey && confirm("Ta bort " + dayName(editingKey) + "?")) { lastStamp = null; saveDay(editingKey, null); }
  $("edit").close();
};

/* ---------- underlag timbank/komptid (PDF) ---------- */
// Read-only: builds the printable form from the days already loaded. Nothing is saved.
let underlagUrl = null;
const monthKey = d => d.getFullYear() + "-" + pad(d.getMonth() + 1);
$("export").onclick = () => {
  const now = new Date();
  // Early in a month you are usually handing in the previous one.
  const def = now.getDate() <= 10 ? new Date(now.getFullYear(), now.getMonth() - 1, 1) : now;
  $("uMonth").value = monthKey(def);
  resetUnderlag();
  $("underlagDlg").showModal();
};
function resetUnderlag() {
  $("uActions").hidden = false; $("uReady").hidden = true; $("uMake").disabled = false; $("uInfo").textContent = "";
  if (underlagUrl) { URL.revokeObjectURL(underlagUrl); underlagUrl = null; }
}
$("uMonth").onchange = resetUnderlag;
$("uCancel").onclick = $("uClose").onclick = () => $("underlagDlg").close();
$("underlagDlg").addEventListener("close", resetUnderlag);
$("uMake").onclick = async () => {
  const ym = $("uMonth").value;
  if (!/^\d{4}-\d{2}$/.test(ym)) { $("uInfo").textContent = "Välj en månad."; return; }
  // Minutes over (+) or under (-) the normal day, per day of the month. Unfinished days are left out.
  const values = {};
  let count = 0;
  for (let day = 1; day <= 31; day++) {
    const d = days[ym + "-" + pad(day)], h = dayHours(d);
    if (h === null) continue;
    values[day] = Math.round(h * 60) - Math.round(settings.target * 60);
    count++;
  }
  $("uMake").disabled = true; $("uInfo").textContent = "Skapar PDF…";
  try {
    const [{ fillUnderlag }, template] = await Promise.all([
      import("./underlag.js"),
      fetch("underlag.pdf").then(r => { if (!r.ok) throw new Error("underlag.pdf saknas"); return r.arrayBuffer(); })
    ]);
    const bytes = await fillUnderlag(template, values);
    const name = "Underlag-komptid-" + ym + ".pdf";
    const file = new File([bytes], name, { type: "application/pdf" });
    underlagUrl = URL.createObjectURL(file);
    $("uDownload").href = underlagUrl; $("uDownload").download = name;
    const canShare = navigator.canShare && navigator.canShare({ files: [file] }) && matchMedia("(pointer: coarse)").matches;
    $("uShare").hidden = !canShare;
    $("uShare").onclick = () => navigator.share({ files: [file], title: name }).catch(() => {});
    const monthName = new Date(ym + "-15T12:00").toLocaleDateString("sv-SE", { month: "long", year: "numeric" });
    $("uInfo").textContent = count ? "Klar: " + count + " dagar i " + monthName + "." : "Inga avslutade dagar i " + monthName + ". Bladet blir tomt.";
    $("uActions").hidden = true; $("uReady").hidden = false;
  } catch (err) {
    console.error(err);
    $("uMake").disabled = false;
    $("uInfo").textContent = "Kunde inte skapa PDF: " + (err.message || err);
  }
};

/* ---------- visning ---------- */
// Rastkolumnen: bara lunch som förut, eller frukost + lunch när frukost finns
const breakCell = (d, k) => {
  const parts = [];
  if (d.breakfast) parts.push(stampSpan(d.breakfast + "'", k + ":break"));
  if (d.lunch) parts.push(stampSpan(d.lunch + "'", k + ":lunch"));
  return parts.length ? parts.join(" + ") : "–";
};
const stampSpan = (text, id) => lastStamp === id ? '<span class="stamped">' + text + "</span>" : text;
const setSigned = (el, v) => { el.textContent = fmt(v, true); el.className = v > 0.001 ? "pos" : v < -0.001 ? "neg" : ""; };

function render() {
  const now = new Date(), todayK = keyOf(now);
  $("today").textContent = now.toLocaleDateString("sv-SE", { weekday: "long", day: "numeric", month: "long" });
  if (!uid) return;
  if (!viewPeriod) viewPeriod = periodEnd(todayK);
  if (document.activeElement !== $("sTarget")) $("sTarget").value = settings.target;
  if (document.activeElement !== $("sLunch")) $("sLunch").value = settings.lunch;
  if (document.activeElement !== $("sBreakfast")) $("sBreakfast").value = settings.breakfast;
  $("sBreakfastOn").checked = !!settings.breakfastOn;
  $("sBreakfastRow").hidden = !settings.breakfastOn;

  const P = $("primary"), L = $("lunch"), B = $("breakfast");
  P.classList.remove("out"); $("undo").hidden = true; $("big").className = "big";
  if (!loaded) {
    $("status").textContent = "Hämtar dina tider…"; $("big").innerHTML = "&nbsp;";
    P.disabled = true; L.hidden = true; B.hidden = true;
  } else {
    P.disabled = false;
    const open = openShift(), today = days[todayK];
    if (open) {
      const [k, d] = open;
      const mins = Math.max(0, Math.floor((now - new Date(k + "T" + d.clockIn)) / 60000 - breakMins(d)));
      $("status").textContent = (k === todayK ? "Instämplad " : "Instämplad " + dayName(k) + " ") + d.clockIn +
        (d.breakfast && d.lunch ? ", frukost och lunch loggade" : d.breakfast ? ", frukost loggad" : d.lunch ? ", lunch loggad" : "");
      $("big").textContent = Math.floor(mins / 60) + " h " + pad(mins % 60) + " min";
      P.textContent = "Ska ut. Nu är det slut."; P.classList.add("out");
      L.hidden = false; L.disabled = !!d.lunch;
      L.textContent = d.lunch ? "Lunch loggad (" + d.lunch + " min)" : "Äh, nu tar vi lunch";
      // Frukost visas när den är påslagen, eller om dagen redan har frukost loggad
      B.hidden = !(settings.breakfastOn || d.breakfast); B.disabled = !!d.breakfast;
      B.textContent = d.breakfast ? "Frukost loggad (" + d.breakfast + " min)" : "Frukostdags";
      const ab = activeBreak(k, d, now);
      if (ab) {
        showBreak(ab, now);
        const btn = ab.f === "lunch" ? L : B;
        btn.disabled = false; btn.hidden = false; btn.textContent = ab.back;
      }
    } else if (today && today.clockOut) {
      const h = dayHours(today), diff = h - settings.target;
      $("status").textContent = "Klar för idag, " + today.clockIn + " till " + today.clockOut;
      $("big").textContent = fmt(h);
      P.textContent = diff >= 0 ? "Bra jobbat. " + fmt(diff, true) + " idag." : fmt(diff, true) + " idag.";
      P.disabled = true; L.hidden = true; B.hidden = true; $("undo").hidden = false;
    } else {
      $("status").textContent = "Inte instämplad";
      $("big").textContent = hm(now);
      P.textContent = "Clock in, lock in"; L.hidden = true; B.hidden = true;
    }
  }

  // tidkort för vald period
  const end = viewPeriod, start = periodStart(end);
  $("periodLabel").textContent = shortDate(start) + " till " + shortDate(end);
  $("next").disabled = end >= periodEnd(todayK);
  let sumH = 0, sumD = 0, bal = 0;
  sortedDays().forEach(([, d]) => { const h = dayHours(d); if (h !== null) bal += h - settings.target; });
  const keys = Object.keys(days).filter(k => k >= start && k <= end).sort().reverse();
  let rows = "";
  keys.forEach(k => {
    const d = days[k], h = dayHours(d);
    if (h !== null) { sumH += h; sumD += h - settings.target; }
    const diff = h === null ? "" : h - settings.target;
    const cls = h === null ? "" : diff > 0.001 ? "pos" : diff < -0.001 ? "neg" : "";
    rows += '<tr class="day" data-k="' + k + '" tabindex="0"><td>' + dayName(k) + "</td>" +
      '<td class="t">' + stampSpan(d.clockIn || "", k + ":in") + "</td>" +
      '<td class="t' + (d.clockOut ? "" : " open") + '">' + (d.clockOut ? stampSpan(d.clockOut, k + ":out") : "pågår") + "</td>" +
      "<td>" + breakCell(d, k) + "</td>" +
      '<td class="r ' + cls + '">' + (h === null ? "" : fmt(diff, true)) + "</td></tr>";
  });
  $("rowsWrap").innerHTML = keys.length
    ? '<table class="rows"><thead><tr><th>Dag</th><th>In</th><th>Ut</th><th>Rast</th><th class="r">±</th></tr></thead><tbody>' + rows + "</tbody></table>"
    : '<p class="empty">' + (loaded ? "Inga dagar i den här perioden än." : "Hämtar…") + "</p>";
  $("tHours").textContent = fmt(sumH);
  setSigned($("tOver"), sumD); setSigned($("tBal"), bal);
  document.querySelectorAll("tr.day").forEach(tr => {
    tr.onclick = () => openEdit(tr.dataset.k);
    tr.onkeydown = e => { if (e.key === "Enter") openEdit(tr.dataset.k); };
  });
  setTimeout(() => { lastStamp = null; }, 400);
}

let toastTimer;
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.style.display = "block";
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.style.display = "none"), 4000);
}

setInterval(render, 20000);
setInterval(() => {
  if (!uid || !loaded || document.hidden) return;
  const open = openShift(); if (!open) return;
  const now = new Date(), ab = activeBreak(open[0], open[1], now);
  if (ab) showBreak(ab, now);
  else if ($("big").classList.contains("onbreak") || $("big").classList.contains("over")) render();
}, 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) render(); });
render();

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
