const APP_VERSION = "0.10.1";
const PREFS_KEY = "precio-luz:prefs";
const FALLBACK_CONFIG = {
  vapidPublicKey: "",
  maxWindowHours: 8,
  defaults: { maxWindowHours: 3, eveningTime: "21:00", morningTime: "07:30", cheapAlert: null, longestCheap: true },
};
const LEVEL_WORDS = { cheap: "barata", mid: "a precio medio", expensive: "cara" };
const HOUR_MS = 3_600_000;

const priceFormat = new Intl.NumberFormat("es-ES", {
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});
const madridDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Madrid",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const $ = (id) => document.getElementById(id);
const SVG_NS = "http://www.w3.org/2000/svg";

const state = {
  config: FALLBACK_CONFIG,
  prefs: null,
  day: "today",
  subscription: null,
  cache: new Map(),
  renderToken: 0,
};

// ---------- Helpers ----------

function el(tag, attrs = {}, ...children) {
  const node = tag.startsWith("svg:")
    ? document.createElementNS(SVG_NS, tag.slice(4))
    : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  }
  node.append(...children);
  return node;
}

function formatPrice(value) {
  return `${priceFormat.format(value)} €/kWh`;
}

function madridDate(offsetDays = 0) {
  return madridDateFormat.format(new Date(Date.now() + offsetDays * 24 * HOUR_MS));
}

function readStorage(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage may be unavailable (private mode); preferences then last for the session.
  }
}

function setStatus(message, isError = false) {
  const status = $("status");
  status.textContent = message;
  status.classList.toggle("error", isError);
}

// ---------- Prices ----------

