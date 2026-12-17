//! Récupération assistée par navigateur d'une source de jeux.
//!
//! Quelques sources ne répondent qu'aux navigateurs : leur liste est derrière un challenge
//! (Cloudflare) que le lanceur ne peut pas résoudre lui-même — et ne doit pas contourner. La
//! voie ici est celle que le joueur contrôle : RecompDeck ouvre la source dans SON propre
//! navigateur intégré (une WebView externe, isolée), le joueur résout le challenge comme sur
//! n'importe quel site, puis c'est ce même navigateur — avec sa session, donc son passage au
//! challenge — qui renvoie la liste au lanceur. Rien n'est volé à un autre navigateur, rien
//! n'est contourné : le navigateur qui résout est bien celui qui récupère.
//!
//! Le mécanisme a été prouvé par un spike avant d'être écrit : une fenêtre WebView externe
//! s'ouvre, `eval` y injecte un script, ce script relit la page et renvoie son contenu à un
//! protocole personnalisé (`rlcapture://`) que le cœur reçoit. Ce module est la version
//! propre de ce spike : la sonde se rejoue toute seule tant que la page n'est pas devenue une
//! liste, puis la liste entière part au cœur — qui la prend en charge lui-même (`ingest_source`,
//! la même logique d'ajout que la fenêtre de collage, donc une seule et pas de doublon) et
//! renvoie à l'UI un léger événement (le compte et la raison, jamais la liste elle-même).

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// L'étiquette de la fenêtre du navigateur de source : une à la fois.
pub const BROWSER_LABEL: &str = "srcfetch";

/// La source en cours de récupération dans le navigateur intégré (une à la fois). Le cœur la
/// connaît déjà (c'est lui qui a ouvert la fenêtre) ; la capture la relit ici pour dire de
/// quelle source il s'agit quand la liste revient.
static FETCH_URL: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// La source que la fenêtre du navigateur regarde en ce moment, ou None.
pub fn current_url() -> Option<String> {
    FETCH_URL.lock().ok().and_then(|g| g.clone())
}

/// Oublie la source en cours de récupération : la capture est passée (ou le joueur a
/// abandonné), il n'y a plus rien à relire.
pub fn clear_current() {
    if let Ok(mut guard) = FETCH_URL.lock() {
        *guard = None;
    }
}

/// La sonde injectée dans la page. Elle se rejoue seule toutes les deux secondes : tant que la
/// page répond encore par un challenge (pas une liste), elle attend que le joueur l'ait résolu ;
/// dès que la réponse est une liste (un `{` ou un `[` en tête), elle envoie la liste ENTIÈRE au
/// protocole de capture. Elle relit la même adresse avec la session du navigateur — donc avec le
/// passage au challenge acquis — pour repartir du JSON brut, pas de ce que l'affichage en a fait.
const PROBE: &str = r#"
(function () {
  function attempt() {
    fetch(window.location.href, { credentials: 'include' })
      .then(function (r) { return r.text(); })
      .then(function (text) {
        var t = String(text || '');
        var head = t.trim().charAt(0);
        if (head !== '{' && head !== '[') { setTimeout(attempt, 2000); return; }
        fetch('rlcapture://capture', { method: 'POST', body: t }).catch(function () {});
      })
      .catch(function () { setTimeout(attempt, 2000); });
  }
  attempt();
})();
"#;

/// Ouvre la source dans le navigateur intégré de RecompDeck et y injecte la sonde. Le joueur y
/// résout le challenge s'il y en a un ; dès que la page devient une liste, la sonde la renvoie
/// au cœur (événement `source-captured`), qui rejoue l'ajout habituel. Renvoie l'étiquette.
#[tauri::command]
pub async fn source_browser_fetch(app: AppHandle, url: String) -> Result<String, String> {
    if let Some(old) = app.get_webview_window(BROWSER_LABEL) {
        let _ = old.destroy();
    }
    if let Ok(mut guard) = FETCH_URL.lock() {
        *guard = Some(url.clone());
    }
    let parsed = url.parse().map_err(|_| "lien invalide : pas une adresse http(s)".to_string())?;
    // La sonde voyage en script d'initialisation : elle est rejouée à chaque chargement de
    // page, donc un challenge qui recharge la page (ou un joueur qui navigue) la reprend sans
    // qu'une seconde injection n'ait lieu.
    WebviewWindowBuilder::new(&app, BROWSER_LABEL, WebviewUrl::External(parsed))
        .title("RecompDeck — source")
        .inner_size(980.0, 720.0)
        .initialization_script(PROBE)
        .build()
        .map_err(|e| format!("fenêtre : {e}"))?;
    Ok(BROWSER_LABEL.to_string())
}

/// Ferme le navigateur de source sans rien récupérer (le joueur a abandonné).
#[tauri::command]
pub fn source_browser_cancel(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(BROWSER_LABEL) {
        let _ = w.destroy();
    }
    clear_current();
    Ok(())
}
