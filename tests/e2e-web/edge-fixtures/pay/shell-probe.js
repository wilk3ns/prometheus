// STAND-IN for the prerendered pay. shell while apps/web-public has none (M-B3 ships it): enough behaviour to prove what the EDGE does with
// `/p/<token>`: the token is read from the path, scrubbed from the address bar at once (ADR-S-T7-13), and sent only in a POST body.
const token = location.pathname.split('/')[2] ?? '';
history.replaceState(null, '', '/p/[REDACTED]');
const res = await fetch('/api/v1/pay/resolve', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ token }),
});
document.getElementById('out').textContent = `resolved ${String(res.status)}`;