async function loadPrices(day) {
  const hours = state.prefs.maxWindowHours;
  // The hour matters: best windows start from now, and tomorrow may be out by then.
  const key = `${day}:${hours}:${madridDate()}:${new Date().getHours()}`;
  if (state.cache.has(key)) return state.cache.get(key);

  const params = new URLSearchParams({ date: day, hours: String(hours) });
  if (day === "today") params.set("upcoming", "1");
  const response = await fetch(`/api/prices?${params}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  state.cache.set(key, data);
  return data;
}

function renderHeadline(data, slotLevels, currentIndex) {
  const headline = $("headline");
  headline.replaceChildren();
  const price = (value, level) => el("span", { class: `price ${level}` }, formatPrice(value));

  if (state.day === "tomorrow" || currentIndex === -1) {
    const best = data.windows.at(-1);
    if (!best) {
      headline.append("Hoy ya no quedan franjas completas.");
      return;
    }
    headline.append(
      `${state.day === "tomorrow" ? "Mañana" : "Hoy"}, lo más barato es de ${best.startLabel} a ${best.endLabel}, a `,
      price(best.average, best.level),
      " de media.",
    );
    return;
  }

  const level = slotLevels[currentIndex];
  headline.append(
    `Ahora la luz está ${LEVEL_WORDS[level]}: `,
    price(data.slots[currentIndex].price, level),
    ". ",
  );
  if (level === "cheap") {
    headline.append(`Sigue barata hasta las ${data.cheapUntil}.`);
    return;
  }
  const next = slotLevels.findIndex((value, index) => index > currentIndex && value === "cheap");
  if (next !== -1) headline.append(`La próxima hora barata empieza a las ${data.slots[next].startLabel}.`);
  else headline.append(slotLevels.includes("cheap") ? "Hoy ya no quedan horas baratas." : "Hoy no hay horas baratas.");
}

/**
 * Label for the best-window band, kept inside the band: one line if it fits,
 * otherwise start and end stacked, otherwise only the hours.
 */
function bandLabel(chart, window, center, maxWidth) {
  const { startLabel: start, endLabel: end } = window;
  const layouts = [[`${start}–${end}`], [start, end], [start.slice(0, 2), end.slice(0, 2)]];
  const label = el("svg:text", { class: "band-label", "text-anchor": "middle", y: 10 });
  chart.append(label);
  for (const lines of layouts) {
    const spans = lines.map((line, index) =>
      el("svg:tspan", { x: center, dy: index === 0 ? 0 : 8 }, line),
    );
    label.replaceChildren(...spans);
    if (spans.every((span) => span.getComputedTextLength() <= maxWidth)) break;
  }
  return label;
}

const BAR_VALUE_SIZE = 6;

/**
 * Price written vertically on a bar: inside its top end when the bar is tall
 * enough, otherwise just above it.
 */
function barValue(price, centerX, barTop, barHeight, level, isPast) {
  const inside = barHeight >= 16;
  const y = inside ? barTop + 1.5 : barTop - 1.5;
  // Rotated glyphs sit left of the baseline; shift right to centre them on the bar.
  const x = centerX + BAR_VALUE_SIZE * 0.35;
  return el(
    "svg:text",
    {
      class: `bar-value ${inside ? `inside ${level}` : "outside"}${isPast ? " past" : ""}`,
      x,
      y,
      "text-anchor": inside ? "end" : "start",
      transform: `rotate(-90 ${x} ${y})`,
      "aria-hidden": "true",
    },
    priceFormat.format(price),
  );
}

function renderChart(data, slotLevels, currentIndex) {
  const chart = $("chart");
  chart.replaceChildren();
  $("chart-tip").hidden = true;
  state.chartSlots = data.slots;
  const count = data.slots.length;
  const width = 240 / count;
  const top = 16;
  const bottom = 116;
  const max = Math.max(...data.slots.map((slot) => slot.price));

  const best = data.windows.at(-1);
  if (best) {
    const x = best.startIndex * width;
    // Today's best window may run past midnight, off this chart.
    const bandWidth = Math.min(best.hours, count - best.startIndex) * width;
    chart.append(el("svg:rect", { class: "band", x, y: 2, width: bandWidth, height: bottom - 2, rx: 2 }));
    chart.append(bandLabel(chart, best, x + bandWidth / 2, bandWidth - 2));
  }

  data.slots.forEach((slot, index) => {
    const height = Math.max(2, (slot.price / max) * (bottom - top));
    const isPast = currentIndex !== -1 && index < currentIndex;
    const bar = el("svg:rect", {
      class: `bar ${slotLevels[index]}${isPast ? " past" : ""}`,
      x: index * width + 1,
      y: bottom - height,
      width: width - 2,
      height,
      rx: 1,
    });
    chart.append(bar, barValue(slot.price, index * width + width / 2, bottom - height, height, slotLevels[index], isPast));

    if (index === currentIndex) {
      chart.append(
        el("svg:rect", {
          class: "now",
          x: index * width + 0.4,
          y: bottom - height - 0.6,
          width: width - 0.8,
          height: height + 0.6,
          rx: 1.5,
        }),
      );
    }
    if (slot.startLabel.endsWith(":00") && Number(slot.startLabel.slice(0, 2)) % 3 === 0) {
      chart.append(
        el(
          "svg:text",
          { class: "axis", x: index * width + width / 2, y: 127, "text-anchor": "middle" },
          slot.startLabel.slice(0, 2),
        ),
      );
    }
  });

  const byPrice = [...data.slots].sort((a, b) => a.price - b.price);
  const cheapest = byPrice[0];
  const priciest = byPrice.at(-1);
  chart.setAttribute(
    "aria-label",
    `Precio por hora. Mínimo ${formatPrice(cheapest.price)} a las ${cheapest.startLabel}, máximo ${formatPrice(priciest.price)} a las ${priciest.startLabel}.`,
  );
}

function windowItem(window) {
  return el(
    "li",
    { class: window.level },
    el("span", { class: "length" }, `${window.hours} h`),
    el("span", { class: "range" }, `${window.startLabel}–${window.endLabel}`),
    el("span", { class: "chip" }, formatPrice(window.average)),
  );
}

function longestCheapItem(run) {
  const item = windowItem({ ...run, level: "cheap" });
  item.append(el("span", { class: "note" }, "Franja barata más larga"));
  return item;
}

function renderWindows(data) {
  const { overall, daytime } = state.prefs.longestCheap ? data.longestCheap : {};
  const list = $("windows");
  list.replaceChildren(...data.windows.map(windowItem));
  if (overall) list.append(longestCheapItem(overall));
  if (data.windows.length === 0) {
    list.append(el("li", { class: "empty" }, "Ya no quedan franjas completas hoy."));
  }
  const daytimeList = $("daytime-windows");
  daytimeList.replaceChildren(...data.daytimeWindows.map(windowItem));
  if (daytime) daytimeList.append(longestCheapItem(daytime));
  $("daytime").hidden = daytimeList.children.length === 0;
}

/** What counts as cheap, mid or expensive, from the previous 15 days. */
function renderReference({ thresholds, restDay }) {
  $("reference-block").hidden = !thresholds;
  if (!thresholds) return;
  const low = formatPrice(thresholds.low);
  const high = formatPrice(thresholds.high);
  $("reference-cheap").textContent = `Menos de ${low}`;
  $("reference-mid").textContent = `Entre ${low} y ${high}`;
  $("reference-expensive").textContent = `Desde ${high}`;
  $("reference-note").textContent =
    `Comparado con los ${restDay ? "fines de semana y festivos" : "días laborables"} de los 15 días anteriores.`;
}

function renderHours(data, slotLevels, currentIndex) {
  const body = $("hours");
  body.replaceChildren();
  data.slots.forEach((slot, index) => {
    const classes = [slotLevels[index]];
    if (currentIndex !== -1 && index < currentIndex) classes.push("past");
    if (index === currentIndex) classes.push("current");
    body.append(
      el(
        "tr",
        { class: classes.join(" ") },
        el("td", {}, `${slot.startLabel}–${slot.endLabel}`),
        el("td", {}, el("span", { class: "chip" }, priceFormat.format(slot.price))),
      ),
    );
  });
}

/** Shows only a message: every block with prices is hidden. */
function renderEmpty(message, detail) {
  document.body.classList.add("no-data");
  $("headline").textContent = message;
  $("empty-detail").textContent = detail;
  $("empty-detail").hidden = !detail;
  $("chart").replaceChildren();
  $("windows").replaceChildren();
  $("hours").replaceChildren();
}

async function render() {
  const date = madridDate(state.day === "tomorrow" ? 1 : 0);
  $("date-label").textContent = new Intl.DateTimeFormat("es-ES", {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date(`${date}T12:00:00Z`));

  // Ignore responses that arrive after the user has switched days again.
  const token = ++state.renderToken;
  const pending = loadPrices(state.day);
  const timer = setTimeout(() => {
    if (token === state.renderToken) renderEmpty("Cargando precios…", "");
  }, 150);
  let data;
  try {
    data = await pending;
  } catch {
    clearTimeout(timer);
    if (token !== state.renderToken) return;
    renderEmpty(
      "No se han podido cargar los precios.",
      "Comprueba la conexión y vuelve a abrir la app.",
    );
    return;
  }
  clearTimeout(timer);
  if (token !== state.renderToken) return;
  if (!data) {
    renderEmpty(
      "Los precios de mañana aún no se han publicado.",
      "Red Eléctrica los publica cada día hacia las 20:15.",
    );
    return;
  }

  document.body.classList.remove("no-data");
  $("empty-detail").hidden = true;
  const now = Date.now();
  const slotLevels = data.levels;
  const currentIndex =
    state.day === "today" ? data.slots.findIndex((slot) => slot.start <= now && now < slot.start + HOUR_MS) : -1;
  renderHeadline(data, slotLevels, currentIndex);
  renderChart(data, slotLevels, currentIndex);
  renderWindows(data);
  renderReference(data);
  renderHours(data, slotLevels, currentIndex);
}

/** Tomorrow once REE has published it (around 20:15), otherwise today. */
async function latestDayWithPrices() {
  try {
    if (await loadPrices("tomorrow")) return "tomorrow";
  } catch {
    // Fall back to today; render() reports connection errors.
  }
  return "today";
}

function selectDay(day) {
  state.day = day;
  for (const tab of document.querySelectorAll(".day-switch button")) {
    tab.setAttribute("aria-selected", String(tab.dataset.day === day));
  }
  render();
}

/** Shows the hour and price of the bar under the pointer (hover or tap). */
function setupChartTip() {
  const chart = $("chart");
  const tip = $("chart-tip");
  const show = (event) => {
    const slots = state.chartSlots;
    if (!slots?.length) return;
    const rect = chart.getBoundingClientRect();
    const index = Math.min(slots.length - 1, Math.max(0, Math.floor(((event.clientX - rect.left) / rect.width) * slots.length)));
    const slot = slots[index];
    tip.textContent = `${slot.startLabel}–${slot.endLabel}: ${formatPrice(slot.price)}`;
    tip.hidden = false;
    const center = ((index + 0.5) / slots.length) * rect.width;
    const half = tip.offsetWidth / 2;
    tip.style.left = `${Math.min(Math.max(center, half), rect.width - half)}px`;
  };
  chart.addEventListener("pointermove", show);
  chart.addEventListener("pointerdown", show);
  chart.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") tip.hidden = true;
  });
  document.addEventListener("pointerdown", (event) => {
    if (!chart.contains(event.target)) tip.hidden = true;
  });
}

// ---------- Preferences ----------

/** Selectable notification times; the cron runs every 15 minutes. */
const TIME_RANGES = {
  evening: { from: "20:30", to: "23:45" },
  morning: { from: "05:00", to: "12:00" },
};

function toMinutes(time) {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

function toTime(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Fills a time select with 15-minute steps and selects the closest allowed value. */
function fillTimeSelect(select, range, value) {
  const from = toMinutes(range.from);
  const to = toMinutes(range.to);
  select.replaceChildren();
  for (let minutes = from; minutes <= to; minutes += 15) {
    select.append(el("option", { value: toTime(minutes) }, toTime(minutes)));
  }
  const wanted = Math.round(toMinutes(value) / 15) * 15;
  select.value = toTime(Math.min(Math.max(wanted, from), to));
}

function readPrefsForm() {
  const checked = document.querySelector('input[name="max-hours"]:checked');
  return {
    maxWindowHours: Number(checked?.value ?? state.config.defaults.maxWindowHours),
    eveningTime: $("evening-enabled").checked ? $("evening-time").value : null,
    morningTime: $("morning-enabled").checked ? $("morning-time").value : null,
    cheapAlert: $("cheap-enabled").checked ? Number($("cheap-lead").value) : null,
    longestCheap: $("longest-enabled").checked,
  };
}

function fillPrefsForm(prefs) {
  const chips = $("max-hours");
  chips.replaceChildren();
  for (let hours = 1; hours <= state.config.maxWindowHours; hours++) {
    const id = `max-hours-${hours}`;
    const input = el("input", { type: "radio", name: "max-hours", id, value: hours });
    input.checked = hours === prefs.maxWindowHours;
    chips.append(
      input,
      el("label", { for: id, "aria-label": hours === 1 ? "1 hora" : `${hours} horas` }, String(hours)),
    );
  }
  chips.append(el("span", { class: "chips-unit", "aria-hidden": "true" }, "h"));

  const { defaults } = state.config;
  $("longest-enabled").checked = prefs.longestCheap;
  $("evening-enabled").checked = prefs.eveningTime !== null;
  fillTimeSelect($("evening-time"), TIME_RANGES.evening, prefs.eveningTime ?? defaults.eveningTime);
  $("morning-enabled").checked = prefs.morningTime !== null;
  fillTimeSelect($("morning-time"), TIME_RANGES.morning, prefs.morningTime ?? defaults.morningTime);
  $("cheap-enabled").checked = prefs.cheapAlert !== null;
  $("cheap-lead").value = String(prefs.cheapAlert ?? 0);
  syncTimeInputs();
}

function syncTimeInputs() {
  $("evening-time").hidden = !$("evening-enabled").checked;
  $("morning-time").hidden = !$("morning-enabled").checked;
  $("cheap-lead").hidden = !$("cheap-enabled").checked;
}

/** One sentence describing what the user will receive. */
function renderPrefsSummary() {
  const { maxWindowHours: hours, eveningTime, morningTime, cheapAlert } = state.prefs;
  const windows = hours === 1 ? "la hora más barata" : `las mejores franjas de 1 a ${hours} horas`;
  const parts = [];
  if (eveningTime) parts.push(`a las ${eveningTime} ${windows} de mañana`);
  if (morningTime) parts.push(`a las ${morningTime} ${parts.length ? (hours === 1 ? "la" : "las") : windows} de lo que queda del día`);

  if (cheapAlert !== null) {
    const when = cheapAlert === 0 ? "cuando empiece" : `${cheapAlert} minutos antes de que empiece`;
    parts.push(`un aviso ${when} cada franja barata, entre las 08:00 y las 23:00`);
  }

  const body = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} y ${parts.at(-1)}` : parts[0];
  $("prefs-summary").textContent = body ? `Te enviaremos ${body}.` : "";
}

const ALERTS_OFF = { eveningTime: null, morningTime: null, cheapAlert: null };

function hasAlerts(prefs) {
  return Object.keys(ALERTS_OFF).some((key) => prefs[key] !== null);
}

async function onPrefsChange() {
  syncTimeInputs();
  const previous = state.prefs;
  state.prefs = readPrefsForm();
  writeStorage(PREFS_KEY, state.prefs);
  renderPrefsSummary();
  const { maxWindowHours, longestCheap } = state.prefs;
  if (maxWindowHours !== previous.maxWindowHours || longestCheap !== previous.longestCheap) render();
  await syncSubscription();
}

/** Subscribes with the first alert turned on and unsubscribes with the last one off. */
async function syncSubscription() {
  if (!hasAlerts(state.prefs)) {
    if (state.subscription) await disableNotifications();
  } else if (!state.subscription) {
    await enableNotifications();
    if (state.subscription) return;
    fillPrefsForm({ ...state.prefs, ...ALERTS_OFF });
    state.prefs = readPrefsForm();
    writeStorage(PREFS_KEY, state.prefs);
    renderPrefsSummary();
  } else {
    try {
      await saveSubscription(state.subscription);
      setStatus("Avisos guardados.");
    } catch {
      setStatus("No se han podido guardar los cambios. Inténtalo de nuevo.", true);
    }
  }
}

// ---------- Push notifications ----------

function isIos() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}

