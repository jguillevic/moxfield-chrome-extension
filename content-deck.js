// content-deck.js — injecté sur tout moxfield.com (voir manifest.json).
//
// Moxfield est une SPA : naviguer d'une page à l'autre (ex. cliquer sur un
// deck depuis une liste) change l'URL via l'API History du navigateur, SANS
// rechargement complet de page. Un content script ne se relance PAS sur ce
// type de navigation "douce" — il ne s'exécute qu'au chargement initial du
// document. On surveille donc nous-mêmes les changements d'URL (polling
// léger toutes les 500ms) pour faire apparaître/disparaître le bouton en
// fonction de la page réellement affichée à l'instant T.

(function () {
  let currentDeckId = null;
  let btn = null;

  // Pages de listing sous /decks/{...} qui ont la même forme d'URL qu'un
  // deck (un seul segment) mais n'en sont pas — à compléter si d'autres
  // sont trouvées.
  const NON_DECK_SLUGS = new Set(["public"]);

  // Uniquement la page d'un deck précis, ex. /decks/Z9iP5lF4OEusUjMQXrpbgg —
  // ancré en fin de chaîne (contrairement à avant) pour exclure les
  // sous-pages du deck (/decks/{id}/primer, /decks/{id}/changelog, etc.), et
  // exclusion explicite des pages de listing (cf. NON_DECK_SLUGS).
  function isDeckPage() {
    const m = window.location.pathname.match(/^\/decks\/([^/]+)\/?$/);
    return Boolean(m) && !NON_DECK_SLUGS.has(m[1].toLowerCase());
  }

  // Tous les formats : le bouton a d'abord été réservé aux decks Commander
  // (badge d'en-tête "Commander", classe "badge-header"), mais rien dans les
  // contrôles n'en dépend — un deck de 60 cartes se monte avec sa réserve
  // (sideboard), comptée dans le total annoncé par Moxfield.

  function getDeckId() {
    const m = window.location.pathname.match(/\/decks\/([^/]+)/);
    return m ? m[1] : null;
  }

  function getDeckName() {
    const h1 = document.querySelector("h1");
    return (h1 && h1.textContent.trim()) || document.title.replace(/\s*\|\s*Moxfield.*$/i, "").trim();
  }

  // Textes traduits : voir i18n.js.
  const i18n = createChromeI18n();
  const { t, tn } = i18n;
  // Lu dès le chargement : une fois l'extension rechargée, chrome.i18n peut
  // ne plus répondre, et c'est justement là qu'il faut ce message.
  const CONTEXT_INVALIDATED_MESSAGE = t("extensionReloaded");

  // Lecture de la liste du deck sur la page : voir deck-scraper.js.
  const { normalizeName, scrapeCardsGuess, getViewMode, getSiteDeclaredTotal, completeCardNames, computeDeckDiff, versionsToRecord } =
    createDeckScraper(window);

  // Contrôles de la liste par rapport au stock : voir deck-checks.js.
  const {
    isBasicLand,
    buildWrongEditionSet,
    computeWrongEditionCards,
    computeShortages,
    computeShortagePrices,
    proxyTotal,
    addProxies,
    applyDeclaredProxies,
    stockPartOf,
    proxyCountOf,
    carryProxies,
    buildVersionUsage,
    predictEditionBlock,
    computeVersionConflicts,
    parseCardsText,
    evaluateDeckUpdate,
    cardsFromDeckApi,
    computeDeckAvailability,
    blockingSummary,
    availabilityLabel,
    cardmarketWantsText,
  } = createDeckChecks(normalizeName, i18n);

  // Icônes des boutons, légende et bulle d'aide : voir deck-help.js.
  const deckHelp = createDeckHelp(i18n);

  // Cartes possédées dans une autre version que celle du deck (cf.
  // buildWrongEditionSet), pour la liste affichée dans la fenêtre. Bloque le
  // montage tant que la liste n'est pas corrigée/retirée — même traitement
  // que le stock insuffisant plutôt qu'un décompte silencieux. Vide si la
  // liste vient du presse-papiers.
  let lastWrongEditionNames = new Set();

  function renderPrintingWarning(el, names) {
    if (names.length === 0) {
      el.style.display = "none";
      el.innerHTML = "";
      return;
    }
    el.style.display = "block";
    el.innerHTML =
      `<strong>🚫 ${escapeHtml(tn("printingWarningTitle", names.length))}</strong> — ${escapeHtml(t("printingWarningHint"))}` +
      "<ul>" +
      names.map((n) => `<li>${escapeHtml(n)}</li>`).join("") +
      "</ul>";
  }

  // --- Passer le deck Moxfield sur les éditions de ta collection ---
  // Bouton du ruban, juste à gauche de « Monter », affiché quand Moxfield
  // indique des cartes possédées dans une autre édition (cf.
  // editionsOf). Un seul clic (demande de l'utilisateur : pas de
  // proposition à confirmer, et le deck n'est pas monté) : le service worker
  // choisit une édition possédée par carte (PLAN_OWNED_EDITIONS), l'écrit sur
  // Moxfield (APPLY_OWNED_EDITIONS), puis la page est rechargée — Moxfield
  // n'affiche pas une modification faite ailleurs que dans son interface.
  const EDITION_SKIP_REASONS = {
    "not-in-deck": "ownedEditionsSkipNotInDeck",
    several: "ownedEditionsSkipSeveral",
    "no-other-edition": "ownedEditionsSkipNoOther",
    "edition-unknown": "ownedEditionsSkipUnknown",
    changed: "ownedEditionsSkipChanged",
    "not-enough": "ownedEditionsSkipNotEnough",
    taken: "ownedEditionsSkipTaken",
  };
  // sessionStorage : survit au rechargement de l'onglet, pas au-delà.
  const OWNED_EDITIONS_KEY = "msmOwnedEditionsDone";
  // Cartes qu'un clic n'a pas pu changer (pas assez d'exemplaires dans une
  // même édition, aucune autre édition…), par deck, avec la raison
  // ({ [deck]: { [nom]: raison } }) : plus comptées parmi celles que le
  // bouton changerait, sinon il resterait bloqué sur un nombre qu'aucun clic
  // ne fait baisser (constaté en vrai avec les terrains de base, novembre
  // 2026). Elles restent annoncées, avec leur raison : un bouton qui
  // disparaît alors que Moxfield montre encore des cartes d'une autre
  // édition laisse croire à une panne (retour utilisateur, novembre 2026).
  // Oubliées à la fermeture de l'onglet : la collection a pu changer.
  // « changed » (modifiée ailleurs entre-temps) n'en fait pas partie : un
  // nouveau clic peut la changer.
  const OWNED_EDITIONS_UNFIXABLE_KEY = "msmOwnedEditionsUnfixable";
  // Decks retenus au plus (sessionStorage est limité).
  const MAX_UNFIXABLE_DECKS = 20;
  const frontFace = (name) => normalizeName(name).split(" // ")[0];

  function readUnfixable() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(OWNED_EDITIONS_UNFIXABLE_KEY) || "{}");
      return saved && typeof saved === "object" ? saved : {};
    } catch {
      return {};
    }
  }

  // Raisons retenues pour un deck ({ [nom]: raison }). Ancien format (liste
  // de noms, sans raison) encore lisible : l'onglet a pu rester ouvert
  // pendant une mise à jour de l'extension.
  function unfixableOf(deckId) {
    const saved = readUnfixable()[deckId];
    if (Array.isArray(saved)) return Object.fromEntries(saved.map((name) => [name, ""]));
    return saved && typeof saved === "object" ? saved : {};
  }

  function rememberUnfixable(deckId, skipped) {
    const unfixable = skipped.filter((s) => s.reason !== "changed");
    if (unfixable.length === 0) return;
    const saved = readUnfixable();
    const merged = { ...unfixableOf(deckId) };
    for (const s of unfixable) merged[frontFace(s.name)] = typeof s.reason === "string" ? s.reason : "";
    delete saved[deckId];
    const kept = Object.entries(saved).slice(-(MAX_UNFIXABLE_DECKS - 1));
    try {
      sessionStorage.setItem(OWNED_EDITIONS_UNFIXABLE_KEY, JSON.stringify(Object.fromEntries([...kept, [deckId, merged]])));
    } catch {
      // Stockage bloqué : le bouton continue de les compter.
    }
  }

  function isUnfixable(deckId, name) {
    return Object.prototype.hasOwnProperty.call(unfixableOf(deckId), frontFace(name));
  }
  // Au-delà, le rechargement n'est plus le nôtre (onglet rouvert plus tard).
  const OWNED_EDITIONS_RESUME_MS = 30000;

  // Cartes de la page que Moxfield indique possédées, mais pas dans
  // l'édition du deck (« Partially in collection », cf.
  // buildWrongEditionSet), terrains de base compris : changer leur édition
  // ne dépend pas du stock libre ni du montage. Réparties en deux, pour le
  // bouton (cf. setEditions) :
  // - names : celles qu'un clic changerait ;
  // - left ([{ name, reason }]) : celles qu'il ne pourra pas changer, parce
  //   qu'un clic ne l'a pas pu sur ce deck (cf. rememberUnfixable) ou que
  //   c'est prévisible (cf. predictedEditionBlock). Un bouton qui annonce
  //   8 cartes puis n'en change aucune trompe (retour utilisateur, novembre
  //   2026).
  // stockMap, usage : stock des cartes et éditions prises par les autres
  // decks montés (cf. buildVersionUsage).
  function editionsOf(cards, deckId, stockMap = {}, usage = new Map()) {
    const wrong = buildWrongEditionSet(cards);
    const remembered = unfixableOf(deckId);
    const names = [];
    const left = [];
    for (const c of cards) {
      if (!wrong.has(normalizeName(c.name)) || names.includes(c.name) || left.some((l) => l.name === c.name)) continue;
      const key = frontFace(c.name);
      const reason = Object.prototype.hasOwnProperty.call(remembered, key) ? remembered[key] : predictedEditionBlock(c, stockMap, usage);
      if (reason === null) names.push(c.name);
      else left.push({ name: c.name, reason });
    }
    return { names, left };
  }

  // Raison pour laquelle un clic ne pourra pas changer l'édition de cette
  // carte, ou null (possible, ou impossible à dire : dans le doute, on
  // laisse essayer). L'édition demandée par le deck n'est connue que si la
  // carte n'a qu'une impression sur la page et que l'API du deck a répondu
  // (cf. loadPrintings).
  function predictedEditionBlock(card, stockMap, usage) {
    const codes = card.printingCodes || [];
    const printing = codes.length === 1 ? printingsByCode.get(codes[0]) : null;
    if (!printing) return null;
    const key = normalizeName(card.name);
    const entry = stockMap[key];
    return predictEditionBlock(entry && entry.printings, { set: printing.set, cn: printing.cn, quantity: card.qty }, usage.get(key) || []);
  }

  // « A, B — raison ; C — autre raison » : cartes regroupées par raison (huit
  // fois la même phrase rendait le message illisible, retour utilisateur).
  function skippedText(skipped) {
    const byReason = new Map();
    for (const s of skipped) {
      const reason = t(EDITION_SKIP_REASONS[s.reason] || "unknownError");
      byReason.set(reason, [...(byReason.get(reason) || []), s.name]);
    }
    return [...byReason].map(([reason, names]) => `${names.join(", ")} — ${reason}`).join(" ; ");
  }

  // Un clic à la fois : l'écriture sur Moxfield prend jusqu'à une minute.
  let ownedEditionsRunning = false;

  // Fenêtre qui bloque la page pendant le traitement, avec une jauge mise à
  // jour par le service worker (OWNED_EDITIONS_PROGRESS) : sans elle, une
  // minute sans rien voir bouger donne l'impression que rien ne marche
  // (retour utilisateur), et la page ne doit pas être modifiée pendant ce
  // temps. total absent : jauge sans fin (étape de durée inconnue).
  let progressEl = null;

  function showEditionsProgress(text, done, total) {
    if (!progressEl) {
      progressEl = document.createElement("div");
      progressEl.className = "msm-progress-overlay";
      progressEl.setAttribute("role", "dialog");
      progressEl.setAttribute("aria-modal", "true");
      progressEl.setAttribute("aria-busy", "true");
      progressEl.innerHTML =
        `<div class="msm-modal msm-progress-modal"><h2>🔄 ${escapeHtml(t("ownedEditionsButton"))}</h2>` +
        `<p class="msm-progress-text" aria-live="polite"></p>` +
        `<div class="msm-progress-bar"><div class="msm-progress-fill"></div></div>` +
        `<p class="msm-progress-hint">${escapeHtml(t("ownedEditionsProgressHint"))}</p></div>`;
      document.body.appendChild(progressEl);
    }
    progressEl.querySelector(".msm-progress-text").textContent = text;
    const bar = progressEl.querySelector(".msm-progress-bar");
    const known = Number.isInteger(total) && total > 0;
    bar.classList.toggle("msm-progress-indeterminate", !known);
    progressEl.querySelector(".msm-progress-fill").style.width = known ? `${Math.round((100 * Math.min(done, total)) / total)}%` : "";
  }

  function hideEditionsProgress() {
    if (progressEl) progressEl.remove();
    progressEl = null;
  }

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== "OWNED_EDITIONS_PROGRESS" || !ownedEditionsRunning || !progressEl) return;
      const key = msg.step === "apply" ? "ownedEditionsApplyProgress" : "ownedEditionsPlanProgress";
      showEditionsProgress(t(key, msg.done, msg.total), msg.done, msg.total);
    });
  } catch (e) {
    // contexte d'extension invalidé : pas de jauge, le traitement reste possible
  }

  // Deck d'un autre compte (cf. deckOwner).
  function notMyDeck(deckId = currentDeckId) {
    return deckOwner.deckId === deckId && deckOwner.mine === false;
  }

  async function useOwnedEditions(deckId, names) {
    if (ownedEditionsRunning) return;
    if (notMyDeck(deckId)) {
      // La raison ne doit pas être seulement dans l'infobulle (charte).
      toast(t("ownedEditionsNotOwner"));
      return;
    }
    if (names.length === 0) {
      // Il ne reste que des cartes qu'un clic n'a pas pu changer : bouton
      // désactivé, qui redit pourquoi.
      if (btnEditionLeft.length > 0) toast(leftEditionsText());
      return;
    }
    ownedEditionsRunning = true;
    renderEditionsButton();
    let reloading = false;
    try {
      showEditionsProgress(t("ownedEditionsLoading"));
      const planned = await safeSendMessage({ type: "PLAN_OWNED_EDITIONS", payload: { deckId, names } });
      if (planned.error === "extension-context-invalidated") return; // toast déjà affiché par safeSendMessage
      if (!planned.ok) {
        toast(t("errorPrefix", planned.error || t("unknownError")), true);
        return;
      }
      let res = { ok: true, done: [], skipped: [] };
      if (planned.plan.length > 0) {
        showEditionsProgress(t("ownedEditionsApplyProgress", 0, planned.plan.length), 0, planned.plan.length);
        res = await safeSendMessage({ type: "APPLY_OWNED_EDITIONS", payload: { deckId, plan: planned.plan } });
        if (res.error === "extension-context-invalidated") return;
      }
      const done = res.done || [];
      const skipped = [...planned.skipped, ...(res.skipped || [])];
      rememberUnfixable(deckId, skipped);
      if (done.length > 0) {
        try {
          sessionStorage.setItem(
            OWNED_EDITIONS_KEY,
            JSON.stringify({ deckId, done: done.length, error: res.ok ? null : res.error || t("unknownError"), at: Date.now() })
          );
        } catch {
          // Stockage bloqué : la page est rechargée quand même, sans le bilan.
        }
        // Fenêtre gardée jusqu'au rechargement.
        reloading = true;
        showEditionsProgress(t("ownedEditionsReloading"), 1, 1);
        window.location.reload();
        return;
      }
      // Rien n'a changé : pas de rechargement, la raison est affichée.
      const reasons = unfixableOf(deckId);
      const stuck = btnEditionNames.filter((n) => isUnfixable(deckId, n)).map((name) => ({ name, reason: reasons[frontFace(name)] }));
      setEditions(btnEditionNames.filter((n) => !isUnfixable(deckId, n)), [...btnEditionLeft, ...stuck]);
      // Rien à changer n'est pas une erreur (exemplaires déjà dans d'autres
      // decks montés…) : message neutre. Rouge seulement pour un échec.
      const summary = res.ok ? t("ownedEditionsZero") : tn("ownedEditionsFailed", 0, res.error || t("unknownError"));
      toast(skipped.length > 0 ? `${summary} ${skippedText(skipped)}` : summary, !res.ok);
    } finally {
      if (!reloading) hideEditionsProgress();
      ownedEditionsRunning = false;
      renderEditionsButton();
    }
  }

  // Après le rechargement déclenché par useOwnedEditions : bilan, une fois.
  let ownedEditionsResume = null;
  try {
    const raw = sessionStorage.getItem(OWNED_EDITIONS_KEY);
    sessionStorage.removeItem(OWNED_EDITIONS_KEY);
    // Âge et deck vérifiés par announceOwnedEditions.
    if (raw) ownedEditionsResume = JSON.parse(raw);
  } catch {
    // Stockage bloqué ou illisible : pas de bilan.
  }

  function announceOwnedEditions(deckId) {
    if (!ownedEditionsResume) return;
    const { done, error, at } = ownedEditionsResume;
    const ours = ownedEditionsResume.deckId === deckId && Date.now() - at <= OWNED_EDITIONS_RESUME_MS;
    ownedEditionsResume = null;
    if (ours) toast(error ? tn("ownedEditionsFailed", done, error) : tn("ownedEditionsDone", done), Boolean(error));
  }

  // Versions (impressions Moxfield) des cartes de la liste détectée, par nom
  // normalisé (cf. ownedVersionOf dans deck-scraper.js) : la zone de texte
  // de la fenêtre ne porte que « QTE Nom ». Vide si la liste vient du
  // presse-papiers.
  let lastVersions = new Map();
  // Codes des impressions du deck, possédées ou non, par nom normalisé :
  // pour le prix des cartes manquantes (cf. printingCodeOf dans
  // deck-scraper.js). Gardés même si la quantité est modifiée à la main.
  let lastPrintingCodes = new Map();

  function rememberVersions(cards) {
    lastVersions = new Map(cards.filter((c) => c.versions && c.versions.length > 0).map((c) => [normalizeName(c.name), c.versions]));
    lastPrintingCodes = printingCodesByName(cards);
  }

  function printingCodesByName(cards) {
    return new Map(cards.filter((c) => c.printingCodes && c.printingCodes.length > 0).map((c) => [normalizeName(c.name), c.printingCodes]));
  }

  // Version du deck d'une carte ({ set, cn }, donnée par l'API du deck), pour
  // imprimer son proxy ; null si inconnue (l'impression se fera par nom).
  function proxyPrintingFinder(codesByName) {
    return (name) => {
      for (const code of codesByName.get(normalizeName(name)) || []) {
        if (printingsByCode.has(code)) return { ...printingsByCode.get(code) };
      }
      return null;
    };
  }

  // Liste de la zone de texte, complétée des versions détectées. Quantité
  // modifiée à la main : on ne sait plus quelle version est concernée, la
  // carte est enregistrée sans version.
  function withVersions(cards) {
    return cards.map(({ name, qty }) => {
      const versions = lastVersions.get(normalizeName(name));
      const known = versions && versions.reduce((n, v) => n + v.qty, 0) <= qty;
      return known ? { name, qty, versions } : { name, qty };
    });
  }

  // Édition et numéro des impressions (code Moxfield → { set, cn }), donnés
  // par l'API du deck via le service worker (GET_DECK_PRINTINGS) : la page
  // ne porte que le code, la collection que l'édition. Un code désigne
  // toujours la même impression : ce qui est appris est gardé tant que
  // l'onglet vit. Sans réponse (pas connecté, réseau), les versions restent
  // sans édition et le contrôle se replie sur le recoupement (cf.
  // computeVersionConflicts dans deck-checks.js).
  const printingsByCode = new Map();
  // Prix en euros de ces mêmes impressions (code → prix), donnés par la même
  // réponse : sert au coût des cartes manquantes (cf. computeShortagePrices
  // dans deck-checks.js). Gardé à part : il ne doit pas être enregistré avec
  // les versions d'un deck monté.
  const pricesByCode = new Map();
  // Dernière demande : les mêmes codes inconnus ne sont pas redemandés avant
  // ce délai (chaque demande renouvelle la session Moxfield côté service
  // worker, et la page est contrôlée toutes les 3 secondes).
  const PRINTINGS_RETRY_MS = 5 * 60 * 1000;
  let printingsAsked = { key: null, at: 0 };
  let printingsRequest = null;
  // Codes absents d'une réponse réussie (code → moment de la réponse) :
  // redemander tout de suite ne les ferait pas apparaître, mais une carte
  // tout juste ajoutée au deck peut ne pas encore être enregistrée chez
  // Moxfield, d'où le même délai qu'après un échec.
  const printingsMissing = new Map();
  // Cartes marquées « proxy » dans le deck sur Moxfield ({ nom: quantité },
  // cf. declaredProxies dans moxfield-collection.js), données par la même
  // réponse, et deck auquel elles appartiennent : propres à chaque deck,
  // contrairement aux éditions (un code désigne la même impression partout).
  let declared = { deckId: null, proxies: {} };
  // Deck à toi ou non (true, false, null si inconnu, cf. deckOwnedBy dans
  // moxfield-collection.js), donné par la même réponse : sur le deck d'un
  // autre, « Utiliser mes éditions » est désactivé (Moxfield refuserait
  // l'écriture). Inconnu : on laisse faire, le service worker vérifie.
  let deckOwner = { deckId: null, mine: null };

  // Retient ce que l'API dit du deck (réponse de GET_DECK_PRINTINGS) :
  // éditions, prix, proxies déclarés, propriétaire. true si quelque chose
  // qui change les contrôles a été appris.
  function learnDeck(deckId, res) {
    let added = false;
    const proxies = res.declaredProxies && typeof res.declaredProxies === "object" ? res.declaredProxies : {};
    if (JSON.stringify(proxies) !== JSON.stringify(declared.deckId === deckId ? declared.proxies : {})) added = true;
    declared = { deckId, proxies };
    const mine = typeof res.ownedByMe === "boolean" ? res.ownedByMe : null;
    if (deckOwner.deckId !== deckId || deckOwner.mine !== mine) {
      deckOwner = { deckId, mine };
      renderEditionsButton();
    }
    for (const [code, printing] of Object.entries(res.printings || {})) {
      if (printing && typeof printing.eur === "number" && printing.eur > 0) pricesByCode.set(code, printing.eur);
      if (printingsByCode.has(code) || !printing || typeof printing.set !== "string" || !printing.set) continue;
      printingsByCode.set(code, { set: printing.set, cn: typeof printing.cn === "string" ? printing.cn : "" });
      added = true;
    }
    return added;
  }

  // Demande les éditions (et prix) des impressions pas encore connues ;
  // résout à true si de nouvelles éditions ont été apprises. Ne lève jamais :
  // sans elles, les contrôles se font par recoupement. Impressions non
  // possédées comprises : un deck dont tu n'as aucune carte a aussi besoin
  // de ses prix.
  function loadPrintings(deckId, cards) {
    const unknown = new Set();
    const ask = (code) => {
      if (printingsByCode.has(code)) return;
      if (printingsMissing.has(code) && Date.now() - printingsMissing.get(code) < PRINTINGS_RETRY_MS) return;
      unknown.add(code);
    };
    for (const c of cards) {
      for (const v of c.versions || []) ask(v.code);
      for (const code of c.printingCodes || []) ask(code);
    }
    // Codes tous connus : le deck est quand même lu une fois, pour ses
    // proxies déclarés.
    if (unknown.size === 0 && declared.deckId === deckId) return Promise.resolve(false);
    if (printingsRequest) return printingsRequest;
    const key = deckId + ":" + [...unknown].sort().join(",");
    if (key === printingsAsked.key && Date.now() - printingsAsked.at < PRINTINGS_RETRY_MS) return Promise.resolve(false);
    printingsAsked = { key, at: Date.now() };
    printingsRequest = (async () => {
      try {
        const res = await chrome.runtime.sendMessage({ type: "GET_DECK_PRINTINGS", payload: { deckId } });
        if (!res || !res.ok || !res.printings) return false;
        const added = learnDeck(deckId, res);
        for (const code of unknown) if (!printingsByCode.has(code)) printingsMissing.set(code, Date.now());
        return added;
      } catch (e) {
        return false; // extension rechargée ou service worker injoignable
      } finally {
        printingsRequest = null;
      }
    })();
    return printingsRequest;
  }

  // Liste dont les exemplaires marqués « proxy » sur Moxfield sont des
  // proxies d'office (cf. applyDeclaredProxies dans deck-checks.js) : jamais
  // pris au stock, ni contrôlés. Rien tant que le deck n'a pas été lu.
  function withDeclaredProxies(cards, deckId = currentDeckId) {
    if (declared.deckId !== deckId) return cards;
    return applyDeclaredProxies(cards, declared.proxies, proxyPrintingFinder(lastPrintingCodes));
  }

  // Liste dont les versions portent leur édition, quand elle est connue.
  function withPrintings(cards) {
    return cards.map((c) => {
      if (!c.versions || !c.versions.some((v) => printingsByCode.has(v.code))) return c;
      return { ...c, versions: c.versions.map((v) => (printingsByCode.has(v.code) ? { ...v, ...printingsByCode.get(v.code) } : v)) };
    });
  }

  // Version déjà prise par un autre deck monté (cf. computeVersionConflicts
  // dans deck-checks.js) : bloque le montage, comme la version différente.
  function renderVersionWarning(el, conflicts) {
    if (conflicts.length === 0) {
      el.style.display = "none";
      el.innerHTML = "";
      return;
    }
    const item = (c) => {
      const details = [];
      if (c.decks.length > 0) details.push(t("shortageIn", c.decks.map((d) => `${d.name} (${d.qty})`).join(", ")));
      details.push(t("versionOwned", c.owned.map((p) => `${p.set.toUpperCase()} ${p.cn} ×${p.qty}`).join(", ")));
      return `<li>${escapeHtml(c.name)} · <strong>${escapeHtml(details.join(" · "))}</strong></li>`;
    };
    el.style.display = "block";
    el.innerHTML =
      `<strong>🚫 ${escapeHtml(tn("versionWarningTitle", conflicts.length))}</strong> — ${escapeHtml(t("versionWarningHint"))}<ul>` +
      conflicts.map(item).join("") +
      "</ul>";
  }

  function debounce(fn, delayMs) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), delayMs);
    };
  }

  function escapeHtml(str) {
    return str.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // Stock des seules cartes utiles (cartes demandées, et celles du montage du
  // deck deckId s'il est monté) et decks montés, null en cas d'échec. Pas
  // l'état complet : une grosse collection pèse plusieurs Mo, et cette
  // lecture a lieu toutes les quelques secondes (cf. GET_DECK_CONTEXT dans
  // background.js). send : safeSendMessage, ou chrome.runtime.sendMessage
  // pour les contrôles en fond (pas de toast si l'extension a été rechargée).
  async function getDeckContext(cards, deckId = null, send = safeSendMessage) {
    const names = cards.map((c) => c.name);
    const res = await send({ type: "GET_DECK_CONTEXT", payload: { deckId, names } });
    return res && res.ok ? { stock: res.stock || {}, builtDecks: res.builtDecks || {}, followed: Boolean(res.followed) } : null;
  }

  async function getStockMap(cards) {
    const context = await getDeckContext(cards);
    return context ? context.stock : {};
  }

  // Pour chaque carte (nom normalisé), les decks montés qui la contiennent —
  // sert à indiquer, pour une carte manquante, quel deck démonter pour la
  // récupérer. Même règle que le popup : les cartes excludedFromStock
  // (decks montés avec une ancienne version) n'ont jamais été retirées du
  // stock, elles ne comptent donc pas comme "prises" par le deck.
  // excludeDeckId : deck à ignorer (celui qu'on met à jour, dont les cartes
  // lui reviennent).
  async function getStockAndDeckUsage(cards, excludeDeckId = null) {
    const context = await getDeckContext(cards, excludeDeckId);
    if (!context) return { stockMap: {}, deckUsage: new Map(), versionUsage: new Map(), builtDecks: {} };
    const deckUsage = new Map();
    for (const [deckId, deck] of Object.entries(context.builtDecks)) {
      if (deckId === excludeDeckId) continue;
      for (const card of deck.cards || []) {
        if (card.excludedFromStock) continue;
        const key = normalizeName(card.name);
        if (!deckUsage.has(key)) deckUsage.set(key, []);
        deckUsage.get(key).push({ name: deck.name, qty: card.qty });
      }
    }
    return {
      stockMap: context.stock,
      deckUsage,
      versionUsage: buildVersionUsage(context.builtDecks, excludeDeckId),
      builtDecks: context.builtDecks,
    };
  }

  // codesByName : nom normalisé → codes des impressions du deck, pour le
  // prix des cartes manquantes (cf. computeShortagePrices) ; vide (liste
  // collée) : pas de prix. Le montage avec des proxies passe par le bouton
  // principal de la fenêtre (cf. setProxyAction), pas par cet encadré.
  function renderShortageWarning(el, shortages, deckUsage = new Map(), codesByName = new Map()) {
    if (shortages.length === 0) {
      el.style.display = "none";
      el.innerHTML = "";
      return;
    }
    el.style.display = "block";
    const whereText = (s) => {
      const decks = deckUsage.get(normalizeName(s.name));
      if (!decks || decks.length === 0) return "";
      return ` · <strong>${escapeHtml(t("shortageIn", decks.map((d) => `${d.name} (${d.qty})`).join(", ")))}</strong>`;
    };
    const prices = computeShortagePrices(shortages, codesByName, (code) => pricesByCode.get(code));
    const { formatPrice } = i18n;
    const priceText = (s) => {
      const price = prices.byName.get(normalizeName(s.name));
      if (!price) return "";
      const text = s.missing > 1 ? t("shortagePriceEach", formatPrice(price.total), formatPrice(price.unit)) : formatPrice(price.total);
      return ` · <span class="msm-price">${escapeHtml(text)}</span>`;
    };
    // Aucun prix (pas de réponse de l'API du deck, liste collée) : pas de
    // total du tout plutôt qu'un « au moins 0 € ».
    let totalLine = "";
    if (prices.byName.size > 0) {
      const total = formatPrice(prices.total);
      const text = prices.unpriced > 0 ? tn("shortagePricePartial", prices.unpriced, total) : t("shortagePriceTotal", total);
      totalLine = `<p class="msm-price-total" title="${escapeHtml(t("shortagePriceSource"))}">💶 ${escapeHtml(text)}</p>`;
    }
    el.innerHTML =
      `<strong>⚠️ ${escapeHtml(tn("shortageTitle", shortages.length))}</strong>` +
      `<button type="button" class="msm-secondary msm-export-btn">🛒 ${escapeHtml(t("cardmarketCopyButton"))}</button>` +
      // Avant la liste : le cadre défile, le total resterait sinon caché.
      totalLine +
      "<ul>" +
      shortages
        .map(
          (s) =>
            `<li>${escapeHtml(t("shortageItem", s.name, s.have, s.need, s.missing))}${priceText(s)}${whereText(s)}</li>`
        )
        .join("") +
      "</ul>";
    el.querySelector(".msm-export-btn").addEventListener("click", () => exportShortagesToCardmarket(shortages));
  }

  // Bouton principal de la fenêtre (montage ou mise à jour) : quand seul le
  // stock manque (proxies > 0), il devient « … avec N proxies » plutôt que
  // de proposer les proxies dans un bouton à part, au milieu de l'encadré
  // des manques (retour utilisateur, novembre 2026). Son libellé dit qu'il
  // monte avec des proxies : un clic vaut accord.
  function setProxyAction(button, proxies, plainKey, proxiesKey) {
    button.dataset.proxies = proxies > 0 ? "1" : "";
    button.textContent = proxies > 0 ? tn(proxiesKey, proxies) : t(plainKey);
    button.title = proxies > 0 ? t("proxiesHint") : "";
  }

  // Exemplaires manquants qu'un montage avec des proxies compléterait, ou 0
  // si autre chose bloque (version différente ou déjà utilisée : un proxy
  // ne règle pas une question d'édition, cf. CLAUDE.md).
  function proxiesNeeded(shortages, otherBlocking) {
    return otherBlocking ? 0 : shortages.reduce((n, s) => n + s.missing, 0);
  }

  // Export vers Cardmarket : pas d'API utilisable sans identifiants
  // d'application, ni de remplissage automatique de leur page (autre site,
  // autre scraping fragile). On copie donc la liste au format texte
  // "N Nom" (une carte par ligne, quantité MANQUANTE uniquement) et on ouvre
  // la page des Wants : il reste à la coller dans l'import texte d'une liste
  // de wants, puis à lancer le Shopping Wizard. Les terrains de base et les
  // cartes en "version différente" n'y figurent pas : elles sont déjà
  // exclues de `shortages` (cf. updateWarnings / computeWrongEditionCards).
  // Page dans la langue de l'extension (cf. cardmarketWantsUrl dans _locales).
  const CARDMARKET_WANTS_URL = t("cardmarketWantsUrl");

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // Repli si l'API presse-papiers est refusée : sélection d'un textarea temporaire.
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    }
  }

  async function exportShortagesToCardmarket(shortages) {
    const ok = await copyText(cardmarketWantsText(shortages));
    if (!ok) {
      toast(t("clipboardCopyFailed"), true);
      return;
    }
    window.open(CARDMARKET_WANTS_URL, "_blank", "noopener");
    toast(tn("cardmarketCopied", shortages.length));
  }

  // Avertissement non bloquant regroupant les deux mêmes problèmes que les
  // zones ci-dessus (version différente / stock insuffisant), mais pour les
  // terrains de base uniquement — n'empêche jamais de valider le montage.
  function renderBasicLandNotice(el, wrongEditionNames, shortages) {
    if (wrongEditionNames.length === 0 && shortages.length === 0) {
      el.style.display = "none";
      el.innerHTML = "";
      return;
    }
    const items = [
      ...wrongEditionNames.map((n) => escapeHtml(t("basicLandWrongEdition", n))),
      ...shortages.map((s) => escapeHtml(t("shortageItem", s.name, s.have, s.need, s.missing))),
    ];
    el.style.display = "block";
    el.innerHTML =
      `<strong>ℹ️ ${escapeHtml(t("basicLandTitle", items.length))}</strong> — ${escapeHtml(t("basicLandHint"))}<ul>` +
      items.map((i) => `<li>${i}</li>`).join("") +
      "</ul>";
  }

  // Affiche le nombre total de cartes (somme des quantités) de la liste
  // actuellement dans la zone de texte, recalculé à chaque modification —
  // sert de repère rapide (ex. "99 cartes" pour un deck Commander) pour
  // vérifier que le scraping n'a rien manqué ni dupliqué.
  // Proxies déclarés sur Moxfield de la liste : annoncés, puisqu'ils ne sont
  // ni pris au stock ni contrôlés.
  function renderDeclaredProxies(el, cards) {
    if (!el) return;
    const proxied = cards.filter((c) => proxyCountOf(c) > 0);
    el.hidden = proxied.length === 0;
    el.textContent = proxied.length === 0
      ? ""
      : `🃏 ${tn("declaredProxiesNotice", proxyTotal(proxied), proxied.map((c) => `${c.name} ×${proxyCountOf(c)}`).join(", "))}`;
  }

  function renderCardCount(el, cards, siteTotal) {
    if (!el) return;
    if (cards.length === 0) {
      el.textContent = "";
      el.classList.remove("msm-card-count-mismatch");
      return;
    }
    const total = cards.reduce((sum, c) => sum + c.qty, 0);
    const base = t("cardCountBase", tn("cardCount", total), tn("distinctNames", cards.length));
    // Comparaison au total officiel affiché par Moxfield (main deck +
    // sideboard) : une divergence signale une erreur de scraping en amont
    // (carte manquée ou dupliquée) à corriger manuellement dans la liste.
    if (typeof siteTotal === "number" && siteTotal !== total) {
      el.textContent = t("cardCountMismatch", base, tn("cardCount", siteTotal));
      el.classList.add("msm-card-count-mismatch");
    } else {
      el.textContent = base;
      el.classList.remove("msm-card-count-mismatch");
    }
  }

  function cardsToText(cards) {
    return cards.map((c) => `${c.qty} ${c.name}`).join("\n");
  }

  // --- Deck modifié depuis son montage ---
  // La liste enregistrée au montage est figée : si le deck est modifié
  // ensuite sur Moxfield, le stock ne correspond plus aux cartes réellement
  // utilisées. On compare la liste de la page à celle du montage (par nom,
  // quantités cumulées, cf. computeDeckDiff dans deck-scraper.js) pour le
  // signaler et proposer de n'appliquer que la différence.

  // Liste de la page, avec reliable = false si on ne peut pas s'y fier : rien
  // de détecté (liste pas encore affichée), total officiel introuvable ou
  // différent du total détecté (détection incomplète). On ne conclut alors
  // rien, pour ne pas signaler à tort un deck modifié.
  function scrapeDeckListWithCheck() {
    const cards = scrapeCardsGuess();
    const total = cards.reduce((sum, c) => sum + c.qty, 0);
    const siteTotal = getSiteDeclaredTotal();
    return { cards, total, siteTotal, reliable: cards.length > 0 && siteTotal === total };
  }

  // --- Secours : liste du deck lue par l'API ---
  // La page reste la source normale (à jour à la seconde, sans appel à
  // Moxfield), mais son HTML change sans prévenir et l'extension ne
  // reconnaissait alors plus rien (constaté en vrai, décembre 2026 : vues
  // Image Stacks). Quand elle est illisible, la liste vient de l'API du
  // deck, comme pour « Mes decks ». Gardée une minute : le contrôle en fond
  // repasse toutes les 3 secondes, et chaque lecture est un appel à Moxfield
  // — un échec (pas connecté, réseau coupé) n'est pas redemandé plus tôt.
  const API_LIST_MAX_AGE_MS = 60 * 1000;
  let apiList = { deckId: null, at: 0, cards: null };
  let apiListRequest = null;

  // detection : lecture non fiable de la page (cf. scrapeDeckListWithCheck).
  // fresh : relire même si la liste vient d'être lue (fenêtre de montage).
  // Renvoie une détection fiable (fromApi), ou null. Même garde-fou que pour
  // la page : le total doit être celui que Moxfield affiche, s'il est
  // lisible (une liste de l'API peut dater d'avant une modification).
  async function readDeckFromApi(deckId, { siteTotal }, fresh = false) {
    if (apiListRequest && apiListRequest.deckId === deckId) await apiListRequest.done;
    else if (fresh || apiList.deckId !== deckId || Date.now() - apiList.at >= API_LIST_MAX_AGE_MS) {
      const request = { deckId, done: fetchApiList(deckId) };
      apiListRequest = request;
      await request.done;
      if (apiListRequest === request) apiListRequest = null;
    }
    if (apiList.deckId !== deckId || !apiList.cards || apiList.cards.length === 0) return null;
    const total = apiList.cards.reduce((sum, c) => sum + c.qty, 0);
    if (siteTotal !== null && siteTotal !== total) return null;
    return { cards: apiList.cards, total, siteTotal, reliable: true, fromApi: true };
  }

  // Ne lève jamais : sans réponse, on reste sur la lecture de la page.
  async function fetchApiList(deckId) {
    let cards = null;
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_DECK_PRINTINGS", payload: { deckId } });
      if (res && res.ok && Array.isArray(res.cards)) {
        cards = res.cards;
        learnDeck(deckId, res);
      }
    } catch (e) {
      // extension rechargée ou service worker injoignable
    }
    apiList = { deckId, at: Date.now(), cards };
  }

  // Cartes d'une détection, prêtes pour les contrôles : nom complet des
  // double face et édition de chaque version. Celles de l'API passent par
  // cardsFromDeckApi, comme dans « Mes decks », pour que les chiffres soient
  // les mêmes aux deux endroits.
  function resolveCards(detection, stockMap, ...referenceLists) {
    if (!detection.fromApi) return withPrintings(completeCardNames(detection.cards, Object.values(stockMap), ...referenceLists));
    return cardsFromDeckApi(detection.cards, stockMap).map((card, i) => ({
      ...card,
      printingCodes: detection.cards[i].printings.map((p) => p.code),
    }));
  }

  // Différence avec le montage. Liste de l'API : quantités seulement. Elle ne
  // distingue pas une version possédée dans une autre finition, que la page
  // signale : conclure sur la version annoncerait à tort un deck modifié.
  function diffWithBuild(deck, cards, detection) {
    return computeDeckDiff(deck.cards, detection.fromApi ? cards.map((c) => ({ ...c, printingStatus: "unknown" })) : cards);
  }

  // Page durablement illisible alors que l'API confirme le total affiché :
  // Moxfield a changé son HTML, et le secours le masquerait. Rapporté une
  // fois par vue et par page, avec la seule vue (rien du deck).
  const UNREADABLE_REPORT_MS = 15 * 1000;
  const unreadableReported = new Set();

  function reportUnreadablePage() {
    if (!unreliableSince || Date.now() - unreliableSince < UNREADABLE_REPORT_MS) return;
    const mode = getViewMode() || "?";
    if (unreadableReported.has(mode)) return;
    unreadableReported.add(mode);
    reportError("deck-page:unreadable", new Error(`Liste du deck illisible sur la page (vue ${mode})`));
  }

  function unreliableListMessage({ cards, total, siteTotal }) {
    if (cards.length === 0) return t("pageNoCards");
    const detected = tn("pageCardsDetected", total);
    return siteTotal === null ? t("pageTotalNotFound", detected) : t("pageTotalMismatch", detected, siteTotal);
  }

  function renderDeckDiff(changes) {
    const items = changes.map((c) => {
      // Même quantité, autre version (impression) que celle du montage.
      if (c.version) {
        return (
          `<li><span class="msm-diff-delta">↻</span> ${escapeHtml(c.name)} ` +
          `<span class="msm-diff-detail">(${escapeHtml(t("diffVersionChanged"))})</span></li>`
        );
      }
      const added = c.to > c.from;
      const delta = added ? `+${c.to - c.from}` : `−${c.from - c.to}`;
      return (
        `<li class="${added ? "msm-diff-add" : "msm-diff-remove"}">` +
        `<span class="msm-diff-delta">${delta}</span> ${escapeHtml(c.name)} ` +
        `<span class="msm-diff-detail">(${c.from} → ${c.to})</span></li>`
      );
    });
    return `<ul class="msm-diff">${items.join("")}</ul>`;
  }

  // Proxies d'un deck monté : leur nombre, et de quoi les imprimer (page de
  // l'extension, ouverte par le service worker).
  function renderProxyInfo(el, deckId, deck) {
    const count = proxyTotal(deck.cards);
    if (count === 0) {
      el.hidden = true;
      el.innerHTML = "";
      return;
    }
    el.hidden = false;
    el.innerHTML =
      `🃏 ${escapeHtml(tn("deckProxyInfo", count))} ` +
      `<button type="button" class="msm-secondary msm-export-btn">🖨️ ${escapeHtml(t("printProxies"))}</button>`;
    el.querySelector("button").addEventListener("click", async () => {
      const res = await safeSendMessage({ type: "OPEN_PROXIES_PAGE", payload: { deckId } });
      if (res.error === "extension-context-invalidated") return; // toast déjà affiché par safeSendMessage
      if (!res.ok) toast(t("errorPrefix", res.error || t("unknownError")), true);
    });
  }

  // Modale d'un deck monté : compare la liste de la page à celle du montage
  // et, si elle a changé, affiche la différence et active « Mettre à jour le
  // montage ». Renvoie la nouvelle liste à enregistrer (proxies du montage
  // reportés), ou null. Stock insuffisant seulement : « Mettre à jour avec
  // N proxies » (cf. setProxyAction).
  async function prepareDeckUpdate(overlay, deckId) {
    const changesEl = overlay.querySelector("#msm-deck-changes");
    changesEl.innerHTML = `<p class="msm-card-count">${escapeHtml(t("deckChecking"))}</p>`;
    // Juste après un chargement ou une modification, Moxfield peut ne pas
    // avoir fini d'afficher la liste (images construites progressivement en
    // Visual Stacks) : on laisse quelques secondes avant de conclure.
    let detection = scrapeDeckListWithCheck();
    for (let waited = 0; !detection.reliable && waited < 3000; waited += 300) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      detection = scrapeDeckListWithCheck();
    }
    if (!detection.reliable) detection = (await readDeckFromApi(deckId, detection, true)) || detection;
    const [{ stockMap, deckUsage, versionUsage, builtDecks }] = await Promise.all([
      getStockAndDeckUsage(detection.cards, deckId),
      loadPrintings(deckId, detection.cards),
    ]);
    const deck = builtDecks[deckId];
    if (!deck) {
      changesEl.innerHTML = "";
      return null;
    }
    renderProxyInfo(overlay.querySelector("#msm-proxy-info"), deckId, deck);
    const pageCards = resolveCards(detection, stockMap, deck.cards);
    if (!detection.reliable) {
      // Écarts entre la liste détectée (non fiable) et le montage : aide à
      // comprendre d'où vient l'erreur de détection (doublons, quantités mal
      // lues...).
      const suspect = pageCards.length > 0 ? computeDeckDiff(deck.cards, pageCards) : [];
      changesEl.innerHTML =
        `<p class="msm-card-count">${escapeHtml(t("deckCannotCheck", unreliableListMessage(detection)))}</p>` +
        (suspect.length > 0
          ? `<details class="msm-card-count"><summary>${escapeHtml(tn("deckSuspectSummary", suspect.length))}</summary>` +
            `${renderDeckDiff(suspect)}</details>`
          : "");
      return null;
    }
    const scraped = pageCards;
    const changes = diffWithBuild(deck, scraped, detection);
    reportPageChanges(deckId, changes);
    const since = i18n.formatDay(deck.updatedAt || deck.builtAt);
    if (changes.length === 0) {
      changesEl.innerHTML = `<p class="msm-card-count">✅ ${escapeHtml(t("deckUnchanged", since))}</p>`;
      return null;
    }

    lastWrongEditionNames = buildWrongEditionSet(scraped);
    const check = evaluateDeckUpdate(changes, deck, stockMap, lastWrongEditionNames, scraped, versionUsage);
    changesEl.innerHTML =
      '<div class="msm-changes">' +
      `<strong>${escapeHtml(t("deckChangedTitle", since))}</strong>` +
      renderDeckDiff(changes) +
      `<p>${escapeHtml(t("deckUpdateHint", t("updateBuild")))}</p></div>`;
    lastPrintingCodes = printingCodesByName(scraped);
    renderShortageWarning(overlay.querySelector("#msm-shortage-warning"), check.shortages, deckUsage, lastPrintingCodes);
    renderPrintingWarning(overlay.querySelector("#msm-printing-warning"), check.wrongEdition);
    renderVersionWarning(overlay.querySelector("#msm-version-warning"), check.versionTaken);
    renderBasicLandNotice(overlay.querySelector("#msm-basic-land-warning"), check.basicWrongEdition, check.basicShortages);

    const updateBtn = overlay.querySelector("#msm-update");
    updateBtn.hidden = false;
    const proxies = proxiesNeeded(check.shortages, check.wrongEdition.length > 0 || check.versionTaken.length > 0);
    setProxyAction(updateBtn, proxies, "updateBuild", "updateBuildWithProxies");
    setActionBlocked(overlay, updateBtn, check.blocked && proxies === 0 ? t("deckUpdateBlocked") : null);
    // Un seul bouton principal : la mise à jour remplace « Fermer ».
    overlay.querySelector("#msm-cancel").classList.remove("msm-primary");
    const cards = scraped.map(({ name, qty, versions }) => (versions && versions.length > 0 ? { name, qty, versions } : { name, qty }));
    return carryProxies(cards, deck.cards);
  }

  // Icône de l'extension (déclarée dans web_accessible_resources). getURL
  // lève une exception si l'extension a été rechargée sans rafraîchir
  // l'onglet : on se passe alors de l'icône.
  function extensionIconUrl() {
    try {
      return chrome.runtime.getURL("icons/icon32.png");
    } catch (e) {
      return null;
    }
  }

  // Action impossible : bouton désactivé, et la raison affichée juste
  // au-dessus des boutons (un title ne s'affiche ni au clavier ni sur un
  // bouton désactivé). reason null : action de nouveau possible.
  function setActionBlocked(overlay, button, reason) {
    const hint = overlay.querySelector("#msm-action-hint");
    button.disabled = Boolean(reason);
    if (reason) button.setAttribute("aria-describedby", "msm-action-hint");
    else button.removeAttribute("aria-describedby");
    if (hint.textContent !== (reason || "")) hint.textContent = reason || "";
    hint.hidden = !reason;
  }

  // Éléments atteignables avec Tab dans la fenêtre (zones masquées exclues).
  function focusableIn(container) {
    const selector = 'button, a[href], textarea, input, select, summary, [tabindex]:not([tabindex="-1"])';
    const shown = (el) => {
      for (let node = el; node && node !== container; node = node.parentElement) {
        if (node.hidden || node.style.display === "none") return false;
      }
      return true;
    };
    return [...container.querySelectorAll(selector)].filter((el) => !el.disabled && shown(el));
  }

  // Tab et Maj+Tab restent dans la fenêtre : derrière, la page de Moxfield
  // n'est pas utilisable tant qu'elle est ouverte.
  function trapFocus(overlay) {
    overlay.addEventListener("keydown", (e) => {
      if (e.key !== "Tab") return;
      const items = focusableIn(overlay);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const outside = !items.includes(active);
      if (e.shiftKey && (active === first || outside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || outside)) {
        e.preventDefault();
        first.focus();
      }
    });
  }

  // Fermeture de la fenêtre : le focus revient au bouton qui l'a ouverte.
  function closeOverlay(overlay) {
    overlay.remove();
    if (btn && btn.isConnected) btn.focus();
  }

  function buildOverlay({ isBuilt }) {
    const overlay = document.createElement("div");
    overlay.className = "msm-overlay";
    const iconUrl = extensionIconUrl();
    overlay.innerHTML = `
      <div class="msm-modal" role="dialog" aria-modal="true" aria-labelledby="msm-modal-title">
        <div class="msm-modal-header">
          ${iconUrl ? `<img src="${iconUrl}" alt="" width="24" height="24" />` : ""}
          <div>
            <div class="msm-modal-brand">Moxfield Stock Manager</div>
            <h3 id="msm-modal-title" tabindex="-1">${escapeHtml(t(isBuilt ? "overlayTitleUnbuild" : "overlayTitleBuild"))}</h3>
          </div>
          <button type="button" id="msm-help-toggle" class="msm-help-toggle" aria-expanded="false" aria-controls="msm-help-legend" title="${escapeHtml(t("legendTitle"))}" aria-label="${escapeHtml(t("legendTitle"))}">?</button>
        </div>
        <div id="msm-help-legend" class="msm-help-legend" hidden></div>
        ${
          isBuilt
            ? `<p>${escapeHtml(t("overlayBuiltIntro"))}</p>
               <div id="msm-proxy-info" class="msm-card-count" hidden></div>
               <div id="msm-deck-changes"></div>
               <div id="msm-printing-warning" class="msm-shortage-warning" style="display:none"></div>
               <div id="msm-version-warning" class="msm-shortage-warning" style="display:none"></div>
               <div id="msm-shortage-warning" class="msm-shortage-warning" style="display:none"></div>
               <div id="msm-basic-land-warning" class="msm-info-warning" style="display:none"></div>`
            : `<p>${escapeHtml(t("overlayIntro", t("pasteFromClipboard")))}</p>
               <button id="msm-paste-clipboard" class="msm-secondary">📋 ${escapeHtml(t("pasteFromClipboard"))}</button>
               <div id="msm-card-count" class="msm-card-count"></div>
               <div id="msm-blocking-summary" class="msm-card-count msm-card-count-mismatch" hidden></div>
               <div id="msm-declared-proxies" class="msm-card-count" hidden></div>
               <textarea id="msm-cards-textarea" rows="12" placeholder="1 Sol Ring&#10;1 Sidisi, Brood Tyrant&#10;..."></textarea>
               <div id="msm-printing-warning" class="msm-shortage-warning" style="display:none"></div>
               <div id="msm-version-warning" class="msm-shortage-warning" style="display:none"></div>
               <div id="msm-shortage-warning" class="msm-shortage-warning" style="display:none"></div>
               <div id="msm-basic-land-warning" class="msm-info-warning" style="display:none"></div>`
        }
        <p id="msm-action-hint" class="msm-action-hint" hidden></p>
        ${
          // Deck monté : « Démonter » n'est jamais l'action principale (il
          // perd les proxies du montage) ; c'est « Fermer », ou « Mettre à
          // jour le montage » quand la liste a changé (cf. charte ergonomique).
          isBuilt
            ? `<div class="msm-modal-actions">
                 <button id="msm-confirm" class="msm-danger">${escapeHtml(t("unbuild"))}</button>
                 <button id="msm-cancel" class="msm-primary">${escapeHtml(t("close"))}</button>
                 <button id="msm-update" class="msm-primary" hidden>${escapeHtml(t("updateBuild"))}</button>
               </div>`
            : `<div class="msm-modal-actions">
                 <button id="msm-cancel">${escapeHtml(t("cancel"))}</button>
                 <button id="msm-confirm" class="msm-primary">${escapeHtml(t("confirmBuild"))}</button>
               </div>`
        }
      </div>
    `;
    // Légende des boutons, toujours à portée au moment d'agir (la bulle de
    // la première visite ne s'affiche qu'une fois).
    const helpToggle = overlay.querySelector("#msm-help-toggle");
    const helpLegend = overlay.querySelector("#msm-help-legend");
    helpToggle.addEventListener("click", () => {
      if (!helpLegend.firstChild) helpLegend.appendChild(deckHelp.buildLegend(document));
      helpLegend.hidden = !helpLegend.hidden;
      helpToggle.setAttribute("aria-expanded", String(!helpLegend.hidden));
    });
    trapFocus(overlay);
    document.body.appendChild(overlay);
    // Focus dans la fenêtre dès l'ouverture : un lecteur d'écran annonce
    // son titre, et Tab part de là.
    overlay.querySelector("#msm-modal-title").focus();
    return overlay;
  }

  // Durée d'affichage d'un toast : de quoi le lire (un mode d'emploi de
  // 120 caractères restait 5 s), plus longue pour une erreur, bornée.
  function toastDuration(message, isError) {
    const base = 4000 + 60 * String(message).length;
    return Math.min(isError ? base * 1.5 : base, 20000);
  }

  function toast(message, isError) {
    const el = document.createElement("div");
    el.className = "msm-toast" + (isError ? " msm-toast-error" : "");
    // Annoncé par les lecteurs d'écran ; une erreur interrompt.
    el.setAttribute("role", isError ? "alert" : "status");
    const text = document.createElement("span");
    text.className = "msm-toast-text";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "msm-toast-close";
    close.setAttribute("aria-label", t("close"));
    close.title = t("close");
    close.textContent = "×";
    close.addEventListener("click", () => el.remove());
    el.append(text, close);
    // Placer le toast au-dessus de la barre d'actions de Moxfield plutôt que
    // de la masquer (sa hauteur varie selon la largeur de l'écran).
    const barTop = getActionBarTop();
    if (barTop !== null) el.style.bottom = `${window.innerHeight - barTop + 12}px`;
    document.body.appendChild(el);
    // Texte posé après l'insertion : une zone live déjà présente est mieux
    // annoncée qu'une zone insérée avec son contenu.
    text.textContent = message;
    // Disparition suspendue tant qu'on le survole ou qu'il a le focus.
    const duration = toastDuration(message, isError);
    let timer = setTimeout(() => el.remove(), duration);
    const pause = () => clearTimeout(timer);
    const resume = () => {
      clearTimeout(timer);
      timer = setTimeout(() => el.remove(), duration);
    };
    el.addEventListener("mouseenter", pause);
    el.addEventListener("mouseleave", resume);
    el.addEventListener("focusin", pause);
    el.addEventListener("focusout", resume);
  }

  // Recharger l'extension (chrome://extensions) sans rafraîchir cet onglet
  // laisse l'ancien content script actif mais coupé de l'extension : tout
  // appel à chrome.runtime.* plante alors avec "Extension context
  // invalidated." (typiquement en promesse non interceptée, invisible sauf
  // dans la console). On l'intercepte pour afficher un message clair plutôt
  // que de laisser planter silencieusement.
  function isContextInvalidatedError(err) {
    return Boolean(err && /Extension context invalidated/i.test(err.message || ""));
  }

  // Service worker momentanément injoignable (arrêté par Chrome pendant la
  // requête, en train de redémarrer) : « message channel closed before a
  // response was received » ou « Receiving end does not exist », constatés
  // dans les rapports d'erreurs. Le contrôle en fond suivant (3 secondes plus
  // tard) le réveille : rien à rapporter.
  function isServiceWorkerUnreachableError(err) {
    return Boolean(err && /message channel closed|Receiving end does not exist/i.test(err.message || ""));
  }

  // Erreur inattendue (bug de l'extension, page Moxfield qui a changé) :
  // rapport anonyme envoyé par le service worker (cf. reportError dans
  // background.js). Silencieux si l'extension a été rechargée entre-temps.
  function reportError(where, e) {
    if (isContextInvalidatedError(e)) return;
    try {
      const error = { message: (e && e.message) || String(e), stack: e && e.stack, type: (e && e.name) || "Error" };
      chrome.runtime.sendMessage({ type: "REPORT_ERROR", payload: { where, error } }).catch(() => {});
    } catch (err) {
      // contexte d'extension invalidé
    }
  }

  // Refus du service worker (stock insuffisant…) : message pour
  // l'utilisateur, pas un bug — déjà rapporté par le service worker s'il
  // s'agissait d'une erreur inattendue.
  function refusal(res) {
    return Object.assign(new Error(res.error || t("unknownError")), { expected: true });
  }

  // Erreurs de nos scripts qui échappent à tout try/catch. Les erreurs du
  // site lui-même arrivent aussi ici : on ne garde que celles dont la pile
  // passe par l'extension.
  function isOwnError(e, filename) {
    let base = "chrome-extension://";
    try {
      base = chrome.runtime.getURL("");
    } catch (err) {
      // contexte d'extension invalidé : on garde le préfixe générique
    }
    return String(filename || "").startsWith(base) || String((e && e.stack) || "").includes(base);
  }
  window.addEventListener("error", (event) => {
    if (isOwnError(event.error, event.filename)) reportError("deck-page", event.error || event.message);
  });
  window.addEventListener("unhandledrejection", (event) => {
    if (isOwnError(event.reason)) reportError("deck-page", event.reason);
  });

  async function safeSendMessage(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      if (isContextInvalidatedError(err)) {
        toast(CONTEXT_INVALIDATED_MESSAGE, true);
        return { ok: false, error: "extension-context-invalidated" };
      }
      throw err;
    }
  }

  // Deck monté (cartes comprises), ou null.
  async function getBuiltDeck(deckId) {
    const context = await getDeckContext([], deckId);
    return (context && context.builtDecks[deckId]) || null;
  }

  async function getIsBuilt(deckId) {
    return Boolean(await getBuiltDeck(deckId));
  }

  // Dernier état connu du deck (monté ou non), gardé pour pouvoir redessiner
  // le bouton sans relire le stockage quand il est recréé (passage barre ↔
  // flottant, ou barre re-rendue par React qui a effacé notre bouton).
  let btnBuilt = false;

  // Deck monté dont la liste a changé sur Moxfield depuis le montage (cf.
  // computeDeckDiff) : réévalué régulièrement tant qu'on reste sur la page,
  // car le deck peut être modifié sur place, sans navigation.
  let btnOutdated = false;

  // Deck pas encore monté : faisabilité avec le stock libre (cf.
  // computeDeckAvailability), null tant que la liste de la page n'est pas
  // fiable. Réévaluée elle aussi régulièrement : le stock peut changer
  // ailleurs (autre onglet, synchro Drive, popup).
  let btnAvailability = null;

  // Proxies du deck monté (cf. proxyTotal), affichés sur le bouton.
  // Réévalués avec le reste : ils changent quand un proxy est remplacé
  // depuis le popup.
  let btnProxies = 0;

  let lastStatusCheck = 0;
  let statusCheckRunning = false;
  // Contrôle demandé pendant qu'un autre tournait : relancé à la fin de
  // celui-ci, pour ne pas manquer un changement survenu entre-temps.
  let statusCheckPending = false;
  // Début de la période où la liste de la page n'est pas fiable (0 si elle
  // l'est), cf. UNRELIABLE_GRACE_MS.
  let unreliableSince = 0;
  // Filet de sécurité : la page et le stock déclenchent eux-mêmes un
  // contrôle quand ils changent (cf. watchDeckChanges).
  const STATUS_CHECK_INTERVAL_MS = 3000;
  // Après une modification, Moxfield peut afficher un moment une liste
  // incohérente (ancienne tuile pas encore retirée) : la pastille garde son
  // dernier état tant que ça ne dure pas plus longtemps que ça.
  const UNRELIABLE_GRACE_MS = 3000;

  // Transmet le constat au service worker, pour le badge « Modifié » du
  // popup. Seulement quand il diffère du dernier envoyé : la vérification
  // tourne toutes les 3 secondes. Remis à zéro par refreshButtonState (après
  // un montage, une mise à jour ou un démontage).
  let lastReportedChanges = null;

  function reportPageChanges(deckId, changes) {
    const key = deckId + ":" + JSON.stringify(changes);
    if (key === lastReportedChanges) return;
    lastReportedChanges = key;
    const retryLater = () => {
      lastReportedChanges = null; // extension rechargée entre-temps : on retentera
    };
    try {
      chrome.runtime.sendMessage({ type: "SET_DECK_PAGE_CHANGES", payload: { deckId, changes } }).catch(retryLater);
    } catch (e) {
      retryLater(); // contexte invalidé : l'appel lève avant même de renvoyer une promesse
    }
  }

  // Deck monté sans versions enregistrées (monté avant leur suivi, ou depuis
  // une liste collée) : celles de la page lui sont ajoutées, sans quoi ses
  // cartes ne seraient jamais vues comme « déjà utilisées » ailleurs. Une
  // seule fois par constat, comme reportPageChanges.
  let lastRecordedVersions = null;

  function recordDeckVersions(deckId, versions) {
    const key = deckId + ":" + JSON.stringify(versions);
    if (key === lastRecordedVersions) return;
    lastRecordedVersions = key;
    const retryLater = () => {
      lastRecordedVersions = null;
    };
    try {
      chrome.runtime.sendMessage({ type: "SET_DECK_VERSIONS", payload: { deckId, versions } }).catch(retryLater);
    } catch (e) {
      retryLater();
    }
  }

  // Contrôle en fond de la liste de la page : deck monté modifié depuis le
  // montage, ou faisabilité d'un deck pas encore monté. immediate : contrôle
  // déclenché par un changement de la page ou du stock, sans attendre
  // l'intervalle.
  async function checkDeckStatus(deckId, immediate = false) {
    if (document.querySelector(".msm-overlay")) return;
    if (statusCheckRunning) {
      if (immediate) statusCheckPending = true;
      return;
    }
    if (!immediate && Date.now() - lastStatusCheck < STATUS_CHECK_INTERVAL_MS) return;
    statusCheckRunning = true;
    lastStatusCheck = Date.now();
    try {
      let detection = scrapeDeckListWithCheck();
      if (detection.reliable) unreliableSince = 0;
      else {
        // Un bref passage non fiable (liste en cours d'affichage) garde
        // l'état précédent pour éviter un clignotement ; au-delà, on ne sait
        // plus ce que contient le deck et on retire la pastille plutôt que
        // d'afficher un constat faux.
        if (!unreliableSince) unreliableSince = Date.now();
        const tooLong = Date.now() - unreliableSince >= UNRELIABLE_GRACE_MS;
        const fromApi = tooLong ? await readDeckFromApi(deckId, detection) : null;
        if (deckId !== currentDeckId) return;
        if (fromApi) {
          reportUnreadablePage();
          detection = fromApi;
        } else if (tooLong && (btnOutdated || btnAvailability)) {
          btnOutdated = false;
          btnAvailability = null;
          renderButton();
        }
        if (!fromApi) {
          if (tooLong) setEditions([], []);
          return;
        }
      }
      // Éditions des versions, sans attendre la réponse (jusqu'à plusieurs
      // secondes) : le constat est refait dès qu'elles arrivent.
      loadPrintings(deckId, detection.cards).then((added) => {
        if (added && deckId === currentDeckId) checkDeckStatus(deckId, true);
      });
      // Pas safeSendMessage : après un rechargement de l'extension, ce
      // contrôle en fond afficherait son toast toutes les 3 secondes.
      const context = await getDeckContext(detection.cards, deckId, (m) => chrome.runtime.sendMessage(m));
      if (!context || deckId !== currentDeckId) return;
      setLiked(context.followed); // ajouté ou retiré depuis le popup
      const stockMap = context.stock;
      const deck = context.builtDecks[deckId];
      // Filet de sécurité : l'état « monté » du bouton suit celui qu'on vient
      // de lire (deck monté ou démonté depuis un autre onglet, le popup, ou
      // un autre PC via Drive).
      if (Boolean(deck) !== btnBuilt) {
        await refreshButtonState(deckId);
        return;
      }
      if (deck) {
        const scraped = resolveCards(detection, stockMap, deck.cards);
        const editions = editionsOf(scraped, deckId, stockMap, buildVersionUsage(context.builtDecks, deckId));
        setEditions(editions.names, editions.left);
        const changes = diffWithBuild(deck, scraped, detection);
        reportPageChanges(deckId, changes);
        const outdated = changes.length > 0;
        // Liste identique au montage : seul cas où les versions de la page
        // sont à coup sûr celles du montage (liste de l'API : cf. diffWithBuild).
        const missingVersions = outdated || detection.fromApi ? null : versionsToRecord(deck.cards, scraped);
        if (missingVersions) recordDeckVersions(deckId, missingVersions);
        const proxies = proxyTotal(deck.cards);
        if (outdated !== btnOutdated || btnAvailability || proxies !== btnProxies) {
          btnOutdated = outdated;
          btnAvailability = null;
          btnProxies = proxies;
          renderButton();
        }
      } else {
        const cards = withDeclaredProxies(resolveCards(detection, stockMap), deckId);
        const editions = editionsOf(cards, deckId, stockMap, buildVersionUsage(context.builtDecks, deckId));
        setEditions(editions.names, editions.left);
        const availability = computeDeckAvailability(
          cards,
          stockMap,
          undefined,
          buildVersionUsage(context.builtDecks)
        );
        // Redessiner seulement si le constat change : sinon l'infobulle
        // ouverte au survol disparaîtrait toutes les 3 secondes.
        if (JSON.stringify(availability) !== JSON.stringify(btnAvailability)) {
          btnAvailability = availability;
          renderButton();
        }
      }
    } catch (e) {
      // Contexte d'extension invalidé : l'utilisateur sera prévenu à son
      // prochain clic. Service worker injoignable : le prochain contrôle
      // réessaie. Autre erreur : lecture de la page qui échoue (Moxfield a pu
      // changer), rapportée.
      if (!isServiceWorkerUnreachableError(e)) reportError("deck-page:check", e);
    } finally {
      statusCheckRunning = false;
      if (statusCheckPending) {
        statusCheckPending = false;
        if (currentDeckId) checkDeckStatus(currentDeckId, true);
      }
    }
  }

  // Recalcul dès que la liste du deck change sur la page (carte ajoutée,
  // version changée...) ou que le stock change (autre onglet, popup, synchro
  // Drive), sans attendre le prochain contrôle périodique. Les changements
  // de la page arrivent en rafale pendant un rendu React : on attend qu'elle
  // se stabilise un court instant.
  const PAGE_SETTLE_MS = 400;
  // Clé du stock et des decks montés dans chrome.storage.local (STORAGE_KEY
  // de background.js) ; les réglages de synchro, à côté, n'importent pas ici.
  const STATE_STORAGE_KEY = "moxfieldStockManagerState";

  function isOwnNode(node) {
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return Boolean(el && el.closest(".msm-bar-btn, .msm-floating-bar, .msm-overlay, .msm-progress-overlay, .msm-toast, .msm-help-bubble"));
  }

  function isOwnMutation(m) {
    if (isOwnNode(m.target)) return true;
    // Ajout/retrait d'un de nos éléments directement dans la page (toast,
    // fenêtre, bouton flottant).
    const nodes = [...m.addedNodes, ...m.removedNodes];
    return m.type === "childList" && nodes.length > 0 && nodes.every(isOwnNode);
  }

  function watchDeckChanges() {
    const recheck = debounce(() => {
      if (currentDeckId) checkDeckStatus(currentDeckId, true);
    }, PAGE_SETTLE_MS);
    new MutationObserver((mutations) => {
      // Nos propres changements (pastille redessinée, toast...) ne
      // concernent pas la liste : les ignorer évite de relancer un contrôle
      // à chaque affichage de son résultat.
      if (currentDeckId && mutations.some((m) => !isOwnMutation(m))) recheck();
      // id : marqueurs de collection (collection_full_/pt_/no_), qui changent
      // avec la version ; src/alt : image d'une carte remplacée sur place.
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["id", "src", "alt"] });
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes[STATE_STORAGE_KEY] && currentDeckId) checkDeckStatus(currentDeckId, true);
      });
    } catch (e) {
      // contexte d'extension invalidé : le contrôle périodique prend le relais
    }
  }

  // Icônes des boutons : voir deck-help.js (partagées avec la légende du popup).

  // Cœur (dernier bouton, à droite de « Monter », cf. ensureButton) : garder ce deck
  // dans « Mes decks » du popup, pour le monter plus tard. Propre à
  // l'extension : rien n'est envoyé à Moxfield, ce n'est pas son « j'aime »
  // (public). Remplace l'ajout automatique de chaque deck ouvert, qui
  // ajoutait aussi les decks des autres consultés en passant.
  let likeBtn = null;
  let btnLiked = false;

  function setLiked(liked) {
    if (liked === btnLiked) return; // pas de redessin inutile (infobulle)
    btnLiked = liked;
    renderLikeButton();
  }

  function renderLikeButton() {
    if (!likeBtn) return;
    likeBtn.replaceChildren(createBarIcon(btnLiked ? "liked" : "like"));
    const label = t(btnLiked ? "likeRemove" : "likeAdd");
    likeBtn.title = label;
    likeBtn.setAttribute("aria-label", label);
    likeBtn.setAttribute("aria-pressed", String(btnLiked));
    likeBtn.classList.toggle("msm-liked", btnLiked);
  }

  async function toggleLike() {
    const deckId = currentDeckId;
    if (!deckId) return;
    const liked = !btnLiked;
    const res = await safeSendMessage({ type: liked ? "FOLLOW_DECK" : "UNFOLLOW_DECK", payload: { deckId, name: getDeckName() } });
    if (res.error === "extension-context-invalidated") return; // toast déjà affiché par safeSendMessage
    if (!res.ok) {
      toast(t("errorPrefix", res.error || t("unknownError")), true);
      return;
    }
    if (deckId !== currentDeckId) return;
    setLiked(liked);
    toast(t(liked ? "likeAdded" : "likeRemoved"));
  }

  // Bouton « Utiliser mes éditions » (à côté de « Monter », cf. ensureButton)
  // et cartes qu'il changerait (cf. editionsOf).
  let editionsBtn = null;
  // Bandeau flottant qui porte nos boutons quand la barre d'actions de
  // Moxfield est introuvable (cf. ensureButton), null sinon.
  let floatingBar = null;
  let btnEditionNames = [];
  // Cartes d'une autre édition qu'un clic n'a pas pu changer, avec la
  // raison (cf. editionsOf).
  let btnEditionLeft = [];
  // Au-delà, l'infobulle et le message ne nomment plus les cartes une à une.
  const MAX_LEFT_EDITIONS_SHOWN = 12;

  function setEditions(names, left) {
    if (JSON.stringify([names, left]) === JSON.stringify([btnEditionNames, btnEditionLeft])) return;
    btnEditionNames = names;
    btnEditionLeft = left;
    renderEditionsButton();
  }

  // « 2 cartes ne peuvent pas… : A — raison ; B — raison », même texte dans
  // l'infobulle et dans le message affiché au clic.
  function leftEditionsText() {
    const shown = btnEditionLeft.slice(0, MAX_LEFT_EDITIONS_SHOWN);
    const more = btnEditionLeft.length - shown.length;
    const detail = skippedText(shown) + (more > 0 ? ` ; ${tn("ownedEditionsLeftMore", more)}` : "");
    return `${tn("ownedEditionsLeft", btnEditionLeft.length)} ${detail}.`;
  }

  function renderEditionsButton() {
    if (!editionsBtn) return;
    const count = btnEditionNames.length;
    const left = btnEditionLeft.length;
    // Affiché tant que la page montre des cartes d'une autre édition, même
    // si aucune ne peut changer : désactivé alors, avec la raison de chacune.
    editionsBtn.style.display = count === 0 && left === 0 ? "none" : "";
    editionsBtn.replaceChildren(createBarIcon("editions"));
    // Pastille : seulement les cartes qu'un clic changerait. Un nombre sur
    // un bouton qui ne peut rien changer se lit « à faire ».
    if (count > 0) {
      editionsBtn.appendChild(deckHelp.createBadge(document, String(count), "msm-editions-badge"));
    }
    const label = ownedEditionsRunning
      ? t("ownedEditionsLoading")
      : count > 0
        ? `${t("ownedEditionsButton")} — ${tn("ownedEditionsCount", count)}`
        : t("ownedEditionsButton");
    // Deck d'un autre : bouton laissé visible mais désactivé, avec sa
    // raison (charte ergonomique).
    const notMine = notMyDeck();
    const nothingToDo = count === 0 && left > 0;
    const blocked = notMine || nothingToDo;
    const reason = notMine ? t("ownedEditionsNotOwner") : nothingToDo ? leftEditionsText() : "";
    const hint = blocked ? reason : left > 0 ? `${t("ownedEditionsHint")}\n${leftEditionsText()}` : t("ownedEditionsHint");
    editionsBtn.title = `${label}\n${hint}`;
    editionsBtn.setAttribute("aria-label", blocked ? `${label} — ${reason}` : label);
    if (blocked) editionsBtn.setAttribute("aria-disabled", "true");
    else editionsBtn.removeAttribute("aria-disabled");
    editionsBtn.classList.toggle("msm-busy", ownedEditionsRunning);
    editionsBtn.classList.toggle("msm-disabled", blocked);
  }

  function createBarIcon(kind) {
    return deckHelp.createBarIcon(document, kind);
  }

  function renderButton() {
    if (!btn) return;
    const outdated = btnBuilt && btnOutdated;
    const availability = btnBuilt ? null : btnAvailability;
    const proxies = btnBuilt ? btnProxies : 0;
    const label =
      !btnBuilt ? t("buttonBuild") : outdated ? t("buttonBuiltOutdated") : proxies > 0 ? tn("buttonBuiltWithProxies", proxies) : t("buttonBuilt");
    btn.replaceChildren(createBarIcon(btnBuilt ? "built" : "build"));
    if (proxies > 0) {
      // Deck monté avec des proxies : leur nombre, à côté de l'icône.
      btn.appendChild(deckHelp.createBadge(document, String(proxies), "msm-proxy-badge"));
    }
    if (availability) {
      // Pastille : « OK » si montable, sinon nombre d'exemplaires bloquants.
      // Pas de coche : sur l'icône, elle se lisait « déjà monté » (retour
      // utilisateur, novembre 2026) ; la coche est réservée au deck monté.
      const ok = availability.blocking === 0;
      btn.appendChild(deckHelp.createBadge(document, ok ? "OK" : String(availability.blocking), ok ? "msm-avail-ok" : ""));
    }
    const fullLabel = availability ? `${label} — ${availabilityLabel(availability)}` : label;
    btn.title = fullLabel;
    btn.setAttribute("aria-label", fullLabel);
    btn.classList.toggle("msm-btn-built", btnBuilt);
    btn.classList.toggle("msm-btn-outdated", outdated);
  }

  // Aussi sans bouton (barre d'actions pas encore affichée) : l'état est
  // prêt quand elle apparaît.
  async function refreshButtonState(deckId) {
    const context = await getDeckContext([], deckId);
    // Passage à un autre deck pendant la lecture (navigation dans Moxfield) :
    // cette réponse est celle de l'ancien deck, elle ne doit pas écraser
    // l'état du nouveau (constaté en vrai : icône « monté » sur un deck qui
    // ne l'était pas).
    if (deckId !== currentDeckId) return btnBuilt;
    const deck = (context && context.builtDecks[deckId]) || null;
    if (context) setLiked(context.followed);
    btnBuilt = Boolean(deck);
    btnProxies = deck ? proxyTotal(deck.cards) : 0;
    if (!btnBuilt) btnOutdated = false;
    btnAvailability = null;
    lastStatusCheck = 0; // réévaluer tout de suite au prochain tick
    lastReportedChanges = null;
    renderButton();
    return btnBuilt;
  }

  async function tryFillFromClipboard(textarea) {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip && parseCardsText(clip).length > 0) {
        textarea.value = clip.trim();
        return true;
      }
    } catch (e) {
      // lecture refusée (permission/focus) — l'utilisateur collera à la main (Ctrl+V)
    }
    return false;
  }

  // --- Bulle d'aide de la première visite d'un deck ---
  // La confusion « montable / monté » (retour utilisateur, novembre 2026) se
  // produit ici, devant le bouton, pas dans le popup (qui se ferme dès qu'on
  // revient sur Moxfield) : une bulle accrochée au bouton dit ce qu'il
  // indique *pour ce deck*. Une seule fois, installations existantes
  // comprises (cf. deckHelpSeen dans background.js) ; ensuite la légende
  // reste derrière le « ? » de la fenêtre de montage.
  // "unknown" : pas encore demandé ; "show" : à afficher ; "seen" : déjà vue.
  let deckHelpStatus = "unknown";
  let deckHelpLoading = false;
  let helpBubble = null;

  async function loadDeckHelpStatus() {
    if (deckHelpLoading) return;
    deckHelpLoading = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_ONBOARDING" });
      // Pas de réponse exploitable : pas de bulle plutôt qu'une bulle à
      // chaque visite.
      deckHelpStatus = res && res.deckHelpSeen === false ? "show" : "seen";
    } catch (e) {
      deckHelpStatus = "seen"; // contexte d'extension invalidé : contrôle en fond, silencieux
    }
  }

  // Rappelée à chaque tick du polling : la bulle suit le bouton (barre
  // d'actions ou bandeau flottant, recréés par React) et l'état du deck.
  function syncHelpBubble() {
    if (deckHelpStatus === "unknown") {
      loadDeckHelpStatus();
      return;
    }
    // État du deck pas encore connu (liste en cours d'affichage) : attendre,
    // pour ne pas expliquer un état faux.
    const known = btnBuilt || btnAvailability;
    if (deckHelpStatus !== "show" || !btn || !btn.isConnected || !known || document.querySelector(".msm-overlay, .msm-progress-overlay")) {
      if (helpBubble && deckHelpStatus !== "show") removeHelpBubble();
      return;
    }
    if (!helpBubble) createHelpBubble();
    const text = deckHelp.bubbleText({ built: btnBuilt, outdated: btnOutdated, availability: btnBuilt ? null : btnAvailability });
    const textEl = helpBubble.querySelector(".msm-help-text");
    if (textEl.textContent !== text) textEl.textContent = text; // pas de redessin inutile
    btn.classList.add("msm-help-target");
    positionHelpBubble();
  }

  function createHelpBubble() {
    helpBubble = document.createElement("div");
    helpBubble.className = "msm-help-bubble";
    // Non modale : la page reste utilisable, Échap ou « Compris » la ferme.
    helpBubble.setAttribute("role", "dialog");
    helpBubble.setAttribute("aria-labelledby", "msm-help-title");
    helpBubble.setAttribute("aria-describedby", "msm-help-text");
    helpBubble.innerHTML = `
      <p class="msm-help-title" id="msm-help-title">${escapeHtml(t("deckHelpTitle"))}</p>
      <p class="msm-help-text" id="msm-help-text" aria-live="polite"></p>
      <p class="msm-help-callout">${escapeHtml(t("legendBuildableVsBuilt"))}</p>
      <div class="msm-help-legend" hidden></div>
      <div class="msm-help-actions">
        <button type="button" class="msm-help-more" aria-expanded="false">${escapeHtml(t("legendShow"))}</button>
        <button type="button" class="msm-help-close msm-primary">${escapeHtml(t("deckHelpClose"))}</button>
      </div>`;
    const legend = helpBubble.querySelector(".msm-help-legend");
    const more = helpBubble.querySelector(".msm-help-more");
    more.addEventListener("click", () => {
      if (!legend.firstChild) legend.appendChild(deckHelp.buildLegend(document, { withCallout: false }));
      legend.hidden = !legend.hidden;
      more.setAttribute("aria-expanded", String(!legend.hidden));
      more.textContent = t(legend.hidden ? "legendShow" : "legendHide");
      positionHelpBubble();
    });
    helpBubble.querySelector(".msm-help-close").addEventListener("click", dismissHelpBubble);
    document.body.appendChild(helpBubble);
  }

  function removeHelpBubble() {
    if (helpBubble) helpBubble.remove();
    helpBubble = null;
    if (btn) btn.classList.remove("msm-help-target");
  }

  // Fermée par l'utilisateur (ou bouton cliqué) : plus jamais affichée.
  function dismissHelpBubble() {
    if (deckHelpStatus !== "show") return;
    deckHelpStatus = "seen";
    removeHelpBubble();
    safeSendMessage({ type: "SET_DECK_HELP_SEEN" }).catch((e) => reportError("deck-page:help", e));
  }

  // Au-dessus du bouton (la barre et le bandeau sont en bas de l'écran),
  // en dessous s'il n'y a pas la place, toujours dans la fenêtre.
  function positionHelpBubble() {
    if (!helpBubble || !btn) return;
    const MARGIN = 12;
    const r = btn.getBoundingClientRect();
    const width = helpBubble.offsetWidth;
    const height = helpBubble.offsetHeight;
    const left = Math.max(MARGIN, Math.min(r.left + r.width / 2 - width / 2, window.innerWidth - width - MARGIN));
    let top = r.top - height - MARGIN;
    if (top < MARGIN) top = Math.min(r.bottom + MARGIN, Math.max(MARGIN, window.innerHeight - height - MARGIN));
    const position = { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` };
    for (const [prop, value] of Object.entries(position)) if (helpBubble.style[prop] !== value) helpBubble.style[prop] = value;
  }

  window.addEventListener("resize", positionHelpBubble);
  // Échap ferme la fenêtre de montage (= Annuler / Fermer), sinon la bulle
  // d'aide. La fenêtre de progression d'« Utiliser mes éditions » ne se
  // ferme pas : les écritures sur Moxfield doivent aller jusqu'au bout.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const overlay = document.querySelector(".msm-overlay");
    if (overlay) closeOverlay(overlay);
    else if (helpBubble) dismissHelpBubble();
  });

  // Le bouton flottant reste cliquable par-dessus la modale (z-index plus
  // élevé, pour que les toasts restent visibles au-dessus de l'overlay) : on
  // refuse donc d'ouvrir une deuxième modale si une est déjà affichée — ou
  // en cours d'ouverture, car la lecture de l'état du deck (getIsBuilt) est
  // asynchrone et un double-clic rapide passerait sinon le test du DOM.
  let overlayOpening = false;

  async function openOverlay() {
    if (overlayOpening || document.querySelector(".msm-overlay")) return;
    const deckId = getDeckId();
    if (!deckId) return;
    // Bouton trouvé et utilisé : la bulle d'aide a fait son office.
    dismissHelpBubble();
    overlayOpening = true;
    let isBuilt;
    let overlay;
    try {
      isBuilt = await getIsBuilt(deckId);
      overlay = buildOverlay({ isBuilt });
    } finally {
      overlayOpening = false;
    }

    let updatedCards = null;
    if (isBuilt) {
      updatedCards = await prepareDeckUpdate(overlay, deckId);
    } else {
      const textarea = overlay.querySelector("#msm-cards-textarea");
      const warningEl = overlay.querySelector("#msm-shortage-warning");
      const printingWarningEl = overlay.querySelector("#msm-printing-warning");
      const versionWarningEl = overlay.querySelector("#msm-version-warning");
      const basicLandWarningEl = overlay.querySelector("#msm-basic-land-warning");
      const cardCountEl = overlay.querySelector("#msm-card-count");
      const blockingSummaryEl = overlay.querySelector("#msm-blocking-summary");
      const declaredProxiesEl = overlay.querySelector("#msm-declared-proxies");
      const siteDeclaredTotal = getSiteDeclaredTotal();
      const confirmBtn = overlay.querySelector("#msm-confirm");

      const updateWarnings = async () => {
        const cards = withDeclaredProxies(withVersions(parseCardsText(textarea.value)), deckId);
        renderCardCount(cardCountEl, cards, siteDeclaredTotal);
        renderDeclaredProxies(declaredProxiesEl, cards);
        if (cards.length === 0) {
          blockingSummaryEl.hidden = true;
          setProxyAction(confirmBtn, 0, "confirmBuild", "confirmBuildWithProxies");
          setActionBlocked(overlay, confirmBtn, t("noCardsRecognized"));
          renderShortageWarning(warningEl, []);
          renderPrintingWarning(printingWarningEl, []);
          renderVersionWarning(versionWarningEl, []);
          renderBasicLandNotice(basicLandWarningEl, [], []);
          return;
        }
        // Terrains de base traités à part (jamais bloquants) — cf. isBasicLand.
        // Proxies déclarés sur Moxfield écartés des contrôles (cf. stockPartOf).
        const basicCards = stockPartOf(cards).filter((c) => isBasicLand(c.name));
        const nonBasicCards = stockPartOf(cards).filter((c) => !isBasicLand(c.name));
        // Une seule lecture de l'état, réutilisée pour toutes les zones.
        const { stockMap, deckUsage, versionUsage } = await getStockAndDeckUsage(cards);
        // Même total que la pastille du bouton (cf. computeDeckAvailability).
        const summary = blockingSummary(computeDeckAvailability(cards, stockMap, lastWrongEditionNames, versionUsage));
        blockingSummaryEl.hidden = !summary;
        blockingSummaryEl.textContent = summary ? `🚫 ${summary}.` : "";
        // Impressions détectées sur la page, pas les versions de la liste :
        // une quantité modifiée à la main garde le prix de la carte.
        const shortages = computeShortages(nonBasicCards, stockMap);
        const wrongEdition = computeWrongEditionCards(nonBasicCards, stockMap, lastWrongEditionNames);
        const versionTaken = computeVersionConflicts(nonBasicCards, stockMap, versionUsage, lastWrongEditionNames);
        const editionIssue = wrongEdition.length > 0 || versionTaken.length > 0;
        const proxies = proxiesNeeded(shortages, editionIssue);
        setProxyAction(confirmBtn, proxies, "confirmBuild", "confirmBuildWithProxies");
        // Mêmes règles que submitBuild : un proxy ne remplace qu'un stock
        // insuffisant, jamais une autre édition ni une édition déjà prise.
        const blocked = editionIssue || (shortages.length > 0 && proxies === 0);
        setActionBlocked(overlay, confirmBtn, blocked ? t("buildBlockedHint") : null);
        renderShortageWarning(warningEl, shortages, deckUsage, lastPrintingCodes);
        renderPrintingWarning(printingWarningEl, wrongEdition);
        renderVersionWarning(versionWarningEl, versionTaken);
        renderBasicLandNotice(
          basicLandWarningEl,
          computeWrongEditionCards(basicCards, stockMap, lastWrongEditionNames),
          computeShortages(basicCards, stockMap)
        );
      };

      // Scraping DOM de la page (méthode adaptée à la vue active), ou API du
      // deck si la page est illisible : sans elle, la fenêtre proposait de
      // monter une liste de 1 carte sur 100 (constaté en vrai).
      let detection = scrapeDeckListWithCheck();
      if (!detection.reliable) detection = (await readDeckFromApi(deckId, detection, true)) || detection;
      const [scrapedStock] = await Promise.all([getStockMap(detection.cards), loadPrintings(deckId, detection.cards)]);
      const guessed = resolveCards(detection, scrapedStock);
      if (guessed.length > 0) {
        textarea.value = cardsToText(guessed);
        lastWrongEditionNames = buildWrongEditionSet(guessed);
        rememberVersions(guessed);
      } else {
        // Repli : presse-papiers (pas d'info de version disponible dans du texte brut).
        lastWrongEditionNames = new Set();
        rememberVersions([]);
        await tryFillFromClipboard(textarea);
      }
      await updateWarnings();

      textarea.addEventListener("input", debounce(updateWarnings, 400));

      overlay.querySelector("#msm-paste-clipboard").addEventListener("click", async () => {
        const ok = await tryFillFromClipboard(textarea);
        if (!ok) toast(t("clipboardEmpty"), true);
        // Un collage manuel remplace la liste détectée : on perd l'info de version.
        lastWrongEditionNames = new Set();
        rememberVersions([]);
        await updateWarnings();
      });
    }

    overlay.querySelector("#msm-cancel").addEventListener("click", () => closeOverlay(overlay));

    // Mise à jour du montage. withProxies : les cartes en stock insuffisant
    // sont complétées par des proxies au lieu de bloquer ; version
    // différente ou déjà utilisée bloquent toujours (un proxy ne règle pas
    // une question d'édition).
    async function submitUpdate(withProxies) {
      try {
        // Revérifié au clic : le stock a pu changer entre-temps (synchro
        // Drive, autre onglet).
        const { stockMap, versionUsage, builtDecks } = await getStockAndDeckUsage(updatedCards, deckId);
        const deck = builtDecks[deckId];
        if (!deck) throw new Error(t("deckNoLongerBuilt"));
        const changes = computeDeckDiff(deck.cards, updatedCards);
        const check = evaluateDeckUpdate(changes, deck, stockMap, lastWrongEditionNames, updatedCards, versionUsage);
        const blocked = withProxies ? check.wrongEdition.length > 0 || check.versionTaken.length > 0 : check.blocked;
        if (blocked) {
          toast(t("updateBlocked"), true);
          return;
        }
        const cards = withProxies ? addProxies(updatedCards, check.shortages, proxyPrintingFinder(lastPrintingCodes)) : updatedCards;
        const payload = { deckId, deckName: getDeckName(), url: window.location.href, cards };
        const res = await safeSendMessage({ type: "UPDATE_BUILT_DECK", payload });
        if (res.error === "extension-context-invalidated") return; // toast déjà affiché par safeSendMessage
        if (!res.ok) throw refusal(res);
        closeOverlay(overlay);
        btnOutdated = false;
        await refreshButtonState(deckId);
        const added = proxyTotal(cards) - proxyTotal(updatedCards);
        toast(added > 0 ? tn("updateDoneWithProxies", added) : t("updateDone"));
      } catch (e) {
        if (!e.expected) reportError("deck-page:update", e);
        toast(t("errorPrefix", e.message), true);
      }
    }

    // Montage. withProxies : comme pour la mise à jour.
    async function submitBuild(withProxies) {
      try {
        const textarea = overlay.querySelector("#msm-cards-textarea");
        const cards = withDeclaredProxies(withVersions(parseCardsText(textarea.value)), deckId);
        if (cards.length === 0) {
          toast(t("noCardsRecognized"), true);
          return;
        }
        // Trois vérifications bloquantes avant de pouvoir valider : version
        // différente de ta collection Moxfield (zone 1), stock insuffisant
        // (zone 2, sauf montage avec des proxies), puis version déjà prise
        // par un autre deck monté — sauf pour les terrains de base, jamais
        // bloquants (cf. isBasicLand). Recalculées ici au cas où le texte a
        // été modifié depuis le dernier passage de updateWarnings.
        const { stockMap, versionUsage } = await getStockAndDeckUsage(cards);
        const nonBasicCards = stockPartOf(cards).filter((c) => !isBasicLand(c.name));
        const wrongEdition = computeWrongEditionCards(nonBasicCards, stockMap, lastWrongEditionNames);
        if (wrongEdition.length > 0) {
          toast(t("buildBlockedWrongEdition", wrongEdition.join(", ")), true);
          return;
        }
        const shortages = computeShortages(nonBasicCards, stockMap);
        if (shortages.length > 0 && !withProxies) {
          const details = shortages.map((s) => t("shortageShort", s.name, s.missing)).join(", ");
          toast(t("buildBlockedShortage", details), true);
          return;
        }
        const versionTaken = computeVersionConflicts(nonBasicCards, stockMap, versionUsage, lastWrongEditionNames);
        if (versionTaken.length > 0) {
          toast(t("buildBlockedVersionTaken", versionTaken.map((c) => c.name).join(", ")), true);
          return;
        }
        const built = withProxies ? addProxies(cards, shortages, proxyPrintingFinder(lastPrintingCodes)) : cards;
        await sendToggle({ deckId, deckName: getDeckName(), url: window.location.href, cards: built, built: true });
      } catch (e) {
        if (!e.expected) reportError("deck-page:toggle", e);
        toast(t("errorPrefix", e.message), true);
      }
    }

    async function sendToggle(payload) {
      const res = await safeSendMessage({ type: "TOGGLE_DECK_BUILT", payload });
      if (res.error === "extension-context-invalidated") return; // toast déjà affiché par safeSendMessage
      if (!res.ok) throw refusal(res);
      closeOverlay(overlay);
      await refreshButtonState(deckId);
      const proxies = proxyTotal(payload.cards);
      toast(!payload.built ? t("unbuildDone") : proxies > 0 ? tn("buildDoneWithProxies", proxies) : t("buildDone"));
    }

    // Avec ou sans proxies selon le libellé affiché (cf. setProxyAction).
    const withProxies = (button) => button.dataset.proxies === "1";
    if (updatedCards) {
      const updateBtn = overlay.querySelector("#msm-update");
      updateBtn.addEventListener("click", () => submitUpdate(withProxies(updateBtn)));
    }

    overlay.querySelector("#msm-confirm").addEventListener("click", async (e) => {
      if (!isBuilt) return submitBuild(withProxies(e.currentTarget));
      try {
        await sendToggle({ deckId, deckName: getDeckName(), url: window.location.href, cards: [], built: false });
      } catch (e) {
        if (!e.expected) reportError("deck-page:toggle", e);
        toast(t("errorPrefix", e.message), true);
      }
    });
  }

  // Barre d'actions flottante de Moxfield sur la page d'un deck (remonter en
  // haut, commentaires, like, et sur les decks des autres : avatar, menu
  // "..."). Son conteneur n'a qu'une classe générée (type
  // "rueHSSzYMIFGgjgPnfBE", instable) : on la repère plutôt par ses icônes
  // FontAwesome, dont l'attribut data-icon est stable — c'est le parent
  // commun du bouton "arrow-up-to-line" et du bouton "comment". Confirmé via
  // inspection HTML réelle, sur ses propres decks comme sur ceux des autres.
  function findActionBar() {
    for (const icon of document.querySelectorAll('svg[data-icon="arrow-up-to-line"]')) {
      const link = icon.closest("a");
      const bar = link && link.parentElement;
      if (bar && bar.querySelector(':scope > a svg[data-icon="comment"]')) return bar;
    }
    return null;
  }

  // Les boutons vivent dans la barre d'actions de Moxfield quand elle existe,
  // sinon dans un bandeau flottant en bas à droite. Le repli avait été retiré
  // (il gênait quand le menu du deck était masqué), puis remis : Moxfield a
  // supprimé cette barre de la page d'un deck (constaté en novembre 2026),
  // et sans repli les boutons n'apparaissaient plus du tout.
  // Rappelée à chaque tick du polling : si React a re-rendu la barre et
  // effacé notre bouton, ou si la barre est apparue/disparue, on le recrée
  // au bon endroit.
  // Position dans la barre : juste après le bouton "like" (cœur). Sur ses
  // propres decks c'est le dernier bouton ; sur ceux des autres, ça place le
  // nôtre avant l'avatar et le menu "..." (4e position). Sans cœur trouvé,
  // on ajoute simplement à la fin.
  // Haut (en px depuis le haut de la fenêtre) du bandeau fixe qui contient la
  // barre d'actions : on remonte jusqu'à l'ancêtre en position fixed/sticky,
  // qui porte le fond coloré. null si la barre est absente.
  function getActionBarTop() {
    if (floatingBar && floatingBar.isConnected) return floatingBar.getBoundingClientRect().top || null;
    const bar = findActionBar();
    if (!bar) return null;
    let container = bar;
    for (let el = bar; el && el !== document.body; el = el.parentElement) {
      const pos = getComputedStyle(el).position;
      if (pos === "fixed" || pos === "sticky") { container = el; break; }
    }
    const top = container.getBoundingClientRect().top;
    return top > 0 && top < window.innerHeight ? top : null;
  }

  function findBarAnchor(bar) {
    const heart = bar.querySelector(':scope > a svg[data-icon="heart"]');
    return heart ? heart.closest("a") : null;
  }

  // « Utiliser mes éditions » juste à gauche de notre bouton.
  // Ordre : « Utiliser mes éditions », « Monter », cœur (choix de
  // l'utilisateur : le cœur en dernier).
  function isInOrder() {
    return Boolean(editionsBtn && likeBtn && btn.previousElementSibling === editionsBtn && likeBtn.previousElementSibling === btn);
  }

  function isButtonWellPlaced(bar) {
    if (btn.parentElement !== bar || !isInOrder()) return false;
    const anchor = findBarAnchor(bar);
    return anchor ? editionsBtn.previousElementSibling === anchor : true;
  }

  function isFloatingBarUpToDate() {
    return Boolean(floatingBar && floatingBar.isConnected && btn && btn.parentElement === floatingBar && isInOrder());
  }

  function ensureButton() {
    const bar = findActionBar();
    const upToDate = bar ? btn && btn.isConnected && !floatingBar && isButtonWellPlaced(bar) : isFloatingBarUpToDate();
    if (upToDate) return btn;

    removeButton();
    // Mêmes classes utilitaires que les boutons natifs de la barre, pour en
    // reprendre l'apparence, sauf no-outline : le focus doit rester visible
    // au clavier (contour posé par content.css).
    btn = document.createElement("a");
    btn.className = "py-1 text-white no-underline cursor-pointer msm-bar-btn";
    btn.setAttribute("role", "button");
    btn.setAttribute("tabindex", "0");
    btn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openOverlay();
      }
    });
    if (bar) {
      const anchor = findBarAnchor(bar);
      if (anchor) anchor.after(btn);
      else bar.appendChild(btn);
    } else {
      floatingBar = document.createElement("div");
      floatingBar.className = "msm-floating-bar";
      floatingBar.appendChild(btn);
      document.body.appendChild(floatingBar);
    }
    editionsBtn = document.createElement("a");
    editionsBtn.className = "py-1 text-white no-underline cursor-pointer msm-bar-btn msm-editions-bar-btn";
    editionsBtn.setAttribute("role", "button");
    editionsBtn.setAttribute("tabindex", "0");
    const useEditions = () => useOwnedEditions(currentDeckId, btnEditionNames);
    editionsBtn.addEventListener("click", useEditions);
    editionsBtn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        useEditions();
      }
    });
    btn.before(editionsBtn);
    renderEditionsButton();
    likeBtn = document.createElement("a");
    likeBtn.className = "py-1 text-white no-underline cursor-pointer msm-bar-btn msm-like-bar-btn";
    likeBtn.setAttribute("role", "button");
    likeBtn.setAttribute("tabindex", "0");
    likeBtn.addEventListener("click", toggleLike);
    likeBtn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleLike();
      }
    });
    btn.after(likeBtn);
    renderLikeButton();
    btn.addEventListener("click", () => openOverlay());
    renderButton();
    return btn;
  }

  function removeButton() {
    if (btn) {
      btn.remove();
      btn = null;
    }
    if (editionsBtn) {
      editionsBtn.remove();
      editionsBtn = null;
    }
    if (likeBtn) {
      likeBtn.remove();
      likeBtn = null;
    }
    if (floatingBar) {
      floatingBar.remove();
      floatingBar = null;
    }
  }

  async function syncButtonToLocation() {
    // Rappelée à chaque tick du polling (voir plus bas) : la liste du deck
    // est affichée par React après le changement d'URL, et contrôlée tant
    // qu'on reste sur la page (cf. checkDeckStatus).
    if (isDeckPage()) {
      const deckId = getDeckId();
      ensureButton();
      if (deckId !== currentDeckId) {
        currentDeckId = deckId;
        btnLiked = false;
        renderLikeButton();
        btnEditionNames = [];
        btnEditionLeft = [];
        renderEditionsButton();
        btnOutdated = false;
        unreliableSince = 0;
        await refreshButtonState(deckId);
      }
      announceOwnedEditions(deckId);
      checkDeckStatus(deckId);
      syncHelpBubble();
    } else {
      removeHelpBubble();
      currentDeckId = null;
      btnBuilt = false;
      btnOutdated = false;
      btnAvailability = null;
      removeButton();
    }
  }

  // Polling léger (voir en-tête du fichier) : sert à la fois à détecter les
  // changements d'URL de la SPA et à recontrôler la page tant qu'on y
  // reste (cf. commentaire de syncButtonToLocation).
  setInterval(syncButtonToLocation, 500);

  syncButtonToLocation();
  watchDeckChanges();
})();
