// Fit&Meet : envoi des formulaires du site vers le serveur (Firebase).
(function () {
  var cfg = {apiKey:"AIzaSyC_5mBpLnaCza2d8WyrXTDFt7kZuVHgInE", authDomain:"fitandmeet-2da26.firebaseapp.com", projectId:"fitandmeet-2da26", storageBucket:"fitandmeet-2da26.firebasestorage.app", messagingSenderId:"823520457959", appId:"1:823520457959:web:5110b35464ec7db04fde42"};
  var db = null;
  try { firebase.initializeApp(cfg); db = firebase.firestore(); try { db.settings({experimentalAutoDetectLongPolling: true, merge: true}); } catch (e) {} } catch (e) {}
  function val(f, n) { var e = f.elements[n]; return e ? String(e.value || "").trim() : ""; }
  window.fmForm = function (formId, collection, build, okText) {
    var f = document.getElementById(formId), out = f.querySelector(".msg"), b = f.querySelector("button[type=submit]");
    f.addEventListener("submit", function (ev) {
      ev.preventDefault(); out.className = "msg"; out.textContent = "";
      var r = build(f, val);
      if (r.error) { out.className = "msg err"; out.textContent = r.error; return; }
      if (!db) { out.className = "msg err"; out.textContent = "Connexion impossible. Vérifiez votre réseau et réessayez."; return; }
      b.setAttribute("disabled", ""); out.textContent = "Envoi...";
      r.data.ts = Date.now(); r.data.consent = true;
      db.collection(collection).add(r.data).then(function () { f.reset(); out.className = "msg ok"; out.textContent = okText; })
        .catch(function () { out.className = "msg err"; out.textContent = "L'envoi a échoué. Réessayez dans un instant."; })
        .then(function () { b.removeAttribute("disabled"); });
    });
  };
  window.fmEmailOk = function (e) { return /^[^\s@]{2,}@[^\s@]{2,}\.[a-z]{2,}$/i.test(e); };
})();
