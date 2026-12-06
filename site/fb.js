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
      db.collection(collection).add(r.data).then(function () { if (collection === "preinscriptions") gift(r.data.email); mail(collection, r.data); f.reset(); out.className = "msg ok"; out.textContent = okText; })
        .catch(function () { out.className = "msg err"; out.textContent = "L'envoi a échoué. Réessayez dans un instant."; })
        .then(function () { b.removeAttribute("disabled"); });
    });
  };
  // Prévenir Fit&Meet par e-mail (service gratuit FormSubmit, activé une fois par e-mail).
  var MAIL_TO = "https://formsubmit.co/ajax/fitandmeet.app@gmail.com";
  var LABELS = {prenom:"Prénom", sexe:"Sexe", email:"E-mail", ville:"Ville", salle:"Salle", envie:"Recherche", nom:"Nom et fonction", tel:"Téléphone", adherents:"Nombre d'adhérents", message:"Message"};
  var ENVIE = {amour:"L'amour", sport:"Un partenaire d'entraînement", both:"Les deux"};
  function mail(collection, d) {
    try {
      var isGym = collection === "salles_contacts", body = {};
      body._subject = isGym ? "Fit&Meet : demande de partenariat (" + (d.salle || "") + ", " + (d.ville || "") + ")" : "Fit&Meet : préinscription de " + (d.prenom || "");
      body._template = "table"; body._captcha = "false";
      Object.keys(LABELS).forEach(function (k) { if (d[k] !== undefined && d[k] !== "") body[LABELS[k]] = k === "envie" ? (ENVIE[d[k]] || d[k]) : (k === "sexe" ? ({F:"Femme",H:"Homme",X:"Autre"}[d[k]] || d[k]) : d[k]); });
      body["Date"] = new Date(d.ts || Date.now()).toLocaleString("fr-FR");
      if (d.email) { body._replyto = d.email; body.email = d.email; }
      body._autoresponse = isGym
        ? "Bonjour " + (d.nom || "") + ",\n\nMerci pour l'intérêt que vous portez à Fit&Meet pour " + (d.salle || "votre salle") + ". Nous avons bien reçu votre demande et nous vous recontactons très vite.\n\nWhen fitness meets romance.\n\nL'équipe Fit&Meet\nfitandmeet.app@gmail.com"
        : "Bonjour " + (d.prenom || "") + ",\n\nMerci pour votre préinscription sur Fit&Meet, la communauté des adhérents vérifiés des salles de sport. When fitness meets romance.\n\nNous vous préviendrons par e-mail dès que Fit&Meet arrive dans votre salle.\n\nVotre cadeau de bienvenue : 2 crédits offerts, en plus des 3 crédits de l'inscription. Ils seront ajoutés automatiquement quand vous créerez votre compte avec cette adresse e-mail.\n\nVous ne souhaitez plus recevoir d'e-mails de notre part ? Répondez simplement STOP à ce message.\n\nL'équipe Fit&Meet";
      fetch(MAIL_TO, {method: "POST", headers: {"Content-Type": "application/json", "Accept": "application/json"}, body: JSON.stringify(body)}).catch(function () {});
    } catch (e) {}
  }
  // Cadeau de bienvenue : 2 crédits offerts à la création du compte avec le même e-mail.
  window.fmHash = function (s) { return crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s).trim().toLowerCase())).then(function (h) { return Array.prototype.map.call(new Uint8Array(h), function (x) { return ("0" + x.toString(16)).slice(-2); }).join(""); }); };
  function gift(email) { try { fmHash(email).then(function (h) { return db.collection("preinscrits").doc(h).set({ts: Date.now()}); }).catch(function () {}); } catch (e) {} }
  window.fmEmailOk = function (e) { return /^[^\s@]{2,}@[^\s@]{2,}\.[a-z]{2,}$/i.test(e); };
})();