function pushSupported() {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function base64UrlToBytes(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function saveSubscription(subscription) {
  const response = await fetch("/api/subscription", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription: subscription.toJSON(), prefs: state.prefs }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

async function currentSubscription() {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

async function withBusy(button, action) {
  button.disabled = true;
  try {
    await action();
  } finally {
    button.disabled = false;
  }
}

async function enableNotifications() {
  if (!pushSupported()) {
    setStatus(
      isIos() && !isStandalone()
        ? "Añade la app a la pantalla de inicio y ábrela desde allí para activar los avisos."
        : "Este navegador no admite avisos.",
      true,
    );
    return;
  }
  if (!state.config.vapidPublicKey) {
    setStatus("El servidor no tiene configuradas las claves de avisos.", true);
    return;
  }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    setStatus("Has bloqueado los avisos. Actívalos en los ajustes del navegador para esta web.", true);
    return;
  }
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(state.config.vapidPublicKey),
    });
    await saveSubscription(subscription);
    state.subscription = subscription;
    $("test").hidden = false;
    setStatus("Avisos activados.");
  } catch (error) {
    console.error(error);
    setStatus("No se han podido activar los avisos. Inténtalo de nuevo.", true);
  }
}

async function sendTest() {
  const response = await fetch("/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: state.subscription.endpoint }),
  });
  setStatus(
    response.ok ? "Aviso de prueba enviado." : "El aviso de prueba no se ha podido enviar.",
    !response.ok,
  );
}

