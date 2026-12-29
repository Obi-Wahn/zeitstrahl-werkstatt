/*
 * Zeitstrahl-Werkstatt · Ankommen aus der Schulapp-Zentrale
 *
 * Die Zentrale öffnet zentrale.html#zentrale=<Einmal-Schlüssel>. Der Schlüssel steht
 * hinter #, damit er in keinem Protokoll landet. Die Seite schickt ihn an den Server,
 * der meldet das Gerät an (Lehrkraft oder Kind) und sagt, wohin es weitergeht.
 */
(() => {
  'use strict';
  const msg = document.getElementById('z-msg');
  const key = new URLSearchParams(location.hash.slice(1)).get('zentrale') || '';
  history.replaceState(null, '', location.pathname); // Schlüssel nicht im Verlauf lassen
  const fail = (text) => {
    document.querySelector('h1').textContent = 'Das hat nicht geklappt';
    msg.textContent = text;
  };
  if (!key) {
    fail('Bitte die Zeitstrahl-Werkstatt über die Schulapp-Zentrale öffnen.');
    return;
  }
  fetch('api/zentrale/anmelden', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
    cache: 'no-store',
  })
    .then(async (res) => {
      const d = await res.json().catch(() => ({}));
      if (!res.ok || typeof d.weiter !== 'string' || !d.weiter.startsWith('/')) {
        fail(d.fehler || 'Der Anmelde-Link ist abgelaufen. Bitte die Werkstatt noch einmal aus der Schulapp-Zentrale öffnen.');
        return;
      }
      location.replace(d.weiter);
    })
    .catch(() => fail('Keine Verbindung zur Werkstatt. Bitte noch einmal versuchen.'));
})();
