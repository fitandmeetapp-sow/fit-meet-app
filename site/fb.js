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
      db.collection(collection).add(r.data).then(function () { mail(collection, r.data); f.reset(); out.className = "msg ok"; out.textContent = okText; })
        .catch(function () { out.className = "msg err"; out.textContent = "L'envoi a échoué. Réessayez dans un instant."; })
        .then(function () { b.removeAttribute("disabled"); });
    });
  };
  // Prévenir Fit&Meet par e-mail (service gratuit FormSubmit, activé une fois par e-mail).
  var MAIL_TO = "https://formsubmit.co/ajax/fitandmeet.app@gmail.com";
  var LABELS = {prenom:"Prénom", email:"E-mail", ville:"Ville", salle:"Salle", envie:"Recherche", nom:"Nom et fonction", tel:"Téléphone", adherents:"Nombre d'adhérents", message:"Message"};
  var ENVIE = {amour:"L'amour", sport:"Un partenaire d'entraînement", both:"Les deux"};
  function mail(collection, d) {
    try {
      var isGym = collection === "salles_contacts", body = {};
      body._subject = isGym ? "Fit&Meet : nouvelle demande de salle (" + (d.salle || "") + ", " + (d.ville || "") + ")" : "Fit&Meet : nouvelle préinscription (" + (d.prenom || "") + ")";
      body._template = "table"; body._captcha = "false";
      Object.keys(LABELS).forEach(function (k) { if (d[k] !== undefined && d[k] !== "") body[LABELS[k]] = k === "envie" ? (ENVIE[d[k]] || d[k]) : d[k]; });
      body["Date"] = new Date(d.ts || Date.now()).toLocaleString("fr-FR");
      if (d.email) body._replyto = d.email;
      fetch(MAIL_TO, {method: "POST", headers: {"Content-Type": "application/json", "Accept": "application/json"}, body: JSON.stringify(body)}).catch(function () {});
    } catch (e) {}
  }
  window.fmEmailOk = function (e) { return /^[^\s@]{2,}@[^\s@]{2,}\.[a-z]{2,}$/i.test(e); };
})();