async function disableNotifications() {
  const { endpoint } = state.subscription;
  try {
    await state.subscription.unsubscribe();
  } catch {
    // The browser may have already dropped it; the server copy is removed below.
  }
  // If this fails, the server drops the endpoint once a push is rejected.
  await fetch("/api/subscription", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint }),
  }).catch(() => {});
  state.subscription = null;
  $("test").hidden = true;
  setStatus("Avisos desactivados.");
}

// ---------- Install banner ----------

const INSTALL_DISMISSED_KEY = "precio-luz:install-dismissed";
const INSTALL_SNOOZE_MS = 30 * 24 * HOUR_MS;
let deferredInstallPrompt = null;
let installBannerReady = false;

// Registered at load time: the browser may fire this before init() finishes.
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  if (installBannerReady) showInstallBanner("prompt");
});

function installSnoozed() {
  const dismissedAt = Number(readStorage(INSTALL_DISMISSED_KEY));
  return Number.isFinite(dismissedAt) && Date.now() - dismissedAt < INSTALL_SNOOZE_MS;
}

function hideInstallBanner() {
  $("install-banner").hidden = true;
}

/**
 * Suggests installing the app. Chromium browsers offer a real install prompt;
 * iOS has none, so the banner explains the Share > Add to Home Screen steps.
 */
