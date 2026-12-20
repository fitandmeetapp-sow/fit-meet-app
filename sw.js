// Fit&Meet : toujours charger la dernière version, garder une copie si pas de réseau.
var CACHE = "fitmeet-v45";
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (k) { return Promise.all(k.filter(function (n) { return n !== CACHE && n !== "fm-deep"; }).map(function (n) { return caches.delete(n); })); }).then(function () { return self.clients.claim(); }));
});
self.addEventListener("fetch", function (e) {
  if (e.request.method !== "GET") return;
  e.respondWith(
    fetch(e.request, { cache: "no-store" }).then(function (r) {
      var copy = r.clone(); caches.open(CACHE).then(function (c) { c.put(e.request, copy); }); return r;
    }).catch(function () { return caches.match(e.request); })
  );
});

// Notifications sur le téléphone (envoyées par le robot Fit&Meet)
self.addEventListener("push", function (e) {
  var d = {};
  try { var j = e.data ? e.data.json() : {}; d = j.data || j; } catch (x) {}
  var badge = caches.open("fm-deep").then(function (c) {
    return c.match("/__fm_badge").then(function (r) { return r ? r.text() : "0"; }).then(function (x) {
      var n = (parseInt(x, 10) || 0) + 1; return c.put("/__fm_badge", new Response(String(n))).then(function () {
        if (self.navigator && self.navigator.setAppBadge) return self.navigator.setAppBadge(n); }); }); }).catch(function () {});
  e.waitUntil(badge.then(function () { return self.registration.showNotification(d.title || "Fit&Meet", {
    body: d.body || "", icon: "icons/icon-192.png", badge: "icons/icon-192.png",
    tag: d.tag || "fitmeet", renotify: true, data: { url: d.url || "./" }
  }); }));
});
self.addEventListener("notificationclick", function (e) {
  e.notification.close();
  var url = new URL((e.notification.data && e.notification.data.url) || "./", self.registration.scope).href;
  var keep = caches.open("fm-deep").then(function (c) { return c.put("/__fm_deep", new Response(url + "|" + Date.now())); }).catch(function () {});
  e.waitUntil(keep.then(function () { return self.clients.matchAll({ type: "window", includeUncontrolled: true }); }).then(function (list) {
    for (var i = 0; i < list.length; i++) { var c = list[i]; if (c.url.indexOf(self.registration.scope) === 0 && "focus" in c) { try { c.postMessage({ fmUrl: url }); } catch (x) {} return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
