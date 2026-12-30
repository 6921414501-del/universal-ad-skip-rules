"use strict";
(() => {
  const DEFAULTS = {enabled:true,autoSkip:true,autoClose:true,hideBanners:true,muteWhileSkip:true,autoRemove:true};
  const MAX_CLICKS = 3;
  // Skip buttons are often reused for a chain of several ads, so allow more clicks.
  const MAX_SKIP_CLICKS = 10;
  const RETRY_MS = 2500;
  const clickState = new WeakMap();
  const mutedMedia = new Map();
  let settings = {...DEFAULTS};
  let rulesFeed = {rules:[]};
  let customRules = [];
  let scheduled = false;

  function matchesDomain(pattern) {
    const host = location.hostname.toLowerCase();
    const domain = pattern.toLowerCase();
    if (domain === "*") return true; // universal rule: any website
    return domain.startsWith("*.") ?
      host.endsWith(domain.slice(1)) && host !== domain.slice(2) :
      host === domain;
  }
  function matchesSite(rule) {
    return rule?.enabled !== false &&
      Array.isArray(rule?.domains) &&
      rule.domains.some(matchesDomain);
  }
  function actionKind(action) {
    if (action.kind === "skip" || action.kind === "close") return action.kind;
    return /skip|ข้าม/i.test(action.text || "") ? "skip" : "close";
  }
  function permitted(action) {
    if (action.type === "hide") return settings.hideBanners;
    if (action.type !== "click") return false;
    return actionKind(action) === "skip" ? settings.autoSkip : settings.autoClose;
  }
  function labelMatches(el, action) {
    const expected = (action.text || "").trim();
    if (!expected) return true;
    const labels = [
      el.getAttribute("aria-label"),
      el.getAttribute("title"),
      el.getAttribute("value"),
      el.innerText,
      el.textContent
    ].filter(Boolean).map(s => s.trim());
    return labels.some(label => action.exact
      ? label.toLocaleLowerCase() === expected.toLocaleLowerCase()
      : label.toLocaleLowerCase().includes(expected.toLocaleLowerCase()));
  }
  function isVisible(el) {
    if (!(el instanceof HTMLElement) || !el.isConnected || !el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none";
  }
  function canClick(el) {
    return isVisible(el) && !el.matches(":disabled,[aria-disabled='true']");
  }
  // Only ad-skip wording (incl. countdowns) counts, so generic "Skip" buttons elsewhere don't trigger muting.
  const SKIP_WORDS = /ข้ามใน|ข้ามโฆษณา|skip\s*ads?|skip\s*in\s*\d/i;
  function hasSkipRules(rules) {
    return rules.some(rule => (rule.actions || []).some(a => a.type === "click" && actionKind(a) === "skip"));
  }
  // A skip control counts as present while it is visible, including its countdown
  // phase (e.g. "ข้ามใน 5 วินาที"), so the ad is muted before the button becomes clickable.
  function skipIndicatorPresent(rules) {
    for (const rule of rules) for (const action of rule.actions || []) {
      if (action.type !== "click" || actionKind(action) !== "skip") continue;
      let elements;
      try { elements = document.querySelectorAll(action.selector); } catch { continue; }
      for (const el of elements) {
        if (!isVisible(el)) continue;
        if (labelMatches(el, action)) return true;
        const label = [el.getAttribute("aria-label"), el.getAttribute("title"), el.innerText, el.textContent]
          .filter(Boolean).join(" ");
        if (SKIP_WORDS.test(label)) return true;
      }
    }
    return false;
  }
  const MUTE_GRACE_MS = 1500;
  function muteMedia(media) {
    const entry = mutedMedia.get(media);
    if (entry) { entry.since = Date.now(); return; }
    if (!media.muted) {
      mutedMedia.set(media, {original:false, since:Date.now()});
      media.muted = true;
    }
  }
  // Keep media muted while a skip control is present (or within a short grace period
  // after a play starts); restore the original state once no skip control is found.
  function updateMediaMute(indicator) {
    const now = Date.now();
    if (indicator) {
      for (const media of document.querySelectorAll("video, audio")) muteMedia(media);
      return;
    }
    for (const [media, entry] of mutedMedia) {
      if (now - entry.since < MUTE_GRACE_MS) continue;
      if (media.isConnected && media.muted) media.muted = entry.original;
      mutedMedia.delete(media);
    }
  }
  // Sites where muting is never applied: every new video there would otherwise start silent.
  const MUTE_BYPASS_DOMAINS = ["tiktok.com"];
  function muteBypassed() {
    const host = location.hostname.toLowerCase();
    return MUTE_BYPASS_DOMAINS.some(d => host === d || host.endsWith("." + d));
  }
  function muteAllowed() {
    return Boolean(settings.enabled && settings.autoSkip && settings.muteWhileSkip && !muteBypassed());
  }
  function currentRules() {
    return settings.enabled ?
      [...(rulesFeed.rules || []),...customRules].filter(matchesSite) : [];
  }
  // Mute right when media starts playing, before any ad audio is heard.
  document.addEventListener("play", event => {
    const media = event.target;
    if (!(media instanceof HTMLMediaElement) || !muteAllowed()) return;
    if (hasSkipRules(currentRules())) { muteMedia(media); schedule(); }
  }, true);
  // ---- Auto Remove: domain-independent ad cleanup (no per-site rule needed) ----
  const AD_LINK_SELECTOR = ["cutt.ly","ibit.ly","rebrand.ly","t.ly"].map(d => "a[href*='" + d + "/']").join(",");
  const AD_LINK_HOSTS = ["cutt.ly","ibit.ly","rebrand.ly","t.ly"];
  // Banner containers from the common WordPress "dac" ad plugin used by many clip sites.
  // Also covers the "javxp15" and "rdads" ad plugins (header/under-player/side-rail/sticky/popup slots).
  const AD_CONTAINER_SELECTOR = ".dac, [id^='dac-banner'], [class*='video-player-banners'], " +
    "[class*='javxp15-ad-'], .javxp15-dev, .javxp15-uplayer, .javxp15-siderail, [id^='javxp15-'], " +
    ".rdads-zone, .rdads-slider, [id^='rdads-']";
  function hideEl(el) {
    if (el instanceof HTMLElement && (el.style.getPropertyValue("display") !== "none" || el.style.getPropertyPriority("display") !== "important")) {
      el.style.setProperty("display","none","important");
    }
  }
  function registrable(host) { return host.split(".").slice(-2).join("."); }
  // Heuristic banner: external link that wraps only one wide image and no text.
  function isWideImageBanner(a, host) {
    if (registrable(host) === registrable(location.hostname.toLowerCase())) return false;
    if ((a.innerText || "").trim()) return false;
    const imgs = a.querySelectorAll("img");
    if (imgs.length !== 1) return false;
    const r = imgs[0].getBoundingClientRect();
    return r.width >= 300 && r.height >= 40 && r.width / r.height >= 2.5;
  }
  const adAnchors = new WeakSet(); // anchors already classified as ads (size becomes 0 once hidden)
  function isAdLink(a) {
    if (adAnchors.has(a)) return true;
    try {
      if (!/^https?:/i.test(a.href)) return false;
      const host = new URL(a.href, location.href).hostname.toLowerCase();
      const ad = AD_LINK_HOSTS.some(d => host === d || host.endsWith("." + d)) || isWideImageBanner(a, host);
      if (ad) adAnchors.add(a);
      return ad;
    } catch { return false; }
  }
  // True when the element holds nothing but ad links (image-only banner wrappers).
  function onlyAdLinks(el) {
    const links = el.querySelectorAll("a[href]");
    if (!links.length) return false;
    for (const link of links) if (!isAdLink(link)) return false;
    if (el.querySelector("video,audio,iframe,input,textarea,select,button,form")) return false;
    return !(el.innerText || "").trim();
  }
  function autoRemove() {
    if (!settings.enabled || !settings.autoRemove) return;
    for (const el of document.querySelectorAll(AD_CONTAINER_SELECTOR)) hideEl(el);
    // Classify first (hiding changes sizes), then hide each ad link and its ad-only wrappers.
    const ads = [];
    for (const link of document.querySelectorAll("a[href]")) {
      if (adAnchors.has(link) || link.querySelector("img") || link.matches(AD_LINK_SELECTOR)) {
        if (isAdLink(link)) ads.push(link);
      }
    }
    for (const link of ads) {
      let target = link;
      for (let i = 0; i < 4; i++) {
        const parent = target.parentElement;
        if (!parent || parent === document.body || parent === document.documentElement || !onlyAdLinks(parent)) break;
        // A direct child of a grid holds a column: removing it shifts the content into the wrong track.
        if (parent.parentElement && getComputedStyle(parent.parentElement).display.includes("grid")) break;
        target = parent;
      }
      hideEl(target);
    }
  }
  function apply() {
    const rules = currentRules();
    updateMediaMute(Boolean(muteAllowed() && skipIndicatorPresent(rules)));
    autoRemove();
    if (!settings.enabled) return;
    const now = Date.now();
    for (const rule of rules) for (const action of rule.actions || []) {
      if (!permitted(action)) continue;
      let elements;
      try { elements = document.querySelectorAll(action.selector); }
      catch { continue; }
      for (const el of elements) {
        if (action.type === "hide") {
          if (el instanceof HTMLElement && (el.style.getPropertyValue("display") !== "none" || el.style.getPropertyPriority("display") !== "important")) el.style.setProperty("display","none","important");
          continue;
        }
        const key = rule.id + ":" + action.selector + ":" + (action.text || "");
        if (!canClick(el) || !labelMatches(el,action)) {
          // Button went away or changed (e.g. next ad / countdown): allow clicking it again later.
          clickState.get(el)?.delete(key);
          continue;
        }
        let byAction = clickState.get(el);
        if (!byAction) { byAction = new Map(); clickState.set(el,byAction); }
        const state = byAction.get(key) || {count:0,time:0};
        const maxClicks = actionKind(action) === "skip" ? MAX_SKIP_CLICKS : MAX_CLICKS;
        if (state.count >= maxClicks || now - state.time < RETRY_MS) continue;
        byAction.set(key,{count:state.count+1,time:now});
        try { el.click(); } catch {}
      }
    }
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; apply(); }, 150);
  }
  async function reload() {
    const data = await chrome.storage.local.get(["settings","rulesFeed","customRules"]);
    settings = {...DEFAULTS,...(data.settings || {})};
    rulesFeed = data.rulesFeed || {rules:[]};
    customRules = Array.isArray(data.customRules) ? data.customRules : [];
    schedule();
  }
  chrome.storage.onChanged.addListener((changes,area) => {
    if (area === "local" && ["settings","rulesFeed","customRules"].some(key => changes[key])) {
      reload().catch(console.error);
    }
  });
  if (document.documentElement) {
    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement,{
      childList:true,subtree:true,attributes:true,
      attributeFilter:["class","style","disabled","aria-disabled","aria-label","title"]
    });
  }
  reload().catch(console.error);
  setInterval(schedule,1000);
})();