function showInstallBanner(mode) {
  if (isStandalone() || installSnoozed()) return;
  const message = $("install-message");
  message.replaceChildren();
  if (mode === "ios") {
    message.append(
      "En Safari, pulsa Compartir ",
      el("span", { class: "share-glyph", "aria-label": "(el cuadrado con una flecha hacia arriba)" }, "⬆︎"),
      " y luego «Añadir a pantalla de inicio». Así podrás recibir los avisos.",
    );
    $("install-accept").hidden = true;
    $("install-dismiss").textContent = "Entendido";
  } else {
    message.textContent = "Ábrela como una app, sin pestañas, y recibe los avisos de las horas baratas.";
    $("install-accept").hidden = false;
    $("install-dismiss").textContent = "Ahora no";
  }
  $("install-banner").hidden = false;
}

function setupInstallBanner() {
  installBannerReady = true;
  if (deferredInstallPrompt) showInstallBanner("prompt");
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    hideInstallBanner();
  });
  $("install-accept").addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    hideInstallBanner();
    if (outcome === "dismissed") writeStorage(INSTALL_DISMISSED_KEY, Date.now());
  });
  $("install-dismiss").addEventListener("click", () => {
    writeStorage(INSTALL_DISMISSED_KEY, Date.now());
    hideInstallBanner();
  });
  if (isIos()) showInstallBanner("ios");
}

