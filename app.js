(() => {
  "use strict";

  const DATA_URLS = ["./data/latest-alerts.json", "./discoveries.json"];
  const STORE_KEY = "cosmicDetective.hunter.v1";
  const $ = (sel, root = document) => root.querySelector(sel);

  function loadStore() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
      return { status: saved.status || {} };
    } catch {
      return { status: {} };
    }
  }
  const store = loadStore();
  function saveStore() {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  }

  let toastTimer;
  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }

  let data = null;
  let filter = "unclaimed";

  function statusLabel(item) {
    if (item.tns_status === "known") return `Already in TNS: ${item.tns_name || "named object"}`;
    if (item.tns_status === "unclaimed") return "UNCLAIMED — Ready to Check";
    return "Check TNS Manually";
  }

  function packet(item) {
    const mag = item.magnitude == null ? "not measured" : `${item.magnitude}${item.filter_band ? " (" + item.filter_band + ")" : ""}`;
    return [
      "TNS AT Report packet (copy into Reports → AT Report)",
      `Internal Name: ${item.oid}`,
      `RA (J2000): ${item.ra_hms}`,
      `Dec (J2000): ${item.dec_dms}`,
      `RA decimal (deg): ${Number(item.ra_deg).toFixed(6)}`,
      `Dec decimal (deg): ${Number(item.dec_deg).toFixed(6)}`,
      `Discovery Date (UTC): ${item.discovery_utc}`,
      `Discovery JD: ${item.discovery_jd}`,
      `Magnitude: ${mag}`,
      `Discovery Data Source: ${item.survey} via ${item.broker}`,
      `Instrument/Survey: ${item.survey}`,
      `Remarks: Automated supernova-candidate alert from ALeRCE. Broker page: ${item.broker_url || item.alerce_url}. Alert ID: ${item.candid}. This is not a confirmed discovery until the reporter inspects the cutouts and verifies TNS.`,
    ].join("\n");
  }

  function renderCard(item) {
    const el = $("#cardTemplate").content.firstElementChild.cloneNode(true);
    el.dataset.status = item.tns_status;
    el.querySelector(".stamp-old").src = item.img_old;
    el.querySelector(".stamp-new").src = item.img_new;
    el.querySelector(".stamp-diff").src = item.img_diff;
    const pill = el.querySelector(".status-pill");
    pill.textContent = statusLabel(item);
    pill.classList.add(item.tns_status || "check_manually");
    el.querySelector(".oid").textContent = item.oid;
    el.querySelector(".survey").textContent = `${item.survey} / ${item.broker}`;
    el.querySelector(".coords").textContent = `${item.ra_hms}  ${item.dec_dms}  ·  ${Number(item.ra_deg).toFixed(6)}, ${Number(item.dec_deg).toFixed(6)}`;
    el.querySelector(".when").textContent = `${item.discovery_utc}  ·  JD ${item.discovery_jd}`;
    el.querySelector(".mag").textContent = item.magnitude == null ? "Not measured" : `${item.magnitude}${item.filter_band ? " in " + item.filter_band : ""}`;
    el.querySelector(".klass").textContent = `${item.object_type} · ${item.confidence_pct}% broker confidence · ${item.ndet} detection${item.ndet === 1 ? "" : "s"}`;
    el.querySelector(".verify").href = item.tns_search_url;
    el.querySelector(".broker").href = item.broker_url || item.alerce_url;

    const blink = el.querySelector(".blink");
    const science = el.querySelector(".stamp-new");
    let timer = null;
    let showNew = true;
    blink.addEventListener("click", () => {
      const on = blink.getAttribute("aria-pressed") !== "true";
      blink.setAttribute("aria-pressed", String(on));
      blink.textContent = on ? "Stop blink" : "Blink";
      clearInterval(timer);
      showNew = true;
      science.src = item.img_new;
      if (!on) return;
      timer = setInterval(() => {
        showNew = !showNew;
        science.src = showNew ? item.img_new : item.img_old;
      }, 700);
    });

    el.querySelector(".copy").addEventListener("click", async () => {
      const text = packet(item);
      try {
        await navigator.clipboard.writeText(text);
        toast("AT report packet copied");
      } catch {
        toast("Could not copy on this device");
      }
    });

    const select = el.querySelector(".review-status");
    select.value = store.status[item.id] || "unreviewed";
    select.addEventListener("change", () => {
      store.status[item.id] = select.value;
      saveStore();
    });
    return el;
  }

  function applyFilter() {
    const cards = [...document.querySelectorAll(".card")];
    let shown = 0;
    cards.forEach((card) => {
      const status = card.dataset.status;
      const ok = filter === "all" || (filter === "unclaimed" && status === "unclaimed") || (filter === "known" && status === "known");
      card.hidden = !ok;
      if (ok) shown += 1;
    });
    const empty = $("#emptyBox");
    if (!shown) {
      empty.hidden = false;
      empty.textContent = filter === "unclaimed"
        ? "No unclaimed candidates in this scan. Switch to All, or check TNS manually if the catalog could not be loaded."
        : "Nothing in this filter.";
    } else {
      empty.hidden = true;
    }
  }

  function setFilter(next) {
    filter = next;
    document.querySelectorAll(".pill").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.filter === filter));
    });
    applyFilter();
  }

  async function load() {
    let json = null;
    for (const url of DATA_URLS) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const res = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error(String(res.status));
        json = await res.json();
        break;
      } catch {
        json = null;
      } finally {
        clearTimeout(timer);
      }
    }
    if (!json || !Array.isArray(json.items) || !json.items.length) {
      $("#scanStatus").textContent = "No scan is available yet. Close this tab and open the page again.";
      return;
    }
    data = json;
    const tnsNote = json.tns_check === "ok"
      ? "TNS catalog checked"
      : "TNS catalog unavailable — check each candidate manually";
    $("#scanStatus").textContent = `Last scan: ${json.updated_at_human || json.updated_at_utc} · ${json.items.length} candidates · ${tnsNote}`;
    $("#credit").textContent = `Data: ${json.source_survey || "Rubin and ZTF"} alerts via ALeRCE. TNS cross-match uses the public staged catalog.`;
    const main = $("#cards");
    main.textContent = "";
    json.items.forEach((item) => main.append(renderCard(item)));
    const defaultFilter = json.tns_check === "ok" ? "unclaimed" : "all";
    setFilter(defaultFilter);
  }

  $("#filters").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-filter]");
    if (btn) setFilter(btn.dataset.filter);
  });
  const guide = $("#guideDialog");
  $("#guideOpen").addEventListener("click", () => guide.showModal());
  guide.addEventListener("click", (event) => { if (event.target === guide) guide.close(); });
  load();
})();