// ---------- Version and reload ----------

/** Configuration of the deployed version; null when offline. */
async function fetchConfig() {
  try {
    const response = await fetch("/api/config");
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/** Installed apps usually resume instead of reloading: get the new version, if any, or pick the day again. */
async function onResume() {
  if (document.visibilityState !== "visible") return;
  const config = await fetchConfig();
  if (config && config.version !== APP_VERSION) location.reload();
  else selectDay(await latestDayWithPrices());
}

/**
 * Fetches the latest deployed version: asks the browser to update the service
 * worker and drops its caches before reloading. The worker is not unregistered,
 * because that would also cancel the push subscription.
 */
async function forceReload(button) {
  button.disabled = true;
  button.textContent = "Recargando…";
  try {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.update().catch(() => {})));
    }
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } finally {
    location.reload();
  }
}

// ---------- Start ----------

async function init() {
  // Offline, keep the fallback configuration.
  state.config = (await fetchConfig()) ?? state.config;
  state.subscription = await currentSubscription().catch(() => null);
  $("test").hidden = !state.subscription;
  state.prefs = { ...state.config.defaults, ...readStorage(PREFS_KEY) };
  // Without a subscription nothing is sent, so the alerts show as off.
  if (!state.subscription) Object.assign(state.prefs, ALERTS_OFF);
  fillPrefsForm(state.prefs);
  // The form may round stored times to the allowed range; keep what it shows.
  state.prefs = readPrefsForm();
  renderPrefsSummary();

  document.fonts?.ready.then(() => render());

  // A notification link names its day; otherwise open the latest day with prices.
  const requested = new URLSearchParams(location.search).get("date");
  if (requested === madridDate(0)) selectDay("today");
  else if (requested === madridDate(1)) selectDay("tomorrow");
  else selectDay(await latestDayWithPrices());

  for (const tab of document.querySelectorAll(".day-switch button")) {
    tab.addEventListener("click", () => selectDay(tab.dataset.day));
  }
  for (const id of ["max-hours", "longest-enabled", "evening-enabled", "evening-time", "morning-enabled", "morning-time", "cheap-enabled", "cheap-lead"]) {
    $(id).addEventListener("change", onPrefsChange);
  }
  $("reload").textContent = `Recargar la app (v${APP_VERSION})`;
  setupInstallBanner();
  setupChartTip();
  $("reload").addEventListener("click", (event) => forceReload(event.currentTarget));
  $("test").addEventListener("click", (event) => withBusy(event.currentTarget, sendTest));
  document.addEventListener("visibilitychange", onResume);

  $("install-hint").hidden = !(isIos() && !isStandalone());

  if ("serviceWorker" in navigator) await navigator.serviceWorker.register("/sw.js");
  // Re-sync so the server always has the current keys and preferences.
  if (state.subscription) saveSubscription(state.subscription).catch(() => {});
}

init();
